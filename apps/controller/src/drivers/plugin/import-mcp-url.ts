import { createHash } from "node:crypto";
import {
  canonicalPluginPackageContent,
  PluginPackageInspectionError,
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
  const name = displayName?.trim() ?? endpoint.hostname;
  // A display name can change or repeat. The worker needs a distinct tool prefix per endpoint.
  const serverName = "mcp_" + sha256(endpoint.href).slice(0, 16);
  const content = {
    format: "mcp-url" as const,
    name,
    skills: [],
    mcpServers: [{ name: serverName, url: endpoint.href }],
    unsupported: [],
  };
  return {
    ...content,
    archiveSha256: sha256(JSON.stringify({ mcpUrl: endpoint.href, displayName: name })),
    digest: sha256(canonicalPluginPackageContent(content)),
  };
}
