import type { InstallationRuntimeDrivers } from "../installation-config.ts";

export type RepositoryGitCustody = { readonly kind: "native-broker" | "unavailable" };

/** Select custody for the worker-owned native Repository broker. */
export function repositoryGitAuthority(drivers: InstallationRuntimeDrivers): RepositoryGitCustody {
  return {
    kind: drivers.repositoryOwner?.controlSocket === undefined ? "unavailable" : "native-broker",
  };
}
