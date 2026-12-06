import type {
  Agent,
  Configuration,
  CredentialSourceReference,
  OpenClawConfigurationDocument,
  SecretBinding,
  SecretBindings,
} from "@openclaw-enterprise/contracts";
import { namedDenial, requestFailure, responseFields } from "../api-client.mjs";
import {
  createCredentialSourcePicker,
  staticCredentialSourceSelection,
} from "../credential-source-picker.mjs";
import { sameValue } from "../carry.mjs";
import { element, button, setUnavailable, focusSaveOutcome, validateFields } from "../dom.mjs";
import {
  environmentReferenceNames,
  secretInputShorthandName,
  wholeEnvironmentReferenceName,
} from "../environment-references.mjs";
import {
  askInstallationAdministrator,
  CHANNEL_BINDING_PLACES,
  channelBindingRefusal,
  channelMissingBindingRefusal,
  configurationConflictMessage,
  isStaleGeneration,
  namespacePath,
  SAVE_REFUSALS,
} from "./list.mjs";
import type { AgentAccessContext } from "./credential-access.mjs";

export const SLACK_SECRET_BINDINGS = [
  { key: "SLACK_APP_TOKEN", label: "Slack app token" },
  { key: "SLACK_BOT_TOKEN", label: "Slack bot token" },
];
export const TEAMS_SECRET_BINDINGS = [{ key: "MSTEAMS_APP_PASSWORD", label: "Teams app password" }];
// The credential bindings the channel editors write, with the labels the console shows.
const STANDARD_BINDINGS = [...SLACK_SECRET_BINDINGS, ...TEAMS_SECRET_BINDINGS];
const isChannelBindingKey = (key: string) =>
  STANDARD_BINDINGS.some((binding) => binding.key === key);
const bindingLabel = (key: string) =>
  STANDARD_BINDINGS.find((binding) => binding.key === key)?.label ?? key;
function channelPolicy(values: unknown, provider: string) {
  return responseFields(responseFields(values).channels)[provider];
}

function channelEnabled(values: unknown, provider: string) {
  const policy = channelPolicy(values, provider);
  return (
    policy !== null &&
    typeof policy === "object" &&
    !Array.isArray(policy) &&
    responseFields(policy).enabled !== false
  );
}

// The environment key a channel credential reads, as its Channel Driver reads it: an env
// SecretRef's id, or NAME when the value is exactly one `${NAME}` (finding 2513).
function environmentKey(token: unknown) {
  if (typeof token === "string") {
    return wholeEnvironmentReferenceName(token);
  }
  const { source, id } = responseFields(token);
  return source === "env" && typeof id === "string" ? id : undefined;
}

// Slack's secret-input fields, on the channel and on each named account: `SLACK_SECRET_INPUTS` in
// packages/occ/src/channel-secret-bindings.ts, which Configuration save reads.
const SLACK_SECRET_INPUTS: readonly (readonly string[])[] = [
  ["appToken"],
  ["botToken"],
  ["signingSecret"],
  ["userToken"],
  ["relay", "authToken"],
];
const sameKeys = (left: readonly (string | number)[], right: readonly string[]) =>
  left.length === right.length && right.every((key, index) => left[index] === key);
const isSlackSecretInput = (keys: readonly (string | number)[]) =>
  SLACK_SECRET_INPUTS.some(
    (field) =>
      sameKeys(keys, field) ||
      (keys[0] === "accounts" && typeof keys[1] === "string" && sameKeys(keys.slice(2), field)),
  );

// Each environment name in the Slack settings that Configuration save requires a binding for, as
// `requireChannelSecretBindings` reads it: an env SecretRef's id anywhere, each `${NAME}` without
// a fallback, and in a secret-input field also `${NAME:-text}` and `$NAME`. That covers the
// tokens and named accounts' keys, and the signing secret, user token and relay token, which a
// save refuses unbound too (finding 2554). Record which names are used in an enabled credential
// slot so policy selections cannot become credential bindings.
function slackSettingReferences(
  value: unknown,
  keys: readonly (string | number)[] = [],
  names = new Map<string, boolean>(),
  accountEnabled = true,
) {
  const secretInput = isSlackSecretInput(keys);
  const add = (name: string) =>
    names.set(name, (secretInput && accountEnabled) || names.get(name) === true);
  if (typeof value === "string") {
    const shorthand = secretInput ? secretInputShorthandName(value) : undefined;
    for (const name of [
      ...environmentReferenceNames(value, { fallbacks: secretInput }),
      ...(shorthand === undefined ? [] : [shorthand]),
    ]) {
      add(name);
    }
  } else if (Array.isArray(value)) {
    value.forEach((item, index) =>
      slackSettingReferences(item, [...keys, index], names, accountEnabled),
    );
  } else if (value !== null && typeof value === "object") {
    const record = responseFields(value);
    if (record.source === "env" && typeof record.id === "string" && record.id.length > 0) {
      add(record.id);
    }
    for (const [key, item] of Object.entries(record)) {
      slackSettingReferences(
        item,
        [...keys, key],
        names,
        accountEnabled &&
          !(keys.length === 1 && keys[0] === "accounts" && responseFields(item).enabled === false),
      );
    }
  }
  return names;
}

// The keys the default account's tokens read, as the Slack Channel Driver reads them, with the
// token that reads each: each token's own key; the standard name for a token that names none
// (absent, or a form save refuses, which a save from this tab then reports); and no app token in
// HTTP mode unless one is referenced (finding 2526). HTTP mode never reads the app token, but save
// still needs a binding for each name it references, `$NAME` and `${NAME:-text}` included, so
// those count too (finding 2541).
type SlackTokenRole = "appToken" | "botToken";
const STANDARD_SLACK_KEYS: Readonly<Record<SlackTokenRole, string>> = {
  appToken: "SLACK_APP_TOKEN",
  botToken: "SLACK_BOT_TOKEN",
};
function defaultSlackAccountReads(slack: Record<string, unknown>) {
  const reads: { role: SlackTokenRole; key: string }[] = [];
  const http = slack.mode === "http";
  for (const role of ["appToken", "botToken"] as const) {
    const token = slack[role];
    const key = environmentKey(token);
    if (role === "appToken" && http) {
      const shorthand = typeof token === "string" ? secretInputShorthandName(token) : undefined;
      const names =
        typeof token === "string"
          ? [...environmentReferenceNames(token), ...(shorthand === undefined ? [] : [shorthand])]
          : key === undefined
            ? []
            : [key];
      reads.push(...names.map((name) => ({ role, key: name })));
    } else {
      reads.push({ role, key: key ?? STANDARD_SLACK_KEYS[role] });
    }
  }
  return reads;
}

const usesNamedSlackAccounts = (values: unknown) => {
  const slack = responseFields(channelPolicy(values, "slack"));
  return slack.accounts !== undefined || slack.account !== undefined;
};

// The keys the Credentials tab lists and Deploy waits for: every name save requires a binding
// for, and the standard name a default-account token without a key reads. Named accounts must not
// use the standard keys: OpenClaw reads SLACK_APP_TOKEN and SLACK_BOT_TOKEN as an extra implicit
// default account, so for them only the referenced names count.
function slackBindingReferences(values: unknown) {
  const slack = responseFields(channelPolicy(values, "slack"));
  const references = slackSettingReferences(slack);
  if (!usesNamedSlackAccounts(values)) {
    for (const { key } of defaultSlackAccountReads(slack)) {
      references.set(key, true);
    }
  }
  return references;
}

/** Credential slots in enabled Slack settings that need Source bindings. */
export function slackCredentialBindingKeys(values: unknown) {
  if (!channelEnabled(values, "slack")) {
    return [];
  }
  return [...slackBindingReferences(values)]
    .filter(([, credential]) => credential)
    .map(([key]) => key)
    .sort();
}

/** Stage Source bindings beside unsaved native channel Configuration values. */
export function createChannelCredentialBindingFields(
  context: Parameters<typeof createCredentialSourcePicker>[0],
  options: {
    values: unknown;
    bindings: SecretBindings;
    currentBindings?: SecretBindings;
    excludeKeys?: readonly string[];
    disabled?: boolean;
    onChange(key: string, binding: SecretBinding | undefined): void;
  },
) {
  const excluded = new Set(options.excludeKeys ?? []);
  const bindings = channelBindings(options.values).filter(({ key }) => !excluded.has(key));
  const fields = element("fieldset", {
    className: "credential-binding-fields",
    hidden: bindings.length === 0,
  });
  fields.disabled = options.disabled === true;
  if (!bindings.length) {
    return fields;
  }
  fields.append(
    element("legend", {}, `${credentialChannels(options.values)} credential bindings`),
    element(
      "p",
      { className: "hint" },
      `Choose a ready static Credential Source for each referenced ${credentialChannels(options.values)} credential. These bindings save with the Configuration.`,
    ),
  );
  for (const { provider, key, label } of bindings) {
    const currentId = credentialSourceForBinding(
      options.currentBindings?.[key],
      context.namespaceId,
    )?.id;
    const picker = createCredentialSourcePicker(context, {
      ...staticCredentialSourceSelection,
      id: `${provider}-binding-${key.toLowerCase().replaceAll("_", "-")}`,
      label,
      initial: credentialSourceForBinding(options.bindings[key], context.namespaceId),
      ...(currentId ? { currentId } : {}),
      onChange(source) {
        options.onChange(key, source ? { source, delivery: { type: "env" } } : undefined);
      },
    });
    picker.setActive(true);
    fields.append(picker.field);
  }
  return fields;
}

// A familiar label is accurate only when the default account uses the standard key for that role.
function slackBindingLabel(values: unknown, key: string) {
  if (!usesNamedSlackAccounts(values)) {
    const reads = defaultSlackAccountReads(responseFields(channelPolicy(values, "slack")));
    const matches = reads.filter((read) => read.key === key);
    if (matches.length === 1 && STANDARD_SLACK_KEYS[matches[0]!.role] === key) {
      return bindingLabel(key);
    }
  }
  return key;
}

const teamsEnabled = (values: unknown) => channelEnabled(values, "msteams");
const channelsEnabled = (values: unknown) =>
  channelEnabled(values, "slack") || teamsEnabled(values);

// The key the Teams app password reads: an env SecretRef's id, one whole `${NAME}`, or `$NAME`.
function teamsPasswordKey(values: unknown) {
  const password = responseFields(channelPolicy(values, "msteams")).appPassword;
  return (
    environmentKey(password) ??
    (typeof password === "string" ? secretInputShorthandName(password) : undefined)
  );
}

/** Channel references needing a Source binding, with the provider that reads each. */
function channelBindings(values: unknown) {
  const slack = slackCredentialBindingKeys(values).map((key) => ({
    provider: "slack",
    key,
    label: slackBindingLabel(values, key),
  }));
  const teamsKey = teamsEnabled(values) ? teamsPasswordKey(values) : undefined;
  const teams =
    teamsKey === undefined || slack.some(({ key }) => key === teamsKey)
      ? []
      : [{ provider: "msteams", key: teamsKey, label: bindingLabel(teamsKey) }];
  return [...slack, ...teams];
}

export function channelCredentialBindingKeys(values: unknown) {
  return channelBindings(values).map(({ key }) => key);
}

// The enabled channels a credential message names.
function credentialChannels(values: unknown) {
  const slack = channelEnabled(values, "slack");
  const teams = teamsEnabled(values);
  if (slack && teams) {
    return "channel";
  }
  return teams ? "Teams" : "Slack";
}

type ChannelBindings = Pick<Configuration, "secretBindings">;

export function credentialSourceForBinding(
  binding: unknown,
  namespaceId?: string,
): CredentialSourceReference | null {
  const source = responseFields(responseFields(binding).source);
  return source.kind === "credential_source" &&
    typeof source.namespaceId === "string" &&
    (namespaceId === undefined || source.namespaceId === namespaceId) &&
    typeof source.id === "string" &&
    source.id
    ? { kind: "credential_source", namespaceId: source.namespaceId, id: source.id }
    : null;
}

// Without an environment reference there is no binding to choose; the Teams editor writes one.
export function channelCredentialBlockReason(values: unknown) {
  return teamsEnabled(values) && teamsPasswordKey(values) === undefined
    ? "Set the Teams app password in Channels before deploying."
    : null;
}

export function missingChannelCredentialGroups(values: unknown, configuration: ChannelBindings) {
  const teamsKey = teamsEnabled(values) ? teamsPasswordKey(values) : undefined;
  return [
    ...missingSlackCredentialGroups(values, configuration),
    ...(teamsKey !== undefined &&
    !credentialSourceForBinding(configuration?.secretBindings?.[teamsKey])
      ? ["Teams app password credential binding"]
      : []),
  ];
}

function missingSlackCredentialGroups(values: unknown, configuration: ChannelBindings) {
  if (!channelEnabled(values, "slack")) {
    return [];
  }
  // Deployment also needs references edited in the general Gateway binding form.
  const keys = [...slackBindingReferences(values).keys()].sort();
  const unbound = keys.filter(
    (key) => !credentialSourceForBinding(configuration?.secretBindings?.[key]),
  );
  if (!unbound.length) {
    return [];
  }
  // The standard pair is what the form binds; other keys are named.
  const defaultReads = usesNamedSlackAccounts(values)
    ? []
    : defaultSlackAccountReads(responseFields(channelPolicy(values, "slack")));
  return defaultReads.length === SLACK_SECRET_BINDINGS.length &&
    defaultReads.every(({ role, key }) => STANDARD_SLACK_KEYS[role] === key) &&
    unbound.every((key) => SLACK_SECRET_BINDINGS.some((binding) => binding.key === key))
    ? ["Slack credential bindings"]
    : [`Slack credential bindings (${unbound.join(", ")})`];
}

export function hasRequiredChannelCredentials(values: unknown, configuration: ChannelBindings) {
  return (
    channelCredentialBlockReason(values) === null &&
    missingChannelCredentialGroups(values, configuration).length === 0
  );
}

type SaveFailure = ReturnType<typeof requestFailure> & {
  step: "configuration" | "preflight";
  refusal?: string | undefined;
};

// Where to fix a channel setting a channel credential save was refused for. A refusal that asks only
// for a binding gets where the console binds one instead: the Configuration JSON editor saves no
// bindings (finding 2542).
const CHANNEL_SETTING_REMEDY =
  "Fix that setting in the Configuration JSON editor on the Configuration tab. Select any newly required Credential Sources there before saving.";
const channelRefusalRemedy = (refusal: string) =>
  channelMissingBindingRefusal(refusal)
    ? `To fix it, ${CHANNEL_BINDING_PLACES}`
    : CHANNEL_SETTING_REMEDY;

function credentialSaveError(error: SaveFailure) {
  let text;
  if (error.status === 403) {
    // A refused Configuration update names the grants it needs (finding 1839), or the chosen
    // Secrets a fresh answer says the caller may not operate (finding 2453).
    text = error.refusal ?? SAVE_REFUSALS.configuration;
  } else if (error.status === 409) {
    text =
      configurationConflictMessage(error, true) ??
      "Credential metadata conflicts with the saved Agent state or selected Credential Sources.";
  } else if (error.status === 400) {
    // The save resends the stored values, so a channel setting saved before a rule refused its
    // form is refused here too: no Secret choice fixes it (finding 2529).
    const refusal = channelBindingRefusal(error);
    text =
      refusal === undefined
        ? "Check the selected Credential Sources and reload this Agent."
        : `${refusal} ${channelRefusalRemedy(refusal)}`;
  } else if (error.status === 429) {
    text = "Too many requests. Wait before trying again.";
  } else if (error.status === 404) {
    text = "Credential metadata is unavailable for this Agent. Check the ID and your access.";
  } else {
    text = "Outcome unknown. Reload this Agent to confirm the saved credential bindings.";
  }
  return text + (error.requestId ? ` Request ID: ${error.requestId}` : "");
}

// Why a saved Namespace Secret or authentication source still waits for an Agent access grant:
// the grant was refused (403), its outcome could not be confirmed, the Namespace's IAM policy
// shows none, or a session known not to administer the Installation sent no grant, so nothing
// verified it (findings 1920, 2259).
export type SecretGrantProblem = "refused" | "unconfirmed" | "missing" | "unverified";

// The words one grant path's warnings use: what saved (null after a retry, which saves nothing),
// the credential the Agent waits for, what a refused grant means, the control an Installation
// administrator selects to grant it, and the retry this page offers.
export interface GrantWarningSubject {
  saved: string | null;
  credential: string;
  refusal: string;
  access: string;
  bound: string;
  administratorStep: string;
  retry: string;
}

// Granting an Agent a credential writes Namespace IAM policy, which needs Installation
// administration (UX plan A2): a refused or unverified grant names who finishes it and how. The
// Namespace Secret and harness authentication paths share these words (findings 1920, 2259).
const ADMINISTRATOR_STEP = (step: string) =>
  askInstallationAdministrator(`open this Agent's Credentials and select ${step}`);
// A retry saved nothing, so its outcome names only the grant problem (finding 3023).
const savedBut = (saved: string | null, problem: string) =>
  saved === null
    ? `${problem.charAt(0).toUpperCase()}${problem.slice(1)}`
    : `${saved} saved, but ${problem}`;
const GRANT_WARNINGS: Record<SecretGrantProblem, (subject: GrantWarningSubject) => string> = {
  refused: ({ saved, refusal, administratorStep }) =>
    `${savedBut(saved, refusal)}. Granting it ${ADMINISTRATOR_STEP(administratorStep)}`,
  unconfirmed: ({ saved, access, retry }) =>
    `${savedBut(saved, `${access} could not be confirmed`)}. Select ${retry}${saved === null ? " again" : ""}; if it is refused, ask an Installation administrator.`,
  // Only an Installation administrator's console reads a missing grant, so it names the
  // administrator's step (finding 2260).
  missing: ({ bound, administratorStep }) =>
    `This Agent has no access to ${bound}, so deploying it would be refused. Select ${administratorStep} to grant it.`,
  unverified: ({ saved, credential, administratorStep }) =>
    `${savedBut(saved, `this session did not verify that this Agent can use ${credential}`)}. Granting access ${ADMINISTRATOR_STEP(administratorStep)}`,
};

// A reader this page offers no Retry, such as an administrator whose access ended after the policy
// read or after a grant request failed, is told who grants a missing or unconfirmed grant instead
// of a step they cannot take (finding 2949). Refused and unverified grants already name them.
const NO_RETRY_GRANT_WARNINGS: Partial<
  Record<SecretGrantProblem, (subject: GrantWarningSubject) => string>
> = {
  unconfirmed: ({ saved, access, administratorStep }) =>
    `${savedBut(saved, `${access} could not be confirmed`)}. Confirming access ${ADMINISTRATOR_STEP(administratorStep)}`,
  missing: ({ bound, administratorStep }) =>
    `This Agent has no access to ${bound}, so deploying it would be refused. Granting it ${ADMINISTRATOR_STEP(administratorStep)}`,
};

export function grantWarning(
  problem: SecretGrantProblem,
  subject: GrantWarningSubject,
  canRetry = true,
) {
  return ((!canRetry && NO_RETRY_GRANT_WARNINGS[problem]) || GRANT_WARNINGS[problem])(subject);
}

// The harness authentication source's grant. A refusal reports the refused request, not the
// Agent's access, which nothing read. An administrator saves the source again, which grants it;
// their console reads the IAM policy and names that step when the grant is missing (findings
// 2259, 2260).
export function harnessGrantSubject(kind: "secret" | "credential_source"): GrantWarningSubject {
  const noun = kind === "secret" ? "Secret" : "credential source";
  return {
    saved: "Authentication source",
    credential: `the selected ${noun}`,
    refusal: `the request to grant this Agent access to the selected ${noun} was refused`,
    access: `this Agent's ${noun} access`,
    bound: `its authentication ${noun}`,
    administratorStep: "Save authentication source",
    retry: "Retry credential access",
  };
}

// A definite answer to a grant request is a known outcome: 403 is refused (only an Installation
// administrator can grant), and 400/404/409/429 left it ungranted for now. A lost answer, a
// timeout (408) or a 5xx may have granted it, so the outcome stays unknown (finding 1920).
export function grantProblemFor(status: number | undefined): SecretGrantProblem | null {
  if (status === 403) {
    return "refused";
  }
  return status !== undefined && [400, 404, 409, 429].includes(status) ? "unconfirmed" : null;
}

interface SourceDraft {
  secretBindings: Record<string, SecretBinding>;
}

export interface CarriedChannelSources extends SourceDraft {
  configurationId: string;
  initialSecretBindings: SecretBindings;
}

interface ChannelState {
  agent: Pick<Agent, "id">;
  configuration: Configuration;
  values: OpenClawConfigurationDocument;
  saving: boolean;
  saveError: SaveFailure | null;
  saveMessage: string;
  outcomeUnknown: boolean;
  reloadRequired: boolean;
  draftSeed: SourceDraft | null;
  unsavedSources: boolean;
  carried: CarriedChannelSources | null;
  carriedNote: string;
}

// Confirm the new generation and bindings before reporting the Configuration saved.
function confirmedConfiguration(
  result: unknown,
  previous: Configuration,
  values: OpenClawConfigurationDocument,
  secretBindings: SecretBindings,
): Configuration {
  const saved = responseFields(result);
  const { generation } = saved;
  if (
    saved.id !== previous.id ||
    saved.namespaceId !== previous.namespaceId ||
    typeof generation !== "number" ||
    !Number.isSafeInteger(generation) ||
    generation <= previous.generation ||
    !sameValue(saved.values, values) ||
    !sameValue(saved.secretBindings, secretBindings)
  ) {
    // A successful but unrecognizable response cannot justify another write.
    throw new Error("The save response did not confirm the submitted credential bindings.");
  }
  return { ...previous, generation, values, secretBindings };
}

// Reapplies Source choices a save conflict carried over the reread bindings, when they were
// made on this Configuration. A choice another browser also changed is named (finding 1512).
function applyCarriedSources(state: ChannelState, carried: CarriedChannelSources | null) {
  if (!carried) {
    return;
  }
  if (carried.configurationId !== state.configuration.id) {
    state.carriedNote =
      "Your Credential Source choices were not reapplied: this Agent now uses another Configuration.";
    return;
  }
  // No channel credential form renders for these, so the note shows in the section instead
  // (finding 1525).
  if (!channelsEnabled(state.values)) {
    state.carriedNote =
      "Your Credential Source choices were not reapplied: channels are off in the reloaded Configuration.";
    return;
  }
  const form = channelBindings(state.values);
  const saved = state.configuration.secretBindings ?? {};
  const secretBindings = { ...saved };
  const names: string[] = [];
  for (const { key, label } of form) {
    const choice = carried.secretBindings[key];
    const initial = credentialSourceForBinding(carried.initialSecretBindings[key])?.id;
    const current = credentialSourceForBinding(saved[key])?.id;
    const selected = credentialSourceForBinding(choice)?.id;
    if (choice && selected && selected !== initial && selected !== current) {
      secretBindings[key] = choice;
      names.push(
        sameValue(saved[key], carried.initialSecretBindings[key])
          ? label
          : `${label} (also changed in another browser)`,
      );
    }
  }
  if (!names.length) {
    state.carriedNote = "The reloaded bindings already include your Credential Source choices.";
    return;
  }
  state.draftSeed = { secretBindings };
  state.carriedNote = `Your Credential Source choices are applied over the reloaded bindings: ${names.join(", ")}. Review them, then save.`;
}

function renderBindings(state: ChannelState) {
  const list = element("dl", { className: "credential-status-list" });
  for (const binding of channelBindings(state.values)) {
    const source = credentialSourceForBinding(state.configuration.secretBindings?.[binding.key]);
    list.append(
      element("dt", {}, binding.label),
      element(
        "dd",
        {},
        element(
          "span",
          { className: "badge", "data-tone": source ? "success" : "danger" },
          source ? "Bound" : "Missing",
        ),
      ),
    );
  }
  return list;
}

// The deploy status while a grant read runs; the page shows it only after 250 ms (finding 2576).
export const CHECKING_CREDENTIAL_ACCESS =
  "Checking this Agent's credential access before deploying.";

// Configuration saves require update and exact operate on every submitted Credential Source.
export const CHANNEL_CREDENTIALS_CONFIGURATION_READ_ONLY =
  "Your access does not include editing this Configuration, so its channel credentials are read-only.";
export const CHANNEL_CREDENTIALS_OPERATE_READ_ONLY =
  "Saving channel credentials needs operate permission on each credential the saved Configuration keeps bound, which your access does not include.";

const bindingNames = (keys: readonly string[]) => keys.map(bindingLabel);
const listed = (names: readonly string[]) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/**
 * Binding names whose current Sources the caller cannot operate. The editor may remain usable
 * only when it can replace every denied binding before saving.
 */
export function channelBindingsToReplace(
  permissions:
    | {
        configurationUpdate?: boolean;
        configurationSecretsOperate?: boolean;
        configurationSecretsOperateDeniedBindings?: readonly string[];
      }
    | null
    | undefined,
  values?: unknown,
): readonly string[] | null {
  const denied = permissions?.configurationSecretsOperateDeniedBindings;
  const replaceable = new Set(
    values === undefined
      ? STANDARD_BINDINGS.map(({ key }) => key)
      : channelCredentialBindingKeys(values),
  );
  return permissions?.configurationUpdate === true &&
    permissions.configurationSecretsOperate === false &&
    Array.isArray(denied) &&
    denied.length > 0 &&
    denied.every((key) => replaceable.has(key))
    ? denied
    : null;
}

/** Why channel saves are read-only when a bound Source the caller may not operate stays bound. */
export function channelCredentialsOperateReadOnly(
  denied: readonly string[] | undefined,
  unlisted = CHANNEL_CREDENTIALS_OPERATE_READ_ONLY,
  saved?: SecretBindings,
) {
  const kept = (denied ?? []).filter((key) => !isChannelBindingKey(key));
  return kept.length
    ? `Each Configuration save needs operate permission on every credential it keeps bound. Your access does not include ${bindingOperateRequirement(kept, saved)} for ${listed(kept)}, which this save keeps.`
    : unlisted;
}

/** What a channel editor says while a bound Source it must replace is still bound. */
export function channelReplaceHint(keys: readonly string[], saved?: SecretBindings) {
  const names = listed(bindingNames(keys));
  return `Your access does not include ${bindingOperateRequirement(keys, saved)} for ${names}. Each save needs operate permission on every credential it keeps bound, so choose ${keys.length > 1 ? "replacement Credential Sources" : "a replacement Credential Source"} before saving.`;
}

/**
 * Refuses, before any request, a channel save that keeps a listed binding on the Source it binds
 * now: the API would answer 403 (finding 2444). A save that submits no bindings keeps them all.
 */
export function channelReplaceRefusal(
  keys: readonly string[] | null,
  saved: SecretBindings | undefined,
  submitted: SecretBindings | undefined,
) {
  const kept = keptReplaceBindings(keys, saved, submitted);
  return kept.length
    ? `This save keeps ${listed(bindingNames(kept))} unchanged, but your access does not include ${bindingOperateRequirement(kept, saved)}. Choose ${kept.length > 1 ? "replacement Credential Sources" : "a replacement Credential Source"}, then save.`
    : null;
}

/**
 * Why Disable is offered disabled: it saves no bindings, so it keeps each listed binding on the
 * Source it binds now and the API would answer 403 (finding 2471). The channel's editor rebinds
 * them first.
 */
export function channelDisableRefusal(
  keys: readonly string[] | null,
  saved: SecretBindings | undefined,
) {
  const kept = keptReplaceBindings(keys, saved, undefined);
  return kept.length
    ? `Disabling keeps ${listed(bindingNames(kept))} unchanged, but your access does not include ${bindingOperateRequirement(kept, saved)}. Choose ${kept.length > 1 ? "replacement Credential Sources" : "a replacement Credential Source"} in the channel's editor first, then disable.`
    : null;
}

function keptReplaceBindings(
  keys: readonly string[] | null,
  saved: SecretBindings | undefined,
  submitted: SecretBindings | undefined,
) {
  return (keys ?? []).filter((key) => {
    const stored = (submitted === undefined ? saved?.[key] : submitted[key])?.source;
    const original = saved?.[key]?.source;
    return (
      stored !== undefined &&
      original !== undefined &&
      stored.kind === original.kind &&
      stored.namespaceId === original.namespaceId &&
      stored.id === original.id
    );
  });
}

function bindingOperateRequirement(keys: readonly string[], saved: SecretBindings | undefined) {
  const ids = [
    ...new Set(
      keys.flatMap((key) => {
        const source = saved?.[key]?.source;
        return source ? [source.id] : [];
      }),
    ),
  ];
  return ids.length ? `Credential Source operate on ${listed(ids)}` : "Credential Source operate";
}

export function createChannelCredentialsPanel({
  context,
  path,
  agent,
  configuration,
  values,
  revisionsLoaded,
  carried = null,
  sourceDiscoveryActive = true,
  readOnly = () => false,
  readOnlyReason = () => CHANNEL_CREDENTIALS_CONFIGURATION_READ_ONLY,
  bindingsToReplace = () => null,
  onReadDenied,
  onConfigurationChange,
  onChange,
  onReload,
}: {
  context: AgentAccessContext;
  path: string;
  agent: ChannelState["agent"];
  configuration: Configuration;
  values: OpenClawConfigurationDocument;
  revisionsLoaded: boolean;
  carried?: CarriedChannelSources | null;
  sourceDiscoveryActive?: boolean;
  readOnly?(): boolean;
  readOnlyReason?(): string;
  bindingsToReplace?(): readonly string[] | null;
  onReadDenied(error: unknown, receipt: HTMLElement): void;
  onConfigurationChange?(configuration: Configuration): void;
  onChange(): void;
  onReload(carried: CarriedChannelSources | null): void;
}) {
  const state: ChannelState = {
    agent,
    configuration,
    values,
    saving: false,
    saveError: null,
    saveMessage: "",
    outcomeUnknown: false,
    reloadRequired: false,
    draftSeed: null,
    unsavedSources: false,
    carried: null,
    carriedNote: "",
  };
  applyCarriedSources(state, carried);
  const section = element("section", { className: "agent-card channel-secrets" });
  let sourcePickers: ReturnType<typeof createCredentialSourcePicker>[] = [];
  let updateControls = () => {};
  let readDenied = false;
  let saveButton: HTMLButtonElement | null = null;
  let reloadButton: HTMLButtonElement | null = null;
  let outcome: HTMLElement | null = null;

  function saveErrorText() {
    if (!state.saveError) {
      return "";
    }
    return state.saveError.step === "preflight"
      ? "Could not check the saved Configuration. Try again before saving channel credentials." +
          (state.saveError.requestId ? ` Request ID: ${state.saveError.requestId}` : "")
      : credentialSaveError(state.saveError);
  }

  function credentialsReady() {
    return (
      !state.saving &&
      !state.outcomeUnknown &&
      !state.reloadRequired &&
      !state.unsavedSources &&
      hasRequiredChannelCredentials(state.values, state.configuration)
    );
  }

  function canDeploy() {
    return revisionsLoaded && credentialsReady();
  }

  function deployGateMessage() {
    if (state.saving) {
      return "Wait for the credential save to finish before deploying.";
    }
    if (state.outcomeUnknown) {
      return "Credential changes may have been saved. Reload this draft and inspect the saved state before deploying.";
    }
    if (state.reloadRequired) {
      return "Configuration changed. Reload this draft before deploying.";
    }
    if (!revisionsLoaded) {
      return "Version history is required before deploying this new version.";
    }
    const block = channelCredentialBlockReason(state.values);
    if (block) {
      return block;
    }
    const missing = missingChannelCredentialGroups(state.values, state.configuration);
    if (missing.length) {
      return `Complete these in Credentials before deploying: ${missing.join(", ")}.`;
    }
    if (state.unsavedSources) {
      return "Save the channel Credential Source choices before deploying, or reload the page to discard unsaved changes.";
    }
    return "Ready to deploy.";
  }

  function render() {
    sourcePickers = [];
    saveButton = null;
    reloadButton = null;
    outcome = null;
    state.unsavedSources = false;
    if (!channelsEnabled(state.values)) {
      section.hidden = !state.carriedNote;
      section.replaceChildren(
        ...(state.carriedNote
          ? [
              element("h2", {}, "Channel credentials"),
              element("p", { className: "hint", role: "status" }, state.carriedNote),
            ]
          : []),
      );
      return;
    }
    const draft: SourceDraft = structuredClone(
      state.draftSeed ?? { secretBindings: state.configuration.secretBindings ?? {} },
    );
    state.draftSeed = null;
    const formBindings = channelBindings(state.values);
    const error = element(
      "p",
      { className: "status", "data-tone": "danger", role: "alert" },
      saveErrorText(),
    );
    const status = element(
      "p",
      { className: "hint", role: "status" },
      state.saveMessage || state.carriedNote,
    );
    const saveHint = element("p", { className: "hint", hidden: true });
    const readOnlyNote = element("p", { className: "hint" }, readOnlyReason());
    const replaceNote = element("p", { className: "hint" });
    const save = element(
      "button",
      { type: "submit", className: "button button--primary" },
      "Save channel credentials",
    );
    saveButton = save;
    const form = element(
      "form",
      { className: "credential-form", novalidate: "" },
      readOnlyNote,
      replaceNote,
    );
    const canEnter = () =>
      !readOnly() &&
      revisionsLoaded &&
      !state.saving &&
      !state.outcomeUnknown &&
      !state.reloadRequired;
    const canSave = () =>
      canEnter() &&
      state.unsavedSources &&
      formBindings.every(
        ({ key }) =>
          credentialSourceForBinding(draft.secretBindings[key], context.namespaceId) !== null,
      );
    for (const binding of formBindings) {
      const initial = credentialSourceForBinding(
        draft.secretBindings[binding.key],
        context.namespaceId,
      );
      const currentId = credentialSourceForBinding(
        state.configuration.secretBindings?.[binding.key],
        context.namespaceId,
      )?.id;
      const picker = createCredentialSourcePicker(context, {
        id: `runtime-${binding.key.toLowerCase().replaceAll("_", "-")}`,
        label: binding.label,
        initial,
        ...(currentId === undefined ? {} : { currentId }),
        ...staticCredentialSourceSelection,
        onChange(source) {
          const previous = credentialSourceForBinding(
            draft.secretBindings[binding.key],
            context.namespaceId,
          );
          if (previous?.id !== source?.id) {
            if (source) {
              draft.secretBindings[binding.key] = { source, delivery: { type: "env" } };
            } else {
              delete draft.secretBindings[binding.key];
            }
            state.saveError = null;
            state.saveMessage = "";
            state.carriedNote = "";
            error.textContent = "";
            status.textContent = "";
          }
          updateControls();
          onChange();
        },
      });
      picker.setActive(sourceDiscoveryActive);
      sourcePickers.push(picker);
      form.append(picker.field);
    }
    updateControls = () => {
      state.unsavedSources = formBindings.some(
        ({ key }) =>
          credentialSourceForBinding(draft.secretBindings[key], context.namespaceId)?.id !==
          credentialSourceForBinding(state.configuration.secretBindings?.[key], context.namespaceId)
            ?.id,
      );
      readOnlyNote.hidden = formBindings.length === 0 || !readOnly();
      readOnlyNote.textContent = readOnlyReason();
      for (const picker of sourcePickers) {
        picker.setDisabled(!canEnter(), readOnlyNote);
        picker.setRequired(true);
      }
      const replace = readOnly() ? [] : (bindingsToReplace() ?? []);
      replaceNote.hidden = replace.length === 0;
      replaceNote.textContent = replace.length
        ? channelReplaceHint(replace, state.configuration.secretBindings)
        : "";
      save.hidden = readOnly() || formBindings.length === 0;
      let reason = "";
      if (!save.hidden && !canSave() && canEnter()) {
        reason = formBindings.some(
          ({ key }) => !credentialSourceForBinding(draft.secretBindings[key], context.namespaceId),
        )
          ? `Choose a ready static Credential Source for each ${credentialChannels(state.values)} credential.`
          : "No channel credential changes to save.";
      }
      saveHint.hidden = !reason;
      saveHint.textContent = reason;
      setUnavailable(
        save,
        !canSave(),
        [saveHint, status, error].find((node) => !node.hidden && node.textContent?.trim()),
      );
    };
    form.append(status, saveHint, element("div", { className: "form-actions" }, save));
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (section.inert || !canEnter() || !validateFields([...form.elements]) || !canSave()) {
        return;
      }
      const refusal = channelReplaceRefusal(
        bindingsToReplace(),
        state.configuration.secretBindings,
        draft.secretBindings,
      );
      if (refusal) {
        error.textContent = refusal;
        return;
      }
      state.saving = true;
      state.saveError = null;
      state.saveMessage = "";
      state.carriedNote = "";
      status.textContent = "Saving channel credential bindings...";
      error.textContent = "";
      updateControls();
      onChange();
      let mutationStarted = false;
      const carryChoices = () => {
        state.reloadRequired = true;
        state.draftSeed = structuredClone(draft);
        state.carried = {
          configurationId: state.configuration.id,
          initialSecretBindings: structuredClone(state.configuration.secretBindings ?? {}),
          ...structuredClone(draft),
        };
      };
      try {
        const configurationPath = `${namespacePath(context.namespaceId)}/configurations/${encodeURIComponent(state.configuration.id)}`;
        const [freshAgent, freshConfiguration] = await Promise.all([
          context.request(path).then(responseFields),
          context.request(configurationPath).then(responseFields),
        ]);
        if (!context.isCurrent()) {
          return;
        }
        if (
          freshAgent.id !== state.agent.id ||
          freshAgent.namespaceId !== context.namespaceId ||
          freshAgent.configurationId !== state.configuration.id ||
          freshConfiguration.id !== state.configuration.id ||
          freshConfiguration.namespaceId !== context.namespaceId ||
          freshConfiguration.generation !== state.configuration.generation
        ) {
          carryChoices();
          return;
        }
        mutationStarted = true;
        const result = await context.request(configurationPath, {
          method: "PATCH",
          expectedStatus: 200,
          body: {
            values: state.values,
            secretBindings: draft.secretBindings,
            expectedGeneration: state.configuration.generation,
          },
        });
        if (!context.isCurrent()) {
          return;
        }
        state.configuration = confirmedConfiguration(
          result,
          state.configuration,
          state.values,
          draft.secretBindings,
        );
        onConfigurationChange?.(state.configuration);
        state.draftSeed = null;
        state.outcomeUnknown = false;
        state.saveMessage =
          "Channel credential bindings saved. Deploy the new version to deliver them.";
      } catch (cause) {
        if (!context.isCurrent()) {
          return;
        }
        const failure = requestFailure(cause);
        if (failure.status === 401) {
          context.onExpired();
          return;
        }
        if (isStaleGeneration(cause) && mutationStarted) {
          carryChoices();
          return;
        }
        state.draftSeed = structuredClone(draft);
        const step = mutationStarted ? "configuration" : "preflight";
        state.saveError = {
          ...failure,
          step,
          refusal:
            step === "configuration" && failure.status === 403 ? namedDenial(cause) : undefined,
        };
        if (step === "preflight" && failure.status === 403) {
          readDenied = true;
          section.replaceChildren(
            element("h2", {}, "Channel credentials"),
            element(
              "p",
              { role: "alert", className: "status", "data-tone": "danger" },
              saveErrorText(),
            ),
          );
          onReadDenied(cause, section);
          return;
        }
        state.outcomeUnknown =
          step === "configuration" &&
          (failure.status === undefined || ![400, 403, 404, 409, 429].includes(failure.status));
      } finally {
        if (context.isCurrent() && !readDenied) {
          state.saving = false;
          render();
          onChange();
          focusSaveOutcome(section, [reloadButton, saveButton], outcome);
        }
      }
    });
    const reloadMessage = state.reloadRequired
      ? element(
          "p",
          { className: "status", "data-tone": "danger", role: "alert" },
          "Configuration changed. Reload this draft before saving channel credentials.",
        )
      : null;
    const reload =
      state.outcomeUnknown || state.reloadRequired
        ? button("Reload draft", (event) => {
            if (event.currentTarget instanceof HTMLButtonElement) {
              event.currentTarget.disabled = true;
            }
            void onReload(state.reloadRequired && !state.outcomeUnknown ? state.carried : null);
          })
        : null;
    reloadButton = reload;
    outcome = state.saveError ? error : (reloadMessage ?? (status.textContent ? status : null));
    section.hidden = false;
    section.replaceChildren(
      ...[
        element("h2", {}, "Channel credentials"),
        element(
          "p",
          { className: "muted" },
          `Select ready static Credential Sources for ${credentialChannels(state.values)} credentials, then deploy a new version. Saved bindings do not confirm live channel readiness.`,
        ),
        renderBindings(state),
        error,
        reloadMessage,
        reload ? element("div", { className: "form-actions credential-actions" }, reload) : null,
        !revisionsLoaded
          ? element(
              "p",
              { className: "muted", role: "status" },
              "Credential entry requires readable version history.",
            )
          : null,
        form,
      ].filter((node) => node !== null),
    );
    updateControls();
  }

  render();
  return {
    setSourceDiscoveryActive(active: boolean) {
      sourceDiscoveryActive = active;
      for (const picker of sourcePickers) {
        picker.setActive(active);
      }
    },
    section: channelsEnabled(values) || Boolean(state.carriedNote) ? section : null,
    canDeploy,
    credentialsReady,
    deployGateMessage,
    isSaving: () => state.saving,
    applyAccess: () => updateControls(),
    mutationPending: () => state.saving || state.outcomeUnknown || state.reloadRequired,
  };
}
