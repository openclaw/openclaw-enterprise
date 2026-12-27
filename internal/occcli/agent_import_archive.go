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

// The verifier retains a record per tar member and indexes their paths. Bound the
// entire inventory, not just the manifest or files an operator might select.
const maxGatewayArchiveEntries = 16_384

// The verifier reopens a pathname. Bound and verify the same private copy,
// even if the operator replaces the original during a check.
func verifyLocalGatewayBackup(ctx context.Context, archive string) (version string, err error) {
	// A relative TMPDIR is relative to OCC, not to the verifier's private cwd.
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
	// Bound the expanded stream before the verifier can spool SQLite files.
	// Do not interpret the captured manifest until verification succeeds.
	name, data, err := readGatewayEntry(ctx, staged, func(name string) bool {
		return strings.Count(name, "/") == 1 && path.Base(name) == "manifest.json"
	})
	if err != nil {
		return "", fmt.Errorf("OpenClaw could not verify the backup: local archive check failed: %w", err)
	}
	version, err = verifyGatewayBackupIn(ctx, staged, dir)
	if err != nil {
		return "", err
	}
	// A configuration-only backup can have an empty but verified SQLite inventory.
	var manifest struct {
		Root    string `json:"archiveRoot"`
		Options struct {
			OnlyConfig *bool `json:"onlyConfig"`
		} `json:"options"`
	}
	if json.Unmarshal(data, &manifest) != nil || manifest.Root == "" || manifest.Root+"/manifest.json" != name || manifest.Options.OnlyConfig == nil || *manifest.Options.OnlyConfig {
		return "", errors.New("create a full OpenClaw backup with openclaw backup create --verify, without --only-config")
	}
	return version, nil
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
	file, err := os.Open(staged)
	if err != nil {
		return "", nil, errors.New("cannot read the private backup copy")
	}
	defer file.Close()
	stop := context.AfterFunc(ctx, func() { _ = file.Close() })
	defer stop()
	stream, err := gzip.NewReader(file)
	if err != nil {
		return "", nil, errors.New("select a gzip backup")
	}
	defer stream.Close()
	const maxScanBytes = 4 << 30
	scan := &io.LimitedReader{R: stream, N: maxScanBytes + 1}
	reader := tar.NewReader(scan)
	var found string
	var data []byte
	entries := 0
	for {
		header, err := reader.Next()
		if ctx.Err() != nil {
			return "", nil, ctx.Err()
		}
		if scan.N == 0 {
			return "", nil, errors.New("backup exceeds the 4 GiB archive scan limit")
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return "", nil, errors.New("cannot scan the backup archive")
		}
		entries++
		if entries > maxGatewayArchiveEntries {
			return "", nil, fmt.Errorf("backup exceeds the archive limit of %d entries; select a smaller full backup", maxGatewayArchiveEntries)
		}
		if !matches(header.Name) {
			continue
		}
		if found != "" || header.Typeflag != tar.TypeReg || header.Size > 1<<20 {
			return "", nil, errors.New("expected one regular backup manifest of at most 1 MiB")
		}
		found = header.Name
		data, err = io.ReadAll(reader)
		if err != nil {
			return "", nil, errors.New("cannot read the backup manifest")
		}
	}
	// A tar end marker can precede more compressed data. Charge that data too
	// and let the gzip reader check its trailer before returning any contents.
	if _, err := io.Copy(io.Discard, scan); err != nil || scan.N == 0 {
		return "", nil, errors.New("invalid gzip stream or more than 4 GiB of expanded backup data")
	}
	if found == "" {
		return "", nil, errors.New("backup lacks a manifest")
	}
	return found, data, nil
}
