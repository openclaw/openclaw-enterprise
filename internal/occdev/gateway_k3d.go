package occdev

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json/v2"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/openclaw/openclaw-enterprise/internal/devtls"
	"go.yaml.in/yaml/v3"
)

const (
	developmentGatewayName          = "openclaw-enterprise-agent-gateways"
	developmentGatewayNamespace     = "oce-system"
	developmentEnvoyNamespace       = "envoy-gateway-system"
	developmentGatewayTLSSecretName = "occ-private-gateway-tls"
	developmentGatewayCASecretName  = "occ-private-gateway-ca"
	developmentGatewayCASecretKey   = "ca.crt"
)

type composeDevelopmentRouting struct {
	endpointPort      int
	podCIDR           string
	trustedProxyCIDRs []string
	reference         string
	postgresCIDR      string
	nodeCIDR          string
	nodeContainer     string
}

// This controller manifest uses the same version and checksum as the real
// gateway-routing integration lane. k3s owns its Gateway API CRDs, and local
// development mints Gateway internal TLS directly in Go. Only the explicit
// certificate qualification mode installs cert-manager.
var developmentRoutingControllers = []struct {
	name   string
	url    string
	sha256 string
}{
	{"envoy-gateway", "https://github.com/envoyproxy/gateway/releases/download/v1.6.7/install.yaml", "9a250c698d78b92c670d9d2bd6bd54615f1dee41ddd520ece9704edf63088df8"},
}

// The explicit cert-manager mode exists for disposable issuer lifecycle tests.
// Ordinary development keeps its Go-minted, existingSecret TLS ownership.
func developmentGatewayTLSMode(env map[string]string, controlPlane, signIn string) (string, error) {
	mode := env["OCC_DEVELOPMENT_GATEWAY_TLS_MODE"]
	if mode == "" {
		mode = "existingSecret"
	}
	if mode != "existingSecret" && mode != "cert-manager" {
		return "", fmt.Errorf("OCC_DEVELOPMENT_GATEWAY_TLS_MODE must be existingSecret or cert-manager")
	}
	if mode == "cert-manager" && (controlPlane != "kubernetes" || signIn == developmentSignInKeycloak) {
		return "", fmt.Errorf("cert-manager Gateway TLS requires the Kubernetes control plane and local-password sign-in")
	}
	return mode, nil
}

func (r *runner) installDevelopmentCertManager(ctx context.Context, state *developmentState, timeout time.Duration) error {
	// Same authenticated release as scripts/ci/routing.ts.
	const url = "https://github.com/cert-manager/cert-manager/releases/download/v1.18.4/cert-manager.yaml"
	const digest = "aff085b4f0126f67372e3a02cb18feb70eed37dbd4de01973a159e6c13482f83"
	data, err := downloadDevelopmentManifest(ctx, r.opts.Err, "cert-manager", url, digest, developmentManifestRetry)
	if err != nil {
		return routingError("manifest-download", "cert-manager", err)
	}
	path := filepath.Join(state.directory, "cert-manager-controller.yaml")
	if err := exclusiveWrite(path, data, 0600); err != nil {
		return routingError("manifest-write", "cert-manager", err)
	}
	if err := r.run(ctx, "kubectl", "apply", "-f", path); err != nil {
		return routingError("manifest-apply", "cert-manager", err)
	}
	for _, crd := range []string{"certificates.cert-manager.io", "issuers.cert-manager.io", "clusterissuers.cert-manager.io"} {
		if err := r.waitDevelopmentCRDEstablished(ctx, crd, timeout); err != nil {
			return routingError("controller-crd-readiness", "cert-manager", err)
		}
	}
	for _, deployment := range []string{"cert-manager", "cert-manager-cainjector", "cert-manager-webhook"} {
		if err := r.run(ctx, "kubectl", "-n", "cert-manager", "rollout", "status", "deployment/"+deployment, "--timeout", timeout.String()); err != nil {
			return routingError("controller-rollout", "cert-manager", err)
		}
	}
	return nil
}

// Preserve k3s's Gateway API CRDs instead of replacing their storage versions.
func removeDevelopmentGatewayAPICRDs(data []byte) ([]byte, error) {
	var result bytes.Buffer
	var document bytes.Buffer
	flush := func() error {
		if len(bytes.TrimSpace(document.Bytes())) == 0 {
			document.Reset()
			return nil
		}
		var header struct {
			Kind     string `yaml:"kind"`
			Metadata struct {
				Name string `yaml:"name"`
			} `yaml:"metadata"`
		}
		if err := yaml.Unmarshal(document.Bytes(), &header); err != nil {
			return fmt.Errorf("invalid pinned Envoy manifest: %w", err)
		}
		if header.Kind == "ConfigMap" && header.Metadata.Name == "envoy-gateway-config" {
			var configMap map[string]any
			if err := yaml.Unmarshal(document.Bytes(), &configMap); err != nil {
				return err
			}
			data := configMap["data"].(map[string]any)
			var config map[string]any
			if err := yaml.Unmarshal([]byte(data["envoy-gateway.yaml"].(string)), &config); err != nil {
				return err
			}
			extensions, ok := config["extensionApis"].(map[string]any)
			if !ok {
				extensions = map[string]any{}
			}
			extensions["enableEnvoyPatchPolicy"] = true
			config["extensionApis"] = extensions
			encoded, err := yaml.Marshal(config)
			if err != nil {
				return err
			}
			data["envoy-gateway.yaml"] = string(encoded)
			encoded, err = yaml.Marshal(configMap)
			if err != nil {
				return err
			}
			document.Reset()
			document.Write(encoded)
		}
		if header.Kind != "CustomResourceDefinition" || !strings.HasSuffix(header.Metadata.Name, ".gateway.networking.k8s.io") {
			result.WriteString("---\n")
			result.Write(document.Bytes())
		}
		document.Reset()
		return nil
	}
	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 4096), 32*1024*1024)
	for scanner.Scan() {
		line := scanner.Text()
		if strings.TrimRight(line, " \t\r") == "---" {
			if err := flush(); err != nil {
				return nil, err
			}
			continue
		}
		document.WriteString(line)
		document.WriteByte('\n')
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	if err := flush(); err != nil {
		return nil, err
	}
	return result.Bytes(), nil
}

func developmentCRDEstablished(data []byte) (bool, error) {
	if len(bytes.TrimSpace(data)) == 0 {
		return false, nil
	}
	var resource struct {
		Status struct {
			Conditions []struct {
				Type   string `json:"type"`
				Status string `json:"status"`
			} `json:"conditions"`
		} `json:"status"`
	}
	if err := json.Unmarshal(data, &resource); err != nil {
		return false, fmt.Errorf("invalid CustomResourceDefinition status: %w", err)
	}
	for _, condition := range resource.Status.Conditions {
		if condition.Type == "Established" && condition.Status == "True" {
			return true, nil
		}
	}
	return false, nil
}

var transientKubectlCRDErrorFragments = []string{
	"unable to connect to the server",
	"was refused",
	"connection refused",
	"connection reset by peer",
	"broken pipe",
	": eof",
	"unexpected eof",
	"i/o timeout",
	"tls handshake timeout",
	"client.timeout",
	"http2: client connection lost",
	"context deadline exceeded",
	"serviceunavailable",
	"currently unable to handle the request",
	"toomanyrequests",
	"apiserver not ready",
	"server could not find the requested resource",
	"error from server (timeout)",
	"request did not complete within requested timeout",
	"error from server (internalerror)",
	"etcdserver:",
}

func isTransientKubectlCRDError(stderr string) bool {
	lower := strings.ToLower(stderr)
	for _, fragment := range transientKubectlCRDErrorFragments {
		if strings.Contains(lower, fragment) {
			return true
		}
	}
	return false
}

type boundedBuffer struct {
	limit int
	buf   bytes.Buffer
}

func (b *boundedBuffer) Write(p []byte) (int, error) {
	remaining := b.limit - b.buf.Len()
	if remaining > 0 {
		if len(p) > remaining {
			b.buf.Write(p[:remaining])
		} else {
			b.buf.Write(p)
		}
	}
	return len(p), nil
}

func (r *runner) waitDevelopmentCRDEstablished(
	ctx context.Context,
	name string,
	timeout time.Duration,
) error {
	args := []string{"get", "crd", name, "--ignore-not-found", "-o", "json"}
	var lastErr error
	err := poll(ctx, timeout, func(ctx context.Context) (bool, error) {
		cmd := r.command(ctx, "kubectl", args...)
		stderr := &boundedBuffer{limit: 4096}
		cmd.Stderr = stderr
		started := time.Now()
		data, err := cmd.Output()
		r.commandTiming("kubectl", args, started, err)
		if err != nil {
			if ctx.Err() != nil {
				return false, ctx.Err()
			}
			wrapped := fmt.Errorf("kubectl %s failed: %w", strings.Join(args, " "), err)
			if isTransientKubectlCRDError(stderr.buf.String()) {
				lastErr = wrapped
				return false, nil
			}
			return false, wrapped
		}
		lastErr = nil
		data = bytes.TrimSpace(data)
		if len(data) == 0 {
			return false, nil
		}
		return developmentCRDEstablished(data)
	})
	if err != nil && lastErr != nil && ctx.Err() == nil {
		return fmt.Errorf("%w (last error: %v)", err, lastErr)
	}
	return err
}

// K3s installs its Gateway API CRDs asynchronously through its bundled add-on.
// Their objects and Established conditions can appear in separate observations.
func (r *runner) waitDevelopmentGatewayAPICRDs(ctx context.Context, timeout time.Duration) (result error) {
	defer func() {
		if result == nil || ctx.Err() != nil {
			return
		}
		diagnosticCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
		defer cancel()
		fmt.Fprintln(r.opts.Err, "K3s Gateway API add-on diagnostics before rollback:")
		_ = r.run(diagnosticCtx, "kubectl", "-n", "kube-system", "get", "helmcharts.helm.cattle.io", "traefik-crd", "-o", "wide")
		_ = r.run(diagnosticCtx, "kubectl", "-n", "kube-system", "get", "jobs,pods", "-o", "wide")
		_ = r.run(diagnosticCtx, "kubectl", "-n", "kube-system", "describe", "pods", "-l", "job-name=helm-install-traefik-crd")
	}()
	deadline := time.Now().Add(timeout)
	for _, crd := range []string{"gatewayclasses.gateway.networking.k8s.io", "gateways.gateway.networking.k8s.io", "httproutes.gateway.networking.k8s.io", "referencegrants.gateway.networking.k8s.io"} {
		if err := ctx.Err(); err != nil {
			return fmt.Errorf("wait for k3s Gateway API CRD %s to be established: %w", crd, err)
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return fmt.Errorf("wait for k3s Gateway API CRD %s to be established: development readiness: %w", crd, context.DeadlineExceeded)
		}
		if err := r.waitDevelopmentCRDEstablished(ctx, crd, remaining); err != nil {
			return fmt.Errorf("wait for k3s Gateway API CRD %s to be established: %w", crd, err)
		}
	}
	return nil
}

func (r *runner) installDevelopmentRoutingControllers(ctx context.Context, state *developmentState, timeout time.Duration) (string, error) {
	mode, err := developmentGatewayTLSMode(r.env, "kubernetes", state.SignIn)
	if err != nil {
		return "", err
	}
	if mode == "cert-manager" {
		if err := r.installDevelopmentCertManager(ctx, state, timeout); err != nil {
			return "", err
		}
	}
	controller := developmentRoutingControllers[0]
	data, err := downloadDevelopmentManifest(ctx, r.opts.Err, controller.name, controller.url, controller.sha256, developmentManifestRetry)
	if err != nil {
		return "", routingError("manifest-download", controller.name, fmt.Errorf("%s: %w", controller.name, err))
	}
	if err := r.waitDevelopmentGatewayAPICRDs(ctx, timeout); err != nil {
		return "", routingError("gateway-api-readiness", controller.name, err)
	}
	data, err = removeDevelopmentGatewayAPICRDs(data)
	if err != nil {
		return "", routingError("manifest-filter", controller.name, err)
	}
	path := filepath.Join(state.directory, controller.name+"-controller.yaml")
	if err := exclusiveWrite(path, data, 0600); err != nil {
		return "", routingError("manifest-write", controller.name, err)
	}
	if err := r.run(ctx, "kubectl", "apply", "--server-side", "-f", path); err != nil {
		return "", routingError("manifest-apply", controller.name, err)
	}
	crds := []string{
		"securitypolicies.gateway.envoyproxy.io",
		"envoyproxies.gateway.envoyproxy.io",
		"envoypatchpolicies.gateway.envoyproxy.io",
		"httproutefilters.gateway.envoyproxy.io",
	}
	for _, crd := range crds {
		if err := r.waitDevelopmentCRDEstablished(ctx, crd, timeout); err != nil {
			return "", routingError("controller-crd-readiness", controller.name, fmt.Errorf("wait for controller CRD %s to be established: %w", crd, err))
		}
	}
	if err := r.run(ctx, "kubectl", "-n", developmentEnvoyNamespace, "rollout", "status", "deployment/envoy-gateway", "--timeout", timeout.String()); err != nil {
		return "", routingError("controller-rollout", controller.name, err)
	}
	class := map[string]any{"apiVersion": "gateway.networking.k8s.io/v1", "kind": "GatewayClass", "metadata": map[string]any{"name": "eg", "labels": map[string]string{"app.kubernetes.io/managed-by": "openclaw-development"}}, "spec": map[string]string{"controllerName": "gateway.envoyproxy.io/gatewayclass-controller"}}
	if err := r.writeAndApply(ctx, state, "development-gateway-class", class); err != nil {
		return "", routingError("gateway-class-apply", "envoy-gateway", err)
	}
	if err := r.run(ctx, "kubectl", "wait", "--for=condition=Accepted", "gatewayclass/eg", "--timeout", timeout.String()); err != nil {
		return "", routingError("gateway-class-readiness", "envoy-gateway", err)
	}
	prefix, err := r.developmentNodePodCIDR(ctx, "k3d-"+state.Cluster+"-server-0", 32)
	if err != nil {
		return "", routingError("node-pod-cidr", "", err)
	}
	return prefix.String(), nil
}

// Configure routing before bootstrap so the initial Namespace receives the
// chart's route attachment and gateway-only ingress policy during provisioning.
func configureDevelopmentRouting(
	state *developmentState,
	trustedProxyCIDRs []string,
	compose *composeDevelopmentRouting,
) error {
	path := filepath.Join(state.directory, "installation.yaml")
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	var installation map[string]any
	if err := yaml.Unmarshal(data, &installation); err != nil {
		return err
	}
	drivers, ok := installation["drivers"].(map[string]any)
	if !ok {
		return fmt.Errorf("development Installation has no Drivers")
	}
	driver, ok := drivers["compute"].(map[string]any)
	if !ok {
		return fmt.Errorf("development Installation has no Compute Driver")
	}
	compute, ok := driver["configuration"].(map[string]any)
	if !ok {
		return fmt.Errorf("development Compute Driver has no configuration")
	}
	network, ok := compute["network"].(map[string]any)
	if !ok {
		return fmt.Errorf("development Compute Driver has no network configuration")
	}
	delete(network, "gatewayClients")
	network["gatewayTrustedProxyCidrs"] = append([]string(nil), trustedProxyCIDRs...)
	// Helm injects routing into its controllers. Compose runs them outside
	// Helm and reaches the same private listener through the k3d NodePort.
	if compose != nil {
		compute["gatewayRouting"] = map[string]any{
			"gatewayName":      developmentGatewayName,
			"gatewayNamespace": developmentGatewayNamespace,
			"envoyNamespace":   developmentEnvoyNamespace,
			"hostname":         compose.nodeContainer,
			"endpointPort":     compose.endpointPort,
		}
	}
	data, err = yaml.Marshal(installation)
	if err != nil {
		return err
	}
	return replaceDevelopmentFile(path, data)
}

func (r *runner) waitDevelopmentRouting(ctx context.Context, gatewayNamespace, podCIDR string, timeout time.Duration) ([]string, error) {
	if err := r.run(ctx, "kubectl", "-n", gatewayNamespace, "wait", "--for=condition=Programmed", "gateway/"+developmentGatewayName, "--timeout", timeout.String()); err != nil {
		return nil, err
	}
	selector := "app.kubernetes.io/component=proxy,app.kubernetes.io/managed-by=envoy-gateway,gateway.envoyproxy.io/owning-gateway-namespace=" + gatewayNamespace + ",gateway.envoyproxy.io/owning-gateway-name=" + developmentGatewayName
	if err := r.run(ctx, "kubectl", "-n", developmentEnvoyNamespace, "wait", "--for=condition=Ready", "pod", "-l", selector, "--timeout", timeout.String()); err != nil {
		return nil, err
	}
	data, err := r.output(ctx, "kubectl", "-n", developmentEnvoyNamespace, "get", "pods", "-l", selector, "-o", "json")
	if err != nil {
		return nil, err
	}
	return developmentRoutingProxyCIDRs(data, podCIDR)
}

func developmentRoutingProxyCIDRs(data []byte, podCIDR string) ([]string, error) {
	var pods struct {
		Items []struct {
			Status struct {
				PodIP string `json:"podIP"`
			} `json:"status"`
		} `json:"items"`
	}
	if err := json.Unmarshal(data, &pods); err != nil || len(pods.Items) == 0 {
		return nil, fmt.Errorf("Envoy proxy Pods are missing or invalid")
	}
	prefix, err := netip.ParsePrefix(podCIDR)
	if err != nil {
		return nil, err
	}
	addresses := make(map[netip.Addr]struct{}, len(pods.Items))
	for _, pod := range pods.Items {
		address, err := netip.ParseAddr(pod.Status.PodIP)
		if err != nil || !prefix.Contains(address) {
			return nil, fmt.Errorf("Envoy proxy Pod address is outside the trusted k3d Pod CIDR")
		}
		addresses[address] = struct{}{}
	}
	trustedProxyCIDRs := make([]string, 0, len(addresses))
	for address := range addresses {
		trustedProxyCIDRs = append(trustedProxyCIDRs, netip.PrefixFrom(address, address.BitLen()).String())
	}
	sort.Strings(trustedProxyCIDRs)
	return trustedProxyCIDRs, nil
}

// OpenShell resolves a Sandbox's policy hostnames without cluster search
// domains, so its workspace node needs the route's fully qualified Service name.
// Other profiles keep the chart's default namespace-qualified name.
func developmentRoutingHostname(state *developmentState) string {
	if state.SandboxDriver != "openshell" {
		return ""
	}
	return developmentGatewayServiceName(state.PlatformNamespace) + "." + developmentEnvoyNamespace + ".svc.cluster.local"
}

func developmentGatewayServiceName(namespace string) string {
	digest := sha256.Sum256([]byte(namespace + "/" + developmentGatewayName))
	return "occ-gateway-" + hex.EncodeToString(digest[:])[:12]
}

func (r *runner) containerNetworkAddress(
	ctx context.Context,
	state *developmentState,
	container, network string,
) (string, error) {
	data, err := r.output(ctx, r.engine, "inspect", container)
	if err != nil {
		return "", err
	}
	var inspected []struct {
		NetworkSettings struct {
			Networks map[string]struct {
				IPAddress string `json:"IPAddress"`
			} `json:"Networks"`
		} `json:"NetworkSettings"`
	}
	if err := json.Unmarshal(data, &inspected); err != nil || len(inspected) != 1 {
		return "", fmt.Errorf("container %s has invalid network inspection data", container)
	}
	raw := inspected[0].NetworkSettings.Networks[network].IPAddress
	address, err := netip.ParseAddr(raw)
	if err != nil || !address.Is4() {
		return "", fmt.Errorf("container %s has no IPv4 address on %s", container, network)
	}
	return address.String(), nil
}

func (r *runner) composeServiceAddress(
	ctx context.Context,
	state *developmentState,
	service string,
) (string, error) {
	id, err := r.composeServiceID(ctx, state, service)
	if err != nil {
		return "", err
	}
	container := strings.TrimSpace(string(id))
	if container == "" || strings.ContainsAny(container, "\r\n") {
		return "", fmt.Errorf("could not identify Compose service %s", service)
	}
	return r.containerNetworkAddress(ctx, state, container, state.ComposeProject+"_development")
}

func composeDevelopmentRoutingValues(
	state *developmentState,
	routing *composeDevelopmentRouting,
	remoteNodeCIDRs []string,
) map[string]any {
	_, agentDomain, _ := developmentBrowserHosts(state.Cluster)
	return map[string]any{
		"images":        map[string]string{"controller": routing.reference},
		"channelEgress": map[string]any{"enabled": false},
		"auth":          map[string]string{"baseUrl": state.BrowserOrigin},
		"bootstrap": map[string]any{
			"adminEmail":  "admin@development.openclaw.invalid",
			"credentials": map[string]string{"secretName": "bootstrap-credentials"},
		},
		"api": map[string]any{"clients": []any{map[string]any{
			"namespace": developmentEnvoyNamespace,
			"podLabels": map[string]string{"app.kubernetes.io/name": "envoy"},
		}}},
		"database": map[string]any{"cidrs": []string{routing.postgresCIDR}},
		"cluster":  map[string]any{"cidrs": []string{routing.nodeCIDR}, "port": 6443},
		"agentNativeAdmin": map[string]any{
			"enabled": true, "domain": agentDomain,
		},
		"gatewayRouting": map[string]any{
			"enabled":          true,
			"gatewayClassName": "eg",
			"gatewayName":      developmentGatewayName,
			"serviceType":      "NodePort",
			"private": map[string]any{
				"hostname":         routing.nodeContainer,
				"apiKeySecretName": "occ-private-gateway-key",
				"tlsMode":          "existingSecret",
				"tlsSecretName":    developmentGatewayTLSSecretName,
				"caSecretName":     developmentGatewayCASecretName,
				"caSecretKey":      developmentGatewayCASecretKey,
				"remoteNodeCidrs":  remoteNodeCIDRs,
			},
		},
	}
}

func (r *runner) applyComposeDevelopmentRouting(
	ctx context.Context,
	state *developmentState,
	routing *composeDevelopmentRouting,
	remoteNodeCIDRs []string,
	name string,
) error {
	values, err := json.Marshal(composeDevelopmentRoutingValues(state, routing, remoteNodeCIDRs))
	if err != nil {
		return err
	}
	valuesPath := filepath.Join(state.directory, name+"-values.json")
	if err := exclusiveWrite(valuesPath, values, 0600); err != nil {
		return err
	}
	manifest, err := r.output(
		ctx,
		"helm",
		"template",
		"openclaw-enterprise",
		"deploy/helm/openclaw-enterprise",
		"--namespace",
		developmentGatewayNamespace,
		"-f",
		valuesPath,
		"--show-only",
		"templates/gateway-routing.yaml",
	)
	if err != nil {
		return err
	}
	manifestPath := filepath.Join(state.directory, name+".yaml")
	if err := exclusiveWrite(manifestPath, manifest, 0600); err != nil {
		return err
	}
	return r.run(ctx, "kubectl", "apply", "-f", manifestPath)
}

func (r *runner) composeGatewayNodePort(ctx context.Context) (int, error) {
	data, err := r.output(
		ctx,
		"kubectl",
		"-n",
		developmentEnvoyNamespace,
		"get",
		"service",
		developmentGatewayServiceName(developmentGatewayNamespace),
		"-o",
		"json",
	)
	if err != nil {
		return 0, err
	}
	var service struct {
		Spec struct {
			Ports []struct {
				Port     int `json:"port"`
				NodePort int `json:"nodePort"`
			} `json:"ports"`
		} `json:"spec"`
	}
	if err := json.Unmarshal(data, &service); err != nil {
		return 0, fmt.Errorf("invalid Envoy Service")
	}
	for _, port := range service.Spec.Ports {
		if port.Port == 443 && port.NodePort > 0 && port.NodePort <= 65535 {
			return port.NodePort, nil
		}
	}
	return 0, fmt.Errorf("Envoy Service has no HTTPS NodePort")
}

// ensureDevelopmentGatewayTLS mints a name-constrained private gateway CA and
// leaf certificates (discarding the CA key in memory), writes them privately
// under state.directory, and applies separate TLS and public-CA Secrets.
func (r *runner) ensureDevelopmentGatewayTLS(
	ctx context.Context,
	state *developmentState,
	namespace, hostname string,
	extraLeaves ...devtls.Leaf,
) error {
	leaves := make([]devtls.Leaf, 0, 1+len(extraLeaves))
	leaves = append(leaves, devtls.Leaf{Prefix: "gateway", Hostnames: []string{hostname}})
	leaves = append(leaves, extraLeaves...)
	files, err := devtls.GenerateBundle("gateway", "OCC development gateway CA", leaves)
	if err != nil {
		return err
	}
	names := make([]string, 0, len(files))
	for name := range files {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		if err := exclusiveWrite(filepath.Join(state.directory, name), files[name], 0600); err != nil {
			return err
		}
	}
	caCert := files["gateway-ca.crt"]
	if bytes.Contains(caCert, []byte("PRIVATE KEY")) || !x509.NewCertPool().AppendCertsFromPEM(caCert) {
		return fmt.Errorf("generated private gateway CA certificate is invalid")
	}
	labels := map[string]string{"app.kubernetes.io/managed-by": "openclaw-development"}
	tlsSecret := map[string]any{
		"apiVersion": "v1",
		"kind":       "Secret",
		"type":       "kubernetes.io/tls",
		"metadata":   kubernetesMetadata(developmentGatewayTLSSecretName, namespace, labels),
		"stringData": map[string]string{
			"tls.crt": string(files["gateway-tls.crt"]),
			"tls.key": string(files["gateway-tls.key"]),
		},
	}
	if err := r.writeAndApply(ctx, state, "gateway-tls", tlsSecret); err != nil {
		return err
	}
	caSecret := map[string]any{
		"apiVersion": "v1",
		"kind":       "Secret",
		"type":       "Opaque",
		"metadata":   kubernetesMetadata(developmentGatewayCASecretName, namespace, labels),
		"stringData": map[string]string{
			developmentGatewayCASecretKey: string(caCert),
		},
	}
	return r.writeAndApply(ctx, state, "gateway-ca", caSecret)
}

func (r *runner) prepareComposeDevelopmentRouting(
	ctx context.Context,
	state *developmentState,
	reference, podCIDR string,
	timeout time.Duration,
) (*composeDevelopmentRouting, error) {
	if err := r.ensureKubernetesNamespace(ctx, developmentGatewayNamespace); err != nil {
		return nil, err
	}
	key, err := randomDevelopmentSecret()
	if err != nil {
		return nil, err
	}
	if err := exclusiveWrite(filepath.Join(state.directory, "gateway-api-key"), []byte(key), 0600); err != nil {
		return nil, err
	}
	secret := map[string]any{
		"apiVersion": "v1", "kind": "Secret",
		"metadata":   kubernetesMetadata("occ-private-gateway-key", developmentGatewayNamespace, map[string]string{"app.kubernetes.io/managed-by": "openclaw-development"}),
		"stringData": map[string]string{"occ": key},
	}
	if err := r.writeAndApply(ctx, state, "gateway-api-key", secret); err != nil {
		return nil, err
	}
	network := state.ComposeProject + "_development"
	nodeContainer := "k3d-" + state.Cluster + "-server-0"
	if err := r.ensureDevelopmentGatewayTLS(ctx, state, developmentGatewayNamespace, nodeContainer); err != nil {
		return nil, err
	}
	nodeAddress, err := r.containerNetworkAddress(ctx, state, nodeContainer, network)
	if err != nil {
		return nil, err
	}
	postgresAddress, err := r.composeServiceAddress(ctx, state, "postgres")
	if err != nil {
		return nil, err
	}
	routing := &composeDevelopmentRouting{
		podCIDR:       podCIDR,
		reference:     reference,
		postgresCIDR:  postgresAddress + "/32",
		nodeCIDR:      nodeAddress + "/32",
		nodeContainer: nodeContainer,
	}
	if err := r.applyComposeDevelopmentRouting(ctx, state, routing, []string{routing.nodeCIDR}, "gateway-routing-bootstrap"); err != nil {
		return nil, err
	}
	routing.trustedProxyCIDRs, err = r.waitDevelopmentRouting(ctx, developmentGatewayNamespace, podCIDR, timeout)
	if err != nil {
		return nil, err
	}
	routing.endpointPort, err = r.composeGatewayNodePort(ctx)
	if err != nil {
		return nil, err
	}
	return routing, nil
}

func (r *runner) finalizeComposeDevelopmentRouting(
	ctx context.Context,
	state *developmentState,
	routing *composeDevelopmentRouting,
	timeout time.Duration,
) error {
	controller, err := r.composeServiceAddress(ctx, state, "controller")
	if err != nil {
		return err
	}
	worker, err := r.composeServiceAddress(ctx, state, "worker-kubernetes")
	if err != nil {
		return err
	}
	remote := []string{controller + "/32", worker + "/32", routing.nodeCIDR}
	if err := r.applyComposeDevelopmentRouting(ctx, state, routing, remote, "gateway-routing"); err != nil {
		return err
	}
	items := developmentManagedSupervisorPolicies(openShellGatewayNamespace, developmentGatewayNamespace, "", openShellGatewayService, true, remote)
	if err := r.writeAndApply(ctx, state, "managed-openshell-connectivity", map[string]any{"apiVersion": "v1", "kind": "List", "items": items}); err != nil {
		return err
	}
	trustedProxyCIDRs, err := r.waitDevelopmentRouting(ctx, developmentGatewayNamespace, routing.podCIDR, timeout)
	if err != nil {
		return err
	}
	if !slices.Equal(trustedProxyCIDRs, routing.trustedProxyCIDRs) {
		return fmt.Errorf("Envoy proxy Pod addresses changed while configuring private routing")
	}
	return nil
}
