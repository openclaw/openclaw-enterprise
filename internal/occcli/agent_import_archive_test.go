package occcli

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

// Use the published limit with header-only members, not a configurable or
// test-only limit. A missing verifier distinguishes a completed preflight
// from a local inventory refusal without faking a successful backup report.
func TestGatewayImportArchiveEntryLimit(t *testing.T) {
	const limit = 16_384
	t.Setenv("PATH", t.TempDir())
	for _, count := range []int{limit - 1, limit, limit + 1} {
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			scratch := t.TempDir()
			archive := filepath.Join(t.TempDir(), "inventory.tar.gz")
			for _, key := range []string{"TMPDIR", "TMP", "TEMP"} {
				t.Setenv(key, scratch)
			}
			writeGatewayInventory(t, archive, count)
			for _, index := range []*reviewArchiveIndex{nil, {entries: make(map[string]reviewEntry)}} {
				_, err := withImportSnapshot(context.Background(), archive, index, nil)
				want := "install the OpenClaw CLI to verify this backup"
				if count > limit {
					want = "OpenClaw could not verify the backup: local archive check failed: backup exceeds the archive limit of 16384 entries; select a smaller full backup"
				}
				if err == nil || err.Error() != want {
					t.Fatalf("inventory of %d (workspace=%t): got %v, want %s", count, index != nil, err, want)
				}
				if index != nil && len(index.entries) != min(count, limit) {
					t.Fatal("workspace index did not receive exactly the admitted headers")
				}
				files, err := os.ReadDir(scratch)
				if err != nil || len(files) != 0 {
					t.Fatal("private archive staging was not cleaned up")
				}
			}
		})
	}
}

func writeGatewayInventory(t *testing.T, archive string, count int) {
	t.Helper()
	f, err := os.Create(archive)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := f.Close(); err != nil {
			t.Error(err)
		}
	}()
	z := gzip.NewWriter(f)
	w := tar.NewWriter(z)
	for i := range count {
		header := tar.Header{Name: fmt.Sprintf("backup/item-%05d", i), Typeflag: tar.TypeReg, Mode: 0600}
		switch {
		case i == 0:
			header.Name = "backup/"
			header.Typeflag = tar.TypeDir
		case i == 1:
			header.Name = "backup/manifest.json"
		case i%2 == 0:
			header.Name += "/"
			header.Typeflag = tar.TypeDir
		}
		if err := w.WriteHeader(&header); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
}
