import { createHash } from "node:crypto";
import { checkResourceAllowed, resourceUrlFromServerUrl } from "@modelcontextprotocol/client";
import {
  canonicalPluginPackageContent,
  PluginPackageInspectionError,
  publishedPluginId,
  type InspectedPluginPackage,
} from "@openclaw-enterprise/contracts";
import { exactDnsName } from "../credential-source-endpoint.ts";
import { validMcpTarget } from "../../connections/mcp-endpoint.ts";

/** Archive declarations and direct entries must identify the same canonical HTTPS endpoints. */
export function hostedMcpEndpoint(value: string): URL | string {
  const url = URL.parse(value);
  // Allow URL to normalize host case and the default port, never a different path.
  const parts = /^https:\/\/[a-z0-9.-]+(?::[1-9][0-9]{0,4})?(\/[^?#]*)?(?:\?[^#]*)?$/iu.exec(value);
  if (
    !url ||
    !parts ||
    (parts[1] ?? "/") !== url.pathname ||
    /[\p{Cc}\\]/u.test(value) ||
    !exactDnsName(url.hostname) ||
    !url.hostname.includes(".") ||
    /(?:^|\.)(?:localhost|localdomain)$/u.test(url.hostname) ||
    !validMcpTarget(url)
  ) {
    return "Use a fixed HTTPS endpoint without credentials, variables or a fragment.";
  }
  return url;
}

// Preserve the publisher's name for review and selection. The runtime uses a
// separate alias when it cannot represent the name.
export function validMcpSlot(name: string): boolean {
  return (
    name.trim().length > 0 &&
    name.length <= 128 &&
    !/[\p{Cc}\p{Cs}]/u.test(name) &&
    !Object.hasOwn(Object.prototype, name)
  );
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
