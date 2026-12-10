package occdev

import (
	"bytes"
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"go.yaml.in/yaml/v3"
)

// The launcher and Helm are real. Only external cluster commands are inert,
// so this checks the values the actual install owner gives the chart without
// claiming that cert-manager or a cluster ran.
func TestKubernetesCertificateQualificationUsesLauncherValues(t *testing.T) {
	helm, err := exec.LookPath("helm")
	if err != nil {
		t.Fatal("the qualification regression requires the real Helm executable")
	}
	t.Setenv("OCC_DEVELOPMENT_GATEWAY_TLS_MODE", "cert-manager")
	t.Setenv("OCC_DEVELOPMENT_CHANNEL_EGRESS", "")
	state := kubernetesOnlyOpenShellState(t)
	state.SandboxDriver = "none"
	if err := os.WriteFile(filepath.Join(state.directory, "installation.yaml"), []byte("occ: {}\ndrivers:\n  compute:\n    id: compute-kubernetes\n    configuration:\n      runtime: {}\n"), 0600); err != nil {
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
	if err := r.installKubernetesControlPlane(context.Background(), state, "controller@"+profileTestDigest, "postgres@"+profileTestDigest, true, time.Minute); err != nil {
		t.Fatalf("%v\n%s", err, strings.Join(commands(), "\n"))
	}
	valuesPath := filepath.Join(state.directory, "helm-values.json")
	originalValues, err := os.ReadFile(valuesPath)
	if err != nil {
		t.Fatal(err)
	}
	values := readJSONFile(t, valuesPath)
	private := field(t, values, "gatewayRouting", "private").(map[string]any)
	if private["tlsMode"] != "cert-manager" || private["tlsSecretName"] != "occ-private-gateway-tls" || private["caSecretName"] != nil || private["issuerRef"] != nil {
		t.Fatalf("selected launcher values do not retain chart-owned cert-manager TLS: %#v", private)
	}
	for _, name := range []string{"gateway-tls.json", "gateway-ca.json", "gateway-tls.key"} {
		if _, err := os.Stat(filepath.Join(state.directory, name)); !os.IsNotExist(err) {
			t.Fatalf("selected mode unexpectedly minted existingSecret input %s: %v", name, err)
		}
	}
	find := func(raw []byte, kind, name string) map[string]any {
		t.Helper()
		decoder := yaml.NewDecoder(bytes.NewReader(raw))
		for {
			var object map[string]any
			if err := decoder.Decode(&object); err == io.EOF {
				t.Fatalf("missing %s/%s", kind, name)
			} else if err != nil {
				t.Fatal(err)
			}
			if object["kind"] == kind && object["metadata"].(map[string]any)["name"] == name {
				return object
			}
		}
	}
	initial := renderDevelopmentChart(t, helm, state, "openclaw-enterprise", "deploy/helm/openclaw-enterprise", "helm-values.json")
	leaf := find(initial, "Certificate", "occ-private-gateway-tls")
	issuerName := field(t, leaf, "spec", "issuerRef", "name").(string)
	issuer := find(initial, "Issuer", issuerName)
	rootName := field(t, issuer, "spec", "ca", "secretName").(string)
	if field(t, find(initial, "Certificate", rootName), "spec", "isCA") != true {
		t.Fatal("the initial chart must own its real CA Certificate")
	}
	later := renderDevelopmentChart(t, helm, state, "openclaw-enterprise", "deploy/helm/openclaw-enterprise", "helm-values.json",
		"--set-string", "gatewayRouting.private.tlsMode=cert-manager",
		"--set-string", "gatewayRouting.private.issuerRef.name=qa-private-ca",
		"--set-string", "gatewayRouting.private.issuerRef.kind=Issuer",
		"--set-string", "gatewayRouting.private.caSecretName="+rootName,
		"--set-string", "gatewayRouting.private.caSecretKey=tls.crt",
		"--set-string", "gatewayRouting.private.certificateProfile=ecdsa-p384-sha384-v1",
		"--show-only", "templates/gateway-routing.yaml")
	selected := find(later, "Certificate", "occ-private-gateway-tls")
	if field(t, selected, "spec", "issuerRef", "name") != "qa-private-ca" || field(t, selected, "spec", "privateKey", "size") != 384 || field(t, selected, "spec", "signatureAlgorithm") != "ECDSAWithSHA384" {
		t.Fatal("the later chart render lost the real external-issuer profile")
	}
	for _, key := range []string{"secretName", "dnsNames", "duration", "renewBefore"} {
		if !reflect.DeepEqual(field(t, selected, "spec", key), field(t, leaf, "spec", key)) {
			t.Fatalf("qualification changed the original leaf %s", key)
		}
	}
	restored := renderDevelopmentChart(t, helm, state, "openclaw-enterprise", "deploy/helm/openclaw-enterprise", "helm-values.json")
	if !reflect.DeepEqual(find(restored, "Certificate", "occ-private-gateway-tls"), leaf) {
		t.Fatal("the authentic original values did not restore the original Certificate")
	}
	if after, err := os.ReadFile(valuesPath); err != nil || !bytes.Equal(after, originalValues) {
		t.Fatal("qualification mutated the launcher's complete values")
	}
}
