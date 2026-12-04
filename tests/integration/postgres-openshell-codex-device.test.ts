import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import {
  openShellProviderName,
  openShellSourceCredentialEnvironment,
} from "../../apps/controller/src/backends/openshell/backend.ts";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { createControlledClock } from "../fixtures/repository-credentials/clock.ts";
import {
  controlDeviceIssuer,
  DEVICE_ACCOUNT_ID,
  DEVICE_OAUTH_ACCESS_TOKEN,
  DEVICE_OAUTH_REFRESH_TOKEN,
} from "../helpers/device-credential-service.ts";
import { createPostgresOpenShellCredentialService } from "../helpers/postgres-openshell-credential-service.ts";

async function expireBeforePublication(
  t: TestContext,
  fixture: Awaited<ReturnType<typeof createPostgresOpenShellCredentialService>>,
  clock: ReturnType<typeof createControlledClock>,
) {
  const { inject, namespaceId, state, pool, owner, client, workspace } = fixture;
  assert.ok(client instanceof GrpcOpenShellGatewayClient);
  const base = `/namespaces/${namespaceId}`;
  const login = base + "/agents/device-authorizations";
  const started = await inject("POST", login, { harnessId: "codex" });
  assert.equal(started.statusCode, 200, started.body);
  const { session, expiresAt, intervalSeconds } = started.json().data;
  await clock.advance(intervalSeconds * 1000);

  // Let the real Gateway accept the grant, then expire the login before OCC
  // can publish the Source and grant the account owner access.
  const configure = client.configureProviderRefresh.bind(client);
  const interrupted = t.mock.method(
    client,
    "configureProviderRefresh",
    async (...args: Parameters<typeof configure>) => {
      const status = await configure(...args);
      await clock.advance(Date.parse(expiresAt) - clock.wallNow());
      return status;
    },
  );
  try {
    const done = await inject("POST", `${login}/${session.id}/poll`, {});
    assert.equal(done.statusCode, 409, done.body);
    assert.match(done.body, /login changed while completing/);
  } finally {
    interrupted.mock.restore();
  }

  const { loginState, sources } = await state.read(async (view) => ({
    loginState: await view.authenticationStates.findDevice(namespaceId, session.id),
    sources: await view.credentialSources.listCredentialSources(namespaceId),
  }));
  assert.ok(loginState);
  assert.equal(loginState.phase, "cancelled");
  assert.equal(loginState.sourceId, undefined);
  assert.equal(sources.length, 1);
  const source = sources[0]!;
  assert.ok(source.ownerCapability === "credential_service");
  assert.equal(source.state, "registering");
  const bindings = await pool.query(
    "SELECT 1 FROM occ.iam_access_bindings WHERE namespace_id=$1 AND resource_kind='credential_source' AND resource_id=$2",
    [namespaceId, source.id],
  );
  assert.equal(bindings.rowCount, 0);

  const name = openShellProviderName(source.id);
  const key = openShellSourceCredentialEnvironment(source.id);
  assert.ok(await client.getProviderRefreshStatus(workspace, name, key, t.signal));
  await assert.rejects(
    owner.resolveNativeProvider(
      {
        sourceRef: { kind: "credential_source", namespaceId, id: source.id },
        credentialServiceInstanceId: source.credentialServiceInstanceId,
      },
      t.signal,
    ),
    /does not match/,
  );

  // An administrator can still find and retire the unfinished registration.
  const path = `${base}/credential-sources/${source.id}`;
  const pending = await inject("GET", path);
  assert.equal(pending.statusCode, 200, pending.body);
  assert.equal(pending.json().data.state, "registering");
  const retired = await inject("DELETE", path);
  assert.equal(retired.statusCode, 204, retired.body);
  assert.equal((await inject("GET", path)).statusCode, 404);
  assert.equal(await client.getProviderRefreshStatus(workspace, name, key, t.signal), undefined);
  assert.equal(await client.getProvider(workspace, name, t.signal), undefined);
  assert.equal(await client.getProviderProfile(workspace, name, t.signal), undefined);
}

test(
  "OpenShell enrolls the built-in Codex account through device authorization without a Client Secret",
  {
    skip:
      process.env.OCC_TEST_OPENSHELL_CREDENTIAL_SERVICE_RENEWABLE === "1"
        ? false
        : "requires an exclusive loopback OpenShell Gateway and PostgreSQL",
    timeout: 120_000,
  },
  async (t) => {
    const clock = createControlledClock();
    const fixture = await createPostgresOpenShellCredentialService(t, {
      now: () => new Date(clock.wallNow()),
    });
    const { inject, namespaceId, client, workspace, verifier, pool } = fixture;
    const issuer = controlDeviceIssuer(t);
    const base = "/namespaces/" + namespaceId;
    const login = base + "/agents/device-authorizations";
    const started = await inject("POST", login, { harnessId: "codex" });
    assert.equal(started.statusCode, 200, started.body);
    const id = started.json().data.session.id;
    await clock.advance(5000);
    const done = await inject("POST", login + "/" + id + "/poll", {});
    assert.equal(done.statusCode, 200, done.body);
    assert.equal(done.json().data.status, "ready");
    assert.deepEqual(issuer.operations, ["start", "poll", "exchange"]);
    const sourceId = done.json().data.source.id;
    const path = base + "/credential-sources/" + sourceId;
    const fetched = await inject("GET", path);
    assert.equal(fetched.statusCode, 200, fetched.body);
    const source = fetched.json().data;
    assert.equal(source.state, "ready");
    assert.equal(source.consent.kind, "builtin_codex");
    assert.equal(source.consent.account.accountId, DEVICE_ACCOUNT_ID);
    for (const value of [DEVICE_OAUTH_ACCESS_TOKEN, DEVICE_OAUTH_REFRESH_TOKEN]) {
      assert.equal(done.body.includes(value) || fetched.body.includes(value), false);
    }
    const name = openShellProviderName(sourceId);
    const key = openShellSourceCredentialEnvironment(sourceId);
    assert.ok(client.getProviderRefreshStatus);
    const status = await client.getProviderRefreshStatus(workspace, name, key, t.signal);
    assert.equal(status?.strategy, "PROVIDER_CREDENTIAL_REFRESH_STRATEGY_OAUTH2_REFRESH_TOKEN");
    assert.deepEqual(status.workspaceSecretNames, {});
    // The verifier can read only the access token. This does not call the real Codex issuer.
    const actual = await verifier.getProviderCredential(workspace, name, key, t.signal);
    assert.ok(actual.value === DEVICE_OAUTH_ACCESS_TOKEN);
    const stored = await pool.query(
      `SELECT to_jsonb(s)::text AS source, to_jsonb(a)::text AS session,
            (SELECT count(*)::int FROM occ.credential_source_secrets WHERE credential_source_id = s.id) AS secrets
       FROM occ.credential_sources s JOIN occ.authentication_states a ON a.credential_source_id=s.id
      WHERE s.id=$1 AND a.id=$2`,
      [sourceId, id],
    );
    assert.equal(stored.rowCount, 1);
    assert.equal(stored.rows[0].secrets, 0);
    for (const value of [DEVICE_OAUTH_ACCESS_TOKEN, DEVICE_OAUTH_REFRESH_TOKEN]) {
      assert.equal(
        stored.rows[0].source.includes(value) || stored.rows[0].session.includes(value),
        false,
      );
    }
    const retired = await inject("DELETE", path);
    assert.equal(retired.statusCode, 204, retired.body);
    assert.equal(await client.getProvider(workspace, name, t.signal), undefined);
    assert.equal(await client.getProviderProfile(workspace, name, t.signal), undefined);

    await expireBeforePublication(t, fixture, clock);
  },
);
