package occdev

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	openShellGatewayService        = "openshell-gateway"
	openShellGatewayNamespace      = "openshell-system"
	openShellWorkspaceStorageClass = "occ-openshell-workspace"
	openShellManagedByLabel        = "openshell.ai/managed-by"
	openShellManagedByValue        = "openshell"
	openShellBoundaryRoleLabel     = "openshell.ai/boundary-role"
	openShellSupervisorRole        = "supervisor"
	openShellNodePort              = 30051
	openShellK3sImage              = "docker.io/rancher/k3s:v1.36.4-k3s1@sha256:edad48e12bf81c3a09ac1c05c0c0ffaaa22145980b989d6fae84543a76b83657"
	openShellGatewayImage          = "quay.io/ai-openshell/gateway:" + openShellVersion + "@sha256:c171c95261db6e0d9e245057f21b70896ac9c435d2bc383415914ee72fab3a8c"
	openShellSandboxImage          = "quay.io/ai-openshell/sandbox:" + openShellVersion + "@sha256:df6123b3de3b546e669165facec25e66fd949da08ba458effb90e48746f20362"
	openShellSupervisorImage       = "quay.io/ai-openshell/supervisor:" + openShellVersion + "@sha256:3750e2cb0dfda4b7985cec1e3975520174483b42561517a6971d838c1f47916f"
	// Keep in step with OPENSHELL_HARNESS_POD_LABEL_ALLOWLIST in the OpenShell Sandbox Driver;
	// TestKubernetesOnlyOpenShellGatewayInstallsImportedImagesBehindAClusterIP compares them.
	openShellAllowedPodLabelsValue = `--set-json=gatewayConfig.openshell\.drivers\.kubernetes.allowed_pod_labels=["openclaw.dev/*","app.kubernetes.io/name","app.kubernetes.io/managed-by"]`
	// OCC is one Gateway caller for every Namespace and a redeploy holds about three durable
	// admissions for 24 hours, so OpenShell's default of 1000 is reached in ordinary use. Keep in
	// step with docs/snippets/openshell-quickstart/kubernetes/openshell-values.jq. OpenShell 0.1.8
	// rejects this key.
	openShellMutationAdmissionLimitValue = `--set=gatewayConfig.openshell\.gateway.mutation_admission_limit_per_caller=5000`
)

type openShellDevelopmentAssets struct {
	gatewayChart    string
	gatewayImage    string
	sandboxImage    string
	supervisorImage string
}

type openShellImageSelection struct {
	gateway, sandbox, supervisor, revision string
}

// Accept named images (optionally tagged), never bare IDs or mutable tags.
var openShellImageName = regexp.MustCompile(`^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::[0-9]{1,5})?/)?[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?$`)

func (r *runner) selectOpenShellImages(sandboxDriver string) (openShellImageSelection, error) {
	images := openShellImageSelection{gateway: openShellGatewayImage, sandbox: openShellSandboxImage, supervisor: openShellSupervisorImage}
	selectors := []struct {
		key    string
		target *string
	}{
		{"OCC_DEVELOPMENT_OPENSHELL_GATEWAY_IMAGE", &images.gateway},
		{"OCC_DEVELOPMENT_OPENSHELL_SANDBOX_IMAGE", &images.sandbox},
		{"OCC_DEVELOPMENT_OPENSHELL_SUPERVISOR_IMAGE", &images.supervisor},
		{"OCC_DEVELOPMENT_OPENSHELL_SOURCE_REVISION", &images.revision},
	}
	selected := false
	complete := true
	for _, selector := range selectors {
		value, supplied := r.env[selector.key]
		selected = selected || supplied
		complete = complete && value != ""
		if supplied {
			*selector.target = value
		}
	}
	if !selected {
		return images, nil
	}
	if sandboxDriver != "openshell" {
		return images, fmt.Errorf("OpenShell candidate images require OCC_DEVELOPMENT_SANDBOX_DRIVER=openshell")
	}
	if !complete {
		return images, fmt.Errorf("OpenShell candidate selection requires all three OCC_DEVELOPMENT_OPENSHELL_{GATEWAY,SANDBOX,SUPERVISOR}_IMAGE values and OCC_DEVELOPMENT_OPENSHELL_SOURCE_REVISION")
	}
	if len(images.revision) != 40 || strings.Trim(images.revision, "0123456789abcdef") != "" {
		return images, fmt.Errorf("OCC_DEVELOPMENT_OPENSHELL_SOURCE_REVISION must be a full 40-character lowercase Git commit")
	}
	for _, source := range []string{images.gateway, images.sandbox, images.supervisor} {
		name, digest, found := strings.Cut(source, "@")
		if !found || len(name) > 255 || !openShellImageName.MatchString(name) || !imageDigest.MatchString(digest) {
			return images, fmt.Errorf("OpenShell candidate images must use named immutable sha256 digest references")
		}
	}
	return images, nil
}

func (r *runner) validateOpenShellImageRevisions(ctx context.Context, images openShellImageSelection) error {
	if images.revision == "" {
		return nil
	}
	// Labels establish consistency with the selected OpenShell source, not build provenance.
	for _, source := range []string{images.gateway, images.sandbox, images.supervisor} {
		label, err := r.output(ctx, r.engine, "image", "inspect", "--format", `{{ index .Config.Labels "org.opencontainers.image.revision" }}`, source)
		if err != nil {
			return fmt.Errorf("OpenShell candidate image must exist locally and expose its source revision: %s", source)
		}
		if string(label) != images.revision {
			return fmt.Errorf("OpenShell candidate image revision does not match selected source %s: %s", images.revision, source)
		}
	}
	return nil
}

func (r *runner) prepareOpenShell(ctx context.Context, state *developmentState, timeout time.Duration) (_ *openShellDevelopmentAssets, resultErr error) {
	started := time.Now()
	operationStarted := started
	stage := "openshell-image-selection"
	var manifestOutcome manifestFailure
	advance := func(next string) {
		stage, operationStarted = next, time.Now()
	}
	defer func() {
		// A failed operation can reflect sibling cancellation, not the primary cause.
		// Never include its error, arguments or output in the timing record.
		if resultErr == nil {
			stage, operationStarted = "openshell-prepare", started
		}
		outcome := ""
		if stage == "openshell-agent-sandbox-manifest" && resultErr != nil && manifestOutcome != "" {
			outcome = "\n[occ-dev-outcome] stage=openshell-agent-sandbox-manifest outcome=" + string(manifestOutcome)
		}
		fmt.Fprintf(r.opts.Out, "\n[occ-dev-timing] stage=%s elapsed_ms=%d failed=%t%s\n", stage, time.Since(operationStarted).Milliseconds(), resultErr != nil, outcome)
	}()
	images, err := r.selectOpenShellImages(state.SandboxDriver)
	if err != nil {
		return nil, err
	}
	advance("openshell-image-validation")
	if err := r.validateOpenShellImageRevisions(ctx, images); err != nil {
		return nil, err
	}
	advance("openshell-assets-directory")
	root := filepath.Join(state.directory, "openshell")
	if err := os.Mkdir(root, 0700); err != nil {
		return nil, err
	}
	advance("openshell-charts")
	gatewayChart, err := r.openShellChart(ctx, root)
	if err != nil {
		return nil, err
	}
	advance("openshell-agent-sandbox-manifest")
	manifest, failure, err := r.agentSandboxManifest(ctx, root)
	manifestOutcome = failure
	if err != nil {
		return nil, err
	}
	advance("openshell-agent-sandbox-image")
	manifest, err = r.preloadAgentSandboxController(ctx, state, root, manifest)
	if err != nil {
		return nil, err
	}
	advance("openshell-agent-sandbox-apply")
	if err := r.run(ctx, "kubectl", "apply", "-f", manifest); err != nil {
		return nil, err
	}
	advance("openshell-agent-sandbox-rollout")
	if err := r.run(ctx, "kubectl", "rollout", "status", "deployment/"+agentSandboxName, "--namespace", agentSandboxNamespace, "--timeout", timeout.String()); err != nil {
		r.captureAgentSandboxRollout(context.Background(), state)
		return nil, err
	}
	assets := &openShellDevelopmentAssets{gatewayChart: gatewayChart}
	for _, selected := range []struct {
		component string
		source    string
		target    *string
	}{
		{"gateway", images.gateway, &assets.gatewayImage},
		{"sandbox", images.sandbox, &assets.sandboxImage},
		{"supervisor", images.supervisor, &assets.supervisorImage},
	} {
		advance("openshell-" + selected.component + "-import")
		// An external gateway brings its own deployment and image. The supervisor and
		// static sandbox launcher still run in this cluster — the gateway's driver
		// creates their Pods here — so only the gateway component is skipped.
		if state.openShellExternal != nil && selected.component == "gateway" {
			continue
		}
		imported, err := r.importOpenShellImage(ctx, state, root, selected.component, selected.source, images.revision != "", nil)
		if err != nil {
			return nil, err
		}
		*selected.target = imported
	}
	return assets, nil
}

func (r *runner) importOpenShellImage(ctx context.Context, state *developmentState, root, component, source string, localOnly bool, selected *nativeImageSelection) (result string, resultErr error) {
	acquisition := source
	platform := ""
	id := ""
	childStaged := false
	if selected != nil {
		var err error
		acquisition, id, err = r.selectNativeImage(ctx, source, selected, localOnly)
		if err != nil {
			return "", err
		}
		platform = selected.platform
	} else {
		if _, err := r.output(ctx, r.engine, "image", "inspect", source); err != nil {
			if localOnly {
				return "", fmt.Errorf("OpenShell candidate image must still exist locally at import: %s", source)
			}
			if err := r.run(ctx, r.engine, "pull", source); err != nil {
				return "", err
			}
		}
		data, err := r.output(ctx, r.engine, "image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", source)
		if err != nil {
			return "", err
		}
		platform = string(data)
		if !strings.HasPrefix(platform, "linux/") {
			return "", fmt.Errorf("OpenShell %s image must contain a Linux platform", component)
		}
		acquisition, err = r.resolveDevelopmentPlatformChild(ctx, source, platform)
		if err != nil {
			return "", err
		}
		childStaged = acquisition != source
		held, err := r.inspectLocalImage(ctx, acquisition, "")
		if err != nil {
			return "", err
		}
		if held == nil {
			return "", fmt.Errorf("OpenShell image disappeared before staging")
		}
		id = held.ID
	}
	stagingTag := "openclaw-development/openshell-" + component + ":" + state.Cluster
	// Intent precedes tag mutation, including commands whose outcome is unknown.
	defer r.finishOpenShellImage(ctx, state, &resultErr)
	if err := r.stageOpenShellImage(ctx, state, acquisition, stagingTag, id); err != nil {
		return "", err
	}
	recorded, err := r.engineImageReference(ctx, stagingTag)
	if err != nil {
		return "", err
	}
	archive := filepath.Join(root, component+"-image.tar")
	defer func() {
		if err := os.Remove(archive); err != nil && !os.IsNotExist(err) {
			resultErr = errors.Join(resultErr, fmt.Errorf("remove OpenShell %s image archive: %w", component, err))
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
	saveArgs = append(saveArgs, "--output", archive, recorded)
	if err := r.run(ctx, r.engine, saveArgs...); err != nil {
		return "", err
	}
	if err := r.importArchiveDirect(ctx, archive, state.Cluster); err != nil {
		return "", err
	}

	candidates := map[string]struct{}{
		recorded:                  {},
		stagingTag:                {},
		"docker.io/" + stagingTag: {},
	}
	server := "k3d-" + state.Cluster + "-server-0"
	data, err := r.output(ctx, r.engine, "exec", server, "ctr", "-n", "k8s.io", "images", "list")
	if err != nil {
		return "", err
	}
	imported := ""
	digest := ""
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		if _, selected := candidates[fields[0]]; !selected {
			continue
		}
		if imported != "" && digest != fields[2] {
			return "", fmt.Errorf("ambiguous imported OpenShell %s image", component)
		}
		imported, digest = fields[0], fields[2]
	}
	if imported == "" || !imageDigest.MatchString(digest) {
		return "", fmt.Errorf("could not resolve imported OpenShell %s image digest", component)
	}
	untagged, _, hasTag := strings.CutLast(imported, ":")
	if !hasTag {
		return "", fmt.Errorf("imported OpenShell %s image is missing its staging tag", component)
	}
	runtimeReference := untagged + "@" + digest
	if err := r.run(ctx, r.engine, "exec", server, "ctr", "-n", "k8s.io", "images", "tag", imported, runtimeReference); err != nil {
		return "", fmt.Errorf("register imported OpenShell %s image digest: %w", component, err)
	}
	if selected != nil {
		if err := r.verifyNativeImportedImage(ctx, server, runtimeReference, selected.configDigest); err != nil {
			return "", err
		}
	}
	fmt.Fprintf(r.opts.Out, "OpenShell %s image: source=%s containerd=%s\n", component, source, runtimeReference)
	return runtimeReference, nil
}

// Use a separate provisioner so workspace volumes keep the sticky bit without
// changing the default StorageClass. K3s restores its stock config on restart.
func (r *runner) installOpenShellWorkspaceStorage(ctx context.Context, state *developmentState, timeout time.Duration) error {
	const namespace = "kube-system"
	const provisioner = "openclaw.dev/workspace-local-path"
	const account = "local-path-provisioner-service-account"
	name := openShellWorkspaceStorageClass
	image, err := r.output(ctx, "kubectl", "-n", namespace, "get", "deployment/local-path-provisioner", "-o", `jsonpath={.spec.template.spec.containers[?(@.name=="local-path-provisioner")].image}`)
	if err != nil {
		return err
	}
	helper, err := r.output(ctx, "kubectl", "-n", namespace, "get", "configmap/local-path-config", "-o", `jsonpath={.data.helperPod\.yaml}`)
	if err != nil {
		return err
	}
	if len(image) == 0 || len(helper) == 0 {
		return fmt.Errorf("the pinned k3s local-path provisioner image and helper Pod are required")
	}
	labels := map[string]string{"app": name}
	items := []any{
		map[string]any{
			"apiVersion": "v1", "kind": "ConfigMap", "metadata": kubernetesMetadata(name, namespace, labels),
			"data": map[string]string{
				"config.json":    `{"nodePathMap":[{"node":"DEFAULT_PATH_FOR_NON_LISTED_NODES","paths":["/var/lib/rancher/k3s/occ-openshell-workspace"]}]}`,
				"helperPod.yaml": string(helper),
				"setup":          "#!/bin/sh\nset -eu\nmkdir -p -m 1770 \"${VOL_DIR}\"\nchmod 700 \"${VOL_DIR}/..\"\n",
				"teardown":       "#!/bin/sh\nset -eu\nrm -rf \"${VOL_DIR}\"\n",
			},
		},
		map[string]any{
			"apiVersion": "apps/v1", "kind": "Deployment", "metadata": kubernetesMetadata(name, namespace, labels),
			"spec": map[string]any{
				"replicas": 1,
				"strategy": map[string]string{"type": "Recreate"},
				"selector": map[string]any{"matchLabels": labels},
				"template": map[string]any{
					"metadata": map[string]any{"labels": labels},
					"spec": map[string]any{
						"serviceAccountName": account,
						"containers": []any{map[string]any{
							"name": "provisioner", "image": string(image),
							"command":        []string{"local-path-provisioner", "start", "--namespace", namespace, "--service-account-name", account, "--provisioner-name", provisioner, "--configmap-name", name},
							"readinessProbe": map[string]any{"httpGet": map[string]any{"path": "/ready", "port": 8080}},
						}},
					},
				},
			},
		},
		map[string]any{
			"apiVersion": "storage.k8s.io/v1", "kind": "StorageClass",
			"metadata":    map[string]any{"name": name, "annotations": map[string]string{"defaultVolumeType": "local"}},
			"provisioner": provisioner, "reclaimPolicy": "Delete", "volumeBindingMode": "WaitForFirstConsumer",
		},
	}
	if err := r.writeAndApply(ctx, state, "openshell-workspace-storage", map[string]any{"apiVersion": "v1", "kind": "List", "items": items}); err != nil {
		return err
	}
	return r.run(ctx, "kubectl", "-n", namespace, "rollout", "status", "deployment/"+name, "--timeout", timeout.String())
}

// Kubernetes-only installations always authenticate the Gateway.
// Compose keeps its existing profile.
func (state *developmentState) authenticatedOpenShell() bool {
	return state.DeploymentMode == "k3d" && state.SandboxDriver == "openshell"
}

func (r *runner) installOpenShellGateway(ctx context.Context, state *developmentState, assets *openShellDevelopmentAssets, namespace string, timeout time.Duration) error {
	if _, err := r.output(ctx, "kubectl", "get", "namespace", namespace); err != nil {
		if err := r.run(ctx, "kubectl", "create", "namespace", namespace); err != nil {
			return err
		}
	}
	if !state.authenticatedOpenShell() {
		if err := r.ensureOpenShellJWTSecret(ctx, state, namespace); err != nil {
			return err
		}
	}
	var gatewayValues string
	if state.authenticatedOpenShell() {
		var err error
		gatewayValues, err = r.writeOpenShellGatewayValues(state)
		if err != nil {
			return err
		}
	}
	if err := r.installOpenShellWorkspaceStorage(ctx, state, timeout); err != nil {
		return fmt.Errorf("prepare managed OpenShell workspace storage: %w", err)
	}
	args := []string{"upgrade", "--install", openShellGatewayService, assets.gatewayChart, "--namespace", namespace, "--kubeconfig", filepath.Join(state.directory, "kubeconfig"), "--kube-context", "k3d-" + state.Cluster, "--timeout", timeout.String()}
	args = append(args, "--wait")
	args = append(args, openShellGatewayValues(state, assets, gatewayValues)...)
	if err := r.run(ctx, "helm", args...); err != nil {
		return err
	}
	if state.DeploymentMode != "k3d" {
		data, err := r.output(ctx, "kubectl", "get", "service", openShellGatewayService, "--namespace", namespace, "-o", "jsonpath={.spec.ports[0].nodePort}")
		if err != nil {
			return err
		}
		if string(data) != fmt.Sprint(openShellNodePort) {
			return fmt.Errorf("OpenShell gateway did not retain its development NodePort")
		}
	}
	return nil
}

func openShellGatewayValues(state *developmentState, assets *openShellDevelopmentAssets, gatewayValues string) []string {
	values := []string{
		"--set-string=fullnameOverride=" + openShellGatewayService,
		"--set-string=serviceAccount.name=" + openShellGatewayService,
		"--set-string=sandboxServiceAccount.name=openshell-sandbox",
		"--set=workspaceResources.enabled=false",
		"--set=server.drivers.kubernetes.allowDriverConfig=false",
		// The gateway rejects every Sandbox template label it does not allow.
		// Harness Pods carry OCE selector labels for NetworkPolicies and Services.
		openShellAllowedPodLabelsValue,
		openShellMutationAdmissionLimitValue,
		// OCC and the Agent Gateway reach Harness HTTP and WebSocket services through the Gateway listener.
		`--set=gatewayConfig.openshell\.gateway.enable_gateway_service_routing=true`,
		"--set=server.drivers.kubernetes.resourceAdmission.enabled=false",
		"--set-string=server.drivers.kubernetes.workspaceMode=managed",
		"--set-string=server.workspaceStorageClass=" + openShellWorkspaceStorageClass,
		"--set-string=server.sandboxJwt.gatewayId=" + openShellGatewayService,
		`--set-json=server.extraEnv=[{"name":"OPENSHELL_ENABLE_SANDBOX_UPDATES","value":"true"}]`,
		"--set=podSecurityContext.seccompProfile.type=RuntimeDefault",
		"--set=gateway.image.pullPolicy=Never",
		"--set=sandboxRuntime.image.pullPolicy=Never",
		"--set=supervisor.image.pullPolicy=Never",
	}
	if gatewayValues != "" {
		values = append(values, "-f", gatewayValues)
	} else {
		values = append(values, "--set=pkiInitJob.enabled=false", "--set=server.disableTls=true", "--set=server.auth.allowUnauthenticatedUsers=true")
	}
	if state.DeploymentMode == "k3d" {
		values = append(values, "--set=service.type=ClusterIP")
	} else {
		values = append(values, "--set=service.type=NodePort", fmt.Sprintf("--set=service.nodePort=%d", openShellNodePort))
	}
	for _, selected := range []struct{ prefix, image string }{
		{"gateway.image", assets.gatewayImage},
		{"sandboxRuntime.image", assets.sandboxImage},
		{"supervisor.image", assets.supervisorImage},
	} {
		values = append(values, openShellImageValues(selected.prefix, selected.image)...)
	}
	return values
}

// A supervisor can reach its OpenShell management service and the private Envoy
// node route. Compose uses a dedicated Gateway for its owned k3d cluster, while
// the Kubernetes-only launcher provisions access for the initial tenant only.
// gatewayID is the gateway's Kubernetes driver identity, which names and labels
// its managed workspace namespaces; localGatewayPods is false for an external
// gateway, whose management Pods do not run in this cluster.
func developmentManagedSupervisorPolicies(openShellNamespace, routingNamespace, tenant, gatewayID string, localGatewayPods bool, composeCIDRs []string) []any {
	namespaceLabels := map[string]string{
		"openshell.ai/gateway-id": gatewayID,
		openShellManagedByLabel:   openShellManagedByValue,
	}
	selector := map[string]any{"matchLabels": namespaceLabels}
	if tenant == "" {
		selector["matchExpressions"] = []any{map[string]string{"key": "openshell.ai/sandbox-workspace", "operator": "Exists"}}
	} else {
		namespaceLabels["kubernetes.io/metadata.name"] = "openshell-" + gatewayID + "-" + tenant
		namespaceLabels["openshell.ai/sandbox-workspace"] = tenant
	}
	supervisor := map[string]any{
		"namespaceSelector": selector,
		"podSelector": map[string]any{"matchLabels": map[string]string{
			openShellManagedByLabel:    openShellManagedByValue,
			openShellBoundaryRoleLabel: openShellSupervisorRole,
		}},
	}
	managementPeers := []any{supervisor}
	if len(composeCIDRs) != 0 {
		// Compose reaches the NodePort from its engine network; Agent Gateways use the relay.
		for _, cidr := range composeCIDRs {
			managementPeers = append(managementPeers, map[string]any{"ipBlock": map[string]string{"cidr": cidr}})
		}
		managementPeers = append(managementPeers, map[string]any{
			"namespaceSelector": map[string]any{"matchExpressions": []any{map[string]string{"key": "openclaw.dev/gateway-namespace", "operator": "Exists"}}},
			"podSelector": map[string]any{"matchLabels": map[string]string{
				"app.kubernetes.io/managed-by": "openclaw-enterprise", "openclaw.dev/workload-role": "gateway",
			}},
		})
	}
	policy := func(namespace string, labels map[string]string, port int, peers []any) map[string]any {
		return map[string]any{
			"apiVersion": "networking.k8s.io/v1", "kind": "NetworkPolicy",
			"metadata": kubernetesMetadata("occ-development-managed-openshell-supervisor", namespace, map[string]string{"app.kubernetes.io/managed-by": "openclaw-development"}),
			"spec": map[string]any{
				"podSelector": map[string]any{"matchLabels": labels},
				"policyTypes": []string{"Ingress"},
				"ingress":     []any{map[string]any{"from": peers, "ports": []any{map[string]any{"protocol": "TCP", "port": port}}}},
			},
		}
	}
	policies := []any{
		policy(developmentEnvoyNamespace, map[string]string{
			"app.kubernetes.io/component": "proxy", "app.kubernetes.io/managed-by": "envoy-gateway", "app.kubernetes.io/name": "envoy",
			"gateway.envoyproxy.io/owning-gateway-namespace": routingNamespace,
			"gateway.envoyproxy.io/owning-gateway-name":      developmentGatewayName,
		}, 10443, []any{supervisor}),
	}
	// An external gateway has no management Pods in this cluster, so its local
	// management-service policy would select nothing.
	if localGatewayPods {
		policies = append(policies, policy(openShellNamespace, map[string]string{"app.kubernetes.io/name": "openshell", "app.kubernetes.io/instance": openShellGatewayService}, 8080, managementPeers))
	}
	return policies
}

func (r *runner) openShellGatewayAddress(ctx context.Context, namespace string) (string, error) {
	data, err := r.output(
		ctx,
		"kubectl",
		"get",
		"service",
		openShellGatewayService,
		"--namespace",
		namespace,
		"-o",
		"jsonpath={.spec.clusterIP}",
	)
	if err != nil {
		return "", fmt.Errorf("resolve OpenShell Gateway address: %w", err)
	}
	address := string(data)
	if net.ParseIP(address) == nil {
		return "", fmt.Errorf("OpenShell Gateway returned an invalid ClusterIP")
	}
	return address, nil
}

func openShellImageValues(prefix, image string) []string {
	withoutDigest, digest, hasDigest := strings.Cut(image, "@")
	registry, repository, hasRegistry := strings.Cut(withoutDigest, "/")
	if !hasRegistry {
		registry = ""
		repository = withoutDigest
	}
	if untagged, _, hasTag := strings.CutLast(repository, ":"); hasTag {
		repository = untagged
	}
	values := []string{
		"--set-string=" + prefix + ".registry=" + registry,
		"--set-string=" + prefix + ".repository=" + repository,
	}
	if hasDigest {
		values = append(values, "--set-string="+prefix+".digest="+digest)
	}
	return values
}

func (r *runner) ensureOpenShellJWTSecret(ctx context.Context, state *developmentState, namespace string) error {
	root := filepath.Join(state.directory, "openshell", "jwt")
	if err := os.Mkdir(root, 0700); err != nil {
		return err
	}
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	privateData, err := x509.MarshalPKCS8PrivateKey(private)
	if err != nil {
		return err
	}
	publicData, err := x509.MarshalPKIXPublicKey(public)
	if err != nil {
		return err
	}
	kidBytes := make([]byte, 16)
	if _, err := rand.Read(kidBytes); err != nil {
		return err
	}
	files := []struct {
		name string
		data []byte
	}{
		{"signing.pem", pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: privateData})},
		{"public.pem", pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: publicData})},
		{"kid", []byte("openshell-" + hex.EncodeToString(kidBytes) + "\n")},
	}
	args := []string{"create", "secret", "generic", openShellGatewayService + "-jwt-keys", "--namespace", namespace}
	for _, file := range files {
		path := filepath.Join(root, file.name)
		if err := exclusiveWrite(path, file.data, 0600); err != nil {
			return err
		}
		args = append(args, "--from-file="+file.name+"="+path)
	}
	return r.run(ctx, "kubectl", args...)
}
