import type { AgentAuditPage } from "@openclaw-enterprise/contracts";
import { requestFailure } from "../api-client.mjs";
import {
  button,
  element,
  field,
  requestIdDisclosure,
  setFieldError,
  statusBlock,
  withRequestId,
} from "../dom.mjs";
import { auditPage, auditRecord, type AuditRecord } from "./audit-evidence.mjs";
import { auditEvent, resultBadge, type AuditAgent, type AuditContext } from "./audit-event.mjs";

function windowTime(value: string) {
  return value.replace("T", " ").slice(0, 19);
}

function fillChoices(
  control: HTMLSelectElement,
  label: string,
  values: Map<string, string>,
  choice = control.selectedOptions[0],
) {
  const selected = choice?.value;
  // A resumed read might have fewer results. Keep the active filter until explicitly cleared.
  if (selected && !values.has(selected)) {
    values.set(selected, choice.text);
  }
  const sorted = [...values].sort((a, b) => a[1].localeCompare(b[1]));
  control.replaceChildren(
    element("option", { value: "" }, label),
    ...sorted.map(([value, text]) =>
      element("option", { value, selected: value === selected }, text),
    ),
  );
}

function eventTable(agent: AuditAgent, rows: AuditRecord[], open: (record: AuditRecord) => void) {
  const body = element("tbody");
  for (const record of rows) {
    const { entry, action, caption, principal } = record;
    const time = entry.occurredAt;
    const control = button(action, () => open(record), {
      id: entry.id,
      tone: "link",
      "aria-label": `${action}, ${record.status}, ${windowTime(time)} UTC`,
    });
    const row = element(
      "tr",
      {},
      element(
        "td",
        { className: "audit-time" },
        element("time", { dateTime: time, title: time }, time.slice(11, 19)),
        element("span", { className: "hint" }, time.slice(0, 10)),
      ),
      element(
        "td",
        { className: "audit-action" },
        control,
        element("span", { className: "hint" }, caption),
      ),
      element(
        "td",
        { className: "audit-principal", "aria-label": principal ?? "No human Principal recorded" },
        principal
          ? element(
              "span",
              { className: "resource-id", title: principal },
              `${principal.slice(0, 12)}…${principal.slice(-4)}`,
            )
          : "—",
      ),
      element("td", { className: "audit-agent" }, agent.name),
      element("td", { className: "audit-status" }, resultBadge(record)),
    );
    row.addEventListener("click", (event) => {
      if (!control.contains(event.target as Node) && !window.getSelection()?.toString()) {
        control.click();
      }
    });
    body.append(row);
  }
  const labels = ["Time (UTC)", "Action", "Principal", "Agent", "Outcome"];
  return element(
    "div",
    { className: "table-scroll" },
    element(
      "table",
      { className: "agent-table audit-table", "aria-label": "Audit events, newest first" },
      element(
        "thead",
        {},
        element("tr", {}, ...labels.map((label) => element("th", { scope: "col" }, label))),
      ),
      body,
    ),
  );
}

function readError(error: unknown, more: boolean, content: boolean, retry: () => void) {
  const { status, requestId, retryAfterSeconds } = requestFailure(error);
  if (status === 403) {
    const message = content
      ? "Ask an administrator to check your Agent access and any restrictions on read_audit and read_audit_content. Reload events to check metadata access."
      : "Ask an administrator to check your Agent access and any restrictions on read_audit.";
    return statusBlock(
      "warning",
      content ? "Protected content access denied" : "Audit access denied",
      message,
      [
        button(content ? "Reload events" : "Check access again", retry),
        requestId ? requestIdDisclosure(requestId) : null,
      ],
    );
  }
  const [title, message] =
    status === 501
      ? [
          "Audit log unavailable",
          "Ask an Installation administrator to check Control Plane audit and the configured State and IAM Drivers.",
        ]
      : status === 404
        ? [
            "Audit history unavailable",
            "Check the Agent and Namespace. Some older history cannot be read when prior access restrictions are unknown.",
          ]
        : status === 400 && more
          ? ["Page link expired or invalid", "Reload this 24-hour window to continue."]
          : status === 400
            ? ["Window unavailable", "Choose an earlier end time in UTC."]
            : status === 429
              ? [
                  "Too many audit reads",
                  retryAfterSeconds
                    ? `Try again in ${retryAfterSeconds} seconds.`
                    : "Wait before trying again.",
                ]
              : [
                  "Could not read audit events",
                  "Try again later. If this continues, contact an Installation administrator.",
                ];
  return statusBlock("warning", title, withRequestId(message!, requestId), [
    button(more && status === 400 ? "Reload window" : "Retry", retry),
  ]);
}

export function renderAgentAudit(
  context: AuditContext & { currentViewSignal(): AbortSignal },
  agentPath: string,
  agent: AuditAgent,
) {
  const path = `${agentPath}/audit-events`;
  const scope = new AbortController();
  let pending: AbortController | undefined;
  let page: AgentAuditPage | undefined;
  let records: AuditRecord[] = [];
  let end: string | undefined;
  let detail: ReturnType<typeof auditEvent> | undefined;
  let returnTo: string | undefined;
  const heading = element("h2", { tabindex: -1 }, "Audit log");
  const scopeText = element("p", { className: "hint" }, "All versions · 24 hours · UTC");
  const earlier = button(
    "Previous 24 hours",
    () => {
      if (page) {
        void load(page.window.start);
      }
    },
    { size: "sm" },
  );
  const latest = button("Latest 24 hours", () => void load(), { size: "sm" });
  const refresh = button("Refresh events", () => void load(end), { size: "sm" });
  const date = element("input", {
    type: "datetime-local",
    min: "1970-01-02T00:00",
    required: true,
  });
  const windowForm = element(
    "form",
    { className: "audit-window", hidden: true, novalidate: "" },
    field({ label: "24 hours ending at (UTC)", control: date }),
    button("Apply window", () => {}, { tone: "primary", type: "submit", size: "sm" }),
    button("Cancel", () => closeWindow(), { size: "sm" }),
  );
  const change = button(
    "Change window",
    () => {
      if (!windowForm.hidden) {
        closeWindow();
        return;
      }
      date.value = (page?.window.end ?? end ?? new Date().toISOString()).slice(0, 16);
      date.max = new Date().toISOString().slice(0, 16);
      windowForm.hidden = false;
      change.setAttribute("aria-expanded", "true");
      date.focus();
    },
    { size: "sm", "aria-expanded": "false" },
  );
  function closeWindow() {
    if (windowForm.contains(document.activeElement)) {
      change.focus();
    }
    setFieldError(date, null);
    windowForm.hidden = true;
    change.setAttribute("aria-expanded", "false");
  }
  windowForm.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      closeWindow();
    }
  });
  windowForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const selected = Date.parse(`${date.value}Z`);
    if (!Number.isFinite(selected) || selected > Date.now() || selected < Date.UTC(1970, 0, 2)) {
      setFieldError(date, "Enter a past date and time in UTC, on or after 1970-01-02.");
      date.focus();
      return;
    }
    void load(new Date(selected).toISOString());
  });
  const controls = element("div", { className: "audit-line" }, earlier, change, latest, refresh);
  const warning = element("div");
  const feedback = element("div", { tabindex: -1 });
  const search = element("input", {
    type: "search",
    "aria-label": "Search loaded metadata",
    placeholder: "Search actions, tools, IDs…",
    autocomplete: "off",
    spellcheck: "false",
  });
  const action = element("select", { "aria-label": "Action" });
  const outcome = element("select", { "aria-label": "Outcome" });
  const filters = [action, outcome];
  const reset = button(
    "Clear filters",
    () => {
      search.focus();
      clearFilters();
      showRows();
    },
    { tone: "link", size: "sm" },
  );
  const toolbar = element(
    "div",
    { className: "collection-toolbar audit-filters" },
    search,
    ...filters,
    reset,
  );
  const count = element("p", { className: "hint", role: "status", tabindex: -1 });
  const table = element("div");
  const more = button("Load older events", () => void load(end, true));
  const results = element("div", {}, toolbar, count, table);
  const list = element("div", {}, results, feedback, more);
  const panel = element("div");
  const section = element(
    "section",
    { className: "section agent-audit", "aria-label": "Agent audit log" },
    element("div", { className: "audit-header" }, element("div", {}, heading, scopeText), controls),
    windowForm,
    warning,
    list,
    panel,
  );

  function clearFilters() {
    for (const input of [search, ...filters]) {
      input.value = "";
    }
  }

  function closeEvent() {
    detail?.clear();
    detail = undefined;
    panel.replaceChildren();
    list.hidden = false;
    controls.hidden = false;
  }

  function showEvent(record: AuditRecord) {
    if (!detail) {
      returnTo = record.entry.id;
    }
    closeWindow();
    detail?.clear();
    detail = auditEvent(
      context,
      agent,
      path,
      record,
      records,
      Boolean(page?.nextCursor),
      showEvent,
      () => {
        closeEvent();
        (document.getElementById(returnTo ?? "") ?? count).focus();
      },
      (error) => {
        // A page requested before the refusal must not restore the discarded metadata.
        pending?.abort();
        discard();
        clearFilters();
        feedback.replaceChildren(readError(error, false, true, () => void load(end)));
        feedback.focus();
      },
    );
    list.hidden = true;
    controls.hidden = true;
    panel.replaceChildren(detail.section);
    detail.heading.focus({ preventScroll: true });
    section.scrollIntoView({ block: "start" });
  }

  function showRows() {
    if (!page) {
      return;
    }
    const query = search.value.trim().toLowerCase();
    const filtered = Boolean(records.length && (query || filters.some((select) => select.value)));
    const rows = records.filter(
      (record) =>
        (!action.value || record.action === action.value) &&
        (!outcome.value || record.status === outcome.value) &&
        (!query || record.search.includes(query)),
    );
    reset.hidden = !filtered;
    const summary = filtered
      ? `${rows.length} of ${records.length} loaded events`
      : `${records.length} ${records.length === 1 ? "event" : "events"} loaded`;
    count.textContent = `${summary} · Newest first · Filters search loaded metadata only${page.nextCursor ? " · More events available" : ""}`;
    const empty = filtered
      ? statusBlock(
          "info",
          "No matching events",
          page.nextCursor
            ? "Clear filters or load older events."
            : "Clear filters or change the window.",
          [],
          { role: null },
        )
      : statusBlock(
          "info",
          "No events returned for these 24 hours",
          "Try an earlier window. Retention and recording settings affect which events are available.",
          [],
          { role: null },
        );
    table.replaceChildren(rows.length ? eventTable(agent, rows, showEvent) : empty);
    return rows;
  }
  search.addEventListener("input", showRows);
  for (const filter of filters) {
    filter.addEventListener("change", showRows);
  }

  function discard() {
    closeEvent();
    returnTo = undefined;
    page = undefined;
    records = [];
    table.replaceChildren();
    for (const filter of filters) {
      filter.replaceChildren();
    }
    count.textContent = "";
    warning.replaceChildren();
    results.hidden = true;
    earlier.hidden = true;
    refresh.hidden = true;
    more.hidden = true;
  }

  async function load(selectedEnd?: string, append = false) {
    const previous = append ? page : undefined;
    const cursor = previous?.nextCursor;
    if (append && !cursor) {
      return;
    }
    pending?.abort();
    const read = new AbortController();
    pending = read;
    const current = () => context.isCurrent() && !read.signal.aborted && !scope.signal.aborted;
    const params = new URLSearchParams({ projectionVersion: "6" });
    if (cursor) {
      params.set("cursor", cursor);
    } else if (selectedEnd) {
      params.set("end", selectedEnd);
    }
    const [savedAction, savedOutcome] =
      !append && selectedEnd === end ? filters.map((filter) => filter.selectedOptions[0]) : [];
    if (!append) {
      closeWindow();
      if (selectedEnd !== end) {
        clearFilters();
      }
      if (section.contains(document.activeElement) && document.activeElement !== change) {
        heading.focus({ preventScroll: true });
      }
      discard();
      end = selectedEnd;
      latest.hidden = !end;
      scopeText.textContent = end
        ? `24 hours ending ${windowTime(end)} UTC`
        : "All versions · Latest 24 hours · UTC";
    }
    more.hidden = true;
    const loading = element(
      "p",
      { role: "status", tabindex: -1 },
      append ? "Loading older events…" : "Reading audit events…",
    );
    const moveFocus = feedback.contains(document.activeElement) || document.activeElement === more;
    feedback.replaceChildren(loading);
    if (moveFocus) {
      loading.focus({ preventScroll: true });
    }
    try {
      const reply = await context.request(`${path}?${params}`, {
        signal: read.signal,
        revalidate: false,
        expectedStatus: 200,
        preserveStatusOnBodyError: (status) => status === 403 || status === 404 || status === 501,
      });
      if (!current()) {
        return;
      }
      page = auditPage(reply, selectedEnd, previous);
      const old = records.length;
      const added = page.events.slice(old).map(auditRecord);
      records.push(...added);
      detail?.addOlder(added, Boolean(page.nextCursor));
      scopeText.textContent = `All versions · ${windowTime(page.window.start)} – ${windowTime(page.window.end)} UTC`;
      earlier.hidden = Date.parse(page.window.start) < Date.UTC(1970, 0, 2);
      refresh.hidden = false;
      warning.replaceChildren();
      if (page.historyCoverage === "legacy_incomplete") {
        warning.append(
          statusBlock(
            "warning",
            "Incomplete history",
            "Some older records may be missing. This window cannot establish that an action never occurred.",
          ),
        );
      }
      fillChoices(
        action,
        "All actions",
        new Map(records.map((row) => [row.action, row.action])),
        savedAction,
      );
      fillChoices(
        outcome,
        "All outcomes",
        new Map(records.map((row) => [row.status, row.status])),
        savedOutcome,
      );
      toolbar.hidden = !records.length;
      results.hidden = false;
      const shown = showRows()!;
      more.hidden = !page.nextCursor;
      if (document.activeElement === loading) {
        const first = shown.findIndex((row) => records.indexOf(row) >= old);
        const target = table.querySelectorAll("button")[first] ?? (more.hidden ? count : more);
        target.focus();
      }
      feedback.replaceChildren();
    } catch (error) {
      if (!current()) {
        return;
      }
      const { status } = requestFailure(error);
      if (status === 401) {
        context.onExpired();
        return;
      }
      const refocus = document.activeElement === loading;
      const restart = !previous || status === 403 || status === 404 || status === 501;
      if (restart) {
        discard();
        clearFilters();
      }
      feedback.replaceChildren(
        readError(
          error,
          append,
          false,
          () => void load(previous?.window.end ?? end, !restart && status !== 400),
        ),
      );
      if (refocus) {
        feedback.focus();
      }
    } finally {
      if (read === pending) {
        pending = undefined;
      }
    }
  }

  function dispose() {
    scope.abort();
    pending?.abort();
    discard();
    clearFilters();
  }
  context
    .currentViewSignal()
    .addEventListener("abort", dispose, { signal: scope.signal, once: true });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.hidden) {
        detail?.clear();
      }
    },
    { signal: scope.signal },
  );
  void load();
  return {
    section,
    dispose,
    // A content read is never repeated on focus, even when metadata is still authorized.
    recheck: () => (page ? load(end) : undefined),
  };
}
