package occdev

import (
	"bytes"
	"context"
	"crypto/x509"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/openclaw/openclaw-enterprise/internal/devtls"
	"go.yaml.in/yaml/v3"
)

func TestComposeRoutingEnablesTheClusterScopedNativeAdminHosts(t *testing.T) {
	state := &developmentState{
		Cluster:       "occ-dev-example",
		BrowserOrigin: "https://console.occ-dev-example.oce.localhost:8443",
	}
	values := composeDevelopmentRoutingValues(state, &composeDevelopmentRouting{nodeContainer: "k3d-occ-dev-example-server-0"}, nil)
	auth := values["auth"].(map[string]string)
	if auth["baseUrl"] != state.BrowserOrigin {
		t.Fatalf("auth base URL = %q, want browser origin %q", auth["baseUrl"], state.BrowserOrigin)
	}
	// Routing-only Helm rendering still validates the fresh-install input contract.
	bootstrap := values["bootstrap"].(map[string]any)
	if bootstrap["password"] != nil || !reflect.DeepEqual(bootstrap["credentials"], map[string]string{"secretName": "bootstrap-credentials"}) {
		t.Fatalf("routing values must reference precreated credentials, not bootstrap storage: %#v", bootstrap)
	}
	nativeAdmin := values["agentNativeAdmin"].(map[string]any)
	if nativeAdmin["enabled"] != true ||
		nativeAdmin["domain"] != "agents.occ-dev-example.oce.localhost" ||
		nativeAdmin["sharedCookieDomain"] != nil {
		t.Fatalf("unexpected native admin routing values: %#v", nativeAdmin)
	}
	gatewayRouting := values["gatewayRouting"].(map[string]any)
	private := gatewayRouting["private"].(map[string]any)
	wantPrivate := map[string]any{
		"hostname":         "k3d-occ-dev-example-server-0",
		"apiKeySecretName": "occ-private-gateway-key",
		"tlsMode":          "existingSecret",
		"tlsSecretName":    "occ-private-gateway-tls",
		"caSecretName":     "occ-private-gateway-ca",
		"caSecretKey":      "ca.crt",
		"remoteNodeCidrs":  []string(nil),
	}
	if !reflect.DeepEqual(private, wantPrivate) {
		t.Fatalf("gatewayRouting.private = %#v, want %#v", private, wantPrivate)
	}
}

func TestEnsureDevelopmentGatewayTLSWritesPrivateFilesAndAppliesDistinctSecrets(t *testing.T) {
	dir := t.TempDir()
	state := &developmentState{directory: dir, Cluster: "occ-dev-example"}
	commands := fakeProfileCommands(t, map[string]string{
		"kubectl": `"apply -f "*) ;;`,
	})
	var out, errBuf bytes.Buffer
	r := newRunner(Options{Out: &out, Err: &errBuf})
	kcHost := developmentKeycloakHost(state.Cluster)
	err := r.ensureDevelopmentGatewayTLS(
		context.Background(),
		state,
		"oce-system",
		"k3d-occ-dev-example-server-0",
		devtls.Leaf{Prefix: "keycloak", Hostnames: []string{kcHost}},
	)
	if err != nil {
		t.Fatal(err)
	}
	keyBytes, err := os.ReadFile(filepath.Join(dir, "gateway-tls.key"))
	if err != nil {
		t.Fatal(err)
	}
	kcKeyBytes, err := os.ReadFile(filepath.Join(dir, "keycloak-tls.key"))
	if err != nil {
		t.Fatal(err)
	}
	for _, secretBytes := range [][]byte{keyBytes, kcKeyBytes} {
		snippet := strings.TrimSpace(string(secretBytes))
		if strings.Contains(out.String(), snippet) || strings.Contains(errBuf.String(), snippet) {
			t.Fatal("private key leaked to stdout or stderr")
		}
		for _, call := range commands() {
			if strings.Contains(call, "PRIVATE KEY") || strings.Contains(call, snippet) {
				t.Fatalf("private key leaked to command args: %s", call)
			}
		}
	}
	for _, name := range []string{"gateway-ca.crt", "gateway-tls.crt", "gateway-tls.key", "keycloak-tls.crt", "keycloak-tls.key", "gateway-tls.json", "gateway-ca.json"} {
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil {
			t.Fatalf("missing %s: %v", name, err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("%s mode = %o, want 600", name, info.Mode().Perm())
		}
	}
	caBytes, err := os.ReadFile(filepath.Join(dir, "gateway-ca.crt"))
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(caBytes, []byte("PRIVATE KEY")) {
		t.Fatal("gateway-ca.crt must not contain private key material")
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(caBytes) {
		t.Fatal("gateway-ca.crt is invalid PEM")
	}
	gwCert, err := os.ReadFile(filepath.Join(dir, "gateway-tls.crt"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := parseDevelopmentCertificate(t, gwCert).Verify(x509.VerifyOptions{Roots: roots, DNSName: "k3d-occ-dev-example-server-0"}); err != nil {
		t.Fatalf("gateway leaf verification failed: %v", err)
	}
	kcCert, err := os.ReadFile(filepath.Join(dir, "keycloak-tls.crt"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := parseDevelopmentCertificate(t, kcCert).Verify(x509.VerifyOptions{Roots: roots, DNSName: kcHost}); err != nil {
		t.Fatalf("keycloak leaf verification failed: %v", err)
	}
}

func TestWaitDevelopmentRoutingSkipsCertificateWait(t *testing.T) {
	commands := fakeProfileCommands(t, map[string]string{
		"kubectl": `"-n oce-system wait --for=condition=Programmed gateway/openclaw-enterprise-agent-gateways "*) ;;
"-n envoy-gateway-system wait --for=condition=Ready pod -l "*) ;;
"-n envoy-gateway-system get pods -l "*) echo '{"items":[{"status":{"podIP":"10.42.0.17"}}]}' ;;`,
	})
	r := newRunner(Options{})
	cidrs, err := r.waitDevelopmentRouting(context.Background(), "oce-system", "10.42.0.0/24", time.Minute)
	if err != nil {
		t.Fatalf("%v\n%s", err, strings.Join(commands(), "\n"))
	}
	if !reflect.DeepEqual(cidrs, []string{"10.42.0.17/32"}) {
		t.Fatalf("cidrs = %v, want [10.42.0.17/32]", cidrs)
	}
	for _, call := range commands() {
		if strings.Contains(call, "certificate/") {
			t.Fatalf("unexpected cert-manager certificate wait: %s", call)
		}
	}
}

func TestConfigureDevelopmentRoutingUsesHybridEndpoint(t *testing.T) {
	directory := t.TempDir()
	state := &developmentState{directory: directory}
	path := filepath.Join(directory, "installation.yaml")
	if err := os.WriteFile(path, []byte(`drivers:
  compute:
    configuration:
      network:
        gatewayClients:
          - namespace: default
`), 0600); err != nil {
		t.Fatal(err)
	}
	endpoint := &composeDevelopmentRouting{
		nodeContainer: "k3d-occ-dev-test-server-0",
		endpointPort:  30443,
	}
	if err := configureDevelopmentRouting(state, []string{"10.42.0.17/32"}, endpoint); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var installation struct {
		Drivers struct {
			Compute struct {
				Configuration struct {
					Network struct {
						GatewayClients           []any    `yaml:"gatewayClients"`
						GatewayTrustedProxyCidrs []string `yaml:"gatewayTrustedProxyCidrs"`
					} `yaml:"network"`
					GatewayRouting struct {
						GatewayName      string `yaml:"gatewayName"`
						GatewayNamespace string `yaml:"gatewayNamespace"`
						EnvoyNamespace   string `yaml:"envoyNamespace"`
						Hostname         string `yaml:"hostname"`
						EndpointPort     int    `yaml:"endpointPort"`
					} `yaml:"gatewayRouting"`
				} `yaml:"configuration"`
			} `yaml:"compute"`
		} `yaml:"drivers"`
	}
	if err := yaml.Unmarshal(data, &installation); err != nil {
		t.Fatal(err)
	}
	compute := installation.Drivers.Compute.Configuration
	if compute.Network.GatewayClients != nil {
		t.Fatalf("direct gateway clients remain configured: %v", compute.Network.GatewayClients)
	}
	if len(compute.Network.GatewayTrustedProxyCidrs) != 1 || compute.Network.GatewayTrustedProxyCidrs[0] != "10.42.0.17/32" {
		t.Fatalf("unexpected trusted proxy CIDRs: %v", compute.Network.GatewayTrustedProxyCidrs)
	}
	if compute.GatewayRouting.GatewayName != developmentGatewayName ||
		compute.GatewayRouting.GatewayNamespace != developmentGatewayNamespace ||
		compute.GatewayRouting.EnvoyNamespace != developmentEnvoyNamespace ||
		compute.GatewayRouting.Hostname != endpoint.nodeContainer ||
		compute.GatewayRouting.EndpointPort != endpoint.endpointPort {
		t.Fatalf("unexpected hybrid routing endpoint: %+v", compute.GatewayRouting)
	}
	// Compose mounts the Installation into a different non-root user, while
	// Kubernetes-only state may be private. Rewriting routes must preserve both.
	for _, mode := range []os.FileMode{0644, 0600} {
		t.Run(mode.String(), func(t *testing.T) {
			if err := os.Chmod(path, mode); err != nil {
				t.Fatal(err)
			}
			if err := configureDevelopmentRouting(state, []string{"10.42.0.18/32"}, endpoint); err != nil {
				t.Fatal(err)
			}
			info, err := os.Stat(path)
			if err != nil {
				t.Fatal(err)
			}
			if info.Mode().Perm() != mode {
				t.Fatalf("routing update changed reader permissions: got %o, want %o", info.Mode().Perm(), mode)
			}
		})
	}
}

func TestDevelopmentRoutingProxyCIDRsUseOnlyExactEnvoyAddresses(t *testing.T) {
	data := []byte(`{"items":[{"status":{"podIP":"10.42.0.18"}},{"status":{"podIP":"10.42.0.17"}},{"status":{"podIP":"10.42.0.18"}}]}`)

	trustedProxyCIDRs, err := developmentRoutingProxyCIDRs(data, "10.42.0.0/24")
	if err != nil {
		t.Fatal(err)
	}
	if len(trustedProxyCIDRs) != 2 || trustedProxyCIDRs[0] != "10.42.0.17/32" || trustedProxyCIDRs[1] != "10.42.0.18/32" {
		t.Fatalf("unexpected exact proxy CIDRs: %v", trustedProxyCIDRs)
	}
}

func TestDevelopmentCRDEstablishedWaitsForTheCondition(t *testing.T) {
	tests := []struct {
		name        string
		data        string
		established bool
	}{
		{name: "missing status", data: `{}`},
		{name: "missing conditions", data: `{"status":{}}`},
		{name: "unrelated condition", data: `{"status":{"conditions":[{"type":"NamesAccepted","status":"True"}]}}`},
		{name: "not established", data: `{"status":{"conditions":[{"type":"Established","status":"False"}]}}`},
		{name: "established", data: `{"status":{"conditions":[{"type":"Established","status":"True"}]}}`, established: true},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			established, err := developmentCRDEstablished([]byte(test.data))
			if err != nil {
				t.Fatal(err)
			}
			if established != test.established {
				t.Fatalf("established = %t, want %t", established, test.established)
			}
		})
	}
	if _, err := developmentCRDEstablished([]byte(`{"status":`)); err == nil {
		t.Fatal("invalid CustomResourceDefinition status was accepted")
	}
}

func TestRemoveDevelopmentGatewayAPICRDsPreservesOtherResources(t *testing.T) {
	// k3s owns the Gateway API CRDs, but the pinned controller manifest can
	// contain other CRDs and literal scripts that must reach kubectl intact.
	input := []byte(`apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: gateways.gateway.networking.k8s.io
---
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: envoyproxies.gateway.envoyproxy.io
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: script
data:
  literal: |
    before
    ---
    after
`)
	output, err := removeDevelopmentGatewayAPICRDs(input)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(output, []byte("gateways.gateway.networking.k8s.io")) {
		t.Fatal("Gateway API CRD would replace the version owned by k3s")
	}
	decoder := yaml.NewDecoder(bytes.NewReader(output))
	var crd struct {
		Metadata struct {
			Name string `yaml:"name"`
		} `yaml:"metadata"`
	}
	if err := decoder.Decode(&crd); err != nil {
		t.Fatal(err)
	}
	if crd.Metadata.Name != "envoyproxies.gateway.envoyproxy.io" {
		t.Fatalf("non-Gateway CRD was not retained: %q", crd.Metadata.Name)
	}
	var config struct {
		Data map[string]string `yaml:"data"`
	}
	if err := decoder.Decode(&config); err != nil {
		t.Fatal(err)
	}
	if config.Data["literal"] != "before\n---\nafter\n" {
		t.Fatalf("literal content changed: %q", config.Data["literal"])
	}
}

func TestDevelopmentGatewayTLSModeRefusesUnsupportedProfiles(t *testing.T) {
	for _, tc := range []struct {
		mode, controlPlane, signIn string
		accepted                   bool
	}{
		{"", "kubernetes", "", true},
		{"existingSecret", "compose", "", true},
		{"cert-manager", "kubernetes", "", true},
		{"cert-manager", "compose", "", false},
		{"cert-manager", "kubernetes", "keycloak", false},
		{"unknown", "kubernetes", "", false},
	} {
		mode, err := developmentGatewayTLSMode(map[string]string{"OCC_DEVELOPMENT_GATEWAY_TLS_MODE": tc.mode}, tc.controlPlane, tc.signIn)
		if (err == nil) != tc.accepted || (tc.accepted && mode == "") {
			t.Errorf("selection %#v: mode=%q error=%v", tc, mode, err)
		}
	}
}
