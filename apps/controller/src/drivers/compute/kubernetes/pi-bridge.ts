// The gateway's acpx plugin spawns a process on the gateway. Pi's adapter speaks
// ACP on stdio and does not listen on a port. These two scripts are the bridge:
// the gateway process copies bytes to the Pi workload, and the Pi workload
// copies each connection to a new pi-acp process. ACP framing stays unchanged.

export const PI_ACP_PACKAGE = "pi-acp@0.0.36";
export const PI_CODING_AGENT_PACKAGE = "@earendil-works/pi-coding-agent@1.10.0";
// The stock Gateway image does not ship this plugin. OpenClaw installs an npm
// registry spec with --pin, and this release matches the runtime plugin API.
export const PI_ACPX_PACKAGE = "npm:@openclaw/acpx@2026.12.14";
// Pi's custom catalog id. A built-in name such as "openai" would ignore models.json.
export const PI_ACP_MODEL_PROVIDER = "compatible";

export const PI_CLIENT_SOURCE = String.raw`
import { connect } from "node:net";

const address = process.env.PI_LISTENER_URL;
if (!address) {
  console.error("PI_LISTENER_URL is missing");
  process.exit(1);
}
const separator = address.lastIndexOf(":");
const host = address.slice(0, separator);
const port = Number(address.slice(separator + 1));
if (!host || !Number.isInteger(port)) {
  console.error("PI_LISTENER_URL is invalid");
  process.exit(1);
}
const token = process.env.APP_SERVER_TOKEN || "";
if (!/^[A-Za-z0-9_-]{43}$/u.test(token)) {
  console.error("APP_SERVER_TOKEN is missing");
  process.exit(1);
}
const socket = connect({ host, port });
socket.on("error", (error) => {
  console.error(error.message);
  process.exit(1);
});
socket.once("connect", () => {
  socket.write(token + String.fromCharCode(10));
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
});
process.stdin.on("error", () => {});
socket.on("close", () => process.exit(0));
`;

export const PI_LISTENER_SOURCE = String.raw`
import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";

const home = process.env.PI_RUNTIME_HOME || "/home/node";
const prefix = process.env.PI_RUNTIME_PREFIX || home + "/pi-runtime";
const agentDir = process.env.PI_CODING_AGENT_DIR || home + "/.pi/agent";
const statusPort = Number(process.env.OPENCLAW_RUNTIME_STATUS_PORT || "18791");
const transportPort = Number(process.env.APP_SERVER_PORT || "18790");
const modelId = process.env.PI_MODEL_ID;
const baseUrl = process.env.PI_PROVIDER_BASE_URL;
const api = process.env.PI_PROVIDER_API;
if (!modelId || !baseUrl || (api !== "openai-completions" && api !== "openai-responses")) {
  console.error("Pi provider settings are missing");
  process.exit(1);
}
function selectedModelIds() {
  const encoded = process.env.PI_MODEL_IDS;
  if (encoded === undefined) {
    return [modelId];
  }
  let parsed;
  try {
    parsed = JSON.parse(encoded);
  } catch {
    console.error("Pi provider settings are missing");
    process.exit(1);
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    parsed.some((id) => typeof id !== "string" || id.length === 0) ||
    !parsed.includes(modelId)
  ) {
    console.error("Pi provider settings are missing");
    process.exit(1);
  }
  return parsed;
}
const modelIds = selectedModelIds();
const expectedToken = process.env.APP_SERVER_TOKEN || "";
if (!/^[A-Za-z0-9_-]{43}$/u.test(expectedToken)) {
  console.error("Pi listener token is missing");
  process.exit(1);
}
const expected = Buffer.from(expectedToken);

let ready = false;
const status = createHttpServer((request, response) => {
  const ok = request.method === "GET" && request.url === "/readyz" && ready;
  response.writeHead(ok ? 200 : 503);
  response.end();
});
status.on("error", (error) => {
  console.error(error.message);
  process.exit(1);
});
status.listen(statusPort);

function run(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit", env });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(command + " exited " + code));
    });
  });
}

const npmCache = home + "/npm-cache";
const npmTemp = home + "/npm-tmp";
const npmEnv = {
  ...process.env,
  npm_config_cache: npmCache,
  npm_config_tmp: npmTemp,
  TMPDIR: npmTemp,
  npm_config_update_notifier: "false",
};
delete npmEnv.APP_SERVER_TOKEN;
delete npmEnv.OPENAI_API_KEY;
mkdirSync(agentDir, { recursive: true });
mkdirSync(npmCache, { recursive: true });
mkdirSync(npmTemp, { recursive: true });
await run("npm", [
  "install",
  "--omit=dev",
  "--prefix",
  prefix,
  "__PI_ACP_PACKAGE__",
  "__PI_CODING_AGENT_PACKAGE__",
], npmEnv);
rmSync(npmCache, { recursive: true, force: true });
rmSync(npmTemp, { recursive: true, force: true });

writeFileSync(join(agentDir, "models.json"), JSON.stringify({
  providers: {
    __PI_ACP_MODEL_PROVIDER__: {
      baseUrl,
      api,
      apiKey: "$OPENAI_API_KEY",
      models: modelIds.map((id) => ({ id })),
    },
  },
}, null, 2));
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
  defaultProvider: "__PI_ACP_MODEL_PROVIDER__",
  defaultModel: modelId,
}, null, 2));

const bin = join(prefix, "node_modules", ".bin", "pi-acp");
const pathValue = join(prefix, "node_modules", ".bin") + ":" + (process.env.PATH || "");
const server = createNetServer((socket) => {
  let pending = Buffer.alloc(0);
  let opened = false;
  const rejectCaller = () => {
    socket.destroy();
  };
  const onData = (chunk) => {
    if (opened) {
      return;
    }
    pending = Buffer.concat([pending, chunk]);
    const newline = pending.indexOf(10);
    if (newline < 0) {
      if (pending.length > expected.length) {
        rejectCaller();
      }
      return;
    }
    const presented = pending.subarray(0, newline);
    const rest = pending.subarray(newline + 1);
    socket.off("data", onData);
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
      rejectCaller();
      return;
    }
    opened = true;
    const childEnv = {
      ...process.env,
      PATH: pathValue,
      PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: "1",
      PI_SKIP_VERSION_CHECK: "1",
    };
    delete childEnv.APP_SERVER_TOKEN;
    const child = spawn(bin, [], {
      stdio: ["pipe", "pipe", "inherit"],
      env: childEnv,
    });
    if (rest.length > 0) {
      child.stdin.write(rest);
    }
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
    const stop = () => {
      socket.destroy();
      child.kill();
    };
    socket.on("error", stop);
    socket.on("close", () => child.kill());
    child.on("exit", () => socket.end());
    child.on("error", stop);
    child.stdin.on("error", () => {});
    child.stdout.on("error", () => {});
  };
  socket.on("data", onData);
  socket.on("error", rejectCaller);
});
server.on("error", (error) => {
  console.error(error.message);
  process.exit(1);
});
server.listen(transportPort, () => {
  ready = true;
  console.error("Pi listener is ready");
});
`
  .replaceAll("__PI_ACP_PACKAGE__", PI_ACP_PACKAGE)
  .replaceAll("__PI_CODING_AGENT_PACKAGE__", PI_CODING_AGENT_PACKAGE)
  .replaceAll("__PI_ACP_MODEL_PROVIDER__", PI_ACP_MODEL_PROVIDER);
