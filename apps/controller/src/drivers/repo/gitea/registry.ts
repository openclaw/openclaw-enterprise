import { isIP } from "node:net";

import { asRecord } from "@openclaw-enterprise/utils";

export type GiteaAccess = "read" | "write";

export interface GiteaRepositoryRegistration {
  readonly repositoryRef: string;
  readonly repositoryId: string;
  readonly repository: string;
  readonly namespaces: readonly Readonly<{
    namespaceId: string;
    sourceId: string;
    maximumAccess: GiteaAccess;
  }>[];
}

export interface GiteaRepositoryRegistry {
  readonly version: 1;
  readonly backendId: string;
  readonly providerInstanceId: string;
  readonly origin: string;
  readonly repositories: readonly GiteaRepositoryRegistration[];
}

const selector = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const repository = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$/u;
const namespace = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const domain = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/u;

function invalidRegistry(): never {
  throw new Error("The Gitea repository registry is invalid.");
}

function recordWithKeys(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const record = asRecord(value);
  if (
    !record ||
    Object.keys(record).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(record, key))
  ) {
    return invalidRegistry();
  }
  return record;
}

function isMatching(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function gitOrigin(value: unknown): string {
  const origin = typeof value === "string" ? URL.parse(value) : null;
  if (
    !origin ||
    origin.protocol !== "https:" ||
    origin.port === "0" ||
    (value !== origin.origin && value !== origin.origin + "/") ||
    !domain.test(origin.hostname) ||
    isIP(origin.hostname)
  ) {
    return invalidRegistry();
  }
  return origin.origin;
}

function registration(value: unknown): GiteaRepositoryRegistration {
  const {
    repositoryRef,
    repositoryId,
    repository: path,
    namespaces,
  } = recordWithKeys(value, ["repositoryRef", "repositoryId", "repository", "namespaces"]);
  if (
    !isMatching(repositoryRef, selector) ||
    !isMatching(repositoryId, /^[1-9][0-9]{0,15}$/u) ||
    !Number.isSafeInteger(Number(repositoryId)) ||
    !isMatching(path, repository) ||
    path.endsWith(".git") ||
    !Array.isArray(namespaces) ||
    namespaces.length === 0
  ) {
    return invalidRegistry();
  }
  const seen = new Set<string>();
  const policies = namespaces.map((value) => {
    const { namespaceId, sourceId, maximumAccess } = recordWithKeys(value, [
      "namespaceId",
      "sourceId",
      "maximumAccess",
    ]);
    if (
      !isMatching(namespaceId, namespace) ||
      seen.has(namespaceId) ||
      !isMatching(sourceId, selector) ||
      (maximumAccess !== "read" && maximumAccess !== "write")
    ) {
      return invalidRegistry();
    }
    seen.add(namespaceId);
    return Object.freeze({ namespaceId, sourceId, maximumAccess });
  });
  return Object.freeze({
    repositoryRef,
    repositoryId,
    repository: path,
    namespaces: Object.freeze(policies),
  });
}

export function validateGiteaRepositoryRegistry(
  input: unknown,
  expectedBackendId: string,
): GiteaRepositoryRegistry {
  const { version, backendId, providerInstanceId, origin, repositories } = recordWithKeys(input, [
    "version",
    "backendId",
    "providerInstanceId",
    "origin",
    "repositories",
  ]);
  if (
    version !== 1 ||
    backendId !== expectedBackendId ||
    !isMatching(backendId, selector) ||
    !isMatching(providerInstanceId, selector) ||
    !Array.isArray(repositories) ||
    repositories.length === 0
  ) {
    return invalidRegistry();
  }
  const registered = repositories.map(registration);
  // OCC must be able to return each Namespace's entire catalog in one options response.
  const optionsByNamespace = new Map<string, number>();
  for (const entry of registered) {
    for (const { namespaceId } of entry.namespaces) {
      const count = (optionsByNamespace.get(namespaceId) ?? 0) + 1;
      if (count > 1001) {
        throw new Error("The Gitea registry allows at most 1,001 repositories per Namespace.");
      }
      optionsByNamespace.set(namespaceId, count);
    }
  }
  for (const key of ["repositoryRef", "repositoryId", "repository"] as const) {
    if (new Set(registered.map((entry) => entry[key])).size !== registered.length) {
      return invalidRegistry();
    }
  }
  return Object.freeze({
    version,
    backendId,
    providerInstanceId,
    origin: gitOrigin(origin),
    repositories: Object.freeze(registered),
  });
}
