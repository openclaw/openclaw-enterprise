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

// developmentCodexProfileNames asks the preparation script's own module for the
// localhost profile name it builds for every reviewed Codex version.
//
// The names are produced by the real Node code rather than restated here. A
// test that rebuilt the name from a version constant would agree with itself
// while the two sides drifted apart, which is exactly the failure this guards.
func developmentCodexProfileNames(t *testing.T) []string {
	t.Helper()
	// A minimal RuntimeDefault baseline: the derivation validates its shape and
	// appends the reviewed bwrap rules, so the resulting digest is stable
	// without needing a cluster to report a real node profile.
	const script = `
const { deriveCodexBwrapProfile, reviewedCodexVersions } = await import("../../scripts/lib/codex-seccomp-profile.ts");
const { developmentCodexProfileName } = await import("../../scripts/lib/codex-seccomp-k3d.ts");
const baseline = {
  architectures: ["SCMP_ARCH_X86_64"],
  defaultAction: "SCMP_ACT_ERRNO",
  syscalls: [
    { names: ["read"], action: "SCMP_ACT_ALLOW" },
    { names: ["clone3"], action: "SCMP_ACT_ERRNO", errnoRet: 38 },
  ],
};
process.stdout.write(JSON.stringify(reviewedCodexVersions.map((version) =>
  developmentCodexProfileName(deriveCodexBwrapProfile(baseline, { codexVersion: version }), version),
)));
`
	command := exec.Command("node", "--input-type=module", "-e", script)
	output, err := command.Output()
	if err != nil {
		t.Fatalf("could not build Codex profile names with the preparation module: %v", err)
	}
	var names []string
	if err := json.Unmarshal(output, &names); err != nil {
		t.Fatalf("invalid profile name list: %v", err)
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
	waitFor         string
	certManagerOnly bool
}

func (transport *k3dOrderingTransport) RoundTrip(request *http.Request) (*http.Response, error) {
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

func TestK3dCodexPreflightOrdering(t *testing.T) {
	for _, scenario := range []string{
		"refused",
		"invalid result",
		"cleanup failure",
		"cancelled",
		"accepted",
		"API failure",
		"OpenShell routing",
		"routing and rollback failure",
		"routing and probe cleanup failure",
		"controller import failure",
		"controller fails during runtime import",
		"runtime import failure",
		"network check failure",
		"danger-full-access overlaps runtime and routing",
		"keep on failure",
	} {
		t.Run(scenario, func(t *testing.T) {
			root := t.TempDir()
			state := filepath.Join(root, "state")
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
				imageCases += `"image inspect ` + staging + `") exit 1 ;;
"tag ` + image + ` ` + staging + `") ;;
"image inspect --format {{json .RepoTags}} ` + staging + `") echo '["` + staging + `"]' ;;
"image inspect --format {{.Os}}/{{.Architecture}} ` + staging + `") echo linux/amd64 ;;
"exec k3d-occ-dev-order-server-0 ctr -n k8s.io images tag ` + staging + ` ` + imported + `") ;;
"image rm ` + staging + `") ;;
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
			probe := "echo 'sandbox fixture refused' >&2; exit 42"
			switch scenario {
			case "accepted":
				probe = `echo '{"mode":"RuntimeDefault","profileName":""}'`
			case "invalid result":
				probe = `echo '{"mode":"Unconfined","profileName":""}'`
			case "cancelled":
				probe = ": > " + shellQuote(filepath.Join(root, "probing")) + "; while :; do :; done"
			case "controller import failure":
				// The controller image is missing, and the import reports it only
				// once the Codex check is running, so its failure must stop the check.
				// PATH holds only fixtures, so both wait with shell builtins.
				probe = "echo $$ > " + shellQuote(probePID) + "; while :; do :; done"
				controllerPresent = "while [ ! -s " + shellQuote(probePID) + " ]; do :; done; exit 1"
			case "controller fails during runtime import":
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
				probe = "echo $$ > " + shellQuote(probePID) + "; while :; do :; done"
				networkProbe = "while [ ! -s " + shellQuote(probePID) + " ]; do :; done; exit 1"
			case "danger-full-access overlaps runtime and routing":
				// In danger-full-access mode the Codex check is skipped, so routing
				// starts while the image branch imports the runtime image.
				runtimeImportCommand = "echo $$ > " + shellQuote(runtimeImportPID) + "; : > " + shellQuote(runtimeImportReady) + "; while :; do :; done"
				transport.waitFor = runtimeImportReady
			}
			deleteResult := ":"
			if scenario == "cleanup failure" || scenario == "routing and rollback failure" {
				deleteResult = "exit 43"
			}
			apiResult := ":"
			if scenario == "API failure" {
				apiResult = "exit 44"
			}
			// PATH contains only our fixtures. Even an unexpected tool cannot
			// fall through to a real infrastructure executable on the host.
			t.Setenv("PATH", t.TempDir())
			commands := fakeProfileCommands(t, map[string]string{
				"git": `"rev-parse --verify HEAD") echo 0123456789abcdef0123456789abcdef01234567 ;;`,
				"docker": `"version --format {{json .Server}}") echo '{"Platform":{"Name":"Docker"}}' ;;
"info") ;;
"image inspect --format {{ index .Config.Labels "*) echo 0123456789abcdef0123456789abcdef01234567 ;;
"exec k3d-occ-dev-order-server-0 nslookup registry-1.docker.io") ;;
"image inspect ` + runtimeImage + `") ;;
"image inspect ` + controllerImage + `") ` + controllerPresent + ` ;;
"image inspect ` + developmentPostgres + `") ;;
` + imageCases + `"image save --platform linux/amd64 --output "*) ;;
"exec k3d-occ-dev-order-server-0 ctr -n k8s.io images list") printf '` + imageList + `' ;;`,
				"k3d": `"cluster list -o json") if [ -f ` + shellQuote(filepath.Join(root, "created")) + ` ]; then echo '[{"name":"occ-dev-order"}]'; else echo '[]'; fi ;;
"cluster create occ-dev-order "*) : > ` + shellQuote(filepath.Join(root, "created")) + ` ;;
"kubeconfig get occ-dev-order") printf '%s\n' 'contexts:' '- name: k3d-occ-dev-order' '  context:' '    cluster: owned' 'clusters:' '- name: owned' '  cluster:' '    server: https://127.0.0.1:6443' ;;
"image import --mode direct ` + filepath.Join(state, developmentImportArchive(staging)) + ` "*) ` + runtimeImportCommand + ` ;;
"image import --mode direct "*) [ "$KUBECONFIG" = ` + shellQuote(filepath.Join(state, "kubeconfig")) + ` ] && [ -f "$KUBECONFIG" ] && [ -f ` + shellQuote(filepath.Join(state, "container-kubeconfig")) + ` ] ;;
"cluster delete occ-dev-order") ` + deleteResult + ` ;;`,
				"kubectl": `"--kubeconfig "*" --context k3d-occ-dev-order get --raw=/version") ` + apiResult + ` ;;
"create -f ` + filepath.Join(state, "network-probe-") + `"*"-occ-netcheck-other-"*".json -o json") ` + networkProbe + ` ;;
"create -f ` + filepath.Join(state, "network-probe-") + `"*"-occ-netcheck-target-"*".json -o json") : > ` + shellQuote(transport.waitFor) + `; while :; do :; done ;;
"delete --raw /api/v1/namespaces/occ-netcheck-other-"*) echo 'probe cleanup refused' >&2; exit 46 ;;`,
				"helm": `"show chart "*) ` + chartResult + ` ;;`,
				"node": `"scripts/prepare-development-codex-seccomp.ts ` + state + ` ` + imported + ` 41") [ -f ` + shellQuote(filepath.Join(state, "state.json")) + ` ] && [ ! -e ` + shellQuote(filepath.Join(state, "installation.yaml")) + ` ] || exit 96
` + probe + ` ;;`,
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
			var output, diagnostic bytes.Buffer
			err := upK3d(ctx, Options{Repository: root, Out: &output, Err: &diagnostic}, driver, nil, nil)
			calls := commands()
			primary, cleanupFailed := "unknown", false
			switch scenario {
			case "accepted", "OpenShell routing", "danger-full-access overlaps runtime and routing":
				primary = "routing"
			case "routing and rollback failure", "routing and probe cleanup failure":
				primary, cleanupFailed = "routing", true
			case "controller import failure", "controller fails during runtime import":
				primary = "controller-image-import"
			case "network check failure":
				primary = "network-verification"
			case "refused", "invalid result", "keep on failure", "cleanup failure":
				primary = "codex-sandbox-preparation"
				cleanupFailed = scenario == "cleanup failure"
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
				wantError = "invalid dedicated Codex sandbox preparation result"
			case "API failure":
				wantError = "exit status 44"
			case "OpenShell routing", "routing and rollback failure", "routing and probe cleanup failure":
				wantError = "fixture routing download refused"
			case "controller import failure", "controller fails during runtime import":
				wantError = "import the development controller image: explicitly selected controller image must already exist locally"
			case "runtime import failure":
				wantError = "k3d failed: exit status 47"
			case "network check failure":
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
			if scenario == "controller fails during runtime import" || scenario == "danger-full-access overlaps runtime and routing" {
				if ctx.Err() != nil {
					t.Fatalf("the runtime import outlived the failure: %v", ctx.Err())
				}
				assertExited(t, runtimeImportPID)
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
			stages := []string{"k3d cluster create ", "docker exec k3d-occ-dev-order-server-0 nslookup ", "k3d kubeconfig get ", "kubectl --kubeconfig "}
			runtimeImport := "k3d image import --mode direct " + filepath.Join(state, developmentImportArchive(staging)) + " "
			if scenario == "controller fails during runtime import" || scenario == "runtime import failure" || scenario == "danger-full-access overlaps runtime and routing" {
				stages = append(stages, "docker tag "+runtimeImage, runtimeImport)
				if index("node ") >= 0 {
					t.Fatal("Codex check ran despite aborted runtime import or danger-full-access mode")
				}
			} else if driver == "none" && scenario != "API failure" {
				stages = append(stages, "docker tag "+runtimeImage, runtimeImport, "docker exec k3d-occ-dev-order-server-0 ctr -n k8s.io images tag "+staging+" ", "node scripts/prepare-development-codex-seccomp.ts ")
			} else if scenario == "routing and rollback failure" {
				if index(runtimeImport) < 0 || index("helm show chart ") < 0 || index("node ") >= 0 {
					t.Fatal("expected OpenShell asset preparation before routing refusal")
				}
			} else if scenario == "routing and probe cleanup failure" {
				deletion := index("kubectl delete --raw /api/v1/namespaces/occ-netcheck-other-")
				rollback := index("k3d cluster delete occ-dev-order")
				if deletion < 0 || rollback <= deletion || strings.Contains(err.Error(), "exit status 46") {
					t.Fatal("probe cleanup must precede successful rollback without replacing the routing error")
				}
			} else {
				if index(runtimeImport) >= 0 || index("node ") >= 0 {
					t.Fatal("runtime work preceded its prerequisite")
				}
			}
			if scenario != "keep on failure" {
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
			if scenario == "API failure" {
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
			} else if scenario == "cleanup failure" || scenario == "routing and rollback failure" {
				if !strings.Contains(err.Error(), "rollback incomplete") || !strings.Contains(err.Error(), "exit status 43") {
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

// Source-built runtime and controller images must stay serial in workspace-write
// mode so two concurrent engine builds cannot compete on the developer host.
func TestK3dSourceRuntimeBuildStaysSerialWithControllerBuild(t *testing.T) {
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
	runtimeImported := "docker.io/library/openclaw-enterprise-runtime@" + profileTestDigest
	runtimeBuilt := filepath.Join(root, "runtime-built")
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
	t.Setenv("PATH", t.TempDir())
	commands := fakeProfileCommands(t, map[string]string{
		"git": `"rev-parse --verify HEAD") echo 0123456789abcdef0123456789abcdef01234567 ;;`,
		"docker": `"version --format {{json .Server}}") echo '{"Platform":{"Name":"Docker"}}' ;;
"info") ;;
"exec k3d-occ-dev-serial-server-0 nslookup registry-1.docker.io") ;;
"image inspect --format {{.Id}} ` + runtimeTag + `") echo sha256:fixture ;;
"build -f deploy/runtime/Dockerfile "*) : > ` + shellQuote(runtimeBuilt) + ` ;;
"image inspect --format {{json .RepoTags}} ` + runtimeTag + `") echo '["` + runtimeTag + `"]' ;;
"image inspect --format {{.Os}}/{{.Architecture}} ` + runtimeTag + `") echo linux/amd64 ;;
"image save --platform linux/amd64 --output "*) ;;
"exec k3d-occ-dev-serial-server-0 ctr -n k8s.io images list") printf '%s\n' '` + runtimeTag + ` application/vnd.oci.image.manifest.v1+json ` + profileTestDigest + `' ;;
"exec k3d-occ-dev-serial-server-0 ctr -n k8s.io images tag ` + runtimeTag + ` ` + runtimeImported + `") ;;
"build --target runtime "*) [ -f ` + shellQuote(runtimeBuilt) + ` ] || exit 98; while [ ! -f ` + shellQuote(probeReady) + ` ]; do :; done; exit 48 ;;`,
		"k3d": `"cluster list -o json") if [ -f ` + shellQuote(filepath.Join(root, "created")) + ` ]; then echo '[{"name":"occ-dev-serial"}]'; else echo '[]'; fi ;;
"cluster create occ-dev-serial "*) : > ` + shellQuote(filepath.Join(root, "created")) + ` ;;
"kubeconfig get occ-dev-serial") printf '%s\n' 'contexts:' '- name: k3d-occ-dev-serial' '  context:' '    cluster: owned' 'clusters:' '- name: owned' '  cluster:' '    server: https://127.0.0.1:6443' ;;
"image import --mode direct "*) ;;
"cluster delete occ-dev-serial") ;;`,
		"kubectl": `"--kubeconfig "*" --context k3d-occ-dev-serial get --raw=/version") ;;`,
		"helm":    `"show chart "*) exit 45 ;;`,
		"node":    `"scripts/prepare-development-codex-seccomp.ts ` + state + ` ` + runtimeImported + ` 41") echo $$ > ` + shellQuote(probePID) + `; : > ` + shellQuote(probeReady) + `; while :; do :; done ;;`,
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var output, diagnostic bytes.Buffer
	err := upK3d(ctx, Options{Repository: root, Out: &output, Err: &diagnostic}, "none", nil, nil)
	calls := commands()
	if err == nil || !strings.Contains(err.Error(), "import the development controller image: ") || !strings.Contains(err.Error(), "exit status 48") {
		t.Fatalf("want controller build exit 48 after serial runtime build, got %v; commands: %v", err, calls)
	}
	assertExited(t, probePID)
	index := func(prefix string) int {
		for i, call := range calls {
			if strings.HasPrefix(call, prefix) {
				return i
			}
		}
		return -1
	}
	runtimeBuild := index("docker build -f deploy/runtime/Dockerfile ")
	runtimeImport := index("k3d image import --mode direct " + filepath.Join(state, developmentImportArchive(runtimeTag)) + " ")
	controllerBuild := index("docker build --target runtime ")
	if runtimeBuild < 0 || runtimeImport <= runtimeBuild || controllerBuild <= runtimeImport {
		t.Fatalf("source-built runtime must finish importing before controller build starts: runtimeBuild=%d runtimeImport=%d controllerBuild=%d; calls=%v", runtimeBuild, runtimeImport, controllerBuild, calls)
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

// Exercise the actual Go -> Node boundary without starting the installer or a cluster.
func TestDevelopmentCodexReadinessStderr(t *testing.T) {
	t.Run("writable", func(t *testing.T) { testDevelopmentCodexReadinessStderr(t, false) })
	t.Run("closed reader", func(t *testing.T) { testDevelopmentCodexReadinessStderr(t, true) })
}

func testDevelopmentCodexReadinessStderr(t *testing.T, closedReader bool) {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal(err)
	}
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
	if err := os.Symlink(node, filepath.Join(tools, "node")); err != nil {
		t.Fatal(err)
	}
	// Only kubectl is simulated; readiness and error reporting run in the real helper.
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
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) || exitErr.ExitCode() != 1 || err.Error() != "dedicated Codex sandbox preparation failed: exit status 1" {
		t.Fatalf("lost original subprocess failure: %v", err)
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
