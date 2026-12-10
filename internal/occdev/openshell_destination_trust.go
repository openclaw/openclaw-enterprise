package occdev

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"path/filepath"
	"strings"
	"time"
)

// Inspected workspace-node connections terminate TLS in the supervisor. The
// workload's Gateway CA alone cannot authorize that supervisor's upstream dial.
func (r *runner) configureOpenShellDestinationTrust(ctx context.Context, state *developmentState, assets *openShellDevelopmentAssets, timeout time.Duration) error {
	jsonPath := fmt.Sprintf("jsonpath={.data.%s}", strings.ReplaceAll(developmentGatewayCASecretKey, ".", `\.`))
	encoded, err := r.output(ctx, "kubectl", "-n", state.PlatformNamespace, "get", "secret", developmentGatewayCASecretName, "-o", jsonPath)
	if err != nil {
		return fmt.Errorf("read the private Gateway public CA for OpenShell: %w", err)
	}
	certificate, err := base64.StdEncoding.DecodeString(string(encoded))
	if err != nil {
		return fmt.Errorf("private Gateway CA must contain public CA certificates only")
	}
	remaining := bytes.TrimSpace(certificate)
	if len(remaining) == 0 {
		return fmt.Errorf("private Gateway CA must contain public CA certificates only")
	}
	for len(remaining) > 0 {
		if !bytes.HasPrefix(remaining, []byte("-----BEGIN CERTIFICATE-----")) {
			return fmt.Errorf("private Gateway CA must contain public CA certificates only")
		}
		block, rest := pem.Decode(remaining)
		if block == nil || block.Type != "CERTIFICATE" || len(block.Headers) != 0 {
			return fmt.Errorf("private Gateway CA must contain public CA certificates only")
		}
		parsed, err := x509.ParseCertificate(block.Bytes)
		if err != nil || !parsed.IsCA {
			return fmt.Errorf("private Gateway CA must contain public CA certificates only")
		}
		remaining = bytes.TrimSpace(rest)
	}
	// A different CA selects a different immutable ConfigMap and rolls the
	// Gateway. Running Sandbox supervisors still require a new Agent deployment.
	sum := sha256.Sum256(certificate)
	name := fmt.Sprintf("occ-openshell-destination-ca-%x", sum[:6])
	manifest := map[string]any{
		"apiVersion": "v1", "kind": "ConfigMap", "immutable": true,
		"metadata": kubernetesMetadata(name, state.PlatformNamespace, map[string]string{"app.kubernetes.io/managed-by": "openclaw-development"}),
		"data":     map[string]string{"ca.crt": string(certificate)},
	}
	if err := r.writeAndApply(ctx, state, "openshell-destination-ca", manifest); err != nil {
		return fmt.Errorf("install the OpenShell destination CA: %w", err)
	}
	return r.run(ctx, "helm", "upgrade", openShellGatewayService, assets.gatewayChart,
		"--namespace", state.PlatformNamespace, "--kubeconfig", filepath.Join(state.directory, "kubeconfig"),
		"--kube-context", "k3d-"+state.Cluster, "--reuse-values", "--wait", "--timeout", timeout.String(),
		"--set-string=supervisor.network.additionalCaConfigMapName="+name)
}

// openShellDestinationTrustRequired reports whether this start must stage the
// private Gateway CA for inspected workspace-node connections into the bundled
// OpenShell release. An external gateway runs no bundled release in this
// cluster — the Helm upgrade this step performs targets the profile's own — so
// its operator configures the equivalent supervisor trust on their gateway.
func openShellDestinationTrustRequired(state *developmentState, assets *openShellDevelopmentAssets, routingPodCIDR string) bool {
	return routingPodCIDR != "" && assets != nil && state.openShellExternal == nil
}
