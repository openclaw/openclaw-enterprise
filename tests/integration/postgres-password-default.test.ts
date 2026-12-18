import assert from "node:assert/strict";
import { scryptSync } from "node:crypto";
import test from "node:test";
import { waitUntil } from "../helpers/wait-for.ts";
import { composeProduction } from "../../apps/controller/src/composition/production.ts";
import { PostgresPlatformState } from "../../packages/occ/src/index.ts";
import { assertApiError } from "../helpers/api-error.ts";
import {
  postgresSignInState,
  installationRoles,
} from "../helpers/postgres-sign-in-installation.ts";
import {
  bootstrapProductionInstallation,
  composeProductionSignIn,
  consoleOrigin as origin,
  createAccount,
  currentSession,
  defaultInstallSettings,
  productionSignInConfiguration,
  signedInHeaders,
} from "../helpers/production-sign-in.mjs";
import { cookieHeaderFromSetCookie } from "../helpers/auth-session.ts";
import {
  app as validatedApp,
  responseData,
  first,
  injectLocalhost,
  passwordSignIn,
  record,
  text,
  type App,
} from "../helpers/postgres-sign-in-test-boundaries.ts";
import { testPasswordHasher } from "../helpers/password-hasher.ts";
import { databaseUrl, requiresPostgres } from "../helpers/postgres-database.mjs";

const adminEmail = "password-default-admin@example.test";
const memberEmail = "password-default-member@example.test";
const memberPassword = "password-default-member-password";
const authSecret = "password-default-auth-test-secret-at-least-32-bytes";

// The default production install: the chart's initialization Job bootstraps the
// administrator's generated password, and the API Pod receives the example values'
// settings, with no OCC_AUTH_GITHUB_* or trusted-proxy names. No provider is reachable.
test(
  "a password-only install onboards, signs in and out, and refuses external sign-in",
  requiresPostgres,
  async (t) => {
    const apps: { app?: App } = {};
    const { pool, state } = postgresSignInState(t, () => [apps.app]);
    const adminPassword = await bootstrapProductionInstallation(t, {
      databaseUrl,
      email: adminEmail,
      authSecret,
    });
    const app = (apps.app = await composeProductionSignIn(t, {
      databaseUrl,
      passwordHasher: undefined,
      settings: defaultInstallSettings,
      secrets: { "occ-auth/secret": authSecret },
    }));
    await app.ready();

    const providers = await app.inject({ url: "/api/auth/providers" });
    assert.equal(providers.statusCode, 200);
    assert.deepEqual(responseData(providers), {
      google: false,
      oidc: false,
      password: true,
      sessionBinding: false,
    });

    const signIn = (email: string, password: string, remoteAddress?: string) =>
      passwordSignIn(app, origin, { email, password }, remoteAddress);
    const sessionOf = async (cookie: string) => {
      const value: unknown = await currentSession(app, cookie);
      return value;
    };
    const adminHeaders = () =>
      signedInHeaders(app, origin, { email: adminEmail, password: adminPassword });

    await t.test("the bootstrap administrator signs in with the generated password", async () => {
      const response = await signIn(adminEmail, adminPassword);
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(record(responseData(response)).authenticated, true);
      const cookie = cookieHeaderFromSetCookie(response.headers["set-cookie"]);
      assert.equal(record(record(await sessionOf(cookie)).user).email, adminEmail);
    });

    let member: { id: string; email: string };
    await t.test("the administrator creates a password account with the exact Origin", async () => {
      const headers = await adminHeaders();
      const { reader: role } = await installationRoles(state, pool);
      const payload = { email: memberEmail, password: memberPassword, roleId: role.id };
      for (const refused of [
        { cookie: headers.cookie },
        { cookie: headers.cookie, origin: "https://attacker.example.test" },
      ]) {
        const response = await injectLocalhost(app, "POST", "/api/auth/accounts", {
          headers: refused,
          body: payload,
        });
        assert.equal(response.statusCode, 403, response.body);
      }
      const created = await injectLocalhost(app, "POST", "/api/auth/accounts", {
        session: headers,
        body: payload,
      });
      assert.equal(created.statusCode, 201, created.body);
      const createdAccount = record(responseData(created));
      member = { id: text(createdAccount.id), email: text(createdAccount.email) };
      assert.equal(member.email, memberEmail);
      const withGitHub = await injectLocalhost(app, "POST", "/api/auth/accounts", {
        session: headers,
        body: {
          ...payload,
          email: "password-default-github@example.test",
          github: { subject: "55555555" },
        },
      });
      assert.equal(withGitHub.statusCode, 400, "the retired GitHub account field is rejected");
    });

    await t.test("the new account signs in and signs out only with the exact Origin", async () => {
      const response = await signIn(memberEmail, memberPassword);
      assert.equal(response.statusCode, 200, response.body);
      const cookie = cookieHeaderFromSetCookie(response.headers["set-cookie"]);
      assert.equal(record(record(await sessionOf(cookie)).user).id, member.id);
      for (const headers of [{ cookie }, { cookie, origin: "https://attacker.example.test" }]) {
        const refused = await app.inject({ method: "POST", url: "/api/auth/sign-out", headers });
        assert.equal(refused.statusCode, 403, refused.body);
        assert.equal(refused.headers["set-cookie"], undefined);
        assert.equal(
          record(record(await sessionOf(cookie)).user).id,
          member.id,
          "the session stays current",
        );
      }
      const signedOut = await injectLocalhost(app, "POST", "/api/auth/sign-out", {
        session: { cookie, origin },
      });
      assert.equal(signedOut.statusCode, 200, signedOut.body);
      assert.equal(await sessionOf(cookie), null);
    });

    await t.test("password sign-ins are audited, and a failure names no account", async (t) => {
      // The audit record replaces the library's unstructured console warning.
      const warn = t.mock.method(console, "warn", () => {});
      const state = new PostgresPlatformState(pool);
      const logins = async () =>
        (await state.transact((unit) => unit.audit.list())).filter(
          ({ action }) => action === "authentication.login",
        );
      await waitUntil("prior member login audit", async () =>
        (await logins()).some(
          (event) => event.outcome === "success" && event.details?.userId === member.id,
        ),
      );
      const before = (await logins()).length;
      const accepted = await signIn(memberEmail, memberPassword);
      assert.equal(accepted.statusCode, 200, accepted.body);
      const refused = await signIn(memberEmail, "wrong-member-password");
      assert.equal(refused.statusCode, 401, refused.body);
      const unknown = await signIn("nobody@example.test", "wrong-member-password");
      assert.equal(unknown.statusCode, 401, unknown.body);
      await waitUntil(
        "password sign-in records",
        async () => (await logins()).length >= before + 3,
      );
      const recorded = (await logins()).slice(before);
      const installation = await state.loadInstallation();
      assert.ok(installation);
      const principal = (await state.loadNativeIAMState(installation.id)).identities.find(
        (identity) => identity.kind === "principal" && identity.subject === member.id,
      );
      assert.ok(principal);
      assert.deepEqual(
        recorded.map(({ kind, actorId, outcome, reasonCode, details }) => ({
          kind,
          actorId,
          outcome,
          reasonCode,
          details,
        })),
        [
          {
            kind: "mutation",
            actorId: principal.id,
            outcome: "success",
            reasonCode: undefined,
            details: { userId: member.id },
          },
          ...Array(2).fill({
            kind: "authorization_denial",
            actorId: "unresolved",
            outcome: "denied",
            reasonCode: "INVALID_CREDENTIALS",
            details: undefined,
          }),
        ],
      );
      // Neither the attempted email nor the password reaches the audit record.
      const stored = JSON.stringify(recorded);
      assert.ok(!stored.includes("nobody@example.test"));
      assert.ok(!stored.includes("wrong-member-password"));
      assert.deepEqual(
        warn.mock.calls.filter((call) => {
          const message: unknown = call.arguments[0];
          return String(message).includes("[Better Auth]");
        }),
        [],
      );
    });

    await t.test(
      "account controls refuse with a specific conflict, not a dependency failure",
      async () => {
        const headers = await adminHeaders();
        const memberSession = cookieHeaderFromSetCookie(
          (await signIn(memberEmail, memberPassword)).headers["set-cookie"],
        );
        const requests: {
          method: "GET" | "POST";
          url: string;
          payload?: Record<string, unknown>;
        }[] = [
          { method: "GET", url: `/api/auth/accounts/${member.id}` },
          ...["disable", "enable", "revoke"].map((operation) => ({
            method: "POST" as const,
            url: `/api/auth/accounts/${member.id}/${operation}`,
            payload: { expectedVersion: 1 },
          })),
          { method: "POST", url: `/api/auth/accounts/${member.id}/enrol` },
          { method: "GET", url: "/api/auth/recovery" },
          {
            method: "POST",
            url: "/api/auth/recovery",
            payload: { userId: member.id, expectedCurrentUserId: member.id, expectedVersion: 1 },
          },
        ];
        for (const request of requests) {
          const response = await app.inject({ ...request, headers });
          assertApiError(response, 409, "RESOURCE_CONFLICT", request.url);
          assert.match(
            text(record(record(response.json<unknown>()).error).message),
            /password-only/,
          );
          const untrusted = await app.inject({ ...request, headers: { cookie: headers.cookie } });
          assert.equal(untrusted.statusCode, 403, "the Origin check still precedes the profile");
        }
        assert.equal(
          record(record(await sessionOf(memberSession)).user).id,
          member.id,
          "nothing was revoked",
        );
      },
    );

    await t.test("unconfigured external routes refuse without contacting a provider", async () => {
      let providerCalls = 0;
      const originalFetch = globalThis.fetch;
      t.mock.method(
        globalThis,
        "fetch",
        (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          providerCalls += 1;
          return originalFetch(input, init);
        },
      );
      const { cookie } = await adminHeaders();
      for (const provider of ["google", "oidc"]) {
        const start = await injectLocalhost(app, "POST", `/api/auth/providers/${provider}/start`, {
          headers: { origin },
        });
        assert.equal(start.statusCode, 403, start.body);
        assert.equal(start.headers["set-cookie"], undefined);
        const callback = await app.inject({
          url: `/api/auth/providers/${provider}/callback?state=unconfigured&code=unconfigured`,
        });
        assert.equal(callback.statusCode, 302);
        assert.equal(callback.headers.location, `/console/?authError=${provider}`);
        assert.equal(callback.headers["set-cookie"], undefined);
        const result = await app.inject({
          method: "POST",
          url: `/api/auth/providers/${provider}/result`,
          headers: { cookie, origin },
          payload: { attemptId: "A".repeat(43) },
        });
        assert.equal(result.statusCode, 403, result.body);
      }
      assert.equal(providerCalls, 0);
      assert.equal(
        first(
          (
            await pool.query<{ count: number }>(
              "SELECT count(*)::int AS count FROM occ.human_authentication_recovery",
            )
          ).rows,
        ).count,
        0,
        "the password-only profile never activates external sign-in",
      );
    });

    await t.test("wrong passwords are refused without locking out the administrator", async () => {
      const guesser = "198.51.100.7";
      const statuses = [];
      for (let index = 0; index < 11; index += 1) {
        statuses.push(
          (await signIn(`guess-${index}@example.test`, "wrong-guess-password", guesser)).statusCode,
        );
      }
      assert.deepEqual(statuses, Array(11).fill(401));
      assert.equal(
        (await signIn(adminEmail, "wrong-admin-password", guesser)).statusCode,
        401,
        "a wrong administrator password is refused",
      );
      // These failures stay under the password-only profile's limits
      // (postgres-password-sign-in-limit.test.ts); what it must never do is lock the only
      // administrator out.
      const admin = await signIn(adminEmail, adminPassword, guesser);
      assert.equal(admin.statusCode, 200, admin.body);
      const other = await signIn(adminEmail, adminPassword, "203.0.113.20");
      assert.equal(other.statusCode, 200, other.body);
      assert.equal((await signIn(memberEmail, memberPassword, "203.0.113.21")).statusCode, 200);
    });
    await t.test(
      "password-only refuses unsupported stored email while preserving unusual passwords and denial audits",
      async () => {
        const legacyEmail = "legacy-default-\ud800@example.test";
        const storedEmail = "legacy-default-\ufffd@example.test";
        const legacyPassword = "legacy-password-\u0000-\ud800-\ufffd";
        // Reproduce a previously accepted account's encoding with the real PostgreSQL
        // parameter path; the API now rejects malformed input before it reaches State.
        const headers = await adminHeaders();
        const userId = text(
          (
            await createAccount(app, headers, {
              email: "supported-legacy-default@example.test",
              password: legacyPassword,
              roleId: undefined,
            })
          ).id,
        );
        await pool.query('UPDATE occ."user" SET email = $1 WHERE id = $2', [legacyEmail, userId]);

        const stored = await pool.query<{ email: string }>(
          'SELECT email FROM occ."user" WHERE id = $1',
          [userId],
        );
        assert.equal(first(stored.rows).email, storedEmail);
        // Better Auth's existing password-only validator rejects this stored spelling.
        // The SQL assertion above proves encoding, not successful account access.
        const unsupported = await signIn(storedEmail, legacyPassword);
        assertApiError(unsupported, 400, "FORBIDDEN");
        assert.equal(unsupported.headers["set-cookie"], undefined);
        const sessions = await pool.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM occ.session WHERE user_id = $1",
          [userId],
        );
        assert.equal(first(sessions.rows).count, 0);

        // The identical unusual password remains usable with a supported email address.
        const ordinaryEmail = "ordinary-unusual-default@example.test";
        const ordinaryId = text(
          (
            await createAccount(app, headers, {
              email: ordinaryEmail,
              password: legacyPassword,
              roleId: undefined,
            })
          ).id,
        );

        const accepted = await signIn(ordinaryEmail, legacyPassword);
        assert.equal(accepted.statusCode, 200, accepted.body);
        const cookie = cookieHeaderFromSetCookie(accepted.headers["set-cookie"]);
        assert.equal(record(record(await sessionOf(cookie)).user).id, ordinaryId);
        const state = new PostgresPlatformState(pool);
        const denials = async () =>
          (await state.transact((unit) => unit.audit.list())).filter(
            ({ action, reasonCode }) =>
              action === "authentication.login" && reasonCode === "INVALID_CREDENTIALS",
          );
        // Wait for the ordinary sign-in above (FIFO behind all earlier denials) before snapshotting.
        await waitUntil("ordinary login audit before invalid-request denials", async () =>
          (await state.transact((unit) => unit.audit.list())).some(
            (event) =>
              event.action === "authentication.login" &&
              event.outcome === "success" &&
              event.details?.userId === ordinaryId,
          ),
        );
        const before = (await denials()).length;
        for (const email of [legacyEmail, "legacy-nul\u0000@example.test"]) {
          const refused = await injectLocalhost(app, "POST", "/api/auth/sign-in/email", {
            session: { cookie, origin },
            body: { email, password: legacyPassword },
          });
          assertApiError(refused, 400, "INVALID_REQUEST");
          assert.equal(refused.headers["set-cookie"], undefined);
        }
        await waitUntil("password refusals", async () => (await denials()).length >= before + 2);
        assert.equal((await denials()).length, before + 2);
      },
    );

    await t.test(
      "production hashes with scrypt N=16384, r=16, p=1 and no configuration selects another hasher",
      async (t) => {
        // api-startup.ts composes from its configuration alone. A hasher placed in that
        // configuration, as a parsed setting would be, is ignored: only the code-only
        // dependencies argument (which the server never passes) replaces scrypt.
        const configuration = {
          ...(await productionSignInConfiguration(t, {
            databaseUrl,
            iamConfiguration: undefined,
            logger: undefined,
            metrics: undefined,
            passwordSlowLaneFloors: undefined,
            settings: defaultInstallSettings,
            secrets: { "occ-auth/secret": authSecret },
          })),
          passwordHasher: testPasswordHasher,
        };
        const production = validatedApp(
          await Reflect.apply(composeProduction, undefined, [configuration]),
        );
        t.after(() => production.close());
        const email = "password-default-scrypt@example.test";
        const password = "password-default-scrypt-password";
        const headers = await signedInHeaders(production, origin, {
          email: adminEmail,
          password: adminPassword,
        });
        const { reader: role } = await installationRoles(new PostgresPlatformState(pool), pool);
        const userId = text(
          (
            await createAccount(production, headers, {
              email,
              password,
              roleId: role.id,
            })
          ).id,
        );
        const adminId = text(
          record(record(await currentSession(production, headers.cookie)).user).id,
        );
        // The initialization Job's administrator (scripts/bootstrap-installation.mjs) and an
        // account the API created: both stored as Better Auth's `<salt>:<key>` scrypt hash.
        for (const [id, secret] of [
          [adminId, adminPassword],
          [userId, password],
        ] as const) {
          const stored = await pool.query<{ password: string }>(
            "SELECT password FROM occ.account WHERE user_id = $1 AND provider_id = 'credential'",
            [id],
          );
          const [salt, key, ...rest] = first(stored.rows).password.split(":");
          assert.ok(salt !== undefined);
          assert.ok(key !== undefined);
          assert.match(salt, /^[0-9a-f]{32}$/);
          assert.match(key, /^[0-9a-f]{128}$/);
          assert.deepEqual(rest, []);
          const expected = scryptSync(secret.normalize("NFKC"), salt, 64, {
            N: 16384,
            r: 16,
            p: 1,
            maxmem: 64 * 1024 * 1024,
          });
          assert.equal(expected.toString("hex"), key, "scrypt N=16384, r=16, p=1, 64-byte key");
        }
        assert.equal(
          (await passwordSignIn(production, origin, { email, password })).statusCode,
          200,
        );
        // A fixture hash in the database never authenticates against the production hasher.
        await pool.query(
          "UPDATE occ.account SET password = $1 WHERE user_id = $2 AND provider_id = 'credential'",
          [await testPasswordHasher.hash(password), userId],
        );
        const refused = await passwordSignIn(production, origin, { email, password });
        assert.equal(refused.statusCode, 401, refused.body);
        // The fixtures' app above hashed with their cheap hasher (password-hasher.ts).
        const fixtureHash = await pool.query<{ password: string }>(
          "SELECT password FROM occ.account WHERE user_id = $1 AND provider_id = 'credential'",
          [member.id],
        );
        assert.match(first(fixtureHash.rows).password, /^test-sha256:/);
      },
    );
  },
);
