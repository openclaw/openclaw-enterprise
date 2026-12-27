import type {
  AgentRuntimeDescription,
  AgentRuntimeLogSource,
  RuntimeLogLevel,
  RuntimeLogSourceId,
  RuntimeLogStream,
} from "@openclaw-enterprise/contracts";
import { type RequestOptions, requestFailure, responseFields } from "../api-client.mjs";
import {
  button,
  element,
  replaceChildrenIfChanged,
  setDescription,
  setHidden,
  setText,
  setUnavailable,
  statusBlock,
  withRequestId,
} from "../dom.mjs";
import {
  LOG_TEXT_DENIED,
  RUNTIME_STATUS_VERSION_UNREADABLE,
  runtimeStatusDenied,
} from "./access-reasons.mjs";
import { displayDate, namespacePath, retryAfterText } from "./list.mjs";
import {
  type LogRecordView,
  fitLogTimeColumn,
  SOURCE_LABELS,
  podCard,
  recordRow,
  visibleText,
} from "./logs-view.mjs";

interface AgentLogsContext {
  namespaceId: string;
  operatorId?: string | null;
  view?: Element;
  isCurrent(): boolean;
  onExpired(): void;
  onResume?(resume: () => void): void;
  onRevalidate?(check: () => Promise<void>): () => void;
  request(path: string, options: RuntimeReadOptions): Promise<unknown>;
}

type RuntimeReadOptions = Pick<RequestOptions, "responseType"> & { revalidate?: false };
type RequestFailure = Partial<ReturnType<typeof requestFailure>>;
type LogViewIdentity = Pick<AgentLogsContext, "namespaceId" | "operatorId">;
type SourcePod = AgentRuntimeLogSource["pods"][number];

interface AgentLogsOptions {
  agent: { id: string };
  revisionId: string;
  shown?: Promise<void>;
  runtimeOnly?(): boolean;
  permissions?(options?: {
    fresh: boolean;
  }): Promise<{ operate: boolean; readLogs?: boolean } | null>;
  // Whether the caller may read this version (AgentRevision read); undefined when unknown.
  versionRead?: Promise<boolean | undefined>;
  onRuntimeAvailabilityChanged?(): void;
  // A read was refused after the same read succeeded: the caller's access changed.
  onAccessChanged?(): void;
  // Rereads the Agent while this version has no running Pod. Answers another version selected
  // for service while the Agent runs, with a link to its Logs, or null.
  runningVersion?(): Promise<{ label: string; link: HTMLElement } | null>;
}

// A reader without operate can read logs without observing a Pod or status timestamp.
type ViewDescription = Pick<AgentRuntimeDescription, "pods" | "sources"> & {
  observedAt: string | null;
};

const STATUS_POLL_MS = 10_000;
const FOLLOW_POLL_MS = 2_000;
const MAX_ROWS = 5_000;
const TAIL_LINES = 200;
// The output status for a selection with no running Pod. It is also why the log controls that
// read output are unavailable then (finding 2929).
const NO_POD_STATUS = "This version has no running Pod for this source.";
// Why Previous instance is unavailable for a container that has never restarted (finding 2944).
const NO_PREVIOUS_INSTANCE = "This container has not restarted, so there is no previous instance.";
// The longest the Logs view keeps its strip and output back for their first reads.
const FIRST_VIEW_WAIT_MS = 2_000;
// A 403 is audited; remember it for this sign-in instead of re-asking every poll or every
// time the Logs tab reopens. A status denial also keeps whether the caller's permission answer
// allowed operate when it was last shown (null until an answer is compared): once a later
// answer allows operate where it did not, the view asks once more. A log text denial lasts until
// the console Refresh or sign-out; a view whose answer denies read_logs is not sent the read.
const deniedLogViews = new Set<string>();
// After a new operate grant the read can retry, but only a successful read restores the shortcut.
const deniedStatusViews = new Map<string, boolean | null | "retrying">();
// Only the server can refuse a text read. A refusal after showing output means access changed
// (finding 2550). Skipping the read locally leaves the operator’s status shortcut available.
const logRefusals = new Map<string, "refused" | "revoked">();
const revokedStatusViews = new Set<string>();
// Denials are per signed-in operator: another user signing in on this tab asks again.
const logViewKey = (context: LogViewIdentity, agentId: string) =>
  JSON.stringify([context.operatorId ?? null, context.namespaceId, agentId]);

const statusViewKey = (context: LogViewIdentity, agentId: string, revisionId: string) =>
  JSON.stringify([context.operatorId ?? null, context.namespaceId, agentId, revisionId]);

export function runtimeReadDenials(context: LogViewIdentity, agentId: string, revisionId: string) {
  const key = logViewKey(context, agentId);
  return {
    text: deniedLogViews.has(key),
    textRefused: logRefusals.has(key),
    status: deniedStatusViews.has(statusViewKey(context, agentId, revisionId)),
  };
}

/**
 * Forgets the Agent's remembered runtime denials: the console Refresh calls this, so the rebuilt
 * Logs view reads again and an access change can be checked (finding 2566).
 */
export function forgetRuntimeDenials(namespaceId: string, agentId: string) {
  for (const views of [deniedLogViews, deniedStatusViews, logRefusals, revokedStatusViews]) {
    for (const key of views.keys()) {
      const [, keyNamespace, keyAgent] = JSON.parse(key) as unknown[];
      if (keyNamespace === namespaceId && keyAgent === agentId) {
        views.delete(key);
      }
    }
  }
}

/** Forgets every remembered runtime denial: sign-out calls this, so a new sign-in asks again. */
export function clearRuntimeDenials() {
  deniedLogViews.clear();
  deniedStatusViews.clear();
  logRefusals.clear();
  revokedStatusViews.clear();
}

const LOGS_ACCESS_CHANGED =
  "Your access to this Agent changed, so its logs are no longer shown. Refresh to check your access, or ask an Installation administrator.";
const STATUS_ACCESS_CHANGED =
  "Your access to this Agent changed, so its runtime status is no longer shown. Refresh to check your access, or ask an Installation administrator.";

const LEVELS = ["error", "warn", "info", "debug", "unknown"] satisfies RuntimeLogLevel[];

// Project only the stream fields this view consumes, not the complete wire identity.
type LogStreamView = {
  [Key in "source" | "pod" | "container" | "sandbox" | "restartCount"]: RuntimeLogStream[Key];
};

function logStream(value: unknown): LogStreamView | null {
  if (value === null) {
    return null;
  }
  const { source, pod, container, sandbox, restartCount } = responseFields(value);
  if (
    (source !== "gateway" && source !== "agent" && source !== "sandbox") ||
    (pod !== undefined && typeof pod !== "string") ||
    (container !== undefined && typeof container !== "string") ||
    (sandbox !== undefined && typeof sandbox !== "string") ||
    (restartCount !== undefined && !logCount(restartCount))
  ) {
    throw new Error("Invalid log stream.");
  }
  return { source, pod, container, sandbox, restartCount };
}

function logCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function logFields(value: unknown): value is Readonly<Record<string, string | number | boolean>> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every(
      (field: unknown) =>
        typeof field === "string" ||
        typeof field === "boolean" ||
        (typeof field === "number" && Number.isFinite(field)),
    )
  );
}

function logRecord(value: unknown): LogRecordView {
  const record = responseFields(value);
  if (record.type === "gap") {
    const { reason, remedy } = record;
    if (typeof reason !== "string" || typeof remedy !== "string") {
      throw new Error("Invalid log gap.");
    }
    const { source } = responseFields(record.stream);
    if (source !== undefined && typeof source !== "string") {
      throw new Error("Invalid log gap source.");
    }
    return { type: "gap", reason, remedy, stream: source === undefined ? null : { source } };
  }
  if (record.type === "withheld") {
    const { count, reason } = record;
    if (!logCount(count) || typeof reason !== "string") {
      throw new Error("Invalid withheld log count.");
    }
    return { type: "withheld", count, reason };
  }
  const { time, kind, level, message, subsystem, fields } = record;
  if (
    record.type !== "line" ||
    (time !== null && typeof time !== "string") ||
    typeof kind !== "string" ||
    typeof level !== "string" ||
    typeof message !== "string" ||
    (subsystem !== undefined && typeof subsystem !== "string") ||
    (fields !== undefined && !logFields(fields))
  ) {
    throw new Error("Invalid log line.");
  }
  return { type: "line", time, kind, level, message, subsystem, fields };
}

function logPage(value: unknown) {
  const { records, cursor, stream, withheld } = responseFields(value);
  if (
    !Array.isArray(records) ||
    (cursor !== null && typeof cursor !== "string") ||
    !logCount(withheld)
  ) {
    throw new Error("Invalid log page.");
  }
  const shownStream = logStream(stream);
  const entries: readonly unknown[] = records;
  const projected = entries.map(logRecord);
  // Finish rendering off-DOM before any state is committed. A later bad entry or render
  // failure must not replace retained output, append a partial page, or advance its cursor.
  return {
    cursor,
    stream: shownStream,
    withheld,
    hasLine: projected.some(({ type }) => type === "line"),
    rows: projected.map(recordRow),
  };
}

function runtimeErrorText(
  error: RequestFailure,
  tier: "logs" | "status",
  source?: RuntimeLogSourceId,
  manualRead = false,
) {
  if (error.status === 403) {
    // Each names its own grant: a status refusal still reads log text, whose pane names
    // read_logs if that is refused too.
    return tier === "logs" ? LOG_TEXT_DENIED : runtimeStatusDenied({});
  }
  if (error.status === 501) {
    return "This Compute Driver does not expose runtime status or logs, or an operator turned them off.";
  }
  if (error.code === "RUNTIME_LOGS_CLUSTER_RBAC" && source === "sandbox") {
    return "OpenShell denied the sandbox log read. Ask your platform operator to grant the OpenClaw Enterprise gateway identity the sandbox:read scope (see the Agent logs guide).";
  }
  if (error.code === "RUNTIME_LOGS_SANDBOX_NOT_FOUND") {
    return "OpenShell reports no such sandbox: it is not provisioned yet or was removed, or the OpenClaw Enterprise gateway identity is not a member of its Workspace (see the Agent logs guide).";
  }
  if (error.code === "RUNTIME_LOGS_CLUSTER_RBAC") {
    return "The cluster denied the read. Ask your platform operator to enable agentRuntimeLogs in the Helm chart (see the Agent logs guide).";
  }
  if (error.status === 429) {
    if (!manualRead) {
      return "Too many requests. Waiting before the next read.";
    }
    const seconds = error.retryAfterSeconds;
    return `Too many requests. ${seconds === undefined ? "Try again shortly." : retryAfterText(seconds)}`;
  }
  if (error.status === 504) {
    return "The read timed out. Try again.";
  }
  if (error.code === "RUNTIME_LOGS_SOURCE_UNAVAILABLE") {
    return `This version has no ${source ?? "such"} log source.`;
  }
  if (error.code === "RUNTIME_LOGS_AUDIT_UNAVAILABLE") {
    return "The view could not be audited, so no output was read. Try again.";
  }
  if (error.status === 404) {
    return "This version is not available.";
  }
  return tier === "status"
    ? "Current runtime status is unavailable. Checking again shortly."
    : "Runtime status or logs are unavailable. Try again shortly.";
}

/**
 * Runtime status needs Agent `operate`; log text needs only `read_logs`. Without status
 * the picker offers every source and names no Pod: OCC reads the source's current Pod
 * and a view's cursor keeps following it.
 */
function unobservedDescription(): ViewDescription {
  const sources: RuntimeLogSourceId[] = ["gateway", "agent", "sandbox"];
  return {
    observedAt: null,
    pods: [],
    sources: sources.map((id) => ({
      id,
      kind: id === "sandbox" ? "sandbox" : "container",
      pods: [],
      available: true,
      retention: "",
    })),
  };
}

function downloadFileName(
  agentId: string,
  revisionId: string,
  source: RuntimeLogSourceId,
  pod: string,
  previous: boolean,
) {
  const name = [agentId, revisionId, source, pod].join("-");
  const suffix = source !== "sandbox" && previous ? "-previous" : "";
  return `${name.replace(/[^A-Za-z0-9_.-]/g, "_")}${suffix}.log`;
}

/** Logs tab: runtime status strip, source picker, bounded log pane and follow. */
export function renderAgentLogs(
  context: AgentLogsContext,
  {
    agent,
    revisionId,
    shown = Promise.resolve(),
    runtimeOnly = () => false,
    // Returns the caller's newest permission answer; `{ fresh: true }` reads it again.
    permissions = () => Promise.resolve(null),
    versionRead = Promise.resolve(undefined),
    onRuntimeAvailabilityChanged = () => {},
    onAccessChanged = () => {},
    runningVersion = () => Promise.resolve(null),
  }: AgentLogsOptions,
) {
  const base = `${namespacePath(context.namespaceId)}/agents/${encodeURIComponent(agent.id)}/deployments/${encodeURIComponent(revisionId)}/runtime`;
  const deniedKey = logViewKey(context, agent.id);
  const statusKey = statusViewKey(context, agent.id, revisionId);
  function statusReadBlocked() {
    const denial = deniedStatusViews.get(statusKey);
    return denial !== undefined && denial !== "retrying";
  }
  // The status strip fills from the first status read and can be taller than a phone screen.
  // Until that read and the first log page settle (at most FIRST_VIEW_WAIT_MS), the strip and
  // log viewer stay back, so the view appears in one step instead of the strip pushing the
  // output down after the page scrolled to it (finding 1413).
  const section = element("section", { className: "agent-logs agent-logs-pending" });
  let firstLogRead: Promise<void> | null = null;
  let markFirstView: () => void;
  const firstView = new Promise<void>((resolve) => {
    markFirstView = resolve;
  });
  function showFirstView() {
    clearTimeout(firstViewTimer);
    if (section.classList.contains("agent-logs-pending")) {
      section.classList.remove("agent-logs-pending");
      // A hidden pane cannot scroll; open at the newest output as a shown one would. The page
      // holding the view can still be hidden (an Agent page waits for its overview), so scroll
      // once it shows. Scrolled to the top, the pane would read as scrolled up and Follow would
      // stay paused (finding 1536).
      void shown.then(() => {
        if (current()) {
          pane.scrollTop = pane.scrollHeight;
        }
      });
    }
    markFirstView();
  }
  const firstViewTimer = setTimeout(showFirstView, FIRST_VIEW_WAIT_MS);
  const strip = element("div", { className: "runtime-strip", "aria-live": "polite" });
  // One line: a status region for loading and errors, and the observed time beside it. The
  // time changes on every 10 s poll, so it sits outside the status region, and aria-live=off
  // keeps the page view's live region from announcing it; only loading and errors are
  // announced (finding 1425). The status region stays in the tree, empty when there is
  // nothing to say, so a later error is announced.
  const stripStatus = element("span", { role: "status" }, "Loading runtime status…");
  const stripObserved = element("span", { "aria-live": "off" });
  const stripLine = element("p", { className: "muted" }, stripStatus, stripObserved);
  // Names the version selected for service when this one has no running Pod: after a stop and
  // redeploy the view stayed on the stopped version with no hint (finding 2975). A version
  // picked on purpose stays selected; the notice only links to the other version's Logs.
  const runningVersionNotice = element("div", {
    className: "log-running-version",
    role: "status",
  });
  let runningVersionShown: string | null = null;
  let runningVersionReads = 0;
  async function showRunningVersion(noPod: boolean) {
    const ticket = ++runningVersionReads;
    const answer = noPod ? await runningVersion().catch(() => null) : null;
    if ((noPod && !current()) || ticket !== runningVersionReads) {
      return;
    }
    const label = answer?.label ?? null;
    if (label === runningVersionShown) {
      return;
    }
    runningVersionShown = label;
    runningVersionNotice.replaceChildren(
      ...(answer
        ? [
            statusBlock("info", null, `${answer.label} is selected for service.`, [answer.link], {
              role: null,
            }),
          ]
        : []),
    );
  }
  function clearRunningVersion() {
    // The overview can invalidate a hint while its Logs tab is parked.
    void showRunningVersion(false);
  }
  // The latest deployment's failure, from the Agent page's recovery card. That card sits above
  // the tabs, about 700 px above this view at phone width, so a redeploy from elsewhere that
  // failed while Logs stayed open said nothing here (finding 2993). It is drawn in place, without
  // moving focus or scrolling, and only when it changes, so a reader on its link keeps focus.
  const deploymentFailureNotice = element("div", {
    className: "log-deployment-failure",
    role: "status",
  });
  let deploymentFailureShown: string | null = null;
  function showDeploymentFailure(
    failure: { revisionId: string; text: string; link: HTMLElement } | null,
  ) {
    const key = failure ? JSON.stringify([failure.revisionId, failure.text]) : null;
    if (!current() || key === deploymentFailureShown) {
      return;
    }
    deploymentFailureShown = key;
    deploymentFailureNotice.replaceChildren(
      ...(failure
        ? [statusBlock("danger", null, failure.text, [failure.link], { role: null })]
        : []),
    );
  }
  // A stop, or another version selected for service, from the Agent page. A version the reader
  // cannot read gets no runtime status, so a stop made elsewhere showed only in the page summary,
  // off-screen above this view at phone width (finding 3012). The words come from the summary and
  // say nothing more about the version. Drawn in place and only when they change, so the status
  // is announced once, not on every poll.
  const servingChangeNotice = element("div", {
    className: "log-serving-change",
    role: "status",
  });
  let servingChangeShown: string | null = null;
  function showServingChange(text: string | null) {
    void versionRead.then((readable) => {
      const shown = readable === false ? text : null;
      if (!current() || shown === servingChangeShown) {
        return;
      }
      servingChangeShown = shown;
      servingChangeNotice.replaceChildren(
        ...(shown ? [statusBlock("info", null, shown, [], { role: null })] : []),
      );
    });
  }
  function showStripStatus(text: string) {
    setText(stripObserved, "");
    stripStatus.textContent = text;
  }
  const sourceSelect = element("select", { id: "runtime-log-source", disabled: true });
  const podSelect = element("select", { id: "runtime-log-pod", hidden: true });
  const podLabel = element("label", { for: "runtime-log-pod", hidden: true }, "Pod / container");
  const podPicker = element(
    "div",
    { className: "log-picker log-pod-picker", hidden: true },
    podLabel,
    podSelect,
  );
  const previous = element("input", {
    type: "checkbox",
    id: "runtime-log-previous",
    disabled: true,
  });
  // Says why Previous instance is unavailable while the selected container has not restarted.
  const previousHint = element("p", { className: "hint", hidden: true });
  // Off by default: the server returns info and above (and lines of unknown level),
  // so debug span records do not crowd a page out.
  const includeDebug = element("input", {
    type: "checkbox",
    id: "runtime-log-debug",
    disabled: true,
  });
  const followButton = button("Follow", () => setFollow(!following), {
    "aria-pressed": "false",
    size: "sm",
    className: "log-follow",
    disabled: true,
  });
  const refreshButton = button("Refresh logs", () => void readLogs({ restart: true }), {
    tone: "ghost",
    size: "sm",
    disabled: true,
  });
  const downloadButton = button("Download", () => void download(), {
    size: "sm",
    disabled: true,
  });
  // Status refreshes rebuild the picker enabled-state. A download still in flight
  // must stay disabled across those refreshes (issue 3387).
  let downloadPending = false;
  let downloadAccessGeneration = 0;
  // Whether each log control is unavailable; describeDeniedControls applies it.
  const unavailable = new Map<HTMLButtonElement | HTMLInputElement | HTMLSelectElement, boolean>(
    [sourceSelect, previous, includeDebug, followButton, refreshButton, downloadButton].map(
      (control) => [control, true],
    ),
  );
  const hiddenLevels = new Set<string>();
  const levelChips = LEVELS.map((level) =>
    button(
      level,
      (event) => {
        const chip = event.currentTarget as HTMLButtonElement;
        if (hiddenLevels.has(level)) {
          hiddenLevels.delete(level);
        } else {
          hiddenLevels.add(level);
        }
        chip.setAttribute("aria-pressed", String(!hiddenLevels.has(level)));
        applyFilters();
      },
      { className: `log-chip log-level-${level}`, "aria-pressed": "true" },
    ),
  );
  const filterInput = element("input", {
    type: "search",
    id: "runtime-log-filter",
    placeholder: "Filter loaded lines",
    autocomplete: "off",
  });
  filterInput.addEventListener("input", () => applyFilters());
  const filterStatus = element("p", { className: "log-filter-status", role: "status" });
  const retention = element("p", { className: "log-retention" });
  const sourceHint = statusBlock("warning", null, null, [], {
    className: "log-source-hint",
    role: "note",
    hidden: true,
  });
  const logStatus = element("p", { className: "log-output-status", role: "status" });
  const logError = statusBlock("danger", null, null, [], { className: "log-error", hidden: true });
  const pane = element("div", {
    className: "log-pane",
    role: "log",
    tabindex: "0",
    "aria-label": "Runtime log output",
  });
  const pauseHint = "Paused. Scroll to the bottom or press End in the log.";
  const followHint = element("span", { id: "runtime-log-follow-hint", role: "status" });
  const followHintRow = element(
    "span",
    { className: "hint log-follow-hint", hidden: true },
    followHint,
    element("span", { "aria-hidden": "true" }, pauseHint),
  );
  function showFollowPause(paused: boolean) {
    const enabled =
      following && !unavailable.get(followButton) && logStatus.textContent !== NO_POD_STATUS;
    setText(followHint, paused && enabled ? pauseHint : "Updates pause when you scroll up.");
    setHidden(followHintRow, !enabled);
    setDescription(pane, followHint.id, enabled && paused);
  }
  // The view is built before it is shown: size the time column once the pane is laid out.
  const timeColumn = new ResizeObserver(() => {
    if (fitLogTimeColumn(pane)) {
      timeColumn.disconnect();
    }
  });
  timeColumn.observe(pane);

  // Dragging across a summary also triggers a click. A later click on the same
  // highlight should still toggle the row, so only cancel the click that made the selection.
  const selectedRange = () => {
    const selection = pane.ownerDocument.getSelection();
    return selection?.isCollapsed === false ? selection.getRangeAt(0) : null;
  };
  let rangeBeforePress: Range | null = null;
  pane.addEventListener("pointerdown", () => {
    rangeBeforePress = selectedRange();
  });
  pane.addEventListener("click", (event) => {
    const before = rangeBeforePress;
    rangeBeforePress = null;
    if (event.detail !== 1 || !(event.target instanceof Element)) {
      return;
    }
    const summary = event.target.closest("summary");
    const range = selectedRange();
    if (summary && range && range !== before && range.intersectsNode(summary)) {
      event.preventDefault();
    }
  });

  // Detaching the view for Back's cache resets the pane to the top; resume restores the
  // reader's last position so follow neither stalls as "scrolled up" nor jumps. A reader
  // at the bottom returns to the bottom, even if a late scroll event or resize moved it.
  let paneScrollTop = 0;
  let paneAtBottom = true;
  pane.addEventListener(
    "scroll",
    () => {
      if (pane.isConnected) {
        paneScrollTop = pane.scrollTop;
        if (paneScrollTop !== deferredTailTop) {
          deferredTailTop = undefined;
        }
        paneAtBottom = pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 24;
        if (paneAtBottom) {
          showFollowPause(false);
        }
      }
    },
    { passive: true },
  );

  let description: ViewDescription | null = null;
  let cursor: string | null = null;
  let following = false;
  let followTimer: number | undefined;
  let deferredTailTop: number | undefined;
  let statusTimer: number | undefined;
  let reading = false;
  // Counts status reads. A newer read supersedes one in flight: its answer, success or
  // failure, may predate a revocation the newer one sees.
  let statusRead = 0;
  // Set once a log read was allowed: a refusal after that is a revocation.
  let logsAllowed = false;
  // A source, Pod or instance change while a read is in flight restarts the view after it.
  let restartPending = false;
  let rows = 0;
  // The log query (source, Pod, instance, level floor) whose lines the pane shows, and the
  // status line its first page set.
  let shownSelection: string | null = null;
  let shownStatus = "";
  // A slow Follow poll can report an error after a newer Download starts. Keep the
  // pane request's start number on its error, including when the retry hint changes.
  let paneReadsStarted = 0;
  let errorPaneRead = 0;
  // Updates a manual read's "Try again in N seconds" once that wait has passed.
  let retryHintTimer: number | undefined;
  // Set when a read is refused after this view showed output; Back rebuilds such a view.
  let outputRefused = false;
  let logsDenied = deniedLogViews.has(deniedKey);
  // Set when runtime status is denied; the last page's stream stands in for the Pod list.
  let statusDenied = false;
  // Set once this view compared a status denial with a fresh permission answer, or had no
  // reason to; Back's check revalidates the page's answer after that.
  let permissionsAsked = false;
  let lastStream: LogStreamView | null = null;

  const current = () => context.isCurrent();
  // Runtime reads are live and audited: a view restored by Back resumes them instead of
  // having the console replay every one of them to revalidate the cached view.
  // Answers Back's check already read, taken once by the resumed view's first reads.
  const checked = new Map<string, unknown>();
  const read = (path: string, options: RuntimeReadOptions = {}) => {
    if (checked.has(path)) {
      const answer = checked.get(path);
      checked.delete(path);
      return Promise.resolve(answer);
    }
    return context.request(path, { ...options, revalidate: false });
  };

  function selectedSource() {
    return description?.sources.find(({ id }) => id === sourceSelect.value);
  }

  function selectedPod() {
    const source = selectedSource();
    return (
      source?.pods.find(
        ({ name, container }) => JSON.stringify([name, container]) === podSelect.value,
      ) ?? source?.pods[0]
    );
  }

  // A sandbox source has no Pods: OCC derives the Sandbox from the revision.
  function readableSelection(source = selectedSource()) {
    return (
      source !== undefined && (source.kind === "sandbox" || statusDenied || Boolean(selectedPod()))
    );
  }

  // Compare the selected stream, not its Pod UID or restart count: the cursor handles those.
  function effectiveSelection() {
    const pod = selectedPod();
    return JSON.stringify([
      selectedSource()?.id,
      pod?.name,
      pod?.container,
      previous.checked,
      readableSelection(),
    ]);
  }

  function logQuery(source: AgentRuntimeLogSource, pod: SourcePod | undefined) {
    const query = new URLSearchParams({ source: source.id });
    if (source.kind !== "sandbox" && pod) {
      query.set("pod", pod.name);
      query.set("container", pod.container);
    }
    if (previous.checked) {
      query.set("previous", "true");
    }
    if (!includeDebug.checked) {
      query.set("minLevel", "info");
    }
    return query;
  }

  function clearShownLines() {
    cursor = null;
    deferredTailTop = undefined;
    pane.replaceChildren();
    rows = 0;
    shownSelection = null;
    applyFilters();
  }

  function showLogError(text: string | null) {
    clearTimeout(retryHintTimer);
    logError.hidden = text === null;
    logError.textContent = text ?? "";
    describeDeniedControls();
  }

  // A refused log read disables every log control; each is described by the refusal that says
  // why (finding D749) and stays in the Tab order while it shows (finding 2899). So do the
  // controls a selection with no running Pod leaves unavailable, described by the output status
  // that says so (finding 2929).
  function describeDeniedControls() {
    const noPod = !logsDenied && logStatus.textContent === NO_POD_STATUS;
    if (unavailable.get(followButton) || noPod) {
      showFollowPause(false);
    }
    for (const [control, off] of unavailable) {
      setUnavailable(
        control,
        off,
        logsDenied
          ? logError
          : noPod
            ? logStatus
            : control === previous && !previousHint.hidden
              ? previousHint
              : null,
      );
    }
  }

  function showLogReadError(
    error: RequestFailure,
    source: AgentRuntimeLogSource,
    { manualRead, paneRead = 0 }: { manualRead: boolean; paneRead?: number },
  ) {
    if (logsDenied) {
      // A download already in flight can be refused after the view skipped a text read.
      if (error.status === 403 && !logRefusals.has(deniedKey)) {
        logRefusals.set(deniedKey, "refused");
        onRuntimeAvailabilityChanged();
      }
      return;
    }
    if (error.status === 403) {
      if (logsAllowed || rows > 0) {
        logRefusals.set(deniedKey, "revoked");
        onAccessChanged();
      } else if (!logRefusals.has(deniedKey)) {
        logRefusals.set(deniedKey, "refused");
      }
    }
    errorPaneRead = paneRead;
    showLogError(
      error.status === 403 && logRefusals.get(deniedKey) === "revoked"
        ? LOGS_ACCESS_CHANGED
        : withRequestId(runtimeErrorText(error, "logs", source.id, manualRead), error.requestId),
    );
    if (manualRead && error.status === 429 && error.retryAfterSeconds !== undefined) {
      // A later error or a successful read replaces the text and cancels this (finding 1715).
      // A view held for Back is updated too, so it never returns with a wait that has passed.
      retryHintTimer = setTimeout(() => {
        showLogError(withRequestId("Too many requests. You can try again now.", error.requestId));
      }, error.retryAfterSeconds * 1000);
    }
    if (error.status !== 403) {
      return;
    }
    disableLogText();
    // One revoke often removes operate too: ask for status once now, so the Pod cards it showed
    // do not stay under the log refusal until the next status poll (finding 1597). This read
    // supersedes one in flight, which may have been authorized before the revoke. A first
    // read refused revokes nothing.
    if (logsAllowed && !statusDenied && description !== null) {
      void loadStatus();
    }
  }

  function disableLogText() {
    // A refusal from either read clears the displayed output. A page or download already
    // authorized before that refusal can still arrive; neither may put its output back.
    logsDenied = true;
    deniedLogViews.add(deniedKey);
    outputRefused ||= rows > 0;
    restartPending = false;
    cursor = null;
    pane.replaceChildren();
    rows = 0;
    shownSelection = null;
    logStatus.textContent = "";
    applyFilters();
    setFollow(false);
    renderPickers();
    onRuntimeAvailabilityChanged();
  }

  function renderStrip() {
    if (!description || description.observedAt === null) {
      return;
    }
    setText(stripStatus, "");
    setText(stripObserved, `Observed ${displayDate(description.observedAt)}`);
    // The strip is a live region and status polls every 10 s, so rebuild it only on a change.
    replaceChildrenIfChanged(
      strip,
      description.pods.length
        ? description.pods.map(podCard)
        : [
            element(
              "p",
              { className: "muted" },
              "This version has no running Pod. See Deployment activity.",
            ),
          ],
    );
  }

  function renderPickers() {
    if (!description) {
      return;
    }
    const chosen = sourceSelect.value;
    // Rebuilding identical options would reset an open picker and re-announce it.
    replaceChildrenIfChanged(
      sourceSelect,
      description.sources.map((source) =>
        element(
          "option",
          { value: source.id, disabled: !source.available },
          `${SOURCE_LABELS[source.id] ?? source.id}${source.available ? "" : " (no Pod)"}`,
        ),
      ),
    );
    const available = description.sources.find(({ available }) => available);
    sourceSelect.value = description.sources.some(({ id, available: ok }) => id === chosen && ok)
      ? chosen
      : (available?.id ?? description.sources[0]?.id ?? "");
    const source = selectedSource();
    const hidePodPicker = (source?.pods.length ?? 0) <= 1;
    if (hidePodPicker && document.activeElement === podSelect) {
      sourceSelect.focus({ preventScroll: true });
    }
    const chosenPod = podSelect.value;
    replaceChildrenIfChanged(
      podSelect,
      (source?.pods ?? []).map((pod) =>
        element(
          "option",
          { value: JSON.stringify([pod.name, pod.container]) },
          `${pod.name} / ${pod.container}`,
        ),
      ),
    );
    podSelect.hidden = hidePodPicker;
    podLabel.hidden = hidePodPicker;
    podPicker.hidden = hidePodPicker;
    if (
      source?.pods.some(({ name, container }) => JSON.stringify([name, container]) === chosenPod)
    ) {
      podSelect.value = chosenPod;
    }
    setText(retention, source?.retention ?? "");
    // A dedicated Gateway logs connection errors to a Harness that never came up; its
    // own source holds the cause (for example a failed model probe).
    // Only a revision with a dedicated Harness lists an "agent" source; the hint fires
    // when no Harness Pod is ready (none created yet, or every one unready), not while a
    // ready replacement serves beside an old Pod during a rollout. Without status the
    // Pod list is unknown, so there is no hint.
    const harnessPods = description.pods.filter(({ role }) => role === "agent");
    const harnessDown =
      !statusDenied &&
      source?.id === "gateway" &&
      description.sources.some(({ id }) => id === "agent") &&
      !harnessPods.some(({ ready }) => ready);
    sourceHint.hidden = !harnessDown;
    setText(
      sourceHint,
      !harnessDown
        ? ""
        : harnessPods.length === 0
          ? "No current Agent (Harness) Pod was reported. Check Deployment activity for the latest status."
          : "The Agent (Harness) Pod is not ready. Gateway errors that fail to reach it, such as ECONNREFUSED, are a symptom: read the Agent (Harness) source for the cause.",
    );
    const pod = selectedPod();
    const streamRestarts =
      statusDenied && lastStream !== null && lastStream.source === source?.id
        ? lastStream.restartCount
        : undefined;
    const restarts = pod ? pod.restartCount : (streamRestarts ?? 0);
    unavailable.set(previous, logsDenied || restarts === 0);
    // A container known not to have restarted has no previous instance: the hint says so, and
    // Previous instance stays in the Tab order, described by it (finding 2944). A restart
    // enables it and hides the hint.
    const knownRestarts = pod !== undefined || streamRestarts !== undefined;
    previousHint.hidden = logsDenied || !knownRestarts || restarts > 0;
    setText(previousHint, previousHint.hidden ? "" : NO_PREVIOUS_INSTANCE);
    if (unavailable.get(previous)) {
      previous.checked = false;
    }
    const readable = !logsDenied && readableSelection();
    unavailable.set(sourceSelect, logsDenied || description.sources.length === 0);
    unavailable.set(includeDebug, logsDenied || description.sources.length === 0);
    unavailable.set(refreshButton, !readable);
    unavailable.set(downloadButton, downloadPending || !readable);
    unavailable.set(followButton, !readable || previous.checked);
    describeDeniedControls();
  }

  // A later status denial clears the Pod details, not an independently authorized log cursor.
  function offerLogsWithoutStatus() {
    if (statusDenied) {
      return;
    }
    const first = description === null;
    statusDenied = true;
    description = unobservedDescription();
    strip.replaceChildren();
    clearRunningVersion();
    renderPickers();
    if (first && !logsDenied) {
      firstLogRead = readLogs({ restart: true });
    }
  }

  // A status refusal names only the grants the caller's answers show missing (finding D753).
  async function statusDenial(operate: boolean | undefined) {
    return runtimeStatusDenied({ operate, versionRead: await versionRead });
  }

  // A remembered status denial is never asked again on a timer: each ask is an audited denial.
  // Its view still rereads the Agent, which needs neither operate nor a version read: with no
  // poll, a stop or redeploy made elsewhere showed only after a refocus (finding 3005). Two loads
  // that both took the denial schedule one poll.
  function pollAgent() {
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      if (!current()) {
        return;
      }
      if (!document.hidden) {
        void showRunningVersion(true);
      }
      pollAgent();
    }, STATUS_POLL_MS);
  }

  async function loadStatus() {
    clearTimeout(statusTimer);
    if (!current()) {
      return;
    }
    // Taken before any wait, so even a load that reads nothing (hidden page, remembered
    // refusal) supersedes a read in flight.
    const ticket = ++statusRead;
    const superseded = () => ticket !== statusRead;
    // A caller whose permission answer denies operate is not sent the status read: its 403 was
    // an audited denial and a raw error on each first visit (finding 2454). The page's answer can
    // predate an operate grant, so the remembered denial below compares it with a fresh answer
    // once, which is not audited; an answer still in flight is that fresh answer. An unknown
    // answer still asks for status.
    if (!statusReadBlocked() && !permissionsAsked) {
      const operate = (await permissions())?.operate;
      if (!current() || superseded()) {
        return;
      }
      if (operate === false && !statusReadBlocked()) {
        deniedStatusViews.set(statusKey, false);
        onRuntimeAvailabilityChanged();
      }
    }
    if (statusReadBlocked()) {
      // A rebuilt view compares the denial with a fresh answer, so an operate grant since
      // shows on the next visit to Logs (finding 1579). Back's check already compared a
      // retained view's answer; its resumed loads take the newest one.
      const fresh = !permissionsAsked;
      permissionsAsked = true;
      const answer = (await permissions({ fresh }))?.operate;
      const operate = answer === true;
      const denial = await statusDenial(answer);
      // Another status load may have taken the denial while this one waited.
      if (!current() || !statusReadBlocked()) {
        return;
      }
      if (operate && deniedStatusViews.get(statusKey) === false) {
        // Operate is granted again since the denial: ask once more, never on a timer.
        deniedStatusViews.set(statusKey, "retrying");
      } else {
        deniedStatusViews.set(statusKey, operate);
        showStripStatus(revokedStatusViews.has(statusKey) ? STATUS_ACCESS_CHANGED : denial);
        offerLogsWithoutStatus();
        pollAgent();
        return;
      }
    }
    // Runtime status also checks AgentRevision read on the version, so a version the page could
    // not read would only be refused: an audited denial on each Logs visit, shown with a Request
    // ID. The strip says why in words and sends no status read; log text, which needs no
    // version read, still shows (finding D794).
    if ((await versionRead) === false) {
      if (!current() || superseded()) {
        return;
      }
      if (!statusDenied) {
        showStripStatus(RUNTIME_STATUS_VERSION_UNREADABLE);
        offerLogsWithoutStatus();
      } else if (!document.hidden) {
        // The poll still rereads the Agent, which needs no version read: with no poll, a stop
        // and redeploy made elsewhere left this version named as selected for service until a
        // reload (finding 3000).
        void showRunningVersion(true);
      }
      statusTimer = setTimeout(() => void loadStatus(), STATUS_POLL_MS);
      return;
    }
    if (!document.hidden) {
      try {
        const first = description === null;
        const answer = (await read(base)) as AgentRuntimeDescription;
        // A superseded first answer still opens the view, unless a refusal has taken its place.
        if (!current() || (superseded() && description !== null)) {
          return;
        }
        const selection = effectiveSelection();
        // Stacked Pod cards can move the log controls out of view during a rollout.
        // Anchor only a control the keyboard reader still has in view when the reply arrives.
        const focused = section.querySelector(".log-controls :focus-visible");
        const before = focused?.getBoundingClientRect();
        if (deniedStatusViews.get(statusKey) === "retrying" && !superseded()) {
          deniedStatusViews.delete(statusKey);
          onRuntimeAvailabilityChanged();
        }
        description = answer;
        statusDenied = false;
        renderStrip();
        renderPickers();
        const active = document.activeElement;
        if (
          before &&
          before.bottom > 0 &&
          before.top < window.innerHeight &&
          active &&
          (active === focused || (focused === podSelect && active === sourceSelect))
        ) {
          const moved = active.getBoundingClientRect().top - before.top;
          if (moved) {
            window.scrollBy({ top: moved, behavior: "instant" });
          }
        }
        void showRunningVersion(answer.pods.length === 0);
        if (first && !logsDenied) {
          firstLogRead = readLogs({ restart: true });
        } else if (!logsDenied && selection !== effectiveSelection()) {
          // A restart normally clears the old view. Do that now if it must wait for an
          // in-flight read (whose denial still wins), or there is no readable replacement.
          if (reading || !readableSelection()) {
            clearShownLines();
            logStatus.textContent = "";
          }
          showLogError(null);
          void readLogs({ restart: true });
        }
        if (superseded()) {
          // The newer load schedules the next poll.
          return;
        }
      } catch (cause) {
        const error = requestFailure(cause);
        if (error.status === 403 && current() && !superseded()) {
          // Withdraw the shortcut before waiting for the explanation of a first refusal.
          deniedStatusViews.set(statusKey, null);
          onRuntimeAvailabilityChanged();
        }
        // A first refusal names the missing grants; a refusal of shown status is a revocation,
        // which says so instead (below), so it waits for no answer.
        const denial =
          error.status === 403 && !description?.observedAt
            ? await statusDenial((await permissions())?.operate)
            : null;
        if (!current() || superseded()) {
          return;
        }
        if (error.status === 401) {
          context.onExpired();
          return;
        }
        // A status this view already showed was readable: its refusal is a revocation.
        if (error.status === 403 && description !== null && description.observedAt !== null) {
          revokedStatusViews.add(statusKey);
          onAccessChanged();
        }
        // The Pod cards stay after a failed refresh: say when they were observed, so they do
        // not read as current. A refusal is not a stale view; its revocation path clears them.
        const lastObserved = error.status === 403 ? null : description?.observedAt;
        const failure = denial ?? runtimeErrorText(error, "status");
        showStripStatus(
          error.status === 403 && revokedStatusViews.has(statusKey)
            ? STATUS_ACCESS_CHANGED
            : withRequestId(
                lastObserved
                  ? `Showing runtime status last observed ${displayDate(lastObserved)}. ${failure}`
                  : failure,
                error.requestId,
              ),
        );
        if (error.status === 403) {
          offerLogsWithoutStatus();
        } else {
          clearRunningVersion();
        }
        // Authorization and support failures do not change on their own.
        if (error.status === 403 || error.status === 404 || error.status === 501) {
          if (error.status === 403) {
            // An answer that allows operate may predate a revocation: once per view, compare
            // the refusal with a fresh one, so a later grant is not taken as unchanged.
            const fresh = !permissionsAsked;
            permissionsAsked = true;
            void permissions()
              .then((answer) =>
                answer?.operate === true && fresh ? permissions({ fresh }) : answer,
              )
              .then((answer) => {
                if (deniedStatusViews.get(statusKey) === null) {
                  deniedStatusViews.set(statusKey, answer?.operate === true);
                }
              });
            // A fresh refusal is remembered like one taken from the answer: the view rereads
            // the Agent alone and never asks for status on a timer (finding 3010).
            pollAgent();
          }
          return;
        }
      }
    }
    statusTimer = setTimeout(() => void loadStatus(), STATUS_POLL_MS);
  }

  function rowVisible(row: HTMLElement) {
    if (row.dataset.level === undefined) {
      return true;
    }
    // Rows hold escaped text, so a pasted line with an invisible character still matches.
    const text = visibleText(filterInput.value.trim()).toLowerCase();
    return (
      !hiddenLevels.has(row.dataset.level) &&
      (text === "" || row.dataset.search?.includes(text) === true)
    );
  }

  const filterMinHeight = "--log-filter-min-height";

  function hasActiveFilters() {
    return hiddenLevels.size > 0 || filterInput.value.trim() !== "";
  }

  function retainPaneHeight() {
    pane.style.setProperty(filterMinHeight, `${pane.getBoundingClientRect().height}px`);
  }

  // Client-side only: filters narrow the rows already loaded, never the server read.
  function applyFilters() {
    // Check before changing row visibility, while the scroll position still reflects where the reader was.
    const keepAtBottom =
      following && rows > 0 && pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 24;
    // Keep Filter in place when hiding rows shortens the document below it.
    if (rows > 0 && hasActiveFilters()) {
      retainPaneHeight();
    } else {
      pane.style.removeProperty(filterMinHeight);
    }
    for (const row of pane.children as HTMLCollectionOf<HTMLElement>) {
      row.hidden = !rowVisible(row);
    }
    updateFilterStatus();
    if (keepAtBottom) {
      pane.scrollTop = pane.scrollHeight;
    }
  }

  // The status is a live region: unchanged text is not written again, so a Follow poll that
  // appends lines with no filter active does not re-announce it.
  function updateFilterStatus() {
    const scope = "Filters search only the lines loaded in this view, not the whole container log.";
    let count = "";
    if (hasActiveFilters()) {
      // Gap and withheld notices have no level and are not counted.
      const lines = pane.querySelectorAll(":scope > [data-level]").length;
      const shown = pane.querySelectorAll(":scope > [data-level]:not([hidden])").length;
      count = `Showing ${shown} of ${lines} loaded lines. `;
    }
    if (filterStatus.textContent !== count + scope) {
      filterStatus.replaceChildren(count, element("span", {}, scope));
    }
  }

  function appendRecords(records: readonly HTMLElement[]) {
    // An empty Follow poll writes nothing: the filter status is a live region that would be
    // announced again, and rows the reader selected text in stay as they are.
    if (records.length === 0) {
      return;
    }
    const atBottom = pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 24;
    const keepTextStill = atBottom && following && rows > 0 && pane.matches(":active");
    // Following can grow a filtered pane until later lines evict visible rows.
    if (rows + records.length > MAX_ROWS && hasActiveFilters()) {
      retainPaneHeight();
    }
    for (const row of records) {
      row.hidden = !rowVisible(row);
      pane.append(row);
      rows += 1;
    }
    while (rows > MAX_ROWS && pane.firstChild) {
      pane.firstChild.remove();
      rows -= 1;
    }
    // New rows were filtered as they were added; the rows already shown keep their state.
    updateFilterStatus();
    if (keepTextStill) {
      // Catch up after release unless the reader scrolls away.
      deferredTailTop = pane.scrollTop;
    } else if (atBottom) {
      pane.scrollTop = pane.scrollHeight;
    }
  }

  // A fresh download can name a different Pod, or report that no Pod remains.
  // Only downloads without production metadata fall back to the loaded page.
  function downloadPodName(
    text: string,
    source: AgentRuntimeLogSource,
    pod: SourcePod | undefined,
  ) {
    if (pod) {
      return pod.name;
    }
    const header = text.slice(0, Math.max(0, text.indexOf("\n")));
    const served = header.startsWith("# ") ? / pod=(\S+)/.exec(header)?.[1] : undefined;
    const prefix = `# agent=${agent.id} revision=${revisionId} source=${source.id} `;
    if (
      source.kind === "container" &&
      header.startsWith(prefix) &&
      / observedAt=\S+ withheld=\d+$/.test(header)
    ) {
      return served ?? "no-pod";
    }
    return (
      served ??
      (statusDenied && lastStream?.source === source.id ? lastStream.pod : null) ??
      source.id
    );
  }

  // A download is its own audited read of the last 1000 lines through the session.
  async function download() {
    const source = selectedSource();
    const pod = selectedPod();
    if (
      downloadPending ||
      !current() ||
      logsDenied ||
      runtimeOnly() ||
      !source ||
      !readableSelection(source)
    ) {
      return;
    }
    const query = logQuery(source, pod);
    query.set("download", "true");
    const accessGeneration = downloadAccessGeneration;
    const readsAtDownload = paneReadsStarted;
    const canUpdateError = () => logError.hidden || errorPaneRead <= readsAtDownload;
    downloadPending = true;
    unavailable.set(downloadButton, true);
    describeDeniedControls();
    try {
      const text = await read(`${base}/logs?${query}`, { responseType: "text" });
      if (!current() || logsDenied || accessGeneration !== downloadAccessGeneration) {
        return;
      }
      if (typeof text !== "string") {
        // Never save a JSON envelope (or "[object Object]") as the log file.
        throw new Error("The log download did not return text.");
      }
      if (canUpdateError()) {
        showLogError(null);
      }
      logsAllowed = true;
      const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
      const link = element("a", {
        href: url,
        download: downloadFileName(
          agent.id,
          revisionId,
          source.id,
          downloadPodName(text, source, pod),
          query.get("previous") === "true",
        ),
        hidden: true,
      });
      section.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (cause) {
      const error = requestFailure(cause);
      if (!current()) {
        return;
      }
      if (error.status === 401) {
        context.onExpired();
        return;
      }
      if (
        accessGeneration === downloadAccessGeneration &&
        (error.status === 403 || canUpdateError())
      ) {
        showLogReadError(error, source, { manualRead: true });
      }
    } finally {
      downloadPending = false;
      unavailable.set(downloadButton, logsDenied || !readableSelection());
      describeDeniedControls();
    }
  }

  function setFollow(next: boolean) {
    deferredTailTop = undefined;
    following = next && !logsDenied && !previous.checked;
    showFollowPause(false);
    followButton.setAttribute("aria-pressed", String(following));
    followButton.textContent = following ? "Following" : "Follow";
    clearTimeout(followTimer);
    if (following) {
      scheduleFollow(FOLLOW_POLL_MS);
    }
  }

  function scheduleFollow(delay: number) {
    clearTimeout(followTimer);
    followTimer = setTimeout(() => {
      if (!current() || !following) {
        return;
      }
      if (
        deferredTailTop !== undefined &&
        !reading &&
        !document.hidden &&
        !pane.matches(":active")
      ) {
        // A reader who scrolled away during the drag keeps their place.
        if (pane.scrollTop === deferredTailTop) {
          pane.scrollTop = pane.scrollHeight;
        }
        deferredTailTop = undefined;
      }
      // Pause while hidden or while the reader scrolled up; resume on the next tick.
      const scrolledUp = pane.scrollTop + pane.clientHeight < pane.scrollHeight - 24;
      // The preference stays on while the reader looks at earlier lines.
      if (!document.hidden && !reading) {
        showFollowPause(scrolledUp);
      }
      if (document.hidden || scrolledUp) {
        scheduleFollow(FOLLOW_POLL_MS);
        return;
      }
      void readLogs({ restart: false });
    }, delay);
  }

  async function readLogs({ restart }: { restart: boolean }) {
    if (runtimeOnly()) {
      return;
    }
    const source = selectedSource();
    const pod = selectedPod();
    if (reading && restart) {
      restartPending = true;
      // Lines kept for a refresh still in flight must not stay under another selection's
      // picker while that read finishes: clear them now, as a restart for it would.
      if (
        shownSelection !== null &&
        (!source || logQuery(source, pod).toString() !== shownSelection)
      ) {
        clearShownLines();
        logStatus.textContent = "Reading output…";
      }
      return;
    }
    if (!current() || reading || logsDenied || !source || !readableSelection(source)) {
      if (source && !readableSelection(source)) {
        logStatus.textContent = NO_POD_STATUS;
        describeDeniedControls();
      }
      return;
    }
    showFollowPause(false);
    reading = true;
    const query = logQuery(source, pod);
    const selection = query.toString();
    // Refreshing the lines shown keeps them until the new page arrives, so a failed or
    // rate-limited refresh leaves them in place (finding 1715). A refusal still clears them in
    // showLogReadError, and another selection clears them here: they belong to the old one. So
    // do lines without a cursor (rejected, say): nothing could read on from them. A pending
    // tail scroll belongs to the retained rows until those rows are cleared or replaced.
    const keepShown = restart && cursor !== null && selection === shownSelection;
    // A refresh that ends without a page puts back the status line of the lines still shown.
    const restoreShownStatus = () => {
      if (keepShown && selection === shownSelection) {
        logStatus.textContent = shownStatus;
      }
    };
    if (restart) {
      if (!keepShown) {
        clearShownLines();
      }
      logStatus.textContent = "Reading output…";
      query.set("tailLines", String(TAIL_LINES));
    } else if (cursor) {
      query.set("cursor", cursor);
    }
    let retryAfter = FOLLOW_POLL_MS;
    let paneRead = 0;
    try {
      // A caller whose permission answer denies log text is not sent its read, which the API
      // refuses and audits on each Logs visit (finding D758): the view shows that refusal. Once
      // a read was allowed, a later refusal is the API's own, which says access changed. An
      // unknown answer still reads.
      if (!logsAllowed && (await permissions())?.readLogs === false) {
        if (current() && !logsDenied && !runtimeOnly()) {
          showLogError(LOG_TEXT_DENIED);
          disableLogText();
        }
        return;
      }
      paneRead = ++paneReadsStarted;
      const response: unknown = await read(`${base}/logs?${query}`);
      if (!current() || restartPending || logsDenied || runtimeOnly()) {
        restoreShownStatus();
        return;
      }
      const page = logPage(response);
      showLogError(null);
      logsAllowed = true;
      if (restart) {
        clearShownLines();
        shownSelection = selection;
      }
      cursor = page.cursor;
      appendRecords(page.rows);
      if (statusDenied) {
        // A page with no running Pod clears the last Pod, so nothing names it.
        lastStream = page.stream;
        renderPickers();
      }
      const hasLine = page.hasLine;
      // A Follow poll's first line replaces an empty tail's "No output" status.
      if (restart || hasLine) {
        const text =
          page.stream === null
            ? NO_POD_STATUS
            : !hasLine && page.withheld > 0
              ? `Only withheld output in the last ${TAIL_LINES} lines.`
              : !hasLine
                ? `No ${includeDebug.checked ? "" : "info-or-higher "}output in the last ${TAIL_LINES} lines.`
                : source.kind === "sandbox"
                  ? `Showing policy decisions and supervisor output of sandbox ${page.stream.sandbox ?? ""}.`
                  : `Showing ${previous.checked ? "the previous instance of " : ""}${page.stream.container} in ${page.stream.pod}.`;
        if (logStatus.textContent !== text) {
          logStatus.textContent = text;
        }
        shownStatus = text;
      }
    } catch (cause) {
      const error = requestFailure(cause);
      if (!current() || (restartPending && error.status !== 401 && error.status !== 403)) {
        restoreShownStatus();
        return;
      }
      if (error.status === 401) {
        context.onExpired();
        return;
      }
      if (error.code === "RUNTIME_LOGS_CURSOR_INVALID") {
        // A new audited view replaces a rejected cursor. It starts in `finally`, after
        // this read releases `reading`, so the new read keeps its own guard.
        cursor = null;
        restartPending = true;
        return;
      }
      if (restart) {
        logStatus.textContent = "";
        restoreShownStatus();
      }
      showLogReadError(error, source, { manualRead: !following, paneRead });
      if (error.status === 501) {
        setFollow(false);
      } else if (!logsDenied) {
        retryAfter = Math.max(FOLLOW_POLL_MS, (error.retryAfterSeconds ?? 10) * 1000);
      }
    } finally {
      reading = false;
      if (restartPending && current()) {
        // The page just read belongs to the previous selection; start the new view.
        restartPending = false;
        void readLogs({ restart: true });
      }
    }
    if (following && current()) {
      scheduleFollow(retryAfter);
    }
  }

  sourceSelect.addEventListener("change", () => {
    podSelect.value = "";
    renderPickers();
    if (!logsDenied) {
      showLogError(null);
    }
    void readLogs({ restart: true });
  });
  podSelect.addEventListener("change", () => {
    renderPickers();
    void readLogs({ restart: true });
  });
  // The level floor is part of every read; changing it starts a new view.
  includeDebug.addEventListener("change", () => void readLogs({ restart: true }));
  previous.addEventListener("change", () => {
    if (previous.checked) {
      setFollow(false);
    }
    renderPickers();
    void readLogs({ restart: true });
  });

  const logViewer = element(
    "div",
    { className: "log-viewer", hidden: runtimeOnly() },
    element(
      "div",
      { className: "log-viewer-header" },
      element("h3", {}, "Logs"),
      element(
        "p",
        { className: "log-safety" },
        "Only operational output and sandbox policy decisions. Credential-shaped text is masked; structured payloads, prompts and protocol traffic are withheld. Nothing here is stored.",
      ),
    ),
    element(
      "div",
      { className: "log-controls" },
      element(
        "div",
        { className: "log-toolbar" },
        element(
          "div",
          { className: "log-picker" },
          element("label", { for: "runtime-log-source" }, "Source"),
          sourceSelect,
        ),
        podPicker,
        element(
          "div",
          { className: "log-options" },
          element("label", { className: "log-option" }, previous, " Previous instance"),
          element("label", { className: "log-option" }, includeDebug, " Include debug"),
        ),
        element("div", { className: "log-actions" }, followButton, refreshButton, downloadButton),
      ),
      previousHint,
      element(
        "div",
        { className: "log-filters", role: "group", "aria-label": "Log filters" },
        element(
          "div",
          { className: "log-levels" },
          element("span", { className: "log-filter-label" }, "Levels"),
          ...levelChips,
        ),
        followHintRow,
        previousHint,
        element(
          "div",
          { className: "log-search" },
          element("label", { for: "runtime-log-filter" }, "Filter"),
          filterInput,
        ),
      ),
      filterStatus,
    ),
    sourceHint,
    logError,
    logStatus,
    pane,
    retention,
  );
  section.append(
    element("h3", {}, "Runtime"),
    stripLine,
    strip,
    deploymentFailureNotice,
    servingChangeNotice,
    runningVersionNotice,
    logViewer,
  );
  if (logsDenied) {
    showLogError(
      logRefusals.get(deniedKey) === "revoked"
        ? LOGS_ACCESS_CHANGED
        : runtimeErrorText({ status: 403 }, "logs"),
    );
  }
  // Back reuses this view only while what it shows is still readable: the check reads on from
  // where the view stopped, as its polls would, and a refusal rebuilds the page instead
  // (finding 1553). The resumed view takes those answers rather than asking again.
  const logsPath = `${base}/logs?`;
  const forgetCheck = context.onRevalidate?.(async () => {
    checked.clear();
    // A Logs view left for another tab is no longer part of the page.
    if (!context.view?.contains(section)) {
      forgetCheck?.();
      return;
    }
    const reads: string[] = [];
    if (description !== null && !statusDenied) {
      reads.push(base);
    }
    const source = selectedSource();
    if (cursor && !logsDenied && source && readableSelection(source)) {
      const query = logQuery(source, selectedPod());
      query.set("cursor", cursor);
      reads.push(`${logsPath}${query}`);
    }
    // Output that cannot be read on from (no cursor, no readable source, or denied since it
    // showed) is not shown again from the cache.
    if ((rows > 0 || outputRefused) && !reads.some((path) => path.startsWith(logsPath))) {
      throw new Error("The shown output cannot be checked.");
    }
    const answers = await Promise.all(
      reads.map((path) =>
        context.request(path, { revalidate: false }).catch((error: unknown) => {
          // Each refusal is audited: the rebuilt view takes it as known instead of asking again.
          // This view read both before, so a refusal now is a revocation (finding 2550).
          if (requestFailure(error).status === 403) {
            if (path === base) {
              // Not yet compared with a permission answer: the rebuilt view takes its answer.
              deniedStatusViews.set(statusKey, null);
              revokedStatusViews.add(statusKey);
            } else {
              deniedLogViews.add(deniedKey);
              logRefusals.set(deniedKey, "revoked");
            }
          }
          throw error;
        }),
      ),
    );
    reads.forEach((path, index) => checked.set(path, answers[index]));
  });
  // Timers that fired while Back's cache held this view stopped; pick both polls up again.
  // The page Back's check read is shown, followed or not: it is an audited view (finding 1564).
  context.onResume?.(() => {
    if (current()) {
      pane.scrollTop = paneAtBottom ? pane.scrollHeight : paneScrollTop;
      void loadStatus();
      if ([...checked.keys()].some((path) => path.startsWith(logsPath))) {
        void readLogs({ restart: false });
      } else if (following) {
        scheduleFollow(0);
      }
    }
    checked.clear();
  });
  applyFilters();
  void loadStatus()
    .then(() => firstLogRead)
    .catch(() => {})
    .finally(showFirstView);
  function applyLogVisibility() {
    const hidden = runtimeOnly();
    if (hidden === logViewer.hidden) {
      return;
    }
    setHidden(logViewer, hidden);
    if (hidden) {
      // A response admitted under the old grant must not create a download after revocation.
      downloadAccessGeneration += 1;
      setFollow(false);
      clearShownLines();
    } else {
      void readLogs({ restart: true });
    }
  }
  return {
    section,
    firstView,
    showDeploymentFailure,
    showServingChange,
    clearRunningVersion,
    applyLogVisibility,
  };
}
