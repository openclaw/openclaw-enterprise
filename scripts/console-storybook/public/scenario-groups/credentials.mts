import type {
  AgentCredentialSourceBinding,
  Configuration,
  CredentialSourceResponse,
} from "../../../../packages/contracts/src/index.ts";
import type { agentSaveGap } from "../../../../apps/controller/src/console/agents/list.mts";
import type { StoryAction } from "../../story-action.mts";
import type { configurationValues } from "../configuration-fixture.mts";
import type { createFixtureFetch } from "../preview-rules.mts";
import { click, fillCredentialSource } from "../create-agent-form-data.mts";
import {
  previewCodexPatSource,
  previewModelSources,
  previewReportsReader,
} from "./credential-sources.mts";

const directGrantSources = [
  {
    sourceId: "cs_00000000-0000-4000-8000-000000000021",
    environment: "REPORTS_TOKEN",
  },
  {
    sourceId: "cs_00000000-0000-4000-8000-000000000022",
    environment: "BILLING_TOKEN",
  },
] satisfies AgentCredentialSourceBinding[];

const directTemplateSources: readonly CredentialSourceResponse["data"][] = [
  {
    id: "cs_00000000-0000-4000-8000-000000000021",
    namespaceId: "ns_00000000-0000-4000-8000-000000000001",
    name: "Reports API key",
    type: "static",
    connectionTemplateId: "ctp_00000000-0000-4000-8000-000000000005",
    directCapable: true,
    config: {},
    state: "ready",
    ref: {
      kind: "credential_source",
      namespaceId: "ns_00000000-0000-4000-8000-000000000001",
      id: "cs_00000000-0000-4000-8000-000000000021",
    },
    createdAt: "2026-04-08T12:00:00Z",
  },
  {
    id: "cs_00000000-0000-4000-8000-000000000022",
    namespaceId: "ns_00000000-0000-4000-8000-000000000001",
    name: "Billing API OAuth",
    type: "oauth2-refresh-token",
    connectionTemplateId: "ctp_00000000-0000-4000-8000-000000000003",
    directCapable: true,
    consent: {
      kind: "connection_template",
      version: 1,
      ownerPrincipalId: "storybook-operator",
      oauthClientId: "ccr_00000000-0000-4000-8000-000000000007",
      issuer: "https://identity.example.com",
      tokenUrl: "https://identity.example.com/token",
      clientId: "billing-demo",
      requestedScopes: ["billing.read"],
      grantedScopes: ["billing.read"],
      destinations: [{ host: "billing.example.com", port: 443, path: "/v1/**" }],
    },
    state: "ready",
    ref: {
      kind: "credential_source",
      namespaceId: "ns_00000000-0000-4000-8000-000000000001",
      id: "cs_00000000-0000-4000-8000-000000000022",
    },
    createdAt: "2026-04-08T12:00:00Z",
  },
  previewReportsReader,
  {
    // The API marks a Template it refuses for direct use; the picker omits this Source.
    id: "cs_00000000-0000-4000-8000-000000000093",
    namespaceId: "ns_00000000-0000-4000-8000-000000000001",
    name: "Metrics API key (port 8443)",
    type: "static",
    connectionTemplateId: "ctp_00000000-0000-4000-8000-000000000098",
    directCapable: false,
    config: {},
    state: "ready",
    ref: {
      kind: "credential_source",
      namespaceId: "ns_00000000-0000-4000-8000-000000000001",
      id: "cs_00000000-0000-4000-8000-000000000093",
    },
    createdAt: "2026-04-08T12:00:00Z",
  },
];

type CredentialScenario = Pick<
  Parameters<typeof configurationValues>[0],
  "slack" | "slackOff" | "slackMode" | "slackTokens"
> & {
  group: "Components/Credentials";
  name: string;
  path: string;
  description: string;
  steps?: readonly string[];
  gap?: string;
  actions?: readonly StoryAction[];
  rules?: Parameters<typeof createFixtureFetch>[0];
  deviceAuthorization?: true;
  credentialSources?: readonly AgentCredentialSourceBinding[];
  activeRevisionCredentialSources?: readonly AgentCredentialSourceBinding[];
  initialCredentialSources?: readonly CredentialSourceResponse["data"][];
  credentialWithdrawals?: Readonly<
    Record<
      string,
      {
        state: "pending" | "revoked";
        reason?: string;
        withdrawalInProgress?: boolean;
      }
    >
  >;
  agentPermissionSummary?: NonNullable<Parameters<typeof agentSaveGap>[0]>;
  auth?: "api-source" | "oauth" | "runtime" | "service" | null;
  configurationChangedElsewhere?: boolean | { afterReads: number; values: Configuration["values"] };
  deployed?: boolean;
  harnessGrantMissing?: boolean;
  revokeDeployOnRefresh?: boolean;
  deployGrantsSources?: boolean;
  oauthPending?: boolean;
  oauthPollCreateDenied?: boolean;
  observabilityDenied?: boolean;
  readOnlyPermissionSummary?: boolean;
  slackBindings?: false | "app" | readonly string[];
};

type CredentialDependencies = {
  draft: string;
  reservedConfigurationWrite: Parameters<typeof createFixtureFetch>[0][number];
};

export const credentialsThemeScenario = [
  "themeCredentials",
  "authMissing",
  "Custom missing credentials",
  "custom",
] satisfies [string, keyof ReturnType<typeof credentialsScenarios>, string, "custom"];

export function credentialsOAuthScenarios({ draft }: Pick<CredentialDependencies, "draft">) {
  return {
    authOAuthStartNavigation: {
      group: "Components/Credentials",
      name: "ChatGPT replacement interrupted by navigation (Experimental)",
      path: `${draft}&tab=credentials`,
      deviceAuthorization: true,
      deployed: true,
      auth: "oauth",
      actions: [{ selector: "#harness-auth-method", value: "device_login" }],
      rules: [{ suffix: "/device-authorizations", method: "POST", hold: true }],
      description:
        "Start a replacement sign-in, navigate to Credentials, and return with Back. The saved authentication remains; the unconfirmed replacement cannot start twice.",
    },
    authOAuthStartTabSwitch: {
      group: "Components/Credentials",
      name: "ChatGPT sign-in answered on another tab (Experimental)",
      path: `${draft}&tab=credentials`,
      deviceAuthorization: true,
      deployed: true,
      auth: "oauth",
      actions: [{ selector: "#harness-auth-method", value: "device_login" }],
      oauthPending: true,
      rules: [{ suffix: "/device-authorizations", method: "POST", delayMs: 3000, once: true }],
      description:
        "Start a replacement sign-in and open Configuration within 3 s. The reply arrives while Configuration shows; Credentials keeps it, so returning shows the code and Cancel login. The fixture delays the reply; it does not prove provider persistence.",
    },
    authOAuthPollDenied: {
      group: "Components/Credentials",
      name: "ChatGPT login poll denied (Experimental)",
      path: `${draft}&tab=credentials`,
      deviceAuthorization: true,
      deployed: true,
      auth: "oauth",
      actions: [{ selector: "#harness-auth-method", value: "device_login" }],
      oauthPollCreateDenied: true,
      description:
        "Choose Sign in with OAuth. The first poll refuses Source creation and cancels the attempt. Choose Cancel login, then start a new login after access is restored. The fixture simulates the restored grant.",
    },
    authOAuthStartTabSwitchRefused: {
      group: "Components/Credentials",
      name: "ChatGPT sign-in refused on another tab (Experimental)",
      path: `${draft}&tab=credentials`,
      deviceAuthorization: true,
      deployed: true,
      auth: "oauth",
      actions: [{ selector: "#harness-auth-method", value: "device_login" }],
      rules: [
        {
          suffix: "/device-authorizations",
          method: "POST",
          delayMs: 3000,
          status: 403,
          once: true,
        },
      ],
      description:
        "Start a replacement sign-in and open Configuration within 3 s. The simulated refusal arrives while Configuration shows; returning to Credentials names the missing grants and offers Sign in with OAuth again.",
    },
    authOAuthRestartTabSwitch: {
      group: "Components/Credentials",
      name: "ChatGPT sign-in restarted on another tab (Experimental)",
      path: `${draft}&tab=credentials`,
      deviceAuthorization: true,
      deployed: true,
      auth: "oauth",
      actions: [{ selector: "#harness-auth-method", value: "device_login" }],
      oauthPending: true,
      rules: [
        { suffix: "/device-authorizations", method: "POST", delayMs: 3000, skip: 1, once: true },
      ],
      description:
        "Start a replacement sign-in, choose Cancel login, then start again and open Configuration within 3 s. The second reply arrives while Configuration shows; Credentials keeps it, so returning shows the code. The fixture delays the reply; it does not prove provider persistence.",
    },
    authOAuthReconnect: {
      group: "Components/Credentials",
      name: "Explicit ChatGPT credential replacement (Experimental)",
      path: `${draft}&tab=credentials`,
      deviceAuthorization: true,
      deployed: true,
      auth: "oauth",
      actions: [{ selector: "#harness-auth-method", value: "device_login" }],
      credentialSources: [
        { sourceId: "cs_00000000-0000-4000-8000-000000000028" },
        { sourceId: "cs_00000000-0000-4000-8000-000000000011" },
      ],
      description:
        "Sign in and save a replacement explicitly. The Agent replaces its prior Harness source binding and retains unrelated tool bindings; deployment remains separate.",
      steps: [
        "Sign in with OAuth, wait for the simulated ready status, then Save authentication source.",
        "Inspect the PATCH: credentialSources keeps the tool entry, removes the old Harness entry, and adds the new Harness source once.",
      ],
    },
  } satisfies Record<string, CredentialScenario>;
}

export function credentialsScenarios({
  draft,
  reservedConfigurationWrite,
}: CredentialDependencies) {
  return {
    credentials: {
      group: "Components/Credentials",
      name: "Model authentication",
      path: `${draft}&tab=credentials`,
      description:
        "The saved harness authentication source can be reviewed or changed before deployment.",
    },
    credentialsExistingSource: {
      group: "Components/Credentials",
      name: "Existing Credential Source",
      path: `${draft}&tab=credentials`,
      auth: "api-source",
      description:
        "The Agent retains its saved static Credential Source. ChatGPT sign-in is a separate optional replacement, not the current Source's authentication type.",
      steps: [
        "Confirm Authentication source shows Credential Source and no device-login guidance appears. Select ChatGPT OAuth to review the separate replacement flow.",
      ],
    },
    credentialsSourceCreateRefused: {
      group: "Components/Credentials",
      name: "Model Credential Source creation refused",
      path: `${draft}&tab=credentials`,
      rules: [{ suffix: "/credential-sources", method: "POST", status: 403 }],
      actions: [
        { selector: "#harness-auth-method", value: "api_key" },
        { selector: "#harness-auth-existing-source", focus: true, value: "new" },
        ...fillCredentialSource("New model credential", "dummy-story-credential"),
        click("Create Source"),
      ],
      description:
        "The simulated Source create request is refused. The editor keeps the entered name and offers the user a way to select an existing Source; no Agent binding is saved.",
      gap: "The refusal is simulated. The API authorizes Source creation separately.",
    },
    credentialsUpdateDenied: {
      group: "Components/Credentials",
      name: "Model authentication, viewer cannot update the Agent",
      path: `${draft}&tab=credentials`,
      readOnlyPermissionSummary: true,
      description:
        "The permission answer denies Agent update, so Save authentication source and its fields are disabled, and the note names the grant to ask for.",
      steps: [
        "Tab to Authentication source, Model credential and Save authentication source. Each takes focus and looks unavailable. The fields and Save are described by their permission notes. Enter, Space, a click, an arrow key or typing changes nothing.",
      ],
      gap: "The permission answer is simulated; the API still authorizes every save.",
    },
    credentialsSourcesOperateDenied: {
      group: "Components/Credentials",
      name: "Model authentication, editor cannot operate a bound source",
      path: `${draft}&tab=credentials`,
      agentPermissionSummary: {
        update: true,
        deploy: true,
        operate: true,
        interact: true,
        delete: true,
        administer: true,
        configurationUpdate: true,
        configurationRead: true,
        configurationSecretsOperate: true,
        configurationSecretsOperateDeniedBindings: [],
        agentSourcesOperate: false,
        deployGrantsSources: true,
        sandboxPolicyRead: false,
        readLogs: true,
      },
      description:
        "The permission answer allows Agent update but not operate on every Credential Source the Agent and its Configuration bind, which each Agent update checks. Save authentication source and its fields are disabled, and the note names the missing grant. Plugins and repository access saves show the same note.",
      gap: "The permission answer is simulated; the API still authorizes every save.",
    },
    credentialsIssuedSourceOperateDenied: {
      group: "Components/Credentials",
      name: "Model authentication, editor cannot operate the issued account Source",
      path: `${draft}&tab=credentials`,
      auth: "service",
      agentPermissionSummary: {
        update: true,
        deploy: true,
        operate: true,
        interact: true,
        delete: true,
        administer: true,
        configurationUpdate: true,
        configurationRead: true,
        configurationSecretsOperate: true,
        configurationSecretsOperateDeniedBindings: [],
        agentSourcesOperate: false,
        deployGrantsSources: true,
        sandboxPolicyRead: false,
        readLogs: true,
      },
      description:
        "The Agent uses a Source enrolled from a ChatGPT service account. Agent updates require ordinary Source operate permission.",
      gap: "The permission answer is simulated; the API still authorizes every save.",
    },
    credentialsSlack: {
      group: "Components/Credentials",
      name: "Slack tokens missing",
      path: `${draft}&tab=credentials`,
      slack: true,
      slackBindings: false,
      description:
        "Both Slack token bindings are empty and required before a Slack-enabled draft can deploy.",
    },
    credentialsSlackOtherKeys: {
      group: "Components/Credentials",
      name: "Slack tokens on other keys",
      path: `${draft}&tab=credentials`,
      slack: true,
      slackTokens: {
        appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
        botToken: "${ACME_SLACK_BOT}",
      },
      slackBindings: ["SLACK_APP_TOKEN"],
      description:
        "The bot token reads ACME_SLACK_BOT. The Credentials tab offers a Source picker for that exact key, and deployment waits until it is bound.",
    },
    credentialsSlackHttp: {
      group: "Components/Credentials",
      name: "Slack HTTP mode, bot token only",
      path: `${draft}&tab=credentials`,
      slack: true,
      slackMode: "http",
      slackTokens: { botToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" } },
      slackBindings: ["SLACK_BOT_TOKEN"],
      description:
        "HTTP mode reads no app token, so the tab offers only the Slack bot token picker, and Deploy is available while it is bound.",
    },
    credentialsSlackReader: {
      group: "Components/Credentials",
      name: "Slack Sources, viewer can only read",
      path: `${draft}&tab=credentials`,
      slack: true,
      readOnlyPermissionSummary: true,
      description:
        "The viewer can read the saved Slack Source bindings but cannot edit the Configuration. Each unavailable selector remains in the keyboard Tab order and names that editing restriction.",
      steps: [
        "Tab to Slack app token and Slack bot token. Each selector receives focus and is described by the Configuration read-only reason.",
        "Press an arrow key or Enter. The saved Source selection does not change, and Save channel credentials is not offered.",
      ],
      gap: "This preview simulates the permission answer and Source metadata; it does not prove API authorization or credential delivery.",
    },
    credentialsSlackSwappedKeys: {
      group: "Components/Credentials",
      name: "Slack credential roles use swapped environment keys",
      path: `${draft}&tab=credentials`,
      slack: true,
      slackTokens: {
        appToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" },
        botToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
      },
      description:
        "The app setting reads SLACK_BOT_TOKEN and the bot setting reads SLACK_APP_TOKEN. The Source selectors show the exact environment keys instead of assigning the wrong app or bot role to either binding.",
      gap: "This preview simulates Source metadata and Configuration values; it does not validate token roles with Slack.",
    },
    credentialsSlackSourceOperateDenied: {
      group: "Components/Credentials",
      name: "Slack Credential Source operate denied",
      path: `${draft}&tab=credentials`,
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
        { selector: "#runtime-slack-app-token", value: "cs_00000000-0000-4000-8000-000000000043" },
        click("Save channel credentials"),
      ],
      description:
        "The simulated Configuration save refuses exact operate on the selected Source. The existing binding remains saved and the replacement remains an unsaved choice.",
      gap: "This preview simulates the refusal; it does not prove the backend authorization boundary.",
    },
    credentialsSlackStored: {
      group: "Components/Credentials",
      name: "Slack tokens stored",
      path: `${draft}&tab=credentials`,
      slack: true,
      description:
        "Readable Credential Source names show existing bindings. The console does not retrieve stored token values.",
      steps: [
        "Tab to Save channel credentials. It takes focus, looks unavailable and is described by No channel credential changes to save.; Enter submits nothing.",
      ],
    },
    credentialsSlackReplacement: {
      group: "Components/Credentials",
      name: "Slack token switch",
      path: `${draft}&tab=credentials`,
      slack: true,
      revokeDeployOnRefresh: true,
      actions: [
        { selector: "#runtime-slack-app-token", value: "cs_00000000-0000-4000-8000-000000000043" },
      ],
      description:
        "A different app Credential Source is selected but not saved. Deploy would use the saved Credential Source, not the one shown in the picker.",
      steps: [
        "Deploy new version is disabled. Choose the saved Slack app token again; Deploy becomes available without a save.",
        "Choose the Slack backup token, then Save channel credentials. Deploy becomes available when the save succeeds. Switch to another window and return. The saved confirmation now names someone who can deploy.",
      ],
    },
    credentialsSlackMemberNoGrant: {
      group: "Components/Credentials",
      name: "Slack Source save without deploy grants",
      path: `${draft}&tab=credentials`,
      slack: true,
      actions: [
        { selector: "#runtime-slack-app-token", value: "cs_00000000-0000-4000-8000-000000000043" },
      ],
      observabilityDenied: true,
      agentPermissionSummary: {
        update: true,
        deploy: false,
        operate: true,
        interact: true,
        delete: true,
        administer: false,
        configurationUpdate: true,
        configurationRead: true,
        configurationSecretsOperate: true,
        configurationSecretsOperateDeniedBindings: [],
        agentSourcesOperate: true,
        deployGrantsSources: false,
        sandboxPolicyRead: false,
        readLogs: true,
      },
      description:
        "A member can replace Slack Sources but cannot deploy. Deployment cannot add grants on this Installation.",
      steps: [
        "Select Save channel credentials. The message identifies the Installation administrator who can grant access.",
      ],
    },
    credentialsSaveProvisioningReserved: {
      group: "Components/Credentials",
      name: "Credential Source choices after a refused save",
      path: `${draft}&tab=credentials`,
      slack: true,
      rules: [reservedConfigurationWrite],
      actions: [
        { selector: "#runtime-slack-app-token", value: "cs_00000000-0000-4000-8000-000000000043" },
      ],
      description:
        "Provisioning has reserved the Configuration. The app token selection is an unsaved choice, not a new binding.",
      steps: [
        "Press Save channel credentials. The Console explains why the Configuration cannot be saved.",
        "The unsaved choice stays selected and Deploy stays disabled. Choose the saved Slack app token again to make Deploy available; no retry or reload is needed.",
      ],
    },
    credentialsSaveChannelRefused: {
      group: "Components/Credentials",
      name: "Channel credential save refused for a channel setting",
      path: `${draft}&tab=credentials`,
      slack: true,
      rules: [
        {
          path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/configurations/cfg_00000000-0000-4000-8000-000000000001",
          method: "PATCH",
          status: 400,
          code: "INVALID_REQUEST",
          message:
            "Configuration setting channels.slack.botToken holds a SecretRef the Slack Channel Driver cannot read: use an env SecretRef with provider default, or one whole ${NAME}, bound in secretBindings.",
        },
      ],
      actions: [
        { selector: "#runtime-slack-app-token", value: "cs_00000000-0000-4000-8000-000000000043" },
      ],
      description:
        "The stored Configuration holds a Slack token form that save now refuses, so saving channel credentials, which resends the stored values, is refused for that setting.",
      gap: "The refusal is simulated; the API refuses the stored form on the bundled Kubernetes Compute.",
      steps: [
        "Press Save channel credentials. The Console shows the API's message, which names the setting, and says to fix it in the Configuration JSON on the Configuration tab.",
      ],
    },
    credentialsSaveConflict: {
      group: "Components/Credentials",
      name: "Credential Source choices after a conflict",
      path: `${draft}&tab=credentials`,
      slack: true,
      rules: [
        {
          ...reservedConfigurationWrite,
          message: "The requested platform resource already exists.",
        },
      ],
      actions: [
        { selector: "#runtime-slack-app-token", value: "cs_00000000-0000-4000-8000-000000000043" },
      ],
      description:
        "A save meets a generic conflict. The Console explains that the Credential Source choices conflict with saved state, without claiming a duplicate or a stale generation.",
      steps: [
        "Press Save channel credentials. The backup token stays selected, Deploy stays disabled, and no second save is sent. The message does not say the Secret already exists or offer Reload draft.",
        "Choose the saved Slack app token again. Deploy becomes available; no deployment or second save is needed.",
      ],
    },
    credentialsSlackCarried: {
      group: "Components/Credentials",
      name: "Slack token choice carried through a conflict",
      path: `${draft}&tab=credentials`,
      slack: true,
      configurationChangedElsewhere: true,
      actions: [
        { selector: "#runtime-slack-app-token", value: "cs_00000000-0000-4000-8000-000000000043" },
        click("Save channel credentials"),
        click("Reload draft"),
      ],
      description:
        "Another browser saved this Configuration first. Reload draft reapplies the chosen app Source over the reread bindings. The notice remains after Source discovery confirms the selection and clears when you change it.",
    },
    credentialsSlackSigningSecretMissing: {
      group: "Components/Credentials",
      name: "Slack signing secret without a binding",
      path: `${draft}&tab=credentials`,
      slack: true,
      slackTokens: {
        appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
        botToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" },
        signingSecret: "${SLACK_SIGNING_SECRET}",
      },
      description:
        "The app and bot Source bindings are saved. Select a ready static Credential Source for the additional SLACK_SIGNING_SECRET key before saving channel credentials and deploying.",
    },
    credentialsSavePending: {
      group: "Components/Credentials",
      name: "Channel credential save pending",
      path: `${draft}&tab=credentials`,
      slack: true,
      rules: [
        {
          path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/configurations/cfg_00000000-0000-4000-8000-000000000001",
          method: "PATCH",
          hold: true,
          once: true,
        },
      ],
      actions: [
        { selector: "#runtime-slack-app-token", value: "cs_00000000-0000-4000-8000-000000000043" },
        click("Save channel credentials"),
      ],
      description:
        "Saving and deployment stay blocked while the channel Credential Source binding save is pending. After the 15-second timeout, select Reload draft and inspect the saved app token binding before retrying.",
    },
    credentialsSaveUnknown: {
      group: "Components/Credentials",
      name: "Channel credential save outcome unknown",
      path: `${draft}&tab=credentials`,
      slack: true,
      rules: [
        {
          path: "/namespaces/ns_00000000-0000-4000-8000-000000000001/configurations/cfg_00000000-0000-4000-8000-000000000001",
          method: "PATCH",
          status: 503,
          once: true,
        },
      ],
      actions: [
        { selector: "#runtime-slack-app-token", value: "cs_00000000-0000-4000-8000-000000000043" },
      ],
      description:
        "Press Save channel credentials to simulate an uncertain save. Select Reload draft and inspect the saved app token binding before deploying or retrying; the Console does not retry automatically.",
    },
    credentialsSlackPartial: {
      group: "Components/Credentials",
      name: "One Slack token missing",
      path: `${draft}&tab=credentials`,
      slack: true,
      slackBindings: "app",
      description:
        "The app token is already bound; the missing bot token remains empty and required.",
    },
    authenticationNavigation: {
      group: "Components/Credentials",
      name: "Keep authentication choices",
      path: `${draft}&tab=credentials`,
      auth: null,
      actions: [
        { selector: "#harness-auth-method", value: "api_key" },
        { selector: "#harness-auth-existing-source", value: previewModelSources[0].id },
      ],
      description:
        "Authentication method and existing source references survive navigation. Reload authentication source discards the choice.",
      steps: [
        "Switch to Configuration and back to Credentials.",
        "Open Namespaces and return. Reload authentication source to restore saved settings.",
      ],
      gap: "Simulated Source metadata, not provider authentication proof.",
    },
    authMissing: {
      group: "Components/Credentials",
      name: "No authentication source",
      path: `${draft}&tab=credentials`,
      auth: null,
      description: "Select a source before deployment.",
      gap: "The model picker accepts a saved compatible Source or creates a new write-only static Source. It never reads credential values back.",
    },
    authApiKeySwitch: {
      group: "Components/Credentials",
      name: "API key Source switch",
      path: `${draft}&tab=credentials`,
      initialCredentialSources: previewModelSources,
      actions: [{ selector: "#harness-auth-existing-source", value: previewModelSources[1].id }],
      description: "The picker shows Source names and stages a different ready model Source.",
    },
    authSourceReplacement: {
      group: "Components/Credentials",
      name: "Replace model Source",
      path: `${draft}&tab=credentials`,
      initialCredentialSources: [previewCodexPatSource],
      actions: [
        { selector: "#harness-auth-method", value: "codex_pat" },
        { selector: "#harness-auth-existing-source", value: previewCodexPatSource.id },
      ],
      description:
        "Save the selected Codex PAT Source. The managed Proxy flow then checks the Agent's exact Source grant; saving does not establish model readiness.",
      steps: [
        "Select Save authentication source. The request log shows the canonical Agent PATCH and, when needed, the managed Agent access grant.",
      ],
    },
    authSourceGrantDenied: {
      group: "Components/Credentials",
      name: "Authentication saved, grant denied",
      path: `${draft}&tab=credentials`,
      harnessGrantMissing: true,
      revokeDeployOnRefresh: true,
      rules: [{ suffix: "/iam/access-bindings", method: "POST", status: 403, once: true }],
      actions: [click("Save authentication source")],
      description:
        "The managed Proxy binding is saved, but the exact Agent Source grant is refused. Retry credential access retries the grant without another Agent PATCH.",
      steps: [
        "Switch to another window and return. Check that the receipt names someone who can deploy and still offers Retry and Reload.",
      ],
    },
    authSourceGrantMissing: {
      group: "Components/Credentials",
      name: "Authentication Source without an Agent grant",
      path: `${draft}&tab=credentials`,
      harnessGrantMissing: true,
      revokeDeployOnRefresh: true,
      description:
        "An Installation administrator opens a managed Proxy Agent whose saved Source has no exact Agent grant. Deploy can grant access. Save authentication source grants it immediately.",
      steps: [
        "Check that the warning suggests deployment. Switch to another window and return. The fixture revokes Deploy on the next permission read. Check that the warning now suggests asking someone who can deploy, then select Save authentication source and check that the warning clears.",
      ],
    },
    authSourceGrantParked: {
      group: "Components/Credentials",
      name: "Parked authentication grant",
      path: `${draft}&tab=credentials`,
      harnessGrantMissing: true,
      deployGrantsSources: false,
      rules: [
        { suffix: "/iam/roles", delayMs: 4000 },
        { suffix: "/iam/access-bindings", delayMs: 4000 },
      ],
      actions: [
        { selector: "#harness-auth-method" },
        click("Configuration"),
        click("Credentials"),
        { selector: 'p.status[data-tone="warning"][role="alert"]' },
      ],
      description:
        "An administrator returns to Credentials after a delayed managed Proxy grant read. The warning remains attached to the same saved Source.",
      steps: [
        "Check that Deploy remains available and its status asks an Installation administrator to grant access.",
      ],
      gap: "The IAM delay is simulated.",
    },
    authSourceGrantMemberAtDeploy: {
      group: "Components/Credentials",
      name: "Member authentication saved, access granted at deployment",
      path: `${draft}&tab=credentials`,
      observabilityDenied: true,
      revokeDeployOnRefresh: true,
      initialCredentialSources: [previewCodexPatSource],
      actions: [
        { selector: "#harness-auth-method", value: "codex_pat" },
        { selector: "#harness-auth-existing-source", value: previewCodexPatSource.id },
        click("Save authentication source"),
      ],
      description:
        "A member saves a compatible Source for a managed Proxy Agent without probing IAM. Deployment grants the Agent access to Sources the member can operate.",
      steps: [
        "Check the request log for the Agent PATCH and no IAM request. Switch to another window and return. The receipt now identifies someone who can deploy.",
      ],
    },
    authSaveRefused: {
      group: "Components/Credentials",
      name: "Authentication save refused",
      path: `${draft}&tab=credentials`,
      initialCredentialSources: [previewCodexPatSource],
      rules: [
        {
          suffix: "/agents/agt_00000000-0000-4000-8000-000000000001",
          method: "PATCH",
          status: 403,
          code: "FORBIDDEN",
        },
      ],
      actions: [
        { selector: "#harness-auth-method", value: "codex_pat" },
        { selector: "#harness-auth-existing-source", value: previewCodexPatSource.id },
        click("Save authentication source"),
      ],
      description: "The simulated Agent update is refused and the feedback takes focus.",
    },
    authSourceGrantLoading: {
      group: "Components/Credentials",
      name: "Checking model Source access",
      path: `${draft}&tab=credentials`,
      harnessGrantMissing: true,
      rules: [{ suffix: "/iam/access-bindings", method: "POST", hold: true }],
      actions: [click("Save authentication source")],
      description:
        "The managed Proxy binding is saved while its exact Agent Source grant is pending.",
    },
    authSaveHoldsNavigation: {
      group: "Components/Credentials",
      name: "Authentication save holds navigation",
      path: `${draft}&tab=credentials`,
      rules: [
        {
          suffix: "/agents/agt_00000000-0000-4000-8000-000000000001",
          method: "PATCH",
          delayMs: 3600,
        },
      ],
      actions: [
        click("Save authentication source"),
        { selector: 'a[data-nav="agents"]', click: true },
      ],
      description:
        "The story selects Save authentication source, then Agents in the sidebar. The page stays, and a note in the authentication form says why until the simulated save answers 3.6 s later.",
      steps: [
        "While the note “This page stays open until the authentication save finishes.” shows, select ← Agents or choose another Namespace. The page and selected Namespace stay the same. Reset the story to try again.",
        "When the save answers, the note goes; Agents in the sidebar now leaves.",
      ],
    },
    authSaveUnknown: {
      group: "Components/Credentials",
      name: "Authentication save unknown",
      path: `${draft}&tab=credentials`,
      rules: [
        {
          suffix: "/agents/agt_00000000-0000-4000-8000-000000000001",
          method: "PATCH",
          status: 503,
        },
      ],
      actions: [click("Save authentication source")],
      description:
        "An unavailable save response requires Refresh to inspect persisted state before another save or grant attempt.",
    },
    authRuntime: {
      group: "Components/Credentials",
      name: "Operator-managed authentication",
      path: `${draft}&tab=credentials`,
      auth: "runtime",
      description:
        "The operator configures runtime credentials. The console cannot validate provider login or model readiness.",
    },
    authService: {
      group: "Components/Credentials",
      name: "Issued ChatGPT service account Source",
      path: `${draft}&tab=credentials`,
      auth: "service",
      description:
        "The issued account identifies a stored Codex PAT Source. Select that Source explicitly for the Agent; issuance remains outside the Console.",
    },
    credentialsDirectEmpty: {
      group: "Components/Credentials",
      name: "Direct API credentials, empty Namespace",
      path: `${draft}&tab=credentials`,
      initialCredentialSources: [],
      actions: [click("Add API credential")],
      description:
        "No ready template-associated Credential Sources exist in this Namespace. Adding a row displays the empty-inventory guidance while keeping validation intact.",
    },
    credentialsDirectIneligible: {
      group: "Components/Credentials",
      name: "Direct API credentials, no attachable Source",
      path: `${draft}&tab=credentials`,
      initialCredentialSources: directTemplateSources.filter(
        (source) => "directCapable" in source && source.directCapable === false,
      ),
      actions: [click("Add API credential")],
      description:
        "The Namespace has one ready template-associated Credential Source, and the API marks its Template as not usable for a direct binding (directCapable: false). The picker leaves it out and says that none of the readable Sources can be attached directly.",
      steps: [
        "Read the status under the editor. Confirm it says that none of the ready template-associated Credential Sources readable in this Namespace can be attached directly, not that none exist.",
        "Open the Credential Source picker in the new row. Confirm its only option is Choose a Credential Source and that Metrics API key (port 8443) is not offered.",
      ],
    },
    credentialsDirectAttached: {
      group: "Components/Credentials",
      name: "Direct API credentials, editor and active withdrawal",
      path: `${draft}&tab=credentials`,
      deployed: true,
      initialCredentialSources: directTemplateSources,
      credentialSources: [
        {
          sourceId: "cs_00000000-0000-4000-8000-000000000021",
          environment: "REPORTS_TOKEN",
        },
      ],
      description:
        "Shows attached direct API credentials on the draft editor alongside the active deployment withdrawal panel. Unsaved direct edits survive saving Harness Authentication, and Withdraw opens a confirmation dialog before calling POST .../withdraw.",
      steps: [
        "Switch Reports API key to Reports reader. Check the Google service account email. Save direct API credentials and confirm that the active revision still lists Reports API key. Reset the story.",
        "Edit REPORTS_TOKEN without saving, then select Save authentication source. Confirm the unsaved direct API credential edit stays in the editor.",
        "Select Withdraw on REPORTS_TOKEN and confirm in the dialog. Confirm the status transitions from Active to Pending against the simulated API.",
      ],
    },
    credentialsDirectMember: {
      group: "Components/Credentials",
      name: "Member Direct API credential save",
      path: `${draft}&tab=credentials`,
      observabilityDenied: true,
      revokeDeployOnRefresh: true,
      initialCredentialSources: directTemplateSources,
      credentialSources: [
        { sourceId: "cs_00000000-0000-4000-8000-000000000021", environment: "REPORTS_TOKEN" },
      ],
      description:
        "A member saves a Direct API credential binding before losing Deploy permission.",
      steps: [
        "Edit the environment variable and select Save direct API credentials. Switch to another window and return. Check the saved variable and the updated deployment advice.",
      ],
    },
    credentialsDirectLoading: {
      group: "Components/Credentials",
      name: "Direct API credentials, loading Source list and withdrawal status",
      path: `${draft}&tab=credentials`,
      deployed: true,
      initialCredentialSources: directTemplateSources,
      credentialSources: [
        {
          sourceId: "cs_00000000-0000-4000-8000-000000000021",
          environment: "REPORTS_TOKEN",
        },
      ],
      rules: [
        { suffix: "/credential-sources", method: "GET", hold: true },
        { suffix: "/withdrawal", method: "GET", hold: true },
      ],
      description:
        "Credential Source catalog and active withdrawal status reads are in flight. The editor shows loading status and the withdrawal badge stays Checking… until answers land.",
    },
    credentialsDirectDenied: {
      group: "Components/Credentials",
      name: "Direct API credentials, permission denied",
      path: `${draft}&tab=credentials`,
      readOnlyPermissionSummary: true,
      credentialSources: [
        {
          sourceId: "cs_00000000-0000-4000-8000-000000000021",
          environment: "REPORTS_TOKEN",
        },
      ],
      rules: [{ suffix: "/credential-sources", method: "GET", status: 403 }],
      description:
        "A read-only viewer cannot update the Agent or list Namespace Credential Sources. Direct API credential inputs and Save are disabled, and the read refusal alert is shown.",
    },
    credentialsDirectError: {
      group: "Components/Credentials",
      name: "Direct API credentials, validation and withdrawal status error",
      path: `${draft}&tab=credentials`,
      deployed: true,
      initialCredentialSources: directTemplateSources,
      credentialSources: [
        {
          sourceId: "cs_00000000-0000-4000-8000-000000000021",
          environment: "REPORTS_TOKEN",
        },
      ],
      rules: [{ suffix: "/withdrawal", method: "GET", status: 503 }],
      actions: [
        { selector: ".direct-credential-row input.code-input", value: "OPENCLAW_TOKEN" },
        click("Save direct API credentials"),
      ],
      description:
        "Reserved environment variable names fail client-side validation before sending a PATCH, while an unavailable withdrawal status read shows Unavailable with a Refresh status retry button.",
    },
    credentialsDirectRefusedSave: {
      group: "Components/Credentials",
      name: "Direct API credentials, refused save",
      path: `${draft}&tab=credentials`,
      initialCredentialSources: directTemplateSources,
      credentialSources: [
        {
          sourceId: "cs_00000000-0000-4000-8000-000000000021",
          environment: "REPORTS_TOKEN",
        },
      ],
      rules: [
        {
          suffix: "/agents/agt_00000000-0000-4000-8000-000000000001",
          method: "PATCH",
          status: 409,
          code: "RESOURCE_CONFLICT",
          message: "Credential bindings require distinct environment variables.",
        },
      ],
      actions: [click("Save direct API credentials")],
      description:
        "The API refuses the direct API credential save with a conflict. The card shows the API's own sentence, not a generic conflict message, and keeps the rows for correction.",
    },
    credentialsDirectGrantUnconfirmed: {
      group: "Components/Credentials",
      name: "Direct API credentials, saved with unconfirmed access",
      path: `${draft}&tab=credentials`,
      initialCredentialSources: directTemplateSources,
      credentialSources: directGrantSources,
      rules: [
        { suffix: "/iam/access-bindings", method: "POST", status: 403, once: true },
        { suffix: "/iam/access-bindings", method: "POST", status: 503 },
      ],
      actions: [click("Save direct API credentials")],
      description:
        "The Agent saves both direct API credentials. The first grant is refused (403) and the second returns 503. Check that the warning names the Source that needs an Installation administrator and the Source whose grant needs checking before retrying.",
    },
    credentialsDirectRoleUnconfirmed: {
      group: "Components/Credentials",
      name: "Direct API credentials, shared role creation unconfirmed",
      path: `${draft}&tab=credentials`,
      initialCredentialSources: directTemplateSources,
      credentialSources: directGrantSources,
      harnessGrantMissing: true,
      rules: [{ suffix: "/iam/roles", method: "POST", status: 503, once: true }],
      actions: [click("Save direct API credentials")],
      description:
        "The shared role request returns 503. Check that the warning names both Sources and the request log shows one role POST. Save again to grant access.",
    },
    credentialsDirectStopRequired: {
      group: "Components/Credentials",
      name: "Direct API credentials, Stop required and revoked states",
      path: `${draft}&tab=credentials`,
      deployed: true,
      initialCredentialSources: directTemplateSources,
      credentialSources: [],
      activeRevisionCredentialSources: [
        {
          sourceId: "cs_00000000-0000-4000-8000-000000000021",
          environment: "REPORTS_TOKEN",
        },
        {
          sourceId: "cs_00000000-0000-4000-8000-000000000022",
          environment: "BILLING_TOKEN",
        },
      ],
      credentialWithdrawals: {
        "cs_00000000-0000-4000-8000-000000000021": {
          state: "pending",
          reason: "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT",
          withdrawalInProgress: false,
        },
        "cs_00000000-0000-4000-8000-000000000022": {
          state: "revoked",
          withdrawalInProgress: false,
        },
      },
      description:
        "Even after direct sources are removed from the draft, the active deployment panel renders exclusively from immutable revision metadata, showing Pending · Stop required guidance alongside a Revoked credential.",
    },
  } satisfies Record<string, CredentialScenario>;
}
