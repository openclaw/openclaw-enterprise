package occcli

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
)

type gatewayConfigAsset struct {
	Kind    string `json:"kind"`
	Source  string `json:"sourcePath"`
	Archive string `json:"archivePath"`
}
type gatewayArchiveRoot struct {
	Root string `json:"archiveRoot"`
}
type gatewayConfigPaths struct {
	Config string `json:"configPath"`
	Source string `json:"configSourcePath"`
	State  string `json:"stateDir"`
}
type gatewayArchiveHeader struct {
	gatewayArchiveRoot
	PostgresSnapshots []struct{}         `json:"postgresSnapshots"`
	Paths             gatewayConfigPaths `json:"paths"`
	Options           struct {
		OnlyConfig *bool `json:"onlyConfig"`
	} `json:"options"`
}

type gatewayCoveredPaths struct {
	gatewayConfigPaths
	Workspaces []string `json:"workspaceDirs"`
	OAuth      string   `json:"oauthDir"`
	Agents     []struct {
		ID     string `json:"agentId"`
		Source string `json:"sourcePath"`
	} `json:"agentRoots"`
}

type gatewayArchiveOwnership struct {
	gatewayArchiveRoot
	Options struct {
		IncludeWorkspace bool `json:"includeWorkspace"`
	} `json:"options"`
	Assets  []gatewayConfigAsset `json:"assets"`
	Skipped []struct {
		Kind      string `json:"kind"`
		Source    string `json:"sourcePath"`
		Reason    string `json:"reason"`
		CoveredBy string `json:"coveredBy"`
	} `json:"skipped"`
}

// Settings preview interprets coverage only for declared includes. Do not
// make check or settings depend on fields used only by workspace review.
type importManifest struct {
	gatewayArchiveOwnership
	Paths gatewayCoveredPaths `json:"paths"`
}

func (m gatewayArchiveRoot) payload(source string) string {
	return m.Root + "/payload/posix" + source
}

// The verifier retains a record per tar member and indexes their paths. Bound the
// entire inventory, not just the manifest or files an operator might select.
const maxGatewayArchiveEntries = 16_384

// The verifier reopens a pathname. Stage once so a replacement at the original
// path cannot change the settings between verification and projection.
func verifyImportSnapshot(ctx context.Context, archive string, readConfig bool) (string, map[string]any, error) {
	var config map[string]any
	version, err := withImportSnapshot(ctx, archive, nil, func(staged string, header gatewayArchiveHeader, data []byte) error {
		if !readConfig {
			return nil
		}
		var err error
		config, _, err = readGatewayConfig(ctx, staged, header, data, true)
		return err
	})
	if err != nil {
		return "", nil, err
	}
	return version, config, nil
}

func withImportSnapshot(ctx context.Context, archive string, index *reviewArchiveIndex, inspect func(string, gatewayArchiveHeader, []byte) error) (string, error) {
	version, err := inspectImportSnapshot(ctx, archive, index, false, inspect)
	if err != nil {
		return "", err
	}
	// Local preparation can be canceled while the staged copy is being removed.
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return version, nil
}

// Secure remote transfers use the same stock verifier and inventory scan as
// local preparation, but only from a descriptor-checked source and scratch root.
func inspectImportSnapshot(ctx context.Context, archive string, index *reviewArchiveIndex, protected bool, inspect func(string, gatewayArchiveHeader, []byte) error) (version string, err error) {
	tempRoot, err := filepath.Abs(os.TempDir())
	if err != nil {
		return "", errors.New("cannot resolve the local temporary directory for backup staging")
	}
	if protected {
		tempRoot, err = protectedImportScratch(tempRoot)
		if err != nil {
			return "", err
		}
	}
	dir, err := os.MkdirTemp(tempRoot, "occ-import-*")
	if err != nil {
		return "", errors.New("cannot create private backup staging")
	}
	defer func() {
		if os.RemoveAll(dir) != nil {
			version = ""
			err = errors.New("private backup cleanup failed; inspect the local temporary directory before retrying")
		}
	}()
	staged := filepath.Join(dir, "backup.tar.gz")
	if err := stageGatewayArchive(ctx, archive, staged, protected); err != nil {
		return "", err
	}
	// Scan the expanded stream before the verifier can spool SQLite files.
	// Use manifest data for preparation only after the same copy passes verification.
	var manifest gatewayArchiveHeader
	if index != nil {
		index.protected = protected
		if err := os.Chmod(staged, 0400); err != nil {
			return "", errors.New("cannot protect the staged workspace backup")
		}
	}
	manifestName, manifestData, err := readIndexedGatewayEntry(ctx, staged, index, func(name string) bool {
		return strings.Count(name, "/") == 1 && path.Base(name) == "manifest.json"
	})
	if err == nil && index != nil && index.needsMemberScope {
		err = index.checkMemberScope(manifestName, manifestData)
	}
	if err != nil {
		return "", fmt.Errorf("OpenClaw could not verify the backup: local archive check failed: %w", err)
	}
	version, err = verifyGatewayBackupIn(ctx, staged, dir)
	if err != nil {
		return "", err
	}
	if json.Unmarshal(manifestData, &manifest) != nil || manifest.Options.OnlyConfig == nil || *manifest.Options.OnlyConfig || manifest.Root == "" || manifest.Root+"/manifest.json" != manifestName {
		return "", errors.New("create a full OpenClaw backup with openclaw backup create --verify, without --only-config")
	}
	// A missing inventory can hide legacy PostgreSQL snapshots. Require the
	// verified manifest to explicitly describe a SQLite-only source in every mode.
	if manifest.PostgresSnapshots == nil || len(manifest.PostgresSnapshots) != 0 {
		return "", errors.New("use a full SQLite-only backup with an explicit empty PostgreSQL snapshot inventory")
	}
	return version, inspect(staged, manifest, manifestData)
}

// The second result is true only for a verified include graph. A plain root
// cannot vouch for additional config declarations during instruction review.
func readGatewayConfig(ctx context.Context, staged string, manifest gatewayArchiveHeader, manifestData []byte, resolveIncludes bool) (map[string]any, bool, error) {
	source := manifest.Paths.Source
	if source == "" {
		source = manifest.Paths.Config
	}
	if !path.IsAbs(source) || path.Clean(source) != source || strings.Contains(source, "\\") {
		return nil, false, errors.New("settings preview requires a backup with an absolute POSIX configuration path")
	}
	target := manifest.payload(source)
	_, data, err := readGatewayEntry(ctx, staged, func(name string) bool { return name == target })
	if err != nil {
		return nil, false, err
	}
	var config map[string]any
	if json.Unmarshal(data, &config) != nil || config == nil {
		if !resolveIncludes {
			return nil, false, errWorkspaceConfig
		}
		return nil, false, errors.New("settings preview requires a strict JSON configuration object")
	}
	if hasConfigInclude(config) {
		if !resolveIncludes {
			return nil, false, errWorkspaceConfig
		}
		var m importManifest
		if json.Unmarshal(manifestData, &m) != nil {
			return nil, false, errConfigProvenance
		}
		config, err = readArchivedIncludes(ctx, staged, m, source, data)
		if err != nil {
			return nil, false, err
		}
		return config, true, nil
	}
	return config, false, nil
}

func hasConfigInclude(value any) bool {
	switch v := value.(type) {
	case map[string]any:
		for key, child := range v {
			if key == "$include" || hasConfigInclude(child) {
				return true
			}
		}
	case []any:
		for _, child := range v {
			if hasConfigInclude(child) {
				return true
			}
		}
	}
	return false
}

func stageGatewayArchive(ctx context.Context, archive, staged string, protected bool) error {
	const maxArchiveBytes = 1 << 30
	info, err := os.Lstat(archive)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxArchiveBytes {
		return errors.New("select a regular backup file of at most 1 GiB, not a link")
	}
	in, err := openImportArchive(archive, protected)
	if err != nil {
		return errors.New("cannot open the local backup")
	}
	defer in.Close()
	opened, err := in.Stat()
	if err != nil || !opened.Mode().IsRegular() || !os.SameFile(info, opened) {
		return errors.New("the local backup changed before staging")
	}
	stop := context.AfterFunc(ctx, func() { _ = in.Close() })
	defer stop()
	out, err := os.OpenFile(staged, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return errors.New("cannot create the private backup copy")
	}
	n, err := io.Copy(out, io.LimitReader(in, maxArchiveBytes+1))
	closeErr := out.Close()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil || closeErr != nil || n != info.Size() {
		return errors.New("cannot stage the complete backup; check space and retry with a stable archive")
	}
	return nil
}

func readGatewayEntry(ctx context.Context, staged string, matches func(string) bool) (string, []byte, error) {
	return readIndexedGatewayEntry(ctx, staged, nil, matches)
}

func readIndexedGatewayEntry(ctx context.Context, staged string, index *reviewArchiveIndex, matches func(string) bool) (string, []byte, error) {
	var found string
	var data []byte
	err := scanGatewayArchive(ctx, staged, index != nil, func(h *tar.Header, r io.Reader) error {
		if index != nil {
			if err := index.add(h); err != nil {
				return err
			}
		}
		if !matches(h.Name) {
			return nil
		}
		if found != "" || h.Typeflag != tar.TypeReg || h.Size > maxGatewayConfigBytes {
			return errors.New("expected one regular manifest and one regular configuration, each at most 1 MiB")
		}
		found = h.Name
		var err error
		data, err = io.ReadAll(r)
		if err != nil {
			return errors.New("cannot read the archived manifest or configuration")
		}
		return nil
	})
	if err == nil && found == "" {
		err = errors.New("backup lacks the declared configuration or manifest")
	}
	return found, data, err
}

func scanGatewayMembers(ctx context.Context, staged string, visit func(*tar.Header, io.Reader) error) error {
	return scanGatewayArchive(ctx, staged, false, visit)
}

func scanGatewayArchive(ctx context.Context, staged string, strictEnd bool, visit func(*tar.Header, io.Reader) error) error {
	file, err := os.Open(staged)
	if err != nil {
		return errors.New("cannot read the private backup copy")
	}
	defer file.Close()
	stop := context.AfterFunc(ctx, func() { _ = file.Close() })
	defer stop()
	stream, err := gzip.NewReader(file)
	if err != nil {
		return errors.New("select a complete gzip backup")
	}
	defer stream.Close()
	const maxScanBytes = 4 << 30
	scan := &io.LimitedReader{R: stream, N: maxScanBytes + 1}
	reader := tar.NewReader(scan)
	entries := 0
	// tar.Reader also returns EOF for a missing or partial end marker. Only
	// workspace review requires precisely two zero blocks after the last padded member.
	var endOfMember int64
	for {
		header, err := reader.Next()
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if scan.N == 0 {
			return errors.New("backup exceeds the 4 GiB archive scan limit")
		}
		if err == io.EOF {
			if strictEnd && maxScanBytes+1-scan.N != endOfMember+1024 {
				return errWorkspaceTerminator
			}
			break
		}
		if err != nil {
			return errors.New("cannot scan the backup archive")
		}
		entries++
		if entries > maxGatewayArchiveEntries {
			return fmt.Errorf("backup exceeds the archive limit of %d entries; select a smaller full backup", maxGatewayArchiveEntries)
		}
		if strictEnd {
			const block = 512
			endOfMember = maxScanBytes + 1 - scan.N + ((header.Size+block-1)/block)*block
		}
		if err := visit(header, reader); err != nil {
			return err
		}
	}
	// A tar end marker can precede more compressed data. Charge that data too
	// and let the gzip reader check its trailer before returning any contents.
	if strictEnd {
		var extra [1]byte
		if n, err := io.ReadFull(scan, extra[:]); n != 0 || err != io.EOF {
			return errWorkspaceTerminator
		}
	}
	if _, err := io.Copy(io.Discard, scan); err != nil || scan.N == 0 {
		return errors.New("invalid gzip stream or more than 4 GiB of expanded backup data")
	}
	return nil
}
