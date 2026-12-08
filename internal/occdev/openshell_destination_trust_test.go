package occdev

import (
	"context"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestOpenShellDestinationTrustPublishesOnlyTheRoutingCA(t *testing.T) {
	state := kubernetesOnlyOpenShellState(t)
	if err := writeDevelopmentTLS(state.directory, "routing", "routing test CA", []string{"gateway.example.test"}); err != nil {
		t.Fatal(err)
	}
	ca, err := os.ReadFile(filepath.Join(state.directory, "routing-ca.crt"))
	if err != nil {
		t.Fatal(err)
	}
	commands := fakeProfileCommands(t, map[string]string{
		"kubectl": `"-n oce-system get secret occ-gateway-acce0c8a7f22-root -o jsonpath={.data.tls\\.crt}") printf '%s' ` + shellQuote(base64.StdEncoding.EncodeToString(ca)) + ` ;;
"apply -f "*) ;;`,
		"helm": `"upgrade openshell-gateway pinned-chart "*) ;;`,
	})
	r := newRunner(Options{Repository: state.Repository})
	if err := r.configureOpenShellDestinationTrust(context.Background(), state, &openShellDevelopmentAssets{gatewayChart: "pinned-chart"}, 31*time.Second); err != nil {
		t.Fatal(err)
	}
	manifest := readJSONFile(t, filepath.Join(state.directory, "openshell-destination-ca.json"))
	data := manifest["data"].(map[string]any)
	if len(data) != 1 || data["ca.crt"] != string(ca) || manifest["immutable"] != true {
		t.Fatal("supervisor trust must contain only the exact public routing CA")
	}
	metadata := manifest["metadata"].(map[string]any)
	name := metadata["name"].(string)
	if metadata["namespace"] != state.PlatformNamespace || !strings.HasPrefix(name, "occ-openshell-destination-ca-") {
		t.Fatal("destination trust belongs to the owned OpenShell namespace")
	}
	calls := commands()
	if len(calls) != 3 || !strings.HasPrefix(calls[1], "kubectl apply ") || !strings.HasPrefix(calls[2], "helm upgrade ") {
		t.Fatalf("install the public CA before rolling the Gateway: %v", calls)
	}
	for _, required := range []string{"--reuse-values", "--wait", "--timeout 31s", "--set-string=supervisor.network.additionalCaConfigMapName=" + name} {
		if !strings.Contains(calls[2], required) {
			t.Fatalf("Gateway upgrade lacks %q: %s", required, calls[2])
		}
	}
}

func TestOpenShellDestinationTrustFailsBeforeChangingTheGateway(t *testing.T) {
	for _, scenario := range []string{"missing CA", "invalid PEM", "leaf certificate", "private key", "ConfigMap refused"} {
		t.Run(scenario, func(t *testing.T) {
			state := kubernetesOnlyOpenShellState(t)
			if err := writeDevelopmentTLS(state.directory, "routing", "routing test CA", []string{"gateway.example.test"}); err != nil {
				t.Fatal(err)
			}
			file := "routing-ca.crt"
			if scenario == "leaf certificate" {
				file = "routing-tls.crt"
			}
			ca, err := os.ReadFile(filepath.Join(state.directory, file))
			if err != nil {
				t.Fatal(err)
			}
			switch scenario {
			case "missing CA":
				ca = nil
			case "invalid PEM":
				ca = []byte("not a certificate")
			case "private key":
				key, err := os.ReadFile(filepath.Join(state.directory, "routing-tls.key"))
				if err != nil {
					t.Fatal(err)
				}
				ca = append(ca, key...)
			}
			commands := fakeProfileCommands(t, map[string]string{
				"kubectl": `"-n oce-system get secret "*) printf '%s' ` + shellQuote(base64.StdEncoding.EncodeToString(ca)) + ` ;;
"apply -f "*) exit 1 ;;`,
			})
			r := newRunner(Options{Repository: state.Repository})
			if err := r.configureOpenShellDestinationTrust(context.Background(), state, &openShellDevelopmentAssets{gatewayChart: "pinned-chart"}, time.Second); err == nil {
				t.Fatal("invalid or unavailable trust must fail before Gateway configuration")
			}
			want := 1
			if scenario == "ConfigMap refused" {
				want = 2
			}
			if calls := commands(); len(calls) != want {
				t.Fatalf("unexpected commands after trust refusal: %v", calls)
			}
		})
	}
}
