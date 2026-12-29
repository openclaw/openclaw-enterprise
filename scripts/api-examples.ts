import { AGENT_AUDIT_PROJECTION_VERSION } from "../packages/contracts/src/api/agent-audit.ts";

// Synthetic, source-backed examples for the HTTP contract. IDs are shared so
// related request/response examples describe the same resources.
const uuid = "123e4567-e89b-42d3-a456-426614174000";
const id = (prefix: string) => `${prefix}_${uuid}`;
const time = "2026-10-01T12:00:00.000Z";
const installationPrompt = {
  template:
    "{{#if repository_access}}\nYou have access to these repositories.\n{{repository_access}}\n{{/if}}",
};
const customPrompt =
  "Summarize your findings.\n{{#if repository_access}}\nYou have access to these repositories. Ask before pushing.\n{{repository_access}}\n{{/if}}";
const networkAddition = {
  id: "approved-service",
  host: "service.example.com",
  ports: [{ from: 443, to: 443 }],
};
const ceilingGrant = { ...networkAddition, binary: "/**" };
const installationCeiling = {
  installationId: id("ins"),
  version: 1,
  rules: [],
  updatedAt: time,
  updatedBy: "principal-administrator",
};
const namespaceId = id("ns");
const installation = {
  installationId: "123",
  accountId: "456",
  accountLogin: "example",
  accountType: "Organization",
  permissions: { metadata: "read", contents: "read" },
  suspended: false,
  tokenUrl: "https://api.github.com/app/installations/123/access_tokens",
};
const discoveredApp = { appId: "789", appName: "Example App", installations: [installation] };
const githubClient = {
  kind: "github-app",
  id: "ccr_423e4567-e89b-42d3-a456-426614174000",
  registrationId: "523e4567-e89b-42d3-a456-426614174000",
  displayName: discoveredApp.appName,
  appId: discoveredApp.appId,
  installations: discoveredApp.installations,
  allowedTokenUrls: [installation.tokenUrl],
  createdAt: time,
};
const discoveredRepo = { repositoryId: "234", repository: "example/site" };
const repoGrant = {
  ...discoveredRepo,
  namespaces: [{ namespaceId, access: "read" }],
};
const agentId = id("agt");
const configurationId = id("cfg");
const revisionId = id("rev");
const nativeBrowserOrigin = "https://agent-0123456789abcdef0123456789abcdef.agents.example.com";
const harnessAuth = { method: "credential_source", sourceId: id("cs") };
const credentialSources = [{ sourceId: harnessAuth.sourceId }];

export const configuration = {
  gateway: {
    mode: "local",
    bind: "lan",
    controlUi: { enabled: false },
    auth: { password: { source: "env", provider: "default", id: "OPENCLAW_GATEWAY_PASSWORD" } },
    http: { endpoints: { chatCompletions: { enabled: true } } },
  },
  agents: {
    defaults: {
      model: "codex/gpt-5.1-codex",
      models: { "codex/gpt-5.1-codex": { agentRuntime: { id: "codex" } } },
    },
  },
  models: {
    providers: {
      codex: {
        baseUrl: "http://127.0.0.1:9",
        api: "openai-responses",
        models: [{ id: "gpt-5.1-codex", name: "gpt-5.1-codex" }],
      },
    },
  },
  plugins: {
    allow: ["codex"],
    entries: {
      codex: {
        enabled: true,
        config: {
          appServer: {
            mode: "guardian",
            approvalPolicy: "on-request",
            sandbox: "read-only",
            transport: "websocket",
            url: "${APP_SERVER_URL}",
            authToken: "${APP_SERVER_TOKEN}",
          },
        },
      },
    },
  },
};

const namespace = { id: namespaceId, name: "engineering", status: "ready", createdAt: time };
const agent = {
  id: agentId,
  namespaceId,
  configurationId,
  name: "Documentation assistant",
  servicePrincipalId: "principal-docs-agent",
  backendId: null,
  harnessAuth,
  credentialSources,
  executionMode: "dedicated",
  gatewayManagedMode: true,
  desiredRuntimeState: "stopped",
  status: "active",
  createdAt: time,
};
const config = {
  id: configurationId,
  namespaceId,
  kind: "agent",
  generation: 1,
  values: configuration,
  createdAt: time,
};
const revision = {
  id: revisionId,
  namespaceId,
  agentId,
  revision: 1,
  development: true,
  configurationId,
  configurationKind: "agent",
  configurationGeneration: 1,
  gatewayManagedMode: true,
  configuration,
  compute: { id: "kubernetes", implementation: "kubernetes" },
  harness: {
    id: "codex",
    mode: "dedicated",
    version: "1",
    overrides: {},
    configuration: {
      modelProvider: {
        protocol: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        supportsStandaloneWebSearch: false,
      },
    },
  },
  backendId: null,
  harnessAuth,
  credentialSources,
  createdAt: time,
};
const source = {
  id: id("cs"),
  namespaceId,
  name: "Model credentials",
  type: "static",
  config: { provider_preset: "openai" },
  state: "ready",
  createdAt: time,
  ref: { kind: "credential_source", namespaceId, id: id("cs") },
};
const codexAccountSource = {
  kind: "credential_source",
  namespaceId,
  id: "cs_123e4567-e89b-42d3-a456-426614174004",
};
const account = { id: id("sa"), namespaceId, name: "Model service account" };
const role = {
  id: "role-source-operator",
  namespaceId,
  name: "Source operator",
  permissions: [{ action: "operate", resourceKind: "credential_source" }],
};
const binding = {
  id: "binding-agent-source",
  namespaceId,
  subjectId: agent.servicePrincipalId,
  subjectKind: "identity",
  roleId: role.id,
  resourceKind: "credential_source",
  resourceId: source.id,
};
const principal = { id: agent.servicePrincipalId, namespaceId };
const preset = {
  id: id("pre"),
  namespaceId,
  name: "Documentation assistant",
  createdAt: time,
  template: { configuration: { values: configuration }, agent: { executionMode: "dedicated" } },
};
const provisioning = {
  workId: "provision-docs-assistant",
  requestId: id("req"),
  status: "queued",
  phase: "admitted",
  attemptCount: 0,
  updatedAt: time,
  url: `/namespaces/${namespaceId}/agents/provision/provision-docs-assistant`,
};
const device = {
  status: "pending",
  session: { namespaceId, id: "sec_123e4567-e89b-42d3-a456-426614174001" },
  userCode: "ABCD-EFGH",
  verificationUrl: "https://auth.example.com/device",
  expiresAt: "2026-10-01T12:15:00.000Z",
  intervalSeconds: 5,
};
const plugin = {
  id: "documentation",
  name: "Documentation",
  description: "Search the documentation service.",
  tools: null,
};
const pluginPackageArchive =
  "H4sIAAAAAAACA+3UzU7EIBQFYNZ9ioa4tPzEjpPwBsbZzROQGdKihRKgLjS+u0wxYzJ7GxPPt6G5t7QL7iFMy2A9e0mzJ79FFI99v67F7Srkbnd9XutSyIc9aQXZwJKyjuX35H/6oHfpNBqnqaJjziEpzvVgfO7COhmJzXHg9ZXEJRNM8NphtbiODr2nXjtTvhFNmGO2fiilNxOTLU1F1330k8Bfk17tNCVej40fn58OB+bOG+df9jf5l/tyJSD/G+i6rrlEV7V1BJqzSadoQy7BVe1xcU5H+25a/d1nzWXHTz2P5tpBmgAAAAAAAAAAAAAAAAAAAAC29wVtDqOTACgAAA==";
const publishedPluginRelease = {
  id: "occ-plugin:reporting@1.0.0",
  archiveSha256: "f84641cc425249d58538a46747a9a6a1cc5aff8bc0dacd946e55afdfa748de8d",
  name: "reporting",
  version: "1.0.0",
  format: "agent-plugins",
  digest: "62ca5087c5dde09b9ef0613b508ba0a46e6838da65d12d43ebe2e822095e4f3a",
  skills: ["report"],
  mcpServers: [],
  unsupported: [],
};
const pluginDirectory = {
  canPublish: true,
  canUnpublish: true,
  plugins: [
    {
      id: "occ-import:" + publishedPluginRelease.digest,
      name: publishedPluginRelease.name,
      version: publishedPluginRelease.version,
      bundled: false,
      digest: publishedPluginRelease.digest,
      skillNames: publishedPluginRelease.skills,
      mcpServers: [],
    },
  ],
};
const pluginReleaseDetails = {
  skills: [
    {
      name: "oce-microsoft-graph",
      description: "Work with Microsoft Graph.",
      instructions: "# Microsoft Graph\n\nUse the configured account.",
    },
  ],
  mcpServers: [],
};
const catalog = { plugins: [plugin], nextCursor: null };
const policy = { id: id("sbp"), namespaceId, agentId, version: 1, additions: [] };
const withdrawal = {
  namespaceId,
  agentId,
  credentialSourceId: source.id,
  revisionId,
  state: "pending",
  withdrawalInProgress: true,
  requestedAt: time,
  requestedBy: "principal-administrator",
};
const userId = "user-docs-admin";
const authAccount = {
  userId,
  principalId: "principal-administrator",
  version: 1,
  disabled: false,
  methods: [{ methodId: "method-password", providerId: "credential", subject: userId }],
};
const scimStatus = {
  lastOperation: "issue",
  configured: true,
  enabled: true,
  version: 2,
  sourceId: "directory",
  providerId: "oidc:" + "a".repeat(64),
  baseUrl: "https://control.example.com/scim/v2",
  oidc: {
    displayName: "Example identity provider",
    issuer: "https://identity.example.com",
    clientId: "example-client",
    enrollment: { createAccount: true, assignGroups: true },
  },
  token: { active: true, generation: 1 },
  capabilities: { users: true, groups: false },
  availability: { available: true },
};
const sessionKey = "example-session-binding-not-a-credential";

const connectionTemplateId = id("ctp");
const inferenceConnectionTemplateId = "ctp_223e4567-e89b-42d3-a456-426614174000";
const modelProviderSettings = {
  displayName: "Research inference",
  baseUrl: "https://inference.example.com/v1",
  protocol: "openai-responses",
  models: [{ id: "research-model" }],
  defaultModelId: "research-model",
  connectionTemplateIds: [inferenceConnectionTemplateId],
};
const modelProvider = {
  ...modelProviderSettings,
  id: id("mpr"),
  settingsFingerprint: "a".repeat(64),
};
const inferenceConfigurationId = "cfg_223e4567-e89b-42d3-a456-426614174000";
const inferenceModelReference = "codex/research-model";
const inferenceConfiguration = {
  ...configuration,
  agents: {
    defaults: {
      model: inferenceModelReference,
      models: { [inferenceModelReference]: { agentRuntime: { id: "codex" } } },
    },
  },
  models: {
    providers: {
      codex: {
        ...configuration.models.providers.codex,
        models: [{ id: "research-model", name: "research-model" }],
      },
    },
  },
};
const inferenceAgent = {
  ...agent,
  id: "agt_223e4567-e89b-42d3-a456-426614174000",
  name: "Research assistant",
  configurationId: inferenceConfigurationId,
  servicePrincipalId: "principal-research-agent",
  modelProviderId: modelProvider.id,
};
const oauthClientId = id("ccr");
const oauthClientInput = {
  namespaceId,
  displayName: "Example provider client",
  clientId: "example-client",
  issuer: "https://accounts.example.com",
  allowedTokenUrls: ["https://accounts.example.com/token"],
  tokenEndpointAuthMethod: "client_secret_basic",
};
const oauthClient = {
  ...oauthClientInput,
  kind: "oauth2",
  id: oauthClientId,
  createdAt: time,
};
const connectionTemplateInput = {
  mode: "oauth",
  oauthMetadata: {
    grantType: "authorization_code",
    setup: "manual",
    issuer: oauthClient.issuer,
    authorizationUrl: "https://accounts.example.com/authorize",
    tokenUrl: "https://accounts.example.com/token",
    scopes: ["profile.read"],
  },
  destinations: [{ host: "api.example.com", port: 443, path: "/profile" }],
};
const createdConnectionTemplate = {
  id: connectionTemplateId,
  namespaceId,
  displayName: "Example account",
  createdAt: time,
  current: {
    ...connectionTemplateInput,
    templateId: connectionTemplateId,
    mode: "oauth",
    oauthMetadata: {
      ...connectionTemplateInput.oauthMetadata,
      authorizationParameters: {},
      configured: true,
      useSharedCallback: false,
      redirectUri: "https://console.example.com/oauth/callback/pna_exsFLTf_QoGvUipvvQ",
    },
    version: 1,
    createdAt: time,
  },
};
const connectionTemplate = {
  ...createdConnectionTemplate,
  current: { ...createdConnectionTemplate.current, version: 2 },
};
const mcpServerUrl = "https://tools.example.com/mcp";
const discovered = {
  serverUrl: mcpServerUrl,
  resource: mcpServerUrl,
  issuers: [oauthClient.issuer],
  issuer: oauthClient.issuer,
  authorizationUrl: connectionTemplateInput.oauthMetadata.authorizationUrl,
  tokenUrl: connectionTemplateInput.oauthMetadata.tokenUrl,
  requestedScopes: ["profile.read"],
  resourceScopes: ["profile.read"],
  tokenEndpointAuthMethods: ["client_secret_basic"],
};

const oauthSourceId = "cs_123e4567-e89b-42d3-a456-426614174001";
const oauthSource = {
  id: oauthSourceId,
  namespaceId,
  name: "Example account",
  type: "oauth2-refresh-token",
  state: "ready",
  connectionTemplateId,
  createdAt: time,
  ref: { kind: "credential_source", namespaceId, id: oauthSourceId },
  consent: {
    kind: "connection_template",
    version: 2,
    oauthClientId,
    ownerPrincipalId: userId,
    requestedScopes: connectionTemplateInput.oauthMetadata.scopes,
    grantedScopes: connectionTemplateInput.oauthMetadata.scopes,
    issuer: oauthClient.issuer,
    tokenUrl: connectionTemplateInput.oauthMetadata.tokenUrl,
    clientId: oauthClient.clientId,
    destinations: connectionTemplateInput.destinations,
  },
};

const linkedTurn = {
  id: "aud_019e8451-865d-4daf-a30d-b2be921186ce",
  occurredAt: "2026-10-01T11:31:00.000000Z",
  event: "runtime_activity",
  action: "openclaw.runtime.turn.completed",
  outcome: "success",
  details: {
    agentRevisionId: revisionId,
    runtimeSource: "openclaw",
    sessionId: uuid,
    turnId: "0f8a6dad-40e1-4121-8521-676796fdcf83",
    messageLink: "linked",
    messageId: "7501adc8-16ab-45d7-8ed8-a63bf342629f",
    outcome: "succeeded",
  },
};

const gatewayImportTarget = { name: "Imported Agent", model: "openai/gpt-5.1", sourceId: id("cs") };
const gatewayImportPreview = {
  ...gatewayImportTarget,
  previewId: uuid,
  installationId: id("ins"),
  namespaceId,
  actorId: "principal-administrator",
  expiresAt: time,
  imageDigest: "sha256:" + "a".repeat(64),
  archiveDigest: "b".repeat(64),
  inventoryDigest: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
  sourceReview: {
    version: 1,
    sha256: "c".repeat(64),
    excludedMetadata: 3,
    excludedRows: { agent: 0, shared: 1, client: 1 },
  },
  report: [
    {
      field: "credentials",
      decision: "omitted",
      reason: "Not transferred by Gateway import.",
      remedy: "Configure separately if needed.",
    },
  ],
  inventory: [],
};

export const parameterExamples = {
  previewId: uuid,
  "x-occ-import-metadata": Buffer.from(JSON.stringify(gatewayImportTarget)).toString("base64url"),
  ids: role.id,
  resourceKind: binding.resourceKind,
  resourceId: binding.resourceId,
  digest: publishedPluginRelease.digest,
  scope: "installation",
  pluginId: "occ-plugin:microsoft-graph@1.0.1",
  slotId: "account",
  auditEventId: linkedTurn.id,
  ref: uuid,
  projectionVersion: "6",
  end: "2026-10-01T12:00:00.000Z",
  callbackId: "pna_exsFLTf_QoGvUipvvQ",
  automationId: "cron-example",
  expectedConfigRevision: "revision-1",
  modelProviderId: modelProvider.id,
  "x-occ-session-key": "s".repeat(43),
  origin: "https://console.example.com",
  oauthClientId,
  credentialClientId: oauthClientId,
  githubAppClientId: githubClient.id,
  githubInstallationId: installation.installationId,
  installationId: installation.installationId,
  savedOnly: "true",
  connectionTemplateId,
  key: "review-1",
  expectedConfigurationId: configurationId,
  expectedActiveRevisionId: revisionId,
  expectedPlatformDrivers: '["reports"]',
  expectedGeneration: "1",
  development: "true",
  harnessOverrides: "{}",
  namespaceId,
  agentId,
  configurationId,
  revisionId,
  deploymentId: revisionId,
  sessionId: device.session.id,
  credentialSourceId: source.id,
  serviceAccountId: account.id,
  presetId: preset.id,
  roleId: role.id,
  bindingId: binding.id,
  servicePrincipalId: principal.id,
  userId,
  providerKey: "okta",
  methodId: "method-password",
  keyId: "key-docs-automation",
  workId: provisioning.workId,
  approvalId: "approval-documentation",
  agentKey: uuid.replaceAll("-", ""),
  name: "AGENTS.md",
  facet: "networking",
  pod: "agent-docs-0",
  container: "agent",
  minLevel: "info",
  force: "false",
  source: "agent",
  previous: "false",
  download: "false",
  tailLines: "100",
  sinceSeconds: "300",
  offset: "0",
  limit: "20",
  cursor: "opaque-cursor-from-the-previous-response",
  code: "example-provider-code",
  iss: connectionTemplateInput.oauthMetadata.issuer,
  state: "example-browser-bound-state",
  error: "access_denied",
  error_description: "The user declined sign-in.",
};

export const requestExamples = {
  updateInstallationAuditRetentionPolicy: {
    retentionDays: 365,
    expectedVersion: null,
    confirmHistoryExpiry: true,
  },
  updateInstallationAuditCapturePolicy: {
    enabled: true,
    allowNamespaceOverride: true,
    allowAuditDeletion: false,
    contentRetentionDays: 7,
    maxItemBytes: 65536,
    capacityBytes: 10485760,
  },
  updateNamespaceAuditCapturePolicy: { enabled: false },
  createAgentAutomation: {
    name: "Morning report",
    enabled: true,
    schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
    prompt: "Prepare a report.",
  },
  updateAgentAutomation: { expectedConfigRevision: "revision-1", enabled: false },
  chatWithAgent: {
    messages: [{ role: "user", content: "Reply with a short greeting." }],
    stream: false,
  },
  launchAgentNativeAdmin: {},
  confirmAgentNativeAdmin: { intentId: uuid, challenge: "c".repeat(43) },
  startNamespaceConnection: { connectionTemplateId, oauthClientId },
  createModelProvider: modelProviderSettings,
  updateModelProvider: {
    ...modelProviderSettings,
    expectedSettingsFingerprint: modelProvider.settingsFingerprint,
  },
  createConnectionTemplate: {
    ...connectionTemplateInput,
    namespaceId,
    displayName: connectionTemplate.displayName,
  },
  updateConnectionTemplate: { displayName: "Engineering account" },
  discoverConnectionTemplate: { serverUrl: mcpServerUrl },
  createCredentialClient: {
    kind: "oauth2",
    ...oauthClientInput,
    clientSecret: "example-client-secret",
  },
  previewGitHubApp: { appId: discoveredApp.appId, privateKey: "example-app-private-key" },
  updateGitHubAppInstallations: { version: uuid, installations: [installation] },
  updateGitHubAppRepositories: { version: uuid, changes: [repoGrant] },
  rotateCredentialClient: { kind: "oauth2", clientSecret: "replacement-example-client-secret" },
  deployAgent: { development: true },
  deployAgentFirst: {
    development: true,
    key: "review-1",
    expectedConfigurationId: configurationId,
    expectedGeneration: 1,
  },
  bootstrapInstallation: { name: "Engineering" },
  createNamespace: { name: namespace.name },
  createConfiguration: { kind: "agent", values: inferenceConfiguration },
  updateConfiguration: { expectedGeneration: 1, values: configuration },
  createAgent: {
    name: inferenceAgent.name,
    configurationId: inferenceConfigurationId,
    modelProviderId: modelProvider.id,
    executionMode: "dedicated",
  },
  updateAgent: { configurationId, executionMode: "dedicated", harnessAuth, credentialSources },
  provisionAgent: {
    development: true,
    name: agent.name,
    requestId: provisioning.requestId,
    configuration: { kind: "agent", values: configuration },
    executionMode: "dedicated",
    harnessAuth,
  },
  validateAgentCreate: {
    development: true,
    name: agent.name,
    configuration: { kind: "agent", values: configuration },
    executionMode: "dedicated",
    harnessAuth,
  },
  createCredentialSource: {
    name: source.name,
    type: source.type,
    config: source.config,
    secret: "replace-with-your-authorized-model-key",
  },
  updateCredentialSource: { secret: "replace-with-your-rotated-model-key" },
  pushAgentCredentials: { sources: [source.id] },
  createServiceAccount: { name: account.name },
  createServiceAccountCredential: {},
  createIAMRole: { name: role.name, permissions: role.permissions },
  createIAMAccessBinding: {
    subjectKind: "identity",
    subjectId: principal.id,
    roleId: role.id,
    resourceKind: "credential_source",
    resourceId: source.id,
  },
  createIAMServicePrincipal: {},
  createPreset: { name: preset.name, template: preset.template },
  updatePreset: { name: "Updated documentation assistant", template: preset.template },
  putAgentWorkspaceFile: { content: "Explain your changes and verify the affected behavior.\n" },
  discoverAgentModels: {
    provider: "openai",
    authMethod: "api_key",
    apiKey: "replace-with-your-authorized-model-key",
  },
  listPluginMarketplace: { repositoryUrl: "https://github.com/example/marketplace", ref: "main" },
  discoverPluginReleaseTools: {
    scope: "namespace",
    pluginId: "occ-import:" + publishedPluginRelease.digest,
    slot: "docs",
  },
  discoverInstallationPluginReleaseTools: {
    scope: "installation",
    pluginId: "occ-import:" + publishedPluginRelease.digest,
    slot: "docs",
  },
  previewPluginRelease: { archiveBase64: pluginPackageArchive },
  publishPluginRelease: {
    archiveBase64: pluginPackageArchive,
    digest: publishedPluginRelease.digest,
    archiveSha256: publishedPluginRelease.archiveSha256,
  },
  listInstallationPluginMarketplace: {
    repositoryUrl: "https://github.com/example/marketplace",
    ref: "main",
  },
  previewInstallationPluginRelease: { archiveBase64: pluginPackageArchive },
  publishInstallationPluginRelease: {
    archiveBase64: pluginPackageArchive,
    digest: publishedPluginRelease.digest,
    archiveSha256: publishedPluginRelease.archiveSha256,
  },
  discoverAgentPlugins: { harnessId: "codex", credentialSource: codexAccountSource },
  discoverAgentPluginDetails: {
    harnessId: "codex",
    credentialSource: codexAccountSource,
    pluginId: plugin.id,
  },
  discoverSavedAgentPlugins: {},
  discoverSavedAgentPluginDetails: { pluginId: plugin.id },
  lookupChannelDirectory: {
    provider: "slack",
    kind: "channels",
    sourceId: source.id,
    query: "engineering",
  },
  startAgentDeviceAuthorization: { harnessId: "codex" },
  startSavedAgentDeviceAuthorization: { harnessId: "codex" },
  pollAgentDeviceAuthorization: {},
  pollSavedAgentDeviceAuthorization: {},
  provisionAgentRuntimeCredentials: {},
  updateInstallationAgentSystemPrompt: { template: customPrompt },
  updateInstallationSandboxNetworkPolicyCeiling: { expectedVersion: 1, rules: [ceilingGrant] },
  updateAgentSandboxPolicy: { expectedVersion: 1, additions: [networkAddition] },
  validateInstallationSandboxNetworkPolicyCeiling: { expectedVersion: 1, rules: [ceilingGrant] },
  validateAgentSandboxPolicy: { expectedVersion: 1, additions: [networkAddition] },
  applyAgentSandboxPolicy: { expectedVersion: 1, revisionId },
  TEMPORARY_API_WILL_BREAK_IN_FUTURE_setAgentSandboxPolicyEditing: { enabled: true },
  removeAgentStandingApproval: { expectedGeneration: 1 },
  enableScim: { expectedVersion: 0 },
  enableScimGroups: { expectedVersion: 2 },
  disableScimGroups: { expectedVersion: 3 },
  issueScimToken: { expectedVersion: 1 },
  rotateScimToken: { expectedVersion: 2 },
  disableScim: { expectedVersion: 3 },
  revokeScimToken: { expectedVersion: 2 },
  createAuthAccount: {
    email: "admin@example.com",
    name: "Documentation administrator",
    password: "replace-with-a-unique-password",
  },
  signInEmail: { email: "admin@example.com", password: "replace-with-a-unique-password" },
  disableAuthAccount: { expectedVersion: 1 },
  enableAuthAccount: { expectedVersion: 2 },
  detachAuthMethod: { expectedVersion: 1 },
  attachGoogleIdentity: { expectedVersion: 1, subject: "123456789012345678901" },
  attachOidcIdentity: { expectedVersion: 1, subject: "provider-subject-docs-admin" },
  attachNamedOidcIdentity: {
    expectedVersion: 1,
    subject: "provider-subject-docs-admin",
    expectedIssuer: "https://idp.example.test/",
    expectedClientId: "console",
  },
  revokeAuthAccountSessions: { expectedVersion: 1 },
  replaceAuthRecovery: {
    expectedCurrentUserId: userId,
    expectedVersion: 1,
    userId: "user-recovery-admin",
  },
  createServiceKey: {
    name: "Documentation automation",
    servicePrincipalId: principal.id,
    namespaceId,
    expiresIn: 86400,
  },
  confirmGoogleSignIn: { attemptId: "example".padEnd(43, "0") },
  confirmOidcSignIn: { attemptId: "example".padEnd(43, "0") },
  confirmNamedOidcSignIn: { attemptId: "example".padEnd(43, "0") },
};

const serviceKey = {
  id: "key-docs-automation",
  name: "Documentation automation",
  namespaceId,
  servicePrincipalId: principal.id,
  expiresAt: "2026-10-02T12:00:00.000Z",
};

const idleCleanup = {
  state: "idle",
  lastSuccessAt: time,
  lastFailureAt: null,
  consecutiveFailures: 0,
  removedRows: 0,
};
const available = (remainingBytes: number) => ({ state: "available", remainingBytes });

// Values below are data members. The generator adds the common meta envelope.
export const responseExamples = {
  createGatewayImportPreview: gatewayImportPreview,
  getGatewayImportPreview: gatewayImportPreview,
  createAgentAutomation: {
    id: "cron-example",
    configRevision: "revision-1",
    name: "Morning report",
    enabled: true,
    schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
    payload: { kind: "agentTurn", message: "Prepare a report." },
  },
  getAgentAutomation: {
    id: "cron-example",
    configRevision: "revision-1",
    name: "Morning report",
    enabled: true,
    schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
  },
  updateAgentAutomation: {
    id: "cron-example",
    configRevision: "revision-2",
    name: "Morning report",
    enabled: false,
  },
  listAgentAutomations: { jobs: [], total: 0, nextOffset: null },
  listAgentAutomationRuns: { entries: [], total: 0, nextOffset: null },
  createModelProvider: modelProvider,
  updateModelProvider: modelProvider,
  getModelProvider: modelProvider,
  listModelProviders: [modelProvider],
  listUsableModelProviders: [modelProvider],
  chatWithAgent: {
    id: "chatcmpl-example",
    object: "chat.completion",
    created: 1792411200,
    model: "openclaw:main",
    choices: [
      { index: 0, message: { role: "assistant", content: "Hello." }, finish_reason: "stop" },
    ],
  },
  listUsableConnectionTemplates: [connectionTemplate],
  listEligibleOAuthClients: [oauthClient],
  startNamespaceConnection: {
    authorizationUrl: "https://accounts.example.com/authorize?state=example-state",
    expiresAt: time,
  },
  listConnectionTemplates: [connectionTemplate],
  getConnectionTemplate: connectionTemplate,
  createConnectionTemplate: createdConnectionTemplate,
  updateConnectionTemplate: { ...connectionTemplate, displayName: "Engineering account" },
  discoverConnectionTemplate: discovered,
  listCredentialClients: [oauthClient],
  createCredentialClient: oauthClient,
  previewGitHubApp: discoveredApp,
  listGitHubAppInstallations: { ...discoveredApp, approved: [installation], version: uuid },
  updateGitHubAppInstallations: githubClient,
  listGitHubAppRepositories: {
    version: uuid,
    installation,
    repositories: [discoveredRepo],
    limits: [repoGrant],
  },
  updateGitHubAppRepositories: { version: uuid },
  rotateCredentialClient: oauthClient,
  getInstallationAgentSystemPrompt: installationPrompt,
  updateInstallationAgentSystemPrompt: { template: customPrompt },
  getInstallationSandboxNetworkPolicyCeiling: installationCeiling,
  updateInstallationSandboxNetworkPolicyCeiling: {
    ...installationCeiling,
    version: 2,
    rules: [ceilingGrant],
  },
  getInstallation: { id: id("ins"), name: "Engineering", createdAt: time },
  getInstallationAuditDeliveryHealth: {
    scope: "controller_process",
    writer: {
      state: "healthy",
      queuedEvents: 0,
      oldestQueuedAgeMs: null,
      queuedBytes: 0,
      failedDeliveries: 0,
      lostEvents: 0,
      unconfirmedEvents: 0,
      lostContentItems: 0,
      unconfirmedContentItems: 0,
    },
    cleanup: { expiry: idleCleanup, purge: idleCleanup },
  },
  getInstallationAuditStorageStatus: {
    scope: "installation_database",
    measuredAt: time,
    metadata: {
      auditEventsRelationBytes: 1048576,
      descriptorsRelationBytes: 65536,
      totalRelationBytes: 1114112,
      maxBytes: 1073741824,
      maxBytesSource: "default",
      writerThresholdPercent: {
        openShell: 75,
        gatewayRuntime: 90,
        descriptors: 90,
        ordinaryEvents: 99,
        allEvents: 100,
      },
      writerThresholdStatus: {
        openShell: available(804192256),
        gatewayRuntime: available(965253529),
        descriptors: available(965253529),
        ordinaryEvents: available(1061890293),
        allEvents: available(1072627712),
      },
    },
    protectedContent: {
      usedBytes: 0,
      remainingBytes: null,
      policyCapacityBytes: null,
      capacityState: "disabled",
      capturePolicyVersion: "off",
    },
  },
  getInstallationAuditRetentionPolicy: {
    metadata: { retentionDays: null, version: null },
    protectedContent: { newContentRetentionDays: null, capturePolicyVersion: "off" },
  },
  updateInstallationAuditRetentionPolicy: {
    metadata: { retentionDays: 365, version: uuid, updatedBy: id("prn"), updatedAt: time },
    protectedContent: { newContentRetentionDays: null, capturePolicyVersion: "off" },
  },
  getInstallationAuditCapturePolicy: {
    version: "off",
    policy: { enabled: false, allowNamespaceOverride: false, allowAuditDeletion: false },
  },
  updateInstallationAuditCapturePolicy: {
    version: uuid,
    policy: requestExamples.updateInstallationAuditCapturePolicy,
    updatedBy: id("prn"),
    updatedAt: time,
  },
  getNamespaceAuditCapturePolicy: {
    installationVersion: uuid,
    override: null,
    effective: {
      version: uuid,
      enabled: true,
      contentRetentionDays: 7,
      maxItemBytes: 65536,
      capacityBytes: 10485760,
    },
  },
  updateNamespaceAuditCapturePolicy: {
    installationVersion: uuid,
    override: { version: uuid, policy: { enabled: false }, updatedBy: id("prn"), updatedAt: time },
    effective: { version: `${uuid}.${uuid}`, enabled: false },
  },
  bootstrapInstallation: { id: id("ins"), name: "Engineering", createdAt: time },
  getInstallationDeploymentInventory: {
    installationId: id("ins"),
    namespaces: [
      {
        id: namespaceId,
        status: "ready",
        agents: [
          {
            id: agentId,
            status: "active",
            executionMode: "dedicated",
            desiredRuntimeState: "stopped",
            deploymentInProgress: false,
          },
        ],
      },
    ],
  },
  discoverInstallationConfigurations: { configurations: [] },
  discoverAgentConfigurations: { configurations: [] },
  listNamespaces: [namespace],
  getNamespace: namespace,
  createNamespace: { ...namespace, status: "provisioning" },
  deleteNamespace: { ...namespace, status: "deleting" },
  listAgents: [agent],
  getAgent: agent,
  createAgent: inferenceAgent,
  updateAgent: agent,
  deleteAgent: { ...agent, status: "deleting" },
  stopAgent: agent,
  createConfiguration: { ...config, id: inferenceConfigurationId, values: inferenceConfiguration },
  getConfiguration: config,
  updateConfiguration: { ...config, generation: 2 },
  deployAgentFirst: {
    revisionId,
    namespaceId,
    agentId,
    configurationId,
    configurationGeneration: 1,
    createdAt: time,
  },
  recoverAgentFirstDeployment: {
    revisionId,
    namespaceId,
    agentId,
    configurationId,
    configurationGeneration: 1,
    createdAt: time,
  },
  deployAgent: revision,
  getAgentRevision: revision,
  listDeletedAgents: {
    agents: [
      {
        agentId,
        namespaceId,
        name: "Release analyst",
        deletedByActorId: id("prn"),
        deletedAt: time,
        auditDisposition: "keep",
        auditHistoryCoverage: "complete",
      },
    ],
    nextCursor: null,
  },
  getDeletedAgent: {
    agentId,
    namespaceId,
    name: "Release analyst",
    deletedByActorId: id("prn"),
    deletedAt: time,
    auditDisposition: "keep",
    auditHistoryCoverage: "complete",
  },
  requestAgentAuditDeletion: {
    agentId,
    namespaceId,
    requestedBy: id("prn"),
    policyVersion: uuid,
    requestedAt: time,
    completedAt: null,
    blockedReason: null,
    previouslyReportedCompletedAt: null,
  },
  getAgentAuditDeletion: {
    agentId,
    namespaceId,
    requestedBy: id("prn"),
    policyVersion: uuid,
    requestedAt: time,
    completedAt: time,
    blockedReason: null,
    previouslyReportedCompletedAt: null,
  },
  getAgentAuditEventContent: {
    descriptor: {
      kind: "message_input",
      status: "captured",
      capturePolicyVersion: uuid,
      ref: uuid,
    },
    mediaType: "text/plain",
    content: "Summarize the release notes.",
  },
  getAgentAuditEventMessage: {
    event: linkedTurn,
    message: { role: "user", text: "Summarize the release notes." },
  },
  listAgentAuditEvents: {
    projectionVersion: AGENT_AUDIT_PROJECTION_VERSION,
    window: { start: "2026-09-30T12:00:00.000Z", end: time },
    events: [
      {
        id: "aud_123e4567-e89b-42d3-a456-426614174002",
        occurredAt: "2026-10-01T11:31:01.000000Z",
        event: "http_chat",
        action: "openclaw.agents.chat.completed",
        outcome: "success",
        actorId: id("prn"),
        requestId: id("req"),
        agentRevisionId: revisionId,
        messageCount: 3,
        turnId: linkedTurn.details.turnId,
      },
      linkedTurn,
      {
        id: id("aud"),
        occurredAt: "2026-10-01T11:30:00.000000Z",
        event: "api_request",
        outcome: "success",
        actorId: id("prn"),
        requestId: id("req"),
        operationId: "getAgent",
      },
      {
        id: "aud_123e4567-e89b-42d3-a456-426614174001",
        occurredAt: "2026-10-01T11:00:00.000000Z",
        event: "agent_lifecycle",
        action: "openclaw.agents.deploy",
        outcome: "success",
        actorId: id("prn"),
        agentRevisionId: revisionId,
      },
    ],
    nextCursor: null,
  },
  listAgentRevisions: [
    {
      id: revisionId,
      namespaceId,
      agentId,
      revision: 1,
      development: revision.development,
      configurationId,
      configurationGeneration: 1,
      backendId: null,
      harness: revision.harness,
      createdAt: time,
      deploymentStatus: "succeeded",
      deploymentErrorCode: null,
    },
  ],
  provisionAgent: { provisioning },
  retryAgentProvisioning: provisioning,
  getAgentProvisioning: provisioning,
  getAgentDeployment: {
    namespaceId,
    agentId,
    deploymentId: revisionId,
    status: "succeeded",
    error: null,
    progress: null,
    cleanup: null,
    warnings: [],
  },
  diagnoseAgentDeployment: {
    revisionId,
    observedAt: time,
    checks: [{ component: "harness", check: "running", state: "succeeded", checkedAt: time }],
  },
  getAgentDeploymentRuntime: {
    revisionId,
    observedAt: time,
    pods: [],
    sources: [
      {
        id: "agent",
        kind: "container",
        available: false,
        unavailableCode: "NO_POD",
        pods: [],
        retention: "Pod lifetime",
      },
    ],
  },
  getAgentDeploymentRuntimeLogs: {
    revisionId,
    source: "agent",
    observedAt: time,
    records: [],
    cursor: null,
    stream: null,
    truncated: false,
    withheld: 0,
  },
  getAgentHarnessStatus: { status: "unobserved" },
  getAgentNativeAdmin: { status: "stopped" },
  launchAgentNativeAdmin: {
    intentId: uuid,
    origin: nativeBrowserOrigin,
    landingUrl: `${nativeBrowserOrigin}/__occ/native-admin/launch?intent=${uuid}`,
  },
  confirmAgentNativeAdmin: {
    intentId: uuid,
    exchange: "e".repeat(43),
    redeemUrl: `${nativeBrowserOrigin}/__occ/native-admin/redeem`,
  },
  getAgentRuntimeImages: { status: "undeployed", images: [] },
  getAgentRuntimeCredentials: { transportConfigured: true },
  provisionAgentRuntimeCredentials: { transportConfigured: true },
  getAgentCallerPermissions: {
    administer: true,
    agentSourcesOperate: true,
    configurationRead: true,
    configurationSecretsOperate: true,
    configurationSecretsOperateDeniedBindings: [],
    configurationUpdate: true,
    delete: true,
    deploy: true,
    deployGrantsSources: true,
    interact: true,
    operate: true,
    readLogs: true,
    sandboxPolicyRead: true,
    update: true,
  },
  getNamespaceAgentCapabilities: {
    capabilities: {
      modelCredentialSourcePresets: ["openai", "codex-pat"],
      openclaw: { executionModes: ["dedicated"] },
    },
  },
  getAgentConfigurationSchema: {
    runtime: { commit: "67f29364a94a82f93ca37e28f7e2d980ae05205a" },
    schema: {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: {
        gateway: {
          type: "object",
          properties: { port: { type: "integer", exclusiveMinimum: 0, maximum: 65535 } },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    uiHints: {
      gateway: {
        advanced: true,
        label: "Gateway",
        order: 30,
        docsUrl: "https://docs.openclaw.ai/gateway/configuration",
      },
      "gateway.port": {
        advanced: false,
        label: "Gateway Port",
        help: "TCP port used by the gateway listener for API, web app, and channel-facing ingress paths.",
      },
    },
  },
  getNamespaceCallerPermissions: {
    publishPlugins: true,
    delete: true,
    agents: { create: true },
    installation: { administer: true },
  },
  startAgentDeviceAuthorization: device,
  startSavedAgentDeviceAuthorization: device,
  pollAgentDeviceAuthorization: device,
  pollSavedAgentDeviceAuthorization: device,
  discoverAgentModels: [{ id: "gpt-5.1-codex", name: "gpt-5.1-codex" }],
  listPluginReleases: pluginDirectory,
  getPluginReleaseDetails: pluginReleaseDetails,
  discoverPluginReleaseTools: { tools: ["search"] },
  discoverInstallationPluginReleaseTools: { tools: ["search"] },
  getInstallationPluginReleaseDetails: pluginReleaseDetails,
  listInstallationPluginReleases: pluginDirectory,
  listPluginMarketplace: {
    commit: "a".repeat(40),
    entries: [{ name: "reporting", available: true }],
  },
  previewPluginRelease: publishedPluginRelease,
  publishPluginRelease: publishedPluginRelease,
  listInstallationPluginMarketplace: {
    commit: "a".repeat(40),
    entries: [{ name: "reporting", available: true }],
  },
  previewInstallationPluginRelease: publishedPluginRelease,
  publishInstallationPluginRelease: publishedPluginRelease,
  discoverAgentPlugins: catalog,
  discoverSavedAgentPlugins: catalog,
  discoverAgentPluginDetails: plugin,
  discoverSavedAgentPluginDetails: plugin,
  getSavedAgentPluginPolicyCapabilities: {
    driver: { id: "codex", implementation: "codex" },
    discoveryCredential: "required",
    catalog: "default",
    driverPolicySchema: {},
    tools: { enabled: true, approval: ["all_actions"], reviewer: ["human"] },
    toolDefaults: { enabled: true, approval: ["all_actions"], reviewer: ["human"] },
  },
  listAgentStandingApprovalScopes: [],
  listAgentStandingApprovals: [],
  getAgentSandboxPolicy: {
    policy,
    editingEnabled: true,
    protectedExecution: false,
    ceiling: [ceilingGrant],
    repositoryNetworkPolicyCeiling: [],
    defaults: {},
    capability: { distinguishesExecutable: true, wildcards: true, portRanges: true, live: true },
  },
  updateAgentSandboxPolicy: { ...policy, version: 2, additions: [ceilingGrant] },
  applyAgentSandboxPolicy: {
    ...policy,
    application: {
      id: uuid,
      revisionId,
      policyVersion: 1,
      state: "pending",
      requestedBy: "principal-administrator",
      requestedAt: time,
    },
  },
  TEMPORARY_API_WILL_BREAK_IN_FUTURE_setAgentSandboxPolicyEditing: agent,
  validateInstallationSandboxNetworkPolicyCeiling: {
    success: true,
    data: { rules: [ceilingGrant] },
  },
  validateAgentSandboxPolicy: {
    success: true,
    data: { additions: [ceilingGrant], restrictions: [] },
  },
  getAgentSandboxRecommendations: { recommendations: [], truncated: false },
  withdrawAgentCredentialSource: withdrawal,
  pushAgentCredentials: { results: [{ sourceId: source.id, outcome: "succeeded" }] },
  getAgentCredentialWithdrawal: withdrawal,
  getAgentWorkspaceFile: {
    name: "AGENTS.md",
    content: "Explain your changes and verify the affected behavior.\n",
  },
  putAgentWorkspaceFile: { name: "AGENTS.md", size: 54 },
  lookupChannelDirectory: {
    candidates: [{ id: "C0123456789", name: "engineering" }],
    complete: true,
    workspaceId: "T0123456789",
    workspaceName: "Engineering",
  },
  listCredentialSources: [source, oauthSource],
  createCredentialSource: source,
  getCredentialSource: oauthSource,
  updateCredentialSource: source,
  rotateCredentialSource: oauthSource,
  deleteServiceAccount: { id: account.id, namespaceId, revocation: "skipped" },
  listServiceAccounts: [account],
  createServiceAccount: account,
  getServiceAccount: account,
  createServiceAccountCredential: { ...account, credentialSourceId: source.id },
  listIAMRoles: [role],
  getIAMRole: role,
  createIAMRole: role,
  listIAMAccessBindings: [binding],
  getIAMAccessBinding: binding,
  createIAMAccessBinding: binding,
  listIAMServicePrincipals: [principal],
  getIAMServicePrincipal: principal,
  createIAMServicePrincipal: principal,
  listPresets: [{ id: preset.id, namespaceId, name: preset.name, createdAt: time }],
  getPreset: preset,
  createPreset: preset,
  updatePreset: preset,
  listBackends: [],
  getObservability: { url: null },
  getScimConfiguration: scimStatus,
  enableScimGroups: {
    status: {
      ...scimStatus,
      version: 3,
      lastOperation: "groups.enable",
      capabilities: { users: true, groups: true },
    },
  },
  disableScimGroups: { status: { ...scimStatus, version: 4, lastOperation: "groups.disable" } },
  enableScim: {
    status: {
      ...scimStatus,
      lastOperation: "enable",
      version: 1,
      token: { active: false, generation: 0 },
    },
  },
  issueScimToken: { status: scimStatus, bearer: "x".repeat(43) },
  rotateScimToken: {
    status: {
      ...scimStatus,
      lastOperation: "rotate",
      version: 3,
      token: { active: true, generation: 2 },
    },
    bearer: "y".repeat(43),
  },
  disableScim: {
    status: {
      ...scimStatus,
      lastOperation: "disable",
      enabled: false,
      version: 4,
      token: { active: false, generation: 3 },
    },
  },
  revokeScimToken: {
    status: {
      ...scimStatus,
      lastOperation: "revoke",
      enabled: true,
      version: 3,
      token: { active: false, generation: 2 },
    },
  },
  createAuthAccount: {
    id: userId,
    email: "admin@example.com",
    name: "Documentation administrator",
    principalId: authAccount.principalId,
  },
  getAuthAccount: authAccount,
  listAgentAccountDisplayNames: [
    { principalId: authAccount.principalId, displayName: "Morgan Chen" },
  ],
  disableAuthAccount: { userId },
  enableAuthAccount: { userId },
  detachAuthMethod: { userId },
  attachGoogleIdentity: { userId },
  attachOidcIdentity: { userId },
  attachNamedOidcIdentity: { userId },
  revokeAuthAccountSessions: { userId },
  enrolAuthAccount: { userId, principalId: authAccount.principalId, version: 1, created: true },
  getAuthProviders: {
    google: false,
    oidc: false,
    oidcProviders: [
      {
        key: "okta",
        route: "oidc/okta",
        label: "Company SSO",
        authorizationUrl: "https://idp.example.test/authorize",
      },
    ],
    password: false,
    sessionBinding: true,
  },
  getAuthSession: null,
  signInEmail: { authenticated: true },
  signOut: {},
  getAuthRecovery: { userId, methodId: "method-password", principalId: authAccount.principalId },
  replaceAuthRecovery: {
    changed: true,
    userId: "user-recovery-admin",
    methodId: "method-recovery-password",
    principalId: "principal-recovery-administrator",
  },
  listServiceKeys: { available: true, keys: [serviceKey] },
  createServiceKey: { ...serviceKey, key: "example-key-not-valid-for-authentication" },
  revokeServiceKey: { id: "key-docs-automation", revoked: true },
  startGoogleSignIn: {
    attemptId: "example".padEnd(43, "0"),
    url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=example&state=example-browser-bound-state",
  },
  startOidcSignIn: {
    attemptId: "example".padEnd(43, "0"),
    url: "https://identity.example.com/authorize?client_id=example&state=example-browser-bound-state",
  },
  startNamedOidcSignIn: {
    attemptId: "example".padEnd(43, "0"),
    url: "https://idp.example.test/authorize?client_id=console&state=example-browser-bound-state",
  },
  confirmGoogleSignIn: { sessionKey },
  confirmOidcSignIn: { sessionKey },
  confirmNamedOidcSignIn: { sessionKey },
  resolveAgentNativeAdminReturn: { agentId, namespaceId },
};

export const errorExamples = {
  400: ["INVALID_REQUEST", "The request does not match the operation contract."],
  401: ["UNAUTHENTICATED", "The caller did not provide valid credentials."],
  403: ["FORBIDDEN", "The caller is not allowed to perform this operation."],
  404: ["NOT_FOUND", "The requested platform resource was not found."],
  408: ["REQUEST_TIMEOUT", "The request body deadline expired."],
  409: ["RESOURCE_CONFLICT", "The requested operation conflicts with the current resource state."],
  413: ["PAYLOAD_TOO_LARGE", "The request body exceeds the permitted size."],
  422: ["INVALID_REQUEST", "The uploaded plugin package cannot be inspected."],
  415: ["UNSUPPORTED_MEDIA_TYPE", "The request content type is not supported."],
  429: ["RATE_LIMITED", "Too many requests. Retry later."],
  500: ["INTERNAL_ERROR", "The platform request could not be completed."],
  501: ["NOT_IMPLEMENTED", "The selected Driver does not support this operation."],
  502: ["BAD_GATEWAY", "The Agent request was interrupted."],
  503: ["DEPENDENCY_UNAVAILABLE", "A required dependency is unavailable."],
  504: ["GATEWAY_TIMEOUT", "The runtime request timed out."],
} satisfies Record<number, readonly [string, string]>;
export const meta = { requestId: id("req") };

const pickerMeta = {
  ...meta,
  githubInstallations: [
    {
      githubAppClientId: githubClient.id,
      clientName: githubClient.displayName,
      githubInstallationId: installation.installationId,
      accountLogin: installation.accountLogin,
    },
  ],
};
export const repositoryOptionsExamples = {
  accounts: {
    summary: "Omit both IDs to see the available GitHub accounts",
    value: { data: [], meta: pickerMeta },
  },
  example: {
    summary: "Send both IDs from one pair to see its repositories",
    value: {
      data: [
        {
          repositoryRef: discoveredRepo.repositoryId,
          displayName: discoveredRepo.repository,
          allowedProfiles: ["github-repository"],
          githubSelection: {
            repository: discoveredRepo.repository,
            access: "read",
            issueCreation: false,
            review: "a".repeat(64),
          },
        },
      ],
      meta: pickerMeta,
    },
  },
};
