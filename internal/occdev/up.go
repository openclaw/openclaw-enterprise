package occdev

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/json/v2"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/openclaw/openclaw-enterprise/internal/occclient"
	"go.yaml.in/yaml/v3"
)

// Up provisions the disposable Kubernetes development stack.
func Up(ctx context.Context, opts Options) (result error) {
	if err := checkKubernetesPlatform(); err != nil {
		return err
	}
	r := newRunner(opts)
	for _, key := range []string{"OCC_AUTH_COOKIE_DOMAIN", "OCC_DEVELOPMENT_AUTH_COOKIE_DOMAIN"} {
		if _, present := r.env[key]; present {
			return fmt.Errorf("%s is no longer supported; browser session cookies derive their domain from the Console and Agent hosts", key)
		}
	}
	profile := resolveProfile(r.env)
	if err := profile.CheckSandboxDriver(); err != nil {
		return err
	}
	if err := profile.CheckControlPlane(); err != nil {
		return err
	}
	sandboxDriver, controlPlane := profile.SandboxDriver, profile.ControlPlane
	verificationMode := r.setting("OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE", "workspace-write")
	if verificationMode != "workspace-write" && verificationMode != "danger-full-access" {
		return fmt.Errorf("invalid OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE")
	}
	if verificationMode == "danger-full-access" && sandboxDriver != "none" {
		return fmt.Errorf("container-only Codex verification requires Sandbox Driver none")
	}
	if err := r.protectedEgressSelection(); err != nil {
		return err
	}
	if _, err := r.selectedDevelopmentDatabase(controlPlane); err != nil {
		return err
	}
	if err := r.checkChannelEgressProfile(profile); err != nil {
		return err
	}
	networkPolicies, err := r.loadSandboxNetworkPolicies(ctx, sandboxDriver)
	if err != nil {
		return err
	}
	ceiling, err := r.loadSandboxNetworkPolicyCeiling(ctx, sandboxDriver)
	if err != nil {
		return err
	}
	if _, err := developmentSignIn(r.env); err != nil {
		return err
	}
	if controlPlane == "kubernetes" {
		return upK3d(ctx, opts, sandboxDriver, networkPolicies, ceiling)
	}
	openShellImages, err := r.selectOpenShellImages(sandboxDriver)
	if err != nil {
		return err
	}
	timeout, err := positiveSetting(r, "OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS", 300, 86400)
	if err != nil {
		return err
	}
	port, err := positiveSetting(r, "OCC_DEVELOPMENT_KUBERNETES_API_PORT", 6443, 65535)
	if err != nil {
		return err
	}
	// A shell value wins over env files, so refuse its collision before any tool runs. Without
	// one, .env or --env-file can still move the port: the configuration check below decides.
	if r.env["OPENCLAW_DEV_PORT"] != "" {
		apiPort, err := positiveSetting(r, "OPENCLAW_DEV_PORT", 3000, 65535)
		if err != nil {
			return err
		}
		if err := checkAPIKubernetesPorts(apiPort, port); err != nil {
			return err
		}
	}
	threshold, err := positiveSetting(r, "OCC_DEVELOPMENT_KUBERNETES_DISK_THRESHOLD_PERCENT", 5, 20)
	if err != nil {
		return err
	}
	directory, err := stateDirectory(r.env["OCC_DEVELOPMENT_STATE_DIRECTORY"], opts.Repository, false)
	if err != nil {
		return err
	}
	state := &developmentState{Repository: opts.Repository, Version: 3, ComputeDriver: "kubernetes", SandboxDriver: sandboxDriver, ComposeProject: r.setting("OCC_DEVELOPMENT_COMPOSE_PROJECT", "openclaw-enterprise-development-kubernetes"), Cluster: r.setting("OCC_DEVELOPMENT_KUBERNETES_CLUSTER", "occ-dev-"+strings.ToLower(rand.Text()[:10])), directory: directory, KeyPath: opts.KeyOutput, KeyOwned: opts.KeyOutput == ""}
	state.SandboxNetworkPolicies = networkPolicies
	state.SandboxNetworkPolicyCeiling = ceiling
	var external *externalOpenShell
	if sandboxDriver == "openshell" {
		var err error
		external, err = selectExternalOpenShell(r.env, state.ProtectedEgress)
		if err != nil {
			return err
		}
		// This Compose control plane has no bridge Service for an operator's
		// gateway: the compute driver's provider Harness route would need one in
		// the owned cluster, and the Compose containers reach the gateway through
		// Docker networking this launcher does not fence. Only the Kubernetes-only
		// control plane installs the bridge and its NetworkPolicies, so refuse the
		// combination before any database, cluster, or image work starts.
		if external != nil {
			return fmt.Errorf("an external OpenShell gateway requires the Kubernetes-only control plane: unset OCC_DEVELOPMENT_CONTROL_PLANE or clear the OCC_DEVELOPMENT_OPENSHELL_* selection")
		}
		state.openShellExternal = external
	}
	if external == nil {
		browserPort, err := positiveSetting(r, "OCC_DEVELOPMENT_BROWSER_PORT", 8443, 65535)
		if err != nil {
			return err
		}
		if browserPort == port {
			return fmt.Errorf("browser and Kubernetes API ports must differ")
		}
		consoleHost, agentDomain, _ := developmentBrowserHosts(state.Cluster)
		state.BrowserPort = browserPort
		state.BrowserOrigin = developmentBrowserOrigin(consoleHost, browserPort)
		state.NativeAdminDomain = agentDomain
		r.env["OCC_DEVELOPMENT_BROWSER_PORT"] = strconv.Itoa(browserPort)
		r.env["OCC_DEVELOPMENT_BROWSER_ORIGIN"] = state.BrowserOrigin
		r.env["OCC_DEVELOPMENT_AGENT_NATIVE_ADMIN_DOMAIN"] = agentDomain
		r.env["OCC_AGENT_NATIVE_ADMIN_ENABLED"] = strconv.FormatBool(sandboxDriver == "openshell")
		r.env["OCC_DEVELOPMENT_BROWSER_TLS_CERT"] = filepath.Join(directory, "browser-tls.crt")
		r.env["OCC_DEVELOPMENT_BROWSER_TLS_KEY"] = filepath.Join(directory, "browser-tls.key")
	} else if r.env["OCC_DEVELOPMENT_BROWSER_PORT"] != "" {
		// The native-admin browser domain routes through the profile's in-cluster
		// gateway relay; an external gateway has none, so fail closed here instead
		// of silently ignoring the selection.
		return fmt.Errorf("OCC_DEVELOPMENT_BROWSER_PORT requires the profile's in-cluster OpenShell gateway; unset it to use an external gateway")
	}

	if err := validateClusterName(state.Cluster); err != nil {
		return err
	}
	if !projectName.MatchString(state.ComposeProject) {
		return fmt.Errorf("invalid OCC_DEVELOPMENT_COMPOSE_PROJECT %q: the name must match %s", state.ComposeProject, projectName)
	}
	if state.KeyOwned {
		state.KeyPath = filepath.Join(directory, "initial-admin-service-key.json")
	} else if err := validateKeyOutput(state.KeyPath); err != nil {
		return err
	}
	if err := validateComposeArgs(opts.ComposeArgs, opts.Repository); err != nil {
		return err
	}
	required := []string{"k3d", "kubectl"}
	if sandboxDriver != "none" {
		required = append(required, "helm")
	}
	for _, name := range required {
		if _, err := exec.LookPath(name); err != nil {
			return fmt.Errorf("%s is required on PATH", name)
		}
	}
	engine := r.setting("OCC_DEVELOPMENT_CONTAINER_ENGINE", "auto")
	r.podmanProgress = engine == "podman"
	defer func() {
		if result != nil {
			r.progress("clear")
		}
	}()
	r.progress("engine-selection")
	if err := r.selectEngine(ctx, engine); err != nil {
		return err
	}
	r.podmanProgress = r.engine == "podman"
	r.progress("setup")
	if err := r.pinEndpoint(ctx); err != nil {
		return err
	}
	if err := r.validateOpenShellImageRevisions(ctx, openShellImages); err != nil {
		return err
	}
	if err := r.selectComposeDevelopmentImageRegistry(ctx); err != nil {
		return err
	}
	if err := r.checkLegacyNATTable(ctx); err != nil {
		return err
	}
	state.ContainerEngine = r.engine
	state.DockerHost = r.env["DOCKER_HOST"]
	if err := r.ensureAbsent(ctx, state); err != nil {
		return err
	}
	// Compose interpolation needs paths before the exclusive state-directory claim;
	// materialize credentials only after that ownership boundary is established.
	r.env["OCC_BOOTSTRAP_ADMIN_PASSWORD_INPUT_FILE"] = filepath.Join(directory, "mount-admin-password")
	r.env["OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE"] = filepath.Join(directory, "mount-admin-service-key")
	r.env["KUBECONFIG"] = filepath.Join(directory, "kubeconfig")
	r.env["OCC_DEVELOPMENT_INSTALLATION_CONFIG"] = filepath.Join(directory, "installation.yaml")
	r.env["OCC_DEVELOPMENT_KUBECONFIG"] = filepath.Join(directory, "container-kubeconfig")
	r.env["OCC_DEVELOPMENT_NETWORK_NAME"] = state.ComposeProject + "_development"
	// The Compose control plane always mounts a client-secret file beside the
	// kubeconfig; it is empty unless an external OpenShell gateway is selected.
	// The path must be set before the Compose configuration is configuration below; the
	// file itself is written once the state directory exists.
	secret := []byte("")
	var caBundle []byte
	if state.openShellExternal != nil {
		if secret, err = os.ReadFile(state.openShellExternal.clientSecretPath); err != nil {
			return fmt.Errorf("read the OpenShell OIDC client secret: %w", err)
		}
		if state.openShellExternal.caPath != "" {
			if caBundle, err = os.ReadFile(state.openShellExternal.caPath); err != nil {
				return fmt.Errorf("read the OpenShell external CA bundle: %w", err)
			}
		}
	}
	r.env["OCC_DEVELOPMENT_OPENSHELL_CLIENT_SECRET"] = filepath.Join(directory, "openshell-client-secret")
	configuration, err := r.resolveCompose(ctx, state)
	if err != nil {
		return err
	}
	password, ok := configuration["x-openclaw-bootstrap-password"].(string)
	if !ok {
		return fmt.Errorf("Compose must resolve x-openclaw-bootstrap-password for setup")
	}
	r.env["OPENCLAW_DEV_PASSWORD"] = password
	delete(configuration, "x-openclaw-bootstrap-password")
	if err := setKubernetesBridgeGateway(configuration); err != nil {
		return err
	}
	if sandboxDriver == "openshell" {
		if state.openShellExternal == nil {
			if err := addComposeGatewayRouting(configuration, state); err != nil {
				return err
			}
			if err := validateComposeNativeAdmin(configuration, state); err != nil {
				return err
			}
		} else if err := addComposeExternalOpenShell(configuration, state); err != nil {
			return err
		}
	}
	if err := r.validateResourceOwnership(ctx, configuration, state); err != nil {
		return err
	}
	data, err := json.Marshal(configuration)
	if err != nil {
		return err
	}
	analysis, err := AnalyzeCompose(data, "kubernetes")
	if err != nil {
		return err
	}
	if len(analysis) == 0 {
		return fmt.Errorf("Compose analysis returned no API URL")
	}
	apiURL := analysis[0]
	parsedAPI, err := url.Parse(apiURL)
	if err != nil {
		return fmt.Errorf("invalid analyzed API URL: %w", err)
	}
	// Compose files, .env and --env-file can move the published API port; this one binds.
	configurationAPIPort, err := strconv.Atoi(parsedAPI.Port())
	if err != nil {
		return fmt.Errorf("invalid analyzed API URL port: %q", parsedAPI.Port())
	}
	if err := checkAPIKubernetesPorts(configurationAPIPort, port); err != nil {
		return err
	}
	if state.BrowserPort != 0 && parsedAPI.Port() == strconv.Itoa(state.BrowserPort) {
		return fmt.Errorf("browser and controller API ports must differ")
	}
	hostPorts := []developmentHostPort{{configurationAPIPort, "OPENCLAW_DEV_PORT"}, {port, "OCC_DEVELOPMENT_KUBERNETES_API_PORT"}}
	if state.BrowserPort != 0 {
		hostPorts = append(hostPorts, developmentHostPort{state.BrowserPort, "OCC_DEVELOPMENT_BROWSER_PORT"})
	}
	if err := r.checkDevelopmentHostPorts(ctx, developmentStack{composeProject: state.ComposeProject, cluster: state.Cluster}, hostPorts); err != nil {
		return err
	}
	// The exclusive directory claim is the ownership boundary, including concurrent starts.
	if err := os.Mkdir(directory, 0700); err != nil {
		return err
	}
	lock, err := lockState(directory)
	if err != nil {
		return err
	}
	// The controller and worker containers run as a non-root user, so the mounted
	// secret is readable like the kubeconfig and installation beside it; the state
	// directory itself is private to this developer.
	if err := exclusiveWrite(filepath.Join(directory, "openshell-client-secret"), secret, 0644); err != nil {
		return err
	}
	if caBundle != nil {
		if err := exclusiveWrite(filepath.Join(directory, "openshell-ca.crt"), caBundle, 0644); err != nil {
			return err
		}
	}
	started, clusterAttempted, clusterCreationFailed, keyWritten := false, false, false, false
	defer func() {
		defer lock.Close()
		if result == nil {
			return
		}
		if started && os.Getenv("OCC_DEVELOPMENT_KEEP_ON_FAILURE") != "" {
			// Inspection override: keep the failed stack, the state directory, and
			// any copied service key for diagnosis; occ dev down with the same
			// state directory performs the cleanup.
			fmt.Fprintf(r.opts.Out, "OCC_DEVELOPMENT_KEEP_ON_FAILURE is set; kept the failed stack and %s for inspection. Run occ dev down with the same state directory to clean up.\n", directory)
			return
		}
		if r.composeUnsettled.Load() {
			result = errors.Join(result, fmt.Errorf("Compose provider termination is unconfirmed; preserving %s without rollback", directory))
			return
		}
		r.progress("rollback")
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		var cleanupErr error
		if started {
			cleanupErr = r.cleanup(cleanupCtx, state, clusterAttempted)
		}
		if clusterCreationFailed {
			cleanupErr = errors.Join(cleanupErr, fmt.Errorf("cluster creation failed; verify and retry recorded cleanup"))
		}
		if clusterAttempted && cleanupErr == nil {
			cleanupErr = r.verifyK3dImageVolumeAbsent(cleanupCtx, state)
		}
		if cleanupErr == nil {
			cleanupErr = os.RemoveAll(directory)
		}
		if keyWritten && !state.KeyOwned {
			if err := os.Remove(state.KeyPath); err != nil && !os.IsNotExist(err) {
				cleanupErr = errors.Join(cleanupErr, fmt.Errorf("remove copied service key: %w", err))
			}
		}
		if cleanupErr != nil {
			result = errors.Join(result, fmt.Errorf("rollback incomplete; preserving %s for occ dev down; clean up with %s: %w", directory, kubernetesDownCommand(directory, sandboxDriver, opts.Repository), cleanupErr))
		}
	}()
	if err := exclusiveWrite(filepath.Join(directory, ".openclaw-development"), []byte(stateMarker), 0600); err != nil {
		return err
	}
	stateData, err := json.Marshal(state)
	if err != nil {
		return err
	}
	if err := exclusiveWrite(filepath.Join(directory, "state.json"), stateData, 0600); err != nil {
		return err
	}
	if err := r.prepareBootstrapCredentials(state); err != nil {
		return err
	}
	if err := prepareComposeBootstrapSQL(configuration, state); err != nil {
		return err
	}
	snapshot, err := yaml.Marshal(escapeInterpolation(configuration))
	if err != nil {
		return err
	}
	if err := exclusiveWrite(filepath.Join(directory, "compose.yaml"), snapshot, 0600); err != nil {
		return err
	}
	if _, err := r.composeOutput(ctx, state, "config", "--quiet"); err != nil {
		return fmt.Errorf("container engine cannot consume the resolved Compose configuration: %w", err)
	}
	var reference, codexSeccompProfile, routingPodCIDR string
	var openShellAssets *openShellDevelopmentAssets
	var routing *composeDevelopmentRouting
	defer func() {
		if result != nil {
			r.progress("clear")
		}
		if err := r.detachDevelopmentImageRegistry(ctx); err != nil {
			result = errors.Join(result, err)
		}
	}()
	startDatabase := func(ctx context.Context, r *runner) error {
		r.progress("database")
		if err := r.prepareBootstrapMounts(ctx, state); err != nil {
			return err
		}
		fmt.Fprintln(r.opts.Out, "Starting the Compose database, migration, and bootstrap services...")
		if err := r.compose(ctx, state, "build", "postgres", "migrate", "bootstrap"); err != nil {
			return err
		}
		if err := r.compose(ctx, state, "up", "--no-build", "-d", "postgres", "migrate", "bootstrap"); err != nil {
			return err
		}
		for _, service := range []string{"migrate", "bootstrap"} {
			if err := r.waitCompleted(ctx, state, service, time.Duration(timeout)*time.Second); err != nil {
				return err
			}
		}
		return nil
	}
	prepareCluster := func(ctx context.Context, r *runner) error {
		var err error
		fmt.Fprintf(r.opts.Out, "Creating k3d cluster %s...\n", state.Cluster)
		clusterAttempted = true
		clusterImage := r.setting("OCC_DEVELOPMENT_K3S_IMAGE", defaultK3sChannel)
		clusterArgs := []string{"cluster", "create", state.Cluster, "--timeout", (time.Duration(timeout) * time.Second).String(), "--env", "IPTABLES_MODE=legacy@server:0"}
		resolverArgs, err := r.prepareDevelopmentResolver(state)
		if err != nil {
			return err
		}
		clusterArgs = append(clusterArgs, resolverArgs...)
		if sandboxDriver == "openshell" {
			clusterImage = openShellK3sImage
		}
		clusterArgs = append(clusterArgs,
			"--image", clusterImage,
			"--servers", "1", "--agents", "0",
			"--network", state.ComposeProject+"_development",
			"--api-port", fmt.Sprintf("127.0.0.1:%d", port),
			"--k3s-arg", "--tls-san=k3d-"+state.Cluster+"-serverlb@server:*",
			"--k3s-arg", fmt.Sprintf("--kubelet-arg=eviction-hard=memory.available<100Mi,nodefs.available<%d%%,nodefs.inodesFree<5%%,imagefs.available<%d%%,imagefs.inodesFree<5%%@server:*", threshold, threshold),
			"--kubeconfig-update-default=false", "--kubeconfig-switch-context=false",
		)
		clusterArgs = append(clusterArgs, developmentImageGCArgs()...)
		r.progress("cluster-create")
		if err := r.createK3dCluster(ctx, clusterArgs...); err != nil {
			r.progress("clear")
			// A create that k3d fully rolled back leaves nothing to clean up.
			clusterCreationFailed = !r.k3dRolledBackCleanly(ctx, err, state.Cluster)
			return err
		}
		r.progress("node-dns")
		if err := r.checkDevelopmentNodeDNS(ctx, state); err != nil {
			return err
		}
		r.progress("kubeconfig")
		if err := r.writeKubeconfigs(ctx, state); err != nil {
			return err
		}
		r.progress("secrets-namespace")
		// OCC TokenService needs its Kubernetes private store before the Compose API starts.
		if err := r.ensureKubernetesNamespace(ctx, "oce-installation-secrets"); err != nil {
			return err
		}
		r.progress("clear")
		if err := r.attachDevelopmentImageRegistry(ctx, state); err != nil {
			return errors.Join(err, r.detachDevelopmentImageRegistry(ctx))
		}
		prepareRuntime := func(ctx context.Context, r *runner) error {
			var err error
			reference, err = r.importRuntime(ctx, state)
			if err != nil {
				return err
			}
			r.progress("clear")
			if err := r.detachDevelopmentImageRegistry(ctx); err != nil {
				return err
			}
			if sandboxDriver == "openshell" {
				r.progress("openshell-assets")
				// Import the large runtime first so image garbage collection cannot evict
				// idle OpenShell images before their workloads are installed.
				fmt.Fprintln(r.opts.Out, "Preparing pinned OpenShell development assets...")
				openShellAssets, err = r.prepareOpenShell(ctx, state, time.Duration(timeout)*time.Second)
				if err != nil {
					return err
				}
			}
			if sandboxDriver == "openshell" && state.openShellExternal == nil {
				r.progress("openshell-gateway")
				fmt.Fprintf(r.opts.Out, "Installing the deployment OpenShell gateway in Namespace %s...\n", openShellGatewayNamespace)
				if err := r.installOpenShellGateway(ctx, state, openShellAssets, openShellGatewayNamespace, time.Duration(timeout)*time.Second); err != nil {
					return err
				}
			}
			r.progress("clear")
			if sandboxDriver == "none" {
				codexSeccompProfile, err = r.prepareDevelopmentCodexSandbox(ctx, state, reference, timeout)
				if err != nil {
					return err
				}
			}
			return nil
		}
		prepareRouting := func(ctx context.Context, r *runner) error {
			if sandboxDriver != "openshell" {
				return nil
			}
			fmt.Fprintln(r.opts.Out, "Installing pinned private routing controllers...")
			var err error
			routingPodCIDR, err = r.installDevelopmentRoutingControllers(ctx, state, time.Duration(timeout)*time.Second)
			return err
		}
		// Controllers need only the cluster. Their rollouts can wait while selected
		// images import and OpenShell starts; database-dependent routing waits below.
		if sandboxDriver == "openshell" && r.engine == "docker" && r.env["OCC_KUBERNETES_RUNTIME_IMAGE"] != "" {
			return r.concurrently(ctx, prepareRuntime, prepareRouting)
		}
		if err := prepareRuntime(ctx, r); err != nil {
			return err
		}
		if err := prepareRouting(ctx, r); err != nil {
			return err
		}
		return nil
	}
	started = true
	if r.engine == "docker" && r.env["OCC_KUBERNETES_RUNTIME_IMAGE"] != "" {
		// Compose creates its owned network before k3d joins it. A selected runtime
		// is validated/imported, never built, so it can overlap the controller build
		// and database bootstrap. Join both branches before starting the controller;
		// concurrently drains canceled commands before rollback touches resources.
		if err := r.compose(ctx, state, "up", "--no-start", "postgres"); err != nil {
			return err
		}
		if err := r.concurrently(ctx, startDatabase, prepareCluster); err != nil {
			return err
		}
	} else {
		// Keep cold controller/runtime builds serial and retain Podman's provider path.
		if err := startDatabase(ctx, r); err != nil {
			return err
		}
		if err := prepareCluster(ctx, r); err != nil {
			return err
		}
	}
	// Routing resolves the running PostgreSQL container's address, so wait for
	// database/bootstrap as well as the cluster before configuring its allowlist.
	if sandboxDriver == "openshell" {
		fmt.Fprintln(r.opts.Out, "Installing pinned private routing for the Compose control plane...")
		routing, err = r.prepareComposeDevelopmentRouting(ctx, state, reference, routingPodCIDR, time.Duration(timeout)*time.Second)
		if err != nil {
			return err
		}
	}
	statusProxySource, err := r.developmentStatusProxySource(ctx, state)
	if err != nil {
		return err
	}
	openShellGatewayAddress := ""
	if sandboxDriver == "openshell" && state.openShellExternal == nil {
		openShellGatewayAddress, err = r.openShellGatewayAddress(ctx, openShellGatewayNamespace)
		if err != nil {
			return err
		}
	}
	if err := r.setDefaultOpenShellModelCeiling(ctx, state); err != nil {
		return err
	}
	if err := writeInstallation(state, reference, openShellAssets, openShellGatewayAddress, codexSeccompProfile, statusProxySource); err != nil {
		return err
	}
	if routing != nil {
		if err := configureDevelopmentRouting(state, routing.trustedProxyCIDRs, routing); err != nil {
			return err
		}
	}
	{
		consoleHost, agentDomain, _ := developmentBrowserHosts(state.Cluster)
		if err := writeDevelopmentTLS(state.directory, "browser", "OCC development browser CA", []string{consoleHost, "*." + agentDomain}); err != nil {
			return err
		}
	}
	fmt.Fprintln(r.opts.Out, "Starting the Compose controller and Kubernetes worker...")
	if routing != nil || state.BrowserPort != 0 {
		if err := r.prepareComposePrivateFiles(ctx, state, routing != nil); err != nil {
			return err
		}
	}
	services := []string{"controller", "worker-kubernetes"}
	if state.BrowserPort != 0 {
		services = append(services, "browser-proxy")
	}
	if routing == nil && state.BrowserPort == 0 {
		if err := r.compose(ctx, state, append([]string{"build"}, services...)...); err != nil {
			return err
		}
	}
	if err := r.compose(ctx, state, append([]string{"up", "--no-build", "-d"}, services...)...); err != nil {
		return err
	}
	if routing != nil {
		if err := r.finalizeComposeDevelopmentRouting(ctx, state, routing, time.Duration(timeout)*time.Second); err != nil {
			return err
		}
	}
	if err := r.waitReady(ctx, state, apiURL, time.Duration(timeout)*time.Second); err != nil {
		return err
	}
	if state.BrowserPort != 0 {
		if err := waitBrowserReady(ctx, state, time.Duration(timeout)*time.Second); err != nil {
			return err
		}
	}
	installation, client, err := r.copyAndVerifyKey(ctx, state, apiURL)
	if err != nil {
		return err
	}
	keyWritten = true
	if sandboxDriver == "openshell" {
		_, namespaceID, err := r.waitForDevelopmentKubernetesNamespace(ctx, time.Duration(timeout)*time.Second)
		if err != nil {
			return err
		}
		if err := waitForDevelopmentNamespace(ctx, client, namespaceID, time.Duration(timeout)*time.Second); err != nil {
			return err
		}
	}
	if state.BrowserPort != 0 {
		fmt.Fprintf(r.opts.Out, "Browser console: %s/console/\nBrowser CA certificate: %s\n", state.BrowserOrigin, filepath.Join(directory, "browser-ca.crt"))
	}
	fmt.Fprintf(r.opts.Out, "OpenClaw Enterprise development stack is ready.\nContainer engine: %s\nControl plane: Compose\nCompute Driver: Kubernetes\nSandbox Driver: %s\nAPI URL: %s\nInstallation ID: %s\nService key file: %s\nKubeconfig: %s\nKubernetes context: k3d-%s\n\nCleanup:\n  %s\n", r.engine, sandboxDriver, apiURL, installation, state.KeyPath, filepath.Join(directory, "kubeconfig"), state.Cluster, kubernetesDownCommand(directory, sandboxDriver, opts.Repository))
	return nil
}
func shellQuote(value string) string { return "'" + strings.ReplaceAll(value, "'", "'\"'\"'") + "'" }

// checkAPIKubernetesPorts refuses a controller API port equal to the host port
// k3d publishes for the Kubernetes API; the second publish would fail late.
func checkAPIKubernetesPorts(apiPort, kubernetesPort int) error {
	if apiPort == kubernetesPort {
		return fmt.Errorf("development API and Kubernetes API ports must differ")
	}
	return nil
}

func positiveSetting(r *runner, key string, fallback, max int) (int, error) {
	n, err := strconv.Atoi(r.setting(key, strconv.Itoa(fallback)))
	if err != nil || n < 1 || n > max {
		return 0, fmt.Errorf("%s must be between 1 and %d", key, max)
	}
	return n, nil
}
func validateComposeArgs(args []string, repository string) error {
	for i := 0; i < len(args); i++ {
		flag, value, inline := strings.Cut(args[i], "=")
		switch flag {
		case "-f", "--file", "--env-file", "--project-directory":
		default:
			return fmt.Errorf("unsupported Kubernetes Compose option: %s", flag)
		}
		if !inline {
			i++
			if i == len(args) {
				return fmt.Errorf("%s requires a path", flag)
			}
			value = args[i]
		}
		if value == "" || value == "-" {
			return fmt.Errorf("%s requires a file path", flag)
		}
		if flag == "--project-directory" {
			if !filepath.IsAbs(value) {
				value = filepath.Join(repository, value)
			}
			if filepath.Clean(value) != filepath.Clean(repository) {
				return fmt.Errorf("Compose project directory must be the repository")
			}
		}
	}
	return nil
}
func (r *runner) validateResourceOwnership(ctx context.Context, configuration any, s *developmentState) error {
	config, ok := configuration.(map[string]any)
	if !ok {
		return fmt.Errorf("invalid Compose configuration")
	}
	for _, kind := range []string{"volume", "network"} {
		resources, _ := config[kind+"s"].(map[string]any)
		for key, item := range resources {
			resource, _ := item.(map[string]any)
			if external, exists := resource["external"]; exists && external != false {
				return fmt.Errorf("Kubernetes development cannot use external %ss", kind)
			}
			name, _ := resource["name"].(string)
			if name == "" {
				name = s.ComposeProject + "_" + key
			}
			if name != s.ComposeProject+"_"+key {
				return fmt.Errorf("Compose %s %s must use project-owned name %s_%s", kind, key, s.ComposeProject, key)
			}
			if _, err := r.output(ctx, r.engine, kind, "inspect", name); err == nil {
				return fmt.Errorf("Compose resource already exists: %s", name)
			}
		}
	}
	services, _ := config["services"].(map[string]any)
	for name, item := range services {
		service, _ := item.(map[string]any)
		if _, exists := service["container_name"]; exists {
			return fmt.Errorf("service %s must use a Compose-owned container name", name)
		}
	}
	return nil
}

func escapeInterpolation(value any) any {
	switch v := value.(type) {
	case string:
		return strings.ReplaceAll(v, "$", "$$")
	case []any:
		for i, item := range v {
			v[i] = escapeInterpolation(item)
		}
	case map[string]any:
		for key, item := range v {
			v[key] = escapeInterpolation(item)
		}
	}
	return value
}
func (r *runner) ensureAbsent(ctx context.Context, s *developmentState) error {
	exists, err := r.clusterExists(ctx, s.Cluster)
	if err != nil {
		return err
	}
	if exists {
		return fmt.Errorf("k3d cluster already exists: %s", s.Cluster)
	}
	for _, prefix := range []string{"com.docker.compose", "io.podman.compose"} {
		for _, args := range [][]string{{"ps", "--all", "--quiet"}, {"volume", "ls", "--quiet"}, {"network", "ls", "--quiet"}} {
			data, err := r.output(ctx, r.engine, append(args, "--filter", "label="+prefix+".project="+s.ComposeProject)...)
			if err != nil {
				return err
			}
			if len(data) > 0 {
				return fmt.Errorf("Compose project already has resources: %s", s.ComposeProject)
			}
		}
	}
	// Unlabelled resources with the names Compose would adopt also belong to someone else.
	for _, resource := range []struct{ kind, name string }{{"volume", "occ_postgres_data"}, {"volume", "occ_configuration_data"}, {"network", "development"}} {
		if _, err := r.output(ctx, r.engine, resource.kind, "inspect", s.ComposeProject+"_"+resource.name); err == nil {
			return fmt.Errorf("Compose resource already exists: %s_%s", s.ComposeProject, resource.name)
		}
	}
	return nil
}
func (r *runner) waitCompleted(ctx context.Context, s *developmentState, service string, timeout time.Duration) error {
	return poll(ctx, timeout, func(ctx context.Context) (bool, error) {
		id, err := r.composeServiceID(ctx, s, service)
		if err != nil {
			return false, err
		}
		if len(id) == 0 {
			return false, nil
		}
		if strings.ContainsAny(string(id), "\n\r") {
			return false, fmt.Errorf("multiple containers found for %s", service)
		}
		status, err := r.output(ctx, r.engine, "inspect", "--format", "{{.State.Status}}", string(id))
		if err != nil {
			return false, err
		}
		if string(status) != "exited" && string(status) != "dead" {
			return false, nil
		}
		code, err := r.output(ctx, r.engine, "inspect", "--format", "{{.State.ExitCode}}", string(id))
		if err != nil {
			return false, err
		}
		if string(status) == "exited" && string(code) == "0" {
			return true, nil
		}
		return false, fmt.Errorf("%s exited with %s", service, code)
	})
}
func poll(ctx context.Context, timeout time.Duration, check func(context.Context) (bool, error)) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	for {
		ready, err := check(ctx)
		if err != nil {
			return err
		}
		if ready {
			return nil
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("development readiness: %w", ctx.Err())
		case <-time.After(time.Second):
		}
	}
}
func (r *runner) waitReady(ctx context.Context, s *developmentState, url string, timeout time.Duration) error {
	client := &http.Client{Timeout: 3 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return poll(ctx, timeout, func(ctx context.Context) (bool, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url+"/api/auth/session", nil)
		if err != nil {
			return false, err
		}
		resp, err := client.Do(req)
		if err != nil {
			return false, nil
		}
		resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return false, nil
		}
		_, err = r.composeOutput(ctx, s, "exec", "-T", "worker-kubernetes", "node", "scripts/production-healthcheck.ts", "worker", "ready")
		if err != nil && r.composeUnsettled.Load() {
			return false, err
		}
		return err == nil, nil
	})
}

func waitBrowserReady(ctx context.Context, state *developmentState, timeout time.Duration) error {
	caData, err := os.ReadFile(filepath.Join(state.directory, "browser-ca.crt"))
	if err != nil {
		return err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(caData) {
		return fmt.Errorf("development browser CA is invalid")
	}
	origin, err := url.Parse(state.BrowserOrigin)
	if err != nil {
		return fmt.Errorf("development browser origin is invalid: %w", err)
	}
	dialer := &net.Dialer{Timeout: 3 * time.Second}
	transport := &http.Transport{
		TLSClientConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
			RootCAs:    roots,
			ServerName: origin.Hostname(),
		},
		DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, network, net.JoinHostPort("127.0.0.1", strconv.Itoa(state.BrowserPort)))
		},
	}
	defer transport.CloseIdleConnections()
	client := &http.Client{
		Transport: transport,
		Timeout:   3 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	return poll(ctx, timeout, func(ctx context.Context) (bool, error) {
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, state.BrowserOrigin+"/api/auth/session", nil)
		if err != nil {
			return false, err
		}
		response, err := client.Do(request)
		if err != nil {
			return false, nil
		}
		response.Body.Close()
		return response.StatusCode >= 200 && response.StatusCode < 300, nil
	})
}
func (r *runner) copyAndVerifyKey(ctx context.Context, s *developmentState, url string) (string, *occclient.Client, error) {
	return r.verifyBootstrapKey(ctx, s, url)
}

func waitForDevelopmentNamespace(ctx context.Context, client *occclient.Client, namespaceID string, timeout time.Duration) error {
	return poll(ctx, timeout, func(ctx context.Context) (bool, error) {
		value, err := client.WithContext(ctx).GetNamespace(namespaceID)
		if err != nil {
			return false, nil
		}
		namespace, ok := value.(map[string]any)
		if !ok || namespace["id"] != namespaceID {
			return false, fmt.Errorf("OCC returned an invalid bootstrap Namespace")
		}
		status, _ := namespace["status"].(string)
		if status == "failed" || status == "deleting" {
			return false, fmt.Errorf("bootstrap Namespace entered status %s", status)
		}
		return status == "ready", nil
	})
}
