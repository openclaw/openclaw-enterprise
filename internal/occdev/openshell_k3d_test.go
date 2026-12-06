package occdev

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// developmentCodexProfileNames asks the in-process seccomp derivation for the
// localhost profile name it builds for every reviewed Codex version.
func developmentCodexProfileNames(t *testing.T) []string {
	t.Helper()
	// A minimal RuntimeDefault baseline: the derivation validates its shape and
	// appends the reviewed bwrap rules, so the resulting digest is stable
	// without needing a cluster to report a real node profile.
	baseline := []byte(`{"architectures":["SCMP_ARCH_X86_64"],"defaultAction":"SCMP_ACT_ERRNO","syscalls":[{"names":["read"],"action":"SCMP_ACT_ALLOW"},{"names":["clone3"],"action":"SCMP_ACT_ERRNO","errnoRet":38}]}`)
	names := make([]string, 0, len(reviewedCodexVersions))
	for _, version := range reviewedCodexVersions {
		derived, err := deriveCodexBwrapProfile(baseline, version)
		if err != nil {
			t.Fatalf("could not derive Codex profile for %s: %v", version, err)
		}
		name, err := developmentCodexProfileName(derived, version)
		if err != nil {
			t.Fatalf("could not name Codex profile for %s: %v", version, err)
		}
		names = append(names, name)
	}
	if len(names) == 0 {
		t.Fatal("the preparation module reported no reviewed Codex versions")
	}
	return names
}

func TestDevelopmentCodexSeccompAcceptsEveryReviewedProfileName(t *testing.T) {
	for _, name := range developmentCodexProfileNames(t) {
		if !validDevelopmentCodexSeccompResult("Localhost", name) {
			t.Errorf("the lifecycle rejected the profile name the preparation script installs: %s", name)
		}
	}
}

func TestDevelopmentCodexSeccompAcceptsAnUnconfinedRuntimeDefaultNode(t *testing.T) {
	// A node whose RuntimeDefault profile already denies the Codex sandbox needs
	// no localhost profile, and the script reports that with an empty name.
	if !validDevelopmentCodexSeccompResult("RuntimeDefault", "") {
		t.Error("RuntimeDefault with no installed profile must be accepted")
	}
}

func TestDevelopmentCodexSeccompRejectsUnusableResults(t *testing.T) {
	// Each case is a result the lifecycle must refuse to act on, because acting
	// on it would run the Codex sandbox under a profile nobody verified.
	for _, testCase := range []struct {
		name        string
		mode        string
		profileName string
	}{
		{"an unknown mode", "Unconfined", ""},
		{"an empty mode", "", ""},
		{"RuntimeDefault naming a profile it did not install", "RuntimeDefault", "openclaw/codex-0.158.0-" + hex64 + ".json"},
		{"Localhost without a profile", "Localhost", ""},
		{"a profile outside the openclaw prefix", "Localhost", "other/codex-0.158.0-" + hex64 + ".json"},
		{"an absolute profile path", "Localhost", "/openclaw/codex-0.158.0-" + hex64 + ".json"},
		{"a traversing profile path", "Localhost", "openclaw/../codex-0.158.0-" + hex64 + ".json"},
		{"a profile with no content digest", "Localhost", "openclaw/codex-0.158.0.json"},
		{"a profile with a truncated digest", "Localhost", "openclaw/codex-0.158.0-abc123.json"},
		{"a profile with no version", "Localhost", "openclaw/codex-" + hex64 + ".json"},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			if validDevelopmentCodexSeccompResult(testCase.mode, testCase.profileName) {
				t.Errorf("accepted an unusable result: mode %q profile %q", testCase.mode, testCase.profileName)
			}
		})
	}
}

const hex64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

// The lifecycle is real; all external commands are inert fixtures. HTTP is
// refused separately because routing downloads do not use the command runner.
type k3dOrderingTransport struct {
	requests        atomic.Int32
	startedFile     string
	waitFor         string
	certManagerOnly bool
}

func (transport *k3dOrderingTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	if transport.startedFile != "" {
		_ = os.WriteFile(transport.startedFile, []byte("started\n"), 0o600)
	}
	if transport.waitFor != "" {
		for {
			if _, err := os.Stat(transport.waitFor); err == nil {
				break
			}
			select {
			case <-request.Context().Done():
				return nil, request.Context().Err()
			case <-time.After(time.Millisecond):
			}
		}
	}
	transport.requests.Add(1)
	// Keep the Envoy download in flight until the cert-manager refusal cancels
	// it, so the selected controller is deterministic rather than a race.
	if transport.certManagerOnly && strings.Contains(request.URL.Path, "/envoyproxy/") {
		<-request.Context().Done()
		return nil, request.Context().Err()
	}
	return nil, errors.New("fixture routing download refused")
}

const k3dFixtureKubeconfig = "apiVersion: v1\nkind: Config\npreferences: {}\n"

// Model k3d's default config rewrite and its per-cluster file removal at the
// subprocess boundary. All of the test's inherited config paths are synthetic.
const k3dDeleteKubeconfigEffects = `
config=${KUBECONFIG:-$HOME/.kube/config}
xdg=${XDG_CONFIG_HOME:-$HOME/.config}
# Only exercise file effects inside this test's own temporary directory.
case "$config" in "$TEST_DELETE_ROOT"/*) ;; *) exit 98 ;; esac
case "$xdg" in "$TEST_DELETE_ROOT"/*) ;; *) exit 98 ;; esac
[ -s "$config" ] || exit 98
printf '%s\n' 'apiVersion: v1' 'kind: Config' 'clusters: []' > "$config" || exit 98
/bin/rm -f -- "$xdg/kubeconfig-$3.yaml" || exit 98
`

func k3dDeleteKubeconfigFixture(t *testing.T, root, cluster string) func() {
	t.Helper()
	home := filepath.Join(root, "operator-home")
	xdg := filepath.Join(home, "xdg")
	defaultConfig := filepath.Join(home, ".kube", "config")
	selectedConfig := filepath.Join(home, "selected-kubeconfig")
	paths := []string{defaultConfig, selectedConfig, filepath.Join(xdg, "kubeconfig-"+cluster+".yaml")}
	for _, path := range paths {
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(k3dFixtureKubeconfig), 0600); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("HOME", home)
	t.Setenv("KUBECONFIG", selectedConfig)
	t.Setenv("TEST_DELETE_ROOT", root)
	t.Setenv("TMPDIR", root)
	t.Setenv("XDG_CONFIG_HOME", xdg)
	return func() {
		t.Helper()
		for _, path := range paths {
			if got, err := os.ReadFile(path); err != nil || string(got) != k3dFixtureKubeconfig {
				t.Errorf("unrelated kubeconfig %s changed or became unreadable (read error %v)", path, err)
			}
		}
	}
}

func TestK3dCodexPreflightOrdering(t *testing.T) {
	for _, scenario := range []string{
		"refused",
		"invalid result",
		"cleanup failure",
		"unsafe rollback TMPDIR",
		"cancelled",
		"accepted",
		"kubeconfig failure",
		"API failure",
		"OpenShell routing",
		"routing and rollback failure",
		"routing and probe cleanup failure",
		"controller import failure",
		"controller fails during runtime import",
		"controller fails during runtime import with staging cleanup failure",
		"runtime import failure",
		"network check failure",
		"network check fails during runtime import with staging cleanup failure",
		"danger-full-access overlaps runtime and routing",
		"keep on failure",
	} {
		t.Run(scenario, func(t *testing.T) {
			root := t.TempDir()
			state := filepath.Join(root, "state")
			checkKubeconfigs := k3dDeleteKubeconfigFixture(t, root, "occ-dev-order")
			runtimeImage := "example.invalid/runtime@" + profileTestDigest
			controllerImage := "example.invalid/controller@" + profileTestDigest
			digest := sha256.Sum256([]byte(runtimeImage))
			staging := fmt.Sprintf("openclaw-development/import-%x:occ-dev-order", digest[:6])
			imported := "docker.io/" + strings.Split(staging, ":")[0] + "@" + profileTestDigest
			// The controller and PostgreSQL images import alongside the Codex check
			// and the routing install, so each image has its own import fixture.
			imageCases, imageList := "", ""
			for _, image := range []string{runtimeImage, controllerImage, developmentPostgres} {
				sum := sha256.Sum256([]byte(image))
				staging := fmt.Sprintf("openclaw-development/import-%x:occ-dev-order", sum[:6])
				imported := "docker.io/" + strings.Split(staging, ":")[0] + "@" + profileTestDigest
				removeResult := ""
				if image == runtimeImage && (scenario == "controller fails during runtime import with staging cleanup failure" || scenario == "network check fails during runtime import with staging cleanup failure") {
					removeResult = "exit 49"
				}
				imageCases += `"image inspect ` + staging + `") exit 1 ;;
"tag ` + image + ` ` + staging + `") ;;
"image inspect --format {{json .RepoTags}} ` + staging + `") echo '["` + staging + `"]' ;;
"image inspect --format {{.Os}}/{{.Architecture}} ` + staging + `") echo linux/amd64 ;;
"exec k3d-occ-dev-order-server-0 ctr -n k8s.io images tag ` + staging + ` ` + imported + `") ;;
"image rm ` + staging + `") ` + removeResult + ` ;;
`
				imageList += staging + " application/vnd.oci.image.manifest.v1+json " + profileTestDigest + "\n"
			}
			probePID := filepath.Join(root, "probe.pid")
			probeReady := filepath.Join(root, "probe.ready")
			runtimeImportPID := filepath.Join(root, "runtime-import.pid")
			runtimeImportReady := filepath.Join(root, "runtime-import.ready")
			controllerPresent := ":"
			// The network check starts once the controller image is imported and
			// runs alongside the Codex check and the routing install. Its first
			// probe resource waits here until a sibling's outcome cancels it.
			networkProbe := "while :; do :; done"
			runtimeImportCommand := `[ "$KUBECONFIG" = ` + shellQuote(filepath.Join(state, "kubeconfig")) + ` ] && [ -f "$KUBECONFIG" ] && [ -f ` + shellQuote(filepath.Join(state, "container-kubeconfig")) + ` ]`
			// Clear optional lifecycle inputs without reading or recording credentials.
			for _, key := range []string{"DOCKER_CONTEXT", "OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE", "OCC_DEVELOPMENT_REPOSITORY_INPUT_DIRECTORY", "OCC_DEVELOPMENT_REPOSITORY_IMAGE", developmentImageRegistrySetting, "OCC_DEVELOPMENT_OPENSHELL_HELM_CHART", "OCC_DEVELOPMENT_OPENSHELL_WORKSPACE_HELM_CHART", "OCC_DEVELOPMENT_OPENSHELL_AGENT_SANDBOX_MANIFEST"} {
				t.Setenv(key, "")
			}
			for key, value := range map[string]string{
				"OCC_DEVELOPMENT_STATE_DIRECTORY":                   state,
				"OCC_DEVELOPMENT_KUBERNETES_CLUSTER":                "occ-dev-order",
				"OCC_DEVELOPMENT_KUBERNETES_NAMESPACE":              "oce-system",
				"OCC_DEVELOPMENT_CONTAINER_ENGINE":                  "docker",
				"DOCKER_HOST":                                       "unix:///fixture/docker.sock",
				"OCC_DEVELOPMENT_K3D_DNS_RESOLVER":                  "k3d",
				"OCC_DEVELOPMENT_CONTROLLER_IMAGE":                  controllerImage,
				"OCC_KUBERNETES_RUNTIME_IMAGE":                      runtimeImage,
				"OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS":           "41",
				"OCC_DEVELOPMENT_KUBERNETES_DISK_THRESHOLD_PERCENT": "5",
				"OPENCLAW_DEV_PORT":                                 "3000",
				"OCC_DEVELOPMENT_KUBERNETES_API_PORT":               "6443",
				"OCC_DEVELOPMENT_BROWSER_PORT":                      "8443",
			} {
				t.Setenv(key, value)
			}
			if scenario == "keep on failure" {
				// The inspection override must keep the failed stack instead of
				// rolling it back, and must tell the operator how to clean up.
				t.Setenv("OCC_DEVELOPMENT_KEEP_ON_FAILURE", "1")
			}
			if scenario == "danger-full-access overlaps runtime and routing" {
				t.Setenv("OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE", "danger-full-access")
			}
			transport := &k3dOrderingTransport{certManagerOnly: true}
			chartResult := "exit 45"
			if scenario == "routing and rollback failure" {
				transport.waitFor = filepath.Join(root, "preparing-assets")
				chartResult = ": > " + shellQuote(transport.waitFor) + "; while :; do :; done"
			}
			if scenario == "routing and probe cleanup failure" {
				// The first namespace is owned before the second creation blocks.
				// Routing then cancels the probe; its deletion fails, but rollback succeeds.
				transport.waitFor = filepath.Join(root, "probe-owned")
				networkProbe = `name=${3##*-occ-netcheck-}; name=occ-netcheck-${name%.json}; printf '{"kind":"Namespace","metadata":{"name":"%s","uid":"fixture-probe-uid"}}\n' "$name"`
				chartResult = "while :; do :; done"
			}
			previousTransport := http.DefaultTransport
			http.DefaultTransport = transport
			t.Cleanup(func() { http.DefaultTransport = previousTransport })
			// One refused download ends the run; a retry would only wait.
			previousRetry := developmentManifestRetry
			developmentManifestRetry.attempts = 1
			t.Cleanup(func() { developmentManifestRetry = previousRetry })
			probeNodes := "echo 'sandbox fixture refused' >&2; exit 42"
			probeExec := ":"
			switch scenario {
			case "accepted":
				probeNodes = `echo '{"items":[{"metadata":{"name":"k3d-occ-dev-order-server-0"}}]}'`
				probeExec = `for nonce in "$@"; do :; done; printf 'OCE_SANDBOX_PROBE_V1:%s:START\nOCE_SANDBOX_PROBE_V1:%s:ENTERED\nOCE_SANDBOX_PROBE_V1:%s:END:DONE:0\n' "$nonce" "$nonce" "$nonce" >&2`
			case "invalid result":
				probeNodes = `echo '{"items":[{"metadata":{"name":"k3d-occ-dev-order-server-0"}}]}'`
				probeExec = ":"
			case "cancelled":
				probeNodes = ": > " + shellQuote(filepath.Join(root, "probing")) + "; while :; do :; done"
			case "controller import failure":
				// The controller image is missing, and the import reports it only
				// once the Codex check is running, so its failure must stop the check.
				// PATH holds only fixtures, so both wait with shell builtins.
				probeNodes = "echo $$ > " + shellQuote(probePID) + "; while :; do :; done"
				controllerPresent = "while [ ! -s " + shellQuote(probePID) + " ]; do :; done; exit 1"
			case "controller fails during runtime import", "controller fails during runtime import with staging cleanup failure":
				// The selected runtime image imports concurrently with controller
				// import, so controller failure stops the in-flight runtime import.
				runtimeImportCommand = "echo $$ > " + shellQuote(runtimeImportPID) + "; : > " + shellQuote(runtimeImportReady) + "; while :; do :; done"
				controllerPresent = "while [ ! -f " + shellQuote(runtimeImportReady) + " ]; do :; done; exit 1"
			case "runtime import failure":
				// The runtime import fails only once the sibling network check is
				// running, proving both overlap and runtime failure stops the probe.
				networkProbe = "echo $$ > " + shellQuote(probePID) + "; : > " + shellQuote(probeReady) + "; while :; do :; done"
				runtimeImportCommand = "while [ ! -f " + shellQuote(probeReady) + " ]; do :; done; exit 47"
			case "network check failure":
				// The first probe resource fails only once the Codex check is
				// running, so the check failure must stop the Codex check.
				probeNodes = "echo $$ > " + shellQuote(probePID) + "; while :; do :; done"
				networkProbe = "while [ ! -s " + shellQuote(probePID) + " ]; do :; done; exit 1"
			case "network check fails during runtime import with staging cleanup failure":
				// The network check fails while the selected runtime import holds
				// its staging tag, and removing that staging tag also fails.
				runtimeImportCommand = "echo $$ > " + shellQuote(runtimeImportPID) + "; : > " + shellQuote(runtimeImportReady) + "; while :; do :; done"
				networkProbe = "while [ ! -f " + shellQuote(runtimeImportReady) + " ]; do :; done; exit 1"
			case "danger-full-access overlaps runtime and routing":
				// In danger-full-access mode the Codex check is skipped, so routing
				// starts while the image branch imports the runtime image.
				runtimeImportCommand = "echo $$ > " + shellQuote(runtimeImportPID) + "; : > " + shellQuote(runtimeImportReady) + "; while :; do :; done"
				transport.waitFor = runtimeImportReady
			}
			deleteResult := k3dDeleteKubeconfigEffects
			if scenario == "cleanup failure" || scenario == "routing and rollback failure" {
				deleteResult = "exit 43"
			}
			kubeconfigResult := `printf '%s\n' 'contexts:' '- name: k3d-occ-dev-order' '  context:' '    cluster: owned' 'clusters:' '- name: owned' '  cluster:' '    server: https://127.0.0.1:6443'`
			if scenario == "kubeconfig failure" {
				// Fail before either development kubeconfig exists, when rollback
				// would otherwise inherit the operator's KUBECONFIG.
				kubeconfigResult = "exit 47"
			}
			apiResult := ":"
			if scenario == "API failure" {
				apiResult = "exit 44"
			}
			codexKubectlPrefix := "--kubeconfig " + filepath.Join(state, "kubeconfig") + " --context k3d-occ-dev-order --request-timeout 75s "
			// PATH contains only our fixtures. Even an unexpected tool cannot
			// fall through to a real infrastructure executable on the host.
			t.Setenv("PATH", t.TempDir())
			commands := fakeProfileCommands(t, map[string]string{
				"git": `"rev-parse --verify HEAD") echo 0123456789abcdef0123456789abcdef01234567 ;;`,
				"docker": `"version --format {{json .Server}}") echo '{"Platform":{"Name":"Docker"}}' ;;
"info") ;;
"volume ls --filter label=k3d.cluster=occ-dev-order --format {{.Name}}") ;;
"image inspect --format {{ index .Config.Labels "*) echo 0123456789abcdef0123456789abcdef01234567 ;;
"exec k3d-occ-dev-order-server-0 nslookup registry-1.docker.io") ;;
"image inspect ` + runtimeImage + `") ;;
"image inspect ` + controllerImage + `") ` + controllerPresent + ` ;;
"image inspect ` + developmentPostgres + `") ;;
` + imageCases + `"image save --platform linux/amd64 --output "*) ;;
"exec k3d-occ-dev-order-server-0 ctr -n k8s.io images list") printf '` + imageList + `' ;;`,
				"k3d": `"cluster list -o json") if [ -f ` + shellQuote(filepath.Join(root, "created")) + ` ]; then echo '[{"name":"occ-dev-order"}]'; else echo '[]'; fi ;;
"cluster create occ-dev-order "*) : > ` + shellQuote(filepath.Join(root, "created")) + ` ;;
"kubeconfig get occ-dev-order") ` + kubeconfigResult + ` ;;
"image import --mode direct ` + filepath.Join(state, developmentImportArchive(staging)) + ` "*) ` + runtimeImportCommand + ` ;;
"image import --mode direct "*) [ "$KUBECONFIG" = ` + shellQuote(filepath.Join(state, "kubeconfig")) + ` ] && [ -f "$KUBECONFIG" ] && [ -f ` + shellQuote(filepath.Join(state, "container-kubeconfig")) + ` ] ;;
"cluster delete occ-dev-order") ` + deleteResult + ` ;;`,
				"kubectl": `"--kubeconfig "*" --context k3d-occ-dev-order get --raw=/version") ` + apiResult + ` ;;
"` + codexKubectlPrefix + `get nodes -o json") [ -f ` + shellQuote(filepath.Join(state, "state.json")) + ` ] && [ ! -e ` + shellQuote(filepath.Join(state, "installation.yaml")) + ` ] || exit 96
` + probeNodes + ` ;;
"` + codexKubectlPrefix + `create namespace "*) ;;
"` + codexKubectlPrefix + `apply -f "*) read -r manifest < "$9"; case "$manifest" in *'"image":"` + imported + `"'*) ;; *) exit 95 ;; esac ;;
"` + codexKubectlPrefix + `get pod "*) echo '{"status":{"containerStatuses":[{"name":"probe","ready":true}]}}' ;;
"` + codexKubectlPrefix + `exec "*) ` + probeExec + ` ;;
"` + codexKubectlPrefix + `delete namespace "*) ;;
"create -f ` + filepath.Join(state, "network-probe-") + `"*"-occ-netcheck-other-"*".json -o json") ` + networkProbe + ` ;;
"create -f ` + filepath.Join(state, "network-probe-") + `"*"-occ-netcheck-target-"*".json -o json") : > ` + shellQuote(transport.waitFor) + `; while :; do :; done ;;
"delete --raw /api/v1/namespaces/occ-netcheck-other-"*) echo 'probe cleanup refused' >&2; exit 46 ;;`,
				"helm":    `"show chart "*) ` + chartResult + ` ;;`,
				"python3": "",
				"yq":      `"-o=json .") echo '{}' ;;`,
			})
			driver := "none"
			if scenario == "OpenShell routing" || scenario == "routing and rollback failure" || scenario == "routing and probe cleanup failure" {
				driver = "openshell"
				t.Setenv("OCC_DEVELOPMENT_OPENSHELL_HELM_CHART", root)
				t.Setenv("OCC_DEVELOPMENT_OPENSHELL_WORKSPACE_HELM_CHART", root)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if scenario == "cancelled" {
				go func() {
					ticker := time.NewTicker(time.Millisecond)
					defer ticker.Stop()
					for {
						select {
						case <-ctx.Done():
							return
						case <-ticker.C:
							if _, err := os.Stat(filepath.Join(root, "probing")); err == nil {
								cancel()
								return
							}
						}
					}
				}()
			}
			if scenario == "unsafe rollback TMPDIR" {
				unsafeDir := filepath.Join(root, "temp"+string(os.PathListSeparator)+"list")
				if err := os.Mkdir(unsafeDir, 0700); err != nil {
					t.Fatal(err)
				}
				t.Setenv("TMPDIR", unsafeDir)
			}
			var output, diagnostic bytes.Buffer
			err := upK3d(ctx, Options{Repository: root, Out: &output, Err: &diagnostic}, driver, nil, nil)
			calls := commands()
			checkKubeconfigs()
			primary, cleanupFailed := "unknown", false
			switch scenario {
			case "accepted", "OpenShell routing", "danger-full-access overlaps runtime and routing":
				primary = "routing"
			case "routing and rollback failure", "routing and probe cleanup failure":
				primary, cleanupFailed = "routing", true
			case "controller import failure", "controller fails during runtime import":
				primary = "controller-image-import"
			case "controller fails during runtime import with staging cleanup failure":
				primary, cleanupFailed = "controller-image-import", true
			case "network check failure":
				primary = "network-verification"
			case "network check fails during runtime import with staging cleanup failure":
				primary, cleanupFailed = "network-verification", true
			case "refused", "invalid result", "keep on failure", "cleanup failure", "unsafe rollback TMPDIR":
				primary = "codex-sandbox-preparation"
				cleanupFailed = scenario == "cleanup failure" || scenario == "unsafe rollback TMPDIR"
			}
			wantMeasurement := fmt.Sprintf("[occ-dev-startup] primary_stage=%s cleanup_failed=%t parent_context_done=%t", primary, cleanupFailed, scenario == "cancelled")
			if primary == "routing" {
				wantMeasurement += " routing_operation=manifest-download routing_controller=cert-manager"
			}
			if strings.Count(output.String(), "[occ-dev-startup]") != 1 || !strings.HasSuffix(output.String(), wantMeasurement+"\n") {
				t.Fatalf("missing safe startup result %q in %s", wantMeasurement, &output)
			}
			if (scenario == "routing and rollback failure" || scenario == "routing and probe cleanup failure") && ctx.Err() != nil {
				t.Fatal("routing must fail before the deadline cancels the held asset preparation")
			}

			wantError := "dedicated Codex sandbox preparation failed"
			switch scenario {
			case "accepted", "danger-full-access overlaps runtime and routing":
				wantError = "fixture routing download refused"
			case "invalid result":
				wantError = "Codex sandbox probe did not return complete invocation-bound success evidence."
			case "kubeconfig failure":
				wantError = "k3d kubeconfig get occ-dev-order failed: exit status 47"
			case "API failure":
				wantError = "exit status 44"
			case "OpenShell routing", "routing and rollback failure", "routing and probe cleanup failure":
				wantError = "fixture routing download refused"
			case "controller import failure", "controller fails during runtime import", "controller fails during runtime import with staging cleanup failure":
				wantError = "import the development controller image: explicitly selected controller image must already exist locally"
			case "runtime import failure":
				wantError = "k3d failed: exit status 47"
			case "network check failure", "network check fails during runtime import with staging cleanup failure":
				wantError = "kubectl create -f " + filepath.Join(state, "network-probe-")
			}
			if err == nil || !strings.Contains(err.Error(), wantError) {
				t.Fatalf("want %q, got %v; commands: %v", wantError, err, calls)
			}
			if scenario == "refused" || scenario == "cleanup failure" || scenario == "keep on failure" {
				var exitErr *exec.ExitError
				if !errors.As(err, &exitErr) || exitErr.ExitCode() != 42 || !strings.Contains(diagnostic.String(), "sandbox fixture refused") {
					t.Fatalf("lost original refusal: %v; %s", err, &diagnostic)
				}
			}
			if scenario == "cancelled" && ctx.Err() != context.Canceled {
				t.Fatalf("expected cancellation, got %v", ctx.Err())
			}
			if scenario == "network check failure" && !strings.Contains(output.String(), "Verifying Kubernetes network isolation before configuring gateway trust...") {
				t.Fatalf("the network check did not start: %s", &output)
			}
			if scenario == "danger-full-access overlaps runtime and routing" && !strings.Contains(output.String(), "Workspace-write sandbox proof is not applicable and was not performed: danger-full-access was explicitly selected.") {
				t.Fatalf("missing danger-full-access notice: %s", &output)
			}
			if scenario == "controller import failure" || scenario == "network check failure" || scenario == "runtime import failure" {
				// The failing sibling, not the test deadline, stopped the held
				// command, and its process exited before setup returned.
				if ctx.Err() != nil {
					t.Fatalf("the sibling outlived the failure: %v", ctx.Err())
				}
				assertExited(t, probePID)
			}
			stagingCleanupFailure := scenario == "controller fails during runtime import with staging cleanup failure" || scenario == "network check fails during runtime import with staging cleanup failure"
			if scenario == "controller fails during runtime import" || stagingCleanupFailure || scenario == "danger-full-access overlaps runtime and routing" {
				if ctx.Err() != nil {
					t.Fatalf("the runtime import outlived the failure: %v", ctx.Err())
				}
				assertExited(t, runtimeImportPID)
			}
			if stagingCleanupFailure {
				if strings.Contains(err.Error(), "exit status 49") {
					t.Fatalf("staging cleanup failure replaced the primary error: %v", err)
				}
				if !strings.Contains(diagnostic.String(), "remove development staging image "+staging) || !strings.Contains(diagnostic.String(), "`docker image rm "+staging+"`") {
					t.Fatalf("missing staging image recovery warning for %s in diagnostic: %s", staging, &diagnostic)
				}
			}
			index := func(prefix string) int {
				result := -1
				for i, call := range calls {
					if strings.HasPrefix(call, prefix) {
						if result >= 0 {
							t.Fatalf("duplicate %q: %v", prefix, calls)
						}
						result = i
					}
				}
				return result
			}
			previous := -1
			stages := []string{"k3d cluster create ", "docker exec k3d-occ-dev-order-server-0 nslookup ", "k3d kubeconfig get "}
			if scenario != "kubeconfig failure" {
				stages = append(stages, "kubectl --kubeconfig "+filepath.Join(state, "kubeconfig")+" --context k3d-occ-dev-order get --raw=/version")
			}
			codexProbeStart := "kubectl " + codexKubectlPrefix + "get nodes -o json"
			runtimeImport := "k3d image import --mode direct " + filepath.Join(state, developmentImportArchive(staging)) + " "
			if scenario == "controller fails during runtime import" || stagingCleanupFailure || scenario == "runtime import failure" || scenario == "danger-full-access overlaps runtime and routing" {
				stages = append(stages, "docker tag "+runtimeImage, runtimeImport)
				if stagingCleanupFailure {
					stages = append(stages, "docker image rm "+staging)
				}
				if index(codexProbeStart) >= 0 {
					t.Fatal("Codex check ran despite aborted runtime import or danger-full-access mode")
				}
			} else if driver == "none" && scenario != "API failure" && scenario != "kubeconfig failure" {
				stages = append(stages, "docker tag "+runtimeImage, runtimeImport, "docker exec k3d-occ-dev-order-server-0 ctr -n k8s.io images tag "+staging+" ", codexProbeStart)
			} else if scenario == "routing and rollback failure" {
				if index(runtimeImport) < 0 || index("helm show chart ") < 0 || index(codexProbeStart) >= 0 {
					t.Fatal("expected OpenShell asset preparation before routing refusal")
				}
			} else if scenario == "routing and probe cleanup failure" {
				deletion := index("kubectl delete --raw /api/v1/namespaces/occ-netcheck-other-")
				rollback := index("k3d cluster delete occ-dev-order")
				if deletion < 0 || rollback <= deletion || strings.Contains(err.Error(), "exit status 46") {
					t.Fatal("probe cleanup must precede successful rollback without replacing the routing error")
				}
			} else {
				if index(runtimeImport) >= 0 || index(codexProbeStart) >= 0 {
					t.Fatal("runtime work preceded its prerequisite")
				}
			}
			if scenario != "keep on failure" && scenario != "unsafe rollback TMPDIR" {
				stages = append(stages, "k3d cluster delete occ-dev-order")
			}
			for _, stage := range stages {
				i := index(stage)
				if i <= previous {
					t.Fatalf("stage %q out of order or absent: %v", stage, calls)
				}
				previous = i
			}
			requests := transport.requests.Load()
			if scenario == "accepted" || scenario == "OpenShell routing" || scenario == "routing and rollback failure" || scenario == "routing and probe cleanup failure" || scenario == "danger-full-access overlaps runtime and routing" {
				// A refusal cancels its sibling: either or both independent downloads
				// can have started. Neither may run before a refused sandbox check.
				if requests < 1 || requests > 2 {
					t.Fatalf("routing downloads after acceptance: got %d, want 1 or 2", requests)
				}
			} else if requests != 0 {
				t.Fatalf("routing downloads before acceptance: got %d, want 0", requests)
			}
			forbidden := []string{"kubectl apply ", "kubectl create secret ", "helm upgrade "}
			if scenario == "kubeconfig failure" {
				forbidden = append(forbidden, "kubectl --kubeconfig ")
			}
			if scenario == "API failure" || scenario == "kubeconfig failure" {
				// The platform images import only once the cluster API answers.
				forbidden = append(forbidden, "docker tag "+controllerImage, "docker tag "+developmentPostgres)
			}
			for _, command := range forbidden {
				if index(command) >= 0 {
					t.Fatalf("unexpected downstream work: %s", command)
				}
			}
			if scenario == "keep on failure" {
				if index("k3d cluster delete occ-dev-order") >= 0 {
					t.Fatal("keep-on-failure rolled the cluster back")
				}
				if _, err := os.Stat(state); err != nil {
					t.Fatalf("keep-on-failure discarded state: %v", err)
				}
				if !strings.Contains(output.String(), "OCC_DEVELOPMENT_KEEP_ON_FAILURE is set") {
					t.Fatalf("keep-on-failure hid the cleanup hint: %s", &output)
				}
			} else if scenario == "unsafe rollback TMPDIR" {
				wantCommand := kubernetesDownCommand(state, driver, root)
				if strings.Count(err.Error(), "Set TMPDIR") != 1 || !strings.Contains(err.Error(), wantCommand) ||
					!strings.Contains(err.Error(), "OCC_DEVELOPMENT_STATE_DIRECTORY="+shellQuote(state)) {
					t.Fatalf("missing TMPDIR prerequisite or original cleanup command: %v", err)
				}
				if index("k3d cluster delete ") >= 0 || index("docker volume ls ") >= 0 {
					t.Fatalf("cleanup ran with unsafe TMPDIR: %v", calls)
				}
				if _, err := readState(state); err != nil {
					t.Fatalf("lost recovery state: %v", err)
				}
				t.Setenv("TMPDIR", root)
				t.Setenv("OCC_DEVELOPMENT_COMPUTE_DRIVER", "kubernetes")
				t.Setenv("OCC_DEVELOPMENT_SANDBOX_DRIVER", "none")
				t.Setenv("OCC_DEVELOPMENT_STATE_DIRECTORY", state)
				if err := Down(context.Background(), Options{Repository: root, Out: &output, Err: &diagnostic}); err != nil {
					t.Fatalf("retry with safe TMPDIR failed: %v", err)
				}
				retryCalls := commands()[len(calls):]
				if countCalls(retryCalls, "k3d cluster delete occ-dev-order") != 1 ||
					countCalls(retryCalls, "docker volume ls --filter label=k3d.cluster=occ-dev-order ") != 1 {
					t.Fatalf("unexpected recovery commands: %v", retryCalls)
				}
				if _, err := os.Stat(state); !os.IsNotExist(err) {
					t.Fatalf("state remains after retry: %v", err)
				}
				checkKubeconfigs()
			} else if scenario == "cleanup failure" || scenario == "routing and rollback failure" {
				if strings.Contains(err.Error(), "Set TMPDIR") || !strings.Contains(err.Error(), "rollback incomplete") || !strings.Contains(err.Error(), "exit status 43") {
					t.Fatalf("lost cleanup failure: %v", err)
				}
				if err := privateOwned(state, true); err != nil {
					t.Fatal(err)
				}
				if _, err := os.Stat(filepath.Join(state, "installation.yaml")); !os.IsNotExist(err) {
					t.Fatalf("unexpected Installation: %v", err)
				}
			} else if _, err := os.Stat(state); !os.IsNotExist(err) {
				t.Fatalf("rollback retained state: %v", err)
			}
		})
	}
}

// Source-built runtime and controller images must stay serial in both
// workspace-write (runtime first, before parallel setup) and danger-full-access
// (runtime in the image branch after controller and PostgreSQL imports,
// overlapping routing and network checks).
func TestK3dSourceRuntimeBuildStaysSerialWithControllerBuild(t *testing.T) {
	for _, mode := range []string{"workspace-write", "danger-full-access"} {
		t.Run(mode, func(t *testing.T) {
			root := t.TempDir()
			state := filepath.Join(root, "state")
			if err := os.MkdirAll(filepath.Join(root, "deploy", "runtime"), 0o755); err != nil {
				t.Fatal(err)
			}
			sourceIdentity := `{"commit":"0123456789abcdef0123456789abcdef01234567","sourceArchiveSha256":"` + hex64 + `","buildTimestamp":"2026-10-01T00:00:00Z"}`
			if err := os.WriteFile(filepath.Join(root, "deploy", "runtime", "openclaw-source.json"), []byte(sourceIdentity), 0o600); err != nil {
				t.Fatal(err)
			}
			const runtimeTag = "openclaw-enterprise-runtime:kubernetes-quickstart"
			const controllerTag = developmentController
			runtimeImported := "docker.io/library/openclaw-enterprise-runtime@" + profileTestDigest
			controllerImported := "docker.io/library/openclaw-enterprise-controller@" + profileTestDigest
			postgresSum := sha256.Sum256([]byte(developmentPostgres))
			postgresStaging := fmt.Sprintf("openclaw-development/import-%x:occ-dev-serial", postgresSum[:6])
			postgresImported := "docker.io/" + strings.Split(postgresStaging, ":")[0] + "@" + profileTestDigest
			runtimeArchive := filepath.Join(state, developmentImportArchive(runtimeTag))
			controllerArchive := filepath.Join(state, developmentImportArchive(controllerTag))
			postgresArchive := filepath.Join(state, developmentImportArchive(postgresStaging))

			eventsFile := filepath.Join(root, "events.log")
			if err := os.WriteFile(eventsFile, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			recordEvent := func(name string) string {
				return "printf '%s\\n' " + name + " >> " + shellQuote(eventsFile)
			}
			runtimeBuildDone := filepath.Join(root, "runtime-build.done")
			runtimeImportDone := filepath.Join(root, "runtime-import.done")
			runtimeTagDone := filepath.Join(root, "runtime-tag.done")
			controllerBuildDone := filepath.Join(root, "controller-build.done")
			controllerImportDone := filepath.Join(root, "controller-import.done")
			controllerTagDone := filepath.Join(root, "controller-tag.done")
			postgresDone := filepath.Join(root, "postgres.done")
			routingStarted := filepath.Join(root, "routing.started")
			probePID := filepath.Join(root, "probe.pid")
			probeReady := filepath.Join(root, "probe.ready")

			for _, key := range []string{
				"DOCKER_CONTEXT",
				"OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE",
				"OCC_DEVELOPMENT_CONTROLLER_IMAGE",
				"OCC_KUBERNETES_RUNTIME_IMAGE",
				"OCC_DEVELOPMENT_BUILD_CA_FILE",
				"OCC_DEVELOPMENT_REPOSITORY_INPUT_DIRECTORY",
				"OCC_DEVELOPMENT_REPOSITORY_IMAGE",
				developmentImageRegistrySetting,
			} {
				t.Setenv(key, "")
			}
			for key, value := range map[string]string{
				"OCC_DEVELOPMENT_STATE_DIRECTORY":                   state,
				"OCC_DEVELOPMENT_KUBERNETES_CLUSTER":                "occ-dev-serial",
				"OCC_DEVELOPMENT_KUBERNETES_NAMESPACE":              "oce-system",
				"OCC_DEVELOPMENT_CONTAINER_ENGINE":                  "docker",
				"DOCKER_HOST":                                       "unix:///fixture/docker.sock",
				"OCC_DEVELOPMENT_K3D_DNS_RESOLVER":                  "k3d",
				"OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS":           "41",
				"OCC_DEVELOPMENT_KUBERNETES_DISK_THRESHOLD_PERCENT": "5",
				"OPENCLAW_DEV_PORT":                                 "3000",
				"OCC_DEVELOPMENT_KUBERNETES_API_PORT":               "6443",
				"OCC_DEVELOPMENT_BROWSER_PORT":                      "8443",
			} {
				t.Setenv(key, value)
			}
			if mode == "danger-full-access" {
				t.Setenv("OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE", "danger-full-access")
				transport := &k3dOrderingTransport{
					startedFile:     routingStarted,
					waitFor:         runtimeTagDone,
					certManagerOnly: true,
				}
				previousTransport := http.DefaultTransport
				http.DefaultTransport = transport
				t.Cleanup(func() { http.DefaultTransport = previousTransport })
				previousRetry := developmentManifestRetry
				developmentManifestRetry.attempts = 1
				t.Cleanup(func() { developmentManifestRetry = previousRetry })
			}

			runtimeBuildScript := recordEvent("runtime-build-done") + "; : > " + shellQuote(runtimeBuildDone)
			runtimeTagScript := `[ -f ` + shellQuote(runtimeImportDone) + ` ] || exit 96; ` + recordEvent("runtime-tag-done") + `; : > ` + shellQuote(runtimeTagDone)
			controllerBuildScript := `[ -f ` + shellQuote(runtimeTagDone) + ` ] || exit 98; ` + recordEvent("controller-build-start") + `; while [ ! -f ` + shellQuote(probeReady) + ` ]; do :; done; exit 48`
			if mode == "danger-full-access" {
				// In danger-full-access mode, controller and PostgreSQL imports finish
				// before runtime source build starts, while routing and network checks overlap.
				controllerBuildScript = recordEvent("controller-build-done") + "; : > " + shellQuote(controllerBuildDone)
				runtimeBuildScript = `[ -f ` + shellQuote(postgresDone) + ` ] || exit 98; while [ ! -f ` + shellQuote(routingStarted) + ` ]; do :; done; ` + recordEvent("runtime-build-start") + `; ` + recordEvent("runtime-build-done") + `; : > ` + shellQuote(runtimeBuildDone)
				runtimeTagScript = `[ -f ` + shellQuote(runtimeImportDone) + ` ] || exit 96; while [ ! -f ` + shellQuote(probeReady) + ` ]; do :; done; ` + recordEvent("runtime-tag-done") + `; : > ` + shellQuote(runtimeTagDone)
			}

			imageList := runtimeTag + " application/vnd.oci.image.manifest.v1+json " + profileTestDigest + "\n" +
				controllerTag + " application/vnd.oci.image.manifest.v1+json " + profileTestDigest + "\n" +
				postgresStaging + " application/vnd.oci.image.manifest.v1+json " + profileTestDigest + "\n"

			t.Setenv("PATH", t.TempDir())
			commands := fakeProfileCommands(t, map[string]string{
				"git": `"rev-parse --verify HEAD") echo 0123456789abcdef0123456789abcdef01234567 ;;`,
				"docker": `"version --format {{json .Server}}") echo '{"Platform":{"Name":"Docker"}}' ;;
"info") ;;
"volume ls --filter label=k3d.cluster=occ-dev-serial --format {{.Name}}") ;;
"exec k3d-occ-dev-serial-server-0 nslookup registry-1.docker.io") ;;
"image inspect --format {{.Id}} ` + runtimeTag + `") echo sha256:fixture ;;
"build -f deploy/runtime/Dockerfile "*) ` + runtimeBuildScript + ` ;;
"image inspect --format {{json .RepoTags}} ` + runtimeTag + `") echo '["` + runtimeTag + `"]' ;;
"image inspect --format {{.Os}}/{{.Architecture}} ` + runtimeTag + `") echo linux/amd64 ;;
"build --target runtime "*) ` + controllerBuildScript + ` ;;
"image inspect --format {{json .RepoTags}} ` + controllerTag + `") echo '["` + controllerTag + `"]' ;;
"image inspect --format {{.Os}}/{{.Architecture}} ` + controllerTag + `") echo linux/amd64 ;;
"image inspect ` + developmentPostgres + `") [ -f ` + shellQuote(controllerTagDone) + ` ] || exit 93 ;;
"image inspect ` + postgresStaging + `") exit 1 ;;
"tag ` + developmentPostgres + ` ` + postgresStaging + `") ;;
"image inspect --format {{json .RepoTags}} ` + postgresStaging + `") echo '["` + postgresStaging + `"]' ;;
"image inspect --format {{.Os}}/{{.Architecture}} ` + postgresStaging + `") echo linux/amd64 ;;
"image save --platform linux/amd64 --output "*) ;;
"exec k3d-occ-dev-serial-server-0 ctr -n k8s.io images list") printf '` + imageList + `' ;;
"exec k3d-occ-dev-serial-server-0 ctr -n k8s.io images tag ` + runtimeTag + ` ` + runtimeImported + `") ` + runtimeTagScript + ` ;;
"exec k3d-occ-dev-serial-server-0 ctr -n k8s.io images tag ` + controllerTag + ` ` + controllerImported + `") [ -f ` + shellQuote(controllerImportDone) + ` ] || exit 92; ` + recordEvent("controller-tag-done") + `; : > ` + shellQuote(controllerTagDone) + ` ;;
"exec k3d-occ-dev-serial-server-0 ctr -n k8s.io images tag ` + postgresStaging + ` ` + postgresImported + `") ;;
"image rm ` + postgresStaging + `") ` + recordEvent("postgres-import-done") + `; : > ` + shellQuote(postgresDone) + ` ;;`,
				"k3d": `"cluster list -o json") if [ -f ` + shellQuote(filepath.Join(root, "created")) + ` ]; then echo '[{"name":"occ-dev-serial"}]'; else echo '[]'; fi ;;
"cluster create occ-dev-serial "*) : > ` + shellQuote(filepath.Join(root, "created")) + ` ;;
"kubeconfig get occ-dev-serial") printf '%s\n' 'contexts:' '- name: k3d-occ-dev-serial' '  context:' '    cluster: owned' 'clusters:' '- name: owned' '  cluster:' '    server: https://127.0.0.1:6443' ;;
"image import --mode direct ` + runtimeArchive + ` "*) [ -f ` + shellQuote(runtimeBuildDone) + ` ] || exit 94; ` + recordEvent("runtime-import-done") + `; : > ` + shellQuote(runtimeImportDone) + ` ;;
"image import --mode direct ` + controllerArchive + ` "*) [ -f ` + shellQuote(controllerBuildDone) + ` ] || exit 91; ` + recordEvent("controller-import-done") + `; : > ` + shellQuote(controllerImportDone) + ` ;;
"image import --mode direct ` + postgresArchive + ` "*) ;;
"cluster delete occ-dev-serial") ;;`,
				"kubectl": `"--kubeconfig "*" --context k3d-occ-dev-serial get --raw=/version") ;;
"--kubeconfig ` + filepath.Join(state, "kubeconfig") + ` --context k3d-occ-dev-serial --request-timeout 75s get nodes -o json") echo $$ > ` + shellQuote(probePID) + `; : > ` + shellQuote(probeReady) + `; while :; do :; done ;;
"create -f ` + filepath.Join(state, "network-probe-") + `"*"-occ-netcheck-other-"*".json -o json") echo $$ > ` + shellQuote(probePID) + `; : > ` + shellQuote(probeReady) + `; while :; do :; done ;;`,
				"helm":    `"show chart "*) exit 45 ;;`,
				"python3": "",
				"yq":      `"-o=json .") echo '{}' ;;`,
			})
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			var output, diagnostic bytes.Buffer
			err := upK3d(ctx, Options{Repository: root, Out: &output, Err: &diagnostic}, "none", nil, nil)
			calls := commands()
			rawEvents, readErr := os.ReadFile(eventsFile)
			if readErr != nil {
				t.Fatal(readErr)
			}
			events := strings.Fields(string(rawEvents))
			assertEventOrder := func(want ...string) {
				t.Helper()
				previous := -1
				for _, name := range want {
					found := -1
					for i, event := range events {
						if event == name {
							found = i
							break
						}
					}
					if found <= previous {
						t.Fatalf("completion event %q out of order or missing in %v (calls=%v)", name, events, calls)
					}
					previous = found
				}
			}

			if mode == "workspace-write" {
				if err == nil || !strings.Contains(err.Error(), "import the development controller image: ") || !strings.Contains(err.Error(), "exit status 48") {
					t.Fatalf("want controller build exit 48 after serial runtime build, got %v; commands: %v", err, calls)
				}
				assertExited(t, probePID)
				assertEventOrder("runtime-build-done", "runtime-import-done", "runtime-tag-done", "controller-build-start")
			} else {
				if err == nil || !strings.Contains(err.Error(), "fixture routing download refused") {
					t.Fatalf("want routing refusal after full-access source runtime build, got %v; commands: %v", err, calls)
				}
				if !strings.Contains(output.String(), "Workspace-write sandbox proof is not applicable and was not performed: danger-full-access was explicitly selected.") {
					t.Fatalf("missing danger-full-access notice: %s", &output)
				}
				for _, call := range calls {
					if strings.HasPrefix(call, "node ") {
						t.Fatalf("Codex check ran in danger-full-access mode: %v", calls)
					}
				}
				assertExited(t, probePID)
				assertEventOrder(
					"controller-build-done",
					"controller-import-done",
					"controller-tag-done",
					"postgres-import-done",
					"runtime-build-start",
					"runtime-build-done",
					"runtime-import-done",
					"runtime-tag-done",
				)
			}
		})
	}
}

// A cleanup failure must neither replace an unclassified primary nor disappear
// when cleanup itself is the only failure. Error text and errors.Is remain intact.
func TestStartupCleanupAttribution(t *testing.T) {
	original := errors.New("private primary error")
	cleanup := errors.New("private cleanup error")
	for _, tc := range []struct {
		name    string
		primary error
		stage   string
	}{
		{"unknown primary", original, "unknown"},
		{"known primary", startupError("routing", original), "routing"},
		{"cleanup only", nil, "network-cleanup"},
		{"secondary deadline", errors.Join(original, context.DeadlineExceeded), "unknown"},
		{"tagged secondary cancellation", startupError("routing", errors.Join(original, context.Canceled)), "routing"},
		{"successive cleanup", joinStartupCleanup(startupError("routing", original), startupError("network-cleanup", cleanup)), "routing"},
		{"wrapped cancellation", fmt.Errorf("request failed: %w", context.Canceled), "canceled"},
		{"wrapped deadline", fmt.Errorf("request failed: %w", context.DeadlineExceeded), "deadline"},
		{"wrapped cleanup failure", fmt.Errorf("import image: %w", joinStartupCleanup(original, cleanup)), "unknown"},
		{"wrapped known primary", fmt.Errorf("import image: %w", startupError("routing", original)), "routing"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := joinStartupCleanup(tc.primary, startupError("network-cleanup", cleanup))
			stage, failed := startupFailureDetails(got)
			if stage != tc.stage || !failed {
				t.Fatalf("got %s/%t", stage, failed)
			}
			if got.Error() != errors.Join(tc.primary, cleanup).Error() || !errors.Is(got, cleanup) || (tc.primary != nil && !errors.Is(got, tc.primary)) {
				t.Fatal("lost original errors")
			}
		})
	}
	wrapped := fmt.Errorf("import image: %w", joinStartupCleanup(original, cleanup))
	if stage, failed := startupFailureDetails(wrapped); stage != "unknown" || !failed {
		t.Fatalf("ordinary wrapping dropped cleanup metadata: got %s/%t", stage, failed)
	}
	if stage, failed := startupFailureDetails(errors.Join(original, joinStartupCleanup(original, cleanup))); stage != "unknown" || failed {
		t.Fatalf("multi-error inherited sibling cleanup metadata: got %s/%t", stage, failed)
	}
}

func TestRoutingFailureKeepsOnlySelectedDetails(t *testing.T) {
	original := errors.New("primary failure")
	cleanup := routingError("manifest-apply", "envoy-gateway", errors.New("cleanup failure"))
	for _, tc := range []struct {
		name    string
		primary error
		want    string
	}{
		{"unclassified primary", original, ""},
		{"base routing receipt", startupError("routing", original), ""},
		{"joined error has no implicit primary", startupError("routing", errors.Join(original, cleanup)), ""},
		{"cancellation", routingError("manifest-download", "cert-manager", context.Canceled), ""},
		{"deadline", routingError("manifest-download", "cert-manager", context.DeadlineExceeded), ""},
		{"selected routing error", startupError("routing", fmt.Errorf("install controllers: %w", routingError("manifest-download", "cert-manager", original))), " routing_operation=manifest-download routing_controller=cert-manager"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// Tagged cleanup must not supply missing primary details, even when
			// an outer rollback joins another failure after the initial cleanup.
			got := joinStartupCleanup(joinStartupCleanup(tc.primary, cleanup), cleanup)
			if suffix := routingFailureSuffix(got); suffix != tc.want {
				t.Fatalf("got routing suffix %q, want %q", suffix, tc.want)
			}
			if !errors.Is(got, tc.primary) || !errors.Is(got, cleanup) {
				t.Fatal("lost primary or cleanup error chain")
			}
		})
	}
}

// Exercise the in-process Go seccomp readiness failure reporting without starting the installer or a cluster.
func TestDevelopmentCodexReadinessStderr(t *testing.T) {
	t.Run("writable", func(t *testing.T) { testDevelopmentCodexReadinessStderr(t, false) })
	t.Run("closed reader", func(t *testing.T) { testDevelopmentCodexReadinessStderr(t, true) })
}

func testDevelopmentCodexReadinessStderr(t *testing.T, closedReader bool) {
	t.Helper()
	repository, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	repository, err = filepath.EvalSymlinks(repository)
	if err != nil {
		t.Fatal(err)
	}
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	state := filepath.Join(root, "state")
	if err := os.Mkdir(state, 0700); err != nil {
		t.Fatal(err)
	}
	tools := t.TempDir()
	const host = "unix:///tmp/codex-readiness-fixture.sock"
	data, err := json.Marshal(map[string]any{
		"version": 3, "repository": repository, "computeDriver": "kubernetes",
		"deploymentMode": "k3d", "sandboxDriver": "none", "containerEngine": "docker",
		"cluster": "occ-dev-readiness", "dockerHost": host,
	})
	if err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string][]byte{"state.json": data, ".openclaw-development": []byte("openclaw-enterprise-development-v3\n"), "kubeconfig": []byte("{}\n")} {
		if err := os.WriteFile(filepath.Join(state, name), content, 0600); err != nil {
			t.Fatal(err)
		}
	}
	// Only kubectl is simulated; readiness and error reporting run in pure Go with no node on PATH.
	fixture := `#!/bin/sh
case "$7 $8" in
"get nodes") echo '{"items":[{"metadata":{"name":"k3d-occ-dev-readiness-server-0"}}]}' ;;
"get pod") echo '{"status":{"containerStatuses":[{"name":"probe","state":{"waiting":{"reason":"ErrImageNeverPull","message":"waiting-message-sentinel"}}}]}}' ;;
"create namespace"|"apply -f") ;;
"delete namespace") printf 'deleted\n' > "${2%/*}/deleted" ;;
*) exit 90 ;;
esac
`
	if err := os.WriteFile(filepath.Join(tools, "kubectl"), []byte(fixture), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", tools)
	t.Setenv("DOCKER_HOST", host)
	var output, diagnostic bytes.Buffer
	opts := Options{Repository: repository, Out: &output, Err: &diagnostic}
	if closedReader {
		// The concurrent runner passes a file directly to the helper, including a broken pipe.
		reader, writer, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer writer.Close()
		if err := reader.Close(); err != nil {
			t.Fatal(err)
		}
		opts.Err = writer
	}
	r := newRunner(opts)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	image := "registry.invalid/runtime@sha256:" + strings.Repeat("a", 64)
	err = r.concurrently(ctx, func(ctx context.Context, step *runner) error {
		profile, err := step.prepareDevelopmentCodexSandbox(ctx, &developmentState{directory: state}, image, 1)
		if profile != "" {
			t.Errorf("failure returned a profile: %q", profile)
		}
		return err
	})
	if err == nil || !strings.Contains(err.Error(), "dedicated Codex sandbox preparation failed: Timed out waiting for Pod ") {
		t.Fatalf("lost original readiness failure: %v", err)
	}
	if _, err := os.Stat(filepath.Join(state, "deleted")); err != nil {
		t.Fatalf("namespace deletion did not finish: %v", err)
	}
	entries, err := os.ReadDir(state)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "codex-seccomp-") {
			t.Fatalf("probe scratch remained after cleanup: %s", entry.Name())
		}
	}
	if closedReader {
		return
	}
	const marker = "OCE_CODEX_SECCOMP_READINESS_FAILURE {\"operation\":\"runtime-default-pod-readiness\",\"reason\":\"ErrImageNeverPull\"}\n"
	if strings.Count(diagnostic.String(), "OCE_CODEX_SECCOMP_READINESS_FAILURE") != 1 || !strings.HasPrefix(diagnostic.String(), marker) || !strings.Contains(diagnostic.String(), "Development Codex sandbox preparation failed: Timed out waiting for Pod ") {
		t.Fatalf("lost helper stderr: %s", &diagnostic)
	}
	if strings.Contains(diagnostic.String(), "waiting-message-sentinel") {
		t.Fatal("installer diagnostics included the Pod waiting message")
	}
}

func TestK3dPreflightRequiresGitAndConditionalNodeWithoutPython3OrYQ(t *testing.T) {
	for _, tc := range []struct {
		name           string
		mode           string
		omit           string
		want           string
		wantDockerCall bool
	}{
		{name: "missing git", mode: "workspace-write", omit: "git", want: "git is required on PATH"},
		{name: "missing node in workspace-write", mode: "workspace-write", omit: "node", want: "node is required on PATH"},
		{name: "missing node by default", mode: "", omit: "node", want: "node is required on PATH"},
		{name: "passes without python3 or yq in workspace-write", mode: "workspace-write", want: "a running docker container engine is required", wantDockerCall: true},
		{name: "passes without python3 yq or node in danger-full-access", mode: "danger-full-access", omit: "node", want: "a running docker container engine is required", wantDockerCall: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			state := filepath.Join(root, "state")
			for _, key := range []string{"DOCKER_CONTEXT", "OCC_DEVELOPMENT_CHANNEL_EGRESS", "OCC_DEVELOPMENT_SIGN_IN", "OCC_DEVELOPMENT_CONTROLLER_IMAGE", "OCC_KUBERNETES_RUNTIME_IMAGE", "OCC_DEVELOPMENT_REPOSITORY_INPUT_DIRECTORY", "OCC_DEVELOPMENT_REPOSITORY_IMAGE", developmentImageRegistrySetting} {
				t.Setenv(key, "")
			}
			for key, value := range map[string]string{
				"OCC_DEVELOPMENT_STATE_DIRECTORY":         state,
				"OCC_DEVELOPMENT_KUBERNETES_CLUSTER":      "occ-dev-tools",
				"OCC_DEVELOPMENT_CONTAINER_ENGINE":        "docker",
				"OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE": tc.mode,
				"DOCKER_HOST":                         "unix:///fixture/docker.sock",
				"OPENCLAW_DEV_PORT":                   "3000",
				"OCC_DEVELOPMENT_KUBERNETES_API_PORT": "6443",
				"OCC_DEVELOPMENT_BROWSER_PORT":        "8443",
			} {
				t.Setenv(key, value)
			}
			t.Setenv("PATH", t.TempDir())
			tools := map[string]string{
				"k3d":     "",
				"kubectl": "",
				"helm":    "",
				"git":     "",
				"node":    "",
				"docker":  `"version --format {{json .Server}}") exit 1 ;;`,
			}
			if tc.omit != "" {
				delete(tools, tc.omit)
			}
			commands := fakeProfileCommands(t, tools)
			err := upK3d(context.Background(), Options{Repository: root}, "none", nil, nil)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("got %v, want %q", err, tc.want)
			}
			calls := commands()
			if tc.wantDockerCall {
				if len(calls) != 1 || calls[0] != "docker version --format {{json .Server}}" {
					t.Fatalf("expected preflight to advance to engine check without python3/yq, got %v", calls)
				}
			} else if len(calls) != 0 {
				t.Fatalf("ran unexpected tool before preflight finished: %v", calls)
			}
			if _, err := os.Stat(state); !os.IsNotExist(err) {
				t.Fatalf("preflight created state directory: %v", err)
			}
		})
	}
}

func TestK3dRollbackPreservesStateWhenImageVolumeRemains(t *testing.T) {
	const cluster = "occ-dev-vol"
	const imageVolume = "k3d-" + cluster + "-images"
	for _, tc := range []struct {
		name           string
		volumeReply    string
		wantPreserved  bool
		wantSubstrings []string
	}{
		{
			name:           "matching image volume remains",
			volumeReply:    "echo " + imageVolume,
			wantPreserved:  true,
			wantSubstrings: []string{"rollback incomplete", "k3d image volume " + imageVolume + " remains", "label k3d.cluster=" + cluster},
		},
		{
			name:           "volume check fails",
			volumeReply:    "exit 51",
			wantPreserved:  true,
			wantSubstrings: []string{"rollback incomplete", "cannot confirm k3d image volume absence for " + imageVolume},
		},
		{
			name:          "unrelated volume name ignored",
			volumeReply:   "echo " + imageVolume + "-other",
			wantPreserved: false,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			state := filepath.Join(root, "state")
			for _, key := range []string{"DOCKER_CONTEXT", "OCC_DEVELOPMENT_SIGN_IN", "OCC_DEVELOPMENT_KEEP_ON_FAILURE", "OCC_DEVELOPMENT_CONTROLLER_IMAGE", "OCC_KUBERNETES_RUNTIME_IMAGE", "OCC_DEVELOPMENT_REPOSITORY_INPUT_DIRECTORY", "OCC_DEVELOPMENT_REPOSITORY_IMAGE", developmentImageRegistrySetting} {
				t.Setenv(key, "")
			}
			for key, value := range map[string]string{
				"OCC_DEVELOPMENT_STATE_DIRECTORY":     state,
				"OCC_DEVELOPMENT_KUBERNETES_CLUSTER":  cluster,
				"OCC_DEVELOPMENT_CONTAINER_ENGINE":    "docker",
				"OCC_DEVELOPMENT_K3D_DNS_RESOLVER":    "k3d",
				"DOCKER_HOST":                         "unix:///fixture/docker.sock",
				"OPENCLAW_DEV_PORT":                   "3000",
				"OCC_DEVELOPMENT_KUBERNETES_API_PORT": "6443",
				"OCC_DEVELOPMENT_BROWSER_PORT":        "8443",
			} {
				t.Setenv(key, value)
			}
			t.Setenv("PATH", t.TempDir())
			created := filepath.Join(root, "created")
			fakeProfileCommands(t, map[string]string{
				"k3d": `"cluster list -o json") if [ -f ` + shellQuote(created) + ` ]; then echo '[{"name":"` + cluster + `"}]'; else echo '[]'; fi ;;
"cluster create ` + cluster + ` "*) : > ` + shellQuote(created) + ` ;;
"kubeconfig get ` + cluster + `") exit 44 ;;
"cluster delete ` + cluster + `") ;;`,
				"kubectl": "",
				"helm":    "",
				"python3": "",
				"yq":      `"-o=json .") echo '{}' ;;`,
				"git":     "",
				"node":    "",
				"docker": `"version --format {{json .Server}}") echo '{"Platform":{"Name":"Docker"}}' ;;
"info") ;;
"exec k3d-` + cluster + `-server-0 nslookup registry-1.docker.io") ;;
"volume ls --filter label=k3d.cluster=` + cluster + ` --format {{.Name}}") ` + tc.volumeReply + ` ;;`,
			})
			var out bytes.Buffer
			err := upK3d(context.Background(), Options{Repository: root, Out: &out}, "none", nil, nil)
			if err == nil {
				t.Fatal("expected startup failure")
			}
			for _, want := range tc.wantSubstrings {
				if !strings.Contains(err.Error(), want) {
					t.Fatalf("error %q does not contain %q", err, want)
				}
			}
			wantFlag := fmt.Sprintf("cleanup_failed=%t", tc.wantPreserved)
			if !strings.Contains(out.String(), wantFlag) {
				t.Fatalf("output %q missing %q", out.String(), wantFlag)
			}
			_, statErr := os.Stat(filepath.Join(state, "state.json"))
			if tc.wantPreserved && statErr != nil {
				t.Fatalf("rollback deleted state.json while volume check was incomplete: %v", statErr)
			}
			if !tc.wantPreserved {
				if strings.Contains(err.Error(), "rollback incomplete") {
					t.Fatalf("unexpected rollback error: %v", err)
				}
				if !os.IsNotExist(statErr) {
					t.Fatalf("rollback retained state.json despite absent image volume: %v", statErr)
				}
			}
		})
	}
}

func TestInstallKubernetesControlPlaneRejectsEmptyIPsWithoutNilWrap(t *testing.T) {
	for _, tc := range []struct {
		name       string
		postgresIP string
		clusterIP  string
		want       string
	}{
		{name: "empty postgres pod IP", postgresIP: "", clusterIP: "172.18.0.2", want: "resolve PostgreSQL Pod IP: empty address"},
		{name: "empty kubernetes endpoint IP", postgresIP: "10.42.0.9", clusterIP: "", want: "resolve Kubernetes API endpoint IP: empty address"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			state := kubernetesOnlyOpenShellState(t)
			t.Setenv("PATH", t.TempDir())
			fakeProfileCommands(t, map[string]string{
				"kubectl": `"apply -f "*) ;;
"-n oce-system rollout status statefulset/postgres --timeout 1m0s") ;;
"-n oce-system get pod postgres-0 -o jsonpath={.status.podIP}") printf '%s' ` + shellQuote(tc.postgresIP) + ` ;;
"-n default get endpoints kubernetes -o jsonpath={.subsets[0].addresses[0].ip}") printf '%s' ` + shellQuote(tc.clusterIP) + ` ;;`,
			})
			r := newRunner(Options{Repository: state.Repository})
			err := r.installKubernetesControlPlane(context.Background(), state, "controller@"+profileTestDigest, "postgres@"+profileTestDigest, false, time.Minute)
			if err == nil || err.Error() != tc.want || strings.Contains(err.Error(), "%!w") {
				t.Fatalf("got %v, want %q", err, tc.want)
			}
		})
	}
}

func TestImportDevelopmentPostgresUsesRegistryWithoutEnginePull(t *testing.T) {
	server := newRegistryTestServer(t)
	postgres := server.serveImage("oce-smoke/postgres", "application/vnd.oci.image.manifest.v1+json", registryTestConfig("linux/amd64", registryTestRevision))
	_, digest, _ := strings.Cut(postgres, "@")

	t.Run("present in registry only", func(t *testing.T) {
		state := kubernetesOnlyOpenShellState(t)
		server0 := "k3d-" + state.Cluster + "-server-0"
		commands := fakeProfileCommands(t, map[string]string{
			"podman": `"image inspect ` + postgres + `") exit 1 ;;
"image inspect --format {{.Os}}/{{.Architecture}} ` + postgres + `") exit 1 ;;
"exec ` + server0 + ` ctr -n k8s.io images pull --plain-http --platform linux/amd64 ` + registryTestAddress + `:5000/oce-smoke/postgres@` + digest + `") ;;
"exec ` + server0 + ` ctr -n k8s.io images tag "*) ;;
"exec ` + server0 + ` ctr -n k8s.io images list") echo "` + postgres + ` application/vnd.oci.image.manifest.v1+json ` + digest + `" ;;
"container inspect --format ` + strings.ReplaceAll(registryNetworkAttachedFormat("k3d-"+state.Cluster), `"`, `\"`) + ` ` + registryTestContainer + `") echo present ;;
"network disconnect k3d-` + state.Cluster + ` ` + registryTestContainer + `") ;;`,
		})
		r := newRunner(Options{Repository: state.Repository})
		r.engine = "podman"
		r.env["OCC_DEVELOPMENT_POSTGRES_IMAGE"] = postgres
		r.imageRegistry = server.registry()
		r.imageRegistry.network, r.imageRegistry.address = "k3d-"+state.Cluster, registryTestAddress
		got, err := r.importDevelopmentPostgres(context.Background(), state)
		if err != nil || got != postgres {
			t.Fatalf("got %q, %v; calls=%v", got, err, commands())
		}
		for _, call := range commands() {
			if strings.HasPrefix(call, "podman pull ") {
				t.Fatalf("registry-pinned PostgreSQL image triggered engine pull: %s", call)
			}
		}
	})

	t.Run("missing from registry fails without engine pull", func(t *testing.T) {
		state := kubernetesOnlyOpenShellState(t)
		missing := server.host + "/oce-smoke/postgres@" + profileTestDigest
		commands := fakeProfileCommands(t, map[string]string{
			"podman": `"image inspect ` + missing + `") exit 1 ;;`,
		})
		r := newRunner(Options{Repository: state.Repository})
		r.engine = "podman"
		r.env["OCC_DEVELOPMENT_POSTGRES_IMAGE"] = missing
		r.imageRegistry = server.registry()
		r.imageRegistry.network, r.imageRegistry.address = "k3d-"+state.Cluster, registryTestAddress
		_, err := r.importDevelopmentPostgres(context.Background(), state)
		if err == nil || !strings.Contains(err.Error(), "explicitly selected PostgreSQL image must already exist locally or in the development image registry") {
			t.Fatalf("unexpected error: %v", err)
		}
		for _, call := range commands() {
			if strings.HasPrefix(call, "podman pull ") {
				t.Fatalf("missing registry PostgreSQL image triggered engine pull: %s", call)
			}
		}
	})
}
