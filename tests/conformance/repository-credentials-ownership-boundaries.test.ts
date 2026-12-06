import assert from "node:assert/strict";
import test from "node:test";
import type {
  Clock,
  RequestHead,
} from "../../apps/controller/src/drivers/repo/access/backend-contracts.ts";
import type {
  CredentialServiceOwner,
  ExchangeSender,
} from "../../apps/controller/src/drivers/repo/access/internal-contracts.ts";
import type { RepositoryCredentialSessionResult } from "../../apps/controller/src/drivers/repo/access/service-contracts.ts";
import { validateServiceConfig } from "../../apps/controller/src/drivers/repo/access/configuration.ts";
import { createControlledClock } from "../fixtures/repository-credentials/clock.ts";
import { createAlternateDriverFactory } from "../fixtures/repository-credentials/alternate.ts";
import { requestHead } from "../fixtures/repository-credentials/request-head.ts";
import { createPreparedGitFixtureFactory } from "../fixtures/repository-credentials/service-resources.ts";
import {
  createServiceConfiguration,
  eventually,
} from "../fixtures/repository-credentials/service-fixture.ts";

const { createCredentialService } = await import("../fixtures/repository-credentials/service.ts");
const completed = { kind: "completed", status: 200 } as const;
const unavailable = { kind: "not-dispatched", code: "exchange-unavailable" };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function fixtureHead(clock: Clock, rawTarget: string): RequestHead {
  const result = requestHead("GET", rawTarget, {}, { receivedMonoMs: clock.monotonicNow() });
  assert.equal(result.contentEncoding, "identity");
  assert.equal(result.framing.kind, "none");
  return result;
}
function requireStatus(service: CredentialServiceOwner, sessionId: string) {
  const result = service.status(sessionId);
  assert.ok(result);
  return result;
}

function reserve(
  service: CredentialServiceOwner,
  opened: RepositoryCredentialSessionResult,
  clock: Clock,
  rawTarget = "/team/nested/project",
) {
  const ref = service.reserve(
    opened.bearer,
    fixtureHead(clock, rawTarget),
    new AbortController().signal,
  );
  assert.ok(!("kind" in ref));
  return ref;
}

test("independent brokers for the same repository reject each other's bearer and exchange", async (t) => {
  const clock = createControlledClock();
  const config = await createServiceConfiguration(t);
  const { factory, sessionInput } = await createPreparedGitFixtureFactory({ config, clock });
  const start = () => {
    const service = createCredentialService({ config, clock, factory });
    t.after(async () => {
      await service.shutdown(1000);
    });
    return { service, opened: service.open(sessionInput(3600)) };
  };
  const first = start();
  const second = start();
  const path = "/fixture/repository.git/info/refs?service=git-upload-pack";
  assert.deepEqual(first.opened.session.binding, second.opened.session.binding);
  assert.deepEqual(
    second.service.reserve(
      first.opened.bearer,
      fixtureHead(clock, path),
      new AbortController().signal,
    ),
    { kind: "denied", status: 401, code: "session-unavailable" },
  );
  const exchange = reserve(first.service, first.opened, clock, path);
  try {
    assert.throws(() => second.service.plan(exchange), /FOREIGN_EXCHANGE/);
    assert.throws(
      () => second.service.execute(exchange, async () => completed),
      /FOREIGN_EXCHANGE/,
    );
    assert.equal(first.service.plan(exchange).target, path);
  } finally {
    first.service.cancel(exchange);
  }
});

test(
  "exchange deadline expiry during provider authentication denies dispatch and retains its callback lease",
  { timeout: 10000 },
  async (t) => {
    const clock = createControlledClock();
    const config = validateServiceConfig(await createServiceConfiguration(t));
    const authenticationEntered = Promise.withResolvers<void>();
    const authenticationRelease = Promise.withResolvers<void>();
    const scenario = {
      operationMs: 1000,
      advanceMs: 1001,
      expectedOutcome: unavailable,
      expectedSenderCalls: 0,
      expectedDispatches: 0,
    };
    const factory = createAlternateDriverFactory({
      origin: "https://upstream.example.test",
      gatewayOrigin: config.gateway.publicOrigin,
      clock,
      operationMs: scenario.operationMs,
      controls: {
        async beforeSend() {
          authenticationEntered.resolve();
          await authenticationRelease.promise;
        },
      },
    });
    const service = createCredentialService({ config, factory, clock });
    const opened = service.open({ durationSeconds: 3600, profile: "git-write" });
    t.after(async () => {
      authenticationRelease.resolve();
      service.close(opened.session.sessionId);
      await eventually(() => requireStatus(service, opened.session.sessionId).state === "DISPOSED");
      assert.equal(clock.pendingTimers(), 0);
    });
    let senderCalls = 0;
    let dispatches = 0;
    const work = service.execute(reserve(service, opened, clock), async (_request, { gate }) => {
      senderCalls++;
      return gate.dispatch(
        () => {},
        () => {
          dispatches++;
          return completed;
        },
      );
    });
    await authenticationEntered.promise;
    assert.equal(requireStatus(service, opened.session.sessionId).activeUses, 1);
    // The credential remains valid; only this request's full exchange budget
    // expires while the real provider holds its callback-scoped access bytes.
    await clock.advance(scenario.advanceMs);
    assert.deepEqual(await work, scenario.expectedOutcome);
    assert.equal(requireStatus(service, opened.session.sessionId).state, "OPEN");
    assert.equal(requireStatus(service, opened.session.sessionId).activeUses, 1);
    assert.equal(factory.events.filter(({ kind }) => kind === "retire").length, 0);
    authenticationRelease.resolve();
    await eventually(() => requireStatus(service, opened.session.sessionId).activeUses === 0);
    assert.equal(senderCalls, scenario.expectedSenderCalls);
    assert.equal(dispatches, scenario.expectedDispatches);
    assert.equal(factory.events.filter(({ kind }) => kind === "rotate").length, 1);
    assert.equal(factory.events.filter(({ kind }) => kind === "authentication").length, 1);
    service.close(opened.session.sessionId);
    await eventually(() => requireStatus(service, opened.session.sessionId).state === "DISPOSED");
    assert.equal(factory.events.filter(({ kind }) => kind === "retire").length, 1);
    assert.equal(factory.events.filter(({ kind }) => kind === "finalize").length, 1);
  },
);

test(
  "closing queued acquisition denies dispatch without releasing the running provider's original settlement",
  { timeout: 10000 },
  async (t) => {
    const clock = createControlledClock();
    const config = validateServiceConfig(await createServiceConfiguration(t, { providerQueue: 1 }));
    const factory = createAlternateDriverFactory({
      origin: "https://upstream.example.test",
      gatewayOrigin: config.gateway.publicOrigin,
      clock,
    });
    const service = createCredentialService({ config, factory, clock });
    const running = service.open({ durationSeconds: 3600, profile: "git-write" });
    const queued = service.open({ durationSeconds: 3600, profile: "git-write" });
    const settlementEntered = Promise.withResolvers<void>();
    const settlementRelease = Promise.withResolvers<void>();
    const firstDriver = factory.drivers[0];
    assert.ok(firstDriver);
    const settle = firstDriver.settle.bind(firstDriver);
    let acquisitionSettlements = 0;
    // Hold the real captured outcome at the provider boundary. Queue occupancy,
    // cancellation, capture retention and cleanup remain owned by the service.
    firstDriver.settle = async (outcome) => {
      if (outcome.kind === "acquired") {
        settlementEntered.resolve();
        await settlementRelease.promise;
        acquisitionSettlements++;
      }
      await settle(outcome);
    };
    t.after(async () => {
      settlementRelease.resolve();
      for (const opened of [running, queued]) {
        service.close(opened.session.sessionId);
      }
      await eventually(() =>
        [running, queued].every(
          ({ session }) => requireStatus(service, session.sessionId).state === "DISPOSED",
        ),
      );
      assert.equal(clock.pendingTimers(), 0);
    });
    let senderCalls = 0;
    let dispatches = 0;
    const send: ExchangeSender = async (_request, { gate }) => {
      senderCalls++;
      return gate.dispatch(
        () => {},
        () => {
          dispatches++;
          return completed;
        },
      );
    };
    const runningWork = service.execute(reserve(service, running, clock), send);
    await settlementEntered.promise;
    const queuedWork = service.execute(reserve(service, queued, clock), send);
    let queuedCompleted = false;
    void queuedWork.then(() => {
      queuedCompleted = true;
    });
    await tick();
    assert.equal(queuedCompleted, false);
    assert.deepEqual(
      factory.events.map(({ kind, sessionId }) => ({ kind, sessionId })),
      [{ kind: "rotate", sessionId: running.session.sessionId }],
    );

    // Close the real session while its acquisition waits behind another
    // session's unsettled provider action. Leave the controlled clock unchanged
    // so a later deadline cannot satisfy the cancellation assertion.
    service.close(queued.session.sessionId);
    assert.deepEqual(await queuedWork, unavailable);
    await tick();
    const queuedStatus = requireStatus(service, queued.session.sessionId);
    assert.equal(queuedStatus.state, "CLOSED");
    assert.equal(queuedStatus.cleanup.pending, 0);
    assert.equal(queuedStatus.cleanup.auxiliaryPending, true);
    service.close(running.session.sessionId);
    assert.deepEqual(await runningWork, unavailable);
    await tick();
    const runningStatus = requireStatus(service, running.session.sessionId);
    assert.equal(runningStatus.state, "CLOSED");
    assert.equal(runningStatus.cleanup.pending, 1);
    assert.equal(runningStatus.cleanup.auxiliaryPending, true);
    assert.equal(acquisitionSettlements, 0);
    assert.equal(
      factory.events.filter(({ kind }) => kind === "retire" || kind === "finalize").length,
      0,
    );

    settlementRelease.resolve();
    await eventually(() =>
      [running, queued].every(
        ({ session }) => requireStatus(service, session.sessionId).state === "DISPOSED",
      ),
    );
    assert.equal(acquisitionSettlements, 1);
    assert.equal(senderCalls, 0);
    assert.equal(dispatches, 0);
    const cases = [
      {
        name: "running captured acquisition",
        opened: running,
        expectedRotations: 1,
        expectedRetirements: 1,
      },
      {
        name: "closed queued acquisition",
        opened: queued,
        expectedRotations: 0,
        expectedRetirements: 0,
      },
    ];
    for (const scenario of cases) {
      const events = factory.events.filter(
        ({ sessionId }) => sessionId === scenario.opened.session.sessionId,
      );
      assert.equal(
        events.filter(({ kind }) => kind === "rotate").length,
        scenario.expectedRotations,
        scenario.name,
      );
      assert.equal(
        events.filter(({ kind }) => kind === "retire").length,
        scenario.expectedRetirements,
        scenario.name,
      );
      assert.equal(events.filter(({ kind }) => kind === "finalize").length, 1, scenario.name);
      assert.deepEqual(requireStatus(service, scenario.opened.session.sessionId).cleanup, {
        active: 0,
        pending: 0,
        revoked: scenario.expectedRetirements,
        expired: 0,
        uncertain: 0,
        auxiliaryPending: false,
      });
    }
  },
);
