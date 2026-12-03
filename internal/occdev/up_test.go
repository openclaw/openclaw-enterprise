//go:build darwin || dragonfly || freebsd || linux || netbsd || openbsd

package occdev

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"
)

func TestComposeKubernetesClusterCreateDisablesImageGCAndRollbackVerifiesImageVolume(t *testing.T) {
	for _, tc := range []struct {
		name          string
		volumeOutput  string
		wantPreserved bool
		wantErr       string
	}{
		{
			name:          "leaked image volume preserves state directory",
			volumeOutput:  "echo k3d-occ-dev-hybrid-images",
			wantPreserved: true,
			wantErr:       "k3d image volume k3d-occ-dev-hybrid-images remains",
		},
		{
			name:          "unconfirmed image volume preserves state directory",
			volumeOutput:  "exit 8",
			wantPreserved: true,
			wantErr:       "cannot confirm k3d image volume absence for k3d-occ-dev-hybrid-images",
		},
		{
			name:          "absent image volume removes state directory",
			volumeOutput:  "",
			wantPreserved: false,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			commands := composeAPIPortCollisionFixture(t, "", "4000", "3000", map[string]string{
				"docker": `
"compose "*" config --quiet") ;;
"compose "*" build bootstrap"|"compose "*" up --no-start --no-build --no-deps bootstrap") ;;
"compose "*" ps --all --quiet bootstrap") echo bootstrap-id ;;
"ps --all --quiet --filter "*" --filter label=com.docker.compose.service=migrate "*) echo migrate-id ;;
"ps --all --quiet --filter "*" --filter label=com.docker.compose.service=bootstrap "*) echo bootstrap-id ;;
"inspect --format "*" bootstrap-id")
  case "$*" in
  *State.Status*) echo exited ;;
  *State.ExitCode*) echo 0 ;;
  *) echo '{"image":"controller","user":"1000:1000"}' ;;
  esac ;;
"inspect --format "*" migrate-id")
  case "$*" in
  *State.Status*) echo exited ;;
  *State.ExitCode*) echo 0 ;;
  esac ;;
"run "*" -p "*) echo '[1000,1000]' ;;
"run "*" CHOWN "*) ;;
"compose "*" build postgres migrate bootstrap"|"compose "*" up --no-build -d postgres migrate bootstrap") ;;
"exec k3d-occ-dev-hybrid-server-0 nslookup "*) ;;
"compose "*" stop controller worker-kubernetes") ;;
"compose "*" down --volumes") ;;
"volume ls --filter label=k3d.cluster=occ-dev-hybrid --format {{.Name}}") ` + tc.volumeOutput + ` ;;
`,
				"k3d": `
"cluster create "*) ;;
"kubeconfig get occ-dev-hybrid") exit 41 ;;
"cluster delete occ-dev-hybrid") ;;
`,
			})
			t.Setenv("OCC_DEVELOPMENT_KUBERNETES_CLUSTER", "occ-dev-hybrid")
			t.Setenv("OCC_DEVELOPMENT_K3D_DNS_RESOLVER", "k3d")
			t.Setenv("OCC_DEVELOPMENT_KEEP_ON_FAILURE", "")
			stateDir := os.Getenv("OCC_DEVELOPMENT_STATE_DIRECTORY")

			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			err := Up(ctx, Options{Repository: os.Getenv("OCC_TEST_REPOSITORY")})
			// Fail after cluster creation so every case reaches rollback verification.
			if err == nil || !strings.Contains(err.Error(), "k3d kubeconfig get occ-dev-hybrid failed: exit status 41") {
				t.Fatalf("expected kubeconfig export failure to trigger rollback, got %v; commands: %v", err, commands())
			}

			var createCmd string
			for _, cmd := range commands() {
				if strings.HasPrefix(cmd, "k3d cluster create ") {
					createCmd = cmd
					break
				}
			}
			for _, wantArg := range []string{
				"--k3s-arg --kubelet-arg=image-gc-high-threshold=100@server:*",
				"--k3s-arg --kubelet-arg=image-gc-low-threshold=99@server:*",
			} {
				if !strings.Contains(createCmd, wantArg) {
					t.Errorf("k3d cluster create command %q missing %q", createCmd, wantArg)
				}
			}

			if tc.wantPreserved {
				if !strings.Contains(err.Error(), "rollback incomplete; preserving "+stateDir) || !strings.Contains(err.Error(), tc.wantErr) {
					t.Errorf("error = %v, want rollback incomplete containing %q", err, tc.wantErr)
				}
				if _, readErr := readState(stateDir); readErr != nil {
					t.Errorf("expected state directory %s to be preserved, readState = %v", stateDir, readErr)
				}
			} else {
				if strings.Contains(err.Error(), "rollback incomplete") {
					t.Errorf("unexpected rollback incomplete error: %v", err)
				}
				if _, statErr := os.Stat(stateDir); !os.IsNotExist(statErr) {
					t.Errorf("expected state directory %s to be removed, stat = %v", stateDir, statErr)
				}
			}
		})
	}
}
