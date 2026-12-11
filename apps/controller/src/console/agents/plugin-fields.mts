import type {
  AgentPluginCredentialSlot,
  McpDiscoveryConnection,
  InstallationCapabilities,
  PluginApprovalMode,
  PluginApprovers,
  PluginCatalogEntry,
  PluginCatalogPage,
  PluginDesiredSelection,
  PluginCatalogKind,
  PluginPolicyCapabilities,
  PluginReviewer,
  SavedAgentPluginCredentialSlot,
  PluginToolCatalogEntry,
  PluginToolPolicy,
} from "@openclaw-enterprise/contracts";
import {
  element,
  button,
  dismissOnBackdrop,
  jsonObjectDiagnostic,
  mayReturnFocus,
  patchChildren,
  revealStatus,
  setDescription,
  setHidden,
  setText,
  setUnavailable,
} from "../dom.mjs";
import { pluginLogo } from "../plugin-logo.mjs";
import type { PluginAccountSlot } from "./plugin-connection.mjs";

export type CatalogDirection = "search" | "refresh" | "next" | "previous";
export type ManagedToolDiscovery = {
  connection: McpDiscoveryConnection;
  status: "loading" | "loaded" | "error";
  tools?: readonly PluginToolCatalogEntry[];
  message?: string;
};
export type CatalogEntry = PluginCatalogEntry & {
  managedTools?: Map<string, ManagedToolDiscovery> | undefined;
  toolStatus?: "loading" | "loaded" | undefined;
  toolError?: string | undefined;
};

export type PluginFieldCatalog = (
  | { status: "idle" | "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; entries: readonly CatalogEntry[] }
) & {
  nextCursor?: string | null;
  setup?: PluginCatalogPage["setup"];
  entries?: readonly CatalogEntry[];
  knownEntries?: readonly CatalogEntry[];
  pageNumber?: number;
  hasPrevious?: boolean;
  canLoad?: boolean;
  checkingCapabilities?: boolean;
  reloadRequired?: boolean;
  access?: "denied" | "checking" | "deleting";
  canRecheck?: boolean;
  accountsAvailable?: boolean;
  message?: string;
};

export interface ApproverFieldOptions {
  label: string;
  getValue(): PluginApprovers | undefined;
  onChange(value: PluginApprovers | undefined): void;
  inheritedLabel: string;
  lazyNames?: boolean;
}

type ApproverField = HTMLElement & {
  refreshNames?(): void;
  pauseNames?(): void;
  isCurrent?(): boolean;
  setLabel?(value: string): void;
};

export interface PluginFieldsOptions {
  input: HTMLTextAreaElement;
  catalogControl?: HTMLElement;
  catalog?: PluginFieldCatalog | null;
  capabilities?:
    | (NonNullable<InstallationCapabilities["pluginCatalogs"]>[number]["pluginPolicies"] & {
        catalog?: PluginCatalogKind | undefined;
        credentialSlots?: readonly (AgentPluginCredentialSlot | SavedAgentPluginCredentialSlot)[];
      })
    | null;
  onLoadPlugins?: ((direction: CatalogDirection, query: string) => void) | null;
  onCancelDiscovery?: (() => void) | null;
  onRecheckAccess?: ((slot?: AgentPluginCredentialSlot) => void) | null;
  onLoadTools?: ((id: string, managedConnection?: McpDiscoveryConnection) => void) | null;
  savedAgent?: boolean;
  onAccountSelectionChange?: (editedSlot?: PluginAccountSlot) => void;
  renderAccountConnection?: (
    slot: PluginAccountSlot,
    stage: (sourceId: string) => boolean,
    canStage: () => boolean,
  ) => HTMLElement | null;
  saveHint?: string;
  createApproverField?: (options: ApproverFieldOptions) => ApproverField;
}

// The editor changes a freshly parsed copy; API contracts remain read-only.
type Editable<T> = { -readonly [Key in keyof T]: T[Key] };
type EditableSelection = Editable<PluginDesiredSelection>;
type Selections = Record<string, EditableSelection>;
type Tool = Omit<PluginToolCatalogEntry, "ownerId"> & { ownerId?: string };
type ManagedTools = {
  slot: AgentPluginCredentialSlot;
  sourceId: string | null;
  canDiscover: boolean;
  tools: readonly Tool[];
  toolNames: readonly string[];
};
type PolicyScope = "tools" | "toolDefaults";
type WritePolicy = <Key extends keyof PluginToolPolicy>(
  key: Key,
  value: PluginToolPolicy[Key],
) => void;
type Choice<Value extends string = string> = readonly [
  value: Value,
  label: string,
  disabled?: boolean,
  unsupportedSuffix?: boolean,
];

interface PluginTabState {
  activeId: string | null;
  query: string;
  toolQuery: string;
  serverId?: string | undefined;
  expanded: Set<string>;
}

const approvalOptions = [
  ["provider_default", "Provider default"],
  ["all_actions", "Every action"],
  ["write_actions", "Write actions"],
  ["none", "No additional approval"],
] as const satisfies readonly Choice<PluginApprovalMode>[];
const reviewerOptions = [
  ["human", "Human"],
  ["auto", "Automatic review"],
] as const satisfies readonly Choice<PluginReviewer>[];
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const validApprovers = (value: unknown): value is PluginApprovers =>
  Array.isArray(value) &&
  value.every(
    (entry) => isObject(entry) && typeof entry.channel === "string" && typeof entry.id === "string",
  );
function validToolPolicy(value: unknown, allowApprovers = false): value is PluginToolPolicy {
  return (
    isObject(value) &&
    (value.enabled === undefined || typeof value.enabled === "boolean") &&
    (value.approval === undefined || approvalOptions.some(([mode]) => mode === value.approval)) &&
    (value.reviewer === undefined || reviewerOptions.some(([mode]) => mode === value.reviewer)) &&
    (value.approvers === undefined || (allowApprovers && validApprovers(value.approvers)))
  );
}

function isEditableSelection(item: unknown): item is EditableSelection {
  return (
    isObject(item) &&
    typeof item.enabled === "boolean" &&
    (item.approvers === undefined || validApprovers(item.approvers)) &&
    (item.driverPolicy === undefined || isObject(item.driverPolicy)) &&
    (item.toolDefaults === undefined || validToolPolicy(item.toolDefaults)) &&
    (item.tools === undefined ||
      (isObject(item.tools) &&
        Object.values(item.tools).every((policy) => validToolPolicy(policy, true))))
  );
}

export function isPluginSelections(value: unknown): value is Selections {
  return isObject(value) && Object.values(value).every(isEditableSelection);
}

type AccountSlot = Pick<AgentPluginCredentialSlot, "pluginId" | "id">;

function accountEntries(selection: EditableSelection) {
  const entries = selection.driverPolicy?.servers ?? selection.driverPolicy?.credentials;
  return isObject(entries) ? entries : undefined;
}

function serverBinding(selection: EditableSelection, slot: AccountSlot) {
  const servers = selection.driverPolicy?.servers;
  const server =
    isObject(servers) && Object.hasOwn(servers, slot.id) ? servers[slot.id] : undefined;
  return isObject(server) ? server : undefined;
}

function boundAccount(selection: EditableSelection, slot: AccountSlot) {
  const server = serverBinding(selection, slot);
  // Public access is explicit. An absent binding leaves the server disconnected.
  if (server?.public) {
    return null;
  }
  return server ? server.sourceId : accountEntries(selection)?.[slot.id];
}

function selectedToolNames(selection: EditableSelection, slot: AccountSlot) {
  const names = serverBinding(selection, slot)?.toolNames;
  return Array.isArray(names) ? names.filter((id): id is string => typeof id === "string") : [];
}

function serverPolicies(selection: EditableSelection, slot: AgentPluginCredentialSlot) {
  const raw = serverBinding(selection, slot)?.tools;
  return isObject(raw)
    ? Object.fromEntries(
        Object.entries(raw).filter((entry): entry is [string, PluginToolPolicy] =>
          validToolPolicy(entry[1]),
        ),
      )
    : {};
}

// Only an explicit account selection can bind credentials to a different release.
export function bindPluginAccount(
  selection: EditableSelection,
  slot: AgentPluginCredentialSlot,
  sourceId: string | null,
) {
  const policy = selection.driverPolicy;
  const sameRelease = policy?.releaseSha256 === slot.releaseSha256;
  if (sameRelease && sourceId === boundAccount(selection, slot)) {
    return;
  }
  const field = slot.toolDiscovery ? "servers" : "credentials";
  const current = sameRelease ? policy?.[field] : undefined;
  const bindings = isObject(current) ? { ...current } : {};
  if (sourceId === null && slot.toolDiscovery) {
    bindings[slot.id] = { public: true, toolNames: [] };
  } else if (sourceId) {
    bindings[slot.id] = slot.toolDiscovery ? { sourceId, toolNames: [] } : sourceId;
  } else {
    delete bindings[slot.id];
  }
  if (Object.keys(bindings).length) {
    selection.driverPolicy = { releaseSha256: slot.releaseSha256, [field]: bindings };
  } else {
    delete selection.driverPolicy;
  }
}

function pluginIdentity(entry: CatalogEntry, heading = false) {
  const title = heading
    ? element("h3", { tabindex: "-1" }, entry.name)
    : element("span", {}, entry.name);
  const source = entry.sourceLabel;
  return element(
    heading ? "div" : "span",
    { className: "plugin-identity" },
    pluginLogo(entry.name, entry.logoUrl),
    source && !entry.name.includes(source)
      ? element(
          heading ? "div" : "span",
          {},
          title,
          element("span", { className: "plugin-source" }, source),
        )
      : title,
  );
}

function pluginBadge(entry: CatalogEntry, values: Selections | null) {
  if (entry.available === false) {
    return element("span", { className: "badge" }, "Unavailable");
  }
  if (values === null) {
    return null;
  }
  const selected = values[entry.id];
  const label = selected ? (selected.enabled ? "Enabled" : "Disabled") : "Not selected";
  return element("span", { className: "badge" }, label);
}

function catalogLink(label: string, url: string) {
  return element("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, label);
}

function unavailableMessage(entry: CatalogEntry) {
  return element(
    "p",
    { className: "hint plugin-unavailable" },
    entry.unavailableReason ?? "This plugin cannot be enabled by the selected Driver.",
    entry.unavailableHelp
      ? element(
          "span",
          {},
          " ",
          catalogLink(entry.unavailableHelp.label, entry.unavailableHelp.url),
        )
      : null,
  );
}

function setupContent(setup: NonNullable<PluginCatalogPage["setup"]>) {
  return [
    element("p", { className: "hint" }, setup.message),
    element(
      "div",
      { className: "plugin-external-links" },
      ...setup.links.map(({ label, url }) => catalogLink(label, url)),
    ),
  ];
}

export function createPluginFields({
  input,
  catalog = null,
  capabilities = null,
  catalogControl,
  onLoadPlugins = null,
  onCancelDiscovery = null,
  onRecheckAccess = null,
  onLoadTools = null,
  savedAgent = false,
  onAccountSelectionChange,
  renderAccountConnection,
  saveHint = "Changes are saved when you create the Agent.",
  createApproverField,
}: PluginFieldsOptions) {
  let disabled = false;
  let configuredOnly = false;
  // An unbound switch opens setup without granting access or changing the Agent draft.
  const pendingServers = new Map<string, Set<string>>();
  let renderedServer: string | undefined;
  let capabilitiesUnread = false;
  const tabs = [newTabState(), newTabState()] as const;
  let renderedTab: PluginTabState | null = null;
  let renderedPlugin: string | null = null;
  let renderedApprovers: { field: ApproverField; draft: string } | undefined;

  function newTabState(): PluginTabState {
    return { activeId: null, query: "", toolQuery: "", expanded: new Set() };
  }

  function tabState() {
    return tabs[configuredOnly ? 1 : 0];
  }

  function clearDetails(state: PluginTabState) {
    state.activeId = null;
    state.serverId = undefined;
    state.toolQuery = "";
    state.expanded.clear();
  }

  function rememberExpandedTools() {
    if (
      renderedTab &&
      renderedPlugin === renderedTab.activeId &&
      renderedServer === renderedTab.serverId
    ) {
      renderedTab.expanded = new Set(
        Array.from(
          detail.querySelectorAll<HTMLDetailsElement>("details[data-tool][open]"),
          (node) => node.dataset.tool,
        ).filter((id) => id !== undefined),
      );
    }
  }
  let pendingCatalogTab: "available" | "configured" | null = null;
  const search = element("input", {
    type: "search",
    id: "plugin-search",
    placeholder: "Search plugins",
    maxLength: 1024,
  });
  const searchLabel = element("label", { for: search.id }, "Search plugins");
  const status = element("p", { className: "hint", role: "status" });
  const feedback = element("p", { className: "status", "data-tone": "danger", role: "alert" });
  const policyStatus = element("p", { className: "hint", role: "status" });
  const summary = element("p", { className: "hint" });
  const list = element("div", { className: "plugin-list" });
  const detail = element("div", { className: "plugin-detail" });
  const loadPlugins = button("Load plugins", () => loadPage("refresh"), { size: "sm" });
  loadPlugins.hidden = !onLoadPlugins;
  const recheckAccess = button("Recheck access", () => onRecheckAccess?.(), { size: "sm" });
  const accessActions = element("div", { hidden: true }, recheckAccess);
  const catalogControls = element(
    "div",
    {},
    element("div", { className: "plugin-browser-status" }, status, loadPlugins),
    accessActions,
  );
  const previous = button("Previous page", () => loadPage("previous"));
  const next = button("Next page", () => loadPage("next"));
  const pagination = element("div", { className: "plugin-pagination" }, previous, next);
  // Keep unavailable catalog controls in the Tab order and link them to the
  // current status so keyboard users hear the reason (findings D796 and 2899).
  function describeCatalogControls() {
    const reason = (configuredOnly && !catalog?.reloadRequired) || catalog?.canLoad ? null : status;
    const blocked = disabled || !catalog?.canLoad || catalog?.status === "loading";
    setUnavailable(loadPlugins, blocked, reason);
    setUnavailable(previous, blocked || !catalog?.hasPrevious, reason);
    setUnavailable(next, blocked || !catalog?.nextCursor, reason);
    setUnavailable(recheckAccess, disabled || catalog?.access === "checking", status);
  }
  const available = button("Available plugins", () => {
    showConfigured(false);
    if (catalog?.canLoad && tabs[0].query.trim()) {
      loadOrWaitForCatalog();
    }
  });
  const configured = button("Configured plugins", () => showConfigured(true));
  available.setAttribute("aria-label", "Available plugins");
  available.textContent = "Available";
  configured.setAttribute("aria-label", "Configured plugins");
  configured.textContent = "Configured";
  const browser = element(
    "div",
    { className: "plugin-browser" },
    catalogControl ?? null,
    element("div", { className: "plugin-tabs" }, available, configured),
    element("div", { className: "form-field" }, searchLabel, search),
    catalogControls,
    list,
    pagination,
  );
  const workspace = element("div", { className: "plugin-workspace" }, browser, detail);
  const dialog = element("dialog", {
    className: "dialog dialog--wide dialog--framed plugin-dialog",
    "aria-labelledby": "plugin-dialog-title",
  });
  dismissOnBackdrop(dialog);
  const done = button("Done", () => dialog.close());
  const configure = button("Configure plugins", () => {
    if (disabled) {
      return;
    }
    if (!catalog?.access && !catalog?.canLoad && Object.keys(selections() ?? {}).length) {
      showConfigured(true);
    }
    dialog.showModal();
    search.focus();
    loadOrWaitForCatalog();
  });
  const setupInstructions = element("div", { className: "plugin-access-instructions" });
  const accessHelp = element(
    "div",
    { className: "plugin-access-help" },
    element(
      "p",
      { className: "hint" },
      "Catalog availability does not verify app connections or grant access. Configure credentials and app access before deployment.",
    ),
    element(
      "details",
      { className: "plugin-access-details" },
      element("summary", {}, "Access and credential setup"),
      setupInstructions,
    ),
  );
  const setupReminder = element("details", { className: "plugin-setup-reminder", hidden: true });
  dialog.append(
    element(
      "header",
      { className: "dialog-header plugin-dialog-header" },
      element(
        "div",
        { className: "plugin-dialog-heading" },
        element("h2", { id: "plugin-dialog-title" }, "Configure plugins"),
        ...(saveHint ? [element("p", {}, saveHint)] : []),
      ),
      done,
    ),
    element("div", { className: "plugin-dialog-banners" }, accessHelp, policyStatus, feedback),
    workspace,
  );
  dialog.addEventListener("close", () => {
    pendingCatalogTab = null;
    if (pendingServers.size) {
      pendingServers.clear();
      onAccountSelectionChange?.();
      render();
    }
    onCancelDiscovery?.();
    if (mayReturnFocus(dialog)) {
      configure.focus();
    }
  });
  // A search Enter must not submit a surrounding form.
  dialog.addEventListener("keydown", (event) => {
    if (
      event.key === "Enter" &&
      event.target instanceof HTMLInputElement &&
      event.target.type === "search"
    ) {
      event.preventDefault();
      if (event.target === search && !configuredOnly) {
        loadPage("refresh");
      }
    }
  });
  const json = element(
    "details",
    { className: "plugin-json" },
    element("summary", { id: `${input.id}-label` }, "Plugin selections JSON"),
    input,
  );
  input.setAttribute("aria-labelledby", `${input.id}-label`);
  const section = element(
    "section",
    { className: "plugin-fields", "aria-labelledby": "plugin-heading" },
    element("h2", { id: "plugin-heading" }, "Plugins"),
    summary,
    configure,
    setupReminder,
    json,
    dialog,
  );

  function loadPage(direction: CatalogDirection) {
    clearDetails(tabs[0]);
    onLoadPlugins?.(direction, tabs[0].query);
  }

  function loadOrWaitForCatalog() {
    if (catalog?.status !== "idle" || (configuredOnly && tabs[0].query.trim())) {
      return;
    }
    if (catalog.canLoad) {
      loadPage("refresh");
    } else {
      pendingCatalogTab =
        configuredOnly && (tabState().query || tabState().activeId) ? "configured" : "available";
    }
  }

  function showConfigured(value: boolean) {
    pendingCatalogTab = !value && pendingCatalogTab ? "available" : null;
    rememberExpandedTools();
    configuredOnly = value;
    search.value = tabState().query;
    // The local catalog supplies the package name on Configured.
    if (
      value &&
      catalog?.access !== "checking" &&
      !(catalog?.canLoad && capabilities?.catalog === "combined")
    ) {
      onCancelDiscovery?.();
    }
    render();
  }

  // Even clearing the filter is a choice to keep working in Configured.
  function keepConfigured() {
    if (configuredOnly && pendingCatalogTab) {
      pendingCatalogTab = "configured";
    }
  }

  function showPlugin(entry: CatalogEntry) {
    keepConfigured();
    if (tabState().activeId !== entry.id) {
      clearDetails(tabState());
      tabState().activeId = entry.id;
    }
    render();
    detail.querySelector("h3")?.focus();
    if (
      entry.remoteId &&
      entry.tools === null &&
      entry.toolStatus !== "loaded" &&
      !entry.toolError &&
      catalog?.canLoad
    ) {
      onLoadTools?.(entry.id);
    }
  }

  function selections(diagnostic = jsonObjectDiagnostic(input.value)) {
    // Keep the original object, including Driver-specific and unrecognized fields.
    return diagnostic.kind === "valid" && isPluginSelections(diagnostic.value)
      ? diagnostic.value
      : null;
  }

  function update(change: (values: Selections) => void) {
    const values = selections();
    if (disabled || values === null) {
      return;
    }
    change(values);
    input.value = JSON.stringify(values, null, 2);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // Look up the current selection on edit; discovery and the raw JSON editor can change it.
  function updateSelection(pluginId: string, change: (selection: EditableSelection) => void) {
    update((all) => {
      const selection = all[pluginId];
      if (selection) {
        change(selection);
      }
    });
  }

  function supportsManagedApproval() {
    return capabilities?.managedMcp?.approval.includes("all_actions");
  }

  function slotAccount(selected: EditableSelection, slot: AgentPluginCredentialSlot) {
    const current = boundAccount(selected, slot);
    const isPublic = slot.publicAccess && current === null;
    const stale =
      (isPublic || typeof current === "string") &&
      selected.driverPolicy?.releaseSha256 !== slot.releaseSha256;
    const accountsAvailable = !catalog?.access && catalog?.accountsAvailable !== false;
    const sources = accountsAvailable ? slot.sources : [];
    const boundOnly =
      savedAgent &&
      !stale &&
      typeof current === "string" &&
      "boundSourceId" in slot &&
      current === slot.boundSourceId &&
      !sources.some(({ id }) => id === current);
    return { current, isPublic, stale, accountsAvailable, sources, boundOnly };
  }

  function focusServer(id: string | undefined) {
    const state = tabState();
    if (id !== state.serverId) {
      state.serverId = id;
      state.expanded.clear();
      state.toolQuery = "";
    }
  }

  function serverSummary(selected: EditableSelection, slot: AgentPluginCredentialSlot) {
    const { current, isPublic, sources, stale, boundOnly } = slotAccount(selected, slot);
    if (current === undefined) {
      return slot.publicAccess ? "Choose access" : "Needs an account";
    }
    if (stale) {
      return "Release changed";
    }
    const account = isPublic
      ? "Public"
      : (sources.find(({ id }) => id === current)?.name ??
        (boundOnly ? "Agent access only" : "Account unavailable"));
    const count = selectedToolNames(selected, slot).length;
    return `${account} · ${count} ${count === 1 ? "tool" : "tools"}`;
  }

  function startServerSetup(slot: AgentPluginCredentialSlot) {
    const pending = pendingServers.get(slot.pluginId) ?? new Set<string>();
    pending.add(slot.id);
    pendingServers.set(slot.pluginId, pending);
  }

  function serverList(
    pluginId: string,
    selected: EditableSelection,
    slots: readonly AgentPluginCredentialSlot[],
  ) {
    const pending = pendingServers.get(pluginId);
    const checked = slots.filter((slot) => {
      if (boundAccount(selected, slot) !== undefined) {
        pending?.delete(slot.id);
        return true;
      }
      return pending?.has(slot.id);
    });
    const active = checked.find((slot) => slot.id === tabState().serverId) ?? checked[0];
    focusServer(active?.id);
    const list = element(
      "fieldset",
      { className: "plugin-servers" },
      element("legend", {}, "MCP servers"),
      element(
        "p",
        { className: "hint" },
        "Choose access and tools for each server. Turning one off clears its settings for this Agent.",
      ),
    );
    for (const [index, slot] of slots.entries()) {
      const summaryId = `${input.id}-server-${index}`;
      const name =
        slot.id === slot.label ? slot.label : slot.label.replace(/ account$/u, "") || slot.label;
      const enabled = checked.includes(slot);
      const toggle = element("input", {
        type: "checkbox",
        className: "plugin-tool-switch",
        checked: enabled,
        "aria-label": `Use ${name}`,
        ...(enabled ? { "aria-describedby": summaryId } : {}),
      });
      const configureServer = () => {
        focusServer(slot.id);
        render();
      };
      toggle.addEventListener("change", () => {
        if (toggle.checked) {
          startServerSetup(slot);
          configureServer();
          return;
        }
        // Retire sign-in now, even if the user switches the server back on.
        const unbound = pending?.delete(slot.id);
        onAccountSelectionChange?.(slot);
        if (unbound) {
          render();
        } else {
          updateSelection(pluginId, (selection) => bindPluginAccount(selection, slot, ""));
        }
      });
      list.append(
        element(
          "div",
          { className: "plugin-server" },
          toggle,
          element(
            "span",
            { className: "plugin-server-name" },
            name,
            enabled
              ? element("span", { className: "hint", id: summaryId }, serverSummary(selected, slot))
              : null,
          ),
          enabled
            ? button(slot === active ? "Editing" : "Configure", configureServer, {
                size: "sm",
                "aria-label": `Configure ${name}`,
                "aria-pressed": slot === active,
              })
            : null,
        ),
      );
    }
    return { list, active };
  }

  function managedToolPicker(
    entry: CatalogEntry,
    slot: AgentPluginCredentialSlot,
    sourceId: string | null,
    selected: EditableSelection,
    canDiscover: boolean,
  ) {
    const connection = { slot: slot.id, sourceId };
    const cached = entry.managedTools?.get(slot.id);
    const result = canDiscover && cached?.connection.sourceId === sourceId ? cached : undefined;
    const needsCatalogEntry = catalog?.knownEntries?.every((known) => known.id !== entry.id);
    const load = button("Load tools", () => onLoadTools?.(entry.id, connection), {
      "aria-label": `Load tools for ${entry.name}`,
    });
    load.dataset.discovery = "true";
    load.dataset.policyUnsupported = String(
      !canDiscover ||
        needsCatalogEntry ||
        !catalog?.canLoad ||
        catalog.status === "loading" ||
        result?.status === "loading",
    );
    const picker = element(
      "div",
      { className: "form-field" },
      element(
        "p",
        { className: "hint" },
        needsCatalogEntry && canDiscover && catalog?.canLoad
          ? "Find this plugin in Available before loading tools."
          : "Load tools from the server and select which tools this Agent can use on its next deployment.",
      ),
      load,
    );
    if (supportsManagedApproval()) {
      picker.append(
        element(
          "p",
          { className: "hint" },
          "Human approval applies to Gateway-dispatched MCP calls. Scripts can call enabled tools directly using the same connection without approval.",
        ),
      );
    }
    if (result?.status === "loading") {
      picker.append(element("p", { className: "hint", role: "status" }, "Loading tools…"));
    } else if (result?.status === "error") {
      picker.append(
        element(
          "p",
          { className: "status", "data-tone": "danger", role: "status" },
          result.message ?? "Tools could not be loaded.",
        ),
      );
    } else if (result?.status === "loaded" && !result.tools?.length) {
      picker.append(element("p", { className: "hint" }, "This server returned no tools."));
    }
    const toolNames = selectedToolNames(selected, slot);
    const discovered = result?.status === "loaded" ? (result.tools ?? []) : [];
    // MCP aliases are case-insensitive. A renamed tool needs a fresh selection
    // after the user removes the old name and its approval.
    const savedNames = new Map(toolNames.map((name) => [name.toLowerCase(), name]));
    const listed = discovered.map((tool) => {
      const saved = savedNames.get(tool.id.toLowerCase());
      return saved && saved !== tool.id
        ? {
            ...tool,
            available: false,
            unavailableReason: `Disable ${saved} before enabling ${tool.id}.`,
          }
        : tool;
    });
    const discoveredIds = new Set(listed.map((tool) => tool.id));
    const savedIds = new Set([...toolNames, ...Object.keys(serverPolicies(selected, slot))]);
    const unavailable: Tool[] = [...savedIds]
      .filter((id) => !discoveredIds.has(id))
      .map((id) => ({
        id,
        name: id,
        available: false,
        unavailableReason:
          "Discovery has not confirmed this saved tool for the current connection.",
      }));
    return {
      picker,
      managed: { slot, sourceId, canDiscover, tools: [...listed, ...unavailable], toolNames },
    };
  }

  function updateManagedTools(
    managed: ManagedTools,
    change:
      | { ids: readonly string[]; enabled: boolean }
      | { toolId: string; approval: "all_actions" | undefined },
  ) {
    const { slot, sourceId } = managed;
    updateSelection(slot.pluginId, (selection) => {
      const policy = selection.driverPolicy;
      const server = serverBinding(selection, slot);
      if (!policy || !server || boundAccount(selection, slot) !== sourceId) {
        return;
      }
      const allowed = new Set(selectedToolNames(selection, slot));
      const tools = { ...serverPolicies(selection, slot) };
      if ("enabled" in change) {
        if (change.enabled) {
          if (!managed.canDiscover || policy.releaseSha256 !== slot.releaseSha256) {
            return;
          }
          for (const id of change.ids) {
            allowed.add(id);
          }
        } else {
          for (const id of change.ids) {
            allowed.delete(id);
            delete tools[id];
          }
        }
      } else if (change.approval) {
        if (!allowed.has(change.toolId) || policy.releaseSha256 !== slot.releaseSha256) {
          return;
        }
        tools[change.toolId] = { approval: change.approval };
      } else {
        delete tools[change.toolId];
      }

      server.toolNames = [...allowed];
      if (Object.keys(tools).length) {
        server.tools = tools;
      } else {
        delete server.tools;
      }
    });
  }

  // A row switch and a bulk action both edit explicit tool choices in one draft update.
  function setToolsEnabled(
    entry: CatalogEntry,
    managed: ManagedTools | undefined,
    ids: readonly string[],
    enabled: boolean,
  ) {
    if (!ids.length) {
      return;
    }
    if (managed) {
      updateManagedTools(managed, { ids, enabled });
      return;
    }
    updateSelection(entry.id, (selection) => {
      const changes = ids.map((id) => [id, { ...selection.tools?.[id], enabled }]);
      selection.tools = { ...selection.tools, ...Object.fromEntries(changes) };
    });
  }

  function toolSelectionActions(
    entry: CatalogEntry,
    selected: EditableSelection,
    managed: ManagedTools | undefined,
  ) {
    // A saved override can outlive its catalog entry. Never grant an unconfirmed
    // name, but keep saved managed tools removable after discovery fails.
    const available = new Set(
      (managed?.tools ?? entry.tools ?? [])
        .filter((tool) => tool.available !== false)
        .map((tool) => tool.id),
    );
    const allowed = managed && new Set(managed.toolNames);
    const actions = element("div", { className: "plugin-tool-bulk" });
    function action(enabled: boolean, matches: Tool[], filtered: boolean) {
      const ids = matches
        .filter((tool) => {
          const current = allowed ? allowed.has(tool.id) : selected.tools?.[tool.id]?.enabled;
          if (enabled) {
            return entry.available !== false && available.has(tool.id) && !current;
          }
          return current !== false && (managed !== undefined || tool.available !== false);
        })
        .map((tool) => tool.id);
      const label = `${enabled ? "Enable" : "Disable"} ${filtered ? "matching" : "all"}`;
      return button(label, () => setToolsEnabled(entry, managed, ids, enabled), {
        size: "sm",
        "aria-label": label,
        "data-policy-unsupported": String(!ids.length),
        disabled: disabled || !ids.length,
      });
    }
    return {
      actions,
      refresh(matches: Tool[], filtered: boolean) {
        actions.replaceChildren(action(true, matches, filtered), action(false, matches, filtered));
      },
    };
  }

  function writeToolPolicy<Key extends keyof PluginToolPolicy>(
    pluginId: string,
    key: Key,
    value: PluginToolPolicy[Key],
    toolId?: string,
  ) {
    updateSelection(pluginId, (selection) => {
      const policy: Editable<PluginToolPolicy> = {
        ...(toolId === undefined ? selection.toolDefaults : selection.tools?.[toolId]),
      };
      if (value === undefined) {
        delete policy[key];
      } else {
        policy[key] = value;
      }
      const hasPolicy = Object.keys(policy).length > 0;
      if (toolId === undefined) {
        if (hasPolicy) {
          selection.toolDefaults = policy;
        } else {
          delete selection.toolDefaults;
        }
        return;
      }

      const tools = { ...selection.tools, [toolId]: policy };
      if (!hasPolicy) {
        delete tools[toolId];
      }
      if (Object.keys(tools).length) {
        selection.tools = tools;
      } else {
        delete selection.tools;
      }
    });
  }

  function select<Value extends string>(
    label: string,
    value: Value,
    options: readonly Choice<Value>[],
    onChange: (value: Value) => void,
    supported = true,
    toolPolicy?: keyof PluginToolPolicy,
    unsupportedLabel = "Not supported",
  ) {
    const choices: readonly Choice<Value>[] =
      !supported && capabilities && !value ? [[value, unsupportedLabel]] : options;
    const control = element(
      "select",
      { "aria-label": label },
      ...choices.map(([key, text, disabled = false, unsupportedSuffix = true]) =>
        element(
          "option",
          { value: key, disabled },
          disabled && unsupportedSuffix ? `${text} (unsupported)` : text,
        ),
      ),
    );
    if (!choices.some(([key]) => key === value)) {
      control.append(element("option", { value, disabled: true }, `${value} (unsupported)`));
    }
    if (toolPolicy) {
      control.dataset.toolControl = toolPolicy;
    }
    control.dataset.policyUnsupported = String(!supported);
    control.value = value;
    control.addEventListener("change", () => {
      const choice = choices.find(([key]) => key === control.value);
      if (supported && choice && !choice[2]) {
        onChange(choice[0]);
      }
    });
    return element("label", { className: "plugin-control" }, label, control);
  }

  function approvalSelect(
    name: string,
    value: PluginApprovalMode | undefined,
    scope: PolicyScope,
    modes: readonly PluginApprovalMode[],
    onChange: (value: PluginApprovalMode | "") => void,
    allowInheritance = true,
  ) {
    const options = approvalOptions.map(
      ([mode, label]) => [mode, label, !modes.includes(mode)] as const,
    );
    const field = select(
      "Require approval for",
      value ?? "",
      [
        [
          "",
          scope === "tools" ? "Inherit plugin policy" : "Inherit default policy",
          !allowInheritance,
        ],
        ...options,
      ],
      onChange,
      modes.length > 0,
      scope === "tools" ? "approval" : undefined,
    );
    field.querySelector("select")?.setAttribute("aria-label", `${name} require approval for`);
    return field;
  }

  function approvalHint(
    value: PluginApprovalMode | undefined,
    modes: readonly PluginApprovalMode[],
  ) {
    const unsupported = approvalOptions
      .filter(([mode]) => !modes.includes(mode))
      .map(([, label]) => label);
    if (capabilities && unsupported.length) {
      return element(
        "p",
        { className: "hint" },
        `This plugin provider does not support: ${unsupported.join(", ")}.`,
      );
    }
    return value === "write_actions" && modes.includes(value)
      ? element(
          "p",
          { className: "hint" },
          "Write actions include creating, changing, or deleting data. Actions without read-only metadata also require approval.",
        )
      : null;
  }

  function toolPolicyFields(
    name: string,
    policy: PluginToolPolicy,
    scope: PolicyScope,
    supported: PluginPolicyCapabilities[PolicyScope] | undefined,
    writePolicy: WritePolicy,
    options: {
      allowInheritance?: boolean;
      fixedReviewer?: PluginReviewer;
      reviewerDisabledReason?: string;
      reviewerDisabledLabel?: string;
    } = {},
  ) {
    const defaults = scope === "toolDefaults";
    const allowInheritance = options.allowInheritance !== false;
    const reviewers = reviewerOptions.filter(([mode]) => supported?.reviewer?.includes(mode));
    const canSelectReviewer = reviewers.length > 0 || policy.reviewer !== undefined;
    const reviewer = select(
      defaults ? `${name} default reviewer` : `${name} reviewer`,
      policy.reviewer ?? options.fixedReviewer ?? "",
      [
        ["", defaults ? "Inherit Harness reviewer" : "Inherit plugin or Harness reviewer"],
        ...reviewers,
        ...(options.fixedReviewer && !reviewers.some(([mode]) => mode === options.fixedReviewer)
          ? reviewerOptions.filter(([mode]) => mode === options.fixedReviewer)
          : []),
      ],
      (value) => writePolicy("reviewer", value || undefined),
      Boolean(capabilities) && canSelectReviewer,
      defaults ? undefined : "reviewer",
      options.reviewerDisabledLabel,
    );
    if (!canSelectReviewer && options.reviewerDisabledReason) {
      reviewer.append(element("span", { className: "hint" }, options.reviewerDisabledReason));
    }
    const approval = approvalSelect(
      name,
      policy.approval,
      scope,
      supported?.approval ?? [],
      (value) => writePolicy("approval", value || undefined),
      allowInheritance,
    );
    let defaultReviewerLabel: string | undefined;
    if (defaults && reviewers.length > 0) {
      defaultReviewerLabel =
        policy.reviewer === undefined
          ? "Harness default"
          : reviewers.find(([mode]) => mode === policy.reviewer)?.[1];
    }
    return {
      controls: element(
        "div",
        { className: "plugin-controls" },
        select(
          defaults ? `${name} tools enabled by default` : `Enable ${name}`,
          policy.enabled === undefined ? "" : String(policy.enabled),
          [
            ["", defaults ? "Inherit default policy" : "Inherit plugin policy", !allowInheritance],
            ["true", "Enabled"],
            ["false", "Disabled"],
          ],
          (value) => writePolicy("enabled", value === "" ? undefined : value === "true"),
          supported?.enabled === true,
          defaults ? undefined : "enabled",
        ),
        approval,
        reviewer,
      ),
      hint: approvalHint(policy.approval, supported?.approval ?? []),
      approval,
      reviewer,
      defaultReviewerLabel,
    };
  }

  function updateDetailDisabled(invalidSelection: boolean, retainedApprovers?: HTMLElement) {
    for (const node of detail.querySelectorAll<
      HTMLInputElement | HTMLSelectElement | HTMLButtonElement
    >("input, select, button")) {
      // The live directory owns its paging buttons, including while a lookup is pending.
      if (retainedApprovers?.contains(node)) {
        continue;
      }
      node.disabled =
        disabled ||
        (invalidSelection && node.dataset.discovery !== "true") ||
        node.dataset.policyUnsupported === "true";
    }
  }

  function renderPluginList(
    values: Selections | null,
    entries: ReadonlyMap<string, CatalogEntry>,
    catalogLoading: boolean,
  ) {
    list.setAttribute("aria-busy", String(catalogLoading));
    if (configuredOnly && values === null) {
      list.replaceChildren();
      return;
    }
    const query = configuredOnly || !onLoadPlugins ? search.value.trim().toLowerCase() : "";
    const candidates = configuredOnly
      ? Object.keys(values ?? {})
          .map((id) => entries.get(id))
          .filter((entry) => entry !== undefined)
      : (catalog?.entries ?? []);
    const visible = candidates
      .filter((entry) =>
        [entry.name, entry.id, entry.description, entry.sourceLabel].some((text) =>
          text?.toLowerCase().includes(query),
        ),
      )
      .sort(
        (a, b) =>
          Number(a.available === false) - Number(b.available === false) ||
          a.name.localeCompare(b.name),
      );
    const rows = visible.map((entry, index) => {
      // Two publications can share a name and version. Show the distinguishing suffix only then.
      const duplicate =
        visible[index - 1]?.name === entry.name || visible[index + 1]?.name === entry.name;
      const name = duplicate ? entry.name + " · " + entry.id.slice(-8) : entry.name;
      const item = button(pluginIdentity({ ...entry, name }), () => showPlugin(entry), {
        className: "plugin-list-item",
        "aria-label": name,
        "aria-current": String(tabState().activeId === entry.id),
      });
      const source = item.querySelector(".plugin-source");
      if (source) {
        source.id = `${input.id}-plugin-source-${index}`;
        setDescription(item, source.id, true);
      }
      const badge = pluginBadge(entry, values);
      if (badge) {
        badge.id = `${input.id}-plugin-badge-${index}`;
        item.append(badge);
        setDescription(item, badge.id, true);
      }
      const reasonId = `${input.id}-plugin-unavailable-${index}`;
      setDescription(item, reasonId, entry.available === false);
      return element(
        "div",
        { className: "plugin-list-row", "data-plugin-id": entry.id },
        item,
        entry.available === false
          ? element(
              "button",
              {
                type: "button",
                className: "plugin-unavailable-trigger",
                "aria-label": `Why ${entry.name} is unavailable`,
                popovertarget: reasonId,
              },
              element("span", { "aria-hidden": "true" }, "i"),
            )
          : null,
        entry.available === false
          ? element(
              "div",
              { id: reasonId, className: "plugin-unavailable-popover", popover: "auto" },
              unavailableMessage(entry),
            )
          : null,
      );
    });
    const focused = document.activeElement;
    const focusedRow = focused?.closest<HTMLElement>(".plugin-list-row");
    const focusedSelector = [".plugin-list-item", ".plugin-unavailable-trigger"].find((selector) =>
      focused?.matches(selector),
    );
    const focusedId = focusedRow?.parentElement === list ? focusedRow.dataset.pluginId : null;
    list.replaceChildren(...rows);
    if (focusedId !== null && focusedSelector) {
      rows
        .find((row) => row.dataset.pluginId === focusedId)
        ?.querySelector<HTMLButtonElement>(focusedSelector)
        ?.focus({ preventScroll: true });
    }
    if (!visible.length && !catalogLoading && (configuredOnly || !catalog?.checkingCapabilities)) {
      list.append(
        element(
          "p",
          { className: "muted" },
          query
            ? "No matching plugins on this page."
            : configuredOnly
              ? "No plugins configured. Choose Available plugins to add one."
              : catalog?.status === "ready"
                ? "No plugins were returned."
                : !catalog?.canLoad
                  ? "To add a plugin by ID, choose Done and edit Plugin selections JSON."
                  : "Load plugins to browse available choices.",
        ),
      );
    }
  }

  function createPluginToolRow({
    entry,
    tool,
    selected,
    managed,
    expanded,
    retained,
    defaultReviewer,
    defaultReviewerLabel,
    hasDefaultReviewers,
    hasToolReviewers,
  }: {
    entry: CatalogEntry;
    tool: Tool;
    selected: EditableSelection | null | undefined;
    managed: ManagedTools | undefined;
    expanded: boolean;
    retained: HTMLDetailsElement | undefined;
    defaultReviewer: HTMLLabelElement | null;
    defaultReviewerLabel: string | undefined;
    hasDefaultReviewers: boolean;
    hasToolReviewers: boolean;
  }) {
    const savedTool =
      selected && managed
        ? serverPolicies(selected, managed.slot)[tool.id]
        : selected?.tools?.[tool.id];
    const savedPolicy = selected === null ? null : (savedTool ?? {});
    const managedEnabled = managed?.toolNames.includes(tool.id) ?? false;
    let badgeText: string | null;
    if (tool.available === false) {
      badgeText = "Unavailable";
    } else if (savedPolicy === null) {
      badgeText = null;
    } else if (Object.keys(savedPolicy).length) {
      badgeText = "Overrides";
    } else if (managed) {
      badgeText = managedEnabled ? "Enabled" : "Disabled";
    } else {
      badgeText = "Inherits defaults";
    }
    // Keep the pressed control connected and bind its handlers to the current policy.
    const summary = retained?.querySelector(":scope > summary") ?? element("summary");
    const heading =
      retained?.querySelector(".plugin-tool-heading") ??
      element("span", { className: "plugin-tool-heading" });
    const actions =
      retained?.querySelector(".plugin-tool-actions") ??
      element("span", { className: "plugin-tool-actions" });
    if (retained) {
      for (const hint of summary.querySelectorAll(".plugin-id, .plugin-tool-description")) {
        hint.remove();
      }
    } else {
      summary.append(heading, actions);
    }
    patchChildren(heading, [
      element("strong", {}, tool.name),
      badgeText === null ? null : element("span", { className: "badge" }, badgeText),
    ]);
    const enabledOverride =
      savedPolicy === null
        ? null
        : (retained?.querySelector<HTMLInputElement>("input.plugin-tool-switch") ??
          element("input", {
            type: "checkbox",
            className: "plugin-tool-switch",
            "data-tool-control": "switch",
          }));
    patchChildren(actions, [
      element(
        "span",
        { className: "button button--sm plugin-tool-policy-action" },
        savedPolicy === null ? "Details" : "Tool policy",
      ),
      enabledOverride,
    ]);
    if (tool.name !== tool.id) {
      actions.before(element("code", { className: "hint plugin-id" }, tool.id));
    }
    if (tool.description) {
      actions.before(
        element("span", { className: "hint plugin-tool-description" }, tool.description),
      );
    }
    const row = element(
      "fieldset",
      {
        className: "plugin-tool",
        "data-tool": tool.id,
        disabled: !selected?.enabled || (!managed && tool.available === false),
      },
      element("legend", {}, tool.name),
      tool.description
        ? element("p", { className: "hint plugin-tool-full-description" }, tool.description)
        : null,
      tool.available === false
        ? element(
            "p",
            { className: "hint" },
            tool.unavailableReason ?? "This tool is unavailable to this service account.",
          )
        : null,
      tool.ownerId ? element("p", { className: "hint" }, `Provided by ${tool.ownerId}`) : null,
    );
    const toolDetails =
      retained ??
      element("details", { className: "plugin-tool-row", "data-tool": tool.id }, summary);
    toolDetails.toggleAttribute("data-tool-unavailable", tool.available === false);
    if (retained) {
      retained.querySelector(":scope > fieldset")?.remove();
    }
    toolDetails.append(row);
    toolDetails.open = expanded;
    toolDetails.ontoggle = null;
    if (savedPolicy === null || !enabledOverride) {
      return toolDetails;
    }

    const supportsHumanApproval = supportsManagedApproval();
    const policy: PluginToolPolicy = managed
      ? {
          enabled: managedEnabled,
          ...(supportsHumanApproval && { approval: savedPolicy.approval ?? "none" }),
        }
      : savedPolicy;
    const supported = managed
      ? {
          enabled: tool.available !== false || managedEnabled,
          approval: capabilities?.managedMcp?.approval ?? [],
          reviewer: [],
        }
      : capabilities?.tools;
    const writeTool: WritePolicy = (key, value) => {
      if (key === "enabled" && typeof value === "boolean") {
        if (!value || tool.available !== false) {
          setToolsEnabled(entry, managed, [tool.id], value);
        }
      } else if (!managed) {
        writeToolPolicy(entry.id, key, value, tool.id);
      } else if (key === "approval" && managedEnabled) {
        if (value === undefined || value === "none" || value === "all_actions") {
          updateManagedTools(managed, {
            toolId: tool.id,
            approval: value === "all_actions" ? value : undefined,
          });
        }
      }
    };
    const reviewerAtPluginScope = !managed && selected && !hasToolReviewers && hasDefaultReviewers;
    const fields = toolPolicyFields(tool.name, policy, "tools", supported, writeTool, {
      allowInheritance: !managed,
      ...(reviewerAtPluginScope &&
        selected.enabled &&
        tool.available !== false &&
        defaultReviewerLabel !== undefined && { reviewerDisabledLabel: defaultReviewerLabel }),
      ...(managed && policy.approval === "all_actions" && { fixedReviewer: "human" as const }),
      reviewerDisabledReason:
        managed && supportsHumanApproval
          ? "Human approval is the only supported reviewer."
          : hasDefaultReviewers
            ? "Set the reviewer for all tools in plugin policies."
            : "Reviewer selection is not supported for this plugin.",
    });
    if (managed && supportsHumanApproval && !managedEnabled) {
      const control = fields.approval.querySelector("select");
      if (control) {
        control.dataset.policyUnsupported = "true";
      }
      fields.approval.append(
        element("span", { className: "hint" }, "Enable this tool to configure approval."),
      );
    }
    if (reviewerAtPluginScope) {
      fields.controls.append(
        button(
          "Set reviewer for all tools",
          () => defaultReviewer?.querySelector("select")?.focus(),
          { "data-tool-control": "reviewer-jump" },
        ),
      );
    }
    row.append(fields.controls);
    if (fields.hint) {
      row.append(fields.hint);
    }
    const toolApprovers =
      !managed && createApproverField && capabilities?.approvers?.tools === true
        ? createApproverField({
            label: `${tool.name} tool approvers`,
            getValue: () => selections()?.[entry.id]?.tools?.[tool.id]?.approvers,
            onChange: (approvers) => writeTool("approvers", approvers),
            inheritedLabel: "Inherit plugin approvers",
            lazyNames: true,
          })
        : null;
    if (toolApprovers) {
      row.append(toolApprovers);
    }
    if (managed && !managedEnabled && savedTool) {
      row.append(
        button("Remove saved policy", () =>
          updateManagedTools(managed, { toolId: tool.id, approval: undefined }),
        ),
      );
    }
    enabledOverride.setAttribute("aria-label", `${tool.name} enabled override`);
    enabledOverride.title = managed
      ? "Enable this tool"
      : "Tool enabled override: a dash inherits plugin policy";
    enabledOverride.defaultChecked = policy.enabled === true;
    enabledOverride.checked = policy.enabled === true;
    enabledOverride.indeterminate = !managed && policy.enabled === undefined;
    enabledOverride.dataset.policyUnsupported = String(
      !selected?.enabled ||
        (managed ? !supported?.enabled : tool.available === false || !supported?.enabled),
    );
    enabledOverride.onclick = (event) => event.stopPropagation();
    enabledOverride.onchange = () => writeTool("enabled", enabledOverride.checked);
    toolDetails.ontoggle = () => {
      if (toolDetails.open) {
        toolApprovers?.refreshNames?.();
      } else {
        toolApprovers?.pauseNames?.();
      }
    };
    if (toolDetails.open) {
      toolApprovers?.refreshNames?.();
    }
    return toolDetails;
  }

  function canRecheckAccounts(slot: AgentPluginCredentialSlot) {
    return (
      dialog.open &&
      !disabled &&
      catalog?.canRecheck === true &&
      !catalog.access &&
      tabState().activeId === slot.pluginId &&
      selections()?.[slot.pluginId]?.enabled === true &&
      capabilities?.credentialSlots?.includes(slot) === true &&
      slot.toolDiscovery &&
      slot.sources.length === 0
    );
  }

  function render(focusRefusal = false, previousCatalog?: PluginFieldCatalog | null) {
    rememberExpandedTools();
    const active = document.activeElement;
    const hadDialogFocus = focusRefusal && dialog.open && dialog.contains(active);
    const focused = active?.getAttribute("aria-label");
    const focusedSelection =
      focused === "Filter tools" && active instanceof HTMLInputElement
        ? ([active.selectionStart, active.selectionEnd] as const)
        : null;
    const focusedPlugin = active?.closest<HTMLElement>(".plugin-card")?.dataset.plugin;
    const focusedTool = active?.closest<HTMLElement>("[data-tool]")?.dataset.tool;
    const focusedHeading = active?.matches(".plugin-detail h3");
    const focusedBack = active?.matches(".plugin-back");
    // Discovery can rename the plugin while its Enable checkbox has focus.
    const enableSelector = ".plugin-controls > .plugin-toggle > input:enabled";
    const focusedEnable = !focusRefusal && active?.matches(enableSelector);
    const focusedToolDisclosure = active?.matches(".plugin-tool-row > summary");
    const focusedToolControl = active?.getAttribute("data-tool-control");
    const focusedToolSwitch = focusedToolControl === "switch";
    const pressedSwitchTop =
      focusedToolSwitch && active?.matches(":active:hover")
        ? active.getBoundingClientRect().top
        : undefined;
    const diagnostic = jsonObjectDiagnostic(input.value);
    const values = selections(diagnostic);
    for (const id of pendingServers.keys()) {
      if (!values?.[id]?.enabled) {
        pendingServers.delete(id);
      }
    }
    const catalogLoading = !configuredOnly && catalog?.status === "loading";
    const reloadRequired = catalog?.reloadRequired === true;
    // Recovery controls must stay visible when a narrow layout shows only the detail pane.
    const controlsParent = reloadRequired ? dialog : browser;
    const controlsMoved = catalogControls.parentElement !== controlsParent;
    const focusedCatalogControl = controlsMoved
      ? [loadPlugins, recheckAccess].find((control) => control === active)
      : undefined;
    if (controlsMoved) {
      controlsParent.insertBefore(catalogControls, reloadRequired ? workspace : list);
    }
    // Live regions are written only when their text changes, so a redraw (tool details arriving)
    // does not make screen readers announce the same words again (finding 1890).
    setText(
      policyStatus,
      capabilities || capabilitiesUnread || catalog?.checkingCapabilities
        ? ""
        : "This installation does not support plugin policy editing. You can browse plugins; existing settings are preserved.",
    );
    const hasDefaultReviewers = Boolean(capabilities?.toolDefaults.reviewer?.length);
    const hasToolReviewers = Boolean(capabilities?.tools.reviewer?.length);
    if (values === null) {
      const problem =
        diagnostic.kind === "valid"
          ? "Fix Plugin selections JSON to use the controls. Check plugin enablement and tool policies."
          : diagnostic.message;
      setText(feedback, `${problem} Your JSON has been kept.`);
      json.open = true;
    } else {
      setText(feedback, "");
    }
    const entries = new Map(
      (catalog?.knownEntries ?? catalog?.entries ?? []).map((entry) => [entry.id, entry]),
    );
    for (const id of Object.keys(values ?? {})) {
      if (!entries.has(id)) {
        entries.set(id, { id, name: id, tools: null });
      }
    }
    const availableIds = new Set(
      (catalog?.status === "ready"
        ? catalog.entries
        : (catalog?.knownEntries ?? catalog?.entries ?? [])
      ).map((entry) => entry.id),
    );
    if (tabs[0].activeId && !availableIds.has(tabs[0].activeId)) {
      clearDetails(tabs[0]);
    }
    if (tabs[1].activeId && !Object.hasOwn(values ?? {}, tabs[1].activeId)) {
      clearDetails(tabs[1]);
    }
    const samePlugin = renderedTab === tabState() && renderedPlugin === tabState().activeId;
    const currentCard = samePlugin
      ? detail.querySelector<HTMLDivElement>(":scope > .plugin-card")
      : null;
    const previousApprovers = renderedApprovers;
    renderedApprovers = undefined;
    let retainedApprovers: ApproverField | undefined;
    let approverSlot: HTMLElement | undefined;
    renderedTab = tabState();
    renderedPlugin = renderedTab.activeId;
    const open = renderedTab.expanded;
    let statusText =
      catalog?.message ??
      "Enter a service account token with the Codex harness to discover plugins. Existing selections remain in JSON.";
    status.classList.toggle("plugin-loading", catalogLoading);
    if (catalogLoading || (reloadRequired && catalog?.status === "loading")) {
      statusText = tabs[0].query.trim() ? "Searching plugins…" : "Loading available plugins…";
    } else if (catalog?.status === "ready") {
      const entryCount = catalog.entries.length;
      statusText = `Page ${catalog.pageNumber ?? 1} · ${entryCount} plugin${entryCount === 1 ? "" : "s"}`;
    }
    loadPlugins.hidden = (configuredOnly && !reloadRequired) || !onLoadPlugins;
    accessActions.hidden = !catalog?.access || !catalog.canRecheck || !onRecheckAccess;
    recheckAccess.textContent =
      catalog?.access === "checking" ? "Checking access…" : "Recheck access";
    pagination.hidden = configuredOnly || !onLoadPlugins;
    available.setAttribute("aria-pressed", String(!configuredOnly));
    configured.setAttribute("aria-pressed", String(configuredOnly));
    const count = values === null ? null : Object.keys(values).length;
    const setup = catalog?.setup;
    accessHelp.hidden = !setup;
    // Keep the reminder in place while the draft is unreadable.
    if (!setup || count !== null) {
      setupReminder.hidden = !setup || count === 0;
    }
    setupInstructions.replaceChildren(...(setup ? setupContent(setup) : []));
    setupReminder.replaceChildren(
      element("summary", {}, "Check plugin access and credentials before deployment"),
      ...(setup ? setupContent(setup) : []),
    );
    summary.textContent =
      count === null
        ? "Fix Plugin selections JSON to see which plugins are configured."
        : `${count} plugin${count === 1 ? "" : "s"} configured. Select plugins and set their tool policies.`;
    searchLabel.textContent = configuredOnly ? "Filter configured plugins" : "Search plugins";
    search.placeholder = searchLabel.textContent;
    if (configuredOnly && !reloadRequired) {
      if (count !== null) {
        statusText = `${count} configured plugin${count === 1 ? "" : "s"}`;
      } else if (catalog?.access || catalog?.status === "error" || catalog?.canLoad === false) {
        statusText = catalog.message ?? "";
      } else {
        statusText = "Choose Done, then edit Plugin selections JSON.";
      }
    }
    setText(status, statusText);
    describeCatalogControls();
    workspace.dataset.showDetails = String(tabState().activeId !== null);
    renderPluginList(values, entries, catalogLoading);
    const activeId = tabState().activeId;
    const entry = activeId === null ? undefined : entries.get(activeId);
    if (entry) {
      const selected = values?.[entry.id];
      let defaultReviewer: HTMLLabelElement | null = null;
      let defaultReviewerLabel: string | undefined;
      let details = element(
        "div",
        {
          className: "plugin-card",
          "data-plugin": entry.id,
        },
        button(
          "Back to plugins",
          () => {
            clearDetails(tabState());
            render();
            search.focus();
          },
          { className: "plugin-back", "data-discovery": "true" },
        ),
        element(
          "div",
          { className: "plugin-detail-header" },
          pluginIdentity(entry, true),
          pluginBadge(entry, values),
        ),
        element("p", { className: "hint plugin-id" }, entry.id),
        entry.description ? element("p", { className: "hint" }, entry.description) : null,
        element(
          "div",
          { className: "plugin-external-links" },
          entry.websiteUrl ? catalogLink("Website", entry.websiteUrl) : null,
          entry.privacyPolicyUrl ? catalogLink("Privacy policy", entry.privacyPolicyUrl) : null,
          entry.termsOfServiceUrl ? catalogLink("Terms of service", entry.termsOfServiceUrl) : null,
        ),
        entry.available === false ? unavailableMessage(entry) : null,
      );
      const credentialSlots =
        capabilities?.credentialSlots?.filter((slot) => slot.pluginId === entry.id) ?? [];
      const hasManagedTools = credentialSlots.some((slot) => slot.toolDiscovery);
      if (selected) {
        const enabled = element("input", {
          type: "checkbox",
          checked: selected.enabled,
          "aria-label": `Enable ${entry.name}`,
        });
        enabled.addEventListener("change", () =>
          updateSelection(entry.id, (selection) => {
            selection.enabled = enabled.checked;
            if (!enabled.checked && credentialSlots.length) {
              delete selection.driverPolicy;
            }
          }),
        );
        const actionsId = `${input.id}-plugin-actions`;
        details.append(
          element(
            "div",
            { className: "plugin-controls" },
            element("label", { className: "plugin-toggle" }, enabled, "Enable plugin"),
            element(
              "button",
              {
                type: "button",
                className: "button button--sm plugin-actions-trigger",
                popovertarget: actionsId,
              },
              "More actions",
            ),
            element(
              "div",
              { id: actionsId, className: "menu plugin-actions", popover: "auto" },
              button(`Remove ${entry.name}`, () =>
                update((all) => {
                  delete all[entry.id];
                }),
              ),
            ),
          ),
        );
      }
      if (hasManagedTools && entry.selectableWithoutTools !== undefined) {
        details.append(
          element("h4", {}, entry.selectableWithoutTools ? "Skills and remote MCP" : "Remote MCP"),
          element(
            "p",
            { className: "hint" },
            entry.selectableWithoutTools
              ? "Skills work without a connection. Enable tools on any server you want this Agent to use."
              : "Select at least one tool across the plugin’s servers before deployment.",
          ),
        );
      }
      let managedTools: ManagedTools | undefined;
      const multipleServers = hasManagedTools && credentialSlots.length > 1;
      if (selected?.enabled) {
        let slots = credentialSlots;
        if (multipleServers) {
          const { list, active } = serverList(entry.id, selected, credentialSlots);
          details.append(list);
          slots = active ? [active] : [];
        }
        for (const slot of slots) {
          const serverUrl =
            slot.recipient?.mode === "mcp_discovery" ? slot.recipient.serverUrl : slot.serverUrl;
          if (serverUrl) {
            details.append(element("p", { className: "hint" }, element("code", {}, serverUrl)));
          }
          const savedDigest = selected.driverPolicy?.releaseSha256;
          const { current, isPublic, stale, accountsAvailable, sources, boundOnly } = slotAccount(
            selected,
            slot,
          );
          const emptyChoice = slot.publicAccess
            ? "Leave server disconnected"
            : "Install without an account";
          const options: Choice[] = [
            ["", multipleServers ? "Choose access" : emptyChoice],
            ...(slot.publicAccess ? [["public", "Public (no credentials)"] as const] : []),
            ...sources.map(({ id, name }) => [id, name] as const),
          ];
          if (boundOnly && typeof current === "string") {
            options.push([current, "Current account (Agent access only)", true, false]);
          } else if (!savedAgent && !accountsAvailable && !stale && typeof current === "string") {
            options.push([current, current, true, false]);
          }
          if (stale) {
            options.push(["stale", "Release changed — select an account again", true]);
          }
          const canStage = () => {
            const active = selections()?.[entry.id];
            return (
              active?.enabled === true &&
              (!multipleServers ||
                current !== undefined ||
                pendingServers.get(entry.id)?.has(slot.id) === true) &&
              boundAccount(active, slot) === current &&
              active.driverPolicy?.releaseSha256 === savedDigest
            );
          };
          const setAccount = (sourceId: string | null) => {
            if (!canStage()) {
              return false;
            }
            updateSelection(entry.id, (selection) => bindPluginAccount(selection, slot, sourceId));
            return true;
          };
          details.append(
            select(
              slot.label,
              stale ? "stale" : isPublic ? "public" : typeof current === "string" ? current : "",
              options,
              (value) => {
                // Clearing access keeps the editor open. The server switch closes it.
                if (multipleServers && !value) {
                  startServerSetup(slot);
                }
                onAccountSelectionChange?.(slot);
                setAccount(value === "public" ? null : value);
              },
              accountsAvailable,
              undefined,
              savedAgent ? undefined : "No account selected",
            ),
          );
          if (!isPublic && accountsAvailable && !stale && renderAccountConnection) {
            const connection = renderAccountConnection(slot, setAccount, canStage);
            if (connection) {
              details.append(connection);
            }
          }
          if (boundOnly) {
            details.append(
              element(
                "p",
                { className: "hint" },
                `This Agent retains access to its bound account.${slot.toolDiscovery ? " It can use that grant to load tools." : ""} You need credential access to select this account for another binding.`,
              ),
            );
          } else if (
            !isPublic &&
            accountsAvailable &&
            !sources.length &&
            (!slot.publicAccess || catalog?.canRecheck)
          ) {
            const canRecheck = catalog?.canRecheck && slot.toolDiscovery && onRecheckAccess;
            details.append(
              element(
                "p",
                { className: "hint" },
                savedAgent
                  ? "No compatible, ready credential is available to both you and this Agent."
                  : "No compatible, ready credential is available to you.",
              ),
            );
            if (canRecheck) {
              details.append(
                element(
                  "p",
                  { className: "hint" },
                  "After access is restored, recheck accounts. Then load plugins and tools again.",
                ),
              );
              const action = button(
                "Recheck accounts",
                () => {
                  if (action.isConnected) {
                    canRecheck(slot);
                  }
                },
                { size: "sm", "aria-label": `Recheck accounts for ${slot.label}` },
              );
              action.dataset.recheckAccounts = "";
              details.append(action);
            }
          }
          if (
            slot.toolDiscovery &&
            current === undefined &&
            (slot.publicAccess || sources.length)
          ) {
            const hint = slot.publicAccess
              ? "Choose Public (no credentials) to load tools without connecting an account."
              : "Select an account to load tools.";
            details.append(element("p", { className: "hint" }, hint));
          }
          if (slot.toolDiscovery && (isPublic || typeof current === "string")) {
            const canDiscover =
              !reloadRequired &&
              !stale &&
              (isPublic
                ? accountsAvailable
                : boundOnly || sources.some(({ id }) => id === current));
            const sourceId = typeof current === "string" ? current : null;
            const discovery = managedToolPicker(entry, slot, sourceId, selected, canDiscover);
            details.append(discovery.picker);
            managedTools = discovery.managed;
          }
        }
      }
      // Configured can open before discovery finishes or after a catalog refusal.
      const enablementOnly =
        entry.policyScope === "enablement_only" ||
        capabilities?.policyScopeByPlugin?.[entry.id] === "enablement_only";
      if (selected && !multipleServers) {
        const managedToolsHint = "Each connected server has its own list of allowed tools.";
        const policyDefaultsSupported = !enablementOnly && !hasManagedTools;
        const defaults = policyDefaultsSupported ? (selected.toolDefaults ?? {}) : {};
        const writeDefault: WritePolicy = (key, value) => writeToolPolicy(entry.id, key, value);
        const fields = toolPolicyFields(
          entry.name,
          defaults,
          "toolDefaults",
          policyDefaultsSupported ? capabilities?.toolDefaults : undefined,
          writeDefault,
          policyDefaultsSupported
            ? {}
            : { reviewerDisabledReason: "Plugin defaults are not supported for this plugin." },
        );
        defaultReviewer = fields.reviewer;
        defaultReviewerLabel = fields.defaultReviewerLabel;
        details.append(
          element(
            "fieldset",
            { className: "plugin-tool", disabled: !selected.enabled },
            element("legend", {}, "Plugin policies"),
            element(
              "p",
              { className: "hint" },
              hasManagedTools
                ? managedToolsHint
                : enablementOnly
                  ? "Enable plugin controls whether the next deployment includes this plugin."
                  : "Approval applies to current and future actions unless a tool overrides it. Reviewer selects who reviews; automatic review may deny a call.",
            ),
            fields.controls,
            policyDefaultsSupported ? fields.hint : null,
          ),
        );
        if (
          policyDefaultsSupported &&
          createApproverField &&
          capabilities?.approvers?.plugin === true
        ) {
          const label = `${entry.name} plugin approvers`;
          const eligible =
            savedAgent &&
            dialog.open &&
            !disabled &&
            !focusRefusal &&
            catalog?.canLoad &&
            (catalog.status === "loading" || catalog.status === "ready") &&
            !catalog.access &&
            !catalog.checkingCapabilities &&
            !reloadRequired &&
            selected.enabled &&
            entry.available !== false &&
            !entry.toolError;
          // Only discovery redrew the same saved draft. Leave its directory connected so
          // the lookup, selection and native edit continue under their original owner.
          if (
            eligible &&
            previousCatalog &&
            previousApprovers &&
            previousApprovers.draft === input.value &&
            previousApprovers.field.parentElement === currentCard &&
            previousApprovers.field.isConnected &&
            !previousApprovers.field.closest("[inert]") &&
            previousApprovers.field.isCurrent?.() &&
            previousApprovers.field.setLabel
          ) {
            previousApprovers.field.setLabel(label);
            retainedApprovers = previousApprovers.field;
            renderedApprovers = previousApprovers;
            approverSlot = element("div");
            details.append(approverSlot);
          } else {
            const field = createApproverField({
              label,
              getValue: () => selections()?.[entry.id]?.approvers,
              onChange: (approvers) =>
                updateSelection(entry.id, (selection) => {
                  if (approvers === undefined) {
                    delete selection.approvers;
                  } else {
                    selection.approvers = approvers;
                  }
                }),
              inheritedLabel: "Inherit Agent default approvers",
            });
            details.append(field);
            if (eligible) {
              renderedApprovers = { field, draft: input.value };
            }
          }
        }
        const driverFields: HTMLElement[] = [];
        const properties = capabilities?.driverPolicySchema.properties;
        for (const [key, schema] of Object.entries(
          policyDefaultsSupported && isObject(properties) ? properties : {},
        )) {
          if (!isObject(schema)) {
            continue;
          }
          let values: readonly (boolean | string)[];
          if (schema.type === "boolean") {
            values = [true, false];
          } else if (
            schema.type === "string" &&
            Array.isArray(schema.enum) &&
            schema.enum.every((value: unknown): value is string => typeof value === "string")
          ) {
            values = schema.enum;
          } else {
            continue;
          }
          // JSON tokens preserve value types and keep an empty string distinct from inheritance.
          const options: Choice[] = values.map((value) => {
            let label: string;
            if (typeof value === "boolean") {
              label = value ? "Enabled" : "Disabled";
            } else {
              label = value === "" ? "Empty string" : value.replaceAll("_", " ");
            }
            return [JSON.stringify(value), label];
          });
          const current = selected.driverPolicy?.[key];
          const field = select(
            `${entry.name} ${typeof schema.title === "string" ? schema.title : key}`,
            current === undefined ? "" : JSON.stringify(current),
            [["", "Inherit default policy"], ...options],
            (token) => {
              updateSelection(entry.id, (selection) => {
                const driverPolicy = { ...selection.driverPolicy };
                if (token === "") {
                  delete driverPolicy[key];
                } else {
                  const value = values.find((value) => JSON.stringify(value) === token);
                  if (value === undefined) {
                    return;
                  }
                  driverPolicy[key] = value;
                }
                if (Object.keys(driverPolicy).length) {
                  selection.driverPolicy = driverPolicy;
                } else {
                  delete selection.driverPolicy;
                }
              });
            },
          );
          if (typeof schema.description === "string" && schema.description) {
            const description = element("span", { className: "hint" }, schema.description);
            description.id = `${input.id}-driver-policy-${driverFields.length}`;
            field.querySelector("select")?.setAttribute("aria-describedby", description.id);
            field.append(description);
          }
          driverFields.push(field);
        }
        if (enablementOnly || driverFields.length) {
          details.append(
            element(
              "fieldset",
              { className: "plugin-tool", disabled: !selected.enabled },
              element("legend", {}, "Driver policy"),
              enablementOnly
                ? element(
                    "p",
                    { className: "hint" },
                    "Driver-specific settings are not supported for this plugin.",
                  )
                : element("div", { className: "plugin-controls" }, ...driverFields),
            ),
          );
        }
      } else if (!selected && values !== null) {
        const add = button(`Add ${entry.name}`, () =>
          update((all) => {
            all[entry.id] = { enabled: true };
          }),
        );
        add.dataset.policyUnsupported = String(
          !capabilities ||
            entry.available === false ||
            (entry.remoteId &&
              entry.tools === null &&
              !(entry.selectableWithoutTools && entry.toolStatus === "loaded")),
        );
        details.append(add);
      }
      // An override can outlive the tool in the Driver catalog. Show its saved ID in either case.
      const tools = new Map<string, Tool>();
      if (managedTools) {
        for (const tool of managedTools.tools) {
          tools.set(tool.id, tool);
        }
      } else if (!enablementOnly && !hasManagedTools) {
        for (const tool of entry.tools ?? []) {
          tools.set(tool.id, tool);
        }
        for (const id of Object.keys(selected?.tools ?? {})) {
          if (!tools.has(id)) {
            tools.set(id, { id, name: id });
          }
        }
      }
      if (enablementOnly && !hasManagedTools) {
        details.append(
          element("h4", {}, "Tools"),
          element(
            "p",
            { className: "hint" },
            "Per-tool policies are not supported for this plugin.",
          ),
        );
      }
      if (!hasManagedTools && entry.toolStatus === "loading") {
        details.append(
          element("p", { className: "hint plugin-loading", role: "status" }, "Loading tools…"),
        );
      } else if (!hasManagedTools && entry.tools === null && (!enablementOnly || entry.remoteId)) {
        if (!enablementOnly) {
          details.append(
            element(
              "p",
              { className: "hint" },
              "Tool list unavailable. Existing tool overrides are preserved; this does not mean the plugin has no tools.",
            ),
          );
        }
        if (entry.selectableWithoutTools && entry.toolStatus === "loaded") {
          details.append(
            element(
              "p",
              { className: "hint" },
              "This catalog does not list tools. Runtime startup checks the selected plugin and its access.",
            ),
          );
        } else if (onLoadTools && entry.remoteId) {
          details.append(
            element(
              "p",
              { className: "hint" },
              "Load tools to check this plugin before selecting it.",
            ),
          );
          const load = button(
            entry.toolError ? `Retry tools for ${entry.name}` : `Load tools for ${entry.name}`,
            () => onLoadTools(entry.id),
          );
          load.dataset.discovery = "true";
          load.dataset.policyUnsupported = String(
            !catalog?.canLoad || catalog?.status === "loading",
          );
          details.append(load);
        }
      } else if (!enablementOnly && !hasManagedTools && tools.size === 0) {
        details.append(element("p", { className: "hint" }, "No tools listed for this plugin."));
      }
      if (entry.toolError && entry.toolStatus !== "loading") {
        details.append(
          element(
            "p",
            // A status, not an alert: the pane is rebuilt on every redraw (search typing, say),
            // and an alert would be announced again each time.
            { className: "status", "data-tone": "danger", role: "status" },
            entry.toolError,
          ),
        );
      }
      const matchesTool = (tool: Tool, query: string) =>
        [tool.name, tool.description ?? "", tool.id].some((value) =>
          value.toLowerCase().includes(query),
        );
      const toolRows: [Tool, HTMLDetailsElement][] = [];
      const bulk =
        selected?.enabled && (managedTools || capabilities?.tools.enabled)
          ? toolSelectionActions(entry, selected, managedTools)
          : undefined;
      const toolFilterStatus = element("div", { role: "status" });
      const filterTools = () => {
        const query = tabState().toolQuery.toLowerCase();
        let firstMatch: HTMLDetailsElement | undefined;
        const visibleTools: Tool[] = [];
        for (const [tool, row] of toolRows) {
          const matches = matchesTool(tool, query);
          setHidden(row, !matches);
          if (matches) {
            firstMatch ??= row;
            visibleTools.push(tool);
          }
        }
        bulk?.refresh(visibleTools, !!query);
        const showNoMatches = toolRows.length > 0 && !firstMatch;
        // Keep the empty live region in place without adding hint spacing.
        toolFilterStatus.classList.toggle("hint", showNoMatches);
        setText(
          toolFilterStatus,
          showNoMatches ? "No matching tools. Change or clear the filter." : "",
        );
        return firstMatch;
      };
      if (tools.size) {
        const filter = element("input", {
          type: "search",
          "aria-label": "Filter tools",
          placeholder: "Filter tools",
          "data-discovery": "true",
          value: tabState().toolQuery,
        });
        // A bulk edit redraws the card. Keep the filtered list at the same scroll position.
        if (
          filter.value &&
          currentCard &&
          (focusedSelection || active?.closest(".plugin-tool-bulk"))
        ) {
          details.style.minBlockSize = currentCard.style.minBlockSize;
        }
        let previousResult: Element | undefined;
        filter.addEventListener("input", () => {
          tabState().toolQuery = filter.value;
          const paneTop = detail.getBoundingClientRect().top + detail.clientTop;
          const paneBottom = paneTop + detail.clientHeight;
          const field = filter.getBoundingClientRect();
          const visible =
            document.activeElement === filter && field.top >= paneTop && field.bottom <= paneBottom;
          // Keep the pane's scroll position when rows below the field disappear.
          const offset = detail.scrollTop;
          details.style.minBlockSize =
            visible && filter.value && offset > 0 ? `calc(100% + ${offset}px)` : "";
          const result = filterTools() ?? toolFilterStatus;
          const changed = result !== previousResult;
          previousResult = filter.value ? result : undefined;
          if (!visible || !changed) {
            return;
          }
          // Reveal a new result only if the field and its focus ring can stay in view.
          const feedback = result.querySelector(".plugin-tool-heading") ?? result;
          const shift = Math.ceil(feedback.getBoundingClientRect().bottom - paneBottom);
          if (shift <= 0) {
            return;
          }
          const { outlineWidth, outlineOffset } = getComputedStyle(filter);
          const ring = Math.max(
            0,
            Number.parseFloat(outlineWidth) + Number.parseFloat(outlineOffset),
          );
          if (shift + ring <= field.top - paneTop) {
            detail.scrollTop += shift;
          }
        });
        const heading = element("h4", {}, `Tools (${tools.size})`);
        details.append(
          bulk
            ? element("div", { className: "plugin-tool-header" }, heading, bulk.actions)
            : heading,
        );
        if (values !== null) {
          details.append(
            element(
              "p",
              { className: "hint" },
              managedTools
                ? supportsManagedApproval()
                  ? "Enabling all tools can allow writes. Disabling a tool clears its approval setting. Use Tool policy to set approval."
                  : "Enabling all tools can allow writes. Per-tool approval is not supported."
                : "A dash inherits plugin enablement. Use Tool policy to set approval overrides or restore inheritance.",
            ),
          );
        }
        details.append(element("div", { className: "form-field" }, filter, toolFilterStatus));
      }
      // A sibling's lookup keeps this entry unchanged. Our own lookup can
      // replace it, but the pressed tool must still be in the returned catalog.
      const previousEntry = (previousCatalog?.knownEntries ?? previousCatalog?.entries)?.find(
        (item) => item.id === entry.id,
      );
      const sameEntry = previousEntry === entry;
      const finishedLoading =
        previousEntry?.toolStatus === "loading" && entry.toolStatus === "loaded";
      const pressCard =
        (sameEntry || finishedLoading) &&
        !entry.toolError &&
        entry.available !== false &&
        !hasManagedTools &&
        !disabled &&
        !focusRefusal &&
        !catalog?.access &&
        !reloadRequired
          ? currentCard
          : null;
      const pressed =
        (focusedToolDisclosure ||
          (focusedToolSwitch &&
            active?.matches(":enabled") &&
            selected?.enabled &&
            capabilities?.tools.enabled)) &&
        focusedPlugin === entry.id &&
        pressCard?.contains(active) &&
        active?.matches(":active")
          ? active.closest<HTMLDetailsElement>(
              ".plugin-tool-row:not([hidden], [data-tool-unavailable])",
            )
          : null;
      // Chromium cancels the click if the pressed control leaves the document.
      const pressedTool = pressed && focusedTool ? tools.get(focusedTool) : undefined;
      const retained =
        pressedTool &&
        (sameEntry || entry.tools?.some((tool) => tool === pressedTool)) &&
        pressedTool.available !== false &&
        matchesTool(pressedTool, tabState().toolQuery.toLowerCase())
          ? pressed
          : null;
      // Pressing the label text need not focus its checkbox. Keep both connected
      // only while the same enabled control still edits the same plugin.
      const pressedEnable =
        !retained &&
        dialog.open &&
        credentialSlots.length === 0 &&
        catalog?.status === "ready" &&
        catalog.canLoad !== false &&
        previousCatalog?.status === "ready" &&
        previousCatalog.canLoad !== false &&
        !previousCatalog.access &&
        !previousCatalog.reloadRequired &&
        previousEntry?.available !== false &&
        !previousEntry?.toolError &&
        pressCard?.dataset.plugin === entry.id
          ? pressCard.querySelector<HTMLInputElement>(
              ":scope > .plugin-controls > .plugin-toggle:active > input:enabled",
            )
          : null;
      const pressedControls =
        pressedEnable &&
        pressedEnable.checked === selected?.enabled &&
        !pressedEnable.closest("[hidden], [inert]") &&
        pressedEnable.checkVisibility({ visibilityProperty: true })
          ? pressedEnable.closest<HTMLElement>(".plugin-controls")
          : null;
      const nextControls =
        pressedControls && details.querySelector(":scope > .plugin-controls:has(> .plugin-toggle)");
      const kept = retained ?? (nextControls && pressedControls);
      if ((kept || retainedApprovers) && currentCard) {
        for (const child of [...currentCard.children]) {
          if (child !== kept && child !== retainedApprovers) {
            child.remove();
          }
        }
        let before = currentCard.firstElementChild;
        for (const child of [...details.children]) {
          if (child === nextControls && kept) {
            // Both actions read the current selection by plugin ID.
            patchChildren(kept, [...child.childNodes]);
            before = kept.nextElementSibling;
          } else if (child === approverSlot && retainedApprovers) {
            before = retainedApprovers.nextElementSibling;
          } else {
            currentCard.insertBefore(child, before);
          }
        }
        currentCard.style.minBlockSize = "";
        details = currentCard;
      }
      let insertBefore = retained;
      for (const tool of tools.values()) {
        const keep = tool.id === focusedTool ? retained : null;
        const toolDetails = createPluginToolRow({
          entry,
          tool,
          selected: values === null ? null : selected,
          managed: managedTools,
          expanded: open.has(tool.id),
          retained: keep ?? undefined,
          defaultReviewer,
          defaultReviewerLabel,
          hasDefaultReviewers,
          hasToolReviewers,
        });
        toolRows.push([tool, toolDetails]);
        if (keep) {
          insertBefore = null;
        } else {
          details.insertBefore(toolDetails, insertBefore);
        }
      }
      filterTools();
      if (details !== currentCard) {
        detail.replaceChildren(details);
      }
    } else if (configuredOnly && values === null) {
      detail.replaceChildren();
    } else {
      detail.replaceChildren(
        element(
          "p",
          { className: "muted plugin-detail-empty" },
          "Choose a plugin to configure its policies and tools.",
        ),
      );
    }
    renderedServer = renderedTab.serverId;
    if (previousApprovers && !retainedApprovers) {
      previousApprovers.field.pauseNames?.();
    }
    updateDetailDisabled(values === null, retainedApprovers);
    if (active?.hasAttribute("data-recheck-accounts") && catalog?.access === "checking") {
      recheckAccess.focus();
    } else if (active === recheckAccess && accessActions.hidden && !focusRefusal) {
      [loadPlugins, detail.querySelector<HTMLElement>("h3"), search, done]
        .find(
          (control) =>
            control?.checkVisibility({ visibilityProperty: true }) &&
            !control.matches(":disabled, [aria-disabled='true']"),
        )
        ?.focus();
    } else if (focusedCatalogControl) {
      if (
        !focusRefusal &&
        (focusedCatalogControl.closest("[hidden]") || (!reloadRequired && tabState().activeId))
      ) {
        (detail.querySelector("h3") ?? search).focus();
      } else {
        focusedCatalogControl.focus();
      }
    } else if ((focusedHeading || focusedBack) && focusedPlugin === tabState().activeId) {
      detail.querySelector<HTMLElement>(focusedBack ? ".plugin-back" : "h3")?.focus();
    } else if (focusedEnable && focusedPlugin === tabState().activeId) {
      const control = detail.querySelector<HTMLInputElement>(enableSelector);
      if (
        control?.checkVisibility({ visibilityProperty: true }) &&
        !control.closest("[hidden], [inert]")
      ) {
        control.focus();
      }
    } else if (
      (focused || focusedToolDisclosure || focusedToolControl) &&
      !retainedApprovers?.contains(active)
    ) {
      // Discovery can change a tool's name while one of its controls has focus.
      const selector = focusedToolDisclosure
        ? ".plugin-tool-row:not([hidden]) > summary"
        : focusedToolControl
          ? "input.plugin-tool-switch:enabled, .plugin-tool-row[open] [data-tool-control]:enabled"
          : "[aria-label]";
      const control = [...detail.querySelectorAll<HTMLElement>(selector)].find(
        (node) =>
          node.closest<HTMLElement>(".plugin-card")?.dataset.plugin === focusedPlugin &&
          node.closest<HTMLElement>("[data-tool]")?.dataset.tool === focusedTool &&
          (focusedToolControl
            ? node.dataset.toolControl === focusedToolControl &&
              !node.closest("[hidden], [inert]") &&
              node.checkVisibility({ visibilityProperty: true })
            : focusedToolDisclosure || node.getAttribute("aria-label") === focused),
      );
      // A changed row height can move the pressed switch out from under the pointer.
      if (pressedSwitchTop !== undefined && control && control === active) {
        detail.scrollTop += control.getBoundingClientRect().top - pressedSwitchTop;
      }
      if (active?.closest(".plugin-tool-bulk") && !control?.matches(":enabled")) {
        // Revoking the last saved tool after failed discovery removes the filter too.
        (
          detail.querySelector<HTMLInputElement>('input[aria-label="Filter tools"]') ??
          detail.querySelector("h3")
        )?.focus();
      } else {
        control?.focus();
      }
      if (focusedSelection && control instanceof HTMLInputElement && control.type === "search") {
        control.setSelectionRange(...focusedSelection);
      }
    }
    // Use the refusal as a fallback only when the redraw leaves no usable dialog focus.
    const restored = document.activeElement;
    if (
      hadDialogFocus &&
      dialog.open &&
      (!dialog.contains(restored) ||
        restored?.matches(":disabled") ||
        !restored?.checkVisibility({ visibilityProperty: true }))
    ) {
      revealStatus(status, dialog);
    }
  }
  input.addEventListener("input", (event) => {
    if (event.isTrusted) {
      pendingServers.clear();
    }
    onAccountSelectionChange?.();
    render();
  });
  search.addEventListener("input", () => {
    keepConfigured();
    tabState().query = search.value;
    if (configuredOnly || !onLoadPlugins) {
      render();
      return;
    }
    loadPage("search");
  });
  render();
  return {
    section,
    refresh: () => render(),
    toolSelectionProblem() {
      const values = selections();
      for (const entry of catalog?.knownEntries ?? []) {
        const selection = values?.[entry.id];
        if (!selection?.enabled || entry.selectableWithoutTools !== false) {
          continue;
        }
        const hasTool = capabilities?.credentialSlots?.some(
          (slot) =>
            slot.pluginId === entry.id &&
            slot.toolDiscovery &&
            selectedToolNames(selection, slot).length > 0,
        );
        if (!hasTool) {
          return `Select at least one tool for ${entry.name}.`;
        }
      }
    },
    hasBoundAccounts() {
      return Object.entries(selections() ?? {}).some(([pluginId, selection]) => {
        if (!selection.enabled) {
          return false;
        }
        return Object.keys(accountEntries(selection) ?? {}).some((id) => {
          const sourceId = boundAccount(selection, { pluginId, id });
          return typeof sourceId === "string" && sourceId.length > 0;
        });
      });
    },
    setDisabled(value: boolean) {
      disabled = value;
      if (value) {
        renderedApprovers?.field.pauseNames?.();
        renderedApprovers = undefined;
      }
      // The selections JSON stays readable, focusable and copyable; the rest goes inert.
      for (const child of section.children) {
        if (child !== json) {
          child.toggleAttribute("inert", value);
        }
      }
      input.readOnly = value;
      configure.disabled = value;
      describeCatalogControls();
      updateDetailDisabled(selections() === null);
    },
    canRecheckAccounts,
    resetSearch() {
      // Discovery calls this when credentials or the provider change.
      pendingServers.clear();
      onAccountSelectionChange?.();
      for (const state of tabs) {
        clearDetails(state);
        state.query = "";
      }
      search.value = "";
      render();
    },
    // `unread` says the capabilities read failed, so nothing is known about Installation support;
    // the owner shows why (finding 2538).
    setCapabilities(
      value: NonNullable<PluginFieldsOptions["capabilities"]> | null,
      unread = false,
    ) {
      capabilities = value;
      capabilitiesUnread = value === null && unread;
      render();
    },
    setCatalog(value: PluginFieldCatalog, transition?: "refusal") {
      const previousCatalog = catalog;
      const resumeSearch = !configuredOnly && !catalog?.canLoad && tabs[0].query.trim() !== "";
      const load =
        dialog.open &&
        value.canLoad &&
        value.status === "idle" &&
        (pendingCatalogTab !== null || resumeSearch);
      catalog = value;
      if (load) {
        const keepTab = pendingCatalogTab === "configured";
        pendingCatalogTab = null;
        if (keepTab) {
          render();
        } else {
          showConfigured(false);
        }
        loadOrWaitForCatalog();
      } else {
        // The first catalog page can insert setup guidance above the focused draft control.
        // Keep its place only if the keyboard reader still had it in view when the reply arrived.
        const focused =
          savedAgent && !dialog.open && setupReminder.hidden && value.setup
            ? section.parentElement?.querySelector(":focus-visible")
            : null;
        const before = focused?.getBoundingClientRect();
        render(transition === "refusal", previousCatalog);
        if (
          focused &&
          before &&
          before.top >= 0 &&
          before.bottom <= window.innerHeight &&
          !setupReminder.hidden &&
          focused === document.activeElement
        ) {
          const moved = focused.getBoundingClientRect().top - before.top;
          if (moved) {
            window.scrollBy({ top: moved, behavior: "instant" });
          }
        }
      }
    },
  };
}
