import type {
  AgentAuditEntry,
  AgentAuditPage,
  AuditContentDescriptor,
} from "@openclaw-enterprise/contracts";
import { fixtureError, fixtureResponse } from "./preview-rules.mts";

const revision = "rev_00000000-0000-4000-8000-000000000006";
const actor = "prn_00000000-0000-4000-8000-000000000074";
const requestId = "req_00000000-0000-4000-8000-000000001042";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const exampleEnd = "2026-11-20T19:00:00.000Z";
const turn = { agentRevisionId: revision, sessionId: "helpdesk-queue", turnId: "IT-1042" };
const tool = { ...turn, toolName: "devices.install_app" };
const bulk = { ...tool, toolCallId: "IT-1042-02" };
const single = { ...tool, toolCallId: "IT-1042-03" };
const common = (number: number, time: string) => ({
  id: `aud_${uuid(number)}`,
  occurredAt: `2026-11-20T${time}.000000Z`,
  outcome: "success" as const,
});
const activity = (number: number, time: string) => ({
  ...common(number, time),
  event: "agent_activity" as const,
  schemaVersion: 2 as const,
  source: "openclaw" as const,
  content: [],
});
function captured(kind: AuditContentDescriptor["kind"], number: number): AuditContentDescriptor {
  return { kind, status: "captured", capturePolicyVersion: uuid(101), ref: uuid(number) };
}

const entries: AgentAuditEntry[] = [
  {
    ...common(9, "18:48:52"),
    event: "runtime_activity",
    action: "openclaw.runtime.turn.completed",
    details: { ...turn, runtimeSource: "openclaw", messageLink: "unknown", outcome: "succeeded" },
  },
  {
    ...activity(8, "18:48:51"),
    action: "agent.tool_attempt.completed",
    details: { ...single, observedBy: "runtime", attemptId: "attempt-03", outcome: "succeeded" },
  },
  {
    ...activity(7, "18:48:50"),
    action: "agent.tool_call.result_observed",
    details: { ...single, provenance: "after_tool_call_hook", coverage: "partial" },
    content: [captured("tool_result", 7)],
  },
  {
    ...activity(6, "18:48:37"),
    action: "agent.tool_call.requested",
    details: { ...single, observedBy: "gateway_hook" },
    content: [captured("tool_arguments", 6)],
  },
  {
    ...activity(5, "18:48:15"),
    action: "agent.tool_attempt.completed",
    outcome: "denied",
    details: { ...bulk, observedBy: "runtime", attemptId: "attempt-02", outcome: "blocked" },
  },
  {
    ...common(4, "18:48:14"),
    event: "runtime_activity",
    action: "openclaw.runtime.policy.decided",
    outcome: "denied",
    details: {
      ...bulk,
      runtimeSource: "openclaw",
      observedBy: "runtime",
      policy: "tool_policy",
      decision: "deny",
    },
  },
  {
    ...activity(3, "18:48:13"),
    action: "agent.tool_call.requested",
    details: { ...bulk, observedBy: "gateway_hook" },
    content: [captured("tool_arguments", 3)],
  },
  {
    ...common(2, "18:48:06"),
    event: "runtime_activity",
    action: "openclaw.runtime.turn.started",
    details: {
      ...turn,
      runtimeSource: "openclaw",
      messageLink: "linked",
      messageId: "ticket-1042",
    },
  },
  {
    ...common(1, "18:48:04"),
    actorId: actor,
    requestId,
    event: "http_chat",
    action: "openclaw.agents.chat.admitted",
    agentRevisionId: revision,
    messageCount: 1,
    provenance: "occ_http_relay",
    content: [{ kind: "http_message_list", status: "disabled", capturePolicyVersion: "off" }],
  },
  { ...common(10, "16:21:02"), actorId: actor, event: "api_request", operationId: "getAgent" },
  {
    ...common(11, "16:02:37"),
    event: "work_completed",
    workId: `work_${"a".repeat(64)}`,
    workState: "succeeded",
  },
  {
    ...common(12, "16:02:31"),
    event: "work_queued",
    workId: `work_${"a".repeat(64)}`,
    workState: "queued",
  },
  {
    ...common(13, "16:02:29"),
    actorId: actor,
    event: "agent_lifecycle",
    action: "openclaw.agents.deploy",
    agentRevisionId: revision,
  },
];

// Bodies remain outside list responses. These are synthetic observations for one preview Agent.
const bodies = new Map([
  [uuid(3), '{"application":"Zoom","group":"Finance","deviceCount":84}'],
  [uuid(6), '{"application":"Zoom","device":"LT-918"}'],
  [uuid(7), '{"application":"Zoom","installedOn":["LT-918"]}'],
]);

export function auditFixture(suffix: string, url: URL, mode: "helpdesk" | "empty") {
  if (suffix === "/audit-events") {
    const query = url.searchParams;
    const cursor = query.get("cursor");
    if (
      query.get("projectionVersion") !== "6" ||
      (cursor && (cursor !== "older" || query.has("end")))
    ) {
      return fixtureError(400, "INVALID_REQUEST");
    }
    const end = query.get("end") ?? exampleEnd;
    const start = new Date(Date.parse(end) - 86_400_000).toISOString();
    const history = entries.filter(
      ({ occurredAt }) =>
        Date.parse(occurredAt) >= Date.parse(start) && Date.parse(occurredAt) < Date.parse(end),
    );
    const paginated = mode === "helpdesk" && end === exampleEnd;
    return fixtureResponse({
      projectionVersion: 6,
      historyCoverage: "complete",
      window: { start, end },
      events:
        mode === "empty"
          ? []
          : paginated
            ? cursor
              ? history.slice(9)
              : history.slice(0, 9)
            : history,
      nextCursor: paginated && !cursor ? "older" : null,
    } satisfies AgentAuditPage);
  }
  const [, , id, operation, ref] = suffix.split("/");
  const event = mode === "helpdesk" ? entries.find((entry) => entry.id === id) : undefined;
  if (operation === "message" && event?.event === "runtime_activity") {
    return fixtureResponse({
      event,
      message: { role: "user", text: "IT-1042 · Please install Zoom on laptop LT-918." },
    });
  }
  if (operation === "content" && event?.event === "agent_activity" && ref) {
    const descriptor = event.content.find((item) => "ref" in item && item.ref === ref);
    const content = bodies.get(ref);
    if (descriptor && content) {
      return fixtureResponse({
        descriptor,
        mediaType: content.startsWith("{") ? "application/json" : "text/plain",
        content,
      });
    }
  }
  return fixtureError(404, "NOT_FOUND");
}
