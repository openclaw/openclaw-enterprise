//go:build openshell_chart_integration

package occdev

import (
	"bytes"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

// Render the actual quickstart values against the released Gateway chart. This
// is offline chart proof, not an installed Workspace or Harness lifecycle test.
func TestOpenShellPackagedManagedGateway(t *testing.T) {
	const archive = "openshell-" + openShellVersion + ".tgz"
	directory := os.Getenv("OCC_TEST_OPENSHELL_STOCK_CHART_DIRECTORY")
	if directory == "" {
		t.Fatalf("set OCC_TEST_OPENSHELL_STOCK_CHART_DIRECTORY to the directory containing %s", archive)
	}
	chart := filepath.Join(directory, archive)
	values, err := exec.Command("jq", "-n", "--arg", "registry", "quay.io", "--arg", "repository", "ai-openshell/gateway",
		"--arg", "clusterDomain", "cluster.local", "--arg", "storageClass", "gateway-data", "--arg", "workspaceStorageClass", "managed-sandbox-data",
		"-f", "../../docs/snippets/openshell-quickstart/kubernetes/openshell-values.jq").Output()
	if err != nil {
		t.Fatal(err)
	}
	command := exec.Command("helm", "template", "openshell-gateway", chart, "--namespace", "oce-system",
		"--api-versions", "agents.x-k8s.io/v1alpha1", "-f", "-")
	command.Stdin = bytes.NewReader(values)
	rendered, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("render managed OpenShell Gateway: %v\n%s", err, rendered)
	}
	decoder := yaml.NewDecoder(bytes.NewReader(rendered))
	for {
		var object struct {
			Kind     string `yaml:"kind"`
			Metadata struct {
				Name string `yaml:"name"`
			} `yaml:"metadata"`
			Data map[string]string `yaml:"data"`
		}
		err := decoder.Decode(&object)
		if err == io.EOF {
			t.Fatal("the chart did not render the OpenShell Gateway ConfigMap")
		}
		if err != nil {
			t.Fatal(err)
		}
		if object.Kind != "ConfigMap" || object.Metadata.Name != "openshell-gateway-config" {
			continue
		}
		config := object.Data["gateway.toml"]
		for _, expected := range []string{
			`workspace_mode = "managed"`,
			`workspace_storage_class = "managed-sandbox-data"`,
			`allow_driver_config = false`,
			`enable_gateway_service_routing = true`,
		} {
			if !strings.Contains(config, expected) {
				t.Errorf("rendered Gateway configuration is missing %s", expected)
			}
		}
		return
	}
}
