import { isDeepStrictEqual } from "node:util";

import type {
  CredentialClientSecretInstance,
  CredentialClientSecretRegistration,
  Namespace,
  GitHubAppClientSecretInstance,
  OAuthClientSecretInstance,
} from "@openclaw-enterprise/contracts";
import {
  ClientRegistrationRefusedError,
  DependencyUnavailableError,
  ResourceStateConflictError,
  TokenServiceSourceInputError,
} from "@openclaw-enterprise/occ";
import { isNonEmptyString, sha256Hex } from "@openclaw-enterprise/utils";

import { MANAGED_BY, MANAGED_BY_LABEL, type OpenShellGateway } from "../../backends/openshell.ts";
import type {
  OpenShellGatewayClient,
  OpenShellSecretClient,
  OpenShellWorkspaceSecret,
} from "../sandbox/openshell-gateway-client.ts";

interface Workspace {
  readonly client: OpenShellGatewayClient;
  readonly workspace: string;
  readonly workspaceId: string;
}

interface Options {
  readonly id: string;
  readonly tokenServiceInstanceId: string;
  readonly gateway: OpenShellGateway;
  readonly checkStore: (signal: AbortSignal) => Promise<void>;
  readonly workspaceFor: (
    namespace: Readonly<Namespace>,
    signal: AbortSignal,
    expectedId?: string,
  ) => Promise<Workspace>;
}

function conflict(): never {
  throw new ResourceStateConflictError(
    "The registered Client does not match its original OpenShell Workspace or Secret.",
  );
}

function requireManagedSecrets(
  client: OpenShellGatewayClient,
): asserts client is OpenShellGatewayClient & Omit<OpenShellSecretClient, "revealSecret"> {
  if (
    !client.hasNoWorkspaceMembers ||
    !client.createSecret ||
    !client.getSecret ||
    !client.updateSecret ||
    !client.deleteSecret
  ) {
    throw new DependencyUnavailableError(
      "The Gateway does not support Workspace Secret management.",
    );
  }
}

function checkValue(value: string) {
  if (!isNonEmptyString(value) || !value.isWellFormed() || Buffer.byteLength(value) > 8192) {
    throw new TokenServiceSourceInputError(
      "A Workspace Secret requires a value of at most 8,192 UTF-8 bytes.",
      "client_secret_invalid",
    );
  }
}

/** Reject any URL the Gateway would change, collapse or refuse before reserving a write. */
function checkedEndpoints(client: CredentialClientSecretRegistration) {
  if (client.kind !== "oauth2") {
    // App keys are used only by the checked GitHub issuer. They grant no Gateway renewal authority.
    return [];
  }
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
  return urls;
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

function assertIdentity(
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
    sha256Hex(JSON.stringify(secret.allowedEndpoints)) !== placed.endpoints
  ) {
    conflict();
  }
  return secret;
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

  private async exclusive(client: OpenShellGatewayClient, workspace: string, signal: AbortSignal) {
    requireManagedSecrets(client);
    if (!(await client.hasNoWorkspaceMembers(workspace, signal))) {
      throw new ResourceStateConflictError(
        "Native Client custody requires an exclusively managed Workspace.",
      );
    }
    return client;
  }

  async prepare(
    client: CredentialClientSecretRegistration,
    value: string,
    signal: AbortSignal,
    namespace?: Readonly<Namespace>,
  ) {
    checkValue(value);
    const endpoints = checkedEndpoints(client);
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
    await this.exclusive(placed.client, placed.workspace, signal);
    this.operator(placed.workspace);
    return {
      workspace: placed.workspace,
      workspaceId: placed.workspaceId,
      endpoints: sha256Hex(JSON.stringify(endpoints)),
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
    const secrets = await this.exclusive(gateway, workspace, signal);
    return {
      workspace,
      endpoints,
      secrets,
      name: secretName(client),
      labels: {
        [MANAGED_BY_LABEL]: MANAGED_BY,
        "openclaw.dev/namespace-id": namespaceId,
        "openclaw.dev/token-service": this.options.id,
        "openclaw.dev/client-id": client.id,
        "openclaw.dev/client-purpose": client.kind,
        "openclaw.dev/client-owner": sha256Hex(
          JSON.stringify([
            client.tokenServiceInstanceId,
            client.kind === "oauth2" ? client.issuer : client.appId,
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
    if (
      found.name !== workspace ||
      found.id !== workspaceId ||
      found.labels[MANAGED_BY_LABEL] !== MANAGED_BY ||
      found.labels["openclaw.dev/namespace-id"] !== namespaceId
    ) {
      conflict();
    }
    return { gateway, workspace, phase: found.phase };
  }

  private async live(client: CredentialClientSecretInstance, signal: AbortSignal) {
    const placed = await this.originalWorkspace(client, signal);
    if (!placed || (placed.phase !== "WORKSPACE_PHASE_ACTIVE" && placed.phase !== 1)) {
      conflict();
    }
    return this.locate(client, placed.gateway, signal);
  }

  async register(client: CredentialClientSecretRegistration, value: string, signal: AbortSignal) {
    checkValue(value);
    const endpoints = checkedEndpoints(client);
    if (
      client.backendRef ||
      sha256Hex(JSON.stringify(endpoints)) !== registration(client).endpoints
    ) {
      conflict();
    }
    // Rechecking the Workspace only reads metadata. A failure here proves this
    // attempt made no write. Keep all uncertainty once createSecret starts.
    const placed = await this.live(client, signal).catch(() => {
      throw new ClientRegistrationRefusedError();
    });
    const created = assertIdentity(
      placed,
      await placed.secrets.createSecret(
        placed.workspace,
        placed.name,
        value,
        endpoints,
        placed.labels,
        signal,
      ),
    );
    const after = await this.live(client, signal);
    assertIdentity(
      after,
      await after.secrets.getSecret(after.workspace, after.name, signal),
      created.id,
    );
    return { workspaceId: registration(client).workspaceId, secretId: created.id };
  }

  private async current(client: CredentialClientSecretInstance, signal: AbortSignal) {
    const id = receipt(client);
    const placed = await this.live(client, signal);
    const secret = assertIdentity(
      placed,
      await placed.secrets.getSecret(placed.workspace, placed.name, signal),
      id,
    );
    return { ...placed, secret };
  }

  /** The caller holds the Client row lock until the Gateway binds the Secret by ID. */
  async reference(
    client: OAuthClientSecretInstance,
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

  async rotate(client: CredentialClientSecretInstance, value: string, signal: AbortSignal) {
    checkValue(value);
    const placed = await this.current(client, signal);
    const updated = assertIdentity(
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
    const after = await this.current(client, signal);
    if (
      BigInt(updated.resourceVersion) <= BigInt(placed.secret.resourceVersion) ||
      after.secret.resourceVersion !== updated.resourceVersion
    ) {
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

  async withSigningKey<T>(
    client: GitHubAppClientSecretInstance,
    signal: AbortSignal,
    sign: (key: string) => Promise<T>,
  ) {
    if (client.kind !== "github-app") {
      conflict();
    }
    return sign(await this.readValue(client, signal));
  }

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
    const placed = await this.live(client, signal);
    const secret = await placed.secrets.getSecret(placed.workspace, placed.name, signal);
    if (secret) {
      assertIdentity(placed, secret, id);
      await placed.secrets.deleteSecret(placed.workspace, placed.name, signal);
    }
  }

  async recover(
    client: CredentialClientSecretInstance,
    mode: "cleanup" | "teardown" | "confirm",
    signal: AbortSignal,
  ): Promise<"removed" | "pending" | { observedRef: Readonly<Record<string, string>> }> {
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
    assertIdentity(placed, secret, expected);
    if (!expected) {
      return {
        observedRef: { workspaceId: registration(client).workspaceId, secretId: secret.id },
      };
    }
    await placed.secrets.deleteSecret(placed.workspace, placed.name, signal);
    const remaining = await placed.secrets.getSecret(placed.workspace, placed.name, signal);
    if (remaining) {
      assertIdentity(placed, remaining, expected);
    }
    return !remaining && mode === "cleanup" ? "removed" : "pending";
  }
}
