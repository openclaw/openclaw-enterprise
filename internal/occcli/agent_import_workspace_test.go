package occcli

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"
)

// Ordinary settings scans accept tar padding; workspace review requires the
// pinned backup writer's two-block terminator exactly. Use non-aligned data
// so a member's padding cannot be mistaken for either end block.
func TestWorkspaceReviewTarTerminator(t *testing.T) {
	var archive bytes.Buffer
	w := tar.NewWriter(&archive)
	if err := w.WriteHeader(&tar.Header{Name: "backup/data", Size: 3, Mode: 0600}); err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(w, "abc"); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	data := archive.Bytes()
	for _, tc := range []struct {
		name string
		end  []byte
		ok   bool
	}{
		{"complete", data, true},
		{"missing", data[:len(data)-1024], false},
		{"one block", data[:len(data)-512], false},
		{"extra padding", append(bytes.Clone(data), make([]byte, 512)...), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var compressed bytes.Buffer
			z := gzip.NewWriter(&compressed)
			if _, err := z.Write(tc.end); err != nil {
				t.Fatal(err)
			}
			if err := z.Close(); err != nil {
				t.Fatal(err)
			}
			archive := filepath.Join(t.TempDir(), "backup.tar.gz")
			if err := os.WriteFile(archive, compressed.Bytes(), 0600); err != nil {
				t.Fatal(err)
			}
			visit := func(*tar.Header, io.Reader) error { return nil }
			if err := scanGatewayMembers(context.Background(), archive, visit); err != nil {
				t.Fatalf("ordinary scan: %v", err)
			}
			err := scanGatewayArchive(context.Background(), archive, true, visit)
			if tc.ok && err != nil || !tc.ok && !errors.Is(err, errWorkspaceTerminator) {
				t.Fatalf("workspace scan: %v", err)
			}
		})
	}
}
