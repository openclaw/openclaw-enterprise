import type {
  ChannelDirectoryLookupInput,
  ChannelDirectoryResult,
} from "@openclaw-enterprise/contracts";
import { type RequestOptions, requestErrorDetails, requestFailure } from "../api-client.mjs";
import { button, element, patchChildren, statusBlock } from "../dom.mjs";
import { createRequestTurns, type RequestInTurn } from "../request-turns.mjs";
import { notIncluded } from "./access-reasons.mjs";
import { namedRefusal, namespacePath } from "./list.mjs";

const PAGE_SIZE = 5;
export type DirectoryKind = ChannelDirectoryLookupInput["kind"];
type Candidate = ChannelDirectoryResult["candidates"][number];
type Workspace = { workspaceId: string; workspaceName?: string | undefined };
/** The exact ID a value names, and the workspace it is qualified with, if any. */
export type DirectoryTarget = { id: string; teamId?: string };
/** The Credential Source a lookup reads, with the provider's nonsecret lookup fields. */
export type DirectoryLookup = { sourceId: string; context?: Readonly<Record<string, string>> };

export interface ChannelDirectoryContext {
  namespaceId: string;
  request(path: string, options?: RequestOptions & { readOnly?: true }): Promise<unknown>;
  isCurrent(): boolean;
  onExpired(): void;
}

/** What differs between channel providers; the field and its lookups are shared. */
export interface ChannelDirectoryProvider {
  id: "slack" | "msteams";
  name: string;
  /** The Credential Source a lookup reads, as a denial names it. */
  source: string;
  /** What to provide before name search can run. */
  setupHint: string;
  /** The settings a refused (INVALID_REQUEST) lookup names. */
  lookupInputs: string;
  /** Wording for the API's CHANNEL_DIRECTORY_* codes. */
  reasons: Readonly<Record<string, string>>;
  /** The exact ID a selected value names for name lookup, or null. */
  target(value: string, kind: DirectoryKind): DirectoryTarget | null;
  /** Whether typed text can be selected as an exact ID. */
  isExactId(value: string, kind: DirectoryKind): boolean;
  /** A typed exact ID to look up by ID instead of by name. */
  exactQuery?(query: string, kind: DirectoryKind): DirectoryTarget | null;
  describe(candidate: Candidate, kind: DirectoryKind): { title: string; handle?: string };
}

interface DirectoryOptions {
  context: ChannelDirectoryContext;
  provider: ChannelDirectoryProvider;
  kind: DirectoryKind;
  lookupInput(): DirectoryLookup | null;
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

const scopeOf = (lookup: DirectoryLookup | null) => JSON.stringify(lookup);

// Both search and name resolution are reads, including when the view tracks POST as a mutation.
function lookup(
  { context, provider, kind, agentId, configurationId }: DirectoryOptions,
  input: DirectoryLookup,
  selection: { ids: string[] } | { query?: string; cursor?: string },
  signal?: AbortSignal,
) {
  return context.request(`${namespacePath(context.namespaceId)}/channel-directory/lookup`, {
    method: "POST",
    readOnly: true,
    body: {
      ...input,
      provider: provider.id,
      kind,
      ...selection,
      ...(agentId ? { agentId } : {}),
      ...(configurationId ? { configurationId } : {}),
    },
    ...(signal ? { signal } : {}),
    // An interrupted refusal body must not turn a denial into a retryable network failure.
    ...("cursor" in selection
      ? { preserveStatusOnBodyError: (status: number) => status >= 400 }
      : {}),
  }) as Promise<ChannelDirectoryResult>;
}

// A lookup checks exact Source operate. Send the first name lookup alone so a refusal does not
// produce an audited denial for every field. Once it succeeds, the other lookups can run together;
// a refusal answers waiting lookups for that Source without sending them. A later lookup retries
// once none are pending, and a lookup from a stale view is never sent.
interface NameLookups {
  inTurn: RequestInTurn;
  refusals: Map<string, unknown>;
  // Shares one request between fields showing the same IDs; cleared once it settles.
  pending: Map<string, Promise<ChannelDirectoryResult>>;
}
const nameLookups = new WeakMap<ChannelDirectoryContext, NameLookups>();
function lookupNames(options: DirectoryOptions, input: DirectoryLookup, ids: string[]) {
  const { context, kind, agentId, configurationId } = options;
  let lookups = nameLookups.get(context);
  if (!lookups) {
    const refusals = new Map<string, unknown>();
    lookups = { inTurn: createRequestTurns(() => refusals.clear()), refusals, pending: new Map() };
    nameLookups.set(context, lookups);
  }
  const { inTurn, refusals, pending } = lookups;
  const owner = [agentId ?? null, configurationId ?? null];
  const key = JSON.stringify([input, kind, ...owner, [...ids].sort()]);
  const shared = pending.get(key);
  if (shared) {
    return shared;
  }
  const refusal = JSON.stringify([input.sourceId, ...owner]);
  const request = inTurn(() => {
    if (refusals.has(refusal)) {
      return Promise.reject(refusals.get(refusal));
    }
    if (!context.isCurrent()) {
      return Promise.reject(new Error("The view is no longer shown."));
    }
    return lookup(options, input, { ids }).catch((cause: unknown) => {
      if (requestFailure(cause).status === 403) {
        refusals.set(refusal, cause);
      }
      throw cause;
    });
  });
  pending.set(key, request);
  const clear = () => pending.delete(key);
  request.then(clear, clear);
  return request;
}

/** One message for each lookup failure; providers supply only their CHANNEL_DIRECTORY_* wording. */
function lookupError(provider: ChannelDirectoryProvider, cause: unknown) {
  const error = requestFailure(cause);
  if (error.status === 403) {
    // The API checks Source operate and the target Agent or Configuration grant, so show its
    // exact named denial when available.
    return (
      namedRefusal(`${provider.name} lookup`, cause) ??
      notIncluded(
        `looking up ${provider.name} people and channels with the selected ${provider.source}`,
        "Credential Source operate on it",
      )
    );
  }
  // OCC has no Channel Driver for this provider.
  if (error.status === 501) {
    return `${provider.name} directory lookup is not enabled for this installation. Enter exact IDs.`;
  }
  if ((error.status === 404 || error.status === 409) && error.serverMessage) {
    return error.serverMessage;
  }
  if (error.code === "INVALID_REQUEST") {
    return `Check the ${provider.lookupInputs}, then search again.`;
  }
  const reason = error.code ? provider.reasons[error.code] : undefined;
  return (
    reason ??
    (cause instanceof Error ? cause.message : `${provider.name} directory could not be loaded.`)
  );
}

function matchesCandidate(
  provider: ChannelDirectoryProvider,
  value: string,
  kind: DirectoryKind,
  candidate: Pick<Candidate, "id"> & Workspace,
) {
  const target = provider.target(value, kind);
  return target?.id === candidate.id && (!target.teamId || target.teamId === candidate.workspaceId);
}

// Names are a transient view of exact IDs; the selected Credential Source remains the authority for lookup.
function createNameResolver(options: DirectoryOptions & { onUpdate(state: NameState): void }) {
  const { context, lookupInput, onUpdate } = options;
  let generation = 0;
  const invalidate = () => {
    generation += 1;
    onUpdate({ names: new Map() });
  };
  const refresh = async (ids: readonly string[]) => {
    const active = ++generation;
    const input = lookupInput();
    const uniqueIds = [...new Set(ids)];
    const requestedIds = uniqueIds.slice(0, 20);
    const truncated = uniqueIds.length > requestedIds.length;
    onUpdate({ names: new Map(), truncated, loading: Boolean(input && requestedIds.length) });
    if (!input || requestedIds.length === 0) {
      return;
    }
    try {
      const page = await lookupNames(options, input, requestedIds);
      if (
        !context.isCurrent() ||
        active !== generation ||
        scopeOf(lookupInput()) !== scopeOf(input)
      ) {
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
      if (requestFailure(cause).status === 401) {
        context.onExpired();
        return;
      }
      onUpdate({ names: new Map(), truncated, error: lookupError(options.provider, cause) });
    }
  };
  return { refresh, invalidate };
}

export type ChannelDirectoryField = ReturnType<typeof createChannelDirectoryField>;

// The committed control holds IDs; search text never becomes configuration by itself.
export function createChannelDirectoryField(
  options: DirectoryOptions & {
    control: HTMLInputElement;
    label: string;
    /** Slack approvers: save workspace-qualified user selectors and show names only. */
    qualifyUsers?: boolean;
    lazyNames?: boolean;
    onWorkspace?(page: Workspace | null): void;
  },
) {
  const {
    context,
    provider,
    kind,
    lookupInput,
    control,
    label,
    qualifyUsers = false,
    lazyNames = false,
    onWorkspace,
  } = options;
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
  const chips = element("div", { className: "channel-directory-chips" });
  const nameStatus = element("p", { className: "hint", role: "status" });
  const workspace = element("p", { className: "hint channel-directory-workspace" });
  const status = element("p", { className: "hint", role: "status" });
  const errorText = statusBlock("danger", null, null);
  const results = element("div", {
    id: `${control.id}-results`,
    className: "channel-directory-results",
    role: "listbox",
    "aria-label": `${label} results`,
    "aria-multiselectable": "true",
  });
  const addExact = button("Add exact ID", () => {
    search.focus();
    commitManual();
  });
  function changePage(index: number) {
    const pane = field.closest(".slack-approver-field")?.closest(".plugin-detail");
    if (pane) {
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
    { className: "channel-directory-pagination", hidden: true },
    previous,
    next,
  );
  const panel = element(
    "div",
    { className: "channel-directory-panel", hidden: true },
    addExact,
    status,
    errorText,
    results,
    pagination,
  );
  const searchLabel = element("label", { for: search.id }, label);
  const field = element(
    "div",
    { className: "channel-directory-field" },
    searchLabel,
    control,
    element("div", { className: "channel-directory-input" }, chips, search),
    panel,
    workspace,
    nameStatus,
  );
  let nameState: NameState = { names: new Map() };
  let namesActive = !lazyNames;
  let boundScope = scopeOf(lookupInput());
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
  let retryNextPage = false;
  let activeOption = -1;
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
      : provider.isExactId(id, kind);
  const current = (active: number, scope: string) =>
    !panel.hidden &&
    context.isCurrent() &&
    active === generation &&
    scopeOf(lookupInput()) === scope;
  const chipName = (candidate: Candidate) => {
    const { title, handle } = provider.describe(candidate, kind);
    return handle ? `${title} (${handle})` : title;
  };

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
    retryNextPage = false;
    generation += 1;
    requestController?.abort();
    requestController = null;
  }
  function close() {
    cancelSearch();
    panel.hidden = true;
    search.setAttribute("aria-expanded", "false");
    search.removeAttribute("aria-activedescendant");
    activeOption = -1;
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
        const target = provider.target(id, kind);
        const candidate =
          target && (!target.teamId || target.teamId === nameState.workspaceId)
            ? nameState.names.get(target.id)
            : null;
        let name = id;
        if (candidate) {
          name = chipName(candidate);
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
            className: "channel-directory-chip",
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
      const target = provider.target(id, kind);
      return target?.teamId && nameState.workspaceId && target.teamId !== nameState.workspaceId;
    });
    nameStatus.textContent = nameState.error
      ? `${nameState.error} Saved selections are retained.`
      : resolvingNames
        ? "Resolving saved names…"
        : mismatched
          ? "Some saved selections belong to another workspace."
          : !lookupInput()
            ? provider.setupHint
            : "";
    if (nameState.truncated) {
      nameStatus.textContent += " Name lookup includes the first 20 selections.";
    }
  }
  const resolver = createNameResolver({
    ...options,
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
  // Rereads names for the current IDs; a changed Source or lookup context also drops what the
  // previous one showed.
  function refresh() {
    const scope = scopeOf(lookupInput());
    if (boundScope !== scope) {
      boundScope = scope;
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
          .map((id) => provider.target(id, kind)?.id)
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
        : `Choose a search result or paste exact ${provider.name} IDs, separated by commas or spaces.`;
      return;
    }
    if (
      qualifyUsers &&
      boundScope === scopeOf(lookupInput()) &&
      workspaceIdentity &&
      ids.some((id) => {
        const teamId = provider.target(id, kind)?.teamId;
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
      selected.some((value) => matchesCandidate(provider, value, kind, candidate))
        ? selected
        : [...selected, id],
    );
  }
  function prepareSearch() {
    cancelSearch();
    panel.hidden = false;
    nameStatus.style.visibility = "hidden";
    search.setAttribute("aria-expanded", "true");
    search.removeAttribute("aria-activedescendant");
    activeOption = -1;
    results.replaceChildren();
    pagination.hidden = true;
    errorText.textContent = "";
    const ids = manualValues();
    addExact.hidden = !ids.length || !ids.every(validManual);
    addExact.textContent =
      ids.length > 1 ? `Add ${ids.length} exact IDs` : `Add ${ids[0] || "exact ID"}`;
    status.textContent = lookupInput()
      ? `Searching ${provider.name} directory…`
      : provider.setupHint;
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
  function activateOption(index: number) {
    const options = [...results.querySelectorAll("button")];
    activeOption = index;
    options.forEach((option, index) => option.classList.toggle("active", index === activeOption));
    const active = options[activeOption]!;
    search.setAttribute("aria-activedescendant", active.id);
    active.scrollIntoView({ block: "nearest" });
  }
  async function load(index: number, activateFirst = false): Promise<void> {
    const input = lookupInput();
    if (!input || (index >= pages.length && pages.length > 0 && !nextCursor)) {
      return;
    }
    cancelSearch();
    const scope = scopeOf(input);
    const searchWorkspace = workspaceIdentity;
    const exactTarget = searchAsName ? null : (provider.exactQuery?.(query, kind) ?? null);
    const active = generation;
    activeOption = -1;
    search.removeAttribute("aria-activedescendant");
    previous.disabled = true;
    next.disabled = true;
    results.replaceChildren();
    pagination.hidden = true;
    status.textContent = `Searching ${provider.name} directory…`;
    errorText.textContent = "";
    try {
      let page = pages[index];
      if (!page) {
        requestController = new AbortController();
        const signal = requestController.signal;
        const requestPage = (selection: { ids: string[] } | { query?: string; cursor?: string }) =>
          lookup(options, input, selection, signal);
        let searchedAsName = exactTarget === null;
        page = await requestPage(
          exactTarget
            ? { ids: [exactTarget.id] }
            : { ...(query ? { query } : {}), ...(nextCursor ? { cursor: nextCursor } : {}) },
        );
        // A bare ID can also be a name: search by name when no candidate has that ID.
        if (exactTarget?.id === query && page.candidates.length === 0 && current(active, scope)) {
          const exactWorkspaceId = page.workspaceId;
          page = await requestPage({ query });
          if (page.workspaceId !== exactWorkspaceId) {
            if (current(active, scope)) {
              status.textContent = `The ${provider.name} workspace changed. Search again.`;
            }
            return;
          }
          searchedAsName = true;
        }
        if (!current(active, scope)) {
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
          status.textContent = `The ${provider.name} workspace changed. Search again.`;
          return;
        }
        const candidates = page.candidates.filter(
          (candidate) => provider.target(candidate.id, kind)?.id === candidate.id,
        );
        searchAsName = searchedAsName;
        nextCursor = page.nextCursor ?? null;
        // Keep every match from the provider batch before following its continuation cursor.
        // An empty batch still gets a page so a sparse search can continue explicitly.
        for (let offset = 0; offset < Math.max(candidates.length, 1); offset += PAGE_SIZE) {
          pages.push({ ...page, candidates: candidates.slice(offset, offset + PAGE_SIZE) });
        }
        page = pages[index]!;
      }
      updateWorkspace(page);
      pageIndex = index;
      renderPage(page);
    } catch (cause) {
      if (!current(active, scope)) {
        return;
      }
      const { status: responseStatus, code } = requestFailure(cause);
      if (responseStatus === 401) {
        context.onExpired();
        return;
      }
      if (
        responseStatus === 400 &&
        code === "INVALID_REQUEST" &&
        requestErrorDetails(cause).some(
          (detail) => detail.path === "/cursor" && detail.code === "INVALID_VALUE",
        )
      ) {
        nextCursor = null;
        errorText.textContent = `This ${provider.name} directory page is no longer available.`;
        // Enter still adds a valid ID, even when it also matched a name.
        status.textContent = addExact.hidden
          ? "Press Enter to search again from the first page."
          : "Press Escape, then Arrow Down to search again from the first page.";
        return;
      }
      const message = lookupError(provider, cause);
      const retryable =
        responseStatus === undefined
          ? cause instanceof TypeError ||
            (cause instanceof DOMException && cause.name === "TimeoutError")
          : [408, 429, 500, 502, 503, 504].includes(responseStatus);
      // Only an unconsumed continuation can restore the page we left, even if it was empty.
      const cached = pages[pageIndex];
      if (
        retryable &&
        index === pages.length &&
        nextCursor &&
        cached &&
        cached.workspaceId === workspaceIdentity
      ) {
        renderPage(cached);
        retryNextPage = true;
        errorText.textContent = `${message} Use Next page to retry.`;
        return;
      }
      errorText.textContent = message;
      status.textContent = "You can still add an exact ID above.";
    }

    function renderPage(page: ChannelDirectoryResult) {
      const wrongWorkspace = exactTarget?.teamId && exactTarget.teamId !== page.workspaceId;
      const candidates = wrongWorkspace ? [] : page.candidates;
      const hasNext = pageIndex + 1 < pages.length || Boolean(nextCursor);
      results.replaceChildren(
        ...candidates.map((candidate, index) => {
          const selected = values().some((id) =>
            matchesCandidate(provider, id, kind, { ...candidate, workspaceId: page.workspaceId }),
          );
          const { title, handle } = provider.describe(candidate, kind);
          return button(
            element(
              "span",
              {},
              element("strong", {}, title),
              handle ? element("span", { className: "hint" }, handle) : null,
              qualifyUsers ? null : element("code", {}, candidate.id),
              selected ? element("span", {}, "Selected") : null,
            ),
            () => selectCandidate({ ...candidate, workspaceId: page.workspaceId }),
            {
              id: `${control.id}-option-${index}`,
              role: "option",
              "aria-selected": String(selected),
              tabindex: "-1",
              className: "channel-directory-result",
            },
          );
        }),
      );
      if (activateFirst && candidates.length && document.activeElement === search) {
        activateOption(0);
      }
      status.textContent = wrongWorkspace
        ? `That ID belongs to workspace ${exactTarget.teamId}; this bot belongs to ${page.workspaceId}.`
        : candidates.length
          ? `${candidates.length} result${candidates.length === 1 ? "" : "s"}${hasNext ? " · more results may be available" : ""}`
          : !hasNext
            ? "No matches found. Try another name or paste an exact ID."
            : "No results on this page. More results may be available.";
      pagination.hidden = pageIndex === 0 && !hasNext;
      previous.disabled = pageIndex === 0;
      next.disabled = !hasNext;
    }
  }
  // Focus stays in the search box, which names the active option. A pointer press in the panel
  // would otherwise move focus, and Safari, which does not focus clicked buttons, would close the
  // panel before the click lands.
  panel.addEventListener("mousedown", (event) => event.preventDefault());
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
      } else if (retryNextPage) {
        changePage(pageIndex + 1);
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
    isCurrent: () => context.isCurrent() && boundScope === scopeOf(lookupInput()),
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
