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

type importManifest struct {
	Root  string `json:"archiveRoot"`
	Paths struct {
		Config         string   `json:"configPath"`
		Source         string   `json:"configSourcePath"`
		State          string   `json:"stateDir"`
		OAuth          string   `json:"oauthDir"`
		SharedDatabase string   `json:"sharedDatabaseSourcePath"`
		Workspaces     []string `json:"workspaceDirs"`
		Agents         []struct {
			ID     string `json:"agentId"`
			Source string `json:"sourcePath"`
		} `json:"agentRoots"`
	} `json:"paths"`
	Options struct {
		OnlyConfig       *bool `json:"onlyConfig"`
		IncludeWorkspace bool  `json:"includeWorkspace"`
	} `json:"options"`
	Schema   int    `json:"schemaVersion"`
	Platform string `json:"platform"`
	Assets   []struct {
		Kind    string `json:"kind"`
		Source  string `json:"sourcePath"`
		Archive string `json:"archivePath"`
	} `json:"assets"`
	Skipped []struct {
		Kind      string `json:"kind"`
		Source    string `json:"sourcePath"`
		Reason    string `json:"reason"`
		CoveredBy string `json:"coveredBy"`
	} `json:"skipped"`
	Postgres  []struct{} `json:"postgresSnapshots"`
	Snapshots []struct {
		Role   string `json:"role"`
		Agent  string `json:"agentId"`
		Source string `json:"sourcePath"`
	} `json:"sqliteSnapshots"`
}

func (m importManifest) payload(source string) string { return m.Root + "/payload/posix" + source }

type configReadMode uint8

const (
	plainWorkspaceConfig configReadMode = iota
	previewSettingsConfig
)

func readImportConfig(ctx context.Context, staged string, m importManifest, mode configReadMode) (map[string]any, error) {
	source := m.Paths.Source
	if source == "" {
		source = m.Paths.Config
	}
	if !path.IsAbs(source) || path.Clean(source) != source || strings.Contains(source, "\\") {
		return nil, errors.New("use a backup with an absolute POSIX configuration path")
	}
	target := m.payload(source)
	_, data, err := readGatewayEntry(ctx, staged, func(name string) bool { return name == target }, nil)
	if err != nil {
		return nil, err
	}
	var config map[string]any
	if json.Unmarshal(data, &config) != nil || config == nil {
		if mode == previewSettingsConfig {
			return nil, errors.New("settings preview requires a strict JSON configuration object")
		}
		return nil, errors.New("use one JSON configuration object without includes; consolidate the configuration before capture")
	}
	if hasConfigInclude(config) {
		if mode == previewSettingsConfig {
			return readArchivedIncludes(ctx, staged, m, source, data)
		}
		return nil, errors.New("use one JSON configuration object without includes; consolidate the configuration before capture")
	}
	return config, nil
}

// Bound the verifier's member records and path indexes before any visitor runs.
const maxGatewayArchiveEntries = 16_384

// OpenClaw verifies by pathname. Inspect only the private copy it verified;
// cleanup must succeed before the caller prints anything or contacts OCC.
func withImportSnapshot(ctx context.Context, archive string, index *reviewArchiveIndex, inspect func(string, importManifest) error) (version string, err error) {
	// Resolve TMPDIR against OCC's cwd before the child changes directory.
	tempRoot, err := filepath.Abs(os.TempDir())
	if err != nil {
		return "", errors.New("cannot resolve the local temporary directory for backup staging")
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
	if err := stageGatewayArchive(ctx, archive, staged); err != nil {
		return "", err
	}
	// Bound all archive modes before the verifier can write SQLite scratch.
	var headerCheck func(*tar.Header) error
	if index != nil {
		if err := os.Chmod(staged, 0400); err != nil {
			return "", errors.New("cannot protect the staged workspace backup")
		}
		headerCheck = index.add
	}
	manifestName, data, err := readGatewayEntry(ctx, staged, func(name string) bool {
		return strings.Count(name, "/") == 1 && path.Base(name) == "manifest.json"
	}, headerCheck)
	if err != nil {
		return "", fmt.Errorf("OpenClaw could not verify the backup: local archive check failed: %w", err)
	}
	version, err = verifyGatewayBackupIn(ctx, staged, dir)
	if err != nil {
		return "", err
	}
	var manifest importManifest
	if json.Unmarshal(data, &manifest) != nil || manifest.Options.OnlyConfig == nil || *manifest.Options.OnlyConfig || manifest.Root == "" || manifest.Root+"/manifest.json" != manifestName {
		return "", errors.New("create a full OpenClaw backup with openclaw backup create --verify, without --only-config")
	}
	if index != nil {
		if err := index.checkLayout(manifest); err != nil {
			return "", err
		}
	}
	if inspect != nil {
		err = inspect(staged, manifest)
	}
	return version, err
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

func readGatewayEntry(ctx context.Context, staged string, matches func(string) bool, check func(*tar.Header) error) (string, []byte, error) {
	var found string
	var data []byte
	err := scanGatewayArchive(ctx, staged, check != nil, func(header *tar.Header, r io.Reader) error {
		if check != nil {
			if err := check(header); err != nil {
				return err
			}
		}
		if !matches(header.Name) {
			return nil
		}
		if found != "" || header.Typeflag != tar.TypeReg || header.Size > maxGatewayConfigBytes {
			return errors.New("expected one regular manifest and one regular configuration, each at most 1 MiB")
		}
		found = header.Name
		var err error
		data, err = io.ReadAll(r)
		if err != nil {
			return errors.New("cannot read the archived manifest or configuration")
		}
		return nil
	})
	if err != nil {
		return "", nil, err
	}
	if found == "" {
		return "", nil, errors.New("backup lacks the declared configuration or manifest")
	}
	return found, data, nil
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
		return errors.New("select a gzip backup")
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
	if strictEnd {
		var extra [1]byte
		if n, err := io.ReadFull(scan, extra[:]); n != 0 || err != io.EOF {
			return errors.New("workspace review requires the backup to end at the tar terminator")
		}
	}
	if _, err := io.Copy(io.Discard, scan); err != nil || scan.N == 0 {
		return errors.New("invalid gzip stream or more than 4 GiB of expanded backup data")
	}
	return nil
}
