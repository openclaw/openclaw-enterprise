import { isDeepStrictEqual } from "node:util";
import {
  ConnectionTemplateValidationError,
  validateOAuthUrl,
  type AuditEvent,
  type CredentialClient,
  type GitHubAppInstallation,
  type OAuthClient,
  type TokenServiceDriver,
} from "@openclaw-enterprise/contracts";
import { immutableCopy, isNonEmptyString } from "@openclaw-enterprise/utils";

import type { OAuthIssuerOperations } from "./connection-administration.ts";
import { connectionCallbackPath } from "./oauth-template.ts";
import type { ControllerAuthority } from "./controller-authority.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import { createCredentialClientCleanup } from "./credential-client-cleanup.ts";
import {
  clientInstance,
  clientRegistration,
  oauthClientInstance,
} from "./credential-client-instance.ts";
import { createGitHubAdministration } from "./github-administration.ts";
import { reviewedInstallations, suppliedApp } from "./github-discovery.ts";
import { driverOperation } from "./driver-operation.ts";
import {
  ClientRegistrationRefusedError,
  DependencyUnavailableError,
  ResourceStateConflictError,
  ScopeViolationError,
} from "./errors.ts";
import type { GitHubAppIntegration } from "./ports/github-app.ts";
import type { StoredCredentialClient } from "./ports/credential-clients.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import { lockNamespace } from "./resource-scope.ts";

type RegisterMcpClient = Pick<OAuthClient, "kind" | "namespaceId" | "tokenEndpointAuthMethod"> & {
  readonly connectionTemplateId: string;
  readonly connectionTemplateVersion: number;
};

export type CreateCredentialClientInput = Pick<CredentialClient, "displayName" | "namespaceId"> &
  (
    | RegisterMcpClient
    | (Pick<
        OAuthClient,
        "kind" | "clientId" | "tokenEndpointAuthMethod" | "issuer" | "allowedTokenUrls"
      > & {
        readonly clientSecret?: string;
      })
    | {
        readonly kind: "github-app";
        readonly appId: string;
        readonly expectedTokenUrl?: string;
        readonly installations?: readonly GitHubAppInstallation[];
        readonly registrationId?: string;
        readonly privateKey: string;
      }
  );
export type RotateCredentialClientInput =
  | { readonly kind: "oauth2"; readonly clientSecret: string }
  | { readonly kind: "github-app"; readonly privateKey: string };

type ScopedClient =
  | Pick<OAuthClient, "kind" | "namespaceId" | "tokenEndpointAuthMethod">
  | { readonly kind: "github-app"; readonly namespaceId?: string | undefined };

function clientScope(namespaceId?: string) {
  return namespaceId === undefined ? "installation" : "namespace";
}

export function supportsClientRegistration(driver: TokenServiceDriver, client: ScopedClient) {
  const purpose =
    client.kind === "oauth2" && client.tokenEndpointAuthMethod === "none"
      ? "oauth2-public"
      : client.kind;
  return driver.clientScopes[purpose]?.includes(clientScope(client.namespaceId)) === true;
}

export function clientMetadata(client: StoredCredentialClient & OAuthClient): OAuthClient;
export function clientMetadata(client: StoredCredentialClient): CredentialClient;
export function clientMetadata({
  tokenServiceInstanceId: _owner,
  githubOrigin: _origin,
  fixedTokenUrls: _fixedTokenUrls,
  registrationRef: _registrationRef,
  backendRef: _backendRef,
  ...metadata
}: StoredCredentialClient): CredentialClient {
  return immutableCopy(metadata);
}

interface CredentialClientAdministrationDependencies {
  readonly oauthIssuer: OAuthIssuerOperations | undefined;
  readonly installationId: string;
  readonly transactions: Pick<
    ControllerTransactions,
    "read" | "transact" | "requireIndependentMutation"
  >;
  readonly authority: Pick<ControllerAuthority, "authorize" | "holdAuthority">;
  readonly liveGitHub: () => boolean;
  readonly githubApp: (instanceId?: string) => GitHubAppIntegration;
  readonly tokenServiceDriver: (expectedInstanceId?: string) => TokenServiceDriver;
  readonly tokenServiceInstanceId: () => string;
  readonly tokenServiceTimeoutMs: number;
  readonly now: () => Date;
  readonly timestamp: () => string;
}

export function createCredentialClientAdministration({
  oauthIssuer,
  installationId,
  liveGitHub,
  transactions,
  authority,
  githubApp,
  tokenServiceDriver,
  tokenServiceInstanceId,
  tokenServiceTimeoutMs,
  now,
  timestamp,
}: CredentialClientAdministrationDependencies) {
  const { read, transact, requireIndependentMutation } = transactions;

  async function authorizeAdministration(principalId: string): Promise<void> {
    await authority.authorize(principalId, "administer", {
      kind: "installation",
      id: installationId,
    });
  }

  async function listCredentialClients(principalId: string) {
    await authorizeAdministration(principalId);
    const clients = await read((view) => view.credentialClients.list());
    return Object.freeze(clients.map(clientMetadata));
  }

  function selectedClientOwner(client: ScopedClient) {
    const driver = tokenServiceDriver();
    if (!supportsClientRegistration(driver, client)) {
      const scope = clientScope(client.namespaceId);
      throw new DependencyUnavailableError(
        `The selected TokenService does not support this ${client.kind} registration at ${scope} scope.`,
      );
    }
    return driver;
  }

  function signal() {
    return AbortSignal.timeout(tokenServiceTimeoutMs);
  }

  async function authorizeDiscovery(
    actor: string,
    state?: PlatformUnitOfWork,
    hold?: (unit: PlatformUnitOfWork) => Promise<void>,
  ) {
    await authorizeAdministration(actor);
    if (!liveGitHub()) {
      throw new ResourceStateConflictError(
        "This Installation does not use live GitHub repository policy.",
      );
    }
    if (state) {
      await hold?.(state);
    }
  }
  const github = createGitHubAdministration(
    transactions,
    authorizeDiscovery,
    authority.holdAuthority,
    githubApp,
    signal,
  );

  async function previewGitHubApp(
    actor: string,
    input: { appId: string; privateKey: string; namespaceId?: string },
    hold?: (unit: PlatformUnitOfWork) => Promise<void>,
  ) {
    await authorizeDiscovery(actor);
    selectedClientOwner({ kind: "github-app", namespaceId: input.namespaceId });
    const check = () =>
      transact(async (state) => {
        await authorizeDiscovery(actor, state, hold);
        if (
          input.namespaceId &&
          (await lockNamespace(state, input.namespaceId)).status !== "ready"
        ) {
          throw new ResourceStateConflictError("Choose a ready Namespace.");
        }
      });
    await check();
    const app = githubApp();
    app.validateKeyForStorage(input.privateKey);
    const discovery = await suppliedApp(app, input, signal());
    await check();
    return discovery;
  }

  async function reviewedMcpTemplate(state: PlatformUnitOfWork, input: RegisterMcpClient) {
    const template = await state.connectionTemplates.lockConnectionTemplate(
      input.connectionTemplateId,
    );
    const version = template?.current;
    if (
      !version ||
      version.version !== input.connectionTemplateVersion ||
      (template.namespaceId !== undefined && template.namespaceId !== input.namespaceId)
    ) {
      throw new ResourceStateConflictError(
        "Review the current connection template and client scope.",
      );
    }
    if (
      version.mode !== "mcp_discovery" ||
      !version.configured ||
      !version.observed?.registrationUrl ||
      !(version.observed.tokenEndpointAuthMethods ?? ["client_secret_basic"]).includes(
        input.tokenEndpointAuthMethod,
      )
    ) {
      throw new ConnectionTemplateValidationError(
        "connectionTemplateId",
        "Choose a template and authentication method that support dynamic registration.",
      );
    }
    return version;
  }

  async function registerFromTemplate(
    principalId: string,
    input: RegisterMcpClient,
    publicOrigin: string | undefined,
    holdSession?: (unit: PlatformUnitOfWork) => Promise<void>,
  ) {
    if (!oauthIssuer || !publicOrigin) {
      throw new DependencyUnavailableError(
        "OAuth registration needs an issuer transport and a public callback URL.",
      );
    }
    // Check before the provider creates a client, then release locks during network I/O.
    const template = await transact(async (state) => {
      await authorizeAdministration(principalId);
      await holdSession?.(state);
      if (
        input.namespaceId &&
        (await lockNamespace(state, input.namespaceId)).status === "deleting"
      ) {
        throw new ResourceStateConflictError("The Namespace is being deleted.");
      }
      return reviewedMcpTemplate(state, input);
    });
    const { tokenEndpointAuthMethod } = input;
    const registered = await oauthIssuer.registerClient(
      template,
      { tokenEndpointAuthMethod, redirectUri: publicOrigin + connectionCallbackPath(template) },
      signal(),
    );
    return {
      ...registered,
      tokenEndpointAuthMethod,
      issuer: template.issuer,
      allowedTokenUrls: [template.tokenUrl],
    };
  }

  async function createCredentialClient(
    principalId: string,
    input: CreateCredentialClientInput,
    audit?: (id: string) => AuditEvent,
    holdSession?: (unit: PlatformUnitOfWork) => Promise<void>,
    publicOrigin?: string,
  ) {
    requireIndependentMutation("Credential client registration");
    await authorizeAdministration(principalId);
    if (
      !isNonEmptyString(input.displayName) ||
      input.displayName !== input.displayName.trim() ||
      input.displayName.length > 200
    ) {
      throw new ConnectionTemplateValidationError("displayName", "Provide a client name.");
    }
    const id = `ccr_${crypto.randomUUID()}`;
    const common = {
      id,
      displayName: input.displayName,
      createdAt: timestamp(),
      ...(input.namespaceId !== undefined && { namespaceId: input.namespaceId }),
    };
    const selected = selectedClientOwner(input);
    let client: CredentialClient;
    let githubSettings: Pick<StoredCredentialClient, "githubOrigin" | "fixedTokenUrls"> | undefined;
    let material: string | undefined;
    if (input.kind === "github-app") {
      if (!/^[1-9][0-9]{0,15}$/.test(input.appId) || !Number.isSafeInteger(Number(input.appId))) {
        throw new ConnectionTemplateValidationError("appId", "Provide a valid GitHub App ID.");
      }
      if (!isNonEmptyString(input.privateKey)) {
        throw new ConnectionTemplateValidationError("privateKey", "Provide the App private key.");
      }
      const app = githubApp();
      app.validateKeyForStorage(input.privateKey);
      if (liveGitHub()) {
        const limit = app.limits.fixedTokenUrlLimit;
        const { installations, registrationId } = input;
        if (
          !installations?.length ||
          !registrationId ||
          input.expectedTokenUrl !== undefined ||
          (limit !== undefined && installations.length > limit)
        ) {
          throw new ResourceStateConflictError(
            limit
              ? `Review and select up to ${limit} GitHub installations before saving.`
              : "Review and select the GitHub installations before saving.",
          );
        }
        await transact(async (state) => {
          await authorizeDiscovery(principalId, state, holdSession);
          if (
            input.namespaceId &&
            (await lockNamespace(state, input.namespaceId)).status !== "ready"
          ) {
            throw new ResourceStateConflictError("Choose a ready Namespace.");
          }
        });
        const current = await suppliedApp(
          app,
          input,
          signal(),
          installations.map((i) => i.installationId),
        );
        const approved = reviewedInstallations(installations, current.installations);
        githubSettings = {
          githubOrigin: new URL(approved[0]!.tokenUrl).origin,
          ...(limit !== undefined && { fixedTokenUrls: true as const }),
        };
        client = {
          ...common,
          kind: "github-app",
          appId: current.appId,
          registrationId,
          installations: approved,
          allowedTokenUrls: approved.map((i) => i.tokenUrl),
        };
      } else {
        if (input.installations || input.registrationId) {
          throw new ResourceStateConflictError("This Installation uses configured GitHub access.");
        }
        const registration = app.configured?.registration;
        if (!registration) {
          throw new ResourceStateConflictError(
            "Configure the GitHub repository registry before registering an App.",
          );
        }
        if (
          input.appId !== registration.appId ||
          (input.expectedTokenUrl !== undefined && input.expectedTokenUrl !== registration.tokenUrl)
        ) {
          throw new ResourceStateConflictError(
            "The GitHub App or installation does not match the repository registry. Reload the Client list and review the configuration.",
          );
        }
        client = {
          ...common,
          kind: "github-app",
          appId: registration.appId,
          allowedTokenUrls: [registration.tokenUrl],
        };
      }
      material = input.privateKey;
    } else {
      const oauth =
        "connectionTemplateId" in input
          ? await registerFromTemplate(principalId, input, publicOrigin, holdSession)
          : input;
      validateOAuthUrl("issuer", oauth.issuer);
      if (
        !Array.isArray(oauth.allowedTokenUrls) ||
        !oauth.allowedTokenUrls.length ||
        new Set(oauth.allowedTokenUrls).size !== oauth.allowedTokenUrls.length
      ) {
        throw new ConnectionTemplateValidationError(
          "allowedTokenUrls",
          "Supply one or more distinct HTTPS token URLs.",
        );
      }
      for (const url of oauth.allowedTokenUrls) {
        validateOAuthUrl("tokenUrl", url);
      }
      if (
        !/^[!-~]{1,256}$/.test(oauth.clientId) ||
        !["none", "client_secret_basic", "client_secret_post"].includes(
          oauth.tokenEndpointAuthMethod,
        )
      ) {
        throw new ConnectionTemplateValidationError(
          "clientId",
          "Provide a valid OAuth client identity and authentication method.",
        );
      }
      if (
        oauth.tokenEndpointAuthMethod === "none"
          ? oauth.clientSecret !== undefined
          : !isNonEmptyString(oauth.clientSecret)
      ) {
        throw new ConnectionTemplateValidationError(
          "clientSecret",
          "Provide a secret only for a confidential OAuth client.",
        );
      }
      client = {
        ...common,
        kind: "oauth2",
        clientId: oauth.clientId,
        issuer: oauth.issuer,
        allowedTokenUrls: [...oauth.allowedTokenUrls],
        tokenEndpointAuthMethod: oauth.tokenEndpointAuthMethod,
      };
      material = oauth.clientSecret;
    }
    const secret = material;
    const registration: StoredCredentialClient =
      secret === undefined
        ? client
        : {
            ...client,
            tokenServiceInstanceId: tokenServiceInstanceId(),
            ...githubSettings,
          };
    let outcome: "no_write" | "unknown" | undefined;
    const reserve = async (state: PlatformUnitOfWork) => {
      await authorizeAdministration(principalId);
      await holdSession?.(state);
      const namespace =
        client.namespaceId === undefined
          ? undefined
          : await lockNamespace(state, client.namespaceId);
      if (namespace?.status === "deleting") {
        throw new ResourceStateConflictError("The Namespace is being deleted.");
      }
      if ("connectionTemplateId" in input) {
        await reviewedMcpTemplate(state, input);
      }
      if (secret === undefined) {
        await state.credentialClients.create(registration);
        if (audit) {
          await state.audit.append(audit(id));
        }
        return;
      }
      if (client.kind === "github-app" && !client.installations) {
        // Console registration already verified the supplied key when it checked the accounts.
        await githubApp().verifySigningKey({ appId: client.appId }, secret, signal());
      }
      const prepare = selected.prepareClientSecret?.bind(selected);
      const registrationRef = prepare
        ? await driverOperation(
            () => prepare(clientRegistration(registration), secret, signal(), namespace),
            "TokenService",
          )
        : undefined;
      if (prepare && !registrationRef) {
        throw new DependencyUnavailableError("The TokenService did not identify the Client store.");
      }
      const cleanupAfter = new Date(now().getTime() + 5 * 60_000).toISOString();
      await state.credentialClients.create(
        registrationRef ? { ...registration, registrationRef } : registration,
        cleanupAfter,
      );
      // The insert succeeded. Even if its COMMIT response is lost, this request
      // knows it has not yet asked the Driver to write anything.
      outcome = "no_write";
    };
    try {
      await transact(reserve);
      if (secret !== undefined) {
        await transact(async (state) => {
          await authorizeAdministration(principalId);
          await holdSession?.(state);
          const reserved = await state.credentialClients.lockReservation(id);
          if (!reserved) {
            throw new ResourceStateConflictError(
              "The client reservation expired. Register the client again.",
            );
          }
          const instance = clientRegistration(reserved);
          const owner = tokenServiceDriver(instance.tokenServiceInstanceId);
          outcome = "unknown";
          const receipt = await driverOperation(
            () => owner.registerClientSecret(instance, secret, signal()),
            "TokenService",
          ).catch((error: unknown) => {
            // Only the registration call can establish that no write occurred.
            // A later publication or audit failure cannot make that guarantee.
            if (error instanceof ClientRegistrationRefusedError) {
              outcome = "no_write";
            }
            throw error;
          });
          if (reserved.kind === "github-app" && reserved.installations) {
            await authority.holdAuthority(state);
            await authorizeAdministration(principalId);
            await holdSession?.(state);
            if (
              reserved.namespaceId &&
              (await lockNamespace(state, reserved.namespaceId)).status !== "ready"
            ) {
              throw new ResourceStateConflictError("The Namespace is no longer ready.");
            }
          }
          if ("connectionTemplateId" in input) {
            await reviewedMcpTemplate(state, input);
          }
          await state.credentialClients.publish(id, receipt ?? undefined);
          if (audit) {
            await state.audit.append(audit(id));
          }
        });
      }
    } catch (error) {
      // A lost publication COMMIT response can reach here too. The conditional
      // update only touches a reservation and leaves a published Client intact.
      const failure = outcome;
      if (failure !== undefined) {
        await transact(({ credentialClients }) =>
          credentialClients.failRegistration(id, failure),
        ).catch(() => undefined);
      }
      throw error;
    }
    return client;
  }

  async function rotateCredentialClient(
    principalId: string,
    id: string,
    input: RotateCredentialClientInput,
    audit?: AuditEvent,
    holdSession?: (unit: PlatformUnitOfWork) => Promise<void>,
  ) {
    requireIndependentMutation("Credential client secret rotation");
    await authorizeAdministration(principalId);
    const lockClient = async (state: PlatformUnitOfWork) => {
      const client = await state.credentialClients.lock(id);
      await authorizeAdministration(principalId);
      await holdSession?.(state);
      if (!client) {
        throw new ScopeViolationError("The client does not exist.");
      }
      if (client.kind === "oauth2" && client.tokenEndpointAuthMethod === "none") {
        throw new ResourceStateConflictError("This public client authenticates without a secret.");
      }
      if (client.kind !== input.kind) {
        throw new ConnectionTemplateValidationError(
          "secret",
          "Supply private material for the stored client kind.",
        );
      }
      return client;
    };
    if (audit) {
      await transact(async (state) => {
        await lockClient(state);
        await state.audit.append({
          ...audit,
          id: `aud_${crypto.randomUUID()}`,
          details: { ...audit.details, phase: "requested" },
        });
      });
    }
    return transact(async (state) => {
      const client = await lockClient(state);
      const instance = clientInstance(client);
      const owner = tokenServiceDriver(instance.tokenServiceInstanceId);
      const material = input.kind === "github-app" ? input.privateKey : input.clientSecret;
      if (client.kind === "github-app") {
        // A configured Client pins its origin through its sole installation URL.
        const endpoint = client.githubOrigin ?? client.allowedTokenUrls[0];
        if (!endpoint) {
          throw new ResourceStateConflictError(
            "This Client has no approved token URL. Register a new GitHub App Client.",
          );
        }
        const origin = new URL(endpoint).origin;
        const app = githubApp(instance.tokenServiceInstanceId);
        app.validateKeyForStorage(material);
        await app.verifySigningKey({ appId: client.appId, origin }, material, signal());
        await authorizeAdministration(principalId);
        await holdSession?.(state);
      }
      await driverOperation(
        () => owner.updateClientSecret(instance, material, signal()),
        "TokenService",
      );
      if (audit) {
        await state.audit.append({ ...audit, occurredAt: timestamp() });
      }
      return clientMetadata(client);
    });
  }

  async function deleteCredentialClient(
    principalId: string,
    id: string,
    audit?: AuditEvent,
    holdSession?: (unit: PlatformUnitOfWork) => Promise<void>,
  ) {
    await authorizeAdministration(principalId);
    await transact(async (state) => {
      const client = await state.credentialClients.lock(id);
      await authorizeAdministration(principalId);
      await holdSession?.(state);
      if (!client) {
        throw new ScopeViolationError("The client does not exist.");
      }
      if (
        !(await state.credentialClients.delete(id, client.tokenServiceInstanceId !== undefined))
      ) {
        throw new ResourceStateConflictError(
          client.kind === "github-app"
            ? "An Agent draft or a Source still references this GitHub App Client."
            : "A Source or pending consent still references this client.",
        );
      }
      if (audit) {
        await state.audit.append(audit);
      }
    });
  }

  async function withOAuthClientSecret<T>(
    client: Readonly<OAuthClient>,
    use: (secret: string | undefined) => Promise<T>,
  ): Promise<T> {
    // Hold the same row lock as rotation and retirement until the read finishes.
    // The caller sends the issuer request outside this transaction.
    const secret = await transact(async (state) => {
      const current = await state.credentialClients.lock(client.id);
      if (
        !current ||
        current.kind !== "oauth2" ||
        !isDeepStrictEqual(clientMetadata(current), client)
      ) {
        throw new ResourceStateConflictError("The selected OAuth Client is unavailable.");
      }
      if (current.tokenEndpointAuthMethod === "none") {
        return undefined;
      }
      const instance = oauthClientInstance(current);
      const owner = tokenServiceDriver(instance.tokenServiceInstanceId);
      return driverOperation(() => owner.resolveClientSecret(instance, signal()), "TokenService");
    });
    return use(secret);
  }

  return {
    listCredentialClients,
    previewGitHubApp,
    listGitHubAppInstallations: github.listGitHubAppInstallations,
    listGitHubAppRepositories: github.listGitHubAppRepositories,
    updateGitHubAppRepositories: github.updateGitHubAppRepositories,
    async updateGitHubAppInstallations(
      ...args: Parameters<typeof github.updateGitHubAppInstallations>
    ) {
      return clientMetadata(await github.updateGitHubAppInstallations(...args));
    },
    createCredentialClient,
    rotateCredentialClient,
    deleteCredentialClient,
    ...createCredentialClientCleanup(transactions, tokenServiceDriver, tokenServiceTimeoutMs, {
      installationId,
      now,
      timestamp,
    }),
    withOAuthClientSecret,
  };
}
