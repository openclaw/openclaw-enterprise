import assert from "node:assert/strict";
import test from "node:test";
import { assertApiError } from "../helpers/api-error.ts";
import { providerInstanceId } from "../helpers/human-login-transport.ts";
import {
  assertConsoleSignIn,
  clientAddresses,
  consoleOrigin as origin,
  currentSession,
  defaultInstallSettings,
  oidcUpgradeSettings,
} from "../helpers/production-sign-in.mjs";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { waitForLockWaiter } from "../helpers/postgres-locks.ts";
import { preparePostgresSignInInstallation } from "../helpers/postgres-sign-in-installation.ts";
import { waitUntil } from "../helpers/wait-for.ts";
import {
  namedOidcProviders,
  readAccount,
  type SignInApp,
  accountPrincipalId,
  changeAccount,
  createAccount,
  oidcSignIn,
  passwordSignIn,
  signedInHeaders,
  injectLocalhost,
  recordData,
  record,
  integer,
  text,
  type SessionHeaders,
} from "../helpers/postgres-sign-in-test-boundaries.ts";

const password = "attach-member-password";
const flatClientId = "attach-client-id";
const adminSubject = "9100001";
const secondSubject = "9100002";

// After the documented OIDC upgrade, Installation administrators attach their own
// OIDC identities and manage other accounts' identities, all without contacting OIDC.
test(
  "Installation administrators attach, detach and re-attach OIDC identities and disable accounts",
  requiresPostgres,
  async (t) => {
    const apps: SignInApp[] = [];
    const { pool, state, oidc, onboard, composeApp } = await preparePostgresSignInInstallation(
      t,
      () => apps,
      {
        oidc: true,
        email: "attach-recovery@example.test",
        password,
        secrets: {
          "occ-auth/secret": "attach-admin-auth-test-secret-at-least-32-bytes",
          "occ-oidc-login/client-id": flatClientId,
          "occ-oidc-login/client-secret": "attach-client-secret",
        },
      },
    );
    assert.ok(oidc);
    const provider = oidc;
    const address = clientAddresses();
    // Password onboarding on the default install: a second administrator and a reader.
    const {
      admin,
      roles,
      accounts: { second, member },
    } = await onboard({
      remoteAddress: address(),
      accounts: {
        second: { email: "attach-second@example.test", role: "admin" },
        member: { email: "attach-member@example.test" },
      },
    });
    let adminHeaders: SessionHeaders;
    const flat = oidcUpgradeSettings(admin.id);
    const app = await composeApp(flat);
    apps.push(app);
    const attach = (
      headers: Record<string, string>,
      userId: string,
      subject: string,
      expectedVersion: number,
    ) =>
      injectLocalhost(app, "POST", `/api/auth/accounts/${userId}/providers/oidc`, {
        headers,
        body: { subject, expectedVersion },
      });
    const change = (userId: string, operation: string, expectedVersion: number) =>
      changeAccount(app, adminHeaders, userId, operation, expectedVersion);
    async function assertOIDCSignIn(subject: string, userId: string) {
      const { callback } = await oidcSignIn(
        app,
        origin,
        provider,
        { subject: String(subject) },
        address(),
      );
      return assertConsoleSignIn(app, callback, userId);
    }
    async function assertOIDCRefused(subject: string, consoleReason?: string) {
      const { callback } = await oidcSignIn(
        app,
        origin,
        provider,
        { subject: String(subject) },
        address(),
      );
      assert.equal(
        callback.headers.location,
        consoleReason === undefined
          ? "/console/?authError=oidc"
          : `/console/?authError=oidc&authReason=${consoleReason}`,
      );
      assert.equal(callback.headers["set-cookie"], undefined);
    }

    await t.test("the recovery administrator attaches their own OIDC identity", async () => {
      adminHeaders = await signedInHeaders(app, origin, admin, address());
      const before = await readAccount(app, adminHeaders, admin.id);
      assert.equal(before.methods.length, 1, "only the password before attaching");
      assert.equal(
        (await attach({ cookie: adminHeaders.cookie }, admin.id, adminSubject, before.version))
          .statusCode,
        403,
        "attaching needs the exact Origin",
      );
      assert.equal(
        (
          await attach(
            { ...adminHeaders, origin: "https://evil.example.test" },
            admin.id,
            adminSubject,
            before.version,
          )
        ).statusCode,
        403,
      );
      const requestsBefore = oidc.requests;
      const attached = await attach(adminHeaders, admin.id, adminSubject, before.version);
      assert.equal(attached.statusCode, 200, attached.body);
      assert.equal(oidc.requests, requestsBefore, "attaching never contacts OIDC");
      assert.equal(
        await currentSession(app, adminHeaders.cookie),
        null,
        "attaching ends the account's existing sessions, including the actor's own",
      );
      const oidcCookie = await assertOIDCSignIn(adminSubject, admin.id);
      const after = await readAccount(app, { cookie: oidcCookie, origin }, admin.id);
      assert.equal(after.version, before.version + 1);
      assert.deepEqual(
        after.methods.filter(({ providerId }) => providerId !== "credential").map((m) => m.subject),
        [adminSubject],
      );
      // The recovery password keeps working next to the OIDC identity.
      adminHeaders = await signedInHeaders(app, origin, admin, address());
    });

    let secondOIDCCookie: string;
    await t.test(
      "a second administrator attaches their own identity; taken and unauthorized attaches are refused",
      async () => {
        const secondHeaders = await signedInHeaders(app, origin, second, address());
        const own = await readAccount(app, secondHeaders, second.id);
        const attached = await attach(secondHeaders, second.id, secondSubject, own.version);
        assert.equal(attached.statusCode, 200, attached.body);
        assert.equal(await currentSession(app, secondHeaders.cookie), null);
        secondOIDCCookie = await assertOIDCSignIn(secondSubject, second.id);
        // A OIDC session carries the account's Installation authority.
        assert.equal(
          recordData(
            (
              await injectLocalhost(app, "GET", "/api/auth/recovery", {
                session: { cookie: secondOIDCCookie, origin },
              })
            ).json(),
          ).userId,
          admin.id,
        );

        const memberAccount = await readAccount(app, adminHeaders, member.id);
        const taken = await attach(adminHeaders, member.id, adminSubject, memberAccount.version);
        // One OIDC identity signs in to one account. The conflict is named: the caller is an
        // Installation administrator, who can already list every account's sign-in methods.
        assert.equal(taken.statusCode, 409, "one OIDC identity signs in to one account");
        assert.deepEqual(record(taken.json()).error, {
          code: "RESOURCE_CONFLICT",
          message: "The external identity is already assigned.",
        });
        const memberHeaders = await signedInHeaders(app, origin, member, address());
        const unauthorized = await attach(
          memberHeaders,
          member.id,
          "9100003",
          memberAccount.version,
        );
        assert.equal(unauthorized.statusCode, 403, "a reader cannot attach, even to itself");
        assert.deepEqual(await readAccount(app, adminHeaders, member.id), memberAccount);
        await assertOIDCRefused("9100003");
      },
    );

    await t.test(
      "an administrator detaches and re-attaches another account's identity",
      async () => {
        const account = await readAccount(app, adminHeaders, second.id);
        const credential = account.methods.find(({ providerId }) => providerId === "credential");
        const external = account.methods.find(({ providerId }) => providerId !== "credential");
        assert.ok(credential);
        assert.ok(external);
        const detach = (methodId: string, version: number) =>
          change(second.id, `methods/${methodId}/detach`, version);
        assert.equal(
          (await detach(credential.methodId, account.version)).statusCode,
          409,
          "the password is not an external identity",
        );
        assert.equal(
          (await detach(external.methodId, account.version - 1)).statusCode,
          409,
          "a stale version is refused",
        );
        const detached = await detach(external.methodId, account.version);
        assert.equal(detached.statusCode, 200, detached.body);
        assert.equal(await currentSession(app, secondOIDCCookie), null, "its sessions end");
        await assertOIDCRefused(secondSubject);
        const passwordAfterDetach = await passwordSignIn(app, origin, second, address());
        assert.equal(passwordAfterDetach.statusCode, 200, passwordAfterDetach.body);

        const reattached = await attach(
          adminHeaders,
          second.id,
          secondSubject,
          (await readAccount(app, adminHeaders, second.id)).version,
        );
        assert.equal(reattached.statusCode, 200, reattached.body);
        secondOIDCCookie = await assertOIDCSignIn(secondSubject, second.id);
      },
    );

    await t.test("disable ends every sign-in method; enable restores both", async () => {
      const recoveryAccount = await readAccount(app, adminHeaders, admin.id);
      assert.equal(
        (await change(admin.id, "disable", recoveryAccount.version)).statusCode,
        409,
        "the recovery account cannot be disabled",
      );
      const account = await readAccount(app, adminHeaders, second.id);
      const disabled = await change(second.id, "disable", account.version);
      assert.equal(disabled.statusCode, 200, disabled.body);
      assert.equal(await currentSession(app, secondOIDCCookie), null);
      assert.equal((await passwordSignIn(app, origin, second, address())).statusCode, 401);
      // The attached OIDC identity is told its account is disabled; the password is not.
      await assertOIDCRefused(secondSubject, "account-disabled");

      const disabledAccount = await readAccount(app, adminHeaders, second.id);
      assert.equal(disabledAccount.disabled, true);
      // A disabled target is a conflict with its state, not an unknown account.
      for (const refused of [
        await attach(adminHeaders, second.id, "424242", disabledAccount.version),
        await injectLocalhost(app, "POST", "/api/auth/recovery", {
          session: adminHeaders,
          body: {
            userId: second.id,
            expectedCurrentUserId: admin.id,
            expectedVersion: disabledAccount.version,
          },
        }),
      ]) {
        assertApiError(refused, 409, "RESOURCE_CONFLICT");
      }
      assert.deepEqual(await readAccount(app, adminHeaders, second.id), disabledAccount);
      assert.equal(
        (await change(second.id, "enable", disabledAccount.version - 1)).statusCode,
        409,
      );
      const enabled = await change(second.id, "enable", disabledAccount.version);
      assert.equal(enabled.statusCode, 200, enabled.body);
      assert.equal((await passwordSignIn(app, origin, second, address())).statusCode, 200);
      await assertOIDCSignIn(secondSubject, second.id);
    });

    await t.test("every change is audited to the acting administrator", async () => {
      const [adminPrincipal, secondPrincipal] = [
        await accountPrincipalId(pool, admin.id),
        await accountPrincipalId(pool, second.id),
      ];
      const audits = (await state.transact((unit) => unit.audit.list()))
        .filter(({ action }) =>
          /^authentication\.(method\.(attach|detach)|account\.(disable|enable))$/.test(action),
        )
        .map(({ action, actorId, details }) => [action, actorId, record(details).userId]);
      assert.deepEqual(audits, [
        ["authentication.method.attach", adminPrincipal, admin.id],
        ["authentication.method.attach", secondPrincipal, second.id],
        ["authentication.method.detach", adminPrincipal, second.id],
        ["authentication.method.attach", adminPrincipal, second.id],
        ["authentication.account.disable", adminPrincipal, second.id],
        ["authentication.account.enable", adminPrincipal, second.id],
      ]);
    });

    await t.test(
      "a current session without Installation administer is refused by every account route",
      async () => {
        const memberHeaders = await signedInHeaders(app, origin, member, address());
        const adminAccount = await readAccount(app, adminHeaders, admin.id);
        const memberAccount = await readAccount(app, adminHeaders, member.id);
        const external = adminAccount.methods.find(({ providerId }) => providerId !== "credential");
        assert.ok(external);
        const users = async () =>
          integer(
            (await pool.query<{ count: unknown }>('SELECT count(*)::int AS count FROM occ."user"'))
              .rows[0]?.count,
          );
        const usersBefore = await users();
        const recoveryBefore = recordData(
          (await app.inject({ url: "/api/auth/recovery", headers: adminHeaders })).json<unknown>(),
        );
        const version = adminAccount.version;
        const requests: Array<["GET" | "POST", string, Record<string, unknown>?]> = [
          ["GET", `/api/auth/accounts/${admin.id}`],
          ["GET", `/api/auth/accounts/${member.id}`],
          [
            "POST",
            "/api/auth/accounts",
            { email: "refused@example.test", password, roleId: roles.admin.id },
          ],
          [
            "POST",
            `/api/auth/accounts/${admin.id}/providers/oidc`,
            { subject: "9100005", expectedVersion: version },
          ],
          [
            "POST",
            `/api/auth/accounts/${member.id}/providers/oidc`,
            { subject: "9100005", expectedVersion: memberAccount.version },
          ],
          [
            "POST",
            `/api/auth/accounts/${admin.id}/providers/google`,
            { subject: "refused-google", expectedVersion: version },
          ],
          [
            "POST",
            `/api/auth/accounts/${admin.id}/methods/${external.methodId}/detach`,
            { expectedVersion: version },
          ],
          ["POST", `/api/auth/accounts/${admin.id}/disable`, { expectedVersion: version }],
          ["POST", `/api/auth/accounts/${admin.id}/enable`, { expectedVersion: version }],
          ["POST", `/api/auth/accounts/${admin.id}/revoke`, { expectedVersion: version }],
          ["POST", `/api/auth/accounts/${member.id}/enrol`],
          ["GET", "/api/auth/recovery"],
          [
            "POST",
            "/api/auth/recovery",
            {
              userId: member.id,
              expectedCurrentUserId: admin.id,
              expectedVersion: memberAccount.version,
            },
          ],
        ];
        for (const [method, url, payload] of requests) {
          const refused = await app.inject({
            method,
            url,
            headers: memberHeaders,
            ...(payload === undefined ? {} : { payload }),
          });
          assertApiError(refused, 403, "FORBIDDEN", `${method} ${url}`);
        }
        assert.deepEqual(await readAccount(app, adminHeaders, admin.id), adminAccount);
        assert.deepEqual(await readAccount(app, adminHeaders, member.id), memberAccount);
        assert.equal(await users(), usersBefore);
        assert.deepEqual(
          recordData(
            (
              await app.inject({ url: "/api/auth/recovery", headers: adminHeaders })
            ).json<unknown>(),
          ),
          recoveryBefore,
        );
        assert.ok(
          await currentSession(app, adminHeaders.cookie),
          "the administrator stays signed in",
        );
        assert.ok(await currentSession(app, memberHeaders.cookie), "a refusal changes no session");
        await assertOIDCRefused("9100005");
      },
    );

    await t.test(
      "concurrent OIDC attaches return retryable contention, then an identity conflict",
      async () => {
        const createReader = (email: string) =>
          createAccount(app, adminHeaders, { email, password, roleId: roles.reader.id });
        const third = await createReader("attach-third@example.test");
        // The blocking row's owner is locked by neither attach: its foreign key share
        // lock would otherwise hold an actor's own row lock instead of the identity insert.
        const bystander = await createReader("attach-bystander@example.test");
        const secondHeaders = await signedInHeaders(app, origin, second, address());
        const racedSubject = "9100004";
        const method = (await readAccount(app, adminHeaders, admin.id)).methods.find(
          (method) => method.subject === adminSubject,
        );
        assert.ok(method);
        const { providerId } = method;
        const targets = [member, third] as const;
        const before = await Promise.all(
          targets.map((target) => readAccount(app, adminHeaders, target.id)),
        );
        assert.ok(before[0]);
        assert.ok(before[1]);
        const targetCookies = await Promise.all(
          targets.map(
            async (target) => (await signedInHeaders(app, origin, target, address())).cookie,
          ),
        );
        // Hold the first attach at the unique identity insert while it retains its
        // authorization fence. A second administrator must retry rather than queue behind it.
        const blocker = await pool.connect();
        let firstAttach: Promise<Awaited<ReturnType<typeof attach>>> | undefined;
        try {
          await blocker.query("BEGIN");
          const blockerPid = integer(
            (await blocker.query<{ pid: unknown }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid,
          );
          await blocker.query(
            `INSERT INTO occ.account (id, account_id, provider_id, user_id, created_at, updated_at, identity_only)
             VALUES ('race-blocker', $1, $2, $3, clock_timestamp(), clock_timestamp(), true)`,
            [racedSubject, providerId, bystander.id],
          );
          firstAttach = Promise.resolve(
            attach(adminHeaders, member.id, racedSubject, before[0].version),
          );
          await waitForLockWaiter(
            pool,
            blockerPid,
            "the first attach to reach the identity insert",
            {
              queryLike: "INSERT INTO occ.account %",
              timeoutMs: 10_000,
            },
          );
          const contended = await attach(secondHeaders, third.id, racedSubject, before[1].version);
          assertApiError(contended, 503, "DEPENDENCY_UNAVAILABLE");
        } finally {
          await blocker.query("ROLLBACK");
          blocker.release();
        }
        assert.ok(firstAttach);
        const attached = await firstAttach;
        assert.equal(attached.statusCode, 200, attached.body);
        // Once contention clears, the retry must observe the identity's committed owner.
        const conflict = await attach(secondHeaders, third.id, racedSubject, before[1].version);
        assert.equal(conflict.statusCode, 409, conflict.body);
        assert.deepEqual(record(conflict.json()).error, {
          code: "RESOURCE_CONFLICT",
          message: "The external identity is already assigned.",
        });
        // The losing account is untouched: same version, no identity, sessions intact.
        assert.deepEqual(await readAccount(app, adminHeaders, third.id), before[1]);
        assert.ok(await currentSession(app, targetCookies[1]));
        assert.equal(await currentSession(app, targetCookies[0]), null);
        const owners = await pool.query(
          "SELECT user_id FROM occ.account WHERE provider_id = $1 AND account_id = $2",
          [providerId, racedSubject],
        );
        assert.deepEqual(owners.rows, [{ user_id: member.id }]);
        const raceAudits = (await state.transact((unit) => unit.audit.list())).filter(
          ({ action, details }) =>
            action === "authentication.method.attach" &&
            targets.some(({ id }) => id === record(details).userId),
        );
        assert.deepEqual(
          raceAudits.map(({ actorId, details }) => [actorId, record(details).userId]),
          [[await accountPrincipalId(pool, admin.id), member.id]],
        );
        await assertOIDCSignIn(racedSubject, member.id);
      },
    );

    await t.test(
      "named OIDC attachment requires the key and current issuer and client after a callback moves",
      async () => {
        // Prepare a valid flat request. Both password sessions and the account version
        // survive replacement of the controller, so none of them identifies the provider.
        const multiAdminHeaders = await signedInHeaders(app, origin, admin, address());
        const namedUser = await createAccount(app, multiAdminHeaders, {
          email: "attach-named-oidc@example.test",
          password,
          roleId: roles.reader.id,
        });
        const readerHeaders = await signedInHeaders(app, origin, namedUser, address());
        const initial = await readAccount(app, multiAdminHeaders, namedUser.id);
        const identity = { subject: "shared-sub", expectedVersion: initial.version };
        await app.close();
        apps.pop();

        // Naming the original client keeps the existing attachment and callback.
        const previousApp = await composeApp({
          ...defaultInstallSettings,
          OCC_AGENT_NATIVE_ADMIN_ENABLED: "false",
          OCC_AUTH_RECOVERY_USER_ID: admin.id,
          OCC_AUTH_OIDC_PROVIDERS: "partner",
          OCC_AUTH_OIDC_PARTNER_LEGACY_CALLBACK: "true",
          OCC_AUTH_OIDC_PARTNER_ISSUER: flat.OCC_AUTH_OIDC_ISSUER,
          OCC_AUTH_OIDC_PARTNER_AUTHORIZATION_URL: flat.OCC_AUTH_OIDC_AUTHORIZATION_URL,
          OCC_AUTH_OIDC_PARTNER_TOKEN_URL: flat.OCC_AUTH_OIDC_TOKEN_URL,
          OCC_AUTH_OIDC_PARTNER_JWKS_URL: flat.OCC_AUTH_OIDC_JWKS_URL,
          OCC_AUTH_OIDC_PARTNER_CLIENT_ID: flat.OCC_AUTH_OIDC_CLIENT_ID,
          OCC_AUTH_OIDC_PARTNER_CLIENT_SECRET: flat.OCC_AUTH_OIDC_CLIENT_SECRET,
        });
        apps.push(previousApp);
        const previousLogin = await oidcSignIn(
          previousApp,
          origin,
          provider,
          { subject: adminSubject },
          address(),
        );
        await assertConsoleSignIn(previousApp, previousLogin.callback, admin.id);
        const stale = {
          ...identity,
          expectedIssuer: flat.OCC_AUTH_OIDC_ISSUER,
          expectedClientId: flatClientId,
        };
        async function assertUnkeyedRefused(controller: SignInApp) {
          const refused = await injectLocalhost(
            controller,
            "POST",
            `/api/auth/accounts/${namedUser.id}/providers/oidc`,
            { headers: multiAdminHeaders, body: identity },
          );
          assertApiError(refused, 409, "RESOURCE_CONFLICT");
          assert.match(
            text(record(record(refused.json()).error).message),
            /providerKey.*expectedIssuer.*expectedClientId/,
          );
        }
        // One named provider still needs a checked request, even on the original callback.
        await assertUnkeyedRefused(previousApp);
        assert.deepEqual(await readAccount(previousApp, multiAdminHeaders, namedUser.id), initial);
        assert.ok(await currentSession(previousApp, readerHeaders.cookie));
        await previousApp.close();
        apps.pop();

        // The callback stays at the same issuer but now belongs to a different
        // client. The original key keeps its client ID and changes issuer.
        const { corp, partner } = namedOidcProviders(t, {
          corp: {
            issuer: provider.issuer,
            clientId: "attach-corp-client",
            clientSecret: "attach-corp-secret",
          },
          partner: {
            issuer: "https://partner-attach.idp.example.test/",
            clientId: flatClientId,
            clientSecret: "attach-partner-secret",
          },
        });
        const corpProviderId = providerInstanceId("oidc", corp.identity);
        const partnerProviderId = providerInstanceId("oidc", partner.identity);
        const multiSettings = {
          ...defaultInstallSettings,
          OCC_AGENT_NATIVE_ADMIN_ENABLED: "false",
          OCC_AUTH_RECOVERY_USER_ID: admin.id,
          OCC_AUTH_OIDC_PROVIDERS: "corp,partner",
          ...corp.settings,
          OCC_AUTH_OIDC_CORP_LEGACY_CALLBACK: "true",
          ...partner.settings,
        };
        const multiSecrets = {
          "occ-auth/secret": "attach-admin-auth-test-secret-at-least-32-bytes",
          ...corp.secrets,
          ...partner.secrets,
        };
        const multiApp = await composeApp(multiSettings, { secrets: multiSecrets });
        apps.push(multiApp);
        const account = () => readAccount(multiApp, multiAdminHeaders, namedUser.id);
        const submit = (
          route: string,
          body: Record<string, unknown>,
          headers = multiAdminHeaders,
          userId = namedUser.id,
        ) =>
          injectLocalhost(multiApp, "POST", `/api/auth/accounts/${userId}/providers/${route}`, {
            headers,
            body,
          });
        async function detach(methodId: string, version: number) {
          const result = await changeAccount(
            multiApp,
            multiAdminHeaders,
            namedUser.id,
            `methods/${methodId}/detach`,
            version,
          );
          assert.equal(result.statusCode, 200, result.body);
        }
        async function signIn(route: string, provider: typeof corp, subject: string) {
          const attempt = await provider.start(multiApp, route, { subject }, address());
          return attempt.callback(multiApp);
        }
        const signInCorp = (subject: string) => signIn("oidc", corp, subject);
        const signInPartner = () => signIn("oidc/partner", partner, identity.subject);

        const sessions = async () =>
          (
            await pool.query<{ id: string }>(
              "SELECT id FROM occ.session WHERE user_id = $1 ORDER BY id",
              [namedUser.id],
            )
          ).rows;
        const attachments = async () =>
          (await state.transact((unit) => unit.audit.list()))
            .filter(
              ({ action, details }) =>
                action === "authentication.method.attach" && details?.userId === namedUser.id,
            )
            .map(({ details }) => details?.methodId);
        const sessionsBefore = await sessions();
        assert.equal(sessionsBefore.length, 1);
        assert.deepEqual(await attachments(), []);

        // Check permission before reporting a mismatch. For an administrator
        // the old unkeyed request must fail even though the browser URL still works.
        assertApiError(await submit("oidc", identity, readerHeaders), 403, "FORBIDDEN");
        await assertUnkeyedRefused(multiApp);

        const current = { ...identity, ...partner.expected };
        assertApiError(await submit("oidc/partner", stale, readerHeaders), 403, "FORBIDDEN");
        assertApiError(await submit("oidc/partner", current, readerHeaders), 403, "FORBIDDEN");
        assertApiError(await submit("oidc/partner", stale), 409, "RESOURCE_CONFLICT");
        assertApiError(await submit("oidc/corp", stale), 409, "RESOURCE_CONFLICT");
        for (const incomplete of [
          { ...identity, expectedIssuer: current.expectedIssuer },
          { ...identity, expectedClientId: current.expectedClientId },
        ]) {
          assert.equal((await submit("oidc/partner", incomplete)).statusCode, 400);
        }
        assertApiError(
          await submit("oidc/unknown", { ...identity, ...corp.expected }),
          409,
          "RESOURCE_CONFLICT",
        );
        assert.deepEqual(await account(), initial);
        assert.deepEqual(await sessions(), sessionsBefore);
        assert.ok(await currentSession(multiApp, readerHeaders.cookie));
        assert.deepEqual(await attachments(), []);

        const partnerAttached = await submit("oidc/partner", current);
        assert.equal(partnerAttached.statusCode, 200, partnerAttached.body);
        assert.equal(recordData(partnerAttached.json()).userId, namedUser.id);
        const afterPartner = await account();
        assert.equal(afterPartner.version, initial.version + 1);
        assert.equal(await currentSession(multiApp, readerHeaders.cookie), null);
        const partnerMethod = afterPartner.methods.find(
          (m) => m.providerId === partnerProviderId && m.subject === identity.subject,
        );
        assert.ok(partnerMethod);
        await waitUntil("named partner attach audit", async () =>
          (await attachments()).includes(partnerMethod.methodId),
        );
        assert.deepEqual(await attachments(), [partnerMethod.methodId]);
        await assertConsoleSignIn(multiApp, await signInPartner(), namedUser.id);

        // The same subject at corp has no access until independently attached.
        // A second write prepared at the original version must also fail.
        assert.equal(
          (await signInCorp(identity.subject)).headers.location,
          "/console/?authError=oidc",
        );
        assertApiError(
          await submit("oidc/corp", { ...identity, ...corp.expected }),
          409,
          "RESOURCE_CONFLICT",
        );
        const corpAttached = await submit("oidc/corp", {
          ...identity,
          ...corp.expected,
          expectedVersion: afterPartner.version,
        });
        assert.equal(corpAttached.statusCode, 200, corpAttached.body);
        const afterCorp = await account();
        const corpMethod = afterCorp.methods.find(
          (m) => m.providerId === corpProviderId && m.subject === identity.subject,
        );
        assert.ok(corpMethod);
        await assertConsoleSignIn(multiApp, await signInCorp(identity.subject), namedUser.id);

        const memberAccount = await readAccount(multiApp, multiAdminHeaders, member.id);
        const duplicate = await submit(
          "oidc/corp",
          { ...identity, ...corp.expected, expectedVersion: memberAccount.version },
          multiAdminHeaders,
          member.id,
        );
        assertApiError(duplicate, 409, "RESOURCE_CONFLICT");

        // Detaching either method leaves the other usable, including after reattachment.
        await detach(corpMethod.methodId, afterCorp.version);
        assert.equal(
          (await signInCorp(identity.subject)).headers.location,
          "/console/?authError=oidc",
        );
        await assertConsoleSignIn(multiApp, await signInPartner(), namedUser.id);
        const reattached = await submit("oidc/corp", {
          ...corp.expected,
          subject: "corp-sub-2",
          expectedVersion: (await account()).version,
        });
        assert.equal(reattached.statusCode, 200, reattached.body);
        await detach(partnerMethod.methodId, (await account()).version);
        assert.equal((await signInPartner()).headers.location, "/console/?authError=oidc/partner");
        await assertConsoleSignIn(multiApp, await signInCorp("corp-sub-2"), namedUser.id);
      },
    );
  },
);
