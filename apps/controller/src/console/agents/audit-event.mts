import type { AgentAuditEntry, AuditContentDescriptor } from "@openclaw-enterprise/contracts";
import { requestFailure, responseFields } from "../api-client.mjs";
import { button, element, statusBlock, withRequestId } from "../dom.mjs";
import type { ConsolePageContext } from "../page-context.mjs";
import {
  auditMetadata,
  descriptors,
  relatedBy,
  resultTone,
  words,
  type AuditRecord,
} from "./audit-evidence.mjs";
import { visibleText } from "./logs-view.mjs";

export type AuditContext = Pick<ConsolePageContext, "request" | "isCurrent" | "onExpired">;
export type AuditAgent = { id: string; name: string };

export function resultBadge(record: AuditRecord) {
  return element(
    "span",
    { className: "badge", "data-tone": resultTone(record.status) },
    record.status,
  );
}

function linkedMessage(entry: AgentAuditEntry) {
  if (entry.event !== "runtime_activity") {
    return;
  }
  if (
    (entry.action === "openclaw.runtime.turn.started" ||
      entry.action === "openclaw.runtime.turn.completed") &&
    entry.details.messageLink === "linked" &&
    entry.details.messageId
  ) {
    return { label: "User message", role: "user" };
  }
  if (entry.action === "openclaw.runtime.tool_content.linked") {
    if (entry.details.contentKind === "arguments") {
      return { label: "Tool arguments", role: "assistant" };
    }
    if (entry.details.contentKind === "classifierReason") {
      return { label: "Classifier reason", role: "toolResult" };
    }
  }
}

function messageText(reply: unknown, selected: AgentAuditEntry, expectedRole: string) {
  const fields = responseFields(reply);
  const event = responseFields(fields.event);
  const details = responseFields(event.details);
  const message = responseFields(fields.message);
  if (
    selected.event !== "runtime_activity" ||
    event.id !== selected.id ||
    event.action !== selected.action ||
    event.event !== selected.event ||
    message.role !== expectedRole ||
    !Object.entries(selected.details).every(([key, value]) => details[key] === value)
  ) {
    throw new Error("The message link changed.");
  }
  if (message.role === "user" && typeof message.text === "string") {
    return message.text;
  }
  if (message.role === "toolResult" && typeof message.classifierReason === "string") {
    return message.classifierReason;
  }
  if (message.role === "assistant") {
    const args = Object.entries(responseFields(message.arguments));
    if (
      args.length &&
      args.every(
        ([key, value]) => ["command", "path", "cwd"].includes(key) && typeof value === "string",
      )
    ) {
      return JSON.stringify(message.arguments, null, 2);
    }
  }
  throw new Error("Unexpected linked message.");
}

function capturedText(reply: unknown, descriptor: AuditContentDescriptor) {
  const fields = responseFields(reply);
  const returned = responseFields(fields.descriptor);
  if (
    !("ref" in descriptor) ||
    returned.ref !== descriptor.ref ||
    returned.kind !== descriptor.kind ||
    returned.status !== descriptor.status ||
    returned.capturePolicyVersion !== descriptor.capturePolicyVersion ||
    (fields.mediaType !== "text/plain" && fields.mediaType !== "application/json") ||
    typeof fields.content !== "string"
  ) {
    throw new Error("Unexpected protected content.");
  }
  return fields.content;
}

// The timeline and metadata can be revisited without disclosing a body. Only one
// explicit read stays open, and its response belongs to that particular selection.
function protectedContent(
  context: AuditContext,
  path: string,
  entry: AgentAuditEntry,
  denied: (error: unknown) => void,
) {
  const section = element(
    "section",
    { className: "audit-content" },
    element("h4", {}, "Protected content"),
  );
  const link = linkedMessage(entry);
  const captures = descriptors(entry);
  const output = element("div");
  let pending: AbortController | undefined;
  let active: HTMLButtonElement | undefined;
  function clear() {
    pending?.abort();
    pending = undefined;
    output.replaceChildren();
    active?.setAttribute("aria-expanded", "false");
    active = undefined;
  }

  function add(
    label: string,
    state: string,
    read?: { suffix: string; text(reply: unknown): string },
  ) {
    const row = element(
      "div",
      { className: "audit-content-row" },
      element("span", {}, label),
      element("span", { className: "muted" }, state),
    );
    section.append(row);
    if (!read) {
      return;
    }
    const control = button(
      "View",
      () => {
        if (active === control) {
          clear();
          return;
        }
        clear();
        active = control;
        control.setAttribute("aria-expanded", "true");
        row.after(output);
        const hide = button(
          "Hide content",
          () => {
            clear();
            control.focus();
          },
          { size: "sm" },
        );
        const feedback = element("p", { role: "status" }, "Reading protected content…");
        output.replaceChildren(feedback, hide);
        pending = new AbortController();
        const { signal } = pending;
        const current = () => !signal.aborted && context.isCurrent() && control.isConnected;
        void context
          .request(`${path}/${entry.id}/${read.suffix}`, {
            revalidate: false,
            expectedStatus: 200,
            preserveStatusOnBodyError: (status) => status === 403,
            signal,
          })
          .then((reply) => {
            if (!current()) {
              return;
            }
            const text = read.text(reply);
            feedback.textContent = `${label} · ${state}`;
            // Preserve real line breaks while making invisible directional controls explicit.
            const body = text.split("\n").map(visibleText).join("\n");
            output.insertBefore(
              element("pre", { tabindex: 0, "aria-label": label }, body || "(Empty content)"),
              hide,
            );
          })
          .catch((error: unknown) => {
            if (!current()) {
              return;
            }
            const { status, requestId } = requestFailure(error);
            if (status === 401) {
              context.onExpired();
              return;
            }
            if (status === 403) {
              // Either grant could have ended. Clear the metadata too until it is authorized again.
              clear();
              denied(error);
              return;
            }
            const message =
              status === 404
                ? "This content is unavailable. It may have expired or the link may have changed."
                : status === 429
                  ? "Too many reads. Wait before trying again."
                  : "Could not read this content. Close it and try again later.";
            feedback.replaceWith(statusBlock("warning", null, withRequestId(message, requestId)));
          });
      },
      {
        size: "sm",
        "aria-label": `View ${label.toLowerCase()} (${state.toLowerCase()})`,
        "aria-expanded": "false",
      },
    );
    row.append(control);
  }

  if (captures.length || link) {
    section.append(
      element(
        "p",
        { className: "hint" },
        "Content may include other users’ messages and sensitive tool data. Viewing any item requires a separate read_audit_content grant on this Agent.",
      ),
    );
  } else {
    section.append(
      element(
        "p",
        { className: "hint" },
        "No content reference on this event. Capture is off by default.",
      ),
    );
  }
  for (const descriptor of captures) {
    const ref = "ref" in descriptor ? descriptor.ref : undefined;
    add(
      words(descriptor.kind),
      words(descriptor.status),
      ref
        ? {
            suffix: `content/${ref}`,
            text: (reply) => capturedText(reply, descriptor),
          }
        : undefined,
    );
  }
  if (link) {
    add(link.label, "Gateway link", {
      suffix: "message",
      text: (reply) => messageText(reply, entry, link.role),
    });
  }
  return { section, clear };
}

function eventFacts(record: AuditRecord, agent: AuditAgent) {
  const { entry, details, origin } = record;
  const facts = element("dl", { className: "audit-facts" });
  function fact(label: string, value: unknown) {
    if (value !== undefined && value !== null && typeof value !== "object") {
      facts.append(element("dt", {}, label), element("dd", {}, visibleText(value)));
    }
  }
  fact("Agent", agent.name);
  fact("Principal", record.principal ?? "No human Principal recorded");
  fact("Source", origin);
  fact("Tool", details.toolName);
  fact("Tool call ID", details.toolCallId);
  fact("Policy", details.policy);
  fact("Decision", details.decision);
  fact("Reason code", details.reasonCode);
  fact("Reviewer", details.reviewerId ?? details.reviewerType);
  fact("Observed outcome", details.outcome);
  fact("Coverage", details.coverage);
  fact("Event outcome", entry.outcome);
  fact("Request ID", entry.requestId);
  fact("Event ID", entry.id);
  fact("Action", "action" in entry ? entry.action : (entry.operationId ?? entry.event));
  fact("Version ID", "agentRevisionId" in entry ? entry.agentRevisionId : details.agentRevisionId);
  fact("Turn ID", "turnId" in entry ? entry.turnId : details.turnId);
  fact("Work ID", "workId" in entry ? entry.workId : details.workId);
  fact("Messages", "messageCount" in entry ? entry.messageCount : undefined);
  fact("Agent ID", agent.id);
  return facts;
}

function chronology(selected: AuditRecord, open: (record: AuditRecord) => void) {
  const list = element("ol", { className: "audit-timeline" });
  const empty = element(
    "p",
    {},
    "No matching request, work ID or runtime turn in the loaded events.",
  );
  const hint = element(
    "p",
    { className: "hint" },
    "Load older events in the log to check for more connections.",
  );
  // An older page can arrive while a related action has focus or content is open.
  function add(records: AuditRecord[], more: boolean) {
    for (const other of records) {
      const current = selected.entry.id === other.entry.id;
      const reason = relatedBy(selected, other);
      if (!current && !reason) {
        continue;
      }
      const time = other.entry.occurredAt;
      const item = element(
        "li",
        current ? { "aria-current": "true" } : {},
        element(
          "div",
          { className: "audit-line" },
          element("time", { dateTime: time, title: time }, time.slice(11, 19)),
          resultBadge(other),
        ),
        current
          ? element("strong", {}, other.action)
          : button(other.action, () => open(other), { tone: "link" }),
        element(
          "div",
          { className: "hint" },
          `${current ? "Selected event" : reason} · ${other.caption}`,
        ),
      );
      list.prepend(item);
    }
    empty.hidden = list.childElementCount !== 1;
    hint.hidden = !more;
  }
  const section = element(
    "section",
    { className: "audit-related" },
    element("h4", {}, "Related events"),
    element("p", { className: "hint" }, "Oldest first · UTC · All loaded events"),
    list,
    empty,
    hint,
  );
  return { section, add };
}

export function auditEvent(
  context: AuditContext,
  agent: AuditAgent,
  path: string,
  selected: AuditRecord,
  records: AuditRecord[],
  more: boolean,
  open: (record: AuditRecord) => void,
  back: () => void,
  denied: (error: unknown) => void,
) {
  const { entry } = selected;
  const related = chronology(selected, open);
  related.add(records, more);
  const content = protectedContent(context, path, entry, denied);
  const heading = element("h3", { tabindex: -1 }, selected.action);
  const metadata = element(
    "details",
    { className: "disclosure" },
    element("summary", {}, "Event metadata"),
    element("pre", { tabindex: 0 }, auditMetadata(entry, 2)),
  );
  const section = element(
    "div",
    { className: "audit-event" },
    button("← Back to events", back, { tone: "link" }),
    element("div", { className: "audit-line" }, heading, resultBadge(selected)),
    element(
      "time",
      { dateTime: entry.occurredAt },
      entry.occurredAt.replace("T", " ").replace("Z", " UTC"),
    ),
    element(
      "div",
      { className: "audit-columns" },
      element(
        "section",
        { className: "audit-record" },
        element("h4", {}, "Event details"),
        eventFacts(selected, agent),
        content.section,
        metadata,
      ),
      related.section,
    ),
  );
  return { section, heading, clear: content.clear, addOlder: related.add };
}
