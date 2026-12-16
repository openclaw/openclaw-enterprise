// Matches src/node-host/mcp.ts in the pinned OpenClaw. Only the Gateway allowlist
// and audit hooks see these aliases. Dispatch and approvals use the raw pair.
// The launcher embeds this function, so keep it self-contained.
export function openClawMcpToolNames(
  servers: readonly { server: string; tools: readonly string[] }[],
): string[] {
  const tools = servers.flatMap(({ server, tools }) => tools.map((tool) => ({ server, tool })));
  tools.sort((a, b) => a.server.localeCompare(b.server) || a.tool.localeCompare(b.tool));
  const used = new Set<string>();
  return tools.map(({ server, tool }) => {
    // OCE already assigns a safe server alias within the node host's 31-character budget.
    const fragment = tool.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^[_-]+|[_-]+$/g, "") || "tool";
    const base = server + "_" + (/^[A-Za-z]/.test(fragment) ? fragment : "tool_" + fragment);
    let alias = base.slice(0, 64);
    for (let i = 2; used.has(alias.toLowerCase()); i++) {
      const suffix = "_" + i;
      alias = base.slice(0, 64 - suffix.length) + suffix;
    }
    used.add(alias.toLowerCase());
    return alias;
  });
}
