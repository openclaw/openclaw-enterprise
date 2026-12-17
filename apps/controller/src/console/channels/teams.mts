import { element } from "../dom.mjs";
import { credentialSourceForBinding, TEAMS_SECRET_BINDINGS } from "../agents/credentials.mjs";
import {
  type ChannelDirectoryProvider,
  type DirectoryKind,
  createChannelDirectoryField,
} from "../agents/channel-directory.mjs";
import {
  type ChannelValues,
  type ChannelSupport,
  type ChannelProvider,
  type ChannelDrawerContext,
  isRecord,
  refsEqual,
  providerConfig,
  withProvider,
  field,
  input,
  checkbox,
  select,
  showList,
  createChannelCredentialPickers,
  CHANNEL_ACCESS,
  channelSummary,
  uniqueList,
  arrayOfStrings,
} from "./shared-ui.mjs";

const PASSWORD = TEAMS_SECRET_BINDINGS[0]!;
const PASSWORD_REF = { source: "env", provider: "default", id: PASSWORD.key };
type TeamsChannel = { requireMention?: boolean };
type TeamsTeam = { channels?: Record<string, TeamsChannel>; requireMention?: boolean };
type TeamsConfig = ChannelValues & {
  appId?: string;
  tenantId?: string;
  sharePointSiteId?: string;
  groupPolicy?: string;
  dmPolicy?: string;
  allowFrom?: string[];
  groupAllowFrom?: string[];
  requireMention?: boolean;
  teams?: Record<string, TeamsTeam>;
  webhook?: { path?: string };
};
const DM_POLICIES = ["disabled", "allowlist", "open", "pairing"];
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Native Team and channel IDs share this form; a Team's native ID is its General channel's ID.
const NATIVE_ID = /^19:[^\s,/$;@]{1,170}@thread\.(?:tacv2|skype)$/i;
const INHERITED_ACCESS =
  "Uses the personal-message list. Change these people or this choice to set channel access separately.";
const SEPARATED_ACCESS =
  "Channel access is now set separately: opening personal messages does not open these channels.";

// Per open editor: the Team key to save (null when a Team link names two Teams), and
// whether channel access still inherits the personal-message list.
const editors = new WeakMap<
  HTMLFormElement,
  {
    teamId(): string | null | undefined;
    toolPolicyTeamId: string | undefined;
    inheritsAccess(): boolean;
  }
>();

const isTeamsId = (value: string, kind: DirectoryKind) =>
  kind === "users" ? GUID.test(value) : NATIVE_ID.test(value);

const TEAMS_DIRECTORY: ChannelDirectoryProvider = {
  id: "msteams",
  name: "Teams",
  source: "app password Credential Source",
  setupHint:
    "Enter app and tenant IDs, select an app password Credential Source, and paste a Team link or group UUID to search by name. You can still paste exact IDs.",
  lookupInputs: "app ID, tenant ID and Team reference",
  reasons: {
    CHANNEL_DIRECTORY_MISSING_SCOPE:
      "Directory consent is missing. Reinstall the app in this Team with ChannelSettings.Read.Group and TeamMember.Read.Group, or enter exact IDs.",
    CHANNEL_DIRECTORY_CREDENTIALS_REJECTED:
      "Microsoft rejected the app credentials. Check the app, tenant and selected app password Credential Source.",
    CHANNEL_DIRECTORY_RATE_LIMITED: "Microsoft rate limited the directory. Try again shortly.",
    CHANNEL_DIRECTORY_INVALID_RESPONSE:
      "Check the Team reference. Microsoft returned an unexpected directory response.",
    CHANNEL_DIRECTORY_UNAVAILABLE: "Teams directory is unavailable. Try again or enter exact IDs.",
  },
  target: (value, kind) => (isTeamsId(value, kind) ? { id: value } : null),
  isExactId: isTeamsId,
  describe: (candidate) => ({ title: candidate.name }),
};

function conversationId(key: string): string {
  return key.replace(/^(?:(?:ms)?teams:)?(?:conversation:)?/i, "");
}

// Graph returns bare IDs. Keep the saved key so reselecting a channel keeps its tool rules.
function channelKeys(team?: TeamsTeam) {
  return new Map(Object.keys(team?.channels ?? {}).map((key) => [conversationId(key), key]));
}

/** A native Team ID, an Entra group UUID for directory lookup, or a Team link carrying both. */
function teamsReference(value: string): { nativeId?: string; groupId?: string } | null {
  const text = value.trim();
  if (GUID.test(text)) {
    return { groupId: text };
  }
  const unprefixed = conversationId(text);
  if (NATIVE_ID.test(unprefixed)) {
    return { nativeId: unprefixed };
  }
  try {
    const url = new URL(text);
    const nativeId = decodeURIComponent(
      /^\/l\/team\/([^/]+)\/conversations\/?$/.exec(url.pathname)?.[1] ?? "",
    );
    const groupId = url.searchParams.get("groupId") ?? "";
    if (
      url.origin === "https://teams.microsoft.com" &&
      !url.username &&
      !url.password &&
      GUID.test(groupId) &&
      NATIVE_ID.test(nativeId)
    ) {
      return { nativeId, groupId };
    }
  } catch {
    // Exact native IDs remain usable without Graph consent or a Team link.
  }
  return null;
}

function support(values: ChannelValues): ChannelSupport<TeamsConfig> {
  const raw = providerConfig(values, "msteams");
  if (raw !== undefined && !isRecord(raw)) {
    return {
      supported: false,
      config: raw,
      reason: "This Teams configuration requires native Configuration JSON.",
    };
  }
  const defaults = providerConfig(values, "defaults");
  const defaultPolicy = isRecord(defaults) ? defaults.groupPolicy : undefined;
  const config = {
    groupPolicy: defaultPolicy ?? "allowlist",
    ...(raw ?? { dmPolicy: "disabled" }),
  } as TeamsConfig;
  if (raw === undefined) {
    return { supported: true, config };
  }
  const entries = Object.entries(config.teams ?? {});
  const mentions = entries.flatMap(([, team]) =>
    Object.values(team?.channels ?? {}).map(
      (channel) => channel?.requireMention ?? team?.requireMention ?? config.requireMention ?? true,
    ),
  );
  const supported =
    // The native runtime applies an account's settings over these, and these settings select
    // another way to authenticate. Deployment refuses them; a disabled Teams draft can hold them.
    config.accounts === undefined &&
    config.defaultAccount === undefined &&
    !config.managedIdentityClientId &&
    config.serviceUrl === undefined &&
    (config.appPassword === undefined || refsEqual(config.appPassword, PASSWORD_REF)) &&
    (config.cloud === undefined || config.cloud === "Public") &&
    (config.authType === undefined || config.authType === "secret") &&
    (config.sharePointSiteId === undefined || typeof config.sharePointSiteId === "string") &&
    !config.useManagedIdentity &&
    !config.certificatePath &&
    (config.webhook === undefined ||
      (isRecord(config.webhook) &&
        (config.webhook.path === undefined || config.webhook.path === "/api/messages"))) &&
    (config.legacyWebhook === undefined || config.legacyWebhook === false) &&
    (config.dangerouslyAllowNameMatching === undefined ||
      config.dangerouslyAllowNameMatching === false) &&
    (config.groupPolicy === undefined || ["allowlist", "disabled"].includes(config.groupPolicy)) &&
    (config.dmPolicy === undefined || DM_POLICIES.includes(config.dmPolicy)) &&
    (config.allowFrom === undefined || arrayOfStrings(config.allowFrom)) &&
    // Open personal messages hide the list. Extra IDs can still authorize native approvals.
    (config.dmPolicy === "open"
      ? config.allowFrom?.length === 1 && config.allowFrom[0] === "*"
      : !config.allowFrom?.includes("*")) &&
    // A conversation ID grants access to the whole conversation, not a specific person.
    (config.groupAllowFrom === undefined ||
      (arrayOfStrings(config.groupAllowFrom) &&
        config.groupAllowFrom.every((id) => id === "*" || GUID.test(id)))) &&
    (config.teams === undefined || isRecord(config.teams)) &&
    entries.length <= 1 &&
    (config.groupPolicy === "disabled" ||
      !channelSenders(config).length ||
      channelCount(config) > 0) &&
    new Set(mentions).size <= 1 &&
    entries.every(
      ([id, team]) =>
        id !== "*" &&
        isRecord(team) &&
        isRecord(team.channels) &&
        channelKeys(team).size === Object.keys(team.channels).length &&
        Object.entries(team.channels).every(
          ([channelId, channel]) => channelId !== "*" && isRecord(channel),
        ),
    );
  if (supported) {
    return { supported: true, config };
  }
  return {
    supported: false,
    config: raw,
    reason:
      "This Teams configuration uses advanced native settings. Edit it through the Configuration API to preserve its access rules.",
  };
}

function channelCount(config: TeamsConfig): number {
  return Object.values(config.teams ?? {}).reduce(
    (total, team) => total + Object.keys(team?.channels ?? {}).length,
    0,
  );
}

/**
 * The senders native Teams admits in channels: it applies `allowFrom` while `groupAllowFrom` has
 * no entries, so an empty list inherits like an absent one.
 */
function channelSenders(config: TeamsConfig): string[] {
  return (config.groupAllowFrom?.length ? config.groupAllowFrom : config.allowFrom) ?? [];
}

/** The native `allowFrom` that a personal-message policy and its people produce. */
function personalAccess(policy: string, people: string): string[] {
  return policy === "open" ? ["*"] : uniqueList(people.split(","));
}

function sameUsers(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id) => right.includes(id));
}

function appendFields(body: HTMLFormElement, config: TeamsConfig, context: ChannelDrawerContext) {
  const [savedTeamId, team] = Object.entries(config.teams ?? {})[0] ?? ["", {}];
  const appId = input("msteams-app-id", config.appId ?? "");
  const tenantId = input("msteams-tenant-id", config.tenantId ?? "");
  const teamInput = input("msteams-team-id", savedTeamId);
  // Graph searches the Team by its group UUID, so search needs a link or the UUID.
  const lookupInput = () => {
    const source = credentialSourceForBinding(
      (context.draftSecretBindings ?? context.secretBindings)?.[PASSWORD.key],
      context.namespaceId,
    );
    const groupId = teamsReference(teamInput.value)?.groupId;
    const app = appId.value.trim();
    const tenant = tenantId.value.trim();
    return source && groupId && GUID.test(app) && GUID.test(tenant)
      ? { sourceId: source.id, context: { appId: app, tenantId: tenant, teamId: groupId } }
      : null;
  };
  // The native Team ID the directory reported for the Team the current lookup searches.
  let searched: { scope: string; nativeId: string } | undefined;
  const directory = (kind: DirectoryKind, control: HTMLInputElement, label: string) =>
    createChannelDirectoryField({
      context,
      provider: TEAMS_DIRECTORY,
      kind,
      control,
      label,
      lookupInput,
      configurationId: context.configurationId,
      onWorkspace(page) {
        if (page) {
          searched = { scope: JSON.stringify(lookupInput()), nativeId: page.workspaceId };
        }
      },
    });
  const channelInput = input("msteams-channel-ids", [...channelKeys(team).keys()].join(", "));
  const channelField = directory("channels", channelInput, "Channels");
  const groupInput = input(
    "msteams-group-users",
    channelSenders(config)
      .filter((id) => id !== "*")
      .join(", "),
  );
  const groupField = directory("users", groupInput, "Allowed people in these channels");
  const personalInput = input(
    "msteams-dm-users",
    (config.allowFrom ?? []).filter((id) => id !== "*").join(", "),
  );
  const personalField = directory("users", personalInput, "Allowed people in personal messages");
  const lists = [channelField, groupField, personalField];
  // Names change only with the lookup scope, not with every keystroke in its inputs.
  let scope = JSON.stringify(lookupInput());
  const refreshNames = () => {
    const next = JSON.stringify(lookupInput());
    if (next !== scope) {
      scope = next;
      lists.forEach((list) => list.refreshNames());
    }
  };
  for (const control of [appId, tenantId, teamInput]) {
    control.addEventListener("input", refreshNames);
  }
  const channelAccess = select(
    "msteams-channel-access",
    CHANNEL_ACCESS,
    channelSenders(config).includes("*") ? "everyone" : "selected",
  );
  const dmPolicy = select(
    "msteams-dm-policy",
    DM_POLICIES.map((policy) => [policy, policy.charAt(0).toUpperCase() + policy.slice(1)]),
    config.dmPolicy ?? "pairing",
  );
  // Track the choice in the draft separately from the people. A concurrent edit can make the
  // lists identical even though the reader explicitly separated them.
  const accessMode = element("input", {
    type: "hidden",
    id: "msteams-channel-access-mode",
    title: "Channel access",
    value: config.groupAllowFrom?.length ? "separate" : "inherited",
  });
  const separateAccess = () => {
    accessMode.value = "separate";
    accessMode.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const channelUsers = () =>
    channelAccess.value === "everyone" ? ["*"] : uniqueList(groupInput.value.split(","));
  const personalUsers = () => personalAccess(dmPolicy.value, personalInput.value);
  const follows = (users: readonly string[]) =>
    accessMode.value === "inherited" && sameUsers(channelUsers(), users);
  let personal = personalUsers();
  const accessHint = element("p", {
    className: "hint",
    id: "msteams-channel-access-hint",
    role: "status",
  });
  const updateAccess = () => {
    showList(groupField, groupInput, channelAccess.value !== "everyone");
    showList(personalField, personalInput, ["allowlist", "pairing"].includes(dmPolicy.value));
    // With personal messages off, the personal list is hidden and the hint would name nothing.
    if (follows(personalUsers()) && dmPolicy.value !== "disabled") {
      accessHint.textContent = INHERITED_ACCESS;
    } else if (accessHint.textContent === INHERITED_ACCESS) {
      accessHint.textContent = "";
    }
  };
  // A draft restore and edits copied from the personal list do not bubble.
  const changeChannelAccess = (event: Event) => {
    if (event.bubbles) {
      separateAccess();
    }
    updateAccess();
  };
  const changePersonalAccess = () => {
    const next = personalUsers();
    if (follows(personal)) {
      if (next.includes("*") && !personal.includes("*")) {
        // Opening personal messages must not open the channels too.
        separateAccess();
        accessHint.textContent = SEPARATED_ACCESS;
      } else {
        channelAccess.value = next.includes("*") ? "everyone" : "selected";
        groupInput.value = next.filter((id) => id !== "*").join(", ");
        groupInput.dispatchEvent(new Event("change"));
      }
    }
    personal = next;
    updateAccess();
  };
  accessMode.addEventListener("change", updateAccess);
  channelAccess.addEventListener("change", changeChannelAccess);
  groupInput.addEventListener("change", changeChannelAccess);
  dmPolicy.addEventListener("change", changePersonalAccess);
  personalInput.addEventListener("change", changePersonalAccess);
  updateAccess();
  editors.set(body, {
    toolPolicyTeamId: [team, ...Object.values(team.channels ?? {})].some(
      (rule) => "tools" in rule || "toolsBySender" in rule,
    )
      ? savedTeamId
      : undefined,
    teamId() {
      const reference = teamsReference(teamInput.value);
      const found =
        searched?.scope === JSON.stringify(lookupInput()) ? searched.nativeId : undefined;
      if (reference?.nativeId && found && found !== reference.nativeId) {
        return null;
      }
      // Keep the exact API key, including any prefix, so the saved rules stay attached.
      const nativeId = reference?.nativeId ?? found;
      return reference?.groupId?.toLowerCase() === savedTeamId.toLowerCase() ||
        (nativeId && nativeId === teamsReference(savedTeamId)?.nativeId)
        ? savedTeamId
        : nativeId;
    },
    inheritsAccess: () => follows(personalUsers()),
  });
  const [passwordPicker] = createChannelCredentialPickers(teams, context, body, refreshNames);
  body.append(
    element("h2", {}, "Microsoft app"),
    field("App ID", appId),
    field("Tenant ID", tenantId),
    passwordPicker!,
    element(
      "p",
      { className: "hint" },
      "Register the callback URL from the Teams integration guide in Azure Bot, enable the Teams channel, and install the Teams app. Your operator must enable public channel routing and Microsoft proxy egress before deployment.",
    ),
    element("h2", {}, "Channel access"),
    checkbox(
      "msteams-channels-enabled",
      "Enable channel conversations",
      config.groupPolicy !== "disabled",
    ),
    field(
      "Team ID or link",
      teamInput,
      GUID.test(savedTeamId)
        ? "This Team is saved by its Entra group UUID. Looking up names keeps the saved UUID and access rules."
        : "Paste a Teams Team link or its Entra group UUID for name lookup. Native Team IDs also work for manual setup. Only native IDs are saved; paste the link again when reopening to browse names.",
    ),
    channelField,
    accessMode,
    field("Who can use the agent in these channels?", channelAccess),
    groupField,
    accessHint,
    checkbox(
      "msteams-require-mention",
      "Require a mention",
      (Object.values(team.channels ?? {})[0]?.requireMention ??
        team.requireMention ??
        config.requireMention) !== false,
    ),
    element("h2", {}, "Files sent by the Agent"),
    field(
      "SharePoint site ID",
      input("msteams-sharepoint-site-id", config.sharePointSiteId ?? ""),
      "Optional. Leave empty to send documents into standard channels through the Team's own site. Required for group chats and for private or shared channels. Use the Graph site ID: hostname,site-collection-UUID,site-UUID. Personal-message file consent does not need this setting.",
    ),
    element(
      "p",
      { className: "hint" },
      "Files are stored in OpenClawShared in the default document library of this site, or of the Team's site when the field is empty. The Microsoft app needs write access to that site. Channel uploads create view links usable by people in your organization who obtain the link, including people outside the Team. Selecting a site does not grant permissions or configure network access.",
    ),
    element("h2", {}, "Personal messages"),
    field("Personal-message policy", dmPolicy),
    personalField,
    element(
      "p",
      { className: "hint" },
      "Directory search lists only members of the selected Team. For other people, enter Microsoft Entra object IDs. Channel access uses this list until you set it separately. Pairing requires native approval for new senders.",
    ),
  );
}

export const teams = {
  id: "msteams",
  name: "Microsoft Teams",
  plugin: "msteams",
  description: "Personal messages and mentions in selected Teams channels.",
  setup:
    "Requires an Azure Bot app, an app password Credential Source, and operator-configured public callback routing.",
  secretBindings: TEAMS_SECRET_BINDINGS,
  listFields: ["msteams-channel-ids", "msteams-group-users", "msteams-dm-users"],
  support,
  appendFields,
  validate(body) {
    const editor = editors.get(body)!;
    const teamId = editor.teamId();
    if (editor.toolPolicyTeamId && teamId !== editor.toolPolicyTeamId) {
      return "Keep the saved Team ID to preserve tool rules. To change Teams, use the Configuration API.";
    }
    if (!body.querySelector<HTMLInputElement>("#msteams-enabled")!.checked) {
      return null;
    }
    if (
      !["app-id", "tenant-id"].every((key) =>
        GUID.test(body.querySelector<HTMLInputElement>(`#msteams-${key}`)!.value.trim()),
      )
    ) {
      return "Enter valid Microsoft app and tenant UUIDs.";
    }
    const ids = uniqueList(
      body.querySelector<HTMLInputElement>("#msteams-channel-ids")!.value.split(","),
    );
    const team = body.querySelector<HTMLInputElement>("#msteams-team-id")!.value.trim();
    if (ids.includes("*") || team === "*") {
      return "Use exact team and channel IDs; wildcard access requires native Configuration JSON.";
    }
    if (team && !teamsReference(team)) {
      return "Enter a native Team ID, a group UUID, or a Teams Team link.";
    }
    if (ids.length && !team) {
      return "Provide both a team ID and at least one channel ID, or leave both empty for personal messages only.";
    }
    if (teamId === null) {
      return "This Team link names two different Teams. Copy the link from Teams again.";
    }
    if (ids.length && !teamId) {
      return "Search this Team to resolve its native ID, or paste its Team link or native ID before saving.";
    }
    const users = uniqueList(
      body.querySelector<HTMLInputElement>("#msteams-group-users")!.value.split(","),
    );
    if (users.includes("*")) {
      return "Choose Everyone in these channels instead of entering a wildcard user ID.";
    }
    if (
      ids.length &&
      body.querySelector<HTMLInputElement>("#msteams-channels-enabled")!.checked &&
      body.querySelector<HTMLInputElement>("#msteams-channel-access")!.value === "selected" &&
      !users.length
    ) {
      return "Choose specific people or select Everyone in these channels.";
    }
    const dmUsers = uniqueList(
      body.querySelector<HTMLInputElement>("#msteams-dm-users")!.value.split(","),
    );
    if (dmUsers.includes("*")) {
      return "Choose Open personal messages instead of entering a wildcard user ID.";
    }
    if (
      body.querySelector<HTMLInputElement>("#msteams-dm-policy")!.value === "allowlist" &&
      !dmUsers.length
    ) {
      return "Choose allowed personal-message users.";
    }
    return null;
  },
  updatedValues(values, body) {
    const supported = support(values);
    if (!supported.supported) {
      return values;
    }
    const editor = editors.get(body)!;
    // Start from the saved settings so unrelated edits keep inheriting the shared policy.
    const saved = providerConfig(values, "msteams");
    const config: TeamsConfig = isRecord(saved) ? structuredClone(saved) : {};
    config.enabled = body.querySelector<HTMLInputElement>("#msteams-enabled")!.checked;
    config.appId = body.querySelector<HTMLInputElement>("#msteams-app-id")!.value.trim();
    config.tenantId = body.querySelector<HTMLInputElement>("#msteams-tenant-id")!.value.trim();
    const siteId = body
      .querySelector<HTMLInputElement>("#msteams-sharepoint-site-id")!
      .value.trim();
    if (siteId) {
      config.sharePointSiteId = siteId;
    } else {
      delete config.sharePointSiteId;
    }
    config.appPassword = PASSWORD_REF;
    config.authType = "secret";
    config.legacyWebhook = false;
    const teamId = editor.teamId() ?? "";
    const oldTeam = config.teams?.[teamId];
    const keys = channelKeys(oldTeam);
    const ids = uniqueList(
      body.querySelector<HTMLInputElement>("#msteams-channel-ids")!.value.split(","),
    ).map((id) => keys.get(id) ?? id);
    const mention = body.querySelector<HTMLInputElement>("#msteams-require-mention")!.checked;
    // A saved Team can restrict tools even when it has no selected channels.
    config.teams =
      teamId && (ids.length || oldTeam)
        ? {
            [teamId]: {
              ...oldTeam,
              channels: Object.fromEntries(
                ids.map((id) => [id, { ...oldTeam?.channels?.[id], requireMention: mention }]),
              ),
            },
          }
        : {};
    config.requireMention = mention;
    config.dmPolicy = body.querySelector<HTMLInputElement>("#msteams-dm-policy")!.value;
    config.allowFrom = personalAccess(
      config.dmPolicy,
      body.querySelector<HTMLInputElement>("#msteams-dm-users")!.value,
    );
    // Inherited channel access keeps following the personal list after save.
    if (editor.inheritsAccess()) {
      delete config.groupAllowFrom;
    } else {
      config.groupAllowFrom =
        body.querySelector<HTMLInputElement>("#msteams-channel-access")!.value === "everyone"
          ? ["*"]
          : uniqueList(
              body.querySelector<HTMLInputElement>("#msteams-group-users")!.value.split(","),
            );
    }
    // An empty draft can inherit its policy. Removing the last channel or adding
    // personal senders must not turn it into a sender-only channel allowlist.
    const personalOnly =
      !ids.length &&
      (saved === undefined ||
        channelCount(supported.config) > 0 ||
        channelSenders(config).length > 0);
    const enabled = body.querySelector<HTMLInputElement>("#msteams-channels-enabled")!.checked;
    const groupPolicy = enabled && !personalOnly ? "allowlist" : "disabled";
    if (saved === undefined || groupPolicy !== supported.config.groupPolicy) {
      config.groupPolicy = groupPolicy;
    }
    return withProvider(values, "msteams", config);
  },
  summary(config) {
    return `${channelSummary(channelCount(config))} · Personal messages: ${config.dmPolicy ?? "pairing"}`;
  },
} satisfies ChannelProvider<TeamsConfig>;
