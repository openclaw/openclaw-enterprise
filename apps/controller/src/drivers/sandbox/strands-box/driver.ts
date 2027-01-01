import { destinationLimits } from "../../compute/kubernetes/sandbox-destinations.ts";
import type { X509Certificate } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  ApiException,
  KubernetesObjectApi,
  PatchStrategy,
  type KubernetesObject,
} from "@kubernetes/client-node";
import {
  ConfigurationValidationError,
  ANY_EXECUTABLE,
  validateSandboxNetworkGrants,
  validatePublicOnlyAdditions,
  SandboxNetworkPolicyConfiguration,
  requireConfiguration,
  validateSandboxDeploymentNetworkGrants,
  type AgentRevision,
  type AgentWorkloadIdentity,
  type CredentialDeploymentConfiguration,
  type CredentialDeploymentContext,
  type CredentialDeploymentTarget,
  type CredentialProjection,
  type OpenClawConfigurationDocument,
  type OpenClawConfigurationValue,
  type RepositoryNetworkPolicy,
  type RevisionHarnessDescriptor,
  type SandboxDriver,
  type SandboxHarnessContext,
  type SandboxHarnessEndpoint,
  type SandboxHarnessObservation,
  type SandboxHarnessStatus,
  type SandboxHarnessStatusContext,
  type SandboxLogContext,
  type SandboxNamespaceContext,
  type SandboxNetworkPolicyDefault,
  type SandboxPolicyObservation,
  type SandboxPolicySnapshot,
  type SandboxResourceRef,
} from "@openclaw-enterprise/contracts";
import {
  type DedicatedModelDelivery,
  DependencyUnavailableError,
  SandboxNetworkPolicyConflictError,
  SandboxRevisionUnsupportedError,
  SandboxWorkspaceSetupRefusedError,
  TransientDependencyError,
} from "@openclaw-enterprise/occ";
import { asRecord, immutableCopy, sha256Hex } from "@openclaw-enterprise/utils";
import type {
  KubernetesGatewayRoutingOptions,
  KubernetesWorkloadPeer,
  StockKubernetesNamespace,
} from "../../compute/kubernetes/index.ts";
import { validateClusterExclusions } from "../../compute/kubernetes/channel-egress-policy.ts";
import {
  ordinaryDefaults,
  strandsBoxDefaults,
  executionGrants,
  overlaps,
  PUBLIC_GIT,
} from "./network.ts";
import { managedNamespaceName } from "../../compute/kubernetes/namespace-name.ts";
import {
  currentComputeAbortSignal,
  withComputeAbortSignal,
} from "../../compute/operation-context.ts";
import { requireWorkspaceSetupConfiguration } from "../../compute/workspace-setup-runtime.ts";
import { stockCredentialProjection } from "../../credential-proxy/strands-box/driver.ts";
import type { KubernetesAuthentication } from "../../kubernetes/authentication.ts";
import {
  createKubernetesClientConfiguration,
  createKubernetesObjectClient,
  requireGuardedCreate,
} from "../../kubernetes/client.ts";
import { KubernetesRequestTimeout, kubernetesRequest } from "../../kubernetes/request.ts";
import {
  awaitingLauncher,
  listenerCertificate,
  livePod,
  observeExecution,
  observeHarnessState,
  podReady,
  probeReadiness,
  resolveRenewalPod,
} from "./listener.ts";
import {
  compileStockPolicy,
  hasStrandsBoxPublicGitReads,
  STOCK_RESPONSES_MATCH,
  STRANDS_BOX_PUBLIC_GIT_READ_RULE_NAME,
  strandsBoxPublicGitReadRule,
  validateStockRevision,
} from "./model.ts";
import { configurationSchema, type StrandsBoxOptions, validateConfiguration } from "./options.ts";
import {
  api,
  type ExecutionContext,
  harnessResourceRef,
  HASH,
  MANAGED,
  namespaceIsAbsent,
  owned,
  OWNER,
  PROJECTION_ANNOTATION,
  read,
  revisionLabels,
} from "./ownership.ts";
import {
  cleanupHarnessResources,
  gatewayRoute,
  harnessServiceAddress,
  provisionHarnessResources,
  refreshRetainedPolicy,
  transportCredential,
} from "./provisioning.ts";
import { executionRelease, launcherStatus, verifyExecutionRelease } from "./release.ts";
import {
  strandsBoxStaticNetworkPolicySpec,
  type StrandsBoxGateway,
  type AgentMetadataCaller,
} from "./resources.ts";

export { configurationSchema, validateConfiguration, type StrandsBoxOptions } from "./options.ts";

type MaterialObserver = (
  context: CredentialDeploymentContext,
  expected: CredentialDeploymentConfiguration,
  target: Awaited<ReturnType<StrandsBoxSandboxDriver["stagedTarget"]>>,
) => Promise<{ current: boolean; requireOwner: () => undefined } | undefined>;

function deploymentDefaults(
  options: Readonly<StrandsBoxOptions>,
  managed: boolean,
  defaults: readonly SandboxNetworkPolicyDefault[] | undefined,
  excludedCidrs: readonly string[],
): OpenClawConfigurationDocument {
  const configured = strandsBoxDefaults(options.policy.networkPolicies);
  let routes;
  try {
    routes = ordinaryDefaults(configured, excludedCidrs);
  } catch {
    throw new ConfigurationValidationError([
      {
        path: "/policy/networkPolicies",
        code: "INVALID_VALUE",
        message: "Remove protected cluster addresses from Strands Box network policies.",
      },
    ]);
  }
  if (
    options.kubernetes.stockLauncher &&
    routes.some((route) => overlaps(route, STOCK_RESPONSES_MATCH))
  ) {
    throw new ConfigurationValidationError([
      {
        path: "/policy/networkPolicies",
        code: "INVALID_VALUE",
        message: "Remove the ordinary rule overlapping the stock model's protected port.",
      },
    ]);
  }
  if (defaults !== undefined && !defaults.includes("github-public-git")) {
    return configured;
  }
  if (
    !managed ||
    Object.hasOwn(configured, STRANDS_BOX_PUBLIC_GIT_READ_RULE_NAME) ||
    routes.some((route) => overlaps(route, PUBLIC_GIT))
  ) {
    if (defaults !== undefined) {
      throw new ConfigurationValidationError([
        {
          path: `/sandboxNetworkPolicyDefaults/${defaults.indexOf("github-public-git")}`,
          code: "INVALID_VALUE",
          message:
            "github-public-git requires managed stock Strands Box with its Credential Proxy and no conflicting rule name or github.com:443 destination.",
        },
      ]);
    }
    return configured;
  }
  return { ...configured, [STRANDS_BOX_PUBLIC_GIT_READ_RULE_NAME]: strandsBoxPublicGitReadRule() };
}

export const configurationContributions = Object.freeze([SandboxNetworkPolicyConfiguration]);

export class StrandsBoxSandboxDriver implements SandboxDriver {
  static readonly configurationContributions = configurationContributions;
  private observeMaterial?: MaterialObserver;

  bindMaterialObserver(observe: MaterialObserver) {
    this.observeMaterial = observe;
    return () => this.observeMaterial === observe;
  }

  static readonly configurationSchema = configurationSchema;
  static readonly validateConfiguration = validateConfiguration;
  readonly capability = "sandbox" as const;
  readonly facets = Object.freeze(["networking", "filesystem", "process"] as const);
  readonly supportsHarnessExecutionMode = Object.freeze({
    openclaw: Object.freeze({
      embedded: Object.freeze({
        supported: false,
        reason: "Strands Box requires dedicated Codex.",
      }),
      dedicated: Object.freeze({
        supported: false,
        reason: "Strands Box requires dedicated Codex.",
      }),
    }),
  });
  readonly implementation = "strands-box";
  readonly workloadIdentity?: AgentWorkloadIdentity;
  private readonly agentMetadata?: AgentMetadataCaller;
  readonly maintenanceIntervalMs = 60_000;
  readonly harnessHome = "/home/node";
  readonly id: string;
  private readonly options: StrandsBoxOptions;
  private readonly defaults: OpenClawConfigurationDocument;
  private readonly excludedCidrs: readonly string[];
  private readonly routing: KubernetesGatewayRoutingOptions;
  private readonly dns: KubernetesWorkloadPeer;
  private readonly authentication: KubernetesAuthentication;
  private observer: Promise<KubernetesObjectApi> | undefined;
  readonly networkPolicy = Object.freeze({
    distinguishesExecutable: false,
    wildcards: true,
    portRanges: true,
    live: false,
  });
  readonly admitRepositoryNetworkPolicy?: NonNullable<
    SandboxDriver["admitRepositoryNetworkPolicy"]
  >;
  readonly observeNetworkPolicy?: NonNullable<SandboxDriver["observeNetworkPolicy"]>;

  get modelDelivery(): DedicatedModelDelivery {
    if (!this.options.kubernetes.stockLauncher) {
      return "direct";
    }
    return this.managedNamespace ? "proxy" : "interceptor";
  }

  readonly managedNamespace: string | undefined;
  private readonly stockNamespace: StockKubernetesNamespace | undefined;

  get deploymentNetworkGrantsEnabled(): boolean {
    return this.options.policy.deploymentNetworkGrants !== false;
  }

  get publicGitReadsEnabled(): boolean {
    return hasStrandsBoxPublicGitReads(this.defaults);
  }

  get stockPolicyCapabilities() {
    return {
      defaults: ordinaryDefaults(this.defaults, this.excludedCidrs),
      excludedCidrs: this.excludedCidrs,
    };
  }

  constructor(
    options: StrandsBoxOptions,
    selection: {
      readonly managed?: boolean;
      readonly agentMetadata?: AgentMetadataCaller;
      readonly excludedCidrs: readonly string[];
      readonly id: string;
      readonly authentication: KubernetesAuthentication;
      readonly dns: KubernetesWorkloadPeer;
      readonly routing: KubernetesGatewayRoutingOptions;
      readonly sandboxNetworkPolicyDefaults?: readonly SandboxNetworkPolicyDefault[];
      readonly stockNamespace?: StockKubernetesNamespace | undefined;
    },
  ) {
    requireConfiguration(StrandsBoxSandboxDriver, options);
    this.options = immutableCopy(options);
    this.stockNamespace = selection.stockNamespace;
    validateClusterExclusions(selection.excludedCidrs);
    this.excludedCidrs = immutableCopy([...selection.excludedCidrs].sort());
    this.routing = immutableCopy(selection.routing);
    this.dns = immutableCopy(selection.dns);
    this.id = selection.id;
    this.authentication = immutableCopy(selection.authentication);
    const launcher = options.kubernetes.stockLauncher;
    if (launcher && selection.agentMetadata) {
      this.agentMetadata = immutableCopy(selection.agentMetadata);
      this.workloadIdentity = {
        verifyExecution: async ({ revision, installationId, trustDomain, signal }) => {
          if (revision.sandboxDriverId !== this.id || revision.harness.mode !== "dedicated") {
            return;
          }
          const namespace = { id: revision.namespaceId, name: launcher.namespace };
          const { podUid } = await observeExecution(
            this.id,
            () => this.observerClient(),
            { namespace, revision, signal },
            true,
          );
          if (!podUid) {
            return;
          }
          // One dedicated workload. SPIRE restricts issuance to its trusted companion.
          return {
            assignmentId: podUid,
            instanceId: podUid,
            workloadSpiffeId: `spiffe://${trustDomain}/occ/${installationId}/pod/${podUid}`,
          };
        },
      };
    }
    if (selection.managed && !launcher) {
      throw new Error("drivers.credential_proxy is incompatible with the selected Sandbox.");
    }
    this.defaults = immutableCopy(
      deploymentDefaults(
        options,
        Boolean(selection.managed),
        selection.sandboxNetworkPolicyDefaults,
        this.excludedCidrs,
      ),
    );
    this.managedNamespace = selection.managed ? launcher!.namespace : undefined;
    if (this.managedNamespace) {
      this.admitRepositoryNetworkPolicy = (
        policy: RepositoryNetworkPolicy,
        network: SandboxPolicySnapshot,
        scope,
      ) => {
        if (
          !Array.isArray(policy.grants) ||
          !isDeepStrictEqual(
            network,
            this.admitNetworkPolicy(network.additions, network.version, undefined, scope),
          )
        ) {
          throw new Error(
            "Staged Box requires its admitted network baseline for repository grants.",
          );
        }
        return network.defaults;
      };
      this.observeNetworkPolicy = (context, snapshot) =>
        this.stagedNetworkPolicy(context, snapshot);
    }
  }

  readonly admitNetworkPolicy: NonNullable<SandboxDriver["admitNetworkPolicy"]> = (
    additions,
    version,
    defaults,
    scope,
  ) => {
    const deploymentGrants = scope?.deploymentGrants ?? [];
    validateSandboxDeploymentNetworkGrants(deploymentGrants);
    validateSandboxNetworkGrants(additions);
    const publicOnly = scope?.publicOnlyAdditions
      ? { publicOnlyAdditions: scope.publicOnlyAdditions }
      : {};
    validatePublicOnlyAdditions({ additions, ...publicOnly });
    const { allowsHost } = destinationLimits(this.excludedCidrs);
    const resolvedDefaults = defaults === undefined ? this.defaults : defaults;
    const ordinary = ordinaryDefaults(resolvedDefaults, this.excludedCidrs);
    const hasPublicGit = hasStrandsBoxPublicGitReads(resolvedDefaults);
    if (!this.managedNamespace) {
      if (hasPublicGit || deploymentGrants.length || scope?.repositoryCredentials) {
        throw new SandboxNetworkPolicyConflictError("Repository grants require managed stock Box.");
      }
      if (
        this.options.kubernetes.stockLauncher &&
        [...ordinary, ...additions].some((route) => overlaps(route, STOCK_RESPONSES_MATCH))
      ) {
        throw new SandboxNetworkPolicyConflictError(
          "An ordinary rule cannot cover the dedicated-key stock model port.",
          "/additions",
        );
      }
    }
    const conflict = additions.findIndex(
      (grant) =>
        ((hasPublicGit || scope?.repositoryCredentials) && overlaps(grant, PUBLIC_GIT)) ||
        (scope?.repositoryCredentials &&
          overlaps(grant, { ...PUBLIC_GIT, host: "api.github.com" })),
    );
    if (conflict >= 0) {
      throw new SandboxNetworkPolicyConflictError(
        `Grant ${additions[conflict]!.id} conflicts with protected GitHub access on port 443. Remove or narrow the grant.`,
        `/additions/${conflict}`,
      );
    }
    if (
      !Number.isSafeInteger(version) ||
      version < 1 ||
      deploymentGrants.some(
        (grant) =>
          grant.binary !== ANY_EXECUTABLE ||
          !allowsHost(grant.host) ||
          grant.ports.some(({ from, to }) => from !== 443 || to !== 443) ||
          (hasPublicGit && overlaps(grant, PUBLIC_GIT)),
      ) ||
      additions.some((grant) => grant.binary !== ANY_EXECUTABLE || !allowsHost(grant.host)) ||
      [...ordinary, ...additions].some(
        (grant) =>
          (hasPublicGit && overlaps(grant, PUBLIC_GIT)) ||
          deploymentGrants.some((route) => overlaps(grant, route)),
      )
    ) {
      throw new Error("Strands Box needs whole-Agent rules that do not overlap protected routes.");
    }
    return immutableCopy({
      driverId: this.id,
      implementation: this.implementation,
      version,
      defaults: resolvedDefaults,
      additions,
      ...publicOnly,
      ...(deploymentGrants.length && { deploymentGrants }),
    });
  };

  configureAgent(
    configuration: Readonly<OpenClawConfigurationDocument>,
    harness: Readonly<RevisionHarnessDescriptor>,
  ): OpenClawConfigurationDocument {
    this.requireHarness(harness);
    function object(value: unknown): Record<string, OpenClawConfigurationValue> {
      if (value === undefined) {
        return {};
      }
      const record = asRecord(value);
      if (!record) {
        throw new SandboxRevisionUnsupportedError(
          "SANDBOX_HARNESS_UNSUPPORTED",
          "Strands Box requires object-shaped Codex configuration.",
        );
      }
      return record as Record<string, OpenClawConfigurationValue>;
    }
    const plugins = object(configuration.plugins);
    const entries = object(plugins.entries);
    const codex = object(entries.codex);
    const config = object(codex.config);
    // The Gateway authenticates directly to the Strands listener. Custom headers
    // can change the TLS hostname or override its Authorization header.
    const {
      networkProxy: _networkProxy,
      headers: _headers,
      mode,
      ...appServer
    } = object(config.appServer);
    // Box owns process, filesystem and network isolation. A native proxy or
    // workspace-write profile would require a second, unavailable sandbox.
    // Preserve the admitted approval policy and keep its reviewer human-owned.
    return immutableCopy({
      ...configuration,
      plugins: {
        ...plugins,
        entries: {
          ...entries,
          codex: {
            ...codex,
            enabled: true,
            config: {
              ...config,
              appServer: {
                ...appServer,
                // Match the Dedicated Codex preset when the caller omits its mode.
                mode: mode === undefined ? "guardian" : mode,
                // Use the Agent’s transport token only with the listener and
                // certificate that Compute supplies for this revision.
                transport: "websocket",
                url: "${APP_SERVER_URL}",
                authToken: "${APP_SERVER_TOKEN}",
                tlsPeerCertificate: "${OPENCLAW_HARNESS_TLS_PEER_CERTIFICATE}",
                sandbox: "danger-full-access",
                approvalsReviewer: "user",
              },
            },
          },
        },
      },
    });
  }

  private requireHarness(harness: Readonly<RevisionHarnessDescriptor>): void {
    if (harness.id !== "codex" || harness.mode !== "dedicated") {
      throw new SandboxRevisionUnsupportedError(
        "SANDBOX_HARNESS_UNSUPPORTED",
        "Strands Box currently requires dedicated Codex.",
      );
    }
  }

  harnessResource(
    context: Pick<SandboxHarnessContext, "namespace" | "revision">,
  ): SandboxResourceRef {
    return harnessResourceRef(this.id, context);
  }

  private async verifyStagedNamespace(
    namespaceId: string,
    client: KubernetesObjectApi,
    signal: AbortSignal,
  ) {
    const stock = this.stockNamespace;
    if (!stock) {
      return;
    }
    const observed = await withComputeAbortSignal(signal, () =>
      client.read({
        apiVersion: "v1",
        kind: "Namespace",
        metadata: { name: stock.namespaceName },
      }),
    );
    stock.verify(namespaceId, observed);
  }

  async stagedScope(namespaceId: string, signal: AbortSignal) {
    if (!namespaceId?.trim()) {
      throw new Error("Missing staged Box Namespace ID.");
    }
    const namespace = managedNamespaceName(namespaceId);
    const client = await this.observerClient();
    const isStockNamespace = this.stockNamespace?.matches(namespaceId, namespace) ?? false;
    if (isStockNamespace) {
      await this.verifyStagedNamespace(namespaceId, client, signal);
    }
    return {
      namespace,
      labels: { [MANAGED]: sha256Hex(this.id, 20), [OWNER]: namespaceId },
      client,
      isStockNamespace,
      verifyNamespace: (sig: AbortSignal) =>
        isStockNamespace ? this.verifyStagedNamespace(namespaceId, client, sig) : Promise.resolve(),
    };
  }

  async renewalPod(namespaceId: string, workload: KubernetesObject, signal: AbortSignal) {
    return resolveRenewalPod(this.id, () => this.observerClient(), namespaceId, workload, signal);
  }

  private observerClient(): Promise<KubernetesObjectApi> {
    if (this.observer !== undefined) {
      return this.observer;
    }
    const created = createKubernetesClientConfiguration(
      this.authentication,
      (message) => new Error(message),
    ).then(({ sdk, clientConfiguration }) =>
      createKubernetesObjectClient(sdk, clientConfiguration),
    );
    this.observer = created;
    // Clear a failed client setup so a transient initialization error does not
    // pin observeHarness to { state: "unknown" } until controller restart.
    created.catch(() => {
      if (this.observer === created) {
        this.observer = undefined;
      }
    });
    return created;
  }

  async observeHarness(context: SandboxLogContext): Promise<SandboxHarnessObservation> {
    return observeHarnessState(this.id, () => this.observerClient(), context);
  }

  async workspaceNodePeerLabels(
    context: SandboxNamespaceContext & { readonly revision: Readonly<AgentRevision> },
  ): Promise<Readonly<Record<string, string>> | undefined> {
    const ref = this.harnessResource(context);
    const deployment = await read(context, {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { namespace: ref.namespaceName, name: ref.resourceName },
    });
    if (!deployment) {
      return undefined;
    }
    owned(deployment, context.namespace.id, this.id);
    return this.labels(context);
  }

  async harnessPeerLabels(
    context: SandboxNamespaceContext & { readonly revision: Readonly<AgentRevision> },
  ): Promise<Readonly<Record<string, string>> | undefined> {
    return this.workspaceNodePeerLabels(context);
  }

  private labels(
    context: Pick<SandboxHarnessContext, "namespace" | "revision">,
  ): Readonly<Record<string, string>> {
    return revisionLabels(this.id, context);
  }

  validateWorkspaceSetup(
    harness: Readonly<RevisionHarnessDescriptor>,
    configuration: Readonly<OpenClawConfigurationDocument>,
  ): void {
    this.requireHarness(harness);
    requireWorkspaceSetupConfiguration(
      configuration,
      ["/home/node/.openclaw/workspace", "/home/node/workspace"],
      () =>
        new SandboxWorkspaceSetupRefusedError("Strands Box requires the prepared main workspace."),
    );
  }

  async provisionHarness(context: SandboxHarnessContext): Promise<SandboxResourceRef> {
    if (context.revision.credentialDeployment || this.managedNamespace) {
      throw new Error("Staged Box requires a held deployment.");
    }
    const saved = context.revision.sandboxPolicy;
    if (
      !saved ||
      !isDeepStrictEqual(
        saved,
        this.admitNetworkPolicy(saved.additions, saved.version, saved.defaults, saved),
      )
    ) {
      throw new SandboxRevisionUnsupportedError(
        "SANDBOX_HARNESS_UNSUPPORTED",
        "Strands Box requires the frozen network policy for this revision.",
      );
    }
    return this.provision(context);
  }

  async provisionStagedHarness(
    context: SandboxHarnessContext,
  ): Promise<CredentialDeploymentTarget> {
    this.requireStaged(context);
    await this.verifyStagedNamespace(context.namespace.id, api(context), context.signal);
    await this.provision(context);
    return (await this.stagedConfiguration(context)).targetRef;
  }

  requireStaged(context: CredentialDeploymentContext) {
    const { revision, namespace } = context;
    this.harnessResource(context);
    if (this.managedNamespace !== namespace.name) {
      throw new Error("Strands Box requires its configured managed Namespace.");
    }
    validateStockRevision(revision, this.stockPolicyCapabilities);
  }

  private async stagedConfiguration(
    context: ExecutionContext,
  ): Promise<CredentialDeploymentConfiguration> {
    this.requireStaged(context);
    const ref = this.harnessResource(context);
    const deployment = await read(context, {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name: ref.resourceName, namespace: ref.namespaceName },
    });
    if (
      !deployment?.metadata?.uid ||
      deployment.metadata.deletionTimestamp ||
      asRecord(asRecord(deployment)?.spec)?.replicas !== 1
    ) {
      throw new Error("Strands Box requires a single retained execution.");
    }
    owned(deployment, context.namespace.id, this.id);
    return {
      targetRef: {
        namespaceId: context.namespace.id,
        agentId: ref.agentId,
        revisionId: ref.revisionId,
        sandboxId: deployment.metadata.uid,
      },
      configurationId: context.revision.configurationId,
    };
  }

  /** Read-only. Never pin or adopt a replacement to answer a delivery/status request. */
  async stagedTarget(
    context: CredentialDeploymentContext,
    expected: CredentialDeploymentConfiguration,
  ) {
    const placed = { ...context, kubernetes: await this.observerClient() };
    if (!expected?.targetRef?.sandboxId) {
      throw new Error("Missing retained Box execution.");
    }
    return this.inspectLauncher(placed, expected);
  }

  private async inspectLauncher(
    context: ExecutionContext,
    expected?: CredentialDeploymentConfiguration,
  ) {
    await this.verifyStagedNamespace(context.namespace.id, api(context), context.signal);
    const current = await this.stagedConfiguration(context);
    if (
      expected &&
      (current.configurationId !== expected.configurationId ||
        !isDeepStrictEqual(current.targetRef, expected.targetRef))
    ) {
      throw new Error("Strands Box credential target changed.");
    }
    const ref = this.harnessResource(context);
    const certificate = await this.listenerCertificate(context, true);
    const pod = await livePod(this.id, context, current.targetRef.sandboxId);
    if (!pod.metadata.name || certificate.subject !== "CN=" + pod.metadata.uid) {
      throw new Error("A replacement Pod cannot inherit Box credentials.");
    }
    const config = await read(context, {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: ref.resourceName, namespace: ref.namespaceName },
    });
    const data = asRecord(asRecord(config)?.data);
    const policy = compileStockPolicy(
      context.revision.credentialDeployment!,
      undefined,
      context.revision.credentialSources,
      hasStrandsBoxPublicGitReads(context.revision.sandboxPolicy?.defaults),
      executionGrants(context.revision, this.excludedCidrs),
      this.excludedCidrs,
      !!this.agentMetadata,
    );
    if (
      !config ||
      config.metadata?.deletionTimestamp ||
      asRecord(config)?.immutable !== true ||
      data?.["policy.dw"] !== policy ||
      typeof data["box.toml"] !== "string" ||
      typeof data.transportRef !== "string"
    ) {
      throw new Error("Staged Box inputs differ from the reviewed policy.");
    }
    owned(config, context.namespace.id, this.id);
    const tokenRef = asRecord(JSON.parse(data.transportRef));
    if (typeof tokenRef?.name !== "string" || tokenRef.key !== "app-server-token") {
      throw new Error("Missing staged transport reference.");
    }
    const transportToken = await transportCredential(context, tokenRef.name, tokenRef.key);
    const address = await this.harnessServiceAddress(context, true);
    const report = await probeReadiness({ ...context, transportToken }, certificate, address).catch(
      (error: unknown) => {
        if (error instanceof TransientDependencyError) {
          awaitingLauncher();
        }
        throw error;
      },
    );
    const expectedSources = [
      ...new Set(context.revision.credentialDeployment!.bindings.map((b) => b.sourceRef.id)),
    ];
    const status = launcherStatus(report, expectedSources, policy, data["box.toml"]);
    return {
      client: api(context),
      verifyNamespace: () =>
        this.verifyStagedNamespace(context.namespace.id, api(context), context.signal),
      verifyTarget: async () => {
        if (!this.stockNamespace) {
          return;
        }
        await this.verifyStagedNamespace(context.namespace.id, api(context), context.signal);
        const live = await livePod(this.id, context, current.targetRef.sandboxId);
        if (live.metadata.uid !== pod.metadata.uid || live.metadata.name !== pod.metadata.name) {
          throw new Error("A replacement Pod cannot inherit Box credentials.");
        }
      },
      configuration: current,
      serving: report.state === "serving" && podReady(pod),
      hash: config.metadata?.annotations?.[HASH],
      port:
        typeof data["workload.json"] === "string"
          ? asRecord(JSON.parse(data["workload.json"]))?.port
          : undefined,
      name: ref.resourceName,
      namespace: ref.namespaceName,
      labels: this.labels(context),
      podName: pod.metadata.name,
      podUid: pod.metadata.uid,
      status,
    };
  }

  private async stagedNetworkPolicy(
    context: SandboxLogContext,
    snapshot: SandboxPolicySnapshot,
  ): Promise<SandboxPolicyObservation> {
    if (!isDeepStrictEqual(snapshot, context.revision.sandboxPolicy)) {
      throw new Error("Strands Box network policy changes require redeployment.");
    }
    const placed = { ...context, kubernetes: await this.observerClient() };
    const { status, configuration } = await this.inspectLauncher(placed);
    // Desired policy matched the immutable configuration. It is applied only
    // after the pinned launcher reports the measured contents of both files.
    return {
      matches: true,
      state: status ? "applied" : "pending",
      policyVersion: String(snapshot.version),
      resourceVersion: configuration.targetRef.sandboxId,
    };
  }

  /** Compute alone writes the release, after its authority check. The pinned
   * diagnostic port can report a challenge but never accepts a release. */
  private async preparedRelease(
    context: ExecutionContext,
    retained?: CredentialDeploymentConfiguration,
  ) {
    const target = await this.inspectLauncher(context, retained);
    const expected = target.configuration;
    if (!target.status) {
      awaitingLauncher();
    }
    const resource = executionRelease(target, target.status);
    const existing = await read(context, resource);
    if (existing) {
      owned(existing, context.namespace.id, this.id);
      verifyExecutionRelease(existing, resource);
    } else if (target.status.released) {
      throw new Error("Strands Box is missing its execution release.");
    }
    // Re-read both the projection and its owner after inspecting the release,
    // including recovery when an earlier CREATE may have succeeded.
    if (!this.observeMaterial) {
      throw new Error("Strands Box requires its paired credential delivery driver.");
    }
    const observed = await this.observeMaterial(context, expected, target);
    if (!observed) {
      awaitingLauncher();
    }
    if (!observed.current) {
      throw new Error("The projected Box credential version changed.");
    }
    return { target, resource, existing, requireOwner: observed.requireOwner };
  }

  /** Maintenance may refresh DNS on the owned policy. It cannot create resources or release a held launcher. */
  async maintainStagedHarness(
    context: ExecutionContext,
    expected: CredentialDeploymentConfiguration,
  ): Promise<boolean> {
    const { target, existing } = await this.preparedRelease(context, expected);
    if (
      !existing ||
      !target.serving ||
      !target.status?.released ||
      !target.hash ||
      typeof target.port !== "number"
    ) {
      return false;
    }
    await this.harnessServiceAddress(context, false, target.port);
    const ref = this.harnessResource(context);
    const networkPolicy = strandsBoxStaticNetworkPolicySpec(
      context,
      this.options,
      this.labels(context),
      this.dns,
      this.routing,
      target.port,
      true,
    );
    await refreshRetainedPolicy(
      {
        driverId: this.id,
        options: this.options,
        excludedCidrs: this.excludedCidrs,
        verifyBeforeWrite: this.stockNamespace
          ? (writeContext) =>
              this.verifyStagedNamespace(
                writeContext.namespace.id,
                api(writeContext),
                writeContext.signal,
              )
          : undefined,
      },
      context,
      ref,
      target.hash,
      networkPolicy,
    );
    return true;
  }

  async prepareStagedHarness(
    context: SandboxHarnessContext,
    projections: readonly CredentialProjection[],
  ): Promise<void> {
    this.requireStaged(context);
    const expected = context.revision.credentialDeployment!.bindings.map((binding) =>
      stockCredentialProjection(binding),
    );
    if (!isDeepStrictEqual(projections, expected)) {
      throw new Error("Box requires its own credential placeholder.");
    }
    await this.preparedRelease(context);
  }

  async activateStagedHarness(context: ExecutionContext): Promise<void> {
    const { target, resource, existing, requireOwner } = await this.preparedRelease(context);
    if (!existing) {
      // Create only. A lost reply is reconciled by the next activation pass.
      const dispatch = context.dispatchStagedWrite;
      if (!dispatch) {
        throw new DependencyUnavailableError("The Box release requires current Worker authority.");
      }
      const create = requireGuardedCreate(api(context));
      // Finish the Kubernetes reads before the Worker takes its handoff locks.
      // Its callback must start the write synchronously while authority is current.
      await create(resource, async (send) => {
        await target.verifyTarget();
        return dispatch(() => {
          context.signal.throwIfAborted();
          requireOwner();
          return send();
        });
      });
      // Only after the authorized CREATE succeeded: a refused or failed one throws above.
      await this.nudgeLauncher(target, "release", context.signal);
    }
  }

  /** Best effort after a write the held launcher waits for: the resync still delivers it. */
  async nudgeLauncher(
    target: {
      client: KubernetesObjectApi;
      namespace: string;
      podName: string;
      verifyNamespace?: () => Promise<void>;
    },
    projection: "material" | "release",
    signal?: AbortSignal,
  ): Promise<void> {
    const ownerSignal = currentComputeAbortSignal();
    const callerSignal =
      signal === undefined
        ? ownerSignal
        : ownerSignal === undefined || ownerSignal === signal
          ? signal
          : AbortSignal.any([ownerSignal, signal]);
    callerSignal?.throwIfAborted();
    try {
      if (this.stockNamespace) {
        if (!target.verifyNamespace) {
          throw new Error("Strands Box launcher nudge requires Namespace verification.");
        }
        await target.verifyNamespace();
      }
      // Under the shared Kubernetes request deadline and the owner's cancellation, so a
      // reply that never comes cannot hold the pass after the write it follows succeeded.
      const run = () =>
        kubernetesRequest(
          () =>
            target.client.patch(
              {
                apiVersion: "v1",
                kind: "Pod",
                metadata: {
                  name: target.podName,
                  namespace: target.namespace,
                  annotations: { [PROJECTION_ANNOTATION]: projection },
                },
              },
              undefined,
              undefined,
              undefined,
              undefined,
              PatchStrategy.MergePatch,
            ),
          {
            cancelled: (reason) => reason,
            timedOut: () => new KubernetesRequestTimeout("The launcher Pod patch timed out."),
            deadlineElapsed: () =>
              new KubernetesRequestTimeout("The launcher Pod patch was not sent."),
            failed: (error) => error,
          },
          { mutating: true },
        );
      await (callerSignal === undefined ? run() : withComputeAbortSignal(callerSignal, run));
    } catch {
      // A missing Pod, a refused or slow patch leaves delivery to the kubelet's resync.
    }
    callerSignal?.throwIfAborted();
  }

  private async provision(context: SandboxHarnessContext): Promise<SandboxResourceRef> {
    this.requireHarness(context.revision.harness);
    return provisionHarnessResources(
      {
        ...(this.agentMetadata && { agentMetadata: this.agentMetadata }),
        driverId: this.id,
        options: this.options,
        excludedCidrs: this.excludedCidrs,
        dns: this.dns,
        routing: this.routing,
        resolveGatewayRoute: (ctx) => this.gatewayRoute(ctx),
        verifyBeforeWrite: this.stockNamespace
          ? (writeContext) =>
              this.verifyStagedNamespace(
                writeContext.namespace.id,
                api(writeContext),
                writeContext.signal,
              )
          : undefined,
      },
      context,
    );
  }

  private gatewayRoute(context: SandboxHarnessContext): Promise<StrandsBoxGateway | undefined> {
    return gatewayRoute(this.routing, context);
  }

  private harnessServiceAddress(
    context: ExecutionContext & Partial<Pick<SandboxHarnessContext, "requirements">>,
    diagnostic: boolean,
    retainedPort?: number,
  ): Promise<string> {
    return harnessServiceAddress(this.id, context, diagnostic, retainedPort);
  }

  private listenerCertificate(
    context: ExecutionContext,
    readOnly = false,
  ): Promise<X509Certificate> {
    return listenerCertificate(
      this.id,
      context,
      readOnly,
      this.stockNamespace
        ? () => this.verifyStagedNamespace(context.namespace.id, api(context), context.signal)
        : undefined,
    );
  }

  async harnessEndpoint(context: SandboxHarnessContext): Promise<SandboxHarnessEndpoint> {
    return {
      url: `wss://${await this.harnessServiceAddress(context, false)}`,
      tlsPeerCertificate: (await this.listenerCertificate(context)).toString(),
      workspaceRoot: "/home/node/workspace",
      codexPermissionProfile: ":danger-full-access",
    };
  }

  async harnessStatus(context: SandboxHarnessStatusContext): Promise<SandboxHarnessStatus> {
    const certificate = await this.listenerCertificate(context);
    const address = await this.harnessServiceAddress(context, true);
    const report = await probeReadiness(context, certificate, address);
    return report.state === "failed" ? report : { state: report.state };
  }

  async cleanup(
    context: SandboxNamespaceContext & { readonly revision?: Readonly<AgentRevision> },
  ): Promise<void> {
    const exact =
      context.revision === undefined
        ? undefined
        : this.harnessResource({ namespace: context.namespace, revision: context.revision });
    try {
      await cleanupHarnessResources(this.id, context, exact, context.revision);
    } catch (error) {
      // Compute may have deleted the namespace and its RoleBindings between passes.
      // All Strands resources for this hook disappear with it. Revision cleanup
      // must still report its own errors to the caller.
      if (
        !exact &&
        error instanceof ApiException &&
        (error.code === 403 || error.code === 404) &&
        (await namespaceIsAbsent(context))
      ) {
        return;
      }
      throw error;
    }
  }
}
