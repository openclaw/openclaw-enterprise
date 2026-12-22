import { constants, createPrivateKey, sign } from "node:crypto";
import { Agent, request as sendRequest } from "undici";

import type {
  CredentialClientSecretRegistration,
  GitHubAppRepositorySelection,
} from "@openclaw-enterprise/contracts";
import { ResourceStateConflictError, ScopeViolationError } from "@openclaw-enterprise/occ";
import { asRecord } from "@openclaw-enterprise/utils";
import { parseUnambiguousJson } from "../drivers/json-members.ts";
import {
  parseInstallationTokenResponse,
  validateInstallationTokenResponse,
} from "../drivers/repo/github/access/installation-token-response.ts";
import { tokenLifetimeMs } from "../drivers/repo/github/access/driver/lifetime.ts";
import {
  requireGitHubApp,
  type GitHubRepositoryRegistry,
} from "../drivers/repo/github/access/registry.ts";
import { githubProviderOrigin } from "../drivers/repo/github/access/origin.ts";
import {
  createRepositorySlugPattern,
  isGitHubRepositoryPermissions,
  parseGitHubNumericId,
  validateGitHubFiniteInstallationScope,
} from "../drivers/repo/github/access/repository-grant.ts";
import { isGitHubWireCredential } from "../drivers/repo/github/access/wire-credential.ts";

const requestTimeoutMs = 10_000;
const responseLimitBytes = 256 * 1024;
const minimumValidityMs = 60_000;

// Leave time for another scheduled attempt in the 45-second renewal window.
export const refusedMintRetryMs = 30_000;

/** GitHub refused (4xx) or throttled the mint, so retrying before `retryAfterMs` cannot help. */
export class GitHubTokenRefusedError extends Error {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number) {
    super("GitHub did not issue a usable installation token.");
    this.retryAfterMs = retryAfterMs;
  }
}

function refusedMintWaitMs(
  status: number,
  headers: Readonly<Record<string, string | string[] | undefined>>,
  message: unknown,
  now: number,
): number {
  const exhausted = headers["x-ratelimit-remaining"] === "0";
  const reset = exhausted ? Math.max(1, Number(headers["x-ratelimit-reset"]) - now / 1000) : 0;
  const seconds = Math.max(Number(headers["retry-after"]) || 0, reset || 0);
  if (seconds > 0) {
    // Honor the later deadline, capped at one installation token lifetime.
    return Math.min(seconds * 1000, tokenLifetimeMs);
  }
  // GitHub can report a secondary rate limit with a 403 and no retry headers.
  const throttled =
    status === 429 ||
    exhausted ||
    (status === 403 && typeof message === "string" && /rate limit|abuse detection/i.test(message));
  return throttled ? 60_000 : refusedMintRetryMs;
}

export interface GitHubAppIssuerOptions {
  readonly apiOrigin?: string;
  readonly ca?: Uint8Array;
  readonly clock?: { wallNow(): number };
}

export type GitHubSigningClient = Extract<
  CredentialClientSecretRegistration,
  { kind: "github-app" }
>;

function appJwt(appId: string, pem: string, now: number): string {
  try {
    const key = createPrivateKey(pem);
    const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
    if (
      parseGitHubNumericId(appId) === undefined ||
      key.asymmetricKeyType !== "rsa" ||
      bits < 2048 ||
      bits > 8192
    ) {
      throw new Error();
    }
    const seconds = Math.floor(now / 1000);
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: seconds - 60, exp: seconds + 300, iss: appId })}`;
    const signature = sign("sha256", Buffer.from(unsigned), {
      key,
      padding: constants.RSA_PKCS1_PADDING,
    }).toString("base64url");
    return `${unsigned}.${signature}`;
  } catch {
    throw new Error("The provisioned GitHub App signing key is invalid.");
  }
}

// Validate the original number token. JSON.parse can round a fractional ID to a safe integer.
function parseIdentity(text: string) {
  return parseUnambiguousJson(text, (key, value, context) =>
    key === "id" && typeof value === "number" ? parseGitHubNumericId(context?.source) : value,
  );
}

function selectedScope(selection: GitHubAppRepositorySelection) {
  const repositories = selection.repositories;
  if (repositories.every(({ repositoryId }) => repositoryId !== undefined)) {
    validateGitHubFiniteInstallationScope(selection);
  } else {
    const names = repositories.map(({ repository }) => repository.toLowerCase());
    const owner = names[0]?.split("/")[0];
    if (
      names.length < 1 ||
      names.length > 16 ||
      new Set(names).size !== names.length ||
      names.some(
        (name) => !createRepositorySlugPattern().test(name) || !name.startsWith(`${owner}/`),
      ) ||
      repositories.some(
        ({ repositoryId }) =>
          repositoryId !== undefined && parseGitHubNumericId(repositoryId) === undefined,
      ) ||
      !isGitHubRepositoryPermissions(selection.permissions)
    ) {
      throw new Error("The GitHub installation scope is invalid.");
    }
  }
  const byId = repositories.every(({ repositoryId }) => repositoryId !== undefined);
  const selected = repositories
    .map(({ repository, repositoryId }) => ({
      name: repository.toLowerCase(),
      ...(repositoryId === undefined ? {} : { id: parseGitHubNumericId(repositoryId)! }),
    }))
    .sort((a, b) => (byId ? a.id! - b.id! : a.name.localeCompare(b.name, "en")));
  return {
    expected: {
      kind: "selected" as const,
      repositories: selected,
      permissions: selection.permissions,
    },
    body: {
      ...(byId
        ? { repository_ids: selected.map(({ id }) => id!) }
        : { repositories: selected.map(({ name }) => name.slice(name.indexOf("/") + 1)) }),
      permissions: selection.permissions,
    },
  };
}

// Required receipt fields survive a delivery acknowledgment by an older reader.
export const invalidGitHubGrantExpiry = new Date(0).toISOString();

/** Discovery and Source issuance use the same trusted GitHub origin and App JWT format. */
export function createGitHubAppSourceIssuer(options: GitHubAppIssuerOptions = {}) {
  const origin = githubProviderOrigin(options.apiOrigin ?? "https://api.github.com");
  const now = () => options.clock?.wallNow() ?? Date.now();

  async function request(
    method: "GET" | "POST" | "DELETE",
    path: string,
    bearer: string | null,
    signal: AbortSignal,
    body?: object,
  ) {
    const publicLookup = method === "GET" && path.startsWith("/users/") && bearer === null;
    if (!publicLookup && !isGitHubWireCredential(bearer)) {
      throw new Error("The GitHub authorization is invalid.");
    }
    const dispatcher = new Agent({
      maxResponseSize: responseLimitBytes,
      connect: { rejectUnauthorized: true, ...(options.ca && { ca: Buffer.from(options.ca) }) },
    });
    try {
      const response = await sendRequest(`${origin}${path}`, {
        method,
        signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
        dispatcher,
        headers: {
          accept: "application/vnd.github+json",
          ...(bearer !== null && { authorization: `Bearer ${bearer}` }),
          "user-agent": "openclaw-enterprise-token-service",
          "x-github-api-version": "2026-03-10",
          "accept-encoding": "identity",
          ...(body && { "content-type": "application/json" }),
        },
        ...(body && { body: JSON.stringify(body) }),
      });
      try {
        const encoding = response.headers["content-encoding"];
        if (encoding && encoding !== "identity") {
          throw new Error("Unexpected GitHub response encoding.");
        }
        return {
          status: response.statusCode,
          headers: response.headers,
          link: response.headers.link,
          body: Buffer.from(await response.body.arrayBuffer()),
        };
      } finally {
        response.body.destroy();
      }
    } finally {
      await dispatcher.close();
    }
  }

  async function revoke(credential: string, signal: AbortSignal): Promise<boolean> {
    const response = await request("DELETE", "/installation/token", credential, signal);
    response.body.fill(0);
    return response.status === 204;
  }

  function tokenPath(installationId: string) {
    return `/app/installations/${installationId}/access_tokens`;
  }

  function invalidate(projection: { credential: string; providerExpiresAt: string }) {
    // Revoke only after custody stops serving the rejected bearer. Its new lifetime
    // was not verified, so retain it for at least a full issuance lifetime for retirement.
    const observedAt = now();
    return {
      disposition: "invalidate" as const,
      reducesLifetime: true,
      credential: projection.credential,
      // An untrusted grant must stay unusable even if clocks differ between API replicas.
      expiresAt: invalidGitHubGrantExpiry,
      providerExpiresAt: new Date(
        Math.max(Date.parse(projection.providerExpiresAt), observedAt + tokenLifetimeMs),
      ).toISOString(),
    };
  }

  function installationTokenUrl(installationId: string) {
    return origin + tokenPath(installationId);
  }

  async function get(
    path: string,
    bearer: string | null,
    signal: AbortSignal,
    parse = parseUnambiguousJson,
  ) {
    const reply = await request("GET", path, bearer, signal);
    try {
      return {
        status: reply.status,
        link: reply.link,
        data:
          reply.status === 200
            ? parse(new TextDecoder("utf-8", { fatal: true }).decode(reply.body))
            : undefined,
      };
    } finally {
      reply.body.fill(0);
    }
  }

  async function app(appId: string, jwt: string, signal: AbortSignal) {
    const record = asRecord((await get("/app", jwt, signal, parseIdentity)).data);
    if (!record || typeof record.id !== "number" || record.id !== parseGitHubNumericId(appId)) {
      throw new Error("The GitHub App identity could not be verified.");
    }
    return record;
  }

  async function installation(appId: string, id: string, jwt: string, signal: AbortSignal) {
    const numericId = parseGitHubNumericId(id);
    if (numericId === undefined) {
      throw new Error("Invalid GitHub installation ID.");
    }
    const reply = await get(`/app/installations/${id}`, jwt, signal);
    if (reply.status === 404) {
      return undefined;
    }
    const record = asRecord(reply.data);
    if (!record || record.id !== numericId || record.app_id !== parseGitHubNumericId(appId)) {
      throw new Error("The GitHub installation identity could not be verified.");
    }
    return record;
  }

  async function mint(id: string, jwt: string, body: object, signal: AbortSignal) {
    const reply = await request("POST", tokenPath(id), jwt, signal, body);
    try {
      return {
        status: reply.status,
        headers: reply.headers,
        ...parseInstallationTokenResponse(reply.body),
      };
    } finally {
      reply.body.fill(0);
    }
  }

  return {
    origin,
    now,
    get: (path: string, bearer: string, signal: AbortSignal) => get(path, bearer, signal),
    async publicUser(login: string, signal: AbortSignal) {
      return asRecord(
        (await get(`/users/${encodeURIComponent(login)}`, null, signal, parseIdentity)).data,
      );
    },
    app,
    installation,
    mint,
    sign: (appId: string, key: string) => appJwt(appId, key, now()),
    installationTokenUrl,
    registration(registry: GitHubRepositoryRegistry) {
      const { appId, installationId } = requireGitHubApp(registry);
      return { appId, tokenUrl: installationTokenUrl(installationId) };
    },
    async verifySigningKey(
      client: { readonly appId: string; readonly origin?: string },
      privateKey: string,
      signal: AbortSignal,
    ): Promise<void> {
      if (client.origin !== undefined && client.origin !== origin) {
        throw new ScopeViolationError("The stored GitHub App does not match its origin.");
      }
      try {
        await app(client.appId, appJwt(client.appId, privateKey, now()), signal);
      } catch {
        signal.throwIfAborted();
        throw new ScopeViolationError("The GitHub App identity could not be verified.");
      }
    },
    async mintInstallationToken(
      scope: GitHubAppRepositorySelection,
      privateKey: string,
      signal: AbortSignal,
      projection?: { credential: string; expiresAt: string; providerExpiresAt: string },
      mode: "due" | "forced" = "due",
    ) {
      let candidate: string | undefined;
      let retryAfterMs: number | undefined;
      try {
        const appId = parseGitHubNumericId(scope.appId);
        const installationId = parseGitHubNumericId(scope.installationId);
        if (appId === undefined || installationId === undefined) {
          throw new Error();
        }
        const jwt = appJwt(scope.appId, privateKey, now());
        let selection = scope;
        if (scope.repositories.some(({ repositoryId }) => repositoryId === undefined)) {
          const record = await installation(scope.appId, scope.installationId, jwt, signal);
          const login = asRecord(record?.account)?.login;
          if (
            typeof login !== "string" ||
            !createRepositorySlugPattern().test(`${login}/repository`)
          ) {
            throw new Error();
          }
          const owner = login.toLowerCase();
          selection = {
            ...scope,
            repositories: scope.repositories.map((repo) => ({
              ...repo,
              repository: repo.repository.includes("/")
                ? repo.repository
                : `${owner}/${repo.repository}`,
            })),
          };
          if (
            selection.repositories.some(
              ({ repository }) => !repository.toLowerCase().startsWith(`${owner}/`),
            )
          ) {
            throw new ResourceStateConflictError(
              "The GitHub installation account does not match the allowed repository owner.",
            );
          }
        }
        const { expected, body } = selectedScope(selection);
        const reply = await mint(scope.installationId, jwt, body, signal);
        candidate = reply.token;
        if (reply.status >= 400 && reply.status < 500) {
          retryAfterMs = refusedMintWaitMs(
            reply.status,
            reply.headers,
            reply.packet?.message,
            now(),
          );
        }
        if (
          projection?.expiresAt === invalidGitHubGrantExpiry &&
          candidate === projection.credential
        ) {
          // A new response naming the rejected token supersedes any earlier
          // revocation confirmation. Keep it closed and retire it afresh.
          return invalidate(projection);
        }
        const observedAt = now();
        const result = validateInstallationTokenResponse(
          reply.status,
          reply.packet,
          candidate,
          observedAt,
          expected,
          projection ? 0 : minimumValidityMs,
        );
        if (
          result.kind === "rejected" &&
          result.expired?.repositories &&
          projection &&
          candidate === projection.credential
        ) {
          return {
            disposition: "expire" as const,
            reducesLifetime: true,
            credential: projection.credential,
            // A terminal decision must survive readers whose clocks lag the issuer.
            expiresAt: invalidGitHubGrantExpiry,
            providerExpiresAt: new Date(result.expired.providerExpiresAt).toISOString(),
            repositories: result.expired.repositories,
          };
        }
        if (result.kind === "validated" && result.repositories) {
          let disposition: "mint" | "defer" | "shorten" = "mint";
          let reducesLifetime = false;
          if (projection) {
            // A Pod may still use these exact bytes, even after a newer Secret is saved.
            // Once scope and usability are established, never revoke them as mint cleanup.
            candidate = undefined;
            const same = result.credential === projection.credential;
            const previousExpiry = Date.parse(projection.expiresAt);
            const short = result.usableUntil - observedAt < minimumValidityMs;
            const earlier = result.usableUntil < previousExpiry;
            reducesLifetime = same && earlier;
            if (reducesLifetime) {
              disposition = "shorten";
            } else if (short || (mode === "due" && !same && earlier)) {
              disposition = "defer";
            }
          }
          if (!reducesLifetime) {
            signal.throwIfAborted();
          }
          return {
            disposition,
            reducesLifetime,
            credential: result.credential,
            expiresAt: new Date(result.usableUntil).toISOString(),
            providerExpiresAt: new Date(result.providerExpiresAt).toISOString(),
            repositories: result.repositories,
          };
        }
      } catch (error) {
        if (projection && candidate === undefined) {
          signal.throwIfAborted();
        }
        if (error instanceof ResourceStateConflictError) {
          throw error;
        }
        /* Never expose issuer response details or credential material. */
      }
      if (projection && candidate === projection.credential) {
        return invalidate(projection);
      }
      if (isGitHubWireCredential(candidate)) {
        await revoke(candidate, AbortSignal.timeout(3_000)).catch(() => false);
      }
      throw retryAfterMs === undefined
        ? new Error("GitHub did not issue a usable installation token.")
        : new GitHubTokenRefusedError(retryAfterMs);
    },
    revoke,
  };
}

export type GitHubAppSourceIssuer = ReturnType<typeof createGitHubAppSourceIssuer>;
