import type { CeilingScenario } from "../ceiling-fixture.mts";
import type { StoryAction } from "../../story-action.mts";
import type { createFixtureFetch } from "../preview-rules.mts";
import type { ScimFixtureScenario } from "../scim-fixture.mts";

type SettingsRule = Parameters<typeof createFixtureFetch>[0][number];

export type SettingsScenario = ScimFixtureScenario &
  CeilingScenario & {
    actions?: StoryAction[];
    group: "Pages/Settings";
    name: string;
    theme?: string;
    path: "/console/settings";
    description: string;
    serviceKeys?: "populated" | "empty" | "paginated";
    servicePrincipalChoices?: "multiple" | "unavailable";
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

const serviceKeyBase = {
  group: "Pages/Settings",
  path: "/console/settings",
  serviceKeys: "populated",
} as const;

const chooseServiceKeyNamespace = {
  selector: "#service-key-scope",
  value: "ns_00000000-0000-4000-8000-000000000001",
} satisfies StoryAction;
const keyLookup = [chooseServiceKeyNamespace, { click: "Load keys" }] satisfies StoryAction[];

export const settingsScenarios = {
  serviceKeys: {
    ...serviceKeyBase,
    name: "Service API keys",
    description:
      "Issue a simulated service key, download its CLI file, and revoke it from the ServicePrincipal’s key list.",
    actions: keyLookup,
    steps: [
      "Confirm the list shows the saved key’s name, ID, and expiration.",
      "Choose Issue service API key. Enter CI reader and a lifetime of 1 day, then issue the key.",
      "Download the key file, then close the dialog. The key appears in the list and its credential is available only in the download.",
      "Choose Revoke next to CI reader and confirm. The key disappears from the list.",
    ],
  },
  serviceKeysSearch: {
    ...serviceKeyBase,
    name: "Search ServicePrincipals by role",
    servicePrincipalChoices: "multiple",
    description:
      "Choose Engineering, search the direct IAM role names, and select the matching ServicePrincipal.",
    actions: [chooseServiceKeyNamespace],
    steps: ["Search for Reporting, select the remaining match, and load its keys."],
  },
  serviceKeysPaginated: {
    ...serviceKeyBase,
    name: "Load more service API keys",
    serviceKeys: "paginated",
    description: "Continue a simulated list of 51 keys for one ServicePrincipal.",
    actions: keyLookup,
    steps: ["Select Load more keys. Confirm that Automation key 51 appears below key 50."],
  },
  serviceKeysManual: {
    ...serviceKeyBase,
    name: "Enter a ServicePrincipal ID manually",
    servicePrincipalChoices: "unavailable",
    description:
      "The Namespace IAM list is unavailable. Key management can still validate an existing ID.",
    actions: [chooseServiceKeyNamespace],
    steps: ["Paste sp_00000000-0000-4000-8000-000000000002, then choose Load keys."],
  },
  serviceKeysEmpty: {
    ...serviceKeyBase,
    name: "Service API keys empty",
    serviceKeys: "empty",
    description:
      "An authorized ServicePrincipal has no stored keys. The issuance action is available.",
    actions: keyLookup,
  },
  serviceKeysLoading: {
    ...serviceKeyBase,
    name: "Service API keys loading",
    description: "Results and actions wait for the scoped key list.",
    actions: keyLookup,
    rules: [{ path: "/api/auth/service-keys", queryParam: "servicePrincipalId", hold: true }],
  },
  serviceKeysUnavailable: {
    ...serviceKeyBase,
    name: "Service API keys unavailable",
    description: "The first key read fails. Load keys retries the read with the same inputs.",
    actions: keyLookup,
    rules: [
      { path: "/api/auth/service-keys", queryParam: "servicePrincipalId", status: 503, once: true },
    ],
  },
  serviceKeysGrantDenied: {
    ...serviceKeyBase,
    name: "Service API keys permission denied",
    description:
      "An Installation administrator lacks a grant on the ServicePrincipal. The list and actions stay hidden.",
    actions: keyLookup,
    rules: [
      {
        path: "/api/auth/service-keys",
        queryParam: "servicePrincipalId",
        status: 403,
        code: "FORBIDDEN",
        message: "The caller does not hold every grant of the target ServicePrincipal.",
      },
    ],
  },
  settings: {
    group: "Pages/Settings",
    name: "Account",
    path: "/console/settings",
    description:
      "An account card with initials, name and email, and a Session card with Sign out. Administrators can manage simulated SCIM enablement and token issuance, and inspect accepted startup fields or the same values as JSON. Browser preferences includes Appearance and Debug mode, which save locally.",
    steps: [
      "Check that the page has no Namespace selector and that the account card shows initials, name and email.",
      "Turn Debug mode on and off. The sidebar diagnostics follow the switch without adding a URL parameter.",
      "In Directory provisioning, enable SCIM, generate a bearer token, show and copy the simulated token, then close the dialog. Reloading status never reveals it again.",
      "Before expanding any Installation Driver, check that each collapsed summary shows the Driver ID, contribution key and a separate Implementation label. Switch from Fields to JSON and back and confirm the same labels remain visible while the groups stay collapsed.",
      "Check that Sandbox and Credential Proxy appear in separate rows with different Driver IDs. Expand both rows. Sandbox shows its accepted fields and hides sensitive values. The Proxy has no startup fields. Switch to JSON and confirm both rows stay open.",
      "Choose Sign out in the Session card: “Signing out…” appears, then the sign-in page.",
      "Scroll the long page from top to bottom. The account control must stay at the viewport bottom; open it and select Settings without scrolling back. Repeat with Debug mode enabled. At phone width, values fit and the navigation drawer still opens.",
    ],
  },
  settingsAppearance: {
    group: "Pages/Settings",
    name: "Appearance",
    path: "/console/settings",
    theme: "custom",
    description: "Switch between System, Light, and Dark with a custom light and dark palette.",
    steps: [
      "Open Browser preferences and choose Light. Inspect the browser controls, text, and keyboard focus.",
      "Choose Dark, reopen the Appearance menu, and check that every option has readable text on a dark background. Repeat in Light.",
      "Use Reset story and check that Dark is selected. Choose System to follow the device again.",
    ],
  },
  settingsAppearanceStorageUnavailable: {
    group: "Pages/Settings",
    name: "Appearance when storage is blocked",
    path: "/console/settings",
    storageUnavailable: true,
    description: "Apply an appearance when browser storage is unavailable.",
    steps: [
      "Choose Dark or Light. The page changes and explains why the browser could not save it.",
      "Use Reset story. The selector returns to System when there is no stored override.",
    ],
  },
  scimEnabled: {
    group: "Pages/Settings",
    name: "SCIM enabled",
    path: "/console/settings",
    scimState: "enabled",
    description:
      "An enabled directory has an active token and provisions users. Group provisioning starts off. API responses are simulated.",
    steps: [
      "Copy the endpoint and inspect the identity provider details.",
      "Rotate the bearer token, show and copy the simulated value, then close the dialog.",
      "Enable group provisioning. Reload the status and check that group provisioning is on.",
      "Select Disable SCIM. Check that the confirmation warns of account creation and group access at sign-in. Cancel and check that SCIM is still enabled.",
      "Confirm Disable SCIM. The token is inactive and group provisioning is off. Re-enabling SCIM requires a new token.",
    ],
  },
  scimGroupsEnabled: {
    group: "Pages/Settings",
    name: "SCIM groups enabled",
    path: "/console/settings",
    scimState: "groups",
    description: "The directory provisions users and groups. API responses are simulated.",
    steps: [
      "Check that the group provisioning notice explains which access a SCIM group deletion removes.",
      "Disable group provisioning. Check that the notice explains that access continues and the token stays active.",
      "Enable group provisioning. Check the full sync reminder.",
      "Select Disable SCIM. Automatic account creation and group assignment at sign-in stay off in this example. Cancel to keep provisioning.",
    ],
  },
  scimDisabled: {
    group: "Pages/Settings",
    name: "SCIM disabled",
    path: "/console/settings",
    scimState: "disabled",
    description:
      "A disabled directory retains its source. OIDC sign-in follows the configured enrollment rules. API responses are simulated.",
    steps: [
      "Review the warning about existing sessions and recovery before enabling SCIM. Provisioning requires a new token. Group provisioning and sign-in enrollment are off.",
    ],
  },
  scimMissingSource: {
    group: "Pages/Settings",
    name: "SCIM requires a source",
    path: "/console/settings",
    scimState: "missing_source",
    description:
      "SCIM enablement is unavailable until an operator selects a source. The disabled action has a visible accessible reason. API responses are simulated.",
  },
  scimMissingOidc: {
    group: "Pages/Settings",
    name: "SCIM requires OIDC",
    path: "/console/settings",
    scimState: "missing_oidc",
    description:
      "SCIM enablement is unavailable until an operator configures OIDC. The disabled action has a visible accessible reason. API responses are simulated.",
  },
  scimMissingRecovery: {
    group: "Pages/Settings",
    name: "SCIM requires recovery",
    path: "/console/settings",
    scimState: "missing_recovery",
    description:
      "SCIM enablement is unavailable until a working recovery administrator exists. API responses are simulated.",
  },
  scimProviderMismatch: {
    group: "Pages/Settings",
    name: "SCIM provider changed",
    path: "/console/settings",
    scimState: "provider_mismatch",
    description:
      "The provider changed. Administrators can still disable SCIM or revoke the token. Rotation and group enablement require the original provider. API responses are simulated.",
  },
  scimTokenDisplay: {
    group: "Pages/Settings",
    name: "SCIM token display",
    path: "/console/settings",
    scimState: "revoked",
    actions: [
      { selector: "[data-scim-token-action]", click: true },
      { selector: ".scim-token-dialog button[aria-pressed]", click: true },
    ],
    description:
      "The administrator has generated and revealed a synthetic bearer token. Closing the dialog clears the value. This is simulated UI evidence, not credential provisioning proof.",
  },
  scimTokenUnconfirmed: {
    group: "Pages/Settings",
    name: "SCIM token response lost",
    path: "/console/settings",
    scimState: "revoked",
    rules: [{ path: "/api/auth/scim/token/issue", method: "POST", lostAnswer: true, once: true }],
    actions: [{ selector: "[data-scim-token-action]", click: true }],
    description:
      "The simulated API activates a token but loses the response. The page reloads status, never invents or reveals the lost token, and offers rotation for a new value.",
  },
  scimPermissionDenied: {
    group: "Pages/Settings",
    name: "SCIM permission denied",
    path: "/console/settings",
    rules: [{ path: "/api/auth/scim/enable", method: "POST", status: 403, code: "FORBIDDEN" }],
    actions: [{ selector: "[data-scim-toggle]", click: true }],
    description:
      "The simulated API denies a change. The Console checks the unchanged status and explains the refusal.",
  },
  scimConfigurationConflict: {
    group: "Pages/Settings",
    name: "SCIM configuration changed",
    path: "/console/settings",
    scimState: "enabled",
    rules: [
      {
        path: "/api/auth/scim/disable",
        method: "POST",
        status: 409,
        code: "RESOURCE_CONFLICT",
        once: true,
      },
    ],
    actions: [
      { selector: "[data-scim-toggle]", click: true },
      { selector: ".scim-administration dialog .button--danger", click: true },
    ],
    description:
      "A simulated stale-version refusal causes a status reload and asks the administrator to review the latest configuration before another write.",
  },
  scimConfigurationLoading: {
    group: "Pages/Settings",
    name: "SCIM configuration loading",
    path: "/console/settings",
    rules: [{ path: "/api/auth/scim", hold: true }],
    description:
      "The SCIM status read is pending. No enablement or token controls appear before the response. API responses are simulated.",
  },
  scimConfigurationFailure: {
    group: "Pages/Settings",
    name: "SCIM configuration unavailable",
    path: "/console/settings",
    rules: [{ path: "/api/auth/scim", status: 403, code: "FORBIDDEN" }],
    description:
      "The SCIM status read returns 403 while a permissions recheck confirms Installation administration. The section stays visible and offers a reload. API responses are simulated.",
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
