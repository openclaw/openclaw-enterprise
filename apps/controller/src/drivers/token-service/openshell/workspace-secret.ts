import { isDeepStrictEqual } from "node:util";

import type {
  CredentialClientRecoveryMode,
  CredentialClientSecretInstance,
  CredentialClientSecretRegistration,
  JwtBearerClientSecretInstance,
  Namespace,
  OAuthClientSecretInstance,
} from "@openclaw-enterprise/contracts";
import {
  ClientRegistrationRefusedError,
  DependencyUnavailableError,
  ResourceStateConflictError,
  TokenServiceSourceInputError,
} from "@openclaw-enterprise/occ";
import { sha256Hex } from "@openclaw-enterprise/utils";

import {
  MANAGED_BY,
  MANAGED_BY_LABEL,
  ownedOpenShellWorkspace,
  type OpenShellGateway,
} from "../../../backends/openshell/backend.ts";
import {
  JWT_BEARER_STRATEGY,
  OpenShellSecretCreateRefusedError,
  type OpenShellProviderRefreshConfig,
  type OpenShellGatewayClient,
  type OpenShellSecretClient,
  type OpenShellWorkspaceSecret,
} from "../../../backends/openshell/gateway-client.ts";
import {
  issueJwtBearerToken,
  jwtBearerAuthority,
  jwtBearerSigningKey,
  validateJwtBearerSettings,
} from "../../../connections/jwt-bearer-issuer.ts";
import type { GitHubSigningClient } from "../../../connections/github-app-issuer.ts";

type ObservedSecret = { observedRef: Readonly<Record<string, string>> };
type SecretRecoveryResult = "removed" | "pending" | ObservedSecret;

interface Workspace {
  readonly client: OpenShellGatewayClient;
  readonly workspace: string;
  readonly workspaceId: string;
}

interface Options {
  readonly driverId: string;
  readonly tokenServiceInstanceId: string;
  readonly gateway: OpenShellGateway;
  readonly checkStore: (signal: AbortSignal) => Promise<void>;
  readonly signGitHubApp: (appId: string, key: string) => string;
  readonly workspaceFor: (
    namespace: Readonly<Namespace>,
    signal: AbortSignal,
    expectedId?: string,
  ) => Promise<Workspace>;
}

/** OpenShell counts encoded bytes. Preserve the value exactly, including PEM line breaks. */
export function isWorkspaceSecretValue(value: string): boolean {
  return value.length > 0 && value.isWellFormed() && Buffer.byteLength(value, "utf8") <= 8192;
}

function requireSecretManagement(
  client: OpenShellGatewayClient,
): asserts client is OpenShellGatewayClient & Omit<OpenShellSecretClient, "revealSecret"> {
  if (!client.createSecret || !client.getSecret || !client.updateSecret || !client.deleteSecret) {
    throw new DependencyUnavailableError(
      "The Gateway does not support Workspace Secret management.",
    );
  }
}

async function workspaceSecrets(
  client: OpenShellGatewayClient,
  workspace: string,
  signal: AbortSignal,
) {
  requireSecretManagement(client);
  if (!client.hasNoWorkspaceMembers) {
    throw new DependencyUnavailableError("The Gateway cannot check Workspace membership.");
  }
  if (!(await client.hasNoWorkspaceMembers(workspace, signal))) {
    throw new ResourceStateConflictError(
      "Native Secret custody requires a Workspace with no explicit members.",
    );
  }
  return client;
}

function secretEndpointDigest(endpoints: readonly string[]): string {
  return sha256Hex(JSON.stringify(endpoints));
}

function requireMatchingSecret(
  placed: {
    readonly workspace: string;
    readonly name: string;
    readonly labels: Readonly<Record<string, string>>;
    readonly endpoints: string;
  },
  secret: OpenShellWorkspaceSecret | undefined,
  expectedId?: string,
) {
  if (
    !secret ||
    (expectedId && secret.id !== expectedId) ||
    secret.workspace !== placed.workspace ||
    secret.name !== placed.name ||
    !isDeepStrictEqual(secret.labels, placed.labels) ||
    secretEndpointDigest(secret.allowedEndpoints) !== placed.endpoints
  ) {
    throw new ResourceStateConflictError(
      "The Workspace Secret no longer matches its registration.",
    );
  }
  return secret;
}

function conflict(): never {
  throw new ResourceStateConflictError(
    "The registered Client does not match its original OpenShell Workspace or Secret.",
  );
}

/** Reject any URL the Gateway would change, collapse or refuse before reserving a write. */
function checkedEndpoints(client: CredentialClientSecretRegistration) {
  const urls = [...client.allowedTokenUrls].sort();
  if (
    urls.length < 1 ||
    urls.length > 16 ||
    new Set(urls).size !== urls.length ||
    urls.some((value) => {
      const url = URL.parse(value);
      return (
        !url ||
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        /[?#^]/u.test(value) ||
        url.href !== value ||
        Buffer.byteLength(value) > 2048
      );
    })
  ) {
    throw new TokenServiceSourceInputError(
      "OpenShell accepts up to 16 distinct canonical HTTPS token URLs without queries.",
      "client_endpoints_invalid",
    );
  }
  if (client.kind === "oauth2-signing") {
    validateNativeJwtGrant(client);
    if (urls.length !== 1 || urls[0] !== client.template.oauthMetadata.tokenUrl) {
      throw new TokenServiceSourceInputError(
        "The signing Client must approve only the Template token URL.",
      );
    }
  }
  return urls;
}

/** Reject bad keys before OCC reserves the Workspace Secret name. */
function checkedRegistration(client: CredentialClientSecretRegistration, value: string) {
  const endpoints = checkedEndpoints(client);
  if (client.kind === "oauth2-signing") {
    jwtBearerSigningKey(value);
  }
  return endpoints;
}

/** The Gateway names this strategy after Google but uses the profile's exact token URL. */
function validateNativeJwtGrant(client: JwtBearerClientSecretInstance) {
  validateJwtBearerSettings(client);
  const {
    template: { oauthMetadata },
    issuer,
    subject,
  } = client;
  if (
    oauthMetadata.audience !== oauthMetadata.tokenUrl ||
    oauthMetadata.scopePlacement !== "jwt" ||
    !oauthMetadata.scopes.length ||
    client.keyId !== undefined ||
    issuer.trim() !== issuer ||
    subject?.trim() !== subject
  ) {
    throw new TokenServiceSourceInputError(
      "OpenShell requires the token URL as audience, scopes in the JWT, no key ID and unpadded identity values.",
      "jwt_bearer_unsupported",
    );
  }
}

function registration(client: CredentialClientSecretInstance) {
  const { workspace, workspaceId, endpoints } = client.registrationRef ?? {};
  if (!workspace || !workspaceId || !endpoints) {
    conflict();
  }
  return { workspace, workspaceId, endpoints };
}

function secretName(client: CredentialClientSecretInstance) {
  return "oce-client-" + sha256Hex(client.id, 48);
}

function receipt(client: CredentialClientSecretInstance) {
  const registered = registration(client);
  if (client.backendRef?.workspaceId !== registered.workspaceId || !client.backendRef.secretId) {
    conflict();
  }
  return client.backendRef.secretId;
}

/**
 * OCC serializes the Client's operations with its durable row lock. Only this Installation
 * may administer the Workspace. Names are never reused, and a late rotation also needs the
 * version it read. An uncertain create remains reserved until removal can be proved.
 */
export class OpenShellClientSecrets {
  private readonly options: Options;
  constructor(options: Options) {
    this.options = options;
  }

  private owner(client: CredentialClientSecretInstance) {
    if (
      !client.namespaceId ||
      client.tokenServiceInstanceId !== this.options.tokenServiceInstanceId ||
      !client.id
    ) {
      conflict();
    }
    return client.namespaceId;
  }

  async prepare(
    client: CredentialClientSecretRegistration,
    value: string,
    signal: AbortSignal,
    namespace?: Readonly<Namespace>,
  ) {
    const endpoints = checkedRegistration(client, value);
    if (
      !namespace ||
      namespace.id !== this.owner(client) ||
      namespace.status !== "ready" ||
      namespace.existingNamespace !== undefined
    ) {
      throw new ResourceStateConflictError(
        "Native Clients require a dedicated Namespace with a non-reusable Workspace name.",
      );
    }
    const placed = await this.options.workspaceFor(namespace, signal);
    await workspaceSecrets(placed.client, placed.workspace, signal);
    // The Gateway signs JWT grants without revealing the stored key to OCC.
    if (client.kind !== "oauth2-signing") {
      this.operator(placed.workspace);
    }
    return {
      workspace: placed.workspace,
      workspaceId: placed.workspaceId,
      endpoints: secretEndpointDigest(endpoints),
    };
  }

  private operator(workspace: string) {
    const operator = this.options.gateway.credentialClientForNamespace(workspace);
    if (!operator.revealSecret) {
      throw new DependencyUnavailableError(
        "Client custody requires OpenShell operator Secret access.",
      );
    }
    return operator.revealSecret.bind(operator);
  }

  private async locate(
    client: CredentialClientSecretInstance,
    gateway: OpenShellGatewayClient,
    signal: AbortSignal,
  ) {
    const namespaceId = this.owner(client);
    const { workspace, endpoints } = registration(client);
    const secrets = await workspaceSecrets(gateway, workspace, signal);
    return {
      workspace,
      endpoints,
      secrets,
      name: secretName(client),
      labels: {
        [MANAGED_BY_LABEL]: MANAGED_BY,
        "openclaw.dev/namespace-id": namespaceId,
        "openclaw.dev/token-service": this.options.driverId,
        "openclaw.dev/client-id": client.id,
        "openclaw.dev/client-purpose": client.kind,
        "openclaw.dev/client-owner": sha256Hex(
          JSON.stringify([
            client.tokenServiceInstanceId,
            client.kind === "github-app" ? client.appId : client.issuer,
            ...(client.kind === "oauth2-signing" ? [jwtBearerAuthority(client)] : []),
          ]),
          48,
        ),
      },
    };
  }

  // Use the original placement after reservation. This also avoids acquiring a
  // second database connection while OCC holds the Client lock.
  private async originalWorkspace(client: CredentialClientSecretInstance, signal: AbortSignal) {
    const namespaceId = this.owner(client);
    const { workspace, workspaceId } = registration(client);
    await this.options.checkStore(signal);
    const gateway = this.options.gateway.clientForNamespace(workspace);
    const found = await gateway.getWorkspace(workspace, signal);
    if (!found) {
      return;
    }
    const owned = ownedOpenShellWorkspace(found, workspace, namespaceId, workspaceId);
    if (!owned) {
      conflict();
    }
    return { gateway, active: owned.active };
  }

  private async live(client: CredentialClientSecretInstance, signal: AbortSignal) {
    const placed = await this.originalWorkspace(client, signal);
    if (!placed?.active) {
      conflict();
    }
    return this.locate(client, placed.gateway, signal);
  }

  async register(client: CredentialClientSecretRegistration, value: string, signal: AbortSignal) {
    const endpoints = checkedRegistration(client, value);
    if (client.backendRef || secretEndpointDigest(endpoints) !== registration(client).endpoints) {
      conflict();
    }
    // Rechecking the Workspace only reads metadata. A failure here proves this
    // attempt made no write. Keep all uncertainty once createSecret starts.
    const placed = await this.live(client, signal).catch(() => {
      throw new ClientRegistrationRefusedError();
    });
    const created = await placed.secrets
      .createSecret(placed.workspace, placed.name, value, endpoints, placed.labels, signal)
      .catch((error: unknown) => {
        if (error instanceof OpenShellSecretCreateRefusedError) {
          throw new ClientRegistrationRefusedError();
        }
        throw error;
      });
    requireMatchingSecret(placed, created);
    return { workspaceId: registration(client).workspaceId, secretId: created.id };
  }

  private async current(client: CredentialClientSecretInstance, signal: AbortSignal) {
    const id = receipt(client);
    const placed = await this.live(client, signal);
    const secret = requireMatchingSecret(
      placed,
      await placed.secrets.getSecret(placed.workspace, placed.name, signal),
      id,
    );
    return { ...placed, secret };
  }

  /** The caller holds the Client row lock until the Gateway binds the Secret by ID. */
  async reference(
    client: CredentialClientSecretInstance,
    workspace: string,
    endpoint: string,
    signal: AbortSignal,
  ) {
    const placed = await this.current(client, signal);
    if (placed.workspace !== workspace || !placed.secret.allowedEndpoints.includes(endpoint)) {
      conflict();
    }
    return placed.name;
  }

  async jwtRefresh(client: JwtBearerClientSecretInstance, workspace: string, signal: AbortSignal) {
    validateNativeJwtGrant(client);
    const {
      template: { oauthMetadata },
      issuer,
      subject,
    } = client;
    const name = await this.reference(client, workspace, oauthMetadata.tokenUrl, signal);
    return {
      strategy: JWT_BEARER_STRATEGY,
      tokenUrl: oauthMetadata.tokenUrl,
      scopes: oauthMetadata.scopes,
      inputs: {
        parameters: { client_email: issuer, ...(subject && { subject }) },
        inlineSecrets: {},
        workspaceSecretNames: { private_key: name },
      },
    } satisfies OpenShellProviderRefreshConfig;
  }

  async rotate(client: CredentialClientSecretInstance, value: string, signal: AbortSignal) {
    const placed = await this.current(client, signal);
    if (client.kind === "oauth2-signing") {
      // Verify the submitted replacement before switching the shared Secret. The
      // stored key never leaves the Gateway, including for automatic renewal.
      validateNativeJwtGrant(client);
      if (!placed.secret.allowedEndpoints.includes(client.template.oauthMetadata.tokenUrl)) {
        conflict();
      }
      await issueJwtBearerToken(client, value, signal);
    }
    const updated = requireMatchingSecret(
      placed,
      await placed.secrets.updateSecret(
        placed.workspace,
        placed.name,
        value,
        placed.secret.resourceVersion,
        signal,
      ),
      placed.secret.id,
    );
    if (BigInt(updated.resourceVersion) <= BigInt(placed.secret.resourceVersion)) {
      conflict();
    }
  }

  async resolve(client: OAuthClientSecretInstance, signal: AbortSignal) {
    // Enforce the public resolution boundary even for an untyped caller.
    if (client.kind !== "oauth2") {
      conflict();
    }
    return this.readValue(client, signal);
  }

  async signClientAssertion(client: GitHubSigningClient, signal: AbortSignal) {
    signal.throwIfAborted();
    if (
      client.kind !== "github-app" ||
      secretEndpointDigest(checkedEndpoints(client)) !== registration(client).endpoints
    ) {
      conflict();
    }
    const value = await this.readValue(client, signal);
    signal.throwIfAborted();
    return this.options.signGitHubApp(client.appId, value);
  }

  // RevealSecret looks up a name. Discard the value if the Secret changed during the read.
  private async readValue(client: CredentialClientSecretInstance, signal: AbortSignal) {
    const placed = await this.current(client, signal);
    const value = await this.operator(placed.workspace)(placed.workspace, placed.name, signal);
    if (
      (await this.current(client, signal)).secret.resourceVersion !== placed.secret.resourceVersion
    ) {
      conflict();
    }
    return value;
  }

  async remove(client: CredentialClientSecretInstance, signal: AbortSignal) {
    const id = receipt(client);
    // OpenShell waits for Secrets to be removed before it can finish deleting a Workspace.
    const original = await this.originalWorkspace(client, signal);
    if (!original) {
      return;
    }
    const placed = await this.locate(client, original.gateway, signal);
    const secret = await placed.secrets.getSecret(placed.workspace, placed.name, signal);
    if (secret) {
      requireMatchingSecret(placed, secret, id);
      await placed.secrets.deleteSecret(placed.workspace, placed.name, signal);
    }
  }

  async recover(
    client: CredentialClientSecretInstance,
    mode: CredentialClientRecoveryMode,
    signal: AbortSignal,
  ): Promise<SecretRecoveryResult> {
    const expected = client.backendRef ? receipt(client) : undefined;
    const original = await this.originalWorkspace(client, signal);
    if (!original) {
      return "removed";
    }
    if (mode === "confirm") {
      return "pending";
    }
    const placed = await this.locate(client, original.gateway, signal);
    const secret = await placed.secrets.getSecret(placed.workspace, placed.name, signal);
    if (!secret) {
      // A missing first observation cannot distinguish a failed create from one
      // still executing. Once the original ID was committed, absence settles it.
      return expected && mode === "cleanup" ? "removed" : "pending";
    }
    requireMatchingSecret(placed, secret, expected);
    if (!expected) {
      return {
        observedRef: { workspaceId: registration(client).workspaceId, secretId: secret.id },
      };
    }
    await placed.secrets.deleteSecret(placed.workspace, placed.name, signal);
    const remaining = await placed.secrets.getSecret(placed.workspace, placed.name, signal);
    if (remaining) {
      requireMatchingSecret(placed, remaining, expected);
    }
    return !remaining && mode === "cleanup" ? "removed" : "pending";
  }
}
