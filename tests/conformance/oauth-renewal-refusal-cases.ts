import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { OAuthConnectionClient } from "../../packages/contracts/src/index.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { rotatingGrant } from "./oauth-connection-fixtures.ts";

export function registerOAuthRenewalRefusalCases(): void {
  test("OAuth renewal retries cancellation before dispatch and quarantines a lost issuer reply", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
    const { driver, custody, service, worker, client, grant, issuer, received } =
      await rotatingGrant(t);
    issuer.setTokenHandler(() => "disconnect");
    const resolveClient = async (): Promise<OAuthConnectionClient> => ({
      ...client,
      readSecret: async () => assert.fail("public clients have no secret"),
    });
    const accepted = (await service.observe(custody, t.signal, 0)).token;
    assert.ok(accepted);
    t.mock.timers.setTime(Date.parse(accepted.nextRefreshAt));

    const beforeClaim = new AbortController();
    await assert.rejects(
      worker.renew(custody, beforeClaim.signal, async () => {
        beforeClaim.abort(new Error("Worker stopped before the custody claim."));
        return resolveClient();
      }),
      { message: "Worker stopped before the custody claim." },
    );
    assert.deepEqual(received(), []);
    assert.deepEqual((await service.observe(custody, t.signal, 0)).token, accepted);

    const stop = new AbortController();
    const swap = driver.privateSecrets.compareAndSwap.bind(driver.privateSecrets);
    // Now cancel after the Secret Driver commits the claim, before the transport can send.
    t.mock.method(
      driver.privateSecrets,
      "compareAndSwap",
      async (...args: Parameters<typeof swap>) => {
        const claimed = await swap(...args);
        stop.abort(new Error("Worker stopped during the custody claim."));
        return claimed;
      },
      { times: 1 },
    );
    await assert.rejects(worker.renew(custody, stop.signal, resolveClient), {
      message: "Worker stopped during the custody claim.",
    });
    assert.deepEqual(received(), []);
    assert.deepEqual((await service.observe(custody, t.signal, 0)).token, accepted);

    const failed = await worker.renew(custody, t.signal, resolveClient);
    assert.equal(failed.failureCode, "refresh_outcome_unknown");
    assert.deepEqual(await service.renew(custody, t.signal, resolveClient), failed);
    assert.deepEqual(received(), [grant.refreshToken]);
  });

  test("client authentication can recover with the same grant and a repaired registration", async (t) => {
    const currentSecret = randomUUID();
    let storedSecret = randomUUID();
    let revoked = false;
    const { driver, custody, service, worker, client, grant, issuer } = await rotatingGrant(t);
    const registration = {
      ...client.registration,
      tokenEndpointAuthMethod: "client_secret_post" as const,
    };
    issuer.setTokenHandler(({ url, parameters, authorization }) => {
      assert.equal(url, issuer.tokenUrl);
      assert.equal(parameters.get("grant_type"), "refresh_token");
      assert.equal(parameters.get("refresh_token"), grant.refreshToken);
      assert.equal(parameters.get("client_id"), "test-client");
      assert.equal(authorization, undefined);
      if (parameters.get("client_secret") !== currentSecret) {
        const error = issuer.requests.length === 1 ? "invalid_client" : "unauthorized_client";
        return Response.json({ error }, { status: 401 });
      }
      if (revoked) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return Response.json({ access_token: randomUUID(), token_type: "Bearer", expires_in: 120 });
    });
    const accepted = (await service.observe(custody, t.signal, 0)).token;
    assert.ok(accepted);
    const { version } = accepted;
    const resolveClient = async (): Promise<OAuthConnectionClient> => ({
      ...client,
      registration,
      readSecret: async () => storedSecret,
    });
    // A registration store outage keeps the same upstream grant. Re-observing the old SQL due
    // version after interruption must recover the persisted retry without making another read.
    const unavailable = t.mock.fn(async () => {
      throw new Error("Registration credentials unavailable");
    });
    const unavailableClient = async () => ({ ...client, registration, readSecret: unavailable });
    const down = await service.renew(custody, t.signal, unavailableClient, version);
    assert.equal(down.failureCode, "client_unavailable");
    assert.equal(down.recoveryAction, "retry");
    assert.ok(down.schedule);
    assert.ok(Date.parse(down.schedule.nextRefreshAt) > Date.now());
    assert.notEqual(down.schedule.version, version);
    const previousDue = await worker.renew(custody, t.signal, unavailableClient, version);
    assert.deepEqual(previousDue, down);
    assert.equal(unavailable.mock.callCount(), 1);
    assert.equal(issuer.requests.length, 0);
    // Source metadata, not private token custody, chooses the registered client and endpoint.
    const retryMaterial = await driver.privateSecrets.withValue(
      custody.secret,
      async (value) => value,
    );
    const record = asRecord(JSON.parse(retryMaterial));
    assert.ok(record);
    await driver.privateSecrets.update(
      custody.secret,
      JSON.stringify({
        ...record,
        oauthClientId: "another-registration",
        tokenUrl: issuer.tokenUrl + "/unapproved",
        resource: "https://unapproved.test",
      }),
    );
    const refused = await service.renew(custody, t.signal, resolveClient, down.schedule.version);
    assert.equal(refused.state, "failed");
    assert.equal(refused.failureCode, "client_refused");
    assert.equal(refused.recoveryAction, "fix_configuration");
    assert.ok(refused.schedule?.nextRefreshAt);
    assert.equal((await service.observe(custody, t.signal, 0)).token, undefined);
    const refusedAgain = await worker.renew(
      custody,
      t.signal,
      resolveClient,
      refused.schedule.version,
    );
    assert.equal(refusedAgain.failureCode, "client_refused");
    assert.equal(refusedAgain.recoveryAction, "fix_configuration");
    assert.ok(refusedAgain.schedule);
    storedSecret = currentSecret;
    assert.equal(
      (await worker.renew(custody, t.signal, resolveClient, refusedAgain.schedule.version)).state,
      "ready",
    );
    const renewedMaterial = await driver.privateSecrets.withValue(
      custody.secret,
      async (value) => value,
    );
    assert.ok(!renewedMaterial.includes(currentSecret));
    // A definitive grant refusal is terminal, even with a working client credential.
    revoked = true;
    const renewed = (await worker.observe(custody, t.signal, 0)).token;
    assert.ok(renewed);
    const result = await worker.renew(custody, t.signal, resolveClient, renewed.version);
    assert.equal(result.failureCode, "grant_refused");
    assert.equal(result.recoveryAction, "reauthorize");
    assert.deepEqual(await service.renew(custody, t.signal, resolveClient, version), result);
    assert.equal(issuer.requests.length, 4);
  });
}
