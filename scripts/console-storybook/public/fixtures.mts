import { createCeilingFixture } from "./ceiling-fixture.mts";
import { createConnectionTemplateFixture } from "./connection-template-fixture.mts";
import { createNetworkPolicyFixture } from "./network-policy-fixture.mts";
import { createPresetFixtures } from "./preset-fixture.mts";
import type {
  AgentDeviceAuthorizationResponse,
  AgentPluginCredentialSlot,
  CredentialSourceResponse,
  SecretMetadata,
  AgentRuntimeContainerStatus,
  AgentRuntimePodStatus,
  AgentRuntimeHarnessStatus,
  AgentRuntimeEvent,
  HarnessAuthBinding,
  OpenClawConfigurationDocument,
  RepositoryOptionListResponse,
  SecretReference,
} from "@openclaw-enterprise/contracts";
import type { Static } from "typebox";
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
  Parameters<typeof createAgentLifecycle>[0] &
  Parameters<typeof configurationValues>[0] &
  Parameters<typeof createPresetFixtures>[0] &
  Parameters<typeof createNetworkPolicyFixture>[0] &
  Omit<
    Parameters<typeof installationFixture>[0],
    "pluginCapabilities" | "pluginDiscoveryCredential"
  > &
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
    extraSecrets?: readonly { id: string; name: string }[];
    slackBindings?: boolean | "app" | readonly string[];
    auth?: null | string;
    namespaceDeleteOutcome?: string;
    namespaceDeleteRetryStatusFailure?: "unavailable" | "invalid";
    oauthExpired?: boolean;
    oauthPending?: boolean;
    oauthPollCreateDenied?: boolean;
    observabilityUrl?: string;
    repositoryOptions?: readonly RepositoryOption[];
    pluginImport?: "admin" | "denied" | "invalid";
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
    pluginDiscoveryCredential?: string;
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
    secretOperateDenied?: readonly string[];
    unreadableSecretId?: string;
    secretCallerPermissions?: { update?: boolean; delete?: boolean };
    secretConsumers?: {
      agents: readonly string[];
      configurations: readonly string[];
      credentialSources: readonly string[];
      provisioningRequests: readonly string[];
      unreadable: number;
      truncated: boolean;
    };
    rules?: Parameters<typeof createFixtureFetch>[0];
    signedOut?: boolean;
    pendingOidcAttempt?: boolean;
    expiredSession?: boolean;
    pendingGoogleAttempt?: boolean;
    emptyNamespaces?: boolean;
    additionalNamespaceNames?: readonly string[];
    emptyBackends?: boolean;
    harnessGrantMissing?: boolean;
    oidcEnabled?: boolean;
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
    secretCreateNotPermitted?: boolean;
    bootstrapRuntime?: boolean;
    runtimeLogDownloadNoPod?: boolean;
    denySecretCreate?: boolean;
    emptySecrets?: boolean;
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
  const { pluginCapabilities, pluginDiscoveryCredential, ...rest } = scenario;
  if (
    pluginDiscoveryCredential !== undefined &&
    pluginDiscoveryCredential !== "required" &&
    pluginDiscoveryCredential !== "none"
  ) {
    throw new TypeError("Invalid preview plugin discovery credential mode");
  }
  if (pluginCapabilities !== undefined && !installationCapabilities(pluginCapabilities)) {
    throw new TypeError("Invalid preview plugin capabilities");
  }
  return {
    ...rest,
    ...(pluginDiscoveryCredential === undefined ? {} : { pluginDiscoveryCredential }),
    ...(pluginCapabilities === undefined ? {} : { pluginCapabilities }),
  };
}

const createdAt = "2026-09-01T12:00:00.000Z";
const namespaceId = "ns_00000000-0000-4000-8000-000000000001";
const lookupSiblingNamespaceId = "ns_00000000-0000-4000-8000-000000000003";
const candidateRevisionId = "rev_00000000-0000-4000-8000-000000000007";
const secretRef = (id: string): SecretReference => ({ kind: "secret", namespaceId, id });
const slackSources: Record<string, { id: string; name: string }> = {
  SLACK_APP_TOKEN: { id: "cs_00000000-0000-4000-8000-000000000041", name: "Slack app token" },
  SLACK_BOT_TOKEN: { id: "cs_00000000-0000-4000-8000-000000000042", name: "Slack bot token" },
  SLACK_BACKUP_TOKEN: { id: "cs_00000000-0000-4000-8000-000000000043", name: "Slack backup token" },
};
const sourceRef = (id: string) => ({ kind: "credential_source" as const, namespaceId, id });
const auth: HarnessAuthBinding = { method: "api_key", source: secretRef("sec_demo_model") };

// This is a presentation fixture, not a controller implementation or backend test double.
// Every request stays inside this frame. Unsupported requests fail visibly, never go live.
export function installFixture(scenario: FixtureScenario, evidence: FixtureEvidence) {
  let publishedPlugin = false;
  const previewDigest = "4db48de7d3d1e7d2986f913a3687b238d08744b86585a6f14900e5c5c8d47e74";
  const previewPluginId = "occ-import:" + previewDigest;
  const previewSource = { id: "cs_00000000-0000-4000-8000-000000000092", name: "Reports account" };
  // Only Agent-scoped advice counts denied bindings the caller cannot read.
  const deniedSecrets = scenario.secretOperateDenied ?? [];
  const operateDenied = deniedSecrets.filter((id) => id !== scenario.unreadableSecretId);
  const namespaceRechecks = [...(scenario.namespaceRechecks ?? [])];
  let podRolloverStatusReads = 0;
  let harnessStatusReads = 0;
  let signedIn = !scenario.signedOut;
  let repositoryDescriptionRequests = 0;
  if (scenario.pendingOidcAttempt) {
    // Simulates returning from an OIDC callback started in this tab.
    sessionStorage.setItem("occ.console.oidcAttempt", "a".repeat(43));
  }
  // Preview frames share tab storage, so every scenario sets the signed-in mark itself: only
  // one whose tab had a session before it expired keeps it; a first visit has none.
  if (scenario.expiredSession) {
    sessionStorage.setItem("occ.console.signedIn", "1");
  } else {
    sessionStorage.removeItem("occ.console.signedIn");
  }
  if (scenario.pendingGoogleAttempt) {
    // Simulates returning from a Google callback started in this tab.
    sessionStorage.setItem("occ.console.googleAttempt", "a".repeat(43));
  }
  let serial = 100;
  const nextId = (prefix: string) =>
    `${prefix}_00000000-0000-4000-8000-${String(serial++).padStart(12, "0")}`;
  const configurationStore = createConfigurationStore(scenario, namespaceId, createdAt, nextId);
  const { configs } = configurationStore;
  const credentials: Parameters<typeof createAgentLifecycle>[1]["credentials"] = new Map();
  const credentialSources = new Map<string, StoredCredentialSource>(
    (scenario.initialCredentialSources ?? []).map((source) => [source.id, source]),
  );
  // Slack and Create Agent previews use simulated public Credential Source metadata.
  const sourceBackedSlack =
    scenario.group === "Pages/Create Agent" ||
    scenario.group === "Flows" ||
    Boolean(scenario.slack);
  if (sourceBackedSlack) {
    for (const { id, name } of Object.values(slackSources)) {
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
  const secrets = new Map<string, ReturnType<typeof secretMetadata>>();
  const roles: StoredIdentity[] = [];
  const bindings: StoredIdentity[] = [];
  const session = {
    authenticated: true,
    sessionKey: "storybook-session",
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
  const secretMetadata = (id: string, name: string): SecretMetadata => ({
    id,
    namespaceId,
    name,
    ref: secretRef(id),
  });
  for (const secret of [
    secretMetadata("sec_demo_model", "Demo model API key (simulated)"),
    secretMetadata("sec_demo_service_account", "Demo Service Accounts token (simulated)"),
    secretMetadata("sec_demo_model_backup", "Backup model key (simulated)"),
    ...(scenario.extraSecrets ?? []).map((secret) => secretMetadata(secret.id, secret.name)),
  ]) {
    secrets.set(secret.id, secret);
  }
  const accounts = [
    {
      id: "sa_demo",
      name: "Research service",
      credential: {
        kind: "access_token",
        sourceId: "cs_00000000-0000-4000-8000-000000000010",
      },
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
  if (scenario.slack && scenario.slackBindings !== false) {
    const keys =
      typeof scenario.slackBindings === "object"
        ? scenario.slackBindings
        : scenario.slackBindings === "app"
          ? ["SLACK_APP_TOKEN"]
          : ["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"];
    for (const key of keys) {
      const source = slackSources[key];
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
            ? { method: "codex_pat", source: secretRef("sec_demo_service_account") }
            : scenario.auth === "oauth" || scenario.auth === "api-source"
              ? { method: "credential_source", sourceId: "cs_00000000-0000-4000-8000-000000000010" }
              : auth;
  if (
    (scenario.auth === "api-source" || scenario.auth === "service") &&
    selectedAuth?.method === "credential_source"
  ) {
    credentialSources.set(selectedAuth.sourceId, {
      id: selectedAuth.sourceId,
      namespaceId,
      name: scenario.auth === "service" ? "Research service managed token" : "Evaluation API key",
      type: "static",
      config: { provider_preset: scenario.auth === "service" ? "codex-pat" : "openai" },
      ref: { kind: "credential_source", namespaceId, id: selectedAuth.sourceId },
      state: "ready",
      createdAt,
    });
  }
  // The demo Agent was granted its harness authentication Secret or credential source, unless the
  // scenario left it out: an administrator's Credentials tab reads this grant (finding 2260).
  const harnessCredential =
    selectedAuth?.method === "credential_source"
      ? { kind: "credential_source", id: selectedAuth.sourceId }
      : selectedAuth && "source" in selectedAuth && selectedAuth.source.kind === "secret"
        ? { kind: "secret", id: selectedAuth.source.id }
        : null;
  if (harnessCredential && !scenario.harnessGrantMissing) {
    const roleId = `role_demo_${harnessCredential.kind}_operate`;
    if (!roles.some((role) => role.id === roleId)) {
      roles.push(
        storedIdentity({
          id: roleId,
          namespaceId,
          name:
            harnessCredential.kind === "secret"
              ? "Agent Secret operate"
              : "Agent Credential Source operate",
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
  const templates = createConnectionTemplateFixture(
    scenario.oauthCatalog,
    createdAt,
    namespaceId,
    nextId,
  );
  const presets = createPresetFixtures(scenario, namespaceId, auth);
  const networkPolicy = createNetworkPolicyFixture(scenario, {
    namespaceId,
    createdAt,
    candidateRevisionId,
    seedAgent: () => lifecycle.seedAgent(),
  });
  const ceiling = createCeilingFixture(scenario, createdAt);
  const answer = async (url: URL, method: string, body: unknown): Promise<Response> => {
    const path = url.pathname;
    const ceilingResponse = ceiling(path, method, body);
    if (ceilingResponse) {
      return ceilingResponse;
    }
    if (path === "/api/auth/providers" && method === "GET") {
      return response({
        oidc: scenario.oidcEnabled === true,
        ...(scenario.oidcEnabled
          ? {
              oidcSignIn: {
                label: "single sign-on",
                authorizationUrl: "https://idp.example.test/authorize",
              },
            }
          : {}),
        google: scenario.googleEnabled === true,
        password: scenario.passwordRecoveryOnly !== true,
        sessionBinding: scenario.oidcEnabled === true || scenario.googleEnabled === true,
      });
    }
    if (
      (path === "/api/auth/providers/oidc/start" || path === "/api/auth/providers/google/start") &&
      method === "POST"
    ) {
      // Keep the preview local; provider navigation needs real backend verification.
      return error(503);
    }
    if (
      (path === "/api/auth/providers/oidc/result" ||
        path === "/api/auth/providers/google/result") &&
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
            "The requested Namespace is not empty. It still contains Agents, Configurations and Secrets.",
            undefined,
            [
              { kind: "Agents", count: 1, ids: ["agt_00000000-0000-4000-8000-000000000003"] },
              {
                kind: "Configurations",
                count: 3,
                ids: ["cfg_00000000-0000-4000-8000-000000000004"],
              },
              // The caller cannot read this Secret, so the API counts it without its ID.
              { kind: "Secrets", count: 1, ids: [] },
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
    const match = path.match(/^\/namespaces\/([^/]+)\/(.*)$/);
    if (match) {
      const [, ns, resource = ""] = match;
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
            secrets: { create: true },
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
            ? [
                {
                  repositoryRef: "7101",
                  displayName: "Website",
                  allowedProfiles: ["github-repository"],
                  githubSelection: {
                    repository: "acme/site",
                    access: "write",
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
                    apiLimits: { pull_requests: "write" },
                    review: "b".repeat(64),
                  },
                },
              ]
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
      if (
        scenario.pluginImport &&
        method === "POST" &&
        (resource === "plugin-releases/preview" || resource === "plugin-releases")
      ) {
        if (scenario.pluginImport === "denied") {
          return error(403, "FORBIDDEN");
        }
        if (scenario.pluginImport === "invalid") {
          return error(422, "INVALID_REQUEST", "The package contains an unsafe relative path.");
        }
        const preview = {
          format: "claude",
          name: "weekly-reports",
          version: "1.0.0",
          description: "Prepare a weekly summary from the reporting service.",
          digest: previewDigest,
          archiveSha256: "0".repeat(64),
          skills: ["weekly-summary"],
          mcpServers: [
            { name: "reports", url: "https://reports.example.com/mcp", bearerEnv: "REPORTS_TOKEN" },
          ],
          unsupported: [
            {
              component: "hooks",
              reason: "This component does not run on the dedicated OpenClaw worker.",
            },
          ],
        };
        if (resource === "plugin-releases") {
          if (
            typeof body !== "object" ||
            body === null ||
            !("digest" in body) ||
            body.digest !== preview.digest
          ) {
            return error(422, "INVALID_REQUEST");
          }
          publishedPlugin = true;
        }
        return response(preview);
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
            input.type === "openai" &&
            scenario.credentialSourceTypes?.some(({ type }) => type === input.type)
          ) {
            const refs = Object(input.secrets) as Record<string, unknown>;
            const key = Object(refs.api_key) as Partial<SecretReference>;
            const secret = typeof key.id === "string" ? secrets.get(key.id) : undefined;
            if (
              typeof input.name !== "string" ||
              "secret" in input ||
              key.kind !== "secret" ||
              key.namespaceId !== namespaceId ||
              !secret
            ) {
              return error(400, "INVALID_REQUEST", "Choose a model Secret in this Namespace.");
            }
            const id = nextId("cs");
            const saved: StoredCredentialSource = {
              id,
              namespaceId,
              name: input.name,
              type: input.type,
              ownerCapability: "credential_gateway",
              config: {},
              secrets: { api_key: secret.ref },
              state: "ready",
              ref: { kind: "credential_source", namespaceId, id },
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
            "secrets" in input ||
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
          publishPlugins: scenario.pluginImport === "admin" || scenario.pluginImport === "invalid",
          delete: !scenario.namespaceDeleteDenied && !scenario.namespaceDeleteRestricted,
          agents: {
            create: !scenario.readOnlyPermissionSummary && !scenario.agentCreateRestricted,
          },
          secrets: { create: !scenario.secretCreateNotPermitted },
          // A read-only member is no Installation administrator either, nor is a member refused
          // Namespace delete.
          installation: {
            administer:
              !scenario.readOnlyPermissionSummary &&
              !scenario.observabilityDenied &&
              !scenario.namespaceDeleteDenied,
          },
        });
      }
      if (resource === "permissions/secrets" && method === "GET") {
        return response({ operateDenied });
      }
      // Members can configure browser access; guided provisioning remains administrator-only.
      if (resource === "agent-capabilities" && method === "GET") {
        const { agentProvisioning: _administratorOnly, ...capabilities } =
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
      const agentMatch = resource.match(/^agents\/([^/]+)(.*)$/);
      if (agentMatch) {
        const [, id = "", suffix = ""] = agentMatch;
        const saved = lifecycle.lookupAgent(id);
        if (!saved) {
          return error(404);
        }
        const policyReply = networkPolicy.serve(id, suffix, method, body, url);
        if (policyReply !== undefined) {
          return policyReply;
        }
        if (suffix === "/plugins/capabilities" && method === "GET" && scenario.pluginCapabilities) {
          return response({
            ...scenario.pluginCapabilities,
            discoveryCredential: scenario.pluginDiscoveryCredential ?? "required",
            ...(scenario.pluginDiscoveryCredential === "none"
              ? {}
              : scenario.auth === "oauth"
                ? { hostedCredential: "codex_account" }
                : scenario.auth === "api-source"
                  ? { hostedCredential: "api_key" }
                  : {}),
            ...(publishedPlugin && {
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
          publishedPlugin &&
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
            name: "weekly-reports 1.0.0 (4db48de7d3d1)",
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
        if (suffix === "/plugins" && method === "POST" && publishedPlugin) {
          return response({
            plugins: [
              {
                id: previewPluginId,
                name: "weekly-reports 1.0.0 (4db48de7d3d1)",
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
          return response(
            scenario.agentPermissionSummary ?? {
              update: allowed,
              deploy: allowed,
              operate: allowed,
              delete: allowed,
              administer: allowed,
              configurationUpdate: allowed,
              configurationRead: true,
              configurationSecretsOperate: allowed,
              configurationSecretsOperateDeniedBindings: [],
              agentSourcesOperate: allowed,
              sandboxPolicyRead: allowed,
              readLogs: allowed,
            },
          );
        }
        if (suffix === "/permissions/secrets" && method === "GET") {
          return response({
            operateDenied,
            unreadableOperateDenied: deniedSecrets.length - operateDenied.length,
          });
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
          return response(roles.map((role) => role.response));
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
          return response(bindings.map((binding) => binding.response));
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
      if (resource === "secrets") {
        if (method === "POST" && scenario.denySecretCreate) {
          return response(undefined, 403, "FORBIDDEN");
        }
        if (method === "GET") {
          return response(
            scenario.emptySecrets
              ? []
              : [...secrets.values()]
                  .filter(({ id }) => id !== scenario.unreadableSecretId)
                  .map((secret) => structuredClone(secret)),
          );
        }
        if (method === "POST") {
          if (
            body === null ||
            typeof body !== "object" ||
            !("name" in body) ||
            typeof body.name !== "string"
          ) {
            return error(400, "INVALID_REQUEST", "The preview requires a string Secret name.");
          }
          const name = body.name;
          if ([...secrets.values()].some((secret) => secret.name === name.trim())) {
            return response(undefined, 409, "RESOURCE_CONFLICT");
          }
          const id = nextId("sec");
          const secret = secretMetadata(id, name);
          secrets.set(secret.id, secret);
          return response(structuredClone(secret), 201);
        }
      }
      if (resource.startsWith("secrets/")) {
        const id = resource.split("/")[1] ?? "";
        const secret = secrets.get(id);
        if (!secret || id === scenario.unreadableSecretId) {
          return error(404);
        }
        if (method === "GET") {
          return response({
            ...structuredClone(secret),
            consumers: structuredClone(
              scenario.secretConsumers ?? {
                agents: [],
                configurations: [],
                credentialSources: [],
                provisioningRequests: [],
                unreadable: 0,
                truncated: false,
              },
            ),
            callerPermissions: { update: true, delete: true, ...scenario.secretCallerPermissions },
          });
        }
        if (method === "PATCH") {
          const updated = { ...secret };
          secrets.set(id, updated);
          return response(structuredClone(updated));
        }
        if (method === "DELETE") {
          const consumers = scenario.secretConsumers;
          if (
            consumers &&
            (consumers.unreadable ||
              consumers.truncated ||
              [
                consumers.agents,
                consumers.configurations,
                consumers.credentialSources,
                consumers.provisioningRequests,
              ].some((ids) => ids.length))
          ) {
            return response(undefined, 409, "RESOURCE_CONFLICT");
          }
          secrets.delete(id ?? "");
          return new Response(null, { status: 204 });
        }
      }
    }
    evidence.unhandled.push({ method, path });
    console.error(`Unconfigured story request: ${method} ${path}`);
    return error(501);
  };
  window.fetch = createFixtureFetch(scenario.rules ?? [], evidence.requests, answer);
}
