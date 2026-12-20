import { randomUUID } from "node:crypto";
import type {
  Agent,
  AgentCredentialSourceBinding,
  AgentMetadata,
  AgentRead,
  InitialWorkspaceFileName,
  PluginDriverIdentity,
  SandboxPolicy,
  WorkspaceLiveWrites,
  WorkspaceSetup,
} from "@openclaw-enterprise/contracts";
import {
  DIRECT_CREDENTIAL_ENVIRONMENT_MAX_LENGTH,
  DIRECT_CREDENTIAL_ENVIRONMENT_PATTERN,
  normalizeHarnessAuthBinding,
} from "@openclaw-enterprise/contracts";
import { asRecord, immutableCopy, isNonEmptyString } from "@openclaw-enterprise/utils";
import { PersistedStateInvalidError, ScopeViolationError } from "../errors.ts";
import type { PredecessorReplacement } from "../ports/agent-reads.ts";
import type {
  AgentRepository,
  SandboxPolicyRepository,
  WorkspaceLiveWriteRepository,
  WorkspaceSetupRepository,
} from "../ports/agents.ts";
import type { ConfigurationRepository } from "../ports/configurations.ts";
import type { NamespaceRepository } from "../ports/namespaces.ts";
import type { PlatformReadView } from "../ports/platform-read-view.ts";
import { normalizedRepositoryAccess } from "../repository-credential-validation.ts";
import { assertHarnessAuthAvailable } from "./platform-state.ts";
import {
  boolean,
  decodeQueryRows,
  jsonObject,
  optionalText,
  text,
  timestamp,
  type PostgresRow,
} from "./postgres-row-helpers.ts";
import {
  browseSavedConfiguration,
  configurationRead,
  networkProxyFromRow,
  normalizedPluginApprovers,
  normalizedPlugins,
  pluginApproversFromJson,
  pluginStateFromJson,
  SavedConfigurationReadError,
  validateSecretBindingsAvailable,
} from "./postgres-saved-configuration.ts";
import type { PostgresQueryClient } from "./postgres-work-queue.ts";

function predecessorReplacementFromJson(
  value: unknown,
): Readonly<PredecessorReplacement> | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const record = asRecord(value);
  if (
    !record ||
    !isNonEmptyString(record.predecessorRevisionId) ||
    !isNonEmptyString(record.candidateRevisionId) ||
    (record.phase !== "pre-stop" && record.phase !== "stopping") ||
    typeof record.startedAt !== "string" ||
    !Number.isFinite(Date.parse(record.startedAt)) ||
    (record.phase === "stopping" &&
      (typeof record.stoppingAt !== "string" || !Number.isFinite(Date.parse(record.stoppingAt))))
  ) {
    throw new PersistedStateInvalidError("Persisted predecessor replacement is invalid.");
  }
  return immutableCopy({
    predecessorRevisionId: record.predecessorRevisionId,
    candidateRevisionId: record.candidateRevisionId,
    phase: record.phase,
    startedAt: record.startedAt,
    ...(typeof record.stoppingAt === "string" ? { stoppingAt: record.stoppingAt } : {}),
  });
}

function agentMetadataFromRow(row: PostgresRow): Readonly<AgentMetadata> {
  const activeRevisionId = optionalText(row, "active_revision_id");
  const modelProviderId = optionalText(row, "model_provider_id");

  const desiredRuntimeState = text(row, "desired_runtime_state");
  if (desiredRuntimeState !== "running" && desiredRuntimeState !== "stopped") {
    throw new PersistedStateInvalidError("Persisted Agent desired runtime state is invalid.");
  }
  return Object.freeze({
    id: text(row, "id"),
    namespaceId: text(row, "namespace_id"),
    name: text(row, "name"),
    configurationId: text(row, "configuration_id"),
    ...(modelProviderId === undefined ? {} : { modelProviderId }),
    backendId: row.backend_id === null ? null : text(row, "backend_id"),
    executionMode: text(row, "execution_mode") as Agent["executionMode"],
    gatewayManagedMode: boolean(row, "gateway_managed_mode"),
    ...(Array.isArray(row.platform_drivers) &&
      row.platform_drivers.length > 0 && { platformDrivers: row.platform_drivers as string[] }),
    sandboxPolicyEditing: row.sandbox_policy_editing === true,

    servicePrincipalId: text(row, "service_principal_id"),
    ...(activeRevisionId === undefined ? {} : { activeRevisionId }),
    desiredRuntimeState,
    status: text(row, "status") as Agent["status"],
    createdAt: timestamp(row, "created_at"),
  } satisfies AgentMetadata);
}

function agentCredentialSourcesFromJson(
  value: unknown,
): readonly AgentCredentialSourceBinding[] | undefined {
  if (value == null) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error("Persisted Agent credential sources are invalid.");
  }
  const seenIds = new Set<string>();
  const seenEnvironments = new Set<string>();
  const parsed: AgentCredentialSourceBinding[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error("Persisted Agent credential sources are invalid.");
    }
    const record = entry as Record<string, unknown>;
    const keys = Object.keys(record);
    if (
      keys.some((key) => key !== "sourceId" && key !== "environment") ||
      !isNonEmptyString(record.sourceId) ||
      seenIds.has(record.sourceId)
    ) {
      throw new Error("Persisted Agent credential sources are invalid.");
    }
    seenIds.add(record.sourceId);
    if (Object.hasOwn(record, "environment")) {
      if (
        typeof record.environment !== "string" ||
        record.environment.length > DIRECT_CREDENTIAL_ENVIRONMENT_MAX_LENGTH ||
        !DIRECT_CREDENTIAL_ENVIRONMENT_PATTERN.test(record.environment) ||
        seenEnvironments.has(record.environment)
      ) {
        throw new Error("Persisted Agent credential sources are invalid.");
      }
      seenEnvironments.add(record.environment);
      parsed.push({ sourceId: record.sourceId, environment: record.environment });
    } else {
      parsed.push({ sourceId: record.sourceId });
    }
  }
  return Object.freeze(parsed);
}

function agentFromRow(row: PostgresRow, metadata = agentMetadataFromRow(row)): Readonly<Agent> {
  const networkProxy = configurationRead("networkProxy", () => networkProxyFromRow(row));
  const pluginApprovers = configurationRead("pluginApprovers", () =>
    pluginApproversFromJson(row.plugin_approvers),
  );
  let harnessAuth: Agent["harnessAuth"];
  try {
    harnessAuth = normalizeHarnessAuthBinding(row.harness_auth);
  } catch {
    throw new SavedConfigurationReadError(
      "harnessAuth",
      "Persisted Agent harness authentication is invalid.",
    );
  }
  const plugins = configurationRead("plugins", () => pluginStateFromJson(row.plugins));
  const credentialSources = configurationRead("credentialSources", () =>
    agentCredentialSourcesFromJson(row.credential_sources),
  );
  let repositoryAccess: Agent["repositoryAccess"];
  try {
    repositoryAccess = normalizedRepositoryAccess(
      row.repository_access == null ? undefined : jsonObject(row.repository_access),
    );
  } catch {
    throw new SavedConfigurationReadError(
      "repositoryAccess",
      "Persisted Agent repository access is invalid.",
    );
  }
  return immutableCopy({
    ...metadata,
    ...(row.plugin_driver == null
      ? {}
      : { pluginDriver: row.plugin_driver as PluginDriverIdentity }),
    ...(plugins === undefined ? {} : { plugins }),
    ...(pluginApprovers === undefined ? {} : { pluginApprovers }),
    ...(repositoryAccess === undefined ? {} : { repositoryAccess }),
    ...(networkProxy === undefined ? {} : { networkProxy }),
    harnessAuth,
    ...(credentialSources === undefined ? {} : { credentialSources }),
  });
}

function agentForBrowsingFromRow(row: PostgresRow): Readonly<AgentRead> {
  const metadata = agentMetadataFromRow(row);
  return browseSavedConfiguration(metadata, () => agentFromRow(row, metadata));
}

function setupFromRow(row: PostgresRow): Readonly<WorkspaceSetup> {
  return immutableCopy({
    id: row.id as string,
    namespaceId: row.namespace_id as string,
    agentId: row.agent_id as string,
    ...(row.defaults_id === null ? {} : { defaultsId: row.defaults_id as string }),
    ...(row.files === null ? {} : { files: row.files as NonNullable<WorkspaceSetup["files"]> }),
    completed: row.completed as boolean,
  });
}

export interface PostgresAgentRepositoriesDeps {
  readonly requireInitialized: () => Promise<unknown>;
  readonly lockNamespace: NamespaceRepository["lockNamespace"];
  readonly findConfiguration: ConfigurationRepository["findConfiguration"];
  readonly serviceAccounts: PlatformReadView["serviceAccounts"];
  readonly credentialSources: PlatformReadView["credentialSources"];
}

export interface PostgresAgentRepositories {
  readonly agents: AgentRepository;
  readonly sandboxPolicies: SandboxPolicyRepository;
  readonly workspaceSetups: WorkspaceSetupRepository;
  readonly workspaceLiveWrites: WorkspaceLiveWriteRepository;
}

export function postgresAgentRepositories(
  client: PostgresQueryClient,
  deps: PostgresAgentRepositoriesDeps,
): PostgresAgentRepositories {
  const {
    requireInitialized,
    lockNamespace,
    findConfiguration,
    serviceAccounts,
    credentialSources,
  } = deps;

  const findAgentRow = async (
    namespaceId: string,
    agentId: string,
    lock = false,
  ): Promise<PostgresRow | undefined> => {
    const found = decodeQueryRows(
      await client.query(
        `SELECT a.id, a.namespace_id, a.name, a.configuration_id, a.model_provider_id, a.execution_mode,
                    a.backend_id, a.plugins, a.plugin_driver, a.plugin_approvers, a.repository_access, a.service_principal_id, a.harness_auth, a.credential_sources,
                    a.active_revision_id, a.desired_runtime_state, a.status, a.created_at, a.sandbox_policy_editing, a.platform_drivers, a.gateway_managed_mode, a.network_proxy_url, a.network_proxy_credential_source_id
             FROM occ.agents AS a
             JOIN occ.namespaces AS n ON n.id = a.namespace_id AND n.deleted_at IS NULL
             WHERE a.namespace_id = $1 AND a.id = $2${lock ? " FOR UPDATE OF a" : ""}`,
        [namespaceId, agentId],
      ),
    )[0];
    return found;
  };

  const workspaceSetups: WorkspaceSetupRepository = {
    find: async (namespaceId, agentId) => {
      const row = decodeQueryRows(
        await client.query(
          "SELECT id, namespace_id, agent_id, defaults_id, files, completed FROM occ.workspace_setups WHERE namespace_id = $1 AND agent_id = $2",
          [namespaceId, agentId],
        ),
      )[0];
      return row === undefined ? undefined : setupFromRow(row);
    },
    create: async (setup) => {
      const row = decodeQueryRows(
        await client.query(
          `INSERT INTO occ.workspace_setups (id, namespace_id, agent_id, defaults_id, files, completed)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6) RETURNING *`,
          [
            setup.id,
            setup.namespaceId,
            setup.agentId,
            setup.defaultsId ?? null,
            setup.files === undefined ? null : JSON.stringify(setup.files),
            setup.completed,
          ],
        ),
      )[0];
      return setupFromRow(row!);
    },
    complete: async (namespaceId, agentId, id) => {
      const row = decodeQueryRows(
        await client.query(
          `UPDATE occ.workspace_setups SET files = NULL, completed = true
           WHERE namespace_id = $1 AND agent_id = $2 AND id = $3 RETURNING *`,
          [namespaceId, agentId, id],
        ),
      )[0];
      return row === undefined ? undefined : setupFromRow(row);
    },
    delete: async (namespaceId, agentId) =>
      decodeQueryRows(
        await client.query(
          "DELETE FROM occ.workspace_setups WHERE namespace_id = $1 AND agent_id = $2 RETURNING id",
          [namespaceId, agentId],
        ),
      ).length > 0,
  };

  const liveWritesFromRow = (row: PostgresRow): Readonly<WorkspaceLiveWrites> =>
    immutableCopy({
      id: row.id as string,
      namespaceId: row.namespace_id as string,
      agentId: row.agent_id as string,
      names: row.names as readonly InitialWorkspaceFileName[],
      ...(row.verified_revision_id === null
        ? {}
        : { verifiedRevisionId: row.verified_revision_id as string }),
    });

  const workspaceLiveWrites: WorkspaceLiveWriteRepository = {
    find: async (namespaceId, agentId) => {
      const row = decodeQueryRows(
        await client.query(
          "SELECT id, namespace_id, agent_id, names, verified_revision_id FROM occ.workspace_live_writes WHERE namespace_id = $1 AND agent_id = $2",
          [namespaceId, agentId],
        ),
      )[0];
      return row === undefined ? undefined : liveWritesFromRow(row);
    },
    record: async (namespaceId, agentId, name: InitialWorkspaceFileName) => {
      const row = decodeQueryRows(
        await client.query(
          `INSERT INTO occ.workspace_live_writes (id, namespace_id, agent_id, names)
           VALUES ($1, $2, $3, jsonb_build_array($4::text))
           ON CONFLICT (namespace_id, agent_id) DO UPDATE SET names = (
             SELECT jsonb_agg(DISTINCT value ORDER BY value)
             FROM jsonb_array_elements(occ.workspace_live_writes.names || jsonb_build_array($4::text)) AS value
           )
           RETURNING id, namespace_id, agent_id, names`,
          [randomUUID(), namespaceId, agentId, name],
        ),
      )[0];
      return liveWritesFromRow(row!);
    },
    markVerified: async (namespaceId, agentId, revisionId) => {
      const row = decodeQueryRows(
        await client.query(
          `UPDATE occ.workspace_live_writes SET verified_revision_id = $3
           WHERE namespace_id = $1 AND agent_id = $2
           RETURNING id, namespace_id, agent_id, names, verified_revision_id`,
          [namespaceId, agentId, revisionId],
        ),
      )[0];
      return row === undefined ? undefined : liveWritesFromRow(row);
    },
    delete: async (namespaceId, agentId) =>
      decodeQueryRows(
        await client.query(
          "DELETE FROM occ.workspace_live_writes WHERE namespace_id = $1 AND agent_id = $2 RETURNING id",
          [namespaceId, agentId],
        ),
      ).length > 0,
  };

  const listAgentRows = async (namespaceId: string): Promise<PostgresRow[]> => {
    const found = decodeQueryRows(
      await client.query(
        `SELECT a.id, a.namespace_id, a.name, a.configuration_id, a.model_provider_id, a.execution_mode,
                      a.backend_id, a.plugins, a.plugin_driver, a.plugin_approvers, a.repository_access, a.service_principal_id, a.harness_auth, a.credential_sources,
                      a.active_revision_id, a.desired_runtime_state, a.status, a.created_at, a.sandbox_policy_editing, a.platform_drivers, a.gateway_managed_mode, a.network_proxy_url, a.network_proxy_credential_source_id
               FROM occ.agents AS a
               JOIN occ.namespaces AS n ON n.id = a.namespace_id AND n.deleted_at IS NULL
               WHERE a.namespace_id = $1 ORDER BY a.created_at, a.id`,
        [namespaceId],
      ),
    );
    return found;
  };

  const sandboxPolicies: SandboxPolicyRepository = {
    find: async (namespaceId, agentId) => {
      const row = decodeQueryRows(
        await client.query(
          "SELECT document FROM occ.sandbox_policies WHERE namespace_id = $1 AND agent_id = $2",
          [namespaceId, agentId],
        ),
      )[0];
      return row === undefined
        ? undefined
        : immutableCopy(row.document as unknown as SandboxPolicy);
    },
    save: async (policy, expectedVersion) => {
      const result = await client.query(
        `UPDATE occ.sandbox_policies SET version = $4, document = $5::jsonb
         WHERE namespace_id = $1 AND agent_id = $2 AND id = $3 AND version = $6
         RETURNING document`,
        [
          policy.namespaceId,
          policy.agentId,
          policy.id,
          policy.version,
          JSON.stringify(policy),
          expectedVersion,
        ],
      );
      const row = decodeQueryRows(result)[0];
      return row === undefined
        ? undefined
        : immutableCopy(row.document as unknown as SandboxPolicy);
    },
  };

  const agents: AgentRepository = {
    findPredecessorReplacement: async (namespaceId, agentId) => {
      const row = decodeQueryRows(
        await client.query(
          `SELECT a.predecessor_replacement FROM occ.agents a
           JOIN occ.namespaces n ON n.id = a.namespace_id AND n.deleted_at IS NULL
           WHERE a.namespace_id = $1 AND a.id = $2`,
          [namespaceId, agentId],
        ),
      )[0];
      return predecessorReplacementFromJson(row?.predecessor_replacement);
    },
    recordPredecessorReplacement: async (namespaceId, agentId, input) => {
      const row = decodeQueryRows(
        await client.query(
          `UPDATE occ.agents a SET predecessor_replacement =
             CASE WHEN a.predecessor_replacement->>'predecessorRevisionId' = $3
               THEN a.predecessor_replacement || jsonb_build_object('candidateRevisionId', $4::text) ||
                 CASE WHEN $5 = 'stopping' AND a.predecessor_replacement->>'phase' = 'pre-stop'
                   THEN jsonb_build_object('phase', 'stopping', 'stoppingAt', clock_timestamp()) ELSE '{}'::jsonb END
               ELSE jsonb_build_object('predecessorRevisionId', $3::text, 'candidateRevisionId', $4::text,
                 'phase', $5::text, 'startedAt', clock_timestamp()) ||
                 CASE WHEN $5 = 'stopping' THEN jsonb_build_object('stoppingAt', clock_timestamp()) ELSE '{}'::jsonb END
             END
           FROM occ.namespaces n, occ.agent_revisions p, occ.agent_revisions c
           WHERE a.namespace_id = $1 AND a.id = $2 AND a.active_revision_id = $3
             AND n.id = a.namespace_id AND n.deleted_at IS NULL
             AND p.namespace_id = a.namespace_id AND p.agent_id = a.id AND p.id = $3
             AND c.namespace_id = a.namespace_id AND c.agent_id = a.id AND c.id = $4
             AND c.revision_number > p.revision_number
           RETURNING a.predecessor_replacement`,
          [
            namespaceId,
            agentId,
            input.predecessorRevisionId,
            input.candidateRevisionId,
            input.phase,
          ],
        ),
      )[0];
      return predecessorReplacementFromJson(row?.predecessor_replacement);
    },
    setSandboxPolicyEditing: async (namespaceId, agentId, enabled) => {
      await client.query(
        "UPDATE occ.agents SET sandbox_policy_editing = $3 WHERE namespace_id = $1 AND id = $2",
        [namespaceId, agentId, enabled],
      );
      const row = await findAgentRow(namespaceId, agentId);
      return row === undefined ? undefined : agentFromRow(row);
    },
    findAgent: async (namespaceId, agentId) => {
      const row = await findAgentRow(namespaceId, agentId);
      return row === undefined ? undefined : agentFromRow(row);
    },
    hasDeletedAgent: async (namespaceId, agentId) =>
      (
        await client.query(
          "SELECT 1 FROM occ.deleted_agents WHERE namespace_id=$1 AND agent_id=$2",
          [namespaceId, agentId],
        )
      ).rowCount === 1,
    platformState: async (ns, id) => {
      const row = decodeQueryRows(
        await client.query(
          "SELECT platform_state FROM occ.agents WHERE namespace_id=$1 AND id=$2",
          [ns, id],
        ),
      )[0];
      if (!row) {
        throw new ScopeViolationError("Agent unavailable.");
      }
      return immutableCopy(
        row.platform_state as import("../ports/agent-reads.ts").PlatformAgentState,
      );
    },
    savePlatformState: async (ns, id, saved) => {
      const rows = decodeQueryRows(
        await client.query(
          "UPDATE occ.agents SET platform_state=$3::jsonb WHERE namespace_id=$1 AND id=$2 RETURNING id",
          [ns, id, JSON.stringify(saved)],
        ),
      );
      if (!rows.length) {
        throw new ScopeViolationError("Agent unavailable.");
      }
    },
    findAgentForBrowsing: async (namespaceId, agentId) => {
      const row = await findAgentRow(namespaceId, agentId);
      return row === undefined ? undefined : agentForBrowsingFromRow(row);
    },
    listAgents: async (namespaceId) =>
      Object.freeze((await listAgentRows(namespaceId)).map((row) => agentFromRow(row))),
    // One probe of the (namespace_id, name) unique index.
    hasAgentNamed: async (namespaceId, name) =>
      (
        await client.query(
          `SELECT 1
             FROM occ.agents AS a
             JOIN occ.namespaces AS n ON n.id = a.namespace_id AND n.deleted_at IS NULL
             WHERE a.namespace_id = $1 AND a.name = $2`,
          [namespaceId, name],
        )
      ).rows.length > 0,
    listAgentsForBrowsing: async (namespaceId) =>
      Object.freeze((await listAgentRows(namespaceId)).map(agentForBrowsingFromRow)),
    listAgentReferences: async () =>
      Object.freeze(
        decodeQueryRows(
          await client.query(
            `SELECT a.id, a.namespace_id
                 FROM occ.agents AS a
                 JOIN occ.namespaces AS n ON n.id = a.namespace_id AND n.deleted_at IS NULL`,
          ),
        ).map((row) =>
          Object.freeze({ id: text(row, "id"), namespaceId: text(row, "namespace_id") }),
        ),
      ),
    lockAgent: async (namespaceId, agentId) => {
      const row = await findAgentRow(namespaceId, agentId, true);
      return row === undefined ? undefined : agentFromRow(row);
    },
    createAgent: async (agent) => {
      await requireInitialized();
      const namespace = await lockNamespace(agent.namespaceId);
      if (
        namespace === undefined ||
        (namespace.status !== "provisioning" && namespace.status !== "ready")
      ) {
        throw new ScopeViolationError("The Agent belongs to an unavailable Namespace.");
      }
      const configuration = await findConfiguration(agent.namespaceId, agent.configurationId);
      if (configuration === undefined) {
        throw new ScopeViolationError("The Agent references an unavailable Configuration.");
      }
      await validateSecretBindingsAvailable(
        client,
        agent.namespaceId,
        configuration.secretBindings,
      );
      await assertHarnessAuthAvailable(
        { serviceAccounts, credentialSources },
        agent.namespaceId,
        agent.harnessAuth,
      );
      const plugins = normalizedPlugins(agent.plugins);
      const pluginApprovers = normalizedPluginApprovers(agent.pluginApprovers);
      const repositoryAccess = normalizedRepositoryAccess(agent.repositoryAccess);
      const {
        repositoryAccess: _providedRepositoryAccess,
        plugins: _providedPlugins,
        pluginApprovers: _providedPluginApprovers,
        credentialSources: providedCredentialSources,
        ...withoutPlugins
      } = agent;
      const agentCredentialSources =
        providedCredentialSources?.length === 0 ? undefined : providedCredentialSources;
      const saved = immutableCopy({
        ...withoutPlugins,
        gatewayManagedMode: agent.gatewayManagedMode ?? true,
        ...(agentCredentialSources === undefined
          ? {}
          : { credentialSources: agentCredentialSources }),
        ...(plugins === undefined ? {} : { plugins }),
        ...(pluginApprovers === undefined ? {} : { pluginApprovers }),
        ...(repositoryAccess === undefined ? {} : { repositoryAccess }),
        sandboxPolicyEditing: false,
        desiredRuntimeState: "stopped" as const,
        status: "active" as const,
      });
      await client.query(
        `INSERT INTO occ.agents
           (id, namespace_id, name, configuration_id, backend_id, execution_mode,
             service_principal_id, harness_auth, active_revision_id, created_at, plugins,
             plugin_approvers, repository_access, credential_sources, gateway_managed_mode, plugin_driver,
             network_proxy_url, network_proxy_credential_source_id, model_provider_id,platform_drivers)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11::jsonb, $12::jsonb,
                    $13::jsonb, $14::jsonb, $15, $16::jsonb, $17, $18, $19,$20)`,
        [
          saved.id,
          saved.namespaceId,
          saved.name,
          saved.configurationId,
          saved.backendId,
          saved.executionMode,
          saved.servicePrincipalId,
          saved.harnessAuth === null ? null : JSON.stringify(saved.harnessAuth),
          saved.activeRevisionId ?? null,
          saved.createdAt,
          plugins === undefined ? null : JSON.stringify(plugins),
          pluginApprovers === undefined ? null : JSON.stringify(pluginApprovers),
          repositoryAccess === undefined ? null : JSON.stringify(repositoryAccess),
          agentCredentialSources === undefined ? null : JSON.stringify(agentCredentialSources),
          saved.gatewayManagedMode,
          saved.pluginDriver === undefined ? null : JSON.stringify(saved.pluginDriver),
          saved.networkProxy?.url ?? null,
          saved.networkProxy?.credentialSourceId ?? null,
          saved.modelProviderId ?? null,
          saved.platformDrivers ?? [],
        ],
      );
      await client.query(
        `INSERT INTO occ.iam_identities (id, namespace_id, agent_id, kind, issuer, subject)
           VALUES ($1, $2, $3, 'service_principal', NULL, NULL)`,
        [saved.servicePrincipalId, saved.namespaceId, saved.id],
      );
      return saved;
    },
    updateConfiguration: async (
      namespaceId,
      agentId,
      configurationId,
      executionMode,
      harnessAuth,
      backendId,
      plugins,
      pluginApprovers,
      repositoryAccess,
      nextCredentialSources,
      gatewayManagedMode,
      pluginDriver,
      networkProxy,
      modelProviderId,
      platformDrivers,
    ) => {
      if (harnessAuth !== undefined) {
        await assertHarnessAuthAvailable(
          { serviceAccounts, credentialSources },
          namespaceId,
          harnessAuth,
        );
      }
      const configuration = await findConfiguration(namespaceId, configurationId);
      if (configuration === undefined) {
        throw new ScopeViolationError("The Agent references an unavailable Configuration.");
      }
      await validateSecretBindingsAvailable(client, namespaceId, configuration.secretBindings);
      const nextPlugins = plugins === undefined ? undefined : normalizedPlugins(plugins);
      const nextPluginApprovers =
        pluginApprovers == null ? undefined : normalizedPluginApprovers(pluginApprovers);
      const updated = decodeQueryRows(
        await client.query(
          `UPDATE occ.agents AS a
               SET configuration_id = $3, execution_mode = COALESCE($4::text, a.execution_mode),
                   harness_auth = CASE WHEN $5::boolean THEN $6::jsonb ELSE a.harness_auth END,
                   backend_id = CASE WHEN $7::boolean THEN $8::text ELSE a.backend_id END,
                   plugins = CASE WHEN $9::boolean THEN $10::jsonb ELSE a.plugins END,
                   plugin_approvers = CASE WHEN $11::boolean THEN $12::jsonb ELSE a.plugin_approvers END,
                   repository_access = CASE WHEN $13::boolean THEN $14::jsonb ELSE a.repository_access END,
                   credential_sources = CASE WHEN $15::boolean THEN $16::jsonb ELSE a.credential_sources END,
                   gateway_managed_mode = COALESCE($17::boolean, a.gateway_managed_mode),
                   plugin_driver = CASE WHEN $18::boolean THEN $19::jsonb ELSE a.plugin_driver END,
                   platform_drivers = COALESCE($25::text[], a.platform_drivers),
                   network_proxy_url = CASE WHEN $20::boolean THEN $21::text ELSE a.network_proxy_url END,
                   network_proxy_credential_source_id = CASE WHEN $20::boolean THEN $22::text ELSE a.network_proxy_credential_source_id END,
                   model_provider_id = CASE WHEN $23::boolean THEN $24::text ELSE a.model_provider_id END
               FROM occ.namespaces AS n
               WHERE a.namespace_id = $1 AND a.id = $2
                 AND n.id = a.namespace_id AND n.deleted_at IS NULL
                 RETURNING a.id, a.namespace_id, a.name, a.configuration_id, a.model_provider_id, a.execution_mode,
                          a.backend_id, a.plugins, a.plugin_driver, a.plugin_approvers, a.repository_access, a.service_principal_id, a.harness_auth, a.credential_sources,
                          a.active_revision_id, a.desired_runtime_state, a.status, a.created_at, a.sandbox_policy_editing, a.platform_drivers, a.gateway_managed_mode, a.network_proxy_url, a.network_proxy_credential_source_id`,
          [
            namespaceId,
            agentId,
            configurationId,
            executionMode ?? null,
            harnessAuth !== undefined,
            harnessAuth == null ? null : JSON.stringify(harnessAuth),
            backendId !== undefined,
            backendId ?? null,
            plugins !== undefined,
            nextPlugins === undefined ? null : JSON.stringify(nextPlugins),
            pluginApprovers !== undefined,
            nextPluginApprovers === undefined ? null : JSON.stringify(nextPluginApprovers),
            repositoryAccess !== undefined,
            repositoryAccess == null
              ? null
              : JSON.stringify(normalizedRepositoryAccess(repositoryAccess)),
            nextCredentialSources !== undefined,
            nextCredentialSources === undefined || nextCredentialSources.length === 0
              ? null
              : JSON.stringify(nextCredentialSources),
            gatewayManagedMode ?? null,
            pluginDriver !== undefined,
            pluginDriver == null ? null : JSON.stringify(pluginDriver),
            networkProxy !== undefined,
            networkProxy?.url ?? null,
            networkProxy?.credentialSourceId ?? null,
            modelProviderId !== undefined,
            modelProviderId ?? null,
            platformDrivers ?? null,
          ],
        ),
      )[0];
      return updated === undefined ? undefined : agentFromRow(updated);
    },
    compareAndSetActiveRevision: async (
      namespaceId,
      agentId,
      expectedRevisionId,
      candidateRevisionId,
    ) => {
      const updated = decodeQueryRows(
        await client.query(
          `UPDATE occ.agents AS a SET active_revision_id = $4
               FROM occ.namespaces AS n
               WHERE a.namespace_id = $1 AND a.id = $2
                AND a.active_revision_id IS NOT DISTINCT FROM $3::text
                  AND n.id = a.namespace_id AND n.deleted_at IS NULL
                  RETURNING a.id, a.namespace_id, a.name, a.configuration_id, a.model_provider_id, a.execution_mode,
                          a.backend_id, a.plugins, a.plugin_driver, a.plugin_approvers, a.repository_access, a.service_principal_id, a.harness_auth, a.credential_sources,
                          a.active_revision_id, a.desired_runtime_state, a.status, a.created_at, a.sandbox_policy_editing, a.platform_drivers, a.gateway_managed_mode, a.network_proxy_url, a.network_proxy_credential_source_id`,
          [namespaceId, agentId, expectedRevisionId ?? null, candidateRevisionId],
        ),
      )[0];
      return updated === undefined ? undefined : agentFromRow(updated);
    },
    compareAndClearActiveRevision: async (namespaceId, agentId, expectedRevisionId) => {
      const updated = decodeQueryRows(
        await client.query(
          `UPDATE occ.agents AS a SET active_revision_id = NULL
               FROM occ.namespaces AS n
               WHERE a.namespace_id = $1 AND a.id = $2 AND a.active_revision_id = $3
                 AND n.id = a.namespace_id AND n.deleted_at IS NULL
                RETURNING a.id, a.namespace_id, a.name, a.configuration_id, a.model_provider_id, a.execution_mode,
                         a.backend_id, a.plugins, a.plugin_driver, a.plugin_approvers, a.repository_access, a.service_principal_id, a.harness_auth, a.credential_sources,
                         a.active_revision_id, a.desired_runtime_state, a.status, a.created_at, a.sandbox_policy_editing, a.platform_drivers, a.gateway_managed_mode, a.network_proxy_url, a.network_proxy_credential_source_id`,
          [namespaceId, agentId, expectedRevisionId],
        ),
      )[0];
      return updated === undefined ? undefined : agentFromRow(updated);
    },
    transitionAgentDesiredRuntimeState: async (namespaceId, agentId, expected, next) => {
      const expectedStates = Array.isArray(expected) ? expected : [expected];
      const updated = decodeQueryRows(
        await client.query(
          `UPDATE occ.agents AS a SET desired_runtime_state = $4
               FROM occ.namespaces AS n
               WHERE a.namespace_id = $1 AND a.id = $2
                 AND a.desired_runtime_state = ANY($3::text[])
                 AND n.id = a.namespace_id AND n.deleted_at IS NULL
                RETURNING a.id, a.namespace_id, a.name, a.configuration_id, a.model_provider_id, a.execution_mode,
                         a.backend_id, a.plugins, a.plugin_driver, a.plugin_approvers, a.repository_access, a.service_principal_id, a.harness_auth, a.credential_sources,
                         a.active_revision_id, a.desired_runtime_state, a.status, a.created_at, a.sandbox_policy_editing, a.platform_drivers, a.gateway_managed_mode, a.network_proxy_url, a.network_proxy_credential_source_id`,
          [namespaceId, agentId, expectedStates, next],
        ),
      )[0];
      return updated === undefined ? undefined : agentFromRow(updated);
    },
    transitionAgentStatus: async (namespaceId, agentId, expected, next) => {
      const expectedStatuses = Array.isArray(expected) ? expected : [expected];
      // Only a row currently holding one of the expected statuses matches, as
      // in transitionNamespaceStatus. Callers that treat an already-deleting
      // Agent as success check its status before transitioning.
      const updated = decodeQueryRows(
        await client.query(
          `UPDATE occ.agents AS a SET status = $4
               FROM occ.namespaces AS n
               WHERE a.namespace_id = $1 AND a.id = $2
                 AND a.status = ANY($3::text[])
                 AND n.id = a.namespace_id AND n.deleted_at IS NULL
               RETURNING a.id, a.namespace_id, a.name, a.configuration_id, a.model_provider_id, a.execution_mode,
                         a.backend_id, a.plugins, a.plugin_driver, a.plugin_approvers, a.repository_access, a.service_principal_id, a.harness_auth, a.credential_sources,
                         a.active_revision_id, a.desired_runtime_state, a.status, a.created_at, a.sandbox_policy_editing, a.platform_drivers, a.gateway_managed_mode, a.network_proxy_url, a.network_proxy_credential_source_id`,
          [namespaceId, agentId, expectedStatuses, next],
        ),
      )[0];
      return updated === undefined ? undefined : agentFromRow(updated);
    },
  };

  return {
    agents,
    sandboxPolicies,
    workspaceSetups,
    workspaceLiveWrites,
  };
}
