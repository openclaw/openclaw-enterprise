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
  UpdateAuditMetadataRetention,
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
  AuditMetadataRetention,
  AuditStorageUsage,
  AgentAuditState,
  DeletedAgentPosition,
} from "./ports/agent-audit.ts";
import type { CaptureItem } from "./audit-capture-observer.ts";
import type { PlatformStateStore } from "./ports/platform-state-store.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";

export interface AgentAuditMessageDisclosure {
  readonly expected: { readonly event: AgentAuditMessageLink; readonly revision: AgentRevision };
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

const auditWriterThresholdPercent = {
  openShell: 75,
  gatewayRuntime: 90,
  descriptors: 90,
  allEvents: 100,
} as const;

function capacityThreshold(
  used: number | null,
  cap: number | null,
  percent: number,
  growth: number | null,
) {
  if (used === null || cap === null) {
    return { state: "unknown" as const, remainingBytes: null, estimatedSecondsToThreshold: null };
  }
  // PostgreSQL compares integer bytes against the floored threshold.
  const threshold = Number((BigInt(cap) * BigInt(percent)) / 100n);
  const warning = Number((BigInt(cap) * BigInt(percent - 10)) / 100n);
  const remainingBytes = Math.max(0, threshold - used);
  const seconds = growth === null ? null : Math.ceil(remainingBytes / growth);
  return {
    state:
      used >= threshold
        ? ("reached" as const)
        : used >= warning
          ? ("approaching" as const)
          : ("available" as const),
    remainingBytes,
    estimatedSecondsToThreshold: seconds !== null && seconds <= 365 * 86_400 ? seconds : null,
  };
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
    work: (
      state: AgentAuditState<PlatformUnitOfWork>,
      unit: PlatformUnitOfWork,
      decision: AuthorizationSnapshot,
      target: ResourceRef,
    ) => Promise<T>,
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
        const result = await work(state, unit, decision, target);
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
      async (state) => ({
        scope: "controller_process" as const,
        writer: state.deliveryHealth(),
        cleanup: state.cleanupHealth(),
      }),
      observation,
    );
  }

  async function retentionView(
    state: AgentAuditState<PlatformUnitOfWork>,
    unit: PlatformUnitOfWork,
    metadata: AuditMetadataRetention,
  ) {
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
      async (state, unit) =>
        retentionView(state, unit, await state.metadataRetention(unit, installationId)),
      observation,
    );
  }

  async function updateInstallationAuditRetentionPolicy(
    principalId: string,
    holdSession: AuthorityFence,
    update: UpdateAuditMetadataRetention,
    receipt: (
      decision: AuthorizationSnapshot,
      target: ResourceRef,
      previous: AuditMetadataRetention,
      saved: AuditMetadataRetention,
    ) => AuditEvent,
  ) {
    const result = await withPolicyAuthority(
      principalId,
      undefined,
      holdSession,
      async (state, unit, decision, target) => {
        await state.lockMetadataRetention(unit, installationId);
        const current = await state.metadataRetention(unit, installationId);
        if (current.version !== update.expectedVersion) {
          throw new ResourceStateConflictError(
            "Audit metadata retention changed. Read the current policy and retry.",
          );
        }
        const days = update.retentionDays;
        if (days === current.retentionDays) {
          return { view: await retentionView(state, unit, current), changed: false };
        }
        if (
          days !== null &&
          (current.retentionDays === null || days < current.retentionDays) &&
          update.confirmHistoryExpiry !== true
        ) {
          throw new ResourceStateConflictError(
            "Shorter audit metadata retention can expire existing history. Set confirmHistoryExpiry to true to proceed.",
          );
        }
        const saved = await state.saveMetadataRetention(unit, installationId, principalId, days);
        // The lifecycle can remove history immediately after commit. Require the attributable
        // policy receipt in that same transaction so expiry never follows an unaudited change.
        await state.recordRetentionChange(unit, receipt(decision, target, current, saved));
        return { view: await retentionView(state, unit, saved), changed: true };
      },
    );
    if (result.changed) {
      auditState?.wakeLifecycle();
    }
    return result.view;
  }

  // Keep an interval baseline across frequent requests and invalidate it on any
  // observed decrease or change to the capacity measurement.
  let latestStorage: AuditStorageUsage | undefined;
  let previousStorage: AuditStorageUsage | undefined;
  let observedStorage: AuditStorageUsage | undefined;

  function storageGrowth(usage: AuditStorageUsage): number | null {
    const observed = observedStorage;
    const measured = Date.parse(usage.measuredAt);
    if (observed && measured < Date.parse(observed.measuredAt)) {
      return null;
    }
    observedStorage = usage;
    const elapsed = latestStorage ? (measured - Date.parse(latestStorage.measuredAt)) / 1000 : 0;
    if (
      !observed ||
      !latestStorage ||
      elapsed > 300 ||
      usage.sampleIdentity !== observed.sampleIdentity ||
      usage.maxBytes === null ||
      usage.maxBytes !== observed.maxBytes ||
      usage.maxBytesSource !== observed.maxBytesSource ||
      usage.totalRelationBytes === null ||
      (usage.auditEventsRelationBytes ?? -1) < (observed.auditEventsRelationBytes ?? 0) ||
      (usage.descriptorsRelationBytes ?? -1) < (observed.descriptorsRelationBytes ?? 0)
    ) {
      latestStorage = usage;
      previousStorage = undefined;
      return null;
    }
    if (elapsed >= 60) {
      previousStorage = latestStorage;
      latestStorage = usage;
    }
    if (
      !previousStorage ||
      previousStorage.totalRelationBytes === null ||
      usage.totalRelationBytes <= previousStorage.totalRelationBytes
    ) {
      return null;
    }
    const span = (measured - Date.parse(previousStorage.measuredAt)) / 1000;
    return span <= 300
      ? (usage.totalRelationBytes - previousStorage.totalRelationBytes) / span
      : null;
  }

  function installationAuditStorageStatus(principalId: string, holdSession: AuthorityFence) {
    return withPolicyAuthority(principalId, undefined, holdSession, async (state, unit) => {
      const usage = await state.storageUsage(unit, installationId);
      const capture = await state.installationPolicy(unit, installationId);
      const growth = storageGrowth(usage);
      const threshold = (percent: number) =>
        capacityThreshold(usage.totalRelationBytes, usage.maxBytes, percent, growth);
      const contentCap = capture.policy.enabled ? capture.policy.capacityBytes : null;
      return {
        scope: "installation_database" as const,
        measuredAt: usage.measuredAt,
        metadata: {
          auditEventsRelationBytes: usage.auditEventsRelationBytes,
          descriptorsRelationBytes: usage.descriptorsRelationBytes,
          totalRelationBytes: usage.totalRelationBytes,
          maxBytes: usage.maxBytes,
          maxBytesSource: usage.maxBytesSource,
          writerThresholdPercent: auditWriterThresholdPercent,
          writerThresholdStatus: {
            openShell: threshold(auditWriterThresholdPercent.openShell),
            gatewayRuntime: threshold(auditWriterThresholdPercent.gatewayRuntime),
            descriptors: threshold(auditWriterThresholdPercent.descriptors),
            allEvents: threshold(auditWriterThresholdPercent.allEvents),
          },
          estimatedLiveEvents: usage.estimatedLiveEvents,
          estimatedDeadEvents: usage.estimatedDeadEvents,
          estimatedGrowthBytesPerSecond: growth,
        },
        protectedContent: {
          usedBytes: usage.encryptedUsedBytes,
          policyCapacityBytes: contentCap,
          remainingBytes:
            contentCap === null || usage.encryptedUsedBytes === null
              ? null
              : Math.max(0, contentCap - usage.encryptedUsedBytes),
          capacityState: capture.policy.enabled ? ("configured" as const) : ("disabled" as const),
          capturePolicyVersion: capture.version,
        },
      };
    });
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

  async function listAgentAuditEvents(
    principalId: string,
    namespaceId: string,
    agentId: string,
    selection: AgentAuditSelection,
    holdSession: AuthorityFence,
    disclosure: (count: number, decision: AuthorizationSnapshot) => AuditEvent,
  ) {
    return withAgentAuditAuthority(
      principalId,
      namespaceId,
      agentId,
      holdSession,
      "metadata",
      async (state, unit, decision, coverage) => {
        const entries = await state.list(unit, namespaceId, agentId, selection);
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
    return withAgentAuditAuthority(
      principalId,
      namespaceId,
      agentId,
      holdSession,
      "message",
      async (state, unit, decision) => {
        const event = await state.findMessageLink(unit, namespaceId, agentId, auditEventId);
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
        const result = { event, revision };
        if (!disclosure) {
          return { result };
        }
        // Retention can free a producer's event ID while the Gateway reads the message.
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
    return withAgentAuditAuthority(
      principalId,
      namespaceId,
      agentId,
      holdSession,
      "message",
      async (state, unit, decision) => {
        const payload = await state.findContent(unit, namespaceId, agentId, auditEventId, ref);
        if (!payload) {
          throw new ScopeViolationError(
            "Protected audit content is unavailable in the requested scope.",
          );
        }
        const result = open(payload);
        return { result, disclosure: disclosure(decision) };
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
    updateInstallationAuditRetentionPolicy,
    installationAuditStorageStatus,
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
