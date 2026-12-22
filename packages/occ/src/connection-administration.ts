import {
  connectionValuesChanged,
  ConnectionTemplateValidationError,
  normalizeConnectionDestinations,
  isAuthorizationCodeTemplate,
  validateOAuthUrl,
  validateConnectionTemplateAuthorization,
  type AuditEvent,
  type ConnectionTemplate,
  type OAuthTemplateMetadata,
  type ConnectionTemplateSettings,
  type CreateConnectionTemplateInput,
  type UpdateConnectionTemplateInput,
  type McpAuthorizationMetadata,
  type OAuthClient,
  type OAuthRefreshAttempt,
} from "@openclaw-enterprise/contracts";

import type { ControllerAuthority } from "./controller-authority.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import { ResourceStateConflictError, ScopeViolationError } from "./errors.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import { lockNamespace } from "./resource-scope.ts";

type TemplateInput = Extract<
  CreateConnectionTemplateInput | UpdateConnectionTemplateInput,
  { mode: string }
>;
type OAuthInput = Extract<TemplateInput, { mode: "oauth" }>["oauthMetadata"];
type McpAuthentication = Extract<OAuthInput, { serverUrl: string }>;
type SharedMcpAuthentication = Extract<OAuthInput, { mcpServers: unknown }>;

export type DiscoverMcp = (serverUrl: string, issuer?: string) => Promise<McpAuthorizationMetadata>;

/** Code-only collaborator for issuer-owned endpoint validation and pinned token requests. */
export interface OAuthIssuerOperations {
  revalidate(
    template: OAuthTemplateMetadata & {
      readonly tokenEndpointAuthMethod: OAuthClient["tokenEndpointAuthMethod"];
    },
    signal: AbortSignal,
  ): Promise<void>;
  fetchToken(
    template: OAuthTemplateMetadata,
    request: { readonly init: RequestInit; readonly attempt: OAuthRefreshAttempt | undefined },
  ): Promise<Response>;
}

function authenticationMethod(template: TemplateInput | ConnectionTemplateSettings) {
  return template.mode === "oauth" ? template.oauthMetadata.grantType : template.mode;
}

async function effectiveConnectionTemplate(
  template: TemplateInput,
  discover: DiscoverMcp,
): Promise<ConnectionTemplateSettings> {
  if (template.mode !== "oauth") {
    return {
      mode: template.mode,
      destinations: normalizeConnectionDestinations(template.destinations, template.mode),
    };
  }
  try {
    if (!("destinations" in template)) {
      const input = template.oauthMetadata;
      return await ("mcpServers" in input
        ? sharedMcpTemplate(input, discover)
        : discoverTemplate(input, discover));
    }
    const input = template.oauthMetadata;
    const destinations = normalizeConnectionDestinations(template.destinations, input.setup);
    if (input.grantType === "jwt_bearer") {
      validateOAuthUrl("tokenUrl", input.tokenUrl);
      return { mode: "oauth", oauthMetadata: input, destinations };
    }
    const oauthMetadata = {
      ...input,
      configured: true,
      useSharedCallback: input.useSharedCallback === true,
      authorizationParameters: input.authorizationParameters ?? {},
    };
    validateConnectionTemplateAuthorization(oauthMetadata);
    return { mode: "oauth", oauthMetadata, destinations };
  } catch (error) {
    if (error instanceof ConnectionTemplateValidationError && error.field !== "destinations") {
      throw new ConnectionTemplateValidationError("oauthMetadata/" + error.field, error.message);
    }
    throw error;
  }
}

async function discoverTemplate(input: McpAuthentication, discover: DiscoverMcp) {
  const settings = {
    configured: true,
    scopes: [...input.scopes],
    authorizationParameters: input.authorizationParameters ?? {},
  };
  const observed = await discover(input.serverUrl, input.issuer);
  if (observed.issuer !== input.issuer || !observed.authorizationUrl || !observed.tokenUrl) {
    throw new ConnectionTemplateValidationError(
      "issuer",
      "Choose a verified issuer for this MCP server.",
    );
  }
  const offered = [...observed.requestedScopes, ...(observed.resourceScopes ?? [])];
  const allowed = new Set(offered.length ? offered : observed.supportedScopes);
  const supported = observed.supportedScopes && new Set(observed.supportedScopes);
  const configuredScopes = new Set(settings.scopes);
  if (
    configuredScopes.size &&
    observed.requestedScopes.some((scope) => !configuredScopes.has(scope))
  ) {
    throw new ConnectionTemplateValidationError(
      "scopes",
      "Include the scopes required by the MCP server or choose no template limit.",
    );
  }
  if (
    settings.scopes.some((scope) => !allowed.has(scope) || (supported && !supported.has(scope)))
  ) {
    throw new ConnectionTemplateValidationError(
      "scopes",
      "Choose only scopes advertised for this MCP resource.",
    );
  }
  const server = new URL(observed.serverUrl);
  const oauthMetadata = {
    ...settings,
    grantType: input.grantType,
    setup: input.setup,
    useSharedCallback: observed.authorizationResponseIssParameterSupported === true,
    issuer: observed.issuer,
    authorizationUrl: observed.authorizationUrl,
    tokenUrl: observed.tokenUrl,
    ...(observed.revocationUrl && { revocationUrl: observed.revocationUrl }),
    mcp: { serverUrl: observed.serverUrl, resource: observed.resource },
    observed,
  } satisfies OAuthTemplateMetadata;
  validateConnectionTemplateAuthorization(oauthMetadata);
  const destinations = normalizeConnectionDestinations(
    [{ host: server.hostname, port: Number(server.port || 443), path: server.pathname }],
    input.setup,
  );
  return { mode: "oauth" as const, oauthMetadata, destinations };
}

async function sharedMcpTemplate(
  input: SharedMcpAuthentication,
  discover: DiscoverMcp,
): Promise<ConnectionTemplateSettings> {
  const rows = input.mcpServers;
  // A query cannot distinguish two destinations on the credential proxy.
  const targets = new Set(rows.map(({ serverUrl }) => serverUrl.split("?", 1)[0]));
  if (
    rows.length < 2 ||
    rows.length > 16 ||
    rows.some((row) => !row.scopes.length) ||
    targets.size !== rows.length
  ) {
    throw new ConnectionTemplateValidationError(
      "mcpServers",
      "Choose distinct MCP destinations (host, port and path) and at least one scope per server.",
    );
  }
  // The administrator approves the exact recipients. Verify each resource and
  // its scopes independently before combining their OAuth settings.
  const servers = await Promise.all(
    rows.map(async (row, index) => {
      const values = await discoverTemplate(
        {
          grantType: input.grantType,
          setup: input.setup,
          issuer: input.issuer,
          serverUrl: row.serverUrl,
          scopes: row.scopes,
          authorizationParameters: input.authorizationParameters ?? {},
        },
        discover,
      ).catch((error: unknown) => {
        if (
          error instanceof ConnectionTemplateValidationError &&
          (error.field === "serverUrl" || error.field === "scopes")
        ) {
          throw new ConnectionTemplateValidationError(
            `mcpServers/${index}/${error.field}`,
            error.message,
          );
        }
        throw error;
      });
      if (
        values.oauthMetadata.mcp.serverUrl !== row.serverUrl ||
        row.scopes.some(
          (scope) =>
            !values.oauthMetadata.observed.requestedScopes.includes(scope) &&
            !values.oauthMetadata.observed.resourceScopes?.includes(scope),
        )
      ) {
        throw new ConnectionTemplateValidationError(
          "mcpServers",
          "Use the exact MCP server URL and scopes advertised by that resource.",
        );
      }
      return values;
    }),
  );
  const first = servers[0]!.oauthMetadata;
  if (
    servers.some(
      ({ oauthMetadata: server }) =>
        server.issuer !== first.issuer ||
        server.authorizationUrl !== first.authorizationUrl ||
        server.tokenUrl !== first.tokenUrl ||
        server.revocationUrl !== first.revocationUrl ||
        server.useSharedCallback !== first.useSharedCallback ||
        server.observed.tokenEndpointAuthMethods?.join(",") !==
          first.observed.tokenEndpointAuthMethods?.join(","),
    )
  ) {
    throw new ConnectionTemplateValidationError(
      "mcpServers",
      "These servers require separate OAuth connections.",
    );
  }
  return {
    destinations: normalizeConnectionDestinations(
      servers.flatMap((server) => server.destinations),
      input.setup,
    ),
    mode: "oauth",
    oauthMetadata: {
      ...first,
      scopes: [...new Set(servers.flatMap((server) => server.oauthMetadata.scopes))],
      mcpServers: servers.map(({ oauthMetadata: server }) => ({
        ...server.mcp,
        scopes: server.scopes,
        requestedScopes: server.observed.requestedScopes,
      })),
    },
  };
}

interface ConnectionAdministrationDependencies {
  readonly installationId: string;
  readonly transactions: Pick<ControllerTransactions, "read" | "transact">;
  readonly authority: Pick<ControllerAuthority, "authorize">;
  readonly timestamp: () => string;
}

export function createConnectionAdministration({
  installationId,
  transactions,
  authority,
  timestamp,
}: ConnectionAdministrationDependencies) {
  const { read, transact } = transactions;

  async function authorizeAdministration(principalId: string): Promise<void> {
    await authority.authorize(principalId, "administer", {
      kind: "installation",
      id: installationId,
    });
  }

  async function listConnectionTemplates(
    principalId: string,
  ): Promise<readonly Readonly<ConnectionTemplate>[]> {
    await authorizeAdministration(principalId);
    return read((state) => state.connectionTemplates.listConnectionTemplates());
  }

  async function getConnectionTemplate(
    principalId: string,
    templateId: string,
  ): Promise<Readonly<ConnectionTemplate>> {
    await authorizeAdministration(principalId);
    const template = await read((state) =>
      state.connectionTemplates.findConnectionTemplate(templateId),
    );
    if (!template) {
      throw new ScopeViolationError("The connection template does not exist.");
    }
    return template;
  }

  async function discoverConnectionTemplate(
    principalId: string,
    input: { serverUrl: string; issuer?: string },
    discover: DiscoverMcp,
  ) {
    await authorizeAdministration(principalId);
    return discover(input.serverUrl, input.issuer);
  }

  async function lockTemplateScope(state: PlatformUnitOfWork, namespaceId?: string) {
    if (
      namespaceId !== undefined &&
      (await lockNamespace(state, namespaceId)).status === "deleting"
    ) {
      throw new ResourceStateConflictError("The Namespace is being deleted.");
    }
  }

  async function createConnectionTemplate(
    principalId: string,
    input: CreateConnectionTemplateInput,
    discover: DiscoverMcp,
    audit?: (id: string) => AuditEvent,
    holdSession?: (unit: PlatformUnitOfWork) => Promise<void>,
  ): Promise<Readonly<ConnectionTemplate>> {
    await authorizeAdministration(principalId);
    const values = await effectiveConnectionTemplate(input, discover);
    return transact(async (state) => {
      await authorizeAdministration(principalId);
      await lockTemplateScope(state, input.namespaceId);
      const templateId = `ctp_${crypto.randomUUID()}`;
      const createdAt = timestamp();
      const template = await state.connectionTemplates.createConnectionTemplate({
        id: templateId,
        displayName: input.displayName,
        ...(input.namespaceId && { namespaceId: input.namespaceId }),
        createdAt,
        current: { ...values, templateId, version: 1, createdAt },
      });
      await holdSession?.(state);
      if (audit) {
        await state.audit.append(audit(templateId));
      }
      return template;
    });
  }

  async function updateConnectionTemplate(
    principalId: string,
    id: string,
    input: UpdateConnectionTemplateInput,
    discover: DiscoverMcp,
    audit?: AuditEvent,
    holdSession?: (unit: PlatformUnitOfWork) => Promise<void>,
  ) {
    // Resolve the exact authorized target and immutable authentication method before discovery.
    const template = await getConnectionTemplate(principalId, id);
    if ("mode" in input && authenticationMethod(template.current) !== authenticationMethod(input)) {
      throw new ResourceStateConflictError(
        "Create a new connection template to change its authentication method.",
      );
    }
    const values = "mode" in input ? await effectiveConnectionTemplate(input, discover) : undefined;
    return transact(async (state) => {
      await authorizeAdministration(principalId);
      const current = await state.connectionTemplates.lockConnectionTemplate(id);
      if (!current) {
        throw new ScopeViolationError("The connection template does not exist.");
      }
      if (
        "mode" in input &&
        input.mode === "oauth" &&
        (input.expectedVersion !== undefined ||
          "mcpServers" in input.oauthMetadata ||
          (isAuthorizationCodeTemplate(current.current) &&
            current.current.oauthMetadata.mcpServers)) &&
        input.expectedVersion !== current.current.version
      ) {
        throw new ResourceStateConflictError(
          "The Connection Template changed. Reload it before saving.",
        );
      }
      const version =
        values && connectionValuesChanged(current.current, values)
          ? {
              ...values,
              templateId: id,
              version: current.current.version + 1,
              createdAt: timestamp(),
            }
          : undefined;
      const updated = await state.connectionTemplates.updateConnectionTemplate(id, {
        ...(input.displayName !== undefined && { displayName: input.displayName }),
        ...(version && { version }),
      });
      if (!updated) {
        throw new ResourceStateConflictError("The template changed during the update.");
      }
      await holdSession?.(state);
      if (audit) {
        await state.audit.append(audit);
      }
      return updated;
    });
  }

  async function deleteConnectionTemplate(
    principalId: string,
    id: string,
    audit?: AuditEvent,
    holdSession?: (unit: PlatformUnitOfWork) => Promise<void>,
  ) {
    await transact(async (state) => {
      await authorizeAdministration(principalId);
      if (!(await state.connectionTemplates.deleteConnectionTemplate(id))) {
        throw new ScopeViolationError("The connection template does not exist.");
      }
      await holdSession?.(state);
      if (audit) {
        await state.audit.append(audit);
      }
    });
  }

  return {
    listConnectionTemplates,
    getConnectionTemplate,
    discoverConnectionTemplate,
    createConnectionTemplate,
    updateConnectionTemplate,
    deleteConnectionTemplate,
  };
}
