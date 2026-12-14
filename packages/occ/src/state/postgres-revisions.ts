import { isDeepStrictEqual } from "node:util";
import type {
  AgentRevision,
  AgentRevisionMetadata,
  AgentRevisionRead,
  AgentRevisionSummary,
  CredentialSource,
  CredentialSourceReference,
  RepositoryNetworkPolicy,
} from "@openclaw-enterprise/contracts";
import {
  assertExecutionAdmission,
  repositoryGitDeliveryProfile,
  isCanonicalRepositoryNetworkPolicy,
  validPluginApprovers,
  validPluginRevisionState,
} from "@openclaw-enterprise/contracts";
import { asRecord, immutableCopy } from "@openclaw-enterprise/utils";
import {
  DependencyUnavailableError,
  PersistedStateInvalidError,
  ResourceStateConflictError,
  ScopeViolationError,
} from "../errors.ts";
import type { AgentRepository, AgentRevisionRepository } from "../ports/agents.ts";
import type { PlatformReadView } from "../ports/platform-read-view.ts";
import { validRepositoryRevisionState } from "../repository-credential-validation.ts";
import {
  assertRevisionAuthAvailable,
  credentialSourcesMatch,
  harnessAuthMatches,
  validCredentialSourceSnapshots,
  validHarnessAuthSnapshot,
  validStandaloneCredentialDeployment,
} from "./platform-state.ts";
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
  SavedConfigurationReadError,
  secretBindingsFromJson,
  secretBindingsFromState,
  validateSecretBindingsAvailable,
} from "./postgres-saved-configuration.ts";
import type { PostgresQueryClient } from "./postgres-work-queue.ts";

const TOKEN_SERVICE_INSTANCE_IDENTIFIER =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// The Worker completes activation only after retiring all earlier revisions.
// A superseded deployment or a Stop that skipped another Compute owner proves less.
export const retiringSuccessors = `SELECT 1 FROM occ.agent_revisions AS retired_by
  JOIN occ.controller_work AS completed ON completed.namespace_id = retired_by.namespace_id
    AND completed.agent_id = retired_by.agent_id AND completed.revision_id = retired_by.id
    AND completed.idempotency_key = 'agent_revision:' || retired_by.id || ':reconcile'
    AND completed.state = 'succeeded'
    AND completed.reason_code IN ('REVISION_ACTIVATED', 'REVISION_ALREADY_ACTIVE')
  WHERE retired_by.namespace_id = predecessor.namespace_id
    AND retired_by.agent_id = predecessor.agent_id
    AND retired_by.revision_number > predecessor.revision_number`;

function proxySourceBinding({ kind, namespaceId, id }: CredentialSourceReference): string {
  return JSON.stringify({ bindings: [{ sourceRef: { kind, namespaceId, id } }] });
}

function revisionMetadataFromRow(row: PostgresRow): Readonly<AgentRevisionMetadata> {
  const rawNumber = row.revision_number;
  const revision = typeof rawNumber === "string" ? Number(rawNumber) : rawNumber;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision <= 0) {
    throw new PersistedStateInvalidError("Persisted AgentRevision numbering is invalid.");
  }
  return Object.freeze({
    id: text(row, "id"),
    namespaceId: text(row, "namespace_id"),
    agentId: text(row, "agent_id"),
    revision,
    development: boolean(row, "development"),
    backendId: row.backend_id === null ? null : text(row, "backend_id"),
    createdAt: timestamp(row, "admitted_at"),
  } satisfies Record<string, string | number | boolean | null | undefined>);
}

function revisionSummaryFromRow(row: PostgresRow): Readonly<AgentRevisionSummary> {
  const metadata = revisionMetadataFromRow(row);
  const rawGeneration = row.configuration_generation;
  const configurationGeneration =
    typeof rawGeneration === "string" ? Number(rawGeneration) : rawGeneration;
  const harness = asRecord(row.harness);
  if (
    typeof configurationGeneration !== "number" ||
    !Number.isSafeInteger(configurationGeneration) ||
    configurationGeneration <= 0 ||
    harness === undefined ||
    typeof harness.id !== "string" ||
    typeof harness.version !== "string" ||
    (harness.mode !== "embedded" && harness.mode !== "dedicated")
  ) {
    throw new PersistedStateInvalidError("Persisted AgentRevision summary is invalid.");
  }
  const networkProxy = networkProxyFromRow(row);
  return immutableCopy({
    ...metadata,
    configurationId: text(row, "configuration_id"),
    configurationGeneration,
    ...(networkProxy === undefined ? {} : { networkProxy }),
    harness: {
      id: harness.id,
      version: harness.version,
      mode: harness.mode,
      ...(harness.overrides === undefined ? {} : { overrides: jsonObject(harness.overrides) }),
      ...(harness.configuration === undefined
        ? {}
        : { configuration: jsonObject(harness.configuration) }),
    },
  });
}

type StoredExecutionAdmission = AgentRevision["executionAdmission"] & {
  readonly repositoryNetworkPolicyVersion?: unknown;
};

// Migration 0117 retained immutable snapshots. Validate their original plan here,
// without making any of these versions available to current deployment callers.
function assertHistoricalAdmission(
  admission: Extract<AgentRevision["executionAdmission"], { mode: "protected" }>,
  revision: Pick<
    AgentRevision,
    "egressPlan" | "credentialDeployment" | "harnessAuth" | "credentialSources"
  >,
): void {
  const plan = revision.egressPlan;
  if (
    ![3, 4, 5, 6, 7, 9].includes(admission.version) ||
    Object.keys(admission).some((key) => key !== "version" && key !== "mode") ||
    !plan ||
    !Array.isArray(plan.routes) ||
    revision.credentialDeployment !== undefined ||
    (revision.harnessAuth?.method === "credential_source" &&
      revision.harnessAuth.tokenServiceInstanceId !== undefined) ||
    revision.credentialSources?.some((source) => source.tokenServiceInstanceId !== undefined)
  ) {
    throw new Error("Invalid historical execution admission.");
  }
  const repositoryAdmission = admission.version !== 3;

  if (
    (plan.policyReductionVersion !== undefined &&
      !(
        (plan.policyReductionVersion === 1 && admission.version === 3) ||
        (plan.policyReductionVersion === 2 && admission.version === 7)
      )) ||
    (new Set(plan.routes.map((route) => route.binding.source.source.id)).size > 1 &&
      plan.policyReductionVersion === undefined)
  ) {
    throw new Error("Protected execution requires its admitted policy reduction capability.");
  }
  if (admission.version === 7 && plan.policyReductionVersion !== 2) {
    throw new Error("Reducible repository Git requires reduction version 2.");
  }
  const repository = plan.repositoryGit;
  const profile = repositoryGitDeliveryProfile(repository);
  const authorization = {
    3: undefined,
    4: undefined,
    5: "online-request",
    6: "request-hook-observed",
    7: undefined,
    9: "network-policy",
  } as const;
  if (
    (repositoryAdmission ? profile === undefined : repository !== undefined) ||
    authorization[admission.version] !== plan.repositoryGitAuthorization ||
    (admission.version === 6 && profile !== "github_installation") ||
    (admission.version === 9 &&
      (profile !== "github_repository" ||
        repository?.standingApprovalId !== undefined ||
        !Number.isSafeInteger(repository?.deadlineWallMs) ||
        repository!.deadlineWallMs <= 0))
  ) {
    throw new Error("Repository Credential Proxy requires its own protected execution admission.");
  }
  const source = plan.harnessCredentialSource;
  if (
    source !== undefined &&
    (!repositoryAdmission ||
      source.method !== "credential_source" ||
      !source.sourceId ||
      !source.credentialGatewayId ||
      !source.sourceType ||
      (admission.version !== 7 && plan.routes.length !== 0))
  ) {
    throw new Error(
      "Invalid independent Harness credential source in repository execution admission.",
    );
  }
  const owner = plan.driver;
  if (
    !owner ||
    typeof owner.id !== "string" ||
    !owner.id.trim() ||
    typeof owner.implementation !== "string" ||
    !owner.implementation.trim() ||
    !/^[0-9a-f]{64}$/u.test(owner.configurationId) ||
    Object.keys(owner).length !== 3
  ) {
    throw new Error("Invalid protected Driver registration in execution admission.");
  }
}

function executionAdmissionFromRow(
  stored: StoredExecutionAdmission,
  policy: RepositoryNetworkPolicy | undefined,
  revision: Pick<
    AgentRevision,
    "egressPlan" | "credentialDeployment" | "harness" | "harnessAuth" | "credentialSources"
  >,
): AgentRevision["executionAdmission"] {
  try {
    const { repositoryNetworkPolicyVersion, ...admission } = stored;
    const hasReaderVersion = Object.hasOwn(stored, "repositoryNetworkPolicyVersion");
    // Bind the storage-only marker to the policy before exposing a scoped revision to Worker.
    if (
      hasReaderVersion !== (policy !== undefined) ||
      (hasReaderVersion &&
        (policy?.version !== 1 ||
          repositoryNetworkPolicyVersion !== policy.version ||
          !isCanonicalRepositoryNetworkPolicy(policy)))
    ) {
      throw new Error("Invalid persisted repository network policy reader version.");
    }
    const executionAdmission = hasReaderVersion ? admission : stored;
    if (executionAdmission.mode === "protected") {
      assertHistoricalAdmission(executionAdmission, revision);
    } else {
      assertExecutionAdmission({ executionAdmission, ...revision });
    }
    return executionAdmission;
  } catch {
    throw new SavedConfigurationReadError(
      "configuration",
      "Persisted AgentRevision execution admission is missing, unsupported or inconsistent.",
    );
  }
}

function revisionFromRow(
  row: PostgresRow,
  metadata = revisionMetadataFromRow(row),
): Readonly<AgentRevision> {
  const admitted = configurationRead("configuration", () => jsonObject(row.admitted_spec)) as {
    configuration_id: AgentRevision["configurationId"];
    configuration_kind: AgentRevision["configurationKind"];
    configuration_generation: AgentRevision["configurationGeneration"];
    draft_spec: AgentRevision["configuration"];
    harness: AgentRevision["harness"];
    compute: AgentRevision["compute"];
    sandbox_driver_id?: AgentRevision["sandboxDriverId"];
    sandbox_policy?: AgentRevision["sandboxPolicy"];
    harness_auth: AgentRevision["harnessAuth"] & { readonly protectedExecutionVersion?: number };
    credential_sources?: AgentRevision["credentialSources"];
    credential_deployment?: AgentRevision["credentialDeployment"];
    egress_plan?: AgentRevision["egressPlan"];
    execution_admission: StoredExecutionAdmission;
    secret_bindings?: AgentRevision["secretBindings"];
    gateway_token_service_instance_id?: AgentRevision["gatewayTokenServiceInstanceId"];
    plugins?: AgentRevision["plugins"];
    plugin_approvers?: AgentRevision["pluginApprovers"];
    repository_credentials?: AgentRevision["repositoryCredentials"];
  };
  // The protected marker fences old readers; standalone is fenced by its distinct
  // execution admission and TokenService snapshot shape instead.
  const { protectedExecutionVersion, ...harnessAuth } = admitted.harness_auth ?? {};
  const executionAdmission = executionAdmissionFromRow(
    admitted.execution_admission,
    admitted.sandbox_policy?.repositoryNetworkPolicy,
    {
      harness: admitted.harness,
      harnessAuth,
      ...(admitted.egress_plan === undefined ? {} : { egressPlan: admitted.egress_plan }),
      ...(admitted.credential_deployment === undefined
        ? {}
        : { credentialDeployment: admitted.credential_deployment }),
      ...(admitted.credential_sources === undefined
        ? {}
        : { credentialSources: admitted.credential_sources }),
    },
  );
  // Older readers require an exact Harness-auth shape, rejecting the protected
  // reader version before handing a revision to Compute. It grants no authority.
  const protectedAdmission = executionAdmission.mode === "protected";
  if (
    Object.hasOwn(admitted, "service_account") ||
    protectedExecutionVersion !== (protectedAdmission ? executionAdmission.version : undefined) ||
    !validHarnessAuthSnapshot(harnessAuth, text(row, "namespace_id"))
  ) {
    throw new SavedConfigurationReadError(
      "harnessAuth",
      "Persisted AgentRevision harness authentication is invalid or legacy.",
    );
  }
  if (!validCredentialSourceSnapshots(admitted.credential_sources)) {
    throw new SavedConfigurationReadError(
      "credentialSources",
      "Persisted AgentRevision credential sources are invalid.",
    );
  }
  if (
    !validStandaloneCredentialDeployment({
      namespaceId: metadata.namespaceId,
      executionAdmission,
      harnessAuth,
      harness: admitted.harness,
      ...(admitted.sandbox_driver_id === undefined
        ? {}
        : { sandboxDriverId: admitted.sandbox_driver_id }),
      ...(admitted.sandbox_policy === undefined ? {} : { sandboxPolicy: admitted.sandbox_policy }),
      ...(admitted.repository_credentials === undefined
        ? {}
        : { repositoryCredentials: admitted.repository_credentials }),
      ...(admitted.egress_plan === undefined ? {} : { egressPlan: admitted.egress_plan }),
      ...(admitted.plugins === undefined ? {} : { plugins: admitted.plugins }),
      ...(admitted.credential_deployment === undefined
        ? {}
        : { credentialDeployment: admitted.credential_deployment }),
      ...(admitted.credential_sources === undefined
        ? {}
        : { credentialSources: admitted.credential_sources }),
    })
  ) {
    throw new SavedConfigurationReadError(
      "configuration",
      "Persisted AgentRevision standalone credential binding is inconsistent.",
    );
  }
  const secretBindings =
    admitted.secret_bindings === undefined
      ? undefined
      : configurationRead("secretBindings", () =>
          secretBindingsFromJson(admitted.secret_bindings, metadata.namespaceId),
        );
  const hasGatewaySource = Object.keys(secretBindings ?? {}).length > 0;
  if (
    hasGatewaySource !== (admitted.gateway_token_service_instance_id !== undefined) ||
    (admitted.gateway_token_service_instance_id !== undefined &&
      !TOKEN_SERVICE_INSTANCE_IDENTIFIER.test(admitted.gateway_token_service_instance_id))
  ) {
    throw new SavedConfigurationReadError(
      "secretBindings",
      "Persisted AgentRevision Gateway credential owner is inconsistent.",
    );
  }
  if (!validPluginRevisionState(admitted.plugins)) {
    throw new SavedConfigurationReadError(
      "plugins",
      "Persisted AgentRevision plugin state is invalid.",
    );
  }
  if (!validPluginApprovers(admitted.plugin_approvers)) {
    throw new SavedConfigurationReadError(
      "pluginApprovers",
      "Persisted AgentRevision plugin approvers are invalid.",
    );
  }
  if (
    admitted.repository_credentials !== undefined &&
    (!validRepositoryRevisionState(admitted.repository_credentials) ||
      (executionAdmission.mode === "standalone" && executionAdmission.version === 8) !==
        (admitted.repository_credentials.authorization === "credential_source"))
  ) {
    throw new SavedConfigurationReadError(
      "repositoryCredentials",
      "Persisted AgentRevision repository credentials are invalid.",
    );
  }
  const networkProxy = configurationRead("networkProxy", () => networkProxyFromRow(row));
  const networkProxyAdmission = optionalText(row, "network_proxy_admission");
  const networkProxyTokenServiceInstanceId = optionalText(
    row,
    "network_proxy_token_service_instance_id",
  );
  return immutableCopy({
    ...metadata,
    configurationId: admitted.configuration_id,
    configurationKind: admitted.configuration_kind,
    configurationGeneration: admitted.configuration_generation,
    configuration: admitted.draft_spec,
    gatewayManagedMode: boolean(row, "gateway_managed_mode"),
    ...(networkProxy === undefined ? {} : { networkProxy }),
    ...(networkProxyTokenServiceInstanceId === undefined
      ? {}
      : { networkProxyTokenServiceInstanceId }),
    harness: admitted.harness,
    compute: {
      ...admitted.compute,
      ...(networkProxyAdmission === undefined ? {} : { networkProxyAdmission }),
    },
    ...(admitted.sandbox_policy === undefined ? {} : { sandboxPolicy: admitted.sandbox_policy }),
    ...(admitted.sandbox_driver_id === undefined
      ? {}
      : { sandboxDriverId: admitted.sandbox_driver_id }),
    ...(secretBindings === undefined ? {} : { secretBindings }),
    ...(admitted.gateway_token_service_instance_id === undefined
      ? {}
      : { gatewayTokenServiceInstanceId: admitted.gateway_token_service_instance_id }),
    ...(admitted.plugins === undefined ? {} : { plugins: admitted.plugins }),
    ...(admitted.plugin_approvers === undefined
      ? {}
      : { pluginApprovers: admitted.plugin_approvers }),
    ...(admitted.repository_credentials === undefined
      ? {}
      : { repositoryCredentials: admitted.repository_credentials }),
    harnessAuth,
    executionAdmission,
    ...(admitted.egress_plan === undefined ? {} : { egressPlan: admitted.egress_plan }),
    ...(admitted.credential_deployment === undefined
      ? {}
      : { credentialDeployment: admitted.credential_deployment }),
    ...(admitted.credential_sources === undefined
      ? {}
      : { credentialSources: admitted.credential_sources }),
    servicePrincipalId: text(row, "service_principal_id"),
  });
}

function revisionForBrowsingFromRow(row: PostgresRow): Readonly<AgentRevisionRead> {
  const metadata = revisionMetadataFromRow(row);
  return browseSavedConfiguration(metadata, () => {
    const revision = revisionFromRow(row, metadata);
    if (revision.harness.overrides === undefined || revision.harness.configuration === undefined) {
      throw new SavedConfigurationReadError(
        "configuration",
        "This revision predates recorded Harness settings.",
      );
    }
    return revision;
  });
}

export interface PostgresRevisionsDeps {
  readonly requireInitialized: () => Promise<unknown>;
  readonly findAgent: AgentRepository["findAgent"];
  readonly serviceAccounts: PlatformReadView["serviceAccounts"];
  readonly credentialSources: PlatformReadView["credentialSources"];
}

export function postgresRevisions(
  client: PostgresQueryClient,
  deps: PostgresRevisionsDeps,
): AgentRevisionRepository {
  const { requireInitialized, findAgent, serviceAccounts, credentialSources } = deps;

  const findRevisionRow = async (
    namespaceId: string,
    agentId: string,
    revisionId: string,
  ): Promise<PostgresRow | undefined> => {
    const found = decodeQueryRows(
      await client.query(
        `SELECT r.id, r.namespace_id, r.agent_id, r.revision_number, r.backend_id,
                      r.admitted_spec, r.development, r.gateway_managed_mode, r.network_proxy_url, r.network_proxy_credential_source_id, r.network_proxy_admission,
                      r.network_proxy_token_service_instance_id,
                      r.admitted_at, a.service_principal_id
               FROM occ.agent_revisions AS r
               JOIN occ.agents AS a ON a.namespace_id = r.namespace_id AND a.id = r.agent_id
               JOIN occ.namespaces AS n ON n.id = r.namespace_id AND n.deleted_at IS NULL
               WHERE r.namespace_id = $1 AND r.agent_id = $2 AND r.id = $3`,
        [namespaceId, agentId, revisionId],
      ),
    )[0];
    return found;
  };

  const listRevisionRows = async (namespaceId: string, agentId: string): Promise<PostgresRow[]> => {
    const found = decodeQueryRows(
      await client.query(
        `SELECT r.id, r.namespace_id, r.agent_id, r.revision_number, r.backend_id,
                      r.admitted_spec, r.development, r.gateway_managed_mode, r.network_proxy_url, r.network_proxy_credential_source_id, r.network_proxy_admission,
                      r.network_proxy_token_service_instance_id,
                      r.admitted_at, a.service_principal_id
               FROM occ.agent_revisions AS r
               JOIN occ.agents AS a ON a.namespace_id = r.namespace_id AND a.id = r.agent_id
               JOIN occ.namespaces AS n ON n.id = r.namespace_id AND n.deleted_at IS NULL
               WHERE r.namespace_id = $1 AND r.agent_id = $2 ORDER BY r.revision_number`,
        [namespaceId, agentId],
      ),
    );
    return found;
  };

  return {
    findFirstDeploymentReceipt: async (namespaceId, agentId, digest) => {
      const row = decodeQueryRows(
        await client.query(
          `SELECT r.id, r.namespace_id, r.agent_id, r.admitted_at,
                  r.admitted_spec->>'configuration_id' AS configuration_id,
                  r.admitted_spec->>'configuration_generation' AS configuration_generation
           FROM occ.agent_revisions r
           JOIN occ.namespaces n ON n.id = r.namespace_id AND n.deleted_at IS NULL
           WHERE r.namespace_id = $1 AND r.agent_id = $2 AND r.revision_number = 1
             AND r.first_deployment_digest = $3`,
          [namespaceId, agentId, digest],
        ),
      )[0];
      return row === undefined
        ? undefined
        : Object.freeze({
            revisionId: text(row, "id"),
            namespaceId,
            agentId,
            configurationId: text(row, "configuration_id"),
            configurationGeneration: Number(row.configuration_generation),
            createdAt: timestamp(row, "admitted_at"),
          });
    },
    findRevision: async (namespaceId, agentId, revisionId) => {
      const row = await findRevisionRow(namespaceId, agentId, revisionId);
      return row === undefined ? undefined : revisionFromRow(row);
    },
    findRevisionForBrowsing: async (namespaceId, agentId, revisionId) => {
      const row = await findRevisionRow(namespaceId, agentId, revisionId);
      return row === undefined ? undefined : revisionForBrowsingFromRow(row);
    },
    listRevisions: async (namespaceId, agentId) =>
      Object.freeze(
        (await listRevisionRows(namespaceId, agentId)).map((row) => revisionFromRow(row)),
      ),
    listRevisionsForBrowsing: async (namespaceId, agentId) =>
      Object.freeze((await listRevisionRows(namespaceId, agentId)).map(revisionForBrowsingFromRow)),
    staticReplacementTargets: async (source, includeProxy) => {
      // An interceptor can retain its startup Secret even after an unpublished
      // candidate fails. Compute checks those copies. The Proxy owns its own inventory.
      const found = await client.query(
        `WITH targets AS (
           SELECT r.namespace_id, r.agent_id, r.revision_number, r.id, r.admitted_spec #>> '{compute,id}' AS compute_id,
             (r.admitted_spec->'harness_auth') @> $3::jsonb AS interceptor,
             (r.id IS NOT DISTINCT FROM a.active_revision_id OR EXISTS (
               SELECT 1 FROM occ.controller_work AS w
               WHERE w.idempotency_key = 'agent_revision:' || r.id || ':reconcile'
                 AND (w.state = 'claimed' OR
                   (w.state = 'queued' AND a.desired_runtime_state = 'running' AND r.id = (
                     SELECT id FROM occ.agent_revisions
                     WHERE namespace_id = a.namespace_id AND agent_id = a.id
                     ORDER BY revision_number DESC LIMIT 1
                   )))
             )) AS in_use
           FROM occ.agents AS a
           JOIN occ.agent_revisions AS r ON r.namespace_id = a.namespace_id AND r.agent_id = a.id
           WHERE a.namespace_id = $1 AND (
             (r.admitted_spec->'harness_auth') @> $3::jsonb OR
             ($4 AND (r.admitted_spec->'credential_deployment') @> $2::jsonb)
           )
         )
         SELECT * FROM targets AS predecessor
         WHERE in_use OR (interceptor AND NOT EXISTS (${retiringSuccessors}))`,
        [
          source.namespaceId,
          proxySourceBinding(source),
          JSON.stringify({ sourceId: source.id, startup: { delivery: "interceptor" } }),
          includeProxy,
        ],
      );
      return decodeQueryRows(found).map((row) => ({
        agentId: text(row, "agent_id"),
        revisionId: text(row, "id"),
        computeId: text(row, "compute_id"),
        inUse: boolean(row, "in_use"),
      }));
    },
    hasConflictingCredentialProxyRevision: async (selection, source) => {
      const found = await client.query(
        `SELECT EXISTS (
             SELECT 1
             FROM occ.agent_revisions AS r
             WHERE r.admitted_spec ? 'credential_deployment'
               AND ($1::text IS NULL OR
                 (r.admitted_spec #>> '{credential_deployment,driver,id}',
                  r.admitted_spec #>> '{credential_deployment,driver,implementation}')
                   IS DISTINCT FROM ($1::text, $2::text))
               AND ($3::text IS NULL OR (r.namespace_id = $3 AND
                 (r.admitted_spec->'credential_deployment') @> $4::jsonb))
           ) AS present`,
        [
          selection?.id ?? null,
          selection?.implementation ?? null,
          source?.namespaceId ?? null,
          source === undefined ? null : proxySourceBinding(source),
        ],
      );
      return decodeQueryRows(found)[0]?.present === true;
    },
    listRevisionMetadata: async (namespaceId, agentId) =>
      Object.freeze(
        decodeQueryRows(
          await client.query(
            `SELECT r.id, r.namespace_id, r.agent_id, r.revision_number, r.backend_id, r.development,
                        r.admitted_at
                 FROM occ.agent_revisions AS r
                 JOIN occ.agents AS a ON a.namespace_id = r.namespace_id AND a.id = r.agent_id
                 JOIN occ.namespaces AS n ON n.id = r.namespace_id AND n.deleted_at IS NULL
                 WHERE r.namespace_id = $1 AND r.agent_id = $2 ORDER BY r.revision_number`,
            [namespaceId, agentId],
          ),
        ).map(revisionMetadataFromRow),
      ),
    pageRevisionSummaries: async (namespaceId, agentId, { before, limit }) => {
      // The inner query picks the page, plus one row that tells whether older revisions
      // remain; only those rows open their snapshot, once each, for the few top-level fields
      // a summary carries. The admitted_spec CHECK constraint guarantees their shape.
      const found = decodeQueryRows(
        await client.query(
          `SELECT p.id, p.namespace_id, p.agent_id, p.revision_number, p.backend_id, p.development,
                      p.admitted_at, p.network_proxy_url, p.network_proxy_credential_source_id, s.configuration_id, s.configuration_generation, s.harness
               FROM (
                 SELECT r.id, r.namespace_id, r.agent_id, r.revision_number, r.backend_id, r.development,
                        r.admitted_at, r.admitted_spec, r.network_proxy_url, r.network_proxy_credential_source_id
                 FROM occ.agent_revisions AS r
                 JOIN occ.agents AS a ON a.namespace_id = r.namespace_id AND a.id = r.agent_id
                 JOIN occ.namespaces AS n ON n.id = r.namespace_id AND n.deleted_at IS NULL
                 WHERE r.namespace_id = $1 AND r.agent_id = $2
                   AND ($3::bigint IS NULL OR r.revision_number < $3::bigint)
                 ORDER BY r.revision_number DESC
                 LIMIT $4
               ) AS p
               CROSS JOIN LATERAL jsonb_to_record(p.admitted_spec)
                 AS s(configuration_id text, configuration_generation bigint, harness jsonb)
               ORDER BY p.revision_number DESC`,
          [namespaceId, agentId, before ?? null, limit + 1],
        ),
      ).map(revisionSummaryFromRow);
      const page = found.slice(0, limit);
      return Object.freeze({
        revisions: Object.freeze(page),
        ...(found.length > limit ? { nextBefore: page.at(-1)!.revision } : {}),
      });
    },
    createRevision: async (input, firstDeploymentDigest, selected, revisionSelections) => {
      const revision = immutableCopy(input);
      await requireInitialized();
      try {
        assertExecutionAdmission(revision);
      } catch {
        throw new ScopeViolationError(
          "The AgentRevision execution admission is missing or inconsistent.",
        );
      }
      const repositoryPolicy = revision.sandboxPolicy?.repositoryNetworkPolicy;
      if (
        Object.hasOwn(revision, "serviceAccount") ||
        !validHarnessAuthSnapshot(revision.harnessAuth, revision.namespaceId) ||
        !validCredentialSourceSnapshots(revision.credentialSources)
      ) {
        throw new ScopeViolationError(
          "The AgentRevision harness authentication is invalid or legacy.",
        );
      }
      if (
        revision.credentialSources?.length ||
        revision.harnessAuth?.method === "credential_source"
      ) {
        // OCC admission takes Namespace, Agent, then source locks. Take the ownership
        // locks before sources too, rather than waiting for the Agent FK at INSERT.
        await client.query(
          "SELECT id FROM occ.namespaces WHERE id = $1 AND deleted_at IS NULL FOR SHARE",
          [revision.namespaceId],
        );
        await client.query(
          "SELECT id FROM occ.agents WHERE namespace_id = $1 AND id = $2 FOR KEY SHARE",
          [revision.namespaceId, revision.agentId],
        );
      }
      const modelTemplate = await assertRevisionAuthAvailable(
        { serviceAccounts, credentialSources },
        revision,
        async (ids) =>
          decodeQueryRows(
            await client.query(
              `SELECT cs.id, cs.namespace_id, cs.type, cs.state, cs.owner_capability,
                        cs.token_service_instance_id, cs.connection_template_id
                   FROM occ.credential_sources AS cs
                   JOIN occ.namespaces AS n ON n.id = cs.namespace_id AND n.deleted_at IS NULL
                   WHERE cs.namespace_id = $1 AND cs.id = ANY($2::text[])
                   ORDER BY cs.id COLLATE "C" FOR SHARE OF cs`,
              [revision.namespaceId, ids],
            ),
          ).map((row) => ({
            id: text(row, "id"),
            namespaceId: text(row, "namespace_id"),
            type: text(row, "type"),
            state: text(row, "state") as CredentialSource["state"],
            ownerCapability: text(row, "owner_capability") as CredentialSource["ownerCapability"],
            ...(row.connection_template_id == null
              ? {}
              : { connectionTemplateId: text(row, "connection_template_id") }),
            tokenServiceInstanceId: text(row, "token_service_instance_id"),
          })),
      );
      if (modelTemplate) {
        // Hold the selected version through COMMIT. Never wait here: a Template editor
        // can hold this row while waiting for our session, or DELETE for our Source.
        const pinned = await client.query(
          `SELECT id FROM occ.connection_templates
             WHERE id = $1 AND current_version = $2 FOR SHARE SKIP LOCKED`,
          [modelTemplate.id, modelTemplate.version],
        );
        if (pinned.rowCount !== 1) {
          throw new ResourceStateConflictError(
            "The model Connection Template changed or is being edited. Review the current Template before deploying.",
          );
        }
      }
      // Hold the direct and Plugin Template versions the same way, in ID order, without waiting.
      const frozenTemplates = new Map<string, number>();
      for (const { connectionTemplate } of revision.credentialSources ?? []) {
        if (connectionTemplate === undefined) {
          continue;
        }
        const { id, version } = connectionTemplate;
        if ((frozenTemplates.get(id) ?? version) !== version) {
          throw new ResourceStateConflictError(
            "A Connection Template changed during deployment. Review the Agent before deploying.",
          );
        }
        frozenTemplates.set(id, version);
      }
      if (frozenTemplates.size > 0) {
        const ids = [...frozenTemplates.keys()].sort();
        const pinned = await client.query(
          `SELECT t.id FROM occ.connection_templates AS t
               JOIN unnest($1::text[], $2::int[]) AS frozen(id, version)
                 ON frozen.id = t.id AND frozen.version = t.current_version
              ORDER BY t.id COLLATE "C" FOR SHARE OF t SKIP LOCKED`,
          [ids, ids.map((id) => frozenTemplates.get(id))],
        );
        if (pinned.rowCount !== ids.length) {
          throw new ResourceStateConflictError(
            "A Connection Template changed or is being edited. Retry, or review the Agent before deploying.",
          );
        }
      }
      const owner = await findAgent(revision.namespaceId, revision.agentId);
      if (
        owner === undefined ||
        owner.servicePrincipalId !== revision.servicePrincipalId ||
        owner.backendId !== revision.backendId ||
        revision.gatewayManagedMode !== owner.gatewayManagedMode ||
        !isDeepStrictEqual(revision.networkProxy, owner.networkProxy) ||
        !harnessAuthMatches(owner.harnessAuth, revision.harnessAuth) ||
        !credentialSourcesMatch(owner, revision, selected, revisionSelections)
      ) {
        throw new ScopeViolationError("The AgentRevision belongs to an unavailable Agent.");
      }
      const secretBindings =
        revision.secretBindings === undefined
          ? undefined
          : secretBindingsFromState(revision.secretBindings, revision.namespaceId);
      await validateSecretBindingsAvailable(
        client,
        revision.namespaceId,
        secretBindings,
        revision.gatewayTokenServiceInstanceId,
      );
      if (!validPluginRevisionState(revision.plugins)) {
        throw new ScopeViolationError("The AgentRevision plugin state is invalid.");
      }
      if (!validPluginApprovers(revision.pluginApprovers)) {
        throw new ScopeViolationError("The AgentRevision plugin approvers are invalid.");
      }
      // The database clock stamps admission, as it stamps controller work, so a stop or
      // deletion orders this revision against its own creation without controller clock
      // skew (finding 1195). The caller's createdAt is replaced, not stored.
      const compute = asRecord(revision.compute);
      const { networkProxyAdmission, ...storedCompute } = compute ?? {};
      const admitted = await client.query(
        `INSERT INTO occ.agent_revisions
           (id, namespace_id, agent_id, revision_number, backend_id, admitted_spec, gateway_managed_mode, admitted_at, first_deployment_digest,
            network_proxy_url, network_proxy_credential_source_id, network_proxy_admission, network_proxy_token_service_instance_id, development)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, clock_timestamp(), $8, $9, $10, $11, $12, $13)
           RETURNING admitted_at`,
        [
          revision.id,
          revision.namespaceId,
          revision.agentId,
          revision.revision,
          revision.backendId,
          JSON.stringify({
            configuration_id: revision.configurationId,
            configuration_kind: revision.configurationKind,
            configuration_generation: revision.configurationGeneration,
            draft_spec: revision.configuration,
            harness: revision.harness,
            compute: compute === undefined ? revision.compute : storedCompute,
            ...(revision.sandboxPolicy === undefined
              ? {}
              : { sandbox_policy: revision.sandboxPolicy }),
            ...(revision.sandboxDriverId === undefined
              ? {}
              : { sandbox_driver_id: revision.sandboxDriverId }),
            ...(secretBindings === undefined ? {} : { secret_bindings: secretBindings }),
            ...(revision.gatewayTokenServiceInstanceId === undefined
              ? {}
              : { gateway_token_service_instance_id: revision.gatewayTokenServiceInstanceId }),
            ...(revision.plugins === undefined ? {} : { plugins: revision.plugins }),
            ...(revision.pluginApprovers === undefined
              ? {}
              : { plugin_approvers: revision.pluginApprovers }),
            ...(revision.repositoryCredentials === undefined
              ? {}
              : { repository_credentials: revision.repositoryCredentials }),
            harness_auth: revision.harnessAuth,
            execution_admission:
              repositoryPolicy === undefined
                ? revision.executionAdmission
                : {
                    ...revision.executionAdmission,
                    repositoryNetworkPolicyVersion: 1,
                  },
            ...(revision.credentialDeployment === undefined
              ? {}
              : { credential_deployment: revision.credentialDeployment }),
            ...(revision.credentialSources === undefined
              ? {}
              : { credential_sources: revision.credentialSources }),
          }),
          revision.gatewayManagedMode,
          firstDeploymentDigest ?? null,
          revision.networkProxy?.url ?? null,
          revision.networkProxy?.credentialSourceId ?? null,
          networkProxyAdmission ?? null,
          revision.networkProxyTokenServiceInstanceId ?? null,
          revision.development,
        ],
      );
      const [stamped] = decodeQueryRows(admitted);
      if (stamped === undefined) {
        throw new DependencyUnavailableError("The AgentRevision admission was not recorded.");
      }
      const { secretBindings: _providedSecretBindings, ...withoutSecretBindings } = revision;
      return immutableCopy({
        ...withoutSecretBindings,
        ...(secretBindings === undefined ? {} : { secretBindings }),
        createdAt: timestamp(stamped, "admitted_at"),
      });
    },
  };
}
