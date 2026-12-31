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

// Interpret workspace coverage only when resolving includes, not in --check.
type importManifest struct {
	gatewayArchiveRoot
	Paths struct {
		gatewayConfigPaths
		Workspaces []string `json:"workspaceDirs"`
		OAuth      string   `json:"oauthDir"`
		Agents     []struct {
			ID     string `json:"agentId"`
			Source string `json:"sourcePath"`
		} `json:"agentRoots"`
	} `json:"paths"`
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

func (m gatewayArchiveRoot) payload(source string) string {
	return m.Root + "/payload/posix" + source
}

// The verifier retains a record per tar member and indexes their paths. Bound the
// entire inventory, not just the manifest or files an operator might select.
const maxGatewayArchiveEntries = 16_384

// The verifier reopens a pathname. Stage once so a replacement at the original
// path cannot change the settings between verification and projection.
func verifyImportSnapshot(ctx context.Context, archive string, readConfig bool) (version string, config map[string]any, err error) {
	// A relative TMPDIR is relative to OCC, not to the verifier's private cwd.
	tempRoot, err := filepath.Abs(os.TempDir())
	if err != nil {
		return "", nil, errors.New("cannot resolve the local temporary directory for backup staging")
	}
	dir, err := os.MkdirTemp(tempRoot, "occ-import-*")
	if err != nil {
		return "", nil, errors.New("cannot create private backup staging")
	}
	defer func() {
		if os.RemoveAll(dir) != nil {
			version, config = "", nil
			err = errors.New("private backup cleanup failed; inspect the local temporary directory before retrying")
		}
	}()
	staged := filepath.Join(dir, "backup.tar.gz")
	if err := stageGatewayArchive(ctx, archive, staged); err != nil {
		return "", nil, err
	}
	// Scan the expanded stream before the verifier can spool SQLite files.
	// Interpret only the manifest from the copy that passes verification.
	var manifest gatewayArchiveHeader
	manifestName, manifestData, err := readGatewayEntry(ctx, staged, func(name string) bool {
		return strings.Count(name, "/") == 1 && path.Base(name) == "manifest.json"
	})
	if err != nil {
		return "", nil, fmt.Errorf("OpenClaw could not verify the backup: local archive check failed: %w", err)
	}
	version, err = verifyGatewayBackupIn(ctx, staged, dir)
	if err != nil {
		return "", nil, err
	}
	if json.Unmarshal(manifestData, &manifest) != nil || manifest.Options.OnlyConfig == nil || *manifest.Options.OnlyConfig || manifest.Root == "" || manifest.Root+"/manifest.json" != manifestName {
		return "", nil, errors.New("create a full OpenClaw backup with openclaw backup create --verify, without --only-config")
	}
	// The stock verifier checks both engines. In older manifests the absence
	// of postgresSnapshots even permits captures inferred from archive members.
	if manifest.PostgresSnapshots == nil || len(manifest.PostgresSnapshots) != 0 {
		return "", nil, errors.New("use a full SQLite-only backup with an explicit empty PostgreSQL snapshot inventory")
	}
	if !readConfig {
		return version, nil, nil
	}
	source := manifest.Paths.Source
	if source == "" {
		source = manifest.Paths.Config
	}
	if !path.IsAbs(source) || path.Clean(source) != source || strings.Contains(source, "\\") {
		return "", nil, errors.New("settings preview requires a backup with an absolute POSIX configuration path")
	}
	target := manifest.payload(source)
	_, data, err := readGatewayEntry(ctx, staged, func(name string) bool { return name == target })
	if err != nil {
		return "", nil, err
	}
	if json.Unmarshal(data, &config) != nil || config == nil {
		return "", nil, errors.New("settings preview requires a strict JSON configuration object")
	}
	if hasConfigInclude(config) {
		var m importManifest
		if json.Unmarshal(manifestData, &m) != nil {
			return "", nil, errConfigProvenance
		}
		config, err = readArchivedIncludes(ctx, staged, m, source, data)
		if err != nil {
			return "", nil, err
		}
	}
	return version, config, nil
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

func stageGatewayArchive(ctx context.Context, archive, staged string) error {
	const maxArchiveBytes = 1 << 30
	info, err := os.Lstat(archive)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxArchiveBytes {
		return errors.New("select a regular backup file of at most 1 GiB, not a link")
	}
	in, err := os.Open(archive)
	if err != nil {
		return errors.New("cannot open the local backup")
	}
	defer in.Close()
	opened, err := in.Stat()
	if err != nil || !os.SameFile(info, opened) {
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
	var found string
	var data []byte
	err := scanGatewayMembers(ctx, staged, func(h *tar.Header, r io.Reader) error {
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
	for {
		header, err := reader.Next()
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if scan.N == 0 {
			return errors.New("backup exceeds the 4 GiB archive scan limit")
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return errors.New("cannot scan the backup archive")
		}
		entries++
		if entries > maxGatewayArchiveEntries {
			return fmt.Errorf("backup exceeds the archive limit of %d entries; select a smaller full backup", maxGatewayArchiveEntries)
		}
		if err := visit(header, reader); err != nil {
			return err
		}
	}
	// A tar end marker can precede more compressed data. Charge that data too
	// and let the gzip reader check its trailer before returning any contents.
	if _, err := io.Copy(io.Discard, scan); err != nil || scan.N == 0 {
		return errors.New("invalid gzip stream or more than 4 GiB of expanded backup data")
	}
	return nil
}
