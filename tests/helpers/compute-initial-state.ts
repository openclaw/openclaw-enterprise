import type { ComputeInitialStateReference } from "../../packages/contracts/src/index.ts";

export function initialStateReference(
  namespaceId: string,
  agentId: string,
): ComputeInitialStateReference {
  return {
    namespaceId,
    agentId,
    restoreId: "import-one",
    archiveDigest: "a".repeat(64),
    imageDigest: `sha256:${"b".repeat(64)}`,
    workspaceManifestDigest: "c".repeat(64),
  };
}
