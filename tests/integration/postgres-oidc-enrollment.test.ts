import { waitFor, waitUntil } from "../helpers/wait-for.ts";
import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { startupFailureFields } from "../../apps/controller/src/api-startup.ts";
import { createOccLogger, emitOccLogEvent } from "../../apps/controller/src/logging.ts";
import {
  accountPrincipalId,
  assertConsoleSignIn,
  assertProviderAttached,
  authRowCounts,
  changeAccount,
  clientAddresses,
  consoleOrigin as origin,
  currentSession,
  defaultInstallSettings,
  fakeOidc,
  oidcSignIn,
  oidcUpgradeSettings,
  signedInHeaders,
} from "../helpers/production-sign-in.mjs";
import { cookieHeaderFromSetCookie } from "../helpers/auth-session.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import {
  preparePostgresSignInInstallation,
  type SignInApp,
} from "../helpers/postgres-sign-in-installation.ts";
import type { SignInSettings } from "../helpers/sign-in-chart.ts";

// Only upstream HTTP and passive Compute are fixtures. The callback, account
// transaction, native IAM, audit, session and Agent operations are production code.
test(
  "OIDC enrollment creates scoped accounts and preserves explicit identity links",
  requiresPostgres,
  async (t) => {
    let app: SignInApp;
    const clientId = "enrollment-client";
    const clientSecret = "enrollment-client-secret";
    const { pool, state, onboard, composeApp } = await preparePostgresSignInInstallation(
      t,
      () => [app],
      {
        email: "enrollment-recovery@example.test",
        password: "enrollment-user-password",
        secrets: {
          "occ-auth/secret": "oidc-enrollment-auth-secret-at-least-32-bytes",
          "occ-oidc-login/client-id": clientId,
          "occ-oidc-login/client-secret": clientSecret,
        },
        oidc: false,
      },
    );
    const idp = fakeOidc(t, { clientId, clientSecret });
    const address = clientAddresses("198.19");
    const { admin, roles, accounts } = await onboard({
      accounts: { existing: { email: "existing-enrollment@example.test" } },
      remoteAddress: address(),
    });
    const settings = oidcUpgradeSettings(admin.id);
    app = await composeApp(settings);
    let adminHeaders = await signedInHeaders(app, origin, admin, address());
    const namespace = await app.inject({
      method: "POST",
      url: "/namespaces",
      headers: adminHeaders,
      payload: { name: "Enrollment scope" },
    });
    assert.equal(namespace.statusCode, 201, namespace.body);
    const namespaceId = namespace.json().data.id;
    const groupId = "oidc-enrollment-members";
    await pool.query("INSERT INTO occ.iam_groups (id, name) VALUES ($1, $2)", [
      groupId,
      "OIDC enrollment members",
    ]);
    const policy = {
      admission: { groupsClaim: "groups", anyOf: ["members"] },
      createAccount: { enabled: true, role: { id: roles.admin.id, scope: { namespaceId } } },
      groupIds: [groupId],
    };
    await app.close();
    app = await composeApp({ ...settings, OCC_AUTH_OIDC_ENROLLMENT: JSON.stringify(policy) });
    adminHeaders = await signedInHeaders(app, origin, admin, address());
    const login = (subject: string, claims: Record<string, unknown> = {}) =>
      oidcSignIn(
        app,
        origin,
        idp,
        { subject, claims: { groups: ["members"], ...claims } },
        address(),
      );
    const grants = async (id: string) =>
      (
        await pool.query(
          "SELECT role_id, namespace_id, resource_kind, resource_id FROM occ.iam_access_bindings WHERE identity_subject_id = $1 ORDER BY id",
          [id],
        )
      ).rows;

    let memberId: string;
    let principalId: string;
    await t.test(
      "first login creates one account with a Namespace-scoped grant usable through Agent APIs",
      async () => {
        const before = await authRowCounts(pool);
        const { callback } = await login("new-member", {
          email: "new-enrollment@example.test",
          email_verified: true,
          name: "New member",
        });
        assert.equal(callback.headers.location, "/console/", callback.body);
        assert.equal(idp.authorizations.at(-1)?.scope, "openid email profile");
        const cookie = cookieHeaderFromSetCookie(callback.headers["set-cookie"]);
        const session = await currentSession(app, cookie);
        memberId = session.user.id;
        await assertConsoleSignIn(app, callback, memberId);
        principalId = await accountPrincipalId(pool, memberId);
        assert.deepEqual(await grants(principalId), [
          {
            role_id: roles.admin.id,
            namespace_id: namespaceId,
            resource_kind: null,
            resource_id: null,
          },
        ]);
        assert.equal((await authRowCounts(pool)).users, before.users + 1);
        const headers = { cookie, origin, "x-occ-session-key": session.sessionKey };
        const configuration = await app.inject({
          method: "POST",
          url: `/namespaces/${namespaceId}/configurations`,
          headers,
          payload: { kind: "agent", values: {} },
        });
        assert.equal(configuration.statusCode, 201, configuration.body);
        const agent = await app.inject({
          method: "POST",
          url: `/namespaces/${namespaceId}/agents`,
          headers,
          payload: {
            name: "Enrolled member Agent",
            configurationId: configuration.json().data.id,
            harnessAuth: null,
          },
        });
        assert.equal(agent.statusCode, 201, agent.body);
        const denied = await app.inject({
          method: "POST",
          url: "/namespaces",
          headers,
          payload: { name: "Outside the enrollment grant" },
        });
        assert.equal(denied.statusCode, 403, denied.body);
        const events = await waitFor("enrollment and attachment audits", async () => {
          const current = await state.transact((unit) => unit.audit.list());
          const hasEnrol = current.some(
            (event) =>
              event.action === "authentication.account.enrol" &&
              event.details?.userId === memberId &&
              Boolean(event.details?.policyId),
          );
          const hasAttach = current.some(
            (event) =>
              event.action === "authentication.method.attach" && event.details?.userId === memberId,
          );
          return hasEnrol && hasAttach ? current : undefined;
        });
        const enrolEvent = events.find(
          (event) =>
            event.action === "authentication.account.enrol" &&
            event.details?.userId === memberId &&
            event.details?.policyId,
        );
        assert.ok(enrolEvent);
        assert.equal(typeof enrolEvent.details?.providerId, "string");
        assert.ok(
          events.some(
            (event) =>
              event.action === "authentication.method.attach" &&
              event.details?.userId === memberId &&
              event.details?.providerId === enrolEvent.details?.providerId,
          ),
        );
      },
    );
    await t.test(
      "repeat login needs no profile and neither duplicates nor restores initial grants",
      async () => {
        const before = await authRowCounts(pool);
        await pool.query(
          "DELETE FROM occ.iam_access_bindings WHERE identity_subject_id = $1 AND role_id = $2",
          [principalId, roles.admin.id],
        );
        const priorGrants = await grants(principalId);
        // Once attached, the subject owns identity even if profile claims disappear,
        // change, or name an email already used by another account.
        for (const claims of [
          {},
          { email: "renamed-enrollment@example.test", email_verified: true },
          { email: accounts.existing.email, email_verified: true },
        ]) {
          await assertConsoleSignIn(app, (await login("new-member", claims)).callback, memberId);
          assert.equal(await accountPrincipalId(pool, memberId), principalId);
        }
        const after = await authRowCounts(pool);
        assert.equal(after.users, before.users);
        assert.equal(after.methods, before.methods);
        assert.deepEqual(await grants(principalId), priorGrants);
        assert.equal(
          (
            await pool.query(
              "SELECT count(*)::int AS n FROM occ.iam_group_memberships WHERE principal_id = $1 AND group_id = $2",
              [principalId, groupId],
            )
          ).rows[0].n,
          1,
        );
      },
    );
    await t.test("case-distinct subjects enroll and sign in as separate people", async () => {
      const before = await authRowCounts(pool);
      const people = [];
      for (const [subject, email] of [
        ["Case-sensitive-member", "case-upper@example.test"],
        ["case-sensitive-member", "case-lower@example.test"],
      ] as const) {
        const { callback } = await login(subject, { email, email_verified: true });
        assert.equal(callback.headers.location, "/console/", callback.body);
        const session = await currentSession(
          app,
          cookieHeaderFromSetCookie(callback.headers["set-cookie"]),
        );
        const userId = session.user.id;
        people.push({ subject, userId, principalId: await accountPrincipalId(pool, userId) });
      }
      assert.equal(new Set(people.map((person) => person.userId)).size, 2);
      assert.equal(new Set(people.map((person) => person.principalId)).size, 2);
      assert.equal((await authRowCounts(pool)).users, before.users + 2);
      // Repeat without profile claims so each persisted identity must resolve by
      // its exact subject; enrollment email cannot conceal a case-folded lookup.
      for (const person of people) {
        await assertConsoleSignIn(app, (await login(person.subject)).callback, person.userId);
        assert.equal(await accountPrincipalId(pool, person.userId), person.principalId);
      }
    });
    await t.test(
      "explicit attachment preserves the existing account and refuses missing admission",
      async () => {
        await assertProviderAttached(
          app,
          adminHeaders,
          accounts.existing.id,
          "oidc",
          "existing-member",
        );
        const principal = await accountPrincipalId(pool, accounts.existing.id);
        const before = await grants(principal);
        await assertConsoleSignIn(
          app,
          (await login("existing-member")).callback,
          accounts.existing.id,
        );
        assert.deepEqual(await grants(principal), before);
        const result = await login("existing-member", { groups: [] });
        assert.equal(result.callback.statusCode, 302);
        assert.match(result.callback.headers.location, /authError=oidc/);
      },
    );
    await t.test("invalid profiles and email collisions write no accounts", async () => {
      for (const claims of [
        { email: "unverified@example.test", email_verified: false },
        { email: "missing-verification@example.test" },
        { email: accounts.existing.email, email_verified: true },
        { alternate_email: "alternate@example.test", email_verified: true },
      ]) {
        const before = await authRowCounts(pool);
        const result = await login("conflicting-member", claims);
        assert.match(result.callback.headers.location, /authError=oidc/);
        assert.deepEqual(await authRowCounts(pool), before);
      }
    });
    await t.test("returning accounts survive a stricter email policy", async () => {
      await app.close();
      app = await composeApp({
        ...settings,
        OCC_AUTH_OIDC_ENROLLMENT: JSON.stringify({
          ...policy,
          createAccount: { ...policy.createAccount, requireVerifiedEmail: false },
        }),
      });
      const accounts = [];
      for (const verification of [false, undefined]) {
        const subject = `unverified-${verification}`;
        const email = `${subject}@example.test`;
        const result = await login(subject, { email, email_verified: verification });
        const { rows } = await pool.query(
          'SELECT id, email_verified FROM occ."user" WHERE email = $1',
          [email],
        );
        assert.equal(rows.length, 1);
        assert.equal(rows[0].email_verified, false);
        await assertConsoleSignIn(app, result.callback, rows[0].id);
        accounts.push({ subject, id: rows[0].id });
      }
      // Tightening creation policy must not reject existing identities or update
      // their stored verification, profile, or initial grants on returning login.
      await app.close();
      app = await composeApp({ ...settings, OCC_AUTH_OIDC_ENROLLMENT: JSON.stringify(policy) });
      for (const account of accounts) {
        const before = await authRowCounts(pool);
        const priorGrants = await grants(await accountPrincipalId(pool, account.id));
        for (const claims of [{}, { email_verified: "malformed" }]) {
          await assertConsoleSignIn(
            app,
            (await login(account.subject, claims)).callback,
            account.id,
          );
        }
        const after = await authRowCounts(pool);
        assert.equal(after.users, before.users);
        assert.equal(after.methods, before.methods);
        assert.deepEqual(await grants(await accountPrincipalId(pool, account.id)), priorGrants);
        assert.equal(
          (await pool.query('SELECT email_verified FROM occ."user" WHERE id = $1', [account.id]))
            .rows[0].email_verified,
          false,
        );
      }
      adminHeaders = await signedInHeaders(app, origin, admin, address());
    });
    await t.test("email policy and scope changes invalidate pending login attempts", async () => {
      const changes: { name: string; environment: Record<string, string> }[] = [
        {
          name: "email-policy",
          environment: {
            OCC_AUTH_OIDC_ENROLLMENT: JSON.stringify({
              ...policy,
              createAccount: { ...policy.createAccount, requireVerifiedEmail: false },
            }),
          },
        },
        {
          name: "scope-setting",
          environment: {
            OCC_AUTH_OIDC_ENROLLMENT: JSON.stringify(policy),
            OCC_AUTH_OIDC_SCOPES: "openid email",
          },
        },
      ];
      // A changed policy or scope setting cannot reinterpret a code issued for prior configuration.
      for (const change of changes) {
        const start = await app.inject({
          method: "POST",
          url: "/api/auth/providers/oidc/start",
          headers: { origin },
          remoteAddress: address(),
        });
        assert.equal(start.statusCode, 200);
        const url = start.json().data.url;
        const code = idp.authorize(url, {
          subject: `${change.name}-stale`,
          claims: {
            groups: "members",
            email: `stale-${change.name}@example.test`,
            email_verified: true,
          },
        });
        const before = await authRowCounts(pool);
        await app.close();
        app = await composeApp({ ...settings, ...change.environment });
        const callback = await app.inject({
          url: `/api/auth/providers/oidc/callback?state=${new URL(url).searchParams.get("state")}&code=${code}`,
          headers: { cookie: cookieHeaderFromSetCookie(start.headers["set-cookie"]) },
          remoteAddress: address(),
        });
        assert.match(callback.headers.location ?? "", /authError=oidc/, change.name);
        assert.deepEqual(await authRowCounts(pool), before, change.name);
        await app.close();
        app = await composeApp({ ...settings, OCC_AUTH_OIDC_ENROLLMENT: JSON.stringify(policy) });
      }
      adminHeaders = await signedInHeaders(app, origin, admin, address());
    });
    await t.test("disabled linked accounts remain disabled", async () => {
      assert.equal((await changeAccount(app, adminHeaders, memberId, "disable")).statusCode, 200);
      const result = await login("new-member", {
        email: "replacement@example.test",
        email_verified: true,
      });
      assert.match(result.callback.headers.location, /account-disabled/);
    });
    await t.test("concurrent first logins create one identity and one initial grant", async () => {
      const results = await Promise.all([
        login("concurrent-member", { email: "concurrent@example.test", email_verified: true }),
        login("concurrent-member", { email: "concurrent@example.test", email_verified: true }),
      ]);
      assert.ok(results.some(({ callback }) => !callback.headers.location.includes("authError")));
      const { rows } = await pool.query('SELECT id FROM occ."user" WHERE email = $1', [
        "concurrent@example.test",
      ]);
      assert.equal(rows.length, 1);
      assert.equal((await grants(await accountPrincipalId(pool, rows[0].id))).length, 1);
    });
    await t.test(
      "enrollment keeps the account, initial grant and membership during an audit failure",
      async (auditTest) => {
        const before = await authRowCounts(pool);
        const beforeBindings = (
          await pool.query("SELECT count(*)::int AS n FROM occ.iam_access_bindings")
        ).rows[0].n;
        const query = pg.Client.prototype.query;
        let corruptedActor: string | undefined;
        auditTest.mock.method(
          pg.Client.prototype,
          "query",
          function (this: pg.Client, sql: unknown, ...args: unknown[]) {
            // Cause the real audit constraint to reject the final enrollment write.
            if (
              corruptedActor === undefined &&
              typeof sql === "string" &&
              sql.includes("INSERT INTO occ.audit_events") &&
              Array.isArray(args[0]) &&
              args[0][4] === "authentication.group.enrol" &&
              String(args[0][9]).includes("audit-outage-member")
            ) {
              corruptedActor = String(args[0][3]);
              args[0] = ["invalid-audit-id", ...args[0].slice(1)];
            }
            return Reflect.apply(query, this, [sql, ...args]);
          },
        );
        const { callback } = await login("audit-outage-member", {
          email: "outage@example.test",
          email_verified: true,
        });
        assert.equal(callback.headers.location, "/console/");
        const cookie = cookieHeaderFromSetCookie(callback.headers["set-cookie"]);
        const session = await currentSession(app, cookie);
        const principal = await accountPrincipalId(pool, session.user.id);
        await waitUntil("rejected enrollment write", () => corruptedActor !== undefined);
        assert.equal(corruptedActor, principal);
        assert.equal((await authRowCounts(pool)).users, before.users + 1);
        assert.equal(
          (await pool.query("SELECT count(*)::int AS n FROM occ.iam_access_bindings")).rows[0].n,
          beforeBindings + 1,
        );
        assert.deepEqual(await grants(principal), [
          {
            role_id: roles.admin.id,
            namespace_id: namespaceId,
            resource_kind: null,
            resource_id: null,
          },
        ]);
        const memberships = await pool.query(
          "SELECT group_id FROM occ.iam_group_memberships WHERE principal_id = $1",
          [principal],
        );
        assert.deepEqual(memberships.rows, [{ group_id: groupId }]);
      },
    );
    await t.test("an account change after the login start invalidates that attempt", async () => {
      const start = await app.inject({
        method: "POST",
        url: "/api/auth/providers/oidc/start",
        headers: { origin },
        remoteAddress: address(),
      });
      assert.equal(start.statusCode, 200);
      const url = start.json().data.url;
      const code = idp.authorize(url, {
        subject: "existing-member",
        claims: { groups: ["members"] },
      });
      assert.equal(
        (await changeAccount(app, adminHeaders, accounts.existing.id, "revoke")).statusCode,
        200,
      );
      const callback = await app.inject({
        url: `/api/auth/providers/oidc/callback?state=${new URL(url).searchParams.get("state")}&code=${code}`,
        headers: { cookie: cookieHeaderFromSetCookie(start.headers["set-cookie"]) },
        remoteAddress: address(),
      });
      assert.match(callback.headers.location ?? "", /authError=oidc/);
      await assertConsoleSignIn(
        app,
        (await login("existing-member")).callback,
        accounts.existing.id,
      );
    });
    await t.test("a policy change after the login start invalidates that attempt", async () => {
      const start = await app.inject({
        method: "POST",
        url: "/api/auth/providers/oidc/start",
        headers: { origin },
        remoteAddress: address(),
      });
      assert.equal(start.statusCode, 200);
      const url = start.json().data.url;
      const code = idp.authorize(url, {
        subject: "policy-member",
        claims: { groups: ["members"], email: "policy@example.test", email_verified: true },
      });
      const before = await authRowCounts(pool);
      await app.close();
      app = await composeApp({
        ...settings,
        OCC_AUTH_OIDC_ENROLLMENT: JSON.stringify({
          ...policy,
          createAccount: { enabled: true, role: null },
        }),
      });
      const callback = await app.inject({
        url: `/api/auth/providers/oidc/callback?state=${new URL(url).searchParams.get("state")}&code=${code}`,
        headers: { cookie: cookieHeaderFromSetCookie(start.headers["set-cookie"]) },
        remoteAddress: address(),
      });
      assert.match(callback.headers.location ?? "", /authError=oidc/);
      assert.equal((await authRowCounts(pool)).users, before.users);
      const created = await login("policy-member", {
        email: "policy@example.test",
        email_verified: true,
      });
      const session = await currentSession(
        app,
        cookieHeaderFromSetCookie(created.callback.headers["set-cookie"]),
      );
      assert.ok(session);
      assert.deepEqual(await grants(await accountPrincipalId(pool, session.user.id)), []);
    });
    await t.test(
      "admission-only policy refuses unknown identities and malformed claims",
      async () => {
        await app.close();
        app = await composeApp({
          ...settings,
          OCC_AUTH_OIDC_ENROLLMENT: JSON.stringify({ admission: policy.admission, groupIds: [] }),
        });
        const before = await authRowCounts(pool);
        for (const groups of [undefined, 1, ["members", 1], ["Members"], []]) {
          assert.match(
            (await login("existing-member", { groups })).callback.headers.location,
            /authError=oidc/,
          );
        }
        assert.match(
          (
            await login("creation-disabled", {
              email: "creation-disabled@example.test",
              email_verified: true,
            })
          ).callback.headers.location,
          /authError=oidc/,
        );
        assert.deepEqual(await authRowCounts(pool), before);
        await assertConsoleSignIn(
          app,
          (await login("existing-member")).callback,
          accounts.existing.id,
        );
      },
    );
    await t.test(
      "initial Role scopes distinguish exact Installation access from all resources",
      async () => {
        for (const scope of ["installation", "all"]) {
          await app.close();
          app = await composeApp({
            ...settings,
            OCC_AUTH_OIDC_ENROLLMENT: JSON.stringify({
              ...policy,
              groupIds: [],
              createAccount: { enabled: true, role: { id: roles.admin.id, scope } },
            }),
          });
          const { callback } = await login(`scope-${scope}`, {
            email: `scope-${scope}@example.test`,
            email_verified: true,
          });
          const cookie = cookieHeaderFromSetCookie(callback.headers["set-cookie"]);
          const session = await currentSession(app, cookie);
          assert.ok(session);
          const headers = { cookie, origin, "x-occ-session-key": session.sessionKey };
          assert.equal((await app.inject({ url: "/installation", headers })).statusCode, 200);
          const resource = await app.inject({ url: `/namespaces/${namespaceId}`, headers });
          assert.equal(resource.statusCode, scope === "all" ? 200 : 403, resource.body);
        }
      },
    );
    await t.test("omitted Groups inherit defaults while explicit Groups replace them", async () => {
      const iamConfiguration = {
        defaultUserGroups: ["enrollment-default"],
        roles: [],
        roleBindings: [],
      };
      for (const [suffix, groupIds, expected] of [
        ["inherited", undefined, ["group_config_enrollment-default"]],
        ["empty", [], []],
        ["explicit", [groupId], [groupId]],
      ] as const) {
        await app.close();
        app = await composeApp(
          {
            ...settings,
            OCC_AUTH_OIDC_ENROLLMENT: JSON.stringify({
              admission: policy.admission,
              createAccount: { enabled: true, role: null },
              ...(groupIds === undefined ? {} : { groupIds }),
            }),
          },
          { iamConfiguration },
        );
        const { callback } = await login(`groups-${suffix}`, {
          email: `groups-${suffix}@example.test`,
          email_verified: true,
        });
        const session = await currentSession(
          app,
          cookieHeaderFromSetCookie(callback.headers["set-cookie"]),
        );
        assert.ok(session);
        const principal = await accountPrincipalId(pool, session.user.id);
        const memberships = await pool.query(
          "SELECT group_id FROM occ.iam_group_memberships WHERE principal_id = $1 ORDER BY group_id",
          [principal],
        );
        assert.deepEqual(
          memberships.rows.map((row) => row.group_id),
          expected,
        );
        assert.deepEqual(await grants(principal), []);
      }
    });
    await t.test("activation rejects missing Role, Namespace and Group references", async () => {
      const namespaceRole = await app.inject({
        method: "POST",
        url: `/namespaces/${namespaceId}/iam/roles`,
        headers: await signedInHeaders(app, origin, admin, address()),
        payload: {
          name: "Enrollment diagnostic Namespace Role",
          permissions: [{ action: "read", resourceKind: "agent" }],
        },
      });
      assert.equal(namespaceRole.statusCode, 201, namespaceRole.body);
      assert.equal(namespaceRole.json().data.namespaceId, namespaceId);
      await app.close();

      const enrollment = (id: string) =>
        JSON.stringify({ ...policy, createAccount: { enabled: true, role: { id, scope: "all" } } });
      const partnerSecret = "partner-enrollment-secret";
      async function assertInvalidRole(config: SignInSettings, roleId: string, setting: RegExp) {
        await assert.rejects(
          async () => {
            app = await composeApp(config);
          },
          (error: unknown) => {
            let output = "";
            const logger = createOccLogger({
              component: "occ-api",
              destination: {
                write(line: string) {
                  output += line;
                },
              },
            });
            // Project and sanitize the error from real PostgreSQL-backed API composition.
            emitOccLogEvent(logger, { event: "startup-error", ...startupFailureFields(error) });
            const event = JSON.parse(output);
            assert.equal(event.event, "startup-error");
            assert.equal(event.code, "OIDC_ENROLLMENT_ROLE_INVALID");
            assert.match(event.reason, /Installation-scoped Role/);
            assert.match(event.reason, setting);
            assert.ok(!output.includes(roleId));
            assert.ok(!output.includes(clientSecret));
            assert.ok(!output.includes(partnerSecret));
            return true;
          },
        );
      }

      for (const id of ["missing-role", namespaceRole.json().data.id]) {
        await assertInvalidRole(
          { ...settings, OCC_AUTH_OIDC_ENROLLMENT: enrollment(id) },
          id,
          /auth\.oidc\.enrollment\.createAccount\.role\.id/,
        );
      }

      // Both providers must start before we change only the second Role ID.
      const provider = (prefix: string, client: string, secret: string): SignInSettings => ({
        [`${prefix}_ISSUER`]: settings.OCC_AUTH_OIDC_ISSUER,
        [`${prefix}_AUTHORIZATION_URL`]: settings.OCC_AUTH_OIDC_AUTHORIZATION_URL,
        [`${prefix}_TOKEN_URL`]: settings.OCC_AUTH_OIDC_TOKEN_URL,
        [`${prefix}_JWKS_URL`]: settings.OCC_AUTH_OIDC_JWKS_URL,
        [`${prefix}_CLIENT_ID`]: client,
        [`${prefix}_CLIENT_SECRET`]: secret,
        [`${prefix}_ENROLLMENT`]: enrollment(roles.admin.id),
      });
      const named = {
        ...defaultInstallSettings,
        OCC_AGENT_NATIVE_ADMIN_ENABLED: "false",
        OCC_AUTH_RECOVERY_USER_ID: admin.id,
        OCC_AUTH_OIDC_PROVIDERS: "staff,partner-sso",
        ...provider("OCC_AUTH_OIDC_STAFF", clientId, clientSecret),
        ...provider("OCC_AUTH_OIDC_PARTNER_SSO", "partner-client", partnerSecret),
      };
      app = await composeApp(named);
      await app.close();
      const missingRole = "missing-partner-role";
      await assertInvalidRole(
        { ...named, OCC_AUTH_OIDC_PARTNER_SSO_ENROLLMENT: enrollment(missingRole) },
        missingRole,
        /createAccount\.role\.id in OCC_AUTH_OIDC_KEY_ENROLLMENT/,
      );

      for (const invalid of [
        { ...policy, groupIds: ["missing-group"] },
        {
          ...policy,
          createAccount: {
            enabled: true,
            role: { id: roles.admin.id, scope: { namespaceId: "missing-namespace" } },
          },
        },
      ]) {
        await assert.rejects(
          composeApp({ ...settings, OCC_AUTH_OIDC_ENROLLMENT: JSON.stringify(invalid) }),
          { name: "ScopeViolationError", message: /^Enrollment requires (?:an? )?existing / },
        );
      }
    });
  },
);
