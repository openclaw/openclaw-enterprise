import type {
  AgentAuditEntry,
  AgentAuditPage,
  AuditContentDescriptor,
} from "@openclaw-enterprise/contracts";
import { responseFields } from "../api-client.mjs";
import { visibleText } from "./logs-view.mjs";

const day = 86_400_000;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function descriptors(entry: AgentAuditEntry): AuditContentDescriptor[] {
  return ("content" in entry && entry.content) || [];
}

function validDescriptor(value: AuditContentDescriptor) {
  const { kind, status, ref, capturePolicyVersion } = responseFields(value);
  if (typeof kind !== "string" || typeof capturePolicyVersion !== "string") {
    return false;
  }
  if (typeof ref === "string" && uuid.test(ref)) {
    return status === "captured" || status === "truncated" || status === "redacted";
  }
  return (
    ref === undefined &&
    (status === "disabled" ||
      status === "expired" ||
      status === "unavailable" ||
      status === "redacted")
  );
}

function validEntry(entry: AgentAuditEntry) {
  if (
    typeof entry?.id !== "string" ||
    !entry.id.startsWith("aud_") ||
    !uuid.test(entry.id.slice(4)) ||
    typeof entry.occurredAt !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(entry.occurredAt) ||
    !Number.isFinite(Date.parse(entry.occurredAt)) ||
    !["success", "failure", "denied"].includes(entry.outcome) ||
    (entry.actorId !== undefined && typeof entry.actorId !== "string") ||
    (entry.requestId !== undefined && typeof entry.requestId !== "string") ||
    ("content" in entry && (!Array.isArray(entry.content) || !entry.content.every(validDescriptor)))
  ) {
    return false;
  }
  switch (entry.event) {
    case "agent_activity":
    case "runtime_activity":
      return (
        typeof entry.action === "string" &&
        entry.details !== null &&
        typeof entry.details === "object" &&
        !Array.isArray(entry.details) &&
        (entry.event === "runtime_activity" ||
          (entry.schemaVersion === 2 && Array.isArray(entry.content)))
      );
    case "agent_lifecycle":
    case "http_chat":
      return typeof entry.action === "string";
    default:
      return [
        "api_request",
        "work_queued",
        "work_claimed",
        "work_deferred",
        "work_completed",
        "work_result",
      ].includes(entry.event);
  }
}

// The server pins the window in the cursor. Never combine pages from different selections
// or make an unexpected reply look like an empty or complete investigation.
export function auditPage(reply: unknown, end?: string, previous?: AgentAuditPage): AgentAuditPage {
  const page = reply as AgentAuditPage;
  const window = page?.window;
  if (
    page?.projectionVersion !== 6 ||
    (page.historyCoverage !== undefined &&
      !["complete", "legacy_incomplete"].includes(page.historyCoverage)) ||
    typeof window?.start !== "string" ||
    typeof window.end !== "string" ||
    Date.parse(window.end) - Date.parse(window.start) !== day ||
    new Date(window.start).toISOString() !== window.start ||
    new Date(window.end).toISOString() !== window.end ||
    (end !== undefined && window.end !== end) ||
    (previous && (window.start !== previous.window.start || window.end !== previous.window.end)) ||
    !Array.isArray(page.events) ||
    page.events.length > 100 ||
    !page.events.every(validEntry) ||
    (page.nextCursor !== null &&
      (typeof page.nextCursor !== "string" ||
        !/^[A-Za-z0-9_-]{1,1024}$/.test(page.nextCursor) ||
        page.nextCursor === previous?.nextCursor ||
        !page.events.length))
  ) {
    throw new Error("Unexpected Agent audit page.");
  }
  const events = previous ? previous.events.concat(page.events) : page.events;
  if (new Set(events.map((entry) => entry.id)).size !== events.length) {
    throw new Error("Duplicate Agent audit event.");
  }
  return previous?.historyCoverage === "legacy_incomplete"
    ? { ...page, events, historyCoverage: "legacy_incomplete" }
    : { ...page, events };
}

export function words(key: string) {
  const text = key
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_.-]/g, " ")
    .toLowerCase()
    .replace(/\bid\b/g, "ID")
    .replace(/\bhttp\b/g, "HTTP")
    .replace(/\bapi\b/g, "API")
    .replace(/\bmcp\b/g, "MCP");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const actionLabels = new Map([
  ["api_request", "API request"],
  ["getAgent", "Agent read"],
  ["create", "Agent created"],
  ["update", "Agent updated"],
  ["stop", "Stop requested"],
  ["lifecycle.stop", "Agent stopped"],
  ["deploy", "Deployment requested"],
  ["lifecycle.activate", "Version activated"],
  ["lifecycle.supersede", "Version superseded"],
  ["provision.failure", "Provisioning failed"],
  ["provision.checkpoint", "Provisioning checkpoint"],
  ["policy.decided", "Policy decision"],
  ["tool_content.linked", "Tool content linked"],
]);

function actionName(entry: AgentAuditEntry) {
  const action = "action" in entry ? entry.action : (entry.operationId ?? entry.event);
  const name = action.replace(/^(?:openclaw\.(?:runtime|agents)|agent)\./, "");
  return actionLabels.get(name) ?? words(name);
}

const decisions = new Map([
  ["allow", "Allowed"],
  ["allow-once", "Allowed once"],
  ["allow-always", "Always allowed"],
  ["allow-session", "Session allowed"],
  ["deny", "Denied"],
  ["require_approval", "Needs approval"],
]);

// A successful audit record can report a denial. Authorization also does not prove
// execution. Use the observed decision/result and keep the envelope outcome in detail.
function result(entry: AgentAuditEntry, details: Record<string, unknown>) {
  const { decision, outcome, sendSuccess } = details;
  if (decision && typeof decision === "string") {
    return decisions.get(decision) ?? words(decision);
  }
  if (typeof outcome === "string") {
    return words(outcome);
  }
  if (typeof sendSuccess === "boolean") {
    return sendSuccess ? "Sent" : "Send failed";
  }
  if ("workState" in entry && entry.workState) {
    return words(entry.workState);
  }
  if (entry.outcome !== "success") {
    return entry.outcome === "denied" ? "Denied" : "Failed";
  }
  if (entry.event === "agent_activity" || entry.event === "runtime_activity") {
    return entry.action.endsWith(".authorized") ? "Authorized" : "Recorded";
  }
  return "Succeeded";
}

export function resultTone(result: string) {
  if (["Denied", "Failed", "Failed permanent", "Blocked", "Send failed"].includes(result)) {
    return "danger";
  }
  if (["Needs approval", "Expired", "Unknown", "Unavailable", "Cancelled"].includes(result)) {
    return "warning";
  }
  if (result === "Succeeded" || result === "Sent") {
    return "success";
  }
  return result === "Recorded" ? "neutral" : "info";
}

// Render the human Principal separately. A request initiator is not the event's Principal.
export function auditMetadata(entry: AgentAuditEntry, space?: number) {
  return JSON.stringify(
    entry,
    (key, value: unknown) => {
      if (key === "actorId" || key === "requestedByActorId") {
        return undefined;
      }
      return typeof value === "string" ? visibleText(value) : value;
    },
    space,
  );
}

export function auditRecord(entry: AgentAuditEntry) {
  const details: Record<string, unknown> = "details" in entry ? entry.details : {};
  const source =
    entry.event === "agent_activity"
      ? entry.source
      : entry.event === "runtime_activity"
        ? entry.details.runtimeSource
        : "occ";
  const action = actionName(entry);
  const status = result(entry, details);
  const subject =
    details.toolName ??
    details.policy ??
    details.model ??
    ("provisioningPhase" in entry ? entry.provisioningPhase : undefined);
  const origin =
    source === "occ"
      ? "OCC"
      : source === "openclaw"
        ? "OpenClaw"
        : source === "openshell"
          ? "OpenShell"
          : source === "codex"
            ? "Codex"
            : "Unknown source";
  const caption = typeof subject === "string" ? visibleText(subject) : origin;
  // The page contains metadata and descriptors only. Protected responses never enter this index.
  const principal = entry.actorId?.startsWith("prn_") ? entry.actorId : undefined;
  const search = [action, status, origin, principal, auditMetadata(entry)].join(" ").toLowerCase();
  return { entry, action, status, principal, caption, origin, details, search };
}

export type AuditRecord = ReturnType<typeof auditRecord>;

export function relatedBy(record: AuditRecord, other: AuditRecord) {
  const { entry, details } = record;
  if (entry.requestId && entry.requestId === other.entry.requestId) {
    return "Same request";
  }
  if (
    "workId" in entry &&
    entry.workId &&
    "workId" in other.entry &&
    entry.workId === other.entry.workId
  ) {
    return "Same work ID";
  }
  // Runtime identifiers can repeat between producers, revisions and sessions.
  if (
    record.origin === other.origin &&
    details.agentRevisionId &&
    details.agentRevisionId === other.details.agentRevisionId &&
    details.sessionId &&
    details.sessionId === other.details.sessionId &&
    details.turnId &&
    details.turnId === other.details.turnId
  ) {
    return details.toolCallId && details.toolCallId === other.details.toolCallId
      ? "Same tool call"
      : "Same turn";
  }
  return null;
}
