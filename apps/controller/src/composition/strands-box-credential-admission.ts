import { isDeepStrictEqual } from "node:util";
import {
  isCanonicalRepositoryGrantList,
  SOURCE_PROVIDER_PRESET_CONFIG_KEY,
  type DeploymentRequestMatch,
  type RepositoryNetworkGrant,
} from "@openclaw-enterprise/contracts";
import { ResourceStateConflictError, type ControllerOptions } from "@openclaw-enterprise/occ";

import { kubernetesNamespaceName } from "../drivers/compute/kubernetes/index.ts";
import { StrandsBoxCredentialProxyDriver } from "../drivers/credential-proxy/strands-box.ts";
import type { GitHubRepositoryRegistry } from "../drivers/repo/github/access/registry.ts";
import { StrandsBoxSandboxDriver } from "../drivers/sandbox/strands-box.ts";
import {
  STOCK_RESPONSES_MATCH,
  supportsStockPolicy,
} from "../drivers/sandbox/strands-box-model.ts";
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
  return grants.flatMap(({ repository, access }) => {
    const root = `/${repository}.git`;
    const matches: DeploymentRequestMatch[] = [
      {
        subject: "agent",
        host: "github.com",
        ports: [{ from: 443, to: 443 }],
        requestPolicy: { type: "http", method: "GET", path: `${root}/info/refs` },
      },
      {
        subject: "agent",
        host: "github.com",
        ports: [{ from: 443, to: 443 }],
        requestPolicy: { type: "http", method: "POST", path: `${root}/git-upload-pack` },
      },
    ];
    if (access === "write") {
      matches.push({
        subject: "agent",
        host: "github.com",
        ports: [{ from: 443, to: 443 }],
        requestPolicy: { type: "http", method: "POST", path: `${root}/git-receive-pack` },
      });
    }
    return matches;
  });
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
    const publication = eligibility.pullRequestRepositories.map((repository) =>
      strandsBoxPullRequestCreationRequest(repository),
    );
    const apiEndpointConfigured = sandbox.configuredNetworkEndpoints.some(
      ({ host, ports }) => host === "api.github.com" && ports.includes(443),
    );
    const publicNetworkRequests = apiEndpointConfigured
      ? input.grants.map(({ repository }) => strandsBoxRepositoryMetadataRequest(repository))
      : [];
    return { credentialRequests: [...gitRequests, ...publication], publicNetworkRequests };
  } catch {
    return undefined;
  }
}

/** The installation grant is additional to deployer and Agent Source authorization. */
export const strandsBoxAgentModelGrant: NonNullable<ControllerOptions["agentModelGrant"]> = ({
  agent,
  sandbox,
  source,
  harness,
}) => {
  const grant =
    sandbox instanceof StrandsBoxSandboxDriver ? sandbox.agentResponsesGrant : undefined;
  if (!grant) {
    return undefined;
  }
  const hasRepository = !hasEmptyRepositorySelection(agent.repositoryAccess);
  const validRepositorySelection =
    !hasRepository ||
    (grant.allowRepositoryAccess &&
      typeof agent.repositoryAccess?.githubAppClientId === "string" &&
      agent.repositoryAccess.githubAppClientId.length > 0 &&
      agent.repositoryAccess.repositories.length > 0);
  const hasPlugins = Object.keys(agent.plugins ?? {}).length !== 0;
  const validPlugins = !hasPlugins || grant.allowManagedApiSources;
  const extraSourcesAllowed = grant.allowRepositoryAccess || grant.allowManagedApiSources;
  if (
    grant.namespace !== kubernetesNamespaceName(agent.namespaceId) ||
    grant.agentId !== agent.id ||
    agent.harnessAuth?.method !== "credential_source" ||
    agent.harnessAuth.sourceId !== grant.sourceId ||
    !validRepositorySelection ||
    !validPlugins ||
    agent.networkProxy !== undefined ||
    (!extraSourcesAllowed &&
      agent.credentialSources?.some(({ sourceId }) => sourceId !== grant.sourceId)) ||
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
};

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
      allowManagedApiSources: grant.allowManagedApiSources,
    })
  );
};
