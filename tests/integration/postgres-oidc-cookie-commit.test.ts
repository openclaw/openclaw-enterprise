import { waitUntil } from "../helpers/wait-for.ts";
import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import {
  PostgresHumanAuthentication,
  PostgresPlatformState,
} from "../../packages/occ/src/index.ts";
import { betterAuthIssuer } from "../../apps/controller/src/auth/index.ts";
import { oidcLoginConfiguration } from "../../apps/controller/src/auth/oidc.ts";
import type { PostgresDevelopmentConfig } from "../../apps/controller/src/composition/development-postgres.ts";
import { composePostgresDevelopment } from "../helpers/password-hasher.ts";
import { createTestConfigurationDriver } from "../helpers/configuration-driver.ts";
import { createDevelopmentComputeDriver } from "../helpers/development.ts";
import { ensureDevelopmentBootstrap } from "../helpers/bootstrap-installation.mjs";
import { cookieHeaderFromSetCookie } from "../helpers/auth-session.ts";
import {
  first,
  injectLocalhost as injectRequest,
  integer,
  record,
  recordData,
  signedInHeaders,
  text,
} from "../helpers/postgres-sign-in-test-boundaries.ts";
import {
  assertProviderAttached,
  fakeOidc,
  fixtureOidcIssuer,
  authRowCounts,
  currentSession,
  readAccount,
} from "../helpers/production-sign-in.mjs";
import { commitAckProxy } from "../fixtures/postgres-commit-ack-proxy.ts";
import {
  databaseUrl as selectedDatabaseUrl,
  requiresPostgres,
} from "../helpers/postgres-database.mjs";

type App = Awaited<ReturnType<typeof composePostgresDevelopment>>;
type CommitAckProxy = Awaited<ReturnType<typeof commitAckProxy>>;
type RequestOptions = Parameters<typeof injectRequest>[3];

test(
  "opted-in HTTP login and logout preserve cookies until real State commit acknowledgement",
  requiresPostgres,
  async (t) => {
    const email = "commit-recovery@example.test";
    const password = "commit-recovery-long-password";
    const authSecret = "commit-cookie-test-secret-at-least-32-bytes";
    const origin = "https://console.oce.localhost";
    const databaseUrl = selectedDatabaseUrl;
    assert.ok(databaseUrl);
    function injectLocalhost(
      target: App,
      method: Parameters<typeof injectRequest>[1],
      path: string,
      options: RequestOptions = {},
    ) {
      return injectRequest(target, method, path, { host: new URL(origin).host, ...options });
    }
    await ensureDevelopmentBootstrap(t, {
      databaseUrl,
      email,
      password,
      authSecret,
      authBaseURL: origin,
      agentDomain: "agents.oce.localhost",
      installationName: "Cookie commit proof",
    });
    const observer = new pg.Pool({ connectionString: databaseUrl });
    const loggedErrors: unknown[][] = [];
    t.mock.method(console, "error", (...values: unknown[]) => loggedErrors.push(values));
    const apps: App[] = [];
    const proxies: CommitAckProxy[] = [];
    t.after(async () => {
      for (const app of apps.reverse()) {
        await app.close();
      }
      for (const proxy of proxies) {
        await proxy.close();
      }
      await observer.end();
    });
    const recoveryUser = await observer.query<{ id: string }>(
      'SELECT id FROM occ."user" WHERE email=$1',
      [email],
    );
    const recoveryUserId = first(recoveryUser.rows).id;
    const oidc = oidcLoginConfiguration({
      OCC_AUTH_OIDC_ISSUER: fixtureOidcIssuer.issuer,
      OCC_AUTH_OIDC_AUTHORIZATION_URL: fixtureOidcIssuer.authorizationUrl,
      OCC_AUTH_OIDC_TOKEN_URL: fixtureOidcIssuer.tokenUrl,
      OCC_AUTH_OIDC_JWKS_URL: fixtureOidcIssuer.jwksUrl,
      OCC_AUTH_OIDC_TOKEN_AUTH: "client_secret_post",
      OCC_AUTH_OIDC_DISPLAY_NAME: "single sign-on",
      OCC_AUTH_OIDC_CLIENT_ID: "commit-client",
      OCC_AUTH_OIDC_CLIENT_SECRET: "commit-secret",
    });
    assert.ok(oidc);
    const config = {
      mode: "development",
      host: "127.0.0.1",
      authSecret,
      authBaseURL: origin,
      nativeAdmin: { enabled: false, domain: "agents.oce.localhost" },
      oidc: { ...oidc, recoveryUserId },
    } satisfies Omit<PostgresDevelopmentConfig, "databaseUrl">;
    const drivers = () => ({
      computeDriver: createDevelopmentComputeDriver(),
      configurationDriver: createTestConfigurationDriver(),
    });
    // Headerless, as a command-line client signs in: the controller synthesizes the Origin.
    const signIn = (target: App) =>
      injectLocalhost(target, "POST", "/api/auth/sign-in/email", { body: { email, password } });
    const signOut = (target: App, headers: Record<string, string>) =>
      injectLocalhost(target, "POST", "/api/auth/sign-out", { headers });
    const sessionCount = async () => integer(record(await authRowCounts(observer)).sessions);
    const auditCount = async (action: string) => {
      const result = await observer.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM occ.audit_events WHERE action=$1",
        [action],
      );
      return first(result.rows).count;
    };
    // Match the session mutation so independent audit transactions cannot consume the fault.
    const transactionStatement = `INSERT INTO occ.session (id, token, user_id, created_at, updated_at, expires_at, ip_address, user_agent)
         SELECT $1, $2, $3, t.now, t.now, t.now + interval '8 hours', $4, $5
         FROM (SELECT clock_timestamp() AS now) t RETURNING *`;
    const proxy = await commitAckProxy(databaseUrl, { transactionStatement });
    proxies.push(proxy);
    const app = await composePostgresDevelopment({ ...config, databaseUrl: proxy.url }, drivers());
    apps.push(app);
    await app.ready();
    proxy.arm();
    const unknown = await signIn(app);
    assert.equal(proxy.observedCommit, true);
    assert.equal(unknown.statusCode, 503, unknown.body);
    assert.equal(unknown.headers["set-cookie"], undefined);
    assert.equal(await sessionCount(), 1);
    assert.equal(await auditCount("authentication.login"), 0);
    assert.equal(record(unknown.json()).data, undefined);
    // The original State owner can observe the committed session even though
    // the failed acknowledgement prevented its cookie from reaching the browser.
    const state = new PostgresPlatformState(observer);
    const installation = await state.loadInstallation();
    assert.ok(installation);
    const persistence = new PostgresHumanAuthentication(
      state,
      installation.id,
      betterAuthIssuer(installation.id),
    );
    const committed = await observer.query<{ token: string }>(
      "SELECT token FROM occ.session WHERE user_id=$1",
      [recoveryUserId],
    );
    const session = await persistence.currentSession(first(committed.rows).token);
    assert.ok(session);
    assert.equal(session.user.id, recoveryUserId);
    assert.deepEqual(
      loggedErrors,
      [],
      "unclassified dependency errors must not reach library console logging",
    );

    const ordinary = await composePostgresDevelopment({ ...config, databaseUrl }, drivers());
    apps.push(ordinary);
    await t.test("HTTP login completes despite a rejected audit write", async (auditTest) => {
      const beforeSessions = await sessionCount();
      const query = pg.Client.prototype.query;
      let corrupted = false;
      // Alter only the audit transport parameter. PostgreSQL enforces its real
      // constraint on the separate writer after the session is committed.
      auditTest.mock.method(
        pg.Client.prototype,
        "query",
        function (this: pg.Client, sql: unknown, ...args: unknown[]) {
          if (
            !corrupted &&
            typeof sql === "string" &&
            sql.includes("INSERT INTO occ.audit_events") &&
            Array.isArray(args[0]) &&
            args[0][4] === "authentication.login"
          ) {
            const parameters = args[0];
            assert.ok(Array.isArray(parameters));
            const values: unknown[] = parameters;
            corrupted = true;
            args[0] = ["invalid-audit-id", ...values.slice(1)];
          }
          const result: unknown = Reflect.apply(query, this, [sql, ...args]);
          return result;
        },
      );
      const accepted = await signIn(ordinary);
      assert.equal(accepted.statusCode, 200);
      assert.ok(accepted.headers["set-cookie"]);
      await waitUntil("failed login audit write", () => corrupted);
      assert.equal(await sessionCount(), beforeSessions + 1);
    });
    const signedIn = await signIn(ordinary);
    assert.equal(signedIn.statusCode, 200, signedIn.body);
    const cookie = cookieHeaderFromSetCookie(signedIn.headers["set-cookie"]);
    const sessionUserId = async (cookie: string) => {
      const session = record(await currentSession(ordinary, cookie));
      return text(record(session.user).id);
    };
    const cookieName = cookie.slice(0, cookie.indexOf("="));
    const ambiguousLogout = await signOut(ordinary, {
      cookie: `${cookieName}=malformed; ${cookie}`,
      origin,
    });
    assert.equal(ambiguousLogout.statusCode, 401, ambiguousLogout.body);
    assert.equal(ambiguousLogout.headers["set-cookie"], undefined);
    assert.equal(
      await sessionUserId(cookie),
      recoveryUserId,
      "rejected ambiguous logout leaves the original session current",
    );
    // A tab pinned to another session cannot end the one this cookie now carries.
    const otherTab = await signIn(ordinary);
    const otherTabKey = text(recordData(otherTab.json()).sessionKey);
    const mismatchedLogout = await signOut(ordinary, {
      cookie,
      origin,
      "x-occ-session-key": otherTabKey,
    });
    assert.equal(mismatchedLogout.statusCode, 401, mismatchedLogout.body);
    assert.equal(mismatchedLogout.headers["set-cookie"], undefined);
    assert.equal(
      await sessionUserId(cookie),
      recoveryUserId,
      "a mismatched session key neither revokes nor clears the current session",
    );
    // The pinned tab can still end its own session.
    const otherTabCookie = cookieHeaderFromSetCookie(otherTab.headers["set-cookie"]);
    const ownLogout = await signOut(ordinary, {
      cookie: otherTabCookie,
      origin,
      "x-occ-session-key": otherTabKey,
    });
    assert.equal(ownLogout.statusCode, 200, ownLogout.body);
    assert.equal(await currentSession(ordinary, otherTabCookie), null);
    await waitUntil(
      "confirmed logout record",
      async () => (await auditCount("authentication.logout")) > 0,
    );
    const logoutProxy = await commitAckProxy(databaseUrl, {
      transactionStatement: "DELETE FROM occ.session WHERE token = $1 RETURNING user_id",
    });
    proxies.push(logoutProxy);
    const logout = await composePostgresDevelopment(
      { ...config, databaseUrl: logoutProxy.url },
      drivers(),
    );
    apps.push(logout);
    await logout.ready();
    logoutProxy.arm();
    const unknownLogout = await signOut(logout, { cookie, origin });
    assert.equal(logoutProxy.observedCommit, true);
    assert.equal(unknownLogout.statusCode, 503, unknownLogout.body);
    assert.equal(
      unknownLogout.headers["set-cookie"],
      undefined,
      "failed acknowledgement must not clear the browser cookie",
    );
    assert.equal(await currentSession(ordinary, cookie), null);
    assert.equal(
      await auditCount("authentication.logout"),
      // Only the acknowledged logout generated a success record.
      1,
    );

    // Headerless (CLI) sign-out is rejected: sign-out is a cookie mutation and
    // requires the exact configured browser Origin (requireSessionMutationOrigin)
    // before the humanLogin profile's private endpoint runs. Only password
    // sign-in keeps the Origin synthesis for command-line clients.
    const headerlessLogin = await signIn(ordinary);
    assert.equal(headerlessLogin.statusCode, 200, headerlessLogin.body);
    const headerlessCookie = cookieHeaderFromSetCookie(headerlessLogin.headers["set-cookie"]);
    const headerlessLogout = await signOut(ordinary, { cookie: headerlessCookie });
    assert.equal(headerlessLogout.statusCode, 403, headerlessLogout.body);
    assert.equal(
      headerlessLogout.headers["set-cookie"],
      undefined,
      "rejected headerless logout must not clear the browser cookie",
    );
    assert.equal(
      await sessionUserId(headerlessCookie),
      recoveryUserId,
      "rejected headerless logout leaves the session current",
    );
    assert.equal(
      await auditCount("authentication.logout"),
      1,
      "rejected headerless logout writes no logout audit",
    );

    // Browser-style sign-ins from here on: only their cookies matter.
    const adminHeaders = await signedInHeaders(ordinary, origin, { email, password });
    const expectedVersion = integer(
      record(await readAccount(ordinary, adminHeaders, recoveryUserId)).version,
    );
    const administrationProxy = await commitAckProxy(databaseUrl, {
      transactionStatement: "DELETE FROM occ.session WHERE user_id = $1",
    });
    proxies.push(administrationProxy);
    const administration = await composePostgresDevelopment(
      { ...config, databaseUrl: administrationProxy.url },
      drivers(),
    );
    apps.push(administration);
    await administration.ready();
    // Drop the acknowledgement for the transaction that removes the account's
    // sessions. Other transactions must keep their acknowledgements.
    administrationProxy.arm();
    const unknownAdministration = await administration.inject({
      method: "POST",
      url: `/api/auth/accounts/${recoveryUserId}/revoke`,
      headers: adminHeaders,
      payload: { expectedVersion },
    });
    assert.equal(administrationProxy.observedCommit, true);
    assert.equal(unknownAdministration.statusCode, 503, unknownAdministration.body);
    assert.match(
      text(record(record(unknownAdministration.json<unknown>()).error).message),
      /outcome is unknown/i,
    );
    assert.equal(unknownAdministration.headers["set-cookie"], undefined);
    assert.equal(await auditCount("authentication.account.revoke"), 0);
    assert.equal(await currentSession(ordinary, adminHeaders.cookie), null);

    // A new recovery login can inspect present state. It does not turn the lost
    // response into a receipt or authorize an automatic replay of the old write.
    const recoveredHeaders = await signedInHeaders(ordinary, origin, { email, password });
    const observed = await ordinary.inject({
      url: `/api/auth/accounts/${recoveryUserId}`,
      headers: recoveredHeaders,
    });
    assert.equal(observed.statusCode, 200, observed.body);
    assert.equal(observed.headers["cache-control"], "no-store");
    assert.equal(integer(recordData(observed.json<unknown>()).version), expectedVersion + 1);
    const stale = await ordinary.inject({
      method: "POST",
      url: `/api/auth/accounts/${recoveryUserId}/revoke`,
      headers: recoveredHeaders,
      payload: { expectedVersion },
    });
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(await auditCount("authentication.account.revoke"), 0);
    assert.equal(
      integer(record(await readAccount(ordinary, recoveredHeaders, recoveryUserId)).version),
      expectedVersion + 1,
      "a refused stale revoke writes nothing",
    );

    await t.test(
      "a lost OIDC session COMMIT reply preserves the committed login without identity denial",
      async (callbackTest) => {
        await assertProviderAttached(
          ordinary,
          recoveredHeaders,
          recoveryUserId,
          "oidc",
          "12345678",
        );
        const idp = fakeOidc(callbackTest, {
          clientId: oidc.clientId,
          clientSecret: oidc.clientSecret,
        });
        const callbackProxy = await commitAckProxy(databaseUrl, { transactionStatement });
        proxies.push(callbackProxy);
        const callbackApp = await composePostgresDevelopment(
          { ...config, databaseUrl: callbackProxy.url },
          drivers(),
        );
        apps.push(callbackApp);
        await callbackApp.ready();
        const started = await callbackApp.inject({
          method: "POST",
          url: "/api/auth/providers/oidc/start",
          headers: { host: new URL(origin).host, origin },
        });
        assert.equal(started.statusCode, 200, started.body);
        const authorizationUrl = text(recordData(started.json<unknown>()).url);
        const state = new URL(authorizationUrl).searchParams.get("state");
        assert.ok(state);
        const code = idp.authorize(authorizationUrl, { subject: "12345678" });
        async function counts() {
          const result = await observer.query<{
            sessions: number;
            logins: number;
            denials: number;
          }>(
            `SELECT
              (SELECT count(*)::int FROM occ.session) AS sessions,
              (SELECT count(*)::int FROM occ.audit_events
                WHERE action='authentication.login' AND outcome='success') AS logins,
              (SELECT count(*)::int FROM occ.audit_events
                WHERE action='authentication.login' AND outcome='denied') AS denials`,
          );
          return first(result.rows);
        }
        // Drain ordinary's FIFO audit queue (through the OIDC attach above) before
        // snapshotting login counts so an earlier login audit cannot land mid-case.
        await waitUntil(
          "ordinary app audit delivery before lost-commit check",
          async () => (await auditCount("authentication.method.attach")) > 0,
        );
        const before = await counts();
        callbackProxy.arm();
        const unknownCallback = await callbackApp.inject({
          url: `/api/auth/providers/oidc/callback?state=${state}&code=${code}`,
          headers: { cookie: cookieHeaderFromSetCookie(started.headers["set-cookie"]) },
        });
        assert.equal(callbackProxy.observedCommit, true);
        assert.equal(unknownCallback.statusCode, 302);
        // The outcome is unknown inside OCE, so the Console reports an outage, not a refusal.
        assert.equal(
          unknownCallback.headers.location,
          "/console/?authError=oidc&authReason=unavailable",
        );
        assert.equal(unknownCallback.headers["set-cookie"], undefined);
        assert.equal(idp.tokens.length, 1, "the uncertain operation is not replayed");
        assert.deepEqual(await counts(), {
          sessions: before.sessions + 1,
          logins: before.logins,
          denials: before.denials,
        });
      },
    );
  },
);
