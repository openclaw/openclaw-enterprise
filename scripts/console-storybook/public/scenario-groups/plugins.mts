import type { PluginFieldsOptions } from "../../../../apps/controller/src/console/agents/plugin-fields.mts";
import type {
  PluginApprovers,
  PluginDesiredSelection,
  PluginDesiredState,
} from "../../../../packages/contracts/src/index.ts";
import type { StoryAction } from "../../story-action.mts";
import { click } from "../create-agent-form-data.mts";
import {
  calendarPlugin,
  googleWorkspaceEntry,
  googleWorkspaceSlots,
  openClawManagedMcp,
  pluginCapabilities,
  pluginCatalog,
  pluginDiscovery,
  pluginSelections,
  pluginSelectionState,
  projectTrackerPlugin,
} from "../plugin-scenario-data.mts";
import type { createFixtureFetch } from "../preview-rules.mts";

type PluginScenario = {
  name: string;
  description: string;
  actions: StoryAction[];
  steps?: string[];
  gap?: string;
  pluginCapabilities?: PluginFieldsOptions["capabilities"];
} & (
  | {
      group: "Components/Plugins";
      component: "plugins";
      pluginCatalog?: PluginFieldsOptions["catalog"];
      pluginSelections?: string;
    }
  | {
      group: "Pages/Agent detail";
      path: string;
      slack: true;
      auth: "oauth";
      agentPlugins: PluginDesiredState;
      agentPluginApprovers: PluginApprovers;
      pluginDiscovery: typeof pluginDiscovery;
      rules?: Parameters<typeof createFixtureFetch>[0];
    }
);

const pluginPreviewGap =
  "Catalog entries, local placeholder logos, and Driver capabilities are passed directly to the production component as Storybook fixtures. These previews do not verify PAT access, plugin availability, or runtime policy enforcement.";

export const pluginsScenarios = {
  pluginsAvailable: {
    group: "Components/Plugins",
    name: "Available catalog",
    component: "plugins",
    actions: [click("Configure plugins")],
    pluginCatalog,
    pluginCapabilities,
    description:
      "Browse a fixture catalog in the production plugin modal. Selecting a plugin opens its policies and a collapsed list of tools.",
    steps: [
      "Review the simulated Calendar and Documents logos. Project tracker’s intentionally missing image falls back to its initial. Choose each plugin to check the same logo or fallback in its detail heading.",
      "Search plugins for Documents, then clear the query and choose Calendar.",
      "Click Add Calendar. Its tool defaults remain omitted until you change them.",
      "Choose Require approval for → Write actions. Reviewer stays separate; choose Human or Automatic review, or inherit the Harness reviewer.",
      "Click Done and confirm toolDefaults.approval is write_actions. New tools inherit this default without needing entries in tools.",
      "Set Destructive tools to Disabled and leave Calendar tools enabled by default on Inherit default policy. Check that the hint is available with the Destructive tools control.",
      "Expand Create event, change a tool setting, then click Done and inspect Plugin selections JSON.",
      "Reopen Configure plugins, click inside its padding, then click the gray backdrop. Only the backdrop closes it; selections remain and focus returns to Configure plugins.",
      "In a frame 1100 px wide or narrower (Components / Dialogs / Plugins (tablet) is 1024 px), the catalog and detail stack: choose Calendar to see only its detail, then Back to plugins to return to the catalog. Wider, both panes show side by side.",
    ],
    gap: pluginPreviewGap,
  },
  pluginsUnavailableReasonPopover: {
    group: "Components/Plugins",
    name: "Unavailable reason popover",
    component: "plugins",
    pluginCatalog,
    pluginCapabilities,
    actions: [
      click("Configure plugins"),
      { selector: 'button[aria-label="Why Team chat is unavailable"]', focus: true },
    ],
    description:
      "Unavailable plugins keep compact rows. The information button opens the Driver's reason and help link without selecting the plugin or changing the list layout.",
    steps: [
      "Open Team chat's information button to review its administrator guidance and Manage workspace plugins link without following the external destination during fixture review.",
      "Press Escape to dismiss the popover while keeping Configure plugins open. Focus the information button and press Enter to reopen it; click outside to dismiss it.",
      "Open the information buttons for Analytics and Archive to compare plan and unsupported-runtime guidance. The list keeps its row heights as each popover opens.",
      "Choose the Team chat row. Its detail pane retains the reason and help link, and Add Team chat stays disabled.",
    ],
    gap: pluginPreviewGap,
  },
  pluginsSelected: {
    group: "Components/Plugins",
    name: "Write approval and tool overrides",
    component: "plugins",
    pluginCatalog,
    pluginCapabilities,
    pluginSelections,
    actions: [
      click("Configure plugins"),
      { selector: 'button[aria-label="Calendar"]', click: true },
    ],
    description:
      "Calendar requires approval for write actions and uses automatic review, with explicit overrides for creating and deleting events. Tool reviewers inherit because this Driver advertises reviewer selection only at the default scope.",
    steps: [
      "Choose Disable all. Check that all three tools have explicit overrides. Calendar still requires approval for write actions and uses automatic review.",
      "Type create into Filter tools one character at a time. Choose Enable matching and clear the filter. Only Create event should be on. Its approval should still be Every action.",
      "Choose Enable all. Filter by delete, choose Disable matching and clear the filter. List events and Create event should stay on.",
      "Compare Create event's ID beneath its title with its key in Plugin selections JSON after Done.",
      "Inspect Require approval for: Write actions is selected. Choose Every action, Provider default, or No additional approval to compare the available scopes.",
      "Tab to Tool policy for Create event and press Enter. Click Tool policy to close it, then click again to reopen it. Its reviewer should show Automatic review. Use Set reviewer for all tools, change Calendar's default reviewer to Human, and check that Create event now shows Human.",
      "Click Done and inspect toolDefaults.approval and toolDefaults.reviewer in Plugin selections JSON.",
      "Choose inheritance to omit the reviewer field without changing default approval or tool overrides.",
      "Use a tool toggle to set enabled or disabled explicitly; Tool policy opens overrides and lets you restore inheritance. Set reviewer for all tools jumps to the plugin default reviewer because this Driver does not support per-tool reviewers.",
    ],
    gap: pluginPreviewGap,
  },
  pluginsUnsupportedToolReviewer: {
    group: "Components/Plugins",
    name: "Unsupported saved tool reviewer",
    component: "plugins",
    pluginCatalog,
    pluginCapabilities,
    pluginSelections: JSON.stringify(
      {
        "codex-plugin:calendar@openai-curated-remote": {
          enabled: true,
          toolDefaults: { approval: "provider_default", reviewer: "auto" },
          tools: { "app_calendar/create_event": { approval: "all_actions", reviewer: "auto" } },
        },
      } satisfies PluginDesiredState,
      null,
      2,
    ),
    actions: [
      click("Configure plugins"),
      { selector: 'button[aria-label="Calendar"]', click: true },
      {
        selector: 'details.plugin-tool-row[data-tool="app_calendar/create_event"] > summary',
        click: true,
      },
    ],
    description:
      "An explicit saved tool reviewer is unsupported when the Driver advertises no per-tool reviewer values, even when it equals the default reviewer. The editor preserves the value without treating it as inherited or enabling new unsupported choices.",
    gap: pluginPreviewGap,
  },
  pluginsUnknownTools: {
    group: "Components/Plugins",
    name: "Tool catalog unavailable",
    component: "plugins",
    pluginCapabilities,
    pluginCatalog: {
      status: "ready",
      entries: [projectTrackerPlugin],
    },
    actions: [
      click("Configure plugins"),
      { selector: 'button[aria-label="Project tracker"]', click: true },
    ],
    description:
      "Project tracker’s intentionally missing logo falls back to its initial in the list and detail. Its unavailable tool metadata remains distinct from a verified empty tool list.",
    gap: pluginPreviewGap,
  },
  pluginsEmpty: {
    group: "Components/Plugins",
    name: "Empty catalog",
    component: "plugins",
    actions: [click("Configure plugins")],
    pluginCapabilities,
    pluginCatalog: { status: "ready", entries: [] },
    description:
      "An empty catalog has an explicit empty state and keeps the JSON editor available.",
    gap: pluginPreviewGap,
  },
  pluginsLoading: {
    group: "Components/Plugins",
    name: "Catalog loading",
    component: "plugins",
    actions: [click("Configure plugins")],
    pluginCapabilities,
    pluginCatalog: { status: "loading" },
    description: "A pending catalog is distinct from a successful empty catalog.",
    gap: pluginPreviewGap,
  },
  pluginsDenied: {
    group: "Components/Plugins",
    name: "Catalog access denied",
    component: "plugins",
    actions: [
      click("Configure plugins"),
      { selector: 'button[aria-label="Available plugins"]', click: true },
    ],
    pluginCapabilities,
    pluginCatalog: {
      status: "error",
      canLoad: true,
      message: "This credential does not have access to the plugin catalog.",
    },
    description:
      "A simulated catalog permission error stays visible while existing configuration remains editable.",
    pluginSelections,
    gap: pluginPreviewGap,
  },
  pluginsError: {
    group: "Components/Plugins",
    name: "Catalog unavailable",
    component: "plugins",
    actions: [click("Configure plugins")],
    pluginCapabilities,
    pluginCatalog: {
      status: "error",
      canLoad: true,
      message: "The plugin catalog could not be loaded. Try again after restoring connectivity.",
    },
    description: "A simulated catalog failure is shown as an error, not a successful empty result.",
    gap: pluginPreviewGap,
  },
  pluginsUnavailable: {
    group: "Components/Plugins",
    name: "Discovery credential required",
    component: "plugins",
    actions: [click("Configure plugins")],
    pluginCapabilities,
    description:
      "The component explains that discovery requires an entered service account token with the Codex harness. The empty list points to Plugin selections JSON for adding a plugin by ID instead of the unavailable Load plugins.",
  },
  pluginsCapabilitiesUnavailable: {
    group: "Components/Plugins",
    name: "Policy capabilities unavailable",
    component: "plugins",
    pluginCatalog,
    pluginSelections,
    actions: [
      click("Configure plugins"),
      { selector: 'button[aria-label="Calendar"]', click: true },
    ],
    description:
      "Without a Driver capability descriptor, saved policies remain visible and policy controls stay disabled. The component does not assume policy support from the catalog.",
    gap: pluginPreviewGap,
  },
  managedGoogleInstall: {
    group: "Components/Plugins",
    name: "Install Google Workspace",
    component: "plugins",
    pluginCapabilities: {
      ...pluginCapabilities,
      driver: { id: "occ-plugin", implementation: "occ/openclaw-plugin" },
      managedMcp: openClawManagedMcp,
      policyScopeByPlugin: { [googleWorkspaceEntry.id]: "tool_human_approval" },
      credentialSlots: googleWorkspaceSlots.map((slot) => ({
        ...slot,
        sources: [{ id: "cs_workspace", name: "Team Workspace (simulated)" }],
      })),
    },
    pluginCatalog: {
      status: "ready",
      entries: [googleWorkspaceEntry],
    },
    actions: [
      click("Configure plugins"),
      { selector: 'button[aria-label="Google Workspace"]', click: true },
      click("Add Google Workspace"),
    ],
    description:
      "Turn on Gmail and Google Drive. Choose Team Workspace for both. Turn off Drive and check that Gmail keeps its account.",
    gap: "Storybook supplies the catalog and capabilities directly. The saved-Agent browser test checks catalog discovery through the Controller.",
  },
  pluginsNativeLimited: {
    group: "Components/Plugins",
    name: "Native Driver with unsupported saved policy",
    component: "plugins",
    pluginCatalog: {
      status: "ready",
      entries: [{ id: "occ-plugin:diffs", name: "Diffs", tools: null }],
    },
    pluginCapabilities: {
      driver: { id: "occ-plugin", implementation: "occ/openclaw-plugin" },
      toolDefaults: { enabled: true, approval: ["provider_default", "none"], reviewer: [] },
      tools: { enabled: true, approval: ["provider_default", "none"], reviewer: [] },
      driverPolicySchema: { type: "object", properties: {}, additionalProperties: false },
    },
    pluginSelections: JSON.stringify(
      {
        "occ-plugin:diffs": {
          enabled: true,
          toolDefaults: { approval: "write_actions" },
        },
      } satisfies PluginDesiredState,
      null,
      2,
    ),
    actions: [click("Configure plugins"), { selector: 'button[aria-label="Diffs"]', click: true }],
    description:
      "The simulated native Driver supports Provider default and No additional approval. Every action and Write actions remain visible but disabled, with an explanation. A saved unsupported choice stays selected until the operator changes it.",
    steps: [
      "Inspect the selected Write actions (unsupported) value and the provider support explanation.",
      "Open Require approval for: Every action and Write actions are visible but disabled.",
      "Click Done and confirm the saved write_actions value remains unchanged. Reopen the modal, choose Provider default or inherit, then inspect the updated JSON.",
    ],
    gap: pluginPreviewGap,
  },
} satisfies Record<string, PluginScenario>;

// Codex offers only Agent-wide approvers. These stories reuse its catalog to show the plugin and
// tool fields that a Driver advertising them (OpenClaw) renders.
const overrideApproverCapabilities = {
  ...pluginCapabilities,
  approvers: { agent: true, plugin: true, tools: true },
};
const overrideApproverGap =
  "This is simulated UI and does not prove runtime approval authorization. The Codex Plugin Driver does not offer plugin or tool approvers; these fixtures enable them on its catalog to preview the fields.";

export function pluginApproverScenarios(draft: string) {
  const calendarId = "codex-plugin:calendar@openai-curated-remote";
  const calendarSelection = structuredClone(pluginSelectionState[calendarId]);
  const overrideSelection = {
    ...calendarSelection,
    tools: {
      ...calendarSelection.tools,
      "app_calendar/create_event": {
        ...calendarSelection.tools["app_calendar/create_event"],
        approvers: [{ channel: "slack", id: "team:TDEMO123:user:UDEMO124" }],
      },
    },
    approvers: [],
  } satisfies PluginDesiredSelection;
  const pluginApproverOverrides = { [calendarId]: overrideSelection };
  const pluginApproverNoneHints = {
    [calendarId]: {
      ...structuredClone(pluginSelectionState[calendarId]),
      approvers: [],
    } satisfies PluginDesiredSelection,
  };
  const pluginApproverPreservedHints = {
    [calendarId]: {
      ...structuredClone(pluginSelectionState[calendarId]),
      approvers: [{ channel: "teams", id: "person-1" }],
    } satisfies PluginDesiredSelection,
  };
  const pluginApproversInherited = {
    group: "Pages/Agent detail",
    name: "Plugin approver inheritance",
    path: draft,
    slack: true,
    auth: "oauth",
    agentPlugins: structuredClone(pluginSelectionState),
    agentPluginApprovers: [{ channel: "slack", id: "team:TDEMO123:user:UDEMO123" }],
    pluginCapabilities: overrideApproverCapabilities,
    pluginDiscovery,
    actions: [
      click("Plugins"),
      click("Configure plugins"),
      { selector: 'button[aria-label="Calendar"]', click: true },
      {
        selector: 'details.plugin-tool-row[data-tool="app_calendar/create_event"] > summary',
        click: true,
      },
    ],
    description:
      "The Agent default has one workspace-qualified Slack user. Calendar inherits that list, and Create event inherits Calendar. Clearing a plugin or tool override restores inheritance.",
    gap: overrideApproverGap,
  } satisfies PluginScenario;
  return {
    pluginApproversInherited,
    savedToolPolicyWhileLoading: {
      ...pluginApproversInherited,
      name: "Tool policy while saved tools load",
      description:
        "Selecting Calendar gives you ten seconds to press Enable plugin, a tool checkbox or a closed policy disclosure before the saved tool names load.",
      actions: [click("Plugins"), click("Configure plugins")],
      rules: [{ suffix: "/plugins/details", method: "POST", delayMs: 10_000 }],
      pluginDiscovery: {
        ...pluginDiscovery,
        details: {
          ...pluginDiscovery.details,
          [calendarPlugin.remoteId]: {
            ...calendarPlugin,
            // Keep the saved rows in place when their names arrive.
            tools: calendarPlugin.tools.filter((tool) =>
              Object.hasOwn(calendarSelection.tools, tool.id),
            ),
          },
        },
      },
      steps: [
        "Try each gesture at 1440 px and 390 px. Select Calendar, then scroll to the tool rows if needed. While Loading tools… is visible and both policies are closed, press and hold the primary mouse button on the app_calendar/create_event label. Keep clear of the enablement switch.",
        "Wait for Create event and Delete event to appear. Release without moving the pointer. Only Create event should open.",
        "Reset story or reload the standalone preview. Select Calendar and press and hold the same tool ID again. When the names appear, move to the Delete event summary with the button still held, then release. Both policies should remain closed.",
        "Reset the story, click Calendar and hold the app_calendar/create_event checkbox while Loading tools… is visible. Follow that checkbox if it moves, then release on the renamed Create event checkbox. Only Create event should turn on. Close without saving.",
        "Reset the story, click Calendar and hold the same checkbox while the tool ID is visible. After the names appear, release outside both checkboxes. Neither override should change. Close without saving.",
        "Reset the story and click Calendar. While app_calendar/create_event is shown, press Tab until its summary has focus and press Enter. Tab past the checkbox to Enable app_calendar/create_event. When Create event appears, the same dropdown should keep focus without a value change. Close without saving.",
        "Reset the story and select Calendar. Open the policy for app_calendar/create_event and Tab to Set reviewer for all tools while the tools load. When Create event appears, the button should keep visible focus. Press Enter to reach Calendar's default reviewer without changing the draft.",
        "Reset the story and select Calendar. While Loading tools… is visible, choose Selected Slack users in Calendar plugin approvers and type Ale in the people picker. When Create event and Delete event appear, check that the picker stays focused with Ale visible, then type x to continue to Alex. Do not select a result. Plugin selections JSON should remain unchanged.",
        "With an input method active, compose a search that matches people. Use the arrow keys and Enter to choose text. No person should be highlighted or added to the draft. Once composition ends, search for Alex and use Down Arrow and Enter to choose the first person.",
        "At 390 × 844 and 1440 × 740, reset and select Calendar with Tab and Enter. Wait for Delete event, then open it with Tab and Enter. Tab to its approvers mode and press End for Selected Slack users. Press Tab once. The empty people search and its full focus outline should be visible without manually scrolling.",
        "At 390 × 700, repeat up to the empty search. When five results appear, press Up Arrow and Enter to select Morgan Lee. Press Tab. Check that the full outline surrounds the results. Press End to scroll to the bottom, then Tab to Next page. Morgan should stay selected.",
        "Reset the story and select Calendar. While Loading tools… is visible, press and hold Enable plugin itself, not a tool switch. After the tools load successfully, release on Enable plugin. Calendar should turn off in the draft. Reset and repeat, dragging away before release. Calendar should stay on. Close without saving.",
      ],
    },
    pluginApproversOverrides: {
      group: "Pages/Agent detail",
      name: "Plugin and tool approver overrides",
      path: draft,
      slack: true,
      auth: "oauth",
      agentPlugins: pluginApproverOverrides,
      agentPluginApprovers: [{ channel: "slack", id: "team:TDEMO123:user:UDEMO123" }],
      pluginCapabilities: overrideApproverCapabilities,
      pluginDiscovery,
      actions: [
        click("Plugins"),
        click("Configure plugins"),
        { selector: 'button[aria-label="Calendar"]', click: true },
        {
          selector: 'details.plugin-tool-row[data-tool="app_calendar/create_event"] > summary',
          click: true,
        },
      ],
      description:
        "Calendar explicitly has no Slack approvers, while Create event overrides it with a different user. The UI distinguishes both from inherited lists.",
      steps: [
        "Change Calendar to Inherit Agent default approvers and inspect Plugin selections JSON.",
        "Search Create event tool approvers people to distinguish the two Alex Chen results by their handles.",
        "Open No Slack approvers hints and Preserved non-Slack approver for the hidden no-approvers sentences.",
      ],
      gap: overrideApproverGap,
    },
    pluginApproversNoneHints: {
      group: "Pages/Agent detail",
      name: "No Slack approvers hints",
      path: draft,
      slack: true,
      auth: "oauth",
      agentPlugins: pluginApproverNoneHints,
      agentPluginApprovers: [{ channel: "slack", id: "team:TDEMO123:user:UDEMO123" }],
      pluginCapabilities: overrideApproverCapabilities,
      pluginDiscovery,
      actions: [
        click("Plugins"),
        click("Configure plugins"),
        { selector: 'button[aria-label="Calendar"]', click: true },
      ],
      description:
        "Calendar starts with an empty approver list on No Slack approvers. The hint says no Slack user can approve and the people picker is hidden. Selected Slack users with that empty list asks for people and shows the picker.",
      steps: [
        "Read Calendar plugin approvers: No Slack user can approve. The people picker is hidden.",
        "Change Calendar plugin approvers to Selected Slack users and leave the list empty. The hint asks you to select people, and the picker is visible.",
        "Change it back to No Slack approvers. The first sentence returns and the picker hides again.",
      ],
      gap: overrideApproverGap,
    },
    pluginApproversPreservedChannel: {
      group: "Pages/Agent detail",
      name: "Preserved non-Slack approver",
      path: draft,
      slack: true,
      auth: "oauth",
      agentPlugins: pluginApproverPreservedHints,
      agentPluginApprovers: [{ channel: "slack", id: "team:TDEMO123:user:UDEMO123" }],
      pluginCapabilities: overrideApproverCapabilities,
      pluginDiscovery,
      actions: [
        click("Plugins"),
        click("Configure plugins"),
        { selector: 'button[aria-label="Calendar"]', click: true },
      ],
      description:
        "Calendar has no Slack approvers and keeps one simulated non-Slack entry. No Slack approvers says no Slack user can approve, names that preserved entry, and hides the people picker. Selected Slack users still counts zero Slack approvers while that entry remains.",
      steps: [
        "Read Calendar plugin approvers: No Slack user can approve. 1 other channel entries are preserved. The people picker is hidden.",
        "Change Calendar plugin approvers to Selected Slack users. The picker is shown, and the hint stays 0 Slack approvers selected because the simulated non-Slack entry remains.",
        "Change it back to No Slack approvers. The preserved-entry sentence returns and the picker hides again. The teams / person-1 entry is fixture data, not a real channel.",
      ],
      gap: overrideApproverGap,
    },
  } satisfies Record<string, PluginScenario>;
}

export function pluginImportScenarios(draft: string) {
  const directory = {
    group: "Pages/Plugins",
    path: "/console/plugins?namespace=ns_00000000-0000-4000-8000-000000000001",
    pluginImport: "admin",
    agentPlugins: {
      "occ-plugin:release-notes@1.2.0": { enabled: true },
      "occ-plugin:slack@1.0.1": { enabled: true },
    },
    additionalAgents: [
      { name: "Release manager", plugins: { "occ-plugin:release-notes@1.2.0": { enabled: true } } },
    ],
    gap: "This preview uses simulated Agents, releases, permissions and marketplace responses.",
    actions: [],
  } as const;
  const namespacePublisher = {
    group: "Pages/Plugins",
    path: "/console/plugins?namespace=ns_00000000-0000-4000-8000-000000000001",
    emptyAgents: true,
    gap: "The fixture simulates package inspection and publication. It does not deploy a worker.",
  } as const;
  const editor = {
    group: "Pages/Agent detail",
    path: draft + "&tab=plugins",
    harnessId: "openclaw",
    agentPlugins: {},
    pluginCapabilities: {
      ...pluginCapabilities,
      driver: { id: "occ-plugin", implementation: "occ/openclaw-plugin" },
      managedMcp: openClawManagedMcp,
    },
    pluginDiscovery: { pages: { initial: { plugins: [], nextCursor: null } }, details: {} },
    gap: "The fixture simulates package inspection, publication and catalog refresh. It does not deploy a worker.",
  };
  return {
    pluginDirectory: {
      ...directory,
      name: "Plugin directory",
      description: "Browse Installation and Engineering plugins together.",
      steps: [
        "Open 3 Agents for Release notes. Follow an Agent link to its saved Plugins tab.",
        "Return and switch to Research. Slack stays visible with no Agents in that Namespace. Switch back to Engineering.",
        "Compare the Release notes logo with the Slack initial. Filter by scope and open Release notes to check its logo, skills and server.",
        "Select Namespace in Scope and search for Slack. Select Clear search. Release notes returns, Scope stays on Namespace, and Search plugins has focus.",
        "Import https://reports.example.com/mcp into the Installation. Preview and publish, then close the dialog and check its scope.",
        "Unpublish the imported release. Confirm the bundled Slack entry is still available.",
      ],
    },
    pluginDirectoryUsage: {
      ...directory,
      name: "Agents using a plugin",
      actions: [click("3 Agents")],
      description: "Choose an Agent to review its saved plugin settings in Engineering.",
    },
    pluginDirectoryUsageLoading: {
      ...directory,
      name: "Loading Agent usage",
      rules: [{ suffix: "/agents", hold: true }],
      description: "Open a plugin while the Agent list loads.",
    },
    pluginDirectoryUsageUnavailable: {
      ...directory,
      name: "Agent list unavailable",
      rules: [{ suffix: "/agents", status: 503, code: "UNAVAILABLE" }],
      description: "Browse releases while Agent usage is unavailable.",
    },
    pluginDirectoryDetails: {
      ...directory,
      name: "Plugin details",
      actions: [click("Release notes")],
      description: "Review publisher details, skill instructions and the MCP server.",
      steps: [
        "Expand Example prompts and review the suggested requests. Check the View source link.",
        "Open release-notes and read its instructions. Choose Back to plugin.",
        "Open issues and choose Discover public tools. Check the three tool names.",
        "Choose Create connection template. Check the prefilled server URL.",
      ],
    },
    pluginDirectoryDetailsUnavailable: {
      ...directory,
      name: "Details unavailable",
      actions: [click("Release notes")],
      rules: [
        {
          suffix: "/plugin-releases/details",
          delayMs: 1200,
          status: 503,
          code: "UNAVAILABLE",
          once: true,
        },
      ],
      description: "Choose Try again to recover from an interrupted detail request.",
    },
    pluginDirectoryMobile: {
      ...directory,
      name: "Plugin directory on a phone",
      mobile: true,
      description: "Open Release notes to check the detail and actions on a narrow screen.",
      steps: [
        "Select Namespace in Scope and search for Slack. Tap Clear search inside the field. Release notes returns and Scope stays on Namespace.",
        "Open Release notes and check its details and actions.",
      ],
    },
    pluginDirectoryImport: {
      ...directory,
      name: "Import plugin",
      actions: [click("Import plugin")],
      description: "Choose a scope and import one or more plugins from a marketplace.",
      steps: [
        "Preview any .tgz file to simulate a marketplace archive, or load https://github.com/example/plugins from GitHub.",
        "Expand weekly-reports. Set Description to weekly-set reports, clear MCP server reports and uncheck weekly-reports. Keep weekly-summary checked.",
        "Expand meeting-notes. Set Description to weekly-set notes, clear summarize-meeting and search for weekly-set.",
        "Replace the meeting-notes description with New notes one character at a time. Press Tab to reach summarize-meeting. Leave it unchecked and click Select all matching without changing the search.",
        "Check for 1 selected. Preview package should show only weekly-reports with weekly-summary. Choose Show all and confirm summarize-meeting and the reports server are still unchecked.",
        "Reset and preview the archive again. Add weekly-set to both descriptions, collapse meeting-notes and search for weekly-set.",
        "Remove weekly-set from the weekly-reports description. Press Tab, then Space to clear weekly-summary. The checkbox keeps focus. Leave the reports server checked.",
        "Press Shift+Tab through Description, Display name, Details and the plugin checkbox. The row disappears only when focus leaves it. Preview the selection and confirm only the reports server is checked.",
        "Repeat from a fresh preview. Click weekly-summary instead of pressing Tab and Space. The checkbox should toggle and keep focus. Click search to leave the row.",
        "Repeat from a fresh preview. After removing weekly-set, stay in the field and scroll to the meeting-notes checkbox. Press and hold it, then release without moving. Only meeting-notes should be checked. Repeat and release elsewhere to cancel.",
        "Reset the story and load the marketplace again. Search for weekly-reports, select it, clear the search and select all available plugins.",
        "Expand weekly-reports, edit its display name and description, and clear the reports server checkbox.",
        "Preview both plugins. Publish and confirm weekly-reports kept its skill and omitted the server.",
      ],
    },
    pluginDirectoryNamespace: {
      ...directory,
      name: "Namespace publisher",
      pluginImport: "namespace",
      observabilityDenied: true,
      description: "Import a plugin for Engineering. Installation entries are read-only.",
    },
    pluginDirectoryReader: {
      ...directory,
      emptyAgents: true,
      name: "Read only",
      pluginImport: "denied",
      observabilityDenied: true,
      description: "Inspect the available releases without permission to publish or remove one.",
    },
    pluginDirectoryEmpty: {
      ...directory,
      name: "Empty",
      emptyPluginDirectory: true,
      description: "Start with no bundled or published plugins.",
    },
    pluginDirectoryLoading: {
      ...directory,
      name: "Loading",
      rules: [{ suffix: "/plugin-releases", hold: true }],
      description: "The directory is loading.",
    },
    pluginDirectoryError: {
      ...directory,
      name: "Load failed",
      rules: [{ suffix: "/plugin-releases", status: 503, code: "UNAVAILABLE", once: true }],
      description: "Recover from a temporary error reading the plugin directory.",
    },
    pluginImport: {
      ...namespacePublisher,
      pluginImport: "namespace",
      observabilityDenied: true,
      name: "Publish a Namespace plugin",
      description:
        "A Namespace publisher can preview and publish a package without access to an Agent.",
      actions: [],
      steps: [
        "In Plugins, check that Engineering is selected, then choose Import plugin. Upload a .tgz file or choose GitHub marketplace and enter https://github.com/example/plugins.",
        "For GitHub, load the marketplace. Check the commit and unavailable external entry. Select weekly-reports, then expand its row to review the prefilled name and description.",
        "Preview the fixture. Review the skill, server URL, excluded hooks, workspace precedence and account setup.",
        "Publish to Namespace and check the publication confirmation.",
        "Switch to MCP server URL. Enter https://reports.example.com/mcp and a display name. Preview, edit the URL and confirm you must preview again before publishing.",
      ],
    },
    pluginImportDenied: {
      ...namespacePublisher,
      pluginImport: "denied",
      name: "Plugin publication permission denied",
      description:
        "The caller can read the Namespace but lacks the Namespace publication grant; the import action is absent.",
      actions: [],
    },
    pluginImportInvalid: {
      ...namespacePublisher,
      pluginImport: "invalid",
      name: "Unsupported plugin archive",
      description: "The fixture rejects inspection and preserves the upload control for retry.",
      actions: [],
    },
    pluginImportAgent: {
      ...editor,
      pluginImport: "admin",
      name: "Select an imported release",
      description:
        "Publish a mixed package, connect a reports account and select the tools to enable.",
      actions: [],
      steps: [
        "Open Import plugin, preview an archive, and publish the simulated release.",
        "Choose Configure plugins and add weekly-reports by name. Choose Reports account, then Load tools.",
        "Choose Enable all and set approval for publish_report to Every action. Filter by read_report and choose Disable matching.",
        "Clear the filter. Check that publish_report remains enabled with Every action selected. Choose Done, then Save plugin selections.",
      ],
    },
  } as const;
}
