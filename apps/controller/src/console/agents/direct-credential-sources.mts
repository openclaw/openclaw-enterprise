import type { AgentCredentialSourceBinding } from "@openclaw-enterprise/contracts";
import { namedDenial, requestFailure, responseFields } from "../api-client.mjs";
import {
  readCredentialSourceMetadata,
  type CredentialSourceSummary,
} from "../credential-source-metadata.mjs";
import { button, element, requestIdLine, setStatusTone, setUnavailable } from "../dom.mjs";
import { normalizeOpenClawConfigEnvironmentKey } from "../openclaw-host-env-policy.mjs";
import {
  DIRECT_CREDENTIAL_ENVIRONMENT_MAX_LENGTH,
  DIRECT_CREDENTIAL_ENVIRONMENT_PATTERN,
  isAllowedDirectCredentialEnvironment,
} from "../secret-bindings.mjs";
import type { AgentAccessContext } from "./credential-access.mjs";
import { describeFailure, namespacePath } from "./list.mjs";

const MAX_AGENT_CREDENTIAL_SOURCES = 64;
const CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT =
  "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT";

export interface DirectCredentialSourceEntry {
  readonly sourceId: string;
  readonly environment: string;
}

export interface DirectCredentialSourceRowDraft {
  readonly sourceId: string;
  readonly environment: string;
}

export interface CredentialWithdrawalRecord {
  readonly revisionId: string;
  readonly credentialSourceId: string;
  readonly state: "pending" | "revoked";
  readonly requestedAt: string;
  readonly completedAt?: string;
  readonly reason?: string;
  readonly withdrawalInProgress: boolean;
}

type CredentialSourceLike = {
  readonly sourceId: string;
  readonly environment?: string;
};

export function isDirectCredentialSourceBinding(
  entry: CredentialSourceLike,
): entry is DirectCredentialSourceEntry {
  return typeof entry.environment === "string";
}

export function directCredentialSourceBindings(
  sources: readonly CredentialSourceLike[] | undefined,
): DirectCredentialSourceEntry[] {
  return (sources ?? [])
    .filter(isDirectCredentialSourceBinding)
    .map(({ sourceId, environment }) => ({ sourceId, environment }));
}

export function nonDirectCredentialSourceBindings(
  sources: readonly AgentCredentialSourceBinding[] | undefined,
): AgentCredentialSourceBinding[] {
  return (sources ?? [])
    .filter((entry) => entry.environment === undefined)
    .map(({ sourceId }) => ({ sourceId }));
}

/** Preserve model and repository bindings untouched while replacing direct API bindings. */
export function mergeCredentialSourceBindings(
  existing: readonly AgentCredentialSourceBinding[] | undefined,
  direct: readonly DirectCredentialSourceEntry[],
): AgentCredentialSourceBinding[] {
  return [
    ...nonDirectCredentialSourceBindings(existing),
    ...direct.map(({ sourceId, environment }) => ({ sourceId, environment })),
  ];
}

/** The server marks each listed Source whose Template a direct binding accepts. */
export function isEligibleDirectTemplateSource(source: CredentialSourceSummary): boolean {
  return source.state === "ready" && source.directCapable === true;
}

export function formatDirectSourceLabel(source: CredentialSourceSummary): string {
  if (source.type === "oauth2-refresh-token") {
    return `${source.name} · OAuth · ${source.oauthIssuer ?? source.connectionTemplateId}`;
  }
  if (source.type === "oauth2-jwt-bearer") {
    return `${source.name} · JWT Bearer · ${source.connectionTemplateId}`;
  }
  if (source.type === "gcp-workload-identity") {
    return `${source.name} · Google workload identity · ${source.serviceAccountEmail ?? source.connectionTemplateId}`;
  }
  if (source.type === "static") {
    return `${source.name} · Static Template · ${source.connectionTemplateId}`;
  }
  return source.name;
}

export function validateDirectCredentialEnvironment(raw: string): string | undefined {
  const value = raw.trim();
  if (!value) {
    return "Enter an environment variable name.";
  }
  if (value.length > DIRECT_CREDENTIAL_ENVIRONMENT_MAX_LENGTH) {
    return `Environment variable names must be at most ${DIRECT_CREDENTIAL_ENVIRONMENT_MAX_LENGTH} characters.`;
  }
  if (!DIRECT_CREDENTIAL_ENVIRONMENT_PATTERN.test(value)) {
    return "Use uppercase letters, digits, and underscores, starting with an uppercase letter (for example, REPORTS_TOKEN).";
  }
  if (!isAllowedDirectCredentialEnvironment(value)) {
    return `Environment variable “${value}” is reserved and cannot be used for direct API credentials.`;
  }
  return undefined;
}

function readWithdrawalRecord(value: unknown): CredentialWithdrawalRecord | null {
  const data = responseFields(value);
  if (
    typeof data.revisionId !== "string" ||
    !data.revisionId ||
    typeof data.credentialSourceId !== "string" ||
    !data.credentialSourceId ||
    (data.state !== "pending" && data.state !== "revoked") ||
    typeof data.requestedAt !== "string" ||
    typeof data.withdrawalInProgress !== "boolean"
  ) {
    return null;
  }
  return {
    revisionId: data.revisionId,
    credentialSourceId: data.credentialSourceId,
    state: data.state,
    requestedAt: data.requestedAt,
    ...(typeof data.completedAt === "string" ? { completedAt: data.completedAt } : {}),
    ...(typeof data.reason === "string" ? { reason: data.reason } : {}),
    withdrawalInProgress: data.withdrawalInProgress,
  };
}

function parseSourceList(result: unknown, namespaceId: string): CredentialSourceSummary[] {
  if (!Array.isArray(result)) {
    throw new Error("The API did not return a Credential Source list.");
  }
  return result.flatMap((value) => {
    const source = readCredentialSourceMetadata(value, namespaceId);
    return source ? [source] : [];
  });
}

function describeSourceListFailure(cause: unknown): string {
  return (
    namedDenial(cause) ??
    describeFailure(cause, {
      need: {
        task: "listing Credential Sources",
        grant: "Namespace read and Credential Source read",
      },
    })
  );
}

export function renderDirectCredentialSourcesSummary(
  sources: readonly CredentialSourceLike[] | undefined,
): string | HTMLElement {
  const direct = directCredentialSourceBindings(sources);
  if (direct.length === 0) {
    return "None";
  }
  const container = element("span", { className: "direct-credentials-summary" });
  direct.forEach((entry, index) => {
    if (index > 0) {
      container.append(", ");
    }
    container.append(element("code", {}, entry.environment), ` · ${entry.sourceId}`);
  });
  return container;
}

interface EditorRow {
  readonly element: HTMLElement;
  readonly sourceSelect: HTMLSelectElement;
  readonly envInput: HTMLInputElement;
  readonly removeButton: HTMLButtonElement;
  readonly errorLine: HTMLElement;
  touched: boolean;
}

export function createDirectCredentialSourcesEditor(
  context: Pick<AgentAccessContext, "request" | "isCurrent" | "onExpired" | "namespaceId">,
  options: {
    initial?: readonly DirectCredentialSourceRowDraft[];
    reservedSourceIds?: () => ReadonlySet<string>;
    heading?: string;
    cardClass?: string;
    onChange?: () => void;
  } = {},
) {
  let sources: CredentialSourceSummary[] = [];
  let loaded = false;
  let loading = false;
  let attempted = false;
  let disabled = false;
  let disabledReason: HTMLElement | null = null;
  let nextRowId = 0;
  const rows: EditorRow[] = [];

  const list = element("div", { className: "direct-credential-rows" });
  const emptyHint = element(
    "p",
    { className: "hint direct-credential-empty" },
    "No direct API credentials attached.",
  );
  const listStatus = element("p", { className: "hint", role: "status", hidden: true });
  const sectionError = element("p", { className: "field-error", role: "alert", hidden: true });
  const refresh = button("Refresh Source list", () => void loadSources(true), {
    tone: "ghost",
    size: "sm",
  });
  refresh.hidden = true;

  const add = button(
    "Add API credential",
    () => {
      if (disabled || rows.length >= MAX_AGENT_CREDENTIAL_SOURCES) {
        return;
      }
      const created = appendRow();
      updateLayout();
      void loadSources(false);
      created.sourceSelect.focus();
      options.onChange?.();
    },
    { size: "sm" },
  );

  const section = element(
    "section",
    { className: options.cardClass ?? "card direct-credentials-section" },
    element("h2", {}, options.heading ?? "Direct API credentials"),
    element(
      "p",
      { className: "hint" },
      "Attach ready template-associated Credential Sources and choose an environment variable name for each. The Agent sees a placeholder in this variable; the real credential is added outside the Sandbox, on approved requests only.",
    ),
    emptyHint,
    list,
    sectionError,
    element("div", { className: "form-actions" }, add, refresh),
    listStatus,
  );

  function eligibleSources() {
    return sources.filter(isEligibleDirectTemplateSource);
  }

  function populateSelect(select: HTMLSelectElement, currentValue: string) {
    const eligible = eligibleSources();
    const choices: HTMLOptionElement[] = [
      element("option", { value: "" }, "Choose a Credential Source"),
      ...eligible.map((source) =>
        element("option", { value: source.id }, formatDirectSourceLabel(source)),
      ),
    ];
    if (currentValue && !eligible.some((source) => source.id === currentValue)) {
      const known = sources.find((source) => source.id === currentValue);
      const label = known
        ? `${known.name} · ${known.id}${known.state !== "ready" ? ` (${known.state})` : ""}`
        : `Current Credential Source · ${currentValue}`;
      choices.push(element("option", { value: currentValue }, label));
    }
    select.replaceChildren(...choices);
    select.value = currentValue;
  }

  function applyDisabledState() {
    setUnavailable(
      add,
      disabled || rows.length >= MAX_AGENT_CREDENTIAL_SOURCES,
      disabled ? disabledReason : null,
    );
    refresh.disabled = disabled || loading;
    for (const row of rows) {
      setUnavailable(row.sourceSelect, disabled, disabled ? disabledReason : null);
      setUnavailable(row.envInput, disabled, disabled ? disabledReason : null);
      setUnavailable(row.removeButton, disabled, disabled ? disabledReason : null);
    }
  }

  function updateLayout() {
    emptyHint.hidden = rows.length > 0;
    applyDisabledState();
  }

  function showRowError(row: EditorRow, message: string | undefined, target?: "source" | "env") {
    if (!message) {
      row.errorLine.textContent = "";
      row.errorLine.hidden = true;
      row.sourceSelect.removeAttribute("aria-invalid");
      row.envInput.removeAttribute("aria-invalid");
      row.sourceSelect.removeAttribute("aria-describedby");
      row.envInput.removeAttribute("aria-describedby");
      return;
    }
    row.errorLine.textContent = message;
    row.errorLine.hidden = false;
    if (target === "source") {
      row.sourceSelect.setAttribute("aria-invalid", "true");
      row.sourceSelect.setAttribute("aria-describedby", row.errorLine.id);
      row.envInput.removeAttribute("aria-invalid");
      row.envInput.removeAttribute("aria-describedby");
    } else {
      row.envInput.setAttribute("aria-invalid", "true");
      row.envInput.setAttribute("aria-describedby", row.errorLine.id);
      row.sourceSelect.removeAttribute("aria-invalid");
      row.sourceSelect.removeAttribute("aria-describedby");
    }
  }

  function validateRows(forceAll: boolean): { valid: boolean; firstInvalid?: HTMLElement } {
    sectionError.textContent = "";
    sectionError.hidden = true;
    const reserved = options.reservedSourceIds?.() ?? new Set<string>();
    const totalCount = reserved.size + rows.length;
    if (totalCount > MAX_AGENT_CREDENTIAL_SOURCES) {
      sectionError.textContent = `An Agent can bind at most ${MAX_AGENT_CREDENTIAL_SOURCES} Credential Sources.`;
      sectionError.hidden = false;
    }
    const seenSources = new Set<string>(reserved);
    const seenEnvs = new Set<string>();
    let firstInvalid: HTMLElement | undefined;
    let valid = totalCount <= MAX_AGENT_CREDENTIAL_SOURCES;

    for (const row of rows) {
      const sourceId = row.sourceSelect.value.trim();
      const env = row.envInput.value.trim();
      let error: string | undefined;
      let target: "source" | "env" = "env";

      if (!sourceId) {
        error = "Choose a Credential Source.";
        target = "source";
      } else if (seenSources.has(sourceId)) {
        error = "Each Credential Source can only be attached once.";
        target = "source";
      } else {
        seenSources.add(sourceId);
        const envProblem = validateDirectCredentialEnvironment(env);
        if (envProblem) {
          error = envProblem;
          target = "env";
        } else {
          const expanded = [env, ...normalizeOpenClawConfigEnvironmentKey(env)];
          if (expanded.some((name) => seenEnvs.has(name))) {
            error = `Environment variable “${env}” is already used by another direct API credential.`;
            target = "env";
          } else {
            for (const name of expanded) {
              seenEnvs.add(name);
            }
          }
        }
      }

      if (error) {
        valid = false;
        if (forceAll || row.touched) {
          showRowError(row, error, target);
        } else {
          showRowError(row, undefined);
        }
        firstInvalid ??= target === "source" ? row.sourceSelect : row.envInput;
      } else {
        showRowError(row, undefined);
      }
    }

    return { valid, ...(firstInvalid ? { firstInvalid } : {}) };
  }

  function appendRow(initial?: DirectCredentialSourceRowDraft): EditorRow {
    const idSuffix = `${++nextRowId}`;
    const sourceIdAttr = `direct-credential-source-${idSuffix}`;
    const envIdAttr = `direct-credential-env-${idSuffix}`;
    const errorIdAttr = `direct-credential-error-${idSuffix}`;

    const sourceSelect = element("select", { id: sourceIdAttr });
    populateSelect(sourceSelect, initial?.sourceId ?? "");

    const envInput = element("input", {
      id: envIdAttr,
      type: "text",
      className: "code-input",
      placeholder: "REPORTS_TOKEN",
      spellcheck: false,
      autocomplete: "off",
      maxLength: DIRECT_CREDENTIAL_ENVIRONMENT_MAX_LENGTH,
      value: initial?.environment ?? "",
    });

    const errorLine = element("p", {
      id: errorIdAttr,
      className: "field-error",
      role: "alert",
      hidden: true,
    });

    const row: EditorRow = {
      element: element("div", { className: "direct-credential-row" }),
      sourceSelect,
      envInput,
      removeButton: button(
        "Remove",
        () => {
          if (disabled) {
            return;
          }
          const index = rows.indexOf(row);
          if (index === -1) {
            return;
          }
          rows.splice(index, 1);
          row.element.remove();
          updateLayout();
          validateRows(false);
          const focusTarget = rows[index]?.sourceSelect ?? rows[index - 1]?.sourceSelect ?? add;
          focusTarget.focus();
          options.onChange?.();
        },
        { size: "sm", "aria-label": "Remove direct API credential" },
      ),
      errorLine,
      touched: false,
    };

    const onRowEdit = () => {
      row.touched = true;
      validateRows(false);
      options.onChange?.();
    };
    sourceSelect.addEventListener("change", onRowEdit);
    envInput.addEventListener("input", onRowEdit);
    envInput.addEventListener("change", onRowEdit);

    row.element.append(
      element(
        "div",
        { className: "form-field" },
        element("label", { for: sourceIdAttr }, "Credential Source"),
        sourceSelect,
      ),
      element(
        "div",
        { className: "form-field" },
        element("label", { for: envIdAttr }, "Environment variable"),
        envInput,
      ),
      element("div", { className: "direct-credential-row-action" }, row.removeButton),
      errorLine,
    );

    rows.push(row);
    list.append(row.element);
    return row;
  }

  function showListStatus() {
    const eligible = eligibleSources();
    listStatus.hidden = false;
    setStatusTone(listStatus, null);
    listStatus.textContent = eligible.length
      ? "Listing confirms read access. Saving the Agent checks Credential Source operate permission."
      : sources.some(
            (source) => source.state === "ready" && source.connectionTemplateId !== undefined,
          )
        ? "None of the ready template-associated Credential Sources readable in this Namespace can be attached directly."
        : "No ready template-associated Credential Sources are readable in this Namespace. Create one in Credentials first.";
  }

  async function loadSources(force = false) {
    if (loading || (!force && (loaded || attempted))) {
      return;
    }
    attempted = true;
    loading = true;
    refresh.hidden = false;
    refresh.disabled = true;
    refresh.textContent = force ? "Refreshing Source list…" : "Loading Source list…";
    listStatus.hidden = false;
    setStatusTone(listStatus, null);
    listStatus.textContent = "Loading readable Credential Sources…";
    try {
      const result = await context.request(
        `${namespacePath(context.namespaceId)}/credential-sources`,
      );
      if (!context.isCurrent()) {
        return;
      }
      sources = parseSourceList(result, context.namespaceId);
      loaded = true;
      for (const row of rows) {
        populateSelect(row.sourceSelect, row.sourceSelect.value);
      }
      showListStatus();
      refresh.textContent = "Refresh Source list";
    } catch (cause) {
      if (!context.isCurrent()) {
        return;
      }
      if (requestFailure(cause).status === 401) {
        context.onExpired();
        return;
      }
      setStatusTone(listStatus, "danger");
      listStatus.textContent = describeSourceListFailure(cause);
      refresh.textContent = "Retry Source list";
    } finally {
      loading = false;
      if (context.isCurrent()) {
        applyDisabledState();
      }
    }
  }

  for (const initialRow of options.initial ?? []) {
    appendRow(initialRow);
  }
  updateLayout();
  if ((options.initial?.length ?? 0) > 0) {
    void loadSources(false);
  }

  return {
    section,
    hasRows: () => rows.length > 0,
    capture: (): DirectCredentialSourceRowDraft[] =>
      rows.map((row) => ({
        sourceId: row.sourceSelect.value.trim(),
        environment: row.envInput.value.trim(),
      })),
    entries: (): DirectCredentialSourceEntry[] =>
      rows
        .map((row) => ({
          sourceId: row.sourceSelect.value.trim(),
          environment: row.envInput.value.trim(),
        }))
        .filter((entry) => entry.sourceId.length > 0 && entry.environment.length > 0),
    /** The name the rows show for a Source, when the Source list has it. */
    sourceName: (sourceId: string): string | undefined =>
      sources.find((source) => source.id === sourceId)?.name,
    validate: () => {
      for (const row of rows) {
        row.touched = true;
      }
      const result = validateRows(true);
      if (!result.valid) {
        result.firstInvalid?.focus();
      }
      return result.valid;
    },
    setDisabled(value: boolean, reason: HTMLElement | null = null) {
      disabled = value;
      disabledReason = reason;
      applyDisabledState();
    },
    reloadSources: () => loadSources(true),
  };
}

type CheckingWithdrawal = { kind: "loading" };
type HistoricalRevision = { kind: "historical" };
type ActiveBinding = { kind: "active" };
type InactiveRevision = { kind: "inactive" };
type RecordedWithdrawal = { kind: "recorded"; record: CredentialWithdrawalRecord };
type WithdrawalCheckFailed = { kind: "error"; message: string };

type RowWithdrawalState =
  | CheckingWithdrawal
  | HistoricalRevision
  | ActiveBinding
  | InactiveRevision
  | RecordedWithdrawal
  | WithdrawalCheckFailed;

type WithdrawalTone = "neutral" | "info" | "warning" | "danger";

function withdrawalStatusPresentation(state: RowWithdrawalState): {
  label: string;
  tone: WithdrawalTone;
  detail: string;
} {
  if (state.kind === "loading") {
    return { label: "Checking…", tone: "neutral", detail: "" };
  }
  if (state.kind === "historical") {
    return {
      label: "Snapshot",
      tone: "neutral",
      detail:
        "Not the active revision. Live withdrawal status applies only to the active deployment.",
    };
  }
  if (state.kind === "active") {
    return { label: "Active", tone: "info", detail: "Available to this deployed Agent revision." };
  }
  if (state.kind === "inactive") {
    return {
      label: "Not deployed",
      tone: "neutral",
      detail: "This revision is no longer the Agent’s active deployment.",
    };
  }
  if (state.kind === "error") {
    return { label: "Unavailable", tone: "warning", detail: state.message };
  }
  const { record } = state;
  if (record.state === "revoked") {
    return {
      label: "Revoked",
      tone: "neutral",
      detail: "Withdrawal confirmed. This Agent revision can no longer use this Credential Source.",
    };
  }
  if (record.reason === CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT) {
    return {
      label: "Pending · Stop required",
      tone: "warning",
      detail:
        "Pending: this runtime cannot withdraw staged credentials in place. Stop the Agent to complete credential withdrawal.",
    };
  }
  if (record.withdrawalInProgress) {
    return {
      label: "Pending",
      tone: "warning",
      detail: "Withdrawal requested and awaiting confirmation from the Credential Gateway.",
    };
  }
  return {
    label: "Pending",
    tone: "warning",
    detail:
      "Withdrawal pending with no active attempt. Select Retry withdrawal to request another attempt.",
  };
}

export function createDirectCredentialWithdrawalPanel(
  context: Pick<AgentAccessContext, "request" | "isCurrent" | "onExpired" | "namespaceId">,
  options: {
    agentId: string;
    revisionId: string;
    sources: readonly DirectCredentialSourceEntry[];
    canWithdraw: boolean;
    isActiveRevision: boolean;
    heading?: string;
    intro?: string;
  },
) {
  const { agentId, revisionId, sources: attached, canWithdraw, isActiveRevision } = options;
  const feedback = element("p", { className: "hint", role: "status", hidden: true });
  const body = element("tbody");
  const sourceLabels = new Map<string, HTMLElement>();
  const rowStates = new Map<string, RowWithdrawalState>();
  const rowRenderers = new Map<string, () => void>();

  const announce = (text: string, tone: "danger" | "warning" | null = null) => {
    feedback.hidden = !text;
    setStatusTone(feedback, tone);
    feedback.textContent = text;
  };

  function withdrawalPath(sourceId: string, action: "withdrawal" | "withdraw") {
    return `${namespacePath(context.namespaceId)}/agents/${encodeURIComponent(agentId)}/credential-sources/${encodeURIComponent(sourceId)}/${action}`;
  }

  // The API answers 404 both when this Source is not withdrawn and when the Agent no longer
  // serves this revision (stopped or redeployed). Only a fresh Agent read tells them apart.
  async function stateAfterNotFound(): Promise<RowWithdrawalState | null> {
    try {
      const agent = responseFields(
        await context.request(
          `${namespacePath(context.namespaceId)}/agents/${encodeURIComponent(agentId)}`,
        ),
      );
      return agent.activeRevisionId === revisionId ? { kind: "active" } : { kind: "inactive" };
    } catch (cause) {
      if (!context.isCurrent()) {
        return null;
      }
      if (requestFailure(cause).status === 401) {
        context.onExpired();
        return null;
      }
      return {
        kind: "error",
        message: "Could not confirm that this revision is still the Agent’s active deployment.",
      };
    }
  }

  async function readStatus(sourceId: string) {
    rowStates.set(sourceId, { kind: "loading" });
    rowRenderers.get(sourceId)?.();
    try {
      const response = await context.request(withdrawalPath(sourceId, "withdrawal"), {
        expectedStatus: 200,
      });
      if (!context.isCurrent()) {
        return;
      }
      const record = readWithdrawalRecord(response);
      if (!record) {
        rowStates.set(sourceId, {
          kind: "error",
          message: "The API did not return a readable withdrawal status.",
        });
      } else {
        rowStates.set(sourceId, { kind: "recorded", record });
      }
    } catch (cause) {
      if (!context.isCurrent()) {
        return;
      }
      const failure = requestFailure(cause);
      if (failure.status === 401) {
        context.onExpired();
        return;
      }
      if (failure.status === 404) {
        const next = await stateAfterNotFound();
        if (!next || !context.isCurrent()) {
          return;
        }
        rowStates.set(sourceId, next);
      } else {
        rowStates.set(sourceId, {
          kind: "error",
          message:
            namedDenial(cause) ??
            failure.serverMessage ??
            "Could not load credential withdrawal status.",
        });
      }
    }
    rowRenderers.get(sourceId)?.();
  }

  function openWithdrawConfirmation(entry: DirectCredentialSourceEntry, opener: HTMLButtonElement) {
    const labelText = sourceLabels.get(entry.sourceId)?.textContent?.trim() || entry.sourceId;
    const dialog = element("dialog", {
      className: "dialog dialog--framed",
      "aria-label": "Withdraw direct API credential",
    });
    const dialogFeedback = element("div", { role: "alert" });
    const close = button("Cancel", () => dialog.close());
    const confirm = button("Withdraw credential", () => void executeWithdraw(), {
      tone: "danger",
    });
    let pending = false;

    dialog.append(
      element(
        "header",
        { className: "dialog-header" },
        element("h2", {}, "Withdraw direct API credential"),
      ),
      element(
        "div",
        { className: "dialog-body" },
        element(
          "p",
          {},
          "Withdraw ",
          element("strong", {}, labelText),
          " (",
          element("code", {}, entry.environment),
          ") from this Agent?",
        ),
        element(
          "p",
          { className: "hint" },
          "The Credential Gateway will stop releasing tokens for this Credential Source to running revisions. On runtimes with staged credentials, you may also need to stop the Agent to complete withdrawal.",
        ),
        dialogFeedback,
      ),
      element("div", { className: "dialog-actions" }, close, confirm),
    );
    opener.after(dialog);
    dialog.addEventListener("cancel", (event) => {
      if (pending) {
        event.preventDefault();
      }
    });
    dialog.addEventListener(
      "close",
      () => {
        dialog.remove();
        if (context.isCurrent() && document.activeElement === document.body) {
          opener.focus();
        }
      },
      { once: true },
    );
    dialog.showModal();
    close.focus();

    async function executeWithdraw() {
      if (pending || !dialog.open || !context.isCurrent()) {
        return;
      }
      pending = true;
      close.disabled = true;
      confirm.disabled = true;
      confirm.textContent = "Withdrawing…";
      dialogFeedback.replaceChildren();
      try {
        const response = await context.request(withdrawalPath(entry.sourceId, "withdraw"), {
          method: "POST",
          expectedStatus: 202,
        });
        if (!context.isCurrent()) {
          return;
        }
        const record = readWithdrawalRecord(response);
        if (record) {
          rowStates.set(entry.sourceId, { kind: "recorded", record });
          rowRenderers.get(entry.sourceId)?.();
        }
        dialog.close();
        await readStatus(entry.sourceId);
        if (!context.isCurrent()) {
          return;
        }
        const latest = rowStates.get(entry.sourceId);
        if (latest?.kind === "recorded") {
          const presented = withdrawalStatusPresentation(latest);
          announce(
            `${entry.environment}: ${presented.detail}`,
            latest.record.state === "pending" ? "warning" : null,
          );
        } else {
          announce(`Withdrawal requested for ${entry.environment}.`);
        }
      } catch (cause) {
        if (!context.isCurrent()) {
          return;
        }
        const failure = requestFailure(cause);
        if (failure.status === 401) {
          dialog.close();
          context.onExpired();
          return;
        }
        const reason =
          namedDenial(cause) ??
          failure.serverMessage ??
          "Could not withdraw this Credential Source.";
        dialogFeedback.append(element("p", {}, reason));
        if (failure.requestId) {
          dialogFeedback.append(requestIdLine(failure.requestId));
        }
        confirm.disabled = false;
        confirm.textContent = "Withdraw credential";
        close.disabled = false;
        close.focus();
      } finally {
        pending = false;
      }
    }
  }

  for (const entry of attached) {
    const labelNode = element(
      "div",
      { className: "direct-credential-source-name" },
      entry.sourceId,
    );
    const idLine = element("div", { className: "resource-id muted" }, entry.sourceId);
    idLine.hidden = true;
    sourceLabels.set(entry.sourceId, labelNode);

    const statusBadge = element("span", { className: "badge" }, "Checking…");
    const statusDetail = element("p", { className: "hint direct-credential-status-detail" });
    const actionsCell = element("div", { className: "resource-row-actions" });

    const withdrawBtn = button("Withdraw", () => openWithdrawConfirmation(entry, withdrawBtn), {
      size: "sm",
      tone: "danger",
      "aria-label": `Withdraw ${entry.environment}`,
    });
    const refreshBtn = button("Refresh status", () => void readStatus(entry.sourceId), {
      size: "sm",
      tone: "ghost",
      "aria-label": `Refresh withdrawal status for ${entry.environment}`,
    });

    const renderRow = () => {
      const state =
        rowStates.get(entry.sourceId) ??
        (isActiveRevision ? { kind: "loading" } : { kind: "historical" });
      const presented = withdrawalStatusPresentation(state);
      statusBadge.textContent = presented.label;
      if (presented.tone === "neutral") {
        statusBadge.removeAttribute("data-tone");
      } else {
        statusBadge.setAttribute("data-tone", presented.tone);
      }
      statusDetail.textContent = presented.detail;
      statusDetail.hidden = !presented.detail;

      const isRevoked = state.kind === "recorded" && state.record.state === "revoked";
      const isPending = state.kind === "recorded" && state.record.state === "pending";
      withdrawBtn.textContent = isPending ? "Retry withdrawal" : "Withdraw";
      withdrawBtn.hidden =
        !isActiveRevision || !canWithdraw || isRevoked || state.kind === "inactive";
      withdrawBtn.disabled = state.kind === "loading";
      refreshBtn.hidden = !isActiveRevision || (!isPending && state.kind !== "error");
      refreshBtn.disabled = state.kind === "loading";
    };

    actionsCell.append(withdrawBtn, refreshBtn);
    rowRenderers.set(entry.sourceId, renderRow);
    rowStates.set(entry.sourceId, isActiveRevision ? { kind: "loading" } : { kind: "historical" });
    renderRow();

    body.append(
      element(
        "tr",
        {},
        element("th", { scope: "row" }, labelNode, idLine),
        element(
          "td",
          { "data-label": "Environment variable" },
          element("code", {}, entry.environment),
        ),
        element("td", { "data-label": "Status" }, statusBadge, statusDetail),
        ...(isActiveRevision ? [element("td", { "data-label": "Actions" }, actionsCell)] : []),
      ),
    );
  }

  const table = element(
    "table",
    {
      className: "oauth-catalog-table direct-credentials-table",
      "aria-label": options.heading ?? "Direct API credentials",
    },
    element(
      "thead",
      {},
      element(
        "tr",
        {},
        element("th", { scope: "col" }, "Credential Source"),
        element("th", { scope: "col" }, "Environment variable"),
        element("th", { scope: "col" }, "Status"),
        ...(isActiveRevision ? [element("th", { scope: "col" }, "Actions")] : []),
      ),
    ),
    body,
  );

  const section = element(
    "section",
    { className: "agent-card direct-credentials-status" },
    element("h2", {}, options.heading ?? "Direct API credentials"),
    ...(options.intro ? [element("p", { className: "hint" }, options.intro)] : []),
    table,
    feedback,
  );

  // Best-effort resolve human-readable Source labels without failing if the caller lacks Source list read.
  void context
    .request(`${namespacePath(context.namespaceId)}/credential-sources`)
    .then((result) => {
      if (!context.isCurrent()) {
        return;
      }
      const catalog = parseSourceList(result, context.namespaceId);
      const byId = new Map(catalog.map((source) => [source.id, source]));
      for (const entry of attached) {
        const source = byId.get(entry.sourceId);
        const node = sourceLabels.get(entry.sourceId);
        if (source && node) {
          node.textContent = formatDirectSourceLabel(source);
          const idNode = node.nextElementSibling;
          if (idNode instanceof HTMLElement) {
            idNode.hidden = false;
          }
        }
      }
    })
    .catch(() => {
      // Keep raw sourceId labels when Source metadata cannot be listed.
    });

  if (isActiveRevision) {
    for (const entry of attached) {
      void readStatus(entry.sourceId);
    }
  }

  return section;
}
