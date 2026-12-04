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
import { InMemoryAuditSink } from "../../packages/audit/src/index.ts";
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
  t.after(() => app.close());
  const session = await signInToControllerApp(app, authFixture);
  assert.equal(protectedReads, 0, "startup and sign-in must not read the protected setting");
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
    before401Send?: () => Promise<void>;
  }) {
    const logs: unknown[] = [];
    let stateCloseCount = 0;
    const shutdownStarted = Promise.withResolvers<void>();
    const selected = new Map<string, number>();
    const attempted: AuditEvent[] = [];
    let holdFirstHandler: Promise<void> | undefined;
    let firstHandlerEntered: (() => void) | undefined;
    let holdSecondPreHandler: Promise<void> | undefined;
    let secondPreHandlerEntered: (() => void) | undefined;
    let holdResultAppend: Promise<void> | undefined;
    let resultAppendStarted: ((event: AuditEvent) => void) | undefined;
    let matchHeldResult: ((event: AuditEvent) => boolean) | undefined;

    const recorded: AuditEvent[] = [];
    const baseSink = new InMemoryAuditSink();
    const requestAuditSink = {
      async append(event: AuditEvent) {
        attempted.push(event);
        if (matchHeldResult?.(event) === true) {
          resultAppendStarted?.(event);
          await holdResultAppend;
          if (options?.fail503Result && event.details?.statusCode === 503) {
            throw new Error("Simulated result audit failure.");
          }
        }
        if (stateCloseCount > 0) {
          throw new Error("State already closed before request result audit finished.");
        }
        await baseSink.append(event);
        recorded.push(event);
      },
    };

    let heldFirst = false;
    const iam = new NativeIAMDriver({
      loadNativeIAMState: async () => {
        if (
          !heldFirst &&
          holdFirstHandler !== undefined &&
          recorded.some((event) => event.action === API_REQUEST_AUDIT_ACTIONS.admitted)
        ) {
          heldFirst = true;
          firstHandlerEntered?.();
          await holdFirstHandler;
        }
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
          secondPreHandlerEntered?.();
          await holdSecondPreHandler;
        }
      }
    });
    // A disconnected socket cannot report the selected response to the client.
    app.addHook("onSend", async (request, reply, payload) => {
      if (request.url.startsWith("/namespaces/")) {
        selected.set(request.id, reply.statusCode);
        if (reply.statusCode === 401) {
          await options?.before401Send?.();
        }
      }
      return payload;
    });
    app.addHook("preClose", async () => {
      shutdownStarted.resolve();
    });
    // Mirror production composition: root onClose closes State after child routes finish draining.
    app.addHook("onClose", async () => {
      stateCloseCount += 1;
    });
    t.after(async () => {
      if (stateCloseCount === 0) {
        await app.close();
      }
    });
    const session = await signInToControllerApp(app, authFixture);
    const endpoint = await app.listen({ host: "127.0.0.1", port: 0 });
    return {
      app,
      endpoint,
      session,
      recorded,
      attempted,
      selected,
      shutdownStarted: shutdownStarted.promise,
      stateCloseCount: () => stateCloseCount,
      healthEvents: () =>
        logs.map(requireLogRecord).filter(({ event }) => event === "audit.delivery_health"),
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
      setSecondPreHandlerGate(gate: Promise<void>, onEnter: () => void) {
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
      assert.equal(scenario.stateCloseCount(), 0);

      // Release req2: handler sees shutdown in progress, throws 503, and starts its result audit.
      releaseSecond.resolve();
      const held503Event = await audit503Started.promise;
      assert.equal(held503Event.details?.statusCode, 503);

      // The handler can queue its 200 behind the blocked 503. State must stay open
      // after handler handoff and until the serial writer records both results.
      releaseFirst.resolve();
      const finished = await waitFor(
        "both results handed to the writer queue",
        () => scenario.drainEvents()[1],
        { timeoutMs: 5_000 },
      );
      assert.equal(finished.outcome, "queued");
      assert.equal(scenario.stateCloseCount(), 0);
      assert.equal(
        scenario.recorded.some((event) => event.id === held503Event.id),
        false,
      );

      release503Audit.resolve();
      await closing;
      assert.equal(scenario.stateCloseCount(), 1);
      const events = scenario.drainEvents();
      assert.equal(events.length, 2);
      assert.equal(events[1]?.event, "http.audit_drain_finished");
      assert.equal(events[1]?.outcome, "queued");
      assert.deepEqual(
        scenario.recorded
          .filter((event) => event.requestId === events[0]?.requestId)
          .map((event) => [event.action, event.outcome, event.details?.statusCode]),
        [
          [API_REQUEST_AUDIT_ACTIONS.admitted, "success", undefined],
          [API_REQUEST_AUDIT_ACTIONS.result, "success", 200],
        ],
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
      assert.equal(scenario.stateCloseCount(), 1);
      assert.equal(scenario.drainEvents().length, 2);

      // The request still selects 503. The closed queue reports its loss before
      // any write to State and cannot complete the handler drain a second time.
      releaseSecond.resolve();
      const loss = await waitFor(
        "late result rejected by the closed queue",
        () =>
          scenario
            .healthEvents()
            .find((entry) => entry.state === "gap" && entry.reasonCode === "AUDIT_QUEUE_FULL"),
        { timeoutMs: 5_000 },
      );
      assert.equal(loss.lostEvents, 1);
      assert.equal(loss.unconfirmedEvents, 0);
      const late = [...scenario.selected].filter(([, status]) => status === 503);
      assert.equal(late.length, 1);
      const requestId = late[0]?.[0];
      assert.ok(requestId);
      assert.equal(
        scenario.attempted.some((event) => event.requestId === requestId),
        false,
      );
      assert.equal(scenario.stateCloseCount(), 1);
      assert.equal(scenario.drainEvents().length, 2);
    },
  );

  await t.test(
    "reports an unconfirmed shutdown-503 after writer retries without losing the admitted request",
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
      // Keep the first handler in the drain while the writer exhausts this result.
      release503Audit.resolve();
      const gap = await waitFor(
        "writer exhausts the same 503 result",
        () =>
          scenario
            .healthEvents()
            .find(
              (entry) => entry.state === "gap" && entry.reasonCode === "AUDIT_WRITER_UNAVAILABLE",
            ),
        { timeoutMs: 5_000 },
      );
      assert.equal(gap.unconfirmedEvents, 1);
      assert.equal(gap.lostEvents, 0);
      assert.equal(scenario.stateCloseCount(), 0);
      assert.equal(held503Event.details?.statusCode, 503);
      assert.deepEqual(
        scenario.attempted
          .filter((event) => event.requestId === held503Event.requestId)
          .map((event) => event.id),
        [held503Event.id, held503Event.id, held503Event.id],
      );
      releaseFirst.resolve();
      await closing;
      assert.equal(scenario.stateCloseCount(), 1);
      const events = scenario.drainEvents();
      assert.equal(events.length, 2);
      assert.equal(events[1]?.event, "http.audit_drain_finished");
      assert.equal(events[1]?.outcome, "queued");
      assert.equal(
        scenario.recorded.some((event) => event.id === held503Event.id),
        false,
      );
      assert.deepEqual(
        scenario.recorded
          .filter(
            (event) =>
              event.requestId === events[0]?.requestId &&
              event.action === API_REQUEST_AUDIT_ACTIONS.result,
          )
          .map((event) => event.details?.statusCode),
        [200],
      );
      const recovered = scenario.recorded.filter(
        (event) => event.action === "audit.collection_gap.observed",
      );
      assert.equal(recovered.length, 1);
      assert.equal(recovered[0]?.details?.unconfirmedEventCount, 1);
      assert.equal(recovered[0]?.details?.reasonCode, "AUDIT_WRITER_UNAVAILABLE");
    },
  );

  await t.test(
    "retries an in-flight 401 result before closing State after the client disconnects",
    async () => {
      const sending401 = Promise.withResolvers<void>();
      const releaseSend = Promise.withResolvers<void>();
      const scenario = await startDrainApp({
        before401Send: () => {
          sending401.resolve();
          return releaseSend.promise;
        },
      });
      const audit401Started = Promise.withResolvers<AuditEvent>();
      const firstWrite = Promise.withResolvers<void>();
      let attempts = 0;
      scenario.setResultAppendGate(
        (event) =>
          event.action === API_REQUEST_AUDIT_ACTIONS.result &&
          event.details?.statusCode === 401 &&
          ++attempts === 1,
        firstWrite.promise,
        (event) => audit401Started.resolve(event),
      );

      // Disconnect before the selected 401 can reach the client, then let onSend
      // hand its result to the writer. The handler has finished by shutdown.
      const disconnected = scenario.expectDisconnect();
      const abort = new AbortController();
      const req = fetch(`${scenario.endpoint}/namespaces/${allowedNamespace}`, {
        signal: abort.signal,
      });
      await sending401.promise;
      const aborted = assert.rejects(req, { name: "AbortError" });
      abort.abort();
      await Promise.all([aborted, disconnected]);
      releaseSend.resolve();
      const held401Event = await audit401Started.promise;

      const closing = scenario.app.close();
      await scenario.shutdownStarted;
      assert.equal(scenario.stateCloseCount(), 0);
      // Reject the held write as shutdown starts. A retry can save this exact
      // result only if State stays open through the writer's backoff.
      firstWrite.reject(new Error("Transient failure before the writer accepts the result."));
      await closing;
      assert.equal(attempts, 2);
      assert.deepEqual(
        scenario.attempted
          .filter((event) => event.requestId === held401Event.requestId)
          .map((event) => event.id),
        [held401Event.id, held401Event.id],
      );
      assert.equal(scenario.stateCloseCount(), 1);
      assert.deepEqual(
        scenario.recorded
          .filter((event) => event.requestId === held401Event.requestId)
          .map((event) => [event.action, event.outcome, event.details?.statusCode]),
        [[API_REQUEST_AUDIT_ACTIONS.result, "denied", 401]],
      );
    },
  );

  await t.test(
    "bounds shutdown with an active 401 and a second result still queued",
    { timeout: 5_000 },
    async () => {
      const scenario = await startDrainApp();
      const active = Promise.withResolvers<AuditEvent>();
      const release = Promise.withResolvers<void>();
      scenario.setResultAppendGate(
        (event) =>
          event.action === API_REQUEST_AUDIT_ACTIONS.result && event.details?.statusCode === 401,
        release.promise,
        (event) => active.resolve(event),
      );
      try {
        const requestIds: string[] = [];
        for (let i = 0; i < 2; i++) {
          const response = await fetch(`${scenario.endpoint}/namespaces/${allowedNamespace}`);
          assert.equal(response.status, 401);
          const requestId = response.headers.get("x-request-id");
          assert.ok(requestId);
          requestIds.push(requestId);
          await response.text();
        }
        const first = await active.promise;
        assert.equal(first.requestId, requestIds[0]);
        assert.notEqual(requestIds[0], requestIds[1]);
        // Leave the writer blocked. close() must return without claiming either write.
        await scenario.app.close();
        assert.equal(scenario.stateCloseCount(), 1);
        const final = scenario.healthEvents().at(-1);
        assert.equal(final?.state, "gap");
        assert.equal(final?.reasonCode, "AUDIT_SHUTDOWN_TIMEOUT");
        assert.equal(final?.queuedEvents, 0);
        assert.equal(final?.unconfirmedEvents, 1);
        assert.equal(final?.lostEvents, 1);
        assert.deepEqual(
          scenario.attempted
            .filter((event) => requestIds.includes(event.requestId ?? ""))
            .map((event) => event.id),
          [first.id],
        );
        assert.equal(
          scenario.recorded.some((event) => requestIds.includes(event.requestId ?? "")),
          false,
        );
      } finally {
        release.resolve();
      }
    },
  );
});
