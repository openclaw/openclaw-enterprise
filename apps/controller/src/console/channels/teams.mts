import type { ChannelDirectoryLookupInput, SecretBinding } from "@openclaw-enterprise/contracts";
import { createTeamsDirectoryField, teamsReference } from "../agents/teams-directory.mjs";
import { element } from "../dom.mjs";
import { createInlineStaticCredentialSourcePicker } from "../credential-source-picker.mjs";
import { TEAMS_SECRET_BINDINGS } from "../agents/credentials.mjs";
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
  uniqueList,
  arrayOfStrings,
} from "./shared-ui.mjs";

const PASSWORD_REF = { source: "env", provider: "default", id: "MSTEAMS_APP_PASSWORD" };
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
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
const teamReferences = new WeakMap<HTMLFormElement, () => string | undefined>();
/** Whether channel access still inherits native `allowFrom` (no `groupAllowFrom` to save). */
const inheritedAccess = new WeakMap<HTMLFormElement, () => boolean>();
const DM_POLICIES = ["disabled", "allowlist", "open", "pairing"];

function support(values: ChannelValues): ChannelSupport<TeamsConfig> {
  const raw = providerConfig(values, "msteams");
  if (raw !== undefined && !isRecord(raw)) {
    return {
      supported: false,
      config: raw,
      reason: "This Teams configuration requires native Configuration JSON.",
    };
  }
  const config = raw as TeamsConfig | undefined;
  if (config === undefined) {
    return { supported: true, config: { dmPolicy: "disabled" } };
  }
  const entries = Object.entries(config?.teams ?? {});
  const mentions = entries.flatMap(([, team]) =>
    Object.values(team?.channels ?? {}).map(
      (channel) => channel?.requireMention ?? team?.requireMention ?? config.requireMention ?? true,
    ),
  );
  const supported =
    isRecord(config) &&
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
    (config.groupPolicy === undefined || ["allowlist", "disabled"].includes(config.groupPolicy)) &&
    (config.dmPolicy === undefined || DM_POLICIES.includes(config.dmPolicy)) &&
    (config.allowFrom === undefined || arrayOfStrings(config.allowFrom)) &&
    (config.groupAllowFrom === undefined || arrayOfStrings(config.groupAllowFrom)) &&
    (config.teams === undefined || isRecord(config.teams)) &&
    entries.length <= 1 &&
    (config.groupPolicy === "disabled" ||
      (config.groupAllowFrom ?? config.allowFrom ?? []).length === 0 ||
      entries.some(([, team]) => Object.keys(team?.channels ?? {}).length > 0)) &&
    new Set(mentions).size <= 1 &&
    entries.every(
      ([id, team]) =>
        id !== "*" &&
        isRecord(team) &&
        isRecord(team.channels) &&
        Object.entries(team.channels).every(
          ([channelId, channel]) => channelId !== "*" && isRecord(channel),
        ),
    );
  if (supported) {
    return { supported: true, config };
  }
  return {
    supported: false,
    config,
    reason:
      "This Teams configuration uses advanced native settings. Edit it through the Configuration API to preserve its access rules.",
  };
}

function select(id: string, options: readonly (readonly [string, string])[], value: string) {
  return element(
    "select",
    { id, className: "channel-select" },
    ...options.map(([key, label]) =>
      element("option", { value: key, ...(key === value ? { selected: "" } : {}) }, label),
    ),
  );
}

/** The native `allowFrom` that a personal-message policy and its people produce. */
function personalAccess(policy: string, people: string): string[] {
  return policy === "open" ? ["*"] : uniqueList(people.split(","));
}

function sameUsers(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id) => right.includes(id));
}

// The app password's ready static Credential Source in this Namespace, as Deploy delivers it.
function passwordSource(binding: SecretBinding | undefined, namespaceId: string) {
  const source = binding?.source;
  return source?.kind === "credential_source" &&
    source.namespaceId === namespaceId &&
    (binding?.delivery === undefined || binding.delivery.type === "env")
    ? source
    : null;
}

function appendFields(body: HTMLFormElement, config: TeamsConfig, context: ChannelDrawerContext) {
  const [teamId, team] = Object.entries(config.teams ?? {})[0] ?? ["", {}];
  const appId = input("msteams-app-id", config.appId ?? "");
  const tenantId = input("msteams-tenant-id", config.tenantId ?? "");
  const teamInput = input("msteams-team-id", teamId);
  const directoryFields: ReturnType<typeof createTeamsDirectoryField>[] = [];
  const getLookup = () => {
    const source = passwordSource(
      (context.draftSecretBindings ?? context.secretBindings)?.MSTEAMS_APP_PASSWORD,
      context.namespaceId,
    );
    const reference = teamsReference(teamInput.value);
    return source &&
      reference?.groupId &&
      GUID.test(appId.value.trim()) &&
      GUID.test(tenantId.value.trim())
      ? {
          sourceId: source.id,
          context: {
            appId: appId.value.trim(),
            tenantId: tenantId.value.trim(),
            teamId: reference.groupId,
          },
        }
      : null;
  };
  let resolved: { scope: string | undefined; nativeId: string } | undefined;
  teamReferences.set(body, () => {
    const reference = teamsReference(teamInput.value);
    return (
      reference?.nativeId ??
      (resolved?.scope === JSON.stringify(getLookup()) ? resolved.nativeId : undefined)
    );
  });
  const refresh = () => directoryFields.forEach((field) => field.refreshValue());
  for (const control of [appId, tenantId, teamInput]) {
    control.addEventListener("input", refresh);
  }
  const directory = (
    kind: ChannelDirectoryLookupInput["kind"],
    control: HTMLInputElement,
    label: string,
  ) => {
    const field = createTeamsDirectoryField({
      context,
      kind,
      control,
      label,
      getLookup,
      onWorkspace(nativeId) {
        const reference = teamsReference(teamInput.value);
        if (reference?.nativeId && reference.nativeId !== nativeId) {
          return false;
        }
        resolved = { scope: JSON.stringify(getLookup()), nativeId };
        return true;
      },
    });
    directoryFields.push(field);
    return field;
  };
  const channelField = directory(
    "channels",
    input("msteams-channel-ids", Object.keys(team.channels ?? {}).join(", ")),
    "Channels",
  );
  const groupField = directory(
    "users",
    input(
      "msteams-group-users",
      (config.groupAllowFrom ?? config.allowFrom ?? []).filter((id) => id !== "*").join(", "),
    ),
    "Allowed people in these channels",
  );
  const personalField = directory(
    "users",
    input("msteams-dm-users", (config.allowFrom ?? []).filter((id) => id !== "*").join(", ")),
    "Allowed people in personal messages",
  );
  const channelAccess = select(
    "msteams-channel-access",
    [
      ["selected", "Selected people"],
      ["everyone", "Everyone in these channels"],
    ],
    (config.groupAllowFrom ?? config.allowFrom)?.includes("*") ? "everyone" : "selected",
  );
  const dmPolicy = select(
    "msteams-dm-policy",
    DM_POLICIES.map((policy) => [policy, policy.charAt(0).toUpperCase() + policy.slice(1)]),
    config.dmPolicy ?? "pairing",
  );
  // Native Teams applies `allowFrom` to channel senders while `groupAllowFrom` is absent.
  // Channel access stays inherited until the user changes it and while it equals that list.
  const groupInput = groupField.querySelector<HTMLInputElement>("#msteams-group-users")!;
  const personalInput = personalField.querySelector<HTMLInputElement>("#msteams-dm-users")!;
  const inheritable = config.groupAllowFrom === undefined;
  const channelUsers = () =>
    channelAccess.value === "everyone" ? ["*"] : uniqueList(groupInput.value.split(","));
  // The list that channel access inherits; it starts as the saved native list.
  let inherited = [...(config.allowFrom ?? [])];
  let explicit = !inheritable;
  // Typing and picker choices bubble; a draft restore replays values without bubbling.
  const markExplicit = (event: Event) => {
    if (event.bubbles) {
      explicit = true;
    }
  };
  const following = () => inheritable && !explicit && sameUsers(channelUsers(), inherited);
  inheritedAccess.set(body, following);
  const inheritedHint = element(
    "p",
    { className: "hint", id: "msteams-channel-access-inherited" },
    "Uses the personal-message list. Change these people or this choice to set channel access separately.",
  );
  const keptHint = element(
    "p",
    { className: "hint", id: "msteams-channel-access-kept", role: "status" },
    "Channel access is now set separately: opening personal messages does not open these channels.",
  );
  keptHint.hidden = true;
  const followPersonalAccess = () => {
    const follows = following();
    const next = personalAccess(dmPolicy.value, personalInput.value);
    if (follows && next.includes("*") && !inherited.includes("*")) {
      // Opening personal messages must not silently open the channels too.
      keptHint.hidden = false;
    } else if (follows) {
      channelAccess.value = next.includes("*") ? "everyone" : "selected";
      groupInput.value = next.filter((id) => id !== "*").join(", ");
      groupField.refreshNames();
    }
    inherited = next;
  };
  const updateAccess = () => {
    inheritedHint.hidden = !following();
    if (!inheritedHint.hidden) {
      keptHint.hidden = true;
    }
    groupField.hidden = channelAccess.value === "everyone";
    groupInput.disabled = groupField.hidden;
    personalField.hidden = dmPolicy.value !== "allowlist" && dmPolicy.value !== "pairing";
    personalInput.disabled = personalField.hidden;
    refresh();
  };
  const followAndUpdate = () => {
    followPersonalAccess();
    updateAccess();
  };
  // Registered first, so `updateAccess` sees the explicit choice.
  channelAccess.addEventListener("change", markExplicit);
  groupInput.addEventListener("input", markExplicit);
  channelAccess.addEventListener("change", updateAccess);
  groupInput.addEventListener("input", updateAccess);
  dmPolicy.addEventListener("change", followAndUpdate);
  personalInput.addEventListener("input", followAndUpdate);
  updateAccess();
  const binding = TEAMS_SECRET_BINDINGS[0]!;
  const picker = createInlineStaticCredentialSourcePicker(context, body, {
    id: "msteams-source-app-password",
    label: binding.label,
    initial: passwordSource(
      (context.draftSecretBindings ?? context.secretBindings)?.[binding.key],
      context.namespaceId,
    ),
    inputClassName: "channel-field",
    deliveryHint: "Teams delivery currently requires OCC TokenService and Kubernetes Compute.",
    onChange(source) {
      const next = { ...(context.draftSecretBindings ?? context.secretBindings ?? {}) };
      if (source) {
        next[binding.key] = { source, delivery: { type: "env" } };
      } else {
        delete next[binding.key];
      }
      context.draftSecretBindings = next;
      // The binding is staged separately from ordinary fields.
      body.dispatchEvent(new Event("change"));
      refresh();
    },
    onPending(pending) {
      context.onEnrollmentPending?.(pending);
      picker.setDisabled(pending);
    },
  });
  picker.field.classList.add("channel-field", "channel-reference");
  picker.control.classList.add("channel-select");
  picker.control.dataset.channelBinding = "";
  picker.setActive(true);
  // Configuration save refuses an enabled Teams channel without its app password binding, so a
  // drawer that saves names it under the picker first. Create Agent's drawer only stages settings.
  const enabled = body.querySelector<HTMLInputElement>("#msteams-enabled");
  const requirePassword = () => picker.setRequired(!context.creating && enabled?.checked !== false);
  enabled?.addEventListener("change", requirePassword);
  requirePassword();
  body.append(
    element("h2", {}, "Microsoft app"),
    field("App ID", appId),
    field("Tenant ID", tenantId),
    picker.field,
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
      "Paste a Teams Team link or its Entra group UUID for name lookup. Native Team IDs also work for manual setup. Only native IDs are saved; paste the link again when reopening to browse names.",
    ),
    channelField,
    field("Who can use the agent in these channels?", channelAccess),
    groupField,
    inheritedHint,
    keptHint,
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
      "Optional. Required when the Agent sends documents into channels or group chats. Use the Graph site ID: hostname,site-collection-UUID,site-UUID. Personal-message file consent does not need this setting.",
    ),
    element(
      "p",
      { className: "hint" },
      "Files are stored in OpenClawShared in this site's default document library. The Microsoft app needs write access to the site. Channel uploads create view links usable by people in your organization who obtain the link, including people outside the Team. Selecting a site does not grant permissions or configure network access.",
    ),
    element("h2", {}, "Personal messages"),
    field("Personal-message policy", dmPolicy),
    personalField,
    element(
      "p",
      { className: "hint" },
      "Directory search lists only members of the selected Team. For other people, enter exact Microsoft Entra object IDs or Teams user IDs. Channel access uses this list until you set it separately; pairing requires native approval for new senders.",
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
  acceptsBinding: (source, namespaceId) =>
    source?.kind === "credential_source" && source.namespaceId === namespaceId,
  listFields: ["msteams-channel-ids", "msteams-group-users", "msteams-dm-users"],
  support,
  appendFields,
  validate(body) {
    if (body.querySelector(".credential-enrollment:not([hidden])")) {
      return "Create the new credential or Cancel before saving channel settings.";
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
    if (ids.length && !teamReferences.get(body)?.()) {
      return "Search this Team to resolve its native ID, or paste its Team link or native ID before saving.";
    }
    if (Boolean(ids.length) && !team) {
      return "Provide both a team ID and at least one channel ID, or leave both empty for personal messages only.";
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
      return "Choose allowed channel users or Everyone in these channels.";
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
    const config = structuredClone(supported.config);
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
    config.legacyWebhook = false;
    const teamId = teamReferences.get(body)?.() ?? "";
    const ids = uniqueList(
      body.querySelector<HTMLInputElement>("#msteams-channel-ids")!.value.split(","),
    );
    const oldTeam = config.teams?.[teamId] ?? {};
    const mention = body.querySelector<HTMLInputElement>("#msteams-require-mention")!.checked;
    config.teams =
      teamId && ids.length
        ? {
            [teamId]: {
              ...oldTeam,
              channels: Object.fromEntries(
                ids.map((id) => [id, { ...oldTeam.channels?.[id], requireMention: mention }]),
              ),
            },
          }
        : {};
    config.groupPolicy =
      body.querySelector<HTMLInputElement>("#msteams-channels-enabled")!.checked && ids.length
        ? "allowlist"
        : "disabled";
    const channelUsers =
      body.querySelector<HTMLInputElement>("#msteams-channel-access")!.value === "everyone"
        ? ["*"]
        : uniqueList(
            body.querySelector<HTMLInputElement>("#msteams-group-users")!.value.split(","),
          );
    config.requireMention = mention;
    config.dmPolicy = body.querySelector<HTMLInputElement>("#msteams-dm-policy")!.value;
    config.allowFrom = personalAccess(
      config.dmPolicy,
      body.querySelector<HTMLInputElement>("#msteams-dm-users")!.value,
    );
    // Inherited channel access keeps following the personal list after save.
    if (inheritedAccess.get(body)?.() === true) {
      delete config.groupAllowFrom;
    } else {
      config.groupAllowFrom = channelUsers;
    }
    return withProvider(values, "msteams", config);
  },
  updatedSecretBindings(context) {
    if (context.draftSecretBindings === undefined) {
      return undefined;
    }
    return { secretBindings: context.draftSecretBindings };
  },
  summary(config) {
    const count = Object.values(config.teams ?? {}).reduce(
      (total, team) => total + Object.keys(team.channels ?? {}).length,
      0,
    );
    return `${count} selected channels · Personal messages: ${config.dmPolicy ?? "pairing"}`;
  },
} satisfies ChannelProvider<TeamsConfig>;
