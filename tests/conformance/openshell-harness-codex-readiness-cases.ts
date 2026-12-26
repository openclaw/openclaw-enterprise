import { ManagedOpenShellSandbox } from "../../apps/controller/src/drivers/sandbox/openshell/managed.ts";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { createServer as createTcpServer, Socket } from "node:net";
import { Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import type { TLSSocket } from "node:tls";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { OpenShellGateway } from "../../apps/controller/src/backends/openshell/backend.ts";
import { OpenShellServiceTransportError } from "../../apps/controller/src/backends/openshell/service-transport.ts";
import type {
  AgentRevision,
  SandboxHarnessStatusContext,
} from "../../packages/contracts/src/index.ts";
import {
  ActivationFailedError,
  type CodexPermissionDenial,
} from "../../packages/occ/src/errors.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { completeSandboxRevision } from "../integration/sandbox-driver-revision-fixture.ts";
import { selfSigned } from "../helpers/certificates.ts";
import { providerEndpointFixture } from "../fixtures/kubernetes-provider-endpoint.mjs";
import { temporaryDirectorySync } from "../helpers/temporary-directory.ts";
import {
  type HarnessCall,
  close,
  readHarnessRecord,
  readRuntimeFailure,
  type HarnessServer,
  listen,
  loadWebSocketPeer,
  upgradedSocket,
  waitForWebSocketClose,
  writeUpgrade,
} from "./openshell-harness-service-transport-cases.ts";

// Negative fixtures intentionally send missing or invalid policy/auth fields.
type RequirementsReply = {
  allowedSandboxModes?: (string | boolean)[];
  allowedPermissionProfiles?: Record<string, boolean | string>;
  allowedApprovalsReviewers?: string[];
  additionalDeveloperInstructions?: string;
  modelProviders?: Record<string, { name: string }>;
};

type AuthReply = {
  authMethod: string | null;
  authToken?: string | null;
  requiresOpenaiAuth?: boolean;
  extra?: string;
};

const initialized = {
  userAgent: "codex/0.164.0",
  codexHome: "/synthetic",
  platformFamily: "unix",
  platformOs: "linux",
};

type RpcResult =
  typeof initialized | { requirements: RequirementsReply | null | undefined } | AuthReply;

type ReadinessRequest =
  | { method: "initialize" | "configRequirements/read"; id: number }
  | { method: "initialized" }
  | {
      method: "getAuthStatus";
      id: number;
      params: { includeToken: boolean; refreshToken: boolean };
    };

function readRequest(data: Buffer | ArrayBuffer | Buffer[]): ReadinessRequest {
  assert.ok(Buffer.isBuffer(data), "expected a JSON-RPC text message");
  const parsed: unknown = JSON.parse(data.toString());
  const request = asRecord(parsed);
  assert.ok(request);
  const { method, id } = request;
  if (method === "initialized") {
    assert.equal(id, undefined);
    return { method };
  }
  assert.ok(typeof id === "number" && Number.isSafeInteger(id));
  if (method === "initialize" || method === "configRequirements/read") {
    return { method, id };
  }
  assert.ok(method === "getAuthStatus", "unexpected readiness RPC method");
  const params = asRecord(request.params);
  assert.ok(
    typeof params?.includeToken === "boolean" && typeof params.refreshToken === "boolean",
    "expected auth status request flags",
  );
  return {
    method,
    id,
    params: { includeToken: params.includeToken, refreshToken: params.refreshToken },
  };
}

export function registerOpenShellCodexReadinessCases(token: string, serviceUrl: string): void {
  test("OpenShell PAT readiness requires the serving process's authentication through its exact service", async (t) => {
    const { WebSocket, WebSocketServer } = loadWebSocketPeer();
    const directory = temporaryDirectorySync(t, "openshell-pat-status-");
    const certificate = await selfSigned(directory);
    const peers = new WebSocketServer({ noServer: true });
    const requests: ReadinessRequest[] = [];
    let answer: AuthReply = { authMethod: null, authToken: null, requiresOpenaiAuth: true };
    let hold = false;
    let requirements: RequirementsReply | null | undefined = null;
    let advertisedPort = 9443;
    let transportToken = token;
    let targetPort = 8080;
    const negotiated: TLSSocket["alpnProtocol"][] = [];
    const pending = new EventEmitter<{ "auth-held": [peer: InstanceType<typeof WebSocket>] }>();
    let plainRequests = 0;
    const gateway = createSecureServer(
      { key: certificate.key, cert: certificate.cert, ALPNProtocols: ["h2", "http/1.1"] },
      (_request, response) => {
        plainRequests += 1;
        response.writeHead(404).end();
      },
    );
    gateway.on("secureConnection", (socket) => negotiated.push(socket.alpnProtocol));
    gateway.on("upgrade", (request, socket, head) => {
      assert.equal(request.headers.host, `codex.example.test:${advertisedPort}`);
      assert.equal(request.headers.authorization, `Bearer ${transportToken}`);
      assert.ok(socket instanceof Socket);
      peers.handleUpgrade(request, socket, head, (peer) => {
        peers.emit("connection", peer, request);
        peer.on("message", (data) => {
          const message = readRequest(data);
          requests.push(message);
          if (message.method === "initialize") {
            peer.send(
              JSON.stringify({
                id: message.id,
                result: initialized,
              }),
            );
          } else if (message.method === "configRequirements/read") {
            peer.send(JSON.stringify({ id: message.id, result: { requirements } }));
          } else if (message.method === "getAuthStatus") {
            if (hold) {
              pending.emit("auth-held", peer);
            } else {
              peer.send(JSON.stringify({ id: message.id, result: answer }));
            }
          }
        });
      });
    });
    const port = await listen(gateway);
    t.after(async () => {
      for (const peer of peers.clients) {
        peer.terminate();
      }
      await new Promise<void>((resolve) => peers.close(() => resolve()));
      await close(gateway);
    });
    const client = new GrpcOpenShellGatewayClient({
      endpoint: `https://127.0.0.1:${port}`,
      rootCertificatePath: certificate.certPath,
      requestTimeoutMs: 1_000,
    });
    t.after(() => client.close());
    const untrusted = new GrpcOpenShellGatewayClient({
      endpoint: `https://127.0.0.1:${port}`,
      requestTimeoutMs: 1_000,
    });
    t.after(() => untrusted.close());
    assert.equal(
      await untrusted.serviceCodexReadinessStatus(
        "https://codex.example.test:9443/",
        token,
        true,
        AbortSignal.timeout(5_000),
      ),
      "unavailable",
    );
    assert.equal(requests.length, 0, "an untrusted peer must receive no RPC");
    // Only service discovery is controlled. The actual Driver, TLS routing, bearer,
    // WebSocket codec and native JSON-RPC exchange determine readiness.
    client.getService = async (_workspace, sandbox, name) => ({
      sandbox,
      name,
      targetPort,
      authorizationMode: "SERVICE_AUTHORIZATION_MODE_BEARER_PASSTHROUGH",
      url: `https://codex.example.test:${advertisedPort}/`,
      advertisedUrl: `https://codex.example.test:${advertisedPort}/`,
    });
    const driver = new ManagedOpenShellSandbox(
      {
        gateway: {},
        kubernetes: {
          serviceAccount: { mode: "gatewayConfigured" },
          sandboxDataMount: {
            subPath: "workspace",
            mountPath: "/sandbox/oce/workspace",
            readOnly: false,
          },
        },
        policy: {
          process: { runAsUser: "1000", runAsGroup: "1000" },
          networkPolicies: [
            {
              name: "model-egress",
              endpoints: [{ host: "chatgpt.com", ports: [443] }],
              binaries: [{ path: "/app/bin/model-client" }],
            },
          ],
        },
      },
      {
        id: "sandbox-provider",
        implementation: "openshell",
        backend: {
          id: "openshell",
          drivers: { sandbox: "sandbox-provider" },
          client: new OpenShellGateway(
            { serviceName: "openshell-gateway" },
            { gatewayClient: client },
          ),
        },
      },
    );
    const namespace = {
      id: "ns_00000000-0000-4000-8000-000000000001",
      name: "tenant-auth",
      status: "ready",
      createdAt: "2026-09-23T00:00:00.000Z",
    } satisfies SandboxHarnessStatusContext["namespace"];
    const harnessAuth = {
      method: "credential_source",
      startup: { delivery: "direct", loginMode: "codex_pat" },
      sourceId: "cs_00000000-0000-4000-8000-000000000001",
    } satisfies AgentRevision["harnessAuth"];
    const context: SandboxHarnessStatusContext = {
      namespace,
      revision: {
        ...completeSandboxRevision(
          {
            id: "rev_00000000-0000-4000-8000-000000000003",
            agentId: "agt_00000000-0000-4000-8000-000000000003",
            namespaceId: namespace.id,
            sandboxDriverId: driver.id,
            harness: { id: "codex", mode: "dedicated", version: "0.164.0" },
          },
          harnessAuth,
        ),
        credentialSources: [
          {
            sourceId: harnessAuth.sourceId,
            sourceType: "static",
            tokenServiceInstanceId: "00000000-0000-4000-8000-000000000001",
          },
        ],
      },
      requirements: {
        loginMode: harnessAuth.startup.loginMode,
        image: "fixture-codex:0.164.0",
        command: ["codex", "app-server"],
        retainedDirectories: [],
        workspaceMounts: [],
        environment: [{ name: "APP_SERVER_PORT", value: "8080" }],
        files: [],
        credentialAttachments: [],
        labels: {},
      },
      kubernetes: undefined,
      transportToken: token,
      signal: AbortSignal.timeout(15_000),
    };
    // The released process can initialize while PAT hydration has failed. Neither
    // null auth nor a different/malformed credential status may activate that revision.
    for (const status of [
      answer,
      { ...answer, authMethod: "apiKey" },
      { ...answer, extra: "x".repeat(20_000) },
      { authMethod: "personalAccessToken" },
      { ...answer, authMethod: "personalAccessToken", authToken: "unexpected" },
    ]) {
      answer = status;
      const observed = await driver.harnessStatus(context);
      assert.equal(negotiated.at(-1), "http/1.1", "service upgrades require HTTP/1.1");
      assert.deepEqual(observed, { state: "starting" });
    }
    answer = { authMethod: "personalAccessToken", authToken: null, requiresOpenaiAuth: true };
    assert.deepEqual(await driver.harnessStatus(context), { state: "serving" });
    // Native requirements include complete managed instructions. A legitimate
    // policy larger than the small status budget must still reach PAT readiness.
    requirements = {
      allowedSandboxModes: ["read-only", "workspace-write", "danger-full-access"],
      additionalDeveloperInstructions: "Native managed instruction. ".repeat(1_000),
    };
    assert.deepEqual(await driver.harnessStatus(context), { state: "serving" });
    // The policy allowance must not enlarge the authentication/status budget.
    answer = { ...answer, extra: "x".repeat(20_000) };
    assert.deepEqual(await driver.harnessStatus(context), { state: "starting" });
    delete answer.extra;
    // Size takes priority even if a complete policy also denies the required sandbox mode.
    requirements = {
      allowedSandboxModes: ["read-only"],
      modelProviders: { managed: { name: "x".repeat(1024 * 1024) } },
    };
    const beforeOversized = requests.length;
    await assert.rejects(driver.harnessStatus(context), {
      code: "RUNTIME_CODEX_REQUIREMENTS_TOO_LARGE",
    });
    assert.ok(!requests.slice(beforeOversized).some(({ method }) => method === "getAuthStatus"));
    // Size alone is not enough to classify malformed or incomplete policy evidence.
    requirements = { ...requirements, allowedSandboxModes: [true] };
    assert.deepEqual(await driver.harnessStatus(context), { state: "starting" });
    requirements = { modelProviders: { managed: { name: "x".repeat(2 * 1024 * 1024) } } };
    assert.deepEqual(await driver.harnessStatus(context), { state: "starting" });
    const apiKeyContext: SandboxHarnessStatusContext = {
      ...context,
      revision: {
        ...context.revision,
        harnessAuth: {
          ...harnessAuth,
          startup: { delivery: "direct", loginMode: "api_key" },
        },
      },
    };
    // A valid reply can independently deny each requirement or deny several at once.
    const incompatiblePolicies: [
      SandboxHarnessStatusContext,
      RequirementsReply,
      CodexPermissionDenial[],
    ][] = [
      [
        context,
        {
          allowedSandboxModes: ["read-only", "workspace-write"],
          allowedPermissionProfiles: { ":danger-full-access": true },
        },
        ["sandbox-mode-denied"],
      ],
      [context, { allowedPermissionProfiles: { ":workspace": true } }, ["named-profile-denied"]],
      [context, { allowedApprovalsReviewers: ["auto_review"] }, ["reviewer-denied"]],
      [
        apiKeyContext,
        {
          allowedSandboxModes: [],
          allowedPermissionProfiles: { ":danger-full-access": false },
          allowedApprovalsReviewers: ["guardian_subagent"],
          additionalDeveloperInstructions: "SYNTHETIC_POLICY_TEXT_MUST_STAY_PRIVATE",
        },
        ["sandbox-mode-denied", "named-profile-denied", "reviewer-denied"],
      ],
    ];
    for (const [target, policy, denials] of incompatiblePolicies) {
      requirements = policy;
      await assert.rejects(driver.harnessStatus(target), (error) => {
        assert.ok(error instanceof ActivationFailedError);
        assert.equal(error.code, "RUNTIME_CODEX_PERMISSION_POLICY_INCOMPATIBLE");
        assert.deepEqual(error.permissionDenials, denials);
        assert.doesNotMatch(
          `${error.message}\n${JSON.stringify(error)}`,
          /SYNTHETIC_POLICY_TEXT_MUST_STAY_PRIVATE/,
        );
        return true;
      });
    }
    for (const policy of [
      undefined,
      { allowedSandboxModes: [true] },
      { allowedSandboxModes: ["danger-full-access", "unrecognized"] },
      { allowedApprovalsReviewers: ["user", "unrecognized"] },
      { allowedApprovalsReviewers: ["unrecognized"] },
      {
        allowedSandboxModes: [],
        allowedPermissionProfiles: { ":danger-full-access": "false" },
      },
    ]) {
      requirements = policy;
      assert.deepEqual(await driver.harnessStatus(context), { state: "starting" });
    }
    requirements = { allowedSandboxModes: ["danger-full-access"] };
    const beforeNonPat = requests.length;
    assert.deepEqual(await driver.harnessStatus(apiKeyContext), { state: "serving" });
    assert.ok(!requests.slice(beforeNonPat).some(({ method }) => method === "getAuthStatus"));
    requirements = null;
    // A valid backend service port must not inherit Fetch's browser-only port blocklist.
    // The real TLS endpoint remains on its ephemeral port; advertised Host selects the service.
    advertisedPort = 10080;
    assert.deepEqual(await driver.harnessStatus(context), { state: "serving" });
    assert.equal(plainRequests, 0, "an upgraded Harness must not receive a plain status request");
    assert.equal(requests.filter(({ method }) => method === "getAuthStatus").length, 9);
    assert.ok(
      requests
        .filter((request) => request.method === "getAuthStatus")
        .every(({ params }) => params.includeToken === false && params.refreshToken === false),
    );

    // Compose the real Compute readiness caller with the real Sandbox and TLS
    // service transport. Kubernetes/provisioning remain the existing in-memory
    // fixture; the controlled JSON-RPC peer supplies policy data.
    const {
      sandbox,
      prepare,
      activate,
      setGatewayServing,
      setSetupAvailable,
      observePods,
      pod,
      writes,
    } = providerEndpointFixture();
    sandbox.harnessStatus = driver.harnessStatus.bind(driver);
    await prepare();
    setGatewayServing();
    setSetupAvailable(true);
    observePods([pod("ready")]);
    transportToken = "test-transport";
    targetPort = 18_790;
    requirements = { allowedSandboxModes: ["read-only"] };
    await assert.rejects(prepare(), {
      code: "RUNTIME_CODEX_PERMISSION_POLICY_INCOMPATIBLE",
      permissionDenials: ["sandbox-mode-denied"],
    });
    requirements = null;
    assert.equal((await prepare()).ready, true);
    // A policy change after preparation must block Gateway replacement as well.
    requirements = { allowedSandboxModes: ["read-only"] };
    const beforeActivation = writes.length;
    await assert.rejects(activate(), {
      code: "RUNTIME_CODEX_PERMISSION_POLICY_INCOMPATIBLE",
      permissionDenials: ["sandbox-mode-denied"],
    });
    assert.equal(writes.length, beforeActivation);
    transportToken = token;
    targetPort = 8080;
    requirements = null;

    // A connected but unresponsive process must retain the existing bounded read
    // and caller cancellation semantics, without spending a model request.
    hold = true;
    await assert.rejects(
      driver.harnessStatus(context),
      (error) =>
        error instanceof Error &&
        error.cause instanceof OpenShellServiceTransportError &&
        error.cause.reason === "timeout",
    );
    const cancelled = new AbortController();
    const reason = new Error("cancelled readiness");
    const received: Promise<readonly unknown[]> = once(pending, "auth-held", {
      signal: AbortSignal.timeout(3_000),
    });
    const reading = driver.harnessStatus({ ...context, signal: cancelled.signal });
    const rejected = assert.rejects(reading, (error) => error === reason);
    const [peer] = await Promise.race([
      received,
      rejected.then(() => {
        throw new Error("read settled before the held authentication request");
      }),
    ]);
    assert.ok(peer instanceof WebSocket, "expected the upgraded authentication peer");
    const closed = waitForWebSocketClose(peer, context.signal);
    cancelled.abort(reason);
    await rejected;
    const { code } = await closed;
    assert.equal(code, 1000);
  });

  // A completed read must not retain a detached upgraded socket when the peer never
  // acknowledges Close. Exercise success, deadline and cancellation through real TCP.
  test("OpenShell PAT status closes unresponsive upgraded peers within its cleanup bound", async (t) => {
    const { Receiver, Sender } = loadWebSocketPeer();
    for (const outcome of ["serving", "timeout", "cancelled"]) {
      await t.test(outcome, async (t) => {
        const gateway = createServer();
        const sockets = new Set<Socket>();
        const cancelled = new AbortController();
        const reason = new Error("cancelled after authentication request");
        let closeCode: number | undefined;
        let closeReceivedAt: number | undefined;
        gateway.on("upgrade", (request, socket, head) => {
          assert.ok(socket instanceof Socket);
          sockets.add(socket);
          writeUpgrade(request, socket, "write");
          const receiver = new Receiver({ isServer: true });
          const sender = new Sender(socket);
          const reply = (id: number, result: RpcResult) =>
            sender.send(
              JSON.stringify({ id, result }),
              { binary: false, mask: false, compress: false, fin: true },
              () => {},
            );
          receiver.on("message", (data) => {
            const message = readRequest(data);
            if (message.method === "initialize") {
              reply(message.id, initialized);
            } else if (message.method === "configRequirements/read") {
              reply(message.id, { requirements: null });
            } else if (message.method === "getAuthStatus") {
              if (outcome === "serving") {
                reply(message.id, {
                  authMethod: "personalAccessToken",
                  authToken: null,
                  requiresOpenaiAuth: true,
                });
              } else if (outcome === "cancelled") {
                cancelled.abort(reason);
              }
            }
          });
          receiver.on("conclude", (code) => {
            closeCode = code;
            closeReceivedAt = performance.now();
            // Intentionally neither acknowledge Close nor end TCP.
          });
          if (head.length > 0) {
            receiver.write(head);
          }
          assert.ok(receiver instanceof Writable);
          socket.pipe(receiver);
        });
        const port = await listen(gateway);
        t.after(async () => {
          for (const socket of sockets) {
            socket.destroy();
          }
          await close(gateway);
        });
        const client = new GrpcOpenShellGatewayClient({
          endpoint: `http://127.0.0.1:${port}`,
          requestTimeoutMs: 1_000,
        });
        t.after(() => client.close());
        const deadline = AbortSignal.timeout(4_000);
        let endedAt: number | undefined;
        const ended = upgradedSocket(gateway, deadline).then((socket) =>
          once(socket, "end", { signal: deadline }).then(() => {
            endedAt = performance.now();
          }),
        );
        const reading = client.serviceCodexReadinessStatus(
          serviceUrl,
          token,
          true,
          outcome === "cancelled" ? cancelled.signal : deadline,
        );
        const verified =
          outcome === "serving"
            ? reading.then((status) => {
                assert.equal(status, "serving");
                assert.equal(endedAt, undefined, "read result must precede cleanup");
              })
            : assert.rejects(reading, (error) =>
                outcome === "cancelled"
                  ? error === reason
                  : error instanceof OpenShellServiceTransportError && error.reason === "timeout",
              );
        // A timed-out read has already waited one interval before normal Close begins.
        const [settledAt] = await Promise.all([verified.then(() => performance.now()), ended]);
        assert.equal(closeCode, 1000);
        assert.ok(
          endedAt !== undefined && closeReceivedAt !== undefined,
          "expected both close timestamps",
        );
        assert.ok(endedAt - settledAt >= 950, "normal Close must get its cleanup interval");
        assert.ok(endedAt - closeReceivedAt < 1_500, "detached socket exceeded cleanup deadline");
      });
    }
  });

  test("OpenShell PAT cancellation releases a connection stalled before TLS completes", async (t) => {
    const sockets = new Set<Socket>();
    const cancelled = new AbortController();
    const reason = new Error("cancelled during TLS negotiation");
    const gateway = createTcpServer((socket) => {
      sockets.add(socket);
      // Receive the real ClientHello but never finish negotiation. Cancellation must
      // use the configured bound rather than the connector's longer default timeout.
      socket.once("data", () => cancelled.abort(reason));
      socket.resume();
    });
    const port = await listen(gateway);
    t.after(async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await close(gateway);
    });
    const client = new GrpcOpenShellGatewayClient({
      endpoint: `https://127.0.0.1:${port}`,
      requestTimeoutMs: 1_000,
    });
    t.after(() => client.close());
    const deadline = AbortSignal.timeout(2_000);
    const ended = (async () => {
      const [socket]: readonly unknown[] = await once(gateway, "connection", { signal: deadline });
      assert.ok(socket instanceof Socket, "expected a TCP connection");
      await once(socket, "end", { signal: deadline });
    })();
    const rejected = assert.rejects(
      client.serviceCodexReadinessStatus(serviceUrl, token, true, cancelled.signal),
      (error) => error === reason,
    );
    await Promise.all([rejected, ended]);
  });
}

export interface CodexProcessResult {
  status: number;
  stdout?: string;
  stderr?: string;
}

export function codexProbeResult(failure?: string): CodexProcessResult {
  const terminalEvents =
    failure === undefined
      ? [
          { type: "item.completed", item: { type: "agent_message", text: "READY" } },
          { type: "turn.completed" },
        ]
      : [{ type: "turn.failed", error: { message: failure } }];
  return {
    status: failure === undefined ? 0 : 1,
    stdout: [
      { type: "thread.started", thread_id: "thread" },
      { type: "turn.started" },
      ...terminalEvents,
    ]
      .map((event) => JSON.stringify(event))
      .join("\n"),
  };
}

type CodexHeldExpected = {
  check: "model-probe" | "login";
  code: "MODEL_PROBE_FAILED" | "AUTHENTICATION_FAILED" | "LOGIN_FAILED";
  cause?: { kind: "PROBE_STATUS"; detail: "turn-failed" };
};

type CodexHeldCase = readonly [
  name: string,
  options: { probe?: CodexProcessResult; login?: CodexProcessResult },
  expected: CodexHeldExpected,
];

export function codexHeldCases(
  failedModelProbe: CodexProcessResult,
  rejectedModelProbe: CodexProcessResult,
): readonly CodexHeldCase[] {
  return [
    [
      "failed model probe",
      { probe: failedModelProbe },
      {
        check: "model-probe",
        code: "MODEL_PROBE_FAILED",
        cause: { kind: "PROBE_STATUS", detail: "turn-failed" },
      },
    ],
    [
      "rejected model key",
      { probe: rejectedModelProbe },
      { check: "model-probe", code: "AUTHENTICATION_FAILED" },
    ],
    [
      "failed login",
      { login: { status: 1, stderr: "login failed" } },
      { check: "login", code: "LOGIN_FAILED" },
    ],
  ];
}

export function assertCodexHeldFailure(
  {
    servers,
    diagnostics,
    appServerStarts,
  }: {
    servers: HarnessServer[];
    diagnostics: string[];
    appServerStarts: number;
  },
  expected: CodexHeldExpected,
  token: string,
  verifier: string,
  call: HarnessCall,
): void {
  assert.equal(appServerStarts, 0, "a held failure never starts the app-server");
  assert.ok(diagnostics.includes("Harness model authentication probe failed."));
  const listening = servers.filter((server) => server.listening !== undefined);
  assert.equal(listening.length, 1);
  assert.ok(listening[0]);
  assert.deepEqual(listening[0].listening, { port: 4500, host: "0.0.0.0" });
  const { handler } = listening[0];
  // A listen error is logged by code only and the wrapper keeps holding.
  assert.ok(listening[0].onError);
  listening[0].onError(
    Object.assign(new Error("listen EADDRINUSE 0.0.0.0:4500"), {
      code: "EADDRINUSE",
    }),
  );
  assert.equal(diagnostics.at(-1), "Held runtime failure server failed: EADDRINUSE");

  const answer = call(handler, { authorization: `Bearer ${token}` });
  assert.equal(answer.status, 200);
  assert.equal(answer.headers?.["cache-control"], "no-store");
  const { checkedAt, ...failure } = readRuntimeFailure(answer.body);
  assert.ok(typeof checkedAt === "string");
  assert.ok(!Number.isNaN(Date.parse(checkedAt)));
  assert.deepEqual(failure, { component: "agent", ...expected });
  assert.deepEqual(Object.keys(answer.body), ["runtimeFailure"]);
  // Lower-case scheme is the same credential.
  assert.equal(call(handler, { authorization: `bearer ${token}` }).status, 200);

  for (const authorization of [
    undefined,
    "",
    `Bearer ${token}x`,
    `Bearer ${verifier}`,
    `Basic ${token}`,
    `Bearer  ${token}`,
    `Bearer ${token} extra`,
  ]) {
    const refused = call(handler, { authorization });
    assert.equal(refused.status, 401, String(authorization));
    assert.deepEqual(refused.body, { error: "unauthorized" });
  }
  // The token is checked first: without it every other path and method is the same 401.
  // With it, anything but the status read (such as the Agent Gateway's app-server
  // upgrade on /) is told the Harness is unavailable and the held code, nothing more.
  for (const request of [
    { url: "/" },
    { url: "/openclaw/runtime/diagnostics" },
    { url: "/openclaw/plugin-runtime/status" },
    { method: "POST" },
  ]) {
    const refused = call(handler, request);
    assert.equal(refused.status, 401, JSON.stringify(request));
    assert.deepEqual(refused.body, { error: "unauthorized" });
    const unavailable = call(handler, { ...request, authorization: `Bearer ${token}` });
    assert.equal(unavailable.status, 503, JSON.stringify(request));
    assert.equal(unavailable.headers?.["cache-control"], "no-store");
    assert.deepEqual(unavailable.body, { error: "runtime_failure_held", code: expected.code });
  }
}

export async function assertHeldServiceHost(
  t: TestContext,
  held: HarnessServer | undefined,
  token: string,
  serviceUrl: string,
): Promise<void> {
  assert.ok(held?.real, "expected the real held failure server");
  const real = held.real;
  t.after(() => close(real));
  if (!real.listening) {
    await new Promise<void>((resolve) => real.once("listening", () => resolve()));
  }
  const address = real.address();
  assert.ok(address !== null && typeof address !== "string", "expected a bound TCP server");
  const heldPort = address.port;
  const client = new GrpcOpenShellGatewayClient({ endpoint: `http://127.0.0.1:${heldPort}` });
  const signal = AbortSignal.timeout(5_000);
  const document = await client.getServiceDocument(
    serviceUrl,
    "/openclaw/runtime/status",
    token,
    signal,
  );
  assert.equal(document.status, 200);
  assert.equal(readRuntimeFailure(readHarnessRecord(document.json)).code, "MODEL_PROBE_FAILED");
  assert.deepEqual(
    await client.getServiceDocument(serviceUrl, "/openclaw/runtime/status", "other", signal),
    { status: 401, json: { error: "unauthorized" } },
  );
  // The held wrapper is not a Codex app-server: no WebSocket handshake completes.
  assert.equal(await client.serviceWebSocketHandshake(serviceUrl, token, signal), false);
  // The Agent Gateway's own upgrade gets 503 naming the held code, not a missing route.
  const upgrade = await new Promise<{ status: number | undefined; body: string }>(
    (resolve, reject: (error: Error) => void) => {
      const request = httpRequest({
        host: "127.0.0.1",
        port: heldPort,
        path: "/",
        headers: {
          authorization: `Bearer ${token}`,
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": "AAAAAAAAAAAAAAAAAAAAAA==",
        },
        signal,
      });
      request.on("upgrade", (_response, socket) => {
        socket.destroy();
        reject(new Error("the held wrapper must not upgrade"));
      });
      request.on("response", (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: unknown) => {
          assert.ok(Buffer.isBuffer(chunk), "expected an HTTP response buffer");
          chunks.push(chunk);
        });
        response.on("end", () =>
          resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString("utf8") }),
        );
      });
      request.on("error", reject);
      request.end();
    },
  );
  assert.deepEqual(upgrade, {
    status: 503,
    body: JSON.stringify({ error: "runtime_failure_held", code: "MODEL_PROBE_FAILED" }),
  });
}
