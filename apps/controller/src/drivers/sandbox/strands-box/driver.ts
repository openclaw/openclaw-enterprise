import { isLabelGlob } from "@openclaw-enterprise/contracts";
import { validateSandboxDeploymentNetworkGrants } from "@openclaw-enterprise/contracts";
import { gatewayRoutingHostname } from "../../compute/kubernetes/gateway-routing-hostname.ts";
import { managedNamespaceName } from "../../compute/kubernetes/namespace-name.ts";
import type {
  KubernetesGatewayRoutingOptions,
  KubernetesWorkloadPeer,
  StockKubernetesNamespace,
} from "../../compute/kubernetes/index.ts";
import { lookup } from "node:dns/promises";
import {
  executionRelease,
  launcherStatus,
  type Readiness,
  verifyExecutionRelease,
} from "./release.ts";
import { stockCredentialProjection } from "../../credential-proxy/strands-box/driver.ts";
import { X509Certificate } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { checkServerIdentity } from "node:tls";
import { isDeepStrictEqual } from "node:util";
import {
  createKubernetesClientConfiguration,
  createKubernetesObjectClient,
  requireGuardedCreate,
} from "../../kubernetes/client.ts";
import { KubernetesRequestTimeout, kubernetesRequest } from "../../kubernetes/request.ts";
import { networkPolicySpecToJson, networkPolicyToSdk } from "../../kubernetes/network-policy.ts";
import type { KubernetesAuthentication } from "../../kubernetes/authentication.ts";
import { requireWorkspaceSetupConfiguration } from "../../compute/workspace-setup-runtime.ts";
import {
  currentComputeAbortSignal,
  withComputeAbortSignal,
} from "../../compute/operation-context.ts";
import {
  compileStockPolicy,
  defaultStrandsBoxNetworkEgressMode,
  effectiveStrandsBoxNetworkEgressMode,
  type StrandsBoxNetworkEgressMode,
  validateStockRevision,
  validStockConfiguration,
  validStockEndpoints,
  validStrandsBoxNetworkMode,
} from "./model.ts";
import {
  strandsBoxEndpointEgress,
  strandsBoxGatewayEgress,
  strandsBoxPublicHttps443Egress,
  type StrandsBoxGateway,
  strandsBoxResources,
  strandsBoxService,
  strandsBoxResourceInputs,
  strandsBoxStaticNetworkPolicySpec,
  STRANDS_STATUS_PORT,
} from "./resources.ts";
import {
  ApiException,
  KubernetesObjectApi,
  PatchStrategy,
  type KubernetesObject,
  type V1NetworkPolicySpec,
} from "@kubernetes/client-node";
import { isIP } from "node:net";
import { requireConfiguration } from "@openclaw-enterprise/contracts";
import type {
  AgentRevision,
  CredentialDeploymentContext,
  CredentialDeploymentConfiguration,
  CredentialDeploymentTarget,
  CredentialProjection,
  ErrorDetail,
  OpenClawConfigurationDocument,
  OpenClawConfigurationValue,
  RepositoryNetworkPolicy,
  RevisionHarnessDescriptor,
  SandboxDriver,
  SandboxHarnessContext,
  SandboxHarnessEndpoint,
  SandboxHarnessObservation,
  SandboxHarnessStatus,
  SandboxHarnessStatusContext,
  SandboxLogContext,
  SandboxNamespaceContext,
  SandboxPolicyObservation,
  SandboxPolicySnapshot,
  SandboxResourceRef,
} from "@openclaw-enterprise/contracts";
import {
  ActivationPendingError,
  type DedicatedModelDelivery,
  DependencyUnavailableError,
  SandboxRevisionUnsupportedError,
  SandboxWorkspaceSetupRefusedError,
  TransientDependencyError,
} from "@openclaw-enterprise/occ";
import {
  asRecord,
  sha256Hex,
  immutableCopy,
  validateWorkspaceNodeSetupSecret,
} from "@openclaw-enterprise/utils";
import { setTimeout as delay } from "node:timers/promises";

export interface StrandsBoxOptions {
  readonly kubernetes: {
    readonly seccompProfile: string;
    readonly stockLauncher?: {
      readonly namespace: string;
    };
    readonly nodeSelector: Readonly<Record<string, string>>;
    readonly controlPlanePeer: {
      readonly namespace: string;
      readonly podLabels: Readonly<Record<string, string>>;
    };
  };
  readonly policy: {
    readonly deploymentNetworkGrants?: boolean;
    readonly network: {
      readonly endpoints: readonly { readonly host: string; readonly ports: readonly number[] }[];
      readonly egressMode?: "pinned-endpoints" | "public-https-443";
      readonly excludedCidrs?: readonly string[];
    };
  };
}

export const configurationSchema = Object.freeze({
  type: "object",
  required: ["kubernetes", "policy"],
  additionalProperties: false,
  properties: {
    kubernetes: {
      type: "object",
      required: ["seccompProfile", "nodeSelector", "controlPlanePeer"],
      additionalProperties: false,
      properties: {
        stockLauncher: {
          type: "object",
          additionalProperties: false,
          required: ["namespace"],
          properties: {
            namespace: { type: "string", minLength: 1, maxLength: 63 },
          },
        },
        seccompProfile: { type: "string", minLength: 1, maxLength: 240 },
        controlPlanePeer: {
          type: "object",
          required: ["namespace", "podLabels"],
          additionalProperties: false,
          properties: {
            namespace: { type: "string", minLength: 1 },
            podLabels: {
              type: "object",
              minProperties: 1,
              additionalProperties: { type: "string", minLength: 1 },
            },
          },
        },
        nodeSelector: {
          type: "object",
          minProperties: 1,
          additionalProperties: { type: "string", minLength: 1 },
        },
      },
    },
    policy: {
      type: "object",
      required: ["network"],
      additionalProperties: false,
      properties: {
        deploymentNetworkGrants: { type: "boolean" },
        network: {
          type: "object",
          required: ["endpoints"],
          additionalProperties: false,
          properties: {
            endpoints: {
              type: "array",
              maxItems: 32,
              items: {
                type: "object",
                required: ["host", "ports"],
                additionalProperties: false,
                properties: {
                  host: {
                    type: "string",
                    minLength: 1,
                    maxLength: 253,
                    pattern: "^[a-z0-9]+(?:[.-][a-z0-9]+)*$",
                  },
                  ports: {
                    type: "array",
                    minItems: 1,
                    maxItems: 16,
                    uniqueItems: true,
                    items: { type: "integer", minimum: 1, maximum: 65535 },
                  },
                },
              },
            },
            egressMode: {
              type: "string",
              enum: ["pinned-endpoints", "public-https-443"],
            },
            excludedCidrs: {
              type: "array",
              minItems: 1,
              maxItems: 64,
              uniqueItems: true,
              items: { type: "string", minLength: 3, maxLength: 43 },
            },
          },
        },
      },
    },
  },
});

export function validateConfiguration(input: Readonly<StrandsBoxOptions>): readonly ErrorDetail[] {
  const errors: ErrorDetail[] = [];
  if (
    input.policy?.network &&
    !validStrandsBoxNetworkMode(input.policy.network, defaultStrandsBoxNetworkEgressMode(input))
  ) {
    errors.push({
      path: "/policy/network",
      code: "INVALID_VALUE",
      message:
        "Use egressMode public-https-443 (stock launcher default; port 443 endpoints only, optional non-empty unique canonical excludedCidrs for non-RFC1918 cluster ranges) or pinned-endpoints (receiver default and stock opt-out; without excludedCidrs).",
    });
  }
  if (input.kubernetes?.stockLauncher !== undefined && !validStockConfiguration(input)) {
    errors.push({
      path: "/kubernetes/stockLauncher",
      code: "INVALID_VALUE",
      message:
        "Stock Box requires a tenant namespace, oce-strands-box-v0.3.1.json, and approved HTTPS endpoints.",
    });
  }
  const profile = input.kubernetes?.seccompProfile;
  if (
    typeof profile !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/u.test(profile) ||
    profile.split("/").some((part) => ["", ".", ".."].includes(part))
  ) {
    errors.push({
      path: "/kubernetes/seccompProfile",
      code: "INVALID_VALUE",
      message: "Use an exact node-local relative profile path without traversal.",
    });
  }
  // The receiver build runs only on Linux AArch64; stock Box 0.3.3 also runs on x86-64.
  const arch = input.kubernetes?.nodeSelector?.["kubernetes.io/arch"];
  if (arch !== "arm64" && (arch !== "amd64" || input.kubernetes?.stockLauncher === undefined)) {
    errors.push({
      path: "/kubernetes/nodeSelector",
      code: "INVALID_VALUE",
      message: "Select explicitly qualified ARM64 nodes, or AMD64 nodes with the stock launcher.",
    });
  }
  return errors;
}

const MANAGED = "openclaw.dev/strands-box";
const OWNER = "openclaw.dev/namespace";
const AGENT = "openclaw.dev/agent";
const REVISION = "openclaw.dev/revision";
const HASH = "openclaw.dev/strands-box-input-sha256";
// Changing this Pod annotation is a Pod update event, as for Compute's workspace
// node setup: the kubelet syncs the Pod and projects an optional volume created
// after Pod start at once instead of on its periodic resync (about 1 min).
const PROJECTION_ANNOTATION = "openclaw.dev/strands-box-projection";

type StrandsBoxPolicySpec = Omit<ReturnType<typeof strandsBoxStaticNetworkPolicySpec>, "egress"> & {
  readonly egress: readonly unknown[];
};

function policySpec(policy: KubernetesObject): unknown {
  return networkPolicySpecToJson(asRecord(policy)?.spec as V1NetworkPolicySpec);
}

function isPodUid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f-]{36}$/u.test(value);
}

type ExecutionContext = SandboxNamespaceContext &
  Pick<CredentialDeploymentContext, "revision" | "dispatchStagedWrite">;
function podReady(pod: unknown): boolean {
  const status = asRecord(asRecord(pod)?.status);
  const conditions = Array.isArray(status?.conditions) ? status.conditions : [];
  return conditions.some(
    (condition) => asRecord(condition)?.type === "Ready" && asRecord(condition)?.status === "True",
  );
}

function awaitingLauncher(): never {
  throw new ActivationPendingError(
    "CREDENTIAL_ACTIVATION_PENDING",
    "Waiting for the held Box launcher.",
  );
}

function listenerState(statuses: unknown = []): Record<string, unknown> | undefined {
  if (!Array.isArray(statuses)) {
    throw new DependencyUnavailableError("Invalid Strands init container statuses.");
  }
  let state: Record<string, unknown> | undefined;
  for (const entry of statuses) {
    const container = asRecord(entry);
    if (typeof container?.name !== "string" || !container.name) {
      throw new DependencyUnavailableError("Invalid Strands init container statuses.");
    }
    if (container.name === "initialize-listener") {
      const current = asRecord(container.state);
      if (state || !current || Object.keys(current).length !== 1) {
        throw new DependencyUnavailableError("Invalid Strands listener state.");
      }
      state = current;
    }
  }
  return state;
}

function normalContainerWait(waiting: unknown): boolean {
  const state = asRecord(waiting);
  return (
    !!state &&
    (state.reason === undefined ||
      state.reason === "ContainerCreating" ||
      state.reason === "PodInitializing")
  );
}

function executionState(
  pod: KubernetesObject,
  statuses: unknown = [],
): "starting" | "running" | "exited" {
  if (!Array.isArray(statuses)) {
    throw new DependencyUnavailableError("Invalid Strands container statuses.");
  }
  const containers = statuses.map(asRecord);
  if (containers.some((entry) => typeof entry?.name !== "string" || !entry.name)) {
    throw new DependencyUnavailableError("Invalid Strands container statuses.");
  }
  // The TLS supervisor and the Box launcher can live in separate containers.
  // A missing status for a declared launcher cannot establish readiness.
  const declared = asRecord(asRecord(pod)?.spec)?.containers;
  const hasLauncher =
    containers.some((entry) => entry?.name === "box-workload") ||
    (Array.isArray(declared) && declared.some((entry) => asRecord(entry)?.name === "box-workload"));
  const states = [containerState(containers, "agent")];
  if (hasLauncher) {
    states.push(containerState(containers, "box-workload"));
  }
  // A confirmed exit in either role takes precedence over an unfamiliar wait.
  if (states.includes("exited")) {
    return "exited";
  }
  if (states.includes("unknown")) {
    throw new DependencyUnavailableError("Invalid Strands execution container status.");
  }
  return states.includes("starting") ? "starting" : "running";
}

function containerState(
  containers: (Record<string, unknown> | undefined)[],
  name: string,
): "starting" | "running" | "exited" | "unknown" {
  const matches = containers.filter((entry) => entry?.name === name);
  if (matches.length > 1) {
    throw new DependencyUnavailableError("Ambiguous Strands container status.");
  }
  const container = matches[0];
  if (!container) {
    return "starting";
  }
  const { restartCount, state = {}, lastState = {} } = container;
  const current = asRecord(state);
  const previous = asRecord(lastState);
  const exited = (state: Record<string, unknown> | undefined) =>
    state &&
    Object.keys(state).length === 1 &&
    Number.isSafeInteger(asRecord(state.terminated)?.exitCode);
  // A container restart keeps the Pod UID but replaces the original execution.
  if (
    (typeof restartCount === "number" && Number.isSafeInteger(restartCount) && restartCount > 0) ||
    exited(current) ||
    exited(previous)
  ) {
    return "exited";
  }
  if (restartCount === 0 && current && previous && Object.keys(previous).length === 0) {
    const stateCount = Object.keys(current).length;
    if (stateCount === 1 && asRecord(current.running)) {
      return "running";
    }
    if (stateCount === 0 || (stateCount === 1 && normalContainerWait(current.waiting))) {
      return "starting";
    }
  }
  return "unknown";
}

function listenerReceipt(ref: SandboxResourceRef) {
  return {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: { name: ref.resourceName + "-listener", namespace: ref.namespaceName },
  };
}

function listenerLeaf(pem: unknown, podUid: string, ref: SandboxResourceRef): X509Certificate {
  if (
    typeof pem !== "string" ||
    pem.length > 4096 ||
    !/^-----BEGIN CERTIFICATE-----[\r\n]+[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----$/u.test(
      pem.trim(),
    )
  ) {
    throw new Error("Invalid Strands execution certificate evidence.");
  }
  const leaf = new X509Certificate(pem);
  const hostOptions = { subject: "never" } as const;
  if (
    leaf.ca ||
    leaf.subject !== "CN=" + podUid ||
    !leaf.checkHost(`${ref.resourceName}.${ref.namespaceName}.svc`, hostOptions) ||
    !leaf.checkHost(`${ref.resourceName}-status.${ref.namespaceName}.svc`, hostOptions) ||
    !leaf.verify(leaf.publicKey)
  ) {
    throw new Error("Strands listener identity does not match its Pod and Services.");
  }
  return leaf;
}

function api(context: SandboxNamespaceContext): KubernetesObjectApi {
  if (!(context.kubernetes instanceof KubernetesObjectApi)) {
    throw new Error("Strands Box requires Compute's Kubernetes object client.");
  }
  context.signal.throwIfAborted();
  return context.kubernetes;
}
function missing(error: unknown): boolean {
  const value = asRecord(error);
  return [value?.code, value?.statusCode, asRecord(value?.response)?.statusCode].includes(404);
}

async function namespaceIsAbsent(context: SandboxNamespaceContext): Promise<boolean> {
  const name = context.namespace.name;
  try {
    await api(context).read({ apiVersion: "v1", kind: "Namespace", metadata: { name } });
    return false;
  } catch (error) {
    if (!(error instanceof ApiException) || error.code !== 404) {
      throw error;
    }
    let status;
    try {
      status = asRecord(typeof error.body === "string" ? JSON.parse(error.body) : error.body);
    } catch {
      return false;
    }
    const details = asRecord(status?.details);
    return (
      status?.apiVersion === "v1" &&
      status.kind === "Status" &&
      status.status === "Failure" &&
      status.code === 404 &&
      status.reason === "NotFound" &&
      details?.kind === "namespaces" &&
      (details.group === undefined || details.group === "") &&
      details.name === name
    );
  }
}

async function read(
  context: SandboxNamespaceContext,
  ref: KubernetesObject,
): Promise<KubernetesObject | undefined> {
  try {
    if (!ref.metadata?.name || !ref.apiVersion || !ref.kind) {
      throw new Error("Invalid resource reference.");
    }
    return await api(context).read({
      apiVersion: ref.apiVersion,
      kind: ref.kind,
      metadata: {
        name: ref.metadata.name,
        ...(ref.metadata.namespace ? { namespace: ref.metadata.namespace } : {}),
      },
    });
  } catch (error) {
    if (missing(error)) {
      return undefined;
    }
    throw error;
  }
}
function name(namespaceId: string, agentId: string, revisionId: string): string {
  return `strands-${sha256Hex(JSON.stringify([namespaceId, agentId, revisionId]), 32)}`;
}
function owned(resource: KubernetesObject, namespaceId: string, driverId: string): void {
  const labels = resource.metadata?.labels;
  if (
    labels?.[MANAGED] !== sha256Hex(driverId, 20) ||
    labels?.[OWNER] !== namespaceId ||
    !labels?.[AGENT] ||
    !labels?.[REVISION]
  ) {
    throw new Error("Strands Box resource ownership does not match the requested scope.");
  }
  const expected = name(namespaceId, labels[AGENT], labels[REVISION]);
  if (
    resource.metadata?.name !== expected &&
    !(resource.kind === "Service" && resource.metadata?.name === `${expected}-status`) &&
    !(
      resource.kind === "Secret" &&
      [`${expected}-material`, `${expected}-refresh`].includes(resource.metadata?.name ?? "")
    ) &&
    !(
      resource.kind === "ConfigMap" &&
      [`${expected}-listener`, `${expected}-release`].includes(resource.metadata?.name ?? "")
    )
  ) {
    throw new Error("Strands Box resource ownership does not match the requested scope.");
  }
}

type MaterialObserver = (
  context: CredentialDeploymentContext,
  expected: CredentialDeploymentConfiguration,
  target: Awaited<ReturnType<StrandsBoxSandboxDriver["stagedTarget"]>>,
) => Promise<{ current: boolean; requireOwner: () => undefined } | undefined>;

export class StrandsBoxSandboxDriver implements SandboxDriver {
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
  readonly maintenanceIntervalMs = 60_000;
  readonly harnessHome = "/home/node";
  readonly id: string;
  private readonly options: StrandsBoxOptions;
  private readonly routing: KubernetesGatewayRoutingOptions;
  private readonly dns: KubernetesWorkloadPeer;
  private readonly authentication: KubernetesAuthentication;
  private observer: Promise<KubernetesObjectApi> | undefined;
  readonly networkPolicy?: NonNullable<SandboxDriver["networkPolicy"]>;
  readonly admitNetworkPolicy?: NonNullable<SandboxDriver["admitNetworkPolicy"]>;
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

  get networkEgressMode(): StrandsBoxNetworkEgressMode {
    return effectiveStrandsBoxNetworkEgressMode(this.options);
  }

  readonly managedNamespace: string | undefined;

  get deploymentNetworkGrantsEnabled(): boolean {
    return (
      !this.guardedModelOnly &&
      this.networkEgressMode === "public-https-443" &&
      this.options.policy.deploymentNetworkGrants !== false
    );
  }

  private readonly stockNamespace: StockKubernetesNamespace | undefined;

  get guardedModelOnly() {
    return this.stockNamespace !== undefined && this.managedNamespace !== undefined;
  }

  get stockPolicyCapabilities() {
    const egressMode = this.networkEgressMode;
    return {
      modelOnly: this.guardedModelOnly,
      allowActionsDownloads: !this.guardedModelOnly && egressMode === "public-https-443",
      egressMode,
      endpoints: this.configuredNetworkEndpoints,
    };
  }

  get configuredNetworkEndpoints() {
    return this.options.policy.network.endpoints;
  }

  constructor(
    options: StrandsBoxOptions,
    selection: {
      readonly managed?: boolean;
      readonly id: string;
      readonly authentication: KubernetesAuthentication;
      readonly dns: KubernetesWorkloadPeer;
      readonly routing: KubernetesGatewayRoutingOptions;
      readonly stockNamespace?: StockKubernetesNamespace | undefined;
    },
  ) {
    requireConfiguration(StrandsBoxSandboxDriver, options);
    this.options = immutableCopy(options);
    this.stockNamespace = selection.stockNamespace;
    this.routing = immutableCopy(selection.routing);
    this.dns = immutableCopy(selection.dns);
    this.id = selection.id;
    this.authentication = immutableCopy(selection.authentication);
    const launcher = options.kubernetes.stockLauncher;
    if (selection.managed && !launcher) {
      throw new Error("drivers.credential_proxy is incompatible with the selected Sandbox.");
    }
    if (launcher && !selection.managed && options.policy.network.endpoints.length !== 1) {
      throw new Error("The dedicated-key stock launcher permits only api.openai.com:443.");
    }
    this.managedNamespace = selection.managed ? launcher!.namespace : undefined;
    if (this.managedNamespace) {
      if (this.guardedModelOnly && !validStockEndpoints(this.configuredNetworkEndpoints, false)) {
        throw new Error("Guarded stock Box permits only managed OpenAI inference.");
      }
      this.networkPolicy = Object.freeze({
        wildcards: !this.guardedModelOnly,
        portRanges: false,
        live: false,
      });
      this.admitNetworkPolicy = (additions, version, defaults = {}, scope) => {
        const deploymentGrants = scope?.deploymentGrants ?? [];
        validateSandboxDeploymentNetworkGrants(deploymentGrants);
        if (deploymentGrants.length && this.guardedModelOnly) {
          throw new Error("Guarded stock Box permits only managed OpenAI inference.");
        }
        if (
          deploymentGrants.length &&
          (this.networkEgressMode !== "public-https-443" ||
            deploymentGrants.some(
              (grant) =>
                grant.subject !== "agent" ||
                !isLabelGlob(grant.host) ||
                grant.ports.some(({ from, to }) => from !== 443 || to !== 443),
            ))
        ) {
          throw new Error(
            "Strands Box deployment grants require whole-Agent HTTPS access in public-https-443 mode.",
          );
        }
        if (
          additions.length ||
          Object.keys(defaults).length ||
          !Number.isSafeInteger(version) ||
          version < 1
        ) {
          throw new Error("Staged Box admits only its configured whole-Agent profile.");
        }
        return immutableCopy({
          driverId: this.id,
          implementation: this.implementation,
          version,
          defaults,
          additions,
          ...(deploymentGrants.length && { deploymentGrants }),
        });
      };
      this.admitRepositoryNetworkPolicy = (
        policy: RepositoryNetworkPolicy,
        network: SandboxPolicySnapshot,
        scope,
      ) => {
        if (this.guardedModelOnly) {
          throw new Error("Guarded stock Box permits only managed OpenAI inference.");
        }
        if (
          !Array.isArray(policy.grants) ||
          !isDeepStrictEqual(
            network,
            this.admitNetworkPolicy!(network.additions, network.version, undefined, scope),
          )
        ) {
          throw new Error(
            "Staged Box requires its admitted empty network baseline for repository grants.",
          );
        }
        return network.defaults;
      };
      this.observeNetworkPolicy = (context, snapshot) =>
        this.stagedNetworkPolicy(context, snapshot);
    }
  }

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
    if (
      context.revision.namespaceId !== context.namespace.id ||
      context.revision.sandboxDriverId !== this.id
    ) {
      throw new Error("Strands Box revision ownership does not match.");
    }
    return {
      namespaceName: context.namespace.name,
      resourceName: name(context.namespace.id, context.revision.agentId, context.revision.id),
      agentId: context.revision.agentId,
      revisionId: context.revision.id,
    };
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
    if (this.stockNamespace?.matches(namespaceId, namespace)) {
      await this.verifyStagedNamespace(namespaceId, client, signal);
    }
    return {
      namespace,
      labels: { [MANAGED]: sha256Hex(this.id, 20), [OWNER]: namespaceId },
      client,
    };
  }

  // The listener receipt pins the Pod that passed startup checks. A replacement
  // with identical labels must never inherit a renewal for that execution.
  async renewalPod(namespaceId: string, workload: KubernetesObject, signal: AbortSignal) {
    if (this.guardedModelOnly) {
      throw new Error("Guarded stock Box permits only managed OpenAI inference.");
    }
    owned(workload, namespaceId, this.id);
    if (workload.metadata?.deletionTimestamp) {
      throw new DependencyUnavailableError("The Box workload is retiring.");
    }
    const labels = workload.metadata!.labels!;
    const ref = {
      namespaceName: managedNamespaceName(namespaceId),
      resourceName: workload.metadata!.name!,
      agentId: labels[AGENT]!,
      revisionId: labels[REVISION]!,
    };
    let pin: ReturnType<StrandsBoxSandboxDriver["pinnedListener"]>;
    let pods: KubernetesObject[];
    try {
      const client = await this.observerClient();
      const receipt = await withComputeAbortSignal(signal, () => client.read(listenerReceipt(ref)));
      signal.throwIfAborted();
      pin = this.pinnedListener(namespaceId, ref, receipt);
      pods = await this.listRevisionResources(
        client,
        "Pod",
        ref.namespaceName,
        {
          [MANAGED]: labels[MANAGED]!,
          [OWNER]: namespaceId,
          [AGENT]: ref.agentId,
          [REVISION]: ref.revisionId,
        },
        signal,
      );
    } catch (error) {
      signal.throwIfAborted();
      if (
        error instanceof DependencyUnavailableError ||
        (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"))
      ) {
        throw error;
      }
      throw new DependencyUnavailableError("Cannot verify the original Box Pod for this renewal.");
    }
    const pod = pods.length === 1 ? pods[0]?.metadata : undefined;
    if (!pod?.name || pod.uid !== pin.podUid || pod.deletionTimestamp) {
      throw new DependencyUnavailableError("The original Box Pod cannot receive this renewal.");
    }
    return { podName: pod.name, podUid: pin.podUid };
  }

  private revisionResources(
    context: SandboxLogContext,
    client: KubernetesObjectApi,
    kind: "Pod" | "Deployment",
  ) {
    return this.listRevisionResources(
      client,
      kind,
      context.namespace.name,
      this.labels(context),
      context.signal,
    );
  }

  private async listRevisionResources(
    client: KubernetesObjectApi,
    kind: "Pod" | "Deployment",
    namespace: string,
    labels: Record<string, string>,
    signal: AbortSignal,
  ) {
    const selector = Object.entries(labels)
      .map(([key, value]) => key + "=" + value)
      .join(",");
    const result = await withComputeAbortSignal(signal, () =>
      client.list(
        kind === "Pod" ? "v1" : "apps/v1",
        kind,
        namespace,
        undefined,
        undefined,
        undefined,
        undefined,
        selector,
      ),
    );
    signal.throwIfAborted();
    const metadata = asRecord(result.metadata);
    if (!Array.isArray(result.items) || metadata?.continue || metadata?._continue) {
      throw new DependencyUnavailableError("Incomplete Strands Box revision resources.");
    }
    return result.items;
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
    const ref = this.harnessResource(context);
    const { signal } = context;
    try {
      const client = await this.observerClient();
      signal.throwIfAborted();
      const deployments = await this.revisionResources(context, client, "Deployment");
      if (deployments.length === 0) {
        return { state: "lost", code: "SANDBOX_MISSING" };
      }
      const deployment = deployments.length === 1 ? deployments[0] : undefined;
      if (deployment?.metadata?.name !== ref.resourceName || !deployment.metadata.uid) {
        return { state: "unknown" };
      }
      owned(deployment, context.namespace.id, this.id);
      if (deployment.metadata.deletionTimestamp) {
        return { state: "lost", code: "SANDBOX_DELETING" };
      }
      const receipt = await withComputeAbortSignal(signal, () =>
        read({ ...context, kubernetes: client }, listenerReceipt(ref)),
      );
      signal.throwIfAborted();
      if (!receipt) {
        return { state: "starting" };
      }
      const pin = this.pinnedListener(context.namespace.id, ref, receipt);
      if (pin.deploymentUid !== deployment.metadata.uid) {
        return { state: "lost", code: "SANDBOX_MISSING" };
      }
      // Endpoint discovery verified the controller chain before recording the
      // immutable UIDs. A replacement with identical labels has a different UID.
      const pods = await this.revisionResources(context, client, "Pod");
      if (pods.some((pod) => !isPodUid(pod?.metadata?.uid))) {
        return { state: "unknown" };
      }
      const pinnedPods = pods.filter((pod) => pod.metadata?.uid === pin.podUid);
      if (pinnedPods.length === 0) {
        return { state: "lost", code: "SANDBOX_MISSING" };
      }
      const pod = pinnedPods[0]!;
      if (pinnedPods.length !== 1) {
        return { state: "unknown" };
      }
      if (pod.metadata?.deletionTimestamp) {
        return { state: "lost", code: "SANDBOX_DELETING" };
      }
      const status = asRecord(asRecord(pod)?.status);
      if (status?.phase === "Failed") {
        return { state: "lost", code: "SANDBOX_FAILED" };
      }
      if (status?.phase === "Succeeded") {
        return { state: "lost", code: "HARNESS_EXITED" };
      }
      const execution = executionState(pod, status?.containerStatuses);
      if (execution === "exited") {
        return { state: "lost", code: "HARNESS_EXITED" };
      }
      if (pods.length !== 1) {
        return { state: "unknown" };
      }
      if (status?.phase === "Pending") {
        return { state: "starting" };
      }
      if (status?.phase !== "Running" || !Array.isArray(status.conditions)) {
        return { state: "unknown" };
      }
      const ready = status.conditions.filter((entry) => asRecord(entry)?.type === "Ready");
      if (ready.length > 1) {
        return { state: "unknown" };
      }
      if (asRecord(ready[0])?.status !== "True") {
        return { state: "starting" };
      }
      return execution === "running" ? { state: "running" } : { state: "unknown" };
    } catch {
      signal.throwIfAborted();
      return { state: "unknown" };
    }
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
    return {
      [MANAGED]: sha256Hex(this.id, 20),
      [OWNER]: context.namespace.id,
      [AGENT]: context.revision.agentId,
      [REVISION]: context.revision.id,
      "openclaw.dev/workload-role": "agent",
    };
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
    const pod = await this.livePod(context, current.targetRef.sandboxId);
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
    const transportToken = await this.transportCredential(context, tokenRef.name, tokenRef.key);
    const address = await this.harnessServiceAddress(context, true);
    const report = await StrandsBoxSandboxDriver.readiness(
      { ...context, transportToken },
      certificate,
      address,
    ).catch((error: unknown) => {
      if (error instanceof TransientDependencyError) {
        awaitingLauncher();
      }
      throw error;
    });
    const expectedSources = [
      ...new Set(context.revision.credentialDeployment!.bindings.map((b) => b.sourceRef.id)),
    ];
    const status = launcherStatus(report, expectedSources, policy, data["box.toml"]);
    return {
      client: api(context),
      verifyNamespace: () =>
        this.verifyStagedNamespace(context.namespace.id, api(context), context.signal),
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
    await this.refreshRetainedPolicy(
      context,
      ref,
      target.hash,
      [target.hash],
      this.legacyStockHashOptions() !== undefined ? target.hash : undefined,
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
      // Finish the Kubernetes read before the Worker takes its handoff locks.
      // Its callback must start the write synchronously while authority is current.
      await create(resource, async (send) => {
        await this.verifyStagedNamespace(context.namespace.id, api(context), context.signal);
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
      if (this.guardedModelOnly) {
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

  private runtimeHashOptions() {
    // Preserve the exact pre-change hash when effective egressMode is pinned-endpoints
    // (the receiver default and stock opt-out), so interrupted deployments and retained
    // resources prepared before egressMode existed adopt cleanly across upgrades.
    // Under public-https-443, include egressMode explicitly so stock defaults and
    // explicit public-https-443 configs share one canonical hash distinct from pinned-endpoints.
    let normalizedNetwork = this.options.policy.network;
    if (this.networkEgressMode === "pinned-endpoints") {
      if (Object.hasOwn(normalizedNetwork, "egressMode")) {
        const { egressMode: _pinned, ...restNetwork } = normalizedNetwork;
        normalizedNetwork = restNetwork;
      }
    } else if (normalizedNetwork.egressMode !== "public-https-443") {
      normalizedNetwork = { ...normalizedNetwork, egressMode: "public-https-443" };
    }

    // The admission switch affects new revisions only. Saved policy owns existing grants.
    return { kubernetes: this.options.kubernetes, policy: { network: normalizedNetwork } };
  }

  private legacyStockHashOptions() {
    if (
      this.options.kubernetes.stockLauncher === undefined ||
      this.options.policy.network.egressMode !== undefined ||
      this.options.policy.network.excludedCidrs !== undefined
    ) {
      return undefined;
    }
    return {
      kubernetes: this.options.kubernetes,
      policy: { network: this.options.policy.network },
    };
  }

  private async provision(context: SandboxHarnessContext): Promise<SandboxResourceRef> {
    this.requireHarness(context.revision.harness);
    const ref = this.harnessResource(context);
    if (
      context.revision.egressPlan !== undefined ||
      context.requirements.credentialAttachments.length !== 0
    ) {
      throw new SandboxRevisionUnsupportedError(
        "SANDBOX_HARNESS_UNSUPPORTED",
        "This Strands Box driver supports ordinary dedicated Codex revisions only.",
      );
    }
    const hash = sha256Hex(
      JSON.stringify([4, context.requirements, this.runtimeHashOptions(), this.dns, this.routing]),
    );
    const legacyStockOptions = this.legacyStockHashOptions();
    const legacyStockHash = legacyStockOptions
      ? sha256Hex(
          JSON.stringify([4, context.requirements, legacyStockOptions, this.dns, this.routing]),
        )
      : undefined;
    const acceptedHashes = legacyStockHash ? [hash, legacyStockHash] : [hash];
    const labels = this.labels(context);
    // Validate the revision and tenant before adopting or creating a deployment.
    const inputs = strandsBoxResourceInputs(
      context,
      this.options,
      labels,
      this.dns,
      this.routing,
      this.guardedModelOnly,
    );
    const { networkPolicy } = inputs;
    const metadata = { namespace: ref.namespaceName, name: ref.resourceName };
    // A completed preparation is immutable, including its exact input identity.
    // Do not re-read an enrollment Secret that Compute may already have retired.
    const existing = await read(context, { apiVersion: "apps/v1", kind: "Deployment", metadata });
    if (existing) {
      this.requireAdoptable(context, existing, acceptedHashes);
      const adoptedHash = existing.metadata?.annotations?.[HASH] ?? hash;
      await this.refreshRetainedPolicy(
        context,
        ref,
        adoptedHash,
        acceptedHashes,
        legacyStockHash,
        networkPolicy,
      );
      await this.ensureDiagnosticService(context, ref, adoptedHash, acceptedHashes);
      return ref;
    }
    if (context.existingHarnessOnly) {
      throw new DependencyUnavailableError(
        "Strands Box maintenance cannot recreate a missing revision workload.",
      );
    }
    const transportHash = await this.transportVerifier(context);
    const gateway = await this.gatewayRoute(context);
    const endpointEgress = await this.networkEndpointEgress(context.signal);
    const resolvedPolicy = {
      ...networkPolicy,
      egress: [...networkPolicy.egress, ...endpointEgress],
    };
    let resourceHash = hash;
    if (legacyStockHash !== undefined) {
      const existingConfigMap = await read(context, {
        apiVersion: "v1",
        kind: "ConfigMap",
        metadata,
      });
      if (existingConfigMap?.metadata?.annotations?.[HASH] === legacyStockHash) {
        resourceHash = legacyStockHash;
      }
    }
    const resources = strandsBoxResources(
      context,
      this.options,
      ref.resourceName,
      labels,
      resourceHash,
      transportHash,
      gateway,
      inputs,
      endpointEgress,
    );
    // Preflight all names before creating any object. Revalidate the object actually
    // found when creating or adopting each name because another writer may have arrived.
    for (const resource of resources) {
      const current = await read(context, resource);
      if (current) {
        this.requirePreparedResource(context, current, resource, acceptedHashes);
        if (resource.kind === "NetworkPolicy") {
          this.checkEndpointPolicy(current, networkPolicy, legacyStockHash);
        }
      }
    }
    if (this.guardedModelOnly) {
      await this.verifyStagedNamespace(context.namespace.id, api(context), context.signal);
    }
    for (const resource of resources) {
      let current = await read(context, resource);
      let created = false;
      if (!current) {
        try {
          current = await api(context).create(networkPolicyToSdk(resource));
          created = true;
        } catch (error) {
          current = await read(context, resource);
          if (!current) {
            throw error;
          }
        }
      }
      this.requirePreparedResource(
        context,
        current,
        resource,
        created ? resourceHash : acceptedHashes,
      );
      if (resource.kind === "NetworkPolicy") {
        if (created) {
          this.requireAppliedPolicy(current, resolvedPolicy);
        } else {
          const policy = this.checkEndpointPolicy(current, networkPolicy, legacyStockHash);
          await this.refreshEndpointPolicy(
            context,
            ref,
            policy.hash ?? resourceHash,
            policy,
            resolvedPolicy,
          );
        }
      }
    }
    return ref;
  }

  private async networkEndpointEgress(signal: AbortSignal) {
    if (this.networkEgressMode === "public-https-443") {
      return strandsBoxPublicHttps443Egress(this.options.policy.network.excludedCidrs ?? []);
    }
    return (await this.endpointAddresses(signal)).map(strandsBoxEndpointEgress);
  }

  private async endpointAddresses(signal: AbortSignal): Promise<{ cidr: string; port: number }[]> {
    const addresses = new Map<string, { cidr: string; port: number }>();
    for (const endpoint of this.options.policy.network.endpoints) {
      signal.throwIfAborted();
      const resolved = await lookup(endpoint.host, { all: true });
      signal.throwIfAborted();
      if (resolved.length === 0) {
        throw new Error("Strands Box endpoint has no resolved addresses.");
      }
      for (const address of resolved) {
        if (!isIP(address.address) || ![4, 6].includes(address.family)) {
          throw new Error("Strands Box endpoint returned an invalid address.");
        }
        for (const port of endpoint.ports) {
          const cidr = `${address.address}/${address.family === 4 ? 32 : 128}`;
          addresses.set(`${cidr}:${port}`, { cidr, port });
        }
      }
    }
    return [...addresses.values()].sort((a, b) => a.cidr.localeCompare(b.cidr) || a.port - b.port);
  }

  private requireAdoptable(
    context: ExecutionContext,
    resource: KubernetesObject,
    expectedHashes: string | readonly string[],
  ): void {
    owned(resource, context.namespace.id, this.id);
    const metadata = resource.metadata!;
    const currentHash = metadata.annotations?.[HASH];
    const hashMatches =
      typeof expectedHashes === "string"
        ? currentHash === expectedHashes
        : typeof currentHash === "string" && expectedHashes.includes(currentHash);
    if (
      metadata.labels?.[AGENT] !== context.revision.agentId ||
      metadata.labels[REVISION] !== context.revision.id ||
      !hashMatches ||
      metadata.deletionTimestamp
    ) {
      throw new Error("Strands Box revision resource is not adoptable.");
    }
  }

  private requirePreparedResource(
    context: SandboxHarnessContext,
    current: KubernetesObject,
    desired: KubernetesObject,
    expectedHashes: string | readonly string[],
  ): void {
    this.requireAdoptable(context, current, expectedHashes);
    if (
      current.kind !== desired.kind ||
      current.metadata?.namespace !== desired.metadata?.namespace ||
      current.metadata?.name !== desired.metadata?.name
    ) {
      throw new Error("Strands Box resource identity differs from the request.");
    }
    if (desired.kind === "Service") {
      const diagnostic =
        desired.metadata?.name === `${this.harnessResource(context).resourceName}-status`;
      this.requireHarnessServicePort(context, current, diagnostic);
    }
    if (desired.kind === "ConfigMap") {
      // The annotation identifies the requested inputs. Admission can still change
      // the files that Box mounts before Kubernetes makes the ConfigMap immutable.
      const map = asRecord(current);
      if (
        map?.immutable !== true ||
        !isDeepStrictEqual(map.data, asRecord(desired)?.data) ||
        !isDeepStrictEqual(map.binaryData ?? {}, {})
      ) {
        throw new Error("Strands Box revision ConfigMap differs from the rendered inputs.");
      }
    }
  }

  private isPinnedEndpointRule(rule: unknown): boolean {
    const to = asRecord(rule)?.to;
    if (!Array.isArray(to)) {
      return false;
    }
    const cidr = asRecord(asRecord(to[0])?.ipBlock)?.cidr;
    const [address, prefix, ...extra] = typeof cidr === "string" ? cidr.split("/") : [];
    const family = isIP(address ?? "");
    const ports = asRecord(rule)?.ports;
    const port = Array.isArray(ports) ? asRecord(ports[0])?.port : undefined;
    return (
      typeof cidr === "string" &&
      Boolean(family) &&
      extra.length === 0 &&
      prefix === (family === 4 ? "32" : "128") &&
      typeof port === "number" &&
      this.options.policy.network.endpoints.some((endpoint) => endpoint.ports.includes(port)) &&
      isDeepStrictEqual(rule, strandsBoxEndpointEgress({ cidr, port }))
    );
  }

  private checkEndpointPolicy(
    policy: KubernetesObject,
    desired: ReturnType<typeof strandsBoxStaticNetworkPolicySpec>,
    legacyStockHash?: string,
  ) {
    const { uid, resourceVersion, annotations } = policy.metadata!;
    const currentHash = annotations?.[HASH];
    const spec = asRecord(policySpec(policy));
    if (!uid || !resourceVersion || !Array.isArray(spec?.egress)) {
      throw new Error("Strands Box revision NetworkPolicy is not adoptable.");
    }
    const staticEgress = [];
    const ipBlockEgress = [];
    for (const rule of spec.egress) {
      const to = asRecord(rule)?.to;
      if (!Array.isArray(to) || !to.some((peer) => asRecord(peer)?.ipBlock !== undefined)) {
        staticEgress.push(rule);
        continue;
      }
      if (this.networkEgressMode === "public-https-443") {
        ipBlockEgress.push(rule);
        continue;
      }
      if (!this.isPinnedEndpointRule(rule)) {
        throw new Error("Strands Box endpoint rule differs from an exact approved destination.");
      }
    }
    if (this.networkEgressMode === "public-https-443") {
      const matchesPublic443 = isDeepStrictEqual(
        ipBlockEgress,
        strandsBoxPublicHttps443Egress(this.options.policy.network.excludedCidrs ?? []),
      );
      const isValidatedLegacyStockCutover =
        legacyStockHash !== undefined &&
        currentHash === legacyStockHash &&
        ipBlockEgress.length > 0 &&
        ipBlockEgress.every((rule) => this.isPinnedEndpointRule(rule));
      if (!matchesPublic443 && !isValidatedLegacyStockCutover) {
        throw new Error(
          "Strands Box public-https-443 egress rules differ from the rendered policy.",
        );
      }
    }
    if (!isDeepStrictEqual({ ...spec, egress: staticEgress }, desired)) {
      throw new Error("Strands Box revision NetworkPolicy differs from the rendered policy.");
    }
    return { uid, resourceVersion, hash: currentHash, egress: spec.egress };
  }

  private requireAppliedPolicy(policy: KubernetesObject, desired: StrandsBoxPolicySpec): void {
    if (!isDeepStrictEqual(policySpec(policy), desired)) {
      throw new Error("Strands Box revision NetworkPolicy differs from the submitted policy.");
    }
  }

  private async refreshRetainedPolicy(
    context: ExecutionContext,
    ref: SandboxResourceRef,
    hash: string,
    acceptedHashes: readonly string[],
    legacyStockHash: string | undefined,
    networkPolicy: ReturnType<typeof strandsBoxStaticNetworkPolicySpec>,
  ): Promise<void> {
    const policy = await read(context, {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: { namespace: ref.namespaceName, name: ref.resourceName },
    });
    if (!policy) {
      throw new Error("Strands Box revision NetworkPolicy is missing.");
    }
    this.requireAdoptable(context, policy, acceptedHashes);
    const current = this.checkEndpointPolicy(policy, networkPolicy, legacyStockHash);
    const endpointEgress = await this.networkEndpointEgress(context.signal);
    await this.refreshEndpointPolicy(context, ref, current.hash ?? hash, current, {
      ...networkPolicy,
      egress: [...networkPolicy.egress, ...endpointEgress],
    });
  }

  private async refreshEndpointPolicy(
    context: ExecutionContext,
    ref: SandboxResourceRef,
    hash: string,
    current: { uid: string; resourceVersion: string; hash: string | undefined; egress: unknown[] },
    desired: StrandsBoxPolicySpec,
  ): Promise<void> {
    if (isDeepStrictEqual(current.egress, desired.egress)) {
      return;
    }
    if (this.guardedModelOnly) {
      await this.verifyStagedNamespace(context.namespace.id, api(context), context.signal);
    }
    const patch = {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: {
        name: ref.resourceName,
        namespace: ref.namespaceName,
        uid: current.uid,
        resourceVersion: current.resourceVersion,
      },
      spec: { egress: desired.egress },
    };
    const applied = await api(context).patch(
      patch,
      undefined,
      undefined,
      undefined,
      undefined,
      PatchStrategy.MergePatch,
    );
    this.requireAdoptable(context, applied, hash);
    this.requireAppliedPolicy(applied, desired);
  }

  private async transportVerifier(context: SandboxHarnessContext): Promise<string> {
    const variables = context.requirements.environment;
    const token = variables.find(({ name }) => name === "APP_SERVER_TOKEN");
    if (!token || !("valueFrom" in token)) {
      throw new Error(
        "Strands Box Pod readiness requires the prepared transport Secret reference.",
      );
    }
    const { name, key } = token.valueFrom.secretKeyRef;
    return sha256Hex(await this.transportCredential(context, name, key));
  }

  private async transportCredential(
    context: ExecutionContext,
    name: string,
    key: string,
  ): Promise<string> {
    const secret = await read(context, {
      apiVersion: "v1",
      kind: "Secret",
      metadata: { namespace: context.namespace.name, name },
    });
    const labels = secret?.metadata?.labels;
    if (
      labels?.[OWNER] !== context.namespace.id ||
      labels[AGENT] !== context.revision.agentId ||
      labels[REVISION] !== context.revision.id
    ) {
      throw new Error("Prepared transport Secret must belong to this exact revision.");
    }
    const encoded = asRecord(asRecord(secret)?.data)?.[key];
    if (typeof encoded !== "string" || encoded.length === 0 || encoded.length > 65536) {
      throw new Error("Prepared transport credential is unavailable.");
    }
    // Only the external listener verifier enters the prepared inputs.
    return Buffer.from(encoded, "base64").toString("utf8");
  }

  private async gatewayRoute(
    context: SandboxHarnessContext,
  ): Promise<StrandsBoxGateway | undefined> {
    const reference = context.requirements.environment.find(
      (entry) => entry.name === "OPENCLAW_NODE_SETUP_CODE",
    );
    if (!reference) {
      return undefined;
    }
    if (!("valueFrom" in reference)) {
      throw new Error("Workspace enrollment must retain its private Secret reference.");
    }
    const secret = await read(context, {
      apiVersion: "v1",
      kind: "Secret",
      metadata: { namespace: context.namespace.name, name: reference.valueFrom.secretKeyRef.name },
    });
    const setup = validateWorkspaceNodeSetupSecret(secret, {
      namespace: context.namespace.name,
      namespaceId: context.namespace.id,
      agentId: context.revision.agentId,
      key: reference.valueFrom.secretKeyRef.key,
    });
    const endpoint = new URL(setup.url);
    const port = Number(endpoint.port || (endpoint.protocol === "wss:" ? 443 : 80));
    const routing = this.routing;
    if (
      endpoint.protocol !== "wss:" ||
      endpoint.hostname !== gatewayRoutingHostname(routing) ||
      port !== (routing.endpointPort ?? 443)
    ) {
      throw new Error("Strands Box workspace enrollment must use the installation Gateway route.");
    }
    // Keep the receiver's immutable workload.json byte-compatible across Worker upgrades.
    return { host: endpoint.hostname, port, egress: strandsBoxGatewayEgress(routing) };
  }

  // An existing revision may predate the diagnostic Service. Its immutable setup
  // credential may have been consumed; this Service needs only the prepared port and labels.
  private async ensureDiagnosticService(
    context: SandboxHarnessContext,
    ref: SandboxResourceRef,
    hash: string,
    acceptedHashes: readonly string[] = [hash],
  ): Promise<void> {
    const desired = strandsBoxService(context, ref.resourceName, this.labels(context), hash, true);
    let current = await read(context, desired);
    let created = false;
    if (!current) {
      if (this.guardedModelOnly) {
        await this.verifyStagedNamespace(context.namespace.id, api(context), context.signal);
      }
      try {
        current = await api(context).create(desired);
        created = true;
      } catch (error) {
        current = await read(context, desired);
        if (!current) {
          throw error;
        }
      }
    }
    this.requirePreparedResource(context, current, desired, created ? hash : acceptedHashes);
  }

  private async harnessServiceAddress(
    context: ExecutionContext & Partial<Pick<SandboxHarnessContext, "requirements">>,
    diagnostic: boolean,
    retainedPort?: number,
  ): Promise<string> {
    const ref = this.harnessResource(context);
    const serviceName = diagnostic ? `${ref.resourceName}-status` : ref.resourceName;
    const service = await read(context, {
      apiVersion: "v1",
      kind: "Service",
      metadata: { namespace: ref.namespaceName, name: serviceName },
    });
    if (!service) {
      throw new Error("Strands Box Harness Service is unavailable.");
    }
    owned(service, context.namespace.id, this.id);
    const port = this.requireHarnessServicePort(context, service, diagnostic, retainedPort);
    return `${serviceName}.${ref.namespaceName}.svc:${port}`;
  }

  private requireHarnessServicePort(
    context: ExecutionContext & Partial<Pick<SandboxHarnessContext, "requirements">>,
    service: KubernetesObject,
    diagnostic: boolean,
    retainedPort?: number,
  ): number {
    const expectedPort = context.requirements?.environment.find(
      (entry) => entry.name === "APP_SERVER_PORT",
    );
    const port = diagnostic
      ? STRANDS_STATUS_PORT
      : expectedPort && "value" in expectedPort
        ? Number(expectedPort.value)
        : (retainedPort ?? NaN);
    const spec = asRecord(asRecord(service)?.spec);
    const ports = Array.isArray(spec?.ports) ? spec.ports : [];
    if (
      !Number.isInteger(port) ||
      service.metadata?.deletionTimestamp ||
      (spec?.type !== undefined && spec.type !== "ClusterIP") ||
      (spec?.publishNotReadyAddresses ?? false) !== diagnostic ||
      ports.length !== 1 ||
      asRecord(ports[0])?.port !== port ||
      asRecord(ports[0])?.targetPort !== port ||
      (asRecord(ports[0])?.protocol ?? "TCP") !== "TCP" ||
      !isDeepStrictEqual(spec?.selector, this.labels(context))
    ) {
      throw new Error("Strands Box Harness Service differs from the revision.");
    }
    return port;
  }

  private pinnedListener(namespaceId: string, ref: SandboxResourceRef, receipt: KubernetesObject) {
    owned(receipt, namespaceId, this.id);
    const object = asRecord(receipt);
    const data = asRecord(object?.data);
    if (
      receipt.metadata?.name !== ref.resourceName + "-listener" ||
      object?.immutable !== true ||
      receipt.metadata.deletionTimestamp ||
      typeof data?.deploymentUid !== "string" ||
      !data.deploymentUid ||
      !isPodUid(data.podUid)
    ) {
      throw new Error("Strands execution receipt ownership changed.");
    }
    return {
      deploymentUid: data.deploymentUid,
      podUid: data.podUid,
      certificate: listenerLeaf(data.certificate, data.podUid, ref),
    };
  }

  private async livePod(context: ExecutionContext, uid: string) {
    const ref = this.harnessResource(context);
    const metadata = { name: ref.resourceName, namespace: ref.namespaceName };
    const items = await this.revisionResources(context, api(context), "Pod");
    if (items.length === 0) {
      throw new TransientDependencyError(
        "sandbox_gateway",
        "unavailable",
        "Awaiting the first Strands execution Pod.",
      );
    }
    const pod = items.length === 1 ? items[0] : undefined;
    const owner = pod?.metadata?.ownerReferences?.find((item) => item.controller === true);
    if (
      !isPodUid(pod?.metadata?.uid) ||
      pod.metadata.deletionTimestamp ||
      owner?.kind !== "ReplicaSet" ||
      owner.apiVersion !== "apps/v1" ||
      !owner.uid ||
      !owner.name
    ) {
      throw new DependencyUnavailableError("Awaiting one Strands execution Pod.");
    }
    const rs = await read(context, {
      apiVersion: "apps/v1",
      kind: "ReplicaSet",
      metadata: { ...metadata, name: owner.name },
    });
    const controller = rs?.metadata?.ownerReferences?.find((item) => item.controller === true);
    if (
      rs?.metadata?.uid !== owner.uid ||
      rs.metadata.deletionTimestamp ||
      controller?.kind !== "Deployment" ||
      controller.apiVersion !== "apps/v1" ||
      controller.name !== metadata.name ||
      controller.uid !== uid
    ) {
      throw new Error("Strands Pod does not belong to the prepared Deployment.");
    }
    return {
      ...pod,
      metadata: {
        ...pod.metadata,
        ...(pod.metadata.name !== undefined && { name: pod.metadata.name }),
        uid: pod.metadata.uid,
      },
    };
  }

  private async listenerCertificate(
    context: ExecutionContext,
    readOnly = false,
  ): Promise<X509Certificate> {
    const ref = this.harnessResource(context);
    const metadata = { name: ref.resourceName, namespace: ref.namespaceName };
    const deployment = await read(context, { apiVersion: "apps/v1", kind: "Deployment", metadata });
    if (!deployment?.metadata?.uid || deployment.metadata.deletionTimestamp) {
      throw new DependencyUnavailableError("The Strands execution Deployment is unavailable.");
    }
    owned(deployment, context.namespace.id, this.id);
    const uid = deployment.metadata.uid;
    const labels = this.labels(context);
    const receipt = listenerReceipt(ref);
    const pinned = (resource: KubernetesObject) => {
      const pin = this.pinnedListener(context.namespace.id, ref, resource);
      if (pin.deploymentUid !== uid) {
        throw new Error("Strands execution receipt ownership changed.");
      }
      return pin.certificate;
    };
    const existing = await read(context, receipt);
    if (existing) {
      return pinned(existing);
    }
    if (readOnly) {
      awaitingLauncher();
    }
    const pod = await this.livePod(context, uid);
    const pending = (message: string) =>
      new TransientDependencyError("sandbox_gateway", "unavailable", message);
    const rawStatus = asRecord(pod)?.status;
    const status = asRecord(rawStatus);
    const phase = status?.phase;
    if (
      (rawStatus !== undefined && !status) ||
      (phase !== undefined && phase !== "Pending" && phase !== "Running")
    ) {
      throw new DependencyUnavailableError("The Strands execution Pod cannot serve the listener.");
    }
    const state = listenerState(status?.initContainerStatuses);
    const terminated = asRecord(state?.terminated);
    if (terminated?.exitCode !== 0) {
      // Only normal startup observations justify retrying without a certificate.
      if (!state || normalContainerWait(state.waiting) || asRecord(state.running)) {
        throw pending("Awaiting Strands listener certificate.");
      }
      throw new DependencyUnavailableError("Awaiting Strands listener certificate.");
    }
    if (executionState(pod, status?.containerStatuses) === "exited") {
      throw new DependencyUnavailableError("A Strands execution container has exited.");
    }
    const cert = listenerLeaf(terminated.message, pod.metadata.uid, ref);
    // Concurrent workers may observe different Pods. A single create wins.
    // Every retry uses the winner, including after the Deployment replaces a Pod.
    if (this.guardedModelOnly) {
      await this.verifyStagedNamespace(context.namespace.id, api(context), context.signal);
    }
    try {
      await api(context).create({
        ...receipt,
        metadata: { ...receipt.metadata, labels },
        immutable: true,
        data: {
          deploymentUid: uid,
          podUid: pod.metadata.uid,
          certificate: cert.toString(),
        },
      } as KubernetesObject);
    } catch (error) {
      const winner = await read(context, receipt);
      if (!winner) {
        throw error;
      }
      return pinned(winner);
    }
    return cert;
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
    const report = await StrandsBoxSandboxDriver.readiness(context, certificate, address);
    return report.state === "failed" ? report : { state: report.state };
  }

  private static async readiness(
    context: ExecutionContext & { readonly transportToken: string },
    certificate: X509Certificate,
    diagnosticAddress: string,
  ): Promise<Readiness> {
    context.signal.throwIfAborted();
    const route = "/revisions/" + encodeURIComponent(context.revision.id) + "/readiness";
    const timeout = AbortSignal.timeout(7500);
    return new Promise<Readiness>((resolve, reject) => {
      const unreadable = (cause: Error) => {
        if (context.signal.aborted) {
          reject(context.signal.reason);
          return;
        }
        reject(
          new TransientDependencyError(
            "sandbox_gateway",
            timeout.aborted ? "timeout" : "unreachable",
            "Strands Box did not answer the Harness status read.",
            { cause },
          ),
        );
      };
      const request = httpsRequest(
        new URL(`https://${diagnosticAddress}${route}`),
        {
          agent: false,
          ca: certificate.toString(),
          allowPartialTrustChain: true,
          rejectUnauthorized: true,
          checkServerIdentity: (host, peer) =>
            checkServerIdentity(host, peer) ??
            (certificate.raw.equals(peer.raw)
              ? undefined
              : new Error("Strands readiness TLS peer changed.")),
          headers: { authorization: `Bearer ${context.transportToken}` },
          signal: AbortSignal.any([context.signal, timeout]),
        },
        (response) => {
          let bytes = Buffer.alloc(0);
          response.on("data", (chunk) => {
            bytes = Buffer.concat([bytes, chunk]);
            if (bytes.length > 16384) {
              response.destroy(new Error("Invalid readiness response size"));
            }
          });
          response.on("error", unreadable);
          response.on("end", () => {
            if (response.statusCode === 200) {
              try {
                const result = asRecord(JSON.parse(bytes.toString()));
                if (result?.state === "serving" || result?.state === "starting") {
                  return resolve({
                    state: result.state,
                    ...(result.staged !== undefined && { staged: result.staged }),
                  });
                }
                if (result?.state === "failed" && result.runtimeFailure) {
                  return resolve({ state: "failed", runtimeFailure: result.runtimeFailure });
                }
              } catch {
                // Malformed status follows the same unavailable path as an unknown state.
              }
            }
            unreadable(new Error("Readiness response unavailable"));
          });
        },
      );
      request.on("error", unreadable);
      request.end();
    });
  }

  async cleanup(
    context: SandboxNamespaceContext & { readonly revision?: Readonly<AgentRevision> },
  ): Promise<void> {
    const exact =
      context.revision === undefined
        ? undefined
        : this.harnessResource({ namespace: context.namespace, revision: context.revision });
    try {
      await this.cleanupResources(context, exact, context.revision);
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

  private async cleanupResources(
    context: SandboxNamespaceContext,
    exact: SandboxResourceRef | undefined,
    revision: Readonly<AgentRevision> | undefined,
  ): Promise<void> {
    const staged = revision?.credentialDeployment !== undefined;
    const auth = revision?.harnessAuth;
    const pinned =
      staged || (auth?.method === "credential_source" && auth.startup?.delivery === "interceptor");
    // Stop the workload before deleting its immutable inputs or exposure. A
    // retry resumes at the same ownership-fenced objects; PVCs are never listed.
    for (const [apiVersion, kind, suffix = ""] of [
      ["apps/v1", "Deployment"],
      ["v1", "Service"],
      ...(exact ? [["v1", "Service", "-status"] as const] : []),
      ["networking.k8s.io/v1", "NetworkPolicy"],
      ...(staged || !exact
        ? ([
            ["v1", "Secret", "-material"],
            ["v1", "Secret", "-refresh"],
          ] as const)
        : []),
      ["v1", "Secret"],
      ...(staged ? [["v1", "ConfigMap", "-release"] as const] : []),
      ...(exact ? [["v1", "ConfigMap", "-listener"] as const] : []),
      ["v1", "ConfigMap"],
    ] as const) {
      const resources = exact
        ? [
            await read(context, {
              apiVersion,
              kind,
              metadata: {
                namespace: context.namespace.name,
                name: `${exact.resourceName}${suffix}`,
              },
            }),
          ].filter((resource): resource is KubernetesObject => resource !== undefined)
        : (
            await api(context).list(
              apiVersion,
              kind === "Secret" ? "ConfigMap" : kind,
              context.namespace.name,
              undefined,
              undefined,
              undefined,
              undefined,
              `${MANAGED}=${sha256Hex(this.id, 20)},${OWNER}=${context.namespace.id}`,
            )
          ).items;
      for (const candidate of resources) {
        if (
          !exact &&
          (suffix === "-material" || suffix === "-refresh") &&
          !/^strands-[a-f0-9]{32}$/u.test(candidate.metadata?.name ?? "")
        ) {
          continue;
        }
        const resource =
          !exact && kind === "Secret"
            ? await read(context, {
                apiVersion,
                kind,
                metadata: {
                  namespace: context.namespace.name,
                  name: candidate.metadata!.name! + suffix,
                },
              })
            : { ...candidate, apiVersion, kind };
        if (!resource) {
          continue;
        }
        owned(resource, context.namespace.id, this.id);
        const uid = resource.metadata?.uid;
        if (!uid) {
          throw new Error("Cannot remove a Strands Box resource without its exact UID.");
        }
        if (kind === "Deployment" && pinned) {
          const pin = await read(context, {
            apiVersion: "v1",
            kind: "ConfigMap",
            metadata: {
              name: resource.metadata!.name! + "-listener",
              namespace: context.namespace.name,
            },
          });
          if (pin && asRecord(asRecord(pin)?.data)?.deploymentUid !== uid) {
            throw new Error("Refusing to retire a replacement Box execution.");
          }
        }
        try {
          await api(context).delete(
            resource,
            undefined,
            undefined,
            undefined,
            undefined,
            "Foreground",
            { preconditions: { uid } },
          );
        } catch (error) {
          if (!missing(error)) {
            throw error;
          }
        }
        const deadline = Date.now() + 40_000;
        while (await read(context, resource)) {
          if (Date.now() >= deadline) {
            throw new Error("Strands Box resource deletion is not yet confirmed.");
          }
          await delay(250, undefined, { signal: context.signal });
        }
      }
      if (kind === "Deployment" && (pinned || !exact)) {
        // Foreground deletion does not account for an orphan. Keep the
        // listener pin and other evidence until the execution Pod is absent.
        const pin =
          exact &&
          (await read(context, {
            apiVersion: "v1",
            kind: "ConfigMap",
            metadata: { name: exact.resourceName + "-listener", namespace: context.namespace.name },
          }));
        const podUid = asRecord(asRecord(pin)?.data)?.podUid;
        const pods = await api(context).list("v1", "Pod", context.namespace.name);
        if (
          asRecord(pods.metadata)?.continue ||
          pods.metadata?._continue ||
          pods.items.some(({ metadata }) => {
            const labels = metadata?.labels;
            return (
              (podUid && metadata?.uid === podUid) ||
              (labels?.[MANAGED] === sha256Hex(this.id, 20) &&
                labels[OWNER] === context.namespace.id &&
                (!exact ||
                  (labels[AGENT] === exact.agentId && labels[REVISION] === exact.revisionId)))
            );
          })
        ) {
          throw new DependencyUnavailableError("Strands Box execution termination is unconfirmed.");
        }
      }
    }
  }
}
