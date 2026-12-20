import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { iamPolicyOperation, type IAMPolicyOperations } from "./iam-policy-operations.ts";
import {
  ConnectionTemplateValidationError,
  isOAuthScopeToken,
  isAuthorizationCodeTemplate,
  isJwtBearerTemplate,
  type AuditEvent,
  type ConnectionTemplate,
  type IAMDriver,
  type OAuthAccountRef,
  type OAuthClient,
  type OAuthConnectionClient,
  type OAuthConnectionTemplateVersion,
  type OAuthCredentialSource,
  type Permission,
  type PluginDriver,
  type TokenServiceDriver,
} from "@openclaw-enterprise/contracts";
import { isNonEmptyString } from "@openclaw-enterprise/utils";
import { exchangeAuthorizationCode, startBrowserAuthorization } from "./browser-authorization.ts";
import {
  BrowserAuthorizationError,
  DependencyUnavailableError,
  NamespaceNotReadyError,
  ResourceConflictError,
  ResourceStateConflictError,
  ScopeViolationError,
} from "./errors.ts";
import type { StoredCredentialClient } from "./ports/credential-clients.ts";
import { clientMetadata, supportsClientRegistration } from "./credential-client-administration.ts";
import type { PlatformReadView } from "./ports/platform-read-view.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import type { ControllerAuthority } from "./controller-authority.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import type { OAuthIssuerOperations } from "./connection-administration.ts";
import {
  connectionCallbackPath,
  matchesOAuthTemplate,
  selectedMcpServers,
  matchesPluginTemplate,
} from "./oauth-template.ts";
import { exactNamespace, lockNamespace } from "./resource-scope.ts";

export interface StartNamespaceConnectionInput {
  readonly selectedScopes?: readonly string[];
  readonly sessionId: string;
  readonly namespaceId: string;
  readonly connectionTemplateId: string;
  readonly expectedTemplateVersion?: number;
  readonly oauthClientId: string;
  readonly publicOrigin: string;
}
export interface CompleteNamespaceConnectionInput {
  readonly redirectUri: string;
  readonly sessionId: string;
  readonly iss?: string;
  readonly state: string;
  readonly code?: string;
  readonly error?: string;
}
export const CONNECTION_OPERATION_TIMEOUT_MS = 30_000;

// A Driver can reserve an account before asking an external store to renew it.
// Publish that reservation only in the transaction that grants access and records consent.
export async function publishOAuthSource(
  state: PlatformUnitOfWork,
  source: Readonly<OAuthCredentialSource>,
): Promise<Readonly<OAuthCredentialSource>> {
  if (source.state === "ready") {
    return source;
  }
  const published = await state.credentialSources.markCredentialSourceReady(
    source.namespaceId,
    source.id,
  );
  if (
    published === undefined ||
    published.type !== "oauth2-refresh-token" ||
    !isDeepStrictEqual(published, { ...source, state: "ready" })
  ) {
    throw new ResourceStateConflictError("The OAuth registration changed before publication.");
  }
  return published;
}
const CONNECTION_SESSION_TTL_MS = 10 * 60 * 1000;
const connectionOwnerPermissions: readonly Permission[] = [
  { resourceKind: "credential_source", action: "read" },
  { resourceKind: "credential_source", action: "operate" },
];
function connectionConsentScopes(
  version: Readonly<OAuthConnectionTemplateVersion>,
  selection?: readonly string[],
): readonly string[] {
  if (version.oauthMetadata.setup === "manual" && version.oauthMetadata.scopes.length) {
    if (selection !== undefined) {
      throw new ConnectionTemplateValidationError(
        "selectedScopes",
        "This connection template uses fixed scopes.",
      );
    }
    return version.oauthMetadata.scopes;
  }
  const selected = selection ?? [];
  const configuredScopes = new Set(version.oauthMetadata.scopes);
  const requested = new Set(selected);
  const required =
    selectedMcpServers(version, selected)?.flatMap((server) => server.requestedScopes) ??
    version.oauthMetadata.observed?.requestedScopes ??
    [];
  if (
    (configuredScopes.size > 0 && requested.size === 0) ||
    requested.size !== selected.length ||
    selected.some(
      (scope) =>
        !isOAuthScopeToken(scope) || (configuredScopes.size > 0 && !configuredScopes.has(scope)),
    ) ||
    required.some((scope) => !requested.has(scope))
  ) {
    throw new ConnectionTemplateValidationError(
      "selectedScopes",
      "Include each scope required by the resource and choose valid scopes within any configured limit.",
    );
  }
  return selected;
}

function resourceIndicators(version: OAuthConnectionTemplateVersion, scopes: readonly string[]) {
  const servers = selectedMcpServers(version, scopes);
  if (servers) {
    if (!servers.length) {
      throw new BrowserAuthorizationError("grant_scope_mismatch", "fix_configuration");
    }
    return { resources: servers.map((server) => server.resource) };
  }
  return version.oauthMetadata.mcp ? { resource: version.oauthMetadata.mcp.resource } : {};
}

function browserAuthorizationRequest(
  version: Readonly<OAuthConnectionTemplateVersion>,
  client: Readonly<OAuthClient>,
  redirectUri: string,
  selectedScopes: readonly string[],
) {
  return {
    issuer: version.oauthMetadata.issuer,
    clientId: client.clientId,
    tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
    authorizationUrl: version.oauthMetadata.authorizationUrl,
    tokenUrl: version.oauthMetadata.tokenUrl,
    ...resourceIndicators(version, selectedScopes),
    scopes: selectedScopes,
    authorizationParameters: version.oauthMetadata.authorizationParameters,
    redirectUri,
  };
}

export interface PluginTemplateFilter {
  readonly pluginId: string;
  readonly slotId: string;
}

interface OAuthConsentDependencies
  extends
    Pick<ControllerAuthority, "authorize" | "authorizationDecision">,
    Pick<ControllerTransactions, "read" | "transact"> {
  readonly installationId: string;
  readonly pluginDrivers: () => readonly PluginDriver[];
  readonly holdNamespaceAuthority: IAMPolicyOperations["holdNamespaceAuthority"];
  readonly iamPolicyDriver: (
    method: "createNamespaceAccessBinding" | "createNamespaceRole",
  ) => IAMDriver;
  readonly hasTokenService: () => boolean;
  readonly selectedTokenServiceDriver: () => TokenServiceDriver;
  readonly currentTokenServiceInstanceId: () => string;
  readonly oauthIssuer: OAuthIssuerOperations | undefined;
  readonly withOAuthClientSecret: <T>(
    client: Readonly<OAuthClient>,
    use: (value: string | undefined) => Promise<T>,
  ) => Promise<T>;
  readonly timestamp: () => string;
}
export function createOAuthConsent(deps: OAuthConsentDependencies) {
  const authorizeCreate = (principalId: string, namespaceId: string) =>
    deps.authorize(principalId, "create", {
      kind: "credential_source",
      id: namespaceId,
      namespaceId,
    });
  async function listUsableConnectionTemplates(
    principalId: string,
    namespaceId: string,
    slot?: PluginTemplateFilter,
  ): Promise<readonly Readonly<ConnectionTemplate>[]> {
    await authorizeCreate(principalId, namespaceId);
    return deps.read(async (state) => {
      await exactNamespace(state, namespaceId);
      if (!deps.hasTokenService()) {
        return [];
      }
      const { sourceRegistrationTypes } = deps.selectedTokenServiceDriver();
      const templates = await state.connectionTemplates.listConnectionTemplates();
      const visible = templates.filter(
        ({ namespaceId: scope, current }) =>
          (scope === undefined || scope === namespaceId) &&
          // TODO: Offer signing Templates when Source enrollment accepts a signing Client.
          !isJwtBearerTemplate(current) &&
          sourceRegistrationTypes.includes(
            current.mode === "oauth" ? "oauth2-refresh-token" : current.mode,
          ),
      );
      if (!slot) {
        // This is the Source creation picker, not the catalog of usable providers.
        if (visible.some((t) => t.current.mode === "gcp-workload-identity")) {
          const { decision } = await deps.authorizationDecision(principalId, "administer", {
            kind: "installation",
            id: deps.installationId,
          });
          if (!decision.allowed) {
            return visible.filter((t) => t.current.mode !== "gcp-workload-identity");
          }
        }
        return visible;
      }
      const requirements = deps
        .pluginDrivers()
        .map((driver) => driver.credentials?.credentialRequests?.(slot.pluginId, slot.slotId))
        .filter((requests) => requests !== undefined);
      const [match] = requirements;
      if (!match || requirements.length !== 1) {
        return [];
      }
      return visible.filter(({ current }) => matchesPluginTemplate(match, current));
    });
  }
  async function listEligibleOAuthClients(
    principalId: string,
    namespaceId: string,
    connectionTemplateId: string,
  ): Promise<readonly Readonly<OAuthClient>[]> {
    await authorizeCreate(principalId, namespaceId);
    return deps.read(async (state) => {
      await exactNamespace(state, namespaceId);
      const template = await state.connectionTemplates.findConnectionTemplate(connectionTemplateId);
      if (
        !template ||
        (template.namespaceId !== undefined && template.namespaceId !== namespaceId)
      ) {
        throw new ScopeViolationError("The connection template does not exist.");
      }
      if (!isAuthorizationCodeTemplate(template.current)) {
        throw new ResourceStateConflictError(
          "Choose an authorization code Template to connect an account.",
        );
      }
      const version = template.current;
      const owner = deps.selectedTokenServiceDriver();
      const instanceId = deps.currentTokenServiceInstanceId();
      return (await state.credentialClients.list())
        .filter(
          (client): client is Extract<typeof client, { kind: "oauth2" }> =>
            client.kind === "oauth2" &&
            matchesConnection(client, namespaceId, version, owner, instanceId),
        )
        .map((client) => clientMetadata(client));
    });
  }
  async function startNamespaceConnection(
    principalId: string,
    input: StartNamespaceConnectionInput,
    audit?: () => AuditEvent,
  ) {
    await authorizeCreate(principalId, input.namespaceId);
    const owner = deps.selectedTokenServiceDriver();
    return deps.transact(async (state) => {
      const namespace = await lockNamespace(state, input.namespaceId);
      if (namespace.status !== "ready") {
        throw new NamespaceNotReadyError();
      }
      const template = await state.connectionTemplates.lockConnectionTemplate(
        input.connectionTemplateId,
      );
      if (
        !template ||
        (template.namespaceId !== undefined && template.namespaceId !== input.namespaceId)
      ) {
        throw new ScopeViolationError("The connection template does not exist.");
      }
      const version = template.current;
      if (!isAuthorizationCodeTemplate(version)) {
        throw new ResourceStateConflictError(
          "Only authorization code Templates can start OAuth consent.",
        );
      }
      // The picker checked the displayed endpoints. Pin that decision under the Template lock.
      if (
        (version.oauthMetadata.mcpServers || input.expectedTemplateVersion !== undefined) &&
        input.expectedTemplateVersion !== version.version
      ) {
        throw new ResourceStateConflictError(
          "The connection template changed. Refresh the templates and try again.",
        );
      }
      const selectedScopes = connectionConsentScopes(version, input.selectedScopes);
      // Native renewal has one string per OAuth parameter. It cannot repeat resource.
      if (
        (selectedMcpServers(version, selectedScopes)?.length ?? 0) > 1 &&
        owner.implementation === "openshell/token-service"
      ) {
        throw new ConnectionTemplateValidationError(
          "selectedScopes",
          "Choose one service per connection with native OpenShell TokenService.",
        );
      }
      const client = await connectionClientForVersion(
        state,
        input.namespaceId,
        version,
        input.oauthClientId,
      );
      await connectionOwnerPolicy(state, input.namespaceId);
      const redirectUri = input.publicOrigin + connectionCallbackPath(version.oauthMetadata);
      const started = startBrowserAuthorization(
        browserAuthorizationRequest(version, client, redirectUri, selectedScopes),
      );
      const createdAt = deps.timestamp();
      const expiresAt = new Date(Date.parse(createdAt) + CONNECTION_SESSION_TTL_MS).toISOString();
      await state.authenticationStates.create({
        kind: "oauth_connection",
        id: createHash("sha256").update(started.state).digest("hex"),
        namespaceId: input.namespaceId,
        sessionId: input.sessionId,
        redirectUri,
        selectedScopes,
        pkceVerifier: started.pkceVerifier,
        actorId: principalId,
        connectionTemplateId: template.id,
        connectionTemplateVersion: version.version,
        oauthClientId: client.id,
        createdAt,
        expiresAt,
      });
      if (audit) {
        await state.audit.append(audit());
      }
      return { authorizationUrl: started.authorizationUrl, expiresAt };
    });
  }
  async function expireAuthenticationStates(limit: number): Promise<void> {
    await deps.transact((state) => state.authenticationStates.expire(deps.timestamp(), limit));
  }
  async function completeNamespaceConnection(
    principalId: string,
    input: CompleteNamespaceConnectionInput,
    audit?: (source: Readonly<OAuthCredentialSource>) => AuditEvent,
    holdSession?: (unit: PlatformUnitOfWork) => Promise<void>,
  ): Promise<Readonly<OAuthCredentialSource>> {
    if (!isNonEmptyString(input.state)) {
      throw new BrowserAuthorizationError("missing_state", "retry");
    }
    const session = await deps.transact((state) =>
      state.authenticationStates.consumeOAuth(
        createHash("sha256").update(input.state).digest("hex"),
        principalId,
        input.sessionId,
        deps.timestamp(),
      ),
    );
    if (!session) {
      throw new BrowserAuthorizationError("unknown_session", "retry");
    }
    try {
      await authorizeCreate(principalId, session.namespaceId);
      const { version, client } = await deps.transact(async (state) => {
        await holdSession?.(state);
        const namespace = await lockNamespace(state, session.namespaceId);
        if (namespace.status !== "ready") {
          throw new NamespaceNotReadyError();
        }
        const template = await state.connectionTemplates.findConnectionTemplate(
          session.connectionTemplateId,
        );
        if (
          !template ||
          (template.namespaceId !== undefined && template.namespaceId !== session.namespaceId)
        ) {
          throw new ScopeViolationError(
            "The connection template is unavailable in this Namespace.",
          );
        }
        const version = await state.connectionTemplates.findOAuthConnectionTemplateVersion(
          session.connectionTemplateId,
          session.connectionTemplateVersion,
        );
        if (input.redirectUri !== session.redirectUri) {
          throw new BrowserAuthorizationError("callback_mismatch", "fix_configuration");
        }
        if (!version || (input.iss !== undefined && input.iss !== version.oauthMetadata.issuer)) {
          throw new BrowserAuthorizationError("issuer_mismatch", "fix_configuration");
        }
        if (version.oauthMetadata.useSharedCallback && input.iss === undefined) {
          throw new BrowserAuthorizationError("issuer_required", "fix_configuration");
        }
        if (input.error !== undefined || !isNonEmptyString(input.code)) {
          throw new BrowserAuthorizationError(
            input.error === "access_denied" ? "consent_denied" : "provider_error",
            "retry",
          );
        }
        await connectionOwnerPolicy(state, session.namespaceId);
        return {
          version,
          client: await connectionClientForVersion(
            state,
            session.namespaceId,
            version,
            session.oauthClientId,
          ),
        };
      });
      const owner = deps.selectedTokenServiceDriver();
      const tokenServiceInstanceId = deps.currentTokenServiceInstanceId();
      const signal = AbortSignal.timeout(CONNECTION_OPERATION_TIMEOUT_MS);
      const issuer = requireIssuer();
      if (version.oauthMetadata.setup === "mcp_discovery") {
        await issuer.revalidate(
          { ...version.oauthMetadata, tokenEndpointAuthMethod: client.tokenEndpointAuthMethod },
          signal,
        );
      }
      const grant = await deps.withOAuthClientSecret(client, (secret) =>
        exchangeAuthorizationCode(
          browserAuthorizationRequest(version, client, session.redirectUri, session.selectedScopes),
          session.pkceVerifier,
          input.code!,
          secret,
          signal,
          (init) => issuer.fetchToken(version.oauthMetadata, { init, attempt: undefined }),
        ),
      );
      // A shared bearer would carry any additional permissions to every selected
      // destination. Do not activate a different grant after partial or broader consent.
      if (
        version.oauthMetadata.mcpServers &&
        session.selectedScopes.length &&
        (grant.grantedScopes.length !== session.selectedScopes.length ||
          grant.grantedScopes.some((scope) => !session.selectedScopes.includes(scope)))
      ) {
        throw new BrowserAuthorizationError("grant_scope_mismatch", "fix_configuration");
      }
      const source = await owner.createSource(
        {
          type: "oauth2-refresh-token",
          namespaceId: session.namespaceId,
          name: `Connection ${randomUUID()}`,
          connectionTemplateId: session.connectionTemplateId,
          credentialClientId: client.id,
          consent: {
            kind: "connection_template",
            version: session.connectionTemplateVersion,
            ownerPrincipalId: principalId,
          },
          grant,
        },
        signal,
      );
      if (
        source.type !== "oauth2-refresh-token" ||
        (source.state !== "ready" && source.state !== "registering") ||
        source.tokenServiceInstanceId !== tokenServiceInstanceId ||
        source.namespaceId !== session.namespaceId ||
        source.consent.kind !== "connection_template" ||
        source.connectionTemplateId !== session.connectionTemplateId ||
        source.consent.version !== session.connectionTemplateVersion ||
        source.credentialClientId !== client.id ||
        source.consent.ownerPrincipalId !== principalId ||
        !isDeepStrictEqual(source.consent.requestedScopes, session.selectedScopes) ||
        !isDeepStrictEqual(source.consent.grantedScopes, grant.grantedScopes)
      ) {
        throw new ResourceStateConflictError("TokenService returned an invalid OAuth Source.");
      }
      return await deps.transact(async (state) => {
        // Access may have changed while the issuer and the Driver were enrolling the account.
        if (source.state === "registering") {
          if (!audit) {
            throw new ResourceStateConflictError("Source creation requires audit evidence.");
          }
          await holdSession?.(state);
          const namespace = await deps.holdNamespaceAuthority(
            state,
            principalId,
            session.namespaceId,
          );
          if (namespace.status !== "ready") {
            throw new NamespaceNotReadyError();
          }
          await authorizeCreate(principalId, session.namespaceId);
        }
        const published = await publishOAuthSource(state, source);
        await grantConnectionOwner(state, published.namespaceId, principalId, published.id);
        if (audit) {
          await state.audit.append(audit(published));
        }
        return published;
      });
    } finally {
      await deps.transact((state) => state.authenticationStates.releaseOAuth(session.id));
    }
  }
  async function resolveConnectionClient(
    ref: OAuthAccountRef,
    registrationSource?: Readonly<OAuthCredentialSource>,
  ): Promise<OAuthConnectionClient> {
    const { version, client, requestedScopes } = await deps.read(async (view) => {
      const source =
        registrationSource ??
        (await view.credentialSources.findCredentialSource(ref.namespaceId, ref.sourceId));
      if (
        source === undefined ||
        source.type !== "oauth2-refresh-token" ||
        source.id !== ref.sourceId ||
        source.namespaceId !== ref.namespaceId ||
        source.consent.revocationRequestedBy !== undefined ||
        source.consent.kind !== "connection_template"
      ) {
        throw new BrowserAuthorizationError("client_unavailable", "fix_configuration");
      }
      if (source.connectionTemplateId === undefined) {
        throw new BrowserAuthorizationError("client_unavailable", "fix_configuration");
      }
      const version = await view.connectionTemplates.findOAuthConnectionTemplateVersion(
        source.connectionTemplateId,
        source.consent.version,
      );
      if (!version) {
        throw new BrowserAuthorizationError("client_unavailable", "fix_configuration");
      }
      const client = await connectionClientForVersion(
        view,
        ref.namespaceId,
        version,
        source.credentialClientId,
      );
      return { version, client, requestedScopes: source.consent.requestedScopes };
    });
    const issuer = requireIssuer();
    return {
      registration: {
        issuer: client.issuer,
        clientId: client.clientId,
        tokenUrl: version.oauthMetadata.tokenUrl,
        tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
        ...resourceIndicators(version, requestedScopes),
      },
      ...(client.tokenEndpointAuthMethod !== "none" && {
        readSecret: (signal: AbortSignal) =>
          deps.withOAuthClientSecret(client, async (value) => {
            signal.throwIfAborted();
            if (value === undefined) {
              throw new BrowserAuthorizationError("client_unavailable", "fix_configuration");
            }
            return value;
          }),
      }),
      fetchToken: (request) => issuer.fetchToken(version.oauthMetadata, request),
    };
  }

  function requireIssuer(): OAuthIssuerOperations {
    if (!deps.oauthIssuer) {
      throw new DependencyUnavailableError("OAuth issuer validation is unavailable.");
    }
    return deps.oauthIssuer;
  }
  function matchesConnection(
    client: Extract<StoredCredentialClient, { kind: "oauth2" }>,
    namespaceId: string,
    version: OAuthConnectionTemplateVersion,
    owner: TokenServiceDriver,
    instanceId: string,
  ): boolean {
    const expectedOwner = client.tokenEndpointAuthMethod === "none" ? undefined : instanceId;
    return (
      (client.namespaceId === undefined || client.namespaceId === namespaceId) &&
      owner.sourceRegistrationTypes.includes("oauth2-refresh-token") &&
      supportsClientRegistration(owner, client) &&
      client.tokenServiceInstanceId === expectedOwner &&
      matchesOAuthTemplate(client, version)
    );
  }

  async function connectionClientForVersion(
    view: PlatformReadView,
    namespaceId: string,
    version: OAuthConnectionTemplateVersion,
    clientId: string,
  ): Promise<Readonly<OAuthClient>> {
    const client = await view.credentialClients.find(clientId);
    if (
      !client ||
      client.kind !== "oauth2" ||
      !matchesConnection(
        client,
        namespaceId,
        version,
        deps.selectedTokenServiceDriver(),
        deps.currentTokenServiceInstanceId(),
      )
    ) {
      throw new BrowserAuthorizationError("client_unavailable", "fix_configuration");
    }
    return clientMetadata(client);
  }

  async function connectionOwnerPolicy(
    state: Pick<PlatformReadView, "iamPolicy">,
    namespaceId: string,
  ) {
    const bindingDriver = deps.iamPolicyDriver("createNamespaceAccessBinding");
    if (bindingDriver.namespacePolicyTransaction !== "platform-unit-of-work") {
      throw new DependencyUnavailableError(
        "The IAM Driver cannot grant connection access transactionally.",
      );
    }
    const roleId = `role_${namespaceId}_connection_owner`;
    const role = await state.iamPolicy.getRole(namespaceId, roleId);
    if (
      role !== undefined &&
      (role.namespaceId !== namespaceId ||
        role.permissions.length !== connectionOwnerPermissions.length ||
        !connectionOwnerPermissions.every((required) =>
          role.permissions.some((existing) => isDeepStrictEqual(existing, required)),
        ))
    ) {
      throw new ResourceConflictError(
        "The connected account owner Role requires exactly credential source read and operate.",
      );
    }
    const roleDriver = role === undefined ? deps.iamPolicyDriver("createNamespaceRole") : undefined;
    return { bindingDriver, roleDriver, roleId };
  }

  async function grantConnectionOwner(
    state: PlatformUnitOfWork,
    namespaceId: string,
    principalId: string,
    sourceId: string,
  ): Promise<void> {
    const { bindingDriver, roleDriver, roleId } = await connectionOwnerPolicy(state, namespaceId);
    if (roleDriver !== undefined) {
      await iamPolicyOperation(() =>
        roleDriver.createNamespaceRole!(
          { policy: state.iamPolicy },
          {
            id: roleId,
            namespaceId,
            name: "Connected account owner",
            permissions: connectionOwnerPermissions,
          },
        ),
      );
    }
    await iamPolicyOperation(() =>
      bindingDriver.createNamespaceAccessBinding!(
        { policy: state.iamPolicy },
        {
          id: `binding_${sourceId}_connection_owner`,
          namespaceId,
          subjectKind: "identity",
          subjectId: principalId,
          roleId,
          resourceKind: "credential_source",
          resourceId: sourceId,
        },
      ),
    );
  }

  return {
    listUsableConnectionTemplates,
    listEligibleOAuthClients,
    startNamespaceConnection,
    expireAuthenticationStates,
    completeNamespaceConnection,
    resolveConnectionClient,
  };
}
