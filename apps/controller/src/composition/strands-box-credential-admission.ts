import { isDeepStrictEqual } from "node:util";
import {
  SOURCE_PROVIDER_PRESET_CONFIG_KEY,
  type AgentRevision,
} from "@openclaw-enterprise/contracts";
import { ResourceStateConflictError, type ControllerOptions } from "@openclaw-enterprise/occ";

import { kubernetesNamespaceName } from "../drivers/compute/kubernetes/index.ts";
import { StrandsBoxCredentialProxyDriver } from "../drivers/credential-proxy/strands-box/driver.ts";
import { StrandsBoxSandboxDriver } from "../drivers/sandbox/strands-box/driver.ts";
import {
  supportsStockPolicy,
  validateStockRevision,
} from "../drivers/sandbox/strands-box/model.ts";

function hasEmptyRepositorySelection(repositoryAccess: unknown): boolean {
  return (
    repositoryAccess === undefined ||
    isDeepStrictEqual(repositoryAccess, {
      defaultProfile: "github-repository",
      repositories: [],
    })
  );
}

type GrantInput = Parameters<NonNullable<ControllerOptions["agentModelGrant"]>>[0];

/** The installation grant is additional to deployer and Agent Source authorization. */
export function strandsBoxAgentModelGrant({
  agent,
  sandbox,
  source,
  harness,
}: Omit<GrantInput, "agent"> & {
  agent: GrantInput["agent"] | Readonly<AgentRevision>;
}): "agent" | undefined {
  const grant = sandbox instanceof StrandsBoxSandboxDriver ? sandbox.agentModelGrant : undefined;
  if (!grant) {
    return undefined;
  }
  const matchesRevision = (revision: Readonly<AgentRevision>): boolean => {
    if (grant.agentId !== revision.agentId) {
      return false;
    }
    try {
      const egressMode =
        sandbox instanceof StrandsBoxSandboxDriver ? sandbox.networkEgressMode : undefined;
      return (
        validateStockRevision(revision, {
          endpoints:
            sandbox instanceof StrandsBoxSandboxDriver ? sandbox.configuredNetworkEndpoints : [],
          allowRepositoryAccess: grant.allowRepositoryAccess,
          // Saved-revision reconciliation preserves frozen Actions downloads even if the
          // admission-only opt-out (grant.allowActionsDownloads: false) is later toggled.
          allowActionsDownloads: grant.allowRepositoryAccess && egressMode === "public-https-443",
          egressMode,
        }).sourceId === grant.sourceId
      );
    } catch {
      return false;
    }
  };
  // Admission checks the draft. Reconciliation checks the immutable consumers
  // that were actually admitted, even after the next draft has been saved.
  const matches =
    "agentId" in agent
      ? matchesRevision(agent)
      : (() => {
          const hasRepository = !hasEmptyRepositorySelection(agent.repositoryAccess);
          const validRepositorySelection =
            !hasRepository ||
            (grant.allowRepositoryAccess &&
              typeof agent.repositoryAccess?.githubAppClientId === "string" &&
              agent.repositoryAccess.githubAppClientId.length > 0 &&
              agent.repositoryAccess.repositories.length > 0);
          return (
            grant.agentId === agent.id &&
            agent.harnessAuth?.method === "credential_source" &&
            agent.harnessAuth.sourceId === grant.sourceId &&
            validRepositorySelection &&
            Object.keys(agent.plugins ?? {}).length === 0 &&
            agent.networkProxy === undefined &&
            !agent.credentialSources?.some(
              ({ sourceId, environment }) =>
                sourceId !== grant.sourceId &&
                environment === undefined &&
                !grant.allowRepositoryAccess,
            )
          );
        })();
  if (
    !matches ||
    grant.namespace !== kubernetesNamespaceName(agent.namespaceId) ||
    source?.id !== grant.sourceId ||
    source.namespaceId !== agent.namespaceId ||
    source.state !== "ready" ||
    !(
      (source.type === "static" &&
        (source.connectionTemplateId !== undefined ||
          source.config[SOURCE_PROVIDER_PRESET_CONFIG_KEY] === "openai")) ||
      (source.type === "oauth2-refresh-token" &&
        source.consent.kind === "builtin_codex" &&
        source.consent.revocationRequestedBy === undefined &&
        source.consent.revokedAt === undefined)
    ) ||
    harness.id !== "codex" ||
    harness.mode !== "dedicated"
  ) {
    throw new ResourceStateConflictError(
      "Staged Strands Box requires the configured Agent and its approved model Source on a dedicated Codex Harness without unapproved consumers.",
    );
  }
  return "agent";
}

type DeploymentSupportInput = Parameters<
  NonNullable<ControllerOptions["supportsCredentialDeployment"]>
>[0] & { readonly enforceAdmissionOptOut?: boolean };

export function supportsStrandsBoxCredentialDeployment(input: DeploymentSupportInput): boolean {
  const { sandbox, proxy } = input;
  return (
    sandbox instanceof StrandsBoxSandboxDriver &&
    proxy instanceof StrandsBoxCredentialProxyDriver &&
    sandbox.agentModelGrant !== undefined &&
    supportsStrandsBoxPair({ ...input, sandbox, proxy, grant: sandbox.agentModelGrant })
  );
}

export function supportsStrandsBoxPair({
  sandbox,
  proxy,
  grant,
  policy,
  explain,
  enforceAdmissionOptOut,
  deploymentGrants,
}: {
  sandbox: StrandsBoxSandboxDriver;
  proxy: StrandsBoxCredentialProxyDriver;
  grant: NonNullable<StrandsBoxSandboxDriver["agentModelGrant"]>;
  policy: DeploymentSupportInput["policy"];
  explain?: DeploymentSupportInput["explain"];
  enforceAdmissionOptOut?: boolean;
  deploymentGrants?: DeploymentSupportInput["deploymentGrants"];
}): boolean {
  const model = policy.bindings.find(({ consumer }) => consumer.kind === "model");
  const allowActionsDownloads =
    enforceAdmissionOptOut === false
      ? grant.allowRepositoryAccess && sandbox.networkEgressMode === "public-https-443"
      : grant.allowActionsDownloads;
  return (
    proxy.isPairedWith(sandbox) &&
    model?.sourceRef.id === grant.sourceId &&
    policy.bindings.every(
      ({ sourceRef }) => kubernetesNamespaceName(sourceRef.namespaceId) === grant.namespace,
    ) &&
    supportsStockPolicy(policy, {
      endpoints: sandbox.configuredNetworkEndpoints,
      allowRepositoryAccess: grant.allowRepositoryAccess,
      ...(explain ? { explain } : {}),
      allowActionsDownloads,
      deploymentGrants,
      egressMode: sandbox.networkEgressMode,
    })
  );
}
