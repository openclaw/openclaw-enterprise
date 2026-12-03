import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  startGitHubFixture,
  fixtureAppId,
  fixtureInstallationId,
  fixtureRepository,
  fixtureRepositoryId,
} from "../fixtures/repository-credentials/github.ts";
import { issueServingCertificate } from "./keycloak-issuer-material.ts";
import { temporaryDirectory } from "./temporary-directory.ts";

type Context = Parameters<typeof temporaryDirectory>[0];
type Kubectl = (...args: string[]) => Promise<string>;
const permissions = { metadata: "read", contents: "read" };
const repositoryRef = "upstream";
const upstreamGitUrl = `https://github.com/${fixtureRepository}.git`;

// Run inside the disposable Pod. The CONNECT relay has exactly one destination, the
// receiver Service. Removing the Service endpoints leaves both the relay and receipts live.
export async function createUpstreamGitServers(
  path: string,
  service: { host: string; port: number },
  tls: { key: Buffer; cert: Buffer },
) {
  const http = await import("node:http");
  const https = await import("node:https");
  const net = await import("node:net");
  const crypto = await import("node:crypto");
  const receipt = {
    instance: crypto.randomUUID(),
    requests: [] as (string | null)[],
    failedConnections: 0,
    connects: 0,
  };
  const receipts = http.createServer((_, res) => res.end(JSON.stringify(receipt)));
  const receiver = https.createServer(tls, (req, res) => {
    if (req.method !== "GET" || req.url !== path) {
      receipt.requests.push("unexpected-route");
      res.writeHead(404).end();
      return;
    }
    const auth = req.headers.authorization;
    receipt.requests.push(auth ? crypto.createHash("sha256").update(auth).digest("hex") : null);
    if (!auth) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="fixture"' }).end();
      return;
    }
    // A v0 advertisement lets ls-remote finish with one authenticated read.
    const ref = "1111111111111111111111111111111111111111 HEAD\0multi_ack\n";
    const size = (4 + Buffer.byteLength(ref)).toString(16).padStart(4, "0");
    res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
    res.end("001e# service=git-upload-pack\n0000" + size + ref + "0000");
  });
  const relay = http.createServer((_, res) => res.writeHead(405).end());
  relay.on("connect", (req, downstream, head) => {
    if (req.url !== "github.com:443") {
      downstream.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    receipt.connects++;
    let upstream: import("node:net").Socket | undefined;
    let failed = false;
    const abort = () => {
      failed = true;
      upstream?.destroy();
      downstream.destroy();
    };
    // Bound the whole tunnel, including a dropped SYN, a stalled TLS handshake or a
    // receiver that drips bytes without finishing its response.
    const deadline = setTimeout(abort, 5_000);
    downstream.on("error", () => upstream?.destroy());
    downstream.on("close", () => {
      clearTimeout(deadline);
      upstream?.destroy();
    });
    const dial = (first: Buffer) => {
      downstream.pause();
      let connected = false;
      const socket = net.connect(service.port, service.host, () => {
        connected = true;
        socket.write(first);
        socket.pipe(downstream).pipe(socket);
      });
      upstream = socket;
      socket.on("error", abort);
      socket.on("close", () => {
        if (failed && !connected) {
          receipt.failedConnections++;
        }
      });
    };
    // Accept the tunnel before dialing its fixed receiver. OpenShell consumes the CONNECT
    // response itself. Waiting for tunneled TLS bytes means even immediate refusal arrives
    // after its transparent bridge has switched to forwarding (and propagating EOF).
    downstream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) {
      dial(head);
    } else {
      downstream.once("data", dial);
      downstream.resume();
    }
  });
  return { relay, receiver, receipts };
}

export async function startUpstreamGit(
  context: Context,
  kubectl: Kubectl,
  image: string,
  modelHost: string,
) {
  const directory = await temporaryDirectory(context, "openshell-upstream-git-");
  const namespace = "oce-token-echo-" + randomUUID().slice(0, 8);
  const service = `token-echo.${namespace}.svc.cluster.local`;
  const { caPem } = await issueServingCertificate(directory, "github.com");
  let expectedDigest: string | undefined;
  const secrets: string[] = [];
  const issuer = await startGitHubFixture(context, {
    clock: { wallNow: Date.now },
    additionalPermissions: [permissions],
    tokenResponse(packet) {
      const basic = Buffer.from("x-access-token:" + packet.token).toString("base64");
      secrets.push(packet.token, basic);
      expectedDigest = createHash("sha256")
        .update("Basic " + basic)
        .digest("hex");
      return packet;
    },
  });
  await kubectl("create", "namespace", namespace);
  context.after(async () => {
    await kubectl("delete", "namespace", namespace, "--ignore-not-found=true", "--wait=false");
  });
  await kubectl(
    "create",
    "secret",
    "tls",
    "receiver",
    "-n",
    namespace,
    "--cert=" + join(directory, "tls.crt"),
    "--key=" + join(directory, "tls.key"),
  );
  const path = new URL(upstreamGitUrl).pathname + "/info/refs?service=git-upload-pack";
  const pod = {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: "token-echo", namespace, labels: { app: "token-echo" } },
    spec: {
      automountServiceAccountToken: false,
      restartPolicy: "Never",
      containers: [
        {
          name: "receiver",
          image,
          imagePullPolicy: "IfNotPresent",
          command: [
            "node",
            "--input-type=module",
            "-e",
            [
              'import {readFileSync} from "node:fs";',
              'const tls = {key:readFileSync("/tls/tls.key"),cert:readFileSync("/tls/tls.crt")};',
              `const servers = await (${createUpstreamGitServers.toString()})(${JSON.stringify(path)}, ${JSON.stringify({ host: service, port: 443 })}, tls);`,
              'servers.receipts.listen(8081, "127.0.0.1");',
              'servers.receiver.listen(8443, "0.0.0.0");',
              'servers.relay.listen(8080, "0.0.0.0");',
            ].join("\n"),
          ],
          volumeMounts: [{ name: "tls", mountPath: "/tls", readOnly: true }],
          readinessProbe: { tcpSocket: { port: 8443 } },
        },
      ],
      volumes: [{ name: "tls", secret: { secretName: "receiver" } }],
    },
  };
  const file = join(directory, "receiver.json");
  await writeFile(file, JSON.stringify(pod));
  await kubectl("apply", "-f", file);
  await kubectl(
    "expose",
    "pod",
    "token-echo",
    "-n",
    namespace,
    "--name=token-echo",
    "--port=443",
    "--target-port=8443",
  );
  await kubectl(
    "expose",
    "pod",
    "token-echo",
    "-n",
    namespace,
    "--name=relay",
    "--port=8080",
    "--target-port=8080",
  );
  await kubectl(
    "wait",
    "-n",
    namespace,
    "pod/token-echo",
    "--for=condition=Ready",
    "--timeout=180s",
  );
  return {
    namespace,
    secrets,
    githubAppIssuerOptions: { apiOrigin: issuer.origin, ca: issuer.tls.ca },
    upstreamProxy: {
      url: `http://relay.${namespace}.svc.cluster.local:8080`,
      caPem,
      noProxy: [modelHost, ".svc.cluster.local", "localhost", "127.0.0.1"].join(","),
    },
    client: {
      kind: "github-app",
      displayName: "Outage fixture",
      appId: fixtureAppId,
      privateKey: issuer.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    },
    repositoryAccess: {
      defaultProfile: "github-repository",
      repositories: [{ repositoryRef, access: "read" }],
    },
    async repositoryConfiguration(namespaceId: string) {
      const registryPath = join(directory, "registry.json");
      const backend = {
        id: "outage-github",
        type: "github",
        configuration: { registryPath },
        drivers: { repo: "outage-repo" },
      };
      await writeFile(
        registryPath,
        JSON.stringify({
          version: 1,
          backendId: backend.id,
          providerInstanceId: "outage-github",
          appId: fixtureAppId,
          githubInstallationId: fixtureInstallationId,
          maximumDurationSeconds: 600,
          repositories: [
            {
              repositoryRef,
              repository: fixtureRepository,
              repositoryId: fixtureRepositoryId,
              namespaces: [
                { namespaceId, profiles: ["github-repository"], nativeGit: "v1", permissions },
              ],
            },
          ],
        }),
        { mode: 0o600 },
      );
      return {
        backend,
        repository: { id: backend.drivers.repo, configuration: { sessionDurationSeconds: 600 } },
        repositoryNetworkPolicyCeiling: [{ repository: fixtureRepository, access: "read" }],
      };
    },
    async receipt() {
      const raw = await kubectl(
        "exec",
        "pod/token-echo",
        "-n",
        namespace,
        "--",
        "node",
        "-e",
        'fetch("http://127.0.0.1:8081",{signal:AbortSignal.timeout(5000)}).then(r=>r.text()).then(t=>process.stdout.write(t))',
      );
      const parsed = JSON.parse(raw);
      assert.ok(typeof parsed.instance === "string" && parsed.instance.length > 0);
      assert.ok(
        Array.isArray(parsed.requests) &&
          parsed.requests.every(
            (value: unknown) =>
              value === null || (typeof value === "string" && /^[0-9a-f]{64}$/.test(value)),
          ) &&
          Number.isSafeInteger(parsed.failedConnections) &&
          Number.isSafeInteger(parsed.connects),
      );
      assert.ok(expectedDigest, "The fixture issuer must have issued the selected Git credential.");
      return {
        instance: parsed.instance,
        failedConnections: parsed.failedConnections,
        connects: parsed.connects,
        requests: parsed.requests as (string | null)[],
        expectedDigest,
      };
    },
  };
}

export function upstreamGitProbeScript() {
  return [
    "#!/bin/bash",
    "export LC_ALL=C GIT_TERMINAL_PROMPT=0",
    // A transparent client sees a TLS close where an explicit client sees CONNECT
    // fail. Record whether libcurl received an HTTP status, not a platform-specific
    // error sentence. Keep the trace in a pipe and emit no header values or bodies.
    "export GIT_TRACE_CURL=1 GIT_TRACE_CURL_NO_DATA=1 GIT_TRACE_REDACT=1",
    "start=${EPOCHREALTIME/./}",
    `git -c protocol.version=0 ls-remote --exit-code ${upstreamGitUrl} HEAD 2>&1 | awk '`,
    '  index($0,"<= Recv header: HTTP/") { response=1 }',
    '  $0 == "1111111111111111111111111111111111111111\\tHEAD" { matched=1 }',
    '  END { printf "TOOL_HTTP=%d\\nTOOL_RESULT=%s\\n", response, matched ? "matched" : "failed" }',
    "'",
    'status=("${PIPESTATUS[@]}")',
    'test "${status[1]}" -eq 0 || exit 1',
    'printf "TOOL_EXIT=%s\\nTOOL_MS=%s\\n" "${status[0]}" "$(( (${EPOCHREALTIME/./} - start) / 1000 ))"',
    "",
  ].join("\n");
}
type Receipt = Awaited<ReturnType<Awaited<ReturnType<typeof startUpstreamGit>>["receipt"]>>;
export function assertUpstreamGitRead(before: Receipt, after: Receipt) {
  assert.equal(after.instance, before.instance);
  assert.ok(after.connects > before.connects, "Git must CONNECT to the exact fixture authority.");
  assert.ok(
    after.requests.length === before.requests.length + 2 &&
      before.requests.every((digest, index) => digest === after.requests[index]) &&
      after.requests.at(-2) === null &&
      after.requests.at(-1) === after.expectedDigest,
    "Git must answer the challenge once with the current issued credential, never its placeholder",
  );
}

export function parseUpstreamGitResult(value: (field: string) => string | null) {
  const number = (name: string, max: number) => {
    const raw = value(name);
    return raw !== null && /^(?:0|[1-9][0-9]*)$/.test(raw) && Number(raw) <= max
      ? Number(raw)
      : null;
  };
  const result = value("TOOL_RESULT");
  const http = value("TOOL_HTTP");
  return {
    exitCode: number("TOOL_EXIT", 255),
    receivedHttp: http === "0" || http === "1" ? http : "unknown",
    result: result === "matched" || result === "failed" ? result : "unknown",
    elapsedMs: number("TOOL_MS", 2_147_483_647),
  };
}
