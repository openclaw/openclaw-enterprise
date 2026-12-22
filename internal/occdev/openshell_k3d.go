package occdev

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json/v2"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"runtime/debug"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/openclaw/openclaw-enterprise/internal/devtls"
	"github.com/openclaw/openclaw-enterprise/internal/occclient"
)

const (
	developmentAPINodePort = 30080
	developmentController  = "openclaw-enterprise-controller:kubernetes-quickstart"
	developmentNodeBase    = "docker.io/library/node:24.22.1-bookworm@sha256:6449e19d8184d84062525b6a7524def03146c2cb04a7f08b076680d0e8e4240a"
	developmentPostgres    = "docker.io/library/postgres:18.6@sha256:86c951e05bf56c93d95d397747fb8820ac76cc3bedb78f43abd83eedbe3666ae"
)

// developmentCodexProfile matches the localhost seccomp profile name
// `developmentCodexProfileName` in `codex_seccomp_profile.go` builds for the
// dedicated Codex sandbox.
//
// The reviewed Codex version is deliberately not pinned here. That helper owns
// the list of reviewed versions and refuses to prepare a profile for any other,
// so repeating the version would only let the two drift apart on the next bump.
// This checks the shape of the preparer result: a relative path under
// `openclaw/` naming a reviewed version and the profile's content digest.
var developmentCodexProfile = regexp.MustCompile(`^openclaw/codex-[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?-[a-f0-9]{64}\.json$`)

// validDevelopmentCodexSeccompResult reports whether the Go preparer returned
// a result the lifecycle can act on: either the node's RuntimeDefault profile
// already confines the Codex sandbox and no profile was installed, or a
// localhost profile was installed and named.
func validDevelopmentCodexSeccompResult(mode, profileName string) bool {
	switch mode {
	case "RuntimeDefault":
		return profileName == ""
	case "Localhost":
		return developmentCodexProfile.MatchString(profileName)
	default:
		return false
	}
}

func upK3d(ctx context.Context, opts Options, sandboxDriver string, networkPolicies *sandboxNetworkPolicy, ceiling []any) (result error) {
	r := newRunner(opts)
	defer func() {
		if result != nil {
			stage, cleanupFailed := startupFailureDetails(result)
			fmt.Fprintf(r.opts.Out, "\n[occ-dev-startup] primary_stage=%s cleanup_failed=%t parent_context_done=%t%s\n", stage, cleanupFailed, ctx.Err() != nil, routingFailureSuffix(result))
		}
	}()
	if len(opts.ComposeArgs) != 0 {
		return fmt.Errorf("the Kubernetes-only profile does not accept Compose options")
	}
	if err := r.protectedEgressSelection(); err != nil {
		return err
	}
	if _, err := r.channelEgressEnabled(); err != nil {
		return err
	}
	verificationMode, err := resolveCodexVerificationMode(r.env, sandboxDriver)
	if err != nil {
		return err
	}
	databaseName, err := r.selectedDevelopmentDatabase("kubernetes")
	if err != nil {
		return err
	}
	signIn, err := developmentSignIn(r.env)
	if err != nil {
		return err
	}
	if opts.Repository == "" && signIn == developmentSignInKeycloak {
		return fmt.Errorf("OCC_DEVELOPMENT_SIGN_IN=keycloak requires an OpenClaw Enterprise source checkout; standalone mode supports only default local-password sign-in")
	}
	if opts.Repository == "" && r.env["OCC_DEVELOPMENT_REPOSITORY_INPUT_DIRECTORY"] != "" {
		return fmt.Errorf("OCC_DEVELOPMENT_REPOSITORY_INPUT_DIRECTORY requires an OpenClaw Enterprise source checkout")
	}
	images, err := r.resolveDevelopmentImages()
	if err != nil {
		return err
	}
	if _, err := r.resolveDevelopmentChart(); err != nil {
		return err
	}
	openShellImages, err := r.selectOpenShellImages(sandboxDriver)
	if err != nil {
		return err
	}
	repositoryInputs, err := r.loadDevelopmentRepositoryInputs(sandboxDriver)
	if err != nil {
		return err
	}
	timeoutSeconds, err := positiveSetting(r, "OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS", 600, 86400)
	if err != nil {
		return err
	}
	kubernetesPort, err := positiveSetting(r, "OCC_DEVELOPMENT_KUBERNETES_API_PORT", 6443, 65535)
	if err != nil {
		return err
	}
	apiPort, err := positiveSetting(r, "OPENCLAW_DEV_PORT", 3000, 65535)
	if err != nil {
		return err
	}
	if err := checkAPIKubernetesPorts(apiPort, kubernetesPort); err != nil {
		return err
	}
	browserPort, err := positiveSetting(r, "OCC_DEVELOPMENT_BROWSER_PORT", 8443, 65535)
	if err != nil {
		return err
	}
	if browserPort == apiPort || browserPort == kubernetesPort {
		return fmt.Errorf("browser, development API, and Kubernetes API ports must differ")
	}
	if signIn == developmentSignInKeycloak && (browserPort == developmentKeycloakHostPort || apiPort == developmentKeycloakHostPort || kubernetesPort == developmentKeycloakHostPort) {
		return fmt.Errorf("port 443 is reserved for Keycloak; browser, development API, and Kubernetes API ports must use other ports")
	}
	threshold, err := positiveSetting(r, "OCC_DEVELOPMENT_KUBERNETES_DISK_THRESHOLD_PERCENT", 5, 20)
	if err != nil {
		return err
	}
	directory, err := stateDirectory(r.env["OCC_DEVELOPMENT_STATE_DIRECTORY"], opts.Repository, false)
	if err != nil {
		return err
	}
	state := &developmentState{
		SandboxNetworkPolicyCeiling: ceiling,
		Version:                     3,
		DatabaseName:                databaseName,
		Repository:                  opts.Repository,
		ComputeDriver:               "kubernetes",
		SandboxDriver:               sandboxDriver,
		DeploymentMode:              "k3d",
		PlatformNamespace:           r.setting("OCC_DEVELOPMENT_KUBERNETES_NAMESPACE", "oce-system"),
		APIPort:                     apiPort,
		BrowserPort:                 browserPort,
		Cluster:                     r.setting("OCC_DEVELOPMENT_KUBERNETES_CLUSTER", "occ-dev-"+strings.ToLower(rand.Text()[:10])),
		KeyPath:                     opts.KeyOutput,
		KeyOwned:                    opts.KeyOutput == "",
		SignIn:                      signIn,
		directory:                   directory,
	}
	state.setSandboxNetworkPolicy(networkPolicies)
	if err := validateClusterName(state.Cluster); err != nil {
		return err
	}
	{
		consoleHost, agentDomain, _ := developmentBrowserHosts(state.Cluster)
		state.BrowserOrigin = developmentBrowserOrigin(consoleHost, browserPort)
		state.NativeAdminDomain = agentDomain
	}
	if signIn == developmentSignInKeycloak {
		if err := checkDevelopmentKeycloakHostPort(fmt.Sprintf("127.0.0.1:%d", developmentKeycloakHostPort)); err != nil {
			return err
		}
		if _, _, err := readDevelopmentKeycloakFixtures(opts.Repository); err != nil {
			return err
		}
	}
	if sandboxDriver == "openshell" {
		external, err := selectExternalOpenShell(r.env, state.ProtectedEgress)
		if err != nil {
			return err
		}
		state.openShellExternal = external
	}
	if !namespaceName.MatchString(state.PlatformNamespace) || len(state.PlatformNamespace) > 63 {
		return fmt.Errorf("invalid OCC_DEVELOPMENT_KUBERNETES_NAMESPACE %q: the name must match %s and be at most 63 characters", state.PlatformNamespace, namespaceName)
	}
	if state.KeyOwned {
		state.KeyPath = filepath.Join(directory, "initial-admin-service-key.json")
	} else if err := validateKeyOutput(state.KeyPath); err != nil {
		return err
	}
	verifyCodexSandbox := sandboxDriver == "none" && verificationMode != "danger-full-access"
	required := []string{"k3d", "kubectl", "helm"}
	if r.opts.Repository != "" {
		required = append(required, "git")
	}
	for _, name := range required {
		if _, err := exec.LookPath(name); err != nil {
			return fmt.Errorf("%s is required on PATH", name)
		}
	}
	if err := r.selectImageEngine(ctx, r.setting("OCC_DEVELOPMENT_CONTAINER_ENGINE", "auto")); err != nil {
		return err
	}
	if err := r.pinEndpoint(ctx); err != nil {
		return err
	}
	if err := r.checkDevelopmentHostPorts(ctx, developmentStack{cluster: state.Cluster}, []developmentHostPort{
		{apiPort, "OPENCLAW_DEV_PORT"},
		{browserPort, "OCC_DEVELOPMENT_BROWSER_PORT"},
		{kubernetesPort, "OCC_DEVELOPMENT_KUBERNETES_API_PORT"},
	}); err != nil {
		return err
	}
	if err := r.validateOpenShellImageRevisions(ctx, openShellImages); err != nil {
		return err
	}
	if err := r.checkLegacyNATTable(ctx); err != nil {
		return err
	}
	// The revision checks read images the local engine lacks from the registry.
	if err := r.selectDevelopmentImageRegistry(ctx); err != nil {
		return err
	}
	if r.opts.Repository == "" {
		if err := r.validateStandaloneDevelopmentImages(ctx, images); err != nil {
			return err
		}
	} else {
		if err := r.validateDevelopmentImageRevisions(ctx); err != nil {
			return err
		}
	}
	if err := r.validateDevelopmentRepositoryImage(ctx); err != nil {
		return err
	}
	state.ContainerEngine = r.engine
	state.DockerHost = r.env["DOCKER_HOST"]
	exists, err := r.clusterExists(ctx, state.Cluster)
	if err != nil {
		return err
	}
	if exists {
		return fmt.Errorf("k3d cluster already exists: %s", state.Cluster)
	}

	if r.env["OCC_DEVELOPMENT_STATE_DIRECTORY"] == "" && opts.Repository == "" {
		if err := ensureStandaloneStateParent(filepath.Dir(directory)); err != nil {
			return err
		}
	} else if opts.Repository == "" {
		if err := checkExistingStateAncestors(filepath.Dir(directory)); err != nil {
			return err
		}
	}
	if err := os.Mkdir(directory, 0700); err != nil {
		return err
	}
	lock, err := lockState(directory)
	if err != nil {
		return err
	}
	clusterAttempted := false
	clusterCreationFailed := false
	keyWritten := false
	defer func() {
		defer lock.Close()
		if result == nil {
			return
		}
		if os.Getenv("OCC_DEVELOPMENT_KEEP_ON_FAILURE") != "" {
			// Inspection override: keep the failed stack, the state directory, and
			// any copied service key for diagnosis; occ dev down with the same
			// state directory performs the cleanup.
			fmt.Fprintf(r.opts.Out, "OCC_DEVELOPMENT_KEEP_ON_FAILURE is set; kept the failed stack and %s for inspection. Run occ dev down with the same state directory to clean up.\n", directory)
			return
		}
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		cleanupErr := r.cleanup(cleanupCtx, state, clusterAttempted)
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
			result = joinStartupCleanup(result, startupError("rollback", fmt.Errorf("rollback incomplete; preserving %s for occ dev down; clean up with %s: %w", directory, kubernetesDownCommand(directory, sandboxDriver, opts.Repository), cleanupErr)))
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
	if _, err := r.prepareDevelopmentChart(ctx, state); err != nil {
		return err
	}
	fmt.Fprintf(r.opts.Out, "Creating Kubernetes-only k3d cluster %s...\n", state.Cluster)
	clusterArgs := kubernetesOnlyClusterArgs(state, timeoutSeconds, kubernetesPort, threshold)
	resolverArgs, err := r.prepareDevelopmentResolver(state)
	if err != nil {
		return err
	}
	clusterArgs = append(clusterArgs, resolverArgs...)
	if signIn == developmentSignInKeycloak {
		clusterArgs = append(clusterArgs, developmentKeycloakPortArgs()...)
	}
	clusterAttempted = true
	if err := r.createK3dCluster(ctx, clusterArgs...); err != nil {
		// A create that k3d fully rolled back leaves nothing to clean up.
		clusterCreationFailed = !r.k3dRolledBackCleanly(ctx, err, state.Cluster)
		return err
	}
	if err := r.checkDevelopmentNodeDNS(ctx, state); err != nil {
		return err
	}
	if err := r.writeKubeconfigs(ctx, state); err != nil {
		return err
	}
	r.env["KUBECONFIG"] = filepath.Join(directory, "kubeconfig")
	timeout := time.Duration(timeoutSeconds) * time.Second
	// The node pulls registry-pinned images while the registry is attached to
	// the cluster network. The last pull detaches it; the checks below and the
	// deferred detach (which runs before the rollback deletes the network)
	// cover images that were never pulled.
	if err := r.attachDevelopmentImageRegistry(ctx, state); err != nil {
		return joinStartupCleanup(err, startupError("registry-detach", r.detachDevelopmentImageRegistry(ctx)))
	}
	defer func() {
		if err := r.detachDevelopmentImageRegistry(ctx); err != nil {
			result = joinStartupCleanup(result, startupError("registry-detach", err))
		}
	}()

	var runtimeImage string
	selectedRuntime := images.runtime != ""
	if verifyCodexSandbox && !selectedRuntime {
		runtimeImage, err = r.importRuntime(ctx, state)
		if err != nil {
			return err
		}
	}

	// Nothing below needs the controller, PostgreSQL or repository images until
	// the network check, so import them while the Codex sandbox check and the
	// routing controller rollouts wait on the cluster. A selected runtime image
	// is never built, so Sandbox Driver none imports it in the Codex branch
	// alongside those images; source builds stay serial (before this overlap when
	// the Codex check needs the runtime image, and after PostgreSQL/repository
	// imports when it does not). The network check needs only the controller
	// image and runs in this overlap too; the platform install below still waits
	// for it.
	var codexSeccompProfile, routingPodCIDR string
	var controllerImage, postgresImage, repositoryImage string
	var assets *openShellDevelopmentAssets
	err = r.concurrently(ctx, func(ctx context.Context, r *runner) error {
		var err error
		if sandboxDriver == "none" {
			codexRuntimeImage := ""
			if verifyCodexSandbox {
				if selectedRuntime {
					runtimeImage, err = r.importRuntime(ctx, state)
					if err != nil {
						return err
					}
				}
				codexRuntimeImage = runtimeImage
			}
			codexSeccompProfile, err = r.prepareDevelopmentCodexSandbox(ctx, state, codexRuntimeImage, timeoutSeconds)
			if err != nil {
				if ctx.Err() != nil {
					return err
				}
				return startupError("codex-sandbox-preparation", err)
			}
		}
		// Dedicated Harnesses, including OpenShell-owned Codex, require private
		// Agent Gateway routing for workspace-node enrollment.
		fmt.Fprintln(r.opts.Out, "Installing pinned private routing controllers...")
		routingPodCIDR, err = r.installDevelopmentRoutingControllers(ctx, state, timeout)
		if err != nil {
			return startupError("routing", fmt.Errorf("install the private routing controllers: %w", err))
		}
		return nil
	}, func(ctx context.Context, r *runner) error {
		var err error
		fmt.Fprintln(r.opts.Out, "Importing the controller and PostgreSQL images alongside the cluster checks...")
		controllerImage, err = r.importDevelopmentController(ctx, state)
		if err != nil {
			return startupError("controller-image-import", fmt.Errorf("import the development controller image: %w", err))
		}
		// The probe Pods run the controller image. The check creates its own
		// Namespaces and policy and no routing resources, and its probes wait on
		// timeouts, so it runs while the remaining images import. When a sibling
		// fails, the check still removes its probe resources before the rollback.
		return r.concurrently(ctx, func(ctx context.Context, r *runner) error {
			fmt.Fprintln(r.opts.Out, "Verifying Kubernetes network isolation before configuring gateway trust...")
			return r.verifyDevelopmentNetworkPolicy(ctx, state, controllerImage, "", "", false, timeout)
		}, func(ctx context.Context, r *runner) error {
			var err error
			postgresImage, err = r.importDevelopmentPostgres(ctx, state)
			if err != nil {
				return fmt.Errorf("import the development PostgreSQL image: %w", err)
			}
			if repositoryInputs != nil {
				repositoryImage, err = r.importDevelopmentRepositoryService(ctx, state)
				if err != nil {
					return fmt.Errorf("import the development repository service image: %w", err)
				}
			}
			if sandboxDriver == "openshell" || (sandboxDriver == "none" && !verifyCodexSandbox) {
				runtimeImage, err = r.importRuntime(ctx, state)
				if err != nil {
					return err
				}
			}
			if sandboxDriver == "openshell" {
				// Large image imports finish before the smaller OpenShell assets, so
				// image GC cannot evict them. Prepare the controller/CRDs and images
				// while probes finish; platform trust and credentials still wait below
				// for successful network verification and every preparation branch.
				fmt.Fprintln(r.opts.Out, "Preparing pinned OpenShell development assets...")
				assets, err = r.prepareOpenShell(ctx, state, timeout)
				if err != nil {
					return startupError("openshell-preparation", err)
				}
			}
			return nil
		})
	})
	if err != nil {
		return err
	}
	if err := r.detachDevelopmentImageRegistry(ctx); err != nil {
		return startupError("registry-detach", err)
	}
	if err := r.installDevelopmentPlatform(ctx, state, developmentPlatformInputs{
		openShell: assets, runtimeImage: runtimeImage, controllerImage: controllerImage,
		postgresImage: postgresImage, codexSeccompProfile: codexSeccompProfile, routingPodCIDR: routingPodCIDR,
	}, timeout); err != nil {
		return err
	}
	if routingPodCIDR != "" {
		if _, err := r.waitDevelopmentRouting(ctx, state.PlatformNamespace, routingPodCIDR, timeout); err != nil {
			return err
		}
		if openShellDestinationTrustRequired(state, assets, routingPodCIDR) {
			if err := r.configureOpenShellDestinationTrust(ctx, state, assets, timeout); err != nil {
				return startupError("openshell-destination-trust", err)
			}
		}
	}
	var keycloakSecrets developmentKeycloakSecrets
	var keycloakRealm []byte
	if signIn == developmentSignInKeycloak {
		keycloakSecrets, keycloakRealm, err = r.installDevelopmentKeycloak(ctx, state, timeout)
		if err != nil {
			return err
		}
	}
	apiURL := fmt.Sprintf("http://127.0.0.1:%d", apiPort)
	if err := r.waitKubernetesAPI(ctx, apiURL, timeout); err != nil {
		return err
	}
	installation, client, err := r.copyAndVerifyKubernetesKey(ctx, state, controllerImage, apiURL, timeout)
	if err != nil {
		return err
	}
	keyWritten = true
	tenant, namespaceID, err := r.waitForDevelopmentKubernetesNamespace(ctx, timeout)
	if err != nil {
		return err
	}
	if state.SandboxDriver == "openshell" {
		if err := r.configureManagedOpenShellTenant(ctx, state, tenant, namespaceID, timeout); err != nil {
			return startupError("openshell-managed-tenant", err)
		}
	}
	if err := waitForDevelopmentNamespace(ctx, client, namespaceID, timeout); err != nil {
		return err
	}
	if routingPodCIDR != "" {
		gatewayNamespace, err := r.developmentGatewayNamespace(ctx, namespaceID)
		if err != nil {
			return err
		}
		fmt.Fprintln(r.opts.Out, "Verifying the initial gateway Namespace network isolation...")
		if err := r.verifyDevelopmentNetworkPolicy(ctx, state, controllerImage, gatewayNamespace, "envoy-gateway-system", true, timeout); err != nil {
			return err
		}
	}
	if repositoryInputs != nil {
		fmt.Fprintln(r.opts.Out, "Configuring scoped repository credentials for the initial Namespace...")
		if err := r.enableDevelopmentRepository(ctx, state, repositoryInputs, repositoryImage, namespaceID, client, timeout); err != nil {
			return err
		}
	}
	if signIn == developmentSignInKeycloak {
		// Last, so the namespace and routing checks above ran on the first pass.
		if err := r.signInDevelopmentKeycloak(ctx, state, keycloakSecrets, keycloakRealm, timeout); err != nil {
			return err
		}
	}
	if state.BrowserPort != 0 {
		consoleHost, _, _ := developmentBrowserHosts(state.Cluster)
		fmt.Fprintf(r.opts.Out, "Browser console: %s/console/\nBrowser CA certificate: %s\n", developmentBrowserOrigin(consoleHost, state.BrowserPort), filepath.Join(directory, "browser-ca.crt"))
		fmt.Fprintln(r.opts.Out, "Browser CA trust: required before sign-in. See docs/guides/operate/troubleshooting.md#the-local-console-reports-a-certificate-error.")
	} else {
		fmt.Fprintf(r.opts.Out, "Console: %s/console/\n", apiURL)
	}
	if signIn == developmentSignInKeycloak {
		fmt.Fprint(r.opts.Out, developmentKeycloakInstructions(state))
	}
	if routingPodCIDR == "" {
		fmt.Fprintln(r.opts.Out, "Note: this profile installs no private gateway routing, so dedicated Agent deployments fail with DEPENDENCY_UNAVAILABLE. See docs/guides/deploy/openshell-credential-sources.md.")
	}
	fmt.Fprintf(r.opts.Out, "OpenClaw Enterprise development stack is ready.\nContainer engine: %s\nCompute Driver: Kubernetes\nSandbox Driver: %s\nDeployment: Kubernetes only\nControl plane Kubernetes namespace: %s\nAPI URL: %s\nInstallation ID: %s\nService key file: %s\nAdministrator: admin@development.openclaw.invalid\nAdministrator password file: %s\nKubeconfig: %s\nKubernetes context: k3d-%s\n\nCleanup:\n  env OCC_DEVELOPMENT_COMPUTE_DRIVER=kubernetes OCC_DEVELOPMENT_SANDBOX_DRIVER=%s OCC_DEVELOPMENT_STATE_DIRECTORY=%s %s dev down\n", r.engine, sandboxDriver, state.PlatformNamespace, apiURL, installation, state.KeyPath, filepath.Join(directory, "initial-admin-password"), filepath.Join(directory, "kubeconfig"), state.Cluster, sandboxDriver, shellQuote(directory), shellQuote(developmentOCCCommand(opts.Repository)))
	consoleURL := apiURL + "/console/"
	if state.BrowserPort != 0 {
		consoleURL = state.BrowserOrigin + "/console/"
	}
	fmt.Fprintf(r.opts.Out, "\nNext steps:\n  %s\n", developmentNextStepsLine(consoleURL, directory, state.BrowserPort != 0, signIn))
	if r.opts.OpenBrowser {
		openBrowserURL(ctx, runtime.GOOS, r.env, consoleURL, r.opts.Out, r.opts.Err)
	}
	return nil
}

// Install the authenticated Gateway before the ordinary OCE release.
// The caller owns cluster rollback, including a partially installed release.
type developmentPlatformInputs struct {
	openShell                                    *openShellDevelopmentAssets
	runtimeImage, controllerImage, postgresImage string
	codexSeccompProfile, routingPodCIDR          string
}

// installExternalOpenShellBridge creates a selectorless Service whose Endpoints
// forward to the external gateway's resolved addresses, giving the compute
// driver's providerHarness an in-cluster route to the external harness
// endpoints. Returns the Service's ClusterIP.
func (r *runner) installExternalOpenShellBridge(ctx context.Context, state *developmentState) (string, error) {
	bridge := "openshell-external-bridge"
	labels := map[string]string{"app.kubernetes.io/managed-by": "openclaw-development"}
	addresses := make([]any, 0, len(state.openShellExternal.addresses))
	for _, cidr := range state.openShellExternal.addresses {
		addresses = append(addresses, map[string]any{"ip": strings.Split(cidr, "/")[0]})
	}
	service := map[string]any{
		"apiVersion": "v1", "kind": "Service",
		"metadata": kubernetesMetadata(bridge, state.PlatformNamespace, labels),
		"spec": map[string]any{
			"type": "ClusterIP",
			"ports": []any{map[string]any{
				"port":       state.openShellExternal.port,
				"targetPort": state.openShellExternal.port,
				"protocol":   "TCP",
			}},
		},
	}
	if err := r.writeAndApply(ctx, state, "openshell-external-bridge-service", service); err != nil {
		return "", err
	}
	endpoints := map[string]any{
		"apiVersion": "v1", "kind": "Endpoints",
		"metadata": kubernetesMetadata(bridge, state.PlatformNamespace, labels),
		"subsets": []any{map[string]any{
			"addresses": addresses,
			"ports":     []any{map[string]any{"port": state.openShellExternal.port, "protocol": "TCP"}},
		}},
	}
	if err := r.writeAndApply(ctx, state, "openshell-external-bridge-endpoints", endpoints); err != nil {
		return "", err
	}
	data, err := r.output(ctx, "kubectl", "get", "service", bridge, "--namespace", state.PlatformNamespace, "-o", "jsonpath={.spec.clusterIP}")
	if err != nil {
		return "", err
	}
	address := strings.TrimSpace(string(data))
	if address == "" {
		return "", fmt.Errorf("the external OpenShell bridge Service has no ClusterIP")
	}
	fmt.Fprintf(r.opts.Out, "External OpenShell bridge Service at %s...\n", address)
	return address, nil
}

func (r *runner) installDevelopmentPlatform(ctx context.Context, state *developmentState, inputs developmentPlatformInputs, timeout time.Duration) error {
	if state.SandboxDriver == "openshell" && inputs.routingPodCIDR == "" {
		return fmt.Errorf("managed OpenShell requires private Envoy routing")
	}
	if err := r.ensureKubernetesNamespace(ctx, state.PlatformNamespace); err != nil {
		return startupError("platform-namespace", err)
	}
	// An external gateway brings its own deployment; installing the profile's
	// in-cluster gateway beside it would fail on absent images and gate on a
	// Service nothing uses.
	if state.SandboxDriver == "openshell" && state.openShellExternal == nil {
		fmt.Fprintf(r.opts.Out, "Installing OpenShell Gateway and OCE in Namespace %s...\n", state.PlatformNamespace)
		if err := r.installOpenShellGateway(ctx, state, inputs.openShell, state.PlatformNamespace, timeout); err != nil {
			return err
		}
	} else {
		fmt.Fprintf(r.opts.Out, "Installing OCE in Namespace %s...\n", state.PlatformNamespace)
	}
	statusProxySource, err := r.developmentStatusProxySource(ctx, state)
	if err != nil {
		return err
	}
	openShellGatewayAddress := ""
	if state.SandboxDriver == "openshell" && state.openShellExternal == nil {
		openShellGatewayAddress, err = r.openShellGatewayAddress(ctx, state.PlatformNamespace)
		if err != nil {
			return err
		}
	}
	if state.SandboxDriver == "openshell" && state.openShellExternal != nil {
		// The compute driver requires an in-cluster providerHarness route for
		// SandboxDriver harness endpoints; a selectorless bridge Service gives
		// the external gateway one.
		openShellGatewayAddress, err = r.installExternalOpenShellBridge(ctx, state)
		if err != nil {
			return err
		}
	}
	if err := r.prepareOpenShellNetwork(ctx, state); err != nil {
		return err
	}
	if err := writeInstallation(state, inputs.runtimeImage, inputs.openShell, openShellGatewayAddress, inputs.codexSeccompProfile, statusProxySource); err != nil {
		return err
	}
	if inputs.routingPodCIDR != "" {
		if err := configureDevelopmentRouting(state, []string{inputs.routingPodCIDR}, nil); err != nil {
			return err
		}
	}
	return r.installKubernetesControlPlane(ctx, state, inputs.controllerImage, inputs.postgresImage, inputs.routingPodCIDR != "", timeout)
}

// kubernetesOnlyClusterArgs pins the k3d node and keeps verified local images
// for the Kubernetes-only profile.
func kubernetesOnlyClusterArgs(state *developmentState, timeoutSeconds, kubernetesPort, threshold int) []string {
	args := []string{
		"cluster", "create", state.Cluster,
		"--timeout", (time.Duration(timeoutSeconds) * time.Second).String(),
		"--image", openShellK3sImage,
		"--servers", "1", "--agents", "0",
		"--api-port", fmt.Sprintf("127.0.0.1:%d", kubernetesPort),
		"--port", fmt.Sprintf("127.0.0.1:%d:%d@loadbalancer", state.APIPort, developmentAPINodePort),
		"--k3s-arg", "--tls-san=k3d-" + state.Cluster + "-serverlb@server:*",
		"--env", "IPTABLES_MODE=legacy@server:0",
		"--k3s-arg", fmt.Sprintf("--kubelet-arg=eviction-hard=memory.available<100Mi,nodefs.available<%d%%,nodefs.inodesFree<5%%,imagefs.available<%d%%,imagefs.inodesFree<5%%@server:*", threshold, threshold),
		"--kubeconfig-update-default=false", "--kubeconfig-switch-context=false",
	}
	args = append(args, developmentImageGCArgs()...)
	if state.BrowserPort != 0 {
		args = append(args, "--port", fmt.Sprintf("127.0.0.1:%d:30081@loadbalancer", state.BrowserPort))
	}
	return args
}

const localDevelopmentChartRef = "deploy/helm/openclaw-enterprise"

var (
	developmentChartSemver = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)
	developmentOCIHost     = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$`)
	developmentOCISegment  = regexp.MustCompile(`^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$`)
	allDigitsOrDots        = regexp.MustCompile(`^[0-9.]+$`)
	readBuildInfo          = debug.ReadBuildInfo
)

func developmentNextStepsLine(consoleURL, directory string, hasBrowserTLS bool, signIn string) string {
	target := consoleURL
	if hasBrowserTLS {
		target = fmt.Sprintf("%s (trust %s first)", consoleURL, filepath.Join(directory, "browser-ca.crt"))
	}
	if signIn == developmentSignInKeycloak {
		return fmt.Sprintf("Open %s, then sign in with Keycloak using the details above.", target)
	}
	return fmt.Sprintf("Open %s, then sign in as %s using %s.", target, developmentAdministratorEmail, filepath.Join(directory, "initial-admin-password"))
}

type developmentImageSelection struct {
	controller       string
	runtime          string
	explicitOverride bool
	releaseDefaults  bool
}

type developmentChartSelection struct {
	ref     string
	version string
	remote  bool
}

func resolveCodexVerificationMode(env map[string]string, sandboxDriver string) (string, error) {
	mode := env["OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE"]
	if mode == "" {
		mode = "workspace-write"
	}
	if mode != "workspace-write" && mode != "danger-full-access" {
		return "", fmt.Errorf("invalid OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE")
	}
	if mode == "danger-full-access" && sandboxDriver != "none" {
		return "", fmt.Errorf("container-only Codex verification requires Sandbox Driver none")
	}
	return mode, nil
}

func validPinnedDevelopmentImage(image string) bool {
	name, digest, found := strings.Cut(image, "@")
	if !found || name == "" || strings.HasPrefix(name, "-") || strings.ContainsRune(name, '@') {
		return false
	}
	if strings.IndexFunc(name, func(ch rune) bool { return unicode.IsSpace(ch) || unicode.IsControl(ch) }) >= 0 {
		return false
	}
	return imageDigest.MatchString(digest)
}

func embeddedBuildRevision() (string, bool) {
	info, ok := readBuildInfo()
	if !ok || info == nil {
		return "", false
	}
	var revision string
	var modified bool
	for _, setting := range info.Settings {
		switch setting.Key {
		case "vcs.revision":
			revision = setting.Value
		case "vcs.modified":
			modified = setting.Value == "true"
		}
	}
	if modified || len(revision) != 40 || strings.Trim(revision, "0123456789abcdef") != "" {
		return "", false
	}
	return revision, true
}

// Selected release images must agree with each other and the Installation
// configuration generated by this checkout. Labels establish consistency, not
// publication provenance; operators must verify that separately.
func (r *runner) resolveDevelopmentImages() (developmentImageSelection, error) {
	controller := r.env["OCC_DEVELOPMENT_CONTROLLER_IMAGE"]
	runtimeImage := r.env["OCC_KUBERNETES_RUNTIME_IMAGE"]
	if controller != "" || runtimeImage != "" {
		if controller == "" || runtimeImage == "" {
			return developmentImageSelection{}, fmt.Errorf("OCC_DEVELOPMENT_CONTROLLER_IMAGE and OCC_KUBERNETES_RUNTIME_IMAGE must be selected together")
		}
		for _, image := range []string{controller, runtimeImage} {
			if !validPinnedDevelopmentImage(image) {
				return developmentImageSelection{}, fmt.Errorf("selected controller and runtime images must use immutable sha256 digest references")
			}
		}
		return developmentImageSelection{controller: controller, runtime: runtimeImage, explicitOverride: true}, nil
	}
	if r.opts.Repository == "" {
		relController, relRuntime, ok := ReleaseImages()
		if !ok {
			return developmentImageSelection{}, fmt.Errorf("standalone occ dev up requires pinned release images; run a released occ binary, run from an OpenClaw Enterprise source checkout, or set both OCC_DEVELOPMENT_CONTROLLER_IMAGE and OCC_KUBERNETES_RUNTIME_IMAGE to immutable @sha256:... image references")
		}
		return developmentImageSelection{controller: relController, runtime: relRuntime, releaseDefaults: true}, nil
	}
	return developmentImageSelection{}, nil
}

func (r *runner) ensureStandaloneDevelopmentImage(ctx context.Context, role, image string) error {
	if _, _, ok := r.imageRegistry.source(image); ok {
		if _, err := r.readRegistryImage(ctx, image); err != nil {
			return fmt.Errorf("selected %s image must exist locally or in the development image registry: %w", role, err)
		}
		return nil
	}
	if _, err := r.output(ctx, r.engine, "image", "inspect", "--format", "{{.Id}}", image); err == nil {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	fmt.Fprintf(r.opts.Out, "Pulling %s image %s...\n", role, image)
	if err := r.run(ctx, r.engine, "pull", image); err != nil {
		return fmt.Errorf("pull %s image %s: %w", role, image, err)
	}
	return nil
}

func (r *runner) validateStandaloneDevelopmentImages(ctx context.Context, images developmentImageSelection) error {
	for _, item := range []struct{ role, image string }{
		{"controller", images.controller},
		{"runtime", images.runtime},
	} {
		if err := r.ensureStandaloneDevelopmentImage(ctx, item.role, item.image); err != nil {
			return err
		}
	}
	if !images.releaseDefaults {
		return nil
	}
	revision, ok := embeddedBuildRevision()
	if !ok {
		return nil
	}
	for _, image := range []string{images.controller, images.runtime} {
		label, err := r.developmentImageRevision(ctx, image)
		if err != nil {
			return err
		}
		if label != revision {
			return fmt.Errorf("release image revision %q does not match occ build revision %s: %s", label, revision, image)
		}
	}
	return nil
}

func validOCIChartHostPort(hostPort string) bool {
	if hostPort == "" {
		return false
	}
	var host, port string
	bracketed := strings.HasPrefix(hostPort, "[")
	if bracketed {
		if strings.Contains(hostPort, "]:") {
			var err error
			host, port, err = net.SplitHostPort(hostPort)
			if err != nil || host == "" || port == "" {
				return false
			}
		} else {
			if !strings.HasSuffix(hostPort, "]") {
				return false
			}
			host = hostPort[1 : len(hostPort)-1]
		}
		addr, err := netip.ParseAddr(host)
		if err != nil || !addr.Is6() || addr.Zone() != "" {
			return false
		}
	} else if strings.ContainsRune(hostPort, ':') {
		var err error
		host, port, err = net.SplitHostPort(hostPort)
		if err != nil || host == "" || port == "" {
			return false
		}
	} else {
		host = hostPort
	}
	if port != "" {
		if strings.HasPrefix(port, "0") || strings.Trim(port, "0123456789") != "" {
			return false
		}
		n, err := strconv.Atoi(port)
		if err != nil || n < 1 || n > 65535 {
			return false
		}
	}
	if !bracketed {
		if len(host) > 253 || !developmentOCIHost.MatchString(host) {
			return false
		}
		if allDigitsOrDots.MatchString(host) {
			addr, err := netip.ParseAddr(host)
			if err != nil || !addr.Is4() {
				return false
			}
		}
	}
	return true
}

func validateDevelopmentChartRef(ref string) (isOCI bool, err error) {
	invalid := fmt.Errorf("invalid OCC_DEVELOPMENT_CHART_REF: must be a canonical oci://<host>/<path> reference (without credentials, query, or fragment) or a canonical absolute local path")
	if ref == "" || strings.HasPrefix(ref, "-") || strings.IndexFunc(ref, func(ch rune) bool { return unicode.IsSpace(ch) || unicode.IsControl(ch) }) >= 0 {
		return false, invalid
	}
	if rest, ok := strings.CutPrefix(ref, "oci://"); ok {
		if strings.ContainsAny(rest, "@?#\\") {
			return false, invalid
		}
		hostPort, repoPath, hasSlash := strings.Cut(rest, "/")
		if !hasSlash || repoPath == "" || len(repoPath) > 255 || !validOCIChartHostPort(hostPort) {
			return false, invalid
		}
		for _, segment := range strings.Split(repoPath, "/") {
			if segment == "" || segment == "." || segment == ".." || !developmentOCISegment.MatchString(segment) {
				return false, invalid
			}
		}
		parsed, err := url.Parse(ref)
		if err != nil || parsed.Scheme != "oci" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" || parsed.Host != hostPort || parsed.Path != "/"+repoPath {
			return false, invalid
		}
		return true, nil
	}
	if filepath.IsAbs(ref) && filepath.Clean(ref) == ref {
		return false, nil
	}
	return false, invalid
}

func (r *runner) resolveDevelopmentChart() (developmentChartSelection, error) {
	ref := r.env["OCC_DEVELOPMENT_CHART_REF"]
	version := r.env["OCC_DEVELOPMENT_CHART_VERSION"]
	if version != "" && !developmentChartSemver.MatchString(version) {
		return developmentChartSelection{}, fmt.Errorf("invalid OCC_DEVELOPMENT_CHART_VERSION %q: must be a semver version X.Y.Z", version)
	}
	if ref != "" {
		isOCI, err := validateDevelopmentChartRef(ref)
		if err != nil {
			return developmentChartSelection{}, err
		}
		if !isOCI && version != "" {
			return developmentChartSelection{}, fmt.Errorf("OCC_DEVELOPMENT_CHART_VERSION cannot be combined with a local OCC_DEVELOPMENT_CHART_REF path")
		}
		return developmentChartSelection{ref: ref, version: version, remote: true}, nil
	}
	if r.opts.Repository != "" {
		if version != "" {
			return developmentChartSelection{}, fmt.Errorf("OCC_DEVELOPMENT_CHART_VERSION requires OCC_DEVELOPMENT_CHART_REF when running inside a source checkout")
		}
		return developmentChartSelection{ref: localDevelopmentChartRef}, nil
	}
	repository, relVersion, ok := ReleaseChartRef()
	if !ok {
		return developmentChartSelection{}, fmt.Errorf("standalone occ dev up requires a pinned release Helm chart; run a released occ binary, run from an OpenClaw Enterprise source checkout, or set OCC_DEVELOPMENT_CHART_REF (and optional OCC_DEVELOPMENT_CHART_VERSION)")
	}
	if version != "" {
		relVersion = version
	}
	return developmentChartSelection{ref: repository, version: relVersion, remote: true}, nil
}

// prepareDevelopmentChart resolves the Helm chart for startup and, when it is
// an oci:// reference, pulls it once into a private directory inside state so
// helm show values and every helm upgrade pass use the exact same local archive.
func (r *runner) prepareDevelopmentChart(ctx context.Context, state *developmentState) (selection developmentChartSelection, result error) {
	if state != nil && state.pulledChartPath != "" {
		if err := privateOwned(state.pulledChartPath, false); err != nil {
			return developmentChartSelection{}, err
		}
		return developmentChartSelection{ref: state.pulledChartPath, remote: true}, nil
	}
	chart, err := r.resolveDevelopmentChart()
	if err != nil {
		return developmentChartSelection{}, err
	}
	if !strings.HasPrefix(chart.ref, "oci://") {
		return chart, nil
	}
	if state == nil || state.directory == "" {
		return developmentChartSelection{}, fmt.Errorf("state directory is required to pull OCI Helm chart")
	}
	chartDir := filepath.Join(state.directory, "chart")
	if err := os.Mkdir(chartDir, 0o700); err != nil {
		return developmentChartSelection{}, fmt.Errorf("create private directory for OCI Helm chart: %w", err)
	}
	defer func() {
		if result != nil {
			if removeErr := os.RemoveAll(chartDir); removeErr != nil {
				result = errors.Join(result, fmt.Errorf("remove failed OCI Helm chart directory: %w", removeErr))
			}
		}
	}()
	if err := privateOwned(chartDir, true); err != nil {
		return developmentChartSelection{}, err
	}
	args := []string{"pull", chart.ref}
	if chart.version != "" {
		args = append(args, "--version", chart.version)
	}
	args = append(args, "--destination", chartDir)
	if err := r.run(ctx, "helm", args...); err != nil {
		return developmentChartSelection{}, err
	}
	entries, err := os.ReadDir(chartDir)
	if err != nil {
		return developmentChartSelection{}, fmt.Errorf("read pulled OCI Helm chart directory: %w", err)
	}
	var archives []string
	for _, entry := range entries {
		candidate := filepath.Join(chartDir, entry.Name())
		info, err := os.Lstat(candidate)
		if err != nil {
			return developmentChartSelection{}, fmt.Errorf("inspect pulled OCI Helm chart entry: %w", err)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return developmentChartSelection{}, fmt.Errorf("pulled OCI Helm chart directory contains unexpected symlink: %s", entry.Name())
		}
		if info.Mode().IsRegular() && strings.HasSuffix(entry.Name(), ".tgz") {
			archives = append(archives, candidate)
		}
	}
	if len(archives) != 1 {
		return developmentChartSelection{}, fmt.Errorf("expected exactly 1 pulled OCI Helm chart archive in %s, found %d", chartDir, len(archives))
	}
	canonicalDir, err := filepath.EvalSymlinks(chartDir)
	if err != nil {
		return developmentChartSelection{}, fmt.Errorf("resolve pulled OCI Helm chart directory: %w", err)
	}
	canonical, err := filepath.EvalSymlinks(archives[0])
	if err != nil {
		return developmentChartSelection{}, fmt.Errorf("resolve pulled OCI Helm chart archive: %w", err)
	}
	if !filepath.IsAbs(canonical) || filepath.Dir(canonical) != canonicalDir {
		return developmentChartSelection{}, fmt.Errorf("pulled OCI Helm chart archive must stay inside %s", chartDir)
	}
	if err := os.Chmod(canonical, 0o600); err != nil {
		return developmentChartSelection{}, fmt.Errorf("restrict pulled OCI Helm chart archive permissions: %w", err)
	}
	if err := privateOwned(canonical, false); err != nil {
		return developmentChartSelection{}, err
	}
	state.pulledChartPath = canonical
	return developmentChartSelection{ref: canonical, remote: true}, nil
}

func (r *runner) validateDevelopmentImageRevisions(ctx context.Context) error {
	controller := r.env["OCC_DEVELOPMENT_CONTROLLER_IMAGE"]
	if controller == "" {
		return nil
	}
	return r.validateSelectedDevelopmentImageRevisions(ctx, controller, r.env["OCC_KUBERNETES_RUNTIME_IMAGE"])
}

func (r *runner) validateSelectedDevelopmentImageRevisions(ctx context.Context, images ...string) error {
	checkout, err := r.output(ctx, "git", "rev-parse", "--verify", "HEAD")
	if err != nil {
		return fmt.Errorf("resolve the checkout revision for selected images: %w", err)
	}
	revision := string(checkout)
	if len(revision) != 40 || strings.Trim(revision, "0123456789abcdef") != "" {
		return fmt.Errorf("the checkout must have a full Git commit revision")
	}
	for _, image := range images {
		label, err := r.developmentImageRevision(ctx, image)
		if err != nil {
			return err
		}
		if label != revision {
			return fmt.Errorf("selected image revision does not match checkout %s: %s", revision, image)
		}
	}
	return nil
}

// developmentImageRevision reads a selected image's source revision label from
// the local engine. An image the engine lacks may instead be pinned by digest
// to the development image registry, whose verified config is read.
func (r *runner) developmentImageRevision(ctx context.Context, image string) (string, error) {
	label, err := r.output(ctx, r.engine, "image", "inspect", "--format", `{{ index .Config.Labels "org.opencontainers.image.revision" }}`, image)
	if err == nil {
		return string(label), nil
	}
	if _, _, ok := r.imageRegistry.source(image); !ok {
		return "", fmt.Errorf("selected image must exist locally and expose its source revision: %s", image)
	}
	selected, err := r.readRegistryImage(ctx, image)
	if err != nil {
		return "", fmt.Errorf("selected image must exist locally or in the development image registry and expose its source revision: %w", err)
	}
	return selected.Labels["org.opencontainers.image.revision"], nil
}

// requireSelectedDevelopmentImage checks that an explicitly selected image
// exists locally, or in the development image registry that serves it.
func (r *runner) requireSelectedDevelopmentImage(ctx context.Context, role, image string) error {
	if _, err := r.output(ctx, r.engine, "image", "inspect", image); err == nil {
		return nil
	}
	if _, _, ok := r.imageRegistry.source(image); ok {
		if _, err := r.readRegistryImage(ctx, image); err != nil {
			return fmt.Errorf("explicitly selected %s image must already exist locally or in the development image registry: %w", role, err)
		}
		return nil
	}
	return fmt.Errorf("explicitly selected %s image must already exist locally: %s", role, image)
}

func (r *runner) importDevelopmentController(ctx context.Context, state *developmentState) (string, error) {
	if r.opts.Repository == "" {
		images, err := r.resolveDevelopmentImages()
		if err != nil {
			return "", err
		}
		if err := r.ensureStandaloneDevelopmentImage(ctx, "controller", images.controller); err != nil {
			return "", err
		}
		return r.importDevelopmentImage(ctx, state, images.controller)
	}
	image := r.setting("OCC_DEVELOPMENT_CONTROLLER_IMAGE", developmentController)
	if r.env["OCC_DEVELOPMENT_CONTROLLER_IMAGE"] != "" {
		if err := r.requireSelectedDevelopmentImage(ctx, "controller", image); err != nil {
			return "", err
		}
	} else {
		checkout, err := r.output(ctx, "git", "rev-parse", "--verify", "HEAD")
		if err != nil {
			return "", fmt.Errorf("resolve the checkout revision for the controller build: %w", err)
		}
		revision := string(checkout)
		if len(revision) != 40 || strings.Trim(revision, "0123456789abcdef") != "" {
			return "", fmt.Errorf("the checkout must have a full Git commit revision")
		}
		base := r.setting("OCC_DEVELOPMENT_NODE_BASE_IMAGE", developmentNodeBase)
		args := []string{"build", "--target", "runtime", "--build-arg", "NODE_BASE_IMAGE=" + base,
			"--build-arg", "OCC_BUILD_REVISION=" + revision, "--label", "org.opencontainers.image.revision=" + revision}
		args, err = r.appendBuildCAArgs(args)
		if err != nil {
			return "", err
		}
		args = append(args, "--tag", image, ".")
		// Keep the engine as the runner's direct child for cancellation and timing.
		if err := r.run(ctx, r.engine, args...); err != nil {
			return "", err
		}
	}
	return r.importDevelopmentImage(ctx, state, image)
}

func (r *runner) importDevelopmentPostgres(ctx context.Context, state *developmentState) (string, error) {
	image := r.setting("OCC_DEVELOPMENT_POSTGRES_IMAGE", developmentPostgres)
	if _, _, ok := r.imageRegistry.source(image); ok {
		if err := r.requireSelectedDevelopmentImage(ctx, "PostgreSQL", image); err != nil {
			return "", err
		}
	} else if _, err := r.output(ctx, r.engine, "image", "inspect", image); err != nil {
		if err := r.run(ctx, r.engine, "pull", image); err != nil {
			return "", err
		}
	}
	return r.importDevelopmentImage(ctx, state, image)
}

func (r *runner) ensureKubernetesNamespace(ctx context.Context, namespace string) error {
	if _, err := r.output(ctx, "kubectl", "get", "namespace", namespace); err == nil {
		return nil
	}
	return r.run(ctx, "kubectl", "create", "namespace", namespace)
}

func randomDevelopmentSecret() (string, error) {
	data := make([]byte, 24)
	if _, err := rand.Read(data); err != nil {
		return "", err
	}
	return hex.EncodeToString(data), nil
}

func (r *runner) writeAndApply(ctx context.Context, state *developmentState, name string, resource any) error {
	data, err := json.Marshal(resource)
	if err != nil {
		return err
	}
	path := filepath.Join(state.directory, name+".json")
	if err := exclusiveWrite(path, data, 0600); err != nil {
		return err
	}
	return r.run(ctx, "kubectl", "apply", "-f", path)
}

func kubernetesMetadata(name, namespace string, labels map[string]string) map[string]any {
	return map[string]any{"name": name, "namespace": namespace, "labels": labels}
}

func (r *runner) installKubernetesControlPlane(ctx context.Context, state *developmentState, controllerImage, postgresImage string, routing bool, timeout time.Duration) error {
	databaseName := state.DatabaseName
	if databaseName == "" {
		databaseName = "openclaw_enterprise"
	}
	if databaseName != "openclaw_enterprise" && (len(databaseName) > 63 || !developmentDatabaseName.MatchString(databaseName)) {
		return fmt.Errorf("invalid disposable development database name")
	}
	postgresPassword, err := randomDevelopmentSecret()
	if err != nil {
		return err
	}
	migrationPassword, err := randomDevelopmentSecret()
	if err != nil {
		return err
	}
	appPassword, err := randomDevelopmentSecret()
	if err != nil {
		return err
	}
	authSecret, err := randomDevelopmentSecret()
	if err != nil {
		return err
	}
	auditContentSecret, err := randomDevelopmentSecret()
	if err != nil {
		return err
	}
	namespace := state.PlatformNamespace
	labels := map[string]string{"app.kubernetes.io/managed-by": "openclaw-development"}
	resources := map[string]any{"requests": map[string]string{"cpu": "100m", "memory": "128Mi"}, "limits": map[string]string{"cpu": "1", "memory": "1Gi"}}
	secret := map[string]any{
		"apiVersion": "v1", "kind": "Secret",
		"metadata": kubernetesMetadata("postgres-bootstrap", namespace, labels),
		"stringData": map[string]string{
			"password": postgresPassword,
			"init.sql": fmt.Sprintf("CREATE ROLE occ_migrator LOGIN PASSWORD '%s' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;\nCREATE ROLE occ_app LOGIN PASSWORD '%s' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;\nGRANT CREATE ON DATABASE %s TO occ_migrator;\nCREATE SCHEMA occ AUTHORIZATION occ_migrator;\nCREATE SCHEMA drizzle AUTHORIZATION occ_migrator;\nREVOKE CREATE ON SCHEMA public FROM PUBLIC;", migrationPassword, appPassword, databaseName),
		},
	}
	if err := r.writeAndApply(ctx, state, "postgres-bootstrap", secret); err != nil {
		return err
	}
	for _, name := range []string{"postgres-data"} {
		claim := map[string]any{
			"apiVersion": "v1", "kind": "PersistentVolumeClaim",
			"metadata": kubernetesMetadata(name, namespace, labels),
			"spec":     map[string]any{"accessModes": []string{"ReadWriteOnce"}, "storageClassName": "local-path", "resources": map[string]any{"requests": map[string]string{"storage": "1Gi"}}},
		}
		if err := r.writeAndApply(ctx, state, name, claim); err != nil {
			return err
		}
	}
	if err := r.prepareBootstrapCredentials(state); err != nil {
		return err
	}
	password, err := os.ReadFile(r.env["OCC_BOOTSTRAP_ADMIN_PASSWORD_INPUT_FILE"])
	if err != nil {
		return err
	}
	key, err := os.ReadFile(r.env["OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE"])
	if err != nil {
		return err
	}
	credentials := map[string]any{
		"apiVersion": "v1", "kind": "Secret",
		"metadata":   kubernetesMetadata("bootstrap-credentials", namespace, labels),
		"stringData": map[string]string{"admin-password": string(password), "admin-service-key": string(key)},
	}
	if err := r.writeAndApply(ctx, state, "bootstrap-credentials", credentials); err != nil {
		return err
	}
	// A StatefulSet, not a bare Pod: k3d cluster stop/start and host reboots
	// delete bare Pods, and the controller recreates PostgreSQL on its claim.
	postgresLabels := map[string]string{"app": "postgres", "app.kubernetes.io/managed-by": "openclaw-development"}
	postgres := map[string]any{
		"apiVersion": "apps/v1", "kind": "StatefulSet", "metadata": kubernetesMetadata("postgres", namespace, labels),
		"spec": map[string]any{
			"replicas": 1, "serviceName": "postgres",
			"selector": map[string]any{"matchLabels": map[string]string{"app": "postgres"}},
			"template": map[string]any{"metadata": map[string]any{"labels": postgresLabels}, "spec": map[string]any{
				"securityContext": map[string]any{"runAsNonRoot": true, "runAsUser": 999, "runAsGroup": 999, "fsGroup": 999, "seccompProfile": map[string]string{"type": "RuntimeDefault"}},
				"containers": []any{map[string]any{
					"name": "postgres", "image": postgresImage, "imagePullPolicy": "Never", "resources": resources,
					"securityContext": map[string]any{"allowPrivilegeEscalation": false, "capabilities": map[string]any{"drop": []string{"ALL"}}},
					"env":             []any{map[string]string{"name": "POSTGRES_DB", "value": databaseName}, map[string]any{"name": "POSTGRES_PASSWORD", "valueFrom": map[string]any{"secretKeyRef": map[string]string{"name": "postgres-bootstrap", "key": "password"}}}},
					"volumeMounts":    []any{map[string]any{"name": "data", "mountPath": "/var/lib/postgresql"}, map[string]any{"name": "init", "mountPath": "/docker-entrypoint-initdb.d", "readOnly": true}},
					"readinessProbe":  map[string]any{"exec": map[string]any{"command": []string{"pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", databaseName}}, "initialDelaySeconds": 2, "periodSeconds": 2},
				}},
				"volumes": []any{map[string]any{"name": "data", "persistentVolumeClaim": map[string]string{"claimName": "postgres-data"}}, map[string]any{"name": "init", "secret": map[string]any{"secretName": "postgres-bootstrap", "items": []any{map[string]string{"key": "init.sql", "path": "init.sql"}}}}},
			}},
		},
	}
	if err := r.writeAndApply(ctx, state, "postgres", postgres); err != nil {
		return err
	}
	postgresService := map[string]any{
		"apiVersion": "v1", "kind": "Service", "metadata": kubernetesMetadata("postgres", namespace, labels),
		"spec": map[string]any{"selector": map[string]string{"app": "postgres"}, "ports": []any{map[string]any{"port": 5432}}},
	}
	if err := r.writeAndApply(ctx, state, "postgres-service", postgresService); err != nil {
		return err
	}
	if err := r.run(ctx, "kubectl", "-n", namespace, "rollout", "status", "statefulset/postgres", "--timeout", timeout.String()); err != nil {
		return err
	}
	postgresIP, err := r.output(ctx, "kubectl", "-n", namespace, "get", "pod", "postgres-0", "-o", "jsonpath={.status.podIP}")
	if err != nil {
		return fmt.Errorf("resolve PostgreSQL Pod IP: %w", err)
	}
	if len(postgresIP) == 0 {
		return fmt.Errorf("resolve PostgreSQL Pod IP: empty address")
	}
	clusterIP, err := r.output(ctx, "kubectl", "-n", "default", "get", "endpoints", "kubernetes", "-o", "jsonpath={.subsets[0].addresses[0].ip}")
	if err != nil {
		return fmt.Errorf("resolve Kubernetes API endpoint IP: %w", err)
	}
	if len(clusterIP) == 0 {
		return fmt.Errorf("resolve Kubernetes API endpoint IP: empty address")
	}
	clusterPortData, err := r.output(ctx, "kubectl", "-n", "default", "get", "endpoints", "kubernetes", "-o", "jsonpath={.subsets[0].ports[0].port}")
	if err != nil {
		return fmt.Errorf("resolve Kubernetes API endpoint port: %w", err)
	}
	clusterPort, err := strconv.Atoi(string(clusterPortData))
	if err != nil || clusterPort < 1 || clusterPort > 65535 {
		return fmt.Errorf("Kubernetes API endpoint reported an invalid port")
	}
	if err := r.applyDevelopmentRestartEgress(ctx, state, string(clusterIP), clusterPort); err != nil {
		return err
	}
	channelEgressSelected, err := r.channelEgressEnabled()
	if err != nil {
		return err
	}
	channelEgress := map[string]any{"enabled": false}
	if routing && channelEgressSelected {
		channelEgress, err = r.prepareDevelopmentChannelEgress(ctx, state)
		if err != nil {
			return err
		}
	}
	installationData, err := os.ReadFile(filepath.Join(state.directory, "installation.yaml"))
	if err != nil {
		return err
	}
	secrets := map[string]any{
		"apiVersion": "v1", "kind": "List", "items": []any{
			map[string]any{"apiVersion": "v1", "kind": "Secret", "metadata": kubernetesMetadata("occ-installation-startup", namespace, labels), "stringData": map[string]string{"installation.yaml": string(installationData)}},
			map[string]any{"apiVersion": "v1", "kind": "Secret", "metadata": kubernetesMetadata("occ-database", namespace, labels), "stringData": map[string]string{"application-url": fmt.Sprintf("postgresql://occ_app:%s@postgres.%s.svc.cluster.local:5432/%s", appPassword, namespace, databaseName), "migration-url": fmt.Sprintf("postgresql://occ_migrator:%s@postgres.%s.svc.cluster.local:5432/%s", migrationPassword, namespace, databaseName)}},
			map[string]any{"apiVersion": "v1", "kind": "Secret", "metadata": kubernetesMetadata("occ-auth", namespace, labels), "stringData": map[string]string{"secret": authSecret}},
			map[string]any{"apiVersion": "v1", "kind": "Secret", "metadata": kubernetesMetadata("occ-audit-content", namespace, labels), "stringData": map[string]string{"secret": auditContentSecret}},
		},
	}
	if err := r.writeAndApply(ctx, state, "oce-secrets", secrets); err != nil {
		return err
	}
	if state.openShellExternal != nil {
		// The external gateway's OIDC client secret mounts read-only into the API
		// and worker Deployments beside the other development credentials.
		clientSecret, err := os.ReadFile(state.openShellExternal.clientSecretPath)
		if err != nil {
			return fmt.Errorf("read the OpenShell OIDC client secret: %w", err)
		}
		oidcSecret := map[string]any{
			"apiVersion": "v1", "kind": "Secret",
			"metadata":   kubernetesMetadata("occ-openshell-oidc", namespace, labels),
			"stringData": map[string]string{"client-secret": string(clientSecret)},
		}
		if err := r.writeAndApply(ctx, state, "openshell-oidc-client-secret", oidcSecret); err != nil {
			return err
		}
		if state.openShellExternal.caPath != "" {
			caBundle, err := os.ReadFile(state.openShellExternal.caPath)
			if err != nil {
				return fmt.Errorf("read the OpenShell external CA bundle: %w", err)
			}
			caSecret := map[string]any{
				"apiVersion": "v1", "kind": "Secret",
				"metadata":   kubernetesMetadata("occ-openshell-ca", namespace, labels),
				"stringData": map[string]string{"ca.crt": string(caBundle)},
			}
			if err := r.writeAndApply(ctx, state, "openshell-external-ca", caSecret); err != nil {
				return err
			}
		}
	}
	values := map[string]any{
		"images":            map[string]string{"controller": controllerImage},
		"installation":      map[string]string{"name": "Kubernetes development"},
		"bootstrap":         map[string]any{"adminEmail": developmentAdministratorEmail, "credentials": map[string]string{"secretName": "bootstrap-credentials"}},
		"database":          map[string]any{"cidrs": []string{string(postgresIP) + "/32"}},
		"cluster":           map[string]any{"cidrs": []string{string(clusterIP) + "/32"}, "port": clusterPort},
		"api":               map[string]any{"clients": []any{map[string]any{"namespace": namespace, "podLabels": map[string]string{"app.kubernetes.io/name": "occ-kubernetes-dev-client"}}}},
		"resources":         resources,
		"gatewayRouting":    map[string]any{"enabled": routing},
		"channelEgress":     channelEgress,
		"controlPlaneAudit": map[string]any{"enabled": false, "contentEncryptionSecretName": "occ-audit-content"},
	}
	if state.authenticatedOpenShell() {
		values["backend"] = map[string]any{"openshell": map[string]string{"clientSecretName": "openshell-client-tls"}}
	}
	if state.BrowserPort != 0 {
		consoleHost, agentDomain, _ := developmentBrowserHosts(state.Cluster)
		if err := writeDevelopmentTLS(state.directory, "browser", "OCC development browser CA", []string{consoleHost, "*." + agentDomain}); err != nil {
			return err
		}
		cert, err := os.ReadFile(filepath.Join(state.directory, "browser-tls.crt"))
		if err != nil {
			return err
		}
		key, err := os.ReadFile(filepath.Join(state.directory, "browser-tls.key"))
		if err != nil {
			return err
		}
		browserSecret := map[string]any{"apiVersion": "v1", "kind": "Secret", "metadata": kubernetesMetadata("occ-development-browser-tls", namespace, labels), "stringData": map[string]string{"tls.crt": string(cert), "tls.key": string(key)}}
		if err := r.writeAndApply(ctx, state, "browser-tls", browserSecret); err != nil {
			return err
		}
		values["auth"] = map[string]string{"baseUrl": developmentBrowserOrigin(consoleHost, state.BrowserPort)}
		values["agentNativeAdmin"] = map[string]any{"enabled": routing, "domain": agentDomain}
	}
	if state.openShellExternal != nil {
		openshell := map[string]any{
			"oidcSecretName": "occ-openshell-oidc",
			"oidcSecretKey":  "client-secret",
			"oidcFilePath":   openShellClientSecretContainerPath,
		}
		if state.openShellExternal.caPath != "" {
			openshell["caSecretName"] = "occ-openshell-ca"
			openshell["caSecretKey"] = "ca.crt"
			openshell["caFilePath"] = openShellExternalCAKubernetesPath
		}
		values["backend"] = map[string]any{"openshell": openshell}
	}
	if routing {
		gatewayKey, err := randomDevelopmentSecret()
		if err != nil {
			return err
		}
		gatewaySecret := map[string]any{"apiVersion": "v1", "kind": "Secret", "metadata": kubernetesMetadata("occ-private-gateway-key", namespace, labels), "stringData": map[string]string{"occ": gatewayKey}}
		if err := r.writeAndApply(ctx, state, "gateway-api-key", gatewaySecret); err != nil {
			return err
		}
		explicitHostname := developmentRoutingHostname(state)
		effectiveHostname := explicitHostname
		if effectiveHostname == "" {
			effectiveHostname = developmentGatewayServiceName(namespace) + "." + developmentEnvoyNamespace + ".svc"
		}
		var extraLeaves []devtls.Leaf
		if state.SignIn == developmentSignInKeycloak {
			extraLeaves = append(extraLeaves, devtls.Leaf{
				Prefix:    "keycloak",
				Hostnames: []string{developmentKeycloakHost(state.Cluster)},
			})
		}
		if err := r.ensureDevelopmentGatewayTLS(ctx, state, namespace, effectiveHostname, extraLeaves...); err != nil {
			return err
		}

		private := map[string]any{
			"apiKeySecretName": "occ-private-gateway-key",
			"tlsMode":          "existingSecret",
			"tlsSecretName":    developmentGatewayTLSSecretName,
			"caSecretName":     developmentGatewayCASecretName,
			"caSecretKey":      developmentGatewayCASecretKey,
		}
		values["gatewayRouting"] = map[string]any{"enabled": true, "gatewayClassName": "eg", "private": private}
		if explicitHostname != "" {
			private["hostname"] = explicitHostname
		}
	}
	valuesData, err := json.Marshal(values)
	if err != nil {
		return err
	}
	valuesPath := filepath.Join(state.directory, "helm-values.json")
	if err := exclusiveWrite(valuesPath, valuesData, 0600); err != nil {
		return err
	}
	if err := r.helmUpgrade(ctx, state, valuesPath, timeout, "--install"); err != nil {
		return err
	}
	return r.installDevelopmentAPIProxy(ctx, state, controllerImage, timeout)
}

// helmUpgrade installs or upgrades the chart from one complete values file.
func (r *runner) helmUpgrade(ctx context.Context, state *developmentState, valuesPath string, timeout time.Duration, options ...string) error {
	chart, err := r.prepareDevelopmentChart(ctx, state)
	if err != nil {
		return err
	}
	args := append([]string{"upgrade"}, options...)
	args = append(args, "openclaw-enterprise", chart.ref)
	if chart.version != "" {
		args = append(args, "--version", chart.version)
	}
	args = append(args, "--namespace", state.PlatformNamespace, "--kubeconfig", filepath.Join(state.directory, "kubeconfig"), "--kube-context", "k3d-"+state.Cluster, "-f", valuesPath, "--wait", "--timeout", timeout.String())
	return r.run(ctx, "helm", args...)
}

// applyDevelopmentRestartEgress keeps the control plane connected after
// `k3d cluster stop` and `start` or a host reboot. The chart admits PostgreSQL
// and the Kubernetes API only as explicit /32 hosts, and both addresses can
// change on restart. This launcher-owned policy adds the same egress by
// PostgreSQL Pod label and by the owned k3d network subnet. The image upgrade
// helper's startup preflight Pods (component upgrade-preflight) check the
// candidate database and Compute as the API and worker do, so they get the
// same egress; without it a moved PostgreSQL Pod refuses every upgrade.
func (r *runner) applyDevelopmentRestartEgress(ctx context.Context, state *developmentState, clusterIP string, clusterPort int) error {
	subnet, err := r.developmentNodeSubnet(ctx, state, clusterIP)
	if err != nil {
		return fmt.Errorf("resolve k3d network subnet: %w", err)
	}
	namespace := state.PlatformNamespace
	labels := map[string]string{"app.kubernetes.io/managed-by": "openclaw-development"}
	components := func(values ...string) map[string]any {
		return map[string]any{
			"matchLabels":      map[string]string{"app.kubernetes.io/name": "openclaw-enterprise", "app.kubernetes.io/instance": "openclaw-enterprise"},
			"matchExpressions": []any{map[string]any{"key": "app.kubernetes.io/component", "operator": "In", "values": values}},
		}
	}
	policies := map[string]any{
		"apiVersion": "v1", "kind": "List", "items": []any{
			map[string]any{
				"apiVersion": "networking.k8s.io/v1", "kind": "NetworkPolicy", "metadata": kubernetesMetadata("openclaw-development-postgres-egress", namespace, labels),
				"spec": map[string]any{
					"podSelector": components("api", "worker", "initialization", "upgrade-preflight"), "policyTypes": []string{"Egress"},
					"egress": []any{map[string]any{
						"to":    []any{map[string]any{"podSelector": map[string]any{"matchLabels": map[string]string{"app": "postgres"}}}},
						"ports": []any{map[string]any{"protocol": "TCP", "port": 5432}},
					}},
				},
			},
			map[string]any{
				"apiVersion": "networking.k8s.io/v1", "kind": "NetworkPolicy", "metadata": kubernetesMetadata("openclaw-development-kubernetes-egress", namespace, labels),
				"spec": map[string]any{
					"podSelector": components("api", "worker", "initialization", "upgrade-preflight", "collector"), "policyTypes": []string{"Egress"},
					"egress": []any{map[string]any{
						"to":    []any{map[string]any{"ipBlock": map[string]string{"cidr": subnet}}},
						"ports": []any{map[string]any{"protocol": "TCP", "port": clusterPort}},
					}},
				},
			},
		},
	}
	return r.writeAndApply(ctx, state, "restart-egress", policies)
}

// developmentNodeSubnet returns the IPv4 subnet of the owned k3d network that
// contains the Kubernetes API endpoint. The engine may give the node a new
// address in that subnet when the cluster or host restarts.
func (r *runner) developmentNodeSubnet(ctx context.Context, state *developmentState, endpoint string) (string, error) {
	address, err := netip.ParseAddr(endpoint)
	if err != nil || !address.Is4() {
		return "", fmt.Errorf("Kubernetes API endpoint must be an IPv4 address")
	}
	data, err := r.output(ctx, r.engine, "network", "inspect", "k3d-"+state.Cluster)
	if err != nil {
		return "", err
	}
	// Docker reports IPAM.Config[].Subnet; Podman reports subnets[].subnet.
	var networks []struct {
		IPAM struct {
			Config []struct {
				Subnet string `json:"Subnet"`
			} `json:"Config"`
		} `json:"IPAM"`
		Subnets []struct {
			Subnet string `json:"subnet"`
		} `json:"subnets"`
	}
	if err := json.Unmarshal(data, &networks); err != nil || len(networks) != 1 {
		return "", fmt.Errorf("invalid k3d network information")
	}
	var subnets []string
	for _, entry := range networks[0].IPAM.Config {
		subnets = append(subnets, entry.Subnet)
	}
	for _, entry := range networks[0].Subnets {
		subnets = append(subnets, entry.Subnet)
	}
	for _, subnet := range subnets {
		prefix, err := netip.ParsePrefix(subnet)
		if err != nil || !prefix.Addr().Is4() || prefix != prefix.Masked() || !prefix.Contains(address) {
			continue
		}
		if prefix.Bits() < 16 {
			return "", fmt.Errorf("k3d network subnet %s is broader than /16", prefix)
		}
		return prefix.String(), nil
	}
	return "", fmt.Errorf("k3d network k3d-%s has no IPv4 subnet containing the Kubernetes API endpoint", state.Cluster)
}

func (r *runner) waitPodSucceeded(ctx context.Context, namespace, name string, timeout time.Duration) error {
	return poll(ctx, timeout, func(ctx context.Context) (bool, error) {
		phase, err := r.output(ctx, "kubectl", "-n", namespace, "get", "pod", name, "-o", "jsonpath={.status.phase}")
		if err != nil {
			return false, nil
		}
		if string(phase) == "Failed" {
			return false, fmt.Errorf("Pod %s failed", name)
		}
		return string(phase) == "Succeeded", nil
	})
}

func (r *runner) installDevelopmentAPIProxy(ctx context.Context, state *developmentState, controllerImage string, timeout time.Duration) error {
	namespace := state.PlatformNamespace
	labels := map[string]string{"app.kubernetes.io/name": "occ-kubernetes-dev-client", "app.kubernetes.io/managed-by": "openclaw-development"}
	if state.SandboxDriver != "openshell" {
		bindings := map[string]any{"apiVersion": "v1", "kind": "List", "items": developmentTenantBindings(namespace, "", labels)}
		if err := r.writeAndApply(ctx, state, "development-tenant-access", bindings); err != nil {
			return err
		}
	}
	probePort := "http"
	if state.BrowserPort != 0 {
		// A TCP probe closes before the TLS handshake, so it never dials OCC.
		// Probing HTTP can leave a connection tracking entry for a removed API
		// Pod that misroutes a later request when the source port is reused.
		probePort = "https"
	}
	proxy := map[string]any{
		"apiVersion": "apps/v1", "kind": "Deployment", "metadata": kubernetesMetadata("occ-development-api-proxy", namespace, labels),
		"spec": map[string]any{
			"replicas": 1, "selector": map[string]any{"matchLabels": labels},
			"template": map[string]any{"metadata": map[string]any{"labels": labels}, "spec": map[string]any{
				"automountServiceAccountToken": false,
				"securityContext":              map[string]any{"runAsNonRoot": true, "runAsUser": 1000, "runAsGroup": 1000, "seccompProfile": map[string]string{"type": "RuntimeDefault"}},
				"containers": []any{map[string]any{
					"name": "proxy", "image": controllerImage, "imagePullPolicy": "Never",
					"command":         []string{"node", "-e", "const net=require('node:net');net.createServer(c=>{const u=net.connect(8080,'openclaw-enterprise-api');c.pipe(u);u.pipe(c);const close=()=>{c.destroy();u.destroy()};c.on('error',close);u.on('error',close)}).listen(8080,'0.0.0.0')"},
					"ports":           []any{map[string]any{"name": "http", "containerPort": 8080}},
					"readinessProbe":  map[string]any{"tcpSocket": map[string]any{"port": probePort}, "periodSeconds": 2},
					"securityContext": map[string]any{"allowPrivilegeEscalation": false, "capabilities": map[string]any{"drop": []string{"ALL"}}},
					"resources":       map[string]any{"requests": map[string]string{"cpu": "25m", "memory": "32Mi"}, "limits": map[string]string{"cpu": "250m", "memory": "128Mi"}},
				}},
			}},
		},
	}
	if state.BrowserPort != 0 {
		podSpec := proxy["spec"].(map[string]any)["template"].(map[string]any)["spec"].(map[string]any)
		podSpec["securityContext"].(map[string]any)["fsGroup"] = 1000
		container := podSpec["containers"].([]any)[0].(map[string]any)
		container["command"] = []string{"node", "-e", `const net=require('node:net');const tls=require('node:tls');const fs=require('node:fs');const proxy=c=>{const u=net.connect(8080,'openclaw-enterprise-api');c.pipe(u);u.pipe(c);const close=()=>{c.destroy();u.destroy()};c.on('error',close);u.on('error',close)};net.createServer(proxy).listen(8080,'0.0.0.0');tls.createServer({key:fs.readFileSync('/run/occ-browser/tls.key'),cert:fs.readFileSync('/run/occ-browser/tls.crt'),minVersion:'TLSv1.2'},proxy).listen(8443,'0.0.0.0')`}
		container["ports"] = append(container["ports"].([]any), map[string]any{"name": "https", "containerPort": 8443})
		container["volumeMounts"] = []any{map[string]any{"name": "browser-tls", "mountPath": "/run/occ-browser", "readOnly": true}}
		podSpec["volumes"] = []any{map[string]any{"name": "browser-tls", "secret": map[string]any{"secretName": "occ-development-browser-tls", "defaultMode": 288}}}
	}
	if err := r.writeAndApply(ctx, state, "api-proxy", proxy); err != nil {
		return err
	}
	service := map[string]any{
		"apiVersion": "v1", "kind": "Service", "metadata": kubernetesMetadata("occ-development-api", namespace, labels),
		"spec": map[string]any{"type": "NodePort", "selector": labels, "ports": []any{map[string]any{"name": "http", "port": 8080, "targetPort": "http", "nodePort": developmentAPINodePort}}},
	}
	if state.BrowserPort != 0 {
		spec := service["spec"].(map[string]any)
		spec["ports"] = append(spec["ports"].([]any), map[string]any{"name": "https", "port": 8443, "targetPort": "https", "nodePort": 30081})
	}
	if err := r.writeAndApply(ctx, state, "api-proxy-service", service); err != nil {
		return err
	}
	if state.SandboxDriver != "openshell" {
		return r.run(ctx, "kubectl", "-n", namespace, "rollout", "status", "deployment/occ-development-api-proxy", "--timeout", timeout.String())
	}
	networkPolicies := developmentOpenShellNetworkPolicies(state, namespace, labels)
	if err := r.writeAndApply(ctx, state, "openshell-network-policies", networkPolicies); err != nil {
		return err
	}
	return r.run(ctx, "kubectl", "-n", namespace, "rollout", "status", "deployment/occ-development-api-proxy", "--timeout", timeout.String())
}

// developmentOpenShellNetworkPolicies admits only the OCE clients and Agent
// Gateways that use the Kubernetes-only profile's OpenShell gateway. An external
// gateway is admitted by its translated exact addresses; it has no in-cluster
// Pods, so the gateway ingress policy does not apply.
func developmentOpenShellNetworkPolicies(state *developmentState, namespace string, labels map[string]string) map[string]any {
	// The worker provisions Sandboxes; the API registers credential sources.
	controlPlaneClients := map[string]any{
		"matchLabels": map[string]string{
			"app.kubernetes.io/name":     "openclaw-enterprise",
			"app.kubernetes.io/instance": "openclaw-enterprise",
		},
		"matchExpressions": []any{map[string]any{
			"key": "app.kubernetes.io/component", "operator": "In", "values": []string{"api", "worker"},
		}},
	}
	gatewayLabels := map[string]string{
		"app.kubernetes.io/name":     "openshell",
		"app.kubernetes.io/instance": openShellGatewayService,
	}
	port := []any{map[string]any{"protocol": "TCP", "port": 8080}}
	controlPlaneEgressTargets := []any{map[string]any{"podSelector": map[string]any{"matchLabels": gatewayLabels}}}
	gatewayPort := port
	controlPlaneEgress := []any{map[string]any{"to": controlPlaneEgressTargets, "ports": gatewayPort}}
	if state.openShellExternal != nil {
		controlPlaneEgressTargets = make([]any, 0, len(state.openShellExternal.addresses))
		for _, cidr := range state.openShellExternal.addresses {
			controlPlaneEgressTargets = append(controlPlaneEgressTargets, map[string]any{"ipBlock": map[string]any{"cidr": cidr}})
		}
		controlPlaneEgress = []any{map[string]any{
			"to":    controlPlaneEgressTargets,
			"ports": []any{map[string]any{"protocol": "TCP", "port": state.openShellExternal.port}},
		}}
		// The API and worker exchange client credentials with the issuer before any
		// gateway RPC; a distinct IdP host or port needs its own translated allowance.
		tokenTargets := make([]any, 0, len(state.openShellExternal.tokenAddresses))
		for _, cidr := range state.openShellExternal.tokenAddresses {
			tokenTargets = append(tokenTargets, map[string]any{"ipBlock": map[string]any{"cidr": cidr}})
		}
		controlPlaneEgress = append(controlPlaneEgress, map[string]any{
			"to":    tokenTargets,
			"ports": []any{map[string]any{"protocol": "TCP", "port": state.openShellExternal.tokenPort}},
		})
	}
	items := []any{
		map[string]any{
			"apiVersion": "networking.k8s.io/v1", "kind": "NetworkPolicy", "metadata": kubernetesMetadata("openclaw-enterprise-openshell-egress", namespace, labels),
			"spec": map[string]any{
				"podSelector": controlPlaneClients,
				"policyTypes": []string{"Egress"},
				"egress":      controlPlaneEgress,
			},
		},
	}
	if state.openShellExternal == nil {
		items = append(items, map[string]any{
			"apiVersion": "networking.k8s.io/v1", "kind": "NetworkPolicy", "metadata": kubernetesMetadata("openclaw-development-openshell-ingress", namespace, labels),
			"spec": map[string]any{
				"podSelector": map[string]any{"matchLabels": gatewayLabels},
				"policyTypes": []string{"Ingress"},
				"ingress": []any{map[string]any{
					"from": []any{
						map[string]any{"podSelector": controlPlaneClients},
						// Dedicated Agent Gateways reach OpenShell-exposed Harness endpoints
						// through this relay.
						map[string]any{
							"namespaceSelector": map[string]any{
								"matchExpressions": []any{map[string]any{"key": "openclaw.dev/gateway-namespace", "operator": "Exists"}},
							},
							"podSelector": map[string]any{"matchLabels": map[string]string{
								"app.kubernetes.io/managed-by": "openclaw-enterprise",
								"openclaw.dev/workload-role":   "gateway",
							}},
						},
					},
					"ports": port,
				}},
			},
		})
	}
	networkPolicies := map[string]any{
		"apiVersion": "v1", "kind": "List", "items": items,
	}
	return networkPolicies
}

// Bind workload access only in the initial OCE tenant Namespace, never in the
// separate Namespace that OpenShell creates for its Workspace.
func (r *runner) configureManagedOpenShellTenant(ctx context.Context, state *developmentState, tenant, namespaceID string, timeout time.Duration) error {
	digest := fmt.Sprintf("%x", sha256.Sum256([]byte(namespaceID)))
	if tenant != "oce-"+digest[:15] {
		return fmt.Errorf("the bootstrap Kubernetes Namespace does not match its OCE Namespace ID")
	}
	// The chart renders the Worker's Namespace rules. A direct patch would take
	// their ownership from Helm, so a later upgrade would conflict or restore
	// cluster-wide writes. The saved value keeps the limit in every upgrade.
	valuesPath := filepath.Join(state.directory, "helm-values.json")
	data, err := os.ReadFile(valuesPath)
	if err != nil {
		return err
	}
	var values map[string]any
	if err := json.Unmarshal(data, &values); err != nil {
		return err
	}
	values["namespaceWorker"] = map[string]string{"tenantNamespace": tenant}
	data, err = json.Marshal(values)
	if err != nil {
		return err
	}
	if err := replaceDevelopmentFile(valuesPath, data); err != nil {
		return err
	}
	if err := r.helmUpgrade(ctx, state, valuesPath, timeout); err != nil {
		return err
	}
	if err := r.verifyWorkerNamespaceWriteLimit(ctx, tenant); err != nil {
		return err
	}
	labels := map[string]string{"app.kubernetes.io/managed-by": "openclaw-development"}
	items := developmentTenantBindings(state.PlatformNamespace, tenant, labels)
	// The supervisor policies select the gateway's managed workspace namespaces
	// by its Kubernetes driver identity; an external gateway may use any ID and
	// runs no local management Pods to admit.
	gatewayID := openShellGatewayService
	localGatewayPods := true
	if state.openShellExternal != nil {
		gatewayID = state.openShellExternal.gatewayID
		localGatewayPods = false
	}
	items = append(items, developmentManagedSupervisorPolicies(state.PlatformNamespace, state.PlatformNamespace, tenant, gatewayID, localGatewayPods, nil)...)
	if state.openShellExternal != nil {
		items = append(items, openShellExternalHarnessEgressPolicy(state.openShellExternal, tenant, labels))
	}
	return r.writeAndApply(ctx, state, "managed-openshell-tenant-access", map[string]any{"apiVersion": "v1", "kind": "List", "items": items})
}

// A selected chart from before namespaceWorker.tenantNamespace accepts the value
// and still renders cluster-wide Namespace writes.
func (r *runner) verifyWorkerNamespaceWriteLimit(ctx context.Context, tenant string) error {
	data, err := r.output(ctx, "kubectl", "get", "clusterrole/openclaw-enterprise-openclaw-namespace-worker", "-o", "json")
	if err != nil {
		return err
	}
	var role struct {
		Rules []struct {
			Resources     []string `json:"resources"`
			ResourceNames []string `json:"resourceNames"`
			Verbs         []string `json:"verbs"`
		} `json:"rules"`
	}
	if err := json.Unmarshal(data, &role); err != nil {
		return fmt.Errorf("invalid Worker Namespace ClusterRole: %w", err)
	}
	for _, rule := range role.Rules {
		if !slices.Contains(rule.Resources, "namespaces") && !slices.Contains(rule.Resources, "*") {
			continue
		}
		for _, verb := range rule.Verbs {
			if verb == "get" || verb == "list" {
				continue
			}
			if (verb != "patch" && verb != "delete") || !slices.Equal(rule.ResourceNames, []string{tenant}) {
				return fmt.Errorf("the selected Helm chart does not limit Worker Namespace writes to the bootstrap Namespace; select a chart that supports namespaceWorker.tenantNamespace")
			}
		}
	}
	return nil
}

func developmentTenantBindings(platform, tenant string, labels map[string]string) []any {
	var items []any
	for _, binding := range []struct{ name, suffix, account string }{
		{"worker", "worker", "worker"},
		{"configuration", "configuration", "api"},
		{"secrets", "api", "api"},
	} {
		name := "openclaw-development-tenant-" + binding.name
		item := developmentClusterRoleBinding(name, "openclaw-enterprise-openclaw-tenant-"+binding.suffix, platform, "openclaw-enterprise-"+binding.account, labels)
		if tenant != "" {
			item["kind"] = "RoleBinding"
			item["metadata"] = kubernetesMetadata(name, tenant, labels)
		}
		items = append(items, item)
	}
	return items
}

func developmentClusterRoleBinding(name, role, namespace, account string, labels map[string]string) map[string]any {
	return map[string]any{
		"apiVersion": "rbac.authorization.k8s.io/v1", "kind": "ClusterRoleBinding",
		"metadata": map[string]any{"name": name, "labels": labels},
		"roleRef":  map[string]string{"apiGroup": "rbac.authorization.k8s.io", "kind": "ClusterRole", "name": role},
		"subjects": []any{map[string]string{"kind": "ServiceAccount", "name": account, "namespace": namespace}},
	}
}

func (r *runner) waitKubernetesAPI(ctx context.Context, url string, timeout time.Duration) error {
	client := &http.Client{Timeout: 3 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return poll(ctx, timeout, func(ctx context.Context) (bool, error) {
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, url+"/api/auth/session", nil)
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

func (r *runner) copyAndVerifyKubernetesKey(ctx context.Context, state *developmentState, controllerImage, url string, timeout time.Duration) (string, *occclient.Client, error) {
	return r.verifyBootstrapKey(ctx, state, url)
}
