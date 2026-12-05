import type { SecretBindings, SecretMetadata } from "@openclaw-enterprise/contracts";
import { responseFields } from "../api-client.mjs";
import type { createDraftStore } from "../drafts.mjs";
import type { SecretsOperateDenied } from "../agents/credential-access.mjs";
import type {
  ChannelDirectoryContext,
  ChannelDirectoryField,
} from "../agents/channel-directory.mjs";
import { credentialSourceForBinding } from "../agents/credentials.mjs";
import { createInlineStaticCredentialSourcePicker } from "../credential-source-picker.mjs";
import {
  element,
  button,
  dismissOnBackdrop,
  field as formField,
  focusSaveOutcome,
  setUnavailable,
  statusBlock,
  validateOnSubmit,
  withRequestId,
} from "../dom.mjs";
import { pluginPolicyId } from "../environment-references.mjs";
import { carryList, carryValue } from "../carry.mjs";

export type ChannelValues = Record<string, unknown>;
type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
type FieldValue = { value: string; checked?: boolean };
type AppliedField = { id: string; detail: string; skipped?: boolean };
type Drafts = ReturnType<ReturnType<typeof createDraftStore>["scope"]>;

interface ChannelDraft {
  provider: string;
  baseline: {
    fingerprint: string | undefined;
    configurationId: string | undefined;
  };
  initial: Record<string, FieldValue>;
  initialSecretBindings: SecretBindings | undefined;
  fields: Record<string, FieldValue>;
  edited: string[];
  secretBindings: SecretBindings | undefined;
  changedSecrets: Record<string, SecretMetadata> | undefined;
  unresolved: boolean;
  carried?: boolean;
  reloaded?: boolean;
}

export interface ChannelDrawerContext extends ChannelDirectoryContext {
  drafts?: Drafts;
  baseline?: string;
  // The selected Namespace when readable: bound Secret summaries check its Secret list first.
  namespace?: { id: string } | undefined;
  operatorId?: string;
  installationAdmin?: boolean;
  agentName?: string | (() => string);
  configurationId?: string;
  creating?: boolean;
  credentialsHref?: string;
  isConfigured?: boolean;
  secretBindings?: SecretBindings | undefined;
  draftSecretBindings?: SecretBindings | undefined;
  draftChangedSecrets?: Record<string, SecretMetadata> | undefined;
  onEnrollmentPending?(pending: boolean): void;
  // The Namespace permission answer's secrets.create, for the token fields' inline Create Secret.
  secretsCreateAllowed?: (() => Promise<boolean | undefined>) | undefined;
  // Readable Secrets the caller may not operate, which the token fields refuse (finding 2453).
  secretsOperateDenied?: SecretsOperateDenied | undefined;
}

export type BindingUpdate = {
  secretBindings?: SecretBindings;
  changedSecrets?: SecretMetadata[];
};
type SaveState = { pending: boolean; outcomeUnknown: boolean; reloadRequired?: boolean };
type SectionCopy = Partial<
  Record<
    | "editableDescription"
    | "readOnlyDescription"
    | "readOnlyCardMessage"
    | "drawerNotice"
    | "drawerFootnote"
    | "saveLabel",
    string
  >
>;

export interface ChannelSectionOptions {
  values: ChannelValues;
  executionMode: string;
  readOnly: boolean;
  drawerContext: ChannelDrawerContext;
  copy?: SectionCopy;
  // Why Disable would be refused before any request; the button is shown disabled with it.
  disableRefusal?: string | null;
  savedNotice?: string;
  onSave(values: ChannelValues, secrets: BindingUpdate): Promise<void>;
  onStateChange?(status: SaveState): void;
  onReload?(): void;
  onSaved?(focus: string | null): void;
}

interface ChannelState extends ChannelSectionOptions {
  section: HTMLElement;
  error: HTMLDivElement;
  copy: SectionCopy;
  pending: boolean;
  outcomeUnknown: boolean;
  reloadRequired: boolean;
  carriedDraft?: ChannelDraft | null;
  captureDraft?(): ChannelDraft;
  rerender(): void;
  onStateChange(status: SaveState): void;
}

export type ChannelSupport<Config> =
  { supported: false; reason: string; config: unknown } | { supported: true; config: Config };

export interface ChannelProvider<Config extends ChannelValues = ChannelValues> {
  id: string;
  name: string;
  description: string;
  setup: string;
  plugin: string;
  listFields: readonly string[];
  secretBindings: readonly { key: string; label: string }[];
  support(values: ChannelValues): ChannelSupport<Config>;
  summary(config: Config, status: ReturnType<typeof statusOf>): string;
  validate(body: HTMLFormElement): string | null;
  updatedValues(values: ChannelValues, body: HTMLFormElement): ChannelValues;
  appendFields(body: HTMLFormElement, config: Config, context: ChannelDrawerContext): void;
}

// Channel credentials are delivered only from a ready static Credential Source in this Namespace.
function renderBindingReference(
  context: ChannelDrawerContext,
  binding: SecretBindings[string] | undefined,
) {
  const source = credentialSourceForBinding(binding, context.namespaceId);
  if (source) {
    return element("code", { className: "resource-id" }, source.id);
  }
  if (binding?.source.kind === "secret") {
    return element(
      "span",
      {},
      "Create and select a Credential Source for this former Secret-backed setting.",
    );
  }
  return element("span", {}, "No Credential Source bound");
}

export const isRecord = (value: unknown): value is ChannelValues =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export const uniqueList = (items: readonly string[]) => [
  ...new Set(items.map((item) => item.trim()).filter(Boolean)),
];
export const refsEqual = (left: unknown, right: unknown) =>
  isRecord(left) &&
  isRecord(right) &&
  left.source === right.source &&
  left.provider === right.provider &&
  left.id === right.id;

export function field(label: string, control: HTMLElement, hint?: string) {
  return formField({ label, control, help: hint, className: "channel-field" });
}

export const CHANNEL_ACCESS = [
  ["selected", "Specific people"],
  ["everyone", "Everyone in these channels"],
] as const;

export const channelSummary = (count: number) =>
  count ? `${count} selected channel${count === 1 ? "" : "s"}` : "No selected channels";

export function select(id: string, options: readonly (readonly [string, string])[], value: string) {
  const control = element(
    "select",
    { id, className: "channel-select" },
    ...options.map(([key, label]) => element("option", { value: key }, label)),
  );
  control.value = value;
  return control;
}

/** Shows a directory list only while its setting applies; a disabled list is neither saved nor carried. */
export function showList(field: ChannelDirectoryField, control: HTMLInputElement, shown: boolean) {
  if (field.hidden !== shown) {
    return;
  }
  control.disabled = !shown;
  field.hidden = !shown;
  field.refreshValue();
}

/**
 * One inline picker per provider credential, each selecting a ready static Credential Source. A
 * choice is staged in the drawer and saved with the Configuration. `onChange` names the binding.
 */
export function createChannelCredentialPickers(
  provider: Pick<ChannelProvider, "id" | "name" | "secretBindings">,
  context: ChannelDrawerContext,
  body: HTMLFormElement,
  onChange: (key: string) => void,
) {
  const bindings = () => context.draftSecretBindings ?? context.secretBindings ?? {};
  const pickers: ReturnType<typeof createInlineStaticCredentialSourcePicker>[] = [];
  for (const binding of provider.secretBindings) {
    const picker = createInlineStaticCredentialSourcePicker(context, body, {
      id: `${provider.id}-source-${binding.key.toLowerCase().replaceAll("_", "-")}`,
      label: binding.label,
      initial: credentialSourceForBinding(bindings()[binding.key], context.namespaceId),
      inputClassName: "channel-field",
      deliveryHint: `${provider.name} delivery requires Kubernetes Compute. With OpenShell TokenService, configure operator access for the API and Worker.`,
      onChange(source) {
        const next = { ...bindings() };
        if (source) {
          next[binding.key] = { source, delivery: { type: "env" } };
        } else {
          delete next[binding.key];
        }
        context.draftSecretBindings = next;
        // The binding is staged separately from ordinary fields.
        body.dispatchEvent(new Event("change"));
        onChange(binding.key);
      },
      onPending(pending) {
        context.onEnrollmentPending?.(pending);
        for (const other of pickers) {
          other.setDisabled(pending);
        }
      },
    });
    picker.field.classList.add("channel-field", "channel-reference");
    picker.control.classList.add("channel-select");
    picker.control.dataset.channelBinding = "";
    picker.setActive(true);
    pickers.push(picker);
  }
  // Configuration save refuses an enabled channel whose credential references have no Source
  // binding (finding 2319), so a drawer that saves names each missing one under its picker
  // first. Create Agent's drawer only stages settings, which may take several visits; its
  // preflight refuses an unbound credential before anything is saved.
  const enabled = body.querySelector<HTMLInputElement>(`#${provider.id}-enabled`);
  const requireBindings = () => {
    for (const picker of pickers) {
      picker.setRequired(!context.creating && enabled?.checked !== false);
    }
  };
  enabled?.addEventListener("change", requireBindings);
  requireBindings();
  return pickers.map((picker) => picker.field);
}

export function checkbox(id: string, label: string, checked: boolean, disabled = false) {
  return element(
    "label",
    { className: "channel-check" },
    element("input", {
      id,
      type: "checkbox",
      ...(checked ? { checked: "" } : {}),
      ...(disabled ? { disabled: "" } : {}),
    }),
    label,
  );
}

function nativeDocument(label: string, value: unknown) {
  return element(
    "details",
    { className: "native-document channel-native" },
    element("summary", {}, label),
    element("pre", { tabindex: "0" }, JSON.stringify(value ?? null, null, 2)),
  );
}

function channelRoot(values: ChannelValues) {
  return isRecord(values?.channels) ? values.channels : {};
}

export function providerConfig(values: ChannelValues, provider: string): unknown {
  return channelRoot(values)[provider];
}

function statusOf(config: unknown) {
  if (config === undefined) {
    return { label: "Not configured", enabled: false };
  }
  if (isRecord(config) && config.enabled === false) {
    return { label: "Disabled", enabled: false };
  }
  return { label: "Configured (enabled)", enabled: true };
}

// OpenClaw matches plugins.allow, plugins.deny and plugins.entries keys by policy ID
// (pluginPolicyId), so ` Slack` in plugins.deny blocks the slack plugin, and the entries keyed
// `Slack` and `slack` merge into its one entry in key order (finding 3082).
function namesPlugin(list: unknown[], plugin: string) {
  const id = pluginPolicyId(plugin);
  return list.some((name) => pluginPolicyId(name) === id);
}

function pluginEntryKeys(entries: Record<string, unknown>, plugin: string) {
  const id = pluginPolicyId(plugin);
  return Object.keys(entries).filter((key) => pluginPolicyId(key) === id);
}

function pluginBlockReason(values: ChannelValues, provider: ChannelProvider) {
  const plugins = values?.plugins;
  if (plugins === undefined) {
    return null;
  }
  if (!isRecord(plugins)) {
    return "Plugin configuration is not an object.";
  }
  if (plugins.enabled === false) {
    return "Native plugins are disabled. Enable them through the Configuration API before configuring channels.";
  }
  if (Array.isArray(plugins.deny) && namesPlugin(plugins.deny, provider.plugin)) {
    return `${provider.name} is explicitly blocked in native plugin configuration.`;
  }
  if (plugins.allow !== undefined && !Array.isArray(plugins.allow)) {
    return "Plugin allow configuration is not an array.";
  }
  if (plugins.entries !== undefined && !isRecord(plugins.entries)) {
    return "Plugin entries configuration is not an object.";
  }
  const entries = isRecord(plugins.entries) ? plugins.entries : {};
  if (pluginEntryKeys(entries, provider.plugin).some((key) => !isRecord(entries[key]))) {
    return `${provider.name} plugin entry is not an object.`;
  }
  return null;
}

export function arrayOfStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function withProvider(values: ChannelValues, provider: string, config: ChannelValues) {
  const next = structuredClone(values) ?? {};
  const channels = isRecord(next.channels) ? { ...next.channels } : {};
  channels[provider] = config;
  next.channels = channels;
  return next;
}

function withPlugin(values: ChannelValues, provider: ChannelProvider) {
  const next = structuredClone(values) ?? {};
  const config = providerConfig(next, provider.id);
  if (isRecord(config) && config.enabled === false) {
    return next;
  }
  const plugin = provider.plugin;
  const plugins = isRecord(next.plugins) ? { ...next.plugins } : {};
  const entries = isRecord(plugins.entries) ? { ...plugins.entries } : {};
  const entry = isRecord(entries[plugin]) ? { ...entries[plugin] } : {};
  // An omitted allowlist must stay omitted; introducing one can exclude another Harness plugin.
  if (Array.isArray(plugins.allow) && !namesPlugin(plugins.allow, plugin)) {
    plugins.allow = [...plugins.allow, plugin];
  }
  // OpenClaw merges the entries of every spelling, and the last boolean `enabled` wins. The stored
  // key order is not the order the client wrote, so enable every spelling's `enabled: false`.
  for (const key of pluginEntryKeys(entries, plugin)) {
    const variant = entries[key];
    if (key !== plugin && isRecord(variant) && variant.enabled === false) {
      entries[key] = { ...variant, enabled: true };
    }
  }
  entries[plugin] = { ...entry, enabled: true };
  plugins.entries = entries;
  next.plugins = plugins;
  return next;
}

function errorText(error: Record<string, unknown>) {
  const message =
    typeof error.message === "string" ? error.message : "Channel settings could not be saved.";
  return withRequestId(message, typeof error.requestId === "string" ? error.requestId : undefined);
}

function renderCard(section: HTMLElement, state: ChannelState, provider: ChannelProvider) {
  const config = providerConfig(state.values, provider.id);
  const status = statusOf(config);
  const support = provider.support(state.values);
  const blockReason = pluginBlockReason(state.values, provider);
  const disabledByMode = state.executionMode === "embedded" && !status.enabled;
  const canOpen =
    !state.readOnly &&
    !state.outcomeUnknown &&
    !state.reloadRequired &&
    !disabledByMode &&
    !blockReason &&
    support.supported;
  const canDisable =
    !state.readOnly &&
    !state.outcomeUnknown &&
    !state.reloadRequired &&
    status.enabled &&
    isRecord(config);
  const action =
    status.label === "Not configured" ? `Configure ${provider.name}` : `Edit ${provider.name}`;
  // Offer credential setup before first use or while the channel is enabled.
  const setupShown =
    canOpen &&
    state.executionMode !== "embedded" &&
    (config === undefined || status.enabled) &&
    provider.secretBindings.some(
      (binding) =>
        !credentialSourceForBinding(
          state.drawerContext.secretBindings?.[binding.key],
          state.drawerContext.namespaceId,
        ),
    );
  // A disabled action is described by the reason shown on the card (findings 2495, D749), and
  // stays in the Tab order while it shows (class of finding 2899).
  const reasonId = `channel-${provider.id}-unavailable`;
  let reason: HTMLElement | null = null;
  if (state.readOnly) {
    // A read-only view offers no action, so it has nothing to describe.
  } else if (disabledByMode) {
    // Informational: Embedded Agents simply do not offer channels; nothing is wrong yet.
    reason = element(
      "p",
      { className: "hint", id: reasonId },
      "Channels require Dedicated execution. Embedded Agents can only keep channels disabled.",
    );
  } else if (blockReason) {
    reason = element(
      "p",
      { className: "status", "data-tone": "danger", id: reasonId },
      blockReason,
    );
  } else if (!support.supported) {
    reason = element(
      "p",
      { className: "status", "data-tone": "danger", id: reasonId },
      support.reason,
    );
  }
  const actionButton = state.readOnly
    ? null
    : button(action, () => openDrawer(section, state, provider));
  if (actionButton) {
    setUnavailable(actionButton, !canOpen, reason);
  }
  // Disable keeps a Secret this caller cannot operate: the hint under the card says which, and
  // describes the unavailable Disable (finding 2471).
  const disableReason =
    canDisable && state.disableRefusal
      ? element("p", { className: "hint" }, state.disableRefusal)
      : null;
  const disableButton = canDisable
    ? button(`Disable ${provider.name}`, () => void disableProvider(state, provider), {
        tone: "danger",
      })
    : null;
  if (disableButton) {
    setUnavailable(disableButton, Boolean(state.disableRefusal), disableReason);
  }
  const card = element(
    "section",
    { className: "agent-card channel-card" },
    element(
      "div",
      { className: "channel-card-row" },
      element(
        "div",
        {},
        element("h2", {}, provider.name, element("span", { className: "badge" }, status.label)),
        element(
          "p",
          {},
          support.supported ? provider.summary(support.config, status) : provider.description,
        ),
        setupShown ? element("p", { className: "hint" }, provider.setup) : null,
      ),
      element("div", { className: "channel-actions" }, actionButton, disableButton),
    ),
    disableReason,
  );
  const credentials = element("dl", { className: "configuration-summary" });
  for (const binding of provider.secretBindings) {
    credentials.append(
      element("dt", {}, `${binding.label} (${binding.key})`),
      element(
        "dd",
        {},
        renderBindingReference(
          state.drawerContext,
          state.drawerContext.secretBindings?.[binding.key],
        ),
      ),
    );
  }
  card.append(credentials);
  if (state.readOnly) {
    card.append(
      element(
        "p",
        { className: "hint" },
        state.copy.readOnlyCardMessage ?? "Values in a deployed version cannot be edited.",
      ),
    );
  } else if (reason) {
    card.append(reason);
    if (!disabledByMode && !blockReason && !support.supported) {
      card.append(nativeDocument(`${provider.name} native configuration`, support.config));
    }
  }
  return card;
}

async function disableProvider(state: ChannelState, provider: ChannelProvider) {
  state.error.replaceChildren();
  const current = providerConfig(state.values, provider.id);
  if (!isRecord(current)) {
    return;
  }
  const config = { ...current, enabled: false };
  await save(state, withProvider(state.values, provider.id, config), null, null, null, provider);
}

// The plain fields the reader changed from what the editor first showed (Secret and directory
// search boxes are not among them), and the Secrets they chose. A value the editor changed by
// itself, such as the DM user list a DM policy change clears, is not the reader's edit
// (finding 1509).
function draftChanges(draft: ChannelDraft | undefined) {
  if (!draft) {
    return { fields: {}, secrets: [], sources: [] };
  }
  const fields = Object.keys(draft?.initial ?? {}).filter((id) => {
    const field = draft.fields?.[id];
    const initial = draft.initial[id];
    return (
      field &&
      initial &&
      (draft.edited?.includes(id) ?? true) &&
      (field.value !== initial.value || field.checked !== initial.checked)
    );
  });
  // A Secret picked and then picked back is no change; carrying it would replace another
  // browser's binding with the old one.
  const secrets = Object.keys(draft?.changedSecrets ?? {}).filter(
    (key) =>
      !refsEqual(
        draft.secretBindings?.[key]?.source,
        draft.initialSecretBindings?.[key]?.source ?? {},
      ),
  );
  const currentBindings = draft.secretBindings ?? draft.initialSecretBindings;
  const sources = [
    ...new Set([
      ...Object.keys(draft.initialSecretBindings ?? {}),
      ...Object.keys(currentBindings ?? {}),
    ]),
  ].filter((key) => {
    const current = currentBindings?.[key]?.source;
    const initial = draft.initialSecretBindings?.[key]?.source;
    return (
      (current?.kind === "credential_source" || initial?.kind === "credential_source") &&
      !sameSource(current, initial)
    );
  });
  return {
    fields: Object.fromEntries(fields.map((id) => [id, draft.fields[id]!])),
    secrets,
    sources,
  };
}

// Whether the editor holds a change a reload or tab close would lose (finding 1902).
function unsavedChannelDraft(draft: unknown) {
  // This draft key is written only by captureDraft and carryDraft below.
  const changes = draftChanges(draft as ChannelDraft | undefined);
  return (
    Object.keys(changes.fields).length > 0 ||
    changes.secrets.length > 0 ||
    changes.sources.length > 0
  );
}

// A save conflict keeps the editor's changes: Reload draft reopens them over the reread
// settings instead of dropping them with the closed editor (finding 1504).
function carryDraft(
  state: ChannelState,
  dialog: HTMLDialogElement | null,
  provider: ChannelProvider,
) {
  const draft = dialog ? state.captureDraft?.() : undefined;
  const changes = draftChanges(draft);
  state.carriedDraft = null;
  if (
    draft?.provider !== provider.id ||
    (!Object.keys(changes.fields).length && !changes.secrets.length && !changes.sources.length)
  ) {
    state.drawerContext.drafts?.forget("channels");
    return;
  }
  const carried = { ...draft, carried: true, unresolved: false };
  state.carriedDraft = carried;
  state.drawerContext.drafts?.track("channels", () => carried);
  state.drawerContext.drafts?.unsavedWhen("channels", unsavedChannelDraft);
}

function carriedNotice(draft: ChannelDraft | null | undefined, provider: ChannelProvider) {
  if (!draft) {
    return "";
  }
  const names = draftChanges(draft)
    .secrets.map((key) => draft.changedSecrets?.[key]?.name)
    .filter((name) => typeof name === "string" && name.length);
  const secrets = names.length
    ? `, including the ${names.length === 1 ? "Secret" : "Secrets"} ${names.map((name) => `“${name}”`).join(" and ")}`
    : "";
  const sources = draftChanges(draft).sources.length
    ? ", including Credential Source bindings"
    : "";
  return ` Reload draft reopens your ${provider.name} edits over the saved settings${secrets}${sources}.`;
}

async function save(
  state: ChannelState,
  values: ChannelValues,
  dialog: HTMLDialogElement | null,
  targetError: HTMLElement | null,
  secretBindingUpdate: BindingUpdate | null | undefined,
  provider: ChannelProvider,
) {
  if (state.pending || state.outcomeUnknown || state.reloadRequired) {
    return;
  }
  state.pending = true;
  // A later save's result replaces the previous save's notice.
  state.savedNotice = "";
  state.onStateChange({ pending: true, outcomeUnknown: false });
  const controlsRoot = dialog ?? state.section;
  const errorNode = targetError ?? state.error;
  errorNode.replaceChildren();
  if (!dialog) {
    state.error.replaceChildren();
  }
  const controls = [
    ...controlsRoot.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>(
      "button, input, select",
    ),
  ].map((node) => ({
    node,
    disabled: node.disabled,
  }));
  for (const { node } of controls) {
    node.disabled = true;
  }
  let succeeded = false;
  try {
    await state.onSave(values, secretBindingUpdate ?? {});
    succeeded = true;
    if (state.section.isConnected) {
      state.drawerContext.drafts?.forget("channels");
    }
    dialog?.close();
    dialog?.remove();
  } catch (cause) {
    const error = responseFields(cause);
    state.outcomeUnknown = Boolean(error.outcomeUnknown);
    // Another save moved the Configuration: every later save from this page fails the same
    // way, so the section offers Reload draft instead of the editor (finding 1480).
    state.reloadRequired = !state.outcomeUnknown && Boolean(error.reloadRequired && state.onReload);
    const sectionError = state.outcomeUnknown || state.reloadRequired;
    if (sectionError) {
      if (state.reloadRequired) {
        carryDraft(state, dialog, provider);
      }
      dialog?.close();
      dialog?.remove();
    }
    (sectionError ? state.error : errorNode).replaceChildren(
      statusBlock(
        "danger",
        null,
        errorText(error) +
          (state.reloadRequired ? carriedNotice(state.carriedDraft, provider) : ""),
      ),
    );
  } finally {
    state.pending = false;
    state.onStateChange({
      pending: false,
      outcomeUnknown: state.outcomeUnknown,
      reloadRequired: state.reloadRequired,
    });
    if (succeeded && state.onSaved) {
      // The owner rebuilds the section from the saved state and focuses this provider's
      // action; until then the section shows the state before the save, so keep it disabled.
      for (const node of state.section.querySelectorAll<
        HTMLButtonElement | HTMLInputElement | HTMLSelectElement
      >("button, input, select")) {
        node.disabled = true;
      }
      void state.onSaved(provider ? `Edit ${provider.name}` : null);
    } else if (succeeded || !dialog || state.outcomeUnknown || state.reloadRequired) {
      state.rerender();
      if (!succeeded) {
        focusSaveOutcome(
          state.section,
          [state.section.querySelector(".channel-reload")],
          state.error.querySelector<HTMLElement>(":scope > :first-child"),
        );
      }
    } else {
      for (const { node, disabled } of controls) {
        node.disabled = disabled;
      }
      // Disabling the pressed button while saving dropped focus out of the dialog (finding 1481).
      focusSaveOutcome(
        dialog,
        [dialog.querySelector('button[type="submit"]')],
        errorNode.querySelector<HTMLElement>(":scope > :first-child"),
      );
    }
  }
}

export function input(id: string, value: string, attrs: Record<string, string | boolean> = {}) {
  return element("input", { id, value: value ?? "", autocomplete: "off", ...attrs });
}

const listValues = (value: string) => uniqueList(value.split(","));
const sameSource = (
  left: SecretBindings[string]["source"] | undefined,
  right: SecretBindings[string]["source"] | undefined,
) => (left === undefined ? right === undefined : refsEqual(left, right ?? {}));

function fieldValue(control: Control): FieldValue {
  return "checked" in control
    ? { value: control.value, checked: control.checked }
    : { value: control.value };
}

// How a control's value reads in a notice: an option's label, on or off, or the text itself.
function shownValue(field: Control, saved: FieldValue) {
  if (field.type === "checkbox") {
    return saved.checked ? "on" : "off";
  }
  const option = [...("options" in field ? field.options : [])].find(
    (item) => item.value === saved.value,
  );
  return `“${option?.textContent ?? saved.value}”`;
}

// Reapplies carried field edits over the reread settings the editor just rendered. Lists take
// the reader's added and removed entries; another value is reapplied, and when the other
// browser changed it too, the notice names the saved value as well (finding 1509).
function applyCarriedFields(
  provider: ChannelProvider,
  fields: Control[],
  carried: ReturnType<typeof draftChanges>,
  initial: ChannelDraft["initial"],
) {
  const applied: AppliedField[] = [];
  for (const field of fields) {
    const mine = carried.fields[field.id];
    const base = initial?.[field.id];
    if (!mine || !base) {
      continue;
    }
    const current = fieldValue(field);
    const isList = provider.listFields?.includes(field.id);
    const list = isList
      ? carryList(listValues(base.value), listValues(mine.value), listValues(current.value))
      : null;
    if (
      list
        ? list.value.join(",") === listValues(current.value).join(",")
        : current.value === mine.value && current.checked === mine.checked
    ) {
      continue;
    }
    if (field.disabled) {
      // The reloaded settings turn this field off (an Open DM policy, or Everyone in these
      // channels), so a save would ignore it: named as skipped, not applied.
      applied.push({ id: field.id, detail: "", skipped: true });
      continue;
    }
    let detail = "";
    if (list) {
      field.value = list.value.join(", ");
      detail = [
        list.added.length ? `added ${list.added.join(", ")}` : "",
        list.removed.length ? `removed ${list.removed.join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("; ");
    } else {
      if (carryValue(base, mine, current).conflict) {
        detail = `also changed in another browser, saved as ${shownValue(field, current)}`;
      }
      field.value = mine.value;
      if ("checked" in field) {
        field.checked = mine.checked ?? false;
      }
    }
    field.dispatchEvent(new Event("input"));
    field.dispatchEvent(new Event("change"));
    applied.push({ id: field.id, detail });
  }
  return applied;
}

function openDrawer(
  section: HTMLElement,
  state: ChannelState,
  provider: ChannelProvider,
  retained?: ChannelDraft,
) {
  if (state.pending || state.outcomeUnknown || state.reloadRequired) {
    return false;
  }
  const support = provider.support(state.values);
  if (!support.supported || pluginBlockReason(state.values, provider)) {
    return false;
  }
  section.querySelector("dialog")?.remove();
  const dialog = element("dialog", {
    className: "dialog dialog--drawer channel-dialog",
    "aria-label": `${statusOf(providerConfig(state.values, provider.id)).label === "Not configured" ? "Configure" : "Edit"} ${provider.name}`,
  });
  const config = support.config;
  const drawerContext: ChannelDrawerContext = {
    ...state.drawerContext,
    onEnrollmentPending(pending) {
      state.pending = pending;
      state.onStateChange({ pending, outcomeUnknown: state.outcomeUnknown });
    },
    isConfigured: providerConfig(state.values, provider.id) !== undefined,
    secretBindings:
      state.drawerContext.secretBindings === undefined
        ? undefined
        : structuredClone(state.drawerContext.secretBindings),
  };
  // A draft carried through a save conflict applies over the settings Reload draft rereads
  // (finding 1504). Reached any other way, it reopens like any retained draft.
  const carried = retained?.carried && retained.reloaded ? draftChanges(retained) : null;
  const baseline =
    retained && !carried
      ? retained.baseline
      : {
          fingerprint: state.drawerContext.baseline,
          configurationId: state.drawerContext.configurationId,
        };
  const stale = retained && !carried && baseline.fingerprint !== state.drawerContext.baseline;
  const unresolved = retained?.unresolved;
  if (carried && retained) {
    if (carried.secrets.length || carried.sources.length) {
      const carriedBindings = {
        ...structuredClone(state.drawerContext.secretBindings),
      };
      for (const key of [...carried.secrets, ...carried.sources]) {
        const binding = retained.secretBindings?.[key];
        if (binding) {
          carriedBindings[key] = structuredClone(binding);
        } else {
          delete carriedBindings[key];
        }
      }
      drawerContext.draftSecretBindings = carriedBindings;
      drawerContext.draftChangedSecrets = Object.fromEntries(
        carried.secrets.map((key) => [key, structuredClone(retained.changedSecrets![key]!)]),
      );
    }
  } else if (retained) {
    drawerContext.draftSecretBindings = structuredClone(retained.secretBindings);
    drawerContext.draftChangedSecrets = structuredClone(retained.changedSecrets);
  }
  const enabled = checkbox(
    `${provider.id}-enabled`,
    `Enable ${provider.name}`,
    config.enabled !== false,
  );
  const body = element("form", { method: "dialog", className: "channel-drawer-form" });
  validateOnSubmit(body);
  const carriedNote = carried
    ? element("p", { className: "hint", role: "status", id: `${provider.id}-carried-edits` })
    : null;
  const feedback = element("div", { "aria-live": "polite" });
  // An editor reopened by Reload draft has no opener left to return focus to.
  const keepFocus = () => {
    const active = globalThis.document.activeElement;
    if (!active || active === globalThis.document.body || !active.isConnected) {
      [...section.querySelectorAll<HTMLButtonElement>(".channel-actions button")]
        .find((node) => node.textContent.endsWith(` ${provider.name}`) && !node.disabled)
        ?.focus();
    }
  };
  const discard = () => {
    state.drawerContext.drafts?.forget("channels");
    dialog.close();
    dialog.remove();
    keepFocus();
  };
  const cancel = button("Cancel", discard);
  const submit = element(
    "button",
    { type: "submit", className: "button button--primary" },
    state.copy.saveLabel ?? "Save configuration",
  );
  body.append(
    element(
      "div",
      { className: "channel-drawer-head" },
      element(
        "h2",
        {},
        `${statusOf(providerConfig(state.values, provider.id)).label === "Not configured" ? "Configure" : "Edit"} ${provider.name}`,
      ),
      button("Close", discard),
    ),
    statusBlock(
      "info",
      null,
      state.copy.drawerNotice ??
        "New version. Changes affect future deployments using this Configuration. Configure model credentials in the Credentials tab before deploying.",
    ),
    ...(carriedNote ? [carriedNote] : []),
    enabled,
  );
  provider.appendFields(body, config, drawerContext);
  // Only ordinary channel controls belong to this draft. Enrollment fields own their input.
  const fields = [
    ...body.querySelectorAll<Control>(
      "input[id]:not([type=password]):not([data-credential-enrollment]), select[id]:not([data-channel-binding]), textarea[id]",
    ),
  ];
  const fieldValues = (list: Control[]): Record<string, FieldValue> =>
    Object.fromEntries(list.map((field) => [field.id, fieldValue(field)]));
  // What the plain fields first showed, so a conflict carries only the reader's changes.
  const initial =
    retained && !carried
      ? retained.initial
      : fieldValues(fields.filter((field) => field.getAttribute("role") !== "combobox"));
  const initialSecretBindings =
    retained && !carried
      ? structuredClone(retained.initialSecretBindings)
      : structuredClone(state.drawerContext.secretBindings);
  // The fields the reader changed. The editor's own follow-on changes fire no input event, so
  // they stay out (finding 1509).
  const edited = new Set(retained && !carried ? (retained.edited ?? []) : []);
  let applied: AppliedField[] = [];
  if (carried && retained) {
    applied = applyCarriedFields(provider, fields, carried, retained.initial);
    for (const { id, skipped } of applied) {
      if (!skipped) {
        edited.add(id);
      }
    }
  } else {
    for (const field of fields) {
      const saved = retained?.fields?.[field.id];
      if (saved) {
        field.value = saved.value;
        if ("checked" in field) {
          field.checked = saved.checked ?? false;
        }
        field.dispatchEvent(new Event("input"));
        field.dispatchEvent(new Event("change"));
      }
    }
  }
  const markEdited = (event: Event) => {
    const field = fields.find((field) => field === event.target);
    if (field) {
      edited.add(field.id);
    }
  };
  body.addEventListener("input", markEdited);
  body.addEventListener("change", markEdited);
  if (carriedNote && carried && retained) {
    // Name what was reapplied, so the reader can see what overrides the reread settings.
    const fieldName = ({ id, detail }: AppliedField) => {
      const field = fields.find((node) => node.id === id);
      // Directory-backed lists label their search box, not the hidden list input.
      const label =
        body.querySelector(`label[for="${id}"]`) ??
        body.querySelector(`label[for="${id}-search"]`) ??
        field?.closest("label");
      const name = label?.textContent?.trim() || id;
      return detail ? `${name} (${detail})` : name;
    };
    const skipped = applied.filter((entry) => entry.skipped).map(fieldName);
    const names = [
      ...applied.filter((entry) => !entry.skipped).map(fieldName),
      ...[...carried.secrets, ...carried.sources].map((key) => {
        const label = provider.secretBindings.find((binding) => binding.key === key)?.label ?? key;
        const saved = state.drawerContext.secretBindings?.[key]?.source;
        // Another browser bound a different Secret here too; the reader's choice is shown.
        return !sameSource(saved, retained.initialSecretBindings?.[key]?.source) &&
          !sameSource(saved, retained.secretBindings?.[key]?.source)
          ? `${label} (also changed in another browser)`
          : label;
      }),
    ];
    carriedNote.textContent =
      names.length || skipped.length
        ? [
            names.length
              ? `Your edits are applied over the reloaded settings: ${names.join(", ")}.`
              : "",
            skipped.length
              ? `Not applied, because the reloaded settings turn ${skipped.length === 1 ? "it" : "them"} off: ${skipped.join(", ")}.`
              : "",
            "Review them, then save.",
          ]
            .filter(Boolean)
            .join(" ")
        : "The reloaded settings already include your edits.";
    dialog.setAttribute("aria-describedby", carriedNote.id);
  }
  const captureDraft = (): ChannelDraft => ({
    provider: provider.id,
    baseline,
    initial,
    initialSecretBindings,
    edited: [...edited],
    fields: fieldValues(fields),
    secretBindings: structuredClone(drawerContext.draftSecretBindings),
    changedSecrets: structuredClone(drawerContext.draftChangedSecrets),
    unresolved: unresolved || state.pending || state.outcomeUnknown,
  });
  // A save that changes nothing still writes a new Configuration generation and says it saved
  // (finding 2482), so Save waits for a change, as Channel Secrets does. A provider not yet
  // configured saves the settings shown, and Create Agent's drawer only stages its settings.
  const unchanged = () =>
    !drawerContext.creating && drawerContext.isConfigured && !unsavedChannelDraft(captureDraft());
  const updateSubmit = () => {
    submit.disabled = Boolean(stale || unresolved || unchanged());
  };
  body.addEventListener("input", updateSubmit);
  body.addEventListener("change", updateSubmit);
  state.captureDraft = captureDraft;
  state.carriedDraft = null;
  state.drawerContext.drafts?.track("channels", captureDraft);
  state.drawerContext.drafts?.unsavedWhen("channels", unsavedChannelDraft);
  updateSubmit();
  if (stale || unresolved) {
    feedback.append(
      statusBlock(
        "danger",
        null,
        unresolved
          ? "Outcome unknown. Cancel this editor and reload the page to inspect saved settings before saving again."
          : "The saved Configuration changed while you were editing. Cancel this editor to use current settings.",
      ),
    );
  }
  if (state.copy.drawerFootnote) {
    body.append(element("p", { className: "muted" }, state.copy.drawerFootnote));
  }
  body.append(feedback, element("div", { className: "dialog-actions" }, cancel, submit));
  body.addEventListener("submit", (event) => {
    event.preventDefault();
    if (state.pending || stale || unresolved || unchanged()) {
      return;
    }
    if (
      state.executionMode === "embedded" &&
      body.querySelector<HTMLInputElement>(`#${provider.id}-enabled`)?.checked
    ) {
      feedback.replaceChildren(
        statusBlock("danger", null, "Channels require Dedicated execution."),
      );
      return;
    }
    const validationError = body.querySelector(".credential-enrollment:not([hidden])")
      ? "Create the new credential or Cancel before saving channel settings."
      : provider.validate(body);
    if (validationError) {
      feedback.replaceChildren(statusBlock("danger", null, validationError));
      return;
    }
    const nextValues = provider.updatedValues(state.values, body);
    const secretBindingUpdate =
      drawerContext.draftSecretBindings === undefined
        ? undefined
        : { secretBindings: drawerContext.draftSecretBindings };
    void save(
      state,
      withPlugin(nextValues, provider),
      dialog,
      feedback,
      secretBindingUpdate,
      provider,
    );
  });
  dialog.addEventListener("cancel", (event) => {
    if (state.pending) {
      event.preventDefault();
    } else {
      state.drawerContext.drafts?.forget("channels");
    }
  });
  dialog.append(body);
  dismissOnBackdrop(dialog);
  section.append(dialog);
  dialog.addEventListener(
    "close",
    () => {
      dialog.remove();
      keepFocus();
    },
    { once: true },
  );
  dialog.showModal();
  dialog.querySelector<HTMLElement>("input, button")?.focus();
  return true;
}

export function renderChannelSection(
  {
    values,
    executionMode,
    readOnly,
    onSave,
    onStateChange = () => {},
    onReload,
    onSaved,
    savedNotice = "",
    copy = {},
    disableRefusal = null,
    drawerContext,
  }: ChannelSectionOptions,
  providers: readonly ChannelProvider[],
) {
  const section = element("section", { className: "channels-section" });
  const state: ChannelState = {
    values,
    executionMode,
    readOnly,
    onSave,
    onStateChange,
    ...(onReload ? { onReload } : {}),
    ...(onSaved ? { onSaved } : {}),
    savedNotice,
    section,
    copy,
    disableRefusal,
    drawerContext,
    pending: false,
    outcomeUnknown: false,
    reloadRequired: false,
    error: element("div", { "aria-live": "polite" }),
    rerender: () => render(),
  };
  function render() {
    section.replaceChildren(
      element(
        "div",
        { className: "channel-heading" },
        element(
          "div",
          {},
          element("h2", {}, "Channels"),
          element(
            "p",
            { className: "muted" },
            readOnly
              ? (copy.readOnlyDescription ??
                  "These are the viewed version’s immutable channel settings.")
              : (copy.editableDescription ??
                  "Save and Disable update only the shared Configuration draft. They do not stop or disable a running Agent or change deployed versions."),
          ),
        ),
      ),
      ...(state.savedNotice
        ? [element("p", { className: "hint", role: "status" }, state.savedNotice)]
        : []),
      state.error,
      ...((state.outcomeUnknown || state.reloadRequired) && state.onReload
        ? [element("div", { className: "form-actions" }, reloadButton())]
        : []),
      ...providers.map((provider) => renderCard(section, state, provider)),
    );
  }
  function reloadButton() {
    const reload = button(
      "Reload draft",
      () => {
        reload.disabled = true;
        if (state.reloadRequired && state.carriedDraft) {
          // Only this reload applies the carried edits over the settings it rereads.
          state.carriedDraft.reloaded = true;
        } else {
          // Nothing carried: the reloaded section starts from the saved state.
          state.drawerContext.drafts?.forget("channels");
        }
        void state.onReload?.();
      },
      { className: "channel-reload" },
    );
    return reload;
  }
  render();
  const retained = drawerContext.drafts?.get("channels") as ChannelDraft | undefined;
  if (retained && !readOnly) {
    queueMicrotask(() => {
      if (!section.isConnected) {
        return;
      }
      const provider = providers.find((item) => item.id === retained.provider);
      const carried = retained.carried && retained.reloaded;
      // Carried edits apply only to the Configuration they were made on: another browser may
      // have moved this Agent to one other Agents share (finding 1510).
      const moved =
        carried &&
        (!retained.baseline.configurationId ||
          retained.baseline.configurationId !== drawerContext.configurationId);
      const opened = provider && !moved && openDrawer(section, state, provider, retained);
      if (carried && !opened) {
        // A declined carried draft would otherwise reopen on a later visit.
        drawerContext.drafts?.forget("channels");
        state.error.replaceChildren(
          element(
            "p",
            { className: "hint", role: "status" },
            moved
              ? `Your ${provider?.name ?? "channel"} edits were not reapplied: this Agent now uses another Configuration.`
              : `Your ${provider?.name ?? "channel"} edits were not reapplied: the reloaded settings cannot be edited here.`,
          ),
        );
      }
    });
  }
  return section;
}
