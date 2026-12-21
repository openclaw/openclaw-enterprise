import type {
  AgentDeploymentStatusWire,
  NamespaceStatus,
  PluginCatalogKind,
  RepositoryOption,
  RuntimeImage,
  CredentialSourceResponse,
} from "@openclaw-enterprise/contracts";
import type { WorkspaceFileResponse } from "../../../packages/contracts/src/api/resources.ts";
import type { PluginFieldsOptions } from "../../../apps/controller/src/console/agents/plugin-fields.mts";
import type { agentSaveGap } from "../../../apps/controller/src/console/agents/list.mts";
import type { StoryAction } from "../story-action.mts";
import type { createFixtureFetch } from "./preview-rules.mts";
import type { createAgentLifecycle } from "./agent-lifecycle.mts";
import type { configurationValues } from "./configuration-fixture.mts";
import type { servePluginDiscovery } from "./plugin-discovery-fixture.mts";
import {
  createAgentDetailPolicyScenarios,
  createAgentDetailPolicyWithoutSandboxDriver,
  createAgentDetailPolicyOutcomes,
} from "./scenario-groups/agent-detail-policy.mts";
import {
  createAgentDetailScenarios,
  createAgentDetailRepositoryScenarios,
} from "./scenario-groups/agent-detail.mts";
import {
  credentialsOAuthScenarios,
  credentialsScenarios,
  credentialsThemeScenario,
} from "./scenario-groups/credentials.mts";
import {
  pluginsScenarios,
  pluginApproverScenarios,
  pluginImportScenarios,
} from "./scenario-groups/plugins.mts";
import { channelsScenarios } from "./scenario-groups/channels.mts";
import {
  createAgentFormScenarios,
  createAgentProvisioningScenarios,
  createAgentOutcomeScenarios,
} from "./scenario-groups/create-agent.mts";
import {
  allowEveryoneInSlackChannels,
  addSlackBotSource,
  click,
  create,
  provisionableForm,
} from "./create-agent-form-data.mts";
import {
  calendarPlugin,
  pluginCapabilities,
  pluginDetailIdentityRefusal,
  pluginDiscoveryAgentDeleting,
  pluginDiscoveryConflict,
  pluginSetup,
} from "./plugin-scenario-data.mts";
import { namespacesScenarios } from "./scenario-groups/namespaces.mts";
import { connectionTemplateScenarios } from "./scenario-groups/connection-templates.mts";
import {
  credentialSourceScenarios,
  previewCodexPatSource,
} from "./scenario-groups/credential-sources.mts";
import { modelProviderScenarios } from "./scenario-groups/model-providers.mts";
import { settingsScenarios } from "./scenario-groups/settings.mts";
import { signInScenarios } from "./scenario-groups/sign-in.mts";

type FixtureRule = Parameters<typeof createFixtureFetch>[0][number];
type AgentPermissions = NonNullable<Parameters<typeof agentSaveGap>[0]>;
// These historical four-flag responses intentionally omit the newer permission fields.
type PermissionSnapshot = Pick<AgentPermissions, "update" | "deploy" | "operate" | "delete"> &
  Partial<AgentPermissions>;
type AuthoredRule = Omit<FixtureRule, "data"> &
  (
    | { data?: never }
    | { suffix: "/native-admin"; data: { status: "unavailable" } }
    | {
        suffix: "/plugins/capabilities";
        data: NonNullable<PluginFieldsOptions["capabilities"]> & {
          catalog: PluginCatalogKind;
          discoveryCredential: "none" | "required";
        };
      }
    | {
        suffix: "/agents/agt_00000000-0000-4000-8000-000000000001/permissions";
        data: PermissionSnapshot;
      }
    | { suffix: "/SOUL.md" | "/workspace/files/AGENTS.md"; data: WorkspaceFileResponse["data"] }
  );
type LocalScenario = Parameters<typeof createAgentLifecycle>[0] &
  Parameters<typeof configurationValues>[0] & {
    group: string;
    name: string;
    description: string;
    path?: string;
    buildRevision?: string;
    debugEnabled?: boolean;
    actions?: readonly StoryAction[];
    rules?: readonly AuthoredRule[];
    steps?: readonly string[];
    workflow?: readonly string[];
    gap?: string;
    nextStory?: string;
    mobile?: boolean;
    runtimeImages?: {
      status: "observed" | "undeployed" | "unsupported";
      images: readonly RuntimeImage[];
    };
    nativeAdmin?: "available" | "stopped" | "unsupported" | "denied";
    nativeAdminUrl?: string;
    nativeAdminSessionMode?: "host-only-exchange";
    nativeAdminMode?: "admin" | "chat";
    nativeAdminReason?: "not-enabled" | "configuration" | "compute";
    observabilityUrl?: string;
    observabilityDenied?: boolean;
    readOnlyPermissionSummary?: boolean;
    automations?: "empty" | "populated";
    auditHistory?: "helpdesk" | "empty";
    hideAgentRevisions?: boolean;
    agentCreateRestricted?: boolean;
    emptyNamespaces?: boolean;
    emptyBackends?: boolean;
    namespaceName?: string;
    navigationAgentHistory?: true;
    navigationAgentLookupMismatch?: true;
    namespaceStatus?: NamespaceStatus;
    namespaceRechecks?: readonly (NamespaceStatus | "missing" | number)[];
    candidateDeploymentStatus?: AgentDeploymentStatusWire["status"];
    bootstrapFailure?: boolean;
    agentPermissionSummary?: PermissionSnapshot;
    swePreset?: boolean;
    pluginDiscovery?: Parameters<typeof servePluginDiscovery>[0];
    pluginCapabilities?: PluginFieldsOptions["capabilities"];
    fixturePluginCatalog?: true;
    fixturePluginCatalogMessage?: string;
    repositoryOptions?: readonly RepositoryOption[];
    initialCredentialSources?: readonly CredentialSourceResponse["data"][];
    dedicatedModelDelivery?: "proxy";
  };

const deletionRetryDeniedAgentPath =
  "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents/agt_00000000-0000-4000-8000-000000000001";
const draft =
  "/console/agents/agt_00000000-0000-4000-8000-000000000001?namespace=ns_00000000-0000-4000-8000-000000000001&revision=draft";
const revision =
  "/console/agents/agt_00000000-0000-4000-8000-000000000001?namespace=ns_00000000-0000-4000-8000-000000000001&revision=rev_00000000-0000-4000-8000-000000000001";
const currentVersion =
  "/console/agents/agt_00000000-0000-4000-8000-000000000001?namespace=ns_00000000-0000-4000-8000-000000000001&revision=rev_00000000-0000-4000-8000-000000000006";
const candidateVersion =
  "/console/agents/agt_00000000-0000-4000-8000-000000000001?namespace=ns_00000000-0000-4000-8000-000000000001&revision=rev_00000000-0000-4000-8000-000000000007";
const unscopedHistoricalAgentLink = {
  path: "/console/agents/agt_00000000-0000-4000-8000-000000000001?revision=rev_00000000-0000-4000-8000-000000000006&tab=deployment",
  namespaceName: "Z history holder",
  deployed: true,
  candidateDeploymentStatus: "succeeded",
} as const;
const defaultNamespaceAgentMiss = {
  method: "GET",
  path: "/namespaces/ns_00000000-0000-4000-8000-000000000002/agents/agt_00000000-0000-4000-8000-000000000001",
  status: 404,
  code: "NOT_FOUND",
} as const;
// A SOUL.md long enough to scroll; its first line names the version that serves it.
const soulVersion = (version: string) =>
  `# SOUL.md served by ${version}\n\n` +
  Array.from(
    { length: 40 },
    (_, index) => `Line ${index + 1}: keep answers short and cite the files you used.\n`,
  ).join("");
const reservedConfigurationWrite = {
  path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/configurations/cfg_00000000-0000-4000-8000-000000000001",
  method: "PATCH",
  status: 409,
  code: "RESOURCE_CONFLICT",
  message:
    "The Configuration is reserved for provisioning and is not available for this operation.",
} satisfies Parameters<typeof channelsScenarios>[0]["reservedConfigurationWrite"];

// Names and IDs from plugin-suggestions branch commit eb83563c.
// Catalog availability and tool details are simulated in this Storybook fixture.
const codexPluginSuggestions = [
  { id: "codex-plugin:airtable@openai-curated-remote", name: "Airtable" },
  { id: "codex-plugin:asana@openai-curated-remote", name: "Asana" },
  { id: "codex-plugin:box@openai-curated-remote", name: "Box" },
  { id: "codex-plugin:canva@openai-curated-remote", name: "Canva" },
  { id: "codex-plugin:datadog@openai-curated-remote", name: "Datadog (Preview)" },
  { id: "codex-plugin:figma@openai-curated-remote", name: "Figma" },
  { id: "codex-plugin:github@openai-curated-remote", name: "GitHub" },
  { id: "codex-plugin:google-contacts@openai-curated-remote", name: "Google Contacts" },
  { id: "codex-plugin:granola@openai-curated-remote", name: "Granola" },
  { id: "codex-plugin:hubspot@openai-curated-remote", name: "HubSpot" },
  { id: "codex-plugin:quickbooks@openai-curated-remote", name: "Intuit QuickBooks" },
  { id: "codex-plugin:linear@openai-curated-remote", name: "Linear" },
  { id: "codex-plugin:monday-com@openai-curated-remote", name: "monday.com" },
  { id: "codex-plugin:notion@openai-curated-remote", name: "Notion" },
  { id: "codex-plugin:outlook-calendar@openai-curated-remote", name: "Outlook Calendar" },
  { id: "codex-plugin:outlook-email@openai-curated-remote", name: "Outlook Email" },
  { id: "codex-plugin:posthog@openai-curated-remote", name: "PostHog" },
  { id: "codex-plugin:semrush@openai-curated-remote", name: "Semrush" },
  { id: "codex-plugin:sentry@openai-curated-remote", name: "Sentry" },
  { id: "codex-plugin:sharepoint@openai-curated-remote", name: "SharePoint" },
  { id: "codex-plugin:slack@openai-curated-remote", name: "Slack" },
  { id: "codex-plugin:supabase@openai-curated-remote", name: "Supabase" },
  { id: "codex-plugin:superhuman@openai-curated-remote", name: "Superhuman Mail" },
  { id: "codex-plugin:teams@openai-curated-remote", name: "Teams" },
  { id: "codex-plugin:vercel@openai-curated-remote", name: "Vercel" },
  { id: "codex-plugin:zoom@openai-curated-remote", name: "Zoom" },
];
const linearAppId = "asdk_app_69a089a326dc8191b32a3f2553f5be2c";
const devdayCuratedEntries = codexPluginSuggestions.map((suggestion) => {
  const remoteId = suggestion.id.match(/^codex-plugin:([^@]+)@/)?.[1] ?? suggestion.id;
  return {
    ...suggestion,
    remoteId,
    available: true,
    tools:
      suggestion.id === "codex-plugin:linear@openai-curated-remote"
        ? [
            {
              id: `${linearAppId}/create_issue`,
              name: "Create issue",
              ownerId: linearAppId,
              description: "Create a Linear issue with a title, description, and team.",
            },
            {
              id: `${linearAppId}/search_issues`,
              name: "Search issues",
              ownerId: linearAppId,
              description: "Search Linear issues by text and status.",
            },
          ]
        : [],
  };
});
const devdayPluginCatalog = {
  status: "ready",
  setup: pluginSetup,
  entries: [...devdayCuratedEntries, calendarPlugin],
} satisfies PluginFieldsOptions["catalog"];
const devdayPluginDiscovery = {
  pages: {
    initial: {
      plugins: devdayPluginCatalog.entries.map((entry) => ({ ...entry, tools: null })),
      nextCursor: null,
      setup: pluginSetup,
    },
  },
  details: Object.fromEntries(
    devdayPluginCatalog.entries.map((entry) => [entry.remoteId, entry] as const),
  ),
} satisfies Parameters<typeof servePluginDiscovery>[0];
const account = [{ selector: ".account-toggle", click: true }] satisfies StoryAction[];
const devdayRepositorySelector = 'input[data-repository-ref="openclaw/openclaw-enterprise"]';
const devdayCreateCheckpoint: StoryAction[] = [
  click("Create Agent"),
  { selector: "#agent-preset", value: "pre_swe_codex" },
  { selector: "#preset-variable-name", value: "devday claw" },
  click("Use Preset"),
  { selector: "#agent-model-credential", value: previewCodexPatSource.id },
  click("Configure plugins"),
  { selector: 'button[aria-label="Linear"]', click: true },
  click("Add Linear"),
  { selector: 'select[aria-label="Linear default reviewer"]', value: "auto" },
  {
    selector:
      'details.plugin-tool-row[data-tool="asdk_app_69a089a326dc8191b32a3f2553f5be2c/create_issue"] > summary',
    click: true,
  },
  { selector: 'select[aria-label="Create issue require approval for"]', value: "all_actions" },
  click("Done"),
  { selector: devdayRepositorySelector, click: true },
  { selector: "#repository-default-git-full", click: true },
  { selector: ".repository-customize summary", click: true },
  { selector: "#repository-default-issues", click: true },
  click("Edit Slack"),
  { selector: "#slack-channel-ids-search", value: "CDEMO123", key: "Enter" },
  { selector: "#slack-channel-access", value: "selected" },
  { selector: "#slack-allowed-user-ids-search", value: "UDEMO123", key: "Enter" },
  { selector: "#slack-source-slack-app-token", value: "cs_00000000-0000-4000-8000-000000000041" },
  { selector: "#slack-source-slack-bot-token", value: "cs_00000000-0000-4000-8000-000000000042" },
  click("Apply channel settings"),
  click("Create Agent"),
  { text: "devday claw" },
  { selector: '.agent-tabs button[role="tab"][aria-controls$="-deployment-panel"]', click: true },
  { selector: ".deployment-status" },
];
const devdayAdminCheckpoint: StoryAction[] = [
  { selector: 'a[href*="agt_00000000-0000-4000-8000-000000000001"]', click: true },
  { selector: ".native-admin-access a[href]" },
];

const agentDetailScenarios = createAgentDetailScenarios({
  draft,
  revision,
  currentVersion,
  candidateVersion,
});

const slackMcpTools = agentDetailScenarios.configuration.slackMcpTools;

// Page failures use the HTTP boundary; isolated component previews receive their input state.
const deploymentRefocusSteps = [
  "Open the preview in its own tab. Tab to v1 · Completed under Latest deployment for Research assistant. On a phone, scroll until that link is near the top and the Agent name is above the screen.",
  "Switch to another browser tab and return. Apricot assistant disappears. Press Enter while Reading deployment… has focus. You stay on the list. Wait without scrolling or moving focus.",
];

const auditHistory = {
  group: "Pages/Agent detail",
  name: "Audit log",
  path: `${currentVersion}&tab=audit`,
  deployed: true,
  candidateDeploymentStatus: "succeeded",
  agentName: "IT Helpdesk",
  namespaceName: "Operations",
  auditHistory: "helpdesk",
  description: "Follow a simulated policy denial and the corrected action in the same Agent turn.",
  steps: [
    "Check Time (UTC), Action, Principal, Agent and Outcome. Search loaded metadata, then clear the search.",
    "Filter Outcome to Denied and open Policy decision. In Related events, open Turn started and view the request for LT-918. Open the first Tool call requested and view the arguments for 84 Finance laptops.",
    "Open the related Tool call result observed and view the tool result. The simulated result lists only LT-918.",
    "Go back, clear filters and load older events. Check the work ID connection, then choose Previous 24 hours to inspect an empty window.",
  ],
} satisfies LocalScenario;
const deniedDecision = {
  selector: '.audit-table button[aria-label^="Policy decision, Denied"]',
  click: true,
} as const;

const authoredScenarios = {
  agentAudit: auditHistory,
  agentAuditDecision: {
    ...auditHistory,
    name: "Audit policy decision",
    actions: [deniedDecision],
    description: "The denied tool call and its correction share a runtime turn.",
  } satisfies LocalScenario,
  agentAuditEmpty: {
    ...auditHistory,
    name: "Audit log empty",
    auditHistory: "empty",
    description:
      "This window returned no events. An empty response does not establish that nothing happened.",
    steps: ["Check the recovery advice and change the window."],
  } satisfies LocalScenario,
  agentAuditIncomplete: {
    ...auditHistory,
    name: "Audit history incomplete",
    rules: [{ suffix: "/audit-events", status: 404, code: "NOT_FOUND" }],
    description: "The API withholds evidence when prior access restrictions are unknown.",
    steps: ["Check that the Console reports unavailable history and shows no events."],
  } satisfies LocalScenario,
  agentAuditLoading: {
    ...auditHistory,
    name: "Audit log loading",
    rules: [{ suffix: "/audit-events", hold: true }],
    description: "The metadata read is in progress.",
    steps: ["Leave the tab while the request is pending."],
  } satisfies LocalScenario,
  agentAuditDenied: {
    ...auditHistory,
    name: "Audit access denied",
    rules: [{ suffix: "/audit-events", status: 403, code: "FORBIDDEN" }],
    description: "Agent read alone does not confer direct audit access.",
    steps: ["Check the grant guidance and request details."],
  } satisfies LocalScenario,
  agentAuditContentDenied: {
    ...auditHistory,
    name: "Protected audit content denied",
    rules: [{ pathIncludes: "/content/", status: 403, code: "FORBIDDEN" }],
    actions: [
      { selector: '.audit-table button[aria-label^="Tool call requested"]', click: true },
      { selector: ".audit-content button", click: true },
    ],
    description: "A refused content read clears the page until metadata access is checked again.",
    steps: ["Select Reload events. Check that no protected content opens."],
  } satisfies LocalScenario,
  agentAuditUnavailable: {
    ...auditHistory,
    name: "Audit log unavailable",
    rules: [{ suffix: "/audit-events", status: 503, code: "DEPENDENCY_UNAVAILABLE", once: true }],
    description: "The first metadata read fails.",
    steps: ["Retry the read. Confirm that the event table appears."],
  } satisfies LocalScenario,
  agentAutomations: {
    group: "Pages/Agent detail",
    name: "Automations",
    path: `${revision}&tab=automations`,
    deployed: true,
    automations: "populated",
    description: "Manage scheduled prompts for the running Agent.",
    steps: [
      "Choose New automation. Enter a name and prompt, and turn Enabled off before creating it.",
      "Check that the editor says where to find run results. For a cron job, leave Time zone blank to use the Gateway’s time zone.",
      "Check that the new job is Paused. Open Run history, then close it and edit the job.",
      "Delete the sample job and verify its row disappears.",
      "Start a new automation. Set Repeat every to -1, then switch to Cron expression. Enter a valid expression and create the job. The inactive interval does not block the save.",
      "Create an automation with a repeating interval of 1.001 seconds. The list shows Every 1001 ms.",
    ],
  } satisfies LocalScenario,
  agentAutomationsEmpty: {
    group: "Pages/Agent detail",
    name: "Automations empty",
    path: `${revision}&tab=automations`,
    deployed: true,
    automations: "empty",
    description: "A running Agent has no scheduled prompts yet.",
  } satisfies LocalScenario,
  agentAutomationsLoading: {
    group: "Pages/Agent detail",
    name: "Automations loading",
    path: `${revision}&tab=automations`,
    deployed: true,
    automations: "populated",
    description: "The Gateway job list is still loading.",
    rules: [{ suffix: "/automations", hold: true }],
  } satisfies LocalScenario,
  agentAutomationsUnavailable: {
    group: "Pages/Agent detail",
    name: "Automations Gateway unavailable",
    path: `${revision}&tab=automations`,
    deployed: true,
    automations: "populated",
    description: "The Agent's private Gateway route is temporarily unavailable.",
    rules: [{ suffix: "/automations", status: 503, code: "DEPENDENCY_UNAVAILABLE", once: true }],
  } satisfies LocalScenario,
  agentAutomationsDenied: {
    group: "Pages/Agent detail",
    name: "Automations access denied",
    path: `${revision}&tab=automations`,
    deployed: true,
    automations: "populated",
    description: "A member can see the Agent but cannot operate its automations.",
    rules: [{ suffix: "/automations", status: 403, code: "FORBIDDEN" }],
  } satisfies LocalScenario,
  agentAutomationCreateOutcomeUnknown: {
    group: "Pages/Agent detail",
    name: "Automation create outcome unknown",
    path: `${revision}&tab=automations`,
    deployed: true,
    automations: "empty",
    description: "The Gateway may have accepted an automation, but the list has no matching job.",
    steps: [
      "Choose New automation, enter a name and prompt, then create the automation.",
      "Check that Create is disabled and the warning says not to retry while the outcome is unclear.",
      "Close the dialog and refresh. An empty list does not confirm that the job did not run.",
    ],
    rules: [{ method: "POST", suffix: "/automations", status: 503, code: "UNKNOWN_OUTCOME" }],
  } satisfies LocalScenario,
  runtimeImages: {
    group: "Pages/Navigation",
    name: "Debug runtime images",
    path: "/console/agents",
    debugEnabled: true,
    buildRevision: "1234567890abcdef1234567890abcdef12345678",
    runtimeImages: {
      status: "observed",
      images: [
        {
          workload: "research/agent-runtime",
          container: "gateway",
          image: "ghcr.io/example/runtime:sha-1234567890abcdef1234567890abcdef12345678",
          imageId: `sha256:${"a".repeat(64)}`,
          commit: "1234567890abcdef1234567890abcdef12345678",
          openclawCommit: "abcdef1234567890abcdef1234567890abcdef12",
        },
        {
          workload: "research/agent-runtime",
          container: "log-forwarder",
          image: "example/log-forwarder:1",
          imageId: `sha256:${"b".repeat(64)}`,
          commit: null,
          openclawCommit: null,
        },
      ],
    },
    actions: [{ selector: ".runtime-debug-images summary", click: true }],
    description:
      "Inspect the OCE commit and each Agent's observed runtime images. Expand an Agent, compare the gateway image ID, Enterprise source commit, and upstream OpenClaw commit, then navigate to Namespaces: Debug mode remains enabled. Turn it off in Settings to hide diagnostics.",
    gap: "Simulated image identities demonstrate presentation. Native Driver integration verifies actual Docker and Kubernetes observations separately.",
  } satisfies LocalScenario,
  runtimeImagesUnavailable: {
    group: "Pages/Navigation",
    name: "Debug metadata unavailable",
    path: "/console/agents",
    debugEnabled: true,
    rules: [{ suffix: "/runtime-images", status: 503 }],
    actions: [{ selector: ".runtime-debug-images summary", click: true }],
    description:
      "A failed runtime read leaves normal navigation available and tells the operator to refresh. Unknown commits are never inferred from tags.",
  } satisfies LocalScenario,
  overview: {
    group: "Overview",
    name: "Console coverage",
    path: "/console/agents",
    description:
      "Browse pages, component states, and guided Agent workflows. Every preview mounts the production console modules and styles in its own frame. Reset story discards all local changes.",
    gap: "Stop Agent requests the stopped desired state; deployment resumes an Agent. Namespace provisioning, Preset management, and experimental Backend setup require an API, CLI, or operator workflow. Serving health and model responses require separate runtime verification.",
  } satisfies LocalScenario,
  ...signInScenarios({ draft, click, account }),
  agents: {
    group: "Pages/Agents",
    name: "Populated",
    description:
      "Searchable Agent table with draft and deployed Agents, each with Stop and Delete row icons. Open an Agent to explore its tabs. The shared shell, table, and controls use the Claw palette and typography.",
    steps: [
      "Check text, search input, buttons, and the current navigation item. The console stays light with either system appearance preference.",
      "Click an open area of an Agent row, such as the padding in Execution mode or Created. The same Agent detail opens as when clicking its name. Use ← Agents and repeat at phone width.",
      "Tab to an Agent name and press Enter. Keyboard navigation still opens that Agent.",
      "Open a current-version or latest-deployment link: it opens that version. Stop and Delete open their confirmations and keep the list visible; Cancel returns to the row. Disabled icons do not open the Agent.",
      "Drag across an Agent ID to select text. Releasing the mouse keeps the list visible so the ID can be copied.",
      "Open Namespaces and return to Agents; the sidebar stays mounted while the destination data loads.",
      "At a narrow viewport, use Open navigation and choose a page; the drawer must close and return focus to the page.",
    ],
  } satisfies LocalScenario,
  agentsRowNavigation: {
    group: "Pages/Agents",
    name: "Row navigation",
    description:
      "Open an Agent from row padding or text. Name and version links, row actions, and text selection keep their existing behavior.",
    steps: [
      "Click padding in Execution mode or Created. The Agent detail opens. Use ← Agents and confirm focus returns to its name. Repeat at phone width.",
      "Tab to an Agent name and press Enter. Use browser Back, Forward, and Back again. Each Back restores focus to the name. Press Enter to reopen the same Agent.",
      "Open a current-version or latest-deployment link and confirm its version is selected.",
      "Open Stop or Delete and cancel. The list stays visible. In Row restricted, disabled buttons and their icons do not open the Agent.",
      "Select part of an Agent ID with the mouse. Releasing the mouse keeps the selected text and list visible.",
    ],
  } satisfies LocalScenario,
  navigationFirstVisit: {
    group: "Pages/Navigation",
    name: "First visits",
    rules: [
      { suffix: "/agents/agt_00000000-0000-4000-8000-000000000001", delayMs: 150 },
      { suffix: "/agents/agt_00000000-0000-4000-8000-000000000002", delayMs: 1200 },
    ],
    description:
      "Open an Agent from the list. The destination and Back to Agents appear immediately. The Agent’s name, actions, and overview appear together after the access checks. Read times are simulated.",
    steps: [
      "Open Research assistant. Its 150 ms read finishes without waiting for a minimum loading time.",
      "Open Documentation assistant. During its 1200 ms read, choose Back to Agents. Focus returns to that link and the late response does not reopen it.",
      "Open Documentation assistant again and switch to another window and back during its read: Loading agent details and Back to Agents stay. Double-click Back to Agents: the list opens once and the console stays.",
      "Reload the story: the cold visit shows the session status, then Agents, with no loading panels between them.",
    ],
  } satisfies LocalScenario,
  navigationAgentReadRetry: {
    group: "Pages/Navigation",
    name: "Retry opening an Agent",
    rules: [
      {
        method: "GET",
        suffix: "/agents/agt_00000000-0000-4000-8000-000000000002",
        delayMs: 900,
        status: 503,
        once: true,
      },
    ],
    description:
      "The first read of Documentation assistant returns a simulated 503. The page stays on Agent details so you can retry or go back to the list.",
    steps: [
      "Open Documentation assistant. Loading agent details is replaced by Could not load agent details; the page heading stays Agent details.",
      "Choose Try again. Documentation assistant opens without a page reload, and Back returns to the list.",
    ],
  } satisfies LocalScenario,
  navigationRetained: {
    group: "Pages/Navigation",
    name: "Return to loaded pages",
    rules: [
      { path: "/api/auth/session", skip: 1, delayMs: 1200 },
      { path: "/namespaces", skip: 1, delayMs: 1200 },
      {
        path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents",
        skip: 1,
        delayMs: 1200,
      },
    ],
    description:
      "Returning to unchanged pages and Agent tabs preserves loaded controls, expanded panels, and edits. Access and reads are rechecked before a retained page is shown. Refresh explicitly reloads. Simulated API; no backend persistence proof.",
    steps: [
      "Wait for Agents, enter a search, open Create Agent, then return using the Agents breadcrumb. Create Agent stays shown, inactive, while access and reads are rechecked; then the loaded list and search return unchanged. Refocusing the window rechecks the same way, without a loading state.",
      "Use Tab to focus Namespaces, then Enter. After loading, its heading has focus and the next Tab reaches Refresh. Back and Forward focus the destination heading while retaining loaded content.",
      "Open an Agent and expand Native configuration. Visit Credentials and Workspace files, then return to Configuration: the disclosure stays expanded. Return to Agents and use Back: native admin access and the selected tab stay loaded through access checks. Refresh explicitly rereads the page.",
      "Switch Namespace to confirm the previous scope's rows disappear. Reset the story to clear retained state.",
    ],
  } satisfies LocalScenario,
  navigationAgentHistory: {
    group: "Pages/Navigation",
    name: "Return to an interrupted Agent link",
    ...unscopedHistoricalAgentLink,
    navigationAgentHistory: true,
    rules: [defaultNamespaceAgentMiss],
    description:
      "A shared Agent link has no Namespace. Leave while the Console looks in another Namespace, then use Back to reopen the linked version and Deployment tab. API responses are simulated.",
    steps: [
      "Wait for Looking for this Agent in your other Namespaces. Before the lookup finishes, choose ← Agents.",
      "Wait for the delayed read to finish. The Agents list stays open.",
      "Use browser Back. Research assistant opens in Z history holder with version 6 and Deployment selected. Check the v6 deployment record.",
      "Use Forward. The same Agents list returns. Reset story to repeat.",
    ],
  } satisfies LocalScenario,
  navigationAgentLookupMismatch: {
    ...unscopedHistoricalAgentLink,
    group: "Pages/Navigation",
    name: "Recover from a mismatched Agent lookup",
    navigationAgentLookupMismatch: true,
    rules: [
      defaultNamespaceAgentMiss,
      {
        method: "GET",
        path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents/agt_00000000-0000-4000-8000-000000000001",
        status: 503,
        code: "DEPENDENCY_UNAVAILABLE",
        once: true,
      },
    ],
    description:
      "A shared Agent link has no Namespace. In this simulation, the holder’s first read fails and a sibling Namespace returns the holder’s Agent.",
    steps: [
      "Open the preview in its own tab. Check Agent not in this Namespace, with A history default selected and no namespace parameter in the URL.",
      "Choose Switch Namespace. Focus moves to the Namespace selector. Leave A history default selected.",
      "Choose Refresh in the Console. Research assistant opens in Z history holder, with version 6 and Deployment selected. Check the v6 deployment record.",
    ],
  } satisfies LocalScenario,
  navigationSlowRecheck: {
    group: "Pages/Navigation",
    name: "Slow rechecks",
    rules: [{ path: "/api/auth/session", skip: 1, delayMs: 2500 }],
    description:
      "Every session check after the first load takes 2.5 s. Returns and refocus keep the shown page and say Still checking after 1 s; Refresh shows loading after 250 ms. Simulated API; no backend proof.",
    steps: [
      "Wait for Agents, then select Refresh. The list stays shown, inactive, for 250 ms, then Loading replaces it. When the list returns, focus is on Refresh.",
      "Open Namespaces and wait for it, then use browser Back. The Namespaces page stays shown, inactive; after 300 ms it dims with a progress cursor, without moving, and after 1 s Still checking… appears beside Refresh until the unchanged Agents list returns.",
      "Focus an Agent link, switch windows, then return. The list stays visible and inactive, says Still checking… after 1 s, then returns focus to the link. If you focus Namespaces while waiting, focus stays there.",
      "Focus Refresh, the Namespace selector or a sidebar link, switch windows, then return. When the list returns, focus is back on that control.",
      "Open the Agent. In the sidebar, focus Agents and press Enter. Focus waits on the page heading while the list loads, then returns to the Agent link; it does not drop to the page body.",
    ],
  } satisfies LocalScenario,
  navigationAgentReturn: {
    group: "Pages/Navigation",
    name: "Return to Agent panels",
    path: revision,
    deployed: true,
    nativeAdmin: "unsupported",
    description:
      "Agent panels retain loaded controls on tab and page returns. This preview uses simulated API data.",
    steps: [
      "Wait for Native admin UI, then open Credentials and return to Configuration. The native access result remains visible.",
      "Expand View admitted native configuration, visit Workspace files, then return. The disclosure stays expanded.",
      "Return to Agents and use browser Back. Native admin access and expanded panels remain loaded after admission succeeds.",
      "Click Refresh access to explicitly check the native endpoint again. Page Refresh reloads all panels.",
    ],
  } satisfies LocalScenario,
  navigationDenied: {
    group: "Pages/Navigation",
    name: "Return access denied",
    rules: [
      {
        path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents",
        skip: 1,
        delayMs: 1200,
        status: 403,
      },
    ],
    description:
      "A previously readable collection becomes denied on its next read. Retained content must clear when the denial arrives.",
    steps: [
      "Wait for the populated Agents list, open Create Agent, and return to Agents.",
      "Observe the retained list while the response is pending, then the access-denied state. Retry must not restore the old rows.",
    ],
  } satisfies LocalScenario,
  navigationBackendDenied: {
    group: "Pages/Navigation",
    name: "Return Backend access denied",
    path: "/console/backends?namespace=ns_00000000-0000-4000-8000-000000000001",
    rules: [
      { path: "/backends", skip: 2, delayMs: 1200, status: 403 },
      { path: "/api/auth/session", skip: 3, delayMs: 1200 },
    ],
    description:
      "An Installation-wide Backend denial invalidates previews under every Namespace selection.",
    steps: [
      "Wait for Backends, select Research, and wait for the Backend row again.",
      "Select Refresh and wait for Access denied, then use browser Back to return to Engineering.",
      "Confirm the previous Backend row stays absent while the session check runs and the denied state returns.",
    ],
  } satisfies LocalScenario,
  navigationExpired: {
    group: "Pages/Navigation",
    name: "Return session expired",
    rules: [{ path: "/api/auth/session", skip: 1, delayMs: 1200, status: 401, once: true }],
    description:
      "Session expiry clears private content and retains only the validated destination. The fixture supplies a delayed unauthorized response.",
    steps: [
      "Wait for Agents, then select Refresh or navigate to Namespaces.",
      "When the session check fails, confirm the sign-in form replaces all private content.",
      "Sign in again and confirm the requested collection returns without replaying a write.",
    ],
  } satisfies LocalScenario,
  navigationOffline: {
    group: "Pages/Navigation",
    name: "Refresh while offline",
    rules: [{ path: "/api/auth/session", skip: 1, networkError: true }],
    actions: [click("Refresh")],
    description:
      "Refresh rereads the session, and the read never reaches the API. The signed-in shell stays, the page says it could not reach OpenClaw Enterprise, and focus is on Retry. The fixture fails every later session read as the browser does offline.",
    steps: [
      "Confirm the account and navigation stay, and no Agent or Namespace name shows.",
      "Choose Retry: the same message returns and focus is on Retry again.",
      "Repeat at phone width.",
    ],
  } satisfies LocalScenario,
  observabilityLink: {
    group: "Components/Navigation",
    name: "Admin Observability link",
    observabilityUrl: "https://observability.example.test/d/occ-observability",
    description:
      "Installation administrators see Observability with an external-link icon; it opens in a new tab.",
  } satisfies LocalScenario,
  observabilityDenied: {
    group: "Components/Navigation",
    name: "Observability access denied",
    observabilityDenied: true,
    description: "Namespace-only access keeps Observability out of navigation.",
  } satisfies LocalScenario,
  agentsEmpty: {
    group: "Pages/Agents",
    name: "Empty",
    emptyAgents: true,
    description: "A ready Namespace with no Agents offers creation.",
  } satisfies LocalScenario,
  agentsEmptyMember: {
    group: "Pages/Agents",
    name: "Empty for a member",
    emptyAgents: true,
    readOnlyPermissionSummary: true,
    description: "A member without Agent create sees the empty list without a Create Agent button.",
  } satisfies LocalScenario,
  agentsCreateBlockedByRestriction: {
    group: "Pages/Agents",
    name: "Create blocked by a Restriction",
    agentCreateRestricted: true,
    description:
      "A simulated Restriction denies Agent create for an Installation administrator. The list hides Create Agent.",
    gap: "The permission answer is advisory. The controller still authorizes each create.",
  } satisfies LocalScenario,
  agentsUnreadableConfiguration: {
    group: "Pages/Agents",
    name: "Unreadable saved configuration",
    deployed: true,
    unreadableAgentConfiguration: "plugins",
    description:
      "One Agent has unreadable saved plugin selections. Both Agents remain in the list, and the affected row shows a warning. This is simulated API data, not database recovery proof.",
    steps: [
      "Open Research assistant and select Open draft. Its saved settings show a repair banner without editing or deployment controls.",
      "Select v1 to inspect the readable admitted snapshot. Return to Agents and open Documentation assistant to check that its draft remains editable.",
    ],
  } satisfies LocalScenario,
  agentsRowStopConfirm: {
    group: "Pages/Agents",
    name: "Stop from the list",
    deployed: true,
    actions: [{ selector: '[aria-label="Stop Research assistant"]', click: true }],
    description:
      "The row's Stop icon opens the same confirmation as Agent detail. Cancel returns focus to the icon without a write; Stop Agent requests the stopped state.",
    steps: [
      "Cancel the dialog and check focus returns to the Stop icon.",
      "Open it again and select Stop Agent. The row shows Stop requested, its Stop icon is disabled but keeps focus with Stop requested as its description, and the list stays open.",
      "In Populated, never-deployed Agents show no Stop icon, as on Agent detail.",
    ],
    gap: "The fixture records the requested state only. Live runtime shutdown is not simulated.",
  } satisfies LocalScenario,
  agentsRowStopped: {
    group: "Pages/Agents",
    name: "Stop requested from the list",
    deployed: true,
    actions: [
      { selector: '[aria-label="Stop Research assistant"]', click: true },
      { selector: ".agent-stop-dialog button.danger", click: true },
    ],
    description:
      "An accepted row Stop shows a status notice, a Stop requested badge, and a disabled Stop icon that keeps focus, described by the badge. Delete stays available.",
  } satisfies LocalScenario,
  agentsRowDeleteConfirm: {
    group: "Pages/Agents",
    name: "Delete from the list",
    deployed: true,
    actions: [{ selector: '[aria-label="Delete Research assistant"]', click: true }],
    description:
      "The confirmation says what deletion removes and what stays in the Namespace. Separate cleanup commands are available on request.",
    steps: [
      "Open View separate cleanup commands. Copying a command leaves the confirmation open.",
      "Select Permanently delete Agent. The row shows Deleting and both icons are disabled.",
      "Select Refresh: the row still shows Deleting, because the list keeps an Agent until its cleanup finishes.",
    ],
    gap: "The fixture does not run cleanup. Open the Agent to follow deletion status.",
  } satisfies LocalScenario,
  agentsRowStopDenied: {
    group: "Pages/Agents",
    name: "Stop refused with permission still granted",
    deployed: true,
    rules: [
      {
        suffix: "/stop",
        method: "POST",
        status: 403,
        code: "FORBIDDEN",
        message: "The exact platform operation was not authorized.",
      },
    ],
    actions: [
      { selector: '[aria-label="Stop Research assistant"]', click: true },
      { selector: ".agent-stop-dialog button.danger", click: true },
    ],
    description:
      "The server refuses Stop. The permission recheck still allows it, so the row keeps Stop available and the alert shows the server's message and request ID.",
    steps: ["Open Stop again to check it is available, then cancel the confirmation."],
  } satisfies LocalScenario,
  agentsRowDeleteDenied: {
    group: "Pages/Agents",
    name: "Delete refused after access changes",
    deployed: true,
    rules: [
      {
        path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents/agt_00000000-0000-4000-8000-000000000001",
        method: "DELETE",
        status: 403,
        code: "FORBIDDEN",
        message: "The exact platform operation was not authorized.",
      },
      {
        suffix: "/agents/agt_00000000-0000-4000-8000-000000000001/permissions",
        method: "GET",
        skip: 1,
        data: { update: true, deploy: true, operate: true, delete: false },
      },
    ],
    description:
      "The server refuses Delete. The permission recheck denies Delete on this Agent, so its Delete icon disappears and the focused Agent name comes into view.",
    steps: [
      "Use a narrow desktop window and scroll the table to Actions.",
      "Confirm Delete for Research assistant. Check the alert and the focused Agent name.",
    ],
  } satisfies LocalScenario,
  agentsRowDeleteRefusedOther: {
    group: "Pages/Agents",
    name: "Delete from the list refused for another reason",
    deployed: true,
    rules: [
      {
        path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents/agt_00000000-0000-4000-8000-000000000001",
        method: "DELETE",
        status: 403,
        code: "FORBIDDEN",
        message:
          "Only the actor that started this deletion can retry it while that actor still holds delete. Retry as that actor, or remove its delete permission first.",
      },
    ],
    actions: [
      { selector: '[aria-label="Delete Research assistant"]', click: true },
      { selector: ".agent-delete-dialog button.danger", click: true },
    ],
    description:
      "The row is stale: another person's deletion of this Agent failed after the list loaded, and the controller refuses this caller's Delete for that reason, not for a missing grant. The alert shows the API's text with the Agent's name. The row's note names no grant; it reads Not deleted: see above, so a narrow screen that scrolled the alert away still says why. Both icons stay in the Tab order, unavailable and described by the refusal, until Refresh; focus stays on Delete.",
  } satisfies LocalScenario,
  agentsRowRefocusDeleting: {
    group: "Pages/Agents",
    name: "Refocus after another person's deletion, with a kept refusal",
    deployed: true,
    deletingOnListReread: true,
    rules: [
      {
        path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents/agt_00000000-0000-4000-8000-000000000001",
        method: "DELETE",
        status: 403,
        code: "FORBIDDEN",
        message:
          "Only the actor that started this deletion can retry it while that actor still holds delete. Retry as that actor, or remove its delete permission first.",
      },
    ],
    actions: [
      { selector: '[aria-label="Delete Research assistant"]', click: true },
      { selector: ".agent-delete-dialog button.danger", click: true },
    ],
    description:
      "This caller's Delete was refused for a reason that is not a grant, and another person's deletion of the Agent started after the list loaded. A window refocus rebuilds the list: the row gains its Deleting badge, keeps the refusal and its note, and focus returns to Delete. The page scrolls only as far as needed to keep the icon and its note in view (finding 2976). Simulated API; no backend proof.",
    steps: [
      "At 390 px, scroll until the note Not deleted: see above sits at the bottom of the window, with Delete Research assistant focused. Switch to another window, then return. The row reads Deleting, and Delete and its note are both in view.",
    ],
  } satisfies LocalScenario,
  agentsRefocusReplacement: {
    group: "Pages/Agents",
    name: "Refocus after a replacement deployment",
    deployed: true,
    deploymentOnListReread: "replacement",
    rules: [
      {
        suffix: "/deployments/rev_00000000-0000-4000-8000-000000000002",
        delayMs: 6000,
        once: true,
      },
    ],
    description:
      "Another person removes the preceding Agent and deploys v2 of Research assistant while you are away. The simulated deployment read takes six seconds on return.",
    steps: [
      ...deploymentRefocusSteps,
      "When v2 · Completed appears, check that the entire focus ring is visible on Research assistant. Press Enter to open the Agent.",
    ],
  } satisfies LocalScenario,
  agentsRefocusSameDeployment: {
    group: "Pages/Agents",
    name: "Refocus on the same deployment",
    deployed: true,
    deploymentOnListReread: "same",
    rules: [
      {
        suffix: "/deployments/rev_00000000-0000-4000-8000-000000000001",
        skip: 1,
        delayMs: 6000,
        once: true,
      },
    ],
    description:
      "Another person removes the preceding Agent while you are away. The simulated read of the same deployment takes six seconds on return.",
    steps: [
      ...deploymentRefocusSteps,
      "When v1 · Completed returns, check that its entire focus ring is visible under Latest deployment. Press Enter to open v1.",
    ],
  } satisfies LocalScenario,
  agentsNamespaceFocusDuringRefresh: {
    group: "Pages/Agents",
    name: "Namespace focus during list refresh",
    rules: [
      {
        path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents",
        skip: 1,
        once: true,
        delayMs: 6500,
      },
    ],
    description:
      "The simulated Agents list refresh waits briefly so you can move keyboard focus to the Namespace selector. When the list returns, focus stays on the selector.",
    steps: [
      "Tab to Research assistant. Switch to another window, then return to start the list refresh.",
      "While the list refreshes, Tab to the Namespace selector. Wait for the list to return and check that the selector still has focus.",
      "Press Tab to continue from the selector, then Shift+Tab to return to it.",
      "Reset the story. Type Research in Search Agents and press Shift+Left Arrow three times to select rch backwards. Switch away and back, then switch away again while the simulated list refresh is pending. Stay away for 6.5 seconds.",
      "Return and wait for the next successful check. Search Agents has focus with rch still selected. Type X and check that the query becomes ReseaX. Repeat at desktop and phone widths.",
      "Reset the story. Type Research in Search Agents, select rch backwards, then switch windows and return. Stay in the foreground while the delayed healthy check is pending.",
      "Tab to the Namespace selector, then click the plain Namespace · Research line below the Agents heading. When the check finishes, type X without clicking or tabbing. Search Agents must not regain focus, and the query must remain Research. Repeat at desktop and phone widths.",
    ],
  } satisfies LocalScenario,
  agentsRowRefocusStopped: {
    group: "Pages/Agents",
    name: "Refocus after another person's stop",
    deployed: true,
    stoppedOnListReread: true,
    description:
      "Another person's stop completes after the list loads, so the Agent has no selected version. A window refocus rechecks the list and rebuilds it; the row has no Stop icon now, so focus on it moves to the same row's name, not to the page (finding 2967). Simulated API; no backend proof.",
    steps: [
      "Press Tab until Stop Research assistant has focus. Switch to another window, then return. The row has no Stop icon, and focus is on the Research assistant link.",
    ],
  } satisfies LocalScenario,
  agentsRowRestricted: {
    group: "Pages/Agents",
    name: "Row actions unavailable for this caller",
    deployed: true,
    readOnlyPermissionSummary: true,
    description:
      "A read-only member can open Agent details. The list hides Create Agent and the Actions column.",
    steps: ["Tab through the toolbar and rows. Check that there are no row action buttons."],
    gap: "The summary is advisory. The controller still authorizes each write.",
  } satisfies LocalScenario,
  agentsRowStopPermissionDuringConfirmation: {
    group: "Pages/Agents",
    name: "Stop from the list, permission arrives while confirmation is open",
    deployed: true,
    readOnlyPermissionSummary: true,
    rules: [
      { suffix: "/agents/agt_00000000-0000-4000-8000-000000000001/permissions", delayMs: 3500 },
    ],
    actions: [{ selector: '[aria-label="Stop Research assistant"]', click: true }],
    description:
      "The story opens Stop from the list before the delayed permission answer says no. The confirmation explains the restriction and focuses Cancel.",
    steps: [
      "Tab to Stop Agent. It takes focus and looks unavailable, described by the restriction; Enter, Space or a click sends nothing (finding 2935).",
    ],
    gap: "The permission answer is simulated; the API still authorizes every request.",
  } satisfies LocalScenario,
  agentsRowStopUnknown: {
    group: "Pages/Agents",
    name: "Stop from the list outcome unknown",
    deployed: true,
    rules: [{ suffix: "/stop", method: "POST", status: 503, once: true }],
    actions: [
      { selector: '[aria-label="Stop Research assistant"]', click: true },
      { selector: ".agent-stop-dialog button.danger", click: true },
    ],
    description:
      "An unconfirmed row Stop disables that row's actions until Refresh rereads the list. The console never resends the request.",
  } satisfies LocalScenario,
  agentsSearch: {
    group: "Pages/Agents",
    name: "No search matches",
    actions: [{ selector: 'input[type="search"]', value: "no-such-agent", focus: true }],
    description: "Clear a search, browse Agent names and open a match with the keyboard.",
    steps: [
      "Press Enter. Stay on No matching Agents. Press Escape to restore the list.",
      "Press Down twice to focus the second name, then Up to focus the first. Escape returns to search.",
      "Type Research and press Enter to open Research assistant. Use browser Back. The query remains and the focused Agent name is visible.",
    ],
  } satisfies LocalScenario,
  agentsSearchRetry: {
    group: "Pages/Agents",
    name: "Resume a search after Retry",
    rules: [
      {
        method: "GET",
        path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents",
        skip: 1,
        once: true,
        status: 503,
      },
    ],
    description: "The first Agents list refresh after returning to the tab fails once.",
    steps: [
      "Open the preview in its own tab and wait for the Agents list. Type Research in Search Agents, then press Shift+Left three times to select rch.",
      "Switch to another browser tab and return. When Request unavailable appears, confirm Retry has focus.",
      "Press Enter. Check that Search Agents has focus, Research assistant is visible, and Research still has its final three letters selected.",
      "Type X without moving focus. Check that the query becomes ReseaX and the list shows No matching Agents.",
    ],
  } satisfies LocalScenario,
  noNamespaces: {
    group: "Pages/Agents",
    name: "No readable Namespaces",
    emptyNamespaces: true,
    description: "Agent pages need an accessible Namespace.",
    steps: [
      "Tab to the Namespace selector. It takes focus and looks unavailable, described by the panel's sentence; arrow keys and a click change nothing (finding 2936).",
    ],
    gap: "Create a Namespace from Namespaces; granting access still requires an administrator.",
  } satisfies LocalScenario,
  namespaceMissing: {
    group: "Pages/Agents",
    name: "Namespace unavailable",
    path: "/console/agents?namespace=ns_missing",
    description: "A stale Namespace link asks the reader to switch scope.",
  } satisfies LocalScenario,
  namespaceMissingNoneReadable: {
    group: "Pages/Agents",
    name: "Namespace unavailable, none readable",
    emptyNamespaces: true,
    path: "/console/agents?namespace=ns_missing",
    description:
      "A stale Namespace link for a reader with no readable Namespace points at the header's Refresh, with no Switch Namespace button.",
  } satisfies LocalScenario,
  namespaceMissingAgentBookmark: {
    group: "Pages/Agents",
    name: "Namespace unavailable, Agent bookmark",
    emptyNamespaces: true,
    path: "/console/agents/agt_bookmarked?namespace=ns_missing",
    description:
      "An Agent bookmark in a Namespace the reader can no longer read shows the Agents header and the panel, without the Agent's ID, copy button or back link.",
    gap: "Simulated UI proof only; this preview does not revoke a grant.",
  } satisfies LocalScenario,
  agentsCreateRestricted: {
    group: "Pages/Agents",
    name: "Stop access without Create or Delete",
    deployed: true,
    readOnlyPermissionSummary: true,
    rules: [
      {
        method: "GET",
        suffix: "/agents/agt_00000000-0000-4000-8000-000000000001/permissions",
        data: { update: false, deploy: false, operate: true, delete: false },
      },
    ],
    description:
      "A Namespace member can stop Research assistant. Documentation assistant has no row actions.",
    steps: [
      "Search for Documentation. The Actions column disappears. Clear the search to restore it.",
      "Open the Stop confirmation for Research assistant, then cancel. Focus returns to Stop.",
    ],
  } satisfies LocalScenario,
  agentsCreateRestrictedEmpty: {
    group: "Pages/Agents",
    name: "Empty, Create Agent unavailable",
    emptyAgents: true,
    readOnlyPermissionSummary: true,
    description:
      "When the caller cannot create Agents and sees no readable Agents, the page explains which Agents appear here.",
  } satisfies LocalScenario,
  agentsNamespaceProvisioning: {
    group: "Pages/Agents",
    name: "Empty, Namespace still provisioning",
    emptyAgents: true,
    namespaceStatus: "provisioning",
    description:
      "A first run's Namespace is still provisioning. The status shows an animated progress icon and Create Agent stays available for drafts.",
    steps: [
      "Open About Namespace provisioning to read about setup and draft limits. Press Escape to close the help and return to its button.",
    ],
  } satisfies LocalScenario,
  agentsNamespaceBecomesReady: {
    group: "Pages/Agents",
    name: "Namespace becomes ready",
    namespaceStatus: "provisioning",
    namespaceRechecks: ["provisioning", "ready"],
    actions: [{ selector: 'input[type="search"]', value: "Research", focus: true }],
    description:
      "The Agents list checks the simulated Namespace every 10 s and updates the status in place. Search text and focus stay as the progress icon changes to a green checkmark.",
    steps: [
      'Keep the caret in Search Agents. After the first check (about 10 s) the status still reads "Namespace provisioning". Within about 20 s it reads "Namespace ready" and the help button disappears.',
      "Confirm Search Agents keeps its text and focus, Research assistant is still listed, and Create Agent is enabled with no description pointing at the note. No further Namespace reads happen.",
    ],
  } satisfies LocalScenario,
  agentsNamespaceReadyOnReturn: {
    group: "Pages/Agents",
    name: "Namespace becomes ready on return",
    emptyAgents: true,
    namespaceStatus: "provisioning",
    namespaceRechecks: ["ready"],
    actions: [{ selector: 'button[aria-label="About Namespace provisioning"]', focus: true }],
    description:
      "The Namespace becomes ready when the Agents page rechecks access on return. Search Agents receives focus when the rebuilt list has no provisioning help.",
    steps: [
      "With focus on About Namespace provisioning, switch away and return before the 10-second poll. The page rebuilds. Search Agents receives focus and the help button disappears.",
    ],
  } satisfies LocalScenario,
  agentsNamespaceMissing: {
    group: "Pages/Agents",
    name: "Namespace leaves the list while provisioning",
    emptyAgents: true,
    namespaceStatus: "provisioning",
    namespaceRechecks: ["missing"],
    // Rechecks start once the page shows its search box, so the first load still lists it.
    actions: [{ selector: 'input[type="search"]', focus: true }],
    description:
      "The Namespace list the Agents page rereads while its Namespace provisions no longer holds it: it was deleted, or the reader lost access. The wait ends, the note asks for another Namespace, as Create Agent's does, and Create Agent is disabled.",
    steps: [
      'Within about 10 s the status changes from "Namespace provisioning" to "This Namespace is missing or your access does not include it. Choose another Namespace."',
      "Confirm Create Agent is disabled and described by that note, no empty-list message appears, and no further Namespace reads happen.",
    ],
  } satisfies LocalScenario,
  agentsNamespaceMissingStopDialog: {
    group: "Pages/Agents",
    name: "Namespace loss with Stop dialog",
    deployed: true,
    namespaceStatus: "provisioning",
    namespaceRechecks: ["missing"],
    actions: [{ selector: '[aria-label="Stop Research assistant"]', click: true }],
    description:
      "The last Namespace response still says provisioning. Its idle recheck removes access while the row confirmation is open.",
    steps: [
      "Wait for the recheck. The dialog, rows and previous feedback disappear. Search Agents receives focus, with no empty-list message.",
    ],
  } satisfies LocalScenario,
  agentsNamespaceMissingLateStop: {
    group: "Pages/Agents",
    name: "Namespace loss before Stop response",
    deployed: true,
    namespaceStatus: "provisioning",
    namespaceRechecks: ["missing"],
    rules: [{ suffix: "/stop", method: "POST", delayMs: 12000 }],
    actions: [
      { selector: '[aria-label="Stop Research assistant"]', click: true },
      { selector: ".agent-stop-dialog .danger", click: true },
    ],
    description: "The Namespace becomes unavailable while a Stop response is pending.",
    steps: [
      "Wait for the result. Only generic acceptance and the unavailable warning remain, with no Agent name, ID or empty-list message.",
    ],
  } satisfies LocalScenario,
  agentsNamespaceMissingDeleteDialog: {
    group: "Pages/Agents",
    name: "Namespace loss with Delete dialog",
    deployed: true,
    namespaceStatus: "provisioning",
    namespaceRechecks: ["missing"],
    actions: [{ selector: '[aria-label="Delete Research assistant"]', click: true }],
    description:
      "The last Namespace response still says provisioning. Its idle recheck removes access while the row confirmation is open.",
    steps: [
      "Wait for the recheck. The dialog, rows and previous feedback disappear. Search Agents receives focus, with no empty-list message.",
    ],
  } satisfies LocalScenario,
  agentsNamespaceMissingPopulated: {
    group: "Pages/Agents",
    name: "Populated Namespace leaves the list",
    namespaceStatus: "provisioning",
    namespaceRechecks: ["missing"],
    actions: [{ selector: 'input[type="search"]', value: "Research", focus: true }],
    description:
      "A provisioning Namespace becomes unreadable while its Agents are displayed. The idle check removes the rows and disables Create Agent without moving search focus.",
    steps: [
      "Wait for the missing-Namespace warning. Research assistant and its actions disappear.",
      "Clear Search Agents. The old rows must not return. Repeat at phone width.",
    ],
  } satisfies LocalScenario,
  agentsDenied: {
    group: "Pages/Agents",
    name: "Access denied",
    rules: [{ path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents", status: 403 }],
    description:
      "Collection authorization denial. Its request ID is behind a Request details disclosure, not in the reason. Retry would repeat the refusal, so the panel offers none; the header's Refresh checks access again.",
  } satisfies LocalScenario,
  agentsError: {
    group: "Pages/Agents",
    name: "Read failure",
    rules: [{ path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents", status: 503 }],
    description: "A failed collection read offers retry rather than presenting an empty result.",
  } satisfies LocalScenario,
  agentsLoading: {
    group: "Pages/Agents",
    name: "Loading",
    rules: [{ path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents", hold: true }],
    description: "The collection read remains pending until the real 15-second client timeout.",
  } satisfies LocalScenario,
  agentsInterruptedResponse: {
    group: "Pages/Agents",
    name: "Interrupted response",
    rules: [
      {
        path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents",
        bodyError: true,
        once: true,
      },
    ],
    description:
      "A collection response body fails after its headers arrive. Retry reloads the list.",
    gap: "This preview simulates a stream failure; the socket tests verify real HTTP interruption.",
    workflow: [
      "Check that Request interrupted appears with Retry instead of an empty Agent collection.",
      "Select Retry. The populated Agent list returns without changing Namespace or saved resources.",
    ],
  } satisfies LocalScenario,
  backends: {
    group: "Pages/Backends",
    name: "Configured",
    path: "/console/backends",
    description:
      "Experimental Installation-wide Backend discovery, separate from model provider selection.",
    gap: "This is a read-only page; configure experimental Backends through Installation configuration.",
  } satisfies LocalScenario,
  backendsEmpty: {
    group: "Pages/Backends",
    name: "Empty",
    path: "/console/backends",
    emptyBackends: true,
    description: "No experimental Backends are configured.",
  } satisfies LocalScenario,
  backendsError: {
    group: "Pages/Backends",
    name: "Discovery unavailable",
    path: "/console/backends",
    rules: [{ path: "/backends", status: 503 }],
    description: "Backend discovery fails and can be retried.",
  } satisfies LocalScenario,
  backendsDenied: {
    group: "Pages/Backends",
    name: "Access denied",
    path: "/console/backends",
    rules: [{ path: "/backends", status: 403 }],
    description:
      "A caller without Installation access is told Backends apply to the whole Installation. The Namespace selector is hidden, since another Namespace would not change the answer.",
  } satisfies LocalScenario,
  ...namespacesScenarios,
  ...connectionTemplateScenarios,
  ...credentialSourceScenarios,
  ...modelProviderScenarios,
  ...settingsScenarios,
  notFound: {
    group: "Pages/Navigation",
    name: "Page not found",
    path: "/console/missing",
    description: "An unknown console route offers a return to Agents.",
  } satisfies LocalScenario,
  ...createAgentFormScenarios,
  ...pluginsScenarios,
  ...createAgentProvisioningScenarios,
  ...agentDetailScenarios.savedLogin,
  ...credentialsOAuthScenarios({ draft }),
  ...createAgentOutcomeScenarios,
  ...agentDetailScenarios.configuration,
  slackMcpTools: {
    ...slackMcpTools,
    steps: [
      "Open Slack, select Slack search connection (simulated), and choose Load tools for Slack.",
      "After the refusal, verify the request ID and Recheck access. Activate Recheck access with the keyboard. Verify it disappears and Load plugins receives focus.",
      "Choose Load plugins, reopen Slack, and choose Load tools for Slack. Check that slack_search_public appears.",
      "Choose Done and expand Plugin selections JSON to confirm the selected account remains in the draft.",
    ],
  } satisfies LocalScenario,
  slackMcpAccountRecovery: {
    ...slackMcpTools,
    name: "Recover a Slack account after access is restored",
    description: "Recover a managed Slack account that is temporarily ineligible for discovery.",
    rules: [
      ...slackMcpTools.rules,
      {
        suffix: "/plugins/capabilities",
        method: "GET",
        skip: 1,
        once: true,
        data: {
          ...slackMcpTools.pluginCapabilities,
          discoveryCredential: "none",
          catalog: "combined",
          credentialSlots: slackMcpTools.pluginCapabilities.credentialSlots.map((slot) => ({
            ...slot,
            sources: [],
          })),
        },
      },
    ],
    steps: [
      "Open Slack, select Slack search connection (simulated), and choose Load tools for Slack.",
      "After the permission error, choose Recheck access, then Load plugins. Reopen Slack and check that no account is eligible.",
      "Activate Recheck accounts with the keyboard. Verify Load plugins receives focus and the catalog is empty.",
      "Choose Load plugins, reopen Slack, and choose Load tools for Slack. Check that slack_search_public appears.",
    ],
  } satisfies LocalScenario,
  pluginsDetailIdentityRefused: {
    ...agentDetailScenarios.configuration.pluginsDraft,
    name: "Plugin details for a different plugin",
    agentPlugins: {},
    pluginDiscovery: pluginDetailIdentityRefusal,
    actions: [
      click("Plugins"),
      click("Configure plugins"),
      { selector: 'button[aria-label="Project tracker"]', click: true },
    ],
    description: "Project tracker and Calendar share a locator that returns Calendar's details.",
    steps: [
      "Check that Project tracker stays selected and each plugin appears once. Read the error, find Retry tools for Project tracker, and check that Add Project tracker is disabled.",
      "Select Calendar. Its details show List events, and Add Calendar is available.",
    ],
    gap: "Catalog responses and the saved Agent are simulated.",
  } satisfies LocalScenario,
  pluginsCatalogConflict: {
    ...agentDetailScenarios.configuration.pluginsDraft,
    name: "Plugin catalog changed while loading",
    agentPlugins: {},
    actions: pluginDiscoveryConflict.actions,
    rules: [pluginDiscoveryConflict.catalogRule],
    description: "Reload the available plugins after the saved Agent's catalog read is refused.",
    steps: [
      "Wait for List events and enabled Add Calendar. Choose Load plugins to simulate the catalog conflict.",
      "Check that the message points to Load plugins and shows a request ID. Calendar is no longer listed, so its old Add action cannot be reopened.",
      "Choose Load plugins again, then open Calendar. Wait for List events and enabled Add Calendar.",
      "Choose Done. Check that Plugin selections JSON contains only the unsaved Project tracker selection and that Save plugin selections is still available.",
    ],
    gap: "The saved Agent and catalog responses are simulated.",
  } satisfies LocalScenario,
  pluginsDetailsConflict: {
    ...agentDetailScenarios.configuration.pluginsDraft,
    name: "Plugin details changed while loading",
    agentPlugins: {},
    actions: pluginDiscoveryConflict.actions,
    rules: [pluginDiscoveryConflict.detailsRule],
    description: "Retry tool discovery for Calendar after the first details read is refused.",
    steps: [
      "Check that Calendar stays selected and Add Calendar is disabled. The message points to Retry tools and shows a request ID.",
      "Choose Retry tools for Calendar. List events appears, the error clears, and Add Calendar becomes available.",
      "Choose Done. Check that Plugin selections JSON contains only the unsaved Project tracker selection and that Save plugin selections is still available.",
    ],
    gap: "The saved Agent and tool details are simulated.",
  } satisfies LocalScenario,
  pluginsAgentDeleting: {
    ...agentDetailScenarios.configuration.pluginsDraft,
    name: "Plugin discovery during Agent deletion",
    agentPlugins: {},
    actions: pluginDiscoveryConflict.actions,
    rules: [pluginDiscoveryAgentDeleting],
    description: "A catalog refresh finds that the saved Agent is being deleted.",
    steps: [
      "Wait for List events and enabled Add Calendar. Choose Load plugins to simulate the deletion refusal.",
      "Check that Calendar and its tools disappear. In Available and Configured, read the deletion message and request ID. Load plugins is disabled, and Recheck access is absent.",
      "Choose Done. Check that Plugin selections JSON still contains the unsaved Project tracker selection.",
    ],
    gap: "The saved Agent and deletion response are simulated.",
  } satisfies LocalScenario,
  ...pluginApproverScenarios(draft),
  ...pluginImportScenarios(draft),
  ...agentDetailScenarios.versions,
  agentsLongName: {
    group: "Pages/Agents",
    name: "Long unbroken name",
    deployed: true,
    agentName: "ResearchAssistantForTheQuarterlyReleaseReviewAndSignOff".repeat(4).slice(0, 200),
    description:
      "One Agent has the longest allowed name, 200 characters with no space. The name wraps within the width of its ID, so the other columns keep their places.",
    steps: [
      "At a desktop width the table does not scroll sideways, and every column shows beside the long name.",
      "Tab to the long name and press Enter: the Agent opens.",
    ],
  } satisfies LocalScenario,
  agentsLongNameDigits: {
    group: "Pages/Agents",
    name: "Long name of digit groups",
    deployed: true,
    agentName: Array.from({ length: 40 }, (_, index) => String(1000 + index))
      .join("-")
      .slice(0, 200),
    description:
      "A 200-character name of digit groups joined by hyphens. A browser breaks a line after each hyphen, so the name wraps at its hyphens like any hyphenated name.",
    steps: [
      "At a desktop width the table does not scroll sideways, and every column shows beside the long name.",
    ],
  } satisfies LocalScenario,
  agentsLongNamePunctuation: {
    group: "Pages/Agents",
    name: "Long name with punctuation after hyphens",
    deployed: true,
    agentName: Array.from({ length: 50 }, () => "abc")
      .join("-.5")
      .slice(0, 200),
    description:
      "A 200-character name of letter groups joined by a hyphen, a full stop and a digit. A browser does not break a line at a hyphen before closing punctuation, so the console treats the name as unbroken and it wraps within the width of its ID.",
    steps: [
      "At a desktop width the table does not scroll sideways, and every column shows beside the long name.",
    ],
  } satisfies LocalScenario,
  agentsLongNameDashes: {
    group: "Pages/Agents",
    name: "Long name of em dashes",
    deployed: true,
    agentName: "\u2014".repeat(200),
    description:
      "A name of 200 em dashes. A browser does not break a line between two em dashes, so the name wraps within the width of its ID.",
    steps: [
      "At a desktop width the table does not scroll sideways, and every column shows beside the long name.",
    ],
  } satisfies LocalScenario,
  agentsLongNameJoiners: {
    group: "Pages/Agents",
    name: "Long name of word-joiner runs",
    deployed: true,
    agentName: `Joiners ${`${"\u2060".repeat(20)} `.repeat(9)}`.trimEnd(),
    actions: [{ selector: 'input[type="search"]', value: "Joiners" }],
    description:
      "A 196-character name of word-joiner (U+2060) runs of 20, each just short of the long-name threshold, found by a search. Checking such a name took seconds and froze the list on load and on each search keystroke (finding 1999); the check is now linear, so search answers at once and the name wraps as before.",
    steps: [
      "Clear Search Agents, then type Joiners one letter at a time. Each letter filters the list at once, and the Agent stays listed.",
    ],
  } satisfies LocalScenario,
  agentsLongNameMixed: {
    group: "Pages/Agents",
    name: "Long name held by emoji, quotes and digits",
    deployed: true,
    agentName: "\u043e\u0442\u0447\u0451\u0442-2026-\u00abbuild\u00bb\u26a1deploy\u26a1"
      .repeat(10)
      .slice(0, 200),
    description:
      "A 200-character name of Cyrillic words, digits after hyphens, quoted words and lightning emoji. A browser breaks a line at none of these, so the name has no break at all; the console now treats it as unbroken and it wraps within the width of its ID, where before it widened the table (findings 2000 and 2001).",
    steps: [
      "At a desktop width the table does not scroll sideways, and every column shows beside the long name.",
    ],
  } satisfies LocalScenario,
  agentsLongNamePhone: {
    group: "Pages/Agents",
    name: "Long unbroken name (phone)",
    deployed: true,
    mobile: true,
    agentName: "ResearchAssistantForTheQuarterlyReleaseReviewAndSignOff".repeat(4).slice(0, 200),
    description:
      "The same 200-character name at 390 px wraps inside its stacked row, and the page does not scroll sideways.",
  } satisfies LocalScenario,
  agentsIdLigaturesPhone: {
    group: "Pages/Agents",
    name: "Agent ID with ff (phone)",
    deployed: true,
    mobile: true,
    agentId: "agt_ffffffff-ffff-4fff-bfff-ffffffffffff",
    description:
      'Each character of an ID is its own glyph: "ff" never draws as a ligature, so this ID is as wide as one with no "f". To compare, view it where the monospace font has ligatures (Nimbus Mono PS, a common Linux default): before finding 2114 each "ff" there drew as one glyph, and this ID was a third shorter.',
  } satisfies LocalScenario,
  agentsDeploymentFailed: {
    group: "Pages/Agents",
    name: "Latest deployment failed",
    deployed: true,
    candidateDeploymentStatus: "failed",
    bootstrapFailure: true,
    path: "/console/agents?namespace=ns_00000000-0000-4000-8000-000000000001",
    description:
      "The list shows the newest visible failure beside the current version, without asserting serving health. The failure keeps to one line, so the row keeps its height when the read lands; its title and the Agent page give the whole text.",
    steps: [
      'Current version reads "v6", not an ID, and the latest deployment reads "v7 · Failed": the words the Agent page uses.',
      "Compare the current version with the failed deployment. The failure reason uses the error color. Hover it to read the full message.",
      "Tab between the Agent and version links. Check the highlight follows the row and the focused link has its own outline.",
      "Open the failed v7 deployment link and inspect retained credential preparation evidence.",
    ],
  } satisfies LocalScenario,
  ...agentDetailScenarios.bootstrap,
  agentsDeploymentDenied: {
    group: "Pages/Agents",
    name: "Latest deployment access denied",
    path: "/console/agents?namespace=ns_00000000-0000-4000-8000-000000000001",
    deployed: true,
    latestDeploymentReadStatus: 403,
    description:
      "Agent identity and current pointer remain visible while deployment access is denied.",
    steps: [
      "Current version cannot be named by number without the versions read, so it shows the selected version's short ID as a link, in code type.",
    ],
  } satisfies LocalScenario,
  agentsDeploymentLoading: {
    group: "Pages/Agents",
    name: "Latest deployment loading",
    path: "/console/agents?namespace=ns_00000000-0000-4000-8000-000000000001",
    deployed: true,
    latestDeploymentReadDelay: 6000,
    description:
      "Deployment reads show loading beside the current pointer, then show the visible result.",
    steps: [
      'Current version reads "Reading version…" and Latest deployment "Reading deployment…" until the versions read lands; then they read "v1" and "v1 · Completed".',
    ],
  } satisfies LocalScenario,
  agentsCurrentVersionOlder: {
    group: "Pages/Agents",
    name: "Current version older than the first page",
    path: "/console/agents?namespace=ns_00000000-0000-4000-8000-000000000001",
    deployed: true,
    candidateDeploymentStatus: "failed",
    revisionPageSize: 1,
    rules: [
      {
        suffix: "/revisions/rev_00000000-0000-4000-8000-000000000006",
        delayMs: 4000,
        once: true,
      },
    ],
    description:
      "The newest page of versions lists only v7, so the current v6 is read on its own while the latest deployment fills from that page.",
    steps: [
      'Latest deployment reads "v7 · Failed" while Current version still reads "Reading version…". About 4 s later it reads "v6".',
    ],
    gap: "The fixture lists one version per page so the current version falls off the first page; the API default is 50.",
  } satisfies LocalScenario,
  agentsCurrentVersionDenied: {
    group: "Pages/Agents",
    name: "Current version unreadable",
    path: "/console/agents?namespace=ns_00000000-0000-4000-8000-000000000001",
    deployed: true,
    candidateDeploymentStatus: "failed",
    revisionPageSize: 1,
    rules: [
      {
        suffix: "/revisions/rev_00000000-0000-4000-8000-000000000006",
        status: 403,
        code: "FORBIDDEN",
      },
    ],
    description:
      "The current v6 is off the first page and its own read is refused, so Current version says the reader cannot read it. The console remembers the refusal for the session, as the Agent page does, and does not ask again.",
    steps: [
      'Current version reads "A version you cannot read" in muted text, with no link and no ID, and Latest deployment reads "v7 · Failed". Beside a failed deployment, the current version may be older or newer.',
    ],
  } satisfies LocalScenario,
  agentsCurrentVersionHidden: {
    group: "Pages/Agents",
    name: "Current version newer and unreadable",
    path: "/console/agents?namespace=ns_00000000-0000-4000-8000-000000000001",
    deployed: true,
    candidateDeploymentStatus: "succeeded",
    // A newer v8 the viewer cannot read is current; the list shows v6 and v7 only.
    candidateSuperseded: true,
    rules: [
      {
        suffix: "/revisions/rev_00000000-0000-4000-8000-000000000008",
        status: 403,
        code: "FORBIDDEN",
      },
    ],
    description:
      "Every version the reader can read is on the first page, and the current one is not among them, so the list says so without reading it. v7's deployment succeeded, so the current version is newer.",
    steps: [
      'Current version reads "A newer version you cannot read", with no link and no ID, and Latest deployment reads "v7 · Completed".',
      "The request log shows no read of the current version.",
    ],
  } satisfies LocalScenario,
  agentsReturnWhileDeploymentsLoad: {
    group: "Pages/Agents",
    name: "Return while deployments load",
    deployed: true,
    rules: [
      {
        suffix: "/deployments/rev_00000000-0000-4000-8000-000000000001",
        skip: 1,
        delayMs: 2500,
        status: 403,
        code: "FORBIDDEN",
      },
    ],
    description:
      "Back reveals the rechecked Agents list before a slow deployment read finishes. The previous result does not stand in for the pending one.",
    steps: [
      "Wait for the Research assistant’s deployment, open Documentation assistant, then use browser Back.",
      "The list is usable immediately. Latest deployment starts blank; after 250 ms it says “Reading deployment…”, never linking to the old result. When access is denied, the Agent stays visible.",
      "After Back, focus the Research assistant link while its deployment still reads, switch windows, then return. The same list returns with focus on the link.",
    ],
  } satisfies LocalScenario,
  agentsDeploymentError: {
    group: "Pages/Agents",
    name: "Latest deployment unavailable",
    path: "/console/agents?namespace=ns_00000000-0000-4000-8000-000000000001",
    deployed: true,
    latestDeploymentReadStatus: 503,
    description:
      "An interrupted deployment read leaves the Agent and current pointer visible without guessing an outcome.",
  } satisfies LocalScenario,
  ...agentDetailScenarios.runtime,
  buildRevision: {
    group: "Components/Navigation",
    name: "OCC build revision",
    path: "/console/agents",
    debugEnabled: true,
    buildRevision: "abcdef1234567890abcdef1234567890abcdef12",
    description:
      "Approved OpenClaw mech mascot beside the OpenClaw Enterprise wordmark and an eight-character OCC commit. Check the mascot at desktop and mobile widths, then hover the version for the full hash. This revision is simulated.",
  } satisfies LocalScenario,
  developmentBuild: {
    group: "Components/Navigation",
    name: "OCC development build",
    path: "/console/agents",
    debugEnabled: true,
    description:
      "Approved OpenClaw mech mascot beside the OpenClaw Enterprise wordmark with an adjacent dev label when OCC build metadata is unavailable. No checkout or gateway revision is inferred.",
  } satisfies LocalScenario,
  menu: {
    group: "Components/Navigation",
    name: "Account menu",
    actions: account,
    description:
      "The account row in the dark navigation opens a light menu with Settings and Sign out. Use the arrow keys to check focus inside the menu, then Escape to return to the account.",
  } satisfies LocalScenario,
  menuMobile: {
    group: "Components/Navigation",
    name: "Mobile account menu",
    mobile: true,
    actions: [
      { selector: '.content [aria-busy="false"]' },
      { selector: ".topbar-avatar", click: true },
    ],
    description:
      "390px top bar: navigation toggle, wordmark and the account avatar, which opens Settings and Sign out without the drawer.",
    steps: [
      "Press Escape; focus returns to the avatar. Open navigation, then check the menu closed.",
    ],
  } satisfies LocalScenario,
  namespaceMenu: {
    group: "Components/Navigation",
    name: "Namespace switcher",
    description:
      "The header's compact Namespace control (its label is the muted prefix inside the box) shows the current Namespace and readable alternatives.",
    steps: [
      "Choose Research in the Namespace selector; the URL changes and its empty Agents collection appears.",
      "Choose Engineering to return to its Agents, then use browser Back to restore Research.",
      "Open Namespaces; the Installation-wide list has no Namespace selector. Return to Agents to switch scope.",
    ],
  } satisfies LocalScenario,
  namespaceSelectorMobile: {
    group: "Components/Navigation",
    name: "Mobile Namespace selector",
    mobile: true,
    namespaceName: "Engineering platform operations and infrastructure",
    description:
      "Choose a Namespace directly from the header at 390px, without opening navigation.",
    steps: [
      "Check that the compact control stays 32px tall and the long Namespace name truncates before the inset chevron.",
      "Choose Research, then return to the long Namespace and check the selection.",
    ],
  } satisfies LocalScenario,
  mobile: {
    group: "Components/Navigation",
    name: "Mobile drawer",
    buildRevision: "abcdef1234567890abcdef1234567890abcdef12",
    mobile: true,
    actions: [
      { selector: '.content [aria-busy="false"]' },
      { selector: ".mobile-toggle", click: true },
    ],
    description:
      "390px viewport with the simulated OCC revision beside the wordmark in the open drawer. Escape or the overlay closes it; widening to desktop releases the page.",
    steps: [
      "With the drawer open, widen past 760px. Search Agents without pressing Escape; content is active and navigation is no longer trapped.",
      "Return to 390px. The drawer starts closed; reopen it and press Escape to return focus to Open navigation.",
    ],
  } satisfies LocalScenario,
  navigationDrawerScroll: {
    group: "Components/Navigation",
    name: "Compact drawer scroll position",
    path: "/console/agents?namespace=ns_00000000-0000-4000-8000-000000000001",
    mobile: true,
    debugEnabled: true,
    description:
      "The compact drawer keeps the document in place while its own contents scroll. API responses are simulated.",
    steps: [
      "At 390×480, open navigation and press Page Down on the focused link. Wheel over the overlay: the Agents page behind it stays in place.",
      "Find Model providers in the drawer. Scroll inside Debug to see the Agent names. Check that the page behind the drawer stays in place.",
      "Choose Namespaces, then use Back. The Agents heading and search return in view.",
      "Open navigation and press Escape. Scroll Agents normally. Reopen navigation, widen past 760px, and check that desktop scrolling is available.",
    ],
  } satisfies LocalScenario,
  ...channelsScenarios({
    click,
    draft,
    revision,
    reservedConfigurationWrite,
  }),
  ...credentialsScenarios({ draft, reservedConfigurationWrite }),
  ...agentDetailScenarios.saveAccess,
  limitedAgentOperator: {
    group: "Pages/Agent detail",
    name: "Operator without configuration or version access",
    path: `${revision}&tab=policy`,
    deployed: true,
    hideAgentRevisions: true,
    nativeAdmin: "available",
    nativeAdminMode: "chat",
    observabilityDenied: true,
    workspaceFiles: { "AGENTS.md": "# Research assistant\nKeep a short record of source links." },
    rules: [{ path: "/installation", status: 403, code: "FORBIDDEN" }],
    agentPermissionSummary: {
      update: false,
      deploy: false,
      operate: true,
      delete: false,
      administer: false,
      configurationRead: false,
      configurationUpdate: false,
      configurationSecretsOperate: false,
      configurationSecretsOperateDeniedBindings: [],
      agentSourcesOperate: false,
      deployGrantsSources: true,
      sandboxPolicyRead: false,
      readLogs: false,
    },
    description:
      "An operator can open chat and use the live workspace. The requested Policy denials tab is omitted, and Workspace files opens.",
    steps: [
      "Check for the Operator access badge and the Open chat link.",
      "Open IDENTITY.md and return to AGENTS.md. The live workspace stays available with no draft or version controls.",
      "Open chat and confirm the simulated native page opens in a new tab.",
    ],
    gap: "Simulated permissions, workspace files, and chat route.",
  } satisfies LocalScenario,
  agentRuntimeStatusOnly: {
    group: "Pages/Agent detail",
    name: "Runtime status without log access",
    path: `${revision}&tab=logs`,
    deployed: true,
    observabilityDenied: true,
    rules: [{ path: "/installation", status: 403, code: "FORBIDDEN" }],
    agentPermissionSummary: {
      update: false,
      deploy: false,
      operate: true,
      delete: false,
      administer: false,
      configurationRead: true,
      configurationUpdate: false,
      configurationSecretsOperate: false,
      configurationSecretsOperateDeniedBindings: [],
      agentSourcesOperate: false,
      deployGrantsSources: true,
      sandboxPolicyRead: false,
      readLogs: false,
    },
    description: "An operator can see Pod status. The Runtime tab omits the log viewer.",
    steps: [
      "Check that Runtime is selected and the Pod status is visible.",
      "Switch to Configuration and back to Runtime. Check that no log action appears.",
    ],
    gap: "Simulated Pod status and permissions.",
  } satisfies LocalScenario,
  nativeOperatorChat: {
    group: "Components/Native admin",
    name: "Operator chat",
    path: revision,
    deployed: true,
    nativeAdmin: "available",
    nativeAdminMode: "chat",
    observabilityDenied: true,
    rules: [
      { path: "/installation", status: 403, code: "FORBIDDEN" },
      { suffix: "/native-admin", skip: 1, delayMs: 1500 },
    ],
    agentPermissionSummary: {
      update: false,
      deploy: false,
      operate: true,
      delete: false,
      administer: false,
      configurationRead: true,
      configurationUpdate: false,
      configurationSecretsOperate: false,
      configurationSecretsOperateDeniedBindings: [],
      agentSourcesOperate: false,
      deployGrantsSources: true,
      sandboxPolicyRead: false,
      readLogs: false,
    },
    description:
      "An operator opens chat through the Agent’s restricted browser route. The card explains the shared conversations without promising administrative access. API responses are simulated.",
    steps: [
      "Open chat and confirm the simulated native page opens in another tab.",
      "Return to the Agent and check its Operator access badge. Use page Refresh to check access again.",
    ],
  } satisfies LocalScenario,
  nativeAdmin: {
    group: "Components/Native admin",
    name: "Available",
    path: revision,
    deployed: true,
    nativeAdmin: "available",
    description:
      "Open Agent UI appears in the header after access is verified. Its target, scope, and Gateway managed-mode warning remain visible. The link opens a simulated fixture.",
    steps: [
      "Check the selected version, completed deployment, and unverified live serving at desktop and phone widths.",
      "Open Deployment and expand Deployment details, then use Open Agent UI directly. Compare Denied and hidden: there is no launch or access warning there.",
    ],
  } satisfies LocalScenario,
  nativeHostOnlyUnavailable: {
    group: "Components/Native admin",
    name: "Host-only launch unavailable",
    path: revision,
    deployed: true,
    nativeAdmin: "available",
    nativeAdminSessionMode: "host-only-exchange",
    description:
      "A simulated launch failure closes the pending Agent window and lets the operator try again.",
    gap: "This fixture does not perform the browser exchange or prove backend authorization. The PostgreSQL browser integration owns that proof.",
    steps: [
      "Use Open Agent UI in the header. Confirm the pending window closes and the panel reports the launch error.",
      "Block popups for the Console and open again. Confirm the panel asks to allow popups, without sending a launch request.",
      "Refresh access and confirm the Agent remains available; a failed launch does not alter the Agent or its Configuration.",
    ],
  } satisfies LocalScenario,
  nativeStopped: {
    group: "Components/Native admin",
    name: "Stopped",
    path: draft,
    nativeAdmin: "stopped",
    description:
      "The native-admin panel reports that the Agent must be started. The header's Open Agent UI stays in the Tab order, unavailable, and its description names that reason.",
    steps: [
      "Tab to Open Agent UI in the header. It takes focus, looks unavailable, and pressing Enter opens nothing.",
    ],
    gap: "Deploying a new revision resumes the Agent; Console does not expose live shutdown completion evidence.",
  } satisfies LocalScenario,
  nativeUnsupported: {
    group: "Components/Native admin",
    name: "Unsupported",
    path: revision,
    deployed: true,
    nativeAdmin: "unsupported",
    nativeAdminReason: "compute",
    description: "The selected runtime does not expose a supported native admin endpoint.",
  } satisfies LocalScenario,
  nativeBrowserChatOff: {
    group: "Components/Native admin",
    name: "Browser chat off",
    path: revision,
    deployed: true,
    nativeAdmin: "unsupported",
    nativeAdminReason: "not-enabled",
    description:
      "The Agent was created with Enable browser chat unchecked. The panel says browser chat is off and links an editor to the draft Configuration and the browser chat settings (finding 3168). API responses are simulated.",
    steps: [
      "Read the panel: it names browser chat, not a version or Compute problem, and does not tell you to ask someone else.",
      "Check that the panel says to stop the Agent and wait for shutdown before deploying if the current version uses staged managed credentials or the draft adds a staged managed model credential.",
      "Confirm Open draft opens the draft Configuration and Browser chat settings opens the setup guide in a new tab.",
    ],
    gap: "The fixture does not save or deploy the browser chat settings.",
  } satisfies LocalScenario,
  nativeBrowserChatOffReader: {
    group: "Components/Native admin",
    name: "Browser chat off, read-only caller",
    path: revision,
    deployed: true,
    nativeAdmin: "unsupported",
    nativeAdminReason: "not-enabled",
    agentPermissionSummary: {
      update: false,
      deploy: true,
      operate: true,
      delete: false,
      administer: false,
      configurationRead: true,
      configurationUpdate: false,
      configurationSecretsOperate: false,
      configurationSecretsOperateDeniedBindings: [],
      agentSourcesOperate: false,
      deployGrantsSources: true,
      sandboxPolicyRead: false,
      readLogs: false,
    },
    description:
      "A caller can deploy the draft but cannot edit the Configuration. The panel directs them to an editor and explains when to stop the Agent and wait for shutdown before deployment. No settings link is shown. API responses are simulated.",
  } satisfies LocalScenario,
  nativeDenied: {
    group: "Components/Native admin",
    name: "Denied and hidden",
    path: revision,
    deployed: true,
    nativeAdmin: "denied",
    description: "Denied native-admin access hides the whole panel.",
  } satisfies LocalScenario,
  nativeRefreshing: {
    group: "Components/Native admin",
    name: "Refreshing access",
    path: draft,
    nativeAdmin: "stopped",
    // The first access check answers at once; each Refresh access reads for 1.5 s.
    rules: [{ suffix: "/native-admin", skip: 1, delayMs: 1500 }],
    description: "Refresh access keeps keyboard focus while it rereads native admin access.",
    steps: [
      "Tab to Refresh access and press Enter. While Checking access… shows, focus stays on the button and Enter again sends nothing.",
    ],
  } satisfies LocalScenario,
  nativeAvailableAfterDeploy: {
    group: "Components/Native admin",
    name: "Available once a deployment completes",
    path: `${candidateVersion}&tab=configuration`,
    deployed: true,
    candidateDeploymentStatus: "running",
    candidateActivates: true,
    nativeAdmin: "available",
    // The first access check finds no version serving; the reread after the deployment completes
    // finds the new version available.
    rules: [{ suffix: "/native-admin", once: true, data: { status: "unavailable" } }],
    description:
      "v7 is deploying, so Open Agent UI is unavailable. When the next status poll records success, the page rereads access and the live Open Agent UI link replaces the button in the same place. Keyboard focus moves with it.",
    steps: [
      "Before the status poll lands, Tab to Open Agent UI in the header. It is unavailable and its description says no version is serving.",
      "Wait for the poll. The live Open Agent UI link replaces the button and keeps focus: press Tab once and focus moves to the next header control, not to the start of the page.",
    ],
    gap: "The deployment, its activation and native admin access are simulated.",
  } satisfies LocalScenario,
  nativeAvailableAfterActivation: {
    group: "Components/Native admin",
    name: "Browser route ready after version selection",
    path: `${candidateVersion}&tab=deployment`,
    deployed: true,
    candidateDeploymentStatus: "running",
    candidateSelected: true,
    candidateActivates: true,
    nativeAdmin: "available",
    rules: [{ suffix: "/native-admin", once: true, status: 503, code: "DEPENDENCY_UNAVAILABLE" }],
    description:
      "v7 is already selected while its browser route is unavailable. When deployment completes, the Console checks browser access again for v7.",
    steps: [
      "Check that v7 is selected while deployment is in progress and Open Agent UI is unavailable.",
      "Wait for v7 to show Completed. Open Agent UI appears without a page reload. Select it to open the Agent UI fixture in a new tab.",
    ],
    gap: "The deployment and browser route are simulated.",
  } satisfies LocalScenario,
  nativeAvailableAfterCancel: {
    group: "Components/Native admin",
    name: "Browser access after canceling a draft edit",
    path: `${draft}&tab=repositories`,
    deployed: true,
    candidateDeploymentStatus: "running",
    candidateSelected: true,
    candidateActivates: true,
    nativeAdmin: "available",
    repositoryAccess: {
      defaultProfile: "git-full",
      repositories: [{ repositoryRef: "application" }],
    },
    rules: [
      { suffix: "/native-admin", once: true, status: 503, code: "DEPENDENCY_UNAVAILABLE" },
      // Hold the deployment's Agent read so Cancel can finish its own read first.
      {
        suffix: "/agents/agt_00000000-0000-4000-8000-000000000001",
        skip: 1,
        once: true,
        delayMs: 12000,
      },
    ],
    description:
      "v7 is selected, but the first access check fails. The deployment poll and Cancel read the same Agent.",
    steps: [
      "Change the Agent default to Read-only. When v7 shows Completed, choose Cancel while Open Agent UI is still unavailable.",
      "Check that Cancel clears the edit. Wait for Open Agent UI to become available on the same page, then open the fixture.",
    ],
    gap: "Deployment, draft and browser access responses are simulated.",
  } satisfies LocalScenario,
  ...agentDetailScenarios.layout,
  workspaceLoading: {
    group: "Components/Workspace",
    name: "Loading files",
    path: `${revision}&tab=workspace`,
    deployed: true,
    rules: [
      {
        prefix:
          "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents/agt_00000000-0000-4000-8000-000000000001/workspace/files/",
        delayMs: 3000,
      },
    ],
    description:
      "File selection and role descriptions remain available during reads. Each file shows Loading and disables its editor until the read finishes.",
  } satisfies LocalScenario,
  workspaceRetry: {
    group: "Components/Workspace",
    name: "Retry a failed read",
    path: `${revision}&tab=workspace`,
    deployed: true,
    rules: [
      { delayMs: 0, requestId: "req_52f40667-1b5c-4149-ae67-a5c2bdad905c" },
      { delayMs: 2000, requestId: "req_72f1f1f5-745e-4565-af7c-4cce11c881d1" },
    ].map(({ delayMs, requestId }) => ({
      suffix: "/workspace/files/AGENTS.md",
      method: "GET",
      status: 503,
      code: "DEPENDENCY_UNAVAILABLE",
      once: true,
      delayMs,
      requestId,
    })),
    description:
      "AGENTS.md fails to load. Retry takes two seconds and fails with a different request ID. The next retry succeeds.",
    steps: [
      "Tab to Retry and press Enter. Press Enter again while the read is pending. Retry keeps focus and does not start another read.",
      "While the reply is pending, scroll to the bottom. When the error returns, check that the full request ID is readable and the editor and actions stay in place.",
      "Press Enter once more. The file loads and focus moves to its tab, or to the Workspace file picker on a phone.",
    ],
  } satisfies LocalScenario,
  workspaceNavigation: {
    group: "Components/Workspace",
    name: "Keep unsaved files",
    path: `${revision}&tab=workspace`,
    deployed: true,
    // The first read precedes another writer’s change. Later reads and saves use the live fixture.
    workspaceFiles: { "AGENTS.md": "Updated guidance" },
    rules: [
      {
        suffix: "/workspace/files/AGENTS.md",
        method: "GET",
        once: true,
        data: { name: "AGENTS.md", content: "Previous guidance" },
      },
    ],
    actions: [
      {
        selector: '[id="workspace-AGENTS.md"]',
        matches: "Previous guidance",
        value: "# Unsaved guidance\nKeep these edits while navigating.\n",
      },
    ],
    description: "File edits, including empty text, survive tabs and pages until Save or Reload.",
    steps: [
      "Choose User context and clear its text. Switch between Instructions and User context. Check the role descriptions and Unsaved indicators. On a phone, switch with Workspace file and look for Unsaved beside the filename above the editor.",
      "Switch to Configuration and back to Workspace files; the selected file and unsaved contents remain.",
      "Open Namespaces and return with Back. Instructions still contains the unsaved guidance, and AGENTS.md warns that it changed since editing started.",
      "Type Previous guidance in Instructions. Open Namespaces and return with Back again. Check that the warning stays visible and Save is enabled.",
      "Type Updated guidance to match the current file. The warning clears and Save is disabled. Edit and save AGENTS.md, then reload USER.md.",
    ],
    gap: "Simulated files; no live Agent gateway.",
  } satisfies LocalScenario,
  workspace: {
    group: "Components/Workspace",
    name: "Editable files",
    path: `${revision}&tab=workspace`,
    deployed: true,
    description:
      "Choose Instructions (AGENTS.md), Personality (SOUL.md), Identity (IDENTITY.md), or User context (USER.md). Each file has a role description and its own Save and Reload. Changes apply to the live workspace.",
    steps: [
      "On desktop, wait for all four files to load. Type one character in Instructions and undo it. Unsaved appears and clears without moving the tabs or the editor.",
    ],
  } satisfies LocalScenario,
  workspaceCleanCRLF: {
    group: "Components/Workspace",
    name: "Unchanged Windows line endings",
    path: `${revision}&tab=workspace`,
    deployed: true,
    workspaceFiles: { "USER.md": "# Saved USER.md\r\n# Windows instructions\r\n" },
    description:
      "An untouched CRLF file shows LF and stays clean. Save enables only after an edit.",
    steps: [
      "Reload USER.md without editing; Save stays disabled.",
      "Edit USER.md, then Save and Reload.",
    ],
    gap: "Simulated files; no live Agent gateway.",
  } satisfies LocalScenario,
  workspaceUnavailable: {
    group: "Components/Workspace",
    name: "No deployed revision",
    path: `${draft}&tab=workspace`,
    description:
      "Workspace editing requires a deployed Agent and reachable gateway; the note says to deploy the Agent.",
  } satisfies LocalScenario,
  workspaceDenied: {
    group: "Components/Workspace",
    name: "Access denied",
    path: `${revision}&tab=workspace`,
    deployed: true,
    rules: [
      {
        prefix:
          "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents/agt_00000000-0000-4000-8000-000000000001/workspace/",
        status: 403,
      },
    ],
    description: "Unauthorized reads do not enable blank overwrites.",
  } satisfies LocalScenario,
  workspaceSaveDenied: {
    group: "Components/Workspace",
    name: "Save denied",
    path: `${revision}&tab=workspace`,
    deployed: true,
    rules: [{ suffix: "/AGENTS.md", method: "PUT", status: 403 }],
    actions: [
      {
        selector: '[id="workspace-AGENTS.md"]',
        value: "# Updated guidance\nReview changes before applying them.",
      },
      click("Save AGENTS.md"),
    ],
    description:
      "A refused save names the Agent operate grant it needs and keeps the edit on screen.",
  } satisfies LocalScenario,
  workspaceOperateDenied: {
    group: "Components/Workspace",
    name: "Save needs Agent operate",
    path: `${revision}&tab=workspace`,
    deployed: true,
    agentPermissionSummary: { update: true, deploy: true, operate: false, delete: true },
    description:
      "The Agent permission answer denies operate: the files load read-only, and each Save stays in the Tab order, looks disabled and is described by the note naming Agent operate.",
    steps: [
      "Tab from Reload AGENTS.md to Save AGENTS.md. Save looks unavailable, but its focus ring is as clear as Reload’s. Press Enter. Nothing is sent and the file is unchanged.",
    ],
    gap: "Simulated files and the first permission answer only. Operate answer on return covers a later grant and revocation while this editor stays mounted. The API still refuses the write.",
  } satisfies LocalScenario,
  workspaceOperateRestored: {
    group: "Components/Workspace",
    name: "Operate answer on return",
    path: `${revision}&tab=workspace`,
    deployed: true,
    agentPermissionSummary: { update: true, deploy: true, operate: false, delete: true },
    rules: [
      { suffix: "/runtime", status: 403 },
      {
        suffix: "/agents/agt_00000000-0000-4000-8000-000000000001/permissions",
        // Keep the initial read and first Logs recheck denied.
        skip: 2,
        once: true,
        data: { update: true, deploy: true, operate: true, delete: true },
      },
    ],
    actions: [
      { selector: "#workspace-operate-denied" },
      { selector: '[id="workspace-AGENTS.md"][readonly]' },
      click("Logs"),
      { text: "Runtime status requires Agent operate" },
      click("Workspace files"),
      { selector: "#workspace-operate-denied" },
      click("Logs"),
      { text: "Runtime status requires Agent operate" },
      click("Workspace files"),
      click("Configuration"),
      { selector: "#agent-stop-title" },
      click("Deployment"),
      { selector: ".version-diagnostics .deployment-heading button:not(:disabled)" },
      click("Workspace files"),
      {
        selector: 'textarea[id="workspace-AGENTS.md"]:not([readonly])',
        value: "kept across the revocation",
      },
      click("Logs"),
      { text: "Runtime status requires Agent operate" },
      click("Workspace files"),
      { selector: '[id="workspace-AGENTS.md"][readonly]', matches: "kept across the revocation" },
    ],
    description:
      "Workspace files stay parked while Logs reads a newer Agent operate answer. A grant makes them editable on return, shows the Stop row and enables Run diagnostics. A revocation makes them read-only again, keeps unsaved text, hides Stop and disables Run diagnostics.",
    steps: [
      "Workspace files open read-only, with the note that saving needs Agent operate. Open Configuration to check that the Danger zone has no Stop row.",
      "Logs records the runtime-status refusal. Returning to Workspace files keeps that note.",
      "The next Logs visit reads an operate grant. Returning hides the note, AGENTS.md is editable, Configuration offers Stop, and Deployment offers Run diagnostics.",
      "After the edit, the following Logs visit reads a revocation. Returning keeps the unsaved text and makes AGENTS.md read-only; Stop hides and Run diagnostics is disabled with its reason.",
    ],
    gap: "The permission changes and runtime refusal are simulated. The preview checks Stop and Run diagnostics after the grant only; the browser test also checks them after the revocation, changing the controller's real IAM policy across the same tab visits. A failed permission read is not shown; the page keeps the previous answer. The controller still authorizes every write.",
  } satisfies LocalScenario,
  workspaceMissing: {
    group: "Components/Workspace",
    name: "Missing file",
    path: `${revision}&tab=workspace`,
    deployed: true,
    rules: [
      {
        suffix: "/AGENTS.md",
        method: "GET",
        status: 404,
        code: "NOT_FOUND",
        message: "The requested workspace file was not found.",
        once: true,
      },
    ],
    description:
      "A file the API confirms missing says so on first load and can be created; unrelated file editors still load.",
  } satisfies LocalScenario,
  workspaceResourceMissing: {
    group: "Components/Workspace",
    name: "Agent unavailable while reading a file",
    path: `${revision}&tab=workspace`,
    deployed: true,
    rules: [
      {
        suffix: "/AGENTS.md",
        method: "GET",
        status: 404,
        code: "NOT_FOUND",
        message: "The requested platform resource was not found.",
        once: true,
      },
    ],
    description: "The Agent was unavailable, so the editor cannot assume AGENTS.md is empty.",
    steps: ["Choose Reload AGENTS.md. Once its contents load, edit the file to enable Save."],
  } satisfies LocalScenario,
  workspaceUnreachable: {
    group: "Components/Workspace",
    name: "File reads fail",
    path: `${revision}&tab=workspace`,
    deployed: true,
    // Each file's first read fails. Later reads succeed.
    rules: ["AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md"].map((name) => ({
      suffix: `/workspace/files/${name}`,
      method: "GET",
      status: 503,
      code: "DEPENDENCY_UNAVAILABLE",
      message: "Workspace access is unavailable.",
      once: true,
    })),
    description:
      "The first read of each file fails. One notice lists the four files that Retry will read again.",
    steps: [
      "Switch between the four files, or use Workspace file on a phone. Each editor is disabled with the message and request ID under it, and no file has an indicator.",
      "Choose Retry. The notice goes, the four files load, and focus moves to the selected file.",
    ],
    gap: "Simulated files; no live Agent gateway. The browser test covers a Retry that fails again, a refusal for one file beside the notice, and a file with unsaved edits or an unknown save, which Retry does not read.",
  } satisfies LocalScenario,
  workspaceUnknown: {
    group: "Components/Workspace",
    name: "Write outcome unknown",
    path: `${revision}&tab=workspace`,
    deployed: true,
    rules: [{ suffix: "/AGENTS.md", method: "PUT", status: 503 }],
    actions: [
      {
        selector: '[id="workspace-AGENTS.md"]',
        value: "# Updated guidance\nReview changes before applying them.",
      },
      click("Save AGENTS.md"),
    ],
    description:
      "After an uncertain save, reload the same file to inspect its contents before deciding whether to save again.",
  } satisfies LocalScenario,
  workspaceMissingReadback: {
    group: "Components/Workspace",
    name: "Missing file after uncertain create",
    path: `${revision}&tab=workspace`,
    deployed: true,
    rules: [
      {
        suffix: "/AGENTS.md",
        method: "GET",
        status: 404,
        code: "NOT_FOUND",
        message: "The requested workspace file was not found.",
      },
      { suffix: "/AGENTS.md", method: "PUT", status: 503, once: true },
    ],
    actions: [
      { selector: '[id="workspace-AGENTS.md"]', value: "# Interrupted first create" },
      click("Save AGENTS.md"),
    ],
    description:
      "Simulated uncertain creation stays guarded until explicit Reload confirms file absence. Reload opens an empty editor; creation still requires Save.",
  } satisfies LocalScenario,
  workspaceVersionReread: {
    group: "Components/Workspace",
    name: "Reread after a version change",
    path: `${currentVersion}&tab=workspace`,
    deployed: true,
    candidateDeploymentStatus: "running",
    candidateActivates: true,
    rules: [
      // IDENTITY.md stays missing: the file-specific 404 answers the first read and the reread.
      {
        suffix: "/IDENTITY.md",
        method: "GET",
        status: 404,
        code: "NOT_FOUND",
        message: "The requested workspace file was not found.",
      },
      // The new version's gateway cannot answer the SOUL.md reread.
      { suffix: "/SOUL.md", method: "GET", skip: 1, once: true, status: 503 },
    ],
    description:
      "v7 finishes deploying while Workspace files are open. Unedited files are reread in place from it.",
    steps: [
      "Wait about 5 seconds for Deployment activity to record v7 as succeeded, or click Refresh deployment.",
      "IDENTITY.md keeps its Missing indicator in the desktop tabs and phone picker, with no reread warning. A later confirmed-missing read clears a previous Needs attention indicator; the browser regression covers that recovery.",
      "SOUL.md says it could not be reread. Click Reload SOUL.md: the warning is replaced by SOUL.md loaded.",
    ],
    gap: "Simulated API results demonstrate presentation only. Browser tests cover reread ordering and later rereads clearing a failure.",
  } satisfies LocalScenario,
  workspaceVersionRereadFocused: {
    group: "Components/Workspace",
    name: "Reread keeps a focused editor's caret",
    path: `${currentVersion}&tab=workspace`,
    deployed: true,
    candidateDeploymentStatus: "running",
    candidateActivates: true,
    workspaceFiles: { "SOUL.md": soulVersion("v6") },
    // v7 serves a different SOUL.md; the reread after it succeeds.
    rules: [
      {
        suffix: "/SOUL.md",
        method: "GET",
        skip: 1,
        once: true,
        data: { name: "SOUL.md", content: soulVersion("v7") },
      },
    ],
    description:
      "v7 finishes deploying while a reader has clicked into SOUL.md without editing. The file is reread with v7's contents, and the caret, selection and scroll stay where they were.",
    steps: [
      "Scroll SOUL.md to line 20 and select a word there. Don't type, and don't click Refresh deployment (it would take focus).",
      "Wait about 5 seconds for Deployment activity to record v7 as succeeded. SOUL.md says SOUL.md reloaded with its current contents., and its first line now reads v7.",
      "The selection is still on line 20 and SOUL.md has not scrolled. Type a word: it replaces the selection on line 20.",
    ],
    gap: "Simulated API results demonstrate presentation only. Browser tests cover the caret and scroll after a changed reread.",
  } satisfies LocalScenario,
  workspaceVersionRereadUnconfirmed: {
    group: "Components/Workspace",
    name: "Reread cannot confirm a missing file",
    path: `${currentVersion}&tab=workspace`,
    deployed: true,
    candidateDeploymentStatus: "running",
    candidateActivates: true,
    rules: [
      {
        suffix: "/IDENTITY.md",
        method: "GET",
        once: true,
        status: 404,
        code: "NOT_FOUND",
        message: "The requested workspace file was not found.",
      },
      // A resource 404 does not confirm the file is still missing.
      {
        suffix: "/IDENTITY.md",
        method: "GET",
        once: true,
        status: 404,
        code: "NOT_FOUND",
        message: "The requested platform resource was not found.",
      },
    ],
    description:
      "IDENTITY.md was read as missing; the reread for v7 gets a resource 404, which does not confirm that.",
    steps: [
      "IDENTITY.md shows its missing-file error.",
      "Wait about 5 seconds for Deployment activity to record v7 as succeeded, or click Refresh deployment.",
      "IDENTITY.md says it could not be reread. Click Reload IDENTITY.md: the file now reads, and IDENTITY.md loaded. replaces the warning and the error.",
    ],
    gap: "Simulated API results demonstrate presentation only; the resource 404 is controlled.",
  } satisfies LocalScenario,
  deletionPermissionDuringConfirmation: {
    group: "Components/Deletion",
    name: "Permission arrives while confirmation is open",
    path: revision,
    deployed: true,
    readOnlyPermissionSummary: true,
    rules: [{ suffix: "/permissions", delayMs: 3500 }],
    actions: [click("Delete Agent")],
    description: "The story opens Delete before the delayed permission summary answers no.",
    steps: [
      "Watch the open confirmation explain the restriction, make Permanently delete Agent unavailable, and move focus to Cancel. Tab to it: it takes focus, described by the restriction, and Enter, Space or a click sends nothing (finding 2935).",
      "Cancel or press Escape. The page explains why Delete is unavailable, without sending a delete request; Delete Agent stays in the Tab order, described by that note.",
    ],
  } satisfies LocalScenario,
  deletionConfirm: {
    group: "Components/Deletion",
    name: "Confirmation",
    path: draft,
    actions: [click("Delete Agent")],
    description:
      "The confirmation names what will be permanently deleted and what stays in the Namespace. Open View separate cleanup commands to find the full resource IDs.",
    steps: [
      "Review the Agent name and ID. Press Enter on Copy Configuration command, then on Copy Credential Source command if shown. Only the latest row shows feedback. If copying fails, its full command is selected. Choose Cancel.",
    ],
  } satisfies LocalScenario,
  deleting: {
    group: "Components/Deletion",
    name: "Cleanup in progress",
    path: draft,
    deleting: true,
    rules: [{ suffix: "/agents/agt_00000000-0000-4000-8000-000000000001", skip: 1, delayMs: 1300 }],
    steps: [
      "Focus Refresh deletion status and press Enter. When Checking finishes, focus returns to Refresh.",
      "Refresh again and press Tab during Checking. The response leaves focus where you moved it.",
      "Leave the page open: the 3 s status polls do not change Refresh to Checking or rewrite the deletion notice.",
    ],
    description:
      "An already deleting Agent retains manual confirmed recovery and status refresh controls; worker progress is simulated.",
  } satisfies LocalScenario,
  deletionRetryConfirm: {
    group: "Components/Deletion",
    name: "Repeat cleanup confirmation",
    path: draft,
    deleting: true,
    actions: [click("Request deletion again")],
    description:
      "A manual repeated deletion requires confirmation. Queued or running cleanup remains unchanged, and separate cleanup commands stay collapsed until opened.",
  } satisfies LocalScenario,
  deletionRetryDenied: {
    group: "Components/Deletion",
    name: "Repeat deletion grant denied after status refresh",
    path: draft,
    deleting: true,
    rules: [
      { path: `${deletionRetryDeniedAgentPath}/permissions`, method: "GET", skip: 1, status: 503 },
      {
        path: deletionRetryDeniedAgentPath,
        method: "DELETE",
        status: 403,
        code: "FORBIDDEN",
        message:
          "Not authorized: this needs Agent delete on Agent agt_00000000-0000-4000-8000-000000000001. Ask an Installation administrator to grant it.",
        once: true,
      },
      {
        path: deletionRetryDeniedAgentPath,
        method: "GET",
        skip: 1,
        delayMs: 1300,
      },
    ],
    actions: [
      click("Request deletion again"),
      { selector: ".agent-delete-dialog button.danger", click: true },
      { selector: "#agent-deletion-refusal" },
      click("Refresh deletion status"),
      { text: "Refresh deletion status" },
    ],
    description:
      "Refresh confirms the Agent is deleting but cannot verify the delete grant. The refusal remains and retry stays unavailable.",
    steps: [
      "Tab to Request deletion again. It remains unavailable and is described by the refusal; the Request ID remains visible. Enter, Space or a click sends no deletion request.",
      "In a live Console, after an administrator restores Agent delete, use Refresh deletion status or reload the Agent page to verify permission before retrying.",
    ],
    gap: "The fixture simulates a refused DELETE and a failed permission recheck. It does not change IAM grants or demonstrate real grant recovery.",
  } satisfies LocalScenario,
  deletionRetryAccessEnded: {
    group: "Components/Deletion",
    name: "Status access ends during repeat confirmation",
    path: draft,
    deleting: true,
    rules: [{ suffix: "/agents/agt_00000000-0000-4000-8000-000000000001", skip: 1, status: 403 }],
    actions: [click("Request deletion again")],
    description:
      "The Agent was already marked for deletion. The next status check is refused while the repeat confirmation is open.",
    steps: [
      "Leave the confirmation open. It closes when the status check returns, without sending another deletion request.",
      "Focus returns to Delete Agent. The notice says you can no longer check whether cleanup finished.",
    ],
  } satisfies LocalScenario,
  deletionRetryUnknown: {
    group: "Components/Deletion",
    name: "Repeat cleanup outcome unknown",
    path: draft,
    deleting: true,
    rules: [
      {
        path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents/agt_00000000-0000-4000-8000-000000000001",
        method: "DELETE",
        status: 503,
        once: true,
      },
    ],
    actions: [
      click("Request deletion again"),
      { selector: ".agent-delete-dialog button.danger", click: true },
    ],
    description:
      "An uncertain repeat request remains disabled until Refresh reads the already deleting Agent successfully. No write is automatically retried.",
  } satisfies LocalScenario,
  deletionDenied: {
    group: "Components/Deletion",
    name: "Permission denied",
    path: draft,
    rules: [
      { suffix: "/permissions", status: 503 },
      {
        path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents/agt_00000000-0000-4000-8000-000000000001",
        method: "DELETE",
        status: 403,
        code: "FORBIDDEN",
        message:
          "Not authorized: this needs Agent delete on Agent agt_00000000-0000-4000-8000-000000000001. Ask an Installation administrator to grant it.",
      },
    ],
    actions: [click("Delete Agent"), click("Permanently delete Agent")],
    description:
      "Permission advice is unavailable. The attempted deletion is denied; the Console names the Agent, the missing grant and who grants it, keeps the Request ID, and leaves Delete Agent unavailable, described by the refusal.",
  } satisfies LocalScenario,
  deletionConflict: {
    group: "Components/Deletion",
    name: "Conflict",
    path: draft,
    rules: [
      {
        path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents/agt_00000000-0000-4000-8000-000000000001",
        method: "DELETE",
        status: 409,
        code: "RESOURCE_CONFLICT",
        message: "The Agent lifecycle changed during deletion.",
      },
    ],
    actions: [click("Delete Agent"), click("Permanently delete Agent")],
    description:
      "The API's conflict reason shows with the step that recovers: refresh deletion status before retrying.",
  } satisfies LocalScenario,
  deletionUnknown: {
    group: "Components/Deletion",
    name: "Outcome unknown",
    path: draft,
    rules: [
      {
        path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents/agt_00000000-0000-4000-8000-000000000001",
        method: "DELETE",
        status: 503,
      },
    ],
    actions: [click("Delete Agent"), click("Permanently delete Agent")],
    description:
      "Deletion may have started. Refresh deletion status checks this Agent without sending another deletion request.",
    steps: [
      "Tab to Delete Agent. It takes focus and looks unavailable, described by the Outcome unknown alert; Enter, Space or a click sends nothing (finding 2935).",
    ],
  } satisfies LocalScenario,
  deletionStatusUnavailable: {
    group: "Components/Deletion",
    name: "Status unavailable after deletion request",
    path: draft,
    deleting: true,
    rules: [
      {
        path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents/agt_00000000-0000-4000-8000-000000000001",
        method: "GET",
        skip: 1,
        once: true,
        delayMs: 1300,
        status: 404,
        code: "NOT_FOUND",
      },
    ],
    description:
      "An Agent is already marked for deletion. Its next status check returns 404, and the Agents list is still readable.",
    steps: [
      "Wait for the status check to return you to Agents. Read the notice above the list. It says deletion was requested and cleanup could not be confirmed.",
      "Check that the Agent still shows Deleting. Open Namespaces, then return to Agents and check that the notice has cleared.",
    ],
  } satisfies LocalScenario,
  createFlow: {
    group: "Flows",
    name: "Create and deploy an Agent",
    path: create,
    emptyAgents: true,
    transport: false,
    description:
      "Interactive walkthrough from Preset selection through first-time provisioning and deployment activation. Worker progress is simulated; it is not a live deployment.",
    steps: [
      "Choose Research assistant, fill Name, then Use Preset.",
      "Review the Configuration, saved model Credential Source reference, and four seeded workspace files; click Create Agent.",
      "Wait for provisioning to finish; the Console opens Agent details with the queued deployment. Wait a few seconds or use Refresh deployment to finish simulated activation, then open Workspace files.",
      "Use Versions to inspect the immutable snapshot and Workspace files to inspect runtime files seeded during creation.",
    ],
    gap: "The fixture supplies a ready Namespace, Preset, and model Credential Source. Set those up outside the console. Verify actual serving health and a model response outside this walkthrough.",
  } satisfies LocalScenario,
  createHarnessFlow: {
    group: "Flows",
    name: "Choose provider, harness, and authentication",
    path: create,
    actions: provisionableForm,
    description:
      "Choose the provider first, then a compatible harness. The production form updates native Configuration and execution mode; credentials and deployment remain simulated.",
    steps: [
      "Check the inset arrows on the Namespace, Provider, Harness, and Authentication method controls. Use the controls with a mouse and keyboard.",
      "OpenAI starts with Codex and Dedicated execution. Select OpenClaw: Embedded is selected and channel controls are disabled. Expand Runtime details and select Dedicated; the OpenClaw harness stays selected and channel controls become available.",
      "Select Anthropic: only OpenClaw is available, and the previous provider's credential and model are cleared. Enter a dummy API key and choose a listed model.",
      "Select OpenAI again: Codex is selected by default. Choose Service Accounts, enter a dummy token, and choose a listed model.",
      "Select OpenClaw: authentication changes to API key and the token and model are cleared. Enter a dummy API key and select a model to continue creation.",
    ],
    gap: "This walkthrough covers form state and the fixed model choices. Real API integration and runtime checks establish credential routing and model execution.",
  } satisfies LocalScenario,
  createExitFlow: {
    group: "Flows",
    name: "Keep an Agent draft",
    path: create,
    rules: [
      {
        path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents/provision",
        method: "POST",
        status: 409,
        code: "RESOURCE_CONFLICT",
        message: "The requested platform resource already exists.",
        once: true,
      },
    ],
    description:
      "Leave a default starter Agent form and return to it, keep it after a refused Create, then discard it with Cancel.",
    steps: [
      "Choose Start with default Preset and enter an Agent name.",
      "Select the Agents link, then choose Create Agent again: the form returns with the name.",
      "Choose a listed model and a compatible saved model Source, then select Create Agent: a simulated conflict refuses it once. Leave and return the same way; the name, model and Source return, ready to retry.",
      "Select Cancel and confirm Discard this draft. Choose Create Agent: a new form opens.",
    ],
    gap: "The fixture demonstrates simulated console state; it does not verify a live backend or deployment.",
  } satisfies LocalScenario,
  createWorkspaceFlow: {
    group: "Flows",
    name: "Create with workspace files",
    path: create,
    emptyAgents: true,
    transport: false,
    description:
      "Create a Dedicated Agent from the default Preset form after editing IDENTITY.md and clearing USER.md, then inspect the seeded workspace after simulated provisioning.",
    steps: [
      "Start with default Preset, enter a demo Agent name, keep OpenAI with the Codex harness, add a simulated Credential Source, and choose a listed model or enter a model ID manually.",
      "On the Workspace files tab, review AGENTS.md, SOUL.md, IDENTITY.md, and USER.md. Edit IDENTITY.md, leave USER.md empty, and create the Agent.",
      "Wait for automatic provisioning and deployment activation; the Console then opens Workspace files for the returned revision.",
      "Open Workspace files and inspect IDENTITY.md or USER.md to confirm the fixture carried the creation-time file contents into the deployed workspace.",
    ],
    gap: "This Storybook flow proves the UI request body and fixture readback path. It does not prove real gateway filesystem writes or serving health.",
  } satisfies LocalScenario,
  createSlackSourcesFlow: {
    group: "Flows",
    name: "Create with Slack Credential Sources",
    path: create,
    emptyAgents: true,
    transport: false,
    actions: [
      ...provisionableForm,
      { selector: "#agent-name", value: "Slack launch demo" },
      click("Configure Slack"),
      { selector: "#slack-dm-policy", value: "disabled" },
      { selector: "#slack-channel-ids-search", value: "CDEMO123", key: "Enter" },
      ...allowEveryoneInSlackChannels,
      {
        selector: "#slack-source-slack-app-token",
        value: "cs_00000000-0000-4000-8000-000000000041",
      },
      ...addSlackBotSource,
      click("Create Source"),
      click("Apply channel settings"),
    ],
    description:
      "Guided create-form state with an existing app Source and a newly enrolled bot Source staged into the Agent Configuration.",
    steps: [
      "Start with default Preset and enter the Agent name.",
      "On the Channels tab, open Configure Slack, select a saved app Source, and add a new bot credential. Confirm the bot token stays masked, create it, and allow everyone in the selected channel.",
      "Apply channel settings. The form receives Channel JSON and Source references while credential values stay private.",
      "Create the Agent to persist the Configuration. Deployment admission handles the Agent principal’s Source grant.",
    ],
    gap: "The fixture shows the Console workflow with simulated Source metadata. It does not prove deployment, credential delivery, or Slack replies.",
  } satisfies LocalScenario,
  devdayCreateFlow: {
    group: "Flows",
    name: "DevDay segment 1: create devday claw",
    path: "/console/agents?namespace=ns_00000000-0000-4000-8000-000000000001",
    agentName: "oceclaw",
    deployed: true,
    slack: true,
    slackChannels: { COPENCLAWFEEDBACK: { requireMention: true, users: ["UDEMO123"] } },
    nativeAdmin: "available",
    nativeAdminUrl: "/storybook-fixtures/devday-admin.html?agent=oceclaw&channel=openclaw-feedback",
    swePreset: true,
    pluginDiscovery: devdayPluginDiscovery,
    pluginCapabilities,
    fixturePluginCatalog: true,
    fixturePluginCatalogMessage:
      "Storybook is showing a simulated curated plugin catalog for DevDay rehearsal. Real deployments still require plugin access for the selected service account.",
    repositoryOptions: [
      {
        repositoryRef: "openclaw/openclaw-enterprise",
        displayName: "openclaw/openclaw-enterprise",
        allowedProfiles: ["git-read", "git-write"],
      },
      {
        repositoryRef: "openclaw/openclaw",
        displayName: "openclaw/openclaw",
        allowedProfiles: ["git-read", "git-write"],
      },
    ],
    dedicatedModelDelivery: "proxy",
    initialCredentialSources: [
      { ...previewCodexPatSource, name: "DevDay Codex account Source (simulated)" },
    ],
    nextStory: "devdayAdminFlow",
    description:
      "DevDay create-flow rehearsal using real Console controls with simulated service-account and Slack Credential Source data. Provisioning and deployment progress are simulated in the Storybook fixture.",
    steps: [
      "Start on the Agents list with the already deployed oceclaw seed, then click Create Agent.",
      "The picker includes SWE Agent, Standard Codex, and Standard OpenClaw. Select SWE Agent and enter devday claw for its name.",
      "Keep the default model and click Use Preset. Choose the existing DevDay Codex account Source (simulated), or enter a new simulated PAT. No credential is preselected. Review AGENTS.md: its opening sentence now says You are devday claw. Workspace defaults remain editable.",
      "Open Configure plugins. The simulated curated catalog is available for every Preset and Source choice in this Storybook flow; add Linear, set Linear default reviewer to Automatic review, and set Create issue approval to Ask for approval.",
      "Repository access offers openclaw/openclaw-enterprise and openclaw/openclaw. Select either or both with Contributor access, then turn off issue management to match the approved profiles.",
      "Open Edit Slack. Confirm no channels are prefilled. Add the simulated channel CDEMO123. Allow simulated user UDEMO123, then select existing simulated Slack Credential Sources and apply settings.",
      "Create Agent and wait for provisioning to open Agent details. Inspect Deployment activity; it finishes simulated activation after a few seconds, or use Refresh deployment.",
      "Use ← Agents and open oceclaw in the same fixture to continue segment 2. The next-segment link starts an independent resettable fixture.",
    ],
    gap: "This Storybook flow proves only the UI sequence and fixture state. It does not store a real credential, deploy a workload, prove GitHub authorization, or prove Slack delivery.",
  } satisfies LocalScenario,
  devdayCreateCheckpoint: {
    group: "Flows",
    name: "DevDay segment 1 checkpoint: first deployment queued",
    path: "/console/agents?namespace=ns_00000000-0000-4000-8000-000000000001",
    agentName: "oceclaw",
    deployed: true,
    slack: true,
    slackChannels: { COPENCLAWFEEDBACK: { requireMention: true, users: ["UDEMO123"] } },
    nativeAdmin: "available",
    nativeAdminUrl: "/storybook-fixtures/devday-admin.html?agent=oceclaw&channel=openclaw-feedback",
    swePreset: true,
    pluginDiscovery: devdayPluginDiscovery,
    pluginCapabilities,
    fixturePluginCatalog: true,
    fixturePluginCatalogMessage:
      "Storybook is showing a simulated curated plugin catalog for DevDay rehearsal. Real deployments still require plugin access for the selected service account.",
    repositoryOptions: [
      {
        repositoryRef: "openclaw/openclaw-enterprise",
        displayName: "openclaw/openclaw-enterprise",
        allowedProfiles: ["git-read", "git-write"],
      },
      {
        repositoryRef: "openclaw/openclaw",
        displayName: "openclaw/openclaw",
        allowedProfiles: ["git-read", "git-write"],
      },
    ],
    dedicatedModelDelivery: "proxy",
    initialCredentialSources: [
      { ...previewCodexPatSource, name: "DevDay Codex account Source (simulated)" },
    ],
    actions: devdayCreateCheckpoint,
    description:
      "Auto-run checkpoint for reviewers who want the created Agent detail view without replaying every presenter click.",
    steps: [
      "Use the primary DevDay segment 1 story for recording the manual presenter flow.",
      "This checkpoint clicks through the same controls, including the Linear plugin policy choices, and opens Agent details while the first deployment remains queued.",
    ],
    gap: "Checkpoint automation is a setup aid. Use the manual story for the demo video.",
  } satisfies LocalScenario,
  devdayAdminFlow: {
    group: "Flows",
    name: "DevDay segment 2: oceclaw Admin UI",
    path: "/console/agents?namespace=ns_00000000-0000-4000-8000-000000000001",
    agentName: "oceclaw",
    deployed: true,
    slack: true,
    slackChannels: { COPENCLAWFEEDBACK: { requireMention: true, users: ["UDEMO123"] } },
    nativeAdmin: "available",
    nativeAdminUrl: "/storybook-fixtures/devday-admin.html?agent=oceclaw&channel=openclaw-feedback",
    description:
      "DevDay handoff from a deployed Console Agent to the simulated native Admin UI. The Agent is named oceclaw and its Slack fixture represents #openclaw-feedback.",
    steps: [
      "Start on the Agents list and open oceclaw.",
      "Confirm the Console shows a selected deployed revision, simulated deployment status, and available native admin access.",
      "Click Open Agent UI. The target fixture opens with an existing #openclaw-feedback message.",
      "Enter a new message, click Send in the simulated Admin UI, and confirm the visible assistant reply.",
    ],
    gap: "The Admin UI target is a fixture page. It demonstrates the link target and chat-shaped result only; it does not connect to a gateway, Slack, credentials, or a model.",
  } satisfies LocalScenario,
  devdayAdminCheckpoint: {
    group: "Flows",
    name: "DevDay segment 2 checkpoint: oceclaw detail",
    path: "/console/agents?namespace=ns_00000000-0000-4000-8000-000000000001",
    agentName: "oceclaw",
    deployed: true,
    slack: true,
    slackChannels: { COPENCLAWFEEDBACK: { requireMention: true, users: ["UDEMO123"] } },
    nativeAdmin: "available",
    nativeAdminUrl: "/storybook-fixtures/devday-admin.html?agent=oceclaw&channel=openclaw-feedback",
    actions: devdayAdminCheckpoint,
    description: "Auto-run checkpoint that opens oceclaw and waits for the native Admin UI link.",
    steps: [
      "Use the primary DevDay segment 2 story for recording the manual presenter flow.",
      "This checkpoint opens oceclaw and stops at the available native Admin UI link.",
    ],
    gap: "Checkpoint automation is a setup aid. The Admin UI remains a simulated fixture.",
  } satisfies LocalScenario,
  updateFlow: {
    group: "Flows",
    name: "Update an Agent",
    path: `${draft}&tab=channels`,
    deployed: true,
    slack: true,
    description:
      "Edit saved settings while the current version stays unchanged; deploy a new immutable version.",
    steps: [
      "Open Edit Slack, paste CNEW123 into Channels and press Enter, then Save configuration.",
      "Choose v1 in Viewing version and open Channels: it still has the original settings.",
      "Select Open draft, then Deploy new version. The saved draft is deployed, not the viewed snapshot.",
      "Refresh deployment and inspect the new version. The prior snapshot remains readable.",
      "Workspace file edits are separate: they save immediately without a new revision.",
    ],
    gap: "Native JSON edits use Configuration, while Slack has a dedicated drawer. The Slack drawer preserves existing policies; change unsupported policy fields through native JSON.",
  } satisfies LocalScenario,
  slackChannelAccessFlow: {
    group: "Flows",
    name: "Change Slack channel senders",
    path: `${draft}&tab=channels`,
    deployed: true,
    slack: true,
    actions: [
      click("Edit Slack"),
      ...allowEveryoneInSlackChannels,
      click("Save configuration"),
      click("Edit Slack"),
    ],
    description:
      "Save channel sender access as everyone, reopen the drawer, and verify the saved setting without changing direct-message access.",
    steps: [
      "Open Edit Slack and inspect the Specific people selection and saved people chips.",
      "Choose Everyone in these channels from the access menu and save the Configuration.",
      'Reopen Edit Slack. The drawer shows Everyone in these channels for the saved users: ["*"] channel setting.',
      "Choose Specific people and select users if you want to restrict channel senders before saving again.",
    ],
    gap: "The fixture proves saved Console state and request shape only. Use a live Slack app to prove channel delivery.",
  } satisfies LocalScenario,
  stopPermissionDuringConfirmation: {
    group: "Components/Stop Agent",
    name: "Permission arrives while confirmation is open",
    path: revision,
    deployed: true,
    readOnlyPermissionSummary: true,
    rules: [{ suffix: "/permissions", delayMs: 3500 }],
    actions: [click("Stop Agent")],
    description: "The story opens Stop before the delayed permission summary answers no.",
    steps: [
      "Watch the open confirmation explain the restriction, make Stop Agent unavailable, and move focus to Cancel. Tab to it: it takes focus, described by the restriction, and Enter, Space or a click sends nothing (finding 2935).",
      "Cancel or press Escape. The page explains why Stop is unavailable, without sending a stop request; Stop Agent stays in the Tab order, described by that note.",
    ],
  } satisfies LocalScenario,
  ...agentDetailScenarios.dangerZone,
  stopConfirm: {
    group: "Components/Stop Agent",
    name: "Confirmation",
    path: revision,
    deployed: true,
    actions: [click("Stop Agent")],
    description: "Confirm stopping the Agent or cancel without changing its requested state.",
    steps: [
      "Review the Agent name and ID, then confirm Stop Agent. The result stays in view, focus moves to Refresh stop status, and the version detail does not reload.",
      "For the revision clearing after Stop, use Flows / Stop an Agent.",
    ],
  } satisfies LocalScenario,
  stopPending: {
    group: "Components/Stop Agent",
    name: "Stop pending",
    path: revision,
    deployed: true,
    rules: [{ suffix: "/stop", method: "POST", hold: true }],
    actions: [click("Stop Agent"), { selector: ".agent-stop-dialog button.danger", click: true }],
    description:
      "The Stop request is held, so the confirmation stays on Stopping…. The button is busy, not unavailable: it sets aria-busy and shows the progress pointer (finding 1927).",
    steps: ["Hover Stopping…: the pointer is progress, not not-allowed, and Cancel is disabled."],
    gap: "The request never answers; this story does not verify a stop.",
  } satisfies LocalScenario,
  stopRequested: {
    group: "Components/Stop Agent",
    name: "Stop requested",
    path: revision,
    deployed: true,
    stopped: true,
    rules: [{ suffix: "/agents/agt_00000000-0000-4000-8000-000000000001", skip: 1, delayMs: 1800 }],
    steps: [
      "Focus Refresh stop status and press Enter. When Checking finishes, focus returns to Refresh.",
      "Refresh again, then press Tab while Checking is visible. Focus stays on the control you moved to.",
    ],
    description:
      "The requested state is stopped with a selected revision. The overview shows Runtime: Stop requested. The Stop row replaces its action description with the result and restart guidance; shutdown completion is not verified here.",
  } satisfies LocalScenario,
  stopReadDiscoversDeletion: {
    group: "Components/Stop Agent",
    name: "Deletion discovered",
    path: revision,
    deployed: true,
    stopped: true,
    deletingOnRefresh: true,
    description: "Another actor starts deletion after the page loads.",
    steps: [
      "Choose Refresh stop status. The page shows deletion recovery and focuses Refresh deletion status without sending a write.",
    ],
  } satisfies LocalScenario,
  stopRepeatConfirm: {
    group: "Components/Stop Agent",
    name: "Repeat confirmation",
    path: revision,
    deployed: true,
    stopped: true,
    actions: [click("Request Stop again")],
    description:
      "An explicit repeated Stop preserves the selected version. Its confirmation says the Agent is already requested to stop and that this sends the request again, not that it interrupts a running gateway (finding D815). Cancel or Escape returns keyboard focus to Request Stop again.",
  } satisfies LocalScenario,
  stopNoSelection: {
    group: "Components/Stop Agent",
    name: "No selected version",
    path: revision,
    deployed: true,
    stopped: true,
    stopNoSelection: true,
    description:
      "An absent selected version does not establish candidate cleanup. Explicit repeated Stop remains available; history is readable.",
  } satisfies LocalScenario,
  stopFirstDeploymentFailed: {
    group: "Components/Stop Agent",
    name: "Failed first deployment",
    path: draft,
    deployed: true,
    firstDeploymentFailed: true,
    description:
      "A failed readable deployment leaves the Agent requested to run with no selected version. Stop stays available because a newer queued deployment may be unreadable.",
    gap: "Simulated UI proof only; this preview does not run a deployment.",
  } satisfies LocalScenario,
  stopFirstDeploymentQueued: {
    group: "Components/Stop Agent",
    name: "First deployment queued",
    path: draft,
    deployed: true,
    firstDeploymentQueued: true,
    actions: [click("Stop Agent")],
    description:
      "A queued first deployment has no selected version yet. Stop stays, and its row and confirmation say it cancels the deployment in progress instead of interrupting a gateway. Confirming reports cancellation requested, not completed; later lifecycle reads retire that local result.",
    gap: "Simulated UI proof only; this preview does not run a deployment.",
  } satisfies LocalScenario,
  stopNeverDeployed: {
    group: "Components/Stop Agent",
    name: "Never deployed",
    path: draft,
    description:
      "An Agent created without a deploy is stopped with no version, so the danger zone has no Stop row and the overview reports no stop request.",
  } satisfies LocalScenario,
  stopRepeatUnknown: {
    group: "Components/Stop Agent",
    name: "Repeated Stop outcome unknown",
    path: revision,
    deployed: true,
    stopped: true,
    rules: [{ suffix: "/stop", method: "POST", status: 503, once: true }],
    actions: [
      click("Request Stop again"),
      { selector: ".agent-stop-dialog button.danger", click: true },
    ],
    description:
      "An uncertain repeated Stop offers only Refresh stop status until a successful readback.",
  } satisfies LocalScenario,
  stopDenied: {
    group: "Components/Stop Agent",
    name: "Permission denied",
    path: revision,
    deployed: true,
    rules: [
      { suffix: "/permissions", status: 503 },
      {
        suffix: "/stop",
        method: "POST",
        status: 403,
        code: "FORBIDDEN",
        message:
          "Not authorized: this needs Agent operate on Agent agt_00000000-0000-4000-8000-000000000001. Ask an Installation administrator to grant it.",
      },
    ],
    actions: [click("Stop Agent"), { selector: ".agent-stop-dialog button.danger", click: true }],
    description:
      "Permission advice is unavailable. The attempted stop is denied; the Console names the Agent, the missing grant and who grants it, keeps the Request ID, and leaves Stop Agent unavailable, described by the refusal.",
  } satisfies LocalScenario,
  stopUnknown: {
    group: "Components/Stop Agent",
    name: "Outcome unknown",
    path: revision,
    deployed: true,
    rules: [{ suffix: "/stop", method: "POST", status: 503, once: true }],
    actions: [click("Stop Agent"), { selector: ".agent-stop-dialog button.danger", click: true }],
    description:
      "Stop may have been accepted. Refresh stop status checks this Agent without sending another stop request.",
  } satisfies LocalScenario,
  stopFlow: {
    group: "Flows",
    name: "Stop an Agent",
    path: `${revision}&tab=workspace`,
    deployed: true,
    clearRevisionOnStopReadback: true,
    description:
      "Open the Stop Agent confirmation and request the stopped desired state while preserving draft, revisions, credentials, and workspace data.",
    steps: [
      "Select Configuration and open Stop Agent. Review the confirmation.",
      "Confirm Stop Agent. The result stays in view, focus moves to Refresh stop status, and the current version still has file editors.",
      "Select Refresh stop status. The fixture clears the current version.",
      "Open Workspace files. It explains why the files are unavailable. Return to Configuration.",
      "Focus Request Stop again, press Enter, then Cancel or Escape. Focus returns to Request Stop again without submitting. Reopen and confirm if recovery is needed; refresh an uncertain outcome before retrying.",
      "Return to Open draft and Deploy new version to request running again.",
    ],
    gap: "The fixture separates Stop acceptance from the next read clearing the selected revision. Neither establishes that a live gateway shut down. Disabling a channel does not stop the Agent; deletion is destructive.",
  } satisfies LocalScenario,
  deleteFlow: {
    group: "Flows",
    name: "Delete an Agent",
    path: revision,
    deployed: true,
    description:
      "Interactive deletion through the actual console controls, with simulated asynchronous cleanup.",
    steps: [
      "Scroll to Delete Agent and open its confirmation dialog.",
      "Read what stays in the Namespace. Open View separate cleanup commands to copy a command without running it.",
      "Cancel once to inspect the safe exit, then reopen and confirm Permanently delete Agent.",
      "The page marks deletion requested, removes edit/deploy controls, and keeps confirmed manual recovery available.",
      "Click Refresh deletion status. The fixture now reports completion and the console returns to the Agent list.",
    ],
    gap: "The console reports deletion status but provides no detailed cleanup-progress view. Configurations and Secrets remain Namespace-owned and need separate management.",
  } satisfies LocalScenario,
};

// Keep the authored keys and values available to builders; only runtime lookup uses a dictionary.
type AuthoredScenario = (typeof authoredScenarios)[keyof typeof authoredScenarios];
type PolicyScenario = ReturnType<typeof createAgentDetailPolicyScenarios>[number][1];
type RepositoryScenarios = ReturnType<typeof createAgentDetailRepositoryScenarios>;
type CatalogScenario =
  | AuthoredScenario
  | PolicyScenario
  | RepositoryScenarios[keyof RepositoryScenarios]
  | (AuthoredScenario & { theme: "custom" | "long-name" });

export const scenarios: typeof authoredScenarios & Record<string, CatalogScenario> =
  authoredScenarios;

const policyEntries = createAgentDetailPolicyScenarios({ candidateVersion });
for (const [id, scenario] of policyEntries) {
  scenarios[id] = scenario;
}

// The policy factory returns string IDs. Check its required sources before deriving variants.
const policySources = new Map(policyEntries);
function policySource(
  id: "policyDenialsUnsupported" | "policyRulesPopulated" | "policyDenialsDisabled",
) {
  const source = policySources.get(id);
  if (source === undefined) {
    throw new Error(`Missing policy scenario source: ${id}`);
  }
  return source;
}
scenarios.policyDenialsNoSandboxDriver = createAgentDetailPolicyWithoutSandboxDriver(
  policySource("policyDenialsUnsupported"),
);

Object.assign(scenarios, createAgentDetailRepositoryScenarios(authoredScenarios.repositoryEditor));

// The shell and assets are produced by the API's actual theme loader/renderer.
const themeSources = [
  ["themeSignIn", "login", "Custom sign-in", "custom"],
  ["themeNavigation", "agents", "Custom desktop navigation", "custom"],
  ["themeMobile", "mobile", "Custom mobile navigation", "custom"],
  ["themeLongName", "agents", "Long product name", "long-name"],
  ["themeEmpty", "agentsEmpty", "Custom empty state", "custom"],
  ["themeDenied", "agentsDenied", "Custom denied state", "custom"],
  ["themeLoading", "agentsLoading", "Custom loading state", "custom"],
  credentialsThemeScenario,
  ["themePublicError", "sessionUnavailable", "Custom public error", "custom"],
] satisfies [
  id: string,
  source: keyof typeof authoredScenarios,
  name: string,
  theme: "custom" | "long-name",
][];
for (const [id, source, name, theme] of themeSources) {
  scenarios[id] = {
    ...authoredScenarios[source],
    name,
    theme,
    description:
      "Deployment branding from the production theme loader. Navigation logos fit within 48 × 48 px; sign-in logos use 40 × 40 px. Resource, session, and runtime states are simulated.",
  };
}

const policyOutcomes = createAgentDetailPolicyOutcomes({
  populated: policySource("policyRulesPopulated"),
  disabled: policySource("policyDenialsDisabled"),
});
for (const [id, scenario] of policyOutcomes.outcomes) {
  scenarios[id] = scenario;
}
scenarios.policyDenialsDisabled = policyOutcomes.policyDenialsDisabled;
scenarios.policyEditingAdminDenied = policyOutcomes.policyEditingAdminDenied;
scenarios.policyNoNetworkLimits = policyOutcomes.policyNoNetworkLimits;
