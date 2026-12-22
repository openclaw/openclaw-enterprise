import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import {
  GITHUB_REPOSITORY_REGISTRY_MAX_BYTES,
  validateGitHubRepositoryRegistry,
} from "../../drivers/repo/github/access/registry.ts";
import type { GitHubRepositoryRegistry } from "../../drivers/repo/github/access/registry.ts";
import { readPublicFile } from "./public-file.ts";

/** ConfigMap projections may use symlinks; one opened regular file supplies the snapshot. */
export async function readPublicRepositoryRegistry(
  path: string,
  maximumBytes: number,
): Promise<unknown> {
  if (!isAbsolute(path) || resolve(path) !== path) {
    throw new Error("invalid-repository-registry");
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const bytes = await readPublicFile(handle, path, maximumBytes, "invalid-repository-registry");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error("invalid-repository-registry");
  } finally {
    await handle.close();
  }
}

export async function loadGitHubRepositoryRegistry(
  path: string,
  expectedBackendId: string,
  options: { readonly allowNameOnlyNativeRepositories?: boolean } = {},
): Promise<GitHubRepositoryRegistry> {
  try {
    return validateGitHubRepositoryRegistry(
      await readPublicRepositoryRegistry(path, GITHUB_REPOSITORY_REGISTRY_MAX_BYTES),
      expectedBackendId,
      options,
    );
  } catch {
    throw new Error("invalid-repository-registry");
  }
}
