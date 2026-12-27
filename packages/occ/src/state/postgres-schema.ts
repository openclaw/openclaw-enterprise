import type { PredecessorReplacement } from "../ports/agent-reads.ts";
import type {
  InitialWorkspaceFiles,
  ModelProvider,
  InspectedPluginPackage,
  AgentDesiredRuntimeState,
  AgentStatus,
  CredentialSourceState,
  GitHubAppInstallationScope,
  GitHubAppInstallation,
  BuiltinCodexOAuthAccount,
  HarnessExecutionMode,
  HarnessAuthBinding,
  AgentCredentialSourceBinding,
  PluginDesiredState,
  PluginDriverIdentity,
  PluginApprovers,
  PresetTemplate,
  RepositoryAccess,
  SecretBindings,
} from "@openclaw-enterprise/contracts";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  customType,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { PgTableExtraConfigValue } from "drizzle-orm/pg-core";

export const occSchema = pgSchema("occ");

const collatedText = customType<{ data: string; driverData: string }>({
  dataType() {
    return 'text COLLATE "C"';
  },
});

const identifierPatterns = {
  installation: "^ins_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
  modelProvider: "^mpr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
  namespace: "^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
  preset: "^pre_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
  configuration: "^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
  serviceAccount: "^sa_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
  agent: "^agt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
  revision: "^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
  deviceAuthorizationSession:
    "^sec_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
  credentialSource: "^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
  audit: "^aud_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
} as const;

export const installation = occSchema.table(
  "installation",
  {
    id: text("id").primaryKey(),
    githubPolicyVersion: uuid("github_policy_version").notNull().defaultRandom(),
    agentInteractPending: boolean("agent_interact_pending").notNull().default(false),
    name: collatedText("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check("installation_id_format", sql`${table.id} ~ ${identifierPatterns.installation}`),
    check("installation_name_length", sql`char_length(${table.name}) BETWEEN 1 AND 200`),
    check(
      "installation_name_normalized",
      sql`${table.name} = btrim(${table.name}) AND ${table.name} !~ '[[:cntrl:]]'`,
    ),
    uniqueIndex("installation_one_row").on(sql`true`),
  ],
);

export const tokenServiceInstances = occSchema.table(
  "token_service_instances",
  {
    installationId: text("installation_id")
      .primaryKey()
      .references(() => installation.id, { onDelete: "restrict", onUpdate: "restrict" }),
    id: text("id").notNull().unique(),
    driverId: text("driver_id").notNull(),
    storeIdentity: text("store_identity").notNull(),
  },
  (table) => [
    check(
      "token_service_instances_id_valid",
      sql`${table.id} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
    ),
    check(
      "token_service_instances_driver_valid",
      sql`char_length(${table.driverId}) BETWEEN 1 AND 200 AND ${table.driverId} = btrim(${table.driverId})`,
    ),
    check(
      "token_service_instances_store_valid",
      sql`char_length(${table.storeIdentity}) BETWEEN 1 AND 200 AND ${table.storeIdentity} = btrim(${table.storeIdentity})`,
    ),
  ],
);

export const namespaces = occSchema.table(
  "namespaces",
  {
    id: text("id").primaryKey(),
    name: collatedText("name").notNull().unique(),
    existingNamespace: text("existing_namespace"),
    status: text("status").notNull().default("provisioning"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    participantsRan: boolean("participants_ran").notNull().default(false),
    cleanupOwner: text("cleanup_owner"),
  },
  (table) => [
    uniqueIndex("namespaces_existing_namespace_unique")
      .on(table.existingNamespace)
      .where(sql`${table.existingNamespace} IS NOT NULL AND ${table.deletedAt} IS NULL`),
    check(
      "namespaces_cleanup_owner_valid",
      sql`${table.cleanupOwner} IS NULL OR (${table.participantsRan} AND ${table.cleanupOwner} ~ '^[0-9a-f]{64}$')`,
    ),
    check("namespaces_id_format", sql`${table.id} ~ ${identifierPatterns.namespace}`),
    check(
      "namespaces_status_valid",
      sql`${table.status} IN ('provisioning', 'ready', 'failed', 'deleting')`,
    ),
    check("namespaces_name_length", sql`char_length(${table.name}) BETWEEN 1 AND 200`),
    check(
      "namespaces_existing_namespace_valid",
      sql`${table.existingNamespace} IS NULL OR (
        char_length(${table.existingNamespace}) BETWEEN 1 AND 63
        AND ${table.existingNamespace} ~ '^[a-z0-9]([-a-z0-9]*[a-z0-9])?$'
      )`,
    ),
    check(
      "namespaces_name_normalized",
      sql`${table.name} = btrim(${table.name}) AND ${table.name} !~ '[[:cntrl:]]'`,
    ),
    check(
      "namespaces_tombstone_valid",
      sql`${table.deletedAt} IS NULL OR (${table.status} = 'deleting' AND ${table.deletedAt} >= ${table.createdAt})`,
    ),
  ],
);

export const pluginReleases = occSchema.table(
  "plugin_releases",
  {
    namespaceId: text("namespace_id").references(() => namespaces.id),
    published: boolean("published").notNull().default(true),
    digest: text("digest").notNull(),
    actorId: text("actor_id").notNull(),
    document: jsonb("document").$type<InspectedPluginPackage>().notNull(),
  },
  (table) => [
    unique("plugin_releases_scope_digest_unique")
      .on(table.namespaceId, table.digest)
      .nullsNotDistinct(),
    check(
      "plugin_releases_digest_valid",
      sql`${table.digest} ~ '^[a-f0-9]{64}$' AND ${table.document} @> jsonb_build_object('digest', ${table.digest})`,
    ),
  ],
);

export const presets = occSchema.table(
  "presets",
  {
    id: text("id").primaryKey(),
    namespaceId: text("namespace_id")
      .notNull()
      .references(() => namespaces.id, { onDelete: "restrict", onUpdate: "restrict" }),
    name: collatedText("name").notNull(),
    template: jsonb("template").$type<PresetTemplate>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    unique("presets_namespace_id_name_unique").on(table.namespaceId, table.name),
    check("presets_id_format", sql`${table.id} ~ ${identifierPatterns.preset}`),
    check("presets_name_length", sql`char_length(${table.name}) BETWEEN 1 AND 200`),
    check(
      "presets_name_normalized",
      sql`${table.name} = btrim(${table.name}) AND ${table.name} !~ '[[:cntrl:]]'`,
    ),
    check("presets_template_object", sql`jsonb_typeof(${table.template}) = 'object'`),
  ],
);

export const configurations = occSchema.table(
  "configurations",
  {
    id: text("id").primaryKey(),
    namespaceId: text("namespace_id")
      .notNull()
      .references(() => namespaces.id, { onDelete: "restrict", onUpdate: "restrict" }),
    kind: text("kind").$type<"agent">().notNull(),
    generation: bigint("generation", { mode: "number" }).notNull(),
    secretBindings: jsonb("secret_bindings").$type<SecretBindings>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    unique("configurations_namespace_id_id_unique").on(table.namespaceId, table.id),
    check("configurations_id_format", sql`${table.id} ~ ${identifierPatterns.configuration}`),
    check("configurations_kind_valid", sql`${table.kind} = 'agent'`),
    check(
      "configurations_generation_valid",
      sql`${table.generation} BETWEEN 1 AND 9007199254740991`,
    ),
    check(
      "configurations_secret_bindings_valid",
      sql`${table.secretBindings} IS NULL OR occ.secret_bindings_are_valid(${table.secretBindings}, ${table.namespaceId})`,
    ),
  ],
);

export const serviceAccounts = occSchema.table(
  "service_accounts",
  {
    id: text("id").primaryKey(),
    namespaceId: text("namespace_id")
      .notNull()
      .references(() => namespaces.id, { onDelete: "restrict", onUpdate: "restrict" }),
    name: collatedText("name").notNull(),
    credentialSourceId: text("credential_source_id"),
  },
  (table): PgTableExtraConfigValue[] => [
    unique("service_accounts_namespace_id_id_unique").on(table.namespaceId, table.id),
    unique("service_accounts_namespace_id_name_unique").on(table.namespaceId, table.name),
    unique("service_accounts_credential_source_unique").on(
      table.namespaceId,
      table.credentialSourceId,
    ),
    check("service_accounts_id_format", sql`${table.id} ~ ${identifierPatterns.serviceAccount}`),
    check("service_accounts_name_length", sql`char_length(${table.name}) BETWEEN 1 AND 200`),
    check(
      "service_accounts_name_normalized",
      sql`${table.name} = btrim(${table.name}) AND ${table.name} !~ '[[:cntrl:]]'`,
    ),
    foreignKey({
      name: "service_accounts_credential_source_owner",
      columns: [table.namespaceId, table.credentialSourceId],
      foreignColumns: [credentialSources.namespaceId, credentialSources.id],
    })
      .onUpdate("restrict")
      .onDelete("restrict"),
  ],
);

export const serviceAccountDriverBindings = occSchema.table(
  "service_account_driver_bindings",
  {
    serviceAccountId: text("service_account_id").primaryKey(),
    namespaceId: text("namespace_id").notNull(),
    backendId: text("backend_id").notNull(),
    driverId: text("driver_id").notNull(),
    externalAccountId: text("external_account_id").notNull(),
    externalCredentialId: text("external_credential_id"),
    workspaceId: text("workspace_id").notNull(),
  },
  (table) => [
    foreignKey({
      name: "service_account_driver_bindings_account_owner",
      columns: [table.namespaceId, table.serviceAccountId],
      foreignColumns: [serviceAccounts.namespaceId, serviceAccounts.id],
    })
      .onUpdate("restrict")
      .onDelete("cascade"),
    unique("service_account_driver_bindings_external_account_unique").on(
      table.driverId,
      table.workspaceId,
      table.externalAccountId,
    ),
    check(
      "service_account_driver_bindings_backend_id_valid",
      sql`char_length(${table.backendId}) BETWEEN 1 AND 200 AND ${table.backendId} = btrim(${table.backendId})`,
    ),
    check(
      "service_account_driver_bindings_driver_id_valid",
      sql`char_length(${table.driverId}) BETWEEN 1 AND 200 AND ${table.driverId} = btrim(${table.driverId})`,
    ),
    check(
      "service_account_driver_bindings_external_account_id_valid",
      sql`char_length(${table.externalAccountId}) BETWEEN 1 AND 200 AND ${table.externalAccountId} = btrim(${table.externalAccountId})`,
    ),
    check(
      "service_account_driver_bindings_external_credential_id_valid",
      sql`${table.externalCredentialId} IS NULL OR (char_length(${table.externalCredentialId}) BETWEEN 1 AND 200 AND ${table.externalCredentialId} = btrim(${table.externalCredentialId}))`,
    ),
    check(
      "service_account_driver_bindings_workspace_id_valid",
      sql`char_length(${table.workspaceId}) BETWEEN 1 AND 200 AND ${table.workspaceId} = btrim(${table.workspaceId})`,
    ),
  ],
);

export const agents = occSchema.table(
  "agents",
  {
    id: text("id").primaryKey(),
    namespaceId: text("namespace_id")
      .notNull()
      .references(() => namespaces.id, { onDelete: "restrict", onUpdate: "restrict" }),
    name: collatedText("name").notNull(),
    configurationId: text("configuration_id").notNull(),
    modelProviderId: text("model_provider_id").references(() => modelProviders.id, {
      onDelete: "restrict",
      onUpdate: "restrict",
    }),
    backendId: text("backend_id"),
    executionMode: text("execution_mode").$type<HarnessExecutionMode>().notNull(),
    platformState: jsonb("platform_state").notNull().default({ withdrawn: [] }),
    platformDrivers: text("platform_drivers")
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    gatewayManagedMode: boolean("gateway_managed_mode").notNull().default(true),
    networkProxyUrl: text("network_proxy_url"),
    networkProxyCredentialSourceId: text("network_proxy_credential_source_id"),
    sandboxPolicyEditing: boolean("sandbox_policy_editing").notNull().default(false),
    plugins: jsonb("plugins").$type<PluginDesiredState>(),
    pluginDriver: jsonb("plugin_driver").$type<PluginDriverIdentity>(),
    pluginApprovers: jsonb("plugin_approvers").$type<PluginApprovers>(),
    repositoryAccess: jsonb("repository_access").$type<RepositoryAccess>(),
    servicePrincipalId: text("service_principal_id").notNull(),
    harnessAuth: jsonb("harness_auth").$type<HarnessAuthBinding>(),
    harnessAuthServiceAccountId: text("harness_auth_service_account_id").generatedAlwaysAs(
      sql`CASE WHEN harness_auth #>> '{source,kind}' = 'service_account' THEN harness_auth #>> '{source,id}' END`,
    ),
    harnessAuthCredentialSourceId: text("harness_auth_credential_source_id").generatedAlwaysAs(
      sql`CASE WHEN harness_auth->>'method' = 'credential_source' THEN harness_auth->>'sourceId' END`,
    ),
    credentialSources: jsonb("credential_sources").$type<readonly AgentCredentialSourceBinding[]>(),
    activeRevisionId: text("active_revision_id"),
    predecessorReplacement: jsonb("predecessor_replacement").$type<PredecessorReplacement>(),
    desiredRuntimeState: text("desired_runtime_state")
      .$type<AgentDesiredRuntimeState>()
      .notNull()
      .default("stopped"),
    status: text("status").$type<AgentStatus>().notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    check("agents_platform_ids", sql`occ.platform_ids_valid(${table.platformDrivers})`),
    check(
      "agents_platform_state",
      sql`jsonb_typeof(${table.platformState}->'withdrawn') = 'array' AND ${table.platformState} ? 'withdrawn'`,
    ),
    check(
      "agents_network_proxy_shape",
      sql`(${table.networkProxyUrl} IS NULL AND ${table.networkProxyCredentialSourceId} IS NULL) OR (${table.networkProxyUrl} IS NOT NULL AND length(${table.networkProxyUrl}) <= 2048 AND ${table.networkProxyUrl} ~ '^https?://[^/@[:space:]]+$' AND (${table.networkProxyCredentialSourceId} IS NULL OR ${table.networkProxyCredentialSourceId} ~ ${identifierPatterns.credentialSource}))`.inlineParams(),
    ),
    unique("agents_namespace_id_id_unique").on(table.namespaceId, table.id),
    unique("agents_namespace_id_name_unique").on(table.namespaceId, table.name),
    unique("agents_namespace_id_id_service_principal_id_unique").on(
      table.namespaceId,
      table.id,
      table.servicePrincipalId,
    ),
    check("agents_id_format", sql`${table.id} ~ ${identifierPatterns.agent}`),
    check("agents_name_length", sql`char_length(${table.name}) BETWEEN 1 AND 200`),
    check("agents_execution_mode_valid", sql`${table.executionMode} IN ('embedded', 'dedicated')`),
    check(
      "agents_predecessor_replacement_valid",
      sql`${table.predecessorReplacement} IS NULL OR (
      jsonb_typeof(${table.predecessorReplacement}) = 'object'
      AND ${table.predecessorReplacement} ?& ARRAY['predecessorRevisionId', 'candidateRevisionId', 'phase', 'startedAt']
      AND ${table.predecessorReplacement}->>'phase' IN ('pre-stop', 'stopping')
      AND (${table.predecessorReplacement}->>'phase' <> 'stopping' OR ${table.predecessorReplacement} ? 'stoppingAt')
    ) IS TRUE`,
    ),
    check(
      "agents_desired_runtime_state_valid",
      sql`${table.desiredRuntimeState} IN ('running', 'stopped')`,
    ),
    check("agents_status_valid", sql`${table.status} IN ('active', 'deleting')`),
    check(
      "agents_harness_credential_source_listed",
      sql`${table.harnessAuth} IS NULL
        OR ${table.harnessAuth}->>'method' IS DISTINCT FROM 'credential_source'
        OR COALESCE(${table.credentialSources}, '[]'::jsonb) @> jsonb_build_array(
          jsonb_build_object('sourceId', ${table.harnessAuth}->>'sourceId'))`,
    ),
    check(
      "agents_deleting_is_stopped",
      sql`${table.status} <> 'deleting' OR ${table.desiredRuntimeState} = 'stopped'`,
    ),
    check(
      "agents_backend_id_valid",
      sql`${table.backendId} IS NULL OR (char_length(${table.backendId}) BETWEEN 1 AND 200 AND ${table.backendId} = btrim(${table.backendId}) AND ${table.backendId} !~ '[[:cntrl:]]')`,
    ),
    check(
      "agents_plugins_object",
      sql`${table.plugins} IS NULL OR jsonb_typeof(${table.plugins}) = 'object'`,
    ),
    check(
      "agents_plugin_driver_selection",
      sql`CASE WHEN coalesce(${table.plugins}, '{}'::jsonb) = '{}'::jsonb THEN ${table.pluginDriver} IS NULL
    ELSE ${table.pluginDriver} IS NOT NULL
      AND jsonb_typeof(${table.pluginDriver}) = 'object'
      AND ${table.pluginDriver} ?& ARRAY['id', 'implementation']
      AND (${table.pluginDriver} - 'id' - 'implementation') = '{}'::jsonb
      AND jsonb_typeof(${table.pluginDriver}->'id') = 'string'
      AND jsonb_typeof(${table.pluginDriver}->'implementation') = 'string'
      AND (${table.pluginDriver}->>'id') ~ '[^[:space:]]'
      AND (${table.pluginDriver}->>'implementation') ~ '[^[:space:]]'
    END`,
    ),
    check(
      "agents_repository_access_valid",
      sql`occ.repository_access_is_valid(${table.repositoryAccess})`,
    ),
    check(
      "agents_name_normalized",
      sql`${table.name} = btrim(${table.name}) AND ${table.name} !~ '[[:cntrl:]]'`,
    ),
    foreignKey({
      name: "agents_configuration_owner",
      columns: [table.namespaceId, table.configurationId],
      foreignColumns: [configurations.namespaceId, configurations.id],
    })
      .onUpdate("restrict")
      .onDelete("restrict"),
    check(
      "agents_harness_auth_valid",
      sql`${table.harnessAuth} IS NULL OR occ.harness_auth_is_valid(${table.harnessAuth}, ${table.namespaceId}, false)`,
    ),
    foreignKey({
      name: "agents_harness_auth_service_account_owner",
      columns: [table.namespaceId, table.harnessAuthServiceAccountId],
      foreignColumns: [serviceAccounts.namespaceId, serviceAccounts.id],
    })
      .onUpdate("restrict")
      .onDelete("restrict"),
    foreignKey({
      name: "agents_harness_auth_credential_source_owner",
      columns: [table.namespaceId, table.harnessAuthCredentialSourceId],
      foreignColumns: [credentialSources.namespaceId, credentialSources.id],
    })
      .onUpdate("restrict")
      .onDelete("restrict"),
    foreignKey({
      name: "agent_active_revision_owner",
      columns: [table.namespaceId, table.id, table.activeRevisionId],
      foreignColumns: [agentRevisions.namespaceId, agentRevisions.agentId, agentRevisions.id],
    })
      .onUpdate("restrict")
      .onDelete("restrict"),
    // The checked-in migration makes both Agent ownership cycle edges
    // DEFERRABLE INITIALLY DEFERRED; Drizzle does not model FK deferral.
    foreignKey({
      name: "agent_service_principal_owner",
      columns: [table.namespaceId, table.id, table.servicePrincipalId],
      foreignColumns: [iamIdentities.namespaceId, iamIdentities.agentId, iamIdentities.id],
    })
      .onUpdate("restrict")
      .onDelete("no action"),
  ],
);

export const workspaceSetups = occSchema.table(
  "workspace_setups",
  {
    id: text("id").primaryKey(),
    namespaceId: text("namespace_id").notNull(),
    agentId: text("agent_id").notNull(),
    defaultsId: text("defaults_id"),
    files: jsonb("files").$type<InitialWorkspaceFiles>(),
    completed: boolean("completed").notNull().default(false),
  },
  (table) => [
    unique("workspace_setups_agent_unique").on(table.namespaceId, table.agentId),
    check("workspace_setups_id_length", sql`char_length(${table.id}) BETWEEN 1 AND 200`),
    check("workspace_setups_defaults_id_valid", sql`${table.defaultsId} ~ '^[a-f0-9]{64}$'`),
    check(
      "workspace_setups_completion_valid",
      sql`(${table.completed} AND ${table.files} IS NULL) OR (NOT ${table.completed} AND occ.workspace_setup_files_valid(${table.files}))`,
    ),
    foreignKey({
      name: "workspace_setups_agent_owner",
      columns: [table.namespaceId, table.agentId],
      foreignColumns: [agents.namespaceId, agents.id],
    })
      .onUpdate("restrict")
      .onDelete("cascade"),
  ],
);

export const credentialSources = occSchema.table(
  "credential_sources",
  {
    gitCleanupAfter: timestamp("git_cleanup_after", { withTimezone: true }),
    id: text("id").primaryKey(),
    namespaceId: text("namespace_id")
      .notNull()
      .references(() => namespaces.id, { onDelete: "restrict", onUpdate: "restrict" }),
    name: collatedText("name").notNull(),
    type: text("type").notNull(),
    config: jsonb("config").$type<Readonly<Record<string, string>>>().notNull(),
    tokenServiceInstanceId: text("token_service_instance_id")
      .notNull()
      .references(() => tokenServiceInstances.id, { onDelete: "restrict", onUpdate: "restrict" }),
    backendRef: jsonb("backend_ref").$type<Readonly<Record<string, string>>>(),
    connectionTemplateId: text("connection_template_id").references(() => connectionTemplates.id, {
      onDelete: "restrict",
      onUpdate: "restrict",
    }),
    oauthProvenance: text("oauth_provenance").$type<"connection_template" | "builtin_codex">(),
    oauthAccount: jsonb("oauth_account").$type<BuiltinCodexOAuthAccount>(),
    oauthConsentVersion: integer("oauth_consent_version"),
    oauthClientId: text("oauth_client_id").references(() => oauthClients.id, {
      onDelete: "restrict",
      onUpdate: "restrict",
    }),
    githubAppClientId: text("github_app_client_id").references(() => oauthClients.id, {
      onDelete: "restrict",
      onUpdate: "restrict",
    }),
    githubAppScope: jsonb("github_app_scope").$type<GitHubAppInstallationScope>(),
    oauthOwnerPrincipalId: text("oauth_owner_principal_id").references(() => iamIdentities.id, {
      onDelete: "restrict",
      onUpdate: "restrict",
    }),
    oauthRequestedScopes: text("oauth_requested_scopes").array(),
    oauthGrantedScopes: text("oauth_granted_scopes").array(),
    oauthRevocationRequestedBy: text("oauth_revocation_requested_by").references(
      () => iamIdentities.id,
      { onDelete: "restrict", onUpdate: "restrict" },
    ),
    oauthRevokedAt: timestamp("oauth_revoked_at", { withTimezone: true }),
    state: text("state").$type<CredentialSourceState>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    unique("credential_sources_namespace_id_id_unique").on(table.namespaceId, table.id),
    unique("credential_sources_namespace_id_name_unique").on(table.namespaceId, table.name),
    check(
      "credential_sources_id_format",
      sql`${table.id} ~ ${identifierPatterns.credentialSource}`.inlineParams(),
    ),
    check("credential_sources_name_length", sql`char_length(${table.name}) BETWEEN 1 AND 200`),
    check(
      "credential_sources_name_normalized",
      sql`${table.name} = btrim(${table.name}) AND ${table.name} !~ '[[:cntrl:]]'`,
    ),
    check("credential_sources_type_valid", sql`${table.type} ~ '^[a-z][a-z0-9-]{0,63}$'`),
    check(
      "credential_sources_github_app_client_shape",
      sql`(${table.type}='github-app-installation')=(${table.githubAppClientId} IS NOT NULL)`,
    ),
    check(
      "credential_sources_github_app_scope_valid",
      sql`CASE WHEN ${table.type}='github-app-installation' THEN
        ${table.githubAppClientId} IS NOT NULL AND ${table.connectionTemplateId} IS NULL AND ${table.config}='{}'::jsonb AND occ.github_app_source_scope_is_valid(${table.githubAppScope})
      ELSE ${table.githubAppClientId} IS NULL AND ${table.githubAppScope} IS NULL END IS TRUE`,
    ),
    check(
      "credential_sources_config_valid",
      sql`occ.credential_source_config_is_valid(${table.config})`,
    ),
    foreignKey({
      name: "credential_sources_oauth_template_version",
      columns: [table.connectionTemplateId, table.oauthConsentVersion],
      foreignColumns: [
        oauthConnectionTemplateVersions.templateId,
        oauthConnectionTemplateVersions.version,
      ],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    check(
      "credential_sources_type_and_state_valid",
      sql`${table.type} IN ('static','oauth2-refresh-token','github-app-installation','gcp-workload-identity') AND (${table.type} NOT IN ('static','gcp-workload-identity') OR ${table.state} IN ('ready','deleting'))`,
    ),
    check(
      "credential_sources_workload_identity_valid",
      sql`${table.type} <> 'gcp-workload-identity' OR (
      ${table.connectionTemplateId} IS NOT NULL AND ${table.config} ? 'service_account_email'
      AND ${table.config} - 'service_account_email' = '{}'::jsonb
      AND ${table.config}->>'service_account_email' ~ '^[a-z0-9][-a-z0-9.]*@[a-z0-9][-a-z0-9.]*[.]gserviceaccount[.]com$'
    )`,
    ),
    check(
      "credential_sources_backend_ref_valid",
      sql`${table.backendRef} IS NULL OR (
      ${table.tokenServiceInstanceId} IS NOT NULL
      AND jsonb_typeof(${table.backendRef}) = 'object'
      AND ${table.backendRef} <> '{}'::jsonb
      AND NOT jsonb_path_exists(${table.backendRef}, 'strict $.* ? (@.type() != "string" || @ == "")', '{}'::jsonb, true)
    )`,
    ),
    check(
      "credential_sources_oauth_shape",
      sql`CASE WHEN ${table.type}='oauth2-refresh-token' THEN
      ((${table.oauthProvenance}='connection_template' AND ${table.connectionTemplateId} IS NOT NULL AND ${table.oauthConsentVersion}>0 AND ${table.oauthClientId} IS NOT NULL AND ${table.oauthAccount} IS NULL)
      OR (${table.oauthProvenance}='builtin_codex' AND ${table.connectionTemplateId} IS NULL AND ${table.oauthConsentVersion} IS NULL AND ${table.oauthClientId} IS NULL AND jsonb_typeof(${table.oauthAccount})='object'
      AND ${table.oauthAccount} - ARRAY['accountId','planType','isFedramp','userId','email','accountUserId']::text[]='{}'::jsonb
      AND jsonb_typeof(${table.oauthAccount}->'accountId')='string' AND char_length(${table.oauthAccount}->>'accountId') BETWEEN 1 AND 512
      AND jsonb_typeof(${table.oauthAccount}->'planType')='string' AND char_length(${table.oauthAccount}->>'planType') BETWEEN 1 AND 512
      AND jsonb_typeof(${table.oauthAccount}->'isFedramp')='boolean'
      AND (NOT ${table.oauthAccount} ? 'userId' OR (jsonb_typeof(${table.oauthAccount}->'userId')='string' AND char_length(${table.oauthAccount}->>'userId') BETWEEN 1 AND 512))
      AND (NOT ${table.oauthAccount} ? 'email' OR (jsonb_typeof(${table.oauthAccount}->'email')='string' AND char_length(${table.oauthAccount}->>'email') BETWEEN 1 AND 512))
      AND (NOT ${table.oauthAccount} ? 'accountUserId' OR (jsonb_typeof(${table.oauthAccount}->'accountUserId')='string' AND char_length(${table.oauthAccount}->>'accountUserId') BETWEEN 1 AND 512))))
      AND ${table.oauthOwnerPrincipalId} IS NOT NULL AND ${table.oauthRequestedScopes} IS NOT NULL AND ${table.oauthGrantedScopes} IS NOT NULL AND array_position(${table.oauthRequestedScopes},NULL) IS NULL AND array_position(${table.oauthGrantedScopes},NULL) IS NULL AND (${table.oauthRevokedAt} IS NULL OR ${table.oauthRevocationRequestedBy} IS NOT NULL) AND ${table.config}='{}'::jsonb
      ELSE ${table.oauthProvenance} IS NULL AND ${table.oauthAccount} IS NULL AND ${table.oauthConsentVersion} IS NULL AND ${table.oauthClientId} IS NULL AND ${table.oauthOwnerPrincipalId} IS NULL AND ${table.oauthRequestedScopes} IS NULL AND ${table.oauthGrantedScopes} IS NULL AND ${table.oauthRevocationRequestedBy} IS NULL AND ${table.oauthRevokedAt} IS NULL END IS TRUE`,
    ),
    check(
      "credential_sources_template_preset_exclusive",
      sql`${table.connectionTemplateId} IS NULL OR NOT (${table.config} ? 'provider_preset')`,
    ),
    check(
      "credential_sources_git_cleanup_valid",
      sql`${table.gitCleanupAfter} IS NULL OR (${table.type}='github-app-installation')`,
    ),
    index("credential_sources_git_cleanup_idx")
      .on(table.tokenServiceInstanceId, table.gitCleanupAfter)
      .where(
        sql`${table.type}='github-app-installation' AND (${table.gitCleanupAfter} IS NOT NULL OR ${table.state}='registering')`,
      ),
    index("credential_sources_oauth_revoking_idx")
      .on(table.id)
      .where(sql`${table.oauthRevocationRequestedBy} IS NOT NULL`),
    check(
      "credential_sources_state_valid",
      sql`${table.state} IN ('registering', 'ready', 'deleting')`,
    ),
  ],
);

/** Kept exact by the `agent_credential_sources_are_synchronized` trigger on `agents`. */
export const agentCredentialSources = occSchema.table(
  "agent_credential_sources",
  {
    namespaceId: text("namespace_id").notNull(),
    agentId: text("agent_id").notNull(),
    credentialSourceId: text("credential_source_id").notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    primaryKey({
      name: "agent_credential_sources_pkey",
      columns: [table.namespaceId, table.agentId, table.credentialSourceId],
    }),
    foreignKey({
      name: "agent_credential_sources_agent_owner",
      columns: [table.namespaceId, table.agentId],
      foreignColumns: [agents.namespaceId, agents.id],
    })
      .onUpdate("restrict")
      .onDelete("cascade"),
    foreignKey({
      name: "agent_credential_sources_source_owner",
      columns: [table.namespaceId, table.credentialSourceId],
      foreignColumns: [credentialSources.namespaceId, credentialSources.id],
    })
      .onUpdate("restrict")
      .onDelete("restrict"),
    index("agent_credential_sources_source_idx").on(table.namespaceId, table.credentialSourceId),
  ],
);

export const credentialWithdrawals = occSchema.table(
  "credential_withdrawals",
  {
    namespaceId: text("namespace_id").notNull(),
    agentId: text("agent_id").notNull(),
    revisionId: text("revision_id").notNull(),
    credentialSourceId: text("credential_source_id").notNull(),
    state: text("state").$type<"pending" | "revoked">().notNull(),
    requestedBy: text("requested_by").notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    lastReason: text("last_reason"),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
  },
  (table): PgTableExtraConfigValue[] => [
    primaryKey({
      name: "credential_withdrawals_pkey",
      columns: [table.namespaceId, table.revisionId, table.credentialSourceId],
    }),
    foreignKey({
      name: "credential_withdrawals_revision_owner",
      columns: [table.namespaceId, table.agentId, table.revisionId],
      foreignColumns: [agentRevisions.namespaceId, agentRevisions.agentId, agentRevisions.id],
    })
      .onUpdate("restrict")
      .onDelete("cascade"),
    foreignKey({
      name: "credential_withdrawals_source_owner",
      columns: [table.namespaceId, table.credentialSourceId],
      foreignColumns: [credentialSources.namespaceId, credentialSources.id],
    })
      .onUpdate("restrict")
      .onDelete("cascade"),
    check("credential_withdrawals_state_valid", sql`${table.state} IN ('pending', 'revoked')`),
    check(
      "credential_withdrawals_completion",
      sql`(${table.state} = 'revoked') = (${table.completedAt} IS NOT NULL)`,
    ),
    check(
      "credential_withdrawals_requested_by_valid",
      sql`char_length(${table.requestedBy}) BETWEEN 1 AND 256 AND ${table.requestedBy} = btrim(${table.requestedBy})`,
    ),
    check(
      "credential_withdrawals_last_attempt",
      sql`(${table.lastReason} IS NULL) = (${table.lastAttemptAt} IS NULL) AND (${table.lastReason} IS NULL OR ${table.lastReason} ~ '^[A-Z0-9_]{1,64}$')`,
    ),
    index("credential_withdrawals_source_idx").on(table.namespaceId, table.credentialSourceId),
  ],
);

export const agentRevisions = occSchema.table(
  "agent_revisions",
  {
    id: text("id").primaryKey(),
    namespaceId: text("namespace_id").notNull(),
    agentId: text("agent_id").notNull(),
    revisionNumber: bigint("revision_number", { mode: "number" }).notNull(),
    backendId: text("backend_id"),
    development: boolean("development").notNull().default(false),
    gatewayManagedMode: boolean("gateway_managed_mode").notNull().default(true),
    networkProxyUrl: text("network_proxy_url"),
    networkProxyCredentialSourceId: text("network_proxy_credential_source_id"),
    firstDeploymentDigest: text("first_deployment_digest"),
    platform: jsonb("platform").notNull().default([]),
    networkProxyAdmission: text("network_proxy_admission"),
    networkProxyTokenServiceInstanceId: uuid("network_proxy_token_service_instance_id"),
    admittedSpec: jsonb("admitted_spec").$type<Record<string, unknown>>().notNull(),
    admittedAt: timestamp("admitted_at", { withTimezone: true }).notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    check("revisions_platform_array", sql`jsonb_typeof(${table.platform}) = 'array'`),
    check(
      "agent_revisions_network_proxy_shape",
      sql`(${table.networkProxyUrl} IS NULL AND ${table.networkProxyCredentialSourceId} IS NULL) OR (${table.networkProxyUrl} IS NOT NULL AND length(${table.networkProxyUrl}) <= 2048 AND ${table.networkProxyUrl} ~ '^https?://[^/@[:space:]]+$' AND (${table.networkProxyCredentialSourceId} IS NULL OR ${table.networkProxyCredentialSourceId} ~ ${identifierPatterns.credentialSource}))`.inlineParams(),
    ),
    check(
      "agent_revisions_network_proxy_source_owner_shape",
      sql`(${table.networkProxyCredentialSourceId} IS NULL) = (${table.networkProxyTokenServiceInstanceId} IS NULL)`,
    ),
    check(
      "agent_revisions_network_proxy_admission_shape",
      sql`(${table.networkProxyUrl} IS NULL AND ${table.networkProxyAdmission} IS NULL) OR (${table.networkProxyUrl} IS NOT NULL AND ${table.networkProxyAdmission} IS NOT NULL AND length(${table.networkProxyAdmission}) BETWEEN 1 AND 8192)`,
    ),
    check(
      "agent_revisions_first_deployment_digest",
      sql`${table.firstDeploymentDigest} IS NULL OR (${table.revisionNumber} = 1 AND ${table.firstDeploymentDigest} ~ '^[a-f0-9]{64}$')`,
    ),
    unique("agent_revisions_namespace_id_agent_id_id_unique").on(
      table.namespaceId,
      table.agentId,
      table.id,
    ),
    unique("agent_revisions_namespace_id_agent_id_revision_number_unique").on(
      table.namespaceId,
      table.agentId,
      table.revisionNumber,
    ),
    foreignKey({
      name: "agent_revisions_agent_owner",
      columns: [table.namespaceId, table.agentId],
      foreignColumns: [agents.namespaceId, agents.id],
    })
      .onUpdate("restrict")
      .onDelete("restrict"),
    // PostgreSQL stores these expressions as DDL; identifier patterns must be literals.
    check(
      "agent_revisions_id_format",
      sql`${table.id} ~ ${identifierPatterns.revision}`.inlineParams(),
    ),
    check("agent_revisions_revision_positive", sql`${table.revisionNumber} > 0`),
    check(
      "agent_revisions_backend_id_valid",
      sql`${table.backendId} IS NULL OR (char_length(${table.backendId}) BETWEEN 1 AND 200 AND ${table.backendId} = btrim(${table.backendId}) AND ${table.backendId} !~ '[[:cntrl:]]')`,
    ),
    check("agent_revisions_spec_object", sql`jsonb_typeof(${table.admittedSpec}) = 'object'`),
    check(
      "agent_revisions_credential_deployment",
      sql`CASE
          WHEN ${table.admittedSpec} ? 'retired' THEN true
          WHEN ${table.admittedSpec} ? 'credential_deployment' THEN
            NOT ((${table.admittedSpec}->'harness_auth') ? 'startup')
            AND occ.credential_deployment_is_valid(${table.admittedSpec}, ${table.namespaceId})
          WHEN ${table.admittedSpec} #>> '{harness_auth,method}' = 'credential_source' THEN
            occ.harness_auth_is_valid(${table.admittedSpec}->'harness_auth', ${table.namespaceId}, true)
            AND jsonb_array_length(${table.admittedSpec}->'credential_sources') = 1
            AND ${table.admittedSpec} #>> '{credential_sources,0,sourceId}' = ${table.admittedSpec} #>> '{harness_auth,sourceId}'
            AND ${table.admittedSpec} #>> '{credential_sources,0,sourceType}' = 'static'
            AND NOT ((${table.admittedSpec} #> '{credential_sources,0}') ? 'connectionTemplate')
            AND ((${table.admittedSpec} #>> '{harness,id}' = 'openclaw'
                AND ${table.admittedSpec} #>> '{harness,mode}' = 'embedded'
                AND NOT ((${table.admittedSpec}->'harness_auth') ? 'startup'))
              OR (${table.admittedSpec} #>> '{harness,id}' = 'codex'
                AND ${table.admittedSpec} #>> '{harness,mode}' = 'dedicated'
                AND (${table.admittedSpec}->'harness_auth') ? 'startup'))
          ELSE NOT (${table.admittedSpec} ? 'credential_sources')
        END IS TRUE`,
    ),
    check(
      "agent_revisions_source_backed_repository_authorization",
      sql`CASE WHEN ${table.admittedSpec} ? 'credential_deployment' AND ${table.admittedSpec} ? 'repository_credentials'
          THEN COALESCE(
            ${table.admittedSpec} #> '{repository_credentials,authorization}' = '"credential_source"'::jsonb
            AND ${table.admittedSpec} #>> '{harness,id}' IN ('codex', 'openclaw'), false)
          ELSE NOT COALESCE((${table.admittedSpec}->'repository_credentials') ? 'authorization', false)
          END`,
    ),
    check(
      "agent_revisions_repository_policy_version",
      sql`NOT COALESCE((${table.admittedSpec}->'sandbox_policy') ? 'repositoryNetworkPolicy', false)
          OR ${table.admittedSpec} #> '{sandbox_policy,repositoryNetworkPolicy,version}' IS NOT DISTINCT FROM '1'::jsonb`,
    ),
    check(
      "agent_revisions_deployment_network_grants_valid",
      sql`occ.sandbox_deployment_network_grants_are_valid(${table.admittedSpec})`,
    ),
    check(
      "agent_revisions_network_selectors",
      sql`occ.sandbox_revision_network_is_current(${table.admittedSpec})`,
    ),
    check(
      "agent_revisions_admitted_snapshot",
      sql`(${table.admittedSpec} ?& ARRAY['configuration_id', 'configuration_generation', 'harness'])
        AND jsonb_typeof(${table.admittedSpec}->'configuration_id') = 'string'
        AND (${table.admittedSpec}->>'configuration_id') ~ ${identifierPatterns.configuration}
        AND jsonb_typeof(${table.admittedSpec}->'configuration_generation') = 'number'
        AND (${table.admittedSpec}->>'configuration_generation')::numeric
          BETWEEN 1 AND 9007199254740991
        AND mod((${table.admittedSpec}->>'configuration_generation')::numeric, 1) = 0
        AND jsonb_typeof(${table.admittedSpec}->'harness') = 'object'
        AND (${table.admittedSpec}->'harness') ?& ARRAY['id', 'version', 'mode']
        AND jsonb_typeof(${table.admittedSpec} #> '{harness,id}') = 'string'
        AND COALESCE(btrim(${table.admittedSpec} #>> '{harness,id}'), '') <> ''
        AND jsonb_typeof(${table.admittedSpec} #> '{harness,version}') = 'string'
        AND COALESCE(btrim(${table.admittedSpec} #>> '{harness,version}'), '') <> ''
        AND jsonb_typeof(${table.admittedSpec} #> '{harness,mode}') = 'string'
        AND (${table.admittedSpec} #>> '{harness,mode}') IN ('embedded', 'dedicated')
        AND CASE WHEN ${table.admittedSpec} ? 'retired' THEN
          ${table.admittedSpec}->'retired' = 'true'::jsonb
          AND ${table.admittedSpec} - 'retired' - 'configuration_id' - 'configuration_generation' - 'harness' = '{}'::jsonb
          AND (${table.admittedSpec}->'harness') - 'id' - 'version' - 'mode' = '{}'::jsonb
          AND ${table.networkProxyUrl} IS NULL
        ELSE
          (${table.admittedSpec} ?& ARRAY[
            'configuration_kind', 'draft_spec', 'compute', 'harness_auth'
          ])
          AND (${table.admittedSpec}
            - 'configuration_id' - 'configuration_kind' - 'configuration_generation'
            - 'draft_spec' - 'harness' - 'compute' - 'sandbox_driver_id' - 'sandbox_policy'
            - 'secret_bindings' - 'gateway_token_service_instance_id' - 'harness_auth' - 'credential_sources' - 'plugins'
            - 'plugin_approvers' - 'repository_credentials' - 'credential_deployment' - 'system_prompt') = '{}'::jsonb
          AND (
            NOT (${table.admittedSpec} ? 'system_prompt')
            OR (
              jsonb_typeof(${table.admittedSpec}->'system_prompt') = 'object'
              AND (${table.admittedSpec}->'system_prompt') ? 'addition'
              AND (${table.admittedSpec}->'system_prompt') - 'addition' = '{}'::jsonb
              AND jsonb_typeof(${table.admittedSpec} #> '{system_prompt,addition}') = 'string'
              AND octet_length(${table.admittedSpec} #>> '{system_prompt,addition}') <= 16384
            )
          )
          AND jsonb_typeof(${table.admittedSpec}->'configuration_kind') = 'string'
          AND (${table.admittedSpec}->>'configuration_kind') = 'agent'
          AND jsonb_typeof(${table.admittedSpec}->'draft_spec') = 'object'
          AND ((${table.admittedSpec}->'harness') ?& ARRAY['overrides', 'configuration'])
          AND ((${table.admittedSpec}->'harness') - 'id' - 'version' - 'mode' - 'overrides' - 'configuration' - 'modelProviderId') = '{}'::jsonb
          AND (NOT ((${table.admittedSpec}->'harness') ? 'modelProviderId')
            OR (jsonb_typeof(${table.admittedSpec} #> '{harness,modelProviderId}') = 'string'
              AND (${table.admittedSpec} #>> '{harness,modelProviderId}') ~ ${identifierPatterns.modelProvider}))
          AND jsonb_typeof(${table.admittedSpec} #> '{harness,overrides}') = 'object'
          AND jsonb_typeof(${table.admittedSpec} #> '{harness,configuration}') = 'object'
          AND jsonb_typeof(${table.admittedSpec}->'compute') = 'object'
          AND ((${table.admittedSpec}->'compute') ?& ARRAY['id', 'implementation'])
          AND ((${table.admittedSpec}->'compute') - 'id' - 'implementation' - 'admission' - 'runtimeInputs') = '{}'::jsonb
          AND jsonb_typeof(${table.admittedSpec} #> '{compute,id}') = 'string'
          AND COALESCE(btrim(${table.admittedSpec} #>> '{compute,id}'), '') <> ''
          AND jsonb_typeof(${table.admittedSpec} #> '{compute,implementation}') = 'string'
          AND COALESCE(btrim(${table.admittedSpec} #>> '{compute,implementation}'), '') <> ''
          AND (
            NOT ((${table.admittedSpec}->'compute') ? 'admission')
            OR (jsonb_typeof(${table.admittedSpec} #> '{compute,admission}') = 'string'
                AND char_length(${table.admittedSpec} #>> '{compute,admission}') BETWEEN 1 AND 1024
                AND (${table.admittedSpec} #>> '{compute,admission}') ~ '^[ -~]+$')
          )
          AND (
            NOT ((${table.admittedSpec}->'compute') ? 'runtimeInputs')
            OR (jsonb_typeof(${table.admittedSpec} #> '{compute,runtimeInputs}') = 'string'
                AND char_length(${table.admittedSpec} #>> '{compute,runtimeInputs}') BETWEEN 1 AND 4096
                AND (${table.admittedSpec} #>> '{compute,runtimeInputs}') ~ '^[ -~]+$')
          )
          AND (
            NOT (${table.admittedSpec} ? 'sandbox_driver_id')
            OR (
              jsonb_typeof(${table.admittedSpec}->'sandbox_driver_id') = 'string'
              AND COALESCE(btrim(${table.admittedSpec}->>'sandbox_driver_id'), '') <> ''
            )
          )
          AND (
            NOT (${table.admittedSpec} ? 'secret_bindings')
            OR occ.secret_bindings_are_valid(${table.admittedSpec}->'secret_bindings', ${table.namespaceId})
          )
          AND CASE WHEN jsonb_typeof(${table.admittedSpec}->'harness_auth') = 'object' THEN
            occ.harness_auth_is_valid((${table.admittedSpec}->'harness_auth'), ${table.namespaceId}, true)
          ELSE false END
          AND (
            NOT (${table.admittedSpec} ? 'repository_credentials')
            OR occ.repository_credentials_are_valid(${table.admittedSpec}->'repository_credentials')
          )
          AND (
            NOT (${table.admittedSpec} ? 'plugins')
            OR jsonb_typeof(${table.admittedSpec}->'plugins') = 'object'
          )
          AND (
            NOT (${table.admittedSpec} ? 'plugin_approvers')
            OR (jsonb_typeof(${table.admittedSpec}->'plugin_approvers') = 'array'
              AND jsonb_array_length(${table.admittedSpec}->'plugin_approvers') <= 64)
          )
          AND (
            NOT (${table.admittedSpec} ? 'credential_sources')
            OR occ.credential_source_snapshots_are_valid(${table.admittedSpec}->'credential_sources')
          )
        END`.inlineParams(),
    ),
    check(
      "agent_revisions_gateway_token_service_owner",
      sql`CASE WHEN COALESCE(jsonb_path_exists(${table.admittedSpec}->'secret_bindings',
        '$.* ? (@.source.kind == "credential_source")'), false)
      THEN jsonb_typeof(${table.admittedSpec}->'gateway_token_service_instance_id') = 'string'
        AND ${table.admittedSpec}->>'gateway_token_service_instance_id'
          ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      ELSE NOT (${table.admittedSpec} ? 'gateway_token_service_instance_id') END IS TRUE`,
    ),
  ],
);

export const repositoryStandingApprovals = occSchema.table(
  "repository_standing_approvals",
  {
    id: text("id").primaryKey(),
    namespaceId: text("namespace_id").notNull(),
    agentId: text("agent_id").notNull(),
    repositoryRef: text("repository_ref").notNull(),
    binding: jsonb("binding").notNull(),
    scope: jsonb("scope").notNull(),
    scopeFingerprint: text("scope_fingerprint").notNull(),
    generation: bigint("generation", { mode: "number" }).notNull(),
    approvedBy: text("approved_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    check("standing_approvals_id_check", sql`id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'`),
    check(
      "standing_approvals_binding_check",
      sql`occ.repository_bindings_are_valid(jsonb_build_array(binding),true) AND binding->>'repositoryRef'=repository_ref`,
    ),
    check(
      "standing_approvals_scope_check",
      sql`jsonb_typeof(scope)='object' AND octet_length(scope::text) BETWEEN 2 AND 65536`,
    ),
    check("standing_approvals_scope_fingerprint_check", sql`scope_fingerprint ~ '^[0-9a-f]{64}$'`),
    check("standing_approvals_generation_check", sql`generation BETWEEN 1 AND 9007199254740991`),
    check("standing_approvals_approved_by_check", sql`length(approved_by) BETWEEN 1 AND 512`),
    check("standing_approvals_created_at_check", sql`isfinite(created_at)`),
    check(
      "standing_approvals_revoked_at_check",
      sql`isfinite(revoked_at) AND revoked_at >= created_at`,
    ),
    uniqueIndex("repository_standing_approvals_generation").on(
      t.namespaceId,
      t.agentId,
      t.repositoryRef,
      t.generation,
    ),
    uniqueIndex("repository_standing_approvals_current")
      .on(t.namespaceId, t.agentId, t.repositoryRef)
      .where(sql`revoked_at IS NULL`),
  ],
);

export const repositoryStandingExecutions = occSchema.table(
  "repository_standing_executions",
  {
    namespaceId: text("namespace_id").notNull(),
    agentId: text("agent_id").notNull(),
    revisionId: text("revision_id").primaryKey(),
    approvalId: text("approval_id")
      .notNull()
      .references(() => repositoryStandingApprovals.id),
    approvalGeneration: bigint("approval_generation", { mode: "number" }).notNull(),
    executionId: text("execution_id").notNull(),
    fingerprint: text("fingerprint").notNull(),
    closed: boolean("closed").notNull().default(false),
  },
  (t) => [
    check("repository_standing_execution_id", sql`length(${t.executionId}) BETWEEN 1 AND 512`),
    check("repository_standing_execution_fingerprint", sql`${t.fingerprint} ~ '^[0-9a-f]{64}$'`),
  ],
);

export const repositorySessionAttempts = occSchema.table(
  "repository_session_attempts",
  {
    namespaceId: text("namespace_id").notNull(),
    agentId: text("agent_id").notNull(),
    revisionId: text("revision_id").notNull(),
    liveRevisionId: text("live_revision_id"),
    cleanupContext: jsonb("cleanup_context").notNull(),
    repositoryRef: text("repository_ref").notNull(),
    admissionId: text("admission_id").primaryKey(),
    durationSeconds: bigint("duration_seconds", { mode: "number" }).notNull(),
    deadlineWallMs: bigint("deadline_wall_ms", { mode: "number" }).notNull(),
    phase: text("phase").notNull(),
    sessionId: text("session_id"),
    predecessorAdmissionId: text("predecessor_admission_id"),
    executionFingerprint: text("execution_fingerprint"),
    brokerProtocol: smallint("broker_protocol").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    check(
      "repository_session_succession_fields",
      sql`(${table.predecessorAdmissionId} IS NULL AND ${table.executionFingerprint} IS NULL) OR
      (${table.predecessorAdmissionId} IS NOT NULL AND ${table.executionFingerprint} IS NOT NULL AND ${table.executionFingerprint} ~ '^[0-9a-f]{64}$')`,
    ),
    uniqueIndex("repository_session_succession_once")
      .on(table.predecessorAdmissionId)
      .where(sql`${table.predecessorAdmissionId} IS NOT NULL`),
    foreignKey({
      name: "repository_session_attempts_revision_owner",
      columns: [table.namespaceId, table.agentId, table.liveRevisionId],
      foreignColumns: [agentRevisions.namespaceId, agentRevisions.agentId, agentRevisions.id],
    })
      .onUpdate("restrict")
      .onDelete("restrict"),
    check(
      "repository_session_attempts_live_revision_valid",
      sql`${table.liveRevisionId} IS NULL OR ${table.liveRevisionId} = ${table.revisionId}`,
    ),
    check(
      "repository_session_attempts_cleanup_context_valid",
      sql`jsonb_typeof(${table.cleanupContext}) = 'object'
        AND ${table.cleanupContext} ?& ARRAY['driver', 'binding']
        AND ${table.cleanupContext} - 'driver' - 'binding' = '{}'::jsonb
        AND occ.repository_credentials_are_valid(jsonb_build_object(
          'driver', ${table.cleanupContext}->'driver', 'deadlineWallMs', ${table.deadlineWallMs},
          'bindings', jsonb_build_array(${table.cleanupContext}->'binding')))
        AND ${table.cleanupContext} #>> '{binding,repositoryRef}' = ${table.repositoryRef}`,
    ),
    uniqueIndex("repository_session_attempts_active_binding_unique")
      .on(table.revisionId, table.repositoryRef)
      .where(sql`${table.phase} IN ('opening', 'open')`),
    uniqueIndex("repository_session_attempts_session_id_unique")
      .on(table.sessionId)
      .where(sql`${table.sessionId} IS NOT NULL`),
    index("repository_session_attempts_owner").on(
      table.namespaceId,
      table.agentId,
      table.revisionId,
    ),
    check(
      "repository_session_attempts_repository_ref_valid",
      sql`${table.repositoryRef} ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'`,
    ),
    check(
      "repository_session_attempts_admission_id_valid",
      sql`${table.admissionId} ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'`,
    ),
    check(
      "repository_session_attempts_session_id_valid",
      sql`${table.sessionId} IS NULL OR ${table.sessionId} ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'`,
    ),
    check(
      "repository_session_attempts_duration_valid",
      sql`${table.durationSeconds} BETWEEN 1 AND 9007199254740991`,
    ),
    check(
      "repository_session_attempts_deadline_valid",
      sql`${table.deadlineWallMs} BETWEEN 1 AND 9007199254740991`,
    ),
    check(
      "repository_session_attempts_broker_protocol_valid",
      sql`${table.brokerProtocol} IN (0, 1, 2, 3)`,
    ),
    check(
      "repository_session_attempts_phase_valid",
      sql`${table.phase} IN ('opening', 'open', 'closing', 'disposed', 'invalidated')`,
    ),
    check(
      "repository_session_attempts_phase_session_valid",
      sql`(${table.phase} = 'opening' AND ${table.sessionId} IS NULL)
        OR (${table.phase} IN ('open', 'disposed') AND ${table.sessionId} IS NOT NULL)
        OR ${table.phase} IN ('closing', 'invalidated')`,
    ),
    check(
      "repository_session_attempts_timestamps_valid",
      sql`isfinite(${table.createdAt}) AND isfinite(${table.updatedAt}) AND ${table.updatedAt} >= ${table.createdAt}`,
    ),
  ],
);

export const repositoryBrokerReceipts = occSchema.table(
  "repository_broker_receipts",
  {
    admissionId: text("admission_id")
      .primaryKey()
      .references(() => repositorySessionAttempts.admissionId, { onDelete: "restrict" }),
    state: text("state").notNull(),
    generation: uuid("generation"),
    sessionId: text("session_id").unique(),
    deadlineWallMs: bigint("deadline_wall_ms", { mode: "number" }),
    revoked: bigint("revoked", { mode: "number" }),
    expired: bigint("expired", { mode: "number" }),
  },
  (table): PgTableExtraConfigValue[] => [
    check(
      "repository_broker_receipts_session_valid",
      sql`${table.sessionId} IS NULL OR ${table.sessionId} ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'`,
    ),
    check(
      "repository_broker_receipts_state_valid",
      sql`
      (${table.state} = 'fenced' AND ${table.sessionId} IS NULL AND ${table.deadlineWallMs} IS NULL AND ${table.revoked} IS NULL AND ${table.expired} IS NULL)
      OR (${table.state} = 'reserved' AND ${table.generation} IS NOT NULL AND ${table.sessionId} IS NULL AND ${table.deadlineWallMs} IS NULL AND ${table.revoked} IS NULL AND ${table.expired} IS NULL)
      OR (${table.state} = 'active' AND ${table.generation} IS NOT NULL AND ${table.sessionId} IS NOT NULL AND ${table.deadlineWallMs} IS NOT NULL AND ${table.deadlineWallMs} BETWEEN 1 AND 9007199254740991 AND ${table.revoked} IS NULL AND ${table.expired} IS NULL)
      OR (${table.state} = 'disposed' AND ${table.generation} IS NOT NULL AND ${table.sessionId} IS NOT NULL AND ${table.deadlineWallMs} IS NOT NULL AND ${table.deadlineWallMs} BETWEEN 1 AND 9007199254740991 AND ${table.revoked} IS NOT NULL AND ${table.revoked} BETWEEN 0 AND 9007199254740991 AND ${table.expired} IS NOT NULL AND ${table.expired} BETWEEN 0 AND 9007199254740991)
    `,
    ),
  ],
);

export const iamIdentities = occSchema.table(
  "iam_identities",
  {
    id: text("id").primaryKey(),
    namespaceId: text("namespace_id").references(() => namespaces.id, {
      onDelete: "restrict",
      onUpdate: "restrict",
    }),
    agentId: text("agent_id"),
    kind: text("kind").notNull(),
    issuer: text("issuer"),
    subject: text("subject"),
  },
  (table) => [
    unique("iam_identities_namespace_id_agent_id_id_unique")
      .on(table.namespaceId, table.agentId, table.id)
      .nullsNotDistinct(),
    foreignKey({
      name: "iam_identities_agent_owner",
      columns: [table.namespaceId, table.agentId],
      foreignColumns: [agents.namespaceId, agents.id],
    })
      .onUpdate("restrict")
      .onDelete("no action"),
    check("iam_identities_kind_valid", sql`${table.kind} IN ('principal', 'service_principal')`),
    check(
      "iam_identities_kind_ownership",
      sql`(
        (${table.kind} = 'principal'
          AND ${table.namespaceId} IS NULL AND ${table.agentId} IS NULL
          AND ${table.issuer} IS NOT NULL AND ${table.subject} IS NOT NULL)
        OR (${table.kind} = 'service_principal'
          AND (${table.agentId} IS NULL OR ${table.namespaceId} IS NOT NULL)
          AND ${table.issuer} IS NULL AND ${table.subject} IS NULL)
      )`,
    ),
    uniqueIndex("iam_principal_external_subject")
      .on(table.issuer, table.subject)
      .where(sql`${table.kind} = 'principal'`),
    uniqueIndex("iam_one_service_principal_per_agent")
      .on(table.namespaceId, table.agentId)
      .where(sql`${table.kind} = 'service_principal' AND ${table.agentId} IS NOT NULL`),
  ],
);

export const iamRoles = occSchema.table(
  "iam_roles",
  {
    id: text("id").primaryKey(),
    namespaceId: text("namespace_id").references(() => namespaces.id, {
      onDelete: "restrict",
      onUpdate: "restrict",
    }),
    name: collatedText("name"),
    permissions: jsonb("permissions").$type<readonly Record<string, unknown>[]>().notNull(),
  },
  (table) => [
    unique("iam_roles_namespace_id_id_unique").on(table.namespaceId, table.id).nullsNotDistinct(),
    check("iam_roles_permissions_array", sql`jsonb_typeof(${table.permissions}) = 'array'`),
    check(
      "iam_roles_configured_scope",
      sql`${table.id} NOT LIKE 'role\\_config\\_%'
        OR (${table.namespaceId} IS NULL
          AND NOT ${table.permissions} @> '[{"resourceKind":"installation"}]'::jsonb)`,
    ),
  ],
);

export const iamGroups = occSchema.table(
  "iam_groups",
  {
    id: text("id").primaryKey(),
    namespaceId: text("namespace_id").references(() => namespaces.id, {
      onDelete: "restrict",
      onUpdate: "restrict",
    }),
    name: collatedText("name").notNull(),
  },
  (table) => [
    unique("iam_groups_namespace_id_id_unique").on(table.namespaceId, table.id).nullsNotDistinct(),
    unique("iam_groups_namespace_id_name_unique")
      .on(table.namespaceId, table.name)
      .nullsNotDistinct(),
    check("iam_groups_name_length", sql`char_length(${table.name}) BETWEEN 1 AND 200`),
    check(
      "iam_groups_name_normalized",
      sql`${table.name} = btrim(${table.name}) AND ${table.name} !~ '[[:cntrl:]]'`,
    ),
  ],
);

export const iamGroupMemberships = occSchema.table(
  "iam_group_memberships",
  {
    namespaceId: text("namespace_id").references(() => namespaces.id, {
      onDelete: "restrict",
      onUpdate: "restrict",
    }),
    groupId: text("group_id")
      .notNull()
      .references(() => iamGroups.id, { onDelete: "restrict", onUpdate: "restrict" }),
    principalId: text("principal_id")
      .notNull()
      .references(() => iamIdentities.id, { onDelete: "restrict", onUpdate: "restrict" }),
  },
  (table) => [
    unique("iam_group_memberships_group_principal_unique").on(table.groupId, table.principalId),
  ],
);

export const iamAccessBindings = occSchema.table(
  "iam_access_bindings",
  {
    id: text("id").primaryKey(),
    namespaceId: text("namespace_id").references(() => namespaces.id, {
      onDelete: "restrict",
      onUpdate: "restrict",
    }),
    identitySubjectId: text("identity_subject_id").references(() => iamIdentities.id, {
      onDelete: "restrict",
      onUpdate: "restrict",
    }),
    groupSubjectId: text("group_subject_id").references(() => iamGroups.id, {
      onDelete: "restrict",
      onUpdate: "restrict",
    }),
    roleId: text("role_id")
      .notNull()
      .references(() => iamRoles.id, { onDelete: "restrict", onUpdate: "restrict" }),
    resourceKind: text("resource_kind"),
    resourceId: text("resource_id"),
  },
  (table) => [
    check(
      "iam_access_bindings_one_subject",
      sql`num_nonnulls(${table.identitySubjectId}, ${table.groupSubjectId}) = 1`,
    ),
    check(
      "iam_access_bindings_resource_pair",
      sql`(${table.resourceKind} IS NULL) = (${table.resourceId} IS NULL)`,
    ),
  ],
);

export const iamRestrictions = occSchema.table(
  "iam_restrictions",
  {
    id: text("id").primaryKey(),
    namespaceId: text("namespace_id").references(() => namespaces.id, {
      onDelete: "restrict",
      onUpdate: "restrict",
    }),
    action: text("action").notNull(),
    resourceKind: text("resource_kind").notNull(),
    resourceId: text("resource_id"),
    effect: text("effect").notNull().default("deny"),
  },
  (table) => [
    check(
      "iam_restrictions_action_valid",
      sql`${table.action} IN ('create', 'read', 'update', 'delete', 'deploy', 'operate', 'administer', 'read_logs', 'manage_policy', 'read_audit', 'publish_plugins', 'read_audit_content', 'delete_audit') OR (${table.resourceKind} = 'agent' AND ${table.action} = 'interact')`,
    ),
    check(
      "iam_restrictions_resource_kind_valid",
      sql`${table.resourceKind} IN ('installation', 'namespace', 'configuration', 'preset', 'service_account', 'credential_source', 'sandbox_policy', 'agent', 'agent_revision')`,
    ),
    check("iam_restrictions_effect_deny", sql`${table.effect} = 'deny'`),
    check(
      "iam_restrictions_resource_id_normalized",
      sql`${table.resourceId} IS NULL OR (${table.resourceId} = btrim(${table.resourceId}) AND char_length(${table.resourceId}) BETWEEN 1 AND 200)`,
    ),
  ],
);

export const gatewayRuntimeAuditGrants = occSchema.table(
  "gateway_runtime_audit_grants",
  {
    tokenDigest: text("token_digest").primaryKey(),
    namespaceId: text("namespace_id").notNull(),
    agentId: text("agent_id").notNull(),
    revisionId: text("revision_id").notNull(),
    runtimeSource: text("runtime_source").notNull(),
  },
  (table) => [
    check(
      "gateway_runtime_audit_grants_token_digest_check",
      sql`${table.tokenDigest} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      "gateway_runtime_audit_grants_runtime_source_check",
      sql`${table.runtimeSource} IN ('openclaw', 'codex')`,
    ),
    unique("gateway_runtime_audit_grants_revision_unique").on(
      table.namespaceId,
      table.agentId,
      table.revisionId,
    ),
    foreignKey({
      name: "gateway_runtime_audit_grants_revision_owner",
      columns: [table.namespaceId, table.agentId, table.revisionId],
      foreignColumns: [agentRevisions.namespaceId, agentRevisions.agentId, agentRevisions.id],
    })
      .onDelete("cascade")
      .onUpdate("restrict"),
  ],
);

export const sandboxRuntimeAuditBindings = occSchema.table(
  "sandbox_runtime_audit_bindings",
  {
    sandboxId: uuid("sandbox_id").primaryKey(),
    namespaceId: text("namespace_id").notNull(),
    agentId: text("agent_id").notNull(),
    revisionId: text("revision_id").notNull(),
  },
  (table) => [
    unique("sandbox_runtime_audit_bindings_revision_unique").on(
      table.namespaceId,
      table.agentId,
      table.revisionId,
    ),
    foreignKey({
      name: "sandbox_runtime_audit_bindings_revision_owner",
      columns: [table.namespaceId, table.agentId, table.revisionId],
      foreignColumns: [
        gatewayRuntimeAuditGrants.namespaceId,
        gatewayRuntimeAuditGrants.agentId,
        gatewayRuntimeAuditGrants.revisionId,
      ],
    })
      .onDelete("cascade")
      .onUpdate("restrict"),
  ],
);

export const gatewayRuntimeAuditReplayVerifiers = occSchema.table(
  "gateway_runtime_audit_replay_verifiers",
  {
    replayVerifier: text("replay_verifier").primaryKey(),
    tokenDigest: text("token_digest").notNull().unique(),
    namespaceId: text("namespace_id").notNull(),
    agentId: text("agent_id").notNull(),
    revisionId: text("revision_id").notNull(),
    runtimeSource: text("runtime_source").notNull(),
    endpoint: text("endpoint").notNull(),
  },
  (table) => [
    check(
      "gateway_runtime_audit_replay_verifiers_replay_verifier_check",
      sql`${table.replayVerifier} ~ '^[A-Za-z0-9_-]{43}$'`,
    ),
    check(
      "gateway_runtime_audit_replay_verifiers_token_digest_check",
      sql`${table.tokenDigest} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      "gateway_runtime_audit_replay_verifiers_runtime_source_check",
      sql`${table.runtimeSource} IN ('openclaw', 'codex')`,
    ),
    check(
      "gateway_runtime_audit_replay_verifiers_endpoint_check",
      sql`octet_length(${table.endpoint}) <= 2048 AND ${table.endpoint} ~ '^https://[^/?#@[:space:]]+/internal/runtime-audit$'`,
    ),
    foreignKey({
      name: "gateway_runtime_audit_replay_verifiers_revision_owner",
      columns: [table.namespaceId, table.agentId, table.revisionId],
      foreignColumns: [agentRevisions.namespaceId, agentRevisions.agentId, agentRevisions.id],
    })
      .onDelete("cascade")
      .onUpdate("restrict"),
  ],
);

export const auditEvents = occSchema.table(
  "audit_events",
  {
    id: text("id").primaryKey(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    kind: text("kind").notNull(),
    actorId: text("actor_id").notNull(),
    action: text("action").notNull(),
    namespaceId: text("namespace_id"),
    resourceKind: text("resource_kind").notNull(),
    resourceId: text("resource_id").notNull(),
    outcome: text("outcome").notNull(),
    details: jsonb("details").$type<Record<string, unknown>>(),
  },
  (table) => [
    index("audit_events_retention_idx").on(table.occurredAt, table.id),
    index("audit_events_work_attempt_idx")
      .on(sql`(${table.details}->>'workId')`, table.occurredAt.desc(), table.id.desc())
      .where(
        sql`${table.kind} = 'mutation' AND ${table.action} = 'reconcile' AND ${table.resourceKind} = 'agent_revision'`,
      ),
    index("audit_events_agent_page_idx")
      .on(
        table.namespaceId,
        sql`(CASE WHEN ${table.resourceKind} = 'agent' THEN ${table.resourceId} ELSE ${table.details}->>'agentId' END)`,
        table.occurredAt.desc(),
        table.id.desc(),
      )
      .where(
        sql`(${table.resourceKind} = 'agent' AND ${table.kind} = 'api_request'
          AND ${table.action} = 'openclaw.api.request.result' AND ${table.outcome} = 'success')
        OR (${table.resourceKind} IN ('agent','agent_revision') AND ${table.kind} = 'mutation'
          AND ${table.details}->>'agentId' IS NOT NULL
          AND (${table.action} IN ('openclaw.controller_work.queued','openclaw.controller_work.claimed')
            OR (${table.action} IN ('reconcile','openclaw.controller_work.deferred','openclaw.controller_work.completed')
              AND ${table.details}->>'attemptId' IS NOT NULL)))`,
      ),
    check("audit_events_id_format", sql`${table.id} ~ ${identifierPatterns.audit}`),
    index("audit_events_agent_runtime_page_idx")
      .on(table.namespaceId, table.resourceId, table.occurredAt.desc(), table.id.desc())
      .where(sql`${table.resourceKind} = 'agent' AND ${table.kind} = 'runtime_activity'`),
    index("audit_events_auto_review_idx")
      .on(
        table.namespaceId,
        table.resourceId,
        sql`(${table.details}->>'agentRevisionId')`,
        sql`(${table.details}->>'approvalId')`,
      )
      .where(
        sql`${table.resourceKind} = 'agent' AND ${table.kind} = 'runtime_activity'
          AND ((${table.action} = 'openclaw.runtime.approval.resolved'
            AND ${table.details}->>'observedBy' = 'runtime' AND ${table.details}->>'reviewerType' = 'auto')
            OR (${table.action} = 'openclaw.runtime.tool_content.linked'
              AND ${table.details}->>'contentKind' = 'classifierReason'))`,
      ),
    index("audit_events_agent_lifecycle_page_idx")
      .on(
        table.namespaceId,
        table.resourceKind,
        table.resourceId,
        table.occurredAt.desc(),
        table.id.desc(),
      )
      .where(
        sql`${table.kind} = 'mutation' AND (
          (${table.resourceKind} = 'agent' AND (
            (${table.outcome} = 'success' AND ${table.action} IN (
              'openclaw.agents.create',
              'openclaw.agents.update',
              'openclaw.agents.stop',
              'openclaw.agents.lifecycle.stop',
              'openclaw.agents.provision.checkpoint'
            ))
            OR (${table.outcome} = 'failure' AND ${table.action} = 'openclaw.agents.provision.failure')
          ))
          OR (${table.resourceKind} = 'agent_revision' AND ${table.outcome} = 'success' AND ${table.action} IN (
            'openclaw.agents.deploy',
            'openclaw.agents.lifecycle.activate',
            'openclaw.agents.lifecycle.supersede'
          ))
        )`,
      ),
    index("audit_events_agent_http_chat_page_idx")
      .on(table.namespaceId, table.resourceId, table.occurredAt.desc(), table.id.desc())
      .where(
        sql`${table.resourceKind} = 'agent' AND ${table.kind} = 'mutation' AND ${table.action} IN ('openclaw.agents.chat.admitted','openclaw.agents.chat.completed','openclaw.agents.chat.failed','openclaw.agents.chat.interrupted')`,
      ),
    check("audit_events_outcome_valid", sql`${table.outcome} IN ('success', 'denied', 'failure')`),
    check(
      "audit_events_details_object",
      sql`${table.details} IS NULL OR jsonb_typeof(${table.details}) = 'object'`,
    ),
  ],
);

export const installationAuditCapturePolicy = occSchema.table(
  "installation_audit_capture_policy",
  {
    installationId: text("installation_id")
      .primaryKey()
      .references(() => installation.id),
    version: uuid("version").notNull(),
    enabled: boolean("enabled").notNull(),
    allowNamespaceOverride: boolean("allow_namespace_override").notNull(),
    allowAuditDeletion: boolean("allow_audit_deletion").notNull(),
    contentRetentionDays: integer("content_retention_days"),
    maxItemBytes: integer("max_item_bytes"),
    capacityBytes: bigint("capacity_bytes", { mode: "number" }),
    updatedBy: text("updated_by").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    check(
      "installation_audit_capture_bounds",
      sql`(NOT ${t.enabled} AND ${t.contentRetentionDays} IS NULL AND ${t.maxItemBytes} IS NULL AND ${t.capacityBytes} IS NULL) OR (${t.enabled} AND ${t.contentRetentionDays} IS NOT NULL AND ${t.maxItemBytes} IS NOT NULL AND ${t.capacityBytes} IS NOT NULL AND ${t.contentRetentionDays} BETWEEN 1 AND 3652424 AND ${t.maxItemBytes} BETWEEN 1 AND 8388608 AND ${t.capacityBytes} BETWEEN ${t.maxItemBytes} + 28 AND 9007199254740991 AND ${t.updatedAt} + make_interval(days => ${t.contentRetentionDays}) < '10000-01-01'::timestamptz)`,
    ),
    check("installation_audit_capture_time", sql`isfinite(${t.updatedAt})`),
  ],
);

export const namespaceAuditCapturePolicy = occSchema.table("namespace_audit_capture_policy", {
  namespaceId: text("namespace_id")
    .primaryKey()
    .references(() => namespaces.id, { onDelete: "cascade" }),
  installationId: text("installation_id")
    .notNull()
    .references(() => installation.id),
  version: uuid("version").notNull(),
  enabled: boolean("enabled").notNull(),
  updatedBy: text("updated_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .default(sql`clock_timestamp()`),
});

export const auditContentUsage = occSchema.table(
  "audit_content_usage",
  {
    installationId: text("installation_id")
      .primaryKey()
      .references(() => installation.id),
    usedBytes: bigint("used_bytes", { mode: "number" }).notNull().default(0),
  },
  (t) => [check("audit_content_usage_used_bytes_check", sql`${t.usedBytes} >= 0`)],
);

export const auditContentDescriptors = occSchema.table(
  "audit_content_descriptors",
  {
    eventId: text("event_id")
      .notNull()
      .references(() => auditEvents.id),
    ordinal: smallint("ordinal").notNull(),
    namespaceId: text("namespace_id").notNull(),
    agentId: text("agent_id").notNull(),
    kind: text("kind").notNull(),
    originalStatus: text("original_status").notNull(),
    policyVersion: text("policy_version").notNull(),
    ref: uuid("ref").unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    removalReason: text("removal_reason"),
  },
  (t) => [
    primaryKey({ columns: [t.eventId, t.ordinal] }),
    index("audit_content_descriptors_expiry_idx")
      .on(t.expiresAt, t.eventId, t.ordinal)
      .where(sql`${t.ref} IS NOT NULL AND ${t.removedAt} IS NULL`),
    check("audit_content_descriptors_ordinal_check", sql`${t.ordinal} BETWEEN 0 AND 15`),
    check(
      "audit_content_descriptors_kind_check",
      sql`${t.kind} IN ('message_input','message_output','http_message_list','model_request','model_response','model_error','tool_arguments','tool_result','review_explanation','channel_message_edit','attachment_details')`,
    ),
    check(
      "audit_content_descriptors_original_status_check",
      sql`${t.originalStatus} IN ('captured','truncated','redacted','disabled','unavailable')`,
    ),
    check(
      "audit_content_descriptors_policy_version_check",
      sql`length(${t.policyVersion}) BETWEEN 1 AND 100`,
    ),
    check(
      "audit_content_descriptors_removal_reason_check",
      sql`${t.removalReason} IN ('expired','deleted')`,
    ),
    check(
      "audit_content_descriptor_reference",
      sql`(${t.originalStatus} IN ('captured','truncated') AND ${t.ref} IS NOT NULL AND ${t.expiresAt} IS NOT NULL) OR (${t.originalStatus} = 'redacted' AND ((${t.ref} IS NULL AND ${t.expiresAt} IS NULL) OR (${t.ref} IS NOT NULL AND ${t.expiresAt} IS NOT NULL))) OR (${t.originalStatus} IN ('disabled','unavailable') AND ${t.ref} IS NULL AND ${t.expiresAt} IS NULL)`,
    ),
    check(
      "audit_content_descriptor_removal",
      sql`(${t.removedAt} IS NULL) = (${t.removalReason} IS NULL)`,
    ),
    check(
      "audit_content_descriptor_expiry",
      sql`${t.expiresAt} IS NULL OR (isfinite(${t.expiresAt}) AND ${t.expiresAt} < '10000-01-01'::timestamptz)`,
    ),
  ],
);

export const auditContentPayloads = occSchema.table(
  "audit_content_payloads",
  {
    ref: uuid("ref")
      .primaryKey()
      .references(() => auditContentDescriptors.ref),
    installationId: text("installation_id")
      .notNull()
      .references(() => installation.id),
    keyId: text("key_id").notNull(),
    mediaType: text("media_type").notNull(),
    sealed: customType<{ data: Buffer }>({ dataType: () => "bytea" })("sealed").notNull(),
    storedBytes: integer("stored_bytes").generatedAlwaysAs(sql`octet_length(sealed)`),
  },
  (t) => [
    check("audit_content_payloads_key_id_check", sql`length(${t.keyId}) BETWEEN 1 AND 100`),
    check(
      "audit_content_payloads_media_type_check",
      sql`${t.mediaType} IN ('text/plain','application/json')`,
    ),
    check(
      "audit_content_payloads_sealed_check",
      sql`octet_length(${t.sealed}) BETWEEN 28 AND 8388636`,
    ),
  ],
);

export const auditReviewWithholding = occSchema.table(
  "audit_review_withholding",
  {
    namespaceId: text("namespace_id").notNull(),
    agentId: text("agent_id").notNull(),
    identitySha256: text("identity_sha256").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.namespaceId, t.agentId, t.identitySha256] }),
    check(
      "audit_review_withholding_identity_sha256_check",
      sql`${t.identitySha256} ~ '^[a-f0-9]{64}$'`,
    ),
  ],
);

export const auditMetadataRetentionPolicy = occSchema.table(
  "audit_metadata_retention_policy",
  {
    installationId: text("installation_id")
      .primaryKey()
      .references(() => installation.id),
    version: uuid("version").notNull(),
    retentionDays: integer("retention_days"),
    updatedBy: text("updated_by").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    check(
      "audit_metadata_retention_policy_retention_days_check",
      sql`${t.retentionDays} IS NULL OR ${t.retentionDays} BETWEEN 1 AND 36500`,
    ),
  ],
);

export const auditOtlpApprovals = occSchema.table(
  "audit_otlp_approvals",
  {
    id: bigint("id", { mode: "number" }).generatedAlwaysAsIdentity().primaryKey(),
    installationId: text("installation_id")
      .notNull()
      .references(() => installation.id),
    namespaceId: text("namespace_id").notNull(),
    agentId: text("agent_id").notNull(),
    principalId: text("principal_id").notNull(),
    destinationId: text("destination_id").notNull(),
  },
  (t) => [
    unique("audit_otlp_approvals_namespace_id_agent_id_key").on(t.namespaceId, t.agentId),
    check("audit_otlp_approvals_destination_id_check", sql`${t.destinationId} ~ '^[0-9a-f]{64}$'`),
  ],
);

export const auditOtlpOutbox = occSchema.table(
  "audit_otlp_outbox",
  {
    slot: integer("slot").primaryKey(),
    eventId: text("event_id")
      .notNull()
      .unique()
      .references(() => auditEvents.id, { onDelete: "cascade" }),
    approvalId: bigint("approval_id", { mode: "number" }).notNull(),
    enqueuedAt: timestamp("enqueued_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    availableAt: timestamp("available_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    leaseId: uuid("lease_id"),
    sending: boolean("sending").notNull().default(false),
    attempts: integer("attempts").notNull().default(0),
  },
  (t) => [
    check("audit_otlp_outbox_slot_check", sql`${t.slot} BETWEEN 1 AND 4096`),
    index("audit_otlp_outbox_due").on(t.availableAt, t.slot),
    index("audit_otlp_outbox_approval").on(t.approvalId),
    index("audit_otlp_outbox_lease")
      .on(t.leaseId)
      .where(sql`${t.leaseId} IS NOT NULL`),
  ],
);

export const auditOtlpSlots = occSchema.table(
  "audit_otlp_slots",
  {
    slot: integer("slot").primaryKey(),
    occupied: integer("occupied")
      .unique()
      .references(() => auditOtlpOutbox.slot, { onDelete: "set null" }),
  },
  (t) => [
    check("audit_otlp_slots_check", sql`${t.occupied} = ${t.slot}`),
    index("audit_otlp_slots_free")
      .on(t.slot)
      .where(sql`${t.occupied} IS NULL`),
  ],
);

export const auditOtlpPauses = occSchema.table(
  "audit_otlp_pauses",
  {
    destinationId: text("destination_id").primaryKey(),
    retryAt: timestamp("retry_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    check("audit_otlp_pauses_destination_id_check", sql`${t.destinationId} ~ '^[0-9a-f]{64}$'`),
  ],
);

export const auditOtlpHealth = occSchema.table(
  "audit_otlp_health",
  {
    singleton: boolean("singleton").primaryKey(),
    failedRequests: bigint("failed_requests", { mode: "number" }).notNull().default(0),
    rejectedEvents: bigint("rejected_events", { mode: "number" }).notNull().default(0),
    unconfirmedEvents: bigint("unconfirmed_events", { mode: "number" }).notNull().default(0),
    latestAcceptance: timestamp("latest_acceptance", { withTimezone: true }),
  },
  (t) => [check("audit_otlp_health_singleton_check", sql`${t.singleton}`)],
);

export const auditOtlpOverloadedWrites = occSchema.sequence("audit_otlp_overloaded_writes");

export const controllerWork = occSchema.table(
  "controller_work",
  {
    workKind: text("work_kind").notNull().default("lifecycle"),
    backupVersion: text("backup_version"),
    gatewayImageDigest: text("gateway_image_digest"),
    gatewayPackageVersion: text("gateway_package_version"),
    gatewayVersionStarted: boolean("gateway_version_started").notNull().default(false),
    gatewayCreationResolved: boolean("gateway_creation_resolved").notNull().default(false),
    gatewayCreationReceipt: text("gateway_creation_receipt"),
    idempotencyKey: text("idempotency_key").primaryKey(),
    namespaceId: text("namespace_id")
      .notNull()
      .references(() => namespaces.id, { onDelete: "restrict", onUpdate: "restrict" }),
    agentId: text("agent_id"),
    revisionId: text("revision_id"),
    actorId: text("actor_id").notNull(),
    namespaceTarget: text("namespace_target"),
    agentTarget: text("agent_target"),
    state: text("state").notNull().default("queued"),
    availableAt: timestamp("available_at", { withTimezone: true }).notNull(),
    attemptCount: integer("attempt_count").notNull().default(0),
    claimToken: uuid("claim_token"),
    auditAttemptId: uuid("audit_attempt_id"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    reasonCode: text("reason_code"),
    resultData: jsonb("result_data").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    // Migration 0017 makes both work-owner constraints deferrable; Drizzle
    // models their NO ACTION semantics but not FK deferral.
    foreignKey({
      name: "controller_work_agent_owner",
      columns: [table.namespaceId, table.agentId],
      foreignColumns: [agents.namespaceId, agents.id],
    })
      .onUpdate("restrict")
      .onDelete("no action"),
    foreignKey({
      name: "controller_work_revision_owner",
      columns: [table.namespaceId, table.agentId, table.revisionId],
      foreignColumns: [agentRevisions.namespaceId, agentRevisions.agentId, agentRevisions.id],
    })
      .onUpdate("restrict")
      .onDelete("no action"),
    check(
      "controller_work_kind_valid",
      sql`${table.workKind} IN ('lifecycle', 'provisioning', 'gateway_version')`,
    ),
    check(
      "controller_work_version_check_valid",
      sql`(${table.workKind} = 'gateway_version'
      AND ${table.idempotencyKey} ~ '^ivc_[0-9a-f]{64}$'
      AND ${table.backupVersion} IS NOT NULL AND char_length(${table.backupVersion}) <= 64
      AND ${table.backupVersion} ~ '^v?[0-9]{4}[.][0-9]{1,2}[.][0-9]{1,2}(-[0-9]+|-(alpha|beta|rc)[.][0-9]+)?$'
      AND ${table.gatewayImageDigest} IS NOT NULL AND ${table.gatewayImageDigest} ~ '^sha256:[0-9a-f]{64}$'
      AND (${table.state} = 'succeeded') = (${table.gatewayPackageVersion} IS NOT NULL)
      AND (${table.state} <> 'succeeded' OR (${table.gatewayVersionStarted} AND ${table.gatewayCreationResolved} AND ${table.gatewayCreationReceipt} IS NOT NULL))
      AND (NOT ${table.gatewayCreationResolved} OR ${table.gatewayVersionStarted} OR ${table.gatewayCreationReceipt} IS NULL)
      AND (${table.gatewayCreationReceipt} IS NULL OR (${table.gatewayCreationResolved} AND ${table.gatewayCreationReceipt} ~ '^[A-Za-z0-9._:-]{1,128}$'))
      AND (${table.gatewayPackageVersion} IS NULL OR (char_length(${table.gatewayPackageVersion}) <= 64
        AND ${table.gatewayPackageVersion} ~ '^v?[0-9]{4}[.][0-9]{1,2}[.][0-9]{1,2}(-[0-9]+|-(alpha|beta|rc)[.][0-9]+)?$')))
    OR (${table.workKind} <> 'gateway_version' AND NOT ${table.gatewayVersionStarted} AND NOT ${table.gatewayCreationResolved} AND ${table.gatewayCreationReceipt} IS NULL AND ${table.backupVersion} IS NULL
      AND ${table.gatewayImageDigest} IS NULL AND ${table.gatewayPackageVersion} IS NULL)`,
    ),
    uniqueIndex("controller_work_active_version_check")
      .on(table.namespaceId)
      .where(
        sql`${table.workKind} = 'gateway_version' AND ${table.state} IN ('queued', 'claimed')`,
      ),
    check(
      "controller_work_idempotency_key_length",
      sql`char_length(${table.idempotencyKey}) BETWEEN 1 AND 512`,
    ),
    check(
      "controller_work_state_valid",
      sql`${table.state} IN ('queued', 'claimed', 'succeeded', 'failed_permanent')`,
    ),
    check("controller_work_attempt_count_valid", sql`${table.attemptCount} >= 0`),
    check(
      "controller_work_revision_requires_agent",
      sql`${table.revisionId} IS NULL OR ${table.agentId} IS NOT NULL`,
    ),
    check(
      "controller_work_namespace_target_valid",
      sql`(
        (${table.workKind} = 'lifecycle' AND ${table.agentId} IS NULL AND ${table.revisionId} IS NULL
          AND ${table.namespaceTarget} IS NOT NULL
          AND ${table.namespaceTarget} IN ('ready', 'deleted')
          AND ${table.agentTarget} IS NULL)
        OR (${table.workKind} = 'lifecycle' AND ${table.agentId} IS NOT NULL AND ${table.revisionId} IS NULL
          AND ${table.namespaceTarget} IS NULL
          AND ${table.agentTarget} IS NOT NULL
          AND ${table.agentTarget} IN ('stopped', 'deleted', 'sandbox_policy'))
        OR (${table.workKind} = 'lifecycle' AND ${table.agentId} IS NOT NULL AND ${table.revisionId} IS NOT NULL
          AND ${table.namespaceTarget} IS NULL
          AND (${table.agentTarget} IS NULL OR ${table.agentTarget} = 'credentials_withdrawn'))
        OR (${table.workKind} IN ('provisioning','gateway_version') AND ${table.agentId} IS NULL
          AND ${table.revisionId} IS NULL AND ${table.namespaceTarget} IS NULL
          AND ${table.agentTarget} IS NULL)
        OR (${table.workKind} = 'lifecycle' AND ${table.agentId} IS NULL
          AND ${table.revisionId} IS NULL AND ${table.namespaceTarget} IS NULL
          AND ${table.agentTarget} IS NULL
          AND ${table.idempotencyKey} ~ '^agent_revision:rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}:repository_cleanup:(retire:)?[0-9a-f]{64}$')
      )`,
    ),
    check(
      "controller_work_claim_state",
      sql`(
        (${table.state} = 'claimed'
          AND ${table.claimToken} IS NOT NULL AND ${table.leaseExpiresAt} IS NOT NULL)
        OR (${table.state} <> 'claimed'
          AND ${table.claimToken} IS NULL AND ${table.leaseExpiresAt} IS NULL)
      )`,
    ),
    check(
      "controller_work_completion_state",
      sql`(
        (${table.state} IN ('succeeded', 'failed_permanent')
          AND ${table.completedAt} IS NOT NULL
          AND ${table.reasonCode} IS NOT NULL)
        OR (${table.state} NOT IN ('succeeded', 'failed_permanent')
          AND ${table.completedAt} IS NULL
          AND ${table.reasonCode} IS NULL
          AND ${table.resultData} IS NULL)
      )`,
    ),
    check(
      "controller_work_reason_code_length",
      sql`${table.reasonCode} IS NULL OR char_length(${table.reasonCode}) BETWEEN 1 AND 64`,
    ),
    check(
      "controller_work_result_data_state",
      sql`${table.resultData} IS NULL OR (
        jsonb_typeof(${table.resultData}) = 'object'
        AND (
          (
            ${table.state} = 'failed_permanent'
            AND ${table.reasonCode} IN ('HARNESS_CREDENTIAL_BOOTSTRAP_FAILED', 'HARNESS_CREDENTIAL_BOOTSTRAP_TIMEOUT')
            AND (${table.resultData} - 'preparation') = '{}'::jsonb
            AND occ.compute_preparation_failure_is_valid(${table.resultData}->'preparation')
          )
          OR
          (
            ${table.state} = 'failed_permanent'
            AND ${table.reasonCode} = 'CONVERGENCE_DEADLINE_EXCEEDED'
            AND ${table.resultData} ? 'timeoutMs'
            AND (${table.resultData} - 'timeoutMs' - 'runtimeFailure') = '{}'::jsonb
            AND jsonb_typeof(${table.resultData}->'timeoutMs') = 'number'
            AND (${table.resultData}->>'timeoutMs') ~ '^[1-9][0-9]{0,15}$'
            AND (${table.resultData}->>'timeoutMs')::numeric <= 9007199254740991
            AND (
              NOT (${table.resultData} ? 'runtimeFailure')
              OR (
                jsonb_typeof(${table.resultData}->'runtimeFailure') = 'object'
                AND (${table.resultData}->'runtimeFailure') ?& ARRAY['component', 'check', 'checkedAt', 'code']
                AND ((${table.resultData}->'runtimeFailure') - 'component' - 'check' - 'checkedAt' - 'code') = '{}'::jsonb
                AND jsonb_typeof(${table.resultData} #> '{runtimeFailure,component}') = 'string'
                AND char_length(${table.resultData} #>> '{runtimeFailure,component}') BETWEEN 1 AND 64
                AND (${table.resultData} #>> '{runtimeFailure,component}') ~ '^[A-Za-z0-9._~:@-]{1,64}$'
                AND jsonb_typeof(${table.resultData} #> '{runtimeFailure,check}') = 'string'
                AND char_length(${table.resultData} #>> '{runtimeFailure,check}') BETWEEN 1 AND 64
                AND (${table.resultData} #>> '{runtimeFailure,check}') ~ '^[A-Za-z0-9._~:@-]{1,64}$'
                AND jsonb_typeof(${table.resultData} #> '{runtimeFailure,checkedAt}') = 'string'
                AND occ.iso_timestamp_is_valid(${table.resultData} #>> '{runtimeFailure,checkedAt}')
                AND jsonb_typeof(${table.resultData} #> '{runtimeFailure,code}') = 'string'
                AND char_length(${table.resultData} #>> '{runtimeFailure,code}') BETWEEN 1 AND 64
                AND (${table.resultData} #>> '{runtimeFailure,code}') ~ '^[A-Za-z0-9._~:@-]{1,64}$'
              )
            )
          )
          OR (
            ${table.state} = 'failed_permanent'
            AND ${table.reasonCode} = 'RUNTIME_MODEL_PROBE_FAILED'
            AND ${table.resultData} ? 'runtimeFailure'
            AND (${table.resultData} - 'runtimeFailure') = '{}'::jsonb
            AND jsonb_typeof(${table.resultData}->'runtimeFailure') = 'object'
            AND (${table.resultData}->'runtimeFailure') ?& ARRAY['component', 'check', 'checkedAt', 'code']
            AND ((${table.resultData}->'runtimeFailure') - 'component' - 'check' - 'checkedAt' - 'code' - 'cause') = '{}'::jsonb
            AND jsonb_typeof(${table.resultData} #> '{runtimeFailure,component}') = 'string'
            AND (${table.resultData} #>> '{runtimeFailure,component}') ~ '^[A-Za-z0-9._~:@-]{1,64}$'
            AND jsonb_typeof(${table.resultData} #> '{runtimeFailure,check}') = 'string'
            AND (${table.resultData} #>> '{runtimeFailure,check}') ~ '^[A-Za-z0-9._~:@-]{1,64}$'
            AND jsonb_typeof(${table.resultData} #> '{runtimeFailure,checkedAt}') = 'string'
            AND occ.iso_timestamp_is_valid(${table.resultData} #>> '{runtimeFailure,checkedAt}')
            AND jsonb_typeof(${table.resultData} #> '{runtimeFailure,code}') = 'string'
            AND (${table.resultData} #>> '{runtimeFailure,code}') = 'MODEL_PROBE_FAILED'
            AND (
              NOT ((${table.resultData}->'runtimeFailure') ? 'cause')
              OR (
                jsonb_typeof(${table.resultData} #> '{runtimeFailure,cause}') = 'object'
                AND (${table.resultData} #> '{runtimeFailure,cause}') ? 'kind'
                AND ((${table.resultData} #> '{runtimeFailure,cause}') - 'kind' - 'detail') = '{}'::jsonb
                AND jsonb_typeof(${table.resultData} #> '{runtimeFailure,cause,kind}') = 'string'
                AND (${table.resultData} #>> '{runtimeFailure,cause,kind}') IN ('PROCESS_EXIT', 'PROBE_STATUS', 'INVALID_OUTPUT', 'WRAPPER_ERROR')
                AND (
                  NOT ((${table.resultData} #> '{runtimeFailure,cause}') ? 'detail')
                  OR (
                    jsonb_typeof(${table.resultData} #> '{runtimeFailure,cause,detail}') = 'string'
                    AND (${table.resultData} #>> '{runtimeFailure,cause,detail}') ~ '^[A-Za-z0-9_-]{1,32}$'
                  )
                )
              )
            )
          )
          OR (
            ${table.state} = 'succeeded'
            AND ${table.reasonCode} IN ('REVISION_ACTIVATED', 'REVISION_ALREADY_ACTIVE')
            AND ${table.resultData} ? 'warnings'
            AND (${table.resultData} - 'warnings') = '{}'::jsonb
            AND jsonb_typeof(${table.resultData}->'warnings') = 'array'
            AND NOT jsonb_path_exists(
              ${table.resultData},
              '$.warnings[*] ? (@.type() != "object" || !(exists(@.code)) || !(exists(@.pluginId)) || @.code.type() != "string" || @.pluginId.type() != "string" || !(@.code == "PLUGIN_INSTALL_FAILED" || @.code == "PLUGIN_AUTH_REQUIRED") || !(@.pluginId like_regex "^[A-Za-z0-9._~:@-]{1,253}$"))'
            )
            AND NOT jsonb_path_exists(
              ${table.resultData},
              '$.warnings[*].keyvalue() ? (@.key != "code" && @.key != "pluginId")'
            )
          )
        )
      )`,
    ),
    index("controller_work_ready")
      .on(table.availableAt, table.createdAt, table.idempotencyKey)
      .where(sql`${table.state} = 'queued'`),
    index("controller_work_expired")
      .on(table.leaseExpiresAt, table.idempotencyKey)
      .where(sql`${table.state} = 'claimed'`),
    uniqueIndex("controller_work_one_claim_per_resource")
      .on(sql`COALESCE(${table.agentId}, ${table.namespaceId})`)
      .where(sql`${table.state} = 'claimed'`),
  ],
);

export const gatewayVersionPlacements = occSchema.table(
  "gateway_version_placements",
  {
    workId: text("work_id")
      .primaryKey()
      .references(() => controllerWork.idempotencyKey, { onDelete: "cascade" }),
    receipt: text("receipt").notNull(),
  },
  (table) => [
    check("gateway_version_placements_work_valid", sql`${table.workId} ~ '^ivc_[0-9a-f]{64}$'`),
    check(
      "gateway_version_placements_receipt_valid",
      sql`${table.receipt} ~ '^[A-Za-z0-9._:-]{1,128}$'`,
    ),
  ],
);

export const gatewayVersionContinuations = occSchema.table("gateway_version_continuations", {
  workId: text("work_id")
    .primaryKey()
    .references(() => gatewayVersionPlacements.workId, { onDelete: "cascade" }),
  consumedBy: uuid("consumed_by"),
  taken: boolean("taken").notNull(),
  jobUid: text("job_uid").notNull(),
  podUid: text("pod_uid").notNull(),
  podName: text("pod_name").notNull(),
  imageDigest: text("image_digest").notNull(),
  configDigest: text("config_digest").notNull(),
  deadlineMs: bigint("deadline_ms", { mode: "number" }).notNull(),
  privateVersion: text("private_version"),
  refusalCode: text("refusal_code"),
  deniedKind: text("denied_kind"),
  grantEvidence: jsonb("grant_evidence"),
});

export const deletedAgents = occSchema.table(
  "deleted_agents",
  {
    agentId: text("agent_id").primaryKey(),
    namespaceId: text("namespace_id").notNull(),
    name: text("name").notNull(),
    deletedByActorId: text("deleted_by_actor_id").notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }).notNull(),
    auditDisposition: text("audit_disposition").notNull().default("keep"),
    auditHistoryCoverage: text("audit_history_coverage").notNull().default("complete"),
  },
  (table) => [
    index("deleted_agents_namespace_time_idx").on(
      table.namespaceId,
      table.deletedAt.desc(),
      table.agentId,
    ),
    check(
      "deleted_agents_audit_disposition_check",
      sql`${table.auditDisposition} IN ('keep','delete_requested','deleted')`,
    ),
    check(
      "deleted_agent_audit_history_coverage",
      sql`${table.auditHistoryCoverage} IN ('complete','legacy_incomplete')`,
    ),
  ],
);

export const deletedAgentRevisions = occSchema.table(
  "deleted_agent_revisions",
  {
    namespaceId: text("namespace_id").notNull(),
    agentId: text("agent_id").notNull(),
    revisionId: text("revision_id").primaryKey(),
  },
  (table) => [
    foreignKey({
      name: "deleted_agent_revision_owner",
      columns: [table.agentId],
      foreignColumns: [deletedAgents.agentId],
    }),
    index("deleted_agent_revisions_owner_idx").on(
      table.namespaceId,
      table.agentId,
      table.revisionId,
    ),
    check("deleted_agent_revision_id", sql`${table.revisionId} ~ '^rev_[0-9a-f-]{36}$'`),
  ],
);

export const agentAuditDeletionJobs = occSchema.table(
  "agent_audit_deletion_jobs",
  {
    namespaceId: text("namespace_id").notNull(),
    agentId: text("agent_id")
      .primaryKey()
      .references(() => deletedAgents.agentId),
    requestedBy: text("requested_by").notNull(),
    policyVersion: uuid("policy_version").notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    blockedReason: text("blocked_reason"),
    previouslyReportedCompletedAt: timestamp("previously_reported_completed_at", {
      withTimezone: true,
    }),
  },
  (table) => [
    check(
      "agent_audit_deletion_jobs_check",
      sql`${table.completedAt} IS NULL OR ${table.completedAt} >= ${table.requestedAt}`,
    ),
    check(
      "audit_deletion_job_blocked_reason",
      sql`${table.blockedReason} IS NULL OR ${table.blockedReason} = 'LEGACY_HISTORY_INCOMPLETE'`,
    ),
    index("agent_audit_deletion_jobs_due_idx")
      .on(table.nextAttemptAt, table.requestedAt, table.agentId)
      .where(sql`${table.completedAt} IS NULL AND ${table.blockedReason} IS NULL`),
  ],
);

export const controllerWorkProgress = occSchema.table(
  "controller_work_progress",
  {
    id: text("id").primaryKey(),
    workId: text("work_id")
      .notNull()
      .references(() => controllerWork.idempotencyKey, { onDelete: "cascade" }),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    reasonCode: text("reason_code").notNull(),
    outcome: text("outcome").notNull(),
    refusal: text("refusal"),
    candidateNotStarted: boolean("candidate_not_started").notNull().default(false),
    stopYielded: boolean("stop_yielded").notNull().default(false),
  },
  (table) => [
    index("controller_work_progress_latest_idx").on(
      table.workId,
      table.occurredAt.desc(),
      table.id.desc(),
    ),
  ],
);

export const agentProvisioningWork = occSchema.table(
  "agent_provisioning_work",
  {
    workId: text("work_id").primaryKey(),
    namespaceId: text("namespace_id").notNull(),
    agentId: text("agent_id"),
    configurationId: text("configuration_id"),
    actorId: text("actor_id").notNull(),
    requestId: text("request_id").notNull(),
    requestFingerprint: text("request_fingerprint").notNull(),
    status: text("status").notNull(),
    completedPhase: text("completed_phase").notNull(),
    revisionId: text("revision_id"),
    plan: jsonb("plan").$type<Record<string, unknown>>().notNull(),
    progress: jsonb("progress").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    foreignKey({
      name: "agent_provisioning_work_work_owner",
      columns: [table.workId],
      foreignColumns: [controllerWork.idempotencyKey],
    })
      .onUpdate("restrict")
      .onDelete("cascade"),
    foreignKey({
      name: "agent_provisioning_work_agent_owner",
      columns: [table.namespaceId, table.agentId],
      foreignColumns: [agents.namespaceId, agents.id],
    })
      .onUpdate("restrict")
      .onDelete("restrict"),
    foreignKey({
      name: "agent_provisioning_work_configuration_owner",
      columns: [table.namespaceId, table.configurationId],
      foreignColumns: [configurations.namespaceId, configurations.id],
    })
      .onUpdate("restrict")
      .onDelete("restrict"),
    foreignKey({
      name: "agent_provisioning_work_revision_owner",
      columns: [table.namespaceId, table.agentId, table.revisionId],
      foreignColumns: [agentRevisions.namespaceId, agentRevisions.agentId, agentRevisions.id],
    })
      .onUpdate("restrict")
      .onDelete("no action"),
    unique("agent_provisioning_request_unique").on(
      table.namespaceId,
      table.actorId,
      table.requestId,
    ),
    unique("agent_provisioning_agent_unique").on(table.namespaceId, table.agentId),
    unique("agent_provisioning_configuration_unique").on(table.namespaceId, table.configurationId),
    check(
      "agent_provisioning_status_valid",
      sql`${table.status} IN ('queued', 'running', 'failed', 'succeeded', 'cancelled')`,
    ),
    check(
      "agent_provisioning_phase_valid",
      sql`${table.completedPhase} IN ('admitted', 'configuration', 'transport', 'handoff')`,
    ),
    check(
      "agent_provisioning_fingerprint_valid",
      sql`${table.requestFingerprint} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      "agent_provisioning_json_objects",
      sql`jsonb_typeof(${table.plan}) = 'object'
        AND jsonb_typeof(${table.progress}) = 'object'`,
    ),
    check(
      "agent_provisioning_revision_requires_handoff",
      sql`${table.revisionId} IS NULL OR (${table.completedPhase} = 'handoff' AND ${table.agentId} IS NOT NULL)`,
    ),
    check(
      "agent_provisioning_success_requires_handoff",
      sql`${table.status} <> 'succeeded' OR (${table.completedPhase} = 'handoff' AND ${table.agentId} IS NOT NULL AND ${table.revisionId} IS NOT NULL)`,
    ),
    check(
      "agent_provisioning_admitted_revision_status_valid",
      sql`${table.revisionId} IS NULL OR ${table.status} IN ('running', 'succeeded', 'failed')`,
    ),
  ],
);

export const user = occSchema.table(
  "user",
  {
    id: text("id").primaryKey(),
    name: collatedText("name").notNull(),
    email: collatedText("email").notNull().unique(),
    emailVerified: boolean("email_verified").notNull().default(false),
    image: text("image"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check("auth_user_id_length", sql`char_length(${table.id}) BETWEEN 1 AND 200`),
    check("auth_user_name_length", sql`char_length(${table.name}) BETWEEN 1 AND 200`),
    check("auth_user_email_length", sql`char_length(${table.email}) BETWEEN 3 AND 320`),
    check(
      "auth_user_email_normalized",
      sql`${table.email} = lower(btrim(${table.email})) AND ${table.email} LIKE '%@%'`,
    ),
    check("auth_user_timestamp_order", sql`${table.updatedAt} >= ${table.createdAt}`),
  ],
);

export const session = occSchema.table(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade", onUpdate: "restrict" }),
  },
  (table) => [
    index("session_user_id_idx").on(table.userId),
    check("auth_session_id_length", sql`char_length(${table.id}) BETWEEN 1 AND 200`),
    check("auth_session_token_length", sql`char_length(${table.token}) BETWEEN 1 AND 512`),
    check("auth_session_timestamp_order", sql`${table.updatedAt} >= ${table.createdAt}`),
  ],
);

export const account = occSchema.table(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade", onUpdate: "restrict" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    authenticationVersion: integer("authentication_version").notNull().default(1),
    identityOnly: boolean("identity_only").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check("account_authentication_version_positive", sql`${table.authenticationVersion} > 0`),
    check(
      "account_identity_only",
      sql`NOT ${table.identityOnly} OR (
      ${table.providerId} <> 'credential' AND ${table.password} IS NULL AND ${table.accessToken} IS NULL
      AND ${table.refreshToken} IS NULL AND ${table.idToken} IS NULL AND ${table.accessTokenExpiresAt} IS NULL
      AND ${table.refreshTokenExpiresAt} IS NULL AND ${table.scope} IS NULL)`,
    ),
    index("account_user_id_idx").on(table.userId),
    uniqueIndex("account_provider_account_unique").on(table.providerId, table.accountId),
    check("auth_account_id_length", sql`char_length(${table.id}) BETWEEN 1 AND 200`),
    check("auth_account_provider_length", sql`char_length(${table.providerId}) BETWEEN 1 AND 200`),
    check(
      "auth_account_external_id_length",
      sql`char_length(${table.accountId}) BETWEEN 1 AND 512`,
    ),
    check("auth_account_timestamp_order", sql`${table.updatedAt} >= ${table.createdAt}`),
  ],
);

export const humanAuthenticationAccounts = occSchema.table(
  "human_authentication_accounts",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onUpdate: "restrict", onDelete: "cascade" }),
    installationId: text("installation_id")
      .notNull()
      .references(() => installation.id, { onUpdate: "restrict", onDelete: "restrict" }),
    principalId: text("principal_id")
      .notNull()
      .references(() => iamIdentities.id, { onUpdate: "restrict", onDelete: "restrict" }),
    version: integer("version").notNull().default(1),
    disabled: boolean("disabled").notNull().default(false),
    changedAt: timestamp("changed_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    check("human_authentication_version_positive", sql`${table.version} > 0`),
    unique("human_authentication_principal_unique").on(table.principalId),
  ],
);

export const oidcGroupMappingTimes = occSchema.table(
  "oidc_group_mapping_times",
  {
    userId: text("user_id")
      .notNull()
      .references(() => humanAuthenticationAccounts.userId, {
        onUpdate: "restrict",
        onDelete: "cascade",
      }),
    providerId: text("provider_id").notNull(),
    issuedAt: doublePrecision("issued_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.providerId] })],
);

export const humanAuthenticationSessions = occSchema.table(
  "human_authentication_sessions",
  {
    sessionId: text("session_id")
      .primaryKey()
      .references(() => session.id, { onUpdate: "restrict", onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => humanAuthenticationAccounts.userId, {
        onUpdate: "restrict",
        onDelete: "cascade",
      }),
    methodId: text("method_id")
      .notNull()
      .references(() => account.id, { onUpdate: "restrict", onDelete: "cascade" }),
    version: integer("version").notNull(),
    methodVersion: integer("method_version").notNull(),
  },
  (table) => [
    check("human_authentication_session_version_positive", sql`${table.version} > 0`),
    check("human_authentication_session_method_version_positive", sql`${table.methodVersion} > 0`),
  ],
);

export const humanAuthenticationResults = occSchema.table(
  "human_authentication_results",
  {
    installationId: text("installation_id")
      .notNull()
      .references(() => installation.id, { onUpdate: "restrict", onDelete: "cascade" }),
    attemptId: text("attempt_id").notNull(),
    sessionId: text("session_id")
      .notNull()
      .references(() => humanAuthenticationSessions.sessionId, {
        onUpdate: "restrict",
        onDelete: "cascade",
      }),
    providerId: text("provider_id").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.installationId, table.attemptId] }),
    check("human_authentication_result_attempt", sql`${table.attemptId} ~ '^[A-Za-z0-9_-]{43}$'`),
    check(
      "human_authentication_result_provider",
      sql`char_length(${table.providerId}) BETWEEN 1 AND 200 AND ${table.providerId} <> 'credential'`,
    ),
    index("human_authentication_result_expiry").on(table.installationId, table.expiresAt),
  ],
);

export const humanAuthenticationRecovery = occSchema.table("human_authentication_recovery", {
  installationId: text("installation_id")
    .primaryKey()
    .references(() => installation.id, { onUpdate: "restrict", onDelete: "restrict" }),
  userId: text("user_id")
    .notNull()
    .unique()
    .references(() => humanAuthenticationAccounts.userId, {
      onUpdate: "restrict",
      onDelete: "restrict",
    }),
  principalId: text("principal_id")
    .notNull()
    .references(() => iamIdentities.id, { onUpdate: "restrict", onDelete: "restrict" }),
  methodId: text("method_id")
    .notNull()
    .references(() => account.id, { onUpdate: "restrict", onDelete: "restrict" }),
});

export const humanAuthenticationAttempts = occSchema.table(
  "human_authentication_attempts",
  {
    stateHash: text("state_hash").primaryKey(),
    browserHash: text("browser_hash").notNull(),
    installationId: text("installation_id")
      .notNull()
      .references(() => installation.id, { onUpdate: "restrict", onDelete: "cascade" }),
    providerId: text("provider_id").notNull(),
    callbackURL: text("callback_url").notNull(),
    codeVerifier: text("code_verifier").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check("human_authentication_state_hash", sql`${table.stateHash} ~ '^[a-f0-9]{64}$'`),
    check("human_authentication_browser_hash", sql`${table.browserHash} ~ '^[a-f0-9]{64}$'`),
    check(
      "human_authentication_provider_length",
      sql`char_length(${table.providerId}) BETWEEN 1 AND 200 AND ${table.providerId} <> 'credential'`,
    ),
    check(
      "human_authentication_callback_length",
      sql`char_length(${table.callbackURL}) BETWEEN 1 AND 2048`,
    ),
    check(
      "human_authentication_verifier",
      sql`${table.codeVerifier} ~ '^[A-Za-z0-9._~-]{43,128}$'`,
    ),
    check(
      "human_authentication_attempt_lifetime",
      sql`${table.expiresAt} > ${table.createdAt} AND ${table.expiresAt} <= ${table.createdAt} + interval '5 minutes'`,
    ),
    index("human_authentication_attempt_expiry").on(table.expiresAt),
  ],
);

export const verification = occSchema.table(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("verification_identifier_idx").on(table.identifier),
    check("auth_verification_id_length", sql`char_length(${table.id}) BETWEEN 1 AND 200`),
    check(
      "auth_verification_identifier_length",
      sql`char_length(${table.identifier}) BETWEEN 1 AND 512`,
    ),
    check("auth_verification_value_length", sql`char_length(${table.value}) BETWEEN 1 AND 4096`),
    check("auth_verification_timestamp_order", sql`${table.updatedAt} >= ${table.createdAt}`),
  ],
);

// Better Auth owns this schema and hashed key lifecycle. referenceId resolves
// through the selected IAM Driver, which need not store identities in OCC.
export const apikey = occSchema.table(
  "apikey",
  {
    id: text("id").primaryKey(),
    configId: text("config_id").notNull(),
    name: text("name"),
    start: text("start"),
    referenceId: text("reference_id").notNull(),
    prefix: text("prefix"),
    key: text("key").notNull().unique(),
    refillInterval: bigint("refill_interval", { mode: "number" }),
    refillAmount: integer("refill_amount"),
    lastRefillAt: timestamp("last_refill_at", { withTimezone: true }),
    enabled: boolean("enabled").default(true),
    rateLimitEnabled: boolean("rate_limit_enabled").default(false),
    rateLimitTimeWindow: bigint("rate_limit_time_window", { mode: "number" }),
    rateLimitMax: integer("rate_limit_max"),
    requestCount: integer("request_count").default(0),
    remaining: integer("remaining"),
    lastRequest: timestamp("last_request", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    permissions: text("permissions"),
    metadata: text("metadata"),
  },
  (table) => [
    index("apikey_config_id_idx").on(table.configId),
    index("apikey_reference_id_idx").on(table.referenceId),
  ],
);

/** Exact authenticated runtime installation; admission remains owned by the revision. */
export const egressInstallations = occSchema.table(
  "egress_installations",
  {
    senderId: text("sender_id").notNull(),
    sandboxId: text("sandbox_id").notNull(),
    namespaceId: text("namespace_id").notNull(),
    revisionId: text("revision_id").notNull(),
    agentId: text("agent_id").notNull(),
    installation: jsonb("installation").notNull(),
    retired: boolean("retired").notNull().default(false),
  },
  (table) => [
    primaryKey({ columns: [table.senderId, table.sandboxId, table.revisionId] }),
    uniqueIndex("egress_installations_current_sandbox")
      .on(table.senderId, table.sandboxId)
      .where(sql`NOT ${table.retired}`),
    check(
      "egress_installations_check",
      sql`length(${table.senderId}) BETWEEN 1 AND 200 AND length(${table.sandboxId}) BETWEEN 1 AND 200`,
    ),
    check(
      "egress_installations_check1",
      sql`COALESCE(${table.installation}->'sender'->>'id' = ${table.senderId}
        AND ${table.installation}->>'sandboxId' = ${table.sandboxId}
        AND ${table.installation}->'plan'->'execution'->>'namespaceId' = ${table.namespaceId}
        AND ${table.installation}->'plan'->'execution'->>'revisionId' = ${table.revisionId}
        AND ${table.installation}->'plan'->'execution'->>'agentId' = ${table.agentId}, false)`,
    ),
    unique().on(table.namespaceId, table.revisionId),
    foreignKey({
      columns: [table.namespaceId, table.agentId, table.revisionId],
      foreignColumns: [agentRevisions.namespaceId, agentRevisions.agentId, agentRevisions.id],
    }).onDelete("cascade"),
  ],
);

export const egressRejectedMaterial = occSchema.table(
  "egress_rejected_material",
  {
    namespaceId: text("namespace_id")
      .notNull()
      .references(() => namespaces.id, { onDelete: "cascade" }),
    secretDriverId: text("secret_driver_id").notNull(),
    materialId: text("material_id").notNull(),
    materialVersion: text("material_version").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.namespaceId, table.secretDriverId, table.materialId, table.materialVersion],
    }),
    check(
      "egress_rejected_material_check",
      sql`length(${table.secretDriverId}) > 0 AND length(${table.materialId}) > 0 AND length(${table.materialVersion}) > 0`,
    ),
  ],
);

/** Metadata only: possible dispatch, observed response policy and independent settlement. */
export const egressSendReceipts = occSchema.table(
  "egress_send_receipts",
  {
    senderId: text("sender_id").notNull(),
    senderGeneration: bigint("sender_generation", { mode: "number" }).notNull(),
    instanceId: text("instance_id").notNull(),
    useId: text("use_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    binding: jsonb("binding").notNull(),
    authorization: jsonb("authorized_dispatch"),
    observation: jsonb("observation"),
    outcome: jsonb("outcome").notNull(),
    settled: boolean("settled").notNull().default(false),
    feedback: text("feedback"),
  },
  (table) => [
    primaryKey({
      columns: [
        table.senderId,
        table.senderGeneration,
        table.instanceId,
        table.useId,
        table.attemptId,
      ],
    }),
    check("egress_send_receipts_check_0", sql`length(sender_id) > 0`),
    check("egress_send_receipts_check_1", sql`sender_generation > 0`),
    check("egress_send_receipts_check_2", sql`length(instance_id) > 0`),
    check("egress_send_receipts_check_3", sql`length(use_id) > 0`),
    check("egress_send_receipts_check_4", sql`length(attempt_id) > 0`),
    check("egress_send_receipts_check_5", sql`jsonb_typeof(binding) = 'object'`),
    check("egress_send_receipts_check_6", sql`jsonb_typeof(outcome) = 'object'`),
    check("egress_send_receipts_check_7", sql`feedback = 'fenced'`),
    check(
      "egress_send_receipts_check_8",
      sql`(binding->'sender'->>'id' = sender_id
      AND (binding->'sender'->>'generation')::bigint = sender_generation
      AND binding->>'instanceId' = instance_id
      AND binding->>'useId' = use_id AND binding->>'attemptId' = attempt_id
      AND length(binding->>'deadlineAt') > 0
      AND jsonb_typeof(binding->'material') IN ('object', 'null')) IS TRUE`,
    ),
    check(
      "egress_send_receipts_check_9",
      sql`(
    (outcome->>'kind' = 'refused' AND outcome->'dispatched' = 'false'::jsonb AND settled)
    OR (outcome->>'kind' IN ('response', 'provider_rejected', 'response_blocked')
        AND outcome->>'dispatch' = 'confirmed' AND settled)
    OR (outcome->>'kind' = 'uncertain' AND outcome->>'dispatch' = 'possible')
  ) IS TRUE`,
    ),
    check(
      "egress_send_receipts_check_10",
      sql`outcome->>'kind' <> 'provider_rejected' OR feedback IS NOT DISTINCT FROM 'fenced'`,
    ),
    check(
      "egress_send_receipts_check_11",
      sql`outcome->>'kind' <> 'response_blocked' OR (outcome->>'code' = 'response_policy') IS TRUE`,
    ),
    check(
      "egress_send_receipts_check_12",
      sql`outcome->>'kind' NOT IN ('response', 'provider_rejected')
    OR ((outcome->>'status')::integer BETWEEN 100 AND 599) IS TRUE`,
    ),
    check(
      "egress_send_receipts_check_13",
      sql`observation IS NULL OR (jsonb_typeof(observation) = 'object'
    AND observation->>'kind' IN ('response', 'provider_rejected', 'response_blocked')
    AND observation->>'dispatch' = 'confirmed'
    AND CASE WHEN observation->>'kind' = 'response_blocked'
      THEN observation->>'code' = 'response_policy'
      ELSE (observation->>'status')::integer BETWEEN 100 AND 599 END) IS TRUE`,
    ),
    check(
      "egress_send_receipts_check_14",
      sql`observation->>'kind' IS DISTINCT FROM 'provider_rejected' OR feedback IS NOT DISTINCT FROM 'fenced'`,
    ),
    check(
      "egress_send_receipts_check_15",
      sql`observation IS NULL OR NOT settled OR outcome = observation OR outcome->>'kind' = 'uncertain'`,
    ),
    check(
      "egress_send_receipts_check_16",
      sql`feedback IS NULL OR ((observation IS NOT NULL OR (settled AND outcome->>'dispatch' = 'confirmed'))
    AND occ.egress_receipt_material_is_valid(binding->'material')) IS TRUE`,
    ),
    check(
      "egress_send_receipts_check_17",
      sql`authorized_dispatch IS NULL OR (
    jsonb_typeof(authorized_dispatch) = 'object'
    AND authorized_dispatch #>> '{association,installation,instanceId}' = instance_id
    AND authorized_dispatch #>> '{association,execution,installationId}' = binding #>> '{material,source,installationId}'
    AND (authorized_dispatch->>'sendStartBy')::timestamptz > (authorized_dispatch->>'authorizedAt')::timestamptz
    AND (authorized_dispatch->>'sendStartBy')::timestamptz <= (authorized_dispatch->>'authorizedAt')::timestamptz + interval '1 second'
    AND (authorized_dispatch->>'sendStartBy')::timestamptz <= (binding->>'deadlineAt')::timestamptz
    AND CASE WHEN binding #>> '{material,kind}' = 'no_material_required' THEN
      (binding->'material') - ARRAY['kind','source','binding','grantHash','isolationId'] = '{}'::jsonb
      AND binding #>> '{material,grantHash}' ~ '^[0-9a-f]{64}$'
      AND occ.egress_ref_is_valid(binding #> '{material,binding}')
      AND binding #> '{material,source,provider}' = '{"id":"credential-free-repository-metadata","generation":1}'::jsonb
      AND occ.egress_ref_is_valid(binding #> '{material,source,source}') AND occ.egress_ref_is_valid(binding #> '{material,source,backend}')
      AND binding #>> '{material,source,namespaceId}' = authorized_dispatch #>> '{association,execution,namespaceId}'
      AND occ.prepared_github_dispatch_matches(authorized_dispatch, binding->'material')
      AND authorized_dispatch->>'injectionDigest' = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    ELSE occ.egress_receipt_material_is_valid(binding->'material')
      AND (binding #>> '{material,kind}' = 'static' OR occ.prepared_github_dispatch_matches(authorized_dispatch, binding->'material'))
      AND (authorized_dispatch->>'sendStartBy')::timestamptz <= (binding #>> '{material,usableUntil}')::timestamptz
      AND length(authorized_dispatch #>> '{association,exchangeId}') > 0 AND length(authorized_dispatch #>> '{association,responseId}') > 0
      AND length(authorized_dispatch #>> '{association,custodyId}') > 0 AND length(authorized_dispatch->>'requestDigest') = 64
      AND length(authorized_dispatch->>'injectionDigest') = 64
    END) IS TRUE`,
    ),
  ],
);

/** Lifecycle custody, never an Agent-readable Secret or a substitute for live source authority. */
export const preparedGitHubFamilies = occSchema.table(
  "prepared_github_families",
  {
    sourceId: text("source_id").primaryKey(),
    source: jsonb("source").notNull(),
    issuer: jsonb("issuer").notNull(),
    admission: jsonb("admission").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    nextCheckAt: timestamp("next_check_at", { withTimezone: true }).notNull().defaultNow(),
    workerClaim: uuid("worker_claim"),
  },
  (t) => [
    check(
      "prepared_github_families_check",
      sql`(source #>> '{key,source,id}' = source_id AND (
  (source->>'adoption' = 'prepared' AND source #>> '{grant,profile}' = 'metadata-read'
   AND admission->>'familyId' = source_id AND jsonb_typeof(issuer->'backendRef') = 'object')
  OR
  (
   (((source->>'adoption' = 'prepared_repository_git' OR (
       source->>'adoption' = 'credential_proxy_repository_git'
       AND jsonb_typeof(source #> '{session,credentialProxyExecution,driver}') = 'object'))
   AND ((source #>> '{grant,profile}' = 'git-ref-write' AND NOT (source->'grant' ? 'pullRequestBase'))
       OR (source #>> '{grant,profile}' = 'git-ref-draft-pr' AND length(source #>> '{grant,pullRequestBase}') > 0))
   AND source #>> '{grant,pushRef}' LIKE 'refs/heads/%'
   AND source #>> '{grant,repositoryId}' = source #>> '{session,grant,repositoryId}')
   OR (source->>'adoption' = 'credential_proxy_github_repository'
       AND jsonb_typeof(source #> '{session,credentialProxyExecution,driver}') = 'object'
       AND source #>> '{session,credentialProxyExecution,enforcement,repositoryGitRecipient,deliveryProfile}' = 'github_repository'
       AND source #>> '{session,binding,profile}' = 'github-repository'
       AND source #>> '{grant,profile}' = 'github-repository'
       AND jsonb_typeof(source #> '{grant,repositories}') = 'array'
       AND jsonb_array_length(source #> '{grant,repositories}') BETWEEN 1 AND 16
       AND jsonb_typeof(source #> '{grant,permissions}') = 'object'
       AND source #>> '{grant,permissions,metadata}' = 'read'
       AND jsonb_typeof(source #> '{session,bindings}') = 'array'
       AND jsonb_array_length(source #> '{session,bindings}') = jsonb_array_length(source #> '{grant,repositories}')
       AND NOT jsonb_path_exists(source, '$.session.bindings[*] ? (@.profile != "github-repository")')
       AND jsonb_path_query_array(source, '$.session.bindings[*].grant.repositoryId') @> jsonb_path_query_array(source, '$.grant.repositories[*].repositoryId')
       AND jsonb_path_query_array(source, '$.grant.repositories[*].repositoryId') @> jsonb_path_query_array(source, '$.session.bindings[*].grant.repositoryId')
       AND source #>> '{grant,appId}' ~ '^[1-9][0-9]*$'
       AND source #>> '{grant,installationId}' ~ '^[1-9][0-9]*$')
   OR (source->>'adoption' = 'credential_proxy_github_installation'
       AND jsonb_typeof(source #> '{session,credentialProxyExecution,driver}') = 'object'
       AND source #>> '{session,credentialProxyExecution,enforcement,repositoryGitRecipient,deliveryProfile}' = 'github_installation'
       AND source #>> '{session,binding,profile}' = 'github-installation'
       AND source #>> '{grant,profile}' = 'github-installation'
       AND (source->'grant') - ARRAY['id','isolationId','appId','installationId','profile'] = '{}'::jsonb
       AND source #>> '{grant,appId}' ~ '^[1-9][0-9]*$'
       AND source #>> '{grant,installationId}' ~ '^[1-9][0-9]*$'
       AND source #>> '{session,grant,repositoryId}' = 'github-installation:' || (source #>> '{grant,installationId}'))
   )
   AND source_id = 'repository-git:' || (source #>> '{session,admissionId}')
   AND admission->>'familyId' = source_id AND admission->'grant' = source->'grant'
   AND source #>> '{grant,id}' = source #>> '{session,grant,grantId}'
   AND source #>> '{grant,isolationId}' = source #>> '{session,revisionId}'
   AND issuer = '{"kind":"worker-mounted-github-app-key"}'::jsonb)
)) IS TRUE`,
    ),
    index("prepared_github_families_due")
      .on(t.nextCheckAt)
      .where(sql`enabled`),
  ],
);

export const preparedGitHubAttempts = occSchema.table(
  "prepared_github_attempts",
  {
    id: uuid("id").primaryKey(),
    sourceId: text("source_id")
      .notNull()
      .references(() => preparedGitHubFamilies.sourceId),
    admission: jsonb("admission").notNull(),
    state: text("state").notNull(),
    custody: text("custody").notNull().default("intent"),
    materialVersion: uuid("material_version").unique(),
    providerExpiresAt: timestamp("provider_expires_at", { withTimezone: true }),
    usableUntil: timestamp("usable_until", { withTimezone: true }),
    sealed: customType<{ data: Buffer }>({ dataType: () => "bytea" })("sealed"),
    // Bounds an uncertain issue or revocation; see issueAttemptLiveBoundMs.
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    unique("prepared_github_attempt_version").on(t.id, t.materialVersion),
    check(
      "prepared_github_attempts_state_check",
      sql`state IN ('issuing', 'committed', 'quarantined')`,
    ),
    check(
      "prepared_github_attempts_custody_check",
      sql`custody IN ('intent', 'current', 'retire', 'revoking', 'revoked', 'expired', 'unknown', 'not_issued')`,
    ),
    check(
      "prepared_github_attempts_not_issued_check",
      sql`custody <> 'not_issued' OR (state = 'quarantined' AND material_version IS NULL)`,
    ),
    check(
      "prepared_github_attempts_expired_check",
      sql`custody <> 'expired' OR (state = 'committed' AND material_version IS NOT NULL
        AND isfinite(usable_until) AND isfinite(provider_expires_at)
        AND usable_until < provider_expires_at) IS TRUE`,
    ),
    check(
      "prepared_github_attempts_check",
      sql`custody <> 'current' OR (state = 'committed' AND sealed IS NOT NULL
    AND material_version IS NOT NULL AND usable_until IS NOT NULL
    AND provider_expires_at IS NOT NULL AND usable_until <= provider_expires_at)`,
    ),
    check(
      "prepared_github_attempts_check1",
      sql`(sealed IS NOT NULL) = (custody IN ('current','retire','revoking','unknown'))`,
    ),
    uniqueIndex("prepared_github_current")
      .on(t.sourceId)
      .where(sql`custody='current'`),
    index("prepared_github_attempts_family").on(t.sourceId),
  ],
);

export const preparedRepositoryGitUses = occSchema.table(
  "prepared_repository_git_uses",
  {
    exchangeId: uuid("exchange_id").primaryKey(),
    admissionId: text("admission_id")
      .notNull()
      .references(() => repositorySessionAttempts.admissionId),
    attemptId: uuid("attempt_id").notNull(),
    materialVersion: uuid("material_version").notNull(),
    operation: text("operation").notNull(),
    recipientFence: bigint("recipient_fence", { mode: "number" }),
    requestDigestSha256: text("request_digest_sha256").notNull(),
    sendStartBy: timestamp("send_start_by", { withTimezone: true }),
    authorizationReplyBy: timestamp("authorization_reply_by", { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      columns: [t.attemptId, t.materialVersion],
      foreignColumns: [preparedGitHubAttempts.id, preparedGitHubAttempts.materialVersion],
    }),
    check(
      "prepared_repository_git_uses_decision_deadline",
      sql`num_nonnulls(${t.sendStartBy}, ${t.authorizationReplyBy}) = 1`,
    ),
    check(
      "prepared_repository_git_uses_operation_check",
      sql`(${t.operation} IN ('advertise-upload-pack','upload-pack','advertise-receive-pack','receive-pack')
        OR (${t.recipientFence} IS NULL AND ${t.operation} = 'create-draft-pull')
        OR (${t.recipientFence} IS NOT NULL AND ${t.operation} IN ('github-rest','github-graphql')))
      AND (${t.recipientFence} IS NULL OR ${t.recipientFence} > 0)`,
    ),
    check(
      "prepared_repository_git_uses_request_digest_sha256_check",
      sql`${t.requestDigestSha256} ~ '^[a-f0-9]{64}$'`,
    ),
  ],
);

export const preparedRepositoryDraftPulls = occSchema.table(
  "prepared_repository_draft_pulls",
  {
    grantId: text("grant_id").primaryKey(),
    operationId: uuid("operation_id").notNull(),
    receiptId: uuid("receipt_id").notNull().unique(),
    admissionId: text("admission_id")
      .notNull()
      .references(() => repositorySessionAttempts.admissionId),
    attemptId: uuid("attempt_id").notNull(),
    materialVersion: uuid("material_version").notNull(),
    requestDigestSha256: text("request_digest_sha256").notNull(),
    scope: jsonb("scope").notNull(),
    admittedAt: timestamp("admitted_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    sendStartBy: timestamp("send_start_by", { withTimezone: true }),
    authorizationReplyBy: timestamp("authorization_reply_by", { withTimezone: true }),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    outcome: text("outcome").notNull().default("outcome_unknown"),
    projection: jsonb("projection"),
  },
  (t) => [
    foreignKey({
      columns: [t.attemptId, t.materialVersion],
      foreignColumns: [preparedGitHubAttempts.id, preparedGitHubAttempts.materialVersion],
    }),
    check(
      "prepared_repository_draft_pulls_decision_deadline",
      sql`num_nonnulls(${t.sendStartBy}, ${t.authorizationReplyBy}) = 1`,
    ),
    check(
      "prepared_repository_draft_pulls_request_digest_sha256_check",
      sql`${t.requestDigestSha256} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      "prepared_repository_draft_pulls_outcome_check",
      sql`${t.outcome} IN ('created','not-submitted','outcome_unknown')`,
    ),
    check(
      "prepared_repository_draft_pulls_check",
      sql`(${t.outcome}='created') = (${t.projection} IS NOT NULL)`,
    ),
    check(
      "prepared_repository_draft_pulls_check1",
      sql`${t.settledAt} IS NOT NULL OR ${t.outcome}='outcome_unknown'`,
    ),
  ],
);

export const credentialDeliveries = occSchema.table(
  "credential_deliveries",
  {
    revisionId: text("revision_id").notNull(),
    liveRevisionId: text("live_revision_id").references(() => agentRevisions.id, {
      onDelete: "set null",
    }),
    bindingId: text("binding_id").notNull(),
    namespaceId: text("namespace_id").notNull(),
    agentId: text("agent_id").notNull(),
    target: jsonb("target").notNull(),
    fence: bigint("fence", { mode: "number" }).notNull().default(1),
    workerInstance: uuid("worker_instance").notNull(),
    adoptedAt: timestamp("adopted_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    desired: jsonb("desired"),
    observed: jsonb("observed"),
    materialVersion: uuid("material_version"),
    preparationAttemptId: uuid("preparation_attempt_id"),
    targetMaterialVersion: uuid("target_material_version"),
    targetPreparationAttemptId: uuid("target_preparation_attempt_id"),
    settlement: text("settlement").notNull(),
    operationFence: bigint("operation_fence", { mode: "number" }).notNull().default(1),
    writePending: text("write_pending"),
    blocked: text("blocked"),
    retainedPolicyHash: text("retained_policy_hash"),
  },
  (t) => [
    check(
      "credential_deliveries_live_revision_check",
      sql`${t.liveRevisionId} IS NULL OR ${t.liveRevisionId} = ${t.revisionId}`,
    ),
    check("credential_deliveries_operation_fence_check", sql`${t.operationFence} >= 1`),
    check("credential_deliveries_settlement_check", sql`${t.settlement} IN ('snapshot','witness')`),
    check(
      "credential_deliveries_rotation_target_check",
      sql`${t.writePending} IS DISTINCT FROM 'rotate' OR ${t.targetMaterialVersion} IS NOT NULL`,
    ),
    // Deferred in 0062 so the live-reference SET NULL runs before the owner check.
    foreignKey({
      columns: [t.namespaceId, t.agentId, t.liveRevisionId],
      foreignColumns: [agentRevisions.namespaceId, agentRevisions.agentId, agentRevisions.id],
    }),
    primaryKey({ columns: [t.revisionId, t.bindingId] }),
    index("credential_deliveries_namespace").on(t.namespaceId),
    unique("credential_deliveries_revision_id_target_key").on(t.revisionId, t.target),
    check("credential_deliveries_binding_id_check", sql`${t.bindingId} <> ''`),
    check("credential_deliveries_target_check", sql`jsonb_typeof(${t.target}) = 'object'`),
    check("credential_deliveries_fence_check", sql`${t.fence} >= 1`),
    check("credential_deliveries_desired_check", sql`jsonb_typeof(${t.desired}) = 'object'`),
    check("credential_deliveries_observed_check", sql`jsonb_typeof(${t.observed}) = 'object'`),
    check(
      "credential_deliveries_write_pending_check",
      sql`${t.writePending} IN ('bootstrap','rotate')`,
    ),
    check(
      "credential_deliveries_retained_policy_hash_check",
      sql`${t.retainedPolicyHash} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      "credential_deliveries_check",
      sql`(${t.materialVersion} IS NULL) = (${t.preparationAttemptId} IS NULL)`,
    ),
    check(
      "credential_deliveries_check1",
      sql`(${t.targetMaterialVersion} IS NULL) = (${t.targetPreparationAttemptId} IS NULL)`,
    ),
  ],
);

export const credentialDeliveryReductions = occSchema.table(
  "credential_delivery_reductions",
  {
    revisionId: text("revision_id").notNull(),
    bindingId: text("binding_id").notNull(),
    fence: bigint("fence", { mode: "number" }).notNull(),
    recipient: jsonb("recipient"),
    materialVersion: uuid("material_version"),
    retainedPolicyHash: text("retained_policy_hash"),
    requestId: uuid("request_id"),
    expectedVersion: text("expected_version"),
    observedGeneration: text("observed_generation"),
    policyRequest: jsonb("policy_request"),
    policyObserved: jsonb("policy_observed"),
    deliveryBindingId: text("delivery_binding_id").generatedAlwaysAs(
      sql`CASE WHEN policy_request IS NULL THEN binding_id END`,
    ),
  },
  (t) => [
    primaryKey({ columns: [t.revisionId, t.bindingId] }),
    foreignKey({
      columns: [t.revisionId, t.deliveryBindingId],
      foreignColumns: [credentialDeliveries.revisionId, credentialDeliveries.bindingId],
    }).onDelete("cascade"),
    check(
      "credential_delivery_reductions_policy_check",
      sql`CASE WHEN ${t.policyRequest} IS NULL THEN
      ${t.recipient} IS NOT NULL AND ${t.materialVersion} IS NOT NULL AND ${t.retainedPolicyHash} IS NOT NULL AND ${t.policyObserved} IS NULL
    ELSE COALESCE(
      ${t.recipient} IS NULL AND ${t.materialVersion} IS NULL AND ${t.retainedPolicyHash} IS NULL
      AND ${t.policyRequest}->>'version' IN ('1','2')
      AND ${t.policyRequest}->>'operationId' = ${t.requestId}::text
      AND ${t.policyRequest} #>> '{expected,plan,execution,revisionId}' = ${t.revisionId}
      AND ${t.policyRequest} #>> '{expected,plan,generation}' = ${t.expectedVersion}
      AND jsonb_typeof(${t.policyRequest} #> '{retained,routes}') = 'array'
      AND (${t.policyObserved} IS NULL OR (
        ${t.policyObserved}->'plan' = ${t.policyRequest}->'retained'
        AND ${t.policyObserved} #>> '{plan,generation}' = ${t.observedGeneration})), false) END`,
    ),
    check("credential_delivery_reductions_binding_id_check", sql`${t.bindingId} <> ''`),
    check("credential_delivery_reductions_fence_check", sql`${t.fence} >= 1`),
    check(
      "credential_delivery_reductions_recipient_check",
      sql`jsonb_typeof(${t.recipient}) = 'object'`,
    ),
    check(
      "credential_delivery_reductions_retained_policy_hash_check",
      sql`${t.retainedPolicyHash} ~ '^[a-f0-9]{64}$'`,
    ),
    check("credential_delivery_reductions_expected_version_check", sql`${t.expectedVersion} <> ''`),
    check(
      "credential_delivery_reductions_observed_generation_check",
      sql`${t.observedGeneration} <> ''`,
    ),
    check(
      "credential_delivery_reductions_check",
      sql`(${t.requestId} IS NULL) = (${t.expectedVersion} IS NULL)`,
    ),
    check(
      "credential_delivery_reductions_check1",
      sql`${t.observedGeneration} IS NULL OR ${t.requestId} IS NOT NULL`,
    ),
  ],
);

export const sandboxPolicies = occSchema.table(
  "sandbox_policies",
  {
    id: text("id").primaryKey(),
    namespaceId: text("namespace_id").notNull(),
    agentId: text("agent_id").notNull(),
    version: integer("version").notNull(),
    document: jsonb("document")
      .$type<import("@openclaw-enterprise/contracts").SandboxPolicy>()
      .notNull(),
  },
  (table) => [
    unique("sandbox_policies_agent_unique").on(table.namespaceId, table.agentId),
    foreignKey({
      name: "sandbox_policies_agent_owner",
      columns: [table.namespaceId, table.agentId],
      foreignColumns: [agents.namespaceId, agents.id],
    })
      .onDelete("cascade")
      .onUpdate("restrict"),
    check(
      "sandbox_policies_document_valid",
      sql`occ.sandbox_policy_is_valid(${table.document}, ${table.id}, ${table.namespaceId}, ${table.agentId}, ${table.version})`,
    ),
  ],
);

export const oauthClients = occSchema.table(
  "oauth_clients",
  {
    id: text("id").primaryKey(),
    kind: text("kind")
      .$type<import("@openclaw-enterprise/contracts").CredentialClient["kind"]>()
      .notNull(),
    namespaceId: text("namespace_id").references(() => namespaces.id, {
      onDelete: "restrict",
      onUpdate: "restrict",
    }),
    allowedTokenUrls: text("allowed_token_urls").array().notNull().default([]),
    issuer: collatedText("issuer"),
    displayName: text("display_name").notNull(),
    clientId: collatedText("client_id"),
    cleanupAfter: timestamp("cleanup_after", { withTimezone: true }),
    registrationState: text("registration_state").notNull().default("published"),
    registrationRef: jsonb("registration_ref").$type<Readonly<Record<string, string>>>(),
    backendRef: jsonb("backend_ref").$type<Readonly<Record<string, string>>>(),
    tokenEndpointAuthMethod: text("token_endpoint_auth_method").$type<
      import("@openclaw-enterprise/contracts").OAuthClientAuthMethod
    >(),
    appId: text("app_id"),
    githubRegistrationId: uuid("github_registration_id").unique(),
    githubOrigin: text("github_origin"),
    tokenServiceInstanceId: text("token_service_instance_id").references(
      () => tokenServiceInstances.id,
      { onDelete: "restrict", onUpdate: "restrict" },
    ),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      "github_registration_kind",
      sql`(${table.githubRegistrationId} IS NULL AND ${table.githubOrigin} IS NULL) OR (${table.kind}='github-app' AND ${table.githubRegistrationId} IS NOT NULL AND ${table.githubOrigin} IS NOT NULL AND ${table.githubOrigin} ~ '^https://[^/]+$')`,
    ),
    check(
      "oauth_clients_allowed_token_urls_shape",
      sql`cardinality(${table.allowedTokenUrls})=0 OR
          (array_ndims(${table.allowedTokenUrls})=1 AND array_position(${table.allowedTokenUrls},NULL) IS NULL)`,
    ),
    check(
      "oauth_clients_kind_shape",
      sql`CASE WHEN ${table.kind}='oauth2' THEN
          ${table.issuer} IS NOT NULL AND ${table.clientId} IS NOT NULL
          AND ${table.tokenEndpointAuthMethod} IN ('none','client_secret_basic','client_secret_post')
          AND ${table.appId} IS NULL
          AND ((${table.tokenEndpointAuthMethod}='none')=(${table.tokenServiceInstanceId} IS NULL))
        WHEN ${table.kind}='github-app' THEN
          ${table.issuer} IS NULL AND ${table.clientId} IS NULL
          AND ${table.tokenEndpointAuthMethod} IS NULL
          AND CASE WHEN ${table.appId} ~ '^[1-9][0-9]{0,15}$' THEN ${table.appId}::numeric <= 9007199254740991 ELSE false END
          AND ${table.tokenServiceInstanceId} IS NOT NULL
        ELSE false END IS TRUE`,
    ),
    uniqueIndex("oauth_clients_pair_unique")
      .on(sql`coalesce(${table.namespaceId}, '')`, table.issuer, table.clientId)
      .where(sql`${table.kind}='oauth2'`),
    check(
      "oauth_clients_display_name_check",
      sql`length(${table.displayName}) BETWEEN 1 AND 200 AND ${table.displayName} = btrim(${table.displayName})`,
    ),
    check(
      "oauth_clients_id_format",
      sql`${table.id} ~ '^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
    ),
    check(
      "oauth_clients_issuer_https",
      sql`${table.issuer} ~ '^https://[^/?#@[:space:]]+(/[^?#[:space:]]*)?$' AND length(${table.issuer}) <= 2048`,
    ),
    check(
      "oauth_clients_cleanup_confidential",
      sql`${table.cleanupAfter} IS NULL OR ${table.tokenServiceInstanceId} IS NOT NULL`,
    ),
    check(
      "oauth_clients_registration_state",
      sql`${table.registrationState} IN ('reserved', 'failed', 'teardown', 'published')
        AND (${table.registrationState} = 'published' OR ${table.cleanupAfter} IS NOT NULL)
        AND (${table.registrationState} <> 'teardown' OR (${table.namespaceId} IS NOT NULL AND ${table.registrationRef} IS NOT NULL))
        AND (${table.registrationRef} IS NULL OR ${table.tokenServiceInstanceId} IS NOT NULL)
        AND (${table.backendRef} IS NULL OR (${table.registrationRef} IS NOT NULL AND ${table.registrationState} <> 'reserved'))
        AND (${table.registrationState} <> 'published' OR ${table.registrationRef} IS NULL OR ${table.backendRef} IS NOT NULL)`,
    ),
    ...[table.registrationRef, table.backendRef].map((ref) =>
      check(
        `oauth_clients_${ref.name}`,
        sql`${ref} IS NULL OR (jsonb_typeof(${ref}) = 'object' AND ${ref} <> '{}'::jsonb
          AND NOT jsonb_path_exists(${ref}, '$.* ? (@.type() != "string" || @ == "")'))`,
      ),
    ),
    check(
      "oauth_clients_client_id_valid",
      sql`${table.clientId} ~ '^[!-~]+$' AND length(${table.clientId}) <= 256`,
    ),
  ],
);

export const githubInstallations = occSchema.table(
  "github_installations",
  {
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.id, { onDelete: "cascade" }),
    installationId: text("installation_id").notNull(),
    approval: jsonb("approval").$type<GitHubAppInstallation>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.clientId, t.installationId] }),
    check(
      "github_installations_installation_id_check",
      sql`${t.installationId} ~ '^[1-9][0-9]{0,15}$'`,
    ),
    check(
      "github_installations_check",
      sql`(
    ${t.approval}->>'installationId'=${t.installationId} AND ${t.approval}->>'accountId' ~ '^[1-9][0-9]{0,15}$'
    AND ${t.approval}->>'accountType' IN ('User','Organization') AND length(${t.approval}->>'accountLogin')>0
    AND ${t.approval}->'suspended'='false'::jsonb AND jsonb_typeof(${t.approval}->'permissions')='object'
    AND ${t.approval}->>'tokenUrl' LIKE 'https://%/app/installations/' || ${t.installationId} || '/access_tokens'
  ) IS TRUE`,
    ),
  ],
);

export const githubRepositoryLimits = occSchema.table(
  "github_repository_limits",
  {
    repositoryId: text("repository_id").primaryKey(),
    repository: text("repository").notNull(),
    access: text("access").notNull(),
  },
  (t) => [
    check(
      "github_repository_limits_repository_id_check",
      sql`${t.repositoryId} ~ '^[1-9][0-9]{0,15}$'`,
    ),
    check(
      "github_repository_limits_repository_check",
      sql`length(${t.repository}) BETWEEN 3 AND 140`,
    ),
    check("github_repository_limits_access_check", sql`${t.access} IN ('none','read','write')`),
  ],
);

export const githubRepositoryAssignments = occSchema.table(
  "github_repository_assignments",
  {
    clientId: text("client_id").notNull(),
    installationId: text("installation_id").notNull(),
    repositoryId: text("repository_id").notNull(),
    repository: text("repository").notNull(),
    namespaceId: text("namespace_id")
      .notNull()
      .references(() => namespaces.id, { onDelete: "cascade" }),
    access: text("access").notNull(),
    publishPullRequest: boolean("publish_pull_request").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.clientId, t.installationId, t.repositoryId, t.namespaceId] }),
    foreignKey({
      columns: [t.clientId, t.installationId],
      foreignColumns: [githubInstallations.clientId, githubInstallations.installationId],
    }).onDelete("cascade"),
    check(
      "github_repository_assignments_repository_id_check",
      sql`${t.repositoryId} ~ '^[1-9][0-9]{0,15}$'`,
    ),
    check(
      "github_repository_assignments_repository_check",
      sql`length(${t.repository}) BETWEEN 3 AND 140`,
    ),
    check("github_repository_assignments_access_check", sql`${t.access} IN ('read','write')`),
    check(
      "github_repository_assignments_check",
      sql`NOT ${t.publishPullRequest} OR ${t.access}='write'`,
    ),
    index("github_assignments_by_repository").on(t.repositoryId),
  ],
);

export const connectionTemplates = occSchema.table(
  "connection_templates",
  {
    id: text("id").primaryKey(),
    namespaceId: text("namespace_id").references(() => namespaces.id, {
      onDelete: "restrict",
      onUpdate: "restrict",
    }),
    displayName: collatedText("display_name").notNull(),
    currentVersion: integer("current_version").notNull(),
    mode: text("mode").notNull(),
    installationTemplateId: text("installation_template_id")
      .generatedAlwaysAs(sql`CASE WHEN namespace_id IS NULL THEN id END`)
      .unique(),
    currentOAuthVersion: integer("current_oauth_version").generatedAlwaysAs(
      sql`CASE WHEN mode = 'oauth' THEN current_version END`,
    ),
    currentStaticVersion: integer("current_static_version").generatedAlwaysAs(
      sql`CASE WHEN mode <> 'oauth' THEN current_version END`,
    ),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    // The migration defers this ownership cycle until commit.
    foreignKey({
      name: "connection_templates_current_oauth_version",
      columns: [table.id, table.currentOAuthVersion],
      foreignColumns: [
        oauthConnectionTemplateVersions.templateId,
        oauthConnectionTemplateVersions.version,
      ],
    }),
    foreignKey({
      name: "connection_templates_current_static_version",
      columns: [table.id, table.currentStaticVersion],
      foreignColumns: [staticKeyTemplateVersions.templateId, staticKeyTemplateVersions.version],
    }),
    check(
      "connection_templates_id_format",
      sql`${table.id} ~ '^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
    ),
    check(
      "connection_templates_display_name_valid",
      sql`length(${table.displayName}) BETWEEN 1 AND 200 AND ${table.displayName} = btrim(${table.displayName})
    AND ${table.displayName} !~ '[[:cntrl:]]'`,
    ),
    check(
      "connection_templates_mode_valid",
      sql`${table.mode} IN ('oauth','static','gcp-workload-identity')`,
    ),
    check("connection_templates_current_version_positive", sql`${table.currentVersion} >= 1`),
  ],
);

export const modelProviders = occSchema.table(
  "model_providers",
  {
    id: text("id").primaryKey(),
    displayName: text("display_name").notNull(),
    baseUrl: text("base_url").notNull(),
    protocol: text("protocol").$type<ModelProvider["protocol"]>().notNull(),
    discovery: text("discovery").$type<NonNullable<ModelProvider["discovery"]>>(),
    models: jsonb("models").$type<ModelProvider["models"]>().notNull(),
    defaultModelId: text("default_model_id"),
  },
  (table): PgTableExtraConfigValue[] => [
    check("model_providers_id_check", sql`${table.id} ~ ${identifierPatterns.modelProvider}`),
    check(
      "model_providers_display_name_check",
      sql`length(${table.displayName}) BETWEEN 1 AND 200 AND ${table.displayName} = btrim(${table.displayName})`,
    ),
    check(
      "model_providers_base_url_check",
      sql`length(${table.baseUrl}) <= 2048 AND ${table.baseUrl} ~ '^https://[^/?#@[:space:]]+(/[^/?#[:space:]]+)*$'`,
    ),
    check(
      "model_providers_protocol_check",
      sql`${table.protocol} IN ('openai-responses', 'openai-completions')`,
    ),
    check("model_providers_discovery_check", sql`${table.discovery} IN ('all', 'specific')`),
    check(
      "model_providers_models_check",
      sql`jsonb_typeof(${table.models}) = 'array' AND jsonb_array_length(${table.models}) <= 256`,
    ),
    check(
      "model_providers_check",
      sql`${table.discovery} IS NOT DISTINCT FROM 'all' OR (
        jsonb_array_length(${table.models}) > 0 AND
        (${table.defaultModelId} IS NULL OR ${table.models} @> jsonb_build_array(jsonb_build_object('id', ${table.defaultModelId})))
      )`,
    ),
  ],
);

export const modelProviderTemplates = occSchema.table(
  "model_provider_templates",
  {
    modelProviderId: text("model_provider_id")
      .notNull()
      .references(() => modelProviders.id, { onDelete: "cascade" }),
    connectionTemplateId: text("connection_template_id")
      .notNull()
      .references(() => connectionTemplates.installationTemplateId, { onDelete: "restrict" }),
  },
  (table) => [primaryKey({ columns: [table.modelProviderId, table.connectionTemplateId] })],
);

export const staticKeyTemplateVersions = occSchema.table(
  "static_key_template_versions",
  {
    templateId: text("template_id")
      .notNull()
      .references(() => connectionTemplates.id, { onDelete: "cascade", onUpdate: "restrict" }),
    version: integer("version").notNull(),
    destinations: jsonb("destinations")
      .$type<readonly import("@openclaw-enterprise/contracts").HttpRequestDestination[]>()
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.templateId, table.version] }),
    check("static_key_template_versions_version_positive", sql`${table.version} >= 1`),
    check(
      "static_key_template_versions_destinations_valid",
      sql`occ.valid_static_key_destinations(${table.destinations})`,
    ),
  ],
);

export const oauthConnectionTemplateVersions = occSchema.table(
  "oauth_connection_template_versions",
  {
    templateId: text("template_id")
      .notNull()
      .references(() => connectionTemplates.id, { onDelete: "cascade", onUpdate: "restrict" }),
    version: integer("version").notNull(),
    issuer: collatedText("issuer"),
    mode: text("mode").$type<"manual" | "mcp_discovery">().notNull(),
    grantType: text("grant_type")
      .$type<"authorization_code" | "jwt_bearer">()
      .notNull()
      .default("authorization_code"),
    audience: text("audience"),
    subjectMode: text("subject_mode").$type<"client" | "omit">(),
    scopePlacement: text("scope_placement").$type<"form" | "jwt">(),
    revocationUrl: text("revocation_url"),
    observedMetadata:
      jsonb("observed_metadata").$type<
        import("@openclaw-enterprise/contracts").McpAuthorizationMetadata
      >(),
    callbackPath: collatedText("callback_path"),
    authorizationUrl: collatedText("authorization_url"),
    tokenUrl: collatedText("token_url").notNull(),
    scopes: text("scopes").array().notNull(),
    authorizationParameters: jsonb("authorization_parameters")
      .$type<Record<string, string>>()
      .notNull(),
    destinations: jsonb("destinations")
      .$type<readonly import("@openclaw-enterprise/contracts").ConnectionEndpoint[]>()
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.templateId, table.version] }),
    check(
      "oauth_connection_template_versions_mode_check",
      sql`${table.mode} IN ('manual','mcp_discovery')`,
    ),
    check(
      "oauth_template_grant_settings",
      sql`((
      (${table.grantType} = 'authorization_code' AND ${table.issuer} IS NOT NULL AND ${table.authorizationUrl} IS NOT NULL
        AND ${table.audience} IS NULL AND ${table.subjectMode} IS NULL AND ${table.scopePlacement} IS NULL)
      OR
      (${table.grantType} = 'jwt_bearer' AND ${table.mode} = 'manual'
        AND ${table.issuer} IS NULL AND ${table.authorizationUrl} IS NULL AND ${table.callbackPath} IS NULL
        AND ${table.revocationUrl} IS NULL AND ${table.authorizationParameters} = '{}'::jsonb
        AND ${table.audience} ~ '[^[:space:]]' AND ${table.subjectMode} IN ('client','omit')
        AND ${table.scopePlacement} IN ('form','jwt'))
    ) IS TRUE)`,
    ),
    check("oauth_connection_template_versions_version_positive", sql`${table.version} >= 1`),
    check(
      "oauth_connection_template_versions_urls_https",
      sql`${table.authorizationUrl} ~ '^https://[^/?#@[:space:]]+(/[^#[:space:]]*)?$'
    AND ${table.tokenUrl} ~ '^https://[^/?#@[:space:]]+([/?][^#[:space:]]*)?$'
    AND length(${table.authorizationUrl}) <= 2048 AND length(${table.tokenUrl}) <= 2048`,
    ),
    check(
      "oauth_connection_template_versions_scopes_valid",
      sql`array_position(${table.scopes}, NULL) IS NULL

    AND (cardinality(${table.scopes}) = 0 OR array_to_string(${table.scopes}, ' ') ~ '^[!#-[\\]-~]+( [!#-[\\]-~]+)*$')`,
    ),
    check(
      "oauth_connection_template_versions_parameters_object",
      sql`jsonb_typeof(${table.authorizationParameters}) = 'object'`,
    ),
    check(
      "oauth_connection_template_versions_destinations_valid",
      sql`occ.valid_connection_destinations(${table.mode}, ${table.destinations})`,
    ),
    index("oauth_template_callback_idx").on(table.callbackPath),
    check(
      "oauth_template_callback_shape",
      sql`${table.callbackPath} IS NULL OR (
        (${table.callbackPath}='/oauth/callback' OR ${table.callbackPath} ~ '^/oauth/callback/[a-zA-Z0-9_-]{22}$')
        AND (${table.mode}='manual' OR (
          ${table.mode}='mcp_discovery'
          AND jsonb_typeof(${table.observedMetadata}->'resource')='string'
          AND jsonb_typeof(${table.observedMetadata}->'serverUrl')='string'
          AND ${table.observedMetadata} @> jsonb_build_object('issuer',${table.issuer},'authorizationUrl',${table.authorizationUrl},'tokenUrl',${table.tokenUrl})
          AND coalesce(${table.observedMetadata}->'authorizationResponseIssParameterSupported','false'::jsonb)
            = to_jsonb(${table.callbackPath}='/oauth/callback')
        ))
      ) IS TRUE`,
    ),
    check(
      "oauth_connection_template_versions_discovery",
      sql`(${table.mode} = 'manual' AND ${table.observedMetadata} IS NULL) OR
    (${table.mode} = 'mcp_discovery' AND ${table.observedMetadata} IS NOT NULL
      AND jsonb_typeof(${table.observedMetadata}) = 'object'
      AND ${table.observedMetadata} ?& ARRAY['resource','serverUrl','issuer','authorizationUrl','tokenUrl']
      AND ${table.observedMetadata}->>'issuer' = ${table.issuer}
      AND ${table.observedMetadata}->>'authorizationUrl' = ${table.authorizationUrl}
      AND ${table.observedMetadata}->>'tokenUrl' = ${table.tokenUrl} AND CASE WHEN ${table.observedMetadata} ? 'mcpServers' THEN
        jsonb_typeof(${table.observedMetadata}->'mcpServers') = 'array'
        AND jsonb_array_length(${table.observedMetadata}->'mcpServers') BETWEEN 2 AND 16
        AND jsonb_array_length(${table.observedMetadata}->'mcpServers') = jsonb_array_length(${table.destinations})
      ELSE jsonb_array_length(${table.destinations}) = 1 END)`,
    ),
  ],
);

export const connectionTokenCustody = occSchema.table(
  "connection_token_custody",
  {
    namespaceId: text("namespace_id").notNull(),
    credentialSourceId: text("credential_source_id").notNull(),
    secretRef: jsonb("secret_ref").notNull(),
    scheduledVersion: text("scheduled_version"),
    nextRefreshAt: timestamp("next_refresh_at", { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.namespaceId, table.credentialSourceId] }),
    index("connection_token_refresh_due")
      .on(table.nextRefreshAt)
      .where(sql`${table.nextRefreshAt} IS NOT NULL`),
    foreignKey({
      name: "connection_token_custody_source",
      columns: [table.namespaceId, table.credentialSourceId],
      foreignColumns: [credentialSources.namespaceId, credentialSources.id],
    })
      .onDelete("cascade")
      .onUpdate("restrict"),
  ],
);

export const authenticationStates = occSchema.table(
  "authentication_states",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    namespaceId: text("namespace_id").notNull(),
    actorId: text("actor_id").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    connectionTemplateId: text("connection_template_id"),
    connectionTemplateVersion: integer("connection_template_version"),
    oauthClientId: text("oauth_client_id").references(() => oauthClients.id, {
      onDelete: "restrict",
      onUpdate: "restrict",
    }),
    oauthConsumedAt: timestamp("oauth_consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }),
    binding: jsonb("binding").notNull(),
    credentialSourceId: text("credential_source_id"),
    phase: text("phase"),
    nextPollAt: timestamp("next_poll_at", { withTimezone: true }),
    encryptedChallenge: text("encrypted_challenge"),
    privateState: text("private_state"),
    version: integer("version"),
  },
  (table) => [
    foreignKey({
      name: "authentication_states_template_version",
      columns: [table.connectionTemplateId, table.connectionTemplateVersion],
      foreignColumns: [
        oauthConnectionTemplateVersions.templateId,
        oauthConnectionTemplateVersions.version,
      ],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    foreignKey({
      name: "authentication_states_namespace",
      columns: [table.namespaceId],
      foreignColumns: [namespaces.id],
    }).onDelete("cascade"),
    check(
      "authentication_states_kind",
      sql`${table.kind} IN ('oauth_connection','device_authorization')`,
    ),
    check(
      "authentication_states_oauth_shape",
      sql`${table.kind} <> 'oauth_connection' OR ((
      ${table.id} ~ '^[0-9a-f]{64}$'
      AND ${table.connectionTemplateId} IS NOT NULL AND ${table.connectionTemplateVersion} IS NOT NULL
      AND ${table.createdAt} IS NOT NULL AND ${table.expiresAt} > ${table.createdAt}
      AND ${table.phase} IS NULL AND ${table.nextPollAt} IS NULL AND ${table.encryptedChallenge} IS NULL
      AND ${table.privateState} IS NULL AND ${table.version} IS NULL
      AND jsonb_typeof(${table.binding}) = 'object'
      AND ${table.binding} ?& ARRAY['pkceVerifier','selectedScopes','sessionId','redirectUri']
      AND ${table.binding} - ARRAY['pkceVerifier','selectedScopes','sessionId','redirectUri'] = '{}'::jsonb
      AND jsonb_typeof(${table.binding}->'pkceVerifier') = 'string' AND jsonb_typeof(${table.binding}->'sessionId') = 'string'
      AND jsonb_typeof(${table.binding}->'redirectUri') = 'string'
      AND jsonb_typeof(${table.binding}->'selectedScopes') = 'array'
      AND NOT jsonb_path_exists(${table.binding}, '$.selectedScopes[*] ? (@.type() != "string")')
    ) IS TRUE)`,
    ),
    check(
      "authentication_states_client_shape",
      sql`((${table.kind}='oauth_connection')=(${table.oauthClientId} IS NOT NULL))
        AND (${table.kind}='oauth_connection' OR ${table.oauthConsumedAt} IS NULL)`,
    ),
    check(
      "authentication_states_device_source_owner",
      sql`${table.kind} = 'device_authorization' OR ${table.credentialSourceId} IS NULL`,
    ),
    check(
      "authentication_states_device_shape",
      sql`${table.kind} <> 'device_authorization' OR ((
      ${table.id} ~ ${identifierPatterns.deviceAuthorizationSession}
      AND ${table.connectionTemplateId} IS NULL
      AND ${table.connectionTemplateVersion} IS NULL AND ${table.createdAt} IS NULL AND ${table.version} > 0
      AND jsonb_typeof(${table.binding}) = 'object'
      AND ${table.binding} ?& ARRAY['harnessId','tokenServiceInstanceId','intervalSeconds']
      AND ${table.binding} - ARRAY['agentId','harnessId','tokenServiceInstanceId','intervalSeconds'] = '{}'::jsonb
      AND (NOT (${table.binding} ? 'agentId') OR jsonb_typeof(${table.binding}->'agentId') = 'string')
      AND jsonb_typeof(${table.binding}->'harnessId') = 'string' AND jsonb_typeof(${table.binding}->'tokenServiceInstanceId') = 'string'
      AND ((${table.phase} = 'ready') = (${table.credentialSourceId} IS NOT NULL))
      AND (${table.credentialSourceId} IS NULL OR ${table.credentialSourceId} ~ ${identifierPatterns.credentialSource})
      AND CASE WHEN jsonb_typeof(${table.binding}->'intervalSeconds') = 'number' THEN
        (${table.binding}->>'intervalSeconds')::numeric BETWEEN 1 AND 2147483647
        AND trunc((${table.binding}->>'intervalSeconds')::numeric) = (${table.binding}->>'intervalSeconds')::numeric ELSE false END
      AND ${table.phase} IS NOT NULL AND ${table.phase} IN ('pending','polling','cancelled','ready')
      AND ${table.nextPollAt} IS NOT NULL
      AND ((${table.phase} IN ('pending','polling')) = (${table.privateState} IS NOT NULL))
      AND ((${table.phase} <> 'cancelled') = (${table.encryptedChallenge} IS NOT NULL))
    ) IS TRUE)`,
    ),
    index("authentication_states_oauth_expiry")
      .on(table.expiresAt, table.id)
      .where(sql`${table.kind} = 'oauth_connection'`),
    index("authentication_states_device_expiry")
      .on(table.expiresAt, table.id)
      .where(sql`${table.kind} = 'device_authorization' AND ${table.phase} <> 'cancelled'`),
  ],
);

function nativeBrowserColumns() {
  return {
    installationId: text("installation_id")
      .notNull()
      .references(() => installation.id, { onDelete: "cascade", onUpdate: "restrict" }),
    parentSessionId: text("parent_session_id")
      .notNull()
      .references(() => humanAuthenticationSessions.sessionId, {
        onDelete: "cascade",
        onUpdate: "restrict",
      }),
    principalId: text("principal_id")
      .notNull()
      .references(() => iamIdentities.id, { onDelete: "cascade", onUpdate: "restrict" }),
    namespaceId: text("namespace_id").notNull(),
    agentId: text("agent_id").notNull(),
    revisionId: text("revision_id").notNull(),
    origin: text("origin").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  };
}

export const nativeBrowserIntents = occSchema.table(
  "native_browser_intents",
  {
    id: uuid("id").primaryKey(),
    ...nativeBrowserColumns(),
    challengeHash: text("challenge_hash"),
    exchangeHash: text("exchange_hash").unique(),
  },
  (table) => [
    foreignKey({
      name: "native_browser_intent_revision",
      columns: [table.namespaceId, table.agentId, table.revisionId],
      foreignColumns: [agentRevisions.namespaceId, agentRevisions.agentId, agentRevisions.id],
    })
      .onDelete("cascade")
      .onUpdate("restrict"),
    check(
      "native_browser_intents_origin_check",
      sql`char_length(${table.origin}) BETWEEN 1 AND 512 AND ${table.origin} ~ '^https://[^/]+$'`,
    ),
    check(
      "native_browser_intents_challenge_hash_check",
      sql`${table.challengeHash} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      "native_browser_intents_exchange_hash_check",
      sql`${table.exchangeHash} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      "native_browser_intent_exchange",
      sql`${table.exchangeHash} IS NULL OR ${table.challengeHash} IS NOT NULL`,
    ),
    check(
      "native_browser_intent_lifetime",
      sql`${table.expiresAt} > ${table.createdAt} AND ${table.expiresAt} <= ${table.createdAt} + interval '60 seconds'`,
    ),
    index("native_browser_intent_parent").on(table.parentSessionId),
    index("native_browser_intent_expiry").on(table.installationId, table.expiresAt),
  ],
);

export const nativeBrowserHandles = occSchema.table(
  "native_browser_handles",
  {
    handleHash: text("handle_hash").primaryKey(),
    ...nativeBrowserColumns(),
  },
  (table) => [
    foreignKey({
      name: "native_browser_handle_revision",
      columns: [table.namespaceId, table.agentId, table.revisionId],
      foreignColumns: [agentRevisions.namespaceId, agentRevisions.agentId, agentRevisions.id],
    })
      .onDelete("cascade")
      .onUpdate("restrict"),
    check(
      "native_browser_handles_origin_check",
      sql`char_length(${table.origin}) BETWEEN 1 AND 512 AND ${table.origin} ~ '^https://[^/]+$'`,
    ),
    check("native_browser_handles_handle_hash_check", sql`${table.handleHash} ~ '^[a-f0-9]{64}$'`),
    check(
      "native_browser_handle_lifetime",
      sql`${table.expiresAt} > ${table.createdAt} AND ${table.expiresAt} <= ${table.createdAt} + interval '8 hours'`,
    ),
    index("native_browser_handle_parent").on(table.parentSessionId),
    index("native_browser_handle_expiry").on(table.installationId, table.expiresAt),
  ],
);

export const installationAgentSystemPrompt = occSchema.table(
  "installation_agent_system_prompt",
  {
    installationId: text("installation_id")
      .primaryKey()
      .references(() => installation.id, { onDelete: "cascade", onUpdate: "restrict" }),
    template: text("template"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    updatedBy: text("updated_by").notNull(),
  },
  (table) => [check("installation_prompt_size", sql`octet_length(${table.template}) <= 8192`)],
);

export const installationNetworkPolicyCeiling = occSchema.table(
  "installation_network_policy_ceiling",
  {
    installationId: text("installation_id")
      .primaryKey()
      .references(() => installation.id, { onDelete: "cascade", onUpdate: "restrict" }),
    version: integer("version").notNull(),
    rules: jsonb("rules").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    updatedBy: text("updated_by").notNull(),
  },
  (table) => [
    check("installation_ceiling_version", sql`${table.version} > 0`),
    check("installation_ceiling_rules", sql`occ.sandbox_network_grants_are_valid(${table.rules})`),
  ],
);

/** One native Git Provider copy of a repository token Source per Agent revision (0160). */
export const repositorySourceCopies = occSchema.table(
  "repository_source_copies",
  {
    revisionId: text("revision_id").primaryKey(),
    namespaceId: text("namespace_id").notNull(),
    credentialSourceId: text("credential_source_id").notNull(),
    tokenServiceInstanceId: text("token_service_instance_id").notNull(),
    agentId: text("agent_id").notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    providerName: text("provider_name"),
    sourceVersion: text("source_version"),
    installedAt: timestamp("installed_at", { withTimezone: true }),
    confirmedSourceVersion: text("confirmed_source_version"),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    unknownWriteVersion: text("unknown_write_version"),
    unknownWriteAt: timestamp("unknown_write_at", { withTimezone: true }),
    retirementBlocked: text("retirement_blocked"),
    retirementAttemptedAt: timestamp("retirement_attempted_at", { withTimezone: true }),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      columns: [t.namespaceId, t.credentialSourceId],
      foreignColumns: [credentialSources.namespaceId, credentialSources.id],
    }).onDelete("cascade"),
    index("repository_source_copies_unretired")
      .on(t.namespaceId, t.credentialSourceId)
      .where(sql`${t.retiredAt} IS NULL`),
    check("repository_source_copies_revision_id_check", sql`${t.revisionId} <> ''`),
    check(
      "repository_source_copies_token_service_instance_id_check",
      sql`${t.tokenServiceInstanceId} <> ''`,
    ),
    check("repository_source_copies_agent_id_check", sql`${t.agentId} <> ''`),
    check("repository_source_copies_provider_name_check", sql`${t.providerName} <> ''`),
    check("repository_source_copies_source_version_check", sql`${t.sourceVersion} <> ''`),
    check(
      "repository_source_copies_confirmed_source_version_check",
      sql`${t.confirmedSourceVersion} <> ''`,
    ),
    check(
      "repository_source_copies_unknown_write_version_check",
      sql`${t.unknownWriteVersion} <> ''`,
    ),
    check("repository_source_copies_retirement_blocked_check", sql`${t.retirementBlocked} <> ''`),
    check(
      "repository_source_copies_installed_check",
      sql`(${t.providerName} IS NULL) = (${t.installedAt} IS NULL) AND (${t.sourceVersion} IS NULL) = (${t.installedAt} IS NULL)`,
    ),
    check(
      "repository_source_copies_confirmed_check",
      sql`(${t.confirmedSourceVersion} IS NULL) = (${t.confirmedAt} IS NULL)`,
    ),
    check(
      "repository_source_copies_unknown_write_check",
      sql`(${t.unknownWriteVersion} IS NULL) = (${t.unknownWriteAt} IS NULL)`,
    ),
    check(
      "repository_source_copies_retirement_check",
      sql`(${t.retirementBlocked} IS NULL OR ${t.retirementAttemptedAt} IS NOT NULL) AND (${t.retiredAt} IS NULL OR ${t.retirementBlocked} IS NULL)`,
    ),
  ],
);
