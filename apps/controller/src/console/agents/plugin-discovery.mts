import type {
  AgentPluginCredentialSlot,
  McpDiscoveryConnection,
  Namespace,
  PluginCatalogEntry,
  PluginCatalogPage,
} from "@openclaw-enterprise/contracts";
import { type RequestOptions, requestFailure } from "../api-client.mjs";
import {
  type CatalogDirection,
  type CatalogEntry,
  type ManagedToolDiscovery,
  type PluginFieldCatalog,
  type PluginFieldsOptions,
  createPluginFields,
} from "./plugin-fields.mjs";
import { withRequestId } from "../dom.mjs";
import { describeFailure, namespacePath } from "./list.mjs";

export interface PluginDiscoveryContext {
  namespaceId: string;
  namespace?: Namespace | undefined;
  installationAdmin?: boolean | null;
  // Discovery is a read-only POST. The view owner uses this flag when deciding whether to retain it.
  request(path: string, options?: RequestOptions & { readOnly?: true }): Promise<unknown>;
  isCurrent(): boolean;
  onExpired(): void;
}

export const PLUGIN_CREDENTIAL_REQUIRED =
  "Choose a compatible account Credential Source to browse plugins.";

type Message = string | (() => string);
const managedAccessAdvice =
  "Tool discovery requires Agent edit access and permission to use the selected credential. Choose Recheck access.";

type CatalogRequest = { cursor?: string; q?: string } | { pluginId: string };
type DiscoveryRetryAction = "Load plugins" | "Load tools" | "Retry tools";
type DiscoveryEntry = CatalogEntry & { retryAfterConflict?: true | undefined };

interface PluginDiscoveryOptions extends Pick<
  PluginFieldsOptions,
  | "input"
  | "catalogControl"
  | "saveHint"
  | "createApproverField"
  | "onAccountSelectionChange"
  | "renderAccountConnection"
  | "savedAgent"
> {
  context: PluginDiscoveryContext;
  canDiscover(): boolean;
  isCheckingCapabilities?(): boolean;
  isPending(): boolean;
  unavailableMessage: Message;
  catalogPath?: string;
  // Create Agent adds the discovery credential. An existing Agent's path identifies its saved one.
  requestBody(body: CatalogRequest): unknown;
  onCatalogPage?(page: PluginCatalogPage): void;
  onCatalogRetired?(): void;
  applyRecheckedCapabilities?(response: unknown): boolean;
  deniedMessage: Message;
  unsupportedMessage?: string;
}

function isDiscoveryConflict(error: ReturnType<typeof requestFailure>) {
  return error.status === 409 && error.code === "RESOURCE_CONFLICT";
}

function discoveryConflictMessage(action: DiscoveryRetryAction) {
  return `Plugin discovery could not finish with the current setup. Choose ${action} to try again.`;
}

function discoveryError(
  error: ReturnType<typeof requestFailure>,
  deniedMessage: Message,
  unsupportedMessage: string,
  retryAction: DiscoveryRetryAction,
  publicTools = false,
) {
  if (isDiscoveryConflict(error)) {
    return withRequestId(discoveryConflictMessage(retryAction), error.requestId);
  }
  if (error.status === 403) {
    return typeof deniedMessage === "function" ? deniedMessage() : deniedMessage;
  }
  if (error.status === 501) {
    return unsupportedMessage;
  }
  const reasons: Record<string, string> = {
    PLUGIN_DISCOVERY_CREDENTIALS_REJECTED: publicTools
      ? "This server rejected public access. Choose an account to load tools."
      : "The credential was rejected or cannot access plugins. Check its permissions.",
    PLUGIN_DISCOVERY_RATE_LIMITED: "The plugin service rate limit was reached. Try again later.",
    PLUGIN_DISCOVERY_UNAVAILABLE:
      "The plugin service is unavailable. Check the server's plugin service access and retry.",
    PLUGIN_DISCOVERY_INVALID_RESPONSE:
      "The plugin service returned an unsupported response. Retry or contact your operator.",
  };
  const reason = error.code ? reasons[error.code] : undefined;
  // A rate limit the API itself answered says how long to wait (finding 2538).
  const fallback =
    error.status === 429
      ? describeFailure(error)
      : publicTools
        ? "Public tools could not be loaded. Try again."
        : "Plugins could not be loaded. Check the credential and retry.";
  return withRequestId(reason ?? fallback, error.requestId);
}

function withManagedTools(entry: DiscoveryEntry, result: ManagedToolDiscovery): DiscoveryEntry {
  return {
    ...entry,
    managedTools: new Map(entry.managedTools).set(result.connection.slot, result),
  };
}

export function createPluginDiscovery({
  context,
  input,
  canDiscover,
  isCheckingCapabilities = () => false,
  isPending,
  unavailableMessage,
  catalogControl,
  saveHint,
  catalogPath = `${namespacePath(context.namespaceId)}/agents/plugins`,
  requestBody,
  onCatalogPage,
  onCatalogRetired,
  applyRecheckedCapabilities,
  deniedMessage,
  unsupportedMessage = "This Installation's Plugin Driver does not offer catalog browsing. You can edit configured selections or JSON, or ask an operator to select a catalog-capable Driver.",
  createApproverField,
  onAccountSelectionChange,
  renderAccountConnection,
  savedAgent,
}: PluginDiscoveryOptions) {
  let generation = 0;
  let prefetched = false;
  let catalogAccountsAvailable = false;
  let searchTimer: number | undefined;
  let requests = new AbortController();
  // Keep the managed recovery path available after clearing the active refusal.
  let managedRecovery = false;
  let currentRefusal: string | undefined;
  const retryAccessAdvice = () => currentRefusal ?? managedAccessAdvice;
  let catalog: Pick<
    PluginFieldCatalog,
    "status" | "message" | "nextCursor" | "setup" | "reloadRequired" | "access"
  > = {
    status: "idle",
    nextCursor: null,
  };
  const canLoad = () => !catalog.access && canDiscover();
  const entries = new Map<string, DiscoveryEntry>();
  let pageIds: string[] = [];
  let cursors: (string | null)[] = [null];
  let query = "";
  let pageIndex = 0;
  const fields = createPluginFields({
    input,
    catalog: catalogSnapshot(),
    ...(catalogControl && { catalogControl }),
    ...(saveHint !== undefined ? { saveHint } : {}),
    ...(createApproverField ? { createApproverField } : {}),
    ...(onAccountSelectionChange ? { onAccountSelectionChange } : {}),
    ...(renderAccountConnection ? { renderAccountConnection } : {}),
    ...(savedAgent ? { savedAgent: true } : {}),
    onLoadPlugins: (direction, q) => {
      if (direction === "search") {
        scheduleSearch(q);
      } else {
        void loadCatalog(direction, q);
      }
    },
    onCancelDiscovery: cancel,
    ...(applyRecheckedCapabilities && { onRecheckAccess: (slot) => void recheckAccess(slot) }),
    onLoadTools: (id, connection) => void loadTools(id, connection),
  });

  function catalogSnapshot(): PluginFieldCatalog {
    const available = canLoad();
    const statusMessage = available
      ? "Load plugins. Your plugin selections stay unchanged."
      : unavailableMessage;
    return {
      ...catalog,
      entries: pageIds.map((id) => entries.get(id)).filter((entry) => entry !== undefined),
      knownEntries: [...entries.values()],
      pageNumber: pageIndex + 1,
      hasPrevious: pageIndex > 0,
      canLoad: available,
      accountsAvailable: !!savedAgent || catalogAccountsAvailable,
      // Keep the check with its availability result during a policy-only redraw.
      checkingCapabilities: isCheckingCapabilities(),
      canRecheck:
        managedRecovery &&
        (available || catalog.access === "denied" || catalog.access === "checking"),
      message:
        catalog.message ?? (typeof statusMessage === "function" ? statusMessage() : statusMessage),
    };
  }

  function render(transition?: "refusal") {
    fields.setCatalog(catalogSnapshot(), transition);
  }

  function update() {
    render();
    // Background prefetch must leave a retained search alone until the picker uses it.
    if (!query && !prefetched && catalog.status === "idle" && canLoad()) {
      if (!context.isCurrent() || isPending()) {
        return;
      }
      prefetched = true;
      scheduleSearch("");
    }
  }

  function invalidateRequests() {
    generation += 1;
    clearTimeout(searchTimer);
    searchTimer = undefined;
    requests.abort();
    requests = new AbortController();
    for (const [id, entry] of entries) {
      if (entry.toolStatus === "loading") {
        entries.set(id, { ...entry, toolStatus: undefined });
      }
      for (const [slot, result] of entry.managedTools ?? []) {
        if (result.status === "loading") {
          entry.managedTools?.delete(slot);
        }
      }
    }
  }

  function invalidateHostedDetails(failedId: string, message: string) {
    // Hosted details share the catalog binding. Keep row identities for manual retry and
    // discard old tool data, including results that were still in flight at the conflict.
    invalidateRequests();
    for (const { id, name, remoteId, managedTools } of entries.values()) {
      if (remoteId) {
        const toolError = id === failedId ? message : discoveryConflictMessage("Retry tools");
        entries.set(id, {
          id,
          name,
          remoteId,
          managedTools,
          tools: null,
          toolError,
          retryAfterConflict: true,
        });
      }
    }
    render();
  }

  function resetCatalogPage(state: typeof catalog = { status: "idle", nextCursor: null }) {
    pageIds = [];
    cursors = [null];
    pageIndex = 0;
    catalog = state;
  }

  function retireDiscovery(
    error: ReturnType<typeof requestFailure>,
    managed?: McpDiscoveryConnection,
  ) {
    const deleting = savedAgent && error.status === 409 && error.code === "AGENT_DELETING";
    if (!deleting && error.status !== 403) {
      return false;
    }
    // In Create, a managed tool refusal can be specific to the selected account.
    if (managed && !savedAgent) {
      return false;
    }
    if (deleting) {
      retireCatalog(
        withRequestId(
          "Plugin discovery is unavailable while this Agent is being deleted.",
          error.requestId,
        ),
        "deleting",
      );
    } else if (managed || managedRecovery) {
      managedRecovery = true;
      currentRefusal = withRequestId(
        managed?.sourceId === null
          ? "Tool discovery requires Agent edit access. Choose Recheck access."
          : managedAccessAdvice,
        error.requestId,
      );
      retireCatalog(retryAccessAdvice(), "denied");
    } else {
      catalogAccountsAvailable = false;
      onCatalogRetired?.();
      const denial = typeof deniedMessage === "function" ? deniedMessage() : deniedMessage;
      retireCatalog(withRequestId(`${denial} Choose Load plugins to try again.`, error.requestId));
    }
    render("refusal");
    return true;
  }

  function retireCatalog(message: string, access?: PluginFieldCatalog["access"]) {
    invalidateRequests();
    entries.clear();
    resetCatalogPage({
      status: "error",
      nextCursor: null,
      reloadRequired: true,
      message,
      ...(access && { access }),
    });
  }

  async function recheckAccess(slot?: AgentPluginCredentialSlot) {
    if (!applyRecheckedCapabilities || !managedRecovery || !context.isCurrent() || isPending()) {
      return;
    }
    if (slot ? !fields.canRecheckAccounts(slot) : catalog.access !== "denied") {
      return;
    }

    retireCatalog("Checking plugin access and account eligibility.", "checking");
    render();
    const current = generation;
    const isCurrent = () => context.isCurrent() && current === generation;
    try {
      const response = await context.request(`${catalogPath}/capabilities`, {
        signal: requests.signal,
      });
      if (!isCurrent()) {
        return;
      }
      if (applyRecheckedCapabilities(response)) {
        currentRefusal = undefined;
        delete catalog.access;
        catalog.message =
          "Access rechecked. Choose Load plugins to discover available plugins again.";
      } else {
        catalog.access = "denied";
        catalog.message = `${retryAccessAdvice()} Plugin capabilities could not be confirmed for this setup.`;
      }
    } catch (cause) {
      if (!isCurrent()) {
        return;
      }
      const error = requestFailure(cause);
      if (error.status === 401) {
        context.onExpired();
      } else if (!((error.status === 409 || !currentRefusal) && retireDiscovery(error))) {
        catalog.access = "denied";
        catalog.message = `${retryAccessAdvice()} ${withRequestId("Access could not be rechecked.", error.requestId)}`;
      }
    } finally {
      if (isCurrent()) {
        render();
      }
    }
  }

  function cancel() {
    const pending = searchTimer !== undefined || catalog.status === "loading";
    invalidateRequests();
    if (catalog.access === "checking") {
      catalog.access = "denied";
      catalog.message = retryAccessAdvice();
    }
    if (pending) {
      resetCatalogPage(
        catalog.reloadRequired
          ? { ...catalog, status: "error" }
          : { status: "idle", nextCursor: null, setup: catalog.setup },
      );
    }
    render();
  }

  function scheduleSearch(q: string) {
    query = q.trim();
    if (catalog.access) {
      return;
    }
    if (catalog.reloadRequired) {
      // Keep the recovery action explicit while still retaining the latest query.
      cancel();
      return;
    }
    // Invalidate on input, before the delay, so an older response cannot fill this query.
    invalidateRequests();
    resetCatalogPage({ status: "idle", nextCursor: null, setup: catalog.setup });
    if (context.isCurrent() && canLoad() && !isPending()) {
      catalog.status = "loading";
      searchTimer = setTimeout(() => {
        // A form submission or tab change can prevent this deferred read from starting.
        // Release the loading state so reopening a retained tab can load its catalog.
        if (!context.isCurrent() || isPending()) {
          prefetched = false;
          cancel();
          return;
        }
        void loadCatalog("refresh", query);
      }, 300);
    }
    render();
  }

  function reset() {
    // A catalog belongs to one entered credential; late responses cannot restore it.
    invalidateRequests();
    entries.clear();
    prefetched = false;
    catalogAccountsAvailable = false;
    onCatalogRetired?.();
    query = "";
    fields.resetSearch();
    resetCatalogPage();
    update();
  }

  async function loadCatalog(
    direction: Exclude<CatalogDirection, "search"> = "refresh",
    q = query,
  ) {
    const search = q.trim();
    const queryChanged = search !== query;
    if (
      !context.isCurrent() ||
      !canLoad() ||
      isPending() ||
      (catalog.status === "loading" && searchTimer === undefined && !queryChanged)
    ) {
      return;
    }
    if (queryChanged) {
      query = search;
      resetCatalogPage(catalog.reloadRequired ? catalog : undefined);
    }
    let nextPageIndex = pageIndex;
    let cursor = cursors[nextPageIndex];
    if (direction === "next") {
      if (!catalog.nextCursor) {
        return;
      }
      nextPageIndex += 1;
      cursor = catalog.nextCursor;
    } else if (direction === "previous") {
      if (nextPageIndex === 0) {
        return;
      }
      nextPageIndex -= 1;
      cursor = cursors[nextPageIndex];
    }
    // Every page change invalidates in-flight details; the service owns page boundaries.
    invalidateRequests();
    const active = generation;
    catalog = { ...catalog, status: "loading" };
    render();
    try {
      const page = (await context.request(catalogPath, {
        method: "POST",
        readOnly: true,
        signal: requests.signal,
        body: requestBody({
          ...(cursor ? { cursor } : {}),
          ...(query ? { q: query } : {}),
        }),
      })) as PluginCatalogPage;
      if (!context.isCurrent() || active !== generation) {
        return;
      }
      for (const entry of page.plugins) {
        entries.set(entry.id, entry);
      }
      catalogAccountsAvailable = true;
      onCatalogPage?.(page);
      pageIds = page.plugins.map((entry) => entry.id);
      cursors = [...cursors.slice(0, nextPageIndex), cursor ?? null];
      pageIndex = nextPageIndex;
      catalog = { status: "ready", nextCursor: page.nextCursor, setup: page.setup };
      return page;
    } catch (cause) {
      if (!context.isCurrent() || active !== generation) {
        return;
      }
      const error = requestFailure(cause);
      if (error.status === 401) {
        context.onExpired();
        return;
      }
      if (retireDiscovery(error)) {
        return;
      }
      if (isDiscoveryConflict(error)) {
        entries.clear();
        resetCatalogPage({ status: "error", nextCursor: null, reloadRequired: true });
      }
      catalog = {
        ...catalog,
        status: "error",
        message: discoveryError(error, deniedMessage, unsupportedMessage, "Load plugins"),
      };
    } finally {
      if (context.isCurrent() && active === generation) {
        render();
      }
    }
  }

  async function loadTools(id: string, connection?: McpDiscoveryConnection) {
    const entry = entries.get(id);
    if (
      !context.isCurrent() ||
      !canLoad() ||
      isPending() ||
      catalog.status === "loading" ||
      !entry
    ) {
      return;
    }
    const publicTools = connection?.sourceId === null;
    const pending: ManagedToolDiscovery | undefined = connection && {
      connection,
      status: "loading",
    };
    if (pending) {
      entries.set(id, withManagedTools(entry, pending));
    } else {
      if (!entry.remoteId || entry.toolStatus === "loading") {
        return;
      }
      entries.set(id, {
        ...entry,
        toolStatus: "loading",
        toolError: entry.retryAfterConflict ? entry.toolError : undefined,
      });
    }
    const active = generation;
    const currentEntry = () => {
      const current = entries.get(id);
      return context.isCurrent() &&
        active === generation &&
        (pending
          ? current?.managedTools?.get(pending.connection.slot) === pending
          : current?.remoteId === entry.remoteId)
        ? current
        : undefined;
    };
    render();
    try {
      const detail = (await context.request(`${catalogPath}/details`, {
        method: "POST",
        readOnly: true,
        signal: requests.signal,
        body: connection
          ? { ...(requestBody({ pluginId: id }) as object), managedConnection: connection }
          : requestBody({ pluginId: entry.remoteId! }),
      })) as PluginCatalogEntry | null | undefined;
      const current = currentEntry();
      if (!current) {
        return;
      }
      if (detail?.id !== id) {
        throw Object.assign(new Error("Plugin details do not match the selected plugin."), {
          code: "PLUGIN_DISCOVERY_INVALID_RESPONSE",
        });
      }
      entries.set(
        id,
        pending
          ? withManagedTools(current, { ...pending, status: "loaded", tools: detail.tools ?? [] })
          : {
              ...current,
              ...detail,
              toolStatus: "loaded",
              toolError: undefined,
              retryAfterConflict: undefined,
            },
      );
    } catch (cause) {
      if (!context.isCurrent() || active !== generation) {
        return;
      }
      const error = requestFailure(cause);
      // A newer account replaces the result marker, but the refusal can apply to the Agent.
      if (retireDiscovery(error, connection)) {
        return;
      }
      const current = currentEntry();
      if (!current) {
        return;
      }
      if (error.status === 401) {
        context.onExpired();
        return;
      }
      const message = discoveryError(
        error,
        publicTools
          ? "You do not have permission to load public tools."
          : pending
            ? "Tool discovery requires Agent edit access and permission to use the selected credential."
            : deniedMessage,
        publicTools
          ? "Public tool discovery is unavailable for this connection."
          : pending
            ? "Authenticated tool discovery is unavailable for this connection."
            : unsupportedMessage,
        pending ? "Load tools" : "Retry tools",
        publicTools,
      );
      if (!pending && isDiscoveryConflict(error)) {
        invalidateHostedDetails(id, message);
        return;
      }
      entries.set(
        id,
        pending
          ? withManagedTools(current, { ...pending, status: "error", message })
          : { ...current, toolStatus: undefined, toolError: message },
      );
    } finally {
      if (context.isCurrent() && active === generation) {
        render();
      }
    }
  }

  return { fields, reset, update, refreshCatalog: () => loadCatalog("refresh") };
}
