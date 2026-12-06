import type {
  GitHubAppInstallation,
  GitHubDiscoveredRepository,
} from "@openclaw-enterprise/contracts";
import {
  DependencyUnavailableError,
  ScopeViolationError,
  GitHubRepositoryDiscoveryError,
  GitHubInstallationChangedError,
  type GitHubAppIntegration,
} from "@openclaw-enterprise/occ";
import { asRecord } from "@openclaw-enterprise/utils";

import { validateInstallationTokenResponse } from "../drivers/repo/github/access/installation-token-response.ts";
import {
  createRepositorySlugPattern,
  parseGitHubNumericId,
} from "../drivers/repo/github/access/repository-grant.ts";
import { isGitHubWireCredential } from "../drivers/repo/github/access/wire-credential.ts";
import type { GitHubAppSourceIssuer } from "./github-app-issuer.ts";

const perPage = 20;
const maxPages = 100;
const repositoryPattern = createRepositorySlugPattern();
const permissionLevels = ["read", "write", "admin"];

function incomplete(): never {
  throw new DependencyUnavailableError(
    "GitHub discovery is unavailable or incomplete. Retry the request.",
  );
}

function id(value: unknown): string {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    incomplete();
  }
  return String(value);
}

function readInstallation(
  issuer: GitHubAppSourceIssuer,
  appId: string,
  value: unknown,
): GitHubAppInstallation {
  const item = asRecord(value);
  const account = asRecord(item?.account);
  const login = account?.login;
  const type = account?.type;
  const permissions = asRecord(item?.permissions);
  if (
    !item ||
    id(item.app_id) !== appId ||
    (type !== "User" && type !== "Organization") ||
    item.target_type !== type ||
    typeof login !== "string" ||
    !repositoryPattern.test(`${login}/repository`) ||
    !permissions ||
    permissions.metadata !== "read" ||
    (item.suspended_at !== null &&
      (typeof item.suspended_at !== "string" || !Number.isFinite(Date.parse(item.suspended_at))))
  ) {
    incomplete();
  }
  const installationId = id(item.id);
  const accountId = id(account?.id);
  if (item.target_id !== undefined && id(item.target_id) !== accountId) {
    incomplete();
  }
  const levels: Record<string, string> = {};
  for (const [name, level] of Object.entries(permissions)) {
    if (
      !/^[a-z][a-z0-9_]*$/.test(name) ||
      typeof level !== "string" ||
      !permissionLevels.includes(level)
    ) {
      incomplete();
    }
    levels[name] = level;
  }
  return {
    installationId,
    accountId,
    accountLogin: login,
    accountType: type,
    permissions: levels,
    suspended: item.suspended_at !== null,
    tokenUrl: issuer.installationTokenUrl(installationId),
  };
}

// Rebuild each request locally. A malformed or skipped next link must never end a list early.
function hasNext(link: string | string[] | undefined, endpoint: string, page: number) {
  if (link === undefined) {
    return false;
  }
  const seen = new Map<string, number>();
  for (const part of (Array.isArray(link) ? link.join(",") : link).split(",")) {
    const match = /^\s*<([^<>]+)>;\s*rel="(next|prev|first|last)"\s*$/.exec(part);
    if (!match || seen.has(match[2]!)) {
      incomplete();
    }
    const url = new URL(match[1]!);
    const relation = match[2]!;
    const number = parseGitHubNumericId(url.searchParams.get("page"));
    if (
      url.origin + url.pathname !== endpoint ||
      url.username ||
      url.password ||
      url.hash ||
      url.searchParams.size !== 2 ||
      url.searchParams.get("per_page") !== String(perPage) ||
      number === undefined ||
      (relation === "next" && number !== page + 1)
    ) {
      incomplete();
    }
    seen.set(relation, number);
  }
  const last = seen.get("last");
  if (last !== undefined && (last < page || last > page !== seen.has("next"))) {
    incomplete();
  }
  return seen.has("next");
}

async function pages(
  issuer: GitHubAppSourceIssuer,
  path: "/app/installations" | "/installation/repositories",
  bearer: string,
  signal: AbortSignal,
) {
  const rows: unknown[] = [];
  let total: number | undefined;
  for (let page = 1; page <= maxPages; page++) {
    const reply = await issuer.get(`${path}?per_page=${perPage}&page=${page}`, bearer, signal);
    let items = reply.data;
    if (path === "/installation/repositories") {
      const result = asRecord(items);
      const count = result?.total_count;
      if (
        typeof count !== "number" ||
        !Number.isSafeInteger(count) ||
        count < 0 ||
        (total !== undefined && count !== total)
      ) {
        incomplete();
      }
      total = count;
      items = result?.repositories;
    }
    if (!Array.isArray(items) || items.length > perPage || (page > 1 && !items.length)) {
      incomplete();
    }
    rows.push(...items);
    if (!hasNext(reply.link, issuer.origin + path, page)) {
      if (total !== undefined && rows.length !== total) {
        incomplete();
      }
      return rows;
    }
    if (!items.length) {
      incomplete();
    }
  }
  return incomplete();
}

async function inventory(
  issuer: GitHubAppSourceIssuer,
  appId: string,
  jwt: string,
  signal: AbortSignal,
  count: unknown,
) {
  const ids = new Set<string>();
  const installations: GitHubAppInstallation[] = [];
  const rows = await pages(issuer, "/app/installations", jwt, signal);
  if (count !== undefined && count !== rows.length) {
    incomplete();
  }
  for (const value of rows) {
    // GitHub cannot narrow an enterprise installation token.
    if (asRecord(value)?.target_type === "Enterprise") {
      continue;
    }
    const installation = readInstallation(issuer, appId, value);
    if (ids.has(installation.installationId)) {
      incomplete();
    }
    ids.add(installation.installationId);
    installations.push(installation);
  }
  return installations;
}

async function inspect(
  issuer: GitHubAppSourceIssuer,
  appId: string,
  installationId: string,
  jwt: string,
  signal: AbortSignal,
) {
  const detail = await issuer.installation(appId, installationId, jwt, signal);
  if (!detail) {
    // A hidden or unavailable installation can also return 404. Confirm absence independently.
    const app = await issuer.app(appId, jwt, signal);
    const all = await inventory(issuer, appId, jwt, signal, app.installations_count);
    if (all.some((item) => item.installationId === installationId)) {
      incomplete();
    }
    return undefined;
  }
  return readInstallation(issuer, appId, detail);
}

async function revokeDiscoveryToken(
  issuer: GitHubAppSourceIssuer,
  token: string,
  removed: readonly GitHubDiscoveredRepository[],
) {
  const revoked = await issuer.revoke(token, AbortSignal.timeout(3_000)).catch(() => false);
  if (!revoked) {
    throw new GitHubRepositoryDiscoveryError("cleanup", removed);
  }
}

function readRepository(value: unknown, installation?: GitHubAppInstallation) {
  const item = asRecord(value);
  const owner = asRecord(item?.owner);
  const ownerId = id(owner?.id);
  const login = owner?.login;
  const repository = item?.full_name;
  if (
    typeof login !== "string" ||
    !repositoryPattern.test(`${login}/repository`) ||
    (owner?.type !== "User" && owner?.type !== "Organization") ||
    typeof repository !== "string" ||
    !/^[^/]+\/[A-Za-z0-9._-]{1,100}$/.test(repository) ||
    !repository.startsWith(`${login}/`) ||
    (installation &&
      (ownerId !== installation.accountId ||
        login !== installation.accountLogin ||
        owner.type !== installation.accountType))
  ) {
    incomplete();
  }
  return { repositoryId: id(item?.id), repository };
}

function stillApproved(approved: GitHubAppInstallation, current: GitHubAppInstallation) {
  return (
    !current.suspended &&
    current.installationId === approved.installationId &&
    current.accountId === approved.accountId &&
    current.accountLogin === approved.accountLogin &&
    current.accountType === approved.accountType &&
    Object.entries(approved.permissions).every(
      ([name, level]) =>
        permissionLevels.includes(level) &&
        permissionLevels.indexOf(current.permissions[name] ?? "") >=
          permissionLevels.indexOf(level),
    )
  );
}

async function repositories(
  issuer: GitHubAppSourceIssuer,
  appId: string,
  installation: GitHubAppInstallation,
  assigned: readonly GitHubDiscoveredRepository[],
  jwt: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  // Once dispatched, finish reading the bounded response even if the caller leaves.
  // Otherwise cancellation can hide the credential that we must revoke.
  const reply = await issuer
    .mint(
      installation.installationId,
      jwt,
      { permissions: { metadata: "read" } },
      AbortSignal.timeout(10_000),
    )
    .catch(() => {
      throw new GitHubRepositoryDiscoveryError("cleanup");
    });
  const token = reply.token;
  if (!isGitHubWireCredential(token)) {
    if (
      [401, 403, 404, 422].includes(reply.status) &&
      reply.packet &&
      !Object.hasOwn(reply.packet, "token")
    ) {
      incomplete();
    }
    throw new GitHubRepositoryDiscoveryError("cleanup");
  }
  const removed: GitHubDiscoveredRepository[] = [];
  try {
    const validation = validateInstallationTokenResponse(
      reply.status,
      reply.packet,
      token,
      issuer.now(),
      { kind: "metadata" },
      60_000,
    );
    if (validation.kind !== "validated") {
      incomplete();
    }
    const ids = new Map<string, string>();
    const names = new Map<string, string>();
    const result: GitHubDiscoveredRepository[] = [];
    for (const value of await pages(issuer, "/installation/repositories", token, signal)) {
      const { repositoryId, repository } = readRepository(value, installation);
      if (ids.has(repositoryId) || names.has(repository.toLowerCase())) {
        incomplete();
      }
      ids.set(repositoryId, repository.toLowerCase());
      names.set(repository.toLowerCase(), repositoryId);
      // An installation can contain valid names outside the supported Git policy, such as .github.
      if (repositoryPattern.test(repository)) {
        result.push({ repositoryId, repository });
      }
    }
    const confirmMissing = async ({ repositoryId, repository }: GitHubDiscoveredRepository) => {
      // An omission can be a page shift even when the total matched.
      const name = repository.toLowerCase();
      if (
        !repositoryPattern.test(repository) ||
        !name.startsWith(installation.accountLogin.toLowerCase() + "/") ||
        parseGitHubNumericId(repositoryId) === undefined
      ) {
        incomplete();
      }
      const path = `/repos/${repository}`;
      const membership = await issuer.get(path + "/installation", jwt, signal);
      const replacement = names.get(name);
      if (!replacement) {
        if (membership.status === 404) {
          return;
        }
        if (membership.status !== 301) {
          incomplete();
        }
        // A transfer can redirect the old path. Ignore Location and check only
        // the saved ID on our trusted origin, including public repositories.
        const moved = await issuer.get(`/repositories/${repositoryId}`, token, signal);
        if (moved.status === 404) {
          return;
        }
        const current = readRepository(moved.data);
        if (current.repositoryId !== repositoryId || current.repository.toLowerCase() === name) {
          incomplete();
        }
        return;
      }
      // A replacement keeps the same installation. Its exact metadata must
      // independently confirm the new ID before OCC can withdraw the old one.
      if (!stillApproved(installation, readInstallation(issuer, appId, membership.data))) {
        incomplete();
      }
      const exact = readRepository((await issuer.get(path, token, signal)).data, installation);
      if (exact.repository.toLowerCase() !== name || exact.repositoryId !== replacement) {
        incomplete();
      }
    };

    // Keep individually confirmed losses even if another lookup times out or
    // disagrees with the list. Never expose a partial inventory for new grants.
    let uncertain = false;
    for (const reviewed of assigned) {
      const current = ids.get(reviewed.repositoryId);
      if (current) {
        if (current !== reviewed.repository.toLowerCase()) {
          removed.push(reviewed);
        }
        continue;
      }
      try {
        signal.throwIfAborted();
        await confirmMissing(reviewed);
        removed.push(reviewed);
      } catch {
        uncertain = true;
      }
    }
    if (uncertain) {
      if (removed.length) {
        throw new GitHubRepositoryDiscoveryError("incomplete", removed);
      }
      incomplete();
    }
    return { installation, repositories: result };
  } finally {
    // The caller may have disconnected after mint. Cleanup has its own deadline.
    await revokeDiscoveryToken(issuer, token, removed);
  }
}

type Discovery = Pick<GitHubAppIntegration, "listGitHubInstallations" | "listGitHubRepositories">;
type StoredApp = Parameters<Discovery["listGitHubRepositories"]>[0];

export function createGitHubDiscovery(
  issuer: GitHubAppSourceIssuer,
  signStored: (client: StoredApp, signal: AbortSignal) => Promise<string>,
): Discovery {
  function sign(client: StoredApp, signal: AbortSignal) {
    if (
      client.kind !== "github-app" ||
      client.origin !== issuer.origin ||
      parseGitHubNumericId(client.appId) === undefined ||
      client.allowedTokenUrls.some((url) => new URL(url).origin !== issuer.origin)
    ) {
      throw new ScopeViolationError("The stored GitHub App does not match its origin.");
    }
    return signStored(client, signal);
  }
  return {
    async listGitHubInstallations(app, signal, installationIds) {
      const { appId } = app;
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
      try {
        const jwt =
          "privateKey" in app ? issuer.sign(appId, app.privateKey) : await sign(app, deadline);
        const identity = await issuer.app(appId, jwt, deadline);
        const name = identity.name;
        if (typeof name !== "string" || !name.trim() || name.length > 200 || /\p{Cc}/u.test(name)) {
          incomplete();
        }
        const installations: GitHubAppInstallation[] = [];
        if (installationIds === undefined) {
          installations.push(
            ...(await inventory(issuer, appId, jwt, deadline, identity.installations_count)),
          );
        } else {
          if (!installationIds.length || new Set(installationIds).size !== installationIds.length) {
            incomplete();
          }
          for (const installationId of installationIds) {
            // Omit only confirmed removals. Any incomplete lookup fails the whole observation.
            const installation = await inspect(issuer, appId, installationId, jwt, deadline);
            if (installation) {
              installations.push(installation);
            }
          }
        }
        deadline.throwIfAborted();
        return { appId, appName: name, installations };
      } catch {
        signal.throwIfAborted();
        return incomplete();
      }
    },
    async listGitHubRepositories(client, approved, signal, assigned = []) {
      const endpoint = issuer.installationTokenUrl(approved.installationId);
      if (
        client.kind !== "github-app" ||
        parseGitHubNumericId(approved.installationId) === undefined ||
        approved.suspended ||
        approved.tokenUrl !== endpoint ||
        !client.allowedTokenUrls.includes(endpoint)
      ) {
        throw new ScopeViolationError("The GitHub installation has no approved token destination.");
      }
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
      try {
        const jwt = await sign(client, deadline);
        const current = await inspect(issuer, client.appId, approved.installationId, jwt, deadline);
        if (!current || !stillApproved(approved, current)) {
          throw new GitHubInstallationChangedError(current);
        }
        return await repositories(issuer, client.appId, current, assigned, jwt, deadline);
      } catch (error) {
        if (
          error instanceof GitHubInstallationChangedError ||
          error instanceof GitHubRepositoryDiscoveryError
        ) {
          throw error;
        }
        signal.throwIfAborted();
        return incomplete();
      }
    },
  };
}
