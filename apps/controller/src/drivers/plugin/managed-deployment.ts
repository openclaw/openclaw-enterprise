import type {
  PluginDeploymentContract,
  PluginDeploymentDescription,
  PluginDeploymentNetworkRequirement,
  PluginDeploymentTool,
} from "@openclaw-enterprise/contracts";
import { ConfigurationHarnessError } from "@openclaw-enterprise/occ";
import {
  managedCredentialBinding,
  importedMcpInstall,
  managedSelectionsForImportedReleases,
  managedCliDeploymentNetworks,
  managedMcpCredentialBinding,
  managedMcpRequests,
  type ManagedCliInstall,
  type ManagedHttpInstall,
  type ManagedMcpInstall,
} from "./managed-catalog.ts";

function mcpNetworks(
  install: ManagedMcpInstall,
  toolNames: readonly string[],
): PluginDeploymentNetworkRequirement[] {
  const { host, port, path } = install.endpoint;
  const prefix = install.importedPluginId ? `${install.server}:` : "";
  return managedMcpRequests(toolNames).map(({ method, toolName }) => ({
    id: prefix + (toolName === undefined ? method : `${method}:${toolName}`),
    toolId: install.server,
    purpose: "invocation",
    match: {
      binary: install.binaryPath,
      host,
      ports: [{ from: port, to: port }],
      requestPolicy: { type: "mcp", path, method, ...(toolName === undefined ? {} : { toolName }) },
    },
  }));
}

export function describeManagedDeployment(
  install: ManagedCliInstall | ManagedHttpInstall | ManagedMcpInstall,
  input: Parameters<PluginDeploymentContract["describeDeployment"]>[0],
): PluginDeploymentDescription {
  // Released packages currently project one account onto one fixed worker environment variable.
  const [requirement, slot] = Object.entries(install.credentials)[0]!;
  const selections = { [install.id]: input.selection };
  const mcp = install.kind === "mcp" ? managedMcpCredentialBinding(selections, install) : undefined;
  const binding = install.kind !== "mcp" ? managedCredentialBinding(selections, install) : mcp;
  const accounts = input.connections[requirement] ?? {};
  const sourceRef = accounts.default;
  if (
    Object.keys(input.connections).some((key) => key !== requirement) ||
    Object.keys(accounts).some((key) => key !== "default") ||
    sourceRef?.id !== binding?.sourceId ||
    (sourceRef !== undefined && (sourceRef.kind !== "credential_source" || !sourceRef.namespaceId))
  ) {
    throw new ConfigurationHarnessError(
      `Select the attached account for the ${install.entry.name} credential slot.`,
    );
  }

  if (!input.selection.enabled) {
    return {
      tools: [],
      workloadRequirements: [],
      networkRequirements: [],
      credentials: { [requirement]: {} },
    };
  }

  let consumer: PluginDeploymentTool;
  const imageDirectory =
    install.kind === "mcp" && install.importedPluginId !== undefined
      ? undefined
      : `/usr/local/lib/oce/plugin-catalog/${install.packageName}`;
  const tools: PluginDeploymentTool[] = [];
  let credentialRules: PluginDeploymentNetworkRequirement[] = [];
  let networkOnlyRules: PluginDeploymentNetworkRequirement[] = [];
  if (install.kind !== "mcp") {
    const skill = {
      kind: "installation",
      id: install.skill,
      role: "gateway",
      installation: {
        kind: "image-skill",
        path: `${imageDirectory}/skills/${install.skill}/SKILL.md`,
        sha256: install.skillSha256,
      },
      selectedTools: [],
    } as const;
    // Both images verify the skill. The Gateway discovers it and the worker runs its requests.
    if (install.kind === "http") {
      consumer = { ...skill, role: "harness" };
      if (sourceRef) {
        credentialRules = install.networks;
      }
    } else {
      tools.push(skill);
      consumer = {
        kind: "installation",
        id: install.executable,
        role: "harness",
        installation: {
          kind: "image-executable",
          path: install.binaryPath,
          binarySha256ByPlatform: install.binarySha256ByPlatform,
        },
        selectedTools: [install.executable],
      };
      const networks = managedCliDeploymentNetworks(install);
      networkOnlyRules = networks.networkOnly;
      if (sourceRef) {
        credentialRules = networks.credential;
      }
    }
  } else {
    const selectedTools = mcp?.toolNames ?? [];
    consumer = {
      kind: "installation",
      id: install.server,
      role: "harness",
      installation: {
        kind: "hosted-mcp",
        endpoint: install.url,
        configuration:
          install.importedPluginId !== undefined
            ? { kind: "inline" }
            : {
                kind: "image-manifest",
                path: `${imageDirectory}/mcp.json`,
                sha256: install.manifestSha256,
                server: install.server,
              },
      },
      selectedTools,
    };
    if (sourceRef) {
      credentialRules = mcpNetworks(install, selectedTools);
    }
  }
  tools.push(consumer);

  // Managed packages declare how their client formats the credential.
  // Only Bearer is qualified today. Do not default future formats to Authorization.
  if (slot.delivery.presentation !== "bearer") {
    throw new ConfigurationHarnessError("Unsupported managed Plugin credential presentation.");
  }
  const account = sourceRef && {
    sourceRef,
    projection: { environment: slot.delivery.env },
    toolIds: [consumer.id],
    requests: credentialRules.map(({ id }) => ({
      networkRequirementId: id,
      presentation: { header: "authorization" },
    })),
  };
  return {
    releaseSha256: install.releaseSha256,
    tools,
    workloadRequirements: [],
    networkRequirements: [...credentialRules, ...networkOnlyRules],
    credentials: { [requirement]: account ? { default: account } : {} },
  };
}

/** Compose one deployment per selected release. The release owns each slot and its endpoint. */
export function describeImportedDeployment(
  input: Parameters<PluginDeploymentContract["describeDeployment"]>[0],
): PluginDeploymentDescription {
  const { release, connections, selection } = input;
  const id = input.plugin.pluginId;
  if (!release || id !== `occ-import:${release.digest}`) {
    throw new ConfigurationHarnessError(
      "Imported deployment requires the exact published release.",
    );
  }
  const selections = managedSelectionsForImportedReleases({ [id]: selection }, { [id]: release });
  const tools: PluginDeploymentTool[] = [];
  const networkRequirements: PluginDeploymentNetworkRequirement[] = [];
  const credentials: Record<string, PluginDeploymentDescription["credentials"][string]> = {};
  for (const server of release.mcpServers) {
    const install = importedMcpInstall(release, server);
    const effective = selections[install.id];
    if (!effective) {
      continue;
    }
    const accounts = connections[server.name];
    const deployment = describeManagedDeployment(install, {
      plugin: { catalog: "driver", pluginId: install.id },
      selection: effective,
      connections: accounts ? { [server.name]: accounts } : {},
    });
    tools.push(...deployment.tools);
    networkRequirements.push(...deployment.networkRequirements);
    Object.assign(credentials, deployment.credentials);
  }
  if (Object.keys(connections).some((name) => !Object.hasOwn(credentials, name))) {
    throw new ConfigurationHarnessError("An imported MCP account must match a selected server.");
  }
  return {
    releaseSha256: release.digest,
    tools,
    networkRequirements,
    credentials,
    workloadRequirements: [],
  };
}
