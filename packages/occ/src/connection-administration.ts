import {
  connectionValuesChanged,
  resolveInferenceGrant,
  type AdminConnectionTemplate,
  type InferenceConnectionTemplate,
  type InferenceTemplateValues,
  ConnectionTemplateValidationError,
  normalizeConnectionDestinations,
  normalizeStaticKeyDestinations,
  validateConnectionTemplateAuthorization,
  type AuditEvent,
  type ConnectionTemplateValues,
  type ConnectionTemplateSettings,
  type StaticKeyTemplateValues,
  type StandardHttpMethod,
  type McpAuthorizationMetadata,
  type OAuthClient,
  type OAuthRefreshAttempt,
} from "@openclaw-enterprise/contracts";

import type { ControllerAuthority } from "./controller-authority.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import { ResourceStateConflictError, ScopeViolationError } from "./errors.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import { lockNamespace } from "./resource-scope.ts";

interface OAuthTemplateSettings {
  readonly scopes: readonly string[];
  readonly authorizationParameters?: Readonly<Record<string, string>>;
}
type TemplateInput =
  | StaticKeyTemplateValues
  | {
      readonly mode: "mcp_discovery";
      readonly issuer: string;
      readonly authorizationParameters?: Readonly<Record<string, string>>;
      readonly mcpServers: readonly {
        readonly serverUrl: string;
        readonly scopes: readonly string[];
      }[];
    }
  | (OAuthTemplateSettings &
      (
        | {
            readonly mode: "manual";
            readonly useSharedCallback?: boolean;
            readonly issuer: string;
            readonly authorizationUrl: string;
            readonly tokenUrl: string;
            readonly revocationUrl?: string;
            readonly destinations: readonly {
              readonly host: string;
              readonly port?: number;
              readonly path?: string;
              readonly methods?: readonly StandardHttpMethod[];
            }[];
          }
        | { readonly mode: "mcp_discovery"; readonly serverUrl: string; readonly issuer: string }
      ));
export type CreateConnectionTemplateInput = (
  TemplateInput | (InferenceTemplateValues & { readonly namespaceId: string })
) & {
  readonly namespaceId?: string;
  readonly displayName: string;
};
export type UpdateConnectionTemplateInput =
  | { readonly displayName: string }
  | (TemplateInput & { readonly displayName?: string; readonly expectedVersion?: number });
export type DiscoverMcp = (serverUrl: string, issuer?: string) => Promise<McpAuthorizationMetadata>;

/** Code-only collaborator for issuer-owned endpoint validation and pinned token requests. */
export interface OAuthIssuerOperations {
  revalidate(
    template: ConnectionTemplateValues & {
      readonly tokenEndpointAuthMethod: OAuthClient["tokenEndpointAuthMethod"];
    },
    signal: AbortSignal,
  ): Promise<void>;
  fetchToken(
    template: ConnectionTemplateValues,
    request: { readonly init: RequestInit; readonly attempt: OAuthRefreshAttempt | undefined },
  ): Promise<Response>;
}

async function effectiveConnectionTemplate(
  input: TemplateInput,
  discover: DiscoverMcp,
): Promise<ConnectionTemplateSettings> {
  if (input.mode === "static") {
    return { mode: input.mode, destinations: normalizeStaticKeyDestinations(input.destinations) };
  }
  if ("mcpServers" in input) {
    return sharedMcpTemplate(input, discover);
  }
  const settings = {
    configured: true,
    scopes: [...input.scopes],
    authorizationParameters: input.authorizationParameters ?? {},
  };
  let values: ConnectionTemplateValues;
  if (input.mode === "manual") {
    values = {
      ...settings,
      mode: input.mode,
      useSharedCallback: input.useSharedCallback === true,
      issuer: input.issuer,
      authorizationUrl: input.authorizationUrl,
      tokenUrl: input.tokenUrl,
      ...(input.revocationUrl && { revocationUrl: input.revocationUrl }),
      destinations: normalizeConnectionDestinations(input.destinations, { allowMethods: true }),
    };
  } else {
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
    values = {
      ...settings,
      mode: input.mode,
      useSharedCallback: observed.authorizationResponseIssParameterSupported === true,
      issuer: observed.issuer,
      authorizationUrl: observed.authorizationUrl,
      tokenUrl: observed.tokenUrl,
      ...(observed.revocationUrl && { revocationUrl: observed.revocationUrl }),
      destinations: normalizeConnectionDestinations(
        [
          {
            host: server.hostname,
            port: Number(server.port || 443),
            path: server.pathname,
          },
        ],
        { allowMethods: false },
      ),
      mcp: { serverUrl: observed.serverUrl, resource: observed.resource },
      observed,
    };
  }
  validateConnectionTemplateAuthorization(values);
  return values;
}

async function sharedMcpTemplate(
  input: Extract<TemplateInput, { mcpServers: unknown }>,
  discover: DiscoverMcp,
): Promise<ConnectionTemplateValues> {
  const rows = input.mcpServers;
  if (
    rows.length < 2 ||
    rows.length > 16 ||
    rows.some((row) => !row.scopes.length) ||
    new Set(rows.map((row) => row.serverUrl)).size !== rows.length
  ) {
    throw new ConnectionTemplateValidationError(
      "mcpServers",
      "Choose distinct MCP servers and at least one scope per server.",
    );
  }
  const servers = await Promise.all(
    rows.map(async (row) => {
      const values = await effectiveConnectionTemplate(
        {
          mode: input.mode,
          issuer: input.issuer,
          serverUrl: row.serverUrl,
          scopes: row.scopes,
          authorizationParameters: input.authorizationParameters ?? {},
        },
        discover,
      );
      if (
        values.mode !== "mcp_discovery" ||
        !values.observed?.sharedGrantGroup ||
        values.mcp?.serverUrl !== row.serverUrl ||
        row.scopes.some((scope) => !values.observed?.resourceScopes?.includes(scope))
      ) {
        throw new ConnectionTemplateValidationError(
          "mcpServers",
          "This endpoint or scope requires a separate Connection Template.",
        );
      }
      return values;
    }),
  );
  const first = servers[0]!;
  if (
    servers.some(
      (server) =>
        server.observed?.sharedGrantGroup !== first.observed?.sharedGrantGroup ||
        server.issuer !== first.issuer ||
        server.authorizationUrl !== first.authorizationUrl ||
        server.tokenUrl !== first.tokenUrl ||
        server.revocationUrl !== first.revocationUrl ||
        server.useSharedCallback !== first.useSharedCallback ||
        server.observed?.tokenEndpointAuthMethods?.join(",") !==
          first.observed?.tokenEndpointAuthMethods?.join(","),
    )
  ) {
    throw new ConnectionTemplateValidationError(
      "mcpServers",
      "These servers require separate OAuth connections.",
    );
  }
  return {
    ...first,
    scopes: [...new Set(servers.flatMap((server) => server.scopes))],
    destinations: normalizeConnectionDestinations(
      servers.flatMap((server) => server.destinations),
      { allowMethods: false },
    ),
    mcpServers: servers.map((server) => ({
      ...server.mcp!,
      scopes: server.scopes,
      requestedScopes: server.observed!.requestedScopes,
    })),
  };
}

interface ConnectionAdministrationDependencies {
  readonly installationId: string;
  readonly transactions: Pick<ControllerTransactions, "read" | "transact">;
  readonly authority: Pick<ControllerAuthority, "authorize" | "holdAuthority">;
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
    mode?: "inference",
  ): Promise<readonly Readonly<AdminConnectionTemplate>[]> {
    await authorizeAdministration(principalId);
    if (mode === "inference") {
      return read((state) => state.connectionTemplates.listInferenceConnectionTemplates());
    }
    return read((state) => state.connectionTemplates.listConnectionTemplates());
  }

  async function getConnectionTemplate(
    principalId: string,
    templateId: string,
  ): Promise<Readonly<AdminConnectionTemplate>> {
    await authorizeAdministration(principalId);
    const template = await read(
      async ({ connectionTemplates }) =>
        (await connectionTemplates.findConnectionTemplate(templateId)) ??
        connectionTemplates.findInferenceConnectionTemplate(templateId),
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
  ): Promise<Readonly<AdminConnectionTemplate>> {
    await authorizeAdministration(principalId);
    if (input.mode === "inference") {
      return transact(
        async (state) => {
          await authority.holdAuthority(state);
          await authorizeAdministration(principalId);
          await holdSession?.(state);
          const { namespaceId, displayName, credentialClientId, scope, destinations } = input;
          if ((await lockNamespace(state, namespaceId)).status !== "ready") {
            throw new ResourceStateConflictError("The Namespace must be ready.");
          }
          const client = await state.credentialClients.lock(credentialClientId);
          const templateId = `ctp_${crypto.randomUUID()}`;
          const createdAt = timestamp();
          const template: InferenceConnectionTemplate = {
            id: templateId,
            namespaceId,
            displayName,
            createdAt,
            current: {
              mode: "inference",
              credentialClientId,
              scope,
              destinations,
              templateId,
              version: 1,
              createdAt,
            },
          };
          const grant =
            client &&
            resolveInferenceGrant(
              { namespaceId, credentialClientId, scope, templateId, templateVersion: 1 },
              client,
              template,
            );
          if (!grant) {
            throw new ResourceStateConflictError(
              "Choose a supported inference Client, scope and target in this Namespace.",
            );
          }
          await state.connectionTemplates.createInferenceConnectionTemplate(template, grant);
          if (audit) {
            await state.audit.append(audit(templateId));
          }
          return template;
        },
        { readCommitted: true },
      );
    }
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
    if (template.current.mode === "inference") {
      throw new ResourceStateConflictError(
        "Create a new Template to replace an inference approval.",
      );
    }
    if ("mode" in input && (template.current.mode === "static") !== (input.mode === "static")) {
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
        (input.expectedVersion !== undefined ||
          "mcpServers" in input ||
          (current.current.mode === "mcp_discovery" && current.current.mcpServers)) &&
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
    await transact(
      async (state) => {
        await authority.holdAuthority(state);
        await authorizeAdministration(principalId);
        if (!(await state.connectionTemplates.deleteConnectionTemplate(id))) {
          throw new ScopeViolationError("The connection template does not exist.");
        }
        await holdSession?.(state);
        if (audit) {
          await state.audit.append(audit);
        }
      },
      { readCommitted: true },
    );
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
