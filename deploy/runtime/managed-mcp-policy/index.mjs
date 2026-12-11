const command = "mcp.tools.call.v1";
const recorder = Symbol.for("oce.runtime-audit.managed-mcp");

function mode(config, nodeId, server, tool) {
  if (
    !config ||
    config.nodeId !== nodeId ||
    typeof server !== "string" ||
    typeof tool !== "string"
  ) {
    return undefined;
  }
  return Object.hasOwn(config.servers ?? {}, server) &&
    Object.hasOwn(config.servers[server] ?? {}, tool)
    ? config.servers[server][tool]
    : undefined;
}

function rejected(code, message) {
  return { ok: false, code, message };
}

function requiresAudit(config) {
  const plugins = config?.plugins;
  const id = "oce-runtime-audit";
  return (
    plugins?.entries?.[id]?.enabled === true &&
    plugins.enabled !== false &&
    !plugins.deny?.some((name) => typeof name === "string" && name.trim().toLowerCase() === id)
  );
}

function beginAudit(name, ctx) {
  try {
    return globalThis[recorder]?.(name, ctx);
  } catch {
    return undefined;
  }
}

function observe(audit, method, ...args) {
  try {
    audit?.[method]?.(...args);
  } catch {
    /* Evidence cannot change policy or an effect. */
  }
}

export default {
  id: "oce-managed-mcp-policy",
  name: "Managed MCP policy",
  register(api) {
    api.registerNodeInvokePolicy({
      commands: [command],
      allowLocalMcpTool({ nodeId, server, tool, pluginConfig, config }) {
        return (
          !requiresAudit(api.config) &&
          !requiresAudit(config) &&
          mode(pluginConfig, nodeId, server, tool) === "allow"
        );
      },
      async handle(ctx) {
        const { server, tool } = ctx.params ?? {};
        const policy = mode(ctx.pluginConfig, ctx.nodeId, server, tool);
        if (policy !== "allow" && policy !== "ask") {
          // Refused names can be arbitrary caller input. Record the registered command only.
          observe(beginAudit(command, ctx), "decide", "deny");
          return rejected("MCP_TOOL_DISABLED", "This MCP tool is not enabled for this Agent.");
        }
        // Neither component can contain a colon. Underscores occur in both.
        const audit = beginAudit(`${server}:${tool}`, ctx);
        observe(audit, "decide", policy === "ask" ? "require_approval" : "allow");
        if (policy === "ask") {
          if (!ctx.approvals) {
            return rejected("APPROVAL_UNAVAILABLE", "Human approval is unavailable.");
          }
          const openReview = () =>
            ctx.approvals.request({
              title: `Run ${tool}?`,
              description: `Allow this Agent to invoke ${server}/${tool} once?`,
              severity: "warning",
              toolName: tool,
              ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
              allowedDecisions: ["allow-once", "deny"],
            });
          observe(audit, "reviewRequested");
          let approval;
          try {
            approval = await openReview();
          } finally {
            observe(audit, "reviewResolved", approval);
          }
          if (approval.decision !== "allow-once") {
            return rejected("APPROVAL_DENIED", "The MCP tool invocation was not approved.");
          }
        }
        observe(audit, "attemptStarted");
        let result;
        try {
          result = await ctx.invokeNode();
          return result;
        } finally {
          observe(audit, "attemptCompleted", result);
        }
      },
    });
  },
};
