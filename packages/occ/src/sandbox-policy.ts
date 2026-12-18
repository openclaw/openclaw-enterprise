import { isDeepStrictEqual } from "node:util";
import {
  checkedSandboxPolicySnapshot,
  defaultDeploymentSandboxPolicy,
} from "./sandbox-policy-admission.ts";
import {
  ANY_EXECUTABLE,
  SandboxNetworkPolicyConfiguration,
  SandboxNetworkRangeLimitError,
  assertExecutionAdmission,
  ConfigurationValidationError,
  derivePublicOnlyAdditions,
  networkGrantAdmissionDetails,
  requireConfiguration,
  validateSandboxNetworkGrants,
  type Agent,
  type AgentRevision,
  type ComputeDriver,
  type ConfigurationResult,
  type DriverConfigurationDescriptor,
  type ErrorDetail,
  type ResourceRef,
  type SandboxDriver,
  type SandboxNetworkPolicyScope,
  type SandboxFacet,
  type SandboxNetworkGrant,
  type RepositoryNetworkPolicyCeiling,
  type SandboxPolicy,
  type SandboxPolicyRecommendations,
  type SandboxPolicySnapshot,
} from "@openclaw-enterprise/contracts";
import { immutableCopy } from "@openclaw-enterprise/utils";
import type { DriverConfigurationRegistry } from "./configuration-registry.ts";
import { workMatchesRevision } from "./controller-work.ts";
import { controllerWorkDeploymentStatus } from "./deployment-work-status.ts";
import type { ControllerAuthority } from "./controller-authority.ts";
import type { CredentialNetworkRestriction } from "./agent-deployment-admission.ts";
import type { HarnessResolver } from "./agent-harness-topology.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import {
  DependencyUnavailableError,
  ResourceStateConflictError,
  SandboxNetworkPolicyConflictError,
  ScopeViolationError,
} from "./errors.ts";
import type { PlatformReadView } from "./ports/platform-read-view.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import { exactNamespace, lockNamespace } from "./resource-scope.ts";

function editableSandboxPolicy(
  agent: Readonly<Agent> | undefined,
  previous: Readonly<SandboxPolicy> | undefined,
  expectedVersion: number,
) {
  if (agent?.status !== "active" || agent.sandboxPolicyEditing !== true) {
    throw new ResourceStateConflictError("Policy editing is disabled for this Agent.");
  }
  if (
    previous === undefined ||
    previous.version !== expectedVersion ||
    previous.application?.state === "pending"
  ) {
    throw new ResourceStateConflictError(
      "The policy changed or an application is still pending. Reload before editing.",
    );
  }
  return { agent, previous };
}

export interface SandboxPolicyPreview {
  readonly additions: readonly SandboxNetworkGrant[];
  readonly restrictions: readonly CredentialNetworkRestriction[];
}

interface SandboxPolicyDependencies {
  readonly checkLiveCredentialNetwork: (
    driver: SandboxDriver,
    revision: Readonly<AgentRevision>,
    snapshot: SandboxPolicySnapshot,
    ceiling: readonly SandboxNetworkGrant[],
  ) => void;
  readonly reviewCredentialNetwork: (
    state: PlatformReadView,
    agent: Readonly<Agent>,
    snapshot: SandboxPolicySnapshot,
    resolveHarness: HarnessResolver | undefined,
  ) => Promise<readonly CredentialNetworkRestriction[]>;
  readonly repositoryCeiling: (namespaceId: string) => RepositoryNetworkPolicyCeiling;
  readonly installationId: string;
  readonly ceilingSeed: readonly SandboxNetworkGrant[];
  readonly ceilingSeedSupplied: boolean;
  readonly transactions: Pick<ControllerTransactions, "read" | "transact">;
  readonly authority: Pick<
    ControllerAuthority,
    "authorize" | "authorizationDecision" | "holdAuthority" | "canRead"
  >;
  readonly record: (
    state: PlatformUnitOfWork,
    operation: Parameters<PlatformUnitOfWork["operations"]["append"]>[0],
  ) => Promise<void>;
  readonly resolveConfiguration: DriverConfigurationRegistry["resolve"];
  readonly hasSandboxSelection: () => boolean;
  readonly selectSandbox: () => SandboxDriver;
  readonly selectedCompute: () => ComputeDriver;
  readonly timestamp: () => string;
}

const NO_SANDBOX_DRIVER_NETWORK_POLICY =
  "This Installation selects no Sandbox Driver, so Agents run without a Sandbox: there are no policy denials, suggestions or Agent network rules.";
const SANDBOX_DRIVER_WITHOUT_NETWORK_POLICY =
  "The selected Sandbox Driver does not support per-Agent network policy.";

function requireNetworkPolicyFacet(facet: SandboxFacet): void {
  if (facet !== "networking") {
    throw new ResourceStateConflictError(
      `Agent policy editing is unsupported for the ${facet} facet.`,
    );
  }
}

function revisionSupportsLivePolicy(
  revision: Readonly<AgentRevision> | undefined,
  driver: SandboxDriver | undefined,
): boolean {
  if (!revision) {
    return false;
  }
  // Repository delivery composes a separate policy that requires a deployment.
  if (
    revision.credentialDeployment &&
    (!driver?.networkPolicy?.live ||
      revision.sandboxDriverId !== driver.id ||
      revision.sandboxPolicy?.implementation !== driver.implementation ||
      revision.sandboxPolicy.repositoryNetworkPolicy !== undefined ||
      revision.credentialDeployment.bindings.some(({ consumer }) => consumer.kind === "repository"))
  ) {
    return false;
  }
  try {
    assertExecutionAdmission(revision);
    return true;
  } catch {
    return false;
  }
}

// The active pointer is published before the Harness is serving. Until activation
// completes, a deployment retry can still reinstall the deployment's original rules.
async function activationComplete(
  state: PlatformReadView,
  revision: Readonly<AgentRevision>,
): Promise<boolean> {
  if (!revision.credentialDeployment) {
    return true;
  }
  const work = await state.operations.findWork(`agent_revision:${revision.id}:reconcile`);
  return (
    work !== undefined &&
    workMatchesRevision(work, revision) &&
    controllerWorkDeploymentStatus(work) === "succeeded"
  );
}

function policyResource(namespaceId: string, agentId: string): ResourceRef {
  return { kind: "sandbox_policy", id: `sbp_${agentId.slice(4)}`, namespaceId };
}

export function createSandboxPolicyOperations(dependencies: SandboxPolicyDependencies) {
  const { read, transact } = dependencies.transactions;
  const { authorize, authorizationDecision, holdAuthority } = dependencies.authority;

  async function requireInstallationCeiling(state: PlatformReadView) {
    const ceiling = await state.installations.getSandboxNetworkPolicyCeiling();
    if (ceiling === undefined || ceiling.installationId !== dependencies.installationId) {
      throw new DependencyUnavailableError(
        "The Installation network policy ceiling has not been initialized.",
      );
    }
    return ceiling;
  }

  /** Trusted API startup only. Existing saved rules remain authoritative. */
  async function initializeSandboxNetworkPolicyCeiling(
    actorId?: string,
  ): Promise<{ seedIgnored: boolean }> {
    const initialize = async (state: PlatformUnitOfWork) => {
      const installation = await state.installations.getInstallation();
      if (installation?.id !== dependencies.installationId) {
        throw new ScopeViolationError("Ceiling startup requires the server-owned Installation.");
      }
      await state.installations.holdSandboxNetworkPolicyCeiling("exclusive");
      const previous = await state.installations.getSandboxNetworkPolicyCeiling();
      if (previous !== undefined) {
        return {
          seedIgnored:
            dependencies.ceilingSeedSupplied &&
            !isDeepStrictEqual(previous.rules, dependencies.ceilingSeed),
        };
      }
      const bootstrapActor = actorId ?? (await state.installations.getBootstrapActor());
      if (bootstrapActor === undefined) {
        throw new DependencyUnavailableError(
          "Ceiling initialization requires the Installation bootstrap identity.",
        );
      }
      const saved = await state.installations.saveSandboxNetworkPolicyCeiling(
        {
          installationId: dependencies.installationId,
          version: 1,
          rules: dependencies.ceilingSeed,
          updatedAt: dependencies.timestamp(),
          updatedBy: bootstrapActor,
        },
        0,
      );
      if (saved === undefined) {
        throw new ResourceStateConflictError("The Installation ceiling changed during startup.");
      }
      await appendCeilingAudit(state, bootstrapActor, saved, "initialize");
      return { seedIgnored: false };
    };
    return transact(initialize, { readCommitted: true });
  }

  async function getInstallationSandboxNetworkPolicyCeiling(principalId: string) {
    await authorize(principalId, "administer", {
      kind: "installation",
      id: dependencies.installationId,
    });
    return read((state) => requireInstallationCeiling(state));
  }

  async function validateInstallationSandboxNetworkPolicyCeiling(
    principalId: string,
    expectedVersion: number,
    rules: unknown,
  ): Promise<ConfigurationResult<{ readonly rules: readonly SandboxNetworkGrant[] }>> {
    const target = { kind: "installation", id: dependencies.installationId } as const;
    return transact(
      async (state) => {
        await holdAuthority(state);
        await authorize(principalId, "administer", target);
        await state.installations.holdSandboxNetworkPolicyCeiling("shared");
        await authorize(principalId, "administer", target);
        const previous = await requireInstallationCeiling(state);
        if (previous.version !== expectedVersion) {
          throw new ResourceStateConflictError(
            "The Installation ceiling changed. Reload before reviewing.",
          );
        }
        try {
          validateSandboxNetworkGrants(rules, "/rules");
          return { success: true, data: { rules: immutableCopy(rules) } };
        } catch (error) {
          if (error instanceof ConfigurationValidationError) {
            return { success: false, error: error.error };
          }
          throw error;
        }
      },
      { readCommitted: true },
    );
  }

  async function updateInstallationSandboxNetworkPolicyCeiling(
    principalId: string,
    expectedVersion: number,
    rules: readonly SandboxNetworkGrant[],
  ) {
    const target = { kind: "installation", id: dependencies.installationId } as const;
    return transact(
      async (state) => {
        await holdAuthority(state);
        await authorize(principalId, "administer", target);
        validateSandboxNetworkGrants(rules, "/rules");
        await state.installations.holdSandboxNetworkPolicyCeiling("exclusive");
        // The write retains session/IAM authority through COMMIT and rechecks after this wait.
        await authorize(principalId, "administer", target);
        const previous = await requireInstallationCeiling(state);
        if (previous.version !== expectedVersion) {
          throw new ResourceStateConflictError(
            "The Installation ceiling changed. Reload before saving.",
          );
        }
        if (isDeepStrictEqual(previous.rules, rules)) {
          return previous;
        }
        const saved = await state.installations.saveSandboxNetworkPolicyCeiling(
          {
            ...previous,
            rules: immutableCopy(rules),
            version: expectedVersion + 1,
            updatedAt: dependencies.timestamp(),
            updatedBy: principalId,
          },
          expectedVersion,
        );
        if (saved === undefined) {
          throw new ResourceStateConflictError(
            "The Installation ceiling changed. Reload before saving.",
          );
        }
        await appendCeilingAudit(state, principalId, saved, "update");
        return saved;
      },
      { readCommitted: true },
    );
  }

  async function appendCeilingAudit(
    state: PlatformUnitOfWork,
    actorId: string,
    ceiling: import("@openclaw-enterprise/contracts").InstallationSandboxNetworkPolicyCeiling,
    operation: string,
  ) {
    await state.audit.append({
      id: `aud_${crypto.randomUUID()}`,
      installationId: dependencies.installationId,
      occurredAt: dependencies.timestamp(),
      kind: "mutation",
      source: "occ",
      actorId,
      action: `openclaw.installation.sandbox_network_policy_ceiling.${operation}`,
      resource: { kind: "installation", id: dependencies.installationId },
      outcome: "success",
      details: {
        version: ceiling.version,
        rules: ceiling.rules,
      },
    });
  }

  function sandboxDriver(): SandboxDriver | undefined {
    if (!dependencies.hasSandboxSelection()) {
      return undefined;
    }
    try {
      return dependencies.selectSandbox();
    } catch {
      throw new DependencyUnavailableError("The selected Sandbox Driver is unavailable.");
    }
  }

  async function authorizePolicyEdit(principalId: string, namespaceId: string, agentId: string) {
    await authorize(principalId, "manage_policy", {
      kind: "agent",
      id: agentId,
      namespaceId,
    });
    const resource = policyResource(namespaceId, agentId);
    await authorize(principalId, "update", resource);
    return resource;
  }

  async function authorizeAgentSandboxPolicyWrite(
    principalId: string,
    namespaceId: string,
    agentId: string,
    facet: SandboxFacet,
    operation: "save" | "apply" = "save",
  ): Promise<void> {
    requireNetworkPolicyFacet(facet);
    const resource = await authorizePolicyEdit(principalId, namespaceId, agentId);
    if (operation === "apply") {
      await authorize(principalId, "read", resource);
    }
  }

  function canReadAgentSandboxPolicy(
    principalId: string,
    agent: Pick<Agent, "id" | "namespaceId">,
  ) {
    return dependencies.authority.canRead(principalId, policyResource(agent.namespaceId, agent.id));
  }

  async function authorizePolicyRead(principalId: string, namespaceId: string, agentId: string) {
    await authorize(principalId, "read", { kind: "agent", id: agentId, namespaceId });
    await authorize(principalId, "read", policyResource(namespaceId, agentId));
  }

  function networkPolicyUnavailable(): string | undefined {
    const driver = sandboxDriver();
    if (driver === undefined) {
      return NO_SANDBOX_DRIVER_NETWORK_POLICY;
    }
    return driver.networkPolicy === undefined || driver.admitNetworkPolicy === undefined
      ? SANDBOX_DRIVER_WITHOUT_NETWORK_POLICY
      : undefined;
  }

  function requireNetworkPolicyAvailable(): void {
    const unavailable = networkPolicyUnavailable();
    if (unavailable !== undefined) {
      throw new ResourceStateConflictError(unavailable);
    }
  }

  async function policyConfigurationDescriptor(
    state: PlatformReadView,
    principalId: string,
    agent: Readonly<Agent>,
    policy: Readonly<SandboxPolicy>,
    revision: Readonly<AgentRevision> | undefined,
    facet: SandboxFacet,
  ): Promise<DriverConfigurationDescriptor | undefined> {
    const driver = sandboxDriver();
    if (driver?.networkPolicy === undefined) {
      return undefined;
    }
    const entry = dependencies.resolveConfiguration(
      "sandbox",
      driver.id,
      "agent",
      "sandbox-network-policy",
    );
    const resource = { kind: "agent" as const, id: agent.id, namespaceId: agent.namespaceId };
    const manage = await authorizationDecision(principalId, "manage_policy", resource);
    const update = await authorizationDecision(principalId, "update", {
      kind: "sandbox_policy",
      id: policy.id,
      namespaceId: agent.namespaceId,
    });
    const editable =
      agent.status === "active" &&
      agent.sandboxPolicyEditing === true &&
      policy.application?.state !== "pending";
    const canSave = editable && manage.decision.allowed && update.decision.allowed;
    const canApply =
      canSave &&
      driver.networkPolicy.live &&
      policy.repositoryNetworkPolicy === undefined &&
      revision?.sandboxPolicy?.repositoryNetworkPolicy === undefined &&
      agent.desiredRuntimeState === "running" &&
      revisionSupportsLivePolicy(revision, driver) &&
      revision?.sandboxPolicy !== undefined &&
      revision.sandboxDriverId === driver.id &&
      (await activationComplete(state, revision));
    const href = `/namespaces/${encodeURIComponent(agent.namespaceId)}/agents/${encodeURIComponent(agent.id)}/sandbox-policy/${facet}`;
    return {
      capability: entry.capability,
      driverId: entry.driverId,
      implementation: entry.implementation,
      scope: entry.contribution.scope,
      key: entry.contribution.key,
      configurationSchema: entry.contribution.configurationSchema,
      binding: entry.binding,
      actions: {
        read: { method: "GET", href, available: true },
        validate: { method: "POST", href: `${href}/validate`, available: canSave },
        save: { method: "PUT", href, available: canSave },
        apply: { method: "POST", href: `${href}/apply`, available: canApply },
      },
    };
  }

  async function validateAgentSandboxPolicy(
    principalId: string,
    namespaceId: string,
    agentId: string,
    facet: SandboxFacet,
    expectedVersion: number,
    additions: unknown,
    resolveHarness?: HarnessResolver,
  ): Promise<ConfigurationResult<SandboxPolicyPreview>> {
    requireNetworkPolicyFacet(facet);
    await authorizePolicyEdit(principalId, namespaceId, agentId);
    requireNetworkPolicyAvailable();
    return transact(
      async (state) => {
        await state.installations.holdSandboxNetworkPolicyCeiling("shared");
        await exactNamespace(state, namespaceId);
        const { agent, previous } = editableSandboxPolicy(
          await state.agents.findAgent(namespaceId, agentId),
          await state.sandboxPolicies.find(namespaceId, agentId),
          expectedVersion,
        );
        try {
          const data = await reviewNetworkEdit(
            state,
            principalId,
            agent,
            previous,
            additions,
            resolveHarness,
          );
          return { success: true, data };
        } catch (error) {
          if (error instanceof ResourceStateConflictError && error.details?.length) {
            return {
              success: false,
              error: {
                details: error.details as [ErrorDetail, ...ErrorDetail[]],
              },
            };
          }
          throw error;
        }
      },
      { readCommitted: true },
    );
  }

  const unreadableRevisionReason =
    "This controller cannot read the active revision. Use a compatible controller and Worker to inspect or stop it.";

  async function activePolicyRevision(
    state: PlatformReadView,
    agent: Readonly<Agent>,
    hasRepositoryPolicy: boolean,
  ) {
    const { namespaceId, id, activeRevisionId } = agent;
    if (activeRevisionId === undefined) {
      return undefined;
    }
    if (!hasRepositoryPolicy) {
      return state.revisions.findRevision(namespaceId, id, activeRevisionId);
    }
    // Keep saved grants readable without inferring settings from an unreadable revision.
    const revision = await state.revisions.findRevisionForBrowsing(
      namespaceId,
      id,
      activeRevisionId,
    );
    return revision && "configurationReadError" in revision ? null : revision;
  }

  async function getAgentSandboxPolicy(
    principalId: string,
    namespaceId: string,
    agentId: string,
    facet: SandboxFacet,
  ) {
    requireNetworkPolicyFacet(facet);
    await authorizePolicyRead(principalId, namespaceId, agentId);
    return read(async (state) => {
      await exactNamespace(state, namespaceId);
      const agent = await state.agents.findAgent(namespaceId, agentId);
      const policy = await state.sandboxPolicies.find(namespaceId, agentId);
      if (agent === undefined || policy === undefined) {
        throw new ScopeViolationError("The Agent policy is unavailable in this Namespace.");
      }
      const revision = await activePolicyRevision(
        state,
        agent,
        policy.repositoryNetworkPolicy !== undefined,
      );
      const driver = sandboxDriver();
      const unavailableReason =
        revision === null ? unreadableRevisionReason : networkPolicyUnavailable();
      const defaults =
        revision === null
          ? null
          : (revision?.sandboxPolicy?.defaults ??
            driver?.admitNetworkPolicy?.([], policy.version).defaults ??
            null);
      return {
        policy,
        configuration: await policyConfigurationDescriptor(
          state,
          principalId,
          agent,
          policy,
          revision ?? undefined,
          facet,
        ),
        editingEnabled: agent.sandboxPolicyEditing === true,
        protectedExecution:
          revision === null
            ? null
            : revision !== undefined && !revisionSupportsLivePolicy(revision, driver),
        capability: revision === null ? null : (driver?.networkPolicy ?? null),
        ...(unavailableReason === undefined ? {} : { unavailableReason }),
        ceiling: (await requireInstallationCeiling(state)).rules,
        repositoryNetworkPolicyCeiling: dependencies.repositoryCeiling(namespaceId),
        defaults,
        // A fresh deploy carries the saved version into its Sandbox; no application is
        // requested for it (D773).
        ...(revision?.sandboxPolicy === undefined
          ? {}
          : {
              defaultsRevisionId: revision.id,
              deployedPolicyVersion: revision.sandboxPolicy.version,
            }),
      };
    });
  }

  // TODO: Replace this temporary admission switch with the platform Guardrails primitive.
  async function setAgentSandboxPolicyEditing(
    principalId: string,
    namespaceId: string,
    agentId: string,
    facet: SandboxFacet,
    enabled: boolean,
  ): Promise<Readonly<Agent>> {
    requireNetworkPolicyFacet(facet);
    await authorize(principalId, "administer", {
      kind: "installation",
      id: dependencies.installationId,
    });
    await authorize(principalId, "administer", {
      kind: "agent",
      id: agentId,
      namespaceId,
    });
    return transact(async (state) => {
      await lockNamespace(state, namespaceId);
      const agent = await state.agents.lockAgent(namespaceId, agentId);
      if (agent === undefined || agent.status !== "active") {
        throw new ResourceStateConflictError("The Agent is unavailable for policy configuration.");
      }
      // Require Driver support when enabling edits. Turning them off stays available.
      if (enabled) {
        requireNetworkPolicyAvailable();
      }
      const updated = await state.agents.setSandboxPolicyEditing(namespaceId, agentId, enabled);
      if (updated === undefined) {
        throw new ResourceStateConflictError("The Agent changed.");
      }
      return updated;
    });
  }

  function admitAgentNetworkPolicy(
    ceiling: readonly SandboxNetworkGrant[],
    input: unknown,
    version: number,
    defaults?: SandboxPolicySnapshot["defaults"],
    scope?: SandboxNetworkPolicyScope,
  ): SandboxPolicySnapshot {
    const driver = sandboxDriver();
    if (driver?.networkPolicy === undefined || driver.admitNetworkPolicy === undefined) {
      throw new ResourceStateConflictError(
        networkPolicyUnavailable() ?? SANDBOX_DRIVER_WITHOUT_NETWORK_POLICY,
      );
    }
    const { contribution } = dependencies.resolveConfiguration(
      "sandbox",
      driver.id,
      "agent",
      "sandbox-network-policy",
    );
    let admissionMessage = "The Sandbox Driver refused the requested policy.";
    try {
      // OCC owns the grant shape it stores and checks against the ceiling. A Driver's
      // contribution can only narrow it, so the shared rules always run first.
      validateSandboxNetworkGrants(input);
      const additions = immutableCopy(input);
      requireConfiguration(contribution, { additions });
      const details = networkGrantAdmissionDetails(
        additions,
        ceiling,
        driver.networkPolicy,
        "/additions",
      );
      if (details.length > 0) {
        admissionMessage = details.some((detail) => detail.code === "OUTSIDE_CEILING")
          ? "The requested network policy exceeds the Installation delegation ceiling."
          : "The selected Sandbox Driver cannot enforce the requested network rule.";
        throw new ConfigurationValidationError(details as [ErrorDetail, ...ErrorDetail[]]);
      }
      const publicOnlyAdditions = derivePublicOnlyAdditions(additions, ceiling);
      return checkedSandboxPolicySnapshot(
        driver,
        additions,
        version,
        defaults,
        publicOnlyAdditions ? { ...scope, publicOnlyAdditions } : scope,
      );
    } catch (error) {
      if (error instanceof SandboxNetworkRangeLimitError) {
        throw new SandboxNetworkPolicyConflictError(error.message, "/additions");
      }
      if (error instanceof SandboxNetworkPolicyConflictError) {
        throw error;
      }
      if (error instanceof ConfigurationValidationError) {
        throw new ResourceStateConflictError(admissionMessage, error.error.details);
      }
      throw new ResourceStateConflictError(
        "The Sandbox Driver cannot enforce the complete requested policy.",
        [
          {
            path: "",
            code: "INVALID_VALUE",
            message: "The selected Driver could not validate the configuration.",
          },
        ],
      );
    }
  }

  // The Driver checks whether saved grants overlap its repository route. Read authority
  // must precede a refusal that names a saved grant.
  async function refuseRepositoryNetworkOverlap(
    principalId: string,
    policy: Readonly<SandboxPolicy> | undefined,
  ): Promise<void> {
    if (policy === undefined || policy.additions.length === 0) {
      return;
    }
    await authorize(principalId, "read", {
      kind: "sandbox_policy",
      id: policy.id,
      namespaceId: policy.namespaceId,
    });
    const driver = sandboxDriver();
    if (!driver?.admitNetworkPolicy) {
      return;
    }
    try {
      driver.admitNetworkPolicy(policy.additions, policy.version, undefined, {
        repositoryCredentials: true,
      });
    } catch (error) {
      if (error instanceof SandboxNetworkPolicyConflictError) {
        throw error;
      }
    }
  }

  // Editing policy never grants read access to the Agent's Configuration or attached Sources.
  async function canReviewRequests(principalId: string, agent: Readonly<Agent>) {
    const { namespaceId } = agent;
    const targets: ResourceRef[] = [
      { kind: "agent", namespaceId, id: agent.id },
      { kind: "configuration", namespaceId, id: agent.configurationId },
    ];
    for (const { sourceId } of agent.credentialSources ?? []) {
      targets.push({ kind: "credential_source", namespaceId, id: sourceId });
    }
    for (const target of targets) {
      if (!(await authorizationDecision(principalId, "read", target)).decision.allowed) {
        return false;
      }
    }
    return true;
  }

  async function reviewNetworkEdit(
    state: PlatformReadView,
    principalId: string,
    agent: Readonly<Agent>,
    previous: Readonly<SandboxPolicy>,
    input: unknown,
    resolveHarness: HarnessResolver | undefined,
  ): Promise<SandboxPolicyPreview> {
    // Only caller input can omit the selector. Check plain JSON before accessing any fields.
    let additions: readonly SandboxNetworkGrant[];
    try {
      const raw = requireConfiguration(SandboxNetworkPolicyConfiguration, { additions: input });
      additions = raw.additions.map((grant) => ({ binary: ANY_EXECUTABLE, ...grant }));
    } catch (error) {
      if (error instanceof ConfigurationValidationError) {
        throw new ResourceStateConflictError(
          "The requested network policy is invalid.",
          error.error.details,
        );
      }
      throw error;
    }
    const snapshot = admitAgentNetworkPolicy(
      (await requireInstallationCeiling(state)).rules,
      additions,
      previous.version + 1,
      undefined,
      { repositoryCredentials: (agent.repositoryAccess?.repositories.length ?? 0) > 0 },
    );
    if (!snapshot.additions.length) {
      return { additions: snapshot.additions, restrictions: [] };
    }
    const active = await activePolicyRevision(
      state,
      agent,
      previous.repositoryNetworkPolicy !== undefined,
    );
    if (active === null || (agent.activeRevisionId !== undefined && !active)) {
      throw new ResourceStateConflictError(unreadableRevisionReason);
    }
    if (active) {
      try {
        assertExecutionAdmission(active);
      } catch {
        throw new ResourceStateConflictError(unreadableRevisionReason);
      }
    }
    if (!agent.credentialSources?.length) {
      return { additions: snapshot.additions, restrictions: [] };
    }
    const inspect = await canReviewRequests(principalId, agent);
    try {
      const restrictions = await dependencies.reviewCredentialNetwork(
        state,
        agent,
        snapshot,
        resolveHarness,
      );
      return {
        additions: snapshot.additions,
        restrictions: inspect
          ? restrictions
          : restrictions.map(({ host, port }) => ({ host, port, requests: [] })),
      };
    } catch (error) {
      if (error instanceof ResourceStateConflictError && inspect && error.details?.length) {
        throw error;
      }
      if (!(error instanceof ResourceStateConflictError || error instanceof ScopeViolationError)) {
        throw error;
      }
      const message =
        inspect && error instanceof ResourceStateConflictError
          ? error.message
          : "The requested additions conflict with the Agent's credential policy.";
      throw new ResourceStateConflictError(message, [
        { path: "/additions", code: "INVALID_VALUE", message },
      ]);
    }
  }

  async function updateAgentSandboxPolicy(
    principalId: string,
    namespaceId: string,
    agentId: string,
    facet: SandboxFacet,
    expectedVersion: number,
    additions: unknown,
    resolveHarness?: HarnessResolver,
  ): Promise<Readonly<SandboxPolicy>> {
    requireNetworkPolicyFacet(facet);
    return transact(
      async (state) => {
        await authorizePolicyEdit(principalId, namespaceId, agentId);
        requireNetworkPolicyAvailable();
        await state.installations.holdSandboxNetworkPolicyCeiling("shared");
        await lockNamespace(state, namespaceId);
        const { agent, previous } = editableSandboxPolicy(
          await state.agents.lockAgent(namespaceId, agentId),
          await state.sandboxPolicies.find(namespaceId, agentId),
          expectedVersion,
        );
        const admitted = await reviewNetworkEdit(
          state,
          principalId,
          agent,
          previous,
          additions,
          resolveHarness,
        );
        const updated = await state.sandboxPolicies.save(
          {
            id: previous.id,
            namespaceId,
            agentId,
            version: expectedVersion + 1,
            additions: admitted.additions,
            ...(previous.repositoryNetworkPolicy === undefined
              ? {}
              : { repositoryNetworkPolicy: previous.repositoryNetworkPolicy }),
            ...(previous.applied === undefined ? {} : { applied: previous.applied }),
          },
          expectedVersion,
        );
        if (updated === undefined) {
          throw new ResourceStateConflictError("The policy changed.");
        }
        return updated;
      },
      { readCommitted: true },
    );
  }

  async function applyAgentSandboxPolicy(
    principalId: string,
    namespaceId: string,
    agentId: string,
    facet: SandboxFacet,
    expectedVersion: number,
    revisionId: string,
    additions?: unknown,
    resolveHarness?: HarnessResolver,
  ): Promise<Readonly<SandboxPolicy>> {
    requireNetworkPolicyFacet(facet);
    const sandboxPolicy = await authorizePolicyEdit(principalId, namespaceId, agentId);
    // Apply can return the saved policy or name an addition in an admission error.
    // Require SandboxPolicy read even for an empty policy.
    await authorize(principalId, "read", sandboxPolicy);
    requireNetworkPolicyAvailable();
    return transact(
      async (state) => {
        await state.installations.holdSandboxNetworkPolicyCeiling("shared");
        const namespace = await lockNamespace(state, namespaceId);
        const agent = await state.agents.lockAgent(namespaceId, agentId);
        const policy = await state.sandboxPolicies.find(namespaceId, agentId);
        if (
          namespace.status !== "ready" ||
          agent?.status !== "active" ||
          agent.sandboxPolicyEditing !== true ||
          agent.desiredRuntimeState !== "running" ||
          agent.activeRevisionId !== revisionId ||
          policy?.version !== expectedVersion
        ) {
          throw new ResourceStateConflictError(
            "The Agent, revision, editing setting, or policy changed. Reload before applying.",
          );
        }
        if (policy.application?.state === "pending") {
          throw new ResourceStateConflictError("A policy application is already pending.");
        }
        if (policy.repositoryNetworkPolicy !== undefined) {
          throw new ResourceStateConflictError(
            "Live application cannot enforce repository grants. Use a controller and Worker that support the active revision to stop the Agent and confirm its workload has stopped. Applying the saved policy requires a deployment that can enforce it.",
          );
        }
        const driver = sandboxDriver();
        const revision = await state.revisions.findRevision(namespaceId, agentId, revisionId);
        if (revision?.sandboxPolicy?.repositoryNetworkPolicy !== undefined) {
          throw new ResourceStateConflictError(
            "The active revision has a repository network policy that is missing from the saved policy. Use a controller and Worker that support the active revision to stop the Agent and confirm its workload has stopped.",
          );
        }
        if (
          driver === undefined ||
          !revisionSupportsLivePolicy(revision, driver) ||
          revision?.sandboxPolicy === undefined ||
          revision.sandboxDriverId !== driver.id ||
          driver.networkPolicy?.live !== true ||
          driver.applyNetworkPolicy === undefined ||
          driver.observeNetworkPolicy === undefined
        ) {
          throw new ResourceStateConflictError(
            "Live policy application is unavailable for this revision. Deploy explicitly to apply the saved policy.",
          );
        }
        if (!(await activationComplete(state, revision))) {
          throw new ResourceStateConflictError(
            "Wait for the current revision to finish activation before applying network rules.",
          );
        }
        const desired =
          additions === undefined
            ? policy
            : await updateAgentSandboxPolicy(
                principalId,
                namespaceId,
                agentId,
                facet,
                expectedVersion,
                additions,
                resolveHarness,
              );
        const { rules } = await requireInstallationCeiling(state);
        const snapshot = admitAgentNetworkPolicy(
          rules,
          desired.additions,
          desired.version,
          revision.sandboxPolicy.defaults,
          { repositoryCredentials: revision.repositoryCredentials !== undefined },
        );
        if (revision.credentialDeployment) {
          dependencies.checkLiveCredentialNetwork(driver, revision, snapshot, rules);
        }
        const id = crypto.randomUUID();
        const updated = await state.sandboxPolicies.save(
          {
            ...desired,
            application: {
              id,
              revisionId,
              policyVersion: desired.version,
              snapshot,
              state: "pending",
              requestedBy: principalId,
              requestedAt: dependencies.timestamp(),
            },
          },
          desired.version,
        );
        if (updated === undefined) {
          throw new ResourceStateConflictError("The policy changed.");
        }
        await dependencies.record(state, {
          kind: "agent",
          action: "reconcile",
          target: "sandbox_policy",
          namespaceId,
          resourceId: agentId,
          actorId: principalId,
          operationId: id,
        });
        return updated;
      },
      { readCommitted: true },
    );
  }

  async function readAgentSandboxRecommendations(
    principalId: string,
    namespaceId: string,
    agentId: string,
    facet: SandboxFacet,
    revisionId: string,
    admitRead: (
      read: () => Promise<SandboxPolicyRecommendations>,
    ) => Promise<SandboxPolicyRecommendations>,
  ): Promise<SandboxPolicyRecommendations> {
    requireNetworkPolicyFacet(facet);
    await authorizePolicyRead(principalId, namespaceId, agentId);
    const binding = await read(async (state) => {
      const namespace = await exactNamespace(state, namespaceId);
      const revision = await state.revisions.findRevision(namespaceId, agentId, revisionId);
      if (revision === undefined) {
        throw new ScopeViolationError("The revision is outside this Agent.");
      }
      return { namespace, revision };
    });
    const driver = sandboxDriver();
    if (binding.revision.sandboxDriverId === undefined) {
      throw new ResourceStateConflictError(
        "This version runs without a Sandbox, so it records no network denials to recommend policy from. Policy recommendations need an Agent deployed with a Sandbox Driver such as OpenShell.",
      );
    }
    if (driver?.id !== binding.revision.sandboxDriverId) {
      throw new ResourceStateConflictError(
        "This version runs on a Sandbox Driver that this Installation no longer selects, so its recommendations cannot be read. Deploy a new version to read them.",
      );
    }
    if (driver.readPolicyRecommendations === undefined) {
      throw new ResourceStateConflictError(
        "The selected Sandbox Driver does not offer policy recommendations, so no version can have them.",
      );
    }
    const readRecommendations = driver.readPolicyRecommendations.bind(driver);
    return admitRead(async () => {
      let result: SandboxPolicyRecommendations;
      try {
        const compute = dependencies.selectedCompute();
        if (
          compute.id !== binding.revision.compute.id ||
          compute.implementation !== binding.revision.compute.implementation ||
          compute.resolveSandboxNamespace === undefined
        ) {
          throw new Error("Revision placement is unavailable.");
        }
        const namespace = await compute.resolveSandboxNamespace(binding.namespace);
        result = await readRecommendations(
          { namespace, revision: binding.revision, signal: AbortSignal.timeout(15_000) },
          32,
        );
      } catch {
        throw new DependencyUnavailableError("Sandbox policy recommendations are unavailable.");
      }
      // Reconstruct the public projection: provider fields and full candidate policies never escape.
      if (
        result === null ||
        typeof result !== "object" ||
        !Array.isArray(result.recommendations) ||
        result.recommendations.length > 32 ||
        typeof result.truncated !== "boolean"
      ) {
        throw new DependencyUnavailableError("Invalid Sandbox recommendation response.");
      }
      const recommendations = result.recommendations.map((entry) => {
        try {
          validateSandboxNetworkGrants([entry?.grant]);
        } catch {
          throw new DependencyUnavailableError("Invalid Sandbox recommendation.");
        }
        if (
          !/^[a-zA-Z0-9-]{1,128}$/.test(entry.id) ||
          !["pending", "approved", "rejected"].includes(entry.status) ||
          (entry.observations !== undefined &&
            (!Number.isSafeInteger(entry.observations) || entry.observations < 0))
        ) {
          throw new DependencyUnavailableError("Invalid Sandbox recommendation.");
        }
        return {
          id: entry.id,
          status: entry.status,
          grant: {
            id: entry.grant.id,
            binary: entry.grant.binary,
            host: entry.grant.host,
            ports: entry.grant.ports.map(({ from, to }: { from: number; to: number }) => ({
              from,
              to,
            })),
          },
          ...(entry.observations === undefined ? {} : { observations: entry.observations }),
        };
      });
      if (
        result.providerVersion !== undefined &&
        (typeof result.providerVersion !== "string" ||
          !/^[A-Za-z0-9_.:-]{1,128}$/.test(result.providerVersion))
      ) {
        throw new DependencyUnavailableError("Invalid Sandbox recommendation version.");
      }
      return immutableCopy({
        recommendations,
        truncated: result.truncated,
        ...(result.providerVersion === undefined
          ? {}
          : { providerVersion: result.providerVersion }),
      });
    });
  }

  async function admitDeploymentSnapshot(
    policy: Readonly<SandboxPolicy> | undefined,
    principalId: string,
    agent: Pick<Agent, "id" | "namespaceId">,
    sandbox: SandboxDriver | undefined,
    policyScope: SandboxNetworkPolicyScope,
    policyAlreadyAuthorized = false,
  ): Promise<SandboxPolicySnapshot | undefined> {
    const ceiling = await read(requireInstallationCeiling);
    if (policy !== undefined && policy.additions.length > 0) {
      if (!policyAlreadyAuthorized) {
        await dependencies.authority.authorize(principalId, "read", {
          kind: "sandbox_policy",
          id: policy.id,
          namespaceId: agent.namespaceId,
        });
      }
    }
    const sandboxPolicy =
      policy && policy.additions.length > 0
        ? admitAgentNetworkPolicy(
            ceiling.rules,
            policy.additions,
            policy.version,
            undefined,
            policyScope,
          )
        : defaultDeploymentSandboxPolicy(sandbox, policy?.version ?? 1, policyScope);
    if ((policy?.additions.length ?? 0) > 0 && sandboxPolicy === undefined) {
      throw new ResourceStateConflictError(
        "The selected Sandbox Driver cannot enforce this Agent's network policy.",
      );
    }
    return sandboxPolicy;
  }

  return {
    requireInstallationCeiling,
    initializeSandboxNetworkPolicyCeiling,
    getInstallationSandboxNetworkPolicyCeiling,
    validateInstallationSandboxNetworkPolicyCeiling,
    updateInstallationSandboxNetworkPolicyCeiling,
    sandboxDriver,
    authorizeAgentSandboxPolicyWrite,
    validateAgentSandboxPolicy,
    canReadAgentSandboxPolicy,
    getAgentSandboxPolicy,
    setAgentSandboxPolicyEditing,
    updateAgentSandboxPolicy,
    applyAgentSandboxPolicy,
    readAgentSandboxRecommendations,
    refuseRepositoryNetworkOverlap,
    admitDeploymentSnapshot,
  };
}

export async function deploymentSandboxPolicy(
  state: Pick<PlatformReadView, "sandboxPolicies">,
  authority: Pick<ControllerAuthority, "authorize">,
  principalId: string,
  namespaceId: string,
  agentId: string,
  expectedRepositoryPolicyVersion?: number | null,
  hasDesiredRepositoryAccess = false,
): Promise<Readonly<SandboxPolicy> | undefined> {
  const policy = await state.sandboxPolicies.find(namespaceId, agentId);
  const savedVersion = policy?.repositoryNetworkPolicy === undefined ? null : policy.version;
  // Expecting no list must preserve legacy deploy permissions. Authorize read
  // before reporting any mismatch, including a newly saved deny-all list.
  if (
    hasDesiredRepositoryAccess ||
    savedVersion !== null ||
    typeof expectedRepositoryPolicyVersion === "number"
  ) {
    const target = { kind: "agent", id: agentId, namespaceId } as const;
    const resource = policyResource(namespaceId, agentId);
    await authority.authorize(principalId, "read", resource);
    if (
      expectedRepositoryPolicyVersion !== undefined &&
      expectedRepositoryPolicyVersion !== savedVersion
    ) {
      throw new ResourceStateConflictError(
        "The saved GitHub access changed. Review the current repository policy before deploying.",
      );
    }
    await authority.authorize(principalId, "manage_policy", target);
    await authority.authorize(principalId, "update", resource);
  }
  return policy;
}
