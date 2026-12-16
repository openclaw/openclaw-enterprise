import { isDeepStrictEqual } from "node:util";
import {
  effectiveCapturePolicy,
  validateInstallationAuditCapturePolicy,
  type AuditContentSecret,
  type AuditDeliveryHealth,
  type EffectiveCapturePolicy,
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
  AuthorizationDeniedError,
  NotImplementedError,
  PostgresCommitOutcomeUnknownError,
  ResourceStateConflictError,
  ScopeViolationError,
} from "./errors.ts";
import type {
  AgentAuditDeletionJob,
  AgentAuditSelection,
  AuditCleanupHealth,
  AuditMetadataRetention,
  AuditPolicyRecord,
  AgentAuditState,
  DeletedAgentPosition,
} from "./ports/agent-audit.ts";
import type { CaptureItem } from "./audit-capture-observer.ts";
import type { PlatformStateStore } from "./ports/platform-state-store.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";

const MAX_METADATA_RETENTION_DAYS = 36500;

export interface AgentAuditMessageDisclosure {
  readonly expected: { readonly event: AgentAuditMessageLink; readonly revision: AgentRevision };
  readonly record: (decision: AuthorizationSnapshot) => AuditEvent;
}

export interface AuditDeliveryHealthView {
  readonly scope: "controller_process";
  readonly writer: AuditDeliveryHealth;
  readonly cleanup: AuditCleanupHealth;
}

export interface AuditRetentionPolicyView {
  readonly metadata: AuditMetadataRetention;
  readonly protectedContent: {
    readonly newContentRetentionDays: number | null;
    readonly capturePolicyVersion: string;
  };
}

export interface NamespaceAuditPolicyView {
  readonly installationVersion: string;
  readonly override: AuditPolicyRecord<NamespaceAuditCapturePolicy> | null;
  readonly effective: EffectiveCapturePolicy;
}

export type RetentionChangeReceipt = (
  decision: AuthorizationSnapshot,
  target: ResourceRef,
  previous: AuditMetadataRetention,
  saved: AuditMetadataRetention,
  id: string,
) => AuditEvent;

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

function capacityThreshold(used: number | null, cap: number | null, percent: number | null) {
  if (used === null || cap === null || percent === null) {
    return { state: "unknown" as const, remainingBytes: null };
  }
  // PostgreSQL compares integer bytes against the floored threshold.
  const threshold = Number((BigInt(cap) * BigInt(percent)) / 100n);
  const warning = Number((BigInt(cap) * BigInt(percent - 10)) / 100n);
  return {
    state:
      used >= threshold
        ? ("reached" as const)
        : used >= warning
          ? ("approaching" as const)
          : ("available" as const),
    remainingBytes: Math.max(0, threshold - used),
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
      result: AuditDeliveryHealthView,
    ) => AuditEvent,
  ): Promise<AuditDeliveryHealthView> {
    return withPolicyAuthority(
      principalId,
      undefined,
      holdSession,
      async (state): Promise<AuditDeliveryHealthView> => ({
        scope: "controller_process",
        writer: state.deliveryHealth(),
        cleanup: state.cleanupHealth(),
      }),
      observation,
    );
  }

  function formatRetentionView(
    metadata: AuditMetadataRetention,
    capture: AuditPolicyRecord<InstallationAuditCapturePolicy>,
  ): AuditRetentionPolicyView {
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
      result: AuditRetentionPolicyView,
    ) => AuditEvent,
  ): Promise<AuditRetentionPolicyView> {
    return withPolicyAuthority(
      principalId,
      undefined,
      holdSession,
      async (state, unit) =>
        formatRetentionView(
          await state.metadataRetention(unit, installationId),
          await state.installationPolicy(unit, installationId),
        ),
      observation,
    );
  }

  async function updateInstallationAuditRetentionPolicy(
    principalId: string,
    holdSession: AuthorityFence,
    update: UpdateAuditMetadataRetention,
    receipt: RetentionChangeReceipt,
  ): Promise<AuditRetentionPolicyView> {
    const result = await withPolicyAuthority(
      principalId,
      undefined,
      holdSession,
      async (state, unit, decision, target) => {
        const current = await state.metadataRetention(unit, installationId, { lock: true });
        if (current.version !== update.expectedVersion) {
          throw new ResourceStateConflictError(
            "Audit metadata retention changed. Read the current policy and retry.",
          );
        }
        const days = update.retentionDays;
        if (
          days !== null &&
          (!Number.isInteger(days) || days < 1 || days > MAX_METADATA_RETENTION_DAYS)
        ) {
          throw new RangeError("Audit metadata retention must be between 1 and 36500 days.");
        }
        // Read capture policy before appending the receipt so we never acquire
        // FOR SHARE on installation_audit_capture_policy while holding occ-audit-capacity.
        const capture = await state.installationPolicy(unit, installationId);
        if (days === current.retentionDays) {
          return { view: formatRetentionView(current, capture), changed: false };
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
        // Bind one receipt ID to this version so a replay cannot spend the reserve twice.
        await state.recordRetentionChange(
          unit,
          receipt(decision, target, current, saved, `aud_${saved.version}`),
        );
        return { view: formatRetentionView(saved, capture), changed: true };
      },
    );
    if (result.changed) {
      auditState?.wakeLifecycle();
    }
    return result.view;
  }

  function installationAuditStorageStatus(principalId: string, holdSession: AuthorityFence) {
    return withPolicyAuthority(principalId, undefined, holdSession, async (state, unit) => {
      const usage = await state.storageUsage(unit, installationId);
      const capture = await state.installationPolicy(unit, installationId);
      const threshold = (percent: number | null) =>
        capacityThreshold(usage.totalRelationBytes, usage.maxBytes, percent);
      // Match the 1–10% receipt reserve in occ.control_plane_audit_capacity_available.
      const percent = {
        openShell: 75,
        gatewayRuntime: 90,
        descriptors: 90,
        ordinaryEvents:
          usage.maxBytes === null
            ? null
            : Math.max(90, 100 - Math.ceil((32 * 1024 * 100) / usage.maxBytes)),
        allEvents: 100,
      } as const;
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
          writerThresholdPercent: percent,
          writerThresholdStatus: {
            openShell: threshold(percent.openShell),
            gatewayRuntime: threshold(percent.gatewayRuntime),
            descriptors: threshold(percent.descriptors),
            ordinaryEvents: threshold(percent.ordinaryEvents),
            allEvents: threshold(percent.allEvents),
          },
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
      saved: AuditPolicyRecord<InstallationAuditCapturePolicy>,
    ) => AuditEvent,
  ): Promise<AuditPolicyRecord<InstallationAuditCapturePolicy>> {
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
      saved: NamespaceAuditPolicyView,
    ) => AuditEvent,
  ): Promise<NamespaceAuditPolicyView> {
    return withPolicyAuthority(
      principalId,
      namespaceId,
      holdSession,
      async (state, unit): Promise<NamespaceAuditPolicyView> => {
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
    const check = async (unit: PlatformUnitOfWork) => {
      if (access === "purge_request" || access === "purge_status") {
        return authority.authorize(principalId, "delete_audit", target, driver, authorize);
      }
      if (access === "discovery") {
        return authority.authorize(principalId, "read_audit", target, driver, authorize);
      }

      const decide = (action: "read_audit" | "read_audit_content" | "read") =>
        authority.authorizationDecision(principalId, action, target, driver, authorize);
      const metadata = await decide("read_audit");
      const disclosure = access === "message" ? await decide("read_audit_content") : metadata;
      if (metadata.decision.allowed && disclosure.decision.allowed) {
        return disclosure;
      }

      // Ordinary read can supply missing grants, never override a Restriction.
      // Check both actions even if the first grant is missing.
      const denied = [metadata, disclosure].filter(({ decision }) => !decision.allowed);
      const restriction = denied.find(
        ({ decision: { evidence } }) =>
          evidence.identityId !== principalId ||
          evidence.restrictionIds.length > 0 ||
          evidence.bindingIds.length > 0,
      );
      if (!restriction) {
        const reader = await decide("read");
        if (
          reader.decision.allowed &&
          (await state.isHumanAndActiveAgent(unit, principalId, namespaceId, agentId))
        ) {
          return reader;
        }
      }
      const refusal = restriction ?? (metadata.decision.allowed ? disclosure : metadata);
      throw new AuthorizationDeniedError(
        refusal.decision.reason,
        refusal.decision.evidence,
        refusal.request,
        principalId,
      );
    };
    return state.transact(installationId, async (unit) => {
      await holdSession(unit);
      // An unauthorized caller cannot lock Agent or Namespace records. Recheck after
      // taking the locks so no policy change can commit between approval and disclosure.
      await check(unit);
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
      const { result, disclosure } = await read(state, unit, await check(unit), coverage);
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
    observation?: (decision: AuthorizationSnapshot, job: AgentAuditDeletionJob) => AuditEvent,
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
