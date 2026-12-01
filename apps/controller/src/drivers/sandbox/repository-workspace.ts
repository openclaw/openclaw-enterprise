import type { AgentRevision } from "@openclaw-enterprise/contracts";
import { decodeReplacementRuntime } from "../compute/kubernetes/replacement-runtime.ts";
import {
  inspectedWorkspaceNodeRoute,
  workspaceNodePathFor,
} from "./openshell-workspace-node-policy.ts";

type WorkspaceAgent = Pick<AgentRevision, "namespaceId" | "agentId" | "gatewayManagedMode">;

export function admitsRepositoryWorkspace(revision: WorkspaceAgent, url: string): boolean {
  if (revision.gatewayManagedMode !== true) {
    return false;
  }
  try {
    inspectedWorkspaceNodeRoute(
      url,
      { url },
      workspaceNodePathFor(revision.namespaceId, revision.agentId),
    );
    return true;
  } catch {
    return false;
  }
}

export function admitsFrozenWorkspace(
  revision: Readonly<AgentRevision>,
  image: string,
  url: string,
  integrationMode: "legacy" | "service",
): boolean {
  const images = decodeReplacementRuntime(revision.compute.runtimeInputs);
  return (
    images?.scope === "repository-policy" &&
    (revision.harness.id === "openclaw" ? images.gateway === image : images.agent === image) &&
    images.workspace?.url === url &&
    images.workspace.mode === integrationMode &&
    (revision.harness.id !== "openclaw" || integrationMode === "service") &&
    admitsRepositoryWorkspace(revision, url)
  );
}
