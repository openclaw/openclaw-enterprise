import { validRequestPath } from "@openclaw-enterprise/contracts";
import { resemblesCredential } from "../logging.ts";

// The complete URL is public release metadata. Decode for inspection only so
// repeats, ordering and escaping survive the trip to the MCP client.
export function publicMcpQuery(url: URL): boolean {
  for (const [key, value] of url.searchParams) {
    const name = key.trim().replace(/\[\d*\]$/u, "");
    const parameter = "?" + name + "=" + value.trim();
    if (
      /^(?:auth|bearer|credential|jwt)$/iu.test(name) ||
      /\p{Cc}|\$\{/u.test(parameter) ||
      resemblesCredential(parameter)
    ) {
      return false;
    }
  }
  return true;
}

// The credential proxy grants a literal path. Query options never narrow that grant.
export function validMcpTarget(url: URL): boolean {
  // Connection Template discovery accepts HTTPS URLs up to 2,048 characters.
  return url.href.length <= 2048 && validRequestPath(url.pathname, false) && publicMcpQuery(url);
}
