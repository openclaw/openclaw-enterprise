import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import type {
  OAuthConnectionClient,
  OAuthConnectionStatus,
} from "../../packages/contracts/src/index.ts";
import { controlledOAuthIssuer } from "../helpers/oauth-issuer.ts";
import { connectionGrant, oauthCustody } from "./oauth-connection-fixtures.ts";

async function rotatingGrant(t: TestContext) {
  const issuer = await controlledOAuthIssuer(t);
  issuer.setTokenHandler(() =>
    Response.json({
      access_token: randomUUID(),
      refresh_token: randomUUID(),
      expires_in: 120,
      token_type: "Bearer",
    }),
  );
  const grant = { ...connectionGrant(issuer.issuer), tokenUrl: issuer.tokenUrl };
  const client: OAuthConnectionClient = {
    registration: grant,
    fetchToken: (request) =>
      issuer.operations.fetchToken({ mode: "manual", tokenUrl: grant.tokenUrl }, request),
  };
  return {
    ...(await oauthCustody(grant, t.signal)),
    client,
    grant,
    issuer,
    received: () => issuer.requests.map(({ parameters }) => parameters.get("refresh_token")),
  };
}

async function assertUnsentRetry(
  t: TestContext,
  fixture: Awaited<ReturnType<typeof rotatingGrant>>,
  retry: OAuthConnectionStatus,
) {
  const { custody, schedule, service, client, grant, received } = fixture;
  assert.equal(retry.failureCode, "client_unavailable");
  assert.equal(retry.recoveryAction, "retry");
  assert.ok(retry.schedule);
  assert.ok(Date.parse(retry.schedule.nextRefreshAt) > Date.now());
  assert.notEqual(retry.schedule.version, schedule.version);
  const resolveClient = async () => client;
  assert.deepEqual(await service.renew(custody, t.signal, resolveClient, schedule.version), retry);
  assert.deepEqual(received(), []);
  assert.equal(
    (await service.renew(custody, t.signal, resolveClient, retry.schedule.version)).state,
    "ready",
  );
  assert.deepEqual(received(), [grant.refreshToken]);
}

export function registerOAuthRenewalClaimCases(): void {
  test(
    "a lost claim reply cannot undo a competing OAuth renewal",
    { timeout: 15_000 },
    async (t) => {
      // Both owners read the same grant and compute the same deadline. Only their
      // claim identities can distinguish which one owns the right to send.
      t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
      const bothConnected = Promise.withResolvers<void>();
      const releaseOwner = Promise.withResolvers<void>();
      t.after(() => {
        bothConnected.resolve();
        releaseOwner.resolve();
      });
      const { custody, schedule, driver, service, worker, client, grant, received } =
        await rotatingGrant(t);
      const swap = driver.privateSecrets.compareAndSwap.bind(driver.privateSecrets);
      let claims = 0;
      t.mock.method(
        driver.privateSecrets,
        "compareAndSwap",
        async (...args: Parameters<typeof swap>) => {
          if (++claims === 2) {
            bothConnected.resolve();
          }
          await bothConnected.promise;
          if (!(await swap(...args))) {
            throw new Error("Lost the private store reply.");
          }
          // Keep the winner's claim live while the loser checks whether its write committed.
          await releaseOwner.promise;
          return true;
        },
        { times: 2 },
      );
      const attempts = [service, worker].map((owner) =>
        owner.renew(custody, t.signal, async () => client, schedule.version),
      );
      try {
        const lost = await Promise.race(attempts);
        assert.equal(lost.state, "pending");
        assert.deepEqual(lost, (await service.observe(custody, t.signal)).status);
        assert.deepEqual(received(), []);
      } finally {
        releaseOwner.resolve();
      }
      await Promise.all(attempts);
      assert.equal((await worker.observe(custody, t.signal)).status.state, "ready");
      assert.deepEqual(received(), [grant.refreshToken]);
    },
  );

  test("a custody claim that exceeds its deadline leaves the unsent grant recoverable", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
    const { custody, schedule, driver, service, worker, client, grant, received } =
      await rotatingGrant(t);
    const swap = driver.privateSecrets.compareAndSwap.bind(driver.privateSecrets);
    t.mock.method(
      driver.privateSecrets,
      "compareAndSwap",
      async (...args: Parameters<typeof swap>) => {
        const claimed = await swap(...args);
        t.mock.timers.tick(5 * 60_000 + 1);
        return claimed;
      },
      { times: 1 },
    );
    const resolveClient = async () => client;
    await worker.renew(custody, t.signal, resolveClient, schedule.version);
    assert.deepEqual(received(), []);
    const retry = (await service.observe(custody, t.signal)).status.schedule;
    assert.ok(retry);
    assert.equal(
      (await service.renew(custody, t.signal, resolveClient, retry.version)).state,
      "ready",
    );
    assert.deepEqual(received(), [grant.refreshToken]);
  });

  test("a lost acknowledgement of a custody claim cannot spend the grant", async (t) => {
    const fixture = await rotatingGrant(t);
    const { custody, schedule, driver, worker, client } = fixture;
    const swap = driver.privateSecrets.compareAndSwap.bind(driver.privateSecrets);
    t.mock.method(
      driver.privateSecrets,
      "compareAndSwap",
      async (...args: Parameters<typeof swap>) => {
        assert.equal(await swap(...args), true);
        throw new Error("The private store committed the claim but lost its reply.");
      },
      { times: 1 },
    );
    const retry = await worker.renew(custody, t.signal, async () => client, schedule.version);
    await assertUnsentRetry(t, fixture, retry);
  });

  test("a custody claim that commits after its caller times out still leaves a retryable grant", async (t) => {
    const fixture = await rotatingGrant(t);
    const { custody, schedule, driver, worker, client } = fixture;
    const swap = driver.privateSecrets.compareAndSwap.bind(driver.privateSecrets);
    let delayedClaim: { original: string; commit(): Promise<boolean> } | undefined;
    let committed = false;
    t.mock.method(
      driver.privateSecrets,
      "compareAndSwap",
      async (...args: Parameters<typeof swap>) => {
        const [, expected] = args;
        if (!delayedClaim) {
          delayedClaim = { original: expected, commit: () => swap(...args) };
          throw new Error("The private store request timed out before its write committed.");
        }
        // The delayed write wins just as recovery tries to replace the original grant.
        // Any earlier check for the claim would still have seen the original value.
        if (!committed && expected === delayedClaim.original) {
          committed = await delayedClaim.commit();
        }
        return swap(...args);
      },
    );
    const retry = await worker.renew(custody, t.signal, async () => client, schedule.version);
    assert.ok(committed);
    await assertUnsentRetry(t, fixture, retry);
  });

  test(
    "an aborted OAuth connection cannot send when its custody claim returns late",
    { timeout: 15_000 },
    async (t) => {
      const connection = new AbortController();
      const disconnected = Promise.withResolvers<void>();
      t.after(() => disconnected.resolve());
      const fixture = await rotatingGrant(t);
      const { custody, schedule, driver, worker, client } = fixture;
      const swap = driver.privateSecrets.compareAndSwap.bind(driver.privateSecrets);
      // The transport times out after the store commits the claim but before it acknowledges it.
      // Leave the renewal owner alive so it can recover the unsent grant and set a retry.
      t.mock.method(
        driver.privateSecrets,
        "compareAndSwap",
        async (...args: Parameters<typeof swap>) => {
          const claimed = await swap(...args);
          connection.abort();
          await disconnected.promise;
          return claimed;
        },
        { times: 1 },
      );
      let sendLate: (() => void) | undefined;
      const retry = await worker.renew(
        custody,
        t.signal,
        async () => ({
          ...client,
          async fetchToken({ init, attempt }) {
            sendLate = () => attempt.sending();
            try {
              const signal = init.signal
                ? AbortSignal.any([init.signal, connection.signal])
                : connection.signal;
              return await client.fetchToken({ init: { ...init, signal }, attempt });
            } finally {
              disconnected.resolve();
            }
          },
        }),
        schedule.version,
      );
      assert.ok(sendLate);
      assert.throws(sendLate, /refresh attempt has ended/);
      await assertUnsentRetry(t, fixture, retry);
    },
  );

  test("a malformed success requires new consent even if the issuer returns a refresh token", async (t) => {
    const { custody, schedule, service, worker, client, grant, issuer, received } =
      await rotatingGrant(t);
    // The issuer may already have rotated the grant. Without a lifetime the access token is unusable.
    issuer.setTokenHandler(() =>
      Response.json({
        access_token: randomUUID(),
        refresh_token: randomUUID(),
        token_type: "Bearer",
      }),
    );
    const resolveClient = async () => client;
    const failed = await service.renew(custody, t.signal, resolveClient, schedule.version);
    assert.deepEqual(failed, {
      state: "failed",
      failureCode: "invalid_access_token",
      recoveryAction: "reauthorize",
    });
    assert.deepEqual(
      await worker.renew(custody, t.signal, resolveClient, schedule.version),
      failed,
    );
    assert.deepEqual(received(), [grant.refreshToken]);
  });
}
