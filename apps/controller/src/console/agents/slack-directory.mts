import type {
  ChannelDirectoryLookupInput,
  ChannelDirectoryResult,
} from "@openclaw-enterprise/contracts";
import { type RequestOptions, requestFailure } from "../api-client.mjs";
import { button, element, patchChildren, statusBlock } from "../dom.mjs";
import { createRequestTurns, type RequestInTurn } from "../request-turns.mjs";
import { notIncluded } from "./access-reasons.mjs";
import { namedRefusal, namespacePath } from "./list.mjs";

const USER_ID = /^[UW][A-Z0-9]{1,31}$/;
const CHANNEL_ID = /^[CG][A-Z0-9]{1,31}$/;
const PAGE_SIZE = 5;
type DirectoryKind = ChannelDirectoryLookupInput["kind"];
type Candidate = ChannelDirectoryResult["candidates"][number];
type Workspace = { workspaceId: string; workspaceName?: string | undefined };

export interface SlackDirectoryContext {
  namespaceId: string;
  request(path: string, options?: RequestOptions & { readOnly?: true }): Promise<unknown>;
  isCurrent(): boolean;
  onExpired(): void;
}

interface DirectoryOptions {
  context: SlackDirectoryContext;
  kind: DirectoryKind;
  getSourceId(): string | null | undefined;
  agentId?: string | undefined;
  configurationId?: string | undefined;
}

interface NameState {
  names: Map<string, Candidate>;
  workspaceId?: string | undefined;
  workspaceName?: string | undefined;
  requestedIds?: readonly string[];
  truncated?: boolean;
  loading?: boolean;
  error?: string;
}

const nameLookupCache = new WeakMap<
  SlackDirectoryContext,
  Map<string, Promise<ChannelDirectoryResult>>
>();

// Both search and name resolution are reads, including when the view tracks POST as a mutation.
function lookup(
  context: SlackDirectoryContext,
  body: { sourceId: string; kind: DirectoryKind; agentId?: string; configurationId?: string } & (
    { ids: string[] } | { query?: string; cursor?: string }
  ),
  signal?: AbortSignal,
) {
  return context.request(`${namespacePath(context.namespaceId)}/channel-directory/lookup`, {
    method: "POST",
    readOnly: true,
    body: { ...body, provider: "slack" },
    ...(signal ? { signal } : {}),
  }) as Promise<ChannelDirectoryResult>;
}

// A lookup checks exact Source operate. Send the first name lookup alone so a refusal does not
// produce an audited denial for every field. Once it succeeds, the other lookups can run together;
// a refusal answers waiting lookups for that Source without sending them. A later lookup retries
// once none are pending, and a lookup from a stale view is never sent.
interface NameLookupTurns {
  inTurn: RequestInTurn;
  refusals: Map<string, unknown>;
}
const nameLookupTurns = new WeakMap<SlackDirectoryContext, NameLookupTurns>();
function nameLookupInTurn(
  context: SlackDirectoryContext,
  scope: string,
  send: () => Promise<ChannelDirectoryResult>,
) {
  let turns = nameLookupTurns.get(context);
  if (!turns) {
    const refusals = new Map<string, unknown>();
    turns = { inTurn: createRequestTurns(() => refusals.clear()), refusals };
    nameLookupTurns.set(context, turns);
  }
  const { refusals } = turns;
  return turns.inTurn(() => {
    if (refusals.has(scope)) {
      return Promise.reject(refusals.get(scope));
    }
    if (!context.isCurrent()) {
      return Promise.reject(new Error("The view is no longer shown."));
    }
    return send().catch((cause: unknown) => {
      if (requestFailure(cause).status === 403) {
        refusals.set(scope, cause);
      }
      throw cause;
    });
  });
}

export function isSlackId(value: string, kind: DirectoryKind) {
  return (kind === "users" ? USER_ID : CHANNEL_ID).test(value);
}

export function isSlackConfigTarget(value: string, kind: DirectoryKind) {
  const qualified = /^team:(T[A-Z0-9]+):(user|channel):([A-Z][A-Z0-9]+)$/.exec(value);
  if (qualified) {
    return (
      qualified[2] === (kind === "users" ? "user" : "channel") &&
      (kind === "users" ? /^[BUW][A-Z0-9]+$/ : /^[CDG][A-Z0-9]+$/).test(qualified[3]!)
    );
  }
  return kind === "users"
    ? /^(?:(?:user|slack):)?[BUW][A-Z0-9]+$/.test(value) || /^<@[BUW][A-Z0-9]+>$/.test(value)
    : /^(?:channel:)?[CDG][A-Z0-9]+$/.test(value);
}

function directoryTarget(
  value: string,
  kind: DirectoryKind,
): { id: string; teamId?: string } | null {
  const qualified = /^team:(T[A-Z0-9]+):(user|channel):([A-Z][A-Z0-9]+)$/i.exec(value);
  if (qualified) {
    const id = qualified[3]!.toUpperCase();
    return qualified[2]!.toLowerCase() === (kind === "users" ? "user" : "channel") &&
      isSlackId(id, kind)
      ? { id, teamId: qualified[1]!.toUpperCase() }
      : null;
  }
  const unqualified =
    kind === "users"
      ? (/^(?:(?:user|slack):)?([UW][A-Z0-9]+)$/i.exec(value) ??
        /^<@([UW][A-Z0-9]+)>$/i.exec(value))
      : /^(?:channel:)?([CG][A-Z0-9]+)$/i.exec(value);
  const id = unqualified?.[1]?.toUpperCase();
  return id && isSlackId(id, kind) ? { id } : null;
}

function searchTarget(value: string, kind: DirectoryKind) {
  // Bare Slack IDs are canonical uppercase; native saved targets may use older casings.
  if (value.length >= 8 && isSlackId(value, kind)) {
    return directoryTarget(value, kind);
  }
  return /^(?:team:|user:|slack:|channel:|<@)/i.test(value) ? directoryTarget(value, kind) : null;
}

export function matchesSlackDirectoryCandidate(
  value: string,
  kind: DirectoryKind,
  candidate: Pick<Candidate, "id"> & Workspace,
) {
  const target = directoryTarget(value, kind);
  return target?.id === candidate.id && (!target.teamId || target.teamId === candidate.workspaceId);
}

function lookupError(error: ReturnType<typeof requestFailure>, cause: unknown) {
  const reasons: Record<string, string> = {
    CHANNEL_DIRECTORY_CREDENTIALS_REJECTED:
      "The selected Credential Source is not a usable Slack bot token. Check the selected Credential Source.",
    CHANNEL_DIRECTORY_MISSING_SCOPE:
      "The Slack bot token needs users:read for people and channel read scopes for channels.",
    CHANNEL_DIRECTORY_RATE_LIMITED: "Slack rate limited the directory. Try again shortly.",
    CHANNEL_DIRECTORY_UNAVAILABLE: "Slack directory is unavailable. Try again shortly.",
    CHANNEL_DIRECTORY_INVALID_RESPONSE: "Slack returned an unexpected directory response.",
  };
  const reason = error.code ? reasons[error.code] : undefined;
  if (error.status === 403) {
    // The API checks Source operate and the target Agent or Configuration grant, so show its
    // exact named denial when available.
    return (
      namedRefusal("Slack lookup", cause) ??
      notIncluded(
        "looking up Slack people and channels with the selected Slack bot Credential Source",
        "Credential Source operate on it",
      )
    );
  }
  if (error.status === 501) {
    return "Slack directory lookup is unavailable. Ask your operator to configure the API channel directory proxy, or enter exact IDs.";
  }
  if ((error.status === 404 || error.status === 409) && error.serverMessage) {
    return error.serverMessage;
  }
  return (
    reason ?? (cause instanceof Error ? cause.message : "Slack directory could not be loaded.")
  );
}

// Names are a transient view of exact IDs; the selected Credential Source remains the authority for lookup.
export function createSlackNameResolver({
  context,
  kind,
  getSourceId,
  agentId,
  configurationId,
  onUpdate,
}: DirectoryOptions & { onUpdate(state: NameState): void }) {
  let generation = 0;
  const invalidate = () => {
    generation += 1;
    onUpdate({ names: new Map() });
  };
  const refresh = async (ids: readonly string[]) => {
    const active = ++generation;
    const sourceId = getSourceId();
    const uniqueIds = [...new Set(ids.filter((id) => isSlackId(id, kind)))];
    const requestedIds = uniqueIds.slice(0, 20);
    const truncated = uniqueIds.length > requestedIds.length;
    onUpdate({ names: new Map(), truncated, loading: Boolean(sourceId && requestedIds.length) });
    if (!sourceId || requestedIds.length === 0) {
      return;
    }
    try {
      let cache = nameLookupCache.get(context);
      if (!cache) {
        cache = new Map();
        nameLookupCache.set(context, cache);
      }
      const key = JSON.stringify([
        sourceId,
        kind,
        agentId ?? null,
        configurationId ?? null,
        [...requestedIds].sort(),
      ]);
      let request = cache.get(key);
      if (!request) {
        if (cache.size >= 100) {
          cache.delete(cache.keys().next().value!);
        }
        request = nameLookupInTurn(
          context,
          JSON.stringify([sourceId, agentId ?? null, configurationId ?? null]),
          () =>
            lookup(context, {
              sourceId,
              kind,
              ids: requestedIds,
              ...(agentId ? { agentId } : {}),
              ...(configurationId ? { configurationId } : {}),
            }),
        );
        cache.set(key, request);
        // Share simultaneous fields, then reread the Source for later views of the same ID.
        const clear = () => {
          if (cache.get(key) === request) {
            cache.delete(key);
          }
        };
        request.then(clear, clear);
      }
      const page = await request;
      if (!context.isCurrent() || active !== generation || getSourceId() !== sourceId) {
        return;
      }
      const names = new Map(
        page.candidates
          .filter((candidate) => requestedIds.includes(candidate.id))
          .map((candidate) => [candidate.id, candidate]),
      );
      onUpdate({
        names,
        workspaceId: page.workspaceId,
        workspaceName: page.workspaceName,
        requestedIds,
        truncated,
      });
    } catch (cause) {
      if (!context.isCurrent() || active !== generation) {
        return;
      }
      const error = requestFailure(cause);
      if (error.status === 401) {
        context.onExpired();
        return;
      }
      onUpdate({ names: new Map(), truncated, error: lookupError(error, cause) });
    }
  };
  return { refresh, invalidate };
}

// The committed control holds IDs; search text never becomes configuration by itself.
export function createSlackDirectoryField({
  context,
  kind,
  getSourceId,
  agentId,
  configurationId,
  control,
  label,
  qualifyUsers = false,
  lazyNames = false,
  onWorkspace,
}: DirectoryOptions & {
  control: HTMLInputElement;
  label: string;
  qualifyUsers?: boolean;
  lazyNames?: boolean;
  onWorkspace?(page: Workspace | null): void;
}) {
  control.type = "hidden";
  const search = element("input", {
    id: `${control.id}-search`,
    type: "text",
    role: "combobox",
    "aria-label": label,
    "aria-autocomplete": "list",
    "aria-expanded": "false",
    "aria-controls": `${control.id}-results`,
    autocomplete: "off",
    placeholder: qualifyUsers
      ? "Search people…"
      : kind === "channels"
        ? "Search channels or paste IDs…"
        : "Search people or paste IDs…",
  });
  const chips = element("div", { className: "slack-directory-chips" });
  const nameStatus = element("p", { className: "hint", role: "status" });
  const workspace = element("p", { className: "hint slack-directory-workspace" });
  const status = element("p", { className: "hint", role: "status" });
  const errorText = statusBlock("danger", null, null);
  const results = element("div", {
    id: `${control.id}-results`,
    className: "slack-directory-results",
    role: "listbox",
    "aria-label": `${label} results`,
    "aria-multiselectable": "true",
  });
  const addExact = button("Add exact ID", () => {
    search.focus();
    commitManual();
  });
  function changePage(index: number) {
    const pane = approverPane();
    if (pane) {
      pagingAbove = panel.hasAttribute("data-above");
      if (pagingAbove) {
        results.scrollTop = 0;
        panel.scrollTop = 0;
      }
      // Bring the input back at the top, leaving the gap below its label for the focus ring.
      // Do this on the press so a slow reply cannot scroll the pane after the user moves.
      const top = pane.getBoundingClientRect().top + pane.clientTop;
      const offset = searchLabel.getBoundingClientRect().bottom - top;
      if (offset < 0) {
        pane.scrollTop += offset;
      }
    }
    search.focus();
    void load(index);
  }
  const previous = button("Previous page", () => changePage(pageIndex - 1));
  const next = button("Next page", () => changePage(pageIndex + 1));
  const pagination = element(
    "div",
    { className: "slack-directory-pagination", hidden: true },
    previous,
    next,
  );
  const panel = element(
    "div",
    { className: "slack-directory-panel", hidden: true },
    addExact,
    status,
    errorText,
    results,
    pagination,
  );
  const searchLabel = element("label", { for: search.id }, label);
  const field = element(
    "div",
    { className: "slack-directory-field" },
    searchLabel,
    control,
    element("div", { className: "slack-directory-input" }, chips, search),
    panel,
    workspace,
    nameStatus,
  );
  let nameState: NameState = { names: new Map() };
  let namesActive = !lazyNames;
  let boundSourceId = getSourceId();
  let workspaceIdentity: string | null = null;
  let renderedIds: readonly string[] = [];
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let requestController: AbortController | null = null;
  let pageIndex = 0;
  let pages: ChannelDirectoryResult[] = [];
  let query = "";
  let nextCursor: string | null = null;
  let searchAsName = false;
  let activeOption = -1;
  let placement: ResizeObserver | undefined;
  let pagingAbove = false;
  const values = () => [
    ...new Set(
      control.value
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ];
  const manualValues = () =>
    search.value
      .split(/[,\s]+/)
      .map((id) => id.trim())
      .filter(Boolean);
  const validManual = (id: string) =>
    qualifyUsers
      ? /^(?:[UW][A-Z0-9]{1,31}|team:T[A-Z0-9]{1,31}:user:[UW][A-Z0-9]{1,31})$/.test(id)
      : isSlackConfigTarget(id, kind);
  const current = (active: number, sourceId: string) =>
    !panel.hidden && context.isCurrent() && active === generation && getSourceId() === sourceId;

  function updateWorkspace(page: Workspace) {
    if (workspaceIdentity && workspaceIdentity !== page.workspaceId) {
      renderedIds = [];
    }
    workspaceIdentity = page.workspaceId;
    if (nameState.workspaceId && nameState.workspaceId !== page.workspaceId) {
      nameState = { names: new Map(), workspaceId: page.workspaceId };
      renderValues();
    }
    if (onWorkspace) {
      onWorkspace(page);
    } else {
      workspace.textContent = `Workspace: ${page.workspaceName || page.workspaceId}`;
      workspace.title = page.workspaceId;
    }
  }
  function cancelSearch() {
    clearTimeout(timer);
    generation += 1;
    requestController?.abort();
    requestController = null;
  }
  function close() {
    cancelSearch();
    placement?.disconnect();
    placement = undefined;
    panel.hidden = true;
    addExact.hidden = true;
    search.setAttribute("aria-expanded", "false");
    clearActiveOption();
    nameStatus.style.visibility = "visible";
  }
  function renderChips(ids: readonly string[], next: HTMLSpanElement[]) {
    // Patching keeps a focused or pressed Remove button connected. Its listener closes over
    // the selected ID, so reuse it only when every position still removes the same selection.
    if (ids.length === renderedIds.length && ids.every((id, i) => id === renderedIds[i])) {
      patchChildren(chips, next);
    } else {
      chips.replaceChildren(...next);
    }
    renderedIds = ids;
  }
  function renderValues() {
    let resolvingNames = false;
    const ids = values();
    renderChips(
      ids,
      ids.map((id, index) => {
        const target = directoryTarget(id, kind);
        const candidate =
          target && (!target.teamId || target.teamId === nameState.workspaceId)
            ? nameState.names.get(target.id)
            : null;
        let name = id;
        if (candidate) {
          name =
            kind === "channels"
              ? `#${candidate.name}`
              : candidate.displayName
                ? `${candidate.displayName} (@${candidate.name})`
                : `@${candidate.name}`;
        } else {
          resolvingNames ||= nameState.loading === true;
          if (qualifyUsers) {
            name = nameState.loading ? "Loading name…" : "Name unavailable";
          }
        }
        const removeLabel = !qualifyUsers
          ? id
          : candidate
            ? name
            : `selected person ${index + 1} (${name.toLowerCase()})`;
        return element(
          "span",
          {
            className: "slack-directory-chip",
            "data-value": id,
            ...(qualifyUsers ? {} : { title: id }),
          },
          element("span", {}, name),
          button("×", () => commit(values().filter((value) => value !== id)), {
            "aria-label": `Remove ${removeLabel}`,
            disabled: control.disabled,
          }),
        );
      }),
    );
    search.disabled = control.disabled;
    if (control.disabled) {
      close();
    }
    const mismatched = ids.some((id) => {
      const target = directoryTarget(id, kind);
      return target?.teamId && nameState.workspaceId && target.teamId !== nameState.workspaceId;
    });
    nameStatus.textContent = nameState.error
      ? `${nameState.error} Saved selections are retained.`
      : resolvingNames
        ? "Resolving saved names…"
        : mismatched
          ? "Some saved selections belong to another workspace."
          : !getSourceId()
            ? "Select a Slack bot token Credential Source to search by name. You can still paste exact IDs."
            : "";
    if (nameState.truncated) {
      nameStatus.textContent += " Name lookup includes the first 20 selections.";
    }
  }
  const resolver = createSlackNameResolver({
    context,
    kind,
    getSourceId,
    agentId,
    configurationId,
    onUpdate: (state) => {
      // A limited lookup cannot update names it did not request. Never carry names across workspaces.
      if (
        qualifyUsers &&
        state.requestedIds &&
        state.truncated &&
        state.workspaceId === nameState.workspaceId
      ) {
        for (const [id, candidate] of nameState.names) {
          if (!state.requestedIds.includes(id)) {
            state.names.set(id, candidate);
          }
        }
      }
      nameState =
        qualifyUsers && (state.loading || state.error)
          ? { ...state, names: nameState.names, workspaceId: nameState.workspaceId }
          : state;
      if (state.workspaceId) {
        updateWorkspace({ workspaceId: state.workspaceId, workspaceName: state.workspaceName });
      }
      renderValues();
    },
  });
  function refresh() {
    if (boundSourceId !== getSourceId()) {
      boundSourceId = getSourceId();
      renderedIds = [];
      nameState = { names: new Map() };
      workspaceIdentity = null;
      workspace.textContent = "";
      onWorkspace?.(null);
      close();
    }
    renderValues();
    if (namesActive) {
      void resolver.refresh(
        values()
          .map((id) => directoryTarget(id, kind)?.id)
          .filter((id) => id !== undefined),
      );
    }
  }
  function commit(ids: readonly string[]) {
    control.value = [...new Set(ids)].join(", ");
    control.dispatchEvent(new Event("input", { bubbles: true }));
    control.dispatchEvent(new Event("change", { bubbles: true }));
    search.value = "";
    close();
  }
  function commitManual() {
    const ids = manualValues();
    if (!ids.length || !ids.every(validManual)) {
      errorText.textContent = qualifyUsers
        ? "Enter Slack user IDs such as U123 or full selectors such as team:T123:user:U456."
        : "Choose a search result or paste exact Slack IDs, separated by commas or spaces.";
      return;
    }
    if (
      qualifyUsers &&
      boundSourceId === getSourceId() &&
      workspaceIdentity &&
      ids.some((id) => {
        const teamId = directoryTarget(id, kind)?.teamId;
        return teamId && teamId !== workspaceIdentity;
      })
    ) {
      errorText.textContent = `This bot belongs to workspace ${workspaceIdentity}. Enter a user in that workspace.`;
      return;
    }
    commit([...values(), ...ids]);
  }
  function selectCandidate(candidate: Candidate & Workspace) {
    const id = qualifyUsers ? `team:${candidate.workspaceId}:user:${candidate.id}` : candidate.id;
    const selected = values();
    if (qualifyUsers) {
      // The directory result supplies the label now; only the workspace-qualified ID is committed.
      if (candidate.workspaceId !== workspaceIdentity) {
        // A concurrent name lookup may have discovered that the bot changed workspaces.
        void startSearch();
        return;
      }
      if (candidate.workspaceId !== nameState.workspaceId) {
        nameState = { workspaceId: candidate.workspaceId, names: new Map() };
      }
      nameState.names.set(candidate.id, candidate);
    }
    search.focus();
    commit(
      selected.some((value) => matchesSlackDirectoryCandidate(value, kind, candidate))
        ? selected
        : [...selected, id],
    );
  }
  function approverPane() {
    return field.closest(".slack-approver-field")?.closest(".plugin-detail");
  }
  function placePanel() {
    const pane = approverPane();
    if (!field.isConnected || !pane) {
      placement?.disconnect();
      placement = undefined;
      return;
    }
    const top = pane.getBoundingClientRect().top + pane.clientTop;
    const anchor = field.getBoundingClientRect();
    const above = anchor.top - top;
    const below = top + pane.clientHeight - anchor.bottom;
    if (pagingAbove && above <= below) {
      resetPagePlacement();
    }
    if (pagingAbove) {
      const bounds = panel.getBoundingClientRect();
      // Account for the content beyond the panel when the whole page is scrolling.
      // Both scroll metrics round to whole pixels. Leave room for their rounding at the cutoff.
      const overflow = panel.scrollHeight - panel.clientHeight;
      const space = results.getBoundingClientRect().height + bounds.top - top;
      const room = space - (overflow > 0 ? overflow + 1 : 0);
      const scrollPanel = [...results.children].some(
        (row) => row.getBoundingClientRect().height > room,
      );
      results.style.maxHeight = scrollPanel ? "none" : `${room}px`;
      panel.toggleAttribute("data-scroll-page", scrollPanel);
      panel.style.maxHeight = scrollPanel ? `${bounds.bottom - top}px` : "";
    } else {
      // Open below if neither side fits so the pane can scroll.
      const bounds = panel.getBoundingClientRect();
      const needed = panel.hasAttribute("data-above")
        ? anchor.top - bounds.top
        : bounds.bottom - anchor.bottom;
      panel.toggleAttribute("data-above", needed > below && needed <= above);
    }
    if (activeOption >= 0 && document.activeElement === search) {
      results.querySelector(".active")?.scrollIntoView({ block: "nearest" });
    }
  }
  function resetPagePlacement() {
    pagingAbove = false;
    results.style.removeProperty("max-height");
    panel.removeAttribute("data-scroll-page");
    panel.style.removeProperty("max-height");
  }
  function prepareSearch() {
    cancelSearch();
    resetPagePlacement();
    const addWasVisible = !panel.hidden && !addExact.hidden;
    panel.hidden = false;
    nameStatus.style.visibility = "hidden";
    search.setAttribute("aria-expanded", "true");
    clearActiveOption();
    results.replaceChildren();
    pagination.hidden = true;
    errorText.textContent = "";
    const ids = manualValues();
    addExact.hidden = !ids.length || !ids.every(validManual);
    const addLabel = ids.length > 1 ? `Add ${ids.length} exact IDs` : `Add ${ids[0] || "exact ID"}`;
    const pane = approverPane();
    if (pane) {
      // Keep the native action with the input while the results change size or switch sides.
      if (addExact.parentElement === panel) {
        field.insertBefore(addExact, panel);
      }
      addExact.textContent = ids.length > 1 ? `Add ${ids.length}` : "Add";
      addExact.setAttribute("aria-label", addLabel);
      addExact.title = addLabel;
      if (!addWasVisible && !addExact.hidden) {
        addExact.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
      if (!placement) {
        placement = new ResizeObserver(placePanel);
        for (const node of [pane, field, panel]) {
          placement.observe(node);
        }
      }
    } else {
      addExact.textContent = addLabel;
    }
    status.textContent = getSourceId()
      ? "Searching Slack directory…"
      : "Select a Slack bot token Credential Source to search by name. You can still paste exact IDs.";
    query = search.value.trim();
    pages = [];
    pageIndex = 0;
    nextCursor = null;
    searchAsName = false;
  }
  function startSearch(activateFirst = false) {
    prepareSearch();
    return load(0, activateFirst);
  }
  function clearActiveOption() {
    activeOption = -1;
    search.removeAttribute("aria-activedescendant");
    results.removeAttribute("tabindex");
  }
  function activateOption(index: number) {
    const options = [...results.querySelectorAll("button")];
    activeOption = index;
    options.forEach((option, index) => option.classList.toggle("active", index === activeOption));
    const active = options[activeOption]!;
    if (approverPane()) {
      // Once the search is navigating the list, Tab should continue to the pager.
      results.tabIndex = -1;
    }
    search.setAttribute("aria-activedescendant", active.id);
    active.scrollIntoView({ block: "nearest" });
  }
  async function load(index: number, activateFirst = false): Promise<void> {
    const sourceId = getSourceId();
    if (!sourceId || (index >= pages.length && pages.length > 0 && !nextCursor)) {
      return;
    }
    cancelSearch();
    const searchWorkspace = workspaceIdentity;
    const exactTarget = searchAsName ? null : searchTarget(query, kind);
    const active = generation;
    clearActiveOption();
    previous.disabled = true;
    next.disabled = true;
    results.replaceChildren();
    pagination.hidden = true;
    status.textContent = "Searching Slack directory…";
    errorText.textContent = "";
    try {
      let page = pages[index];
      if (!page) {
        requestController = new AbortController();
        const signal = requestController.signal;
        const requestPage = (selection: { ids: string[] } | { query?: string; cursor?: string }) =>
          lookup(
            context,
            {
              sourceId,
              kind,
              ...selection,
              ...(agentId ? { agentId } : {}),
              ...(configurationId ? { configurationId } : {}),
            },
            signal,
          );
        let searchedAsName = exactTarget === null;
        page = await requestPage(
          exactTarget
            ? { ids: [exactTarget.id] }
            : { ...(query ? { query } : {}), ...(nextCursor ? { cursor: nextCursor } : {}) },
        );
        if (
          exactTarget &&
          query.length >= 8 &&
          isSlackId(query, kind) &&
          page.candidates.length === 0 &&
          current(active, sourceId)
        ) {
          const exactWorkspaceId = page.workspaceId;
          page = await requestPage({ query });
          if (page.workspaceId !== exactWorkspaceId) {
            if (current(active, sourceId)) {
              status.textContent = "The Slack bot workspace changed. Search again.";
            }
            return;
          }
          searchedAsName = true;
        }
        if (!current(active, sourceId)) {
          return;
        }
        if (
          qualifyUsers &&
          workspaceIdentity !== searchWorkspace &&
          workspaceIdentity !== page.workspaceId
        ) {
          // A newer name lookup observed a different workspace while this search was pending.
          return startSearch(activateFirst);
        }
        if (index > 0 && workspaceIdentity && workspaceIdentity !== page.workspaceId) {
          status.textContent = "The Slack bot workspace changed. Search again.";
          return;
        }
        searchAsName = searchedAsName;
        nextCursor = page.nextCursor ?? null;
        const candidates = page.candidates.filter((candidate) => isSlackId(candidate.id, kind));
        // Keep every match from the provider batch before following its continuation cursor.
        // An empty batch still gets a page so a sparse search can continue explicitly.
        for (let offset = 0; offset < Math.max(candidates.length, 1); offset += PAGE_SIZE) {
          pages.push({ ...page, candidates: candidates.slice(offset, offset + PAGE_SIZE) });
        }
        page = pages[index]!;
      }
      updateWorkspace(page);
      pageIndex = index;
      const wrongWorkspace = exactTarget?.teamId && exactTarget.teamId !== page.workspaceId;
      const candidates = wrongWorkspace ? [] : page.candidates;
      const hasNext = index + 1 < pages.length || Boolean(nextCursor);
      results.replaceChildren(
        ...candidates.map((candidate, index) => {
          const selected = values().some((id) =>
            matchesSlackDirectoryCandidate(id, kind, {
              ...candidate,
              workspaceId: page.workspaceId,
            }),
          );
          return button(
            element(
              "span",
              {},
              element(
                "strong",
                {},
                kind === "channels"
                  ? `#${candidate.name}`
                  : candidate.displayName || candidate.name,
              ),
              kind === "users"
                ? element("span", { className: "hint" }, `@${candidate.name}`)
                : null,
              qualifyUsers ? null : element("code", {}, candidate.id),
              selected ? element("span", {}, "Selected") : null,
            ),
            () => selectCandidate({ ...candidate, workspaceId: page.workspaceId }),
            {
              id: `${control.id}-option-${index}`,
              role: "option",
              "aria-selected": String(selected),
              tabindex: "-1",
              className: "slack-directory-result",
            },
          );
        }),
      );
      status.textContent = wrongWorkspace
        ? `That ID belongs to workspace ${exactTarget.teamId}; this bot belongs to ${page.workspaceId}.`
        : candidates.length
          ? `${candidates.length} result${candidates.length === 1 ? "" : "s"}${hasNext ? " · more results may be available" : ""}`
          : !hasNext
            ? "No matches found. Try another name or paste an exact ID."
            : "No results on this page. More results may be available.";
      pagination.hidden = index === 0 && !hasNext;
      previous.disabled = index === 0;
      next.disabled = !hasNext;
      if (pagingAbove) {
        placePanel();
      }
      if (activateFirst && candidates.length && document.activeElement === search) {
        // Reveal the first option on the final side, before the resize callback runs.
        if (placement) {
          placePanel();
        }
        activateOption(0);
      }
    } catch (cause) {
      if (!current(active, sourceId)) {
        return;
      }
      const error = requestFailure(cause);
      if (error.status === 401) {
        context.onExpired();
        return;
      }
      errorText.textContent = lookupError(error, cause);
      status.textContent = approverPane()
        ? "You can still add an exact ID."
        : "You can still add an exact ID above.";
    }
  }
  search.addEventListener("focus", () => {
    if (panel.hidden) {
      void startSearch();
    }
  });
  search.addEventListener("click", () => {
    if (panel.hidden) {
      void startSearch();
    }
  });
  search.addEventListener("input", () => {
    prepareSearch();
    timer = setTimeout(() => {
      if (field.isConnected && context.isCurrent()) {
        void load(0);
      }
    }, 300);
  });
  search.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) {
      // Leave navigation to the IME without submitting a form or dismissing its dialog.
      if (
        (event.key === "Enter" && search.form) ||
        (event.key === "Escape" && search.closest("dialog"))
      ) {
        event.preventDefault();
      }
      return;
    }
    if (
      panel.hidden &&
      event.key === "ArrowDown" &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey
    ) {
      event.preventDefault();
      void startSearch(true);
      return;
    }
    const options = [...results.querySelectorAll("button")];
    if (!panel.hidden && (event.key === "ArrowDown" || event.key === "ArrowUp") && options.length) {
      event.preventDefault();
      activateOption(
        activeOption < 0
          ? event.key === "ArrowDown"
            ? 0
            : options.length - 1
          : (activeOption + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length,
      );
    } else if (event.key === "Escape" && !panel.hidden) {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === "Enter") {
      event.preventDefault();
      const active = options[activeOption];
      if (!panel.hidden && active) {
        active.click();
      } else if (manualValues().length && manualValues().every(validManual)) {
        commitManual();
      } else {
        void startSearch();
      }
    }
  });
  field.addEventListener("focusout", (event) => {
    // Access revalidation makes this view inert before restoring input focus.
    // Keep the open search through that blur or a browser tab switch.
    if (
      !(event.relatedTarget instanceof Node && field.contains(event.relatedTarget)) &&
      !field.closest("[inert]") &&
      document.hasFocus()
    ) {
      close();
    }
  });
  control.addEventListener("change", refresh);
  refresh();
  return Object.assign(field, {
    isCurrent: () => context.isCurrent() && boundSourceId === getSourceId(),
    setLabel(value: string) {
      searchLabel.textContent = value;
      search.setAttribute("aria-label", value);
      results.setAttribute("aria-label", `${value} results`);
    },
    refreshValue: refresh,
    refreshNames() {
      namesActive = true;
      refresh();
    },
    pauseNames() {
      namesActive = false;
      resolver.invalidate();
      close();
    },
  });
}
