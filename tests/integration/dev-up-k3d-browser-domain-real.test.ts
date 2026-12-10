import assert from "node:assert/strict";
import { randomUUID, X509Certificate } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import tls from "node:tls";

import { deriveNativeAdminHost } from "../../apps/controller/src/gateway/native-admin-host.ts";
import { asRecord, cookieHeaderFromSetCookie } from "../../packages/utils/src/index.ts";
import { signInConsole } from "../../scripts/ci/first-agent-smoke/setup.ts";
import { availablePort } from "../helpers/available-port.ts";
import { runDevUpModelProviderCase } from "../helpers/dev-up-model-provider.ts";

const repository = resolve(import.meta.dirname, "../..");
const occ = join(repository, "bin", "occ");
const selected = process.env.OCC_TEST_DEV_UP_K3D_REAL === "1";
// Linux CI runners using systemd-resolved (127.0.0.53) synthesize 127.0.0.1 for *.localhost
// without external public DNS dependencies, while still exercising every non-default
// OCC_DEVELOPMENT_BROWSER_DOMAIN path: syntax validation, loopback DNS preflight, state
// persistence, browser CA/leaf SANs, Helm auth.baseUrl/agentNativeAdmin.domain, shared
// session cookies, and first-agent. Override with OCC_TEST_DEV_UP_BROWSER_DOMAIN on hosts
// (such as macOS) whose OS resolver does not synthesize wildcard *.localhost answers.
const customBrowserDomain =
  process.env.OCC_TEST_DEV_UP_BROWSER_DOMAIN?.trim() || "custom.localhost";

function requireRecord(value: unknown, description: string): Record<string, unknown> {
  const record = asRecord(value);
  assert.ok(record !== undefined, `Expected object for ${description}`);
  return record;
}

function requireString(value: unknown, description: string): string {
  assert.equal(typeof value, "string", `Expected string for ${description}`);
  return value as string;
}

function requireInteger(value: unknown, description: string): number {
  assert.ok(
    typeof value === "number" && Number.isInteger(value),
    `Expected integer for ${description}`,
  );
  return value;
}

async function allocateDistinctPorts(count: number): Promise<number[]> {
  const ports = new Set<number>();
  while (ports.size < count) {
    ports.add(await availablePort());
  }
  return [...ports];
}

function sendHttpsRequest({
  port,
  host,
  ca,
  path,
  method = "GET",
  headers = {},
  body,
  signal,
}: {
  port: number;
  host: string;
  ca: Buffer;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal: AbortSignal;
}): Promise<{
  statusCode: number | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}> {
  signal.throwIfAborted();
  return new Promise((resolveRequest, reject) => {
    const request = https.request(
      {
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        hostname: "127.0.0.1",
        port,
        servername: host,
        ca,
        path,
        method,
        rejectUnauthorized: true,
        headers: {
          connection: "close",
          host: `${host}:${port}`,
          ...headers,
        },
      },
      (response) => {
        let responseBody = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          responseBody += chunk;
        });
        response.on("error", reject);
        response.on("end", () =>
          resolveRequest({
            statusCode: response.statusCode,
            headers: response.headers,
            body: responseBody,
          }),
        );
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

function tlsHandshakeFailsForHost({
  port,
  host,
  ca,
  signal,
}: {
  port: number;
  host: string;
  ca: Buffer;
  signal: AbortSignal;
}): Promise<Error> {
  signal.throwIfAborted();
  return new Promise((resolveError, reject) => {
    const socket = tls.connect({
      host: "127.0.0.1",
      port,
      servername: host,
      ca,
      rejectUnauthorized: true,
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`TLS handshake for ${host} timed out`));
    }, 10_000);
    const onAbort = () => {
      clearTimeout(timer);
      socket.destroy();
      reject(new Error("TLS verification aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    socket.once("secureConnect", () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      socket.destroy();
      reject(new Error(`Unexpectedly verified TLS certificate for default host ${host}`));
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      socket.destroy();
      resolveError(error);
    });
  });
}

test(
  "dev-up propagates OCC_DEVELOPMENT_BROWSER_DOMAIN through HTTPS sign-in, first-agent, native admin hosts and cleanup",
  {
    skip: selected ? false : "Set OCC_TEST_DEV_UP_K3D_REAL=1 to run the real development profile.",
    timeout: 1_200_000,
  },
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "oce-dev-up-k3d-domain-real-")));
    const stateDirectory = join(root, "state");
    const cluster = `occ-dev-dom-${randomUUID().slice(0, 8)}`;
    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      OCC_DEVELOPMENT_COMPUTE_DRIVER: "kubernetes",
      OCC_DEVELOPMENT_CONTROL_PLANE: "kubernetes",
      OCC_DEVELOPMENT_CONTAINER_ENGINE: process.env.OCC_TEST_DEV_UP_CONTAINER_ENGINE ?? "docker",
      OCC_DEVELOPMENT_STATE_DIRECTORY: stateDirectory,
      OCC_DEVELOPMENT_KUBERNETES_CLUSTER: cluster,
      OCC_DEVELOPMENT_BROWSER_DOMAIN: customBrowserDomain,
      OCC_DEVELOPMENT_KUBERNETES_DISK_THRESHOLD_PERCENT:
        process.env.OCC_DEVELOPMENT_KUBERNETES_DISK_THRESHOLD_PERCENT ?? "1",
      OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS: "600",
    };
    for (const key of [
      "OCC_DEVELOPMENT_SANDBOX_DRIVER",
      "OCC_DEVELOPMENT_SIGN_IN",
      "OCC_DEVELOPMENT_REPOSITORY_INPUT_DIRECTORY",
      "OCC_SERVICE_KEY_FILE",
      "OCC_URL",
      "OPENAI_API_KEY",
      "OPENAI_API_KEY_FILE",
      "CODEX_API_KEY",
      "CODEX_API_KEY_FILE",
      "CODEX_ACCESS_TOKEN",
      "CODEX_ACCESS_TOKEN_FILE",
    ]) {
      delete environment[key];
    }

    await runDevUpModelProviderCase(
      t,
      {
        root,
        cluster,
        environment,
        echoPattern: "FIRST_AGENT_[A-Za-z0-9-]+",
      },
      async ({ provider, execute, signal }) => {
        const [apiPort, kubernetesPort, browserPort] = await allocateDistinctPorts(3);
        assert.ok(
          apiPort !== undefined && kubernetesPort !== undefined && browserPort !== undefined,
        );
        Object.assign(environment, {
          OPENCLAW_DEV_PORT: String(apiPort),
          OCC_DEVELOPMENT_BROWSER_PORT: String(browserPort),
          OCC_DEVELOPMENT_KUBERNETES_API_PORT: String(kubernetesPort),
        });
        Object.assign(environment, await provider.prepare());
        // Keep the fixture and launcher on the same pinned local engine socket.
        delete environment.DOCKER_CONTEXT;
        delete environment.DOCKER_TLS_VERIFY;
        delete environment.DOCKER_CERT_PATH;

        const expectedCookieDomain = `${cluster}.${customBrowserDomain}`;
        const expectedConsoleHost = `console.${expectedCookieDomain}`;
        const expectedConsoleOrigin = `https://${expectedConsoleHost}:${browserPort}`;
        const expectedNativeAdminDomain = `agents.${expectedCookieDomain}`;

        // 1. Start the real k3d installation with OCC_DEVELOPMENT_BROWSER_DOMAIN set.
        const started = await execute(join(repository, "scripts", "dev-up"), [], {
          env: environment,
          timeout: 1_100_000,
        });
        assert.match(started.stdout, /Deployment: Kubernetes only/);
        assert.match(started.stdout, /Sandbox Driver: none/);
        assert.ok(
          started.stdout.includes(`Browser console: ${expectedConsoleOrigin}/console/`),
          `Expected custom Console URL in dev-up output:\n${started.stdout}`,
        );

        // 2. Verify persisted state and Go-minted browser CA/leaf certificate scope.
        const state = requireRecord(
          JSON.parse(await readFile(join(stateDirectory, "state.json"), "utf8")),
          "state.json",
        );
        const installationId = requireString(state.installationId, "state.installationId");
        assert.equal(requireString(state.cluster, "state.cluster"), cluster);
        assert.equal(requireString(state.deploymentMode, "state.deploymentMode"), "k3d");
        assert.equal(requireString(state.sandboxDriver, "state.sandboxDriver"), "none");
        assert.equal(
          requireString(state.browserDomain, "state.browserDomain"),
          customBrowserDomain,
        );
        assert.equal(requireInteger(state.browserPort, "state.browserPort"), browserPort);
        assert.equal(
          requireString(state.browserOrigin, "state.browserOrigin"),
          expectedConsoleOrigin,
        );
        assert.equal(
          requireString(state.nativeAdminDomain, "state.nativeAdminDomain"),
          expectedNativeAdminDomain,
        );
        assert.equal(existsSync(join(stateDirectory, "compose.yaml")), false);

        const browserCAPem = await readFile(join(stateDirectory, "browser-ca.crt"));
        const browserLeafPem = await readFile(join(stateDirectory, "browser-tls.crt"));
        const browserCA = new X509Certificate(browserCAPem);
        const browserLeaf = new X509Certificate(browserLeafPem);
        assert.equal(browserLeaf.verify(browserCA.publicKey), true);
        assert.ok(
          browserLeaf.checkHost(expectedConsoleHost),
          `browser leaf must cover ${expectedConsoleHost}`,
        );
        assert.ok(
          browserLeaf.checkHost(`agent-proof.${expectedNativeAdminDomain}`),
          `browser leaf must cover *.${expectedNativeAdminDomain}`,
        );
        assert.equal(
          browserLeaf.checkHost(`console.${cluster}.oce.localhost`),
          undefined,
          "browser leaf must not vouch for the default oce.localhost domain",
        );

        const checked = await execute(occ, ["dev", "check"], { env: environment, timeout: 60_000 });
        assert.match(checked.stdout, /No OpenShell provisioning dependency is configured/);

        // Route the deterministic model provider fixture into this owned cluster.
        await provider.route(stateDirectory);

        // 3. Verify live HTTPS Console sign-in, TLS host enforcement, shared cookie domain,
        // and the hosted first-agent smoke Console sign-in helper.
        const defaultHostError = await tlsHandshakeFailsForHost({
          port: browserPort,
          host: `console.${cluster}.oce.localhost`,
          ca: browserCAPem,
          signal,
        });
        assert.match(
          defaultHostError.message,
          /Hostname\/IP does not match certificate|ERR_TLS_CERT_ALTNAME_INVALID/i,
        );

        assert.equal(
          (
            await sendHttpsRequest({
              port: browserPort,
              host: expectedConsoleHost,
              ca: browserCAPem,
              path: "/console/",
              signal,
            })
          ).statusCode,
          200,
        );
        const password = (
          await readFile(join(stateDirectory, "initial-admin-password"), "utf8")
        ).trim();
        const signedIn = await sendHttpsRequest({
          port: browserPort,
          host: expectedConsoleHost,
          ca: browserCAPem,
          path: "/api/auth/sign-in/email",
          method: "POST",
          headers: {
            origin: expectedConsoleOrigin,
            "content-type": "application/json",
          },
          body: JSON.stringify({ email: "admin@development.openclaw.invalid", password }),
          signal,
        });
        assert.equal(signedIn.statusCode, 200, "custom-domain Console sign-in failed");
        const sessionSetCookie = signedIn.headers["set-cookie"]?.find((entry) =>
          /^(?:__Secure-)?openclaw_occ_shared\.session_token=[^;]+/.test(entry),
        );
        assert.ok(sessionSetCookie, "Console sign-in did not issue the shared session cookie");
        assert.ok(/;\s*Secure(?:;|$)/i.test(sessionSetCookie), "session cookie must be Secure");
        assert.ok(/;\s*HttpOnly(?:;|$)/i.test(sessionSetCookie), "session cookie must be HttpOnly");
        assert.ok(
          sessionSetCookie.toLowerCase().includes(`domain=${expectedCookieDomain}`),
          `session cookie must be scoped to ${expectedCookieDomain}`,
        );
        assert.equal(
          sessionSetCookie.toLowerCase().includes("oce.localhost"),
          false,
          "session cookie must not use oce.localhost",
        );
        const sessionCookieHeader = cookieHeaderFromSetCookie(signedIn.headers["set-cookie"]);
        assert.ok(sessionCookieHeader.length > 0, "expected Cookie header from sign-in response");

        const consoleApi = await signInConsole(
          {
            directory: stateDirectory,
            state: {
              keyPath: requireString(state.keyPath, "state.keyPath"),
              cluster,
              apiPort: requireInteger(state.apiPort, "state.apiPort"),
              browserOrigin: requireString(state.browserOrigin, "state.browserOrigin"),
              browserDomain: requireString(state.browserDomain, "state.browserDomain"),
              platformNamespace: requireString(state.platformNamespace, "state.platformNamespace"),
            },
          },
          { email: "admin@development.openclaw.invalid", password },
        );
        const namespaces = await consoleApi("GET", "/namespaces");
        assert.ok(Array.isArray(namespaces), "expected namespaces array from Console session");
        const defaultNamespace = namespaces
          .map((entry) => requireRecord(entry, "namespace"))
          .find((entry) => entry.name === "default" && entry.status === "ready");
        assert.ok(defaultNamespace, "expected ready default Namespace");
        const namespaceId = requireString(defaultNamespace.id, "default namespace id");

        // 4. Exercise the real scripts/first-agent.ts handoff against the launcher-written
        // custom-domain state, deploying a real Agent and verifying a live model turn.
        const firstAgentEnv: NodeJS.ProcessEnv = {
          ...environment,
          OPENAI_API_KEY: "synthetic-local-browser-domain-key",
        };
        delete firstAgentEnv.OPENCLAW_FIRST_AGENT_MODEL;
        const firstAgentRun = await execute(
          process.execPath,
          [join(repository, "scripts", "first-agent.ts"), "BrowserDomainProof", "--development"],
          { env: firstAgentEnv, timeout: 600_000 },
        );
        const agentIdMatch = /^Agent ID: (\S+)$/m.exec(firstAgentRun.stdout);
        assert.ok(
          agentIdMatch?.[1],
          `first-agent output missing Agent ID:\n${firstAgentRun.stdout}`,
        );
        const agentId = agentIdMatch[1];
        assert.match(firstAgentRun.stdout, /^Model response verified: FIRST_AGENT_[0-9a-f-]+$/m);
        const expectedConsoleAgentUrl = `${expectedConsoleOrigin}/console/agents/${agentId}?namespace=${namespaceId}`;
        assert.ok(
          firstAgentRun.stdout.includes(`Console: ${expectedConsoleAgentUrl}`),
          `first-agent output must point to custom-domain Console URL ${expectedConsoleAgentUrl}:\n${firstAgentRun.stdout}`,
        );
        t.diagnostic(
          `Custom-domain first-agent provider receipt: ${JSON.stringify(await provider.assertAnswered())}`,
        );

        // 5. Verify custom-domain Agent native-admin host derivation, wildcard TLS,
        // unauthenticated Console redirect, and cross-host shared cookie recognition.
        const expectedAgentHost = deriveNativeAdminHost(
          installationId,
          { namespaceId, id: agentId },
          expectedNativeAdminDomain,
        );
        const agentKeyMatch = /^agent-([0-9a-f]{32})\./.exec(expectedAgentHost);
        assert.ok(agentKeyMatch?.[1], `unexpected derived Agent host ${expectedAgentHost}`);
        const agentKey = agentKeyMatch[1];

        const nativeAdminStatus = requireRecord(
          await consoleApi("GET", `/namespaces/${namespaceId}/agents/${agentId}/native-admin`),
          "native-admin status",
        );
        assert.equal(nativeAdminStatus.status, "unsupported");
        assert.equal(nativeAdminStatus.reason, "not-enabled");
        assert.equal(nativeAdminStatus.host, expectedAgentHost);
        assert.equal(nativeAdminStatus.origin, `https://${expectedAgentHost}:${browserPort}`);
        assert.equal(nativeAdminStatus.url, `https://${expectedAgentHost}:${browserPort}/`);

        const nativeAdminReturn = requireRecord(
          await consoleApi("GET", `/native-admin/return/${agentKey}`),
          "native-admin return",
        );
        assert.equal(nativeAdminReturn.namespaceId, namespaceId);
        assert.equal(nativeAdminReturn.agentId, agentId);

        const navigationHeaders = {
          accept: "text/html",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
          "sec-fetch-user": "?1",
        };
        const expectedReturnLocation = `${expectedConsoleOrigin}/console/#native-agent=${agentKey}`;
        const unauthenticatedAgent = await sendHttpsRequest({
          port: browserPort,
          host: expectedAgentHost,
          ca: browserCAPem,
          path: "/",
          headers: navigationHeaders,
          signal,
        });
        assert.equal(unauthenticatedAgent.statusCode, 302);
        assert.equal(unauthenticatedAgent.headers.location, expectedReturnLocation);

        const authenticatedAgent = await sendHttpsRequest({
          port: browserPort,
          host: expectedAgentHost,
          ca: browserCAPem,
          path: "/",
          headers: {
            ...navigationHeaders,
            cookie: sessionCookieHeader,
          },
          signal,
        });
        assert.equal(authenticatedAgent.statusCode, 403);
        assert.match(authenticatedAgent.body, /Agent unavailable/);
        assert.ok(
          authenticatedAgent.body.includes(expectedReturnLocation),
          `Agent page must link back to ${expectedReturnLocation}`,
        );

        // 6. Verify real teardown removes owned state and cluster with the domain still exported.
        const stopped = await execute(join(repository, "scripts", "dev-down"), [], {
          env: environment,
          timeout: 300_000,
        });
        assert.match(
          stopped.stdout,
          new RegExp(`Stopped Kubernetes development stack ${cluster}\\.`),
        );
        assert.equal(
          existsSync(stateDirectory),
          false,
          `State directory ${stateDirectory} must be removed after dev-down`,
        );
        const clusterList = await execute("k3d", ["cluster", "list", "-o", "json"], {
          env: environment,
          timeout: 60_000,
        });
        const clusters: unknown = JSON.parse(clusterList.stdout || "[]");
        assert.ok(Array.isArray(clusters), "expected k3d cluster list array");
        assert.equal(
          clusters.some((entry) => asRecord(entry)?.name === cluster),
          false,
          `Owned k3d cluster ${cluster} must be deleted after dev-down`,
        );
      },
    );
  },
);
