import { createHash } from "node:crypto";

import {
  sandboxDeploymentNetworkRequests,
  type Agent,
  type AgentConfiguration,
  type AgentConfigurationReview,
  type AgentRevision,
  type Configuration,
  type ResolvedAgentConfiguration,
  type SandboxNetworkGrant,
} from "@openclaw-enterprise/contracts";
import { immutableCopy } from "@openclaw-enterprise/utils";

import { canonicalProvisioningJson } from "./agent-provisioning.ts";
import type { NormalizedDeploymentInput } from "./deployment-authorization.ts";
import type { RevisionReviewSnapshot } from "./ports/agent-reads.ts";
import { ResourceStateConflictError } from "./errors.ts";

export function authoredAgentConfiguration(
  agent: Agent,
  configuration: Configuration,
  networkAdditions: readonly SandboxNetworkGrant[],
  {
    development,
    harnessOverrides,
  }: Pick<NormalizedDeploymentInput, "development" | "harnessOverrides">,
): AgentConfiguration {
  return immutableCopy({
    configurationId: configuration.id,
    configurationGeneration: configuration.generation,
    values: configuration.values,
    ...(configuration.secretBindings && { secretBindings: configuration.secretBindings }),
    backendId: agent.backendId,
    executionMode: agent.executionMode,
    gatewayManagedMode: agent.gatewayManagedMode,
    harnessAuth: agent.harnessAuth,
    ...(agent.modelProviderId && { modelProviderId: agent.modelProviderId }),
    ...(agent.credentialSources && { credentialSources: agent.credentialSources }),
    ...(agent.networkProxy && { networkProxy: agent.networkProxy }),
    ...(agent.pluginDriver && { pluginDriver: agent.pluginDriver }),
    ...(agent.plugins && { plugins: agent.plugins }),
    ...(agent.pluginApprovers && { pluginApprovers: agent.pluginApprovers }),
    ...(agent.repositoryAccess && { repositoryAccess: agent.repositoryAccess }),
    platformDrivers: agent.platformDrivers ?? [],
    networkAdditions,
    development,
    harnessOverrides,
  });
}

/** The approved revision already stores the resolved inputs. Never recompile a historical policy. */
function resolvedConfiguration(
  settings: AgentRevision,
  sourceNames: Readonly<Record<string, string>>,
): ResolvedAgentConfiguration {
  const { credentialDeployment, sandboxPolicy, compute } = settings;
  return {
    status: "resolved",
    native: settings.configuration,
    harness: settings.harness,
    compute: { id: compute.id, implementation: compute.implementation },
    ...(settings.sandboxDriverId && { sandboxDriverId: settings.sandboxDriverId }),
    ...(settings.plugins && { plugins: settings.plugins.plugins }),
    networkAccessPolicy: credentialDeployment?.networkAccessPolicy ?? {
      allowed: [
        ...(sandboxPolicy?.additions ?? []).map(({ binary, host, ports }) => ({
          binary,
          host,
          ports,
        })),
        ...sandboxDeploymentNetworkRequests(sandboxPolicy?.deploymentGrants ?? []),
      ],
    },
    credentialBindings: (credentialDeployment?.bindings ?? []).map(
      ({ bindingRef, sourceRef, projection, injectionPolicy }) => {
        const sourceName = sourceNames[sourceRef.id];
        if (typeof sourceName !== "string") {
          throw new ResourceStateConflictError("The saved binding has no Credential Source name.");
        }
        return { bindingRef, sourceId: sourceRef.id, sourceName, projection, injectionPolicy };
      },
    ),
  };
}

/** Bind review to the exact inputs and Driver selections, not a revision ID or a token lifetime. */
export function configurationReviewId(
  settings: AgentRevision,
  configuration: AgentConfiguration,
  sourceNames: Readonly<Record<string, string>>,
): string {
  return createHash("sha256")
    .update(
      canonicalProvisioningJson({
        namespaceId: settings.namespaceId,
        agentId: settings.agentId,
        configuration,
        resolvedConfiguration: resolvedConfiguration(settings, sourceNames),
        sandboxPolicy: settings.sandboxPolicy,
        harnessAuth: settings.harnessAuth,
        credentialSources: settings.credentialSources ?? [],
        plugins: settings.plugins,
        proxy: settings.credentialDeployment?.driver,
        proxyDriverId: settings.credentialDeployment?.proxyDriverId,
      }),
    )
    .digest("hex");
}

export function draftConfigurationReview(
  agentId: string,
  authored: AgentConfiguration,
  canReadConfiguration: boolean,
  resolution:
    { settings: AgentRevision; sourceNames: Readonly<Record<string, string>> } | { reason: string },
): AgentConfigurationReview {
  const { values, secretBindings, ...selections } = authored;
  const configuration = canReadConfiguration ? authored : selections;
  if ("reason" in resolution) {
    return {
      agentId,
      configuration,
      resolvedConfiguration: {
        status: "unavailable",
        reason: resolution.reason,
      },
    };
  }
  const { settings, sourceNames } = resolution;
  const resolved = resolvedConfiguration(settings, sourceNames);
  if (!canReadConfiguration) {
    const { native, harness, ...policy } = resolved;
    return {
      agentId,
      configuration,
      resolvedConfiguration: { ...policy, harness: { ...harness, configuration: {} } },
    };
  }
  return {
    agentId,
    configuration,
    resolvedConfiguration: resolved,
    reviewId: configurationReviewId(settings, authored, sourceNames),
  };
}

export function revisionConfigurationReview(
  revision: AgentRevision,
  review: RevisionReviewSnapshot | undefined,
): AgentConfigurationReview {
  if (!review) {
    throw new ResourceStateConflictError("This revision has no saved configuration review.");
  }
  return {
    agentId: revision.agentId,
    revisionId: revision.id,
    configuration: review.authoredConfiguration,
    resolvedConfiguration: resolvedConfiguration(revision, review.sourceNames),
  };
}
