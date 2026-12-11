import type {
  PluginRelease,
  PluginDeploymentContract,
  PluginDeploymentDescription,
  PluginDeploymentNetworkRequirement,
  PluginDeploymentTool,
} from "@openclaw-enterprise/contracts";
import { ConfigurationHarnessError } from "@openclaw-enterprise/occ";
import {
  resolveManagedSelection,
  managedMcpRequests,
  type ManagedSkillInstall,
  type ManagedMcpInstall,
} from "./managed-catalog.ts";

function mcpNetworks(
  install: ManagedMcpInstall,
  toolNames: readonly string[],
): PluginDeploymentNetworkRequirement[] {
  const { host, port, path } = install.endpoint;
  const prefix = install.delivery === "inline" ? `${install.server}:` : "";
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

function mcpDeploymentTool(
  install: ManagedMcpInstall,
  selectedTools: readonly string[],
): PluginDeploymentTool {
  return {
    kind: "installation",
    id: install.server,
    role: "harness",
    installation: {
      kind: "hosted-mcp",
      endpoint: install.url,
      configuration:
        install.delivery === "inline"
          ? { kind: "inline" }
          : {
              kind: "image-manifest",
              path: `/usr/local/lib/oce/plugin-catalog/${install.packageName}/mcp.json`,
              sha256: install.manifestSha256,
              server: install.server,
            },
    },
    selectedTools,
  };
}

function imageSkillTools(install: ManagedSkillInstall) {
  const tools: PluginDeploymentTool[] = [];
  let consumer: PluginDeploymentTool;
  const imageDirectory = `/usr/local/lib/oce/plugin-catalog/${install.packageName}`;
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
  if ("executable" in install) {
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
  } else {
    consumer = { ...skill, role: "harness" };
  }

  return { tools, consumer };
}

export function describeManagedDeployment(
  release: PluginRelease,
  input: Parameters<PluginDeploymentContract["describeDeployment"]>[0],
): PluginDeploymentDescription {
  const { selection, connections } = input;
  const { image, skillAccounts, servers } = resolveManagedSelection(
    input.plugin.pluginId,
    release,
    selection,
  );
  const tools: PluginDeploymentTool[] = [];
  const networkRequirements: PluginDeploymentNetworkRequirement[] = [];
  const credentials: Record<string, PluginDeploymentDescription["credentials"][string]> = {};

  function attach(
    install: ManagedSkillInstall | ManagedMcpInstall,
    sourceId: string | undefined,
    consumer: PluginDeploymentTool,
    rules: readonly PluginDeploymentNetworkRequirement[],
  ) {
    const [requirement, slot] = Object.entries(install.credentials)[0]!;
    const accounts = connections[requirement] ?? {};
    const sourceRef = accounts.default;
    if (
      Object.keys(accounts).some((key) => key !== "default") ||
      sourceRef?.id !== sourceId ||
      (sourceRef !== undefined &&
        (sourceRef.kind !== "credential_source" || !sourceRef.namespaceId))
    ) {
      throw new ConfigurationHarnessError(
        `Select the attached account for the ${release.name} credential slot.`,
      );
    }
    credentials[requirement] = {};
    if (!selection.enabled) {
      return;
    }
    tools.push(consumer);
    if (!sourceRef) {
      return;
    }
    networkRequirements.push(...rules);
    credentials[requirement] = {
      default: {
        sourceRef,
        projection: { environment: slot.delivery.env },
        toolIds: [consumer.id],
        requests: rules.map(({ id }) => ({
          networkRequirementId: id,
          presentation: { header: "authorization" },
        })),
      },
    };
  }

  if (image && "skill" in image) {
    const { consumer, tools: files } = imageSkillTools(image);
    attach(image, skillAccounts[0]?.sourceId, consumer, image.networks.credential);
    if (selection.enabled) {
      tools.push(...files);
      networkRequirements.push(...image.networks.networkOnly);
    }
  }
  // An image manifest is verified even when its account is disconnected.
  if (image && "server" in image && !servers.length) {
    attach(image, undefined, mcpDeploymentTool(image, []), []);
  }
  for (const { install, sourceId, toolNames } of servers) {
    const consumer = mcpDeploymentTool(install, toolNames);
    if (sourceId) {
      attach(install, sourceId, consumer, mcpNetworks(install, toolNames));
    } else {
      tools.push(consumer);
    }
  }
  if (Object.keys(connections).some((name) => !Object.hasOwn(credentials, name))) {
    throw new ConfigurationHarnessError("An MCP account must match a selected credential slot.");
  }
  return {
    ...(selection.enabled && { releaseSha256: release.digest }),
    tools,
    networkRequirements,
    credentials,
    workloadRequirements: [],
  };
}
