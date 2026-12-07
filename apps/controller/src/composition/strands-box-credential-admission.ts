import { isDeepStrictEqual } from "node:util";
import {
  isCanonicalRepositoryGrantList,
  SOURCE_PROVIDER_PRESET_CONFIG_KEY,
  type AgentRevision,
  type DeploymentRequestMatch,
  type RepositoryNetworkGrant,
} from "@openclaw-enterprise/contracts";
import { ResourceStateConflictError, type ControllerOptions } from "@openclaw-enterprise/occ";

import { kubernetesNamespaceName } from "../drivers/compute/kubernetes/index.ts";
import { StrandsBoxCredentialProxyDriver } from "../drivers/credential-proxy/strands-box/driver.ts";
import {
  githubCredentialRule,
  githubIssueCreationRequest,
  githubRepositoryReadForAgent,
  type GitHubRepositoryRegistry,
} from "../drivers/repo/github/access/registry.ts";
import { StrandsBoxSandboxDriver } from "../drivers/sandbox/strands-box/driver.ts";
import { gitOperationsForGrant } from "../drivers/sandbox/strands-box/config.ts";
import { githubActionsDownloadGrants } from "../drivers/repo/github/actions-downloads.ts";
import {
  STOCK_RESPONSES_MATCH,
  supportsStockPolicy,
  validateStockRevision,
} from "../drivers/sandbox/strands-box/model.ts";
import { resolveStagedRepositoryEligibility } from "./openshell-credential-admission.ts";

function hasEmptyRepositorySelection(repositoryAccess: unknown): boolean {
  return (
    repositoryAccess === undefined ||
    isDeepStrictEqual(repositoryAccess, {
      defaultProfile: "github-repository",
      repositories: [],
    })
  );
}

/** Build whole-Agent Git smart-HTTP request matches for canonical GitHub repository grants. */
export function strandsBoxRepositoryCredentialRequests(
  grants: readonly RepositoryNetworkGrant[],
): readonly DeploymentRequestMatch[] {
  if (
    !isCanonicalRepositoryGrantList(grants) ||
    grants.length === 0 ||
    grants.some(
      ({ apiLimits }) =>
        (apiLimits?.issues !== undefined && apiLimits.issues !== "none") ||
        (apiLimits?.pull_requests !== undefined && apiLimits.pull_requests !== "none"),
    )
  ) {
    throw new Error("Expected finite canonical Git-only repository grants.");
  }
  return grants.flatMap(({ repository, access }) =>
    gitOperationsForGrant(repository, access).map((operation): DeploymentRequestMatch => ({
      subject: "agent",
      host: "github.com",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http", ...operation },
    })),
  );
}

export function strandsBoxPullRequestCreationRequest(repository: string): DeploymentRequestMatch {
  return {
    subject: "agent",
    host: "api.github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "POST", path: `/repos/${repository}/pulls` },
  };
}

export function strandsBoxRepositoryMetadataRequest(repository: string): DeploymentRequestMatch {
  return {
    subject: "agent",
    host: "api.github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "GET", path: `/repos/${repository}` },
  };
}

export function hasGitHubApiEndpoint(sandbox: StrandsBoxSandboxDriver) {
  return sandbox.configuredNetworkEndpoints.some(
    ({ host, ports }) => host === "api.github.com" && ports.includes(443),
  );
}

/** Revalidate a GitHub App Source and Agent grants for whole-Agent Strands Box delivery. */
export function admitStrandsBoxRepositoryCredentials(
  registry: GitHubRepositoryRegistry | undefined,
  input: Parameters<NonNullable<ControllerOptions["repositoryCredentialAdmission"]>>[0],
): ReturnType<NonNullable<ControllerOptions["repositoryCredentialAdmission"]>> {
  try {
    const sandbox = input.sandbox;
    if (
      !(sandbox instanceof StrandsBoxSandboxDriver) ||
      !sandbox.agentResponsesGrant?.allowRepositoryAccess
    ) {
      return undefined;
    }
    const eligibility = resolveStagedRepositoryEligibility(registry, input);
    if (!eligibility) {
      return undefined;
    }
    const gitRequests = strandsBoxRepositoryCredentialRequests(input.grants);
    const apiEndpointConfigured = hasGitHubApiEndpoint(sandbox);
    const apiRequests = apiEndpointConfigured
      ? [
          ...eligibility.pullRequestRepositories.map(strandsBoxPullRequestCreationRequest),
          ...eligibility.issueRepositories.map((repository) =>
            githubIssueCreationRequest(repository, { subject: "agent" }),
          ),
          ...eligibility.reads.map(githubRepositoryReadForAgent),
        ]
      : [];
    const publicNetworkRequests = apiEndpointConfigured
      ? input.grants.map(({ repository }) => strandsBoxRepositoryMetadataRequest(repository))
      : [];
    const actionsDownloadsEnabled =
      sandbox.agentResponsesGrant.allowRepositoryAccess &&
      sandbox.networkEgressMode === "public-https-443" &&
      (input.enforceAdmissionOptOut === false || sandbox.agentResponsesGrant.allowActionsDownloads);
    const deploymentNetworkGrants =
      eligibility.actionsDownloadsEligible && actionsDownloadsEnabled
        ? githubActionsDownloadGrants("agent")
        : [];
    return {
      credentialRequests: [...gitRequests, ...apiRequests].map(githubCredentialRule),
      publicNetworkRequests,
      ...(deploymentNetworkGrants.length > 0 && { deploymentNetworkGrants }),
    };
  } catch {
    return undefined;
  }
}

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
    source.type !== "static" ||
    source.connectionTemplateId !== undefined ||
    source.config[SOURCE_PROVIDER_PRESET_CONFIG_KEY] !== "openai" ||
    harness.id !== "codex" ||
    harness.mode !== "dedicated"
  ) {
    throw new ResourceStateConflictError(
      "Staged Strands Box requires the configured Agent and its approved OpenAI Source on a dedicated Codex Harness without unapproved consumers.",
    );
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
    sandbox.agentResponsesGrant !== undefined &&
    supportsStrandsBoxPair({ ...input, sandbox, proxy, grant: sandbox.agentResponsesGrant })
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
  grant: NonNullable<StrandsBoxSandboxDriver["agentResponsesGrant"]>;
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
