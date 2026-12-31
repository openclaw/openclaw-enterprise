package occdev

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"go.yaml.in/yaml/v3"
)

// These tests cover the Kubernetes-only OpenShell profile one launcher step at a
// time. A full dev-up fixture would also have to stand in for the pinned routing
// controller downloads and network-policy probes, which only a real cluster proves
// (see dev-up-openshell-k3d-real and local-first-agent-openshell-k3d-real).

const profileTestDigest = "sha256:bd9d96fe8c9dd178028e74a99f9212fc00098123bae238a25d340ad9426b646e"

// fakeProfileCommands puts fake binaries on PATH. Each records its arguments and
// answers only the listed cases, so a step that issues a new command fails.
func fakeProfileCommands(t *testing.T, scripts map[string]string) func() []string {
	t.Helper()
	directory := t.TempDir()
	log := filepath.Join(directory, "commands.log")
	if err := os.WriteFile(log, nil, 0600); err != nil {
		t.Fatal(err)
	}
	for name, cases := range scripts {
		body := "#!/bin/sh\nprintf '%s %s\\n' " + name + " \"$*\" >> " + shellQuote(log) +
			"\ncase \"$*\" in\n" + cases + "\n*) echo \"unexpected: " + name + " $*\" >&2; exit 97 ;;\nesac\n"
		if err := os.WriteFile(filepath.Join(directory, name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", directory+string(os.PathListSeparator)+os.Getenv("PATH"))
	return func() []string {
		data, err := os.ReadFile(log)
		if err != nil {
			t.Fatal(err)
		}
		if len(data) == 0 {
			return nil
		}
		return strings.Split(strings.TrimSpace(string(data)), "\n")
	}
}

func kubernetesOnlyOpenShellState(t *testing.T) *developmentState {
	t.Helper()
	repository, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	// Match LocalSetup state permissions independently of the test runner umask.
	directory := t.TempDir()
	if err := os.Chmod(directory, 0700); err != nil {
		t.Fatal(err)
	}
	return &developmentState{
		Version:           3,
		Repository:        repository,
		ComputeDriver:     "kubernetes",
		SandboxDriver:     "openshell",
		DeploymentMode:    "k3d",
		PlatformNamespace: "oce-system",
		APIPort:           3000,
		BrowserPort:       8443,
		Cluster:           "occ-dev-owned",
		ContainerEngine:   "docker",
		directory:         directory,
	}
}

func readJSONFile(t *testing.T, path string) map[string]any {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var value map[string]any
	if err := json.Unmarshal(data, &value); err != nil {
		t.Fatal(err)
	}
	return value
}

// jsonValue normalizes a literal through JSON so it compares with decoded files.
func jsonValue(t *testing.T, value any) any {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	var normalized any
	if err := json.Unmarshal(data, &normalized); err != nil {
		t.Fatal(err)
	}
	return normalized
}

func TestKubernetesOnlyClusterPinsItsNodeAndKeepsVerifiedImages(t *testing.T) {
	state := kubernetesOnlyOpenShellState(t)
	args := kubernetesOnlyClusterArgs(state, 41, 6443, 5)

	value := func(flag string) string {
		index := slices.Index(args, flag)
		if index < 0 || index+1 >= len(args) {
			t.Fatalf("missing %s in %v", flag, args)
		}
		return args[index+1]
	}
	if value("--image") != openShellK3sImage || !strings.Contains(openShellK3sImage, "@sha256:") {
		t.Fatalf("the k3d node must use the digest-pinned OpenShell k3s image: %v", args)
	}
	// A failed node must not leave cluster creation waiting without a deadline.
	if value("--timeout") != "41s" {
		t.Fatalf("unexpected cluster timeout: %v", args)
	}
	// Imported images use pull policy Never, so image GC must not drop them.
	for _, required := range []string{
		"--kubelet-arg=image-gc-high-threshold=100@server:*",
		"--kubelet-arg=image-gc-low-threshold=99@server:*",
		"127.0.0.1:3000:30080@loadbalancer",
		"127.0.0.1:8443:30081@loadbalancer",
	} {
		if !slices.Contains(args, required) {
			t.Fatalf("missing %q in %v", required, args)
		}
	}
	// The Kubernetes-only profile owns its k3d network; it never joins a Compose one.
	if slices.Contains(args, "--network") {
		t.Fatalf("the Kubernetes-only cluster must not join another network: %v", args)
	}
}

func TestKubernetesOnlyOpenShellInstallationUsesInClusterServices(t *testing.T) {
	state := kubernetesOnlyOpenShellState(t)
	assets := &openShellDevelopmentAssets{}
	if err := writeInstallation(state, "runtime@"+profileTestDigest, assets, "10.43.0.50", "", "10.42.0.1/32"); err != nil {
		t.Fatal(err)
	}
	if err := configureDevelopmentRouting(state, []string{"10.42.0.0/24"}, nil); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(state.directory, "installation.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	text := string(data)
	for _, required := range []string{
		"id: sandbox-openshell-development",
		"endpoint: https://openshell-gateway.oce-system.svc.cluster.local:8080",
		"requestTimeoutMs: 30000",
		"mode: inCluster",
		"mountPath: /sandbox/oce/workspace",
		"userNamespaces: false",
	} {
		if !strings.Contains(text, required) {
			t.Fatalf("installation.yaml is missing %q", required)
		}
	}
	for _, removed := range []string{"integrationMode:", "sandboxNamePrefix:", "operatorWorkspaceResources:"} {
		if strings.Contains(text, removed) {
			t.Fatalf("installation.yaml still contains %q", removed)
		}
	}
	// Default Gateway authentication must not opt into static-inference authority.
	if strings.Contains(text, "insecureTransport:") ||
		!strings.Contains(text, "mode: mtls") || !strings.Contains(text, "rootCertificatePath: /etc/openclaw/openshell/ca.crt") {
		t.Fatal("expected authenticated Gateway without static inference")
	}
	// In-cluster Drivers authenticate with their ServiceAccounts, not a host kubeconfig.
	if strings.Contains(text, "kubeconfigPath") {
		t.Fatal("the Kubernetes-only Installation must not reference a kubeconfig")
	}

	var installation struct {
		Drivers struct {
			CredentialProxy struct {
				ID             string `yaml:"id"`
				Implementation string `yaml:"implementation"`
			} `yaml:"credential_proxy"`
			TokenService struct {
				ID string `yaml:"id"`
			} `yaml:"token_service"`
			Sandbox struct {
				ID            string `yaml:"id"`
				Configuration struct {
					StartupDelayMs *int `yaml:"startupDelayMs"`
				} `yaml:"configuration"`
			} `yaml:"sandbox"`
			Compute struct {
				Configuration struct {
					Network struct {
						ProviderHarness          map[string]any `yaml:"providerHarness"`
						GatewayTrustedProxyCidrs []string       `yaml:"gatewayTrustedProxyCidrs"`
					} `yaml:"network"`
					GatewayRouting map[string]any `yaml:"gatewayRouting"`
				} `yaml:"configuration"`
			} `yaml:"compute"`
		} `yaml:"drivers"`
	}
	if err := yaml.Unmarshal(data, &installation); err != nil {
		t.Fatal(err)
	}
	sandbox := installation.Drivers.Sandbox.Configuration
	// Authenticated Harness readiness gates startup; an extra fixed wait delays every Sandbox.
	if sandbox.StartupDelayMs != nil {
		t.Fatalf("development must use observed readiness without a fixed delay: %d", *sandbox.StartupDelayMs)
	}
	if installation.Drivers.TokenService.ID != "occ" || strings.Contains(text, "credential_gateway:") {
		t.Fatal("the local OpenShell profile must use OCC TokenService for Source enrollment")
	}
	proxy := installation.Drivers.CredentialProxy
	if proxy.ID != installation.Drivers.Sandbox.ID || proxy.Implementation != "openshell" {
		t.Fatalf("expected the local profile to select the bundled OpenShell Credential Proxy: %+v", proxy)
	}
	compute := installation.Drivers.Compute.Configuration
	// Agent Gateways reach the OpenShell gateway that this profile installs in its
	// own platform Namespace.
	if !reflect.DeepEqual(compute.Network.ProviderHarness, map[string]any{
		"namespace": "oce-system",
		"podLabels": map[string]any{"app.kubernetes.io/name": "openshell", "app.kubernetes.io/instance": "openshell-gateway"},
		"address":   "10.43.0.50",
		"port":      8080,
	}) {
		t.Fatalf("unexpected provider Harness peer: %#v", compute.Network.ProviderHarness)
	}
	if compute.GatewayRouting != nil {
		t.Fatalf("Helm supplies routing outside the Installation: %#v", compute.GatewayRouting)
	}
	if !reflect.DeepEqual(compute.Network.GatewayTrustedProxyCidrs, []string{"10.42.0.0/24"}) {
		t.Fatalf("unexpected trusted proxies: %v", compute.Network.GatewayTrustedProxyCidrs)
	}
}

func TestKubernetesOnlyOpenShellGatewayAdmitsOnlyItsClients(t *testing.T) {
	policies := developmentOpenShellNetworkPolicies(&developmentState{}, "oce-system", map[string]string{"app.kubernetes.io/managed-by": "openclaw-development"})
	items := jsonValue(t, policies).(map[string]any)["items"].([]any)
	var ingress map[string]any
	for _, item := range items {
		policy := item.(map[string]any)
		if policy["metadata"].(map[string]any)["name"] == "openclaw-development-openshell-ingress" {
			ingress = policy["spec"].(map[string]any)
		}
	}
	if ingress == nil {
		t.Fatal("missing OpenShell gateway ingress policy")
	}
	// API, worker and Agent Gateway access is separate from the managed supervisor rule.
	expected := jsonValue(t, []any{
		map[string]any{"podSelector": map[string]any{
			"matchLabels": map[string]string{"app.kubernetes.io/name": "openclaw-enterprise", "app.kubernetes.io/instance": "openclaw-enterprise"},
			"matchExpressions": []any{map[string]any{
				"key": "app.kubernetes.io/component", "operator": "In", "values": []string{"api", "worker"},
			}},
		}},
		map[string]any{
			"namespaceSelector": map[string]any{
				"matchExpressions": []any{map[string]any{"key": "openclaw.dev/gateway-namespace", "operator": "Exists"}},
			},
			"podSelector": map[string]any{"matchLabels": map[string]string{
				"app.kubernetes.io/managed-by": "openclaw-enterprise", "openclaw.dev/workload-role": "gateway",
			}},
		},
	})
	rules := ingress["ingress"].([]any)
	if len(rules) != 1 || !reflect.DeepEqual(rules[0].(map[string]any)["from"], expected) {
		t.Fatalf("unexpected OpenShell gateway ingress: %#v", rules)
	}
	if !reflect.DeepEqual(rules[0].(map[string]any)["ports"], jsonValue(t, []any{map[string]any{"protocol": "TCP", "port": 8080}})) {
		t.Fatalf("OpenShell gateway ingress must admit only its API port: %#v", rules)
	}
}

func TestKubernetesOnlyOpenShellGatewayInstallsImportedImagesBehindAClusterIP(t *testing.T) {
	for _, candidate := range []bool{false, true} {
		t.Run(fmt.Sprintf("candidate=%t", candidate), func(t *testing.T) {
			state := kubernetesOnlyOpenShellState(t)
			root := t.TempDir()
			chart := filepath.Join(root, "chart")
			manifest := filepath.Join(root, "agent-sandbox.yaml")
			for _, path := range []string{chart, manifest} {
				if err := os.WriteFile(path, nil, 0600); err != nil {
					t.Fatal(err)
				}
			}
			// Fixed source pins guard the released default; candidate digests deliberately
			// differ from the containerd manifests returned by the import fixture.
			sources := []string{
				"quay.io/ai-openshell/gateway:0.1.11@sha256:bd9d96fe8c9dd178028e74a99f9212fc00098123bae238a25d340ad9426b646e",
				"quay.io/ai-openshell/sandbox:0.1.11@sha256:bb4acf54be4389e49bd51da83d6dbbd2c37e4ef889fc8e5b961f57179b7a77ae",
				"quay.io/ai-openshell/supervisor:0.1.11@sha256:32be028b0d174e7e2144d3c373ff7b377110f2ed6456c51a2fbd0d66f5365820",
			}
			selection := candidateOpenShellEnvironment()
			if candidate {
				for i, component := range []string{"GATEWAY", "SANDBOX", "SUPERVISOR"} {
					sources[i] = selection["OCC_DEVELOPMENT_OPENSHELL_"+component+"_IMAGE"]
				}
			}
			var engineCases, inventory strings.Builder
			for i, component := range []string{"gateway", "sandbox", "supervisor"} {
				source := sources[i]
				staging := "openclaw-development/openshell-" + component + ":" + state.Cluster
				digest := "sha256:" + strings.Repeat(string(rune('a'+i)), 64)
				held := "echo '[{\"Id\":\"" + digest + "\"}]'"
				marker := filepath.Join(root, component+"-tag")
				inspect := held
				if !candidate && i == 0 {
					pulled := filepath.Join(root, "pulled")
					inspect = "if [ -f " + shellQuote(pulled) + " ]; then " + held + "; else exit 1; fi"
					fmt.Fprintf(&engineCases, "\"pull %s\") : > %s ;;\n", source, shellQuote(pulled))
				}
				fmt.Fprintf(&engineCases, `"image inspect %s") %s ;;
'image inspect --format {{ index .Config.Labels "org.opencontainers.image.revision" }} %s') echo %s ;;
"image inspect %s") if [ -f %s ]; then %s; else for image do :; done; printf 'Error response from daemon: No such image: %%s\n' "$image" >&2; exit 1; fi ;;
"tag %s %s") : > %s ;;
"image inspect --format {{json .RepoTags}} %s") echo '["%s"]' ;;
"image inspect --format {{.Os}}/{{.Architecture}} %s") echo linux/amd64 ;;
"image save --platform linux/amd64 --output "*" %s") printf archive > "$6" ;;
"exec k3d-occ-dev-owned-server-0 ctr -n k8s.io images tag %s docker.io/openclaw-development/openshell-%s@%s") ;;
"image rm %s") /bin/rm %s ;;
`, source, inspect, source, selection["OCC_DEVELOPMENT_OPENSHELL_SOURCE_REVISION"], staging, shellQuote(marker), held, source, staging, shellQuote(marker), staging, staging, source, staging, "docker.io/"+staging, component, digest, staging, shellQuote(marker))
				fmt.Fprintf(&inventory, "docker.io/%s application/vnd.oci.image.manifest.v1+json %s\n", staging, digest)
			}
			fmt.Fprintf(&engineCases, `"exec k3d-occ-dev-owned-server-0 ctr -n k8s.io images list") printf '%%s' %s ;;`, shellQuote(inventory.String()))
			// No real engine, Helm, or cluster binary is reachable from these fixtures.
			t.Setenv("PATH", t.TempDir())
			commands := fakeProfileCommands(t, map[string]string{
				"docker": engineCases.String(),
				"k3d":    `"image import --mode direct "*" -c occ-dev-owned") ;;`,
				"kubectl": `"get namespace oce-system") ;;
"create secret generic openshell-gateway-jwt-keys "*) ;;
"rollout status deployment/agent-sandbox-controller "*) ;;
"-n kube-system get deployment/local-path-provisioner "*) printf 'local-path-provisioner:test' ;;
"-n kube-system get configmap/local-path-config "*) printf 'apiVersion: v1\nkind: Pod\n' ;;
"-n kube-system rollout status deployment/occ-openshell-workspace "*) ;;
"apply -f "*) ;;`,
				"helm": `"show chart "*) ;;
"upgrade --install openshell-gateway "*) ;;`,
			})
			var stdout bytes.Buffer
			r := newRunner(Options{Repository: state.Repository, Out: &stdout})
			r.engine = "docker"
			for key, value := range selection {
				delete(r.env, key)
				if candidate {
					r.env[key] = value
				}
			}
			r.env["OCC_DEVELOPMENT_OPENSHELL_HELM_CHART"] = chart
			r.env["OCC_DEVELOPMENT_OPENSHELL_AGENT_SANDBOX_MANIFEST"] = manifest
			assets, err := r.prepareOpenShell(context.Background(), state, time.Minute)
			if err != nil {
				t.Fatalf("%v\n%s", err, strings.Join(commands(), "\n"))
			}
			if err := r.installOpenShellGateway(context.Background(), state, assets, "oce-system", time.Minute); err != nil {
				t.Fatal(err)
			}
			var install string
			for _, command := range commands() {
				if strings.HasPrefix(command, "helm upgrade --install openshell-gateway ") {
					install = command
				}
			}
			for _, required := range []string{
				"--namespace oce-system",
				"--set=gateway.image.pullPolicy=Never",
				"--set=sandboxRuntime.image.pullPolicy=Never",
				"--set=supervisor.image.pullPolicy=Never",
				"--set=workspaceResources.enabled=false",
				"--set=server.drivers.kubernetes.allowDriverConfig=false",
				"--set=server.drivers.kubernetes.resourceAdmission.enabled=false",
				"--set-string=server.drivers.kubernetes.workspaceMode=managed",
				"--set-string=server.workspaceStorageClass=occ-openshell-workspace",
				"OPENSHELL_ENABLE_SANDBOX_UPDATES",
				// One OCC caller serves every Namespace; OpenShell's default of 1000 admissions is too low.
				`--set=gatewayConfig.openshell\.gateway.mutation_admission_limit_per_caller=5000`,
				`--set=gatewayConfig.openshell\.gateway.enable_gateway_service_routing=true`,
				// Only in-cluster OCE components reach the gateway in this profile.
				"--set=service.type=ClusterIP",
			} {
				if !strings.Contains(install, required) {
					t.Fatalf("OpenShell gateway install is missing %q: %s", required, install)
				}
			}
			if strings.Contains(install, "service.type=NodePort") ||
				strings.Contains(install, "supervisor.sandboxRuntime.networkPolicyEnforced=true") {
				t.Fatalf("unexpected OpenShell gateway install values: %s", install)
			}
			// The first install must use native PKI and authentication, not rely on a later repair.
			gatewayValues := readJSONFile(t, filepath.Join(state.directory, "openshell-gateway-values.json"))
			if field(t, gatewayValues, "pkiInitJob", "enabled") != true ||
				field(t, gatewayValues, "server", "disableTls") != false ||
				field(t, gatewayValues, "server", "tls", "enableMtls") != true ||
				field(t, gatewayValues, "server", "auth", "allowUnauthenticatedUsers") != false {
				t.Fatal("default OpenShell must require authenticated TLS")
			}
			if len(field(t, gatewayValues, "gatewayConfig", "openshell.supervisor.middleware").([]any)) != 0 ||
				!strings.Contains(install, "-f "+filepath.Join(state.directory, "openshell-gateway-values.json")) ||
				!strings.Contains(install, "--wait") {
				t.Fatal("default Gateway must start without static-inference middleware")
			}
			if strings.Contains(strings.Join(commands(), "\n"), "create secret generic openshell-gateway-jwt-keys") {
				t.Fatal("native PKI must own Gateway signing keys")
			}
			// Without the full allowlist the gateway rejects every Harness Sandbox at create, for
			// both image selections. Compare the recorded Helm argument with the Sandbox Driver's
			// list, not with the Go constant that produced it, so dropping a key from either side
			// fails here.
			const allowedPodLabelsFlag = `--set-json=gatewayConfig.openshell\.drivers\.kubernetes.allowed_pod_labels=`
			start := strings.Index(install, allowedPodLabelsFlag)
			if start < 0 {
				t.Fatalf("OpenShell gateway install does not set allowed_pod_labels: %s", install)
			}
			value, _, _ := strings.Cut(install[start+len(allowedPodLabelsFlag):], " ")
			var allowed []string
			if err := json.Unmarshal([]byte(value), &allowed); err != nil {
				t.Fatalf("invalid allowed_pod_labels value %q: %v", value, err)
			}
			if want := sandboxDriverHarnessPodLabelAllowlist(t); !slices.Equal(allowed, want) {
				t.Fatalf("development gateway allowed_pod_labels = %q, Sandbox Driver forwards %q", allowed, want)
			}
			// Check every image value: the chart must receive the
			// exact imported digest for each component, never a source digest or fallback.
			args := strings.Fields(install)
			imageArgs := slices.DeleteFunc(args, func(s string) bool {
				return !strings.HasPrefix(s, "--set-string=") || !strings.Contains(s, ".image.")
			})
			var wantArgs []string
			for i, component := range []string{"gateway", "sandbox", "supervisor"} {
				prefix := component
				if component == "sandbox" {
					prefix = "sandboxRuntime"
				}
				digest := "sha256:" + strings.Repeat(string(rune('a'+i)), 64)
				arg := "--set-string=" + prefix + ".image."
				wantArgs = append(wantArgs, arg+"registry=docker.io", arg+"repository=openclaw-development/openshell-"+component, arg+"digest="+digest)
				wantRecord := "OpenShell " + component + " image: source=" + sources[i] + " containerd=docker.io/openclaw-development/openshell-" + component + "@" + digest
				if !strings.Contains(stdout.String(), wantRecord) {
					t.Fatalf("missing import identity: %s", stdout.String())
				}
				if _, err := os.Stat(filepath.Join(state.directory, "openshell", component+"-image.tar")); !os.IsNotExist(err) {
					t.Fatalf("archive remains: %v", err)
				}
				if !slices.Contains(commands(), "docker image rm openclaw-development/openshell-"+component+":"+state.Cluster) {
					t.Fatalf("staging tag not removed: %v", commands())
				}
			}
			slices.Sort(imageArgs)
			slices.Sort(wantArgs)
			if !slices.Equal(imageArgs, wantArgs) {
				t.Fatalf("image arguments = %v, want %v", imageArgs, wantArgs)
			}
		})
	}
}

// sandboxDriverHarnessPodLabelAllowlist reads OPENSHELL_HARNESS_POD_LABEL_ALLOWLIST from
// the OpenShell Sandbox Driver source, which owns the labels it forwards to the gateway.
func sandboxDriverHarnessPodLabelAllowlist(t *testing.T) []string {
	t.Helper()
	source, err := os.ReadFile(filepath.Join("..", "..", "apps", "controller", "src", "drivers", "sandbox", "openshell", "driver.ts"))
	if err != nil {
		t.Fatal(err)
	}
	const declaration = "export const OPENSHELL_HARNESS_POD_LABEL_ALLOWLIST: readonly string[] = Object.freeze(["
	_, rest, found := strings.Cut(string(source), declaration)
	if !found {
		t.Fatalf("the OpenShell Sandbox Driver no longer declares %s", declaration)
	}
	body, _, found := strings.Cut(rest, "]);")
	if !found {
		t.Fatal("unterminated OPENSHELL_HARNESS_POD_LABEL_ALLOWLIST declaration")
	}
	var keys []string
	if err := json.Unmarshal([]byte("["+strings.TrimSuffix(strings.TrimSpace(body), ",")+"]"), &keys); err != nil {
		t.Fatalf("OPENSHELL_HARNESS_POD_LABEL_ALLOWLIST is not a plain string list: %v", err)
	}
	if len(keys) == 0 {
		t.Fatal("OPENSHELL_HARNESS_POD_LABEL_ALLOWLIST is empty")
	}
	return keys
}

func TestOpenShellImageImportRegistersThePodmanRecordedName(t *testing.T) {
	state := kubernetesOnlyOpenShellState(t)
	root := t.TempDir()
	marker := filepath.Join(root, "staged")
	source := "quay.io/ai-openshell/gateway@" + profileTestDigest
	staging := "openclaw-development/openshell-gateway:occ-dev-owned"
	recorded := "localhost/" + staging
	// The first import also loses its stream into the node, so the retry must
	// keep the archive, import it again, and still verify the digest.
	commands := fakeProfileCommands(t, map[string]string{
		"podman": `"image inspect ` + source + `") echo '[{"Id":"` + profileTestDigest + `"}]' ;;
"image inspect ` + staging + `") if [ -f ` + shellQuote(marker) + ` ]; then echo '[{"Id":"` + profileTestDigest + `"}]'; else for image do :; done; printf 'Error response from daemon: No such image: %s\n' "$image" >&2; exit 1; fi ;;
"tag ` + source + ` ` + staging + `") : > ` + shellQuote(marker) + ` ;;
"image inspect --format {{json .RepoTags}} ` + staging + `") echo '["` + recorded + `"]' ;;
"image inspect --format {{.Os}}/{{.Architecture}} ` + source + `") echo linux/amd64 ;;
"image save --output "*" ` + recorded + `") printf archive > "$4" ;;
"exec k3d-occ-dev-owned-server-0 ctr -n k8s.io images list") echo "` + recorded + ` application/vnd.oci.image.manifest.v1+json ` + profileTestDigest + `" ;;
"exec k3d-occ-dev-owned-server-0 ctr -n k8s.io images tag ` + recorded + ` localhost/openclaw-development/openshell-gateway@` + profileTestDigest + `") ;;
"image rm ` + staging + `") /bin/rm ` + shellQuote(marker) + ` ;;`,
		"k3d": flakyK3dImportCase(t, state.Cluster, ""),
	})
	var stdout bytes.Buffer
	r := newRunner(Options{Repository: state.Repository, Out: &stdout})
	r.engine = "podman"

	reference, err := r.importOpenShellImage(context.Background(), state, root, "gateway", source, true, nil)
	if err != nil {
		t.Fatalf("%v\n%s", err, strings.Join(commands(), "\n"))
	}
	// Podman qualifies the staging tag with `localhost`, and containerd records the
	// imported reference exactly, so the runtime digest alias must use that name.
	if reference != "localhost/openclaw-development/openshell-gateway@"+profileTestDigest {
		t.Fatalf("unexpected runtime reference: %q", reference)
	}
	assertRetriedImport(t, commands(), filepath.Join(root, "gateway-image.tar"), state.Cluster, stdout.String())
}

const controlPlaneKubectlCases = `"-n oce-system rollout status statefulset/postgres "*) ;;
"-n oce-system get pod postgres-0 -o jsonpath={.status.podIP}") echo 10.42.0.20 ;;
"-n default get endpoints kubernetes -o jsonpath={.subsets[0].addresses[0].ip}") echo 172.30.42.3 ;;
"-n default get endpoints kubernetes -o jsonpath={.subsets[0].ports[0].port}") echo 6443 ;;
"-n oce-system rollout status deployment/occ-development-api-proxy "*) ;;`

const controlPlaneNetworkCase = `"network inspect k3d-occ-dev-owned") echo '[{"IPAM":{"Config":[{"Subnet":"172.30.42.0/24"}]}}]' ;;`

// The restart egress rule covers the k3d network's subnet, so the subnet must
// contain the API endpoint, be a masked IPv4 prefix and be no broader than /16.
// Docker and Podman report subnets in different shapes; the parser ignores
// the engine name, so one fake engine answers with both.
func TestDevelopmentNodeSubnet(t *testing.T) {
	for name, tc := range map[string]struct {
		endpoint, networks, want, wantErr string
	}{
		"docker shape":      {endpoint: "172.30.42.3", networks: `[{"IPAM":{"Config":[{"Subnet":"172.30.42.0/24"}]}}]`, want: "172.30.42.0/24"},
		"podman shape":      {endpoint: "10.89.3.4", networks: `[{"subnets":[{"subnet":"fd00::/64"},{"subnet":"10.89.0.0/16"}]}]`, want: "10.89.0.0/16"},
		"broader than /16":  {endpoint: "10.88.3.4", networks: `[{"subnets":[{"subnet":"10.88.0.0/15"}]}]`, wantErr: "broader than /16"},
		"endpoint outside":  {endpoint: "172.30.43.3", networks: `[{"IPAM":{"Config":[{"Subnet":"172.30.42.0/24"}]}}]`, wantErr: "no IPv4 subnet containing"},
		"unmasked prefix":   {endpoint: "172.30.42.3", networks: `[{"IPAM":{"Config":[{"Subnet":"172.30.42.7/24"}]}}]`, wantErr: "no IPv4 subnet containing"},
		"two networks":      {endpoint: "172.30.42.3", networks: `[{},{}]`, wantErr: "invalid k3d network information"},
		"IPv6 API endpoint": {endpoint: "fd00::3", wantErr: "must be an IPv4 address"},
	} {
		t.Run(name, func(t *testing.T) {
			commands := fakeProfileCommands(t, map[string]string{"docker": `"network inspect k3d-occ-dev-owned") echo '` + tc.networks + `' ;;`})
			r := newRunner(Options{})
			r.engine = "docker"
			subnet, err := r.developmentNodeSubnet(context.Background(), &developmentState{Cluster: "occ-dev-owned"}, tc.endpoint)
			if tc.wantErr == "" {
				if err != nil || subnet != tc.want {
					t.Fatalf("subnet = %q, %v; want %q", subnet, err, tc.want)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("subnet = %q, %v; want an error containing %q", subnet, err, tc.wantErr)
			}
			// A row without networks is refused before network inspect runs.
			if tc.networks == "" && len(commands()) != 0 {
				t.Fatalf("an invalid endpoint reached the engine: %v", commands())
			}
		})
	}
}

func openShellDockerImportCases(source, staging, marker, listing string) string {
	return `"image inspect ` + source + `") echo '[{"Id":"` + profileTestDigest + `"}]' ;;
"pull ` + source + `") ;;
"image inspect ` + staging + `") if [ -f ` + shellQuote(marker) + ` ]; then echo '[{"Id":"` + profileTestDigest + `"}]'; else for image do :; done; printf 'Error response from daemon: No such image: %s\n' "$image" >&2; exit 1; fi ;;
"tag ` + source + ` ` + staging + `") : > ` + shellQuote(marker) + ` ;;
"image inspect --format {{json .RepoTags}} ` + staging + `") echo '["` + staging + `"]' ;;
"image inspect --format {{.Os}}/{{.Architecture}} ` + source + `") echo linux/amd64 ;;
"buildx imagetools inspect --format {{json .}} ` + source + `") printf '%s\n' '` + listing + `' ;;
`
}

// Docker's containerd image store cannot save a manifest-list reference as one
// complete image, so the staging tag must move to the platform child the
// registry's list names for the host platform.
func TestOpenShellImageImportTagsThePlatformChildOfAManifestList(t *testing.T) {
	state := kubernetesOnlyOpenShellState(t)
	root := t.TempDir()
	marker := filepath.Join(root, "staged")
	source := "registry.example/gateway@" + profileTestDigest
	child := "sha256:" + strings.Repeat("c", 64)
	resolved := "registry.example/gateway@" + child
	staging := "openclaw-development/openshell-gateway:" + state.Cluster
	server := "k3d-" + state.Cluster + "-server-0"
	listing := `{"manifest":{"manifests":[{"digest":"` + child + `","platform":{"os":"linux","architecture":"amd64"}},{"digest":"sha256:` + strings.Repeat("d", 64) + `","platform":{"os":"linux","architecture":"arm64"}}]}}`
	commands := fakeProfileCommands(t, map[string]string{
		"docker": openShellDockerImportCases(source, staging, marker, listing) + `"image inspect ` + resolved + `") echo '[{"Id":"` + profileTestDigest + `"}]' ;;
"pull ` + resolved + `") ;;
"tag ` + resolved + ` ` + staging + `") : > ` + shellQuote(marker) + ` ;;
"image save --output "*" ` + staging + `") printf archive > "$4" ;;
"exec ` + server + ` ctr -n k8s.io images list") echo "` + staging + ` application/vnd.oci.image.manifest.v1+json ` + child + `" ;;
"exec ` + server + ` ctr -n k8s.io images tag ` + staging + ` openclaw-development/openshell-gateway@` + child + `") ;;
"image rm ` + staging + `") /bin/rm ` + shellQuote(marker) + ` ;;`,
		"k3d": `"image import --mode direct "*" -c ` + state.Cluster + `") ;;`,
	})
	r := newRunner(Options{Repository: state.Repository})
	r.engine = "docker"

	reference, err := r.importOpenShellImage(context.Background(), state, root, "gateway", source, false, nil)
	if err != nil {
		t.Fatalf("%v\n%s", err, strings.Join(commands(), "\n"))
	}
	calls := commands()
	if !slices.Contains(calls, "docker tag "+resolved+" "+staging) {
		t.Fatalf("staging tag never moved to the platform child: %v", calls)
	}
	save := "docker image save --output " + filepath.Join(root, "gateway-image.tar") + " " + staging
	if !slices.Contains(calls, save) {
		t.Fatalf("the platform child was not saved without a platform filter: %v", calls)
	}
	if reference != "openclaw-development/openshell-gateway@"+child {
		t.Fatalf("unexpected runtime reference: %q", reference)
	}
}

// A pinned source that already names one manifest has no platform child to
// resolve, so its staging tag keeps pointing at the source and the save keeps
// selecting the platform on Docker.
func TestOpenShellImageImportKeepsAPlainManifestSource(t *testing.T) {
	state := kubernetesOnlyOpenShellState(t)
	root := t.TempDir()
	marker := filepath.Join(root, "staged")
	source := "registry.example/gateway@" + profileTestDigest
	staging := "openclaw-development/openshell-gateway:" + state.Cluster
	server := "k3d-" + state.Cluster + "-server-0"
	// buildx reports a single manifest without a manifests list.
	listing := `{"manifest":{"schemaVersion":2,"mediaType":"application/vnd.oci.image.manifest.v1+json"}}`
	commands := fakeProfileCommands(t, map[string]string{
		"docker": openShellDockerImportCases(source, staging, marker, listing) + `"image save --platform linux/amd64 --output "*" ` + staging + `") printf archive > "$6" ;;
"exec ` + server + ` ctr -n k8s.io images list") echo "` + staging + ` application/vnd.oci.image.manifest.v1+json ` + profileTestDigest + `" ;;
"exec ` + server + ` ctr -n k8s.io images tag ` + staging + ` openclaw-development/openshell-gateway@` + profileTestDigest + `") ;;
"image rm ` + staging + `") /bin/rm ` + shellQuote(marker) + ` ;;`,
		"k3d": `"image import --mode direct "*" -c ` + state.Cluster + `") ;;`,
	})
	r := newRunner(Options{Repository: state.Repository})
	r.engine = "docker"

	reference, err := r.importOpenShellImage(context.Background(), state, root, "gateway", source, false, nil)
	if err != nil {
		t.Fatalf("%v\n%s", err, strings.Join(commands(), "\n"))
	}
	calls := commands()
	for _, call := range calls {
		if strings.HasPrefix(call, "docker tag ") && call != "docker tag "+source+" "+staging {
			t.Fatalf("a plain manifest source was re-tagged: %v", calls)
		}
	}
	save := "docker image save --platform linux/amd64 --output " + filepath.Join(root, "gateway-image.tar") + " " + staging
	if !slices.Contains(calls, save) {
		t.Fatalf("a plain manifest source lost its platform filter: %v", calls)
	}
	if reference != "openclaw-development/openshell-gateway@"+profileTestDigest {
		t.Fatalf("unexpected runtime reference: %q", reference)
	}
}

// A cached source that exported before must keep exporting when the platform
// child resolves in the listing but its pull fails, so the failed pull falls
// back to the pinned reference instead of aborting the import.
func TestOpenShellImageImportKeepsTheSourceWhenTheChildPullFails(t *testing.T) {
	state := kubernetesOnlyOpenShellState(t)
	root := t.TempDir()
	marker := filepath.Join(root, "staged")
	source := "registry.example/gateway@" + profileTestDigest
	child := "sha256:" + strings.Repeat("c", 64)
	resolved := "registry.example/gateway@" + child
	staging := "openclaw-development/openshell-gateway:" + state.Cluster
	server := "k3d-" + state.Cluster + "-server-0"
	listing := `{"manifest":{"manifests":[{"digest":"` + child + `","platform":{"os":"linux","architecture":"amd64"}}]}}`
	commands := fakeProfileCommands(t, map[string]string{
		"docker": openShellDockerImportCases(source, staging, marker, listing) + `"image inspect ` + resolved + `") exit 1 ;;
"pull ` + resolved + `") echo 'registry unavailable' >&2; exit 1 ;;
"image save --platform linux/amd64 --output "*" ` + staging + `") printf archive > "$6" ;;
"exec ` + server + ` ctr -n k8s.io images list") echo "` + staging + ` application/vnd.oci.image.manifest.v1+json ` + profileTestDigest + `" ;;
"exec ` + server + ` ctr -n k8s.io images tag ` + staging + ` openclaw-development/openshell-gateway@` + profileTestDigest + `") ;;
"image rm ` + staging + `") /bin/rm ` + shellQuote(marker) + ` ;;`,
		"k3d": `"image import --mode direct "*" -c ` + state.Cluster + `") ;;`,
	})
	var stdout bytes.Buffer
	r := newRunner(Options{Repository: state.Repository, Out: &stdout})
	r.engine = "docker"

	reference, err := r.importOpenShellImage(context.Background(), state, root, "gateway", source, false, nil)
	if err != nil {
		t.Fatalf("%v\n%s", err, strings.Join(commands(), "\n"))
	}
	calls := commands()
	for _, call := range calls {
		if strings.HasPrefix(call, "docker tag ") && call != "docker tag "+source+" "+staging {
			t.Fatalf("the staging tag moved although the child pull failed: %v", calls)
		}
	}
	save := "docker image save --platform linux/amd64 --output " + filepath.Join(root, "gateway-image.tar") + " " + staging
	if !slices.Contains(calls, save) {
		t.Fatalf("a failed child pull lost the pinned save path: %v", calls)
	}
	if !strings.Contains(stdout.String(), "Could not pull the platform child") {
		t.Fatalf("the fallback was not reported: %q", stdout.String())
	}
	if reference != "openclaw-development/openshell-gateway@"+profileTestDigest {
		t.Fatalf("unexpected runtime reference: %q", reference)
	}
}

func TestKubernetesOnlyControlPlaneKeepsPostgreSQLAcrossClusterRestart(t *testing.T) {
	realHelm, helmErr := exec.LookPath("helm")
	state := kubernetesOnlyOpenShellState(t)
	if err := os.WriteFile(filepath.Join(state.directory, "installation.yaml"), []byte("occ: {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	commands := fakeProfileCommands(t, map[string]string{
		"kubectl": `"apply -f "*) ;;
` + controlPlaneKubectlCases,
		"docker": controlPlaneNetworkCase,
		"helm":   `"upgrade --install openclaw-enterprise deploy/helm/openclaw-enterprise "*) ;;`,
	})
	r := newRunner(Options{Repository: state.Repository})
	r.engine = "docker"

	if err := r.installKubernetesControlPlane(context.Background(), state, "controller@"+profileTestDigest, "postgres@"+profileTestDigest, false, time.Minute); err != nil {
		t.Fatalf("%v\n%s", err, strings.Join(commands(), "\n"))
	}
	// `k3d cluster stop` and `start` (or a host reboot) delete bare Pods, so a
	// controller must own PostgreSQL for it to come back with its claim.
	postgres := readJSONFile(t, filepath.Join(state.directory, "postgres.json"))
	spec := postgres["spec"].(map[string]any)
	template := spec["template"].(map[string]any)
	if postgres["kind"] != "StatefulSet" || spec["replicas"] != float64(1) ||
		!reflect.DeepEqual(spec["selector"], jsonValue(t, map[string]any{"matchLabels": map[string]string{"app": "postgres"}})) ||
		template["metadata"].(map[string]any)["labels"].(map[string]any)["app"] != "postgres" ||
		!reflect.DeepEqual(template["spec"].(map[string]any)["volumes"].([]any)[0], jsonValue(t, map[string]any{
			"name": "data", "persistentVolumeClaim": map[string]string{"claimName": "postgres-data"},
		})) {
		t.Fatalf("PostgreSQL must be a one-replica StatefulSet on its claim: %#v", postgres)
	}
	if !slices.ContainsFunc(commands(), func(command string) bool {
		return strings.HasPrefix(command, "kubectl -n oce-system rollout status statefulset/postgres ")
	}) {
		t.Fatal("the launcher must wait for the PostgreSQL StatefulSet rollout")
	}
	// The chart admits PostgreSQL and the Kubernetes API only as /32 hosts, and
	// both addresses change on restart. The launcher adds egress that does not,
	// also for the upgrade helper's startup preflight Pods, which read the
	// candidate database and run Compute preflight as the API and worker do.
	values := readJSONFile(t, filepath.Join(state.directory, "helm-values.json"))
	if !reflect.DeepEqual(values["database"], jsonValue(t, map[string]any{"cidrs": []string{"10.42.0.20/32"}})) ||
		!reflect.DeepEqual(values["cluster"], jsonValue(t, map[string]any{"cidrs": []string{"172.30.42.3/32"}, "port": 6443})) {
		t.Fatalf("unexpected chart egress values: %#v %#v", values["database"], values["cluster"])
	}
	restart := readJSONFile(t, filepath.Join(state.directory, "restart-egress.json"))
	policies := map[string]map[string]any{}
	for _, item := range restart["items"].([]any) {
		policy := item.(map[string]any)
		policies[policy["metadata"].(map[string]any)["name"].(string)] = policy["spec"].(map[string]any)
	}
	database := policies["openclaw-development-postgres-egress"]
	cluster := policies["openclaw-development-kubernetes-egress"]
	if database == nil || cluster == nil {
		t.Fatalf("missing restart egress policies: %#v", restart)
	}
	component := func(spec map[string]any) any {
		return spec["podSelector"].(map[string]any)["matchExpressions"].([]any)[0].(map[string]any)["values"]
	}
	if !reflect.DeepEqual(component(database), jsonValue(t, []string{"api", "worker", "initialization", "upgrade-preflight"})) ||
		!reflect.DeepEqual(database["egress"], jsonValue(t, []any{map[string]any{
			"to":    []any{map[string]any{"podSelector": map[string]any{"matchLabels": map[string]string{"app": "postgres"}}}},
			"ports": []any{map[string]any{"protocol": "TCP", "port": 5432}},
		}})) {
		t.Fatalf("unexpected PostgreSQL restart egress: %#v", database)
	}
	if !reflect.DeepEqual(component(cluster), jsonValue(t, []string{"api", "worker", "initialization", "upgrade-preflight", "collector"})) ||
		!reflect.DeepEqual(cluster["egress"], jsonValue(t, []any{map[string]any{
			"to":    []any{map[string]any{"ipBlock": map[string]any{"cidr": "172.30.42.0/24"}}},
			"ports": []any{map[string]any{"protocol": "TCP", "port": 6443}},
		}})) {
		t.Fatalf("unexpected Kubernetes API restart egress: %#v", cluster)
	}
	// The generated values must still satisfy the chart's own validation.
	if helmErr != nil {
		t.Log("helm is not installed; skipping chart rendering of the generated values")
		return
	}
	assertDevelopmentReplicas(t, renderDevelopmentChart(t, realHelm, state, "openclaw-enterprise",
		"deploy/helm/openclaw-enterprise", "helm-values.json"), 1)
}

func TestKubernetesOnlyControlPlanePrecreatesCredentialsBeforeHelm(t *testing.T) {
	for _, scenario := range []string{"created", "Secret failure"} {
		t.Run(scenario, func(t *testing.T) {
			state := kubernetesOnlyOpenShellState(t)
			if err := os.WriteFile(filepath.Join(state.directory, "installation.yaml"), []byte("occ: {}\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			// Rejecting the Secret must stop the launcher before Helm can start
			// its pre-install hook. No credential storage or reader Pod is needed.
			apply := ":"
			if scenario == "Secret failure" {
				apply = "echo 'credential Secret denied' >&2; exit 1"
			}
			commands := fakeProfileCommands(t, map[string]string{
				"kubectl": `"apply -f ` + filepath.Join(state.directory, "bootstrap-credentials.json") + `") ` + apply + ` ;;
"apply -f "*) ;;
` + controlPlaneKubectlCases,
				"docker": controlPlaneNetworkCase,
				"helm":   `"upgrade --install openclaw-enterprise deploy/helm/openclaw-enterprise "*) ;;`,
			})
			r := newRunner(Options{Repository: state.Repository})
			r.engine = "docker"

			err := r.installKubernetesControlPlane(context.Background(), state, "controller@"+profileTestDigest, "postgres@"+profileTestDigest, false, 3*time.Second)
			calls := commands()
			helm := slices.ContainsFunc(calls, func(command string) bool { return strings.HasPrefix(command, "helm ") })
			if scenario == "created" {
				if err != nil {
					t.Fatalf("%v\n%s", err, strings.Join(calls, "\n"))
				}
				if !helm {
					t.Fatalf("the chart was not installed:\n%s", strings.Join(calls, "\n"))
				}
				secretIndex := slices.IndexFunc(calls, func(command string) bool {
					return strings.Contains(command, "apply -f "+filepath.Join(state.directory, "bootstrap-credentials.json"))
				})
				helmIndex := slices.IndexFunc(calls, func(command string) bool { return strings.HasPrefix(command, "helm ") })
				if secretIndex < 0 || secretIndex >= helmIndex {
					t.Fatalf("credentials must precede Helm: %v", calls)
				}
				secret := readJSONFile(t, filepath.Join(state.directory, "bootstrap-credentials.json"))
				for name, file := range map[string]string{"admin-password": "initial-admin-password", "admin-service-key": "initial-admin-service-key"} {
					input, err := os.ReadFile(filepath.Join(state.directory, file))
					if err != nil {
						t.Fatal(err)
					}
					if secret["stringData"].(map[string]any)[name] != string(input) {
						t.Fatalf("Secret %s does not match retained input", name)
					}
				}
				for _, name := range []string{"bootstrap-password.json", "bootstrap-password-prepare.json", "bootstrap-key-reader.json"} {
					if _, err := os.Stat(filepath.Join(state.directory, name)); !errors.Is(err, os.ErrNotExist) {
						t.Fatalf("obsolete bootstrap resource %s: %v", name, err)
					}
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), "kubectl failed") || helm {
				t.Fatalf("want the Secret failure before the chart install, got %v:\n%s", err, strings.Join(calls, "\n"))
			}
		})
	}
}

func candidateOpenShellEnvironment() map[string]string {
	return map[string]string{
		"OCC_DEVELOPMENT_OPENSHELL_GATEWAY_IMAGE":    "registry.example:5000/openshell/gateway@sha256:" + strings.Repeat("1", 64),
		"OCC_DEVELOPMENT_OPENSHELL_SANDBOX_IMAGE":    "registry.example/openshell/sandbox@sha256:" + strings.Repeat("2", 64),
		"OCC_DEVELOPMENT_OPENSHELL_SUPERVISOR_IMAGE": "registry.example/openshell/supervisor:candidate@sha256:" + strings.Repeat("3", 64),
		"OCC_DEVELOPMENT_OPENSHELL_SOURCE_REVISION":  strings.Repeat("a1", 20),
	}
}

func TestOpenShellCandidateSelectionRejectsIncompleteOrInvalidInputs(t *testing.T) {
	keys := []string{"OCC_DEVELOPMENT_OPENSHELL_GATEWAY_IMAGE", "OCC_DEVELOPMENT_OPENSHELL_SANDBOX_IMAGE", "OCC_DEVELOPMENT_OPENSHELL_SUPERVISOR_IMAGE", "OCC_DEVELOPMENT_OPENSHELL_SOURCE_REVISION"}
	// Every proper subset must fail, including a revision without images. No
	// omitted component may silently fall back to a released image.
	for mask := 1; mask < 15; mask++ {
		t.Run(fmt.Sprintf("subset-%d", mask), func(t *testing.T) {
			r := &runner{env: candidateOpenShellEnvironment()}
			for i, key := range keys {
				if mask&(1<<i) == 0 {
					delete(r.env, key)
				}
			}
			if _, err := r.selectOpenShellImages("openshell"); err == nil || !strings.Contains(err.Error(), "requires all three") {
				t.Fatalf("partial selection accepted: %v", err)
			}
		})
	}
	for _, test := range []struct{ name, key, value, want string }{
		{"empty image", keys[0], "", "requires all three"},
		{"empty revision", keys[3], "", "requires all three"},
		{"short revision", keys[3], "a1b2c3d", "full 40-character"},
		{"nonhex revision", keys[3], strings.Repeat("g", 40), "full 40-character"},
		{"uppercase revision", keys[3], strings.Repeat("A", 40), "full 40-character"},
		{"mutable tag", keys[0], "registry.example/gateway:latest", "immutable sha256"},
		{"bare digest", keys[1], profileTestDigest, "immutable sha256"},
		{"short digest", keys[2], "registry.example/supervisor@sha256:abc", "immutable sha256"},
		{"nonhex digest", keys[0], "registry.example/gateway@sha256:" + strings.Repeat("z", 64), "immutable sha256"},
		{"wrong algorithm", keys[0], "registry.example/gateway@sha512:" + strings.Repeat("a", 64), "immutable sha256"},
		{"empty name", keys[0], "@" + profileTestDigest, "immutable sha256"},
		{"extra digest", keys[0], "gateway@" + profileTestDigest + "@" + profileTestDigest, "immutable sha256"},
		{"scheme", keys[0], "https://registry.example/gateway@" + profileTestDigest, "immutable sha256"},
		{"empty path component", keys[0], "registry.example//gateway@" + profileTestDigest, "immutable sha256"},
		{"option", keys[0], "--gateway@" + profileTestDigest, "immutable sha256"},
		{"whitespace", keys[0], "registry.example/gateway@" + profileTestDigest + "\n", "immutable sha256"},
	} {
		t.Run(test.name, func(t *testing.T) {
			r := &runner{env: candidateOpenShellEnvironment()}
			r.env[test.key] = test.value
			if _, err := r.selectOpenShellImages("openshell"); err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("unexpected error: %v", err)
			}
		})
	}
	r := &runner{env: candidateOpenShellEnvironment()}
	if _, err := r.selectOpenShellImages("none"); err == nil {
		t.Fatal("candidate images ignored without OpenShell")
	}
	// An explicitly empty selector is still a request, not permission to use defaults.
	r.env = map[string]string{keys[0]: ""}
	if _, err := r.selectOpenShellImages("openshell"); err == nil {
		t.Fatal("empty candidate selection accepted")
	}
}

func TestOpenShellCandidateStartupRejectsBeforeResourceEffects(t *testing.T) {
	for _, mode := range []string{"compose", "kubernetes"} {
		for _, component := range []string{"GATEWAY", "SANDBOX", "SUPERVISOR"} {
			for _, failure := range []string{"partial", "malformed", "missing", "wrong revision", "missing label"} {
				t.Run(mode+"/"+component+"/"+failure, func(t *testing.T) {
					root := t.TempDir()
					statePath := filepath.Join(root, "state")
					for _, key := range []string{"DOCKER_CONTEXT", "OCC_DEVELOPMENT_SIGN_IN", "OCC_DEVELOPMENT_CONTROLLER_IMAGE", "OCC_KUBERNETES_RUNTIME_IMAGE", "OCC_DEVELOPMENT_REPOSITORY_INPUT_DIRECTORY", "OCC_DEVELOPMENT_REPOSITORY_IMAGE", developmentImageRegistrySetting} {
						t.Setenv(key, "")
					}
					for key, value := range map[string]string{
						"OCC_DEVELOPMENT_STATE_DIRECTORY":     statePath,
						"OCC_DEVELOPMENT_CONTAINER_ENGINE":    "docker",
						"OCC_DEVELOPMENT_CONTROL_PLANE":       mode,
						"OCC_DEVELOPMENT_SANDBOX_DRIVER":      "openshell",
						"OCC_DEVELOPMENT_KUBERNETES_CLUSTER":  "occ-dev-candidate",
						"OPENCLAW_DEV_PORT":                   "3000",
						"OCC_DEVELOPMENT_KUBERNETES_API_PORT": "6443",
						"DOCKER_HOST":                         "unix:///fixture/docker.sock",
					} {
						t.Setenv(key, value)
					}
					selection := candidateOpenShellEnvironment()
					for key, value := range selection {
						t.Setenv(key, value)
					}
					badSource := selection["OCC_DEVELOPMENT_OPENSHELL_"+component+"_IMAGE"]
					want := "revision does not match selected source"
					response := "echo " + strings.Repeat("b", 40)
					switch failure {
					case "partial":
						t.Setenv("OCC_DEVELOPMENT_OPENSHELL_"+component+"_IMAGE", "")
						want = "requires all three"
					case "malformed":
						t.Setenv("OCC_DEVELOPMENT_OPENSHELL_"+component+"_IMAGE", "gateway:latest")
						want = "immutable sha256"
					case "missing":
						response = "exit 1"
						want = "must exist locally"
					case "missing label":
						response = "echo '<no value>'"
					}
					// All external operations are inert subprocess fixtures. Only local
					// engine reads (including the host port preflight's container
					// listing) are permitted; any cluster command is a test failure.
					t.Setenv("PATH", t.TempDir())
					commands := fakeProfileCommands(t, map[string]string{
						"docker": `"version --format {{json .Server}}") echo '{"Platform":{"Name":"Docker"}}' ;;
"info"|"compose version") ;;
'image inspect --format {{ index .Config.Labels "org.opencontainers.image.revision" }} ` + badSource + `') ` + response + ` ;;
'image inspect --format {{ index .Config.Labels "org.opencontainers.image.revision" }} '*) echo ` + selection["OCC_DEVELOPMENT_OPENSHELL_SOURCE_REVISION"] + ` ;;`,
						"k3d": "", "kubectl": "", "helm": "", "python3": "", "yq": `"-o=json .") echo '{}' ;;`, "git": "",
					})
					err := Up(context.Background(), Options{Repository: root})
					if err == nil || !strings.Contains(err.Error(), want) {
						t.Fatalf("expected %q, got %v", want, err)
					}
					for _, command := range commands() {
						if failure == "partial" || failure == "malformed" || (command != "yq -o=json ." && command != "docker version --format {{json .Server}}" && command != "docker info" && command != "docker compose version" && !strings.HasPrefix(command, "docker image inspect --format ") && !strings.HasPrefix(command, "docker ps --format ")) {
							t.Fatalf("effect before rejection: %s", command)
						}
					}
					if _, err := os.Stat(statePath); !os.IsNotExist(err) {
						t.Fatalf("startup created state before candidate validation: %v", err)
					}
				})
			}
		}
	}
}

func TestOpenShellImageImportPreservesFailureBoundaries(t *testing.T) {
	state := kubernetesOnlyOpenShellState(t)
	stage := "openclaw-development/openshell-gateway:" + state.Cluster
	list := "echo '" + stage + " application/vnd.oci.image.manifest.v1+json " + profileTestDigest + "'"
	for _, tc := range []struct{ step, reply, want string }{
		{"source", "exit 1", "must still exist locally"},
		{"collision", "echo '[{\"Id\":\"" + profileTestDigest + "\"}]'", "staging image already exists"},
		{"collision", "exit 17", "image operation failed"},
		{"platform", "echo windows/amd64", "must contain a Linux platform"},
		{"save", `printf archive > "$6"; exit 42`, "exit status 42"},
		{"import", "exit 42", "k3d failed"},
		{"list", "echo '" + stage + " manifest sha256:invalid'", "could not resolve imported"},
		{"list", list + "; echo 'docker.io/" + stage + " manifest sha256:" + strings.Repeat("b", 64) + "'", "ambiguous imported"},
		{"register", "exit 42", "register imported"},
		{"cleanup", "exit 42", "remove OpenShell staging image"},
	} {
		t.Run(tc.want, func(t *testing.T) {
			root := t.TempDir()
			marker := filepath.Join(root, "staged")
			source := "registry.example/gateway@" + profileTestDigest
			reply := func(step, normal string) string {
				if step == tc.step {
					return tc.reply
				}
				return normal
			}
			t.Setenv("PATH", t.TempDir())
			commands := fakeProfileCommands(t, map[string]string{
				"docker": `"image inspect ` + source + `") ` + reply("source", "echo '[{\"Id\":\""+profileTestDigest+"\"}]'") + ` ;;
"image inspect ` + stage + `") ` + reply("collision", "if [ -f "+shellQuote(marker)+" ]; then echo '[{\"Id\":\""+profileTestDigest+"\"}]'; else for image do :; done; printf 'Error response from daemon: No such image: %s\n' \"$image\" >&2; exit 1; fi") + ` ;;
"tag ` + source + ` ` + stage + `") : > ` + shellQuote(marker) + ` ;;
"image inspect --format {{json .RepoTags}} ` + stage + `") echo '["` + stage + `"]' ;;
"image inspect --format {{.Os}}/{{.Architecture}} ` + source + `") ` + reply("platform", "echo linux/amd64") + ` ;;
"image save --platform linux/amd64 --output "*" ` + stage + `") ` + reply("save", `printf archive > "$6"`) + ` ;;
"exec k3d-occ-dev-owned-server-0 ctr -n k8s.io images list") ` + reply("list", list) + ` ;;
"exec k3d-occ-dev-owned-server-0 ctr -n k8s.io images tag ` + stage + ` openclaw-development/openshell-gateway@` + profileTestDigest + `") ` + reply("register", ":") + ` ;;
"image rm ` + stage + `") ` + reply("cleanup", "/bin/rm "+shellQuote(marker)) + ` ;;`,
				"k3d": `"image import --mode direct "*" -c occ-dev-owned") ` + reply("import", ":") + ` ;;`,
			})
			r := newRunner(Options{Repository: state.Repository})
			r.engine = "docker"
			_, err := r.importOpenShellImage(context.Background(), state, root, "gateway", source, true, nil)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("expected %q, got %v\n%v", tc.want, err, commands())
			}
			calls := commands()
			if tc.step == "source" {
				if !reflect.DeepEqual(calls, []string{"docker image inspect " + source}) {
					t.Fatalf("missing candidate triggered effects: %v", calls)
				}
			} else if tc.step == "collision" {
				if slices.ContainsFunc(calls, func(call string) bool {
					return strings.HasPrefix(call, "docker tag ") || strings.HasPrefix(call, "docker image rm ")
				}) {
					t.Fatalf("collision mutated an existing tag: %v", calls)
				}
			} else {
				if tc.step != "platform" && !slices.Contains(calls, "docker image rm "+stage) {
					t.Fatalf("owned staging tag not cleaned: %v", calls)
				}
				if tc.step == "platform" && slices.ContainsFunc(calls, func(call string) bool {
					return strings.HasPrefix(call, "k3d ") || strings.HasPrefix(call, "docker image save ")
				}) {
					t.Fatalf("non-Linux image imported: %v", calls)
				}
			}
			if _, err := os.Stat(filepath.Join(root, "gateway-image.tar")); !os.IsNotExist(err) {
				t.Fatalf("owned archive not cleaned: %v", err)
			}
		})
	}
}

func TestKubernetesOnlyControlPlaneUsesItsPublishedConsoleOrigin(t *testing.T) {
	realHelm, helmErr := exec.LookPath("helm")
	for _, test := range []struct {
		name          string
		sandboxDriver string
		signIn        string
		browserPort   int
		routing       bool
		origin        string
	}{
		{"HTTPS with OpenShell", "openshell", "", 8444, true, "https://console.occ-dev-owned.oce.localhost:8444"},
		{"HTTPS without Sandbox", "none", "", 8444, true, "https://console.occ-dev-owned.oce.localhost:8444"},
		{"HTTPS without Sandbox and Keycloak", "none", "keycloak", 8444, true, "https://console.occ-dev-owned.oce.localhost:8444"},
		{"HTTPS without native routing", "none", "", 8444, false, "https://console.occ-dev-owned.oce.localhost:8444"},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Setenv("OCC_DEVELOPMENT_CHANNEL_EGRESS", "")
			state := kubernetesOnlyOpenShellState(t)
			state.SandboxDriver = test.sandboxDriver
			state.SignIn = test.signIn
			state.APIPort = 3100
			state.BrowserPort = test.browserPort
			if err := os.WriteFile(filepath.Join(state.directory, "installation.yaml"), []byte("occ: {}\ndrivers:\n  compute:\n    id: compute-kubernetes\n    configuration:\n      runtime: {}\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			commands := fakeProfileCommands(t, map[string]string{
				"kubectl": `
"apply -f "*) ;;
"-n oce-system rollout status statefulset/postgres "*) ;;
"-n oce-system get pod postgres-0 -o jsonpath={.status.podIP}") echo 10.42.0.20 ;;
"-n default get endpoints kubernetes -o jsonpath={.subsets[0].addresses[0].ip}") echo 172.30.42.3 ;;
"-n default get endpoints kubernetes -o jsonpath={.subsets[0].ports[0].port}") echo 6443 ;;
"-n oce-system rollout status deployment/occ-development-api-proxy "*) ;;`,
				"docker": `"network inspect k3d-occ-dev-owned") echo '[{"IPAM":{"Config":[{"Subnet":"172.30.42.0/24"}]}}]' ;;`,
				"helm":   `"upgrade --install openclaw-enterprise deploy/helm/openclaw-enterprise "*) ;;`,
			})
			r := newRunner(Options{Repository: repositoryRoot(t)})
			r.engine = "docker"
			if err := r.installKubernetesControlPlane(context.Background(), state, "controller@"+profileTestDigest, "postgres@"+profileTestDigest, test.routing, time.Minute); err != nil {
				t.Fatalf("%v\n%s", err, strings.Join(commands(), "\n"))
			}
			values := readJSONFile(t, filepath.Join(state.directory, "helm-values.json"))
			if !reflect.DeepEqual(values["auth"], jsonValue(t, map[string]string{"baseUrl": test.origin})) {
				t.Fatalf("authentication must use the published Console origin: %#v", values["auth"])
			}
			if !reflect.DeepEqual(values["channelEgress"], map[string]any{"enabled": false}) {
				t.Fatalf("default local control plane must disable channelEgress unless opted in: %#v", values["channelEgress"])
			}
			if _, enabled := values["egressAuthority"]; enabled {
				t.Fatal("default control plane must not enable the static-inference authority")
			}
			if test.sandboxDriver == "openshell" && field(t, values, "backend", "openshell", "clientSecretName") != "openshell-client-tls" {
				t.Fatal("default OpenShell must project its administrative client identity")
			}
			if test.routing {
				private := map[string]any{
					"apiKeySecretName": "occ-private-gateway-key",
					"tlsMode":          "existingSecret",
					"tlsSecretName":    "occ-private-gateway-tls",
					"caSecretName":     "occ-private-gateway-ca",
					"caSecretKey":      "ca.crt",
				}
				gatewayRouting := map[string]any{"enabled": true, "gatewayClassName": "eg", "private": private}
				wantHost := developmentGatewayServiceName("oce-system") + ".envoy-gateway-system.svc"
				if test.sandboxDriver == "openshell" {
					// OpenShell resolves policy hosts without search domains.
					wantHost = developmentGatewayServiceName("oce-system") + ".envoy-gateway-system.svc.cluster.local"
					private["hostname"] = wantHost
				}
				if !reflect.DeepEqual(values["gatewayRouting"], gatewayRouting) {
					t.Fatalf("private Agent routing must remain enabled: %#v", values["gatewayRouting"])
				}
				gatewayKey := readJSONFile(t, filepath.Join(state.directory, "gateway-api-key.json"))
				key, keyPresent := gatewayKey["stringData"].(map[string]any)["occ"].(string)
				if gatewayKey["metadata"].(map[string]any)["name"] != "occ-private-gateway-key" ||
					!keyPresent || key == "" {
					t.Fatal("private Agent routing must retain its key")
				}
				gatewayTLS := readJSONFile(t, filepath.Join(state.directory, "gateway-tls.json"))
				if gatewayTLS["type"] != "kubernetes.io/tls" || gatewayTLS["metadata"].(map[string]any)["name"] != "occ-private-gateway-tls" {
					t.Fatalf("unexpected gateway TLS Secret: %#v", gatewayTLS["metadata"])
				}
				gatewayCA := readJSONFile(t, filepath.Join(state.directory, "gateway-ca.json"))
				caPEM, _ := gatewayCA["stringData"].(map[string]any)["ca.crt"].(string)
				if gatewayCA["type"] != "Opaque" || gatewayCA["metadata"].(map[string]any)["name"] != "occ-private-gateway-ca" ||
					strings.Contains(caPEM, "PRIVATE KEY") {
					t.Fatalf("gateway CA Secret must contain only public CA certificate data")
				}
				roots := x509.NewCertPool()
				if !roots.AppendCertsFromPEM([]byte(caPEM)) {
					t.Fatal("gateway CA Secret has invalid PEM")
				}
				gatewayLeafPEM, err := os.ReadFile(filepath.Join(state.directory, "gateway-tls.crt"))
				if err != nil {
					t.Fatal(err)
				}
				if _, err := parseDevelopmentCertificate(t, gatewayLeafPEM).Verify(x509.VerifyOptions{Roots: roots, DNSName: wantHost}); err != nil {
					t.Fatalf("gateway leaf did not verify for %q: %v", wantHost, err)
				}
				if test.signIn == "keycloak" {
					kcLeafPEM, err := os.ReadFile(filepath.Join(state.directory, "keycloak-tls.crt"))
					if err != nil {
						t.Fatal(err)
					}
					kcHost := developmentKeycloakHost(state.Cluster)
					if _, err := parseDevelopmentCertificate(t, kcLeafPEM).Verify(x509.VerifyOptions{Roots: roots, DNSName: kcHost}); err != nil {
						t.Fatalf("keycloak leaf did not verify under shared gateway CA for %q: %v", kcHost, err)
					}
				}
			} else if !reflect.DeepEqual(values["gatewayRouting"], map[string]any{"enabled": false}) {
				t.Fatalf("unexpected gateway routing: %#v", values["gatewayRouting"])
			}
			if !reflect.DeepEqual(values["agentNativeAdmin"], jsonValue(t, map[string]any{
				"enabled": test.routing, "domain": "agents.occ-dev-owned.oce.localhost",
			})) {
				t.Fatalf("HTTPS Console must retain native administration: %#v", values["agentNativeAdmin"])
			}
			browserTLS := readJSONFile(t, filepath.Join(state.directory, "browser-tls.json"))
			if browserTLS["metadata"].(map[string]any)["name"] != "occ-development-browser-tls" {
				t.Fatal("HTTPS Console must retain its TLS Secret")
			}
			// A TCP probe must stop before the proxy opens a connection to an API Pod
			// that may be shutting down during a Helm upgrade.
			proxy := readJSONFile(t, filepath.Join(state.directory, "api-proxy.json"))
			container := field(t, proxy, "spec", "template", "spec", "containers", 0)
			if port := field(t, container, "readinessProbe", "tcpSocket", "port"); port != "https" {
				t.Fatalf("bare TCP probes must reach the TLS listener, got %v", port)
			}
			if helmErr != nil {
				t.Log("helm is not installed; skipping chart rendering of the generated values")
				return
			}
			render := exec.Command(realHelm, "template", "openclaw-enterprise", "deploy/helm/openclaw-enterprise",
				"--namespace", "oce-system", "-f", filepath.Join(state.directory, "helm-values.json"))
			render.Dir = state.Repository
			output, err := render.CombinedOutput()
			if err != nil {
				t.Fatalf("the chart rejected the generated values: %v\n%s", err, output)
			}
			if bytes.Contains(output, []byte("cert-manager.io/v1")) {
				t.Fatalf("local development values must not render cert-manager.io/v1 resources:\n%s", output)
			}
			decoder := yaml.NewDecoder(bytes.NewReader(output))
			for {
				var resource map[string]any
				if err := decoder.Decode(&resource); err == io.EOF {
					t.Fatal("rendered API must receive its published Console origin")
				} else if err != nil {
					t.Fatal(err)
				}
				if resource["kind"] != "Deployment" || resource["metadata"].(map[string]any)["name"] != "openclaw-enterprise-api" {
					continue
				}
				pod := resource["spec"].(map[string]any)["template"].(map[string]any)["spec"].(map[string]any)
				for _, container := range pod["containers"].([]any) {
					for _, entry := range container.(map[string]any)["env"].([]any) {
						environment := entry.(map[string]any)
						if environment["name"] == "OCC_AUTH_BASE_URL" && environment["value"] == test.origin {
							return
						}
					}
				}
				t.Fatalf("rendered API must receive Console origin %s", test.origin)
			}
		})
	}
}

func TestKubernetesOnlyPostgresReadinessUsesSelectedDatabaseOverLoopback(t *testing.T) {
	for _, selected := range []string{"", "openclaw_k8s_readiness_2487"} {
		t.Run("database="+selected, func(t *testing.T) {
			state := kubernetesOnlyOpenShellState(t)
			if err := os.WriteFile(filepath.Join(state.directory, "installation.yaml"), []byte("occ: {}\n"), 0600); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", t.TempDir())
			commands := fakeProfileCommands(t, map[string]string{
				"kubectl": `"apply -f "*) ;;
` + controlPlaneKubectlCases,
				"docker": controlPlaneNetworkCase,
				"helm":   `"upgrade --install openclaw-enterprise deploy/helm/openclaw-enterprise "*) ;;`,
			})
			r := newRunner(Options{Repository: state.Repository})
			r.engine = "docker"
			delete(r.env, "OCC_DEVELOPMENT_DATABASE_NAME")
			want := "openclaw_enterprise"
			if selected != "" {
				r.env["OCC_DEVELOPMENT_DATABASE_NAME"] = selected
				want = selected
			}
			var err error
			state.DatabaseName, err = r.selectedDevelopmentDatabase("kubernetes")
			if err != nil {
				t.Fatal(err)
			}
			// Installation must honor the original selection saved by upK3d.
			r.env["OCC_DEVELOPMENT_DATABASE_NAME"] = "openclaw_k8s_later_selection"
			if err := r.installKubernetesControlPlane(context.Background(), state, "controller@"+profileTestDigest, developmentPostgres, false, time.Minute); err != nil {
				t.Fatalf("%v\n%v", err, commands())
			}
			postgres := readJSONFile(t, filepath.Join(state.directory, "postgres.json"))
			container := postgres["spec"].(map[string]any)["template"].(map[string]any)["spec"].(map[string]any)["containers"].([]any)[0].(map[string]any)
			probe := container["readinessProbe"].(map[string]any)
			if !reflect.DeepEqual(probe, jsonValue(t, map[string]any{
				"exec":                map[string]any{"command": []string{"pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", want}},
				"initialDelaySeconds": 2, "periodSeconds": 2,
			})) {
				t.Fatalf("readiness must use loopback TCP and the original database: %#v", probe)
			}
			if !reflect.DeepEqual(container["env"].([]any)[0], jsonValue(t, map[string]string{"name": "POSTGRES_DB", "value": want})) {
				t.Fatal("PostgreSQL database differs from readiness database")
			}
			bootstrap := readJSONFile(t, filepath.Join(state.directory, "postgres-bootstrap.json"))
			if !strings.Contains(bootstrap["stringData"].(map[string]any)["init.sql"].(string), "GRANT CREATE ON DATABASE "+want+" TO occ_migrator;") {
				t.Fatal("bootstrap SQL uses a different database")
			}
			secrets := readJSONFile(t, filepath.Join(state.directory, "oce-secrets.json"))
			database := secrets["items"].([]any)[1].(map[string]any)["stringData"].(map[string]any)
			for _, key := range []string{"application-url", "migration-url"} {
				if !strings.HasSuffix(database[key].(string), "@postgres.oce-system.svc.cluster.local:5432/"+want) {
					t.Fatalf("%s uses a different database", key)
				}
			}
		})
	}
}

func TestAgentSandboxControllerManifestPreservesOtherResources(t *testing.T) {
	const before = "# release metadata\napiVersion: v1\nkind: Namespace\nmetadata:\n  name: agent-sandbox-system\n---\napiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: agent-sandbox-controller\nspec:\n  template:\n    spec:\n      containers:\n      - name: agent-sandbox-controller\n        image: registry.k8s.io/agent-sandbox/agent-sandbox-controller:v0.5.2\n        args: [--leader-elect=true]\n      - name: other\n        image: example.invalid/other:v1\n---\n# CRD schemas and other documents must survive byte-for-byte.\nkind: CustomResourceDefinition\n"
	image := "docker.io/openclaw-development/controller@sha256:" + strings.Repeat("a", 64)
	actual, err := agentSandboxControllerManifest([]byte(before), image)
	if err != nil {
		t.Fatal(err)
	}
	const original = "        image: registry.k8s.io/agent-sandbox/agent-sandbox-controller:v0.5.2\n"
	changed := "        image: " + image + "\n        imagePullPolicy: Never\n"
	if strings.Count(string(actual), changed) != 1 || strings.Replace(string(actual), changed, original, 1) != before {
		t.Fatalf("controller preparation changed unrelated manifest content: %s", actual)
	}
	for _, invalid := range []string{
		strings.Replace(before, original, "        image: example.invalid/changed:v2\n", 1),
		before + before,
	} {
		if _, err := agentSandboxControllerManifest([]byte(invalid), image); err == nil {
			t.Fatal("changed or ambiguous pinned controller must be rejected")
		}
	}
}

func TestAgentSandboxPreloadPreservesExplicitManifest(t *testing.T) {
	state := kubernetesOnlyOpenShellState(t)
	manifest := filepath.Join(t.TempDir(), "custom.yaml")
	const original = "operator-owned manifest and pull policy\n"
	if err := os.WriteFile(manifest, []byte(original), 0600); err != nil {
		t.Fatal(err)
	}
	// No engine command may run for an explicitly selected manifest.
	t.Setenv("PATH", t.TempDir())
	r := newRunner(Options{Repository: state.Repository})
	r.env["OCC_DEVELOPMENT_OPENSHELL_AGENT_SANDBOX_MANIFEST"] = manifest
	actual, err := r.preloadAgentSandboxController(context.Background(), state, state.directory, manifest)
	if err != nil || actual != manifest {
		t.Fatalf("explicit manifest changed: %s, %v", actual, err)
	}
	data, err := os.ReadFile(manifest)
	if err != nil || string(data) != original {
		t.Fatalf("explicit manifest bytes changed: %s, %v", data, err)
	}
}

func TestAgentSandboxPreloadSelectsNodeImageBeforeImport(t *testing.T) {
	for _, tc := range []struct{ arch, digest string }{
		{"amd64", "c28ca6f2366160f2470013c4588821cf7ebd21538d62c1016b6afc93583830d6"},
		{"arm64", "7e273b836b1f7e5e33c08c68bcf539959ca2b298cb29153e1fab60fd05851248"},
	} {
		t.Run(tc.arch, func(t *testing.T) {
			state := kubernetesOnlyOpenShellState(t)
			manifest := filepath.Join(state.directory, "sandbox.yaml")
			if err := os.WriteFile(manifest, []byte("      - name: agent-sandbox-controller\n        image: registry.k8s.io/agent-sandbox/agent-sandbox-controller:v0.5.2\n"), 0600); err != nil {
				t.Fatal(err)
			}
			// The engine cannot supply the image. Observe which immutable child
			// the real preload path asks it to acquire, before any apply is possible.
			commands := fakeProfileCommands(t, map[string]string{
				"kubectl": `"get nodes -o json") echo '{"items":[{"status":{"nodeInfo":{"operatingSystem":"linux","architecture":"` + tc.arch + `"}}}]}' ;;`,
				"docker": `"image inspect "*) for image do :; done; printf 'Error response from daemon: No such image: %s\n' "$image" >&2; exit 1 ;;
"pull "*) exit 1 ;;`,
			})
			r := newRunner(Options{Repository: state.Repository})
			r.engine = "docker"
			delete(r.env, "OCC_DEVELOPMENT_OPENSHELL_AGENT_SANDBOX_MANIFEST")
			if _, err := r.preloadAgentSandboxController(context.Background(), state, state.directory, manifest); err == nil {
				t.Fatal("unavailable image must stop preload")
			}
			want := "docker pull registry.k8s.io/agent-sandbox/agent-sandbox-controller:v0.5.2@sha256:" + tc.digest
			if !slices.Contains(commands(), want) {
				t.Fatalf("preload did not acquire the node's native image; want %s, commands %v", want, commands())
			}
			if _, err := os.Stat(filepath.Join(state.directory, "agent-sandbox-local.yaml")); !os.IsNotExist(err) {
				t.Fatal("failed acquisition must not produce deployment input")
			}
		})
	}
}

func TestAgentSandboxRejectsUnknownOrMixedNodePlatforms(t *testing.T) {
	for _, nodes := range []string{
		`{"items":[]}`,
		`{"items":[{"status":{"nodeInfo":{"operatingSystem":"linux","architecture":"ppc64le"}}}]}`,
		`{"items":[{"status":{"nodeInfo":{"operatingSystem":"linux","architecture":"amd64"}}},{"status":{"nodeInfo":{"operatingSystem":"linux","architecture":"arm64"}}}]}`,
		`{"items":[{}]}`,
	} {
		if _, _, err := agentSandboxControllerForNodes([]byte(nodes)); err == nil {
			t.Fatalf("unsupported node platforms accepted: %s", nodes)
		}
	}
}

func TestDevelopmentChannelEgressOptInAndValidation(t *testing.T) {
	for _, tc := range []struct {
		value   string
		want    bool
		wantErr bool
	}{
		{"", false, false},
		{"0", false, false},
		{"1", true, false},
		{"true", false, true},
		{"2", false, true},
	} {
		r := &runner{env: map[string]string{"OCC_DEVELOPMENT_CHANNEL_EGRESS": tc.value}}
		got, err := r.channelEgressEnabled()
		if (err != nil) != tc.wantErr {
			t.Fatalf("value=%q err=%v wantErr=%v", tc.value, err, tc.wantErr)
		}
		if got != tc.want {
			t.Fatalf("value=%q got=%v want=%v", tc.value, got, tc.want)
		}
	}

	t.Setenv("OCC_DEVELOPMENT_CHANNEL_EGRESS", "invalid")
	stateDir := filepath.Join(t.TempDir(), "should-not-create")
	t.Setenv("OCC_DEVELOPMENT_STATE_DIRECTORY", stateDir)
	for _, tc := range []struct {
		name         string
		compute      string
		controlPlane string
		value        string
		wantSubstr   string
	}{
		{"invalid on default", "", "", "invalid", "OCC_DEVELOPMENT_CHANNEL_EGRESS"},
		{"invalid on docker", "docker", "", "true", "OCC_DEVELOPMENT_CHANNEL_EGRESS"},
		{"opt-in on docker", "docker", "", "1", "Kubernetes-only profile"},
		{"opt-in on compose", "kubernetes", "compose", "1", "Kubernetes-only profile"},
		{"opt-in on kubernetes-only", "kubernetes", "kubernetes", "1", ""},
	} {
		t.Run("CheckDevelopmentProfile/"+tc.name, func(t *testing.T) {
			for _, key := range []string{"OCC_DEVELOPMENT_PROTECTED_EGRESS", "OCC_DEVELOPMENT_OPENSHELL_HOST_GATEWAY_IP", "OCC_DEVELOPMENT_SIGN_IN", "OCC_DEVELOPMENT_DATABASE_NAME"} {
				t.Setenv(key, "")
				os.Unsetenv(key)
			}
			t.Setenv("OCC_DEVELOPMENT_COMPUTE_DRIVER", tc.compute)
			t.Setenv("OCC_DEVELOPMENT_CONTROL_PLANE", tc.controlPlane)
			t.Setenv("OCC_DEVELOPMENT_CHANNEL_EGRESS", tc.value)
			err := CheckDevelopmentProfile()
			if tc.wantSubstr == "" {
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.wantSubstr) {
				t.Fatalf("expected error containing %q, got %v", tc.wantSubstr, err)
			}
		})
	}
	t.Run("Up rejects opt-in on compose before policy load", func(t *testing.T) {
		t.Setenv("OCC_DEVELOPMENT_COMPUTE_DRIVER", "kubernetes")
		t.Setenv("OCC_DEVELOPMENT_CONTROL_PLANE", "compose")
		t.Setenv("OCC_DEVELOPMENT_SANDBOX_DRIVER", "none")
		t.Setenv("OCC_DEVELOPMENT_CHANNEL_EGRESS", "1")
		err := Up(context.Background(), Options{Repository: repositoryRoot(t), SandboxNetworkPolicyFile: "/nonexistent/policy.yaml", Out: &bytes.Buffer{}, Err: &bytes.Buffer{}})
		if err == nil || !strings.Contains(err.Error(), "Kubernetes-only profile") {
			t.Fatalf("expected channel egress profile error, got %v", err)
		}
	})
	err := upK3d(context.Background(), Options{Repository: repositoryRoot(t), Out: &bytes.Buffer{}, Err: &bytes.Buffer{}}, "none", nil, nil)
	if err == nil || !strings.Contains(err.Error(), "OCC_DEVELOPMENT_CHANNEL_EGRESS") {
		t.Fatalf("expected OCC_DEVELOPMENT_CHANNEL_EGRESS validation error, got %v", err)
	}
	if _, statErr := os.Lstat(stateDir); !os.IsNotExist(statErr) {
		t.Fatalf("invalid OCC_DEVELOPMENT_CHANNEL_EGRESS must fail before creating state: %v", statErr)
	}

	t.Setenv("OCC_DEVELOPMENT_CHANNEL_EGRESS", "1")
	state := kubernetesOnlyOpenShellState(t)
	state.SandboxDriver = "none"
	state.APIPort = 3100
	state.BrowserPort = 8444
	if err := os.WriteFile(filepath.Join(state.directory, "installation.yaml"), []byte("occ: {}\ndrivers:\n  compute:\n    id: compute-kubernetes\n    configuration:\n      runtime: {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	commands := fakeProfileCommands(t, map[string]string{
		"kubectl": `
"get nodes -o json") echo '{"items":[{"spec":{"podCIDRs":["10.42.0.0/24"]},"status":{"addresses":[{"address":"172.30.42.3"}]}}]}' ;;
"get servicecidrs -o json") echo '{"items":[{"spec":{"cidrs":["10.43.0.0/16"]}}]}' ;;
"apply -f "*) ;;
"-n oce-system rollout status statefulset/postgres "*) ;;
"-n oce-system get pod postgres-0 -o jsonpath={.status.podIP}") echo 10.42.0.20 ;;
"-n default get endpoints kubernetes -o jsonpath={.subsets[0].addresses[0].ip}") echo 172.30.42.3 ;;
"-n default get endpoints kubernetes -o jsonpath={.subsets[0].ports[0].port}") echo 6443 ;;
"-n oce-system rollout status deployment/occ-development-api-proxy "*) ;;`,
		"docker": `"network inspect k3d-occ-dev-owned") echo '[{"IPAM":{"Config":[{"Subnet":"172.30.42.0/24"}]}}]' ;;`,
		"helm":   `"upgrade --install openclaw-enterprise deploy/helm/openclaw-enterprise "*) ;;`,
	})
	r := newRunner(Options{Repository: repositoryRoot(t)})
	r.engine = "docker"
	if err := r.installKubernetesControlPlane(context.Background(), state, "controller@"+profileTestDigest, "postgres@"+profileTestDigest, true, time.Minute); err != nil {
		t.Fatalf("%v\n%s", err, strings.Join(commands(), "\n"))
	}
	values := readJSONFile(t, filepath.Join(state.directory, "helm-values.json"))
	egress, ok := values["channelEgress"].(map[string]any)
	if !ok || egress["enabled"] != true {
		t.Fatalf("expected channelEgress.enabled=true when opted in: %#v", values["channelEgress"])
	}
	wantCIDRs := []any{"10.42.0.0/24", "10.43.0.0/16", "172.30.42.3/32"}
	if !reflect.DeepEqual(egress["excludedCidrs"], wantCIDRs) {
		t.Fatalf("excludedCidrs = %#v, want %#v", egress["excludedCidrs"], wantCIDRs)
	}
	rawInstallation, err := os.ReadFile(filepath.Join(state.directory, "installation.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var installation map[string]any
	if err := yaml.Unmarshal(rawInstallation, &installation); err != nil {
		t.Fatal(err)
	}
	runtimeCfg := installation["drivers"].(map[string]any)["compute"].(map[string]any)["configuration"].(map[string]any)["runtime"].(map[string]any)
	instEgress, ok := runtimeCfg["channelEgress"].(map[string]any)
	if !ok || instEgress["gatewayName"] != "openclaw-channel-egress" || !reflect.DeepEqual(instEgress["excludedCidrs"], wantCIDRs) {
		t.Fatalf("expected installation.yaml runtime.channelEgress with gatewayName and excludedCidrs=%#v, got %#v", wantCIDRs, runtimeCfg["channelEgress"])
	}
}

func TestManagedOpenShellTenantSavesTheNamespaceWriteLimitInTheRelease(t *testing.T) {
	const namespaceID = "ns_fixture"
	tenant := fmt.Sprintf("oce-%x", sha256.Sum256([]byte(namespaceID)))[:19]
	limited := `{"rules":[{"apiGroups":[""],"resources":["namespaces"],"verbs":["get","list"]},` +
		`{"apiGroups":[""],"resources":["namespaces"],"resourceNames":["` + tenant + `"],"verbs":["patch","delete"]},` +
		`{"nonResourceURLs":["/version"],"verbs":["get"]}]}`
	for _, scenario := range []string{"saved", "another Namespace", "Helm refused", "chart ignores the value", "chart limits another Namespace"} {
		t.Run(scenario, func(t *testing.T) {
			state := kubernetesOnlyOpenShellState(t)
			valuesPath := filepath.Join(state.directory, "helm-values.json")
			if err := os.WriteFile(valuesPath, []byte(`{"installation":{"secretName":"occ-installation-startup"}}`), 0o600); err != nil {
				t.Fatal(err)
			}
			helm := `"upgrade openclaw-enterprise deploy/helm/openclaw-enterprise "*) ;;`
			if scenario == "Helm refused" {
				helm = `"upgrade openclaw-enterprise deploy/helm/openclaw-enterprise "*) exit 1 ;;`
			}
			role := limited
			switch scenario {
			case "chart ignores the value":
				// A chart from before the value renders its default cluster-wide rule.
				role = `{"rules":[{"apiGroups":[""],"resources":["namespaces"],"verbs":["get","list","create","patch","delete"]}]}`
			case "chart limits another Namespace":
				role = strings.Replace(limited, tenant, "oce-0123456789abcde", 1)
			}
			commands := fakeProfileCommands(t, map[string]string{
				"kubectl": `"get clusterrole/openclaw-enterprise-openclaw-namespace-worker -o json") printf '%s' ` + shellQuote(role) + ` ;;
"apply -f "*) ;;`,
				"helm": helm,
			})
			r := newRunner(Options{Repository: state.Repository})
			selected := tenant
			if scenario == "another Namespace" {
				selected = "oce-0123456789abcde"
			}

			err := r.configureManagedOpenShellTenant(context.Background(), state, selected, namespaceID, 31*time.Second)

			calls := commands()
			values := readJSONFile(t, valuesPath)
			if scenario == "another Namespace" {
				// The launcher grants nothing for a Namespace it cannot tie to the bootstrap ID.
				if err == nil || len(calls) != 0 || values["namespaceWorker"] != nil {
					t.Fatalf("an unverified Namespace must change nothing: %v %v", err, calls)
				}
				return
			}
			// Later launcher and operator upgrades read this file or the live release
			// values, so the limit must be in both before the tenant bindings exist.
			if !reflect.DeepEqual(values, jsonValue(t, map[string]any{
				"installation":    map[string]string{"secretName": "occ-installation-startup"},
				"namespaceWorker": map[string]string{"tenantNamespace": tenant},
			})) {
				t.Fatalf("unexpected saved values: %#v", values)
			}
			if len(calls) == 0 || !strings.HasPrefix(calls[0], "helm upgrade openclaw-enterprise ") ||
				!strings.Contains(calls[0], " -f "+valuesPath+" --wait --timeout 31s") {
				t.Fatalf("Helm must apply the saved values first: %v", calls)
			}
			if scenario == "Helm refused" {
				if err == nil || len(calls) != 1 {
					t.Fatalf("a refused upgrade must not bind tenant access: %v %v", err, calls)
				}
				return
			}
			if scenario != "saved" {
				// Tenant access must wait until the installed role holds the limit.
				if err == nil || len(calls) != 2 || !strings.HasPrefix(calls[1], "kubectl get clusterrole/") {
					t.Fatalf("a role without the limit must not bind tenant access: %v %v", err, calls)
				}
				return
			}
			if err != nil || len(calls) != 3 || !strings.HasPrefix(calls[2], "kubectl apply -f "+filepath.Join(state.directory, "managed-openshell-tenant-access.json")) {
				t.Fatalf("bind tenant access after the release holds the limit: %v %v", err, calls)
			}
		})
	}
}
