//go:build darwin || dragonfly || freebsd || linux || netbsd || openbsd

package occdev

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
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

const composeDatabaseCommands = `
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
`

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
				"docker": composeDatabaseCommands + `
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
			var output strings.Builder
			err := Up(ctx, Options{Repository: os.Getenv("OCC_TEST_REPOSITORY"), Out: &output})
			if strings.Contains(output.String(), "[occ-dev-progress]") {
				t.Fatal("Docker startup must not report a single Podman stage")
			}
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

func TestDockerDesktopProbeCancellationWithClosedPipes(t *testing.T) {
	// Exercise real standard descriptors in a child so SIGPIPE fails only this
	// test. Exit directly before the test runner prints to the closed pipes.
	if os.Getenv("OCC_TEST_CANCEL_DNS_PROBE") == "1" {
		developmentHostOS = "darwin"
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM)
		err := Up(ctx, Options{Repository: os.Getenv("OCC_TEST_REPOSITORY"), Out: os.Stdout, Err: os.Stderr})
		stop()
		if !errors.Is(err, context.Canceled) || strings.Contains(err.Error(), "rollback incomplete") {
			os.Exit(2)
		}
		os.Exit(0)
	}

	for _, route := range []string{"serial", "selected"} {
		t.Run(route, func(t *testing.T) {
			// With a selected runtime, cancellation also interrupts the concurrent
			// database command. Its timing goes to stdout while the warning uses stderr.
			commands := composeAPIPortCollisionFixture(t, "", "4000", "3000", map[string]string{
				"docker": dockerDesktopInfoCase + `
"compose "*" up --no-start postgres") ;;
"compose "*" up --no-build -d postgres migrate bootstrap")
  [ "$3" = owned ] || exit 40
  touch "$3"
  if [ -n "$OCC_KUBERNETES_RUNTIME_IMAGE" ]; then exec sleep 30; fi ;;
"run --rm --label org.openclaw.dev.dns-probe="*" /etc/resolv.conf")
  echo "$4" > probe-label && touch probing
  exec sleep 30 ;;
"ps --all --quiet --no-trunc --filter label=org.openclaw.dev.dns-probe="*)
  [ "$6" = "label=$(cat probe-label)" ] || exit 41
  touch lookup ;; # No container is visible during the pull.
"compose "*" stop controller worker-kubernetes") echo stopping >&2 || exit 42 ;;
"compose "*" down --volumes")
  case "$3" in owned|owned-other) echo removing && rm "./$3" ;; *) exit 43 ;; esac ;;
` + composeDatabaseCommands,
			})
			t.Setenv("OCC_DEVELOPMENT_COMPOSE_PROJECT", "owned")
			t.Setenv("OCC_DEVELOPMENT_KUBERNETES_CLUSTER", "occ-dev-hybrid")
			t.Setenv("OCC_DEVELOPMENT_K3D_DNS_RESOLVER", "")
			t.Setenv("OCC_DEVELOPMENT_KEEP_ON_FAILURE", "")
			if route == "selected" {
				t.Setenv("OCC_KUBERNETES_RUNTIME_IMAGE", "runtime@"+profileTestDigest)
			}
			repo := os.Getenv("OCC_TEST_REPOSITORY")
			unrelated := filepath.Join(repo, "owned-other")
			if err := os.WriteFile(unrelated, []byte("keep"), 0600); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestDockerDesktopProbeCancellationWithClosedPipes$")
			cmd.Env = append(os.Environ(), "OCC_TEST_CANCEL_DNS_PROBE=1")
			out, err := cmd.StdoutPipe()
			if err != nil {
				t.Fatal(err)
			}
			diagnostic, err := cmd.StderrPipe()
			if err != nil {
				t.Fatal(err)
			}
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			defer func() {
				if cmd.ProcessState == nil {
					_ = cmd.Process.Signal(syscall.SIGTERM)
					_ = cmd.Wait()
				}
			}()
			owned := filepath.Join(repo, "owned")
			waitForMarker(t, owned)
			waitForMarker(t, filepath.Join(repo, "probing"))
			// Match the QA deadline handler. A warning or progress write must not
			// prevent rollback, even when no probe could be found and removed.
			if err := errors.Join(out.Close(), diagnostic.Close()); err != nil {
				t.Fatal(err)
			}
			if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
				t.Fatal(err)
			}
			if err := cmd.Wait(); err != nil {
				_, lookup := os.Stat(filepath.Join(repo, "lookup"))
				_, project := os.Stat(owned)
				t.Fatalf("launcher failed during cancellation: %v (lookup observed=%t, project remains=%t)", err, lookup == nil, project == nil)
			}
			if _, err := os.Stat(filepath.Join(repo, "lookup")); err != nil {
				t.Fatalf("missing lookup for the in-flight probe: %v", err)
			}
			for _, path := range []string{owned, os.Getenv("OCC_DEVELOPMENT_STATE_DIRECTORY")} {
				if _, err := os.Stat(path); !os.IsNotExist(err) {
					t.Errorf("rollback left %s: %v", path, err)
				}
			}
			if got, err := os.ReadFile(unrelated); err != nil || string(got) != "keep" {
				t.Errorf("unrelated project changed: %q, %v", got, err)
			}
			for _, cmd := range commands() {
				if strings.HasPrefix(cmd, "k3d cluster create ") || strings.HasPrefix(cmd, "docker rm ") {
					t.Errorf("unexpected command after canceled probe: %s", cmd)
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

// Sample the launcher's public output from inside each tool. A marker written
// after the tool returns would be missing precisely when QA needs it.
func TestPodmanComposeReportsStartupBeforeEachWait(t *testing.T) {
	for _, route := range []string{"build", "selected"} {
		t.Run(route, func(t *testing.T) {
			const sample = `grep '^\[occ-dev-progress\] ' "$PROGRESS" | tail -n 1 >> "$SEEN"`
			composeAPIPortCollisionFixture(t, "", "4000", "3000", map[string]string{
				"podman-compose": "",
				"podman": `
"info") ` + sample + ` ;;
"info --format json") echo '{"host":{"remoteSocket":{"path":"/run/podman.sock"}}}' ;;
"compose version"|"compose "*" config --quiet") ;;
"compose "*" build bootstrap") ` + sample + ` ;;
"compose "*" up --no-start "*|"compose "*" build postgres "*|"compose "*" up --no-build "*) ;;
"ps "*"service=bootstrap") echo bootstrap-id ;;
"ps "*"service=migrate") echo migrate-id ;;
"ps "*"service=controller") ` + sample + ` ;;
"ps "*|"volume ls "*|"network ls "*|"container ls "*) ;;
"inspect --format "*"State.Status"*) echo exited ;;
"inspect --format "*"State.ExitCode"*) echo 0 ;;
"inspect --format "*" bootstrap-id") echo '{"image":"controller","user":"1000:1000"}' ;;
"run "*" -p "*) echo '[1000,1000]' ;;
"run "*" CHOWN "*) ;;
"exec k3d-occ-dev-hybrid-server-0 nslookup "*) ` + sample + ` ;;
"image inspect "*|build*) ` + sample + `; exit 41 ;;
`,
				"k3d": `
"cluster create "*) ` + sample + ` ;;
"kubeconfig get occ-dev-hybrid") ` + sample + `
  echo '{"contexts":[{"name":"k3d-occ-dev-hybrid","context":{"cluster":"local"}}],"clusters":[{"name":"local","cluster":{}}]}' ;;
`,
				"kubectl": `
"--kubeconfig "*" get --raw=/version"|"get namespace oce-installation-secrets") ` + sample + ` ;;
`,
			})
			repo := os.Getenv("OCC_TEST_REPOSITORY")
			t.Setenv("OCC_DEVELOPMENT_CONTAINER_ENGINE", "podman")
			t.Setenv("PODMAN_COMPOSE_PROVIDER", "podman-compose")
			t.Setenv("OCC_DEVELOPMENT_KUBERNETES_CLUSTER", "occ-dev-hybrid")
			t.Setenv("OCC_DEVELOPMENT_K3D_DNS_RESOLVER", "k3d")
			t.Setenv("OCC_DEVELOPMENT_KEEP_ON_FAILURE", "")
			t.Setenv("OCC_DEVELOPMENT_BUILD_CA_FILE", "")
			out, err := os.CreateTemp(repo, "progress")
			if err != nil {
				t.Fatal(err)
			}
			defer out.Close()
			t.Setenv("PROGRESS", out.Name())
			t.Setenv("SEEN", filepath.Join(repo, "seen"))
			want := []string{"engine-selection", "database", "cluster-create", "node-dns", "kubeconfig", "kubernetes-version", "secrets-namespace"}
			wantErr := "podman failed: exit status 41"
			if route == "selected" {
				t.Setenv("OCC_KUBERNETES_RUNTIME_IMAGE", "runtime@"+profileTestDigest)
				want = append(want, "runtime-selected")
				wantErr = "explicitly selected runtime image must already exist locally"
			} else {
				// Use the checkout's real source identity to reach the build without running an engine.
				source := filepath.Join("deploy", "runtime", "openclaw-source.json")
				data, err := os.ReadFile(filepath.Join("../..", source))
				if err != nil {
					t.Fatal(err)
				}
				if err := os.MkdirAll(filepath.Join(repo, filepath.Dir(source)), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(repo, source), data, 0600); err != nil {
					t.Fatal(err)
				}
				want = append(want, "runtime-inspect", "runtime-build")
			}
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			if err := Up(ctx, Options{Repository: repo, Out: out}); err == nil || !strings.Contains(err.Error(), wantErr) || strings.Contains(err.Error(), "rollback incomplete") {
				t.Fatal("expected the runtime operation to fail and rollback to complete")
			}
			if _, err := os.Stat(os.Getenv("OCC_DEVELOPMENT_STATE_DIRECTORY")); !os.IsNotExist(err) {
				t.Fatalf("rollback left the state directory: %v", err)
			}
			want = append(want, "rollback")
			const prefix = "[occ-dev-progress] stage="
			if got, err := os.ReadFile(os.Getenv("SEEN")); err != nil || string(got) != prefix+strings.Join(want, "\n"+prefix)+"\n" {
				t.Fatalf("markers observed by tools = %q, %v, want %v", got, err, want)
			}
			if got, err := os.ReadFile(out.Name()); err != nil || !strings.HasSuffix(string(got), prefix+"clear\n") {
				t.Fatalf("rollback marker was not cleared: %v", err)
			}
		})
	}
}
