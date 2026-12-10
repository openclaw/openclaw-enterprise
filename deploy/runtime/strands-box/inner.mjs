import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, connect } from "node:net";
import { spawn } from "node:child_process";
import {
  channelId,
  framed,
  relay,
  deliver,
  firstHeader,
  MAX_CHANNELS,
  PROBE_CHANNELS,
  openGatewayChannel,
  pipePolicyChannel,
} from "./transport.mjs";

const manifest = JSON.parse(readFileSync(process.argv[2], "utf8"));
if (manifest.stockTransport !== undefined) {
  const expectedPhantoms = new Set(["OPENAI_API_KEY"]);
  if (Array.isArray(manifest.stockStaged?.sources)) {
    for (const source of manifest.stockStaged.sources) {
      if (source?.presentation === "github_repository") {
        if (Array.isArray(source.credsd) && source.credsd.includes("github_git")) {
          expectedPhantoms.add("OCE_GITHUB_GIT_AUTH");
        }
        if (Array.isArray(source.credsd) && source.credsd.includes("github_api")) {
          expectedPhantoms.add(source.environment);
        }
      } else if (typeof source?.environment === "string") {
        expectedPhantoms.add(source.environment);
      }
    }
  }
  const phantomsValid = [...expectedPhantoms].every(
    (name) =>
      /^strands_box_[0-9a-f]{64}$/u.test(process.env[name] ?? "") &&
      !Object.hasOwn(manifest.environment, name),
  );
  if (
    manifest.stockTransport !== true ||
    !phantomsValid ||
    Object.hasOwn(process.env, "OCE_STRANDS_OPENAI_KEY") ||
    Object.hasOwn(process.env, "CREDSD_SOCKET") ||
    Object.hasOwn(manifest.environment, "OCE_STRANDS_OPENAI_KEY") ||
    Object.hasOwn(manifest.environment, "CREDSD_SOCKET") ||
    Object.keys(manifest.secretEnvironment ?? {}).length
  ) {
    throw new Error("Invalid Strands Box credential environment");
  }
  const { requireStockProfile, requireStockMasks } = await import("./stock-guard.mjs");
  requireStockProfile();
  requireStockMasks();
  if (
    manifest.stockStaged !== undefined &&
    [
      "/run/strands-material",
      "/run/strands-release",
      "/run/strands-refresh",
      "/run/strands-stock",
    ].some((path) => lstatSync(path, { throwIfNoEntry: false }))
  ) {
    throw new Error("Exposed stock Strands Box launch files");
  }
  const gitConfigPath = manifest.environment.GIT_CONFIG_GLOBAL;
  if (expectedPhantoms.has("OCE_GITHUB_GIT_AUTH") || gitConfigPath !== undefined) {
    if (gitConfigPath !== "/home/node/tmp/gitconfig") {
      throw new Error("Invalid Strands Box Git configuration path");
    }
    mkdirSync("/home/node/tmp", { recursive: true, mode: 0o700 });
    const lines = [
      "[credential]",
      "\thelper =",
      "[http]",
      "\tsslVerify = true",
      "\tfollowRedirects = false",
    ];
    if (expectedPhantoms.has("OCE_GITHUB_GIT_AUTH")) {
      const basicAuth = Buffer.from(`x-access-token:${process.env.OCE_GITHUB_GIT_AUTH}`).toString(
        "base64",
      );
      const scopes =
        Array.isArray(manifest.managedGitRepositories) && manifest.managedGitRepositories.length > 0
          ? manifest.managedGitRepositories.map((repo) => {
              if (
                typeof repo !== "string" ||
                !/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$/u.test(repo)
              ) {
                throw new Error("Invalid Strands Box managed Git repository");
              }
              return `https://github.com/${repo}.git`;
            })
          : ["https://github.com/"];
      for (const scope of scopes) {
        lines.push(`[http "${scope}"]`, `\textraHeader = Authorization: Basic ${basicAuth}`);
      }
    }
    lines.push("");
    writeFileSync(gitConfigPath, lines.join("\n"), { mode: 0o600 });
  }
}
const boxProxy = new URL(process.env.HTTPS_PROXY);
if (boxProxy.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(boxProxy.hostname)) {
  throw new Error("Missing Box-owned proxy");
}
const nativeToken = randomBytes(32).toString("hex");
const channels = new Map();
const proxySockets = new Set();
const probes = new Set();
const pendingGateway = new Map();
let child;
let stopping = false;
function stop() {
  if (stopping) {
    return;
  }
  stopping = true;
  proxy.close();
  for (const socket of [...channels.values(), ...proxySockets]) {
    socket.destroy();
  }
  child?.kill("SIGTERM");
  setTimeout(() => process.exit(1), 7000).unref();
}
const send = framed(
  process.stdin,
  process.stdout,
  (message) => {
    if (message.type === "open" || message.type === "probe") {
      if (channels.has(message.id)) {
        throw new Error("Duplicate channel");
      }
      const probe = message.type === "probe";
      if (probe ? probes.size >= PROBE_CHANNELS : channels.size - probes.size >= MAX_CHANNELS) {
        send({ id: message.id, type: "close" });
        return;
      }
      const socket = connect({ host: "127.0.0.1", port: manifest.port });
      const path = message.path ?? "/";
      if (path !== "/" && !(probe && path === "/openclaw/runtime/status")) {
        socket.destroy();
        throw new Error("Invalid native relay path");
      }
      socket.write(`GET ${path} HTTP/1.1\r\nAuthorization: Bearer ${nativeToken}\r\n`);
      channels.set(message.id, socket);
      if (probe) {
        probes.add(message.id);
      }
      relay(socket, message.id, send, () => {
        channels.delete(message.id);
        probes.delete(message.id);
      });
    } else if (message.type === "opened") {
      const open = pendingGateway.get(message.id);
      if (open) {
        pendingGateway.delete(message.id);
        open();
      }
    } else {
      const socket = channels.get(message.id);
      if (socket) {
        deliver(message, socket);
      }
    }
  },
  stop,
);
const proxy = createServer((socket) => {
  if (proxySockets.size >= MAX_CHANNELS) {
    socket.destroy();
    return;
  }
  proxySockets.add(socket);
  socket.once("close", () => proxySockets.delete(socket));
  firstHeader(socket, (lines, bytes) => {
    const target = /^CONNECT ([a-zA-Z0-9.-]+):([0-9]+) HTTP\/1\.[01]$/u.exec(lines[0]);
    const gateway = manifest.gateway;
    let plainGateway;
    try {
      const request =
        /^(GET|POST|PUT|DELETE|HEAD|OPTIONS|PATCH) (http:\/\/\S+) (HTTP\/1\.[01])$/u.exec(lines[0]);
      if (request && gateway) {
        const url = new URL(request[2]);
        if (
          url.hostname === gateway.host &&
          Number(url.port || 80) === gateway.port &&
          !url.username &&
          !url.password &&
          !url.hash
        ) {
          plainGateway = Buffer.concat([
            Buffer.from(`${request[1]} ${url.pathname}${url.search} ${request[3]}`),
            bytes.subarray(bytes.indexOf("\r\n")),
          ]);
        }
      }
    } catch {
      /* An invalid URL stays on the policy-controlled proxy path. */
    }
    if (
      gateway &&
      ((target?.[1] === gateway.host && Number(target[2]) === gateway.port) || plainGateway)
    ) {
      if (channels.size - probes.size >= MAX_CHANNELS) {
        socket.destroy();
        return;
      }
      const id = channelId();
      channels.set(id, socket);
      relay(socket, id, send, () => {
        pendingGateway.delete(id);
        channels.delete(id);
      });
      pendingGateway.set(id, () => openGatewayChannel(socket, id, send, plainGateway, bytes));
      send({ id, type: "open" });
      return;
    }
    // All other destinations still pass through the unmodified Box proxy and
    // its loaded policy. This path does not provide an alternate egress route.
    const upstream = connect({ host: boxProxy.hostname, port: Number(boxProxy.port) });
    upstream.setTimeout(10000, () => upstream.destroy());
    upstream.once("connect", () => upstream.setTimeout(0));
    proxySockets.add(upstream);
    upstream.once("close", () => {
      proxySockets.delete(upstream);
      if (upstream.readableEnded) {
        // Flush the complete response and release capacity even if the client keeps writing.
        socket.destroySoon();
      } else {
        socket.destroy();
      }
    });
    upstream.on("error", () => socket.destroy());
    socket.once("close", () => upstream.destroy());
    upstream.once("connect", () => pipePolicyChannel(socket, upstream, bytes));
  });
});
proxy.maxConnections = MAX_CHANNELS;
proxy.on("error", stop);
await new Promise((resolve, reject) => {
  proxy.once("error", reject);
  proxy.listen(0, "127.0.0.1", resolve);
});
const environment = { ...process.env, ...manifest.environment };
// Box prepends its governed shell aliases. Keep those ahead of Compute's PATH.
environment.PATH = [
  ...new Set(
    [
      ...(process.env.PATH ?? "").split(":"),
      ...(manifest.environment.PATH ?? "").split(":"),
    ].filter(Boolean),
  ),
].join(":");
for (const [name, file] of Object.entries(manifest.secretEnvironment ?? {})) {
  const value = readFileSync(file);
  if (value.length > 1024 * 1024 || value.includes(0)) {
    throw new Error("Invalid projected environment value");
  }
  environment[name] = value.toString();
}
for (const directory of manifest.privateDirectories ?? []) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
}
environment.APP_TOKEN_SHA = createHash("sha256").update(nativeToken).digest("hex");
const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
  environment[name] = proxyUrl;
}
environment.NO_PROXY = "";
environment.no_proxy = "";
environment.NODE_USE_ENV_PROXY = "1";
environment.NODE_OPTIONS =
  `${environment.NODE_OPTIONS ?? ""} --jitless --import=/opt/oce/strands-box/proxy-preload.mjs`.trim();
// Compute supplies the complete startup program; Box supplies private PID 1 supervision.
child = spawn(manifest.command[0], manifest.command.slice(1), {
  env: environment,
  cwd: manifest.workspace,
  stdio: ["ignore", 2, 2],
});
// Child logs belong on stderr; stdout is exclusively the transport protocol.
// spawn uses descriptor 2 for both streams, without changing the Harness argv.
child.on("error", stop);
child.once("exit", (code) => {
  const requested = stopping;
  stop();
  process.exit(requested ? 0 : (code ?? 1));
});
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
