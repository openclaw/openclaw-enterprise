import { lstat, readFile, writeFile, rename } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, request } from "node:https";
import type { Socket } from "node:net";
import { startGitSmartHttpFixture } from "../repository-credentials/git.ts";

export type ProviderReport = {
  ready: boolean;
  pushedRef: string | null;
  errors: string[];
  gitTrace: { path: string; gitProtocol?: string | string[] | undefined }[];
};

type Cleanup = () => void | Promise<void>;
type FixtureContext = { after: (callback: Cleanup) => void };
// The production service uses its fixed HTTPS origin and verifies its certificate.
const cleanup: Cleanup[] = [];
const context: FixtureContext = { after: (callback) => cleanup.push(callback) };
const tls = {
  key: await readFile("/inputs/tls.key"),
  cert: await readFile("/inputs/tls.crt"),
  ca: await readFile("/inputs/tls.crt"),
  keyFile: "/inputs/tls.key",
  certFile: "/inputs/tls.crt",
};
// Hold the first credential use once, so the host can probe the Agent container
// while a Git launcher and helper are running against the gateway.
let held = false;
async function holdOnce() {
  if (held) {
    return;
  }
  held = true;
  await writeFile("/state/held", "ready", { mode: 0o600 });
  // The host releases explicitly; this backstop stays under the gateway's 30 s
  // first-header deadline so a slow probe does not fail the held request. The deadline
  // is checked after each read, so a release during the last wait is still seen.
  const deadline = Date.now() + 25000;
  for (;;) {
    try {
      await lstat("/state/release-hold");
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    if (Date.now() >= deadline) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("fixture-hold-timeout");
}
// Accept only the same synthetic installation token as the controlled Worker.
const token = await readFile("/state/token", "utf8");
const expected = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
const git = await startGitSmartHttpFixture(context, {
  tls,
  authorize: (authorization) => authorization === expected,
});
const origin = new URL(git.origin);
const relayErrors: string[] = [];
const sockets = new Set<Socket>();
const relay = createServer(tls, (incoming, outgoing) => {
  if (incoming.headers.host !== "github.com") {
    outgoing.writeHead(421).end();
    return;
  }
  const target = incoming.url ?? "";
  const [pathname = ""] = target.split("?", 1);
  // Both peers parse the path again. Refuse targets that could change meaning there.
  if (
    !/^\/[\x21-\x7e]*$/.test(target) ||
    target.startsWith("//") ||
    /[\\#]/.test(target) ||
    URL.parse(pathname, origin)?.pathname !== pathname
  ) {
    outgoing.writeHead(400).end();
    return;
  }
  if (incoming.headers.authorization === expected && !held) {
    let gone = false;
    incoming.once("close", () => (gone = !incoming.complete));
    incoming.pause();
    holdOnce().then(
      () => (gone ? outgoing.destroy() : forward(incoming, outgoing, target)),
      () => {
        relayErrors.push("hold-failed");
        outgoing.destroy();
      },
    );
    return;
  }
  forward(incoming, outgoing, target);
});
function forward(incoming: IncomingMessage, outgoing: ServerResponse, target: string) {
  const upstream = request(
    origin,
    {
      path: target,
      method: incoming.method,
      headers: { ...incoming.headers, host: origin.host },
      ca: tls.ca,
      rejectUnauthorized: true,
      agent: false,
    },
    (response) => {
      outgoing.writeHead(response.statusCode!, response.headers);
      response.pipe(outgoing);
      response.once("error", () => outgoing.destroy());
    },
  );
  upstream.setTimeout(10000, () => upstream.destroy());
  upstream.once("error", () => {
    relayErrors.push("upstream-failed");
    outgoing.destroy();
  });
  incoming.once("aborted", () => upstream.destroy());
  incoming.pipe(upstream);
}
relay.on("connection", (socket) => {
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
});
await new Promise<void>((resolve, reject) => {
  relay.once("error", reject);
  relay.listen(443, "0.0.0.0", resolve);
});

let writing = false;
async function snapshot() {
  if (writing) {
    return;
  }
  writing = true;
  try {
    const report: ProviderReport = {
      ready: true,
      gitTrace: git.trace,
      errors: relayErrors,
      pushedRef: await git.ref("refs/heads/isolation-feature").catch(() => null),
    };
    await writeFile("/state/report.tmp", JSON.stringify(report), { mode: 0o600 });
    await rename("/state/report.tmp", "/state/report.json");
  } finally {
    writing = false;
  }
}
await snapshot();
const timer = setInterval(
  () =>
    void snapshot().catch(() => {
      process.stderr.write("provider-snapshot-failed\n");
      process.exitCode = 1;
    }),
  100,
);
process.once("SIGTERM", async () => {
  clearInterval(timer);
  const guard = setTimeout(() => process.exit(1), 3000);
  for (const socket of sockets) {
    socket.destroy();
  }
  await new Promise((resolve) => relay.close(resolve));
  for (const callback of cleanup.reverse()) {
    await callback();
  }
  clearTimeout(guard);
  process.exit(0);
});
