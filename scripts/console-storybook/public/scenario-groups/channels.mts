import type { Configuration } from "@openclaw-enterprise/contracts";
import type { ErrorCode, ErrorDetail } from "../../../../packages/contracts/src/api/common.ts";
import type { agentSaveGap } from "../../../../apps/controller/src/console/agents/list.mts";
import type { slack } from "../../../../apps/controller/src/console/channels/slack.mts";
import type { StoryAction } from "../../story-action.mts";

type SlackConfig = Extract<ReturnType<typeof slack.support>, { supported: true }>["config"];

type ChannelRule = ({ path: string } | { prefix: string } | { suffix: string }) & {
  method?: string;
  bodyHasIds?: boolean;
  skip?: number;
  status?: number;
  code?: ErrorCode;
  message?: string;
  details?: ErrorDetail[];
  hold?: boolean;
  delayMs?: number;
  once?: boolean;
};

type ChannelScenario = {
  group: "Components/Channels";
  name: string;
  path: string;
  description: string;
  steps?: readonly string[];
  gap?: string;
  actions?: readonly StoryAction[];
  rules?: readonly ChannelRule[];
  teams?: boolean;
  teamsBindings?: boolean;
  teamsConfiguration?: Configuration["values"];
  teamsInheritedGroupPolicy?: "allowlist" | "disabled";
  /** Omit `groupAllowFrom`, so native Teams applies `allowFrom` to channel senders. */
  teamsInheritedChannelAccess?: boolean;
  slack?: boolean;
  slackPolicy?: SlackConfig["dmPolicy"];
  slackChannels?: SlackConfig["channels"];
  slackAllowFrom?: SlackConfig["allowFrom"];
  slackEnterpriseOrgInstall?: boolean;
  slackReplyToMode?: "off";
  slackMode?: "http";
  slackBindings?: "app";
  slackAllowEveryone?: boolean;
  // Existing Channels snapshots omit readLogs; the fixture sends them unchanged.
  agentPermissionSummary?: Omit<NonNullable<Parameters<typeof agentSaveGap>[0]>, "readLogs">;
  auth?: "runtime" | null;
  agentName?: string;
  pluginDeny?: readonly string[];
  deployed?: boolean;
  configurationChangedElsewhere?: boolean | { values: Configuration["values"] };
  observabilityDenied?: boolean;
  revokeDeployOnRefresh?: boolean;
};

type ChannelDependencies = {
  click(text: string): StoryAction;
  draft: string;
  revision: string;
  reservedConfigurationWrite: ChannelRule;
};

export function channelsScenarios({
  click,
  draft,
  revision,
  reservedConfigurationWrite,
}: ChannelDependencies) {
  const nextDirectoryBatch = {
    suffix: "/channel-directory/lookup",
    method: "POST",
    bodyHasIds: false,
    skip: 1,
    once: true,
  };
  const openNextBatch: StoryAction[] = [
    click("Edit Slack"),
    { selector: "#slack-channel-ids-search", focus: true },
    click("Next page"),
    click("Next page"),
  ];
  const teamWithToolRules = {
    tools: { deny: ["exec"] },
    channels: {
      "msteams:conversation:19:demo@thread.tacv2": {
        requireMention: true,
        tools: { deny: ["write"] },
      },
    },
  };
  return {
    teams: {
      group: "Components/Channels",
      name: "Teams configured",
      path: `${draft}&tab=channels`,
      teams: true,
      teamsConfiguration: {
        teams: { "msteams:19:demo@thread.tacv2": teamWithToolRules },
      },
      description:
        "Edit the SharePoint site and save. The native Configuration must keep the prefixed Team ID and both tool restrictions.",
    },
    teamsEditor: {
      group: "Components/Channels",
      name: "Teams editor",
      path: `${draft}&tab=channels`,
      teams: true,
      teamsConfiguration: {
        sharePointSiteId:
          "example.sharepoint.com,55555555-5555-4555-8555-555555555555,66666666-6666-4666-8666-666666666666",
        teams: { "33333333-3333-4333-8333-333333333333": teamWithToolRules },
      },
      actions: [click("Edit Microsoft Teams")],
      description:
        "Remove and reselect General. Save a site change and check the Team UUID, prefixed channel ID and both tool restrictions.",
    },
    teamsNoChannels: {
      group: "Components/Channels",
      name: "Teams without selected channels",
      path: `${draft}&tab=channels`,
      teams: true,
      teamsConfiguration: {
        groupPolicy: "disabled",
        teams: { "19:demo@thread.tacv2": { tools: teamWithToolRules.tools, channels: {} } },
      },
      actions: [click("Edit Microsoft Teams")],
      description: "Edit only the SharePoint site. The Team must keep its tool restrictions.",
    },
    teamsInheritedGroupPolicy: {
      group: "Components/Channels",
      name: "Teams inherits disabled channel conversations",
      path: `${draft}&tab=channels`,
      teams: true,
      teamsInheritedGroupPolicy: "disabled",
      actions: [click("Edit Microsoft Teams")],
      description:
        "Changing the SharePoint site must leave channel conversations disabled by default.",
    },
    teamsInheritedAllowlist: {
      group: "Components/Channels",
      name: "Teams inherits an allowlist with no channels",
      path: `${draft}&tab=channels`,
      teams: true,
      teamsInheritedGroupPolicy: "allowlist",
      teamsConfiguration: { dmPolicy: "pairing", teams: {}, groupAllowFrom: [] },
      actions: [click("Edit Microsoft Teams")],
      description:
        "Change only the SharePoint site. The empty channel list must keep the shared allowlist policy.",
    },
    teamsInheritedChannelAccess: {
      group: "Components/Channels",
      name: "Teams inherited channel access",
      path: `${draft}&tab=channels`,
      teams: true,
      teamsInheritedChannelAccess: true,
      teamsConfiguration: {
        dmPolicy: "allowlist",
        allowFrom: ["44444444-4444-4444-8444-444444444444"],
      },
      actions: [click("Edit Microsoft Teams")],
      description:
        "Without a separate channel list, native Teams applies the personal-message allowlist to channel senders. The editor shows that list and keeps it inherited on unrelated saves.",
    },
    teamsChannelAccessConflict: {
      group: "Components/Channels",
      name: "Teams channel access conflict",
      path: `${draft}&tab=channels`,
      teams: true,
      teamsInheritedChannelAccess: true,
      teamsConfiguration: {
        dmPolicy: "allowlist",
        allowFrom: ["44444444-4444-4444-8444-444444444444"],
      },
      configurationChangedElsewhere: {
        values: { channels: { msteams: { allowFrom: ["55555555-5555-4555-8555-555555555555"] } } },
      },
      actions: [
        click("Edit Microsoft Teams"),
        { selector: "#msteams-group-users", value: "55555555-5555-4555-8555-555555555555" },
        { selector: "#msteams-dm-users", value: "55555555-5555-4555-8555-555555555555" },
        click("Save configuration"),
        click("Reload draft"),
      ],
      description:
        "The operator set both lists separately before a concurrent save. Changing personal access after Reload draft must leave channel access unchanged.",
    },
    teamsDirectoryChannels: {
      group: "Components/Channels",
      name: "Teams channel directory",
      path: `${draft}&tab=channels`,
      teams: true,
      actions: [
        click("Edit Microsoft Teams"),
        {
          selector: "#msteams-team-id",
          value:
            "https://teams.microsoft.com/l/team/19%3Ademo%40thread.tacv2/conversations?groupId=33333333-3333-4333-8333-333333333333",
        },
        { selector: "#msteams-channel-ids-search", value: "engineering", focus: true },
      ],
      description:
        "Search standard channels within a selected Team. Names are transient; saving retains native IDs.",
    },
    teamsDirectoryMembers: {
      group: "Components/Channels",
      name: "Teams member directory",
      path: `${draft}&tab=channels`,
      teams: true,
      teamsConfiguration: {
        groupAllowFrom: ["44444444-4444-4444-8444-444444444444"],
        dmPolicy: "allowlist",
        allowFrom: ["44444444-4444-4444-8444-444444444444"],
      },
      actions: [
        click("Edit Microsoft Teams"),
        { selector: "#msteams-team-id", value: "33333333-3333-4333-8333-333333333333" },
        { selector: "#msteams-group-users-search", value: "sam", focus: true },
      ],
      description:
        "Select Team members by name for independent channel and personal-message allowlists.",
    },
    teamsDirectoryDenied: {
      group: "Components/Channels",
      name: "Teams directory consent missing",
      path: `${draft}&tab=channels`,
      teams: true,
      rules: [
        {
          suffix: "/channel-directory/lookup",
          method: "POST",
          status: 400,
          code: "CHANNEL_DIRECTORY_MISSING_SCOPE",
        },
      ],
      actions: [
        click("Edit Microsoft Teams"),
        { selector: "#msteams-team-id", value: "33333333-3333-4333-8333-333333333333" },
        { selector: "#msteams-channel-ids-search", focus: true },
      ],
      description:
        "Missing Team-scoped consent names the Microsoft permissions; saved selections and exact-ID entry remain.",
    },
    teamsDirectoryRefused: {
      group: "Components/Channels",
      name: "Teams directory access refused",
      path: `${draft}&tab=channels`,
      teams: true,
      rules: [
        {
          suffix: "/channel-directory/lookup",
          method: "POST",
          status: 403,
          code: "FORBIDDEN",
          message:
            "Not authorized: this needs CredentialSource operate on CredentialSource cs_00000000-0000-4000-8000-000000000044. Ask an Installation administrator to grant it.",
        },
      ],
      actions: [
        click("Edit Microsoft Teams"),
        { selector: "#msteams-team-id", value: "33333333-3333-4333-8333-333333333333" },
        { selector: "#msteams-channel-ids-search", focus: true },
      ],
      description:
        "OCC refuses the lookup and names the missing grant on the app password Credential Source; saved names show the same refusal and exact-ID entry remains.",
    },
    teamsDirectoryNotEnabled: {
      group: "Components/Channels",
      name: "Teams directory not enabled",
      path: `${draft}&tab=channels`,
      teams: true,
      rules: [
        {
          suffix: "/channel-directory/lookup",
          method: "POST",
          status: 501,
          code: "NOT_IMPLEMENTED",
          message: "Channel directory lookup is unavailable for this provider.",
        },
      ],
      actions: [
        click("Edit Microsoft Teams"),
        { selector: "#msteams-team-id", value: "33333333-3333-4333-8333-333333333333" },
        { selector: "#msteams-channel-ids-search", focus: true },
      ],
      description:
        "Without a Teams Channel Driver, OCC answers 501: the editor says directory lookup is not enabled and offers exact-ID entry.",
    },
    teamsDirectoryRequestRejected: {
      group: "Components/Channels",
      name: "Teams directory request rejected",
      path: `${draft}&tab=channels`,
      teams: true,
      rules: [
        {
          suffix: "/channel-directory/lookup",
          method: "POST",
          status: 400,
          code: "INVALID_REQUEST",
        },
      ],
      actions: [
        click("Edit Microsoft Teams"),
        { selector: "#msteams-team-id", value: "33333333-3333-4333-8333-333333333333" },
        { selector: "#msteams-channel-ids-search", focus: true },
      ],
      description:
        "OCC refuses the lookup context before calling Microsoft; the message names the app ID, tenant ID and Team reference, and exact-ID entry stays available.",
    },
    teamsDirectoryLoading: {
      group: "Components/Channels",
      name: "Teams directory loading",
      path: `${draft}&tab=channels`,
      teams: true,
      rules: [{ suffix: "/channel-directory/lookup", method: "POST", hold: true }],
      actions: [
        click("Edit Microsoft Teams"),
        { selector: "#msteams-team-id", value: "33333333-3333-4333-8333-333333333333" },
        { selector: "#msteams-channel-ids-search", focus: true },
      ],
      description: "A pending lookup announces loading; exact-ID entry remains available.",
    },
    teamsDirectoryEmpty: {
      group: "Components/Channels",
      name: "Teams directory no matches",
      path: `${draft}&tab=channels`,
      teams: true,
      actions: [
        click("Edit Microsoft Teams"),
        { selector: "#msteams-team-id", value: "33333333-3333-4333-8333-333333333333" },
        { selector: "#msteams-channel-ids-search", value: "not-a-channel", focus: true },
      ],
      description: "No results in the Team does not change selected access IDs.",
    },
    teamsDirectoryMissingSource: {
      group: "Components/Channels",
      name: "Teams directory missing Credential Source",
      path: `${draft}&tab=channels`,
      teams: true,
      teamsBindings: false,
      actions: [click("Edit Microsoft Teams")],
      description:
        "Name search waits for app and tenant IDs, a Team link or group UUID, and an app password Credential Source; exact IDs can be added meanwhile.",
    },
    teamsSourcesLoading: {
      group: "Components/Channels",
      name: "Teams Credential Sources loading",
      path: `${draft}&tab=channels`,
      teams: true,
      rules: [{ suffix: "/credential-sources", method: "GET", hold: true }],
      actions: [click("Edit Microsoft Teams")],
      description: "The bound app password Source stays selected while Credential Sources load.",
    },
    teamsSaveDenied: {
      group: "Components/Channels",
      name: "Teams save denied",
      path: `${draft}&tab=channels`,
      teams: true,
      rules: [
        {
          suffix: "/configurations/cfg_00000000-0000-4000-8000-000000000001",
          method: "PATCH",
          status: 403,
        },
      ],
      actions: [
        click("Edit Microsoft Teams"),
        { selector: "#msteams-dm-policy", value: "pairing" },
        click("Save configuration"),
      ],
      description: "A denied save preserves Teams edits and reports the authorization error.",
    },
    teamsSavePending: {
      group: "Components/Channels",
      name: "Teams save pending",
      path: `${draft}&tab=channels`,
      teams: true,
      rules: [
        {
          suffix: "/configurations/cfg_00000000-0000-4000-8000-000000000001",
          method: "PATCH",
          hold: true,
        },
      ],
      actions: [
        click("Edit Microsoft Teams"),
        { selector: "#msteams-dm-policy", value: "pairing" },
        click("Save configuration"),
      ],
      description:
        "A pending save disables mutable controls and deployment; the request times out after 15 seconds.",
    },
    teamsMissingSource: {
      group: "Components/Channels",
      name: "Teams missing credential",
      path: `${draft}&tab=credentials`,
      teams: true,
      teamsBindings: false,
      description: "A missing Teams app password Credential Source binding prevents deployment.",
    },
    teamsUnsupported: {
      group: "Components/Channels",
      name: "Teams native sender-only access",
      path: `${draft}&tab=channels`,
      teams: true,
      teamsConfiguration: {
        teams: {},
        groupAllowFrom: ["44444444-4444-4444-8444-444444444444"],
      },
      description:
        "A native sender allowlist without selected channels remains inspectable; the limited editor is disabled.",
    },
    teamsReadOnly: {
      group: "Components/Channels",
      name: "Teams deployed version",
      path: revision + "&tab=channels",
      deployed: true,
      teams: true,
      description: "Deployed versions expose immutable Teams settings.",
    },

    slack: {
      group: "Components/Channels",
      name: "Slack configured",
      path: `${draft}&tab=channels`,
      slack: true,
      description: "Enabled Socket Mode with standard unresolved credential references.",
    },
    slackThreadedDefault: {
      group: "Components/Channels",
      name: "Slack threaded default",
      path: `${draft}&tab=channels`,
      description:
        "New Slack setup threads channel replies without changing DM reply behavior. Missing credentials remain visible until Sources are bound.",
      steps: [
        "Configure Slack, enter CDEMO123, allow everyone in the channel, and choose Disabled for direct messages.",
        "Save configuration and open Configuration → View native Configuration: replyToModeByChatType.channel is all, with no global replyToMode.",
      ],
    },
    slackDmPolicy: {
      group: "Components/Channels",
      name: "Slack direct-message policy",
      path: `${draft}&tab=channels`,
      slack: true,
      actions: [click("Edit Slack")],
      description:
        "Choose DM access independently of channel senders. Invalid allowlists stay in the drawer without saving.",
      steps: [
        "Select Allowlist, remove the selected people, and save to inspect the validation error.",
        "Enter UDIRECT123, save, and reopen Slack to verify the saved selection.",
        'Select Open and save: allowFrom becomes ["*"]. Switch to Allowlist: enter explicit IDs before saving.',
        "Select Disabled for channel-only access; existing channel users and reply overrides stay unchanged.",
      ],
    },
    slackEnterpriseDm: {
      group: "Components/Channels",
      name: "Slack organization-wide DM policy",
      path: `${draft}&tab=channels`,
      slack: true,
      slackPolicy: "disabled",
      slackEnterpriseOrgInstall: true,
      actions: [click("Edit Slack")],
      description:
        "Organization-wide installs recommend Disabled. Selecting Pairing or Allowlist fails before saving; Open is supported.",
    },
    slackReplyOverride: {
      group: "Components/Channels",
      name: "Slack non-threaded override",
      path: `${draft}&tab=channels`,
      slack: true,
      slackReplyToMode: "off",
      description: "An existing explicit non-threaded setting survives Slack drawer edits.",
      steps: [
        "Edit Slack, change the channel IDs, and save configuration.",
        "Open Configuration → View native Configuration: replyToMode remains off.",
      ],
    },
    slackNavigation: {
      group: "Components/Channels",
      name: "Keep Slack edits",
      path: `${draft}&tab=configuration`,
      slack: true,
      actions: [
        click("Channels"),
        click("Edit Slack"),
        { selector: "#slack-channel-ids-search", value: "CNAVIGATION", key: "Enter" },
      ],
      description:
        "An open Slack drawer restores ordinary edits and staged Source references after browser history navigation.",
      steps: [
        "Use Back to return to Configuration, then Forward to reopen the drawer.",
        "Confirm CNAVIGATION remains. Cancel, reopen Slack, and check saved channel IDs.",
      ],
      gap: "Simulated UI proof, not Slack delivery or credential propagation.",
    },
    slackDrawer: {
      group: "Components/Channels",
      name: "Slack editor",
      path: `${draft}&tab=channels`,
      slack: true,
      actions: [click("Edit Slack")],
      description:
        "Choose saved Credential Sources for the Slack tokens, then configure channel and direct-message access. The bot token enables name lookup; both tokens are required before deployment.",
      steps: [
        "Change the channel IDs, then click inside the panel and drag from its heading onto the gray backdrop. The editor stays open.",
        "Click the gray backdrop. Reopen Edit Slack and confirm the unsaved channel changes were discarded, just as with Cancel.",
      ],
    },
    slackDrawerNoAuthentication: {
      group: "Components/Channels",
      name: "Slack editor, no model authentication",
      path: `${draft}&tab=channels`,
      slack: true,
      auth: null,
      actions: [click("Edit Slack")],
      description:
        "An Agent with no model authentication source: the drawer's notice adds that model credentials are configured in the Credentials tab before deploying. With a source bound (Slack editor), the notice stops after the first sentence.",
      steps: [
        'The notice at the top of the drawer reads "New version. Changes affect future deployments using this Configuration. Configure model credentials in the Credentials tab before deploying."',
        'Open the Slack editor story: its notice reads only "New version. Changes affect future deployments using this Configuration."',
      ],
    },
    slackDirectoryChannels: {
      group: "Components/Channels",
      name: "Find Slack channels by name",
      path: `${draft}&tab=channels`,
      slack: true,
      actions: [
        click("Edit Slack"),
        {
          selector: '#slack-channel-ids-search[aria-controls="slack-channel-ids-results"]',
          focus: true,
        },
        { selector: '#slack-channel-ids-results > [role="option"]:first-child' },
        { selector: "#slack-channel-ids-search", key: "Escape" },
        {
          selector: '#slack-channel-ids-search:focus[aria-expanded="false"]',
          key: "ArrowDown",
        },
        { selector: "#slack-channel-ids-results > #slack-channel-ids-option-0.active" },
        {
          selector:
            '#slack-channel-ids-search:focus[aria-expanded="true"][aria-activedescendant="slack-channel-ids-option-0"]',
          key: "Escape",
        },
        {
          selector: '#slack-channel-ids-search:focus[aria-expanded="false"]',
          click: true,
        },
        {
          selector: '#slack-channel-ids-results:not(:has(.active)) > [role="option"]:first-child',
        },
        {
          selector:
            '#slack-channel-ids-search:focus[aria-expanded="true"]:not([aria-activedescendant])',
        },
        {
          selector:
            '.channel-directory-field:has(#slack-channel-ids-search) .channel-directory-chip[data-value="CDEMO123"]:only-child',
        },
      ],
      description:
        "The picker shows five channels per page with the bot's workspace, names and exact IDs. Next page shows two buffered matches before another directory request. Typing waits 300 ms; Enter searches immediately. Selecting a result saves only its ID.",
      steps: [
        "Use Next page to see design and engineering, then Previous page to restore the first five without another directory request.",
        "Use Next page twice to fetch product and announcements. Type platform and wait for results. Press Escape: the input keeps its text and focus. Press Down: the list reopens and its first current result becomes active. Press Escape, then click the same input: results reopen without an active option. The chips stay unchanged until an explicit choice. Choose platform with a click or Down then Enter.",
        "Type another query, then click Save configuration once while results are open. The dropdown closes without moving Save, and only selected channel chips are saved.",
      ],
      gap: "Directory data and Credential Source access are simulated; no Slack API call occurs.",
    },
    slackDirectoryPageRetry: {
      group: "Components/Channels",
      name: "Retry a Slack directory page",
      path: `${draft}&tab=channels`,
      slack: true,
      rules: [
        {
          ...nextDirectoryBatch,
          status: 503,
          code: "CHANNEL_DIRECTORY_UNAVAILABLE",
          message: "Channel directory lookup is unavailable. Retry or enter an exact ID.",
        },
      ],
      actions: [...openNextBatch, { text: "Slack directory is unavailable." }],
      description:
        "The first request for more channels fails. The picker keeps design and engineering and shows the error.",
      steps: [
        "Choose Previous page, then Next page. The picker shows the first five channels and then the same two without a new lookup.",
        "Choose Next page again. The retry returns product and announcements. Select product and check that general stays selected.",
      ],
      gap: "The preview simulates one 503 and the directory results. It does not contact Slack.",
    },
    slackDirectoryPageExpired: {
      group: "Components/Channels",
      name: "Restart a Slack directory search",
      path: `${draft}&tab=channels`,
      slack: true,
      rules: [
        {
          ...nextDirectoryBatch,
          status: 400,
          code: "INVALID_REQUEST",
          details: [{ path: "/cursor", code: "INVALID_VALUE" }],
        },
      ],
      actions: [...openNextBatch, { text: "This Slack directory page is no longer available." }],
      description:
        "The simulated directory rejects the cursor. Press Enter in Channels to start again. The first five channels return and general stays selected.",
    },
    slackDirectorySavedNames: {
      group: "Components/Channels",
      name: "Saved Slack IDs show current names",
      path: `${draft}&tab=channels`,
      slack: true,
      actions: [click("Edit Slack")],
      description:
        "Saved channel and user IDs are resolved with the selected bot Credential Source when the editor opens. Names appear as removable chips. Exact IDs are available on hover and are the only values saved.",
      gap: "Directory data and Credential Source access are simulated; no Slack API call occurs.",
    },
    slackDirectoryQualifiedNames: {
      group: "Components/Channels",
      name: "Qualified Slack targets keep names and IDs",
      path: `${draft}&tab=channels`,
      slack: true,
      slackChannels: {
        "team:TDEMO123:channel:CDEMO123": {
          requireMention: true,
          users: ["team:TDEMO123:user:UDEMO123"],
        },
      },
      slackAllowFrom: ["user:UDEMO123"],
      actions: [click("Edit Slack")],
      description:
        "Existing workspace-qualified channel and user targets remain editable. Matching names label removable chips, with exact saved targets on hover; the directory picker still inserts bare IDs.",
      gap: "Directory data and Credential Source access are simulated; no Slack API call occurs.",
    },
    slackDirectoryUsers: {
      group: "Components/Channels",
      name: "Resolve duplicate Slack people",
      path: `${draft}&tab=channels`,
      slack: true,
      actions: [click("Edit Slack"), { selector: "#slack-dm-user-ids-search", focus: true }],
      description:
        "People appear five per page. Two share the same display name; their handle and exact Slack user IDs identify which one will be saved. Next page preserves the remaining matches from the directory response.",
      gap: "Directory data and Credential Source access are simulated; no Slack API call occurs.",
    },
    slackDirectoryDenied: {
      group: "Components/Channels",
      name: "Slack directory access denied",
      path: `${draft}&tab=channels`,
      slack: true,
      rules: [
        { suffix: "/channel-directory/lookup", method: "POST", bodyHasIds: false, status: 403 },
      ],
      actions: [click("Edit Slack"), { selector: "#slack-channel-ids-search", focus: true }],
      description:
        "A denied lookup keeps manual exact-ID entry available and names the missing Credential Source permission.",
    },
    slackDirectoryLoading: {
      group: "Components/Channels",
      name: "Slack directory loading",
      path: `${draft}&tab=channels`,
      slack: true,
      rules: [
        { suffix: "/channel-directory/lookup", method: "POST", bodyHasIds: false, hold: true },
      ],
      actions: [click("Edit Slack"), { selector: "#slack-channel-ids-search", focus: true }],
      description:
        "While lookup is pending, the picker announces loading and disables page navigation.",
    },
    slackDirectorySearchRace: {
      group: "Components/Channels",
      name: "New search supersedes pending results",
      path: `${draft}&tab=channels`,
      slack: true,
      rules: [
        {
          suffix: "/channel-directory/lookup",
          method: "POST",
          bodyHasIds: false,
          delayMs: 500,
          once: true,
        },
      ],
      actions: [click("Edit Slack"), { selector: "#slack-channel-ids-search", focus: true }],
      description:
        "An older directory request is delayed. Search for platform before it returns; typing cancels the browser request and searches after 300 ms. Escape dismisses results and cancels a queued search. Enter searches immediately.",
    },
    slackDirectoryMissingSource: {
      group: "Components/Channels",
      name: "Slack directory needs a bot Source",
      path: `${draft}&tab=channels`,
      slack: true,
      slackBindings: "app",
      actions: [click("Edit Slack")],
      description:
        "Credentials appear before access settings. The instructions explain that name lookup needs a bot token; exact-ID entry remains available.",
      steps: [
        "At the top of the editor, open Slack bot token and choose Slack bot token (simulated). Existing IDs resolve to names.",
        "Continue to Channels, search for platform, and select the result. Review channel and direct-message access before saving.",
      ],
      gap: "Source choices and directory responses are simulated; this does not verify a real Slack token.",
    },
    slackEveryone: {
      group: "Components/Channels",
      name: "Slack everyone in channels",
      path: `${draft}&tab=channels`,
      slack: true,
      slackAllowEveryone: true,
      actions: [click("Edit Slack")],
      description:
        'The editor shows users: ["*"] as Allow everyone in these channels and keeps direct-message allowFrom unchanged.',
    },
    slackRestrictedUsers: {
      group: "Components/Channels",
      name: "Slack restricted channel users",
      path: `${draft}&tab=channels`,
      slack: true,
      actions: [click("Edit Slack")],
      description:
        "Explicit channel user IDs disable the everyone checkbox while preserving unrelated channel properties and direct-message allowFrom.",
    },
    slackChannelAccessIncomplete: {
      group: "Components/Channels",
      name: "Slack sender access incomplete",
      path: `${draft}&tab=channels`,
      actions: [
        click("Configure Slack"),
        { selector: "#slack-dm-policy", value: "disabled" },
        { selector: "#slack-channel-ids-search", value: "CDEMO123", key: "Enter" },
        click("Save configuration"),
      ],
      description:
        "A selected channel needs allowed channel user IDs or the everyone checkbox before the Configuration can be saved.",
    },
    slackTokensMissing: {
      group: "Components/Channels",
      name: "Slack Credential Sources missing",
      path: `${draft}&tab=channels`,
      actions: [
        click("Configure Slack"),
        { selector: "#slack-dm-policy", value: "disabled" },
        { selector: "#slack-channel-ids-search", value: "CDEMO123", key: "Enter" },
        { selector: "#slack-channel-access", value: "everyone" },
        click("Save configuration"),
      ],
      description:
        "An enabled Slack channel requires both token Sources. Each missing Source is named under its picker, and nothing is sent.",
    },
    slackSourceMenu: {
      group: "Components/Channels",
      name: "Slack Credential Source menu",
      path: `${draft}&tab=channels`,
      slack: true,
      actions: [click("Edit Slack")],
      description:
        "Choose an existing ready static Credential Source for each Slack token. The selected Source reference is staged until the Configuration is saved. Source metadata is simulated in this Namespace.",
    },
    slackSourceListLoading: {
      group: "Components/Channels",
      name: "Slack Credential Sources loading",
      path: `${draft}&tab=channels`,
      slack: true,
      rules: [{ suffix: "/credential-sources", method: "GET", hold: true }],
      actions: [click("Edit Slack")],
      description:
        "The drawer keeps the current saved references while the simulated readable Source inventory loads.",
    },
    slackSourceListUnavailable: {
      group: "Components/Channels",
      name: "Slack Credential Sources unavailable",
      path: `${draft}&tab=channels`,
      slack: true,
      rules: [{ suffix: "/credential-sources", method: "GET", status: 503 }],
      actions: [click("Edit Slack")],
      description:
        "A simulated inventory failure keeps the existing Source references and offers a retry.",
    },
    slackSourceOperateDenied: {
      group: "Components/Channels",
      name: "Slack Credential Source operate denied",
      path: `${draft}&tab=channels`,
      slack: true,
      rules: [
        {
          suffix: "/configurations/cfg_00000000-0000-4000-8000-000000000001",
          method: "PATCH",
          status: 403,
          code: "FORBIDDEN",
          message:
            "Not authorized: this needs CredentialSource operate on cs_00000000-0000-4000-8000-000000000043.",
        },
      ],
      actions: [
        click("Edit Slack"),
        {
          selector: "#slack-source-slack-app-token",
          value: "cs_00000000-0000-4000-8000-000000000043",
        },
        click("Save configuration"),
      ],
      description:
        "A readable Source is not authority to bind it. The simulated Configuration save names exact Source operate and keeps the unsaved selection visible.",
    },
    slackSourceStaged: {
      group: "Components/Channels",
      name: "Slack staged Source binding",
      path: `${draft}&tab=channels`,
      slack: true,
      revokeDeployOnRefresh: true,
      actions: [
        click("Edit Slack"),
        {
          selector: "#slack-source-slack-app-token",
          value: "cs_00000000-0000-4000-8000-000000000043",
        },
      ],
      steps: [
        "Save the staged Source. Switch to another window and return. The receipt keeps the save confirmation and identifies someone who can deploy.",
      ],
      description:
        "Selecting a different ready static Source stages its canonical reference. Cancel discards the choice; Save persists it.",
    },
    slackOpen: {
      group: "Components/Channels",
      name: "Slack open policy",
      path: `${draft}&tab=channels`,
      slack: true,
      slackPolicy: "open",
      actions: [click("Edit Slack")],
      description: "Editing preserves the existing open direct-message policy and allowFrom entry.",
    },
    slackDisabled: {
      group: "Components/Channels",
      name: "Slack disabled policy",
      path: `${draft}&tab=channels`,
      slack: true,
      slackPolicy: "disabled",
      actions: [click("Edit Slack")],
      description:
        "A disabled access policy does not disable the editor or silently change policy.",
    },
    slackUnsupported: {
      group: "Components/Channels",
      name: "Slack unsupported shape",
      path: `${draft}&tab=channels`,
      slack: true,
      slackMode: "http",
      description:
        "The Socket Mode editor disables editing for an HTTP-mode configuration and shows native JSON.",
    },
    slackPluginDenied: {
      group: "Components/Channels",
      name: "Slack plugin denied",
      path: `${draft}&tab=channels`,
      pluginDeny: [" Slack"],
      description:
        'plugins.deny names " Slack". OpenClaw matches deny entries by trimmed, lowercased plugin ID, so the slack plugin is blocked: Configure Slack is disabled and described by the danger note.',
      steps: [
        "Tab to Configure Slack. It takes focus and looks unavailable, described by the blocked note; Enter, Space or a click opens nothing.",
      ],
    },
    slackMixedUsersUnsupported: {
      group: "Components/Channels",
      name: "Slack mixed sender lists",
      path: `${draft}&tab=channels`,
      slack: true,
      slackChannels: {
        CDEMO123: { requireMention: true, users: ["UDEMO123"] },
        CDEMO456: { requireMention: true, users: ["UDEMO456"] },
      },
      description:
        "Different per-channel sender lists are unsupported by the simple editor and remain editable through native Configuration JSON.",
    },
    slackWildcardUnsupported: {
      group: "Components/Channels",
      name: "Slack wildcard channel map",
      path: `${draft}&tab=channels`,
      slack: true,
      slackChannels: { "*": { requireMention: true, users: ["*"] } },
      description:
        "A native Slack '*' channel map matches all channels and is unsupported by this editor.",
    },
    channelsEmpty: {
      group: "Components/Channels",
      name: "Not configured",
      path: `${draft}&tab=channels`,
      description:
        "The Slack card marks both token Credential Sources as unbound. Configure Slack to select existing Sources.",
    },
    channelsReadOnly: {
      group: "Components/Channels",
      name: "Revision read only",
      path: `${revision}&tab=channels`,
      deployed: true,
      slack: true,
      description:
        "Inspect the app and bot token Credential Source IDs. This read-only snapshot retains its own bindings; Harness authentication remains separate.",
    },
    channelConflict: {
      group: "Components/Channels",
      name: "Save conflict",
      path: `${draft}&tab=channels`,
      slack: true,
      rules: [
        {
          path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/configurations/cfg_00000000-0000-4000-8000-000000000001",
          method: "PATCH",
          status: 409,
          code: "RESOURCE_CONFLICT",
          message:
            "The Configuration changed since it was read. Read its current generation before updating it.",
          details: [{ path: "/expectedGeneration", code: "INVALID_VALUE" }],
        },
      ],
      actions: [
        click("Edit Slack"),
        { selector: "#slack-dm-policy", value: "disabled" },
        click("Save configuration"),
      ],
      description:
        "The API refuses the Configuration write with 409: another save landed after the page's reread. The editor closes and the section offers Reload draft, with focus on it.",
    },
    channelProvisioningReserved: {
      group: "Components/Channels",
      name: "Save refused during provisioning",
      path: `${draft}&tab=channels`,
      slack: true,
      rules: [reservedConfigurationWrite],
      actions: [
        click("Edit Slack"),
        { selector: "#slack-dm-policy", value: "disabled" },
        click("Save configuration"),
      ],
      description:
        "Save keeps the editor open and explains that this Configuration is reserved for provisioning. There is no Reload draft action: reloading would not release the reservation.",
    },
    channelSaveRejected: {
      group: "Components/Channels",
      name: "Save rejected",
      path: `${draft}&tab=channels`,
      slack: true,
      rules: [
        {
          path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/configurations/cfg_00000000-0000-4000-8000-000000000001",
          method: "PATCH",
          status: 400,
        },
      ],
      actions: [
        click("Edit Slack"),
        { selector: "#slack-dm-policy", value: "disabled" },
        click("Save configuration"),
      ],
      description:
        "A rejected Configuration write keeps the drawer and feedback visible, with focus back on Save configuration.",
    },
    channelSaveDenied: {
      group: "Components/Channels",
      name: "Save denied",
      path: `${draft}&tab=channels`,
      slack: true,
      rules: [
        {
          path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/configurations/cfg_00000000-0000-4000-8000-000000000001",
          method: "PATCH",
          status: 403,
          code: "FORBIDDEN",
        },
      ],
      actions: [
        click("Edit Slack"),
        { selector: "#slack-dm-policy", value: "disabled" },
        click("Save configuration"),
      ],
      description:
        "A caller without Configuration update is refused. The drawer stays open with the edits and names the grant to ask an administrator for; the text is the same for every refusal.",
    },
    channelChangedElsewhere: {
      group: "Components/Channels",
      name: "Configuration changed elsewhere",
      path: `${draft}&tab=channels`,
      slack: true,
      configurationChangedElsewhere: true,
      actions: [click("Disable Slack")],
      description:
        "Another browser saved this Configuration after the page read it. Disable Slack detects the change during its preflight read, without opening an editor or sending a Configuration PATCH. The section offers Reload draft; editing, deployment and tab changes wait for this deliberate reload.",
      steps: [
        "Check that focus is on Reload draft, no editor is open, and the request log contains no Configuration PATCH.",
        "Select Reload draft deliberately: the tab rebuilds in place with Draft reloaded. Slack remains enabled because Disable Slack sent no write; no unsaved editor changes are restored.",
      ],
    },
    channelChangedElsewhereWithEdits: {
      group: "Components/Channels",
      name: "Configuration changed elsewhere with unsaved edits",
      path: `${draft}&tab=channels`,
      slack: true,
      configurationChangedElsewhere: true,
      actions: [
        click("Edit Slack"),
        { selector: "#slack-dm-policy", value: "disabled" },
        click("Save configuration"),
      ],
      description:
        "Another browser saved this Configuration while Edit Slack had unsaved changes. The alert says Reload draft reopens them over the saved settings.",
      steps: [
        "Check that focus is on Reload draft and the alert ends with Reload draft reopens your Slack edits over the saved settings.",
        "Select Reload draft: Edit Slack reopens with Direct-message policy still Disabled and says the edits are applied over the reloaded settings; Save configuration saves them.",
      ],
    },
    channelChangedElsewhereMerged: {
      group: "Components/Channels",
      name: "Edits merged over another browser's save",
      path: `${draft}&tab=channels`,
      slack: true,
      slackPolicy: "open",
      configurationChangedElsewhere: {
        values: {
          channels: {
            slack: {
              dmPolicy: "allowlist",
              allowFrom: ["UDDDD111", "UEEEE222"],
              channels: { CDEMO123: { users: ["UDEMO123", "UOTHER99"] } },
            },
          },
        },
      },
      actions: [
        click("Edit Slack"),
        { selector: "#slack-allowed-user-ids", value: "UDEMO123, UNEW4567" },
        { selector: "#slack-dm-policy", value: "pairing" },
        click("Save configuration"),
        click("Reload draft"),
      ],
      description:
        "Another browser added a channel user and set a DM allowlist while this editor added a user and chose Pairing. Reload draft adds only this reader's user to the reread list and names the DM policy both browsers changed.",
      steps: [
        "Check the note: Allowed people in these channels (added UNEW4567), and Direct-message policy also changed in another browser, saved as Allowlist.",
        "Check that the channel list keeps UOTHER99 and the DM list keeps UDDDD111 and UEEEE222; Save configuration saves the merge.",
      ],
    },
    channelSavePending: {
      group: "Components/Channels",
      name: "Channel save pending",
      path: `${draft}&tab=channels`,
      slack: true,
      auth: "runtime",
      rules: [
        {
          path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/configurations/cfg_00000000-0000-4000-8000-000000000001",
          method: "PATCH",
          hold: true,
        },
      ],
      actions: [click("Disable Slack")],
      description:
        "A pending channel save disables deployment and revision navigation. The real client times out after 15 seconds; reset the story to replay it.",
    },
    channelSaveUnknown: {
      group: "Components/Channels",
      name: "Channel save outcome unknown",
      path: `${draft}&tab=channels`,
      slack: true,
      auth: "runtime",
      rules: [
        {
          path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/configurations/cfg_00000000-0000-4000-8000-000000000001",
          method: "PATCH",
          status: 503,
          once: true,
        },
      ],
      description:
        "Disable Slack to simulate an uncertain save. Deployment and navigation stay blocked until Reload draft; inspect the saved state before retrying.",
    },
  } satisfies Record<string, ChannelScenario>;
}
