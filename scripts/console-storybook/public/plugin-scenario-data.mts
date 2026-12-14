import type { PluginFieldsOptions } from "../../../apps/controller/src/console/agents/plugin-fields.mts";
import type {
  PluginCatalogEntry,
  PluginCatalogPage,
  PluginDesiredState,
} from "../../../packages/contracts/src/index.ts";
import { form } from "./create-agent-form-data.mts";
import type { StoryAction } from "../story-action.mts";
import type { servePluginDiscovery } from "./plugin-discovery-fixture.mts";

// A plugin tool-deny refusal as the API words it, naming the selected plugin.
export const pluginToolRefusal =
  'Configuration setting agents.entries.research_assistant.tools.deny denies every tool, so every turn of that Agent fails with plugin codex-plugin:calendar@openai-curated-remote selected; remove "*" or move the Agent to a Configuration without plugins.';

export const openClawManagedMcp = { approval: ["all_actions", "none"] } as const;

export const googleWorkspaceEntry = {
  id: "occ-plugin:google@2.0.0",
  releaseSha256: "b".repeat(64),
  name: "Google Workspace",
  sourceLabel: "Bundled",
  description: "Choose accounts and tools for Gmail, Google Drive and Google Calendar.",
  selectableWithoutTools: false,
  tools: [],
};
export const googleWorkspaceSlots = Object.entries({
  gmail: "Gmail account",
  drive: "Google Drive account",
  calendar: "Google Calendar account",
}).map(([id, label]) => {
  const serverUrl = `https://${id}mcp.googleapis.com/mcp/v1`;
  return {
    pluginId: googleWorkspaceEntry.id,
    releaseSha256: googleWorkspaceEntry.releaseSha256,
    id,
    label,
    toolDiscovery: true as const,
    issuers: ["https://accounts.google.com"],
    recipient: { mode: "mcp_discovery" as const, serverUrl, resource: serverUrl },
    sources: [],
  };
});

export const pluginCapabilities = {
  driver: { id: "codex-plugin", implementation: "occ/codex-plugin" },
  approvers: { agent: true, plugin: false, tools: false },
  toolDefaults: {
    enabled: true,
    approval: ["provider_default", "all_actions", "write_actions", "none"],
    reviewer: ["human", "auto"],
  },
  tools: {
    enabled: true,
    approval: ["provider_default", "all_actions", "write_actions", "none"],
    reviewer: [],
  },
  driverPolicySchema: {
    type: "object",
    properties: {
      destructiveEnabled: {
        type: "boolean",
        title: "Destructive tools",
        description:
          "To set a default for destructive tools, leave tools enabled by default on Inherit default policy.",
      },
    },
    additionalProperties: false,
  },
} satisfies NonNullable<PluginFieldsOptions["capabilities"]>;

const manageWorkspacePlugins = {
  label: "Manage workspace plugins",
  url: "https://chatgpt.com/admin/plugins?catalog=GLOBAL",
};

const ocePluginSetup = {
  label: "OCE plugin setup",
  url: "https://github.com/openclaw/openclaw-enterprise/blob/main/docs/reference/drivers/plugin-bundled.md#selection-and-catalogs",
};

export const pluginSetup = {
  message:
    "App connection status is not verified. Catalog availability does not confirm linked credentials. In ChatGPT admin, select the same workspace as this credential and enable plugin and app access for its user or service account. For service-account plugin credentials, open Service accounts, choose the account, and configure its app connections. Workspace administrator access is required. OCE policies do not grant access or configure credentials. Reload plugins after changes.",
  links: [
    manageWorkspacePlugins,
    { label: "Service account credentials", url: "https://admin.openai.com/" },
    ocePluginSetup,
  ],
} satisfies NonNullable<PluginCatalogPage["setup"]>;

const unavailablePlugins = [
  {
    id: "codex-plugin:archive@openai-curated-remote",
    remoteId: "plugin_demo_archive",
    name: "Archive",
    available: false,
    unavailableReason:
      "This plugin requires local components or skills that OCE hosted discovery does not support. Changing ChatGPT access will not enable it here.",
    unavailableHelp: ocePluginSetup,
    tools: null,
  },
  {
    id: "codex-plugin:team-chat@openai-curated-remote",
    remoteId: "plugin_demo_team_chat",
    name: "Team chat",
    available: false,
    unavailableReason:
      "Disabled by a ChatGPT workspace administrator. Ask one to enable access for the user or service account behind this token.",
    unavailableHelp: manageWorkspacePlugins,
    tools: null,
  },
  {
    id: "codex-plugin:analytics@openai-curated-remote",
    remoteId: "plugin_demo_analytics",
    name: "Analytics",
    available: false,
    unavailableReason:
      "This workspace's plan is not eligible for this plugin. Ask a ChatGPT workspace administrator to review plan availability.",
    unavailableHelp: manageWorkspacePlugins,
    tools: null,
  },
] satisfies PluginCatalogEntry[];

export const calendarPlugin = {
  id: "codex-plugin:calendar@openai-curated-remote",
  remoteId: "plugin_demo_calendar",
  name: "Calendar",
  logoUrl: "/storybook-fixtures/plugin-logos/calendar.svg",
  websiteUrl: "https://example.com/calendar",
  privacyPolicyUrl: "https://example.com/calendar/privacy",
  termsOfServiceUrl: "https://example.com/calendar/terms",
  description: "Find events and manage a team calendar.",
  available: true,
  tools: [
    {
      id: "app_calendar/list_events",
      name: "List events",
      ownerId: "app_calendar",
      description: "Find events in a calendar and date range.",
    },
    {
      id: "app_calendar/create_event",
      name: "Create event",
      ownerId: "app_calendar",
      description: "Create a calendar event with a title, time, and attendees.",
    },
    {
      id: "app_calendar/delete_event",
      name: "Delete event",
      ownerId: "app_calendar",
      description: "Remove an existing calendar event.",
    },
  ],
} satisfies PluginCatalogEntry;

export const projectTrackerPlugin = {
  id: "codex-plugin:project-tracker@openai-curated-remote",
  remoteId: "plugin_demo_project_tracker",
  name: "Project tracker",
  logoUrl: "/storybook-fixtures/plugin-logos/missing.svg",
  tools: null,
} satisfies PluginCatalogEntry;

export const pluginCatalog = {
  status: "ready",
  setup: pluginSetup,
  entries: [
    calendarPlugin,
    {
      id: "codex-plugin:documents@openai-curated-remote",
      remoteId: "plugin_demo_documents",
      name: "Documents",
      logoUrl: "/storybook-fixtures/plugin-logos/documents.svg",
      websiteUrl: "https://example.com/documents",
      available: true,
      tools: [
        {
          id: "app_documents/search_documents",
          name: "Search documents",
          ownerId: "app_documents",
        },
        {
          id: "app_documents/update_document",
          name: "Update document",
          ownerId: "app_documents",
        },
      ],
    },
    projectTrackerPlugin,
    ...unavailablePlugins,
  ],
} satisfies NonNullable<PluginFieldsOptions["catalog"]>;

export const pluginSelectionState = {
  "codex-plugin:calendar@openai-curated-remote": {
    enabled: true,
    toolDefaults: { approval: "write_actions", reviewer: "auto" },
    tools: {
      "app_calendar/create_event": { approval: "all_actions" },
      "app_calendar/delete_event": { enabled: false },
    },
  },
} satisfies PluginDesiredState;

export const pluginSelections = JSON.stringify(pluginSelectionState, null, 2);

const slackPluginId = "occ-plugin:slack@1.0.1";
const slackEntry = { id: slackPluginId, name: "Slack", selectableWithoutTools: false, tools: [] };
export const slackPlugin = {
  entry: slackEntry,
  slot: {
    pluginId: slackPluginId,
    releaseSha256: "a".repeat(64),
    id: "account",
    label: "Slack account",
    toolDiscovery: true as const,
    sources: [
      {
        id: "cs_00000000-0000-4000-8000-000000000001",
        name: "Slack search connection (simulated)",
      },
    ],
  },
  detail: {
    ...slackEntry,
    tools: ["slack_search_public", "slack_send_message"].map((id) => ({
      id,
      name: id,
      ownerId: slackPluginId,
    })),
  },
};

export const importedSkillCapabilities = {
  managedMcp: openClawManagedMcp,
  policyScopeByPlugin: { [slackPluginId]: "tool_human_approval" },
  driver: { id: "occ-plugin", implementation: "occ/openclaw-plugin" },
  approvers: { agent: true, plugin: true, tools: true },
  toolDefaults: { enabled: true, approval: ["provider_default", "none"], reviewer: [] },
  tools: { enabled: true, approval: ["provider_default", "none"], reviewer: [] },
  driverPolicySchema: { type: "object", properties: {} },
} satisfies NonNullable<PluginFieldsOptions["capabilities"]>;

export const importedSkillDiscovery = {
  pages: {
    initial: {
      plugins: [
        {
          id: "occ-plugin:weekly-reports@1.0.0",
          name: "weekly-reports",
          description: "Prepare a weekly summary with the imported reporting skill.",
          policyScope: "enablement_only",
          selectableWithoutTools: true,
          tools: [],
        },
      ],
      nextCursor: null,
      credentialSlots: [],
    },
  },
  details: {},
} satisfies Parameters<typeof servePluginDiscovery>[0];

export const savedCodexImportCapabilities = {
  managedMcp: { approval: [] },
  driver: importedSkillCapabilities.driver,
  driverPolicySchema: importedSkillCapabilities.driverPolicySchema,
  approvers: { agent: true, plugin: false, tools: false },
  toolDefaults: { enabled: false, approval: [], reviewer: [] },
  tools: { enabled: false, approval: [], reviewer: [] },
} satisfies NonNullable<PluginFieldsOptions["capabilities"]>;

function importedMcpRelease(
  name: string,
  digest: string,
  description: string,
  withSkills: boolean,
  server: string,
  access: { id: string; name: string } | "public",
  tools: string[],
) {
  const id = `occ-plugin:${name}@1.0.0`;
  const entry = {
    id,
    name,
    description,
    selectableWithoutTools: withSkills,
    tools: [],
  };
  return {
    entry,
    slot: {
      pluginId: id,
      releaseSha256: digest,
      id: server,
      label: server,
      serverUrl: "https://" + server + ".example.com/mcp",
      toolDiscovery: true as const,
      ...(access === "public"
        ? { publicAccess: true as const, sources: [] }
        : { sources: [access] }),
    },
    detail: { ...entry, tools: tools.map((tool) => ({ id: tool, name: tool, ownerId: id })) },
  };
}

const reports = importedMcpRelease(
  "reporting-kit",
  "c116a7b09f6453cd".repeat(4),
  "Draft a summary with the reporting skill and look up reports on the team server.",
  true,
  "reports",
  { id: "cs_00000000-0000-4000-8000-000000000092", name: "Team reports (simulated)" },
  ["read_report", "publish_report"],
);
const issues = importedMcpRelease(
  "issue-tracker",
  "d9016257ab496e72".repeat(4),
  "Find and update issues in the team tracker.",
  false,
  "issues",
  { id: "cs_00000000-0000-4000-8000-000000000093", name: "Team tracker (simulated)" },
  ["search_issues", "update_issue"],
);

const docs = importedMcpRelease(
  "docs-search",
  "a0b31ba2c188563f".repeat(4),
  "Search the public documentation and read a page without signing in.",
  false,
  "docs",
  "public",
  ["search_docs", "read_page"],
);

const namespacePickerCases = {
  mixed: {
    selected: reports,
    name: "Skills and remote MCP with an API key",
    description:
      "Use the reporting skill on its own or connect the reports server to read team reports.",
    setup:
      "Add reporting-kit. Leave the account empty to use the skill alone, then choose Team reports and load the tools.",
    grant: "Select only read_report.",
  },
  mcp: {
    selected: issues,
    name: "Remote MCP with an API key",
    description: "Connect the issue tracker and select which tools the Codex Agent can call.",
    setup:
      "Add issue-tracker. Check the connection requirement, choose Team tracker and load the tools.",
    grant: "Select only search_issues.",
  },
  public: {
    selected: docs,
    name: "Public MCP without server credentials",
    description:
      "Load public documentation tools without connecting an account and grant access to just one.",
    setup: "Add docs-search. Choose Public (no credentials) for docs, then choose Load tools.",
    grant: "Check that both tools start off. Enable only search_docs.",
  },
  openclaw: {
    selected: docs,
    name: "OpenClaw public MCP with tool approval",
    description:
      "Require human approval when the OpenClaw Gateway calls one public documentation tool.",
    setup: "Add docs-search. Choose Public (no credentials) for docs, then choose Load tools.",
    grant: "Enable only search_docs. Open its Tool policy and choose Every action.",
  },
  rejected: {
    selected: docs,
    name: "Public MCP requires an account",
    description: "Recover when a documentation server rejects public access.",
    setup:
      "Add docs-search. Choose Public (no credentials), then Load tools. Check the server refusal.",
    grant: "Choose Team docs (simulated), load tools again and enable only search_docs.",
  },
};

export function namespacePluginPicker(
  page: "create" | "detail",
  kind: keyof typeof namespacePickerCases,
) {
  const { selected, name, description, setup, grant } = namespacePickerCases[kind];
  const releases = [slackPlugin, reports, issues, ...(selected === docs ? [docs] : [])];
  const credentialSlots = releases.map(({ slot }) =>
    kind === "rejected" && slot === docs.slot
      ? {
          ...slot,
          sources: [
            { id: "cs_00000000-0000-4000-8000-000000000094", name: "Team docs (simulated)" },
          ],
        }
      : slot,
  );
  const capabilities =
    kind === "openclaw" ? importedSkillCapabilities : savedCodexImportCapabilities;
  const save =
    page === "create"
      ? "Choose Done and inspect Plugin selections JSON."
      : "Choose Done and save the plugin selections in the draft.";
  return {
    name,
    pluginCapabilities:
      page === "create" ? importedSkillCapabilities : { ...capabilities, credentialSlots },
    pluginDiscovery: {
      pages: {
        initial: {
          plugins: [
            ...releases.map(({ entry }) => entry),
            ...importedSkillDiscovery.pages.initial.plugins,
          ],
          nextCursor: null,
          credentialSlots,
        },
      },
      ...(kind === "rejected" && { rejectPublicPluginId: docs.entry.id }),
      details: Object.fromEntries(releases.map(({ entry, detail }) => [entry.id, detail])),
    } satisfies Parameters<typeof servePluginDiscovery>[0],
    ...((kind === "public" || kind === "openclaw") && {
      rules: [{ method: "POST", suffix: "/plugins/details", delayMs: 1_200, once: true }],
    }),
    actions: [
      ...(page === "create" ? form : []),
      ...(page === "create" && kind === "openclaw"
        ? [
            { selector: "#agent-harness", value: "openclaw" },
            { selector: "#execution-mode", value: "dedicated" },
          ]
        : []),
      { click: "Configure plugins" },
      { selector: 'button[aria-label="' + selected.entry.name + '"]', click: true },
    ] satisfies StoryAction[],
    description,
    steps: [setup, grant + " " + save],
    gap: "The Namespace, accounts, tools and draft are simulated. No credentials are exchanged and no Agent is deployed.",
  };
}

export const pluginDiscovery = {
  pages: {
    initial: {
      plugins: [...unavailablePlugins, { ...calendarPlugin, tools: null }],
      nextCursor: "demo-page-2",
      setup: pluginSetup,
    },
    "demo-page-2": {
      plugins: pluginCatalog.entries.slice(1, 3).map((entry) => ({ ...entry, tools: null })),
      nextCursor: null,
      setup: pluginSetup,
    },
  },
  details: Object.fromEntries<PluginCatalogEntry>(
    pluginCatalog.entries.map((entry): [string, PluginCatalogEntry] => [entry.remoteId, entry]),
  ),
} satisfies Parameters<typeof servePluginDiscovery>[0];

const savedPluginCatalogPath =
  "/namespaces/ns_00000000-0000-4000-8000-000000000001/agents/agt_00000000-0000-4000-8000-000000000001/plugins";
const savedPluginDiscoveryConflict = {
  method: "POST",
  once: true,
  status: 409,
  code: "RESOURCE_CONFLICT",
  message: "The Agent's plugin credential or catalog changed. Refresh and retry.",
};

export const pluginDiscoveryConflict = {
  actions: [
    { click: "Plugins" },
    { selector: ".plugin-json > summary", click: true },
    {
      selector: "#agent-plugins",
      value: JSON.stringify({ [projectTrackerPlugin.id]: { enabled: true } }, null, 2),
    },
    { click: "Configure plugins" },
    { selector: 'button[aria-label="Calendar"]', click: true },
  ] satisfies readonly StoryAction[],
  // The prefetch succeeds so the picker has tool details to invalidate on refresh.
  catalogRule: { ...savedPluginDiscoveryConflict, path: savedPluginCatalogPath, skip: 1 },
  detailsRule: { ...savedPluginDiscoveryConflict, path: `${savedPluginCatalogPath}/details` },
};

export const pluginDiscoveryAgentDeleting = {
  method: "POST",
  path: savedPluginCatalogPath,
  skip: 1,
  status: 409,
  code: "AGENT_DELETING",
  message: "The requested Agent is being deleted.",
};

export const pluginDetailIdentityRefusal = {
  pages: {
    initial: {
      plugins: [
        { ...projectTrackerPlugin, remoteId: calendarPlugin.remoteId, available: true },
        { ...calendarPlugin, tools: null },
      ],
      nextCursor: null,
      setup: pluginSetup,
    },
  },
  details: { [calendarPlugin.remoteId]: calendarPlugin },
} satisfies Parameters<typeof servePluginDiscovery>[0];
