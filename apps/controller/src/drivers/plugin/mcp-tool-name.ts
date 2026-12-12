// The launcher embeds this check before workspace packages are available.
// Literal MCP names keep OpenShell and OpenClaw filters exact.
export function isManagedMcpToolName(name: unknown): name is string {
  return typeof name === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(name);
}
