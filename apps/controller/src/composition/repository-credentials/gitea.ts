import type { GiteaRepositoryCredentialBackendDefinition } from "@openclaw-enterprise/contracts";
import { GiteaRepositoryDriver } from "../../drivers/repo/gitea/index.ts";
import { readPublicRepositoryRegistry } from "./registry.ts";

const maximumRegistryBytes = 256 * 1024;

export async function loadGiteaRepositoryPolicy(
  backend: GiteaRepositoryCredentialBackendDefinition,
  selection: Readonly<{ id: string; configuration: Readonly<{ sessionDurationSeconds: number }> }>,
) {
  const repositoryOwner = Object.freeze({
    driverId: selection.id,
    implementation: "gitea" as const,
    backendId: backend.id,
  });
  let registry: unknown;
  try {
    registry = await readPublicRepositoryRegistry(
      backend.configuration.registryPath,
      maximumRegistryBytes,
    );
  } catch {
    throw new Error("The Gitea repository registry is invalid.");
  }
  const policy = new GiteaRepositoryDriver(repositoryOwner, registry, selection.configuration);
  return Object.freeze({
    repositoryOwner,
    repositoryAdmission: Object.freeze({ policy, backendId: backend.id }),
  });
}
