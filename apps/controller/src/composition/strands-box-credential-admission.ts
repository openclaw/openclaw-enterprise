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
  type GitHubRepositoryRegistry,
} from "../drivers/repo/github/access/registry.ts";
import { StrandsBoxSandboxDriver } from "../drivers/sandbox/strands-box/driver.ts";
import { gitOperationsForGrant } from "../drivers/sandbox/strands-box/config.ts";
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
        apiLimits?.pull_requests !== undefined && apiLimits.pull_requests !== "none",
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

// The stock launcher pins Box 0.3.3. Its direct API route verifies upstream TLS,
// checks the Agent's exact method and path before sending, and has no backend rewrite.
export function supportsStrandsBoxIssueCreation(sandbox: unknown): boolean {
  return (
    sandbox instanceof StrandsBoxSandboxDriver &&
    sandbox.agentResponsesGrant?.allowRepositoryAccess === true &&
    sandbox.configuredNetworkEndpoints.some(
      ({ host, ports }) => host === "api.github.com" && ports.includes(443),
    )
  );
}

export function strandsBoxRepositoryMetadataRequest(repository: string): DeploymentRequestMatch {
  return {
    subject: "agent",
    host: "api.github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "GET", path: `/repos/${repository}` },
  };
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
    const apiEndpointConfigured = sandbox.configuredNetworkEndpoints.some(
      ({ host, ports }) => host === "api.github.com" && ports.includes(443),
    );
    const publication = apiEndpointConfigured
      ? eligibility.pullRequestRepositories.map(strandsBoxPullRequestCreationRequest)
      : [];
    // Eligibility pairs each granted name with the ID verified on the finite App token.
    const pinnedIds = new Set(input.bindings.map(({ grant }) => grant.repositoryId));
    const issues =
      supportsStrandsBoxIssueCreation(sandbox) &&
      eligibility.issueRepositories.every(({ repositoryId }) => pinnedIds.has(repositoryId))
        ? eligibility.issueRepositories.map(({ repositoryId }) =>
            githubIssueCreationRequest(repositoryId),
          )
        : [];
    const publicNetworkRequests = apiEndpointConfigured
      ? input.grants.map(({ repository }) => strandsBoxRepositoryMetadataRequest(repository))
      : [];
    return {
      credentialRequests: [...gitRequests, ...publication, ...issues].map(githubCredentialRule),
      publicNetworkRequests,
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
      return (
        validateStockRevision(revision, {
          endpoints:
            sandbox instanceof StrandsBoxSandboxDriver ? sandbox.configuredNetworkEndpoints : [],
          allowRepositoryAccess: grant.allowRepositoryAccess,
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

export const supportsStrandsBoxCredentialDeployment: NonNullable<
  ControllerOptions["supportsCredentialDeployment"]
> = ({ sandbox, proxy, policy, explain }) => {
  if (
    !(sandbox instanceof StrandsBoxSandboxDriver) ||
    !(proxy instanceof StrandsBoxCredentialProxyDriver)
  ) {
    return false;
  }
  const grant = sandbox.agentResponsesGrant;
  const model = policy.bindings.find(({ consumer }) => consumer.kind === "model");
  return (
    grant !== undefined &&
    sandbox.id === proxy.id &&
    model?.sourceRef.id === grant.sourceId &&
    policy.bindings.every(
      ({ sourceRef }) => kubernetesNamespaceName(sourceRef.namespaceId) === grant.namespace,
    ) &&
    supportsStockPolicy(policy, {
      endpoints: sandbox.configuredNetworkEndpoints,
      allowRepositoryAccess: grant.allowRepositoryAccess,
      ...(explain ? { explain } : {}),
    })
  );
};
