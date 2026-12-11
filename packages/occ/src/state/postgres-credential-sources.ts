import type {
  CredentialSource,
  EgressInstallation,
  GitHubAppInstallationScope,
  InferenceCredentialSource,
} from "@openclaw-enterprise/contracts";
import { immutableCopy, isNonEmptyString } from "@openclaw-enterprise/utils";
import { CREDENTIAL_WITHDRAWAL_TARGET } from "../controller-work.ts";
import {
  PersistedStateInvalidError,
  ResourceConflictError,
  ResourceStateConflictError,
  ScopeViolationError,
} from "../errors.ts";
import { validEnrollment } from "../inference-receipts.ts";
import {
  GIT_SOURCE_GRACE_MS,
  type CredentialSourceRepository,
  type StoredCredentialWithdrawal,
} from "../ports/credential-sources.ts";
import type { NamespaceRepository } from "../ports/namespaces.ts";
import { CredentialDeliveryReductions } from "./credential-delivery-reductions.ts";
import { postgresConnectionTemplates } from "./postgres-connection-templates.ts";
import { postgresCredentialClients } from "./postgres-credential-clients.ts";
import { assertInferenceReservation, nextInferenceEnrollment } from "./inference-enrollment.ts";
import { retiringSuccessors } from "./postgres-revisions.ts";
import type { PostgresClient } from "./postgres-audit-client.ts";
import {
  databaseError,
  decodeQueryRows,
  deleteResourceAccessBindings,
  jsonObject,
  optionalText,
  text,
  timestamp,
  type PostgresRow,
} from "./postgres-row-helpers.ts";

const CREDENTIAL_SOURCE_COLUMNS = `cs.id, cs.namespace_id, cs.name, cs.type, cs.config,
  cs.owner_capability, cs.state, cs.created_at, cs.inference_client_id, cs.inference_grant, cs.inference_enrollment,
  cs.token_service_instance_id, cs.backend_ref, cs.connection_template_id, cs.oauth_provenance, cs.oauth_account, cs.oauth_consent_version, cs.oauth_client_id, cs.oauth_owner_principal_id, cs.oauth_requested_scopes, cs.oauth_granted_scopes, cs.oauth_revocation_requested_by, cs.oauth_revoked_at, cs.github_app_client_id, cs.github_app_scope`;

// Preserve the original reliable installation receipt. The current view uses only a
// separately confirmed successor; an unobserved request never changes authority.
const currentEgressInstallation = `SELECT COALESCE((
  SELECT policy_observed FROM occ.credential_delivery_reductions r
  WHERE r.revision_id=e.revision_id AND r.policy_observed IS NOT NULL
  ORDER BY (r.policy_observed #>> '{plan,generation}')::bigint DESC LIMIT 1
), installation) AS installation FROM occ.egress_installations e`;

const CREDENTIAL_WITHDRAWAL_COLUMNS = `namespace_id, agent_id, revision_id, credential_source_id,
  state, requested_by, requested_at, completed_at, last_reason, last_attempt_at`;

function credentialWithdrawalFromRow(row: PostgresRow): Readonly<StoredCredentialWithdrawal> {
  const state = text(row, "state");
  if (state !== "pending" && state !== "revoked") {
    throw new PersistedStateInvalidError("Persisted credential withdrawal state is invalid.");
  }
  const completedAt = row.completed_at === null ? undefined : timestamp(row, "completed_at");
  const lastReason = optionalText(row, "last_reason");
  const lastAttemptAt =
    row.last_attempt_at === null ? undefined : timestamp(row, "last_attempt_at");
  return Object.freeze({
    namespaceId: text(row, "namespace_id"),
    agentId: text(row, "agent_id"),
    revisionId: text(row, "revision_id"),
    credentialSourceId: text(row, "credential_source_id"),
    state,
    requestedBy: text(row, "requested_by"),
    requestedAt: timestamp(row, "requested_at"),
    ...(completedAt === undefined ? {} : { completedAt }),
    ...(lastReason === undefined ? {} : { lastReason }),
    ...(lastAttemptAt === undefined ? {} : { lastAttemptAt }),
  });
}

function credentialSourceFromRow(row: PostgresRow): Readonly<CredentialSource> {
  const namespaceId = text(row, "namespace_id");
  const state = text(row, "state");
  const type = text(row, "type");
  const ownerCapability = text(row, "owner_capability");
  const config = jsonObject(row.config);
  if (
    (state !== "registering" && state !== "ready" && state !== "deleting") ||
    ownerCapability !== "token_service" ||
    Object.values(config).some((value) => typeof value !== "string")
  ) {
    throw new PersistedStateInvalidError("Persisted credential source metadata is invalid.");
  }
  const common = {
    id: text(row, "id"),
    namespaceId,
    name: text(row, "name"),
    createdAt: timestamp(row, "created_at"),
  };
  const owned = {
    ...common,
    ownerCapability,
    tokenServiceInstanceId: text(row, "token_service_instance_id"),
    ...(row.backend_ref == null
      ? {}
      : { backendRef: jsonObject(row.backend_ref) as Record<string, string> }),
  } as const;
  if (type === "oauth2-client-credentials") {
    const credentialClientId = text(row, "inference_client_id");
    const connectionTemplateId = text(row, "connection_template_id");
    const grant = jsonObject(row.inference_grant) as unknown as InferenceCredentialSource["grant"];
    const enrollment = jsonObject(
      row.inference_enrollment,
    ) as unknown as InferenceCredentialSource["enrollment"];
    if (
      (state !== "registering" && state !== "ready") ||
      (state === "ready") !== !!enrollment.firstMint ||
      owned.backendRef ||
      Object.keys(config).length !== 0 ||
      grant.namespaceId !== namespaceId ||
      grant.templateId !== connectionTemplateId ||
      grant.credentialClientId !== credentialClientId ||
      !validEnrollment(enrollment)
    ) {
      throw new PersistedStateInvalidError("Persisted inference Source is invalid.");
    }
    return immutableCopy({
      ...owned,
      state,
      type,
      credentialClientId,
      connectionTemplateId,
      grant,
      enrollment,
    });
  }
  if (type === "static" || type === "github-app-installation") {
    if (type === "static") {
      if (state === "registering") {
        throw new PersistedStateInvalidError("Static Sources cannot be registering.");
      }
      return immutableCopy({
        ...owned,
        state,
        type,
        config: config as Record<string, string>,
        ...(row.connection_template_id == null
          ? {}
          : { connectionTemplateId: text(row, "connection_template_id") }),
      });
    }
    return immutableCopy({
      ...owned,
      state,
      type,
      credentialClientId: text(row, "github_app_client_id"),
      scope: jsonObject(row.github_app_scope) as unknown as GitHubAppInstallationScope,
    });
  }
  if (
    type !== "oauth2-refresh-token" ||
    !Array.isArray(row.oauth_requested_scopes) ||
    !Array.isArray(row.oauth_granted_scopes)
  ) {
    throw new PersistedStateInvalidError("Persisted OAuth Source consent is invalid.");
  }
  const consent = {
    ownerPrincipalId: text(row, "oauth_owner_principal_id"),
    requestedScopes: row.oauth_requested_scopes as string[],
    grantedScopes: row.oauth_granted_scopes as string[],
    ...(row.oauth_revocation_requested_by == null
      ? {}
      : { revocationRequestedBy: text(row, "oauth_revocation_requested_by") }),
    ...(row.oauth_revoked_at == null ? {} : { revokedAt: timestamp(row, "oauth_revoked_at") }),
  };
  if (
    row.oauth_provenance === "connection_template" &&
    Number.isSafeInteger(row.oauth_consent_version)
  ) {
    return immutableCopy({
      ...owned,
      state,
      type,
      connectionTemplateId: text(row, "connection_template_id"),
      credentialClientId: text(row, "oauth_client_id"),
      consent: {
        ...consent,
        kind: "connection_template",
        version: row.oauth_consent_version as number,
      },
    });
  }
  if (row.oauth_provenance === "builtin_codex") {
    const account = jsonObject(row.oauth_account);
    if (
      typeof account.accountId !== "string" ||
      typeof account.planType !== "string" ||
      typeof account.isFedramp !== "boolean" ||
      [account.userId, account.email, account.accountUserId].some(
        (value) => value !== undefined && typeof value !== "string",
      )
    ) {
      throw new PersistedStateInvalidError("Persisted Codex OAuth account is invalid.");
    }
    return immutableCopy({
      ...owned,
      state,
      type,
      consent: {
        ...consent,
        kind: "builtin_codex",
        account: {
          accountId: account.accountId,
          planType: account.planType,
          isFedramp: account.isFedramp,
          ...(account.userId === undefined ? {} : { userId: account.userId as string }),
          ...(account.email === undefined ? {} : { email: account.email as string }),
          ...(account.accountUserId === undefined
            ? {}
            : { accountUserId: account.accountUserId as string }),
        },
      },
    });
  }
  throw new PersistedStateInvalidError("Persisted OAuth Source provenance is invalid.");
}

export interface PostgresCredentialSourcesDeps {
  readonly requireInitialized: () => Promise<unknown>;
  readonly lockNamespace: NamespaceRepository["lockNamespace"];
}

export function postgresCredentialSources(
  client: PostgresClient,
  deps: PostgresCredentialSourcesDeps,
): CredentialSourceRepository {
  const { requireInitialized, lockNamespace } = deps;

  const findCredentialSource = async (
    namespaceId: string,
    credentialSourceId: string,
    lock = false,
  ): Promise<Readonly<CredentialSource> | undefined> => {
    const found = decodeQueryRows(
      await client.query(
        `SELECT ${CREDENTIAL_SOURCE_COLUMNS}
           FROM occ.credential_sources AS cs
           JOIN occ.namespaces AS n ON n.id = cs.namespace_id AND n.deleted_at IS NULL
           WHERE cs.namespace_id = $1 AND cs.id = $2${lock ? " FOR UPDATE OF cs" : ""}`,
        [namespaceId, credentialSourceId],
      ),
    )[0];
    return found === undefined ? undefined : credentialSourceFromRow(found);
  };

  const findCredentialWithdrawal = async (
    namespaceId: string,
    revisionId: string,
    credentialSourceId: string,
  ): Promise<Readonly<StoredCredentialWithdrawal> | undefined> => {
    const found = decodeQueryRows(
      await client.query(
        `SELECT ${CREDENTIAL_WITHDRAWAL_COLUMNS} FROM occ.credential_withdrawals
           WHERE namespace_id = $1 AND revision_id = $2 AND credential_source_id = $3`,
        [namespaceId, revisionId, credentialSourceId],
      ),
    )[0];
    return found === undefined ? undefined : credentialWithdrawalFromRow(found);
  };

  const credentialSources: CredentialSourceRepository = {
    requestOAuthRevocation: async (namespaceId, sourceId, principalId) => {
      await client.query(
        "UPDATE occ.credential_sources SET oauth_revocation_requested_by=$3 WHERE namespace_id=$1 AND id=$2 AND oauth_revocation_requested_by IS NULL",
        [namespaceId, sourceId, principalId],
      );
    },
    confirmOAuthRevocation: async (namespaceId, sourceId, at) => {
      await client.query(
        "UPDATE occ.credential_sources SET oauth_revoked_at=$3 WHERE namespace_id=$1 AND id=$2 AND oauth_revocation_requested_by IS NOT NULL AND oauth_revoked_at IS NULL",
        [namespaceId, sourceId, at],
      );
    },
    isEgressMaterialRejected: async (evidence) => {
      const found = await client.query(
        "SELECT 1 FROM occ.egress_rejected_material WHERE namespace_id = $1 AND secret_driver_id = $2 AND material_id = $3 AND material_version = $4",
        [
          evidence.source.namespaceId,
          evidence.kind === "static" ? evidence.secretDriver.id : evidence.source.provider.id,
          evidence.materialId,
          evidence.materialVersion,
        ],
      );
      return found.rows.length > 0;
    },
    rejectEgressMaterial: async (evidence) => {
      await client.query(
        "INSERT INTO occ.egress_rejected_material (namespace_id, secret_driver_id, material_id, material_version) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
        [
          evidence.source.namespaceId,
          evidence.kind === "static" ? evidence.secretDriver.id : evidence.source.provider.id,
          evidence.materialId,
          evidence.materialVersion,
        ],
      );
    },
    findEgressInstallation: async (senderId, sandboxId) => {
      const result = await client.query(
        `${currentEgressInstallation} WHERE sender_id = $1 AND sandbox_id = $2 AND NOT retired`,
        [senderId, sandboxId],
      );
      const row = decodeQueryRows(result)[0];
      return row === undefined
        ? undefined
        : immutableCopy(jsonObject(row.installation) as unknown as EgressInstallation);
    },
    findRevisionEgressInstallation: async (namespaceId, revisionId) => {
      const result = await client.query(
        `${currentEgressInstallation} WHERE namespace_id = $1 AND revision_id = $2`,
        [namespaceId, revisionId],
      );
      const row = decodeQueryRows(result)[0];
      return row === undefined
        ? undefined
        : immutableCopy(jsonObject(row.installation) as unknown as EgressInstallation);
    },
    listCredentialPolicyReductions: (namespaceId, revisionId) =>
      new CredentialDeliveryReductions(client).listPolicies(namespaceId, revisionId),
    saveCredentialPolicyReduction: (namespaceId, revisionId, bindingId, expected, next) =>
      new CredentialDeliveryReductions(client).savePolicy(
        namespaceId,
        revisionId,
        bindingId,
        expected,
        next,
      ),
    recordEgressInstallation: async (installation) => {
      const execution = installation.plan.execution;
      const inserted = await client.query(
        `INSERT INTO occ.egress_installations (sender_id, sandbox_id, namespace_id, revision_id, installation, agent_id)
        SELECT $1, $2, $3, $4, $5::jsonb, $7 FROM occ.agent_revisions
        WHERE namespace_id = $3 AND id = $4 AND admitted_spec->'egress_plan' = $6::jsonb
        ON CONFLICT (sender_id, sandbox_id, revision_id) DO UPDATE SET installation = occ.egress_installations.installation
        WHERE NOT occ.egress_installations.retired
          AND occ.egress_installations.installation->'plan' = EXCLUDED.installation->'plan'
          AND occ.egress_installations.installation->'sender' = EXCLUDED.installation->'sender'
          AND occ.egress_installations.installation->'enforcement' = EXCLUDED.installation->'enforcement'`,
        [
          installation.sender.id,
          installation.sandboxId,
          execution.namespaceId,
          execution.revisionId,
          JSON.stringify(installation),
          JSON.stringify(installation.plan),
          execution.agentId,
        ],
      );
      if (inserted.rowCount !== 1) {
        throw new ResourceStateConflictError(
          "Egress installation does not match its admitted execution.",
        );
      }
    },
    retireEgressInstallation: async (namespaceId, revisionId) => {
      await client.query(
        "UPDATE occ.egress_installations SET retired = true WHERE namespace_id = $1 AND revision_id = $2 AND NOT retired",
        [namespaceId, revisionId],
      );
    },
    findCredentialSource,
    findCredentialWithdrawal,
    listCredentialWithdrawals: async (namespaceId, revisionId) =>
      Object.freeze(
        decodeQueryRows(
          await client.query(
            `SELECT ${CREDENTIAL_WITHDRAWAL_COLUMNS} FROM occ.credential_withdrawals
               WHERE namespace_id = $1 AND revision_id = $2
               ORDER BY credential_source_id`,
            [namespaceId, revisionId],
          ),
        ).map(credentialWithdrawalFromRow),
      ),
    requestCredentialWithdrawal: async (withdrawal) => {
      await requireInitialized();
      // Replays return the recorded withdrawal; the primary key admits one per revision and source.
      await client.query(
        `INSERT INTO occ.credential_withdrawals
         (namespace_id, agent_id, revision_id, credential_source_id, state, requested_by,
          requested_at, completed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (namespace_id, revision_id, credential_source_id) DO NOTHING`,
        [
          withdrawal.namespaceId,
          withdrawal.agentId,
          withdrawal.revisionId,
          withdrawal.credentialSourceId,
          withdrawal.state,
          withdrawal.requestedBy,
          withdrawal.requestedAt,
          withdrawal.completedAt ?? null,
        ],
      );
      const saved = await findCredentialWithdrawal(
        withdrawal.namespaceId,
        withdrawal.revisionId,
        withdrawal.credentialSourceId,
      );
      if (saved === undefined || saved.agentId !== withdrawal.agentId) {
        throw new ResourceConflictError("The credential withdrawal could not be recorded.");
      }
      return saved;
    },
    reassignCredentialWithdrawal: async (
      namespaceId,
      revisionId,
      credentialSourceId,
      requestedBy,
    ) => {
      if (!isNonEmptyString(requestedBy)) {
        throw new ScopeViolationError("A credential withdrawal requester is missing.");
      }
      const updated = await client.query(
        `UPDATE occ.credential_withdrawals SET requested_by = $4
         WHERE namespace_id = $1 AND revision_id = $2 AND credential_source_id = $3
           AND state = 'pending'`,
        [namespaceId, revisionId, credentialSourceId, requestedBy],
      );
      return updated.rowCount === 1
        ? findCredentialWithdrawal(namespaceId, revisionId, credentialSourceId)
        : undefined;
    },
    recordCredentialWithdrawalAttempt: async (
      namespaceId,
      revisionId,
      credentialSourceId,
      attempt,
    ) => {
      const updated = await client.query(
        `UPDATE occ.credential_withdrawals SET last_reason = $4, last_attempt_at = $5
         WHERE namespace_id = $1 AND revision_id = $2 AND credential_source_id = $3
           AND state = 'pending'`,
        [namespaceId, revisionId, credentialSourceId, attempt.reason, attempt.at],
      );
      return updated.rowCount === 1
        ? findCredentialWithdrawal(namespaceId, revisionId, credentialSourceId)
        : undefined;
    },
    markCredentialWithdrawalRevoked: async (
      namespaceId,
      revisionId,
      credentialSourceId,
      completedAt,
    ) => {
      const updated = await client.query(
        `UPDATE occ.credential_withdrawals SET state = 'revoked', completed_at = $4
         WHERE namespace_id = $1 AND revision_id = $2 AND credential_source_id = $3
           AND state = 'pending'`,
        [namespaceId, revisionId, credentialSourceId, completedAt],
      );
      return updated.rowCount === 1
        ? findCredentialWithdrawal(namespaceId, revisionId, credentialSourceId)
        : undefined;
    },
    listCredentialSources: async (namespaceId) =>
      Object.freeze(
        decodeQueryRows(
          await client.query(
            `SELECT ${CREDENTIAL_SOURCE_COLUMNS}
               FROM occ.credential_sources AS cs
               JOIN occ.namespaces AS n ON n.id = cs.namespace_id AND n.deleted_at IS NULL
               WHERE cs.namespace_id = $1
               ORDER BY cs.created_at, cs.id`,
            [namespaceId],
          ),
        ).map(credentialSourceFromRow),
      ),
    scanReadyTokenServiceSourceIds: async (type, tokenServiceInstanceId, limit, afterId) =>
      Object.freeze(
        decodeQueryRows(
          await client.query(
            `SELECT cs.namespace_id, cs.id FROM occ.credential_sources cs
             JOIN occ.namespaces n ON n.id=cs.namespace_id
             WHERE cs.owner_capability='token_service' AND cs.type=$1
               AND cs.token_service_instance_id=$2 AND cs.state='ready'
               AND n.status='ready' AND n.deleted_at IS NULL AND cs.id>$3
             ORDER BY cs.id LIMIT $4`,
            [type, tokenServiceInstanceId, afterId ?? "", limit],
          ),
        ).map((row) => ({ namespaceId: text(row, "namespace_id"), id: text(row, "id") })),
      ),
    lockCredentialSource: async (namespaceId, credentialSourceId) =>
      findCredentialSource(namespaceId, credentialSourceId, true),
    listDueGitSources: async (instanceId, now, limit) =>
      decodeQueryRows(
        await client.query(
          `SELECT cs.namespace_id, cs.id FROM occ.credential_sources cs
         JOIN occ.namespaces n ON n.id=cs.namespace_id
         WHERE cs.token_service_instance_id=$1 AND cs.type='github-app-installation'
           AND n.status='ready' AND n.deleted_at IS NULL
           AND (cs.git_cleanup_after IS NOT NULL OR cs.state='registering')
           AND coalesce(cs.git_cleanup_after, cs.created_at + $4::integer * interval '1 millisecond') <= $2
         ORDER BY coalesce(cs.git_cleanup_after, cs.created_at + $4::integer * interval '1 millisecond'), cs.id LIMIT $3`,
          [instanceId, now, limit, GIT_SOURCE_GRACE_MS],
        ),
      ).map((row) => ({ namespaceId: text(row, "namespace_id"), id: text(row, "id") })),
    deferGitSourceCleanup: async (namespaceId, id, next, dueBy) =>
      (
        await client.query(
          `UPDATE occ.credential_sources SET git_cleanup_after=$3
         WHERE namespace_id=$1 AND id=$2 AND type='github-app-installation'
           AND (git_cleanup_after IS NOT NULL OR state='registering')
           AND ($4::timestamptz IS NULL OR coalesce(git_cleanup_after, created_at + $5::integer * interval '1 millisecond') <= $4)`,
          [namespaceId, id, next, dueBy ?? null, GIT_SOURCE_GRACE_MS],
        )
      ).rowCount === 1,
    createCredentialSource: async (source, deployment = false) => {
      await requireInitialized();
      const namespace = await lockNamespace(source.namespaceId);
      if (
        namespace === undefined ||
        (namespace.status !== "provisioning" && namespace.status !== "ready")
      ) {
        throw new ScopeViolationError("The credential source belongs to an unavailable Namespace.");
      }
      if (source.type === "oauth2-client-credentials") {
        assertInferenceReservation(
          source,
          await postgresCredentialClients(client, requireInitialized).lock(
            source.credentialClientId,
          ),
          await postgresConnectionTemplates(
            client,
            requireInitialized,
          ).lockInferenceConnectionTemplate(source.connectionTemplateId),
          deployment,
        );
      }
      try {
        await client.query(
          `INSERT INTO occ.credential_sources
           (id, namespace_id, name, type, config, state, created_at, owner_capability, token_service_instance_id, connection_template_id, oauth_provenance, oauth_account, oauth_consent_version, oauth_client_id, oauth_owner_principal_id, oauth_requested_scopes, oauth_granted_scopes, oauth_revocation_requested_by, oauth_revoked_at, github_app_client_id, github_app_scope, backend_ref, git_cleanup_after, inference_grant, inference_enrollment)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15, $16, $17, $18, $19, $20, $21::jsonb, $22::jsonb, CASE WHEN $23::boolean THEN clock_timestamp() + $24::integer * interval '1 millisecond' END, $25::jsonb, $26::jsonb)`,
          [
            source.id,
            source.namespaceId,
            source.name,
            source.type,
            JSON.stringify(source.type === "static" ? source.config : {}),
            source.state,
            source.createdAt,
            source.ownerCapability,
            source.tokenServiceInstanceId,
            source.type !== "github-app-installation"
              ? (source.connectionTemplateId ?? null)
              : null,
            ...(source.type === "oauth2-refresh-token"
              ? [
                  source.consent.kind,
                  source.consent.kind === "builtin_codex"
                    ? JSON.stringify(source.consent.account)
                    : null,
                  source.consent.kind === "connection_template" ? source.consent.version : null,
                  source.credentialClientId ?? null,
                  source.consent.ownerPrincipalId,
                  source.consent.requestedScopes,
                  source.consent.grantedScopes,
                  source.consent.revocationRequestedBy ?? null,
                  source.consent.revokedAt ?? null,
                ]
              : [null, null, null, null, null, null, null, null, null]),
            ...(source.type === "github-app-installation"
              ? [source.credentialClientId, JSON.stringify(source.scope)]
              : [null, null]),
            source.backendRef !== undefined ? JSON.stringify(source.backendRef) : null,
            deployment,
            GIT_SOURCE_GRACE_MS,
            source.type === "oauth2-client-credentials" ? JSON.stringify(source.grant) : null,
            source.type === "oauth2-client-credentials" ? JSON.stringify(source.enrollment) : null,
          ],
        );
      } catch (error) {
        throw databaseError(error);
      }
      return immutableCopy(source);
    },
    advanceInferenceEnrollment: async (expected, step) => {
      const current = await findCredentialSource(expected.namespaceId, expected.id, true);
      const next = nextInferenceEnrollment(current, expected, step);
      if (!next || next === current) {
        return next;
      }
      const updated = await client.query(
        `UPDATE occ.credential_sources SET inference_enrollment=$3::jsonb, state=$5
         WHERE namespace_id=$1 AND id=$2 AND type='oauth2-client-credentials'
           AND state='registering' AND inference_enrollment=$4::jsonb`,
        [
          expected.namespaceId,
          expected.id,
          JSON.stringify(next.enrollment),
          JSON.stringify(expected.enrollment),
          next.state,
        ],
      );
      return updated.rowCount === 1 ? next : undefined;
    },
    updateCredentialSourceConfig: async (namespaceId, credentialSourceId, config) => {
      const result = await client.query(
        "UPDATE occ.credential_sources SET config=$3::jsonb WHERE namespace_id=$1 AND id=$2 AND state='ready' AND type='static' AND token_service_instance_id IS NOT NULL",
        [namespaceId, credentialSourceId, JSON.stringify(config)],
      );
      return result.rowCount === 1
        ? findCredentialSource(namespaceId, credentialSourceId)
        : undefined;
    },
    markCredentialSourceReady: async (namespaceId, credentialSourceId) => {
      const updated = await client.query(
        `UPDATE occ.credential_sources AS cs SET state = 'ready'
         FROM occ.namespaces AS n
         WHERE cs.namespace_id = $1 AND cs.id = $2 AND cs.state = 'registering'
           AND cs.type <> 'oauth2-client-credentials'
           AND n.id = cs.namespace_id AND n.deleted_at IS NULL`,
        [namespaceId, credentialSourceId],
      );
      return updated.rowCount === 1
        ? findCredentialSource(namespaceId, credentialSourceId)
        : undefined;
    },
    markCredentialSourceDeleting: async (namespaceId, credentialSourceId) => {
      const updated = await client.query(
        `UPDATE occ.credential_sources AS cs SET state = 'deleting'
         FROM occ.namespaces AS n
         WHERE cs.namespace_id = $1 AND cs.id = $2 AND cs.state IN ('registering', 'ready')
           AND cs.type <> 'oauth2-client-credentials'
           AND n.id = cs.namespace_id AND n.deleted_at IS NULL`,
        [namespaceId, credentialSourceId],
      );
      return updated.rowCount === 1
        ? findCredentialSource(namespaceId, credentialSourceId)
        : undefined;
    },
    hasReferences: async (namespaceId, credentialSourceId) =>
      (await credentialSources.findBlockingReference(namespaceId, credentialSourceId)) !==
      undefined,
    findBlockingReference: async (namespaceId, credentialSourceId) => {
      if ((await findCredentialSource(namespaceId, credentialSourceId)) === undefined) {
        return undefined;
      }
      // Withdrawal work is reported only when nothing else references the source, so the
      // refusal can name the way out that applies.
      const found = decodeQueryRows(
        await client.query(
          `WITH held_work AS (
               -- Outstanding work for a revision admitted with the source.
               SELECT w.agent_target IS NOT DISTINCT FROM $3 AS withdrawal
               FROM occ.controller_work AS w
               JOIN occ.agent_revisions AS r ON r.namespace_id = w.namespace_id
                 AND r.agent_id = w.agent_id AND r.id = w.revision_id
               WHERE w.namespace_id = $1 AND w.state IN ('queued', 'claimed')
                 AND ((r.admitted_spec #>> '{harness_auth,method}' = 'credential_source'
                       AND r.admitted_spec #>> '{harness_auth,sourceId}' = $2)
                   OR r.network_proxy_credential_source_id = $2
                   OR r.admitted_spec->'credential_sources' @> jsonb_build_array(
                        jsonb_build_object('sourceId', $2::text))
                   OR EXISTS (
                     SELECT 1 FROM jsonb_each(COALESCE(r.admitted_spec->'secret_bindings', '{}'::jsonb)) AS binding(env, value)
                     WHERE binding.value #>> '{source,kind}' = 'credential_source'
                       AND binding.value #>> '{source,namespaceId}' = $1
                       AND binding.value #>> '{source,id}' = $2
                   ))
             )
             SELECT EXISTS (
               SELECT 1 FROM occ.configurations AS c,
                 jsonb_each(COALESCE(c.secret_bindings, '{}'::jsonb)) AS binding(env, value)
               WHERE c.namespace_id = $1 AND binding.value #>> '{source,kind}' = 'credential_source'
                 AND binding.value #>> '{source,namespaceId}' = $1
                 AND binding.value #>> '{source,id}' = $2
             ) OR EXISTS (
               SELECT 1 FROM occ.agents
               WHERE namespace_id = $1 AND (harness_auth_credential_source_id = $2 OR network_proxy_credential_source_id = $2)
             ) OR EXISTS (
               SELECT 1 FROM occ.agent_credential_sources
               WHERE namespace_id = $1 AND credential_source_id = $2
             ) OR EXISTS (
               SELECT 1 FROM occ.agents AS a
               JOIN occ.agent_revisions AS r ON r.namespace_id = a.namespace_id
                 AND r.agent_id = a.id AND r.id = a.active_revision_id
               WHERE a.namespace_id = $1
                 AND ((r.admitted_spec #>> '{harness_auth,method}' = 'credential_source'
                       AND r.admitted_spec #>> '{harness_auth,sourceId}' = $2)
                   OR r.network_proxy_credential_source_id = $2
                   OR r.admitted_spec->'credential_sources' @> jsonb_build_array(
                        jsonb_build_object('sourceId', $2::text))
                   OR EXISTS (
                     SELECT 1 FROM jsonb_each(COALESCE(r.admitted_spec->'secret_bindings', '{}'::jsonb)) AS binding(env, value)
                     WHERE binding.value #>> '{source,kind}' = 'credential_source'
                       AND binding.value #>> '{source,namespaceId}' = $1
                       AND binding.value #>> '{source,id}' = $2
                   ))
             ) OR EXISTS (
               -- A published replacement may still owe retirement of older revisions. Only
               -- successful activation proves retirement; superseded success does not.
               SELECT 1 FROM occ.agents AS a
               JOIN occ.agent_revisions AS active ON active.namespace_id = a.namespace_id
                 AND active.agent_id = a.id AND active.id = a.active_revision_id
               JOIN occ.agent_revisions AS predecessor ON predecessor.namespace_id = a.namespace_id
                 AND predecessor.agent_id = a.id AND predecessor.revision_number < active.revision_number
               WHERE a.namespace_id = $1
                 AND (predecessor.network_proxy_credential_source_id = $2
                   -- Embedded and Dedicated startup models both leave a revision copy.
                   OR (predecessor.admitted_spec #>> '{harness_auth,sourceId}' = $2
                       AND predecessor.admitted_spec->'harness_auth' ? 'tokenServiceInstanceId'
                       AND (predecessor.admitted_spec #>> '{harness,mode}' = 'embedded'
                         OR predecessor.admitted_spec->'harness_auth' ? 'startup'))
                   OR EXISTS (
                     SELECT 1 FROM jsonb_each(COALESCE(predecessor.admitted_spec->'secret_bindings', '{}'::jsonb)) AS binding(env, value)
                     WHERE binding.value #>> '{source,kind}' = 'credential_source'
                       AND binding.value #>> '{source,namespaceId}' = $1
                       AND binding.value #>> '{source,id}' = $2
                   ))
                 AND NOT EXISTS (
                   ${retiringSuccessors}
                     AND retired_by.revision_number <= active.revision_number
                 )
             ) OR EXISTS (
               -- Before an Agent exists, its queued plan still holds selected Sources.
               SELECT 1 FROM occ.agent_provisioning_work AS p
               WHERE p.namespace_id = $1 AND p.status IN ('queued', 'running')
                 AND ((p.plan #>> '{harnessAuth,method}' = 'credential_source'
                       AND p.plan #>> '{harnessAuth,sourceId}' = $2)
                   OR p.plan #>> '{networkProxy,credentialSourceId}' = $2
                   OR EXISTS (
                     SELECT 1 FROM jsonb_each(COALESCE(p.plan #> '{configuration,secretBindings}', '{}'::jsonb)) AS binding(env, value)
                     WHERE binding.value #>> '{source,kind}' = 'credential_source'
                       AND binding.value #>> '{source,namespaceId}' = $1
                       AND binding.value #>> '{source,id}' = $2
                   ))
             ) OR EXISTS (SELECT 1 FROM held_work WHERE NOT withdrawal) AS referenced,
             EXISTS (SELECT 1 FROM held_work WHERE withdrawal) AS withdrawal_work`,
          [namespaceId, credentialSourceId, CREDENTIAL_WITHDRAWAL_TARGET],
        ),
      )[0];
      if (found?.referenced === true) {
        return "reference";
      }
      return found?.withdrawal_work === true ? "withdrawal_work" : undefined;
    },
    deleteCredentialSource: async (namespaceId, credentialSourceId) => {
      if ((await findCredentialSource(namespaceId, credentialSourceId)) === undefined) {
        return false;
      }
      if (await credentialSources.hasReferences(namespaceId, credentialSourceId)) {
        throw new ScopeViolationError(
          "The credential source is referenced by active platform state.",
        );
      }
      const deleted = await client.query(
        `DELETE FROM occ.credential_sources AS cs USING occ.namespaces AS n
         WHERE cs.namespace_id = $1 AND cs.id = $2 AND cs.type <> 'oauth2-client-credentials'
           AND n.id = cs.namespace_id AND n.deleted_at IS NULL`,
        [namespaceId, credentialSourceId],
      );
      if (deleted.rowCount !== 1) {
        return false;
      }
      await deleteResourceAccessBindings(client, "credential_source", credentialSourceId);
      return true;
    },
  };

  return credentialSources;
}
