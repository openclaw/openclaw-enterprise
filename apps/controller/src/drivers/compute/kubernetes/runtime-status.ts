import type {
  AgentRuntimeContainerStatus,
  AgentRuntimeEvent,
  AgentRuntimePodStatus,
  RuntimeLogContainerSourceId,
} from "@openclaw-enterprise/contracts";
import { DependencyUnavailableError, validRuntimeLogFrontierTime } from "@openclaw-enterprise/occ";
import { asRecord, isNonEmptyString } from "@openclaw-enterprise/utils";

export const RUNTIME_LOG_MAX_EVENTS = 100;

export function projectRuntimePodStatus(
  pod: Record<string, unknown>,
  role: RuntimeLogContainerSourceId,
  cluster: AgentRuntimePodStatus["cluster"],
  containerNames: readonly string[],
): Omit<AgentRuntimePodStatus, "events"> {
  const metadata = asRecord(pod.metadata) ?? {};
  const status = asRecord(pod.status) ?? {};
  const conditions = Array.isArray(status.conditions) ? status.conditions : [];
  const ready = conditions.some((condition) => {
    const value = asRecord(condition);
    return value?.type === "Ready" && value.status === "True";
  });
  const statuses = [
    ...(Array.isArray(status.initContainerStatuses) ? status.initContainerStatuses : []),
    ...(Array.isArray(status.containerStatuses) ? status.containerStatuses : []),
  ]
    .map(asRecord)
    .filter((entry): entry is Record<string, unknown> => isNonEmptyString(entry?.name));
  return {
    role,
    cluster,
    name: String(metadata.name),
    uid: String(metadata.uid),
    phase: isNonEmptyString(status.phase) ? status.phase : "Unknown",
    ready,
    createdAt: isNonEmptyString(metadata.creationTimestamp)
      ? String(metadata.creationTimestamp)
      : metadata.creationTimestamp instanceof Date
        ? metadata.creationTimestamp.toISOString()
        : null,
    containers: containerNames.map((name) =>
      runtimeContainerStatus(statuses.find((entry) => entry.name === name) ?? { name }),
    ),
  };
}

function runtimeContainerStatus(entry: Record<string, unknown>): AgentRuntimeContainerStatus {
  const state = asRecord(entry.state) ?? {};
  const [kind, detail] = (["waiting", "running", "terminated"] as const)
    .map((name) => [name, asRecord(state[name])] as const)
    .find(([, value]) => value !== undefined) ?? ["unknown" as const, undefined];
  // A currently terminated instance is the latest exit; lastState is the prior one.
  const last = kind === "terminated" ? detail : asRecord(asRecord(entry.lastState)?.terminated);
  return {
    name: String(entry.name),
    state: kind,
    reason: isNonEmptyString(detail?.reason) ? detail.reason : null,
    ready: entry.ready === true,
    restartCount: safeInteger(entry.restartCount) ?? 0,
    startedAt: kubernetesTime(detail?.startedAt),
    lastTermination:
      last === undefined
        ? null
        : {
            reason: isNonEmptyString(last.reason) ? last.reason : null,
            exitCode: safeInteger(last.exitCode) ?? null,
            finishedAt: kubernetesTime(last.finishedAt),
          },
  };
}

// Kubelet Events name their container as `spec.containers{name}` (or init/ephemeral).
const RUNTIME_EVENT_CONTAINER_FIELD_PATH =
  /^spec\.(?:containers|initContainers|ephemeralContainers)\{([a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?)\}$/;

function runtimeEventContainer(fieldPath: unknown): string | null {
  return typeof fieldPath === "string"
    ? (RUNTIME_EVENT_CONTAINER_FIELD_PATH.exec(fieldPath)?.[1] ?? null)
    : null;
}

// The scheduler's PVC bind lost an optimistic-concurrency race (usually with the PV
// controller) and retried: a fresh Agent's workspace claim often shows this once. Only
// this exact message, and only once the Pod has a node, is dropped from runtime status;
// every other FailedScheduling Event is kept.
const SETTLED_VOLUME_BINDING_CONFLICT =
  /^running PreBind plugin "VolumeBinding": Operation cannot be fulfilled on persistentvolumeclaims "[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?": the object has been modified; please apply your changes to the latest version and try again$/;

function settledSchedulingConflict(event: Record<string, unknown>, scheduled: boolean): boolean {
  return (
    scheduled &&
    event.type === "Warning" &&
    event.reason === "FailedScheduling" &&
    typeof event.message === "string" &&
    SETTLED_VOLUME_BINDING_CONFLICT.test(event.message)
  );
}

export function newestRuntimePodEvents(
  previous: readonly AgentRuntimeEvent[],
  items: readonly unknown[],
  pod: { podUid: string; namespace: string; scheduled: boolean },
): readonly AgentRuntimeEvent[] {
  const events = [...previous];
  for (const item of items) {
    const event = asRecord(item);
    const involved = asRecord(event?.involvedObject);
    // The field selector is advisory. Ignore foreign Events before interpreting their timestamps.
    if (
      !event ||
      !involved ||
      involved.uid !== pod.podUid ||
      involved.kind !== "Pod" ||
      (involved.namespace !== undefined && involved.namespace !== pod.namespace) ||
      (event.type !== "Normal" && event.type !== "Warning") ||
      settledSchedulingConflict(event, pod.scheduled)
    ) {
      continue;
    }
    const series = asRecord(event.series);
    events.push({
      type: event.type,
      container: runtimeEventContainer(involved.fieldPath),
      reason: isNonEmptyString(event.reason) ? event.reason : "Unknown",
      message: typeof event.message === "string" ? event.message : "",
      count: Math.max(1, safeInteger(series?.count) ?? safeInteger(event.count) ?? 1),
      lastObservedAt:
        kubernetesTime(series?.lastObservedTime) ??
        kubernetesTime(event.lastTimestamp) ??
        kubernetesTime(event.eventTime) ??
        kubernetesTime(event.firstTimestamp),
    });
  }
  // Stable sorting keeps earlier pages first on ties. Validate the whole page before truncating.
  events.sort((left, right) =>
    (right.lastObservedAt ?? "").localeCompare(left.lastObservedAt ?? ""),
  );
  return events.slice(0, RUNTIME_LOG_MAX_EVENTS);
}

function safeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

/**
 * Kubernetes clients return `Date` objects or RFC 3339 UTC strings for timestamps.
 * A string must pass the runtime-log frontier rule (UTC, 0-9 fraction digits, a real
 * calendar time), so an impossible date is refused rather than rolled over by `Date`.
 */
export function validKubernetesTime(value: unknown): string | undefined {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  }
  return validRuntimeLogFrontierTime(value) ? new Date(value).toISOString() : undefined;
}

/** An absent time is `null`; a present, refused one makes the observation unavailable. */
function kubernetesTime(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const time = validKubernetesTime(value);
  if (time === undefined) {
    throw new DependencyUnavailableError("The Kubernetes client returned an invalid timestamp.");
  }
  return time;
}
