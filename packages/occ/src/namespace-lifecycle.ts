import { createHash } from "node:crypto";
import type {
  ComputeDriver,
  Driver,
  SandboxDriver,
  Namespace,
  NamespaceDeleteResult,
  NamespaceEnsureResult,
  NamespaceLifecycleContext,
  NamespaceLifecycleHooks,
  NamespaceLifecycleParticipant,
} from "@openclaw-enterprise/contracts";
import { immutableCopy, printableComputeFailureMessage } from "@openclaw-enterprise/utils";
import { validNamespaceLifecycleHooks } from "./driver-contract.ts";
import { InstalledDriver } from "./installed-driver.ts";
import type { ClientCleanupWarning } from "./credential-client-cleanup.ts";
import { DependencyUnavailableError, DriverSelectionError } from "./errors.ts";
import { publicNamespaceShape, type PersistedNamespace } from "./ports/namespaces.ts";

/** Composition binds a capability adapter to its exact selected registration. */
export interface NamespaceLifecycleBinding {
  readonly owner: Driver | InstalledDriver;
  readonly hooks: NamespaceLifecycleHooks;
}

export function selectedNamespaceLifecycle(
  owners: readonly (Driver | InstalledDriver)[],
  bindings: readonly NamespaceLifecycleBinding[] = [],
): readonly NamespaceLifecycleParticipant[] {
  const ids = new Set<string>();
  const participants: NamespaceLifecycleParticipant[] = [];
  for (const owner of new Set(owners)) {
    const bound = bindings.filter((binding) => binding.owner === owner);
    const hooks = bound[0]?.hooks ?? owner.namespaceLifecycleHooks;
    if (bound.length > 1 || (bound.length > 0 && owner.namespaceLifecycleHooks !== undefined)) {
      throw new DriverSelectionError(
        "A selected registration has duplicate Namespace lifecycle hooks.",
      );
    }
    if (hooks === undefined) {
      const sandbox =
        owner instanceof InstalledDriver
          ? owner.capabilities.includes("sandbox")
            ? owner.require("sandbox")
            : undefined
          : owner.capability === "sandbox"
            ? (owner as SandboxDriver)
            : undefined;
      if (sandbox?.ensureNamespace !== undefined) {
        throw new DriverSelectionError(
          "The selected Sandbox Namespace setup requires a composition binding.",
        );
      }
      continue;
    }
    const id = owner instanceof InstalledDriver ? owner.ref.id : owner.id;
    if (ids.has(id) || !validNamespaceLifecycleHooks(hooks)) {
      throw new DriverSelectionError(
        "A selected registration has invalid Namespace lifecycle hooks.",
      );
    }
    ids.add(id);
    participants.push(Object.freeze({ id, hooks }));
  }
  return Object.freeze(
    participants.sort((a, b) => {
      if (a.id === b.id) {
        return 0;
      }
      return a.id < b.id ? -1 : 1;
    }),
  );
}

export interface NamespaceLifecycleEvidence {
  readonly registrationId: string;
  /** Which lifecycle role produced this evidence: Compute or a participant. */
  readonly actor: "compute" | "participant";
  readonly phase: "ensure" | "delete";
  readonly outcome: "complete" | "pending" | "retryable" | "permanent";
  /** Why OCC skipped participant cleanup on this deletion pass, when it did. */
  readonly cleanupSkip?: "compute-unclaimed" | "never-ready";
}

/**
 * The audit detail naming why OCC skipped participant cleanup, if a pass recorded a skip.
 * The one-shot and worker entry points publish this fragment so both paths agree on its field.
 */
export function participantCleanupSkippedDetail(evidence: readonly NamespaceLifecycleEvidence[]): {
  readonly participantCleanupSkipped?: NamespaceLifecycleEvidence["cleanupSkip"];
} {
  const cleanupSkip = evidence.find((item) => item.cleanupSkip !== undefined)?.cleanupSkip;
  return cleanupSkip === undefined ? {} : { participantCleanupSkipped: cleanupSkip };
}

/** Extra state an entry point derives from the persisted Namespace record. */
export interface NamespaceLifecycleOptions {
  /** Commit after Compute is ready and before any participant can leave external state. */
  readonly beforeParticipants?: (cleanupOwner?: string) => Promise<void>;
  readonly cleanupOwner?: string;
  readonly skipParticipantCleanup?: boolean;
  readonly onClientCleanupWarning?: (warning: ClientCleanupWarning) => void;
}

export interface NamespaceCleanupPlan {
  /** The public Namespace shape; persistence-only fields never reach a Driver. */
  readonly namespace: Readonly<Namespace>;
  readonly skipParticipantCleanup: boolean;
  readonly cleanupOwner?: string;
}

/**
 * Decide participant cleanup for one deletion pass and project the public Namespace shape.
 *
 * Participants run only after Compute completes its ensure, so they may hold effects outside
 * the backing namespace. OCC skips participant cleanup only for a Namespace it owns whose
 * Compute ensure never completed: nothing was provisioned, and Compute deletes the backing
 * namespace wholesale. An adopted `existingNamespace` keeps full participant cleanup because
 * only the participants remove their partial resources there, and a Namespace whose
 * participants ran keeps the cleanup-before-teardown ordering even if it never reached ready.
 */
export function namespaceCleanupPlan(record: Readonly<PersistedNamespace>): NamespaceCleanupPlan {
  return Object.freeze({
    namespace: publicNamespaceShape(record),
    ...(record.cleanupOwner !== undefined && { cleanupOwner: record.cleanupOwner }),
    // Only a recorded `false` skips: unknown history keeps participant cleanup, the
    // fail-closed choice the backfill makes for rows that predate the column.
    skipParticipantCleanup:
      record.participantsRan === false && record.existingNamespace === undefined,
  });
}

/** Registration order is stable. Only the fingerprint belongs in the private checkpoint. */
async function namespaceCleanupOwner(
  participants: readonly NamespaceLifecycleParticipant[],
  context: NamespaceLifecycleContext,
): Promise<string | undefined | { failure: "retryable" | "permanent"; reason?: string }> {
  const owners: [string, string][] = [];
  for (const { id, hooks } of participants) {
    if (!hooks.cleanupIdentity) {
      continue;
    }
    context.signal.throwIfAborted();
    try {
      const identity = await hooks.cleanupIdentity(context);
      context.signal.throwIfAborted();
      if (typeof identity === "string" && identity.trim()) {
        owners.push([id, identity]);
        continue;
      }
      if (
        typeof identity === "object" &&
        identity?.failure === "permanent" &&
        typeof identity.reason === "string" &&
        printableComputeFailureMessage(identity.reason)
      ) {
        return { failure: "permanent", reason: identity.reason };
      }
      return { failure: "permanent" };
    } catch {
      context.signal.throwIfAborted();
      return { failure: "retryable" };
    }
  }
  return owners.length
    ? createHash("sha256").update(JSON.stringify(owners)).digest("hex")
    : undefined;
}

function cleanupOwnerUnavailable(namespaceId: string): NamespaceDeleteResult {
  return {
    namespaceId,
    namespaceDeleted: false,
    failure: "retryable",
    reason: "Restore the original Namespace cleanup Driver, store and placement before retrying.",
  };
}

type Result = NamespaceEnsureResult | NamespaceDeleteResult;

/** One pass; claim ownership, IAM authorization, and state commits remain with the caller. */
export async function reconcileNamespaceLifecycle(
  compute: ComputeDriver,
  participants: readonly NamespaceLifecycleParticipant[],
  namespace: Readonly<Namespace>,
  target: "ready" | "deleted",
  signal: AbortSignal,
  record: (evidence: NamespaceLifecycleEvidence) => void | Promise<void>,
  options?: NamespaceLifecycleOptions,
  recoverClients?: (mode: "teardown" | "confirm") => Promise<ClientCleanupWarning | undefined>,
): Promise<Result> {
  const context = Object.freeze({ namespace: immutableCopy(namespace), signal });
  const completeKey = target === "ready" ? "namespaceReady" : "namespaceDeleted";
  const incomplete = (failure?: "retryable" | "permanent"): Result =>
    ({
      namespaceId: namespace.id,
      [completeKey]: false,
      ...(failure === undefined ? {} : { failure }),
    }) as Result;
  const observe = async (
    id: string,
    actor: NamespaceLifecycleEvidence["actor"],
    operation: () => Promise<Result>,
    cleanupSkip?: NamespaceLifecycleEvidence["cleanupSkip"],
  ): Promise<Result> => {
    signal.throwIfAborted();
    let result: Result;
    try {
      result = await operation();
    } catch {
      signal.throwIfAborted();
      result = incomplete("retryable");
    }
    signal.throwIfAborted();
    const candidate = result as unknown as Record<string, unknown> | undefined;
    if (
      !candidate ||
      Object.hasOwn(candidate, "installationId") ||
      Object.hasOwn(candidate, target === "ready" ? "namespaceDeleted" : "namespaceReady") ||
      candidate.namespaceId !== namespace.id ||
      typeof candidate[completeKey] !== "boolean" ||
      (candidate.failure !== undefined &&
        candidate.failure !== "retryable" &&
        candidate.failure !== "permanent")
    ) {
      result = incomplete("permanent");
    } else {
      // Snapshot only contract fields before recording evidence. A Driver-owned object must
      // not change completion while the worker awaits its audit sink.
      result = {
        namespaceId: namespace.id,
        [completeKey]: candidate[completeKey],
        ...(candidate.failure === undefined ? {} : { failure: candidate.failure }),
        ...(typeof candidate.reason === "string" ? { reason: candidate.reason } : {}),
      } as Result;
    }
    await record({
      registrationId: id,
      actor,
      phase: target === "ready" ? "ensure" : "delete",
      outcome:
        result.failure ??
        ((result as unknown as Record<string, unknown>)[completeKey] ? "complete" : "pending"),
      ...(cleanupSkip === undefined ? {} : { cleanupSkip }),
    });
    signal.throwIfAborted();
    return result;
  };
  const complete = (result: Result) =>
    result.failure === undefined &&
    (result as unknown as Record<string, unknown>)[completeKey] === true;
  if (target === "ready") {
    const prepared = await observe(compute.id, "compute", () =>
      compute.ensureNamespace(context.namespace),
    );
    if (!complete(prepared)) {
      return prepared;
    }
    const owner = await namespaceCleanupOwner(participants, context);
    if (typeof owner === "object") {
      return { namespaceId: namespace.id, namespaceReady: false, ...owner };
    }
    if (owner !== undefined && !options?.beforeParticipants) {
      throw new DependencyUnavailableError("Namespace cleanup requires a durable owner.");
    }
    await options?.beforeParticipants?.(owner);
    for (const participant of participants) {
      const result = await observe(participant.id, "participant", () =>
        participant.hooks.ensureNamespace(context),
      );
      if (!complete(result)) {
        return result;
      }
    }
    return { namespaceId: namespace.id, namespaceReady: true };
  }
  const clientsReady = async (mode: "teardown" | "confirm") => {
    const blocked = await recoverClients?.(mode);
    signal.throwIfAborted();
    if (!blocked) {
      return true;
    }
    options?.onClientCleanupWarning?.(blocked);
    if (blocked.reasonCode === "unconfirmed") {
      return false;
    }
    throw new DependencyUnavailableError("Credential Client cleanup is blocked.");
  };
  // A saved store still needs cleanup even if its Driver is no longer selected.
  const needsCleanup = participants.some(({ hooks }) => hooks.deleteNamespace !== undefined);
  if (options?.cleanupOwner !== undefined && !needsCleanup) {
    return cleanupOwnerUnavailable(namespace.id);
  }
  if (needsCleanup) {
    if (compute.checkNamespaceDeletion === undefined) {
      return incomplete("permanent");
    }
    signal.throwIfAborted();
    const eligibility = await compute.checkNamespaceDeletion(context.namespace, signal);
    signal.throwIfAborted();
    if (
      !eligibility ||
      eligibility.namespaceId !== namespace.id ||
      typeof eligibility.deletionAllowed !== "boolean" ||
      (eligibility.skipParticipantCleanup !== undefined &&
        eligibility.skipParticipantCleanup !== true) ||
      (eligibility.failure !== undefined &&
        eligibility.failure !== "retryable" &&
        eligibility.failure !== "permanent")
    ) {
      return incomplete("permanent");
    }
    if (!eligibility.deletionAllowed || eligibility.failure !== undefined) {
      return incomplete(eligibility.failure);
    }
    const cleanupSkip =
      eligibility.skipParticipantCleanup === true
        ? "compute-unclaimed"
        : options?.skipParticipantCleanup === true
          ? "never-ready"
          : undefined;
    if (options?.cleanupOwner !== undefined) {
      // An unclaimed Compute namespace says nothing about a previous external store.
      if (cleanupSkip !== undefined) {
        return cleanupOwnerUnavailable(namespace.id);
      }
      const owner = await namespaceCleanupOwner(participants, context);
      if (typeof owner === "object") {
        return { namespaceId: namespace.id, namespaceDeleted: false, ...owner };
      }
      if (owner !== options.cleanupOwner) {
        return cleanupOwnerUnavailable(namespace.id);
      }
    }
    if (cleanupSkip !== undefined) {
      // Skipping participants does not establish that their private store disappeared.
      if (!(await clientsReady("confirm"))) {
        return incomplete();
      }
      return observe(
        compute.id,
        "compute",
        () => compute.deleteNamespace(context.namespace),
        cleanupSkip,
      );
    }
  }
  if (!(await clientsReady("teardown"))) {
    return incomplete();
  }
  for (const participant of [...participants].reverse()) {
    const cleanup = participant.hooks.deleteNamespace;
    if (cleanup === undefined) {
      continue;
    }
    const result = await observe(participant.id, "participant", () =>
      cleanup.call(participant.hooks, context),
    );
    if (!complete(result)) {
      return result;
    }
  }
  if (!(await clientsReady("confirm"))) {
    return incomplete();
  }
  return observe(compute.id, "compute", () => compute.deleteNamespace(context.namespace));
}
