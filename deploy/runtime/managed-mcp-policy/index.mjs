import { createRequire } from "node:module";

import { readToolDelivery } from "./tool-delivery.ts";

// This platform plugin lives outside /app. Resolve the same SDK package as the
// Gateway audit plugin so both see the authenticated request's async context.
const gatewayRequire = createRequire("/app/openclaw.mjs");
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

export default {
  id: "oce-managed-mcp-policy",
  name: "Managed MCP policy",
  register(api) {
    const binding = readToolDelivery();
    const delivery = binding?.toolDelivery ?? "require_ack";
    let warned = false;
    api.registerNodeInvokePolicy({
      commands: [command],
      allowLocalMcpTool({ nodeId, server, tool, pluginConfig, config }) {
        return (
          !binding &&
          !requiresAudit(api.config) &&
          !requiresAudit(config) &&
          mode(pluginConfig, nodeId, server, tool) === "allow"
        );
      },
      async handle(ctx) {
        const { server, tool } = ctx.params ?? {};
        const policy = mode(ctx.pluginConfig, ctx.nodeId, server, tool);
        const begin = delivery === "none" ? undefined : globalThis[recorder];
        if (!begin && delivery === "async" && !warned) {
          warned = true;
          process.emitWarning(
            "Managed MCP audit recorder is unavailable. Tool records are missing.",
          );
        }
        if (policy !== "allow" && policy !== "ask") {
          // Refused names can be arbitrary caller input. Record the registered command only.
          await begin?.(command, ctx).decide("deny");
          return rejected("MCP_TOOL_DISABLED", "This MCP tool is not enabled for this Agent.");
        }
        const audit = begin?.(`${server}_${tool}`, ctx);
        if (
          !audit &&
          delivery === "require_ack" &&
          (binding || requiresAudit(api.config) || requiresAudit(ctx.config))
        ) {
          return rejected("AUDIT_UNAVAILABLE", "The managed tool audit recorder is unavailable.");
        }
        // The SDK keeps cancellation in its trusted Gateway request scope.
        // Without a recorder the policy still has to check it before each effect.
        const signal =
          !audit && binding
            ? (
                await import(gatewayRequire.resolve("openclaw/plugin-sdk/plugin-runtime"))
              ).getPluginRuntimeGatewayRequestScope()?.signal
            : undefined;
        await audit?.decide(policy === "ask" ? "require_approval" : "allow");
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
          signal?.throwIfAborted();
          const approval = await (audit ? audit.review(openReview) : openReview());
          if (approval.decision !== "allow-once") {
            return rejected("APPROVAL_DENIED", "The MCP tool invocation was not approved.");
          }
        }
        signal?.throwIfAborted();
        return audit ? audit.dispatch(() => ctx.invokeNode()) : ctx.invokeNode();
      },
    });
  },
};
