import type { createFixtureFetch } from "../preview-rules.mts";
import type { CeilingScenario } from "../ceiling-fixture.mts";
import type { StoryAction } from "../../story-action.mts";
import type { DriverConfigurationDescriptor } from "@openclaw-enterprise/contracts";
import type { ErrorCode } from "../../../../packages/contracts/src/api/common.ts";

type SettingsRule =
  | (Parameters<typeof createFixtureFetch>[0][number] & {
      path:
        | "/installation/sandbox-network-policy-ceiling"
        | "/installation/sandbox-network-policy-ceiling/validate";
    })
  | ({ path: "/installation/driver-configurations" } & (
      | { data: { configurations: readonly DriverConfigurationDescriptor[] } }
      | { hold: true }
      | { status: number; code?: ErrorCode }
    ))
  | { path: "/api/auth/sign-out"; method: "POST"; status: number };

type SettingsScenario = CeilingScenario & {
  actions?: StoryAction[];
  group: "Pages/Settings";
  name: string;
  path: "/console/settings";
  description: string;
  debugEnabled?: boolean;
  storageUnavailable?: boolean;
  steps?: readonly string[];
  installationModelProvider?: true;
  installationNestedValues?: true;
  installationValuesUnavailable?: true;
  readOnlyPermissionSummary?: true;
  sessionUser?: { id: string; name: string; email: string };
  rules?: readonly SettingsRule[];
};

export const settingsScenarios = {
  settings: {
    group: "Pages/Settings",
    name: "Account",
    path: "/console/settings",
    description:
      "An account card with initials, name and email, and a Session card with Sign out. Administrators can inspect accepted startup fields or the same values as JSON, including redacted sections and an empty object. Browser preferences includes Debug mode, which saves locally.",
    steps: [
      "Check that the page has no Namespace selector and that the account card shows initials, name and email.",
      "Turn Debug mode on and off. The sidebar diagnostics follow the switch without adding a URL parameter.",
      "Before expanding any Installation Driver, check that each collapsed summary shows the Driver ID, contribution key and a separate Implementation label. Switch from Fields to JSON and back and confirm the same labels remain visible while the groups stay collapsed.",
      "Check that Sandbox and Credential Proxy appear in separate rows with different Driver IDs. Expand both rows. Sandbox shows its accepted fields and hides sensitive values. The Proxy has no startup fields. Switch to JSON and confirm both rows stay open.",
      "Choose Sign out in the Session card: “Signing out…” appears, then the sign-in page.",
      "Scroll the long page from top to bottom. The account control must stay at the viewport bottom; open it and select Settings without scrolling back. Repeat with Debug mode enabled. At phone width, values fit and the navigation drawer still opens.",
    ],
  },
  settingsStrandsProxy: {
    group: "Pages/Settings",
    name: "Strands Box Credential Proxy",
    path: "/console/settings",
    description: "Inspect the configured Proxy selector and the ID recorded in Agent revisions.",
    steps: [
      "Find Credential Proxy and read the configured ID, separate Revision Driver ID, and implementation.",
      "Expand Credential Proxy. Switch between Fields and JSON to inspect the empty startup values.",
    ],
    rules: [
      {
        path: "/installation/driver-configurations",
        data: {
          configurations: [
            {
              capability: "credential_proxy",
              driverId: "strands-box-sandbox-stock-model-source-v1",
              configuredDriverId: "strands-box-sandbox",
              implementation: "strands-box",
              scope: "installation",
              key: "startup",
              binding: "installation-startup",
              configurationSchema: { type: "object", additionalProperties: false, properties: {} },
              startupConfiguration: {},
              actions: {},
            },
          ],
        },
      },
    ],
  },
  settingsDebugEnabled: {
    group: "Pages/Settings",
    name: "Debug mode enabled",
    path: "/console/settings",
    debugEnabled: true,
    description:
      "The saved browser preference enables sidebar diagnostics. Turn Debug mode off to hide them.",
  },
  settingsStorageUnavailable: {
    group: "Pages/Settings",
    name: "Browser storage unavailable",
    path: "/console/settings",
    storageUnavailable: true,
    actions: [{ selector: "#settings-debug", click: true }],
    description:
      "A browser that blocks site storage refuses the save. Debug mode stays off and the control shows a recovery message.",
  },
  settingsModelProvider: {
    group: "Pages/Settings",
    name: "Shared model provider",
    path: "/console/settings",
    installationModelProvider: true,
    description:
      "Read the shared Compute provider as Fields and JSON. The same endpoint serves Codex and OpenClaw. These are simulated accepted Installation values; editing remains an operator configuration task.",
    steps: [
      "Expand Compute, then runtime and modelProvider.",
      "Switch to JSON and confirm protocol and baseUrl.",
      "No key or source routing field is present.",
    ],
  },
  settingsDriverNestedValues: {
    group: "Pages/Settings",
    name: "Nested Driver values",
    path: "/console/settings",
    installationNestedValues: true,
    description:
      "A simulated package Driver has nested records, arrays, empty values and a writeOnly field. The API fixture returns its redaction marker, and the production renderer handles the safe JSON without a bundled schema-specific form. The expanded page exercises the shared sidebar beyond one viewport.",
    steps: [
      "Check that the collapsed Configuration summary shows the Driver ID, contribution key and a separate Implementation label. Switch from Fields to JSON and back before expanding it; the labels stay visible and the group stays collapsed.",
      "Expand Configuration. Inspect groups, nested records, false, zero, null, empty arrays and objects, literal markup text, and the hidden value.",
      "Switch to JSON and back to Fields. The values and expanded state remain unchanged.",
      "Scroll to the bottom: the navigation background and profile reach the page bottom. At phone width, open and close the navigation drawer and check that fields fit the viewport.",
    ],
  },
  settingsDriverValuesUnavailable: {
    group: "Pages/Settings",
    name: "Driver values unavailable",
    path: "/console/settings",
    installationValuesUnavailable: true,
    description:
      "These simulated Driver schemas mark the whole startup object writeOnly, so the API omits its values. Each expanded group explains that values are unavailable; schemas are not substituted.",
    steps: ["Expand a Driver and check the unavailable message. No JSON Schema is shown."],
  },
  settingsDriverConfigurationsEmpty: {
    group: "Pages/Settings",
    name: "No Driver configurations",
    path: "/console/settings",
    rules: [{ path: "/installation/driver-configurations", data: { configurations: [] } }],
    description: "Installation discovery succeeds without any selected Driver configurations.",
    steps: ["Check the empty message beneath the Installation Driver configuration heading."],
  },
  settingsDriverConfigurationsLoading: {
    group: "Pages/Settings",
    name: "Driver configuration loading",
    path: "/console/settings",
    rules: [{ path: "/installation/driver-configurations", hold: true }],
    description:
      "Installation discovery is pending. The section shows a loading message until the normal client timeout reports the failed read.",
  },
  settingsDriverConfigurationsFailure: {
    group: "Pages/Settings",
    name: "Driver configuration unavailable",
    path: "/console/settings",
    rules: [{ path: "/installation/driver-configurations", status: 503 }],
    description:
      "Installation discovery fails. The section reports the read failure without exposing values or showing a schema fallback.",
  },
  settingsDriverConfigurationsDenied: {
    group: "Pages/Settings",
    name: "No Installation admin access: no Driver query",
    path: "/console/settings",
    readOnlyPermissionSummary: true,
    description:
      "The account can still use its Account and Session cards. Its permissions say it cannot administer the Installation, so Settings skips the Driver configuration request and leaves out the section.",
  },
  settingsDriverConfigurationsEndpointRefused: {
    group: "Pages/Settings",
    name: "Driver configuration endpoint refused",
    path: "/console/settings",
    rules: [{ path: "/installation/driver-configurations", status: 403, code: "FORBIDDEN" }],
    description:
      "The Driver configuration request returns 403 FORBIDDEN. A permissions recheck confirms that the account can still administer the Installation, so the Driver section stays visible with a refusal alert and no values. The Account and Session cards also remain visible.",
  },
  settingsNameIsEmail: {
    group: "Pages/Settings",
    name: "Account without a display name",
    path: "/console/settings",
    // Sign-in providers that have no display name record the email as the name.
    sessionUser: {
      id: "storybook-operator",
      name: "operator@example.com",
      email: "operator@example.com",
    },
    description:
      "An account whose recorded name is its email address. The account card names it once, by email.",
    steps: [
      "Check that the account card shows the initial O and operator@example.com under Email, with no Name row repeating the address.",
      "Compare Account: a distinct display name still shows under Name.",
    ],
  },
  settingsSignOutFailure: {
    group: "Pages/Settings",
    name: "Sign-out unconfirmed",
    path: "/console/settings",
    rules: [{ path: "/api/auth/sign-out", method: "POST", status: 503 }],
    // The account menu's hidden Sign out comes first in the page, so name the card's button.
    actions: [{ selector: ".settings-sign-out", click: true }],
    description:
      "Sign out from the Session card fails with the session still active: private content stays hidden until revocation can be confirmed.",
    steps: [
      "Choose Retry: it repeats the sign-out and keeps private content hidden until it succeeds.",
    ],
  },
  ceilingEmpty: {
    group: "Pages/Settings",
    name: "Ceiling empty",
    path: "/console/settings",
    ceilingState: "empty",
    description:
      "No additional access is delegated. Add a rule with the shared form, review it, then save. Running access stays unchanged.",
  },
  ceilingLoading: {
    group: "Pages/Settings",
    name: "Ceiling loading",
    path: "/console/settings",
    rules: [{ path: "/installation/sandbox-network-policy-ceiling", hold: true }],
    description:
      "The ceiling read is pending. No editing controls are offered before the saved value is known.",
  },
  ceilingForbidden: {
    group: "Pages/Settings",
    name: "Ceiling forbidden",
    path: "/console/settings",
    rules: [
      { path: "/installation/sandbox-network-policy-ceiling", status: 403, code: "FORBIDDEN" },
    ],
    description:
      "The ceiling read is refused. Mutation controls remain hidden; account and session controls remain usable.",
  },
  ceilingUnavailable: {
    group: "Pages/Settings",
    name: "Ceiling unavailable",
    path: "/console/settings",
    rules: [
      { path: "/installation/sandbox-network-policy-ceiling", networkError: true, once: true },
    ],
    description:
      "The first ceiling read fails. Retry ceiling read loads the saved value without sending a write.",
  },
  ceilingReview: {
    group: "Pages/Settings",
    name: "Ceiling reduction review",
    path: "/console/settings",
    actions: [{ click: "Remove rule" }, { click: "Review changes" }],
    description:
      "Clearing the ceiling requires review and warns about future admission and pending applications. Save ceiling is an explicit action.",
  },
  ceilingSaved: {
    group: "Pages/Settings",
    name: "Ceiling saved",
    path: "/console/settings",
    actions: [{ click: "Remove rule" }, { click: "Review changes" }, { click: "Save ceiling" }],
    description: "A confirmed save advances the version and leaves running access unchanged.",
  },
  ceilingInvalid: {
    group: "Pages/Settings",
    name: "Ceiling invalid draft",
    path: "/console/settings",
    ceilingState: "invalid",
    actions: [
      { click: "Edit rule" },
      {
        selector: '.network-policy-ceiling [aria-label="Destination hostname"]',
        value: "bad..example.org",
      },
      { click: "Review changes" },
    ],
    description:
      "Review reports the server's field error and keeps the invalid draft. Edit the rule to correct it. This fixture fixes the refusal for inspection.",
  },
  ceilingConflict: {
    group: "Pages/Settings",
    name: "Ceiling stale save",
    path: "/console/settings",
    ceilingState: "conflict",
    actions: [{ click: "Remove rule" }, { click: "Review changes" }, { click: "Save ceiling" }],
    description:
      "Another administrator saves first. Load current ceiling retains the draft, sets the newer review baseline, and requires another review before saving.",
  },
  ceilingUncertain: {
    group: "Pages/Settings",
    name: "Ceiling uncertain save",
    path: "/console/settings",
    rules: [
      {
        path: "/installation/sandbox-network-policy-ceiling",
        method: "PUT",
        lostAnswer: true,
        once: true,
      },
    ],
    actions: [{ click: "Remove rule" }, { click: "Review changes" }, { click: "Save ceiling" }],
    description:
      "The simulated save commits and its response is lost. Inspect saved ceiling confirms the matching saved version through a read. No PUT is retried automatically.",
  },
  ceilingPermissionLost: {
    group: "Pages/Settings",
    name: "Ceiling permission lost",
    path: "/console/settings",
    rules: [
      {
        path: "/installation/sandbox-network-policy-ceiling",
        method: "PUT",
        status: 403,
        code: "FORBIDDEN",
      },
    ],
    actions: [{ click: "Remove rule" }, { click: "Review changes" }, { click: "Save ceiling" }],
    description:
      "A refused save retains the draft and removes mutation controls. The operator must restore access before a Settings refresh.",
  },
} satisfies Record<string, SettingsScenario>;
