import {
  ANY_EXECUTABLE,
  credentialHeader,
  intersectCredentialRequests,
  isAuthorizationCodeTemplate,
  type PluginCredentialTemplate,
  pathCovered,
  validRequestPath,
  type CredentialSource,
  type CredentialSourceReference,
  type CredentialInjectionRule,
  validateInjectionRules,
  validateMatches,
  type DeploymentRequestMatch,
  type PluginCredentialConnection,
  type PluginReleaseMap,
  type PluginDeploymentDescription,
  type PluginDesiredState,
  type PluginDriver,
} from "@openclaw-enterprise/contracts";
import { ResourceStateConflictError } from "./errors.ts";

export interface SelectedPluginBinding {
  readonly pluginId: string;
  readonly requirement: string;
  readonly connection: string;
  readonly sourceId: string;
}

/** Only the selected Plugin Driver interprets its saved policy. */
export function selectedPluginBindings(
  driver: PluginDriver | undefined,
  plugins: PluginDesiredState | undefined,
): readonly SelectedPluginBinding[] {
  const result: SelectedPluginBinding[] = [];
  for (const [pluginId, selection] of Object.entries(plugins ?? {})) {
    const selected = driver?.credentials?.selectedBindings({ pluginId, selection }) ?? {};
    for (const [requirement, connections] of Object.entries(selected)) {
      for (const [connection, sourceId] of Object.entries(connections)) {
        result.push({ pluginId, requirement, connection, sourceId });
      }
    }
  }
  return result;
}

export function pluginSourceIds(bindings: readonly SelectedPluginBinding[]): readonly string[] {
  return [...new Set(bindings.map(({ sourceId }) => sourceId))];
}

/** Freeze descriptions only after OCC has authorized and resolved each selected Source. */
export async function describePluginBindings(
  driver: PluginDriver | undefined,
  plugins: PluginDesiredState | undefined,
  bindings: readonly SelectedPluginBinding[],
  sources: readonly CredentialSource[],
  releases?: PluginReleaseMap,
): Promise<ReadonlyMap<string, PluginDeploymentDescription>> {
  const descriptions = new Map<string, PluginDeploymentDescription>();
  const authorized = new Map(sources.map((source) => [source.id, source]));
  for (const [pluginId, selection] of Object.entries(plugins ?? {})) {
    if (!selection.enabled) {
      continue;
    }
    if (!driver?.describeDeployment) {
      throw new ResourceStateConflictError(
        "The selected Plugin has no reviewed deployment description.",
      );
    }
    const connections: Record<string, Record<string, CredentialSourceReference>> = {};
    const selected = bindings.filter((binding) => binding.pluginId === pluginId);
    for (const binding of selected) {
      const source = authorized.get(binding.sourceId);
      if (!source) {
        throw new ResourceStateConflictError("The Plugin connection has no authorized Source.");
      }
      (connections[binding.requirement] ??= {})[binding.connection] = {
        kind: "credential_source",
        namespaceId: source.namespaceId,
        id: source.id,
      };
    }
    const description = await driver.describeDeployment({
      plugin: { catalog: "driver", pluginId },
      ...(releases?.[pluginId] && { release: releases[pluginId] }),
      selection,
      connections,
    });
    // Check the Driver's original selectors before any Template intersection or MCP
    // executable substitution can hide an invalid or conflicting match.
    if (description.networkRequirements.some(({ match }) => validateMatches([match], "").length)) {
      throw new ResourceStateConflictError(
        "The Plugin Driver supplied an invalid network request.",
      );
    }
    let count = 0;
    for (const [requirement, accounts] of Object.entries(description.credentials)) {
      for (const [connection, account] of Object.entries(accounts)) {
        const ref = connections[requirement]?.[connection];
        if (
          !ref ||
          account.sourceRef.kind !== ref.kind ||
          account.sourceRef.namespaceId !== ref.namespaceId ||
          account.sourceRef.id !== ref.id
        ) {
          throw new ResourceStateConflictError(
            "The Plugin description does not match its authorized connections.",
          );
        }
        count++;
      }
    }
    if (count !== selected.length) {
      throw new ResourceStateConflictError("The Plugin description omits a selected connection.");
    }
    descriptions.set(pluginId, description);
  }
  return descriptions;
}

/** Check the driver's active public MCP consumers for credential overlap without granting egress. */
export function publicMcpEndpoints({
  tools,
  credentials,
}: PluginDeploymentDescription): DeploymentRequestMatch[] {
  const connected = new Set(
    Object.values(credentials).flatMap((accounts) =>
      Object.values(accounts).flatMap((account) => account.toolIds),
    ),
  );
  const endpoints: DeploymentRequestMatch[] = [];
  for (const tool of tools) {
    if (
      tool.kind !== "installation" ||
      tool.installation.kind !== "hosted-mcp" ||
      !tool.selectedTools.length ||
      connected.has(tool.id)
    ) {
      continue;
    }
    const url = new URL(tool.installation.endpoint);
    const port = Number(url.port || 443);
    endpoints.push({
      binary: ANY_EXECUTABLE,
      host: url.hostname,
      ports: [{ from: port, to: port }],
    });
  }
  return endpoints;
}

/** A Source can serve only reviewed invocation requests for this exact connection. */
export function pluginCredentialRequests(
  description: PluginDeploymentDescription,
  account: PluginCredentialConnection,
  template: PluginCredentialTemplate | undefined,
  managedMcpBinaries?: readonly string[],
): readonly CredentialInjectionRule[] {
  const tools = new Map(description.tools.map((tool) => [tool.id, tool]));
  if (account.toolIds.some((id) => tools.get(id)?.role !== "harness")) {
    throw new ResourceStateConflictError("The Plugin credential requires a Harness consumer.");
  }
  const rules = new Map(description.networkRequirements.map((rule) => [rule.id, rule]));
  if (rules.size !== description.networkRequirements.length) {
    throw new ResourceStateConflictError(
      "The Plugin Driver returned duplicate network requirement IDs.",
    );
  }
  if (!template) {
    throw new ResourceStateConflictError("The Plugin Source has no approved Connection Template.");
  }
  if (
    !Array.isArray(account.requests) ||
    account.requests.some((request) => !credentialHeader(request?.presentation))
  ) {
    throw new ResourceStateConflictError(
      "Each Plugin credential request needs a valid HTTP header.",
    );
  }
  const allowed: CredentialInjectionRule[] = [];
  for (const { networkRequirementId: id, presentation } of account.requests) {
    const rule = rules.get(id);
    if (!rule || rule.purpose !== "invocation" || !account.toolIds.includes(rule.toolId)) {
      throw new ResourceStateConflictError(
        "The Plugin connection names an unavailable invocation requirement.",
      );
    }
    const { requestPolicy, host, ports } = rule.match;
    if (requestPolicy?.type === "http") {
      // Narrow each operation separately so overlapping declarations retain their headers.
      for (const match of intersectCredentialRequests(
        [rule.match],
        template.httpDestinations ?? template.destinations,
      )) {
        allowed.push({ ...match, presentation });
      }
      continue;
    }
    const port = ports[0]?.from;
    if (
      requestPolicy?.type !== "mcp" ||
      !validRequestPath(requestPolicy.path, false) ||
      ports.length !== 1 ||
      port !== ports[0]?.to
    ) {
      throw new ResourceStateConflictError(
        "Plugin credential delivery requires a reviewed HTTP request or an exact MCP endpoint.",
      );
    }
    // The Template authorizes the transport endpoint. The Plugin supplies the RPC method and tool.
    const { path } = requestPolicy;
    const approved = template.destinations.some(
      (destination) =>
        destination.host === host &&
        destination.port === port &&
        (isAuthorizationCodeTemplate(template)
          ? template.oauthMetadata.setup === "mcp_discovery" && destination.path === path
          : destination.methods?.includes("POST") && pathCovered(path, destination.path)),
    );
    if (!approved) {
      throw new ResourceStateConflictError(
        "The Connection Template does not approve the reviewed MCP endpoint.",
      );
    }
    // A Sandbox can qualify different client executables for a hosted MCP server.
    // Keep the reviewed endpoint, operations and tool names for each executable.
    if (managedMcpBinaries && tools.get(rule.toolId)?.installation?.kind === "hosted-mcp") {
      if (!managedMcpBinaries.length) {
        throw new ResourceStateConflictError(
          "The selected Sandbox cannot deliver this managed MCP connection.",
        );
      }
      for (const binary of managedMcpBinaries) {
        allowed.push({ ...rule.match, binary, presentation });
      }
    } else {
      allowed.push({ ...rule.match, presentation });
    }
  }
  if (allowed.length === 0) {
    throw new ResourceStateConflictError(
      "The Connection Template permits none of the Plugin connection's reviewed requests.",
    );
  }
  if (validateInjectionRules(allowed, "").length) {
    throw new ResourceStateConflictError(
      "The Plugin connection has invalid or conflicting credential requests.",
    );
  }
  return allowed;
}

export function validatePluginRequestAuthority(
  descriptions: ReadonlyMap<string, PluginDeploymentDescription>,
  templates: ReadonlyMap<string, PluginCredentialTemplate>,
): void {
  for (const description of descriptions.values()) {
    for (const accounts of Object.values(description.credentials)) {
      for (const account of Object.values(accounts)) {
        pluginCredentialRequests(description, account, templates.get(account.sourceRef.id));
      }
    }
  }
}
