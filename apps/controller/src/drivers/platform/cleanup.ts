import type { AgentRevision, PlatformDriver } from "@openclaw-enterprise/contracts";
import { ScopeViolationError } from "@openclaw-enterprise/occ";
import { cleanupKerberos } from "./kerberos.ts";

// A removed implementation may only finish its own cleanup. Never reconstruct
// execution settings or a runnable Driver from an admitted contribution.
export function retiredPlatformCleanup(
  implementation: string,
): PlatformDriver["cleanup"] | undefined {
  return implementation === "kerberos" ? cleanupKerberos : undefined;
}

export function revisionPlatformCleanup(
  revision: Readonly<AgentRevision>,
  drivers: readonly PlatformDriver[],
) {
  return (revision.platform ?? []).map((snapshot) => {
    const driver = drivers.find(
      (item) => item.id === snapshot.id && item.implementation === snapshot.implementation,
    );
    const cleanup = driver
      ? driver.cleanup.bind(driver)
      : retiredPlatformCleanup(snapshot.implementation);
    if (
      !cleanup ||
      snapshot.namespaceId !== revision.namespaceId ||
      snapshot.agentId !== revision.agentId ||
      snapshot.revisionId !== revision.id
    ) {
      throw new ScopeViolationError(
        "The Platform cleanup handler or revision owner is unavailable.",
      );
    }
    return { cleanup, snapshot };
  });
}
