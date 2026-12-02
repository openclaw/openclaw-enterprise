import type {
  PlatformDriver,
  PlatformScope,
  PlatformUninstall,
} from "@openclaw-enterprise/contracts";
import type { ControllerAuthority } from "./controller-authority.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import { ScopeViolationError } from "./errors.ts";

export function platformUninstallWorkKey(
  driverId: string,
  revisionId: string,
  attempt: number,
): string {
  return `agent_revision:${revisionId}:platform-uninstall:${driverId}:${attempt}`;
}

export function createPlatformUninstallOperations(
  installationId: string,
  drivers: readonly PlatformDriver[],
  transactions: ControllerTransactions,
  authority: ControllerAuthority,
) {
  const authorize = (actorId: string) =>
    authority.authorize(actorId, "administer", {
      kind: "installation",
      id: installationId,
    });
  function selected(driverId: string) {
    const driver = drivers.find((item) => item.id === driverId);
    if (!driver) {
      throw new ScopeViolationError("The Platform Driver is not installed.");
    }
    return driver;
  }
  async function get(actorId: string, driverId: string) {
    await authorize(actorId);
    return transactions.read(async (view) => {
      const record = await view.installations.findPlatformUninstall(driverId);
      if (record) {
        return record;
      }
      return {
        driverId,
        implementation: selected(driverId).implementation,
        state: "installed" as const,
      };
    });
  }
  async function uninstall(
    actorId: string,
    driverId: string,
  ): Promise<Readonly<PlatformUninstall>> {
    await authorize(actorId);
    return transactions.transact(
      async (unit) => {
        await unit.installations.holdPlatformDriver(driverId, "exclusive");
        await authorize(actorId);
        const current = await unit.installations.findPlatformUninstall(driverId);
        if (current?.state === "uninstalled" || current?.state === "uninstalling") {
          return current;
        }
        if (current) {
          const { failure: _failure, ...progress } = current;
          const retried = {
            ...progress,
            state: "uninstalling" as const,
            attempt: current.attempt + 1,
            updatedAt: new Date().toISOString(),
          };
          await unit.installations.savePlatformUninstall(retried);
          return retried;
        }
        const driver = selected(driverId);
        const namespaces = await unit.namespaces.listNamespaces();
        const dependentAgents: { namespaceId: string; agentId: string }[] = [];
        const remainingRevisions: PlatformScope[] = [];
        // Setup runs for every Namespace. History includes candidates and predecessors,
        // whose effects can outlive their replacement; an active pointer alone is insufficient.
        for (const namespace of namespaces) {
          for (const agent of await unit.agents.listAgents(namespace.id)) {
            let dependent = agent.platformDrivers?.includes(driverId) === true;
            for (const revision of await unit.revisions.listRevisions(namespace.id, agent.id)) {
              if (revision.platform?.some((snapshot) => snapshot.id === driverId)) {
                dependent = true;
                remainingRevisions.push({
                  namespaceId: namespace.id,
                  agentId: agent.id,
                  revisionId: revision.id,
                });
              }
            }
            if (dependent) {
              dependentAgents.push({ namespaceId: namespace.id, agentId: agent.id });
            }
          }
        }
        const now = new Date().toISOString();
        const record: PlatformUninstall = {
          driverId,
          implementation: driver.implementation,
          state: "uninstalling",
          requestedBy: actorId,
          requestedAt: now,
          updatedAt: now,
          attempt: 1,
          dependentAgents,
          remainingRevisions,
          remainingNamespaces: namespaces.map((namespace) => namespace.id),
        };
        await unit.installations.savePlatformUninstall(record);
        return record;
      },
      { readCommitted: true },
    );
  }
  return { get, uninstall };
}
