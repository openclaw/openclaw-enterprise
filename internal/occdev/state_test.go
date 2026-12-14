package occdev

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestValidateClusterNameExplainsTheRequiredPrefix(t *testing.T) {
	for _, name := range []string{"occ-dev-example", "occ-dev-0abc-1"} {
		if err := validateClusterName(name); err != nil {
			t.Fatalf("validateClusterName(%q) = %v", name, err)
		}
	}
	for _, name := range []string{"oce-dogfood", "occ-dev-", "occ-dev-Upper", "occ-dev-" + strings.Repeat("a", 56)} {
		err := validateClusterName(name)
		if err == nil {
			t.Fatalf("validateClusterName(%q) accepted an invalid name", name)
		}
		for _, want := range []string{"OCC_DEVELOPMENT_KUBERNETES_CLUSTER", `"` + name + `"`, "occ-dev-", "32"} {
			if !strings.Contains(err.Error(), want) {
				t.Fatalf("validateClusterName(%q) error %q does not mention %q", name, err, want)
			}
		}
	}
}

func TestStateDirectoryRejectsPathListSeparatorAndAtSign(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	repo := filepath.Join(root, "repo")
	if err := os.Mkdir(repo, 0o700); err != nil {
		t.Fatal(err)
	}

	valid := filepath.Join(root, "state-ok")
	if got, err := stateDirectory(valid, repo, false); err != nil || got != valid {
		t.Fatalf("stateDirectory(%q, false) = %q, %v; want %q, nil", valid, got, err, valid)
	}

	sep := string(os.PathListSeparator)
	for _, tc := range []struct {
		name string
		raw  string
		want string
	}{
		{"path list separator in leaf", filepath.Join(root, "a"+sep+"b"), fmt.Sprintf("%q", os.PathListSeparator)},
		{"path list separator in parent", filepath.Join(root, "a"+sep+"b", "state"), "KUBECONFIG"},
		{"at sign in leaf", filepath.Join(root, "state@server"), `'@'`},
		{"at sign in parent", filepath.Join(root, "dir@1", "state"), "k3d volume"},
	} {
		t.Run("explicit/"+tc.name, func(t *testing.T) {
			if _, err := stateDirectory(tc.raw, repo, false); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("stateDirectory(%q, false) error = %v, want substring %q", tc.raw, err, tc.want)
			}
		})
	}

	for _, tc := range []struct {
		name   string
		suffix string
		want   string
	}{
		{"path list separator", "tmp" + sep + "bad", "KUBECONFIG"},
		{"at sign", "tmp@bad", "k3d volume"},
	} {
		t.Run("default-tmpdir/"+tc.name, func(t *testing.T) {
			badTmp := filepath.Join(root, tc.suffix)
			if err := os.Mkdir(badTmp, 0o700); err != nil {
				t.Fatal(err)
			}
			t.Setenv("TMPDIR", badTmp)
			if _, err := stateDirectory("", repo, false); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("stateDirectory(\"\", false) with TMPDIR=%q error = %v, want substring %q", badTmp, err, tc.want)
			}
		})
	}

	// Pre-existing private state directories containing ':' or '@' remain
	// reachable with existing=true so occ dev down can still clean them up.
	for _, leaf := range []string{"legacy" + sep + "state", "legacy@state"} {
		legacy := filepath.Join(root, leaf)
		if err := os.Mkdir(legacy, 0o700); err != nil {
			t.Fatal(err)
		}
		if got, err := stateDirectory(legacy, repo, true); err != nil || got != legacy {
			t.Fatalf("stateDirectory(%q, true) = %q, %v; want %q, nil", legacy, got, err, legacy)
		}
	}
}
