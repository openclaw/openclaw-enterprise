import { isDeepStrictEqual } from "node:util";
import {
  SOURCE_PROVIDER_PRESET_CONFIG_KEY,
  type AgentRevision,
} from "@openclaw-enterprise/contracts";
import { ResourceStateConflictError, type ControllerOptions } from "@openclaw-enterprise/occ";

import { kubernetesNamespaceName } from "../drivers/compute/kubernetes/index.ts";
import { StrandsBoxCredentialProxyDriver } from "../drivers/credential-proxy/strands-box.ts";
import { StrandsBoxSandboxDriver } from "../drivers/sandbox/strands-box.ts";
import {
  STOCK_RESPONSES_MATCH,
  supportsStockPolicy,
  validateStockRevision,
} from "../drivers/sandbox/strands-box-model.ts";

type GrantInput = Parameters<NonNullable<ControllerOptions["agentModelGrant"]>>[0];

/** The installation grant is additional to deployer and Agent Source authorization. */
export function strandsBoxAgentModelGrant({
  agent,
  sandbox,
  source,
  harness,
}: Omit<GrantInput, "agent"> & { agent: GrantInput["agent"] | Readonly<AgentRevision> }):
  typeof STOCK_RESPONSES_MATCH | undefined {
  const grant =
    sandbox instanceof StrandsBoxSandboxDriver ? sandbox.agentResponsesGrant : undefined;
  if (!grant) {
    return undefined;
  }
  // Admission checks the draft. Reconciliation checks the immutable consumers
  // that were actually admitted, even after the next draft has been saved.
  const matches =
    "agentId" in agent
      ? grant.agentId === agent.agentId && validateStockRevision(agent).sourceId === grant.sourceId
      : grant.agentId === agent.id &&
        agent.harnessAuth?.method === "credential_source" &&
        agent.harnessAuth.sourceId === grant.sourceId &&
        (agent.repositoryAccess === undefined ||
          isDeepStrictEqual(agent.repositoryAccess, {
            defaultProfile: "github-repository",
            repositories: [],
          })) &&
        Object.keys(agent.plugins ?? {}).length === 0 &&
        agent.networkProxy === undefined &&
        !agent.credentialSources?.some(({ sourceId }) => sourceId !== grant.sourceId);
  if (
    !matches ||
    grant.namespace !== kubernetesNamespaceName(agent.namespaceId) ||
    source?.id !== grant.sourceId ||
    source.namespaceId !== agent.namespaceId ||
    source.state !== "ready" ||
    source.type !== "static" ||
    source.connectionTemplateId !== undefined ||
    source.config[SOURCE_PROVIDER_PRESET_CONFIG_KEY] !== "openai" ||
    harness.id !== "codex" ||
    harness.mode !== "dedicated"
  ) {
    throw new ResourceStateConflictError(
      "Staged Strands Box requires the configured Agent and its approved OpenAI Source on a dedicated Codex Harness without other consumers.",
    );
  }
  return STOCK_RESPONSES_MATCH;
}

export const supportsStrandsBoxCredentialDeployment: NonNullable<
  ControllerOptions["supportsCredentialDeployment"]
> = ({ sandbox, proxy, policy }) => {
  if (
    !(sandbox instanceof StrandsBoxSandboxDriver) ||
    !(proxy instanceof StrandsBoxCredentialProxyDriver)
  ) {
    return false;
  }
  const grant = sandbox.agentResponsesGrant;
  const source = policy.bindings[0]?.sourceRef;
  return (
    grant !== undefined &&
    sandbox.id === proxy.id &&
    source?.id === grant.sourceId &&
    kubernetesNamespaceName(source.namespaceId) === grant.namespace &&
    supportsStockPolicy(policy)
  );
};
