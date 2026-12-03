#!/usr/bin/env node

import { getCompileCacheDir } from "node:module";
import { isAbsolute } from "node:path";
import { isMainThread } from "node:worker_threads";

const gatewaySubcommand = process.argv[3];
const workspaceDir = process.env.OPENCLAW_WORKSPACE_DIR;
// Kubernetes sets the logical workspace directory on dedicated Gateways before
// enrollment. Docker's shared-volume Codex Gateway also has APP_SERVER_URL.
const usesWorkspaceNode =
  process.env.OPENCLAW_WORKSPACE_NODE_PATH !== undefined ||
  (workspaceDir !== undefined && process.env.APP_SERVER_URL !== undefined);

if (
  isMainThread &&
  process.argv[2] === "gateway" &&
  (gatewaySubcommand === undefined ||
    gatewaySubcommand === "run" ||
    gatewaySubcommand.startsWith("-")) &&
  usesWorkspaceNode
) {
  if (!workspaceDir || !isAbsolute(workspaceDir) || workspaceDir.includes("\0")) {
    throw new Error("OPENCLAW_WORKSPACE_DIR must be an absolute path for a workspace-node Gateway");
  }

  // Dedicated Gateways point NODE_COMPILE_CACHE at the image's read-only cache
  // root (/opt/openclaw-compile-cache), which leaves getCompileCacheDir()
  // undefined at boot while still letting OpenClaw CLI invocations hit the baked
  // cache without writing to /tmp. Starting with an already-active compile cache
  // can replace this process through the stock launcher, losing the declaration
  // and allowing writes to the Gateway's local disk.
  if (getCompileCacheDir() !== undefined) {
    throw new Error("Start the workspace-node Gateway with NODE_DISABLE_COMPILE_CACHE=1");
  }

  // The runtime image supplies the SDK and the original launcher.
  const sdk = "openclaw/plugin-sdk/agent-workspace-runtime";
  const { declareAgentWorkspaceAccess } = await import(sdk);
  if (typeof declareAgentWorkspaceAccess !== "function") {
    throw new Error("OpenClaw workspace runtime SDK is missing declareAgentWorkspaceAccess");
  }
  declareAgentWorkspaceAccess(workspaceDir);
}

const launcher = "../openclaw.mjs";
await import(launcher);
