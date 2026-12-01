import type { AgentRevision } from "@openclaw-enterprise/contracts";
import type { PlatformUnitOfWork } from "@openclaw-enterprise/occ";

// Caller holds admission's Namespace and Agent locks through queue settlement.
export async function settlePlatformWithdrawal(
  unit: Pick<PlatformUnitOfWork, "agents" | "revisions">,
  revision: Pick<AgentRevision, "namespaceId" | "agentId" | "id">,
): Promise<void> {
  const { namespaceId, agentId, id } = revision;
  const cleared = await unit.agents.compareAndClearActiveRevision(namespaceId, agentId, id);
  if (cleared?.desiredRuntimeState !== "running") {
    return;
  }
  // Deploy admits a new revision and requests running before it publishes the
  // active pointer. Cleanup can still clear the old pointer during that window.
  // A failed deploy does not undo its requested state. Only a Stop or Delete
  // supersedes running without admitting another revision.
  const {
    revisions: [latest],
  } = await unit.revisions.pageRevisionSummaries(namespaceId, agentId, {
    limit: 1,
  });
  if (latest?.id === id) {
    await unit.agents.transitionAgentDesiredRuntimeState(
      namespaceId,
      agentId,
      "running",
      "stopped",
    );
  }
}
