import { constants, createPrivateKey, sign } from "node:crypto";
import { Agent, request as sendRequest } from "undici";

import type { GitHubAppClientSecretInstance } from "@openclaw-enterprise/contracts";
import { ResourceStateConflictError, ScopeViolationError } from "@openclaw-enterprise/occ";
import { asRecord } from "@openclaw-enterprise/utils";
import { parseUnambiguousJson } from "../json-members.ts";
import {
  parseInstallationTokenResponse,
  validateInstallationTokenResponse,
} from "../repo/github/access/installation-token-response.ts";
import type { GitHubRepositoryRegistry } from "../repo/github/access/registry.ts";
import { githubProviderOrigin } from "../repo/github/access/origin.ts";
import {
  createRepositorySlugPattern,
  isGitHubRepositoryPermissions,
  parseGitHubNumericId,
  validateGitHubFiniteInstallationScope,
  type GitHubAppRepositorySelection,
} from "../repo/github/access/repository-grant.ts";
import { isGitHubWireCredential } from "../repo/github/access/wire-credential.ts";

const requestTimeoutMs = 10_000;
const responseLimitBytes = 256 * 1024;
const minimumValidityMs = 60_000;

export interface GitHubAppIssuerOptions {
  readonly apiOrigin?: string;
  readonly ca?: Uint8Array;
  readonly clock?: { wallNow(): number };
}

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

/** TokenService alone selects the trusted GitHub origin and uses App signing material. */
export function createGitHubAppSourceIssuer(options: GitHubAppIssuerOptions = {}) {
  const origin = githubProviderOrigin(options.apiOrigin ?? "https://api.github.com");
  const now = () => options.clock?.wallNow() ?? Date.now();

  async function request(
    method: "GET" | "POST" | "DELETE",
    path: string,
    bearer: string,
    signal: AbortSignal,
    body?: object,
  ) {
    if (!isGitHubWireCredential(bearer)) {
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
          authorization: `Bearer ${bearer}`,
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

  function installationTokenUrl(installationId: string) {
    return origin + tokenPath(installationId);
  }

  async function get(path: string, bearer: string, signal: AbortSignal) {
    const reply = await request("GET", path, bearer, signal);
    try {
      return {
        status: reply.status,
        link: reply.link,
        data:
          reply.status === 200
            ? parseUnambiguousJson(new TextDecoder("utf-8", { fatal: true }).decode(reply.body))
            : undefined,
      };
    } finally {
      reply.body.fill(0);
    }
  }

  async function app(appId: string, jwt: string, signal: AbortSignal) {
    const record = asRecord((await get("/app", jwt, signal)).data);
    if (!record || record.id !== parseGitHubNumericId(appId)) {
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
      return { status: reply.status, ...parseInstallationTokenResponse(reply.body) };
    } finally {
      reply.body.fill(0);
    }
  }

  return {
    origin,
    now,
    get,
    app,
    installation,
    mint,
    sign: (appId: string, key: string) => appJwt(appId, key, now()),
    installationTokenUrl,
    registration(registry: GitHubRepositoryRegistry) {
      return {
        appId: registry.appId,
        tokenUrl: installationTokenUrl(registry.githubInstallationId),
      };
    },
    async verifySigningKey(
      client: GitHubAppClientSecretInstance,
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
    ) {
      let candidate: string | undefined;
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
        const result = validateInstallationTokenResponse(
          reply.status,
          reply.packet,
          candidate,
          now(),
          expected,
          minimumValidityMs,
        );
        if (result.kind === "validated" && result.repositories) {
          signal.throwIfAborted();
          return {
            credential: result.credential,
            expiresAt: new Date(result.usableUntil).toISOString(),
            providerExpiresAt: new Date(result.providerExpiresAt).toISOString(),
            repositories: result.repositories,
          };
        }
      } catch (error) {
        if (error instanceof ResourceStateConflictError) {
          throw error;
        }
        /* Never expose issuer response details or credential material. */
      }
      if (isGitHubWireCredential(candidate)) {
        await revoke(candidate, AbortSignal.timeout(3_000)).catch(() => false);
      }
      throw new Error("GitHub did not issue a usable installation token.");
    },
    revoke,
  };
}

export type GitHubAppSourceIssuer = ReturnType<typeof createGitHubAppSourceIssuer>;
