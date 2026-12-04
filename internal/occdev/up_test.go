//go:build darwin || dragonfly || freebsd || linux || netbsd || openbsd

package occdev

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestWaitReadyRetriesOnlySettledComposeFailures(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path != "/api/auth/session" {
			http.NotFound(w, req)
		}
	}))
	defer api.Close()
	for _, tc := range []struct {
		name      string
		unsettled bool
	}{
		{"unsettled", true},
		{"transient", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			fakeEngine(t, "docker", `"compose "*" exec -T worker-kubernetes node scripts/production-healthcheck.ts worker ready")
  if [ ! -f "$PROBED" ]; then echo probe > "$PROBED"; exit 42; fi
  echo probe >> "$PROBED" ;;
`)
			r := newRunner(Options{Repository: dir})
			r.engine = "docker"
			r.env["PROBED"] = filepath.Join(dir, "probed")
			r.env["OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS"] = "5"
			// Model an unconfirmed drain without leaving a real process behind.
			// The same failing worker probe succeeds on retry if retry is safe.
			r.composeUnsettled.Store(tc.unsettled)
			err := r.waitReady(context.Background(), &developmentState{directory: dir, ComposeProject: "occ-dev-ready"}, api.URL, 5*time.Second)
			wantProbes := "probe\nprobe\n"
			if tc.unsettled {
				wantProbes = "probe\n"
				var exit *exec.ExitError
				if !errors.As(err, &exit) || exit.ExitCode() != 42 {
					t.Fatalf("want original worker probe error, got %v", err)
				}
			} else if err != nil {
				t.Fatalf("transient worker failure should recover: %v", err)
			}
			if got, err := os.ReadFile(r.env["PROBED"]); err != nil || string(got) != wantProbes {
				t.Fatalf("worker probes = %q, %v, want %q", got, err, wantProbes)
			}
		})
	}
}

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
"ps --all --quiet --filter "*" --filter label=com.docker.compose.service=migrate --filter label=com.docker.compose.oneoff=False") echo migrate-id ;;
"ps --all --quiet --filter "*" --filter label=com.docker.compose.service=bootstrap --filter label=com.docker.compose.oneoff=False") echo bootstrap-id ;;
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
"exec k3d-occ-dev-hybrid-server-0 nslookup registry-1.docker.io") ;;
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

func TestComposeKubernetesPreflightGatesNodeOnCodexVerificationMode(t *testing.T) {
	for _, tc := range []struct {
		name           string
		mode           string
		want           string
		wantDockerCall bool
	}{
		{name: "default requires node", mode: "", want: "node is required on PATH"},
		{name: "workspace-write requires node", mode: "workspace-write", want: "node is required on PATH"},
		{name: "danger-full-access skips node", mode: "danger-full-access", want: "a running docker container engine with its Compose provider is required", wantDockerCall: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			state := filepath.Join(root, "state")
			for _, key := range []string{"OCC_AUTH_COOKIE_DOMAIN", "OCC_DEVELOPMENT_AUTH_COOKIE_DOMAIN"} {
				t.Setenv(key, "")
				if err := os.Unsetenv(key); err != nil {
					t.Fatal(err)
				}
			}
			for _, key := range []string{"OCC_DEVELOPMENT_SIGN_IN", "DOCKER_CONTEXT", "OCC_DEVELOPMENT_PROTECTED_EGRESS", "OCC_DEVELOPMENT_CHANNEL_EGRESS"} {
				t.Setenv(key, "")
			}
			for key, value := range map[string]string{
				"OCC_DEVELOPMENT_COMPUTE_DRIVER":          "kubernetes",
				"OCC_DEVELOPMENT_CONTROL_PLANE":           "compose",
				"OCC_DEVELOPMENT_SANDBOX_DRIVER":          "none",
				"OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE": tc.mode,
				"OCC_DEVELOPMENT_STATE_DIRECTORY":         state,
				"OCC_DEVELOPMENT_KUBERNETES_CLUSTER":      "occ-dev-node",
				"OCC_DEVELOPMENT_CONTAINER_ENGINE":        "docker",
				"DOCKER_HOST":                             "unix:///fixture/docker.sock",
				"OPENCLAW_DEV_PORT":                       "3000",
				"OCC_DEVELOPMENT_KUBERNETES_API_PORT":     "6443",
				"OCC_DEVELOPMENT_BROWSER_PORT":            "8443",
			} {
				t.Setenv(key, value)
			}
			t.Setenv("PATH", t.TempDir())
			commands := fakeProfileCommands(t, map[string]string{
				"k3d":     "",
				"kubectl": "",
				"docker":  `"version --format {{json .Server}}") exit 1 ;;`,
			})
			err := Up(context.Background(), Options{Repository: root})
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("got %v, want substring %q", err, tc.want)
			}
			calls := commands()
			if tc.wantDockerCall {
				if len(calls) != 1 || calls[0] != "docker version --format {{json .Server}}" {
					t.Fatalf("expected preflight to advance to engine check without node, got %v", calls)
				}
			} else if len(calls) != 0 {
				t.Fatalf("ran unexpected tool before preflight finished: %v", calls)
			}
			if _, statErr := os.Stat(state); !os.IsNotExist(statErr) {
				t.Fatalf("preflight created state directory: %v", statErr)
			}
		})
	}
}
