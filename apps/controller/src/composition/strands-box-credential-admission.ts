import {
  SOURCE_PROVIDER_PRESET_CONFIG_KEY,
  type AgentRevision,
  type RepositoryAccess,
} from "@openclaw-enterprise/contracts";
import { ResourceStateConflictError, type ControllerOptions } from "@openclaw-enterprise/occ";

import { kubernetesNamespaceName } from "../drivers/compute/kubernetes/index.ts";
import { StrandsBoxCredentialProxyDriver } from "../drivers/credential-proxy/strands-box/driver.ts";
import { StrandsBoxSandboxDriver } from "../drivers/sandbox/strands-box/driver.ts";
import {
  STOCK_RESPONSES_MATCH,
  supportsStockPolicy,
  validateStockRevision,
} from "../drivers/sandbox/strands-box/model.ts";

function hasEmptyRepositorySelection(access: RepositoryAccess | undefined): boolean {
  // OCC validates saved assignments. An editor can remove every repository
  // while keeping the versioned Client and installation for future selections.
  return (
    access === undefined ||
    (access.defaultProfile === "github-repository" &&
      access.repositories.length === 0 &&
      (access.githubAppClientId === undefined ||
        (access.githubInstallationId !== undefined && access.assignmentVersion !== undefined)))
  );
}

type GrantInput = Parameters<NonNullable<ControllerOptions["agentModelGrant"]>>[0];

const STAGED_MODEL_GRANT_ERROR =
  "Staged Strands Box requires an approved OpenAI Source in its configured Namespace on a dedicated Codex Harness without unapproved consumers.";

/** Box can enforce only whole-Agent routes. OCC checks Source grants for each deployment. */
export function strandsBoxAgentModelGrant({
  agent,
  sandbox,
  source,
  harness,
}: Omit<GrantInput, "agent"> & { agent: GrantInput["agent"] | Readonly<AgentRevision> }):
  typeof STOCK_RESPONSES_MATCH | undefined {
  if (!(sandbox instanceof StrandsBoxSandboxDriver) || !sandbox.managedNamespace) {
    return undefined;
  }
  if (
    sandbox.managedNamespace !== kubernetesNamespaceName(agent.namespaceId) ||
    !source ||
    agent.harnessAuth?.method !== "credential_source" ||
    agent.harnessAuth.sourceId !== source.id ||
    source.namespaceId !== agent.namespaceId ||
    source.state !== "ready" ||
    source.type !== "static" ||
    source.connectionTemplateId !== undefined ||
    source.config[SOURCE_PROVIDER_PRESET_CONFIG_KEY] !== "openai" ||
    harness.id !== "codex" ||
    harness.mode !== "dedicated" ||
    (!("agentId" in agent) &&
      (Object.keys(agent.plugins ?? {}).length !== 0 ||
        agent.networkProxy !== undefined ||
        (sandbox.guardedModelOnly &&
          (!hasEmptyRepositorySelection(agent.repositoryAccess) ||
            agent.credentialSources?.some(({ sourceId }) => sourceId !== source.id) === true))))
  ) {
    throw new ResourceStateConflictError(STAGED_MODEL_GRANT_ERROR);
  }
  if ("agentId" in agent) {
    try {
      validateStockRevision(agent, sandbox.stockPolicyCapabilities);
    } catch {
      throw new ResourceStateConflictError(STAGED_MODEL_GRANT_ERROR);
    }
  }
  return STOCK_RESPONSES_MATCH;
}

type DeploymentSupportInput = Parameters<
  NonNullable<ControllerOptions["supportsCredentialDeployment"]>
>[0] & { readonly enforceAdmissionOptOut?: boolean };

export function supportsStrandsBoxCredentialDeployment(input: DeploymentSupportInput): boolean {
  const { sandbox, proxy } = input;
  return (
    sandbox instanceof StrandsBoxSandboxDriver &&
    proxy instanceof StrandsBoxCredentialProxyDriver &&
    supportsStrandsBoxPair({ ...input, sandbox, proxy })
  );
}

export function supportsStrandsBoxPair({
  sandbox,
  proxy,
  policy,
  explain,
  enforceAdmissionOptOut,
  deploymentGrants,
}: {
  sandbox: StrandsBoxSandboxDriver;
  proxy: StrandsBoxCredentialProxyDriver;
  policy: DeploymentSupportInput["policy"];
  explain?: DeploymentSupportInput["explain"];
  enforceAdmissionOptOut?: boolean;
  deploymentGrants?: DeploymentSupportInput["deploymentGrants"];
}): boolean {
  return (
    proxy.isPairedWith(sandbox) &&
    policy.bindings.every(
      ({ sourceRef }) =>
        kubernetesNamespaceName(sourceRef.namespaceId) === sandbox.managedNamespace,
    ) &&
    supportsStockPolicy(policy, {
      ...sandbox.stockPolicyCapabilities,
      ...(explain ? { explain } : {}),
      allowActionsDownloads:
        !sandbox.guardedModelOnly &&
        (enforceAdmissionOptOut === false || sandbox.deploymentNetworkGrantsEnabled),
      deploymentGrants,
    })
  );
}
