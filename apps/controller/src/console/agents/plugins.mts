import type {
  Agent,
  SavedAgentPluginCredentialSlot,
  AgentRevision,
  Configuration,
  InstallationCapabilities,
  PluginApprovers,
  PluginDeploymentWarning,
  PluginDriver,
} from "@openclaw-enterprise/contracts";
import { requestFailure, responseFields } from "../api-client.mjs";
import { sameValue } from "../carry.mjs";
import type { createDraftStore } from "../drafts.mjs";
import {
  button,
  element,
  focusSaveOutcome,
  jsonObjectDiagnostic,
  revealEditorError,
  revealStatus,
  setHidden,
  setText,
  setUnavailable,
  statusBlock,
  validateFields,
} from "../dom.mjs";
import { type PluginDiscoveryContext, createPluginDiscovery } from "./plugin-discovery.mjs";
import { pluginImportControl } from "../plugin-import.mjs";
import {
  pluginConnectionControl,
  retireChangedPluginConsent,
  retirePluginConsent,
  type PluginAccountSlot,
  type SlotConnection,
} from "./plugin-connection.mjs";
import { bindPluginAccount, isPluginSelections } from "./plugin-fields.mjs";
import { createSlackApproverField } from "./slack-approvers.mjs";
import {
  SAVE_REFUSALS,
  assertReadableConfiguration,
  describeFailure,
  readFailure,
  rejectionMessage,
} from "./list.mjs";
import { configuredHarnessId } from "./harness-auth.mjs";

type PluginAgent = Pick<
  Agent,
  "id" | "configurationId" | "executionMode" | "harnessAuth" | "plugins" | "pluginApprovers"
>;
type PluginCapabilities = NonNullable<
  InstallationCapabilities["pluginCatalogs"]
>[number]["pluginPolicies"] & {
  discoveryCredential: NonNullable<PluginDriver["discoveryCredential"]>;
  hostedCredential?: "codex_account" | "api_key";
  credentialSlots?: readonly SavedAgentPluginCredentialSlot[];
};

// The saved-Agent GET can change source eligibility without changing the Driver or its policy.
function recheckedCredentialSlots(original: PluginCapabilities["credentialSlots"], fresh: unknown) {
  if (!original || !Array.isArray(fresh) || fresh.length !== original.length) {
    return;
  }
  const slots: SavedAgentPluginCredentialSlot[] = [];
  for (const [index, originalSlot] of original.entries()) {
    const { sources: _originalSources, boundSourceId: _originalBound, ...binding } = originalSlot;
    const { sources, boundSourceId, ...freshBinding } = responseFields(fresh[index]);
    if (
      !sameValue(binding, freshBinding) ||
      !Array.isArray(sources) ||
      (boundSourceId !== undefined &&
        (typeof boundSourceId !== "string" ||
          !boundSourceId ||
          boundSourceId.trim() !== boundSourceId))
    ) {
      return;
    }
    const choices = new Map<string, string>();
    for (const source of sources) {
      const { id, name } = responseFields(source);
      if (
        typeof id !== "string" ||
        !id ||
        id.trim() !== id ||
        typeof name !== "string" ||
        !name.trim() ||
        choices.has(id)
      ) {
        return;
      }
      choices.set(id, name);
    }
    slots.push({
      ...binding,
      ...(boundSourceId === undefined ? {} : { boundSourceId }),
      sources: [...choices].map(([id, name]) => ({ id, name })),
    });
  }
  return slots;
}

interface PluginDraft {
  dirty: boolean;
  text: string;
  initialText: string;
  initialApprovers: PluginApprovers | undefined;
  pluginApprovers: PluginApprovers | undefined;
  baseline: Pick<PluginAgent, "configurationId"> & {
    plugins: PluginAgent["plugins"];
    pluginApprovers: PluginAgent["pluginApprovers"];
  };
  outcomeUnknown: boolean;
  reloadRequired: boolean;
}

type DraftScope = ReturnType<ReturnType<typeof createDraftStore>["scope"]>;

interface PluginSaveAccess {
  reason: string | undefined;
  temporary: boolean;
}

// A draft shows its Configuration values; a version shows its immutable plugin snapshot.
interface PluginEditorOptions {
  agent: PluginAgent;
  snapshot: Partial<
    Pick<Configuration, "values"> &
      Pick<AgentRevision, "plugins" | "pluginApprovers" | "secretBindings">
  >;
  draft: boolean;
  path: string;
  onState(
    state: Pick<PluginDraft, "dirty" | "outcomeUnknown" | "reloadRequired"> & { saving: boolean },
  ): void;
  onAccountAttached(plugins: NonNullable<PluginAgent["plugins"]>, configurationId: string): void;
  /** Receives the confirmed PATCH response. */
  onSaved(savedAgent: Readonly<Record<string, unknown>>): void;
  onReload(): void;
  savedNotice?: string;
  cancelAnnouncement(status: Element): void;
  defaultsChanged(): boolean;
  confirmedSaveDenial(): boolean;
  followSaveAccess(apply: (access: PluginSaveAccess, missedRestriction: boolean) => void): void;
}

// A caller who may not update the Agent reads its plugin selections (finding 2436).
const PLUGINS_READ_ONLY =
  "These are the version draft's plugin selections, read-only with your access. The next deployment uses them as saved.";

export const API_KEY_PLUGIN_MESSAGE =
  "Codex plugins need a ChatGPT login. This Agent uses an API key, so each selected plugin is disabled when it deploys (PLUGIN_AUTH_REQUIRED). Change its Harness authentication under Credentials to use plugins.";

// The policy capabilities read authorizes Agent update on the Agent.
const PLUGIN_CAPABILITIES_NEED = {
  task: "reading this Agent's plugin policy controls",
  grant: "Agent update on it",
};

const PLUGIN_WARNING_EXPLANATIONS = Object.freeze({
  PLUGIN_AUTH_REQUIRED:
    "was disabled for this startup because it is not authenticated: Codex plugins need a ChatGPT login rather than an API key, and some also need their app connected to that account.",
  PLUGIN_INSTALL_FAILED:
    "was disabled for this startup because it could not be installed. Check the Agent's runtime logs.",
});

// Agent default approvers as text when the editor is unavailable or the view is read-only.
function approverSummary(
  approvers: PluginApprovers | undefined,
  notes: { inherited: string; empty: string; listed: string },
) {
  return [
    element("h3", {}, "Default plugin approvers"),
    element(
      "p",
      { className: "muted" },
      approvers === undefined
        ? notes.inherited
        : approvers.length === 0
          ? notes.empty
          : notes.listed,
    ),
    ...(approvers?.length
      ? [
          element(
            "ul",
            {},
            ...approvers.map((entry) =>
              element("li", {}, element("code", {}, `${entry.channel}: ${entry.id}`)),
            ),
          ),
        ]
      : []),
  ];
}

/**
 * One sentence per deployment startup warning, keeping its code for lookup. A code this console
 * does not know still gets a sentence and a next step, not the code alone (finding 2538).
 */
export function pluginWarningText(warning: PluginDeploymentWarning) {
  const explanation = Object.hasOwn(PLUGIN_WARNING_EXPLANATIONS, warning.code)
    ? PLUGIN_WARNING_EXPLANATIONS[warning.code]
    : "reported a startup warning this console does not describe. Check the Agent's runtime logs.";
  return `${warning.pluginId} ${explanation} (${warning.code})`;
}

function savedPluginSelections(agent: PluginAgent) {
  return [
    Object.keys(agent.plugins ?? {}).length
      ? element("pre", { tabindex: "0" }, JSON.stringify(agent.plugins, null, 2))
      : element("p", {}, "No plugins are selected."),
    element(
      "div",
      { className: "plugin-approvers-saved" },
      ...approverSummary(agent.pluginApprovers, {
        inherited: "No Agent default is set; the existing OpenClaw approval routing applies.",
        empty: "Explicit empty list: no Slack user can approve plugins by default.",
        listed: "The next deployment uses these Agent default approvers.",
      }),
    ),
  ];
}

export function renderAgentPlugins(
  context: PluginDiscoveryContext & {
    agentId: string;
    publishPluginsAllowed?(): Promise<boolean | undefined>;
    drafts: Pick<DraftScope, "get" | "track" | "forget">;
  },
  {
    agent,
    snapshot,
    draft,
    path,
    onState,
    onAccountAttached,
    onSaved,
    onReload,
    savedNotice = "",
    cancelAnnouncement,
    defaultsChanged,
    confirmedSaveDenial,
    followSaveAccess,
  }: PluginEditorOptions,
) {
  if (!draft) {
    return element(
      "section",
      { className: "agent-card" },
      element("h2", {}, "Plugin selections snapshot"),
      element(
        "p",
        { className: "muted" },
        "This version's plugin selections are immutable. Select Create new version to change them for a future deployment.",
      ),
      element("pre", { tabindex: "0" }, JSON.stringify(snapshot.plugins?.plugins ?? {}, null, 2)),
      ...approverSummary(snapshot.pluginApprovers, {
        inherited:
          "No Agent default was set when this version was created; the existing OpenClaw approval routing applies.",
        empty: "Explicit empty list: no Slack user can approve plugins in this version by default.",
        listed: "This version's Agent default approvers are immutable.",
      }),
    );
  }

  // This in-memory key is written only by the capture below.
  const retained = context.drafts.get("plugins") as PluginDraft | undefined;
  let initialText = retained?.initialText ?? JSON.stringify(agent.plugins ?? {}, null, 2);
  let initialApprovers = retained ? retained.initialApprovers : agent.pluginApprovers;
  let pluginApprovers = retained ? retained.pluginApprovers : structuredClone(initialApprovers);
  const approversChanged = () =>
    JSON.stringify(pluginApprovers) !== JSON.stringify(initialApprovers);
  const savedBaseline = () => ({
    configurationId: agent.configurationId,
    plugins: agent.plugins ?? {},
    pluginApprovers: agent.pluginApprovers,
  });
  let baseline = retained?.baseline ?? savedBaseline();
  let pending = false;
  let outcomeUnknown = retained?.outcomeUnknown ?? false;
  let reloadRequired = retained?.reloadRequired ?? false;
  // Undefined until the first permission answer. Only start discovery on entry to the editor.
  let access: PluginSaveAccess | undefined;
  const input = element("textarea", {
    id: "agent-plugins",
    rows: "4",
    spellcheck: "false",
  });
  input.value = retained?.text ?? initialText;
  const isDirty = () => input.value !== initialText || approversChanged();
  const needsReload = () => outcomeUnknown || reloadRequired;
  const editingBlocked = () =>
    Boolean(access?.reason) || pending || needsReload() || defaultsChanged();
  let catalogCredential: PluginCapabilities["discoveryCredential"] | null = null;
  let catalogCapabilityChecked = false;
  let initialCapabilities: PluginCapabilities | undefined;
  // The failed capabilities read's reason, shown once under the policy controls.
  let catalogCapabilityError: "missing" | "unreadable" | undefined;
  const harnessId = configuredHarnessId(snapshot.values);
  const codex = harnessId === "codex";
  // The saved capabilities already resolve the OpenClaw Harness, including the default.
  let openClawDriver = false;
  // Codex serves curated plugins only to ChatGPT logins; an API-key Agent gets each
  // selected plugin disabled at deployment with PLUGIN_AUTH_REQUIRED.
  const apiKeyAuth = () => codex && initialCapabilities?.hostedCredential === "api_key";
  const hasCodexAccount = () => initialCapabilities?.hostedCredential === "codex_account";
  const sourceNotice = statusBlock(
    "info",
    null,
    "Plugin browsing uses this Agent's saved credential source.",
    [],
    { role: null },
  );
  const apiKeyNotice = statusBlock("warning", null, API_KEY_PLUGIN_MESSAGE, [], { role: null });
  sourceNotice.hidden = true;
  apiKeyNotice.hidden = !apiKeyAuth();
  const getSlackBotSourceId = () => {
    const source = snapshot.secretBindings?.SLACK_BOT_TOKEN?.source;
    return source?.kind === "credential_source" && source.namespaceId === context.namespaceId
      ? source.id
      : null;
  };
  let connectionNotice:
    { pluginId: string; slotId: string; message: string; retry?: boolean } | undefined;
  const slotConnection: SlotConnection = {
    feedback: (slot) =>
      connectionNotice?.pluginId === slot.pluginId && connectionNotice.slotId === slot.id
        ? connectionNotice
        : undefined,
    report(slot, message, retry) {
      connectionNotice = {
        pluginId: slot.pluginId,
        slotId: slot.id,
        message,
        ...(retry ? { retry } : {}),
      };
      discovery.fields.refresh();
    },
    clearPendingFeedback() {
      if (connectionNotice?.retry) {
        connectionNotice = undefined;
      }
    },
    unavailable() {
      if (editingBlocked()) {
        return "Reload this Agent and check your update access before connecting an account.";
      }
      return undefined;
    },
    async refreshSlot(slot, isCurrent) {
      const capabilities = (await context.request(
        `${path}/plugins/capabilities`,
      )) as PluginCapabilities;
      if (!isCurrent()) {
        return undefined;
      }
      initialCapabilities = capabilities;
      discovery.fields.setCapabilities(capabilities);
      return capabilities.credentialSlots?.find(
        (candidate) =>
          candidate.pluginId === slot.pluginId &&
          candidate.id === slot.id &&
          candidate.releaseSha256 === slot.releaseSha256,
      ) as PluginAccountSlot | undefined;
    },
    async attach(slot, sourceId, stage, isCurrent) {
      const matchesSavedPlugin = () => {
        const draft = jsonObjectDiagnostic(input.value);
        const saved = agent.plugins?.[slot.pluginId];
        return (
          saved?.enabled && draft.kind === "valid" && sameValue(draft.value[slot.pluginId], saved)
        );
      };
      const stageForSave = () => {
        connectionNotice = {
          pluginId: slot.pluginId,
          slotId: slot.id,
          message: "Account connected. Save plugin selections to grant this Agent access.",
        };
        if (!stage(sourceId)) {
          return "The account was saved, but this plugin selection changed. Choose the account again.";
        }
        return connectionNotice.message;
      };
      if (!matchesSavedPlugin()) {
        return stageForSave();
      }
      const fresh = responseFields(await context.request(path));
      if (!isCurrent()) {
        return undefined;
      }
      if (access?.reason) {
        return "The account was saved. Check Agent access before attaching it.";
      }
      const savedPlugins = fresh.plugins;
      if (
        fresh.id !== agent.id ||
        fresh.namespaceId !== context.namespaceId ||
        fresh.configurationId !== baseline.configurationId ||
        !isPluginSelections(savedPlugins) ||
        !sameValue(savedPlugins, baseline.plugins) ||
        !sameValue(fresh.pluginApprovers, baseline.pluginApprovers)
      ) {
        reloadRequired = true;
        updateState();
        return "The account was saved, but the Agent changed. Reload its plugin selections before attaching it.";
      }
      const selection = savedPlugins[slot.pluginId];
      if (
        !selection?.enabled ||
        (selection.driverPolicy?.releaseSha256 !== undefined &&
          selection.driverPolicy.releaseSha256 !== slot.releaseSha256)
      ) {
        return "The account was saved, but the plugin release changed. Reload its plugin selections.";
      }
      if (!matchesSavedPlugin()) {
        return stageForSave();
      }
      const attachedSelection = { ...selection };
      bindPluginAccount(attachedSelection, slot, sourceId);
      const plugins = { ...savedPlugins, [slot.pluginId]: attachedSelection };
      pending = true;
      updateState();
      let patchAccepted = false;
      try {
        await context.request(path, {
          method: "PATCH",
          body: { configurationId: baseline.configurationId, plugins },
        });
        patchAccepted = true;
        const confirmed = responseFields(await context.request(path));
        const confirmedPlugins = confirmed.plugins;
        if (
          confirmed.id !== agent.id ||
          confirmed.namespaceId !== context.namespaceId ||
          confirmed.configurationId !== baseline.configurationId ||
          !isPluginSelections(confirmedPlugins) ||
          !sameValue(confirmedPlugins, plugins)
        ) {
          outcomeUnknown = true;
          return "The account was saved, but its Agent binding could not be confirmed. Reload the saved state before retrying.";
        }
        connectionNotice = {
          pluginId: slot.pluginId,
          slotId: slot.id,
          message: "Account attached.",
        };
        pending = false;
        updateState();
        // Stage the same binding in the clean editor text. The confirmed GET can reorder
        // keys, and the live draft can contain other edits that have not been saved.
        const cleanPlugins: unknown = JSON.parse(initialText);
        const cleanSelection = isPluginSelections(cleanPlugins)
          ? cleanPlugins[slot.pluginId]
          : undefined;
        if (!cleanSelection || !isCurrent() || !stage(sourceId)) {
          reloadRequired = true;
          return "Account attached. Reload plugin selections to reconcile your draft.";
        }
        bindPluginAccount(cleanSelection, slot, sourceId);
        baseline.plugins = confirmedPlugins;
        initialText = JSON.stringify(cleanPlugins, null, 2);
        agent = { ...agent, plugins: confirmedPlugins };
        onAccountAttached(confirmedPlugins, baseline.configurationId);
        return connectionNotice.message;
      } catch (cause) {
        const { status } = requestFailure(cause);
        outcomeUnknown = patchAccepted || ![400, 403, 404, 409, 429, 501].includes(status ?? 0);
        return outcomeUnknown
          ? "The account was saved, but its Agent binding could not be confirmed. Reload the saved state before retrying."
          : "The account was saved, but OCE could not attach it. Choose the saved account and save the plugin selections to retry.";
      } finally {
        pending = false;
        settleEdits();
      }
    },
  };
  // Retire before the picker renders this edit, even if a later edit restores the same account.
  input.addEventListener("input", () => retireChangedPluginConsent(slotConnection));
  const discovery = createPluginDiscovery({
    context,
    input,
    savedAgent: true,
    isCheckingCapabilities: () => !access?.reason && !catalogCapabilityChecked,
    catalogPath: `${path}/plugins`,
    requestBody: (body) => body,
    renderAccountConnection: (slot, stage, canStage) =>
      pluginConnectionControl(context, slot, slotConnection, stage, canStage),
    canDiscover: () =>
      !access?.reason &&
      (openClawDriver
        ? agent.executionMode === "dedicated" && catalogCredential === "none"
        : codex &&
          !apiKeyAuth() &&
          (catalogCredential === "none" ||
            (catalogCredential === "required" && hasCodexAccount()))),
    canPrefetch: () => openClawDriver || hasCodexAccount(),
    applyRecheckedCapabilities,
    isPending: () => pending,
    unavailableMessage: () =>
      // A caller who may not update the Agent is not told to edit its selections (finding 2436).
      access?.reason
        ? "Plugin browsing needs Agent update access."
        : !catalogCapabilityChecked
          ? "Checking plugin catalog availability…"
          : catalogCapabilityError === "unreadable"
            ? "Plugin browsing needs the plugin capabilities, which could not be read. Refresh this page, or edit existing plugin selections."
            : catalogCapabilityError === "missing" || !codex || openClawDriver
              ? "The selected Plugin Driver does not offer a catalog for this harness and execution mode. You can still edit existing plugin selections."
              : // Only the Codex Plugin Driver's catalog depends on Codex auth (finding 2791).
                apiKeyAuth()
                ? "Plugin browsing is unavailable with API-key authentication."
                : "Hosted plugin browsing requires a TokenService account Source. Sign in with ChatGPT or re-enroll a service account token as a Source.",
    saveHint: "Changes are saved when you choose Save plugin selections.",
    deniedMessage:
      "Check Agent edit access. Hosted browsing also requires that both you and this Agent can use its bound credential. Saved selections can still be edited.",
    unsupportedMessage:
      "Plugin browsing is unavailable. Select a catalog-capable Driver; hosted catalogs require a TokenService account Source.",
    availableMessage: () =>
      catalogCredential === "none"
        ? "Load the Installation's curated plugin catalog. Access and tool availability are checked separately."
        : "Load plugins using this Agent's saved credential. Your plugin selections stay unchanged.",
    createApproverField: (options) =>
      createSlackApproverField({
        context,
        agentId: agent.id,
        getSourceId: getSlackBotSourceId,
        ...options,
      }),
  });
  const feedback = element(
    "p",
    { id: "plugin-save-status", className: "hint", role: "status" },
    savedNotice,
  );
  let showingReceipt = Boolean(savedNotice);
  // Refusals read as errors, as on Configuration saves, not in the muted status (finding 1864).
  const saveError = statusBlock("danger", null, null);
  const defaultApprovers = createSlackApproverField({
    context,
    label: "Default plugin approvers",
    agentId: agent.id,
    getSourceId: getSlackBotSourceId,
    getValue: () => pluginApprovers,
    onChange: (value) => {
      pluginApprovers = value;
      onEdit();
    },
    allowInherit: true,
    lazyNames: true,
  });
  defaultApprovers.hidden = true;
  discovery.fields.section.insertBefore(
    defaultApprovers,
    discovery.fields.section.querySelector(".plugin-json"),
  );
  const pendingApprovers = element("div", { hidden: true });
  const capabilitiesStatus = element("p", { className: "hint", role: "status" });
  const save = button("Save plugin selections", () => void savePlugins(), {
    tone: "primary",
  });
  function discardEdits() {
    // Refresh can retain an edit from before the current Agent was loaded.
    baseline = savedBaseline();
    initialText = JSON.stringify(baseline.plugins, null, 2);
    initialApprovers = baseline.pluginApprovers;
    input.value = initialText;
    pluginApprovers = structuredClone(initialApprovers);
    defaultApprovers.refreshValue();
    input.setCustomValidity("");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  const discard = button("Discard changes", discardEdits);
  const reload = button(
    "Reload plugin selections",
    () => {
      reload.disabled = true;
      void onReload();
    },
    { "aria-describedby": feedback.id },
  );
  const intro = element(
    "p",
    { className: "muted" },
    "Save selections on this Agent, then deploy a new version to apply them.",
  );
  const editor: HTMLElement[] = [
    intro,
    sourceNotice,
    apiKeyNotice,
    discovery.fields.section,
    pendingApprovers,
    capabilitiesStatus,
  ];

  // Reload needs no write grant. Keep it, the outcome and the independent Namespace import
  // mounted even when a permission change replaces the editor during a save.
  const actions = element("div", { className: "form-actions" }, save, discard, reload);
  const section = element(
    "section",
    { className: "agent-card" },
    ...editor,
    actions,
    feedback,
    saveError,
  );
  const saveReason = element("p", { className: "muted", role: "status" });
  const readOnly = element("p", { className: "muted" }, PLUGINS_READ_ONLY);
  let selections: HTMLElement[] = [];
  let shown = editor;
  function show(nodes: HTMLElement[]) {
    const focused = section.contains(document.activeElement);
    if (shown === editor) {
      discovery.fields.retirePicker();
    }
    for (const node of shown) {
      node.remove();
    }
    section.prepend(...nodes);
    shown = nodes;
    if (nodes === editor) {
      actions.prepend(save, discard);
    } else {
      save.remove();
      discard.remove();
    }
    if (focused && document.activeElement === document.body) {
      section.tabIndex = -1;
      section.focus({ preventScroll: true });
    }
  }
  let importVisible = false;
  function showNamespaceImport() {
    if (agent.executionMode === "dedicated" && !importVisible) {
      void context.publishPluginsAllowed?.().then((allowed) => {
        if (context.isCurrent() && allowed === true && !importVisible) {
          importVisible = true;
          section.append(
            pluginImportControl(context, () => {
              discovery.reset();
              if (!access?.reason) {
                readCapabilities();
              }
            }),
          );
        }
      });
    }
  }

  context.drafts.track("plugins", (): PluginDraft | undefined => {
    const dirty = isDirty();
    return dirty || pending || needsReload()
      ? {
          dirty,
          text: input.value,
          initialText,
          initialApprovers,
          pluginApprovers,
          baseline,
          outcomeUnknown: outcomeUnknown || pending,
          reloadRequired,
        }
      : undefined;
  });

  function renderPendingApprovers() {
    const hidden = !defaultApprovers.hidden || !approversChanged();
    if (pendingApprovers.hidden === hidden) {
      return;
    }
    pendingApprovers.hidden = hidden;
    pendingApprovers.replaceChildren(
      ...(hidden
        ? []
        : approverSummary(pluginApprovers, {
            inherited: "Existing OpenClaw approval routing is still selected in your draft.",
            empty: "No Slack approvers. This choice is still in your draft.",
            listed: "These approvers are still in your draft.",
          })),
    );
  }

  // Only a settled refusal retires ordinary edits. A save still in flight can itself require
  // reconciliation, so check again when it settles.
  function settleEdits() {
    if (
      access?.reason &&
      !pending &&
      !needsReload() &&
      confirmedSaveDenial() &&
      (isDirty() || !sameValue(baseline, savedBaseline()))
    ) {
      discardEdits();
      return;
    }
    updateState();
  }

  function updateState({ showUnsaved = false } = {}) {
    const dirty = isDirty();
    // Undoing the last edit by hand can return to a value from before Refresh.
    if (!dirty && !pending && !needsReload() && !sameValue(baseline, savedBaseline())) {
      // Removing the last selection inside the picker must leave Reload reachable.
      discovery.fields.retirePicker();
      reloadRequired = true;
    }
    renderPendingApprovers();
    onState({ dirty, saving: pending, outcomeUnknown, reloadRequired });
    // Changed defaults need a fresh Agent, but do not turn an access check into a save
    // conflict or offer Reload while a write is outstanding.
    const recovering = needsReload() || (!pending && defaultsChanged());
    setHidden(reload, !recovering);
    setHidden(actions, Boolean(access?.reason) && !recovering);
    if (access?.reason) {
      // A conflict or an unconfirmed save makes the last loaded selections unreliable.
      const hideSelections = pending || recovering;
      setHidden(readOnly, access.temporary || hideSelections);
      for (const selection of selections) {
        setHidden(selection, hideSelections);
      }
    }
    // Edits that cannot be saved would only block leaving the tab (finding 1539).
    const blocked = editingBlocked();
    discovery.fields.setDisabled(blocked);
    if (outcomeUnknown) {
      setText(
        feedback,
        "Outcome unknown. Plugin selections may have been saved. Reload this Agent before trying again.",
      );
    } else if (reloadRequired) {
      setText(feedback, "Plugin selections changed. Reload this Agent before saving again.");
    } else if (recovering) {
      setText(feedback, "Default plugin approvers changed. Reload plugin selections.");
    } else if (!dirty && !pending && !showingReceipt) {
      // A caller who may not save reads the selections; nothing addresses an editor.
      setText(feedback, access?.reason ? "" : "No plugin changes to save.");
    } else if (showUnsaved && dirty && !blocked) {
      setText(feedback, "Unsaved plugin changes.");
    }
    describeControls(blocked || !dirty);
  }

  // Unavailable Save and Discard are described by the feedback line that says why, such as "No
  // plugin changes to save." (finding D793), and stay in the Tab order while it shows (finding
  // 2878). Called wherever that line or the controls change.
  function describeControls(unavailable: boolean) {
    setUnavailable(save, unavailable, feedback);
    setUnavailable(discard, unavailable, feedback);
  }

  function onEdit() {
    showingReceipt = false;
    cancelAnnouncement(feedback);
    if (!access?.reason) {
      saveError.textContent = "";
    }
    updateState({ showUnsaved: true });
  }

  input.addEventListener("input", () => {
    input.setCustomValidity("");
    onEdit();
  });

  async function savePlugins() {
    if (editingBlocked() || !isDirty()) {
      return;
    }
    const diagnostic = jsonObjectDiagnostic(input.value);
    if (diagnostic.kind !== "valid") {
      const offset = diagnostic.kind === "invalid-json" ? diagnostic.offset : undefined;
      input.setCustomValidity(
        diagnostic.kind === "number-range" || offset !== undefined
          ? diagnostic.message
          : "Enter a valid Plugin selections JSON object.",
      );
      if (offset !== undefined) {
        // validateFields focuses the editor, which scrolls the selected position into view.
        input.setSelectionRange(offset, offset);
      }
      // The error goes under the field, opening its section, without the browser's bubble; the
      // status line does not repeat it.
      validateFields([input]);
      feedback.textContent = "";
      if (offset !== undefined) {
        revealEditorError(input);
      }
      return;
    }
    const plugins = diagnostic.value;
    // Save claims the whole plugin plan before its first read. A pending sign-in cannot amend it.
    retirePluginConsent(slotConnection);
    pending = true;
    saveError.textContent = "";
    feedback.textContent = "Checking saved plugin selections…";
    updateState();
    // The route identifies the Agent; a Configuration and its plugin policy can be shared.
    const matchesAgent = (response: Record<string, unknown>) =>
      response.id === context.agentId &&
      response.namespaceId === context.namespaceId &&
      response.configurationId === baseline.configurationId;
    let mutationStarted = false;
    let saved = false;
    try {
      const freshAgent = responseFields(await context.request(path));
      if (!context.isCurrent()) {
        return;
      }
      assertReadableConfiguration(freshAgent);
      // Refocus may have observed newer defaults while this read was in flight.
      if (
        defaultsChanged() ||
        !matchesAgent(freshAgent) ||
        !sameValue(freshAgent.plugins ?? {}, baseline.plugins) ||
        !sameValue(freshAgent.pluginApprovers, baseline.pluginApprovers)
      ) {
        reloadRequired = true;
        return;
      }
      if (access?.reason) {
        feedback.textContent = "";
        saveError.textContent =
          "Plugin selections were not saved. Check your access and try again.";
        return;
      }
      const submittedApprovers = pluginApprovers;
      mutationStarted = true;
      const savedAgent = responseFields(
        await context.request(path, {
          method: "PATCH",
          body: {
            configurationId: baseline.configurationId,
            plugins,
            ...(submittedApprovers === undefined
              ? initialApprovers === undefined
                ? {}
                : { pluginApprovers: null }
              : { pluginApprovers: submittedApprovers }),
          },
        }),
      );
      // PATCH returns the saved map (including {}). Clearing approvers omits that field; []
      // is an explicit empty list. JSON object key order can change in PostgreSQL.
      const savedPlugins = savedAgent.plugins;
      if (
        !matchesAgent(savedAgent) ||
        savedAgent.configurationReadError !== undefined ||
        !isPluginSelections(savedPlugins) ||
        !sameValue(savedPlugins, plugins) ||
        !sameValue(savedAgent.pluginApprovers, submittedApprovers)
      ) {
        outcomeUnknown = true;
        return;
      }
      saved = true;
      if (context.isCurrent()) {
        // The controls stay disabled until the owner rebuilds this tab from the saved Agent.
        feedback.textContent = "Plugin selections saved.";
        describeControls(true);
        context.drafts.forget("plugins");
        void onSaved(savedAgent);
      }
    } catch (cause) {
      if (!context.isCurrent()) {
        return;
      }
      const error = requestFailure(cause);
      if (error.status === 401) {
        context.onExpired();
        return;
      }
      outcomeUnknown =
        mutationStarted && ![400, 403, 404, 409, 429, 501].includes(error.status ?? 0);
      // An unknown outcome is a status that updateState keeps in the feedback line.
      feedback.textContent = "";
      saveError.textContent = outcomeUnknown
        ? ""
        : error.status === 403
          ? mutationStarted
            ? SAVE_REFUSALS.agent
            : SAVE_REFUSALS.read
          : error.status === 400 && !saved && error.serverMessage !== undefined
            ? rejectionMessage(cause, mutationStarted)
            : error.status === 400
              ? "Plugin selections were rejected. Check plugin IDs and policy JSON, then retry."
              : error.status === 501
                ? "This Installation has no compatible Plugin Driver for these selections. Ask an operator to select or configure one, then retry."
                : // A typed 409 names the setting or state that refused the save.
                  describeFailure(cause, {
                    mutation: mutationStarted,
                    conflict: "Plugin changes conflict with the current Agent state.",
                    next: "Refresh this Agent before retrying.",
                  });
      // Save disables while it runs, which dropped focus to the page. Focus the reader moved
      // anywhere else while the save ran, in this section too, stays there (finding 1978).
      revealStatus(saveError, save);
    } finally {
      if (context.isCurrent() && !saved) {
        pending = false;
        settleEdits();
        if (needsReload()) {
          // Removing Save on an access change parks its focus on the section. Keep focus
          // elsewhere if the reader moved it while saving (findings 1978, 1998).
          focusSaveOutcome(document.activeElement === section ? section : save, [reload], feedback);
        }
      }
    }
  }

  updateState({ showUnsaved: true });
  function applyRecheckedCapabilities(response: unknown) {
    if (!initialCapabilities) {
      return false;
    }
    const { credentialSlots: original, ...policy } = initialCapabilities;
    const { credentialSlots: fresh, ...freshPolicy } = responseFields(response);
    // Source choices can be unusable even when the approval policy is confirmed.
    const policyConfirmed = sameValue(policy, freshPolicy);
    setHidden(defaultApprovers, !policyConfirmed || policy.approvers?.agent !== true);
    renderPendingApprovers();
    const credentialSlots = policyConfirmed && recheckedCredentialSlots(original, fresh);
    if (!credentialSlots) {
      return false;
    }
    discovery.fields.setCapabilities({ ...policy, credentialSlots });
    return true;
  }

  function clearCapabilities(error?: typeof catalogCapabilityError) {
    catalogCapabilityError = error;
    catalogCapabilityChecked = error !== undefined;
    initialCapabilities = undefined;
    catalogCredential = null;
    openClawDriver = false;
    sourceNotice.hidden = true;
    apiKeyNotice.hidden = !apiKeyAuth();
    discovery.fields.setCapabilities(null, true);
    defaultApprovers.pauseNames();
    // A removed catalog can leave saved defaults that must be cleared with its selections.
    defaultApprovers.hidden = !(error === "missing" && initialApprovers?.length);
    renderPendingApprovers();
  }

  let capabilitiesRead = 0;
  function readCapabilities() {
    const read = ++capabilitiesRead;
    const current = () => context.isCurrent() && !access?.reason && read === capabilitiesRead;
    void context.request(`${path}/plugins/capabilities`).then(
      (response) => {
        if (current()) {
          const capabilities = response as PluginCapabilities;
          catalogCapabilityError = undefined;
          setText(capabilitiesStatus, "");
          initialCapabilities = capabilities;
          catalogCredential = capabilities.discoveryCredential;
          openClawDriver = capabilities.driver?.implementation === "occ/openclaw-plugin";
          catalogCapabilityChecked = true;
          if (openClawDriver) {
            showNamespaceImport();
          }
          sourceNotice.hidden = !hasCodexAccount();
          apiKeyNotice.hidden = !apiKeyAuth();
          discovery.fields.setCapabilities(capabilities);
          discovery.update();
          defaultApprovers.hidden = capabilities.approvers?.agent !== true;
          if (!defaultApprovers.hidden) {
            defaultApprovers.refreshNames();
          }
          renderPendingApprovers();
        }
      },
      (cause: unknown) => {
        if (!context.isCurrent()) {
          return;
        }
        const status = requestFailure(cause).status;
        if (status === 401) {
          context.onExpired();
        } else if (current()) {
          clearCapabilities(status === 501 ? "missing" : "unreadable");
          discovery.update();
          // A refusal names the grant this read checks, an outage who to ask (finding 2538).
          capabilitiesStatus.textContent = `${readFailure(
            "Plugin policy controls",
            cause,
            PLUGIN_CAPABILITIES_NEED,
          )} Plugin selections JSON remains editable.`;
        }
      },
    );
  }
  function retireAccountChoices() {
    retirePluginConsent(slotConnection);
    connectionNotice = undefined;
    setText(capabilitiesStatus, "");
    clearCapabilities();
    discovery.reset();
  }

  followSaveAccess((next, missedRestriction) => {
    const previous = access;
    access = next;
    if (!next.reason) {
      // Regaining Agent update does not confirm access to earlier account choices.
      const restoring = shown !== editor || missedRestriction;
      if (restoring) {
        if (shown === editor) {
          retireAccountChoices();
        } else {
          discovery.update();
          show(editor);
        }
      }
      if (restoring || defaultsChanged()) {
        updateState();
      }
      if (!previous || previous.reason || missedRestriction) {
        readCapabilities();
      }
      return;
    }
    setText(saveReason, next.reason);
    if (shown === editor) {
      selections = savedPluginSelections(agent);
      show([element("h2", {}, "Plugin selections"), readOnly, ...selections, saveReason]);
      retireAccountChoices();
      // Without Agent or model settings, OCC defaults to OpenClaw.
      const values = snapshot.values;
      if (
        harnessId === "openclaw" ||
        (values !== undefined && values.agents === undefined && values.models === undefined)
      ) {
        showNamespaceImport();
      }
    }
    settleEdits();
  });
  return section;
}
