import { createHash } from "node:crypto";
import { checkResourceAllowed, resourceUrlFromServerUrl } from "@modelcontextprotocol/client";
import {
  canonicalPluginPackageContent,
  PluginPackageInspectionError,
  publishedPluginId,
  type InspectedPluginPackage,
} from "@openclaw-enterprise/contracts";
import { exactDnsName } from "../credential-source-endpoint.ts";

/** Archive declarations and direct entries must identify the same canonical HTTPS endpoints. */
export function hostedMcpEndpoint(value: string): URL | string {
  // URL normalizes host case and port 443. Reject paths changed by parsing.
  const parts = /^https:\/\/[a-zA-Z0-9.-]+(?::[1-9][0-9]{0,4})?(\/[a-zA-Z0-9/._~-]{0,255})?$/u.exec(
    value,
  );
  const url = URL.parse(value);
  if (
    !parts ||
    !url ||
    url.pathname !== (parts[1] ?? "/") ||
    !exactDnsName(url.hostname) ||
    !url.hostname.includes(".") ||
    /(?:^|\.)(?:localhost|localdomain)$/u.test(url.hostname)
  ) {
    return "A fixed HTTPS endpoint without credentials, variables, query or fragment is required.";
  }
  return url;
}

// Use the same resource boundary as OAuth discovery. A parent resource can protect
// several paths, but each imported slot still requires its exact approved server URL.
export function importedResourceMatches(serverUrl: string, resource: unknown): boolean {
  if (typeof resource !== "string") {
    return false;
  }
  const configuredResource = URL.parse(resource);
  return (
    !!configuredResource &&
    configuredResource.protocol === "https:" &&
    !configuredResource.username &&
    !configuredResource.password &&
    !configuredResource.hash &&
    checkResourceAllowed({
      requestedResource: resourceUrlFromServerUrl(new URL(serverUrl)),
      configuredResource,
    })
  );
}

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

export async function inspectMcpUrl(
  url: string,
  displayName?: string,
): Promise<InspectedPluginPackage> {
  const endpoint = hostedMcpEndpoint(url);
  if (typeof endpoint === "string") {
    throw new PluginPackageInspectionError(endpoint);
  }
  if (
    displayName !== undefined &&
    (!displayName.trim() || displayName.length > 128 || /[\p{Cc}\p{Cs}]/u.test(displayName))
  ) {
    throw new PluginPackageInspectionError(
      "Use a single-line display name of 1 to 128 characters.",
    );
  }
  const label = displayName?.trim() ?? endpoint.hostname;
  // Distinguish endpoints on the same host without tying their identity to the display name.
  const suffix = sha256(endpoint.href).slice(0, 16);
  const maxHostLength = 253 - publishedPluginId({ name: "-" + suffix }).length;
  const content = {
    format: "mcp-url" as const,
    name: endpoint.hostname.slice(0, maxHostLength) + "-" + suffix,
    displayName: label,
    skills: [],
    mcpServers: [{ name: "mcp_" + suffix, url: endpoint.href }],
    unsupported: [],
  };
  return {
    ...content,
    archiveSha256: sha256(JSON.stringify({ mcpUrl: endpoint.href, displayName: label })),
    digest: sha256(canonicalPluginPackageContent(content)),
  };
}
