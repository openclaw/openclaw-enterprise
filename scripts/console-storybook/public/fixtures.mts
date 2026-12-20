import { createCeilingFixture } from "./ceiling-fixture.mts";
import { createConnectionTemplateFixture } from "./connection-template-fixture.mts";
import { createScimFixture } from "./scim-fixture.mts";
import { createNetworkPolicyFixture } from "./network-policy-fixture.mts";
import { createPresetFixtures } from "./preset-fixture.mts";
import {
  previewCodexOAuthSource,
  previewCodexPatSource,
  previewJwtBearer,
  previewModelSources,
} from "./scenario-groups/credential-sources.mts";
import type { SettingsScenario } from "./scenario-groups/settings.mts";
import type {
  AgentDeviceAuthorizationResponse,
  AgentPluginCredentialSlot,
  CredentialSourceResponse,
  AgentRuntimeContainerStatus,
  AgentRuntimePodStatus,
  AgentRuntimeHarnessStatus,
  AgentRuntimeEvent,
  HarnessAuthBinding,
  IAMAccessBindingSchema,
  IAMRoleSchema,
  OpenClawConfigurationDocument,
  InspectPluginPackageBody,
  PluginDirectory,
  PublishPluginPackageBody,
  RepositoryOptionListResponse,
} from "@openclaw-enterprise/contracts";
import type { Static } from "typebox";
import {
  pendingProviders,
  type NamedOidcProvider,
  type PendingSignIn,
} from "./scenario-groups/sign-in.mts";
import type { StoredConfiguration } from "./configuration-store.mts";
import { createConfigurationStore } from "./configuration-store.mts";
import { candidateDeploymentError } from "./deployment-fixture.mts";
import { createAgentLifecycle } from "./agent-lifecycle.mts";
import { installationDriverConfigurations, installationFixture } from "./installation-fixture.mts";
import { configurationValues } from "./configuration-fixture.mts";
import { serveChannelDirectory } from "./channel-directory-fixture.mts";
import { servePluginDiscovery } from "./plugin-discovery-fixture.mts";
import {
  createFixtureFetch,
  fixtureError as error,
  fixtureResponse as response,
} from "./preview-rules.mts";

type RepositoryOption = RepositoryOptionListResponse["data"][number];

type FixtureScenario = Parameters<typeof createCeilingFixture>[0] &
  Parameters<typeof createConfigurationStore>[0] &
  Parameters<typeof createScimFixture>[0] &
  Parameters<typeof createAgentLifecycle>[0] &
  Parameters<typeof configurationValues>[0] &
  Parameters<typeof createPresetFixtures>[0] &
  Parameters<typeof createNetworkPolicyFixture>[0] &
  Omit<Parameters<typeof installationFixture>[0], "pluginCapabilities"> &
  Pick<SettingsScenario, "serviceKeys" | "servicePrincipalChoices"> &
  Parameters<typeof installationDriverConfigurations>[0] & {
    oauthCatalog?: string;
    group?: string;
    initialCredentialSources?: readonly CredentialSourceResponse["data"][];
    namespaceRechecks?: readonly (string | number)[];
    namespaceName?: string;
    navigationAgentHistory?: true;
    navigationAgentLookupMismatch?: true;
    namespaceStatus?: string;
    sessionUser?: unknown;
    teamsBindings?: boolean;
    slackBindings?: boolean | "app" | readonly string[];
    auth?: null | string;
    namespaceDeleteOutcome?: string;
    namespaceDeleteRetryStatusFailure?: "unavailable" | "invalid";
    oauthExpired?: boolean;
    oauthPending?: boolean;
    oauthPollCreateDenied?: boolean;
    observabilityUrl?: string;
    repositoryOptions?: readonly RepositoryOption[];
    pluginImport?: "admin" | "denied" | "invalid" | "namespace";
    emptyPluginDirectory?: boolean;
    pluginDiscovery?: Parameters<typeof servePluginDiscovery>[0];
    pluginCapabilities?: Omit<
      NonNullable<Parameters<typeof installationFixture>[0]["pluginCapabilities"]>,
      "policyScopeByPlugin" | "credentialSlots"
    > & {
      credentialSlots?: readonly (Omit<AgentPluginCredentialSlot, "toolDiscovery"> & {
        toolDiscovery?: boolean;
      })[];
      policyScopeByPlugin?: Readonly<Record<string, string>>;
    };
    agentPermissionSummary?: unknown;
    nativeAdmin?: string;
    nativeAdminSessionMode?: "host-only-exchange";
    nativeAdminMode?: "admin" | "chat";
    nativeAdminReason?: "not-enabled" | "configuration" | "compute";
    nativeAdminUrl?: string;
    harness?: unknown;
    harnessAfterFirstRead?: AgentRuntimeHarnessStatus;
    runtimeImages?: unknown;
    runtimePod?: string;
    diagnosticsState?: string;
    rules?: Parameters<typeof createFixtureFetch>[0];
    automations?: "empty" | "populated";
    accessPolicy?: {
      roles: readonly Static<typeof IAMRoleSchema>[];
      bindings: readonly Static<typeof IAMAccessBindingSchema>[];
      displayNames?: readonly { principalId: string; displayName: string }[];
    };
    signedOut?: boolean;
    pendingSignIn?: PendingSignIn;
    expiredSession?: boolean;
    emptyNamespaces?: boolean;
    additionalNamespaceNames?: readonly string[];
    emptyBackends?: boolean;
    harnessGrantMissing?: boolean;
    revokeDeployOnRefresh?: boolean;
    deployGrantsSources?: boolean;
    oidcEnabled?: boolean;
    oidcProviders?: readonly NamedOidcProvider[];
    googleEnabled?: boolean;
    passwordRecoveryOnly?: boolean;
    namespaceDeleteDenied?: boolean;
    namespaceDeleteRestricted?: boolean;
    observabilityDenied?: boolean;
    serviceAccountsEmpty?: boolean;
    repositoryDescriptionsPending?: boolean;
    repositoryNotConfigured?: boolean;
    emptyPresets?: boolean;
    readOnlyPermissionSummary?: boolean;
    agentCreateRestricted?: boolean;
    bootstrapRuntime?: boolean;
    runtimeLogDownloadNoPod?: boolean;
  };

type FixtureEvidence = Parameters<typeof serveChannelDirectory>[2] & {
  ready: boolean;
  requests: Parameters<typeof createFixtureFetch>[1];
  unhandled: { method: string; path: string }[];
};

// Only the fields this fixture consumes have concrete types. POST bodies and
// intentionally partial replies are not asserted to be complete API records.
type StoredIdentity = { id: string; response: object };
type DeviceLogin = Static<typeof AgentDeviceAuthorizationResponse>["data"];
type StoredCredentialSource = CredentialSourceResponse["data"];
function storedIdentity<T extends { id: string }>(response: T): StoredIdentity {
  return { id: response.id, response };
}
type FixturePod = Omit<AgentRuntimePodStatus, "events"> & {
  events: readonly (Omit<AgentRuntimeEvent, "container"> & { container?: string })[];
};

// The remaining JavaScript catalog widens these literal strings. Check only
// that boundary before passing its values to the typed Installation fixture.
function installationCapabilities(
  value: NonNullable<FixtureScenario["pluginCapabilities"]>,
): value is NonNullable<Parameters<typeof installationFixture>[0]["pluginCapabilities"]> {
  return (
    (value.policyScopeByPlugin === undefined ||
      Object.values(value.policyScopeByPlugin).every(
        (scope) => scope === "enablement_only" || scope === "tool_human_approval",
      )) &&
    (value.credentialSlots === undefined ||
      value.credentialSlots.every(
        (slot) => slot.toolDiscovery === undefined || slot.toolDiscovery === true,
      ))
  );
}
function installationScenario(
  scenario: FixtureScenario,
): Parameters<typeof installationFixture>[0] {
  const { pluginCapabilities, ...rest } = scenario;
  if (pluginCapabilities !== undefined && !installationCapabilities(pluginCapabilities)) {
    throw new TypeError("Invalid preview plugin capabilities");
  }
  return {
    ...rest,
    ...(pluginCapabilities === undefined ? {} : { pluginCapabilities }),
  };
}

const createdAt = "2026-09-01T12:00:00.000Z";
const namespaceId = "ns_00000000-0000-4000-8000-000000000001";
const lookupSiblingNamespaceId = "ns_00000000-0000-4000-8000-000000000003";
const candidateRevisionId = "rev_00000000-0000-4000-8000-000000000007";
const channelSources: Record<string, { id: string; name: string }> = {
  SLACK_APP_TOKEN: { id: "cs_00000000-0000-4000-8000-000000000041", name: "Slack app token" },
  SLACK_BOT_TOKEN: { id: "cs_00000000-0000-4000-8000-000000000042", name: "Slack bot token" },
  SLACK_BACKUP_TOKEN: { id: "cs_00000000-0000-4000-8000-000000000043", name: "Slack backup token" },
  MSTEAMS_APP_PASSWORD: {
    id: "cs_00000000-0000-4000-8000-000000000044",
    name: "Teams app password",
  },
};
const sourceRef = (id: string) => ({ kind: "credential_source" as const, namespaceId, id });
const auth: HarnessAuthBinding = {
  method: "credential_source",
  sourceId: previewModelSources[0].id,
};

// This is a presentation fixture, not a controller implementation or backend test double.
// Every request stays inside this frame. Unsupported requests fail visibly, never go live.
export function installFixture(scenario: FixtureScenario, evidence: FixtureEvidence) {
  type Entry = PluginDirectory["plugins"][number];
  const installationPlugins = new Map<string, Entry>();
  const namespacePlugins = new Map<string, Entry>();
  const scopedPlugins = new Map<string, Map<string, Entry>>([[namespaceId, namespacePlugins]]);
  const publishInstallation =
    scenario.pluginImport === "admin" || scenario.pluginImport === "invalid";
  const publishNamespace = publishInstallation || scenario.pluginImport === "namespace";
  if (!scenario.emptyPluginDirectory) {
    installationPlugins.set("slack", {
      id: "occ-plugin:slack@1.0.1",
      bundled: true,
      sourceLabel: "Bundled",
      name: "Slack",
      description: "Search conversations and post messages.",
      version: "1.0.1",
      skillNames: [],
      mcpServers: [{ name: "account", url: "https://mcp.slack.com/mcp" }],
    });
    const digest = "b3".repeat(32);
    namespacePlugins.set(digest, {
      id: "occ-plugin:release-notes@1.2.0",
      digest,
      bundled: false,
      sourceLabel: "example/plugins",
      name: "Release notes",
      logo:
        "data:image/svg+xml;base64," +
        btoa(
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="8" fill="#386bad"/><path stroke="white" stroke-width="4" d="M12 14h24M12 24h24M12 34h16"/></svg>',
        ),
      description: "Draft release notes and check issues before publishing.",
      version: "1.2.0",
      skillNames: ["release-notes", "changelog"],
      mcpServers: [{ name: "issues", url: "https://issues.example.com/mcp" }],
    });
  }
  const previewDigest = "4db48de7d3d1e7d2986f913a3687b238d08744b86585a6f14900e5c5c8d47e74";
  const previewPluginId = "occ-plugin:weekly-reports@1.0.0";
  const previewPublished = () =>
    namespacePlugins.has(previewDigest) || installationPlugins.has(previewDigest);
  const previewSource = { id: "cs_00000000-0000-4000-8000-000000000092", name: "Reports account" };
  const scim = createScimFixture(scenario);
  const namespaceRechecks = [...(scenario.namespaceRechecks ?? [])];
  let podRolloverStatusReads = 0;
  let harnessStatusReads = 0;
  let signedIn = !scenario.signedOut;
  let repositoryDescriptionRequests = 0;
  // Preview frames share tab storage. Reset sign-in state and cached permissions, including
  // records from older previews, before seeding this scenario.
  for (const key of [
    "externalAttempt",
    "providerAttempt",
    "loginIntent",
    "googleAttempt",
    "oidcAttempt",
    "oidcLabel",
    "oidcLabels",
    "signedIn",
    "installationAccess",
  ]) {
    sessionStorage.removeItem("occ.console." + key);
  }
  if (scenario.pendingSignIn) {
    const { route, label } = pendingProviders[scenario.pendingSignIn];
    sessionStorage.setItem("occ.console.signedIn", "provider");
    sessionStorage.setItem(
      "occ.console.providerAttempt",
      JSON.stringify({
        route,
        label,
        attemptId: "a".repeat(43),
        time: Date.now(),
        intent: null,
      }),
    );
  } else if (scenario.expiredSession) {
    sessionStorage.setItem("occ.console.signedIn", "1");
  }
  let serial = 100;
  const nextId = (prefix: string) =>
    `${prefix}_00000000-0000-4000-8000-${String(serial++).padStart(12, "0")}`;
  const automations = new Map<string, Record<string, unknown>>();
  if (scenario.automations === "populated") {
    automations.set("automation-preview", {
      id: "automation-preview",
      name: "Weekday handoff",
      enabled: true,
      schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "America/New_York" },
      payload: { kind: "agentTurn", message: "Summarize the open work for the next shift." },
      configRevision: "preview-1",
    });
  }
  const configurationStore = createConfigurationStore(scenario, namespaceId, createdAt, nextId);
  const { configs } = configurationStore;
  const credentials: Parameters<typeof createAgentLifecycle>[1]["credentials"] = new Map();
  const credentialSources = new Map<string, StoredCredentialSource>(
    (
      scenario.initialCredentialSources ??
      (scenario.group === "Pages/Create Agent" ? [previewModelSources[0]] : [])
    ).map((source) => [source.id, source]),
  );
  // Channel and Create Agent previews use simulated public Credential Source metadata.
  const sourceBackedChannels =
    scenario.group === "Pages/Create Agent" ||
    scenario.group === "Flows" ||
    Boolean(scenario.slack) ||
    Boolean(scenario.teams);
  if (sourceBackedChannels) {
    for (const { id, name } of Object.values(channelSources)) {
      credentialSources.set(id, {
        id,
        namespaceId,
        name: `${name} (simulated)`,
        type: "static",
        config: {},
        state: "ready",
        ref: sourceRef(id),
        createdAt,
      });
    }
  }
  const deviceLogins = new Map<string, DeviceLogin>();
  const cancelledDeviceLogins = new Set<string>();
  let deniedDeviceSourceCreate = false;
  const roles: StoredIdentity[] = scenario.accessPolicy?.roles.map(storedIdentity) ?? [];
  const bindings: StoredIdentity[] = scenario.accessPolicy?.bindings.map(storedIdentity) ?? [];
  const session = {
    authenticated: true,
    sessionKey: "s".repeat(43),
    user: scenario.sessionUser ?? {
      id: "storybook-operator",
      name: "Demo Operator",
      email: "operator@example.com",
    },
  };
  const navigationAgentLookup =
    scenario.navigationAgentHistory || scenario.navigationAgentLookupMismatch;
  const namespaces: { id: string; name: string; status: string; createdAt: string }[] =
    scenario.emptyNamespaces
      ? []
      : [
          {
            id: namespaceId,
            name: scenario.namespaceName ?? "Engineering",
            status: scenario.namespaceStatus ?? "ready",
            createdAt,
          },
          {
            id: "ns_00000000-0000-4000-8000-000000000002",
            name: navigationAgentLookup ? "A history default" : "Research",
            status: navigationAgentLookup ? "ready" : "provisioning",
            createdAt,
          },
        ];
  for (const name of scenario.additionalNamespaceNames ?? []) {
    namespaces.push({ id: nextId("ns"), name, status: "ready", createdAt });
  }
  if (scenario.navigationAgentLookupMismatch) {
    namespaces.push({
      id: lookupSiblingNamespaceId,
      name: "C sibling",
      status: "ready",
      createdAt,
    });
  }
  const namespaceDeletionReads = new Map<string, number>();
  let namespaceDeleteRetryStatusFailed = false;
  const backends = scenario.emptyBackends
    ? []
    : [{ id: "chatgpt-demo", name: "ChatGPT", type: "chatgpt" }];
  const accounts = [
    {
      id: "sa_demo",
      name: "Research service",
      credentialSourceId: "cs_00000000-0000-4000-8000-000000000010",
      backendId: "chatgpt-demo",
      status: "active",
      createdAt,
    },
  ];
  const config: StoredConfiguration & {
    values: ReturnType<typeof configurationValues>;
    secretBindings: Record<string, OpenClawConfigurationDocument>;
  } = {
    id: "cfg_00000000-0000-4000-8000-000000000001",
    namespaceId,
    kind: "agent",
    generation: 1,
    createdAt,
    values: configurationValues(scenario),
    secretBindings: {},
  };
  if (scenario.candidateDeploymentStatus) {
    config.generation = 2;
    config.values.agents.defaults.model = "codex/gpt-5.1";
  }
  if (scenario.teams && scenario.teamsBindings !== false) {
    config.secretBindings.MSTEAMS_APP_PASSWORD = {
      source: sourceRef(channelSources.MSTEAMS_APP_PASSWORD!.id),
      delivery: { type: "env" },
    };
  }
  if (scenario.slack && scenario.slackBindings !== false) {
    const keys =
      typeof scenario.slackBindings === "object"
        ? scenario.slackBindings
        : scenario.slackBindings === "app"
          ? ["SLACK_APP_TOKEN"]
          : ["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"];
    for (const key of keys) {
      const source = channelSources[key];
      if (!source) {
        throw new Error(`Unsupported simulated Slack binding ${key}`);
      }
      config.secretBindings[key] = { source: sourceRef(source.id), delivery: { type: "env" } };
    }
  }
  configs.set(config.id, config);
  const selectedAuth: HarnessAuthBinding | null =
    scenario.auth === null
      ? null
      : scenario.auth === "runtime"
        ? { method: "runtime" }
        : scenario.auth === "service"
          ? { method: "credential_source", sourceId: "cs_00000000-0000-4000-8000-000000000010" }
          : scenario.auth === "codex_pat"
            ? { method: "credential_source", sourceId: previewCodexPatSource.id }
            : scenario.auth === "oauth"
              ? { method: "credential_source", sourceId: previewCodexOAuthSource.id }
              : auth;
  if (
    selectedAuth?.method === "credential_source" &&
    scenario.group !== "Pages/Credentials" &&
    scenario.group !== "Pages/Create Agent"
  ) {
    const selectedSource =
      scenario.auth === "service"
        ? {
            ...previewCodexPatSource,
            id: selectedAuth.sourceId,
            name: "Research service managed token",
            ref: sourceRef(selectedAuth.sourceId),
          }
        : scenario.auth === "codex_pat"
          ? previewCodexPatSource
          : scenario.auth === "oauth"
            ? previewCodexOAuthSource
            : previewModelSources[0];
    if (!credentialSources.has(selectedAuth.sourceId)) {
      credentialSources.set(selectedAuth.sourceId, selectedSource);
    }
  }
  // Managed Proxy previews give the Agent an exact Source grant unless the scenario omits it.
  const harnessCredential =
    selectedAuth?.method === "credential_source"
      ? { kind: "credential_source" as const, id: selectedAuth.sourceId }
      : null;
  if (harnessCredential && !scenario.harnessGrantMissing) {
    const roleId = `role_demo_${harnessCredential.kind}_operate`;
    if (!roles.some((role) => role.id === roleId)) {
      roles.push(
        storedIdentity({
          id: roleId,
          namespaceId,
          name: "Agent Credential Source operate",
          permissions: [{ action: "operate", resourceKind: harnessCredential.kind }],
        }),
      );
    }
    bindings.push(
      storedIdentity({
        id: "binding_demo_harness_auth",
        namespaceId,
        subjectKind: "identity",
        subjectId: "identity_demo_agent",
        roleId,
        resourceKind: harnessCredential.kind,
        resourceId: harnessCredential.id,
      }),
    );
  }
  const lifecycle = createAgentLifecycle(scenario, {
    namespaceId,
    createdAt,
    nextId,
    configs,
    config,
    selectedAuth,
    credentials,
    deploymentError: (checkedAt) => candidateDeploymentError(scenario, checkedAt),
  });
  let delayHistoryLookup = scenario.navigationAgentHistory === true;
  let misrouteLookup = scenario.navigationAgentLookupMismatch === true;
  const administer =
    !scenario.readOnlyPermissionSummary &&
    !scenario.observabilityDenied &&
    !scenario.namespaceDeleteDenied;
  const templates = createConnectionTemplateFixture(
    scenario.oauthCatalog,
    createdAt,
    namespaceId,
    nextId,
    administer,
  );
  const presets = createPresetFixtures(scenario, namespaceId);
  const networkPolicy = createNetworkPolicyFixture(scenario, {
    namespaceId,
    createdAt,
    candidateRevisionId,
    seedAgent: () => lifecycle.seedAgent(),
  });
  const ceiling = createCeilingFixture(scenario, createdAt);
  const keyTarget = {
    servicePrincipalId: "sp_00000000-0000-4000-8000-000000000002",
    namespaceId: "ns_00000000-0000-4000-8000-000000000001",
  };
  const serviceKeyPrincipals = [
    {
      id: keyTarget.servicePrincipalId,
      namespaceId,
      roleId: "storybook-reporting-role",
      roleName: "Reporting reader",
    },
    ...(scenario.servicePrincipalChoices === "multiple"
      ? [
          {
            id: "sp_00000000-0000-4000-8000-000000000003",
            namespaceId,
            roleId: "storybook-ci-role",
            roleName: "CI deployer",
          },
        ]
      : []),
  ];
  const keyRecords =
    scenario.serviceKeys === "populated"
      ? [
          {
            ...keyTarget,
            id: "storybook-key-reader",
            name: "Reporting reader",
            expiresAt: "2030-12-15T12:00:00.000Z",
          },
        ]
      : [];
  if (scenario.serviceKeys === "paginated") {
    for (let index = 1; index <= 51; index++) {
      const number = String(index).padStart(2, "0");
      keyRecords.push({
        ...keyTarget,
        id: `storybook-key-${number}`,
        name: `Automation key ${number}`,
        expiresAt: "2030-12-15T12:00:00.000Z",
      });
    }
  }
  let deployRevoked = false;
  if (scenario.revokeDeployOnRefresh) {
    window.addEventListener(
      "blur",
      () => {
        deployRevoked = true;
      },
      { once: true },
    );
  }
  const answer = async (url: URL, method: string, body: unknown): Promise<Response> => {
    const path = url.pathname;
    const ceilingResponse = ceiling(path, method, body);
    if (ceilingResponse) {
      return ceilingResponse;
    }
    if (path === "/api/auth/providers" && method === "GET") {
      const named = scenario.oidcProviders;
      const legacy =
        named?.find((provider) => provider.route === "oidc") ??
        (scenario.oidcEnabled
          ? { label: "single sign-on", authorizationUrl: "https://idp.example.test/authorize" }
          : undefined);
      const google = scenario.googleEnabled === true;
      return response({
        oidc: legacy !== undefined,
        ...(legacy && {
          oidcSignIn: { label: legacy.label, authorizationUrl: legacy.authorizationUrl },
        }),
        ...(named && { oidcProviders: named }),
        google,
        password: scenario.passwordRecoveryOnly !== true,
        sessionBinding: google || legacy !== undefined || (named?.length ?? 0) > 0,
      });
    }
    if (
      /^\/api\/auth\/providers\/(?:google|oidc(?:\/[a-z][a-z0-9-]{0,31})?)\/start$/.test(path) &&
      method === "POST"
    ) {
      // Keep the preview local; provider navigation needs real backend verification.
      return error(503);
    }
    if (
      /^\/api\/auth\/providers\/(?:google|oidc(?:\/[a-z][a-z0-9-]{0,31})?)\/result$/.test(path) &&
      method === "POST"
    ) {
      return response({ sessionKey: session.sessionKey });
    }
    if (path === "/api/auth/session") {
      return response(signedIn ? session : null);
    }
    if (path === "/api/auth/sign-in/email" && method === "POST") {
      signedIn = true;
      return response({ authenticated: true, sessionKey: session.sessionKey });
    }
    if (path === "/api/auth/sign-out" && method === "POST") {
      signedIn = false;
      return response({});
    }
    if (scenario.serviceKeys && method === "GET") {
      const serviceKeyIamPath = `/namespaces/${namespaceId}/iam`;
      if (path === `${serviceKeyIamPath}/service-principals`) {
        return scenario.servicePrincipalChoices === "unavailable"
          ? error(503, "DEPENDENCY_UNAVAILABLE")
          : response(serviceKeyPrincipals.map(({ id, namespaceId }) => ({ id, namespaceId })));
      }
      if (path === `${serviceKeyIamPath}/roles`) {
        return response(
          serviceKeyPrincipals.map(({ roleId, roleName }) => ({
            id: roleId,
            namespaceId,
            name: roleName,
            permissions: [{ action: "read", resourceKind: "namespace" }],
          })),
        );
      }
      if (path === `${serviceKeyIamPath}/access-bindings`) {
        return response(
          serviceKeyPrincipals.map(({ id, roleId }) => ({
            id: `binding-${roleId}`,
            namespaceId,
            subjectId: id,
            subjectKind: "identity",
            roleId,
            resourceKind: "namespace",
            resourceId: namespaceId,
          })),
        );
      }
    }
    if (path === "/api/auth/service-keys") {
      if (method === "GET") {
        if (!url.searchParams.has("servicePrincipalId")) {
          return response({ available: scenario.serviceKeys !== undefined, keys: [] });
        }
        if (
          url.searchParams.get("servicePrincipalId") !== keyTarget.servicePrincipalId ||
          url.searchParams.get("namespaceId") !== keyTarget.namespaceId
        ) {
          return error(
            400,
            "INVALID_REQUEST",
            "An existing non-Agent ServicePrincipal in the exact scope is required.",
          );
        }
        const cursor = url.searchParams.get("cursor");
        const remaining = keyRecords
          .filter((key) => cursor === null || key.id > cursor)
          .sort((a, b) => a.id.localeCompare(b.id));
        const keys = remaining.slice(0, 50);
        return response({
          available: true,
          keys,
          ...(remaining.length > keys.length ? { nextCursor: keys.at(-1)!.id } : {}),
        });
      }
      if (
        method === "POST" &&
        body &&
        typeof body === "object" &&
        "name" in body &&
        typeof body.name === "string" &&
        "expiresIn" in body &&
        typeof body.expiresIn === "number"
      ) {
        const metadata = {
          ...keyTarget,
          id: crypto.randomUUID(),
          name: body.name,
          expiresAt: new Date(Date.now() + body.expiresIn * 1000).toISOString(),
        };
        keyRecords.push(metadata);
        return response({ ...metadata, key: "storybook-placeholder-only" }, 201);
      }
    }
    if (path.startsWith("/api/auth/service-keys/") && method === "DELETE") {
      const id = path.split("/").at(-1);
      const index = keyRecords.findIndex((key) => key.id === id);
      if (index < 0) {
        return error(404, "NOT_FOUND", "The service API key was not found.");
      }
      keyRecords.splice(index, 1);
      return response({ id, revoked: true });
    }
    const scimResponse = scim(path, method, body);
    if (scimResponse) {
      return scimResponse;
    }
    if (
      scenario.oauthCatalog === "discovery-loading" &&
      path === "/credential-clients/github-app/preview"
    ) {
      return new Promise<Response>(() => {});
    }
    const templateResponse = templates(path, method, body, url.searchParams);
    if (templateResponse) {
      return templateResponse;
    }
    if (path === "/installation/driver-configurations" && method === "GET") {
      return response(installationDriverConfigurations(scenario));
    }
    if (path === "/installation" && method === "GET") {
      return response(installationFixture(installationScenario(scenario), createdAt));
    }
    if (path === "/namespaces" && method === "POST") {
      if (
        body === null ||
        typeof body !== "object" ||
        !("name" in body) ||
        typeof body.name !== "string"
      ) {
        return error(400, "INVALID_REQUEST", "The preview requires a string Namespace name.");
      }
      if (namespaces.some((item) => item.name === body.name)) {
        return error(409, "RESOURCE_CONFLICT");
      }
      const created = {
        id: nextId("ns"),
        name: body.name,
        status: "provisioning",
        createdAt,
      };
      namespaces.push(created);
      return response(created, 201);
    }
    if (path === "/namespaces" && method === "GET") {
      // Once the story's actions ran, each read takes the next recheck answer: a status for the
      // story's Namespace, "missing" to leave it out of the list, or an HTTP status to fail
      // with. The last one repeats.
      if (evidence.ready && namespaceRechecks.length) {
        const next =
          namespaceRechecks.length > 1 ? namespaceRechecks.shift() : namespaceRechecks[0];
        if (typeof next === "number") {
          return error(next);
        }
        if (next === "missing") {
          return response(namespaces.slice(1));
        }
        const first = namespaces[0];
        if (!first || next === undefined) {
          throw new TypeError("Missing preview Namespace recheck");
        }
        first.status = next;
      }
      return response(namespaces);
    }
    const namespaceMatch = path.match(/^\/namespaces\/([^/]+)$/);
    if (namespaceMatch) {
      const item = namespaces.find((namespace) => namespace.id === namespaceMatch[1]);
      if (!item) {
        return error(404, "NOT_FOUND");
      }
      if (method === "DELETE") {
        if (scenario.namespaceDeleteOutcome === "blocked") {
          return response(
            null,
            409,
            "NAMESPACE_NOT_EMPTY",
            {},
            "The requested Namespace is not empty. It still contains: Agents (agt_00000000-0000-4000-8000-000000000003), Configurations (cfg_00000000-0000-4000-8000-000000000004 and 2 more), credential sources (1).",
            undefined,
            [
              { kind: "Agents", count: 1, ids: ["agt_00000000-0000-4000-8000-000000000003"] },
              {
                kind: "Configurations",
                count: 3,
                ids: ["cfg_00000000-0000-4000-8000-000000000004"],
              },
              // The caller cannot read this Source, so the API counts it without its ID.
              { kind: "credential sources", count: 1, ids: [] },
            ],
          );
        }
        if (scenario.namespaceDeleteOutcome === "forbidden") {
          return error(
            403,
            "FORBIDDEN",
            "Not authorized: Namespace delete is required on this Namespace.",
          );
        }
        item.status = "deleting";
        namespaceDeletionReads.set(item.id, 0);
        if (scenario.namespaceDeleteOutcome === "pending") {
          await new Promise((resolve) => setTimeout(resolve, 20000));
        }
        if (scenario.namespaceDeleteOutcome === "unknown") {
          return error(503, "DEPENDENCY_UNAVAILABLE");
        }
        return response(item, 202);
      }
      if (method === "GET") {
        // The invalid-value preview fails the first read after the unconfirmed write;
        // the unavailable preview waits for the ordinary retry prompt to open.
        if (
          scenario.namespaceDeleteRetryStatusFailure &&
          item.id === namespaceId &&
          !namespaceDeleteRetryStatusFailed &&
          (scenario.namespaceDeleteRetryStatusFailure === "invalid"
            ? item.status === "deleting"
            : document.querySelector(".namespace-delete-dialog[open] #namespace-delete-title")
                ?.textContent === `Retry deletion of ${item.name}?`)
        ) {
          namespaceDeleteRetryStatusFailed = true;
          if (scenario.namespaceDeleteRetryStatusFailure === "invalid") {
            return response({ ...item, status: [item.status] });
          }
          return new Response("Service unavailable", { status: 503 });
        }
        if (item.status === "deleting" && scenario.namespaceDeleteOutcome === "complete") {
          const reads = (namespaceDeletionReads.get(item.id) ?? 0) + 1;
          namespaceDeletionReads.set(item.id, reads);
          if (reads > 1) {
            namespaces.splice(namespaces.indexOf(item), 1);
            return error(404, "NOT_FOUND");
          }
        }
        return response(item);
      }
    }
    if (path === "/backends" && method === "GET") {
      return response(backends);
    }
    if (path === "/observability" && method === "GET") {
      return scenario.observabilityDenied
        ? error(403)
        : response({ url: scenario.observabilityUrl ?? null });
    }
    const release = path.match(/^\/(?:namespaces\/([^/]+)\/)?plugin-releases(?:\/([^/]+))?$/);
    if (release) {
      const [, scope, action] = release;
      const releases = scope
        ? (scopedPlugins.get(scope) ?? new Map<string, Entry>())
        : installationPlugins;
      const canPublish = scope ? publishNamespace : publishInstallation;
      const commit = "99fe055b302379af1bcf040e052ac3878b93851f";
      if (method === "POST" && action === "tools") {
        return response({ tools: ["list_issues", "get_issue", "search_issues"] });
      }
      if (method === "GET" && action === "details") {
        const entries =
          url.searchParams.get("scope") === "installation" ? installationPlugins : releases;
        const plugin = [...entries.values()].find(
          (entry) => entry.id === url.searchParams.get("pluginId"),
        );
        if (!plugin) {
          return error(404, "NOT_FOUND");
        }
        return response({
          ...(plugin.name === "Release notes" && {
            presentation: {
              developerName: "Engineering",
              logo: plugin.logo,
              category: "Developer tools",
              websiteUrl: "https://example.com/releases",
              sourceUrl: "https://github.com/example/plugins/tree/" + commit,
              prompts: ["Draft release notes for this week", "Update the changelog"],
            },
          }),
          skills: plugin.skillNames.map((name) => ({
            name,
            description:
              name === "changelog" ? "Record changes by version." : "Summarize the latest changes.",
            instructions:
              "## Gather changes\n\n1. Check closed issues.\n2. Group fixes and features.\n\nList **breaking changes** first.",
          })),
          mcpServers: plugin.mcpServers.map((server) => ({
            ...server,
            publicDiscovery: !plugin.bundled && !("bearerEnv" in server),
          })),
        });
      }
      if (method === "GET") {
        return response({
          canPublish,
          canUnpublish: canPublish,
          plugins: [...releases.values()],
          ...(scope && {
            installation: {
              canPublish: publishInstallation,
              canUnpublish: publishInstallation,
              plugins: [...installationPlugins.values()],
            },
          }),
        });
      }
      if (!canPublish) {
        return error(403, "FORBIDDEN");
      }
      if (method === "DELETE" && action) {
        releases.delete(action);
        return new Response(null, { status: 204 });
      }
      if (scenario.pluginImport === "invalid") {
        return error(422, "INVALID_REQUEST", "The package contains an unsafe relative path.");
      }
      const input = body as InspectPluginPackageBody | PublishPluginPackageBody;
      const github = "repositoryUrl" in input ? { commit } : {};
      const notes = { name: "meeting-notes", description: "Turn a transcript into meeting notes." };
      if (action === "marketplace") {
        if ("archiveBase64" in input && scenario.group !== "Pages/Plugins") {
          return response({ entries: [], standalone: true });
        }
        return response({
          ...github,
          entries: [
            {
              name: "weekly-reports",
              available: true,
              description: "Prepare a weekly summary from the reporting service.",
            },
            { ...notes, available: true },
            {
              name: "external-reports",
              available: false,
              unavailableReason: "Separate repository required.",
            },
          ],
        });
      }
      const endpoint = "mcpUrl" in input ? input.mcpUrl : undefined;
      const original = endpoint
        ? {
            name: new URL(endpoint).hostname,
            id: "occ-plugin:" + new URL(endpoint).hostname + "-890be4921fca52b1@unversioned",
            format: "mcp-url",
            digest: "9f".repeat(32),
            archiveSha256: "0".repeat(64),
            skills: [],
            mcpServers: [{ name: "mcp_890be4921fca52b1", url: endpoint }],
            unsupported: [],
          }
        : {
            ...github,
            id: previewPluginId,
            format: "claude",
            name: "weekly-reports",
            version: "1.0.0",
            description: "Prepare a weekly summary from the reporting service.",
            digest: previewDigest,
            archiveSha256: "0".repeat(64),
            skills: ["weekly-summary"],
            mcpServers: [
              {
                name: "reports",
                url: "https://reports.example.com/mcp",
                bearerEnv: "REPORTS_TOKEN",
              },
            ],
            unsupported: [
              {
                component: "hooks",
                reason: "This component does not run on the dedicated OpenClaw worker.",
              },
            ],
          };
      const items = "selections" in input ? input.selections : [input];
      const results = items.map((item) => {
        const marketplaceEntry = "marketplaceEntry" in item ? item.marketplaceEntry : undefined;
        const { displayName, description } = item;
        const preview = {
          ...original,
          ...(marketplaceEntry === notes.name && {
            ...notes,
            id: "occ-plugin:" + notes.name + "@1.0.0",
            digest: "ab".repeat(32),
            skills: ["summarize-meeting"],
            mcpServers: [],
            unsupported: [],
          }),
          ...(displayName && { name: displayName }),
          ...(description && { description }),
        };
        if ("components" in item && item.components) {
          const { skills, mcpServers } = item.components;
          preview.skills = preview.skills.filter((name) => skills.includes(name));
          preview.mcpServers = preview.mcpServers.filter(({ name }) => mcpServers.includes(name));
        }
        if (!action) {
          if (!("digest" in item) || item.digest !== preview.digest) {
            return { marketplaceEntry, error: "Preview the plugin again." };
          }
          releases.set(preview.digest, {
            ...preview,
            bundled: false,
            sourceLabel: endpoint
              ? new URL(endpoint).hostname
              : "repositoryUrl" in input
                ? "example/plugins"
                : "Uploaded",
            skillNames: preview.skills,
          });
          if (scope) {
            scopedPlugins.set(scope, releases);
          }
        }
        return { marketplaceEntry, preview };
      });
      if ("selections" in input) {
        return response({ results });
      }
      const preview = results[0]?.preview;
      return preview ? response(preview) : error(422, "INVALID_REQUEST");
    }
    const match = path.match(/^\/namespaces\/([^/]+)\/(.*)$/);
    if (match) {
      const [, ns, resource = ""] = match;
      if (
        scenario.group === "Pages/Plugins" &&
        ns !== namespaceId &&
        resource === "agents" &&
        method === "GET"
      ) {
        return response([]);
      }
      if (
        scenario.navigationAgentLookupMismatch &&
        ns === lookupSiblingNamespaceId &&
        method === "GET" &&
        resource === "agents/agt_00000000-0000-4000-8000-000000000001"
      ) {
        if (!misrouteLookup) {
          return error(404, "NOT_FOUND");
        }
        misrouteLookup = false;
        // The sibling returns the holder’s Agent once, with its original Namespace ID.
        return response(lifecycle.seedAgent());
      }
      if (ns !== namespaceId) {
        if (resource === "permissions" && namespaces.some((item) => item.id === ns)) {
          return response({
            delete: !scenario.namespaceDeleteDenied && !scenario.namespaceDeleteRestricted,
            agents: { create: true },
            // The fixtures model a member or administrator with an advisory delete refusal.
            installation: {
              administer: !scenario.observabilityDenied && !scenario.namespaceDeleteDenied,
            },
          });
        }
        return response([]);
      }
      const deviceLogin = resource.match(
        /^agents(?:\/[^/]+)?\/device-authorizations(?:\/([^/]+)(\/poll)?)?$/,
      );
      if (deviceLogin) {
        const [, id, poll] = deviceLogin;
        if (!id && method === "POST") {
          const login: DeviceLogin = {
            session: { id: nextId("sec"), namespaceId },
            status: "pending",
            verificationUrl: "https://auth.openai.com/codex/device",
            userCode: "DEMO-1234",
            expiresAt: new Date(Date.now() + (scenario.oauthExpired ? -1 : 600_000)).toISOString(),
            intervalSeconds: 1,
          };
          deviceLogins.set(login.session.id, login);
          return response(login);
        }
        const login = deviceLogins.get(id ?? "");
        if (!login) {
          return error(404);
        }
        if (poll && method === "POST") {
          if (cancelledDeviceLogins.has(id ?? "")) {
            return error(
              409,
              "RESOURCE_CONFLICT",
              "Device login expired or was cancelled. Connect again.",
            );
          }
          if (scenario.oauthPollCreateDenied && !deniedDeviceSourceCreate) {
            deniedDeviceSourceCreate = true;
            cancelledDeviceLogins.add(id ?? "");
            return error(
              403,
              "FORBIDDEN",
              "Not authorized: this needs CredentialSource create in this Namespace. Ask an Installation administrator to grant it.",
            );
          }
          if (!scenario.oauthPending) {
            login.status = "ready";
            login.source ??= { kind: "credential_source", namespaceId, id: nextId("cs") };
          }
          return response(login);
        }
        if (!poll && method === "DELETE") {
          deviceLogins.delete(id ?? "");
          return new Response(null, { status: 204 });
        }
      }
      if (resource === "service-accounts" && method === "GET") {
        return response(scenario.serviceAccountsEmpty ? [] : accounts);
      }
      if (
        (resource === "agents/repository-options" ||
          /^agents\/[^/]+\/repository-options$/.test(resource)) &&
        method === "GET"
      ) {
        if (scenario.oauthCatalog === "discovery-agent") {
          const githubInstallations = [
            {
              githubAppClientId: "ccr_00000000-0000-4000-8000-000000000008",
              clientName: "Release automation",
              githubInstallationId: "67890",
              accountLogin: "acme",
            },
          ];
          const choices = url.searchParams.has("githubInstallationId")
            ? (scenario.repositoryOptions ?? [
                {
                  repositoryRef: "7101",
                  displayName: "Website",
                  allowedProfiles: ["github-repository"],
                  githubSelection: {
                    repository: "acme/site",
                    access: "write",
                    issueCreation: true,
                    apiLimits: { pull_requests: "write" },
                    review: "a".repeat(64),
                  },
                },
                {
                  repositoryRef: "7102",
                  displayName: "acme/docs",
                  allowedProfiles: ["github-repository"],
                  githubSelection: {
                    repository: "acme/docs",
                    access: "write",
                    issueCreation: true,
                    apiLimits: { pull_requests: "write" },
                    review: "b".repeat(64),
                  },
                },
              ])
            : [];
          return response(choices, 200, undefined, { githubInstallations });
        }
        const options = scenario.repositoryOptions ?? [
          {
            repositoryRef: "application",
            displayName: "example/application",
            description: "The application and services used by the team.",
            allowedProfiles: ["git-read", "git-write", "git-full"],
          },
          {
            repositoryRef: "handbook",
            displayName: "example/handbook",
            description: "Guides and operating practices for the team.",
            allowedProfiles: ["git-read"],
          },
        ];
        if (scenario.repositoryDescriptionsPending === false) {
          return response(options);
        }
        const requestedDescriptions = new Set(
          url.searchParams.get("descriptionRefs")?.split(",") ?? [],
        );
        const descriptionsPending =
          requestedDescriptions.size > 0 &&
          scenario.repositoryDescriptionsPending &&
          repositoryDescriptionRequests++ === 0;
        return response(
          options.map(({ description, ...option }) =>
            requestedDescriptions.has(option.repositoryRef) && !descriptionsPending && description
              ? { ...option, description }
              : option,
          ),
          200,
          undefined,
          {
            ...(descriptionsPending ? { descriptionsPending: true } : {}),
            ...(scenario.repositoryNotConfigured ? { notConfigured: true } : {}),
          },
        );
      }
      if (resource === "presets" && method === "GET") {
        // Lists carry summaries; the template stays on the exact Preset read.
        return response(
          scenario.emptyPresets
            ? []
            : presets.map(({ id, namespaceId, name, createdAt }) => ({
                id,
                namespaceId,
                name,
                createdAt,
              })),
        );
      }
      if (resource.startsWith("presets/") && method === "GET") {
        const selectedPreset = presets.find((item) => item.id === resource.split("/")[1]);
        return selectedPreset ? response(selectedPreset) : error(404);
      }
      if (resource === "agents/plugins" && method === "POST" && scenario.pluginDiscovery) {
        return servePluginDiscovery(scenario.pluginDiscovery, "catalog", body, response, error);
      }
      if (resource === "agents/plugins/details" && method === "POST" && scenario.pluginDiscovery) {
        return servePluginDiscovery(scenario.pluginDiscovery, "details", body, response, error);
      }
      if (resource === "channel-directory/lookup" && method === "POST") {
        return serveChannelDirectory(body, credentialSources, evidence);
      }
      if (resource === "credential-sources") {
        if (method === "GET") {
          return response(
            [...credentialSources.values()].filter(
              (source) =>
                !("ownerCapability" in source && source.ownerCapability === "credential_gateway"),
            ),
          );
        }
        if (method === "POST") {
          if (body === null || body === undefined) {
            return error(
              400,
              "INVALID_REQUEST",
              "The preview requires a Credential Source registration body.",
            );
          }
          const input = Object(body) as Record<string, unknown>;
          if (
            input.type === "oauth2-jwt-bearer" &&
            typeof input.clientId === "string" &&
            typeof input.name === "string" &&
            typeof input.connectionTemplateId === "string"
          ) {
            const id = nextId("cs");
            const saved: StoredCredentialSource = {
              ...previewJwtBearer,
              id,
              ref: { kind: "credential_source", namespaceId, id },
              name: input.name,
              credentialClientId: input.clientId,
              connectionTemplateId: input.connectionTemplateId,
              createdAt,
            };
            credentialSources.set(id, saved);
            return response(saved, 201);
          }
          if (
            input.type === "gcp-workload-identity" &&
            typeof input.name === "string" &&
            typeof input.connectionTemplateId === "string" &&
            typeof input.serviceAccountEmail === "string"
          ) {
            if (input.serviceAccountEmail === "denied@example.iam.gserviceaccount.com") {
              return error(
                503,
                "CREDENTIAL_ISSUANCE_FAILED",
                "Could not obtain the initial access token. No Credential Source was created.",
              );
            }
            const id = nextId("cs");
            const saved: StoredCredentialSource = {
              id,
              namespaceId,
              ref: { kind: "credential_source", namespaceId, id },
              name: input.name,
              type: input.type,
              connectionTemplateId: input.connectionTemplateId,
              serviceAccountEmail: input.serviceAccountEmail,
              createdAt,
              state: "ready",
            };
            credentialSources.set(id, saved);
            return response(saved, 201);
          }
          const material = input.secret;
          if (
            input.type !== "static" ||
            typeof input.name !== "string" ||
            typeof material !== "string" ||
            material.trim() === "" ||
            "driverId" in input
          ) {
            return error(400, "INVALID_REQUEST", "Choose one static credential value.");
          }
          const id = nextId("cs");
          const saved: StoredCredentialSource = {
            id,
            name: input.name,
            type: "static",
            config: (input.config ?? {}) as Record<string, string>,
            ...(typeof input.connectionTemplateId === "string"
              ? { connectionTemplateId: input.connectionTemplateId }
              : {}),
            ref: { kind: "credential_source", namespaceId, id },
            namespaceId,
            state: "ready",
            createdAt,
          };
          credentialSources.set(saved.id, saved);
          return response(saved, 201);
        }
      }
      if (resource.startsWith("credential-sources/")) {
        const id = resource.split("/")[1] ?? "";
        const source = credentialSources.get(id);
        if (!source) {
          return error(404, "NOT_FOUND");
        }
        if (method === "GET") {
          return response(source);
        }
        if (method === "PATCH") {
          const input = body !== null && typeof body === "object" ? Object(body) : {};
          if (
            source.type !== "static" ||
            "ownerCapability" in source ||
            source.state !== "ready" ||
            typeof input.secret !== "string" ||
            input.secret.trim() === ""
          ) {
            return error(400, "INVALID_REQUEST", "Choose a replacement static credential value.");
          }
          // The preview returns public metadata only and never retains the supplied value.
          return response(source);
        }
        if (method === "DELETE") {
          credentialSources.delete(id);
          return new Response(null, { status: 204 });
        }
      }
      const configurationReply = configurationStore.serve(resource, method, body);
      if (configurationReply !== undefined) {
        return configurationReply;
      }
      if (resource === "permissions" && method === "GET") {
        return response({
          publishPlugins: publishNamespace,
          delete: !scenario.namespaceDeleteDenied && !scenario.namespaceDeleteRestricted,
          agents: {
            create: !scenario.readOnlyPermissionSummary && !scenario.agentCreateRestricted,
          },
          installation: { administer },
        });
      }
      if (resource === "agent-capabilities" && method === "GET") {
        const capabilities =
          installationFixture(installationScenario(scenario), createdAt).capabilities ?? {};
        return response({ capabilities });
      }
      if (
        resource === "agents" ||
        resource === "agents/validate" ||
        resource.startsWith("agents/provision")
      ) {
        const reply = await lifecycle.serve(resource, method, body, url);
        if (reply !== undefined) {
          return reply;
        }
      }
      if (resource === "agents/configuration-schema" && method === "GET") {
        // The generated file the controller serves, read when a story first asks for it.
        const { default: file } = await import("/console/runtime-configuration-schema.mjs");
        return response({
          runtime: { commit: file.openclaw.commit },
          schema: file.schema,
          uiHints: file.uiHints,
        });
      }
      const agentMatch = resource.match(/^agents\/([^/]+)(.*)$/);
      if (agentMatch) {
        const [, id = "", suffix = ""] = agentMatch;
        const saved = lifecycle.lookupAgent(id);
        if (!saved) {
          return error(404);
        }
        if (scenario.automations && suffix.startsWith("/automations")) {
          const [, , automationId, view] = suffix.split("/");
          const input = body as Record<string, unknown>;
          if (!automationId && method === "GET") {
            return response({ jobs: [...automations.values()], nextOffset: null });
          }
          if (!automationId && method === "POST") {
            const id = nextId("automation");
            const { name, enabled, schedule, prompt } = input;
            const job = {
              id,
              name,
              enabled,
              schedule,
              configRevision: nextId("config"),
              payload: { kind: "agentTurn", message: prompt },
            };
            automations.set(id, job);
            return response(job, 201);
          }
          const job = automationId && automations.get(automationId);
          if (!job) {
            return error(404, "NOT_FOUND");
          }
          if (method === "GET") {
            return response(view === "runs" ? { entries: [], nextOffset: null } : job);
          }
          if (
            (method === "DELETE"
              ? url.searchParams.get("expectedConfigRevision")
              : input.expectedConfigRevision) !== job.configRevision
          ) {
            return error(409, "RESOURCE_CONFLICT");
          }
          if (method === "DELETE") {
            automations.delete(automationId);
            return new Response(null, { status: 204 });
          }
          const { expectedConfigRevision: _revision, prompt, ...patch } = input;
          const updated = {
            ...job,
            ...patch,
            configRevision: nextId("config"),
            ...(prompt === undefined ? {} : { payload: { kind: "agentTurn", message: prompt } }),
          };
          automations.set(automationId, updated);
          return response(updated);
        }
        if (suffix === "/access-display-names" && method === "GET") {
          return response(
            (scenario.accessPolicy?.displayNames ?? []).filter(({ principalId }) =>
              bindings.some(({ response: policy }) => {
                if (!("subjectKind" in policy) || policy.subjectKind !== "identity") {
                  return false;
                }
                return (
                  "subjectId" in policy &&
                  policy.subjectId === principalId &&
                  "resourceKind" in policy &&
                  policy.resourceKind === "agent" &&
                  "resourceId" in policy &&
                  policy.resourceId === id
                );
              }),
            ),
          );
        }
        const policyReply = networkPolicy.serve(id, suffix, method, body, url);
        if (policyReply !== undefined) {
          return policyReply;
        }
        if (suffix === "/plugins/capabilities" && method === "GET" && scenario.pluginCapabilities) {
          const harness = scenario.harnessId ?? "codex";
          const selected = installationFixture(
            installationScenario(scenario),
            createdAt,
          ).capabilities?.pluginCatalogs?.find(({ harnessId }) => harnessId === harness);
          if (!selected?.pluginDiscovery) {
            return error(404);
          }
          const { catalog, credential: discoveryCredential } = selected.pluginDiscovery;
          return response({
            ...scenario.pluginCapabilities,
            discoveryCredential,
            catalog,
            ...(discoveryCredential === "required" &&
              scenario.auth !== "oauth" &&
              scenario.auth !== "codex_pat" &&
              scenario.auth !== "service" && {
                discoveryUnavailableReason:
                  scenario.auth === "api-source"
                    ? "incompatible_credential"
                    : "credential_required",
              }),
            ...(previewPublished() && {
              credentialSlots: [
                {
                  pluginId: previewPluginId,
                  releaseSha256: previewDigest,
                  id: "reports",
                  label: "reports",
                  serverUrl: "https://reports.example.com/mcp",
                  toolDiscovery: true,
                  sources: [previewSource],
                },
              ],
            }),
          });
        }
        if (
          suffix === "/plugins/details" &&
          method === "POST" &&
          previewPublished() &&
          body &&
          typeof body === "object" &&
          "pluginId" in body &&
          body.pluginId === previewPluginId
        ) {
          const connection = "managedConnection" in body ? body.managedConnection : undefined;
          if (
            !connection ||
            typeof connection !== "object" ||
            !("slot" in connection) ||
            connection.slot !== "reports" ||
            !("sourceId" in connection) ||
            connection.sourceId !== previewSource.id
          ) {
            return error(403, "FORBIDDEN");
          }
          return response({
            id: previewPluginId,
            name: "weekly-reports",
            tools: [
              { id: "read_report", name: "read_report", description: "Read this week's report." },
              {
                id: "publish_report",
                name: "publish_report",
                description: "Publish the reviewed report.",
              },
            ],
          });
        }
        if (suffix === "/plugins" && method === "POST" && previewPublished()) {
          return response({
            plugins: [
              {
                id: previewPluginId,
                name: "weekly-reports",
                description: "Prepare a weekly summary from the reporting service.",
                selectableWithoutTools: true,
                tools: [],
              },
            ],
            nextCursor: null,
          });
        }
        if (suffix === "/plugins" && method === "POST" && scenario.pluginDiscovery) {
          return servePluginDiscovery(scenario.pluginDiscovery, "catalog", body, response, error);
        }
        if (suffix === "/plugins/details" && method === "POST" && scenario.pluginDiscovery) {
          return servePluginDiscovery(scenario.pluginDiscovery, "details", body, response, error);
        }
        if (suffix === "/permissions" && method === "GET") {
          const allowed = !scenario.readOnlyPermissionSummary;
          const capabilities = installationFixture(
            installationScenario(scenario),
            createdAt,
          ).capabilities;
          const summary = scenario.agentPermissionSummary ?? {
            update: allowed,
            deploy: allowed && !deployRevoked,
            operate: allowed,
            delete: allowed,
            administer: allowed,
            configurationUpdate: allowed,
            configurationRead: true,
            configurationSecretsOperate: allowed,
            configurationSecretsOperateDeniedBindings: [],
            agentSourcesOperate: allowed,
            deployGrantsSources: scenario.deployGrantsSources ?? true,
            sandboxPolicyRead: allowed,
            readLogs: allowed,
          };
          const mayInspectDelivery =
            typeof summary === "object" &&
            summary !== null &&
            (("update" in summary && summary.update === true) ||
              ("deploy" in summary && summary.deploy === true));
          const modelDelivery =
            mayInspectDelivery &&
            (capabilities?.dedicatedModelDelivery || capabilities?.openclaw?.embeddedModelSources)
              ? {
                  ...(capabilities.dedicatedModelDelivery
                    ? { dedicatedModelDelivery: capabilities.dedicatedModelDelivery }
                    : {}),
                  ...(capabilities.deviceAuthorization ? { deviceAuthorization: true } : {}),
                  ...(capabilities.savedModelProviders ? { savedModelProviders: true } : {}),
                  openclaw: {
                    executionModes: capabilities.openclaw?.executionModes ?? [],
                    ...(capabilities.openclaw?.embeddedModelSources
                      ? { embeddedModelSources: true }
                      : {}),
                  },
                }
              : undefined;
          return response(
            modelDelivery && typeof summary === "object" && summary !== null
              ? { ...summary, modelDelivery }
              : summary,
          );
        }
        if (
          suffix === "/native-admin/launch" &&
          method === "POST" &&
          scenario.nativeAdminSessionMode === "host-only-exchange"
        ) {
          return error(503, "DEPENDENCY_UNAVAILABLE");
        }
        if (suffix === "/native-admin" && method === "GET") {
          return response({
            status: scenario.nativeAdmin ?? "disabled",
            ...(scenario.nativeAdminSessionMode
              ? { sessionMode: scenario.nativeAdminSessionMode }
              : {}),
            mode: scenario.nativeAdminMode ?? "admin",
            ...(scenario.nativeAdminReason ? { reason: scenario.nativeAdminReason } : {}),
            url:
              (id === lifecycle.seedAgent().id ? scenario.nativeAdminUrl : undefined) ??
              "/storybook-fixtures/native-admin.html",
          });
        }
        if (suffix === "/harness-status" && method === "GET") {
          // A scenario's harness answers for the current version, as OCC reads it.
          const harness =
            harnessStatusReads++ > 0
              ? (scenario.harnessAfterFirstRead ?? scenario.harness)
              : scenario.harness;
          return response(
            harness === undefined || !saved.activeRevisionId
              ? { status: "unobserved" }
              : {
                  status: "observed",
                  revisionId: saved.activeRevisionId,
                  harness,
                },
          );
        }
        if (suffix === "/runtime-images" && method === "GET") {
          return response(scenario.runtimeImages ?? { status: "unsupported", images: [] });
        }
        if (suffix === "/runtime-credentials") {
          if (method === "POST") {
            credentials.set(id, { transportConfigured: true });
          }
          if (["GET", "POST"].includes(method)) {
            return response(credentials.get(id) ?? { transportConfigured: true });
          }
        }
        if (suffix.startsWith("/deployments/") && suffix.endsWith("/runtime") && method === "GET") {
          const revisionId = suffix.split("/")[2] ?? "";
          if (!lifecycle.hasAgentRevision(id, revisionId)) {
            return error(404, "NOT_FOUND", "The requested platform resource was not found.");
          }
          lifecycle.recordRuntimeStatusRead();
          if (scenario.bootstrapRuntime) {
            const terminated = (
              name: string,
              reason: string,
              exitCode: number,
            ): AgentRuntimeContainerStatus => ({
              name,
              state: "terminated",
              reason,
              ready: false,
              restartCount: 0,
              startedAt: createdAt,
              lastTermination: { reason, exitCode, finishedAt: createdAt },
            });
            const pod = {
              role: "agent",
              cluster: "control",
              name: "oauth-bootstrap-demo-pod",
              uid: "bootstrap-demo-uid",
              phase: "Failed",
              ready: false,
              createdAt,
              events: [],
              containers: [
                terminated("prepare-oauth-home", "Completed", 0),
                terminated("oauth-bootstrap", "Error", 1),
              ],
            };
            return response({
              revisionId,
              observedAt: createdAt,
              pods: [pod],
              sources: [
                {
                  id: "agent",
                  kind: "container",
                  available: true,
                  retention: "Output disappears after cleanup.",
                  pods: ["oauth-bootstrap", "prepare-oauth-home"].map((container) => ({
                    name: pod.name,
                    uid: pod.uid,
                    container,
                    restartCount: 0,
                  })),
                },
              ],
            });
          }
          const startup = scenario.runtimePod === "startupWarnings";
          const pod: FixturePod = {
            role: "gateway",
            cluster: "control",
            name: "gateway-7d9f8c-x2k4q",
            uid: "0f3b6c1e-7d52-4f4b-9a2e-5c6d7e8f9a01",
            phase: "Running",
            ready: true,
            createdAt: "2026-09-27T10:00:00.000Z",
            containers: [
              {
                name: "gateway",
                state: "running",
                reason: null,
                ready: true,
                restartCount: startup ? 0 : 1,
                startedAt: "2026-09-27T11:40:00.000Z",
                lastTermination: startup
                  ? null
                  : {
                      reason: "OOMKilled",
                      exitCode: 137,
                      finishedAt: "2026-09-27T11:39:58.000Z",
                    },
              },
            ],
            // A healthy first deploy: readiness probes failed while the Gateway started.
            events: startup
              ? [
                  {
                    type: "Warning",
                    container: "gateway",
                    reason: "Unhealthy",
                    message: "Readiness probe failed: Gateway /readyz unavailable: ECONNREFUSED",
                    count: 8,
                    lastObservedAt: "2026-09-27T11:40:20.000Z",
                  },
                ]
              : [
                  {
                    type: "Warning",
                    reason: "BackOff",
                    message: "Back-off restarting failed container gateway",
                    count: 2,
                    lastObservedAt: "2026-09-27T11:39:59.000Z",
                  },
                ],
          };
          const pods = [pod];
          if (scenario.runtimePod === "dedicatedPair") {
            // A dedicated Agent: a Harness Pod beside the Gateway, both with the generated long
            // names and completed init containers a real install shows. This story is about the
            // Pod cards; its Agent (Harness) source reads the same simulated Gateway output.
            const completed = (name: string): AgentRuntimeContainerStatus => ({
              name,
              state: "terminated",
              reason: "Completed",
              ready: false,
              restartCount: 0,
              startedAt: "2026-09-27T10:00:02.000Z",
              lastTermination: {
                reason: "Completed",
                exitCode: 0,
                finishedAt: "2026-09-27T10:00:04.000Z",
              },
            });
            const running = (name: string): AgentRuntimeContainerStatus => ({
              name,
              state: "running",
              reason: null,
              ready: true,
              restartCount: 0,
              startedAt: "2026-09-27T10:00:05.000Z",
              lastTermination: null,
            });
            pods.splice(
              0,
              1,
              {
                ...pod,
                role: "agent",
                name: "agent-9194e1800111-rev-997042d6ce64-6b5bbd9699-v5rcp",
                uid: "8d6b1c2e-3f4a-4b5c-9d6e-7f8a9b0c1d2e",
                containers: [
                  running("agent"),
                  completed("prepare-private-state"),
                  completed("initialize-workspace"),
                ],
                events: [],
              },
              {
                ...pod,
                name: "gateway-9194e1800111-65579dc888-j2czd",
                containers: [running("gateway"), completed("prepare-private-state")],
                events: [],
              },
            );
          }
          if (
            scenario.runtimePod === "none" ||
            (scenario.runtimePod === "replaced" && revisionId !== saved.activeRevisionId)
          ) {
            // A version whose Pods are gone, such as an older one: nothing runs to read. Under
            // "replaced" only the version selected for service still runs.
            pods.length = 0;
          }
          if (
            scenario.runtimePod === "rollover" ||
            (scenario.runtimePod === "scaleDown" && podRolloverStatusReads === 0)
          ) {
            const retiring = podRolloverStatusReads++ === 0;
            pods.push({
              ...pod,
              name: retiring ? "gateway-retiring" : "gateway-standby",
              uid: pod.uid.slice(0, -1) + (retiring ? "2" : "3"),
            });
          }
          return response({
            revisionId,
            observedAt: "2026-09-27T12:00:00.000Z",
            pods,
            sources: [
              {
                id: "gateway",
                kind: "container",
                pods: pods
                  .filter(({ role }) => role === "gateway")
                  .map(({ name, uid, containers }) => ({
                    name,
                    uid,
                    container: "gateway",
                    // The Gateway container's own count: a Pod that never restarted has no
                    // previous instance to read (finding 2944).
                    restartCount:
                      containers?.find((item) => item.name === "gateway")?.restartCount ?? 1,
                  })),
                available: pods.length > 0,
                ...(pods.length > 0 ? {} : { unavailableCode: "NO_POD" }),
                retention:
                  "Kubernetes keeps only the current and the previous instance of each container; older output and output from deleted Pods is gone.",
              },
              ...pods
                .filter(({ role }) => role === "agent")
                .map(({ name, uid }) => ({
                  id: "agent",
                  kind: "container",
                  pods: [{ name, uid, container: "agent", restartCount: 0 }],
                  available: true,
                  retention: "Kubernetes keeps the current and the previous instance.",
                })),
              // Dedicated sources remain listed even when their current Pod is absent.
              ...(scenario.runtimePod === "missingAgent"
                ? [
                    {
                      id: "agent",
                      kind: "container",
                      pods: [],
                      available: false,
                      unavailableCode: "NO_POD",
                      retention: "Kubernetes keeps the current and the previous instance.",
                    },
                  ]
                : []),
            ],
          });
        }
        if (
          suffix.startsWith("/deployments/") &&
          suffix.endsWith("/runtime/logs") &&
          method === "GET"
        ) {
          lifecycle.recordRuntimeLogRead();
          const revisionId = suffix.split("/")[2] ?? "";
          if (url.searchParams.get("download") === "true") {
            // Downloads are a text/plain attachment, not a JSON envelope.
            if (scenario.runtimeLogDownloadNoPod) {
              return new Response(
                `# agent=${id} revision=${revisionId} source=${url.searchParams.get("source")} observedAt=2026-09-27T11:41:10.000Z withheld=0\n`,
                {
                  status: 200,
                  headers: {
                    "content-type": "text/plain; charset=utf-8",
                    "content-disposition": `attachment; filename="${id}-${revisionId}-${url.searchParams.get("source")}-no-pod.log"`,
                  },
                },
              );
            }
            return new Response(
              [
                "2026-09-27T11:40:01.120Z info wrapper runtime.startup_phase container=gateway phase=config outcome=ok ms=12",
                "2026-09-27T11:40:03.400Z info openclaw [gateway] gateway listening",
                "2026-09-27T11:41:10.000Z warn openclaw [channels/slack] slack socket reconnect with token=[redacted:key-value]",
                "",
              ].join("\n"),
              {
                status: 200,
                headers: {
                  "content-type": "text/plain; charset=utf-8",
                  "content-disposition": `attachment; filename="${revisionId}-gateway.log"`,
                },
              },
            );
          }
          if (scenario.bootstrapRuntime) {
            const container = url.searchParams.get("container") ?? "oauth-bootstrap";
            const stream = {
              source: "agent",
              pod: "oauth-bootstrap-demo-pod",
              podUid: "bootstrap-demo-uid",
              container,
              restartCount: 0,
            };
            return response({
              revisionId,
              source: "agent",
              stream,
              observedAt: createdAt,
              withheld: 0,
              truncated: false,
              cursor: null,
              records: [
                {
                  type: "line",
                  time: createdAt,
                  stream,
                  contentClass: "operational",
                  kind: "text",
                  level: "unknown",
                  message:
                    container === "oauth-bootstrap"
                      ? "Credential file initialization failed."
                      : "Private directory initialization completed.",
                },
              ],
            });
          }
          const pod = url.searchParams.get("pod") ?? "gateway-7d9f8c-x2k4q";
          const podSuffix =
            pod === "gateway-retiring" ? "2" : pod === "gateway-standby" ? "3" : "1";
          const stream = {
            source: "gateway",
            pod,
            podUid: "0f3b6c1e-7d52-4f4b-9a2e-5c6d7e8f9a0" + podSuffix,
            container: "gateway",
            restartCount: 1,
          };
          const listeningMessage =
            scenario.runtimePod === "rollover" ? `${pod} ready for requests` : "gateway listening";
          const line = (
            time: string,
            kind: string,
            level: string,
            message: string,
            extra: { fields?: Record<string, string | number>; subsystem?: string } = {},
          ) => ({
            type: "line",
            time,
            stream,
            contentClass: "operational",
            kind,
            level,
            message,
            ...extra,
          });
          return response({
            revisionId,
            source: "gateway",
            stream,
            observedAt: "2026-09-27T12:00:00.000Z",
            records: [
              line("2026-09-27T11:40:01.120Z", "wrapper", "info", "runtime.startup_phase", {
                fields: { container: "gateway", phase: "config", outcome: "ok", ms: 12 },
              }),
              line("2026-09-27T11:40:03.400Z", "openclaw", "info", listeningMessage, {
                subsystem: "gateway",
              }),
              {
                type: "withheld",
                time: "2026-09-27T11:40:04.000Z",
                stream,
                count: 3,
                reason: "unrecognised_structured",
              },
              line(
                "2026-09-27T11:41:10.000Z",
                "openclaw",
                "warn",
                "slack socket reconnect with token=[redacted:key-value]",
                { subsystem: "channels/slack" },
              ),
            ],
            withheld: 3,
            truncated: false,
            cursor: `v1.${"a".repeat(40)}.${"b".repeat(43)}`,
          });
        }
        if (
          suffix.startsWith("/deployments/") &&
          suffix.endsWith("/diagnostics") &&
          method === "POST"
        ) {
          const revisionId = suffix.split("/")[2] ?? "";
          if (!lifecycle.hasAgentRevision(id, revisionId)) {
            return error(404, "NOT_FOUND", "The requested platform resource was not found.");
          }
          if (scenario.diagnosticsState === "noSlack") {
            // The gateway's answer for a version with no Slack channel.
            return response({
              revisionId,
              observedAt: "2026-09-27T12:00:00.000Z",
              checks: [
                ["configuration", "failed", "NOT_CONFIGURED"],
                ["authentication", "unknown"],
                ["connectivity", "unknown"],
              ].map(([check, state, code]) => ({
                component: "gateway",
                check,
                state,
                checkedAt: "2026-09-27T11:59:59.000Z",
                ...(code ? { code } : {}),
              })),
            });
          }
          return response({
            revisionId,
            observedAt: "2026-09-27T12:00:00.000Z",
            checks:
              scenario.diagnosticsState === "unknown"
                ? [
                    {
                      component: "gateway",
                      check: "configuration",
                      state: "succeeded",
                      checkedAt: "2026-09-27T11:59:59.000Z",
                    },
                    {
                      component: "gateway",
                      check: "authentication",
                      state: "unknown",
                      checkedAt: "2026-09-27T11:59:59.000Z",
                      code: "PROBE_FAILED",
                    },
                    {
                      component: "gateway",
                      check: "connectivity",
                      state: "unknown",
                      checkedAt: "2026-09-27T11:59:59.000Z",
                      code: "INCOMPATIBLE_RESPONSE",
                    },
                  ]
                : [
                    {
                      component: "gateway",
                      check: "configuration",
                      state: "succeeded",
                      checkedAt: "2026-09-27T11:59:59.000Z",
                    },
                    {
                      component: "gateway",
                      check: "authentication",
                      state: "succeeded",
                      checkedAt: "2026-09-27T11:59:59.000Z",
                    },
                    {
                      component: "gateway",
                      check: "connectivity",
                      state: "succeeded",
                      checkedAt: "2026-09-27T11:59:59.000Z",
                    },
                  ],
          });
        }
        const reply = await lifecycle.serve(resource, method, body, url);
        if (reply !== undefined) {
          if (
            delayHistoryLookup &&
            method === "GET" &&
            suffix === "" &&
            id === lifecycle.seedAgent().id &&
            reply.status === 200
          ) {
            // Let the completed reply arrive after the user leaves the lookup.
            delayHistoryLookup = false;
            await new Promise((resolve) => setTimeout(resolve, 5_000));
          }
          return reply;
        }
      }
      if (resource === "iam/roles") {
        if (method === "GET") {
          const ids = url.searchParams.get("ids")?.split(",");
          return response(
            roles.filter(({ id }) => !ids || ids.includes(id)).map((role) => role.response),
          );
        }
        if (method === "POST") {
          const input: object = Object(body);
          const role = { ...input, id: nextId("role"), namespaceId };
          roles.push(storedIdentity(role));
          return response(role, 201);
        }
      }
      if (resource === "iam/access-bindings") {
        if (method === "GET") {
          const kind = url.searchParams.get("resourceKind");
          const id = url.searchParams.get("resourceId");
          return response(
            bindings
              .map((binding) => binding.response)
              .filter(
                (binding) =>
                  !kind ||
                  ("resourceKind" in binding &&
                    binding.resourceKind === kind &&
                    "resourceId" in binding &&
                    binding.resourceId === id),
              ),
          );
        }
        if (method === "POST") {
          const input: object = Object(body);
          const binding = { ...input, id: nextId("binding"), namespaceId };
          bindings.push(storedIdentity(binding));
          return response(binding, 201);
        }
      }
      const bindingMatch = resource.match(/^iam\/access-bindings\/([^/]+)$/);
      if (bindingMatch && method === "DELETE") {
        const index = bindings.findIndex((binding) => binding.id === bindingMatch[1]);
        if (index < 0) {
          return error(404);
        }
        bindings.splice(index, 1);
        return new Response(null, { status: 204 });
      }
    }
    evidence.unhandled.push({ method, path });
    console.error(`Unconfigured story request: ${method} ${path}`);
    return error(501);
  };
  window.fetch = createFixtureFetch(scenario.rules ?? [], evidence.requests, answer);
}
