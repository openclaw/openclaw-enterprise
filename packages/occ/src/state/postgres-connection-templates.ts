import { CONNECTION_CALLBACK_PATH, connectionCallbackPath } from "../oauth-template.ts";
import { immutableCopy } from "@openclaw-enterprise/utils";
import type {
  ConnectionTemplate,
  ConnectionTemplateVersion,
  HttpRequestDestination,
  JwtBearerConnectionTemplateVersion,
  JwtBearerTemplateMetadata,
  OAuthTemplateMetadata,
  OAuthConnectionTemplateVersion,
} from "@openclaw-enterprise/contracts";
import { DependencyUnavailableError, ResourceStateConflictError } from "../errors.ts";
import type { ConnectionTemplateRepository } from "../ports/connection-templates.ts";
import type { PostgresQueryClient } from "./postgres-work-queue.ts";

type Row = Record<string, unknown>;

// Template versions are immutable. Omit the retired grant group from historical discovery metadata.
const versionColumns = `v.template_id, v.version, v.issuer, v.mode, v.grant_type, v.audience, v.scope_placement, v.subject_mode,
  v.observed_metadata - 'sharedGrantGroup' AS observed_metadata, v.callback_path, v.revocation_url,
  v.authorization_url, v.token_url, v.scopes, v.authorization_parameters, v.destinations, v.created_at AS version_created_at`;

function invalid(): never {
  throw new DependencyUnavailableError("Persisted connection template state is invalid.");
}

function text(row: Row, key: string): string {
  return typeof row[key] === "string" ? row[key] : invalid();
}

function timestamp(row: Row, key: string): string {
  const value = row[key];
  const date = value instanceof Date ? value : new Date(text(row, key));
  return Number.isFinite(date.getTime()) ? date.toISOString() : invalid();
}

function integer(row: Row, key: string): number {
  const value = Number(row[key]);
  return Number.isSafeInteger(value) ? value : invalid();
}

function discoveredServers(metadata: unknown) {
  if (metadata === null) {
    return {};
  }
  const { mcpServers, ...observed } = metadata as NonNullable<OAuthTemplateMetadata["observed"]> &
    Pick<OAuthTemplateMetadata, "mcpServers">;
  return {
    observed,
    mcp: { serverUrl: observed.serverUrl, resource: observed.resource },
    ...(mcpServers && { mcpServers }),
  };
}

function versionFromRow(row: Row): OAuthConnectionTemplateVersion {
  const scopes = row.scopes;
  const parameters = row.authorization_parameters;
  if (
    !Array.isArray(scopes) ||
    !scopes.every((scope) => typeof scope === "string") ||
    typeof parameters !== "object" ||
    parameters === null ||
    Array.isArray(parameters) ||
    !Object.values(parameters).every((value) => typeof value === "string")
  ) {
    invalid();
  }
  const version: OAuthConnectionTemplateVersion = {
    templateId: text(row, "template_id"),
    version: integer(row, "version"),
    mode: "oauth",
    oauthMetadata: {
      grantType: "authorization_code",
      setup: row.mode === "manual" || row.mode === "mcp_discovery" ? row.mode : invalid(),
      configured: row.callback_path !== null,
      useSharedCallback: row.callback_path === CONNECTION_CALLBACK_PATH,
      ...(row.revocation_url === null ? {} : { revocationUrl: text(row, "revocation_url") }),
      ...discoveredServers(row.observed_metadata),
      issuer: text(row, "issuer"),
      authorizationUrl: text(row, "authorization_url"),
      tokenUrl: text(row, "token_url"),
      scopes,
      authorizationParameters: parameters as Record<string, string>,
    },
    destinations: row.destinations as OAuthConnectionTemplateVersion["destinations"],
    createdAt: timestamp(row, "version_created_at"),
  };
  if (
    version.oauthMetadata.configured &&
    row.callback_path !== connectionCallbackPath(version.oauthMetadata)
  ) {
    invalid();
  }
  return version;
}

export function jwtVersionFromRow(row: Row): JwtBearerConnectionTemplateVersion {
  return {
    mode: "oauth",
    templateId: text(row, "template_id"),
    version: integer(row, "version"),
    createdAt: timestamp(row, "version_created_at"),
    oauthMetadata: {
      setup: "manual",
      grantType: "jwt_bearer",
      tokenUrl: text(row, "token_url"),
      audience: text(row, "audience"),
      subjectMode: row.subject_mode as JwtBearerTemplateMetadata["subjectMode"],
      scopePlacement: row.scope_placement as JwtBearerTemplateMetadata["scopePlacement"],
      scopes: row.scopes as string[],
    },
    destinations: row.destinations as JwtBearerConnectionTemplateVersion["destinations"],
  };
}

function currentVersion(row: Row): ConnectionTemplateVersion {
  if (row.template_mode !== "oauth") {
    return explicitVersionFromRow(row);
  }
  return row.grant_type === "jwt_bearer" ? jwtVersionFromRow(row) : versionFromRow(row);
}

function templateFromRow(row: Row): Readonly<ConnectionTemplate> {
  return immutableCopy({
    id: text(row, "id"),
    ...(row.namespace_id === null ? {} : { namespaceId: text(row, "namespace_id") }),
    displayName: text(row, "display_name"),
    current: currentVersion(row),
    createdAt: timestamp(row, "created_at"),
  });
}

function explicitVersionFromRow(row: Row): ConnectionTemplateVersion {
  // PostgreSQL stores one ordered row per request, sorted by host, port, path and method.
  const destinations: { host: string; port: number; path: string; methods: string[] }[] = [];
  for (const { host, port, path, method } of row.static_destinations as HttpRequestDestination[]) {
    const last = destinations.at(-1);
    if (last && last.host === host && last.port === port && last.path === path) {
      last.methods.push(method);
    } else {
      destinations.push({ host, port, path, methods: [method] });
    }
  }
  return {
    mode:
      row.template_mode === "static" || row.template_mode === "gcp-workload-identity"
        ? row.template_mode
        : invalid(),
    templateId: text(row, "id"),
    version: integer(row, "current_version"),
    destinations,
    createdAt: timestamp(row, "static_created_at"),
  };
}

async function insertVersion(
  client: PostgresQueryClient,
  version: ConnectionTemplateVersion,
): Promise<void> {
  if (version.mode !== "oauth") {
    await client.query(
      "INSERT INTO occ.static_key_template_versions (template_id, version, destinations, created_at) VALUES ($1, $2, $3, $4)",
      [
        version.templateId,
        version.version,
        JSON.stringify(
          version.destinations.flatMap(({ methods, ...endpoint }) =>
            (methods ?? invalid()).map((method) => ({ ...endpoint, method })),
          ),
        ),
        version.createdAt,
      ],
    );
    return;
  }
  const { oauthMetadata } = version;
  if (oauthMetadata.grantType === "jwt_bearer") {
    await client.query(
      `INSERT INTO occ.oauth_connection_template_versions
        (template_id, version, mode, grant_type, token_url, audience, subject_mode, scope_placement,
         scopes, destinations, created_at, authorization_parameters)
       VALUES ($1,$2,'manual','jwt_bearer',$3,$4,$5,$6,$7,$8,$9,'{}')`,
      [
        version.templateId,
        version.version,
        oauthMetadata.tokenUrl,
        oauthMetadata.audience,
        oauthMetadata.subjectMode,
        oauthMetadata.scopePlacement,
        oauthMetadata.scopes,
        JSON.stringify(version.destinations),
        version.createdAt,
      ],
    );
    return;
  }
  if (!oauthMetadata.configured && oauthMetadata.useSharedCallback) {
    invalid();
  }
  await client.query(
    `INSERT INTO occ.oauth_connection_template_versions
     (template_id, version, issuer, mode, authorization_url, token_url, revocation_url, scopes,
      authorization_parameters, destinations, observed_metadata, callback_path, created_at, grant_type)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'authorization_code')`,
    [
      version.templateId,
      version.version,
      oauthMetadata.issuer,
      oauthMetadata.setup,
      oauthMetadata.authorizationUrl,
      oauthMetadata.tokenUrl,
      oauthMetadata.revocationUrl ?? null,
      oauthMetadata.scopes,
      JSON.stringify(oauthMetadata.authorizationParameters),
      JSON.stringify(version.destinations),
      oauthMetadata.mcpServers
        ? { ...oauthMetadata.observed, mcpServers: oauthMetadata.mcpServers }
        : (oauthMetadata.observed ?? null),
      oauthMetadata.configured ? connectionCallbackPath(oauthMetadata) : null,
      version.createdAt,
    ],
  );
}

/** The database enforces the template scope and immutable versions. */
export function postgresConnectionTemplates(
  client: PostgresQueryClient,
  requireInitialized: () => Promise<unknown>,
): ConnectionTemplateRepository {
  const selectTemplates = async (where: string, values: unknown[]) =>
    (
      await client.query(
        `SELECT t.id, t.namespace_id, t.display_name, t.created_at, t.mode AS template_mode, t.current_version,
                k.destinations AS static_destinations, k.created_at AS static_created_at, ${versionColumns}
         FROM occ.connection_templates t
         LEFT JOIN occ.oauth_connection_template_versions v
           ON v.template_id = t.id AND v.version = t.current_oauth_version
         LEFT JOIN occ.static_key_template_versions k
           ON k.template_id = t.id AND k.version = t.current_static_version
         ${where} ORDER BY t.id`,
        values,
      )
    ).rows.map((row) => templateFromRow(row as Row));

  return {
    findConnectionTemplate: async (templateId) =>
      (await selectTemplates("WHERE t.id = $1", [templateId]))[0],
    countNamespaceConnectionTemplates: async (namespaceId) => {
      const {
        rows: [row],
      } = await client.query(
        "SELECT count(*)::integer AS count FROM occ.connection_templates WHERE namespace_id = $1",
        [namespaceId],
      );
      return integer(row as Row, "count");
    },
    listConnectionTemplates: async (ids) =>
      Object.freeze(
        ids
          ? await selectTemplates("WHERE t.id = ANY($1::text[])", [ids])
          : await selectTemplates("", []),
      ),
    findOAuthConnectionTemplateVersion: async (templateId, version) => {
      const [row] = (
        await client.query(
          `SELECT ${versionColumns} FROM occ.oauth_connection_template_versions v
           WHERE v.template_id = $1 AND v.version = $2 AND v.grant_type = 'authorization_code'`,
          [templateId, version],
        )
      ).rows;
      return row === undefined ? undefined : immutableCopy(versionFromRow(row as Row));
    },
    lockConnectionTemplate: async (templateId) => {
      await client.query("SELECT id FROM occ.connection_templates WHERE id = $1 FOR UPDATE", [
        templateId,
      ]);
      // A concurrent editor may have committed a new current version while we waited.
      return (await selectTemplates("WHERE t.id = $1", [templateId]))[0];
    },
    createConnectionTemplate: async (template) => {
      await requireInitialized();
      // The current-version foreign key is deferred, so the template row goes in first.
      await client.query(
        `INSERT INTO occ.connection_templates (id, namespace_id, display_name, current_version, created_at, mode)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          template.id,
          template.namespaceId ?? null,
          template.displayName,
          template.current.version,
          template.createdAt,
          template.current.mode,
        ],
      );
      await insertVersion(client, template.current);
      return immutableCopy(template);
    },
    updateConnectionTemplate: async (templateId, changes) => {
      if (changes.version !== undefined) {
        await insertVersion(client, changes.version);
      }
      const updated = await client.query(
        `UPDATE occ.connection_templates
         SET display_name = COALESCE($2, display_name),
             current_version = COALESCE($3, current_version)
         WHERE id = $1`,
        [templateId, changes.displayName ?? null, changes.version?.version ?? null],
      );
      if (updated.rowCount !== 1) {
        return undefined;
      }
      return (await selectTemplates("WHERE t.id = $1", [templateId]))[0];
    },
    deleteConnectionTemplate: async (templateId) => {
      try {
        const deleted = await client.query(`DELETE FROM occ.connection_templates WHERE id = $1`, [
          templateId,
        ]);
        return deleted.rowCount === 1;
      } catch (error) {
        // Credential Sources, model providers and pending consent can reference the Template.
        if (
          error instanceof Error &&
          "code" in error &&
          (error.code === "23001" || error.code === "23503") &&
          "constraint" in error &&
          (error.constraint === "authentication_states_template_version" ||
            error.constraint === "model_provider_templates_connection_template_id_fkey" ||
            error.constraint === "credential_sources_connection_template_id_fkey" ||
            error.constraint === "credential_sources_oauth_template_version")
        ) {
          throw new ResourceStateConflictError("The connection template is in use.");
        }
        throw error;
      }
    },
  };
}
