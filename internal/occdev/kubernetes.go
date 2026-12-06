package occdev

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/json/v2"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"go.yaml.in/yaml/v3"
)

func (r *runner) clusterExists(ctx context.Context, name string) (bool, error) {
	data, err := r.output(ctx, "k3d", "cluster", "list", "-o", "json")
	if err != nil {
		return false, err
	}
	var clusters []struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal(data, &clusters); err != nil {
		return false, fmt.Errorf("invalid k3d cluster inventory: %w", err)
	}
	for _, cluster := range clusters {
		if cluster.Name == name {
			return true, nil
		}
	}
	return false, nil
}
func (r *runner) writeKubeconfigs(ctx context.Context, s *developmentState) error {
	data, err := r.output(ctx, "k3d", "kubeconfig", "get", s.Cluster)
	if err != nil {
		return err
	}
	host := filepath.Join(s.directory, "kubeconfig")
	if err := exclusiveWrite(host, data, 0600); err != nil {
		return err
	}
	contextName := "k3d-" + s.Cluster
	r.progress("kubernetes-version")
	if _, err := r.output(ctx, "kubectl", "--kubeconfig", host, "--context", contextName, "get", "--raw=/version"); err != nil {
		return err
	}
	r.progress("kubeconfig")
	var config map[string]any
	if err := yaml.Unmarshal(data, &config); err != nil {
		return fmt.Errorf("invalid k3d kubeconfig: %w", err)
	}
	contexts, _ := config["contexts"].([]any)
	clusterName := ""
	for _, item := range contexts {
		entry, _ := item.(map[string]any)
		if entry["name"] == contextName {
			value, _ := entry["context"].(map[string]any)
			clusterName, _ = value["cluster"].(string)
		}
	}
	if clusterName == "" {
		return fmt.Errorf("k3d kubeconfig is missing its expected context")
	}
	clusters, _ := config["clusters"].([]any)
	found := false
	for _, item := range clusters {
		entry, _ := item.(map[string]any)
		if entry["name"] == clusterName {
			value, ok := entry["cluster"].(map[string]any)
			if !ok {
				return fmt.Errorf("invalid kubeconfig cluster")
			}
			value["server"] = "https://k3d-" + s.Cluster + "-serverlb:6443"
			value["tls-server-name"] = "k3d-" + s.Cluster + "-serverlb"
			found = true
		}
	}
	if !found {
		return fmt.Errorf("k3d kubeconfig is missing its expected cluster")
	}
	data, err = yaml.Marshal(config)
	if err != nil {
		return err
	}
	// The directory stays 0700; these two files are individually mounted into non-root containers.
	return exclusiveWrite(filepath.Join(s.directory, "container-kubeconfig"), data, 0644)
}

func (r *runner) waitForDevelopmentKubernetesNamespace(ctx context.Context, timeout time.Duration) (string, string, error) {
	var name string
	var namespaceID string
	err := poll(ctx, timeout, func(ctx context.Context) (bool, error) {
		data, err := r.output(ctx, "kubectl", "get", "namespaces", "--selector", "openclaw.dev/namespace", "-o", "json")
		if err != nil {
			return false, nil
		}
		var list struct {
			Items []struct {
				Metadata struct {
					Name        string            `json:"name"`
					Labels      map[string]string `json:"labels"`
					Annotations map[string]string `json:"annotations"`
				} `json:"metadata"`
			} `json:"items"`
		}
		if err := json.Unmarshal(data, &list); err != nil {
			return false, fmt.Errorf("invalid Kubernetes Namespace inventory: %w", err)
		}
		if len(list.Items) == 0 {
			return false, nil
		}
		if len(list.Items) != 1 {
			return false, fmt.Errorf("development requires exactly one bootstrap Namespace")
		}
		item := list.Items[0].Metadata
		identifier := item.Labels["openclaw.dev/namespace"]
		if item.Name == "" || identifier == "" || item.Annotations["openclaw.dev/namespace-id"] != identifier {
			return false, fmt.Errorf("bootstrap Namespace is missing OCC ownership evidence")
		}
		name, namespaceID = item.Name, identifier
		return true, nil
	})
	return name, namespaceID, err
}

var imageDigest = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)

// engineImageReference reports the name the container engine recorded for a
// local image.
//
// Docker can record a familiar Docker Hub name. Podman qualifies a local
// build tagged `name:tag` as `localhost/name:tag`. Both `k3d image import`
// and containerd match the recorded name, so later steps must use it.
func (r *runner) engineImageReference(ctx context.Context, image string) (string, error) {
	data, err := r.output(ctx, r.engine, "image", "inspect", "--format", "{{json .RepoTags}}", image)
	if err != nil {
		return "", err
	}
	var tags []string
	if err := json.Unmarshal(data, &tags); err != nil {
		return "", fmt.Errorf("invalid tag inventory for image %s: %w", image, err)
	}
	// Engines record the implicit tag even when the request omits it. A colon
	// in a registry port is not a tag; only inspect the final path component.
	requested := image
	last := image[strings.LastIndex(image, "/")+1:]
	if !strings.Contains(image, "@") && !strings.Contains(last, ":") {
		requested += ":latest"
	}
	// Prefer the requested spelling when the image has several tags.
	for _, tag := range tags {
		if tag == image {
			return tag, nil
		}
	}
	for _, tag := range tags {
		if tag == requested {
			return tag, nil
		}
	}
	first, _, hasSlash := strings.Cut(image, "/")
	qualified := hasSlash && (strings.ContainsAny(first, ".:") || first == "localhost")
	// Docker Hub spells one repository several ways: `postgres`,
	// `library/postgres`, and `docker.io/library/postgres` all name the same
	// image. Compare expanded names so any spelling finds the recorded one.
	requestedHub, requestedOnHub := dockerHubReference(requested)
	match := ""
	for _, tag := range tags {
		matched := false
		if requestedOnHub {
			recordedHub, recordedOnHub := dockerHubReference(tag)
			matched = recordedOnHub && requestedHub == recordedHub
		}
		if !matched && !qualified {
			registry, unqualified, found := strings.Cut(tag, "/")
			matched = found && (registry == "localhost" || strings.ContainsAny(registry, ".:")) &&
				(unqualified == image || unqualified == requested)
		}
		if !matched {
			continue
		}
		if match != "" && match != tag {
			return "", fmt.Errorf("container engine records ambiguous tags matching image %s", image)
		}
		match = tag
	}
	if match != "" {
		return match, nil
	}
	return "", fmt.Errorf("container engine records no tag matching image %s", image)
}

// dockerHubReference expands Docker Hub's familiar names without changing
// other registries, tags, or digests. The caller supplies any implicit tag.
func dockerHubReference(reference string) (string, bool) {
	if strings.Contains(reference, "@") {
		return "", false
	}
	first, rest, hasSlash := strings.Cut(reference, "/")
	if !hasSlash {
		return "docker.io/library/" + reference, true
	}
	switch first {
	case "docker.io", "index.docker.io":
		if !strings.Contains(rest, "/") {
			rest = "library/" + rest
		}
		return "docker.io/" + rest, true
	default:
		if first == "localhost" || strings.ContainsAny(first, ".:") || strings.ToLower(first) != first {
			return "", false
		}
		return "docker.io/" + reference, true
	}
}

// Both local control-plane profiles import images that have no pullable registry
// reference. Retain them until dev-down removes the node, including while no
// Agent uses them. Disk-pressure eviction remains independently configured.
func developmentImageGCArgs() []string {
	return []string{
		"--k3s-arg", "--kubelet-arg=image-gc-high-threshold=100@server:*",
		"--k3s-arg", "--kubelet-arg=image-gc-low-threshold=99@server:*",
	}
}

// runtimeFirstBuildNote matches scripts/dev-up's note for the Docker profile.
const runtimeFirstBuildNote = "Building the runtime image. With no build cache, this can take several minutes; later builds reuse the cache."

func (r *runner) importRuntime(ctx context.Context, s *developmentState) (string, error) {
	image := r.setting("OCC_KUBERNETES_RUNTIME_IMAGE", "openclaw-enterprise-runtime:kubernetes-quickstart")
	if r.env["OCC_KUBERNETES_RUNTIME_IMAGE"] != "" {
		r.progress("runtime-selected")
		if err := r.requireSelectedDevelopmentImage(ctx, "runtime", image); err != nil {
			return "", err
		}
	} else {
		r.progress("runtime-source")
		const sourcePath = "deploy/runtime/openclaw-source.json"
		data, err := os.ReadFile(filepath.Join(r.opts.Repository, sourcePath))
		if err != nil {
			return "", fmt.Errorf("read runtime source identity: %w", err)
		}
		var source struct {
			Commit              string `json:"commit"`
			SourceArchiveSHA256 string `json:"sourceArchiveSha256"`
			BuildTimestamp      string `json:"buildTimestamp"`
		}
		if err := json.Unmarshal(data, &source, json.RejectUnknownMembers(true)); err != nil {
			return "", fmt.Errorf("invalid %s: %w", sourcePath, err)
		}
		timestamp, err := time.Parse(time.RFC3339, source.BuildTimestamp)
		if !regexp.MustCompile(`^[a-f0-9]{40}$`).MatchString(source.Commit) ||
			!regexp.MustCompile(`^[a-f0-9]{64}$`).MatchString(source.SourceArchiveSHA256) ||
			err != nil || len(source.BuildTimestamp) != 20 || timestamp.Format(time.RFC3339) != source.BuildTimestamp {
			return "", fmt.Errorf("invalid %s: require a lowercase 40-character commit, 64-character archive SHA-256, and UTC build timestamp YYYY-MM-DDTHH:mm:ssZ", sourcePath)
		}
		args := []string{"build", "-f", "deploy/runtime/Dockerfile",
			"--build-arg", "OPENCLAW_COMMIT=" + source.Commit,
			"--build-arg", "OPENCLAW_SOURCE_SHA256=" + source.SourceArchiveSHA256,
			"--build-arg", "OPENCLAW_BUILD_TIMESTAMP=" + source.BuildTimestamp}
		args, err = r.appendBuildCAArgs(args)
		if err != nil {
			return "", err
		}
		args = append(args, "--tag", image, ".")
		// Startup keeps this tag, so its absence marks a first build on this
		// engine, which is likely to run with no build cache.
		r.progress("runtime-inspect")
		if _, err := r.output(ctx, r.engine, "image", "inspect", "--format", "{{.Id}}", image); err != nil {
			fmt.Fprintln(r.opts.Out, runtimeFirstBuildNote)
		}
		r.progress("runtime-build")
		if err := r.run(ctx, r.engine, args...); err != nil {
			return "", err
		}
	}
	r.progress("runtime-import")
	return r.importDevelopmentImage(ctx, s, image)
}

func (r *runner) appendBuildCAArgs(args []string) ([]string, error) {
	path := r.env["OCC_DEVELOPMENT_BUILD_CA_FILE"]
	if path == "" {
		return args, nil
	}
	if err := validateBuildCAFile(path); err != nil {
		return nil, fmt.Errorf("OCC_DEVELOPMENT_BUILD_CA_FILE: %w", err)
	}
	return append(args, "--secret", "id=build-ca,src="+path), nil
}

// The engine parses --secret as comma-separated fields. Allow distribution CA
// symlinks and spaces, but reject paths that could change the secret specification.
func validateBuildCAFile(path string) error {
	if !filepath.IsAbs(path) || strings.ContainsAny(path, ",\"\r\n") {
		return fmt.Errorf("use an absolute path without commas, quotes, or line breaks")
	}
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("expected a regular file")
	}
	bundle, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	if bytes.Contains(bundle, []byte("PRIVATE KEY-----")) || !x509.NewCertPool().AppendCertsFromPEM(bundle) {
		return fmt.Errorf("expected a public PEM certificate bundle without a private key")
	}
	return nil
}

func (r *runner) importDevelopmentImage(ctx context.Context, s *developmentState, image string) (result string, resultErr error) {
	if port, path, ok := r.imageRegistry.source(image); ok {
		return r.pullDevelopmentImage(ctx, s, image, port, path)
	}
	selected := image
	if strings.Contains(image, "@") {
		digest := sha256.Sum256([]byte(image))
		selected = fmt.Sprintf("openclaw-development/import-%x:%s", digest[:6], s.Cluster)
		if _, err := r.output(ctx, r.engine, "image", "inspect", selected); err == nil {
			return "", fmt.Errorf("development staging image already exists: %s", selected)
		}
		if err := r.run(ctx, r.engine, "tag", image, selected); err != nil {
			return "", err
		}
		defer func() {
			if _, err := r.output(context.WithoutCancel(ctx), r.engine, "image", "rm", selected); err != nil {
				cleanupErr := fmt.Errorf("remove development staging image %s: %w", selected, err)
				fmt.Fprintf(r.opts.Err, "Warning: could not remove development staging image %s; remove it with `%s image rm %s`: %v\n", selected, r.engine, selected, err)
				resultErr = joinStartupCleanup(resultErr, cleanupErr)
			}
		}()
	}
	// Use the name the engine actually recorded. Podman qualifies an
	// unqualified local build as `localhost/<name>`, and both k3d and
	// containerd match that recorded name exactly, so the requested name finds
	// nothing to import or verify.
	recorded, err := r.engineImageReference(ctx, selected)
	if err != nil {
		return "", err
	}
	selected = recorded
	// Export the selected platform explicitly for every image. Tag-based k3d
	// imports can report success without registering the built image in the node.
	platformData, err := r.output(ctx, r.engine, "image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", selected)
	if err != nil {
		return "", err
	}
	platform := string(platformData)
	if !strings.HasPrefix(platform, "linux/") {
		return "", fmt.Errorf("development image must contain a Linux platform: %s", image)
	}
	childStaged, err := r.stageDevelopmentPlatformChild(ctx, image, platform, selected)
	if err != nil {
		return "", err
	}
	// Images are imported concurrently, so each needs its own archive.
	archive := filepath.Join(s.directory, developmentImportArchive(selected))
	defer func() {
		if err := os.Remove(archive); err != nil && !os.IsNotExist(err) {
			resultErr = joinStartupCleanup(resultErr, fmt.Errorf("remove development image archive: %w", err))
		}
	}()
	// The staging tag names one complete image once it points at the platform
	// child, so the archive needs no platform selection. Without a resolved
	// child, keep the platform filter: it still works where the engine can
	// resolve it, and names the failure otherwise.
	saveArgs := []string{"image", "save"}
	if r.engine == "docker" && !childStaged {
		saveArgs = append(saveArgs, "--platform", platform)
	}
	saveArgs = append(saveArgs, "--output", archive, selected)
	if err := r.run(ctx, r.engine, saveArgs...); err != nil {
		return "", err
	}
	if err := r.importArchiveDirect(ctx, archive, s.Cluster); err != nil {
		return "", err
	}
	server := "k3d-" + s.Cluster + "-server-0"
	data, err := r.output(ctx, r.engine, "exec", server, "ctr", "-n", "k8s.io", "images", "list")
	if err != nil {
		return "", err
	}
	normalized := selected
	first, _, _ := strings.Cut(normalized, "/")
	if !strings.Contains(normalized, "/") {
		normalized = "docker.io/library/" + normalized
	} else if !strings.ContainsAny(first, ".:") && first != "localhost" {
		normalized = "docker.io/" + normalized
	}
	if !strings.Contains(normalized, "@") && !strings.Contains(normalized[strings.LastIndex(normalized, "/")+1:], ":") {
		normalized += ":latest"
	}
	imported, digest := "", ""
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 3 && (fields[0] == selected || fields[0] == normalized) {
			if imported != "" && digest != fields[2] {
				return "", fmt.Errorf("ambiguous imported image %s", selected)
			}
			imported, digest = fields[0], fields[2]
		}
	}
	if !imageDigest.MatchString(digest) {
		return "", fmt.Errorf("could not resolve imported image digest for %s", selected)
	}
	repository, _, _ := strings.Cut(normalized, "@")
	if prefix, suffix, found := strings.CutLast(repository, ":"); found && !strings.Contains(suffix, "/") {
		repository = prefix
	}
	reference := repository + "@" + digest
	if reference != imported {
		if err := r.run(ctx, r.engine, "exec", server, "ctr", "-n", "k8s.io", "images", "tag", imported, reference); err != nil {
			return "", err
		}
	}
	return reference, nil
}

// developmentImportArchive names the archive importDevelopmentImage saves an
// image to before importing it into the node.
func developmentImportArchive(image string) string {
	sum := sha256.Sum256([]byte(image))
	return fmt.Sprintf("development-import-%x.tar", sum[:6])
}

// The local profile trusts only Pod loopback; first-agent verifies model access
// with the separate loopback password. Routed installations supply Envoy source CIDRs.
// statusProxySource is the API server's Pod proxy source (developmentStatusProxySource).
func writeInstallation(s *developmentState, reference string, openShell *openShellDevelopmentAssets, openShellGatewayAddress string, codexSeccompProfile string, statusProxySource string) error {
	if statusProxySource == "" {
		return fmt.Errorf("the development Installation requires the API server Pod proxy source")
	}
	auth := map[string]any{"mode": "kubeconfig", "kubeconfigPath": "/run/openclaw-development/kubeconfig", "context": "k3d-" + s.Cluster}
	gatewayClientNamespace := "default"
	if s.DeploymentMode == "k3d" {
		auth = map[string]any{"mode": "inCluster"}
		gatewayClientNamespace = s.PlatformNamespace
	}
	resources := map[string]any{"requests": map[string]string{"cpu": "100m", "memory": "256Mi"}, "limits": map[string]string{"cpu": "2", "memory": "2Gi"}}
	// Memory matches the installation profiles (scripts/render-installation-profile.ts):
	// requests cover measured use between turns and limits cover measured peaks.
	// Gateways hold 2.3-2.4 GiB and peak at 2.8 GiB on their first turn; a dedicated
	// Codex Gateway with native admin chat was OOM-killed at 2Gi. A Codex Harness held about
	// 0.5 GiB; running lint, tsc and tests together it was OOM-killed at 2Gi and
	// reached a 4Gi limit.
	gatewayResources := map[string]any{"requests": map[string]string{"cpu": "100m", "memory": "2560Mi"}, "limits": map[string]string{"cpu": "2", "memory": "4Gi"}}
	harnessResources := map[string]any{"requests": map[string]string{"cpu": "100m", "memory": "768Mi"}, "limits": map[string]string{"cpu": "2", "memory": "6Gi"}}
	config := map[string]any{
		"sandboxNetworkPolicyCeiling": s.SandboxNetworkPolicyCeiling,
		"occ":                         map[string]string{"cluster": s.Cluster}, "backend": []any{},
		"drivers": map[string]any{
			"token_service": map[string]any{"id": "occ", "configuration": map[string]any{}},
			"configuration": map[string]any{"id": "config-kubernetes", "configuration": map[string]any{"authentication": auth}},
			"iam":           map[string]any{"id": "native-iam", "configuration": map[string]any{}},
			"secret":        map[string]any{"id": "secret-kubernetes", "configuration": map[string]any{"authentication": auth}},
			"plugin": []map[string]any{
				{"id": "codex-plugin", "configuration": map[string]any{"catalogSource": "openai-curated"}},
				{"id": "occ-plugin", "configuration": map[string]any{}},
			},
			"compute": map[string]any{"id": "compute-kubernetes", "configuration": map[string]any{
				"authentication": auth, "images": map[string]any{"gateway": reference, "agent": reference, "requireImmutableDigest": true},
				"resources":                   map[string]any{"gateway": gatewayResources, "agent": harnessResources, "namespace": map[string]any{"quota": map[string]string{"pods": "20"}, "containerDefaults": resources}},
				"network":                     map[string]any{"dns": map[string]any{"namespace": "kube-system", "podLabels": map[string]string{"k8s-app": "kube-dns"}}, "gatewayPort": 8080, "gatewayTrustedProxyCidrs": []string{"127.0.0.1/32"}, "pluginStatusProxySourceCidrs": []string{statusProxySource}, "gatewayClients": []any{map[string]any{"namespace": gatewayClientNamespace, "podLabels": map[string]string{"app.kubernetes.io/name": "occ-kubernetes-dev-client"}}}},
				"servicePrincipalCredentials": map[string]any{"mode": "projectedServiceAccountToken", "audience": "openclaw-enterprise", "expirationSeconds": 900},
				"runtime":                     map[string]any{"gatewayStorageClassName": "local-path", "transportSecretPrefix": "openclaw-agent-transport", "gatewayNodeSelector": map[string]string{"kubernetes.io/hostname": "k3d-" + s.Cluster + "-server-0"}},
			}},
		},
	}
	if len(s.SandboxNetworkPolicyCeiling) == 0 {
		delete(config, "sandboxNetworkPolicyCeiling")
	}
	if codexSeccompProfile != "" {
		compute := config["drivers"].(map[string]any)["compute"].(map[string]any)["configuration"].(map[string]any)
		compute["runtime"].(map[string]any)["codexSeccompProfile"] = codexSeccompProfile
	}
	if s.SandboxDriver == "none" {
		config["presets"] = map[string]any{"includeDefaults": true}
	}
	if s.SandboxDriver == "openshell" {
		if openShell == nil {
			return fmt.Errorf("OpenShell development assets are required")
		}
		if openShellGatewayAddress == "" {
			return fmt.Errorf("OpenShell Gateway address is required")
		}
		compute := config["drivers"].(map[string]any)["compute"].(map[string]any)["configuration"].(map[string]any)
		compute["servicePrincipalCredentials"] = map[string]any{"mode": "disabled"}
		gatewayNamespace := openShellGatewayNamespace
		if s.DeploymentMode == "k3d" {
			gatewayNamespace = s.PlatformNamespace
		}
		// The compute driver requires an in-cluster providerHarness route for
		// SandboxDriver harness endpoints: the gateway Service ClusterIP for the
		// owned profiles, or a selectorless bridge Service for an external gateway.
		harnessPort := 8080
		harnessLabels := map[string]string{
			"app.kubernetes.io/name":     "openshell",
			"app.kubernetes.io/instance": openShellGatewayService,
		}
		if s.openShellExternal != nil {
			harnessPort = s.openShellExternal.port
			harnessLabels = map[string]string{
				"app.kubernetes.io/name":     "openshell",
				"app.kubernetes.io/instance": "openshell-external-bridge",
			}
		}
		compute["network"].(map[string]any)["providerHarness"] = map[string]any{
			"namespace": gatewayNamespace,
			"podLabels": harnessLabels,
			"address":   openShellGatewayAddress,
			"port":      harnessPort,
		}
		config["drivers"].(map[string]any)["sandbox"] = openShellInstallationConfiguration(s, openShell.workspaceResources, harnessResources)
		config["drivers"].(map[string]any)["credential_proxy"] = map[string]string{
			"id": openShellSandboxID, "implementation": "openshell",
		}
		config["backend"] = []any{openShellBackendConfiguration(s)}
	}
	data, err := yaml.Marshal(config)
	if err != nil {
		return err
	}
	return exclusiveWrite(filepath.Join(s.directory, "installation.yaml"), data, 0644)
}

const openShellSandboxID = "sandbox-openshell-development"

// Match the kernel-resolved executable on both architectures of the pinned runtime.
// The container engine may run remotely, so the launcher's architecture is not authoritative.
func openShellCodexBinaries() []string {
	return []string{
		"/app/node_modules/openclaw/node_modules/.pnpm/@openai+codex@0.164.0-linux-x64/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin/codex",
		"/app/node_modules/openclaw/node_modules/.pnpm/@openai+codex@0.164.0-linux-arm64/node_modules/@openai/codex/vendor/aarch64-unknown-linux-musl/bin/codex",
	}
}

// openShellBackendConfiguration owns the OpenShell management connection.
func openShellBackendConfiguration(s *developmentState) map[string]any {
	// An operator's external gateway replaces the in-cluster one entirely, including
	// its authenticated Service connection, so it is selected before that branch.
	if s.openShellExternal != nil {
		// The optional CA bundle trusts the gateway's TLS for gRPC; the same mounted
		// bundle is exported through NODE_EXTRA_CA_CERTS so the client-credentials
		// token request to the issuer verifies too.
		configuration := map[string]any{
			"endpoint":         s.openShellExternal.endpoint,
			"auth":             openShellOidcAuthConfiguration(s.openShellExternal),
			"requestTimeoutMs": 30000,
		}
		if s.openShellExternal.caPath != "" {
			// The k3s chart mounts the CA Secret as its own directory; the Compose
			// control plane binds the file beside the client secret.
			caContainerPath := openShellExternalCAContainerPath
			if s.DeploymentMode == "k3d" {
				caContainerPath = openShellExternalCAKubernetesPath
			}
			configuration["rootCertificatePath"] = caContainerPath
		}
		return map[string]any{
			"id":            "openshell",
			"type":          "openshell",
			"configuration": configuration,
			"drivers":       map[string]string{"sandbox": openShellSandboxID},
		}
	}
	if s.authenticatedOpenShell() {
		drivers := map[string]string{"sandbox": openShellSandboxID}
		return map[string]any{
			"id": "openshell", "type": "openshell",
			"configuration": map[string]any{
				"endpoint":            fmt.Sprintf("https://%s.%s.svc.cluster.local:8080", openShellGatewayService, s.PlatformNamespace),
				"rootCertificatePath": "/etc/openclaw/openshell/ca.crt", "requestTimeoutMs": 30000,
				"auth": map[string]string{"mode": "mtls", "certificatePath": "/etc/openclaw/openshell/tls.crt", "privateKeyPath": "/etc/openclaw/openshell/tls.key"},
			},
			"drivers": drivers,
		}
	}
	endpoint := fmt.Sprintf("http://k3d-%s-server-0:%d", s.Cluster, openShellNodePort)
	if s.DeploymentMode == "k3d" {
		endpoint = fmt.Sprintf("http://%s.%s.svc.cluster.local:8080", openShellGatewayService, s.PlatformNamespace)
	}
	return map[string]any{
		"id":   "openshell",
		"type": "openshell",
		// The development gateway is unauthenticated plain HTTP; the profile's NetworkPolicies
		// admit only the OCE API, worker, and OpenShell supervisors.
		"configuration": map[string]any{
			"endpoint":          endpoint,
			"insecureTransport": "network-policy",
			"requestTimeoutMs":  30000,
		},
		"drivers": map[string]string{"sandbox": openShellSandboxID},
	}
}

func openShellOidcAuthConfiguration(external *externalOpenShell) map[string]any {
	return map[string]any{
		"mode":             "oidcClientCredentials",
		"tokenUrl":         external.oidcTokenURL,
		"clientId":         external.oidcClientID,
		"clientSecretPath": openShellClientSecretContainerPath,
		// Keycloak and similar issuers reject client_secret_post for confidential
		// clients; basic is the interoperable default for the client-credentials grant.
		"tokenAuth": "client_secret_basic",
	}
}

func openShellInstallationConfiguration(s *developmentState, workspaceResources []any, harnessResources map[string]any) map[string]any {
	return map[string]any{
		"id": openShellSandboxID,
		"configuration": map[string]any{
			"integrationMode": "legacy",
			"gateway": map[string]any{
				"operatorNamespaceLabels": map[string]string{
					openShellOperatorNamespaceLabel: openShellOperatorNamespaceValue,
				},
				"operatorWorkspaceResources": workspaceResources,
				"networkPolicyResources":     openShellSandboxCallbackPolicies(s),
			},
			"kubernetes": map[string]any{
				"userNamespaces": false,
				// Provider-owned Harness Pods need the same budget as Compute-owned
				// Harnesses; otherwise the namespace's smaller default applies.
				"agentResources":   harnessResources,
				"serviceAccount":   map[string]string{"mode": "gatewayConfigured"},
				"sandboxDataMount": map[string]any{"subPath": "workspace", "mountPath": "/sandbox/enterprise", "readOnly": false},
			},
			"policy": map[string]any{
				"process": map[string]string{"runAsUser": "1000", "runAsGroup": "1000"},
				"networkPolicies": append([]any{
					// Model egress comes from the credential source's OpenShell profile, which
					// terminates TLS so the proxy can inject the key; an uninspected rule would conflict.
					map[string]any{"name": "source-control", "endpoints": []any{map[string]any{"host": "github.com", "ports": []int{443}, "tls": "skip"}}, "binaries": []any{map[string]string{"path": "/usr/bin/git"}}},
				}, s.SandboxNetworkPolicies...),
			},
			"sandboxNamePrefix": "os",
		},
	}
}

// openShellSandboxCallbackPolicies renders the supervisor callback NetworkPolicy:
// supervisor Pods may call back to the selected gateway - the in-cluster gateway's
// Pods for the owned profiles, or the external gateway's translated exact
// addresses when an operator selected one.
func openShellSandboxCallbackPolicies(s *developmentState) []any {
	callback := map[string]any{
		"apiVersion": "networking.k8s.io/v1", "kind": "NetworkPolicy",
		"metadata": map[string]string{"name": "allow-openshell-sandbox-callback"},
		"spec": map[string]any{
			"podSelector": map[string]any{"matchLabels": map[string]string{
				openShellManagedByLabel:    openShellManagedByValue,
				openShellBoundaryRoleLabel: openShellSupervisorRole,
			}},
			"policyTypes": []string{"Egress"},
		},
	}
	spec := callback["spec"].(map[string]any)
	if s.openShellExternal != nil {
		targets := make([]any, 0, len(s.openShellExternal.addresses))
		for _, cidr := range s.openShellExternal.addresses {
			targets = append(targets, map[string]any{"ipBlock": map[string]any{"cidr": cidr}})
		}
		spec["egress"] = []any{map[string]any{"to": targets, "ports": []any{map[string]any{"protocol": "TCP", "port": s.openShellExternal.port}}}}
		// The compute driver's harness egress policy uses a pod-selector peer from the
		// providerHarness labels, but the external bridge Service is selectorless and has
		// no pods, so that peer matches nothing and the workspace's default-deny blocks
		// the agent gateway's harness connection. Admit the gateway pods' egress to the
		// external gateway's translated endpoint addresses directly: most CNIs (including
		// k3d's kube-router) evaluate NetworkPolicy after the Service ClusterIP is
		// DNAT'd to the Endpoints, so the ipBlock must carry the endpoint addresses,
		// not the bridge's ClusterIP.
		harness := map[string]any{
			"apiVersion": "networking.k8s.io/v1", "kind": "NetworkPolicy",
			"metadata": map[string]string{"name": "allow-openshell-harness-egress"},
			"spec": map[string]any{
				"podSelector": map[string]any{"matchLabels": map[string]string{
					"openclaw.dev/workload-role": "gateway",
				}},
				"policyTypes": []string{"Egress"},
				"egress":      []any{map[string]any{"to": targets, "ports": []any{map[string]any{"protocol": "TCP", "port": s.openShellExternal.port}}}},
			},
		}
		return []any{callback, harness}
	}
	gatewayNamespace := openShellGatewayNamespace
	if s.DeploymentMode == "k3d" {
		gatewayNamespace = s.PlatformNamespace
	}
	gatewayLabels := map[string]string{
		"app.kubernetes.io/name":     "openshell",
		"app.kubernetes.io/instance": openShellGatewayService,
	}
	spec["egress"] = []any{map[string]any{"to": []any{map[string]any{
		"namespaceSelector": map[string]any{"matchLabels": map[string]string{"kubernetes.io/metadata.name": gatewayNamespace}},
		"podSelector":       map[string]any{"matchLabels": gatewayLabels},
	}}, "ports": []any{map[string]any{"protocol": "TCP", "port": 8080}}}}
	return []any{callback}
}

// prepareDevelopmentCodexSandbox verifies workspace-write confinement unless the
// caller explicitly selects full-access development verification.
func (r *runner) prepareDevelopmentCodexSandbox(ctx context.Context, state *developmentState, runtimeImage string, timeoutSeconds int) (string, error) {
	if r.env["OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE"] == "danger-full-access" {
		fmt.Fprintln(r.opts.Out, "Workspace-write sandbox proof is not applicable and was not performed: danger-full-access was explicitly selected.")
		return "", nil
	}
	fmt.Fprintln(r.opts.Out, "Verifying the dedicated Codex sandbox on the owned k3d node...")
	command := r.command(ctx, "node", "scripts/prepare-development-codex-seccomp.ts", state.directory, runtimeImage, strconv.Itoa(timeoutSeconds))
	command.Stderr = r.opts.Err
	output, err := command.Output()
	if err != nil {
		return "", fmt.Errorf("dedicated Codex sandbox preparation failed: %w", err)
	}
	var result struct {
		Mode        string `json:"mode"`
		ProfileName string `json:"profileName"`
	}
	if err := json.Unmarshal(output, &result, json.RejectUnknownMembers(true)); err != nil {
		return "", fmt.Errorf("invalid dedicated Codex sandbox preparation result: %w", err)
	}
	if !validDevelopmentCodexSeccompResult(result.Mode, result.ProfileName) {
		return "", fmt.Errorf("invalid dedicated Codex sandbox preparation result")
	}
	return result.ProfileName, nil
}
