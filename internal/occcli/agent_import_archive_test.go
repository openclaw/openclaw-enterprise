package occcli

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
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
			_, _, err := verifyImportSnapshot(context.Background(), archive, false)
			want := "install the OpenClaw CLI to verify this backup"
			if count > limit {
				want = "OpenClaw could not verify the backup: local archive check failed: backup exceeds the archive limit of 16384 entries; select a smaller full backup"
			}
			if err == nil || err.Error() != want {
				t.Fatalf("inventory of %d: got %v, want %s", count, err, want)
			}
			files, err := os.ReadDir(scratch)
			if err != nil || len(files) != 0 {
				t.Fatal("private archive staging was not cleaned up")
			}
		})
	}
}

// Use header-only inputs here for geometry that a POSIX stock producer will not
// normally create. The CLI fixture separately covers stock capture and consent.
func TestProtectedImportMemberScope(t *testing.T) {
	const manifest = `{"archiveRoot":"capture","schemaVersion":1,"platform":"linux","options":{"includeWorkspace":true},
	"paths":{"stateDir":"/.openclaw","configPath":"/.openclaw/openclaw.json","configSourcePath":"/.openclaw/openclaw.json",
	"oauthDir":"/.openclaw/credentials","workspaceDirs":["/.openclaw/workspace"],"agentRoots":[{"agentId":"main","sourcePath":"/.openclaw/agents/main/agent"}]},
	"assets":[{"kind":"state","sourcePath":"/.openclaw","archivePath":"capture/payload/posix/.openclaw"}],
	"skipped":[{"kind":"workspace","sourcePath":"/.openclaw/workspace","reason":"covered","coveredBy":"/.openclaw"}]}`
	const state = "capture/payload/posix/.openclaw/"
	// docs/ plus four ASCII directories uses 1,009 relative code points.
	// The last directory already exceeds the old full archive-name limit.
	deep := func(root string, leaves ...string) []string {
		dirs := []string{root}
		for range 4 {
			root += strings.Repeat("a", 250) + "/"
			dirs = append(dirs, root)
		}
		for _, leaf := range leaves {
			dirs = append(dirs, root+leaf)
		}
		return dirs
	}
	for _, tc := range []struct {
		name    string
		members []string
		allow   bool
	}{
		{"omitted descendants", []string{"workspace/領収書/", "workspace/領収書/mai.txt"}, true},
		{"relative 1024 code points", deep("workspace/docs/", strings.Repeat("🦊", 15)), true},
		{"relative 1025 code points", deep("workspace/docs/", strings.Repeat("🦊", 16)), false},
		{"long ASCII copy candidate", deep("workspace/docs/", "été", "report.txt"), false},
		{"unneeded long ASCII directory", deep("workspace/docs/", "été", "other/"), false},
		{"long folded aliases", deep("workspace/docs/", "Straßeé", "STRASSEé"), false},
		{"long outside workspace", deep("credentials/", "été"), false},
		{"outside workspace", []string{"credentials/", "credentials/été.txt"}, false},
		{"workspace lookalike", []string{"logs/", "logs/workspace/", "logs/workspace/été.txt"}, false},
		{"file as directory", []string{"workspace/Café", "workspace/café/mai.txt"}, false},
		{"folded directory and file", []string{"workspace/Straße/", "workspace/Straße/mai.txt", "workspace/STRASSE"}, false},
		{"inexact parent", []string{"workspace/Été/", "workspace/été/mai.txt"}, false},
		{"decomposed", []string{"workspace/cafe\u0301.txt"}, false},
		{"format control", []string{"workspace/été\u2060.txt"}, false},
		{"trailing dot", []string{"workspace/été./", "workspace/été./mai.txt"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			index := reviewArchiveIndex{protected: true, entries: make(map[string]reviewEntry)}
			var err error
			for _, rel := range append([]string{"", "workspace/"}, tc.members...) {
				h := tar.Header{Name: state + rel, Typeflag: tar.TypeReg}
				if strings.HasSuffix(h.Name, "/") {
					h.Typeflag = tar.TypeDir
				}
				if err = index.add(&h); err != nil {
					break
				}
			}
			if err == nil {
				err = index.checkMemberScope("capture/manifest.json", []byte(manifest))
			}
			if tc.allow != (err == nil) {
				t.Errorf("allow=%v: %v", tc.allow, err)
			}
		})
	}
}

// The protected exception does not widen ASCII file admission. Offline review
// keeps its full-name limit even for directories that could be ancestors.
func TestImportArchiveFullNameLimit(t *testing.T) {
	name := strings.Repeat(strings.Repeat("a", 255)+"/", 3) + strings.Repeat("b", 254) + "/c"
	for _, tc := range []struct {
		protected bool
		kind      byte
	}{
		{false, tar.TypeReg}, {true, tar.TypeReg}, {false, tar.TypeDir},
	} {
		index := reviewArchiveIndex{protected: tc.protected, entries: make(map[string]reviewEntry)}
		if err := index.add(&tar.Header{Name: name, Typeflag: tc.kind}); err != nil {
			t.Errorf("1,024-byte name: %v", err)
		}
		if index.add(&tar.Header{Name: name + "d", Typeflag: tc.kind}) == nil {
			t.Error("accepted a 1,025-byte name")
		}
	}
}

// Trees over the offline budget remain structurally valid. Header sizes
// suffice here; the CLI contract separately verifies a stock capture.
func TestOfflineWorkspaceBudget(t *testing.T) {
	var m workspaceManifest
	m.Root, m.Paths.State = "capture", "/.openclaw"
	state := m.payload(m.Paths.State)
	workspace := state + "/workspace"
	const mib = 1 << 20
	for _, tc := range []struct {
		name  string
		count int
		kind  byte
		size  int64
		allow bool
	}{
		{"1024 directories", 1024, tar.TypeDir, 0, true},
		{"1025 directories", 1025, tar.TypeDir, 0, false},
		{"1 MiB file", 1, tar.TypeReg, mib, true},
		{"oversized file", 1, tar.TypeReg, mib + 1, false},
		{"16 MiB total", 16, tar.TypeReg, mib, true},
		{"17 MiB total", 17, tar.TypeReg, mib, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			index := reviewArchiveIndex{entries: map[string]reviewEntry{}}
			add := func(name string, kind byte, size int64) {
				t.Helper()
				if err := index.add(&tar.Header{Name: name, Typeflag: kind, Size: size}); err != nil {
					t.Fatal(err)
				}
			}
			add(state, tar.TypeDir, 0)
			add(workspace, tar.TypeDir, 0)
			add(state+"/other.bin", tar.TypeReg, mib+1) // Outside the workspace budget.
			for i := range tc.count {
				add(fmt.Sprintf("%s/item-%d", workspace, i), tc.kind, tc.size)
			}
			if err := index.checkTree(m, workspace); err != nil {
				t.Fatalf("valid workspace structure rejected: %v", err)
			}
			err := index.checkOfflineWorkspaceBudget(workspace)
			if tc.allow != (err == nil) {
				t.Fatalf("offline budget: allow=%v, error=%v", tc.allow, err)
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
