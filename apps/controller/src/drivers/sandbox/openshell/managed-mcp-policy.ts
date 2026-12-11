import type { AgentRevision, HarnessWorkloadRequirements } from "@openclaw-enterprise/contracts";
import { SandboxRevisionUnsupportedError } from "@openclaw-enterprise/occ";
import { asRecord } from "@openclaw-enterprise/utils";
import { openShellProviderName } from "../../../backends/openshell/backend.ts";
import {
  type ManagedMcpInstall,
  type ManagedMcpBinding,
  resolveManagedSelections,
  managedMcpInstalls,
  managedMcpRequests,
} from "../../plugin/managed-catalog.ts";
import { openShellProfileEndpoint } from "../../../backends/openshell/gateway-client.ts";
import {
  hasAdmittedFailClosedSandboxConfig,
  openShellNetworkRouteMayOverlap,
  sameOpenShellPolicy,
} from "./policy.ts";

function managedMcpNetworkName(install: ManagedMcpInstall): string {
  return `oce-${install.runtimeName}-mcp`;
}

/** The profile contributes credential custody and a single harmless method.
 * Keep the same endpoint and MCP options on the Sandbox's revision rule. */
export function managedMcpProviderEndpoint(install: ManagedMcpInstall) {
  return {
    ...install.endpoint,
    protocol: "mcp",
    mcp: { strict_tool_names: true, versions: install.mcpVersions },
    rules: [{ allow: { method: "ping" } }],
  } as const;
}

function unsupported(message: string): never {
  throw new SandboxRevisionUnsupportedError("SANDBOX_HARNESS_UNSUPPORTED", message);
}

export function managedMcpNetwork(install: ManagedMcpInstall, toolNames: readonly string[]) {
  const { port, ...endpoint } = openShellProfileEndpoint(managedMcpProviderEndpoint(install));
  return {
    name: managedMcpNetworkName(install),
    binaries: [{ path: install.binaryPath }],
    endpoints: [
      {
        ...endpoint,
        ports: [port],
        rules: managedMcpRequests(toolNames).map(managedMcpRule),
      },
    ],
  };
}

export function managedMcpRule({
  method,
  toolName,
}: {
  readonly method: string;
  readonly toolName?: string;
}) {
  return {
    allow: {
      method,
      ...(toolName !== undefined && { params: { name: { glob: toolName } } }),
    },
  };
}

function openShellManagedMcpPolicy(
  install: ManagedMcpInstall,
  binding: ManagedMcpBinding | undefined,
  revision: Readonly<AgentRevision>,
  requirements: HarnessWorkloadRequirements,
  installationProviders: readonly string[],
) {
  const { host, port, path } = install.endpoint;
  const attached = requirements.credentialAttachments.filter(
    ({ sourceId, requestScope }) =>
      sourceId === binding?.sourceId || (requestScope?.host === host && requestScope.port === port),
  );
  const selected = attached[0];
  // Compute drops withdrawn sources from the dispatch even when the immutable revision names one.
  if (
    !selected &&
    (!binding || revision.credentialSources?.some(({ sourceId }) => sourceId === binding.sourceId))
  ) {
    return undefined;
  }
  if (
    attached.length !== 1 ||
    !selected ||
    selected.ref !== openShellProviderName(selected.sourceId) ||
    selected.requestScope?.host !== host ||
    selected.requestScope.port !== port ||
    selected.requestScope.path !== path ||
    revision.egressPlan ||
    installationProviders.length ||
    (binding &&
      (revision.plugins?.driver.implementation !== "occ/openclaw-plugin" ||
        revision.harness.id !== "openclaw" ||
        revision.harness.mode !== "dedicated" ||
        binding.sourceId !== selected.sourceId))
  ) {
    unsupported(
      "A managed MCP credential requires its reviewed OpenShell provider and an isolated endpoint.",
    );
  }
  return {
    install,
    provider: {
      name: "_provider_" + selected.ref.replaceAll("-", "_"),
      binaries: [{ path: install.binaryPath }],
      endpoints: [
        {
          ...openShellProfileEndpoint(managedMcpProviderEndpoint(install)),
          provider_credentialed: true,
        },
      ],
    },
    network: managedMcpNetwork(install, binding?.toolNames ?? []),
  };
}

export function openShellManagedMcpPolicies(
  revision: Readonly<AgentRevision>,
  requirements: HarnessWorkloadRequirements,
  installationProviders: readonly string[],
) {
  const { skillAccounts, servers } = resolveManagedSelections(
    revision.plugins?.plugins,
    revision.plugins?.importedReleases,
  );
  if (skillAccounts.length) {
    unsupported("A managed skill account requires staged Credential Proxy delivery.");
  }
  return managedMcpInstalls.flatMap((install) => {
    const policy = openShellManagedMcpPolicy(
      install,
      servers.find((binding) => binding.install === install),
      revision,
      requirements,
      installationProviders,
    );
    return policy ? [policy] : [];
  });
}

/** Matching OpenShell allowances compose. A second route must not permit
 * uninspected traffic or grant another operation against the credentialed host. */
export function assertNoManagedMcpRouteOverlap(
  policies: unknown,
  install: ManagedMcpInstall,
  exactRoutes: readonly string[] = [],
): void {
  const network = asRecord(policies);
  if (!network) {
    unsupported("OpenShell could not verify the managed MCP network policy.");
  }
  const reserved = managedMcpNetworkName(install);
  if (Object.hasOwn(network, reserved) && !exactRoutes.includes(reserved)) {
    unsupported("The managed MCP network rule name is reserved.");
  }
  if (openShellNetworkRouteMayOverlap(network, install.endpoint, exactRoutes)) {
    unsupported("An OpenShell network route overlaps the credentialed managed MCP endpoint.");
  }
}

export function verifyManagedMcpPolicy(
  config: Readonly<Record<string, unknown>> | undefined,
  expected: NonNullable<ReturnType<typeof openShellManagedMcpPolicy>>,
  workspace: string,
): void {
  if (!hasAdmittedFailClosedSandboxConfig(config, workspace)) {
    unsupported("OpenShell has not admitted the fail-closed managed MCP network policy.");
  }
  const policies = asRecord(asRecord(config.policy)?.network_policies);
  const network = expected.network;
  const exact = [
    expected.provider,
    {
      ...network,
      endpoints: network.endpoints.map((endpoint) => ({
        ...endpoint,
        provider_credentialed: true,
      })),
    },
  ];
  for (const rule of exact) {
    if (!sameOpenShellPolicy(policies?.[rule.name], rule)) {
      unsupported("OpenShell has not admitted the exact credentialed managed MCP rules.");
    }
  }
  assertNoManagedMcpRouteOverlap(
    policies,
    expected.install,
    exact.map(({ name }) => name),
  );
}
