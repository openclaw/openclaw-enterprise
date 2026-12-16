import { sha256Hex } from "@openclaw-enterprise/utils";

export function credentialDeploymentTargetName(agentId: string, revisionId: string) {
  return `credential-target-${sha256Hex(agentId, 12)}-rev-${sha256Hex(revisionId, 12)}`;
}
