import type {
  AgentWire,
  AgentDeploymentStatusWire,
  OpenClawConfigurationDocument,
} from "@openclaw-enterprise/contracts";
import type { StoredConfiguration } from "./configuration-store.mts";
import { createAgentRoutes } from "./create-agent-routes.mts";
import { candidateDeploymentError, initialDeploymentProgress } from "./deployment-fixture.mts";
import { fixtureError as error, fixtureResponse as response } from "./preview-rules.mts";

// PATCH is deliberately schema-free in this preview. These fields are copied into
// responses, not certified as Controller records. Narrow only when consuming them.
type StoredAgent = {
  id: unknown;
  namespaceId: unknown;
  name: unknown;
  status: unknown;
  desiredRuntimeState: unknown;
  configurationId: unknown;
  createdAt: unknown;
  servicePrincipalId: unknown;
  activeRevisionId?: unknown;
  backendId?: unknown;
  executionMode?: unknown;
  gatewayManagedMode?: unknown;
  networkProxy?: unknown;
  modelProviderId?: unknown;
  modelProviderUnpublished?: true;
  harnessAuth?: unknown;
  credentialSources?: unknown;
  plugins?: unknown;
  pluginApprovers?: unknown;
  repositoryAccess?: unknown;
  repositoryAssignmentVersion?: string;
  configurationReadError?: unknown;
};
export type StoredDeployment = Omit<
  AgentDeploymentStatusWire,
  "agentId" | "error" | "status" | "cleanup"
> & {
  agentId: unknown;
  status: string;
  cleanup: { status: string; nextAttemptAt: string | null } | null;
  error: ReturnType<typeof candidateDeploymentError> | null;
  reads?: number | undefined;
  cleanupReads?: number;
};
// Snapshots retain unvalidated Agent settings, but their identity, Configuration and
// generated runtime metadata have concrete types. Unreadable historical snapshots
// are a separate stored variant, not a claim that all revisions omit these fields.
export type CreatedRevision = {
  id: string;
  namespaceId: string;
  agentId: unknown;
  revision: number;
  development: boolean;
  backendId: unknown;
  gatewayManagedMode: unknown;
  networkProxy?: unknown;
  createdAt: string;
  configurationId: string;
  configurationKind: StoredConfiguration["kind"];
  configurationGeneration: number;
  configuration: StoredConfiguration["values"];
  secretBindings: StoredConfiguration["secretBindings"];
  harnessAuth: unknown;
  credentialSources: unknown;
  pluginApprovers?: unknown;
  plugins?: { driver: unknown; plugins: unknown };
  harness: {
    id: unknown;
    version: string;
    mode: unknown;
    overrides: Record<string, unknown>;
    configuration: Record<string, unknown>;
  };
  compute: { id: string; implementation: string };
  sandboxDriverId?: string;
  servicePrincipalId: unknown;
  repositoryCredentials?: {
    driver: { id: string; implementation: string };
    deadlineWallMs: number;
    bindings: {
      backendId: string;
      grant: { providerInstanceId: string; repositoryId: string; grantId: string };
    }[];
  };
};
type UnreadableRevision = Pick<
  CreatedRevision,
  "id" | "namespaceId" | "agentId" | "revision" | "development" | "backendId" | "createdAt"
> & {
  configurationReadError: { code: "SAVED_CONFIGURATION_UNREADABLE"; field: string };
  configurationId?: never;
  configurationGeneration?: never;
  harness?: never;
};
type StoredRevision = CreatedRevision | UnreadableRevision;
type LifecycleScenario = Parameters<typeof createAgentRoutes>[0] & {
  agentNetworkProxy?: AgentWire["networkProxy"];
  modelProviderId?: string;
  modelProviderUnpublished?: true;
  harnessOverrides?: Record<string, unknown>;
  candidateSuperseded?: boolean;
  candidateSelected?: boolean;
  agentId?: string;
  agentName?: string;
  agentExecutionMode?: "embedded";
  dedicatedModelDelivery?: "direct" | "interceptor" | "proxy" | null;
  deleting?: boolean;
  stopped?: boolean;
  deployed?: boolean;
  candidateDeploymentStatus?: string;
  stopNoSelection?: boolean;
  firstDeploymentFailed?: boolean;
  firstDeploymentQueued?: boolean;
  credentialSources?: AgentWire["credentialSources"];
  activeRevisionCredentialSources?: AgentWire["credentialSources"];
  credentialWithdrawals?: Readonly<
    Record<
      string,
      {
        state: "pending" | "revoked";
        reason?: string;
        withdrawalInProgress?: boolean;
      }
    >
  >;
  agentPlugins?: AgentWire["plugins"];
  additionalAgents?: readonly Pick<AgentWire, "name" | "plugins">[];
  agentPluginApprovers?: AgentWire["pluginApprovers"];
  repositoryAccess?: AgentWire["repositoryAccess"];
  repositoryAssignmentVersion?: string;
  repositoryAssignmentChangedOnSave?: {
    repositoryAccess: NonNullable<AgentWire["repositoryAccess"]>;
    repositoryAssignmentVersion: string;
  };
  workspaceFiles?: Readonly<Record<string, string>>;
  pluginCapabilities?: { driver: unknown };
  policyState?: string;
  revisionHistory?: number;
  unrecordedHarnessRevision?: number;
  earlierFailedVersion?: number;
  earlierVersionError?: ReturnType<typeof candidateDeploymentError>;
  cleanupStatus?: string;
  deploymentLastAttempt?: NonNullable<AgentDeploymentStatusWire["progress"]>["lastAttempt"];
  candidateDeploymentWarnings?: AgentDeploymentStatusWire["warnings"];
  candidateActivates?: boolean;
  candidateFailsOnPoll?: true;
  emptyAgents?: boolean;
  unreadableAgentConfiguration?: string;
  unreadableRevisionConfiguration?: string;
  transport?: boolean;
  stoppedOnListReread?: boolean;
  deletingOnListReread?: boolean;
  deploymentOnListReread?: "same" | "replacement";
  deletingOnRefresh?: boolean;
  stopElsewhereOnReread?: boolean;
  failedRedeployOnReread?: boolean;
  clearRevisionOnStopReadback?: boolean;
  latestDeploymentReadStatus?: number;
  latestDeploymentReadDelay?: number;
  revisionPageSize?: number;
  hideAgentRevisions?: boolean;
  cleanupCompletes?: boolean;
};
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && (typeof value === "object" || typeof value === "function");
}
function property(value: unknown, key: string): unknown {
  if (value === null || value === undefined) {
    throw new TypeError("Missing preview value");
  }
  const boxed: unknown = Object(value);
  return isRecord(boxed) ? boxed[key] : undefined;
}
function optionalProperty(value: unknown, key: string): unknown {
  return value === null || value === undefined ? undefined : property(value, key);
}
function spreadProperties(value: unknown): Record<string, unknown> {
  const boxed: unknown = Object(value);
  return isRecord(boxed) ? boxed : {};
}
function isCodexModel(value: unknown) {
  if (value === undefined || value === null) {
    return false;
  }
  if (typeof value !== "string") {
    throw new TypeError("Preview primary model has no startsWith method");
  }
  return value.startsWith("codex/");
}
function setPrimaryModel(configuration: OpenClawConfigurationDocument, model: string) {
  const defaults = property(property(configuration, "agents"), "defaults");
  if (!isRecord(defaults)) {
    throw new TypeError("Missing preview model defaults");
  }
  defaults.model = model;
}
function lastPageRevision(page: StoredRevision[]) {
  const last = page.at(-1);
  if (!last) {
    throw new TypeError("Empty preview revision page");
  }
  return last.revision;
}

const currentRevisionId = "rev_00000000-0000-4000-8000-000000000006";
const otherAgentId = "agt_00000000-0000-4000-8000-000000000002";
const candidateRevisionId = "rev_00000000-0000-4000-8000-000000000007";
const hiddenRevisionId = "rev_00000000-0000-4000-8000-000000000008";
// v8, deployed from elsewhere after the page loaded (failedRedeployOnReread).
const redeployRevisionId = "rev_00000000-0000-4000-8000-000000000018";

export function createAgentLifecycle(
  scenario: LifecycleScenario,
  dependencies: {
    namespaceId: string;
    createdAt: string;
    nextId: (prefix: string) => string;
    configs: Map<string, StoredConfiguration>;
    config: StoredConfiguration;
    selectedAuth: unknown;
    deploymentError: (checkedAt: string) => ReturnType<typeof candidateDeploymentError>;
    credentials: Map<string, { transportConfigured: boolean }>;
  },
) {
  const {
    namespaceId,
    createdAt,
    nextId,
    configs,
    config,
    selectedAuth,
    credentials,
    deploymentError,
  } = dependencies;
  const seedAgentId = scenario.agentId ?? "agt_00000000-0000-4000-8000-000000000001";
  const agents = new Map<string, StoredAgent>();
  const revisions = new Map<string, StoredRevision>();
  const deployments = new Map<string, StoredDeployment>();
  const withdrawals = new Map<
    string,
    {
      state: "pending" | "revoked";
      reason?: string;
      withdrawalInProgress?: boolean;
    }
  >(Object.entries(scenario.credentialWithdrawals ?? {}));
  const files = new Map<string, unknown>();
  const stagedWorkspaceFiles = new Map<string, Record<string, string>>();
  const deleted = new Set<string>();
  const clearRevisionOnRead = new Set<string>();
  let runtimeStatusReads = 0;
  let runtimeLogReads = 0;
  let selectedRevisionId: string | null = null;
  if (scenario.candidateSuperseded) {
    // A newer v8 the viewer cannot read superseded v7 and is now selected.
    selectedRevisionId = hiddenRevisionId;
  } else if (scenario.candidateDeploymentStatus) {
    selectedRevisionId =
      scenario.candidateDeploymentStatus === "succeeded" || scenario.candidateSelected
        ? candidateRevisionId
        : currentRevisionId;
  } else if (scenario.deployed) {
    selectedRevisionId = "rev_00000000-0000-4000-8000-000000000001";
  }
  const activeRevisionId =
    scenario.stopNoSelection || scenario.firstDeploymentFailed || scenario.firstDeploymentQueued
      ? null
      : selectedRevisionId;
  let agentReadCount = 0;
  let agentListReadCount = 0;
  let competingRepositorySavePending = scenario.repositoryAssignmentChangedOnSave !== undefined;
  const agent: StoredAgent = {
    id: scenario.agentId ?? "agt_00000000-0000-4000-8000-000000000001",
    namespaceId,
    name: scenario.agentName ?? "Research assistant",
    status: scenario.deleting ? "deleting" : "active",
    desiredRuntimeState: scenario.stopped ? "stopped" : scenario.deployed ? "running" : "stopped",
    configurationId: config.id,
    executionMode: scenario.agentExecutionMode ?? "dedicated",
    gatewayManagedMode: true,
    ...(scenario.agentNetworkProxy === undefined
      ? {}
      : { networkProxy: structuredClone(scenario.agentNetworkProxy) }),
    ...(scenario.modelProviderId && { modelProviderId: scenario.modelProviderId }),
    ...(scenario.modelProviderUnpublished && { modelProviderUnpublished: true }),
    harnessAuth: selectedAuth,
    credentialSources: structuredClone(
      scenario.credentialSources ??
        (optionalProperty(selectedAuth, "method") === "credential_source"
          ? [{ sourceId: property(selectedAuth, "sourceId") }]
          : []),
    ),
    ...(scenario.agentPlugins ? { plugins: structuredClone(scenario.agentPlugins) } : {}),
    ...(scenario.agentPluginApprovers !== undefined
      ? { pluginApprovers: structuredClone(scenario.agentPluginApprovers) }
      : {}),
    servicePrincipalId: "identity_demo_agent",
    createdAt,
    ...(activeRevisionId === null ? {} : { activeRevisionId }),
    ...(scenario.repositoryAccess
      ? { repositoryAccess: structuredClone(scenario.repositoryAccess) }
      : {}),
    ...(scenario.repositoryAssignmentVersion === undefined
      ? {}
      : { repositoryAssignmentVersion: scenario.repositoryAssignmentVersion }),
  };
  for (const [name, content] of Object.entries(scenario.workspaceFiles ?? {})) {
    files.set(`${agent.id}/${name}`, content);
  }

  credentials.set(seedAgentId, { transportConfigured: scenario.transport !== false });
  function snapshot(owner: StoredAgent, id: string, revision: number): CreatedRevision {
    const configuration =
      typeof owner.configurationId === "string" ? configs.get(owner.configurationId) : undefined;
    if (!configuration) {
      throw new TypeError("Missing preview Configuration");
    }
    const defaults = optionalProperty(optionalProperty(configuration.values, "agents"), "defaults");
    const model = optionalProperty(defaults, "model");
    const primaryModel = typeof model === "string" ? model : optionalProperty(model, "primary");
    const runtime = optionalProperty(
      optionalProperty(optionalProperty(defaults, "models"), String(primaryModel)),
      "agentRuntime",
    );
    const harnessId =
      optionalProperty(runtime, "id") ?? (isCodexModel(primaryModel) ? "codex" : "openclaw");
    return {
      id,
      namespaceId,
      agentId: owner.id,
      revision,
      development:
        owner.executionMode === "embedded" || scenario.dedicatedModelDelivery === "direct",
      backendId: owner.backendId ?? null,
      gatewayManagedMode: owner.gatewayManagedMode,
      ...(owner.networkProxy === undefined
        ? {}
        : { networkProxy: structuredClone(owner.networkProxy) }),
      configurationId: configuration.id,
      configurationKind: configuration.kind,
      configurationGeneration: configuration.generation,
      createdAt,
      configuration: structuredClone(configuration.values),
      secretBindings: structuredClone(configuration.secretBindings),
      harnessAuth: structuredClone(owner.harnessAuth),
      credentialSources: structuredClone(
        id === activeRevisionId && scenario.activeRevisionCredentialSources !== undefined
          ? scenario.activeRevisionCredentialSources
          : owner.credentialSources,
      ),
      ...(owner.pluginApprovers !== undefined
        ? { pluginApprovers: structuredClone(owner.pluginApprovers) }
        : {}),
      ...(owner.plugins
        ? {
            plugins: {
              driver: structuredClone(property(scenario.pluginCapabilities, "driver")),
              plugins: structuredClone(owner.plugins),
            },
          }
        : {}),
      harness: {
        id: harnessId,
        version: "demo",
        mode: owner.executionMode,
        overrides: structuredClone(scenario.harnessOverrides ?? {}),
        configuration: {
          modelProvider: structuredClone(
            scenario.harnessOverrides?.modelProvider ?? {
              baseUrl: "https://api.openai.com/v1",
              protocol: "openai-responses",
              supportsStandaloneWebSearch: false,
            },
          ),
        },
      },
      compute: { id: "kubernetes-demo", implementation: "kubernetes" },
      ...(scenario.policyState ? { sandboxDriverId: "sandbox-story" } : {}),
      servicePrincipalId: owner.servicePrincipalId,
      ...(isRecord(owner.repositoryAccess) &&
      Array.isArray(owner.repositoryAccess.repositories) &&
      owner.repositoryAccess.repositories.length
        ? {
            repositoryCredentials: {
              driver: { id: "github-demo", implementation: "github" },
              deadlineWallMs: Date.parse(createdAt) + 3600000,
              bindings: owner.repositoryAccess.repositories.map((binding: unknown) => {
                const repositoryRef = property(binding, "repositoryRef");
                const profile =
                  optionalProperty(binding, "profile") ??
                  property(owner.repositoryAccess, "defaultProfile");
                return {
                  repositoryRef,
                  profile,
                  backendId: "github-demo",
                  grant: {
                    providerInstanceId: "github-demo",
                    repositoryId: `demo-${repositoryRef}`,
                    grantId: `demo-${repositoryRef}-${profile}`,
                  },
                };
              }),
            },
          }
        : {}),
    };
  }
  if (scenario.deployed) {
    const revisionId = scenario.candidateDeploymentStatus
      ? currentRevisionId
      : "rev_00000000-0000-4000-8000-000000000001";
    const currentRevision = snapshot(agent, revisionId, scenario.candidateDeploymentStatus ? 6 : 1);
    if (scenario.candidateDeploymentStatus) {
      currentRevision.createdAt = "2026-09-25T12:00:00.000Z";
      currentRevision.configurationGeneration = 1;
      setPrimaryModel(currentRevision.configuration, "codex/gpt-4.1");
    }
    revisions.set(revisionId, currentRevision);
    if (scenario.revisionHistory) {
      // Earlier deploys of the same Agent, one per day before the current version.
      currentRevision.revision = scenario.revisionHistory;
      for (let number = 1; number < scenario.revisionHistory; number += 1) {
        const older = snapshot(
          agent,
          `rev_00000000-0000-4000-8000-${String(100 + number).padStart(12, "0")}`,
          number,
        );
        older.createdAt = new Date(
          Date.parse(createdAt) - (scenario.revisionHistory - number) * 86_400_000,
        ).toISOString();
        revisions.set(older.id, older);
        // An earlier version whose deployment failed, or that a newer one superseded
        // (earlierVersionError), before a later one succeeded.
        if (scenario.earlierFailedVersion === number) {
          deployments.set(older.id, {
            deploymentId: older.id,
            namespaceId,
            agentId: agent.id,
            status: "failed",
            cleanup: null,
            progress: null,
            error: scenario.earlierVersionError ?? deploymentError(older.createdAt),
            warnings: [],
          });
        }
      }
    }
    deployments.set(revisionId, {
      deploymentId: revisionId,
      namespaceId,
      agentId: agent.id,
      // A failed or still queued first deployment selects no version for service.
      status: scenario.firstDeploymentFailed
        ? "failed"
        : scenario.firstDeploymentQueued
          ? "queued"
          : "succeeded",
      cleanup: null,
      progress: null,
      error: scenario.firstDeploymentFailed ? deploymentError(currentRevision.createdAt) : null,
      warnings: [],
    });
    if (scenario.candidateDeploymentStatus) {
      const candidate = snapshot(agent, candidateRevisionId, 7);
      candidate.createdAt = "2026-09-26T22:52:53.000Z";
      revisions.set(candidate.id, candidate);
      deployments.set(candidate.id, {
        deploymentId: candidate.id,
        namespaceId,
        agentId: agent.id,
        status: scenario.candidateDeploymentStatus,
        cleanup: scenario.cleanupStatus
          ? { status: scenario.cleanupStatus, nextAttemptAt: null }
          : null,
        progress: ["queued", "running"].includes(scenario.candidateDeploymentStatus)
          ? {
              lastAttempt: scenario.deploymentLastAttempt ?? null,
              nextAttemptAt:
                scenario.candidateDeploymentStatus === "queued" ? "2026-09-26T22:53:01.000Z" : null,
            }
          : null,
        error:
          scenario.candidateDeploymentStatus === "failed"
            ? deploymentError(candidate.createdAt)
            : null,
        warnings: scenario.candidateDeploymentWarnings ?? [],
        // The first read is pending, and the next poll records the configured outcome.
        ...(scenario.candidateActivates || scenario.candidateFailsOnPoll ? { reads: 0 } : {}),
      });
    }
  }
  if (!scenario.emptyAgents) {
    const otherAgent = {
      ...agent,
      id: otherAgentId,
      name: "Documentation assistant",
    };
    delete otherAgent.activeRevisionId;
    if (scenario.deploymentOnListReread) {
      const stopped = { ...otherAgent, desiredRuntimeState: "stopped" };
      agents.set(otherAgentId, { ...stopped, name: "Apricot assistant" });
      agents.set(seedAgentId, agent);
      // Leave room to scroll the deployment to the top of a phone after the first row goes.
      for (let index = 1; index <= 4; index += 1) {
        const id = nextId("agt");
        agents.set(id, { ...stopped, id, name: `Support assistant ${index}` });
      }
    } else {
      agents.set(seedAgentId, agent);
      agents.set(otherAgent.id, otherAgent);
      for (const extra of scenario.additionalAgents ?? []) {
        const id = nextId("agt");
        agents.set(id, { ...otherAgent, ...extra, id });
      }
    }
  }
  if (scenario.unreadableAgentConfiguration) {
    delete agent.harnessAuth;
    delete agent.plugins;
    delete agent.pluginApprovers;
    delete agent.repositoryAccess;
    agent.configurationReadError = {
      code: "SAVED_CONFIGURATION_UNREADABLE",
      field: scenario.unreadableAgentConfiguration,
    };
  }
  if (scenario.unreadableRevisionConfiguration) {
    const saved = selectedRevisionId === null ? undefined : revisions.get(selectedRevisionId);
    if (!saved) {
      throw new TypeError("Missing preview revision");
    }
    revisions.set(saved.id, {
      id: saved.id,
      namespaceId: saved.namespaceId,
      agentId: saved.agentId,
      revision: saved.revision,
      development: saved.development,
      backendId: saved.backendId,
      createdAt: saved.createdAt,
      configurationReadError: {
        code: "SAVED_CONFIGURATION_UNREADABLE",
        field: scenario.unreadableRevisionConfiguration,
      },
    });
  }

  const serveCreate = createAgentRoutes(scenario, {
    namespaceId,
    createdAt,
    nextId,
    configs,
    credentials,
    lifecycle: {
      saveAgent: (saved) => {
        agents.set(saved.id, saved);
      },
      snapshot,
      saveRevision: (revision) => {
        revisions.set(revision.id, revision);
      },
      deployments,
      files,
      stagedWorkspaceFiles,
    },
  });
  async function serve(
    resource: string,
    method: string,
    body: unknown,
    url: URL,
  ): Promise<Response | undefined> {
    if (resource === "agents") {
      if (method === "GET") {
        const reread = ++agentListReadCount > 1;
        // Another person's stop completes after the list's first read: no version is selected.
        if (scenario.stoppedOnListReread && reread) {
          for (const listed of agents.values()) {
            listed.desiredRuntimeState = "stopped";
            delete listed.activeRevisionId;
          }
        }
        // Another person's deletion of the first Agent started after the list's first read.
        if (scenario.deletingOnListReread && reread) {
          agent.status = "deleting";
        }
        // While the tab was away another person removed the preceding row and may have deployed v2.
        if (scenario.deploymentOnListReread && agentListReadCount === 2) {
          agents.delete(otherAgentId);
          if (scenario.deploymentOnListReread === "replacement") {
            const next = snapshot(agent, "rev_00000000-0000-4000-8000-000000000002", 2);
            revisions.set(next.id, next);
            deployments.set(next.id, {
              deploymentId: next.id,
              namespaceId,
              agentId: agent.id,
              status: "succeeded",
              cleanup: null,
              progress: null,
              error: null,
              warnings: [],
            });
            agent.activeRevisionId = next.id;
          }
        }
        return response([...agents.values()]);
      }
    }
    const createReply = serveCreate(resource, method, body);
    if (createReply !== undefined) {
      return createReply;
    }

    const agentMatch = resource.match(/^agents\/([^/]+)(.*)$/);
    if (!agentMatch) {
      return undefined;
    }
    const id = agentMatch[1] ?? "";
    const suffix = agentMatch[2] ?? "";
    const saved = agents.get(id);
    if (!saved) {
      return error(404);
    }
    if (suffix === "") {
      if (method === "GET") {
        if (scenario.deletingOnRefresh && ++agentReadCount > 1) {
          saved.status = "deleting";
        }
        // Once the open Logs view has read output, another person stops the Agent and the
        // stop completes: no version is selected for service (stopElsewhereOnReread).
        if (scenario.stopElsewhereOnReread && runtimeLogReads > 0 && saved.activeRevisionId) {
          saved.desiredRuntimeState = "stopped";
          delete saved.activeRevisionId;
        }
        // By the open Logs view's second runtime status poll, another person has deployed v8,
        // whose startup model check timed out: the Agent runs again with no version selected.
        if (
          scenario.failedRedeployOnReread &&
          runtimeStatusReads > 1 &&
          !revisions.has(redeployRevisionId)
        ) {
          const redeploy = snapshot(saved, redeployRevisionId, 8);
          redeploy.createdAt = "2026-09-26T23:10:00.000Z";
          revisions.set(redeploy.id, redeploy);
          deployments.set(redeploy.id, {
            deploymentId: redeploy.id,
            namespaceId,
            agentId: saved.id,
            status: "failed",
            cleanup: null,
            progress: null,
            error: {
              code: "RUNTIME_MODEL_PROBE_TIMEOUT",
              message:
                "The startup model check got no reply from the provider in time. With OpenClaw this includes an unreachable provider (refused connection or unknown host). Check egress, proxy or a custom baseUrl and that the provider responds, then deploy a new version.",
            },
            warnings: [],
          });
          saved.desiredRuntimeState = "running";
          // The API omits the field when no version is selected.
          delete saved.activeRevisionId;
        }
        if (deleted.has(id)) {
          agents.delete(id);
          return error(404);
        }
        if (clearRevisionOnRead.delete(id)) {
          delete saved.activeRevisionId;
        }
        return response(saved);
      }
      if (method === "PATCH") {
        if (
          scenario.repositoryAssignmentChangedOnSave &&
          id === seedAgentId &&
          optionalProperty(body, "repositoryAccess") !== undefined
        ) {
          if (competingRepositorySavePending) {
            // The other editor saves after the Console rereads the draft.
            Object.assign(saved, structuredClone(scenario.repositoryAssignmentChangedOnSave));
            competingRepositorySavePending = false;
          }
          const expectedVersion = optionalProperty(body, "expectedRepositoryAssignmentVersion");
          if (
            expectedVersion !== undefined &&
            expectedVersion !== saved.repositoryAssignmentVersion
          ) {
            return response(null, 409, "RESOURCE_CONFLICT", {}, undefined, [
              {
                path: "/expectedRepositoryAssignmentVersion",
                code: "INVALID_VALUE",
              },
            ]);
          }
        }
        Object.assign(saved, body);
        if (saved.networkProxy === null) {
          delete saved.networkProxy;
        }
        return response(saved);
      }
      if (method === "DELETE") {
        saved.status = "deleting";
        saved.desiredRuntimeState = "stopped";
        deleted.add(id);
        return response(saved, 202);
      }
    }
    if (suffix === "/stop" && method === "POST") {
      saved.desiredRuntimeState = "stopped";
      if (scenario.clearRevisionOnStopReadback) {
        clearRevisionOnRead.add(id);
      }
      return response(saved, 202);
    }
    if (suffix === "/deploy" && method === "POST") {
      const development = optionalProperty(body, "development") === true;
      if (
        !development &&
        (saved.executionMode === "embedded" || scenario.dedicatedModelDelivery === "direct")
      ) {
        const reason =
          saved.executionMode === "embedded"
            ? "Embedded Agents share the Gateway and its startup credentials."
            : "The Agent runs without an execution Sandbox.";
        return error(
          409,
          "RESOURCE_CONFLICT",
          `${reason} For testing, select Development mode or send development: true for this deployment.`,
        );
      }
      const lastRevision = Math.max(
        0,
        ...[...revisions.values()]
          .filter((item) => item.agentId === id)
          .map((item) => item.revision),
      );
      const next = snapshot(saved, nextId("rev"), lastRevision + 1);
      next.development = development;
      next.harness.overrides = spreadProperties(optionalProperty(body, "harnessOverrides") ?? {});
      next.harness.configuration = {
        modelProvider: next.harness.overrides.modelProvider ?? {
          baseUrl: "https://api.openai.com/v1",
          protocol: "openai-responses",
          supportsStandaloneWebSearch: false,
        },
      };
      revisions.set(next.id, next);
      const stagedFiles = stagedWorkspaceFiles.get(id);
      for (const [filename, content] of Object.entries(stagedFiles ?? {})) {
        files.set(`${id}/${filename}`, content);
      }
      stagedWorkspaceFiles.delete(id);
      saved.desiredRuntimeState = "running";
      deployments.set(next.id, {
        deploymentId: next.id,
        namespaceId,
        agentId: id,
        status: "queued",
        cleanup: null,
        progress: initialDeploymentProgress("queued", createdAt),
        reads: 0,
        error: null,
        warnings: [],
      });
      return response(next, 202);
    }
    if (suffix === "/revisions" && method === "GET") {
      if (scenario.latestDeploymentReadStatus) {
        return error(scenario.latestDeploymentReadStatus);
      }
      if (scenario.latestDeploymentReadDelay) {
        await new Promise((resolve) => setTimeout(resolve, scenario.latestDeploymentReadDelay));
      }
      // Summaries, newest first, one page at a time; a cursor continues below a revision.
      const limit = Number(url.searchParams.get("limit") ?? scenario.revisionPageSize ?? 50);
      const cursor = url.searchParams.get("cursor");
      const before = cursor ? Number(cursor.slice("v1.".length)) : Infinity;
      const remaining = (scenario.hideAgentRevisions ? [] : [...revisions.values()])
        .filter((item) => item.agentId === id && item.revision < before)
        .sort((left, right) => right.revision - left.revision);
      const page = remaining.slice(0, limit);
      return response(
        page.map((item) => ({
          id: item.id,
          namespaceId: item.namespaceId,
          agentId: item.agentId,
          revision: item.revision,
          development: item.development,
          backendId: item.backendId,
          configurationId: item.configurationId,
          configurationGeneration: item.configurationGeneration,
          ...("networkProxy" in item && item.networkProxy !== undefined
            ? { networkProxy: item.networkProxy }
            : {}),
          harness:
            item.agentId === seedAgentId &&
            scenario.unrecordedHarnessRevision === item.revision &&
            item.harness
              ? { id: item.harness.id, version: item.harness.version, mode: item.harness.mode }
              : item.harness,
          createdAt: item.createdAt,
          // The API lists each version's deployment outcome and error code (finding 2422).
          deploymentStatus: deployments.get(item.id)?.status ?? null,
          deploymentErrorCode: deployments.get(item.id)?.error?.code ?? null,
        })),
        200,
        undefined,
        { nextCursor: remaining.length > limit ? `v1.${lastPageRevision(page)}` : null },
      );
    }
    if (suffix.startsWith("/revisions/") && method === "GET") {
      const revision = revisions.get(suffix.split("/")[2] ?? "");
      if (!revision || revision.agentId !== id) {
        return error(404, "NOT_FOUND", "The requested platform resource was not found.");
      }
      if (
        revision.agentId === seedAgentId &&
        scenario.unrecordedHarnessRevision === revision.revision
      ) {
        return response({
          id: revision.id,
          namespaceId: revision.namespaceId,
          agentId: revision.agentId,
          revision: revision.revision,
          development: revision.development,
          backendId: revision.backendId,
          createdAt: revision.createdAt,
          configurationReadError: {
            code: "SAVED_CONFIGURATION_UNREADABLE",
            field: "configuration",
          },
        });
      }
      return scenario.hideAgentRevisions ? error(403, "FORBIDDEN") : response(revision);
    }
    if (
      suffix.startsWith("/deployments/") &&
      !suffix.endsWith("/runtime") &&
      !suffix.endsWith("/runtime/logs") &&
      method === "GET"
    ) {
      const deployment = deployments.get(suffix.split("/")[2] ?? "");
      if (!deployment || deployment.agentId !== id) {
        return error(404, "NOT_FOUND", "The requested platform resource was not found.");
      }
      if (scenario.hideAgentRevisions) {
        return error(403, "FORBIDDEN");
      }
      if (scenario.cleanupCompletes && deployment.cleanup) {
        deployment.cleanupReads = (deployment.cleanupReads ?? 0) + 1;
        if (deployment.cleanupReads >= 3) {
          deployment.cleanup = { status: "succeeded", nextAttemptAt: null };
        }
      }
      if (deployment.reads !== undefined && ++deployment.reads > 1) {
        delete deployment.reads;
        deployment.progress = null;
        if (scenario.candidateFailsOnPoll && deployment.deploymentId === candidateRevisionId) {
          deployment.status = "failed";
          deployment.error ??= deploymentError(
            revisions.get(candidateRevisionId)?.createdAt ?? createdAt,
          );
        } else {
          deployment.status = "succeeded";
          saved.desiredRuntimeState = "running";
          saved.activeRevisionId = deployment.deploymentId;
        }
      }
      const { reads: _reads, cleanupReads: _cleanupReads, ...status } = deployment;
      return response(status);
    }
    const withdrawalMatch = /^\/credential-sources\/([^/]+)\/(withdrawal|withdraw)$/.exec(suffix);
    if (withdrawalMatch) {
      const sourceId = decodeURIComponent(withdrawalMatch[1] ?? "");
      const action = withdrawalMatch[2];
      const revisionId =
        typeof saved.activeRevisionId === "string"
          ? saved.activeRevisionId
          : (selectedRevisionId ?? "rev_00000000-0000-4000-8000-000000000001");
      if (action === "withdrawal" && method === "GET") {
        const record = withdrawals.get(sourceId);
        if (!record) {
          return error(404, "NOT_FOUND", "No credential withdrawal record exists for this source.");
        }
        return response({
          namespaceId,
          agentId: id,
          revisionId,
          credentialSourceId: sourceId,
          state: record.state,
          requestedBy: "storybook-operator",
          requestedAt: createdAt,
          ...(record.state === "revoked" ? { completedAt: createdAt } : {}),
          ...(record.reason ? { reason: record.reason } : {}),
          withdrawalInProgress: record.withdrawalInProgress ?? false,
        });
      }
      if (action === "withdraw" && method === "POST") {
        const next = { state: "pending" as const, withdrawalInProgress: true };
        withdrawals.set(sourceId, next);
        return response(
          {
            namespaceId,
            agentId: id,
            revisionId,
            credentialSourceId: sourceId,
            state: next.state,
            requestedBy: "storybook-operator",
            requestedAt: createdAt,
            withdrawalInProgress: true,
          },
          202,
        );
      }
    }
    if (suffix.startsWith("/workspace/files/")) {
      const filename = decodeURIComponent(suffix.split("/").at(-1) ?? "undefined");
      const key = `${id}/${filename}`;
      if (method === "PUT") {
        files.set(key, property(body, "content"));
      }
      if (["GET", "PUT"].includes(method)) {
        return response({
          name: filename,
          content:
            files.get(key) ??
            `# ${filename}\n\nDemo workspace guidance. Edit this text and save to the local fixture.\n`,
        });
      }
    }

    return undefined;
  }
  return {
    serve,
    seedAgent: (): Readonly<StoredAgent> => ({ ...agent }),
    lookupAgent: (
      id: string,
    ): Readonly<Pick<StoredAgent, "activeRevisionId" | "credentialSources">> | undefined => {
      const saved = agents.get(id);
      return saved === undefined
        ? undefined
        : { activeRevisionId: saved.activeRevisionId, credentialSources: saved.credentialSources };
    },
    hasAgentRevision: (agentId: string, revisionId: string) =>
      revisions.get(revisionId)?.agentId === agentId,
    recordRuntimeStatusRead: () => {
      runtimeStatusReads += 1;
    },
    recordRuntimeLogRead: () => {
      runtimeLogReads += 1;
    },
  };
}
