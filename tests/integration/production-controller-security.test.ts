import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { Check } from "typebox/value";
import { resolveApprovedProductionHarness } from "../../apps/controller/src/composition/production-harness.ts";
import {
  currentComputeAbortSignal,
  withComputeAbortSignal,
} from "../../apps/controller/src/drivers/compute/operation-context.ts";
import { createFastifyApp } from "../../apps/controller/src/index.ts";
import { createOccLogger } from "../../apps/controller/src/logging.ts";
import { AuditWriteFailure, InMemoryAuditSink } from "../../packages/audit/src/index.ts";
import {
  API_REQUEST_AUDIT_ACTIONS,
  type AuditEvent,
  type AuthorizationDecision,
  type IAMDriver,
  NamespaceResponse,
  ObservabilityResponse,
  type Restriction,
} from "../../packages/contracts/src/index.ts";
import { NativeIAMDriver } from "../../packages/iam/src/index.ts";
import { InMemoryPlatformState, OpenClawController } from "../../packages/occ/src/index.ts";
import { assertApiError } from "../helpers/api-error.ts";
import {
  authenticatedHeaders,
  createTestAuthPrincipal,
  signInWithEmailPassword,
  signInToControllerApp,
} from "../helpers/auth-session.ts";
import { injectJson } from "../helpers/inject-json.ts";
import { jsonLineDestination, requireLogRecord } from "../helpers/json-lines.ts";
import { listen } from "../helpers/listen.ts";
import { waitFor } from "../helpers/wait-for.ts";

const installationId = "ins_3033697e-6397-4cc6-9b04-8ec17af78cf1";
const allowedNamespace = "ns_00000000-0000-4000-8000-000000000001";
const deniedNamespace = "ns_00000000-0000-4000-8000-000000000002";

test("the singleton Namespace HTTP route enforces internal admission and exact IAM", async (t) => {
  const authFixture = await createTestAuthPrincipal({
    installationId,
    mode: "production",
    baseURL: "https://console.oce.localhost",
    email: "production-security-admin@example.test",
    password: "production-security-generated-password",
  });
  const principal = authFixture.seed.principal;

  // Give the admitted Principal access to exactly one tenant, not its neighboring Namespace.
  const iam = new NativeIAMDriver({
    loadNativeIAMState: async () => ({
      identities: [principal],
      groups: [],
      memberships: [],
      roles: [
        {
          id: "role-production-namespace-reader",
          namespaceId: allowedNamespace,
          permissions: [{ action: "read", resourceKind: "namespace" }],
        },
      ],
      bindings: [
        {
          id: "binding-production-namespace-reader",
          namespaceId: allowedNamespace,
          subjectKind: "identity",
          subjectId: principal.id,
          roleId: "role-production-namespace-reader",
        },
      ],
      restrictions: [],
    }),
  });
  const auditSink = new InMemoryAuditSink();
  const controller = new OpenClawController(
    {
      id: installationId,
      name: "Production authorization integration",
      createdAt: "2026-08-19T00:00:00.000Z",
    },
    { state: new InMemoryPlatformState({ auditSink }) },
  );
  await controller.initializeSandboxNetworkPolicyCeiling(authFixture.seed.principal.id);
  controller.registerDriver(iam);
  controller.selectDriver("iam", iam.id);
  // Persist both real tenants so authorization is enforced by OCC, not a test-only route filter.
  await controller.transact(async (state) => {
    for (const [id, name] of [
      [allowedNamespace, "Allowed tenant"],
      [deniedNamespace, "Denied tenant"],
    ] as const) {
      await state.namespaces.createNamespace({
        id,
        name,
        status: "ready",
        createdAt: "2026-08-19T00:00:00.000Z",
      });
    }
  });

  // Exercise the actual registered Fastify route and production admission pipeline over HTTP.
  const app = createFastifyApp({
    controller,
    iamDriver: iam,
    resolveHarness: resolveApprovedProductionHarness,
    auditSink,
    development: {
      enabled: false,
      installationId,
    },
    auth: authFixture.auth,
  });
  t.after(async () => app.close());
  const endpoint = await app.listen({ port: 0, host: "127.0.0.1" });

  await assert.rejects(
    signInWithEmailPassword({
      origin: endpoint,
      email: authFixture.email,
      password: "wrong-production-security-password",
    }),
    /HTTP 401/,
  );
  const session = await signInWithEmailPassword({
    origin: endpoint,
    email: authFixture.email,
    password: authFixture.password,
  });

  // Missing sessions and legacy bearer credentials must fail closed.
  for (const headers of [
    {},
    { authorization: "Bearer wrong" },
    { authorization: "Basic no-longer-supported" },
  ] satisfies HeadersInit[]) {
    const response = await fetch(`${endpoint}/namespaces/${allowedNamespace}`, {
      headers,
    });
    assert.equal(response.status, 401);
  }

  // Authentication does not grant the Principal access to a neighboring Namespace.
  const forbidden = await fetch(`${endpoint}/namespaces/${deniedNamespace}`, {
    headers: authenticatedHeaders(session),
  });
  assert.equal(forbidden.status, 403);

  // Even an otherwise valid internal request must not trust forwarded client identity.
  const forwarded = await fetch(`${endpoint}/namespaces/${allowedNamespace}`, {
    headers: authenticatedHeaders(session, { "x-forwarded-for": "127.0.0.1" }),
  });
  assert.equal(forwarded.status, 403);

  // The authorized request reaches the real controller and returns its exact Namespace.
  const allowed: Pick<Response, "status"> & { json(): Promise<unknown> } = await fetch(
    `${endpoint}/namespaces/${allowedNamespace}`,
    {
      headers: authenticatedHeaders(session),
    },
  );
  assert.equal(allowed.status, 200);
  const reply = await allowed.json();
  assert.ok(Check(NamespaceResponse, reply), "expected a Namespace response");
  assert.deepEqual(reply.data, {
    id: allowedNamespace,
    name: "Allowed tenant",
    status: "ready",
    createdAt: "2026-08-19T00:00:00.000Z",
  });
});

type TestAuthorizationReply = Omit<AuthorizationDecision, "reason" | "evidence"> & {
  reason?: string | null | number | Record<string, never>;
  evidence: Omit<AuthorizationDecision["evidence"], "roleIds"> & {
    roleIds: AuthorizationDecision["evidence"]["roleIds"] | null;
  };
};

test("IAM decision reasons must be strings before an installation-admin read", async (t) => {
  const authFixture = await createTestAuthPrincipal({
    installationId,
    mode: "production",
    baseURL: "https://console.oce.localhost",
  });
  let restrictions: Restriction[] = [];
  const native = new NativeIAMDriver({
    loadNativeIAMState: async () => ({
      identities: [authFixture.seed.principal],
      groups: [],
      memberships: [],
      roles: authFixture.seed.roles,
      bindings: authFixture.seed.bindings,
      restrictions,
    }),
  });
  let transform: (decision: AuthorizationDecision) => TestAuthorizationReply = (decision) =>
    decision;
  const iam: IAMDriver = {
    id: native.id,
    capability: native.capability,
    implementation: native.implementation,
    lookupIdentity: (input) => native.lookupIdentity(input),
    async authorize(request) {
      // Inject malformed replies only where the controller receives the selected Driver's decision.
      return transform(await native.authorize(request)) as AuthorizationDecision;
    },
  };
  const controller = new OpenClawController({
    id: installationId,
    name: "Decision validation",
    createdAt: "2026-08-19T00:00:00.000Z",
  });
  await controller.initializeSandboxNetworkPolicyCeiling(authFixture.seed.principal.id);
  controller.registerDriver(iam);
  controller.selectDriver("iam", iam.id);
  let protectedReads = 0;
  const app = createFastifyApp({
    controller,
    iamDriver: iam,
    resolveHarness: resolveApprovedProductionHarness,
    auditSink: new InMemoryAuditSink(),
    development: { enabled: false, installationId },
    auth: authFixture.auth,
    get observabilityUrl() {
      protectedReads += 1;
      return "https://metrics.example.test";
    },
  });
  assert.equal(protectedReads, 0, "startup must not read the protected observability setting");
  t.after(() => app.close());
  const session = await signInToControllerApp(app, authFixture);
  const read = () =>
    injectJson(app, "GET", "/observability", { session, remoteAddress: "127.0.0.1" });

  async function assertRefusedRead(
    status: 403 | 503,
    code: "DEPENDENCY_UNAVAILABLE" | "FORBIDDEN",
  ) {
    const before = protectedReads;
    assertApiError(await read(), status, code);
    assert.equal(protectedReads, before, "a refused request must not read the protected setting");
  }

  for (const [name, reason] of [
    ["omitted", undefined],
    ["null", null],
    ["number", 42],
    ["object", {}],
  ] satisfies [string, TestAuthorizationReply["reason"]][]) {
    await t.test(name, async () => {
      transform = (decision) => {
        const { reason: _originalReason, ...rest } = decision;
        return reason === undefined ? rest : { ...rest, reason };
      };
      await assertRefusedRead(503, "DEPENDENCY_UNAVAILABLE");
    });
  }
  for (const reason of ["Allowed by the selected IAM Driver.", ""]) {
    await t.test(reason === "" ? "empty string remains valid" : "valid string", async () => {
      transform = (decision) => ({ ...decision, reason });
      const before = protectedReads;
      const response = await read();
      assert.equal(response.statusCode, 200);
      const reply = response.json<unknown>();
      assert.ok(Check(ObservabilityResponse, reply), "expected an observability response");
      assert.deepEqual(reply.data, { url: "https://metrics.example.test" });
      assert.equal(protectedReads, before + 1);
    });
  }
  await t.test("wrong Driver and malformed evidence remain unavailable", async () => {
    for (const invalid of [
      (decision) => ({ ...decision, driverId: "another-driver" }),
      (decision) => ({ ...decision, evidence: { ...decision.evidence, roleIds: null } }),
    ] satisfies (typeof transform)[]) {
      transform = invalid;
      await assertRefusedRead(503, "DEPENDENCY_UNAVAILABLE");
    }
  });
  await t.test("a genuine Restriction remains forbidden", async () => {
    transform = (decision) => decision;
    restrictions = [
      { id: "deny-admin-read", action: "administer", resourceKind: "installation", effect: "deny" },
    ];
    await assertRefusedRead(403, "FORBIDDEN");
  });
});

test("compute operation cancellation disconnects an actual in-flight HTTP request", async (t) => {
  // Hold a real server request open so cancelling its operation is observable as a disconnect.
  const { promise: requestReceived, resolve: received } = Promise.withResolvers<void>();
  const { promise: requestDisconnected, resolve: disconnected } = Promise.withResolvers<void>();
  const server = createServer((request) => {
    request.once("close", disconnected);
    received();
  });
  const endpoint = `http://127.0.0.1:${await listen(t, server)}`;
  const cancellation = new AbortController();

  // Require the operation context to carry the same signal down to the HTTP request.
  const operation = withComputeAbortSignal(cancellation.signal, async () => {
    const signal = currentComputeAbortSignal();
    assert.equal(signal, cancellation.signal);
    return fetch(`${endpoint}/pending`, { signal });
  });
  await Promise.race([requestReceived, operation]);
  cancellation.abort(new Error("The compute operation was cancelled."));

  await assert.rejects(operation, /operation was cancelled/i);
  await requestDisconnected;
});

test("graceful shutdown keeps State open for shutdown-503 and in-flight early-rejection result audits", async (t) => {
  const authFixture = await createTestAuthPrincipal({
    installationId,
    mode: "production",
    baseURL: "https://console.oce.localhost",
    email: "shutdown-drain-admin@example.test",
    password: "shutdown-drain-generated-password",
  });
  const principal = authFixture.seed.principal;

  async function startDrainApp(options?: {
    fail503Result?: boolean;
    reject401Result?: boolean;
    reject503Result?: boolean;
  }) {
    let reject401 = options?.reject401Result === true;
    const logs: unknown[] = [];
    let stateClosed = false;
    let holdFirstHandler: Promise<void> | undefined;
    let firstHandlerEntered: (() => void) | undefined;
    let holdSecondPreHandler: Promise<void> | undefined;
    let secondPreHandlerEntered: ((requestId: string) => void) | undefined;
    let holdResultAppend: Promise<void> | undefined;
    let resultAppendStarted: ((event: AuditEvent) => void) | undefined;
    let matchHeldResult: ((event: AuditEvent) => boolean) | undefined;

    const recorded: AuditEvent[] = [];
    const baseSink = new InMemoryAuditSink();
    const requestAuditSink = {
      async append(event: AuditEvent) {
        if (matchHeldResult?.(event) === true) {
          resultAppendStarted?.(event);
          await holdResultAppend;
          if (options?.reject503Result && event.details?.statusCode === 503) {
            throw new AuditWriteFailure("AUDIT_TEST_REJECTED", "rejected");
          }
          if (options?.fail503Result && event.details?.statusCode === 503) {
            throw new Error("Simulated result audit failure.");
          }
        }
        if (
          reject401 &&
          event.action === API_REQUEST_AUDIT_ACTIONS.result &&
          event.details?.statusCode === 401
        ) {
          throw new AuditWriteFailure("AUDIT_TEST_REJECTED", "rejected");
        }
        if (stateClosed) {
          throw new Error("State already closed before request result audit finished.");
        }
        await baseSink.append(event);
        recorded.push(event);
      },
    };

    let heldFirst = false;
    class DrainIAM extends NativeIAMDriver {
      override async authorize(request: Parameters<IAMDriver["authorize"]>[0]) {
        if (!heldFirst && holdFirstHandler !== undefined && request.resource.kind === "namespace") {
          heldFirst = true;
          firstHandlerEntered?.();
          await holdFirstHandler;
        }
        return super.authorize(request);
      }
    }
    const iam = new DrainIAM({
      loadNativeIAMState: async () => {
        return {
          identities: [principal],
          groups: [],
          memberships: [],
          roles: [
            {
              id: "role-shutdown-drain",
              namespaceId: allowedNamespace,
              permissions: [{ action: "read", resourceKind: "namespace" }],
            },
          ],
          bindings: [
            {
              id: "binding-shutdown-drain",
              namespaceId: allowedNamespace,
              subjectKind: "identity",
              subjectId: principal.id,
              roleId: "role-shutdown-drain",
            },
          ],
          restrictions: [],
        };
      },
    });
    const controller = new OpenClawController(
      {
        id: installationId,
        name: "Shutdown drain test",
        createdAt: "2026-08-19T00:00:00.000Z",
      },
      { state: new InMemoryPlatformState({ auditSink: baseSink }) },
    );
    controller.registerDriver(iam);
    controller.selectDriver("iam", iam.id);
    await controller.transact(async (unit) => {
      await unit.namespaces.createNamespace({
        id: allowedNamespace,
        name: "Shutdown drain tenant",
        status: "ready",
        createdAt: "2026-08-19T00:00:00.000Z",
      });
    });

    const app = createFastifyApp({
      controller,
      iamDriver: iam,
      resolveHarness: resolveApprovedProductionHarness,
      auditSink: baseSink,
      durableRequestAuditSink: requestAuditSink,
      development: { enabled: false, installationId },
      auth: authFixture.auth,
      logger: createOccLogger({
        component: "occ-api",
        level: "info",
        destination: jsonLineDestination(logs),
      }),
    });
    let preHandlerCount = 0;
    const responseClosedWaiters: Array<() => void> = [];
    app.addHook("onRequest", async (request, reply) => {
      if (request.url.startsWith("/namespaces/")) {
        const notifyClosed = responseClosedWaiters.shift();
        if (notifyClosed !== undefined) {
          reply.raw.once("close", notifyClosed);
        }
      }
    });
    app.addHook("preHandler", async (request) => {
      if (request.url.startsWith("/namespaces/")) {
        preHandlerCount += 1;
        if (preHandlerCount === 2 && holdSecondPreHandler !== undefined) {
          secondPreHandlerEntered?.(request.id);
          await holdSecondPreHandler;
        }
      }
    });
    // Mirror production composition: root onClose closes State after child routes finish draining.
    app.addHook("onClose", async () => {
      stateClosed = true;
    });
    t.after(async () => {
      if (!stateClosed) {
        await app.close();
      }
    });
    const session = await signInToControllerApp(app, authFixture);
    const endpoint = await app.listen({ host: "127.0.0.1", port: 0 });
    return {
      app,
      endpoint,
      session,
      logs,
      recorded,
      isStateClosed: () => stateClosed,
      stopRejecting401: () => {
        reject401 = false;
      },
      expectDisconnect() {
        const closed = Promise.withResolvers<void>();
        responseClosedWaiters.push(() => closed.resolve());
        return closed.promise;
      },
      drainEvents: () =>
        logs
          .map(requireLogRecord)
          .filter(
            ({ event }) =>
              event === "http.audit_drain_started" || event === "http.audit_drain_finished",
          ),
      setFirstHandlerGate(gate: Promise<void>, onEnter: () => void) {
        holdFirstHandler = gate;
        firstHandlerEntered = onEnter;
      },
      setSecondPreHandlerGate(gate: Promise<void>, onEnter: (requestId: string) => void) {
        holdSecondPreHandler = gate;
        secondPreHandlerEntered = onEnter;
      },
      setResultAppendGate(
        matcher: (event: AuditEvent) => boolean,
        gate: Promise<void>,
        onStart: (event: AuditEvent) => void,
      ) {
        matchHeldResult = matcher;
        holdResultAppend = gate;
        resultAppendStarted = onStart;
      },
    };
  }

  await t.test(
    "holds State open until a shutdown-503 result audit settles after the initial request finishes",
    async () => {
      const scenario = await startDrainApp();
      const firstEntered = Promise.withResolvers<void>();
      const releaseFirst = Promise.withResolvers<void>();
      const secondEntered = Promise.withResolvers<void>();
      const releaseSecond = Promise.withResolvers<void>();
      const audit503Started = Promise.withResolvers<AuditEvent>();
      const release503Audit = Promise.withResolvers<void>();
      scenario.setFirstHandlerGate(releaseFirst.promise, () => firstEntered.resolve());
      scenario.setSecondPreHandlerGate(releaseSecond.promise, () => secondEntered.resolve());
      scenario.setResultAppendGate(
        (event) =>
          event.action === API_REQUEST_AUDIT_ACTIONS.result && event.details?.statusCode === 503,
        release503Audit.promise,
        (event) => audit503Started.resolve(event),
      );

      // Request 1 enters the handler (admitted) and disconnects while waiting on IAM.
      const disconnected1 = scenario.expectDisconnect();
      const abort1 = new AbortController();
      const req1 = fetch(`${scenario.endpoint}/namespaces/${allowedNamespace}`, {
        headers: authenticatedHeaders(scenario.session),
        signal: abort1.signal,
      }).catch(() => {});
      await firstEntered.promise;
      abort1.abort();
      await Promise.all([req1, disconnected1]);

      // Request 2 disconnects while held in preHandler, before reaching handler admission.
      const disconnected2 = scenario.expectDisconnect();
      const abort2 = new AbortController();
      const req2 = fetch(`${scenario.endpoint}/namespaces/${allowedNamespace}`, {
        headers: authenticatedHeaders(scenario.session),
        signal: abort2.signal,
      }).catch(() => {});
      await secondEntered.promise;
      abort2.abort();
      await Promise.all([req2, disconnected2]);

      // Both sockets are closed, so app.close() immediately enters routes.onClose and waits on req1.
      const closing = scenario.app.close();
      await waitFor("audit drain start", () => scenario.drainEvents()[0], { timeoutMs: 5_000 });
      assert.equal(scenario.isStateClosed(), false);

      // Release req2: handler sees shutdown in progress, throws 503, and starts its result audit.
      releaseSecond.resolve();
      const held503Event = await audit503Started.promise;
      assert.equal(held503Event.details?.statusCode, 503);

      // Now finish req1 completely while req2's 503 result audit is still in flight.
      releaseFirst.resolve();

      // State must remain open and audit_drain_finished must wait for the in-flight 503 audit.
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(
        scenario.isStateClosed(),
        false,
        "State closed while a shutdown-503 result audit was still in flight",
      );
      assert.equal(
        scenario.drainEvents().length,
        1,
        "http.audit_drain_finished emitted before the shutdown-503 result audit settled",
      );

      release503Audit.resolve();
      await closing;
      assert.equal(scenario.isStateClosed(), true);
      const events = scenario.drainEvents();
      assert.equal(events.length, 2);
      assert.equal(events[1]?.event, "http.audit_drain_finished");
      assert.equal(events[1]?.outcome, "queued");
      assert.ok(
        scenario.recorded.some(
          (event) =>
            event.action === API_REQUEST_AUDIT_ACTIONS.result && event.details?.statusCode === 200,
        ),
      );
      const req2Id = held503Event.requestId;
      assert.deepEqual(
        scenario.recorded
          .filter((event) => event.requestId === req2Id)
          .map((event) => [event.action, event.outcome, event.details?.statusCode]),
        [[API_REQUEST_AUDIT_ACTIONS.result, "failure", 503]],
      );
    },
  );

  await t.test(
    "does not double-complete drain if a disconnected preHandler request reaches handler after close",
    async () => {
      const scenario = await startDrainApp();
      const firstEntered = Promise.withResolvers<void>();
      const releaseFirst = Promise.withResolvers<void>();
      const secondEntered = Promise.withResolvers<void>();
      const releaseSecond = Promise.withResolvers<void>();
      scenario.setFirstHandlerGate(releaseFirst.promise, () => firstEntered.resolve());
      scenario.setSecondPreHandlerGate(releaseSecond.promise, () => secondEntered.resolve());

      const disconnected1 = scenario.expectDisconnect();
      const abort1 = new AbortController();
      const req1 = fetch(`${scenario.endpoint}/namespaces/${allowedNamespace}`, {
        headers: authenticatedHeaders(scenario.session),
        signal: abort1.signal,
      }).catch(() => {});
      await firstEntered.promise;
      abort1.abort();
      await Promise.all([req1, disconnected1]);

      const disconnected2 = scenario.expectDisconnect();
      const abort2 = new AbortController();
      const req2 = fetch(`${scenario.endpoint}/namespaces/${allowedNamespace}`, {
        headers: authenticatedHeaders(scenario.session),
        signal: abort2.signal,
      }).catch(() => {});
      await secondEntered.promise;
      abort2.abort();
      await Promise.all([req2, disconnected2]);

      // Drain finishes req1 and closes State while req2 is still paused in preHandler.
      const closing = scenario.app.close();
      await waitFor("audit drain start", () => scenario.drainEvents()[0], { timeoutMs: 5_000 });
      releaseFirst.resolve();
      await closing;
      assert.equal(scenario.isStateClosed(), true);
      assert.equal(scenario.drainEvents().length, 2);

      // Releasing req2 now rejects with 503 and fails its late audit append against closed State
      // without invoking onClose done() again or emitting a duplicate audit_drain_finished event.
      releaseSecond.resolve();
      await waitFor(
        "late 503 audit delivery loss",
        () =>
          scenario.logs
            .map(requireLogRecord)
            .find(
              (entry) =>
                entry.event === "audit.delivery_health" &&
                entry.reasonCode === "AUDIT_DELIVERY_CLOSED" &&
                Number(entry.lostEvents) > 0,
            ),
        { timeoutMs: 5_000 },
      );
      assert.equal(scenario.drainEvents().length, 2);
    },
  );

  await t.test(
    "reports reconcile when a shutdown-503 result audit fails during active drain",
    async () => {
      const scenario = await startDrainApp({ fail503Result: true });
      const firstEntered = Promise.withResolvers<void>();
      const releaseFirst = Promise.withResolvers<void>();
      const secondEntered = Promise.withResolvers<void>();
      const releaseSecond = Promise.withResolvers<void>();
      const audit503Started = Promise.withResolvers<AuditEvent>();
      const release503Audit = Promise.withResolvers<void>();
      scenario.setFirstHandlerGate(releaseFirst.promise, () => firstEntered.resolve());
      scenario.setSecondPreHandlerGate(releaseSecond.promise, () => secondEntered.resolve());
      scenario.setResultAppendGate(
        (event) =>
          event.action === API_REQUEST_AUDIT_ACTIONS.result && event.details?.statusCode === 503,
        release503Audit.promise,
        (event) => audit503Started.resolve(event),
      );

      const disconnected1 = scenario.expectDisconnect();
      const abort1 = new AbortController();
      const req1 = fetch(`${scenario.endpoint}/namespaces/${allowedNamespace}`, {
        headers: authenticatedHeaders(scenario.session),
        signal: abort1.signal,
      }).catch(() => {});
      await firstEntered.promise;
      abort1.abort();
      await Promise.all([req1, disconnected1]);

      const disconnected2 = scenario.expectDisconnect();
      const abort2 = new AbortController();
      const req2 = fetch(`${scenario.endpoint}/namespaces/${allowedNamespace}`, {
        headers: authenticatedHeaders(scenario.session),
        signal: abort2.signal,
      }).catch(() => {});
      await secondEntered.promise;
      abort2.abort();
      await Promise.all([req2, disconnected2]);

      const closing = scenario.app.close();
      await waitFor("audit drain start", () => scenario.drainEvents()[0], { timeoutMs: 5_000 });

      releaseSecond.resolve();
      const held503Event = await audit503Started.promise;
      releaseFirst.resolve();

      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(scenario.isStateClosed(), false);
      release503Audit.resolve();
      await closing;
      assert.equal(scenario.isStateClosed(), true);
      const events = scenario.drainEvents();
      assert.equal(events.length, 2);
      assert.equal(events[1]?.event, "http.audit_drain_finished");
      assert.equal(events[1]?.outcome, "reconcile");
      assert.equal(events[1]?.code, "AUDIT_RESULT_UNCONFIRMED");
      assert.equal(events[1]?.requestId, held503Event.requestId);
    },
  );

  await t.test(
    "forgets a terminally dropped result before tracking the next shutdown request",
    async () => {
      const scenario = await startDrainApp({ reject401Result: true });
      const response = await fetch(`${scenario.endpoint}/namespaces/${allowedNamespace}`);
      assert.equal(response.status, 401);
      await waitFor(
        "confirmed result drop",
        () =>
          scenario.logs
            .map(requireLogRecord)
            .find(
              (entry) => entry.event === "audit.delivery_health" && Number(entry.lostEvents) > 0,
            ),
        { timeoutMs: 5000 },
      );
      scenario.stopRejecting401();
      const started = Promise.withResolvers<AuditEvent>();
      const release = Promise.withResolvers<void>();
      scenario.setResultAppendGate(
        (event) =>
          event.action === API_REQUEST_AUDIT_ACTIONS.result && event.details?.statusCode === 401,
        release.promise,
        (event) => started.resolve(event),
      );
      const next = await fetch(`${scenario.endpoint}/namespaces/${allowedNamespace}`);
      assert.equal(next.status, 401);
      const current = await started.promise;
      const closing = scenario.app.close();
      await waitFor("current drain start", () => scenario.drainEvents()[0], { timeoutMs: 5000 });
      assert.equal(scenario.drainEvents()[0]?.requestId, current.requestId);
      release.resolve();
      await closing;
      assert.equal(scenario.drainEvents().at(-1)?.outcome, "queued");
    },
  );

  await t.test(
    "reports a request-result overflow even when shutdown tracking is full",
    async () => {
      const scenario = await startDrainApp();
      const held = Promise.withResolvers<void>();
      const releaseHeld = Promise.withResolvers<void>();
      scenario.setResultAppendGate(
        (event) =>
          event.action === API_REQUEST_AUDIT_ACTIONS.result && event.details?.statusCode === 401,
        releaseHeld.promise,
        () => held.resolve(),
      );
      assert.equal(
        (await scenario.app.inject({ method: "GET", url: `/namespaces/${allowedNamespace}` }))
          .statusCode,
        401,
      );
      await held.promise;
      const fill = await Promise.all(
        Array.from({ length: 1023 }, () =>
          scenario.app.inject({ method: "GET", url: `/namespaces/${allowedNamespace}` }),
        ),
      );
      assert.ok(fill.every((r) => r.statusCode === 401));
      const entered = Promise.withResolvers<void>();
      const releaseFirst = Promise.withResolvers<void>();
      const preEntered = Promise.withResolvers<string>();
      const releasePre = Promise.withResolvers<void>();
      scenario.setFirstHandlerGate(releaseFirst.promise, () => entered.resolve());
      scenario.setSecondPreHandlerGate(releasePre.promise, (id) => preEntered.resolve(id));
      for (const gate of [entered, preEntered]) {
        const disconnect = scenario.expectDisconnect();
        const abort = new AbortController();
        const req = fetch(`${scenario.endpoint}/namespaces/${allowedNamespace}`, {
          headers: authenticatedHeaders(scenario.session),
          signal: abort.signal,
        }).catch(() => {});
        await gate.promise;
        abort.abort();
        await Promise.all([req, disconnect]);
      }
      const closing = scenario.app.close();
      await waitFor("request drain start", () => scenario.drainEvents()[0], { timeoutMs: 5000 });
      releasePre.resolve();
      await new Promise((resolve) => setTimeout(resolve, 50));
      releaseHeld.resolve();
      await waitFor(
        "earlier result deliveries",
        () =>
          scenario.recorded.filter(
            (e) => e.action === API_REQUEST_AUDIT_ACTIONS.result && e.details?.statusCode === 401,
          ).length === 1024
            ? true
            : undefined,
        { timeoutMs: 10000 },
      );
      releaseFirst.resolve();
      await closing;
      const finished = scenario.drainEvents().at(-1);
      assert.equal(finished?.code, "AUDIT_RESULT_LOST");
      assert.equal(finished?.outcome, "reconcile");
      assert.equal(finished?.requestId, await preEntered.promise);
    },
  );

  await t.test(
    "retains a terminal result drop while the request producer is still draining",
    async () => {
      const scenario = await startDrainApp({ reject503Result: true });
      const entered = Promise.withResolvers<void>();
      const releaseFirst = Promise.withResolvers<void>();
      const preEntered = Promise.withResolvers<void>();
      const releasePre = Promise.withResolvers<void>();
      const auditStarted = Promise.withResolvers<AuditEvent>();
      const releaseAudit = Promise.withResolvers<void>();
      scenario.setFirstHandlerGate(releaseFirst.promise, () => entered.resolve());
      scenario.setSecondPreHandlerGate(releasePre.promise, () => preEntered.resolve());
      scenario.setResultAppendGate(
        (event) =>
          event.action === API_REQUEST_AUDIT_ACTIONS.result && event.details?.statusCode === 503,
        releaseAudit.promise,
        (event) => auditStarted.resolve(event),
      );
      for (const start of [entered, preEntered]) {
        const disconnected = scenario.expectDisconnect();
        const abort = new AbortController();
        const request = fetch(`${scenario.endpoint}/namespaces/${allowedNamespace}`, {
          headers: authenticatedHeaders(scenario.session),
          signal: abort.signal,
        }).catch(() => {});
        await start.promise;
        abort.abort();
        await Promise.all([request, disconnected]);
      }
      const closing = scenario.app.close();
      await waitFor("producer drain start", () => scenario.drainEvents()[0], { timeoutMs: 5000 });
      releasePre.resolve();
      const dropped = await auditStarted.promise;
      releaseAudit.resolve();
      await waitFor(
        "terminal drop before producer completion",
        () =>
          scenario.logs
            .map(requireLogRecord)
            .find((x) => x.event === "audit.delivery_health" && Number(x.lostEvents) > 0),
        { timeoutMs: 5000 },
      );
      assert.equal(scenario.isStateClosed(), false);
      releaseFirst.resolve();
      await closing;
      const finished = scenario.drainEvents().at(-1);
      assert.equal(finished?.requestId, dropped.requestId);
      assert.equal(finished?.code, "AUDIT_RESULT_LOST");
    },
  );

  await t.test(
    "reports a confirmed result drop separately from an unconfirmed active write",
    async () => {
      const scenario = await startDrainApp({ reject401Result: true });
      const started = Promise.withResolvers<AuditEvent>();
      const release = Promise.withResolvers<void>();
      scenario.setResultAppendGate(
        (event) =>
          event.action === API_REQUEST_AUDIT_ACTIONS.result && event.details?.statusCode === 401,
        release.promise,
        (event) => started.resolve(event),
      );
      const response = await fetch(`${scenario.endpoint}/namespaces/${allowedNamespace}`);
      assert.equal(response.status, 401);
      const current = await started.promise;
      const closing = scenario.app.close();
      await waitFor("drain start", () => scenario.drainEvents()[0], { timeoutMs: 5000 });
      release.resolve();
      await closing;
      const finished = scenario.drainEvents().at(-1);
      assert.equal(finished?.requestId, current.requestId);
      assert.equal(finished?.code, "AUDIT_RESULT_LOST");
      const health = scenario.logs
        .map(requireLogRecord)
        .find((x) => x.event === "audit.delivery_health" && Number(x.lostEvents) > 0);
      assert.equal(health?.unconfirmedEvents, 0);
    },
  );

  await t.test("bounds shutdown when a result writer cannot settle", async () => {
    const scenario = await startDrainApp();
    const started = Promise.withResolvers<AuditEvent>();
    const release = Promise.withResolvers<void>();
    scenario.setResultAppendGate(
      (event) =>
        event.action === API_REQUEST_AUDIT_ACTIONS.result && event.details?.statusCode === 401,
      release.promise,
      (event) => started.resolve(event),
    );
    const response = await fetch(`${scenario.endpoint}/namespaces/${allowedNamespace}`);
    assert.equal(response.status, 401, "a blocked audit writer must not delay the response");
    const event = await started.promise;
    const before = performance.now();
    await scenario.app.close();
    assert.ok(performance.now() - before < 2_000, "audit shutdown exceeded its deadline");
    assert.equal(scenario.isStateClosed(), true);
    const health = scenario.logs
      .map(requireLogRecord)
      .find(
        (entry) =>
          entry.event === "audit.delivery_health" && entry.reasonCode === "AUDIT_SHUTDOWN_TIMEOUT",
      );
    assert.equal(health?.unconfirmedEvents, 1);
    assert.equal(health?.lostEvents, 0);
    const finished = scenario.drainEvents().at(-1);
    assert.equal(finished?.outcome, "reconcile");
    assert.equal(finished?.requestId, event.requestId);
    release.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      scenario.recorded.some((item) => item.id === event.id),
      false,
    );
  });

  await t.test(
    "holds State open for an early-rejected 401 result audit already in flight at shutdown",
    async () => {
      const scenario = await startDrainApp();
      const audit401Started = Promise.withResolvers<AuditEvent>();
      const release401Audit = Promise.withResolvers<void>();
      scenario.setResultAppendGate(
        (event) =>
          event.action === API_REQUEST_AUDIT_ACTIONS.result && event.details?.statusCode === 401,
        release401Audit.promise,
        (event) => audit401Started.resolve(event),
      );

      // Unauthenticated request fails in onRequest (401) and disconnects while its result audit writes.
      const disconnected = scenario.expectDisconnect();
      const abort = new AbortController();
      const req = fetch(`${scenario.endpoint}/namespaces/${allowedNamespace}`, {
        signal: abort.signal,
      }).catch(() => {});
      const held401Event = await audit401Started.promise;
      abort.abort();
      await Promise.all([req, disconnected]);

      const closing = scenario.app.close();
      await waitFor("audit drain start", () => scenario.drainEvents()[0], { timeoutMs: 5_000 });
      assert.equal(scenario.isStateClosed(), false);

      release401Audit.resolve();
      await closing;
      assert.equal(scenario.isStateClosed(), true);
      const events = scenario.drainEvents();
      assert.equal(events.length, 2);
      assert.equal(events[1]?.event, "http.audit_drain_finished");
      assert.equal(events[1]?.outcome, "queued");
      assert.deepEqual(
        scenario.recorded
          .filter((event) => event.requestId === held401Event.requestId)
          .map((event) => [event.action, event.outcome, event.details?.statusCode]),
        [[API_REQUEST_AUDIT_ACTIONS.result, "denied", 401]],
      );
    },
  );
});
