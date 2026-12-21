import type { AgentTraceListResponse, AgentTraceResponse } from "@openclaw-enterprise/contracts";
import type { Static } from "typebox";
import { requestFailure, type RequestOptions } from "../api-client.mjs";
import { button, element, field, statusBlock } from "../dom.mjs";
import { displayDate } from "./list.mjs";

type TraceList = Static<typeof AgentTraceListResponse>["data"];
type Trace = Static<typeof AgentTraceResponse>["data"];

const phases: Record<Trace["spans"][number]["phase"], string> = {
  turn: "Agent turn",
  harness: "Harness",
  model: "Model",
  tool: "Tool",
  message: "Message",
};
const outcomes: Record<Trace["outcome"], string> = {
  completed: "Completed",
  failed: "Failed",
  unknown: "Unknown outcome",
};
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

function duration(ms: number) {
  return ms < 1000 ? number.format(ms) + " ms" : number.format(ms / 1000) + " s";
}

function traceTimeline(trace: Trace) {
  const title = element("h3", {}, "Span timeline");
  const rows = element("ol", { className: "agent-trace-waterfall" });
  const scale = Math.max(1, trace.durationMs);
  const parents = new Map(trace.spans.map((span) => [span.id, span]));
  for (const span of trace.spans) {
    const parent = span.parentId === undefined ? undefined : parents.get(span.parentId);
    const track = element("span", { className: "agent-trace-track", "aria-hidden": "true" });
    const bar = element("span", { className: "agent-trace-bar", "data-outcome": span.outcome });
    bar.style.setProperty("--trace-offset", (100 * span.offsetMs) / scale + "%");
    bar.style.setProperty("--trace-width", (100 * span.durationMs) / scale + "%");
    track.append(bar);
    rows.append(
      element(
        "li",
        {},
        element(
          "span",
          { className: "agent-trace-label" },
          phases[span.phase],
          ...(parent === undefined ? [] : [element("small", {}, "In " + phases[parent.phase])]),
        ),
        track,
        element(
          "span",
          { className: "agent-trace-time" },
          duration(span.durationMs),
          element("small", {}, "+" + duration(span.offsetMs) + " · " + outcomes[span.outcome]),
        ),
      ),
    );
  }
  return element("section", { className: "agent-trace-detail" }, title, rows);
}

export function renderAgentTraces(
  context: {
    isCurrent(): boolean;
    request(path: string, options?: RequestOptions): Promise<unknown>;
  },
  path: string,
) {
  const list = element("div", { className: "agent-trace-list" });
  const detail = element("div", { "aria-live": "polite" });
  const range = element(
    "select",
    {},
    element("option", { value: "1" }, "1 minute"),
    element("option", { value: "5" }, "5 minutes"),
    element("option", { value: "15" }, "15 minutes"),
    element("option", { value: "60" }, "1 hour"),
    element("option", { value: "360" }, "6 hours"),
    element("option", { value: "1440" }, "24 hours"),
  );
  range.value = "60";
  const end = element("input", { type: "datetime-local" });
  let generation = 0;
  let pending: AbortController | undefined;

  function denied(error: unknown) {
    if (requestFailure(error).status !== 403) {
      return false;
    }
    list.replaceChildren(
      statusBlock("warning", null, "You no longer have access to traces for this version."),
    );
    detail.replaceChildren();
    return true;
  }

  function begin() {
    pending?.abort();
    pending = new AbortController();
    const run = ++generation;
    return {
      signal: pending.signal,
      current: () => context.isCurrent() && run === generation,
    };
  }

  async function open(id: string, selected: HTMLButtonElement) {
    const { signal, current } = begin();
    for (const control of list.querySelectorAll("button[aria-pressed]")) {
      control.setAttribute("aria-pressed", String(control === selected));
    }
    detail.replaceChildren(statusBlock("info", null, "Loading span timeline…"));
    try {
      const trace = (await context.request(path + "/" + encodeURIComponent(id), {
        signal,
      })) as Trace;
      if (current()) {
        detail.replaceChildren(traceTimeline(trace));
      }
    } catch (error) {
      if (current() && !denied(error)) {
        const missing = requestFailure(error).status === 404;
        detail.replaceChildren(
          statusBlock(
            "warning",
            null,
            missing
              ? "This trace is no longer available."
              : "The span timeline is unavailable. Select the trace again to retry.",
          ),
        );
      }
    }
  }

  async function refresh() {
    const { signal, current } = begin();
    detail.replaceChildren();
    list.replaceChildren(statusBlock("info", null, "Loading traces…"));
    try {
      const query = new URLSearchParams({ minutes: range.value });
      if (end.value !== "") {
        query.set("before", String(new Date(end.value).getTime()));
      }
      const data = (await context.request(path + "?" + query, { signal })) as TraceList;
      if (!current()) {
        return;
      }
      const notices = data.limitReached
        ? [
            statusBlock(
              "info",
              null,
              "The search reached its limit. Shorten the time window or change its end time.",
            ),
          ]
        : [];
      if (data.traces.length === 0) {
        list.replaceChildren(
          ...notices,
          statusBlock("info", null, "No sampled traces in this time range."),
        );
        return;
      }
      const rows = element("ul", { className: "agent-trace-results" });
      for (const trace of data.traces) {
        const time = displayDate(new Date(trace.startedAt).toISOString());
        const label = time + " · " + duration(trace.durationMs) + " · " + outcomes[trace.outcome];
        const select = button(label, () => void open(trace.id, select), {
          "aria-pressed": "false",
        });
        rows.append(element("li", {}, select));
      }
      list.replaceChildren(...notices, rows);
    } catch (error) {
      if (current() && !denied(error)) {
        list.replaceChildren(
          statusBlock("warning", null, "The trace backend is unavailable. Refresh to retry."),
        );
      }
    }
  }

  range.addEventListener("change", () => void refresh());
  end.addEventListener("change", () => void refresh());
  void refresh();
  return element(
    "section",
    { className: "agent-card agent-traces" },
    element("h2", {}, "Turn traces"),
    element(
      "div",
      { className: "agent-trace-controls" },
      field({ label: "Window length", control: range }),
      field({ label: "End time (optional)", control: end }),
      button("Refresh traces", () => void refresh()),
    ),
    list,
    detail,
  );
}
