import { isDeepStrictEqual } from "node:util";
import {
  effectiveCapturePolicy,
  validateInstallationAuditCapturePolicy,
  type AuditContentSecret,
  type SealedAuditContent,
} from "@openclaw-enterprise/audit";
import type {
  AgentAuditMessageLink,
  AgentRevision,
  AuditEvent,
  InstallationAuditCapturePolicy,
  NamespaceAuditCapturePolicy,
  ResourceRef,
} from "@openclaw-enterprise/contracts";

import type {
  AuthorityFence,
  AuthorizationSnapshot,
  ControllerAuthority,
} from "./controller-authority.ts";
import {
  AgentAuditRevisionUnavailableError,
  NotImplementedError,
  PostgresCommitOutcomeUnknownError,
  ResourceStateConflictError,
  ScopeViolationError,
} from "./errors.ts";
import type {
  AgentAuditSelection,
  AgentAuditReadPlan,
  AgentAuditReadStep,
  AgentAuditState,
  DeletedAgentPosition,
} from "./ports/agent-audit.ts";
import type { CaptureItem } from "./audit-capture-observer.ts";
import type { PlatformStateStore } from "./ports/platform-state-store.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";

export interface AgentAuditMessageDisclosure {
  readonly expected: {
    readonly event: AgentAuditMessageLink;
    readonly revision: AgentRevision;
    readonly storageIdentity: string | null;
  };
  readonly record: (decision: AuthorizationSnapshot) => AuditEvent;
}

interface AgentAuditReaderDependencies {
  readonly installationId: string;
  readonly platformState: PlatformStateStore;
  readonly auditState: AgentAuditState<PlatformUnitOfWork> | undefined;
  readonly authority: Pick<
    ControllerAuthority,
    "authorizationAuthority" | "authorizationDecision" | "authorize"
  >;
  readonly hasAuthorizationOverride: boolean;
}

export function createAgentAuditReader({
  installationId,
  platformState,
  auditState,
  authority,
  hasAuthorizationOverride,
}: AgentAuditReaderDependencies) {
  async function withPolicyAuthority<T>(
    principalId: string,
    namespaceId: string | undefined,
    holdSession: AuthorityFence,
    work: (state: AgentAuditState<PlatformUnitOfWork>, unit: PlatformUnitOfWork) => Promise<T>,
    observation?: (decision: AuthorizationSnapshot, target: ResourceRef, result: T) => AuditEvent,
  ) {
    const state = auditState;
    const driver = authority.authorizationAuthority(principalId);
    if (
      !state ||
      hasAuthorizationOverride ||
      !state.supportsAuthorization(platformState, driver, driver.authorize)
    ) {
      throw new NotImplementedError(
        "The selected State and IAM Driver do not support audit capture policy.",
      );
    }
    const installation: ResourceRef = { kind: "installation", id: installationId };
    const target: ResourceRef =
      namespaceId === undefined
        ? installation
        : { kind: "namespace", id: namespaceId, namespaceId };
    let failedObservation = false;
    return state
      .transact(installationId, async (unit) => {
        await holdSession(unit);
        const decision = await authority.authorize(
          principalId,
          "administer",
          installation,
          driver,
          driver.authorize,
        );
        if (namespaceId !== undefined) {
          await authority.authorize(principalId, "read", target, driver, driver.authorize);
        }
        if (namespaceId !== undefined && !(await state.holdNamespace(unit, namespaceId))) {
          throw new ScopeViolationError("The Namespace is unavailable.");
        }
        const result = await work(state, unit);
        if (observation) {
          try {
            await unit.audit.append(observation(decision, target, result));
          } catch {
            failedObservation = true;
          }
        }
        await holdSession(unit);
        return result;
      })
      .then(
        (result) => {
          if (failedObservation) {
            state.reportPolicyObservationFailure("lost");
          }
          return result;
        },
        (error: unknown) => {
          if (failedObservation && error instanceof PostgresCommitOutcomeUnknownError) {
            state.reportPolicyObservationFailure("unconfirmed");
          }
          throw error;
        },
      );
  }

  function installationAuditDeliveryHealth(
    principalId: string,
    holdSession: AuthorityFence,
    observation?: (
      decision: AuthorizationSnapshot,
      target: ResourceRef,
      saved: unknown,
    ) => AuditEvent,
  ) {
    return withPolicyAuthority(
      principalId,
      undefined,
      holdSession,
      async (state) => ({ scope: "controller_process" as const, writer: state.deliveryHealth() }),
      observation,
    );
  }

  function installationAuditRetentionPolicy(
    principalId: string,
    holdSession: AuthorityFence,
    observation?: (
      decision: AuthorizationSnapshot,
      target: ResourceRef,
      saved: unknown,
    ) => AuditEvent,
  ) {
    return withPolicyAuthority(
      principalId,
      undefined,
      holdSession,
      async (state, unit) => {
        const metadata = await state.metadataRetention(unit, installationId);
        const capture = await state.installationPolicy(unit, installationId);
        return {
          metadata,
          protectedContent: {
            newContentRetentionDays: capture.policy.enabled
              ? capture.policy.contentRetentionDays
              : null,
            capturePolicyVersion: capture.version,
          },
        };
      },
      observation,
    );
  }

  function installationAuditStorageStatus(principalId: string, holdSession: AuthorityFence) {
    return withPolicyAuthority(principalId, undefined, holdSession, async (state, unit) => {
      const usage = await state.storageUsage(unit, installationId);
      const capture = await state.installationPolicy(unit, installationId);
      return {
        scope: "installation_database" as const,
        databaseBytes: usage.databaseBytes,
        installationEventsPerSecond: null,
        metadata: {
          auditEventsRelationBytes: usage.auditEventsRelationBytes,
          descriptorsRelationBytes: usage.descriptorsRelationBytes,
          totalRelationBytes: usage.totalRelationBytes,
          maxBytes: usage.maxBytes,
          maxBytesSource: usage.maxBytesSource,
          writerThresholdPercent: {
            openShell: 75,
            gatewayRuntime: 90,
            descriptors: 90,
            allEvents: 100,
          },
        },
        protectedContent: {
          usedBytes: usage.encryptedUsedBytes,
          policyCapacityBytes: capture.policy.enabled ? capture.policy.capacityBytes : null,
          capacityState: capture.policy.enabled ? ("configured" as const) : ("disabled" as const),
          capturePolicyVersion: capture.version,
        },
      };
    });
  }

  function authorizeInstallationAuditStatus(principalId: string, holdSession: AuthorityFence) {
    return withPolicyAuthority(principalId, undefined, holdSession, async () => undefined);
  }

  function installationCapturePolicy(
    principalId: string,
    holdSession: AuthorityFence,
    policy?: InstallationAuditCapturePolicy,
    observation?: (
      decision: AuthorizationSnapshot,
      target: ResourceRef,
      saved: unknown,
    ) => AuditEvent,
  ) {
    return withPolicyAuthority(
      principalId,
      undefined,
      holdSession,
      async (state, unit) => {
        if (policy === undefined) {
          return state.installationPolicy(unit, installationId);
        }
        validateInstallationAuditCapturePolicy(policy);
        return state.saveInstallationPolicy(unit, installationId, principalId, policy);
      },
      observation,
    ).then((record) => {
      if (policy !== undefined) {
        try {
          auditState?.rememberInstallation(record);
        } catch {
          /* Cache failure cannot undo the saved policy. */
        }
      }
      return record;
    });
  }

  function namespaceCapturePolicy(
    principalId: string,
    namespaceId: string,
    holdSession: AuthorityFence,
    policy?: NamespaceAuditCapturePolicy,
    observation?: (
      decision: AuthorizationSnapshot,
      target: ResourceRef,
      saved: unknown,
    ) => AuditEvent,
  ) {
    return withPolicyAuthority(
      principalId,
      namespaceId,
      holdSession,
      async (state, unit) => {
        const installation = await state.installationPolicy(unit, installationId);
        if (policy !== undefined) {
          if (!installation.policy.allowNamespaceOverride) {
            throw new ResourceStateConflictError(
              "The Installation does not permit Namespace audit capture overrides.",
            );
          }
          await state.saveNamespacePolicy(unit, installationId, namespaceId, principalId, policy);
        }
        const override = await state.namespacePolicy(unit, installationId, namespaceId);
        return {
          installationVersion: installation.version,
          override: override ?? null,
          effective: effectiveCapturePolicy(installation, override),
        };
      },
      observation,
    ).then((view) => {
      if (policy !== undefined) {
        try {
          auditState?.rememberNamespace(namespaceId, view.effective);
        } catch {
          /* Cache failure cannot undo the saved policy. */
        }
      }
      return view;
    });
  }
  async function withAgentAuditAuthority<T>(
    principalId: string,
    namespaceId: string,
    agentId: string,
    holdSession: AuthorityFence,
    access: "metadata" | "message" | "discovery" | "purge_request" | "purge_status",
    read: (
      state: AgentAuditState<PlatformUnitOfWork>,
      unit: PlatformUnitOfWork,
      decision: AuthorizationSnapshot,
      historyCoverage?: "complete" | "legacy_incomplete",
    ) => Promise<{ result: T; disclosure?: AuditEvent }>,
  ) {
    const state = auditState;
    const driver = authority.authorizationAuthority(principalId);
    const authorize = driver.authorize;
    if (
      state === undefined ||
      hasAuthorizationOverride ||
      !state.supportsAuthorization(platformState, driver, authorize)
    ) {
      throw new NotImplementedError(
        "The selected State and IAM Driver do not support Agent audit.",
      );
    }
    const target = { kind: "agent", id: agentId, namespaceId } as const;
    const check = async () => {
      if (access === "purge_request" || access === "purge_status") {
        return authority.authorize(principalId, "delete_audit", target, driver, authorize);
      }
      const metadata = await authority.authorize(
        principalId,
        "read_audit",
        target,
        driver,
        authorize,
      );
      if (access === "message") {
        return authority.authorize(principalId, "read_audit_content", target, driver, authorize);
      }
      return metadata;
    };
    return state.transact(installationId, async (unit) => {
      await holdSession(unit);
      // An unauthorized caller cannot lock Agent or Namespace records. Recheck after
      // taking the locks so no policy change can commit between approval and disclosure.
      await check();
      if (
        !(await state.holdResource(
          unit,
          installationId,
          namespaceId,
          agentId,
          access === "metadata" || access === "message"
            ? "evidence"
            : access === "discovery"
              ? "purge_status"
              : access,
        ))
      ) {
        throw new ScopeViolationError(
          access === "metadata" || access === "message"
            ? "The Agent does not belong to the exact ready Namespace."
            : "The deleted Agent does not belong to the exact ready Namespace.",
        );
      }
      const coverage =
        access === "metadata" || access === "message"
          ? await state.historyCoverage(unit, namespaceId, agentId)
          : undefined;
      if (coverage === "legacy_incomplete") {
        throw new ScopeViolationError(
          "Retained evidence is unavailable because its prior audit restrictions are unknown.",
        );
      }
      const { result, disclosure } = await read(state, unit, await check(), coverage);
      if (disclosure !== undefined) {
        await state.recordDisclosure(unit, disclosure);
      }
      await holdSession(unit);
      return result;
    });
  }

  function getDeletedAgent(
    principalId: string,
    namespaceId: string,
    agentId: string,
    holdSession: AuthorityFence,
  ) {
    return withAgentAuditAuthority(
      principalId,
      namespaceId,
      agentId,
      holdSession,
      "discovery",
      async (state, unit) => {
        const record = await state.deletedAgent(unit, namespaceId, agentId);
        if (!record) {
          throw new ScopeViolationError("The deleted Agent is unavailable in this Namespace.");
        }
        return { result: record };
      },
    );
  }

  async function listDeletedAgents(
    principalId: string,
    namespaceId: string,
    limit: number,
    after: DeletedAgentPosition | undefined,
    holdSession: AuthorityFence,
  ) {
    const state = auditState;
    const driver = authority.authorizationAuthority(principalId);
    if (
      !state ||
      hasAuthorizationOverride ||
      !state.supportsAuthorization(platformState, driver, driver.authorize)
    ) {
      throw new NotImplementedError(
        "The selected State and IAM Driver do not support deleted Agent discovery.",
      );
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new RangeError("The deleted Agent page limit is invalid.");
    }
    return state.transact(installationId, async (unit) => {
      await holdSession(unit);
      const namespace = { kind: "namespace", id: namespaceId, namespaceId } as const;
      await authority.authorize(principalId, "read", namespace, driver, driver.authorize);
      if (!(await state.holdNamespace(unit, namespaceId))) {
        throw new ScopeViolationError("The Namespace is unavailable.");
      }
      // Scan a bounded indexed page. The continuation is encrypted by the HTTP layer,
      // so it cannot disclose the identity of a denied or ungranted Agent.
      const rows = await state.deletedAgents(unit, namespaceId, after, 101);
      const agents = [];
      let scanned = 0;
      let position: DeletedAgentPosition | undefined;
      for (const row of rows.slice(0, 100)) {
        scanned += 1;
        position = row.position;
        const decision = await authority.authorizationDecision(
          principalId,
          "read_audit",
          { kind: "agent", id: row.record.agentId, namespaceId },
          driver,
          driver.authorize,
        );
        if (decision.decision.allowed) {
          agents.push(row.record);
          if (agents.length === limit) {
            break;
          }
        }
      }
      await holdSession(unit);
      return { agents, next: scanned < rows.length ? position : undefined };
    });
  }

  async function agentAuditDeletion(
    principalId: string,
    namespaceId: string,
    agentId: string,
    holdSession: AuthorityFence,
    request: boolean,
    observation?: (
      decision: AuthorizationSnapshot,
      job: import("./ports/agent-audit.ts").AgentAuditDeletionJob,
    ) => AuditEvent,
  ) {
    let failedObservation = false;
    const result = await withAgentAuditAuthority(
      principalId,
      namespaceId,
      agentId,
      holdSession,
      request ? "purge_request" : "purge_status",
      async (state, unit, decision) => {
        if (request) {
          if ((await state.historyCoverage(unit, namespaceId, agentId)) === "legacy_incomplete") {
            throw new ResourceStateConflictError(
              "Audit deletion cannot guarantee complete removal for this legacy Agent: revision ownership or deny history is incomplete.",
            );
          }
          const policy = await state.installationPolicy(unit, installationId);
          if (!policy.policy.allowAuditDeletion) {
            throw new ResourceStateConflictError(
              "The Installation policy does not permit audit deletion.",
            );
          }
        }
        const requested = request
          ? await state.requestDeletion(unit, namespaceId, agentId, principalId)
          : undefined;
        const job =
          requested?.job ??
          (request ? undefined : await state.deletionStatus(unit, namespaceId, agentId));
        if (!job) {
          throw new ScopeViolationError("No audit deletion request exists for this deleted Agent.");
        }
        if (requested?.created && observation) {
          try {
            await unit.audit.append(observation(decision, job));
          } catch {
            failedObservation = true;
          }
        }
        return { result: job };
      },
    ).then(
      (job) => {
        if (failedObservation) {
          auditState?.reportPolicyObservationFailure("lost");
        }
        return job;
      },
      (error: unknown) => {
        if (failedObservation && error instanceof PostgresCommitOutcomeUnknownError) {
          auditState?.reportPolicyObservationFailure("unconfirmed");
        }
        throw error;
      },
    );
    if (request) {
      auditState?.wakeLifecycle();
    }
    return result;
  }

  async function withEvidenceRead<T, R>(
    principalId: string,
    namespaceId: string,
    agentId: string,
    holdSession: AuthorityFence,
    access: "metadata" | "message",
    prepare: (
      state: AgentAuditState<PlatformUnitOfWork>,
      unit: PlatformUnitOfWork,
    ) => Promise<AgentAuditReadPlan<PlatformUnitOfWork, T> | undefined>,
    fallback: (state: AgentAuditState<PlatformUnitOfWork>, unit: PlatformUnitOfWork) => Promise<T>,
    project: (
      value: T,
      unit: PlatformUnitOfWork,
      decision: AuthorizationSnapshot,
      coverage?: "complete" | "legacy_incomplete",
    ) => Promise<{ result: R; disclosure?: AuditEvent }>,
  ): Promise<R> {
    type Selection =
      | { kind: "load"; plan: AgentAuditReadPlan<PlatformUnitOfWork, T> }
      | { kind: "ready"; value: R };
    const select = (
      loaded?: (unit: PlatformUnitOfWork) => Promise<AgentAuditReadStep<PlatformUnitOfWork, T>>,
    ) =>
      withAgentAuditAuthority<Selection>(
        principalId,
        namespaceId,
        agentId,
        holdSession,
        access,
        async (state, unit, decision, coverage) => {
          if (!loaded) {
            const plan = await prepare(state, unit);
            if (plan) {
              return { result: { kind: "load", plan } };
            }
          }
          const step = loaded
            ? await loaded(unit)
            : { kind: "ready" as const, value: await fallback(state, unit) };
          if (step.kind === "load") {
            return { result: step };
          }
          const value = step.value;
          const selected = await project(value, unit, decision, coverage);
          return {
            result: { kind: "ready", value: selected.result },
            ...(selected.disclosure ? { disclosure: selected.disclosure } : {}),
          };
        },
      );
    let current = await select();
    while (current.kind === "load") {
      current = await select(await current.plan.load());
    }
    return current.value;
  }

  async function listAgentAuditEvents(
    principalId: string,
    namespaceId: string,
    agentId: string,
    selection: AgentAuditSelection,
    holdSession: AuthorityFence,
    disclosure: (count: number, decision: AuthorizationSnapshot) => AuditEvent,
  ) {
    return withEvidenceRead(
      principalId,
      namespaceId,
      agentId,
      holdSession,
      "metadata",
      (state, unit) => state.prepareList(unit, namespaceId, agentId, selection),
      (state, unit) => state.list(unit, namespaceId, agentId, selection),
      async (entries, _unit, decision, coverage) => {
        const events = entries.slice(0, selection.limit);
        const historyCoverage = selection.projectionVersion === 6 ? coverage : undefined;
        return {
          result: {
            events,
            hasNextPage: entries.length > selection.limit,
            ...(historyCoverage ? { historyCoverage } : {}),
          },
          disclosure: disclosure(events.length, decision),
        };
      },
    );
  }

  async function selectAgentAuditMessage(
    principalId: string,
    namespaceId: string,
    agentId: string,
    auditEventId: string,
    holdSession: AuthorityFence,
    disclosure?: AgentAuditMessageDisclosure,
  ) {
    return withEvidenceRead(
      principalId,
      namespaceId,
      agentId,
      holdSession,
      "message",
      (state, unit) => state.prepareMessage(unit, namespaceId, agentId, auditEventId),
      (state, unit) => state.findMessageLink(unit, namespaceId, agentId, auditEventId),
      async (event, unit, decision) => {
        if (event === undefined) {
          throw new ScopeViolationError("The Agent has no current message link for this event.");
        }
        const agent = await unit.agents.findAgent(namespaceId, agentId);
        if (
          agent?.desiredRuntimeState !== "running" ||
          agent.activeRevisionId !== event.details.agentRevisionId
        ) {
          throw new AgentAuditRevisionUnavailableError();
        }
        const revision = await unit.revisions.findRevision(
          namespaceId,
          agentId,
          event.details.agentRevisionId,
        );
        if (revision === undefined) {
          throw new AgentAuditRevisionUnavailableError();
        }
        const result = {
          event,
          revision,
          storageIdentity: await auditState!.storageIdentity(unit),
        };
        if (!disclosure) {
          return { result };
        }
        if (!isDeepStrictEqual(result, disclosure.expected)) {
          throw new ScopeViolationError("The Agent has no current message link for this event.");
        }
        return { result, disclosure: disclosure.record(decision) };
      },
    );
  }

  async function readAgentAuditContent<T>(
    principalId: string,
    namespaceId: string,
    agentId: string,
    auditEventId: string,
    ref: string,
    holdSession: AuthorityFence,
    open: (payload: SealedAuditContent) => T,
    disclosure: (decision: AuthorizationSnapshot) => AuditEvent,
  ) {
    return withEvidenceRead(
      principalId,
      namespaceId,
      agentId,
      holdSession,
      "message",
      (state, unit) => state.prepareContent(unit, namespaceId, agentId, auditEventId, ref),
      (state, unit) => state.findContent(unit, namespaceId, agentId, auditEventId, ref),
      async (payload, _unit, decision) => {
        if (!payload) {
          throw new ScopeViolationError(
            "Protected audit content is unavailable in the requested scope.",
          );
        }
        return { result: open(payload), disclosure: disclosure(decision) };
      },
    );
  }

  function observeContent(
    event: AuditEvent,
    items: readonly CaptureItem[],
    secret: AuditContentSecret,
  ): boolean {
    if (!auditState) {
      return false;
    }
    try {
      auditState.observeContent(event, items, secret);
      return true;
    } catch {
      try {
        auditState.reportContentObservationFailure();
      } catch {
        /* Failure reporting cannot affect work. */
      }
      return false;
    }
  }
  return {
    getDeletedAgent,
    listDeletedAgents,
    agentAuditDeletion,
    listAgentAuditEvents,
    selectAgentAuditMessage,
    readAgentAuditContent,
    installationAuditDeliveryHealth,
    installationAuditRetentionPolicy,
    installationAuditStorageStatus,
    authorizeInstallationAuditStatus,
    installationCapturePolicy,
    namespaceCapturePolicy,
    observeContent,
    prewarm: () => auditState?.prewarm(installationId) ?? Promise.resolve(),
    stopRefresh: () => auditState?.stopRefresh(),
    captureMaximum: (namespaceId: string) => {
      try {
        return auditState?.captureMaximum(namespaceId);
      } catch {
        return undefined;
      }
    },
  };
}
