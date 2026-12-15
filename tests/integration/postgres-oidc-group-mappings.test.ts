import assert from "node:assert/strict";
import test from "node:test";
import { oidcProviderId } from "../../apps/controller/src/auth/oidc.ts";
import {
  accountPrincipalId,
  assertConsoleSignIn,
  assertProviderAttached,
  changeAccount,
  clientAddresses,
  consoleOrigin as origin,
  currentSession,
  defaultInstallSettings,
  fakeOidc,
  fixtureOidcIssuer,
  oidcSignIn,
  oidcUpgradeSettings,
  signedInHeaders,
} from "../helpers/production-sign-in.mjs";
import { cookieHeaderFromSetCookie } from "../helpers/auth-session.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { readAccount } from "../helpers/postgres-sign-in-test-boundaries.ts";
import {
  preparePostgresSignInInstallation,
  type SignInApp,
} from "../helpers/postgres-sign-in-installation.ts";
import type { SignInSettings } from "../helpers/sign-in-chart.ts";
import { waitFor } from "../helpers/wait-for.ts";

// Only upstream HTTP and passive Compute are fixtures. The callback, account transaction,
// native IAM, configured Group bindings, audit and Namespace reads are production code.
test(
  "OIDC group mappings set configured Group memberships from the signed groups claim",
  requiresPostgres,
  async (t) => {
    let app: SignInApp;
    const clientId = "group-mapping-client";
    const clientSecret = "group-mapping-client-secret";
    const { pool, onboard, composeApp } = await preparePostgresSignInInstallation(t, () => [app], {
      email: "group-mapping-recovery@example.test",
      password: "group-mapping-recovery-password",
      secrets: {
        "occ-auth/secret": "oidc-group-mapping-auth-secret-at-least-32-bytes",
        "occ-oidc-login/client-id": clientId,
        "occ-oidc-login/client-secret": clientSecret,
      },
      oidc: false,
    });
    const idp = fakeOidc(t, { clientId, clientSecret });
    const providerId = oidcProviderId({ issuer: fixtureOidcIssuer.issuer, clientId });
    const address = clientAddresses("198.20");
    const { admin } = await onboard({ remoteAddress: address() });
    // The operator's Installation iam configuration owns the Groups and their Namespace
    // bindings. The OIDC policy only decides who is a member.
    const iamConfiguration = {
      roles: [{ id: "reader", permissions: ["namespace:read" as const] }],
      defaultUserGroups: [] as string[],
      roleBindings: [
        { group: "ui", role: "reader", scope: { namespace: "team-ui" } },
        { group: "backend", role: "reader", scope: { namespace: "team-backend" } },
        { group: "staff", role: "reader", scope: { namespace: "team-shared" } },
        { group: "eng", role: "reader", scope: { namespace: "team-shared" } },
      ],
    };
    const policy = {
      admission: { groupsClaim: "groups", anyOf: ["staff"] },
      createAccount: { enabled: true, role: null },
      groupIds: ["group_config_staff"],
      groupMappings: [
        // Both rules select group_config_eng.
        { claimValue: "team-ui", groupIds: ["group_config_eng", "group_config_ui"] },
        { claimValue: "team-backend", groupIds: ["group_config_backend", "group_config_eng"] },
      ],
    };
    const settings = oidcUpgradeSettings(admin.id);
    const compose = (
      enrollment: unknown,
      configuration: typeof iamConfiguration = iamConfiguration,
      base: SignInSettings = settings,
    ) =>
      composeApp(
        { ...base, OCC_AUTH_OIDC_ENROLLMENT: JSON.stringify(enrollment) },
        { iamConfiguration: configuration },
      );
    app = await compose(policy);
    const adminHeaders = await signedInHeaders(app, origin, admin, address());
    // Creating each Namespace applies the configured Group binding that names it.
    const namespaces: Record<string, string> = {};
    for (const name of ["team-ui", "team-backend", "team-shared"]) {
      const created = await app.inject({
        method: "POST",
        url: "/namespaces",
        headers: adminHeaders,
        payload: { name },
      });
      assert.equal(created.statusCode, 201, created.body);
      namespaces[name] = created.json().data.id;
    }

    type Person = { subject: string; userId: string; principalId: string };
    type Headers = Record<string, string>;
    const issuedAt = Math.floor(Date.now() / 1000) - 60;
    const login = (subject: string, groups: unknown, claims: Record<string, unknown> = {}) =>
      oidcSignIn(
        app,
        origin,
        idp,
        { subject, claims: { groups, iat: issuedAt, ...claims } },
        address(),
      );
    const signIn = async (
      person: Person,
      groups: unknown,
      iat = issuedAt + 2,
    ): Promise<Headers> => {
      const cookie = await assertConsoleSignIn(
        app,
        (await login(person.subject, groups, { iat })).callback,
        person.userId,
      );
      const session = await currentSession(app, cookie);
      return { cookie, origin, "x-occ-session-key": session.sessionKey };
    };
    const memberships = async (principalId: string) =>
      (
        await pool.query(
          "SELECT group_id FROM occ.iam_group_memberships WHERE principal_id = $1 ORDER BY group_id",
          [principalId],
        )
      ).rows.map((row) => row.group_id);
    const allMemberships = async () =>
      (
        await pool.query(
          "SELECT principal_id, group_id FROM occ.iam_group_memberships ORDER BY principal_id, group_id",
        )
      ).rows;
    // The membership audit events of one account, with the details that both events carry.
    const groupEvents = async (userId: string) =>
      (
        await pool.query(
          `SELECT action, jsonb_build_object(
             'userId', details->'userId', 'groupId', details->'groupId',
             'providerId', details->'providerId', 'subject', details->'subject',
             'policyId', details->'policyId') AS details
           FROM occ.audit_events
           WHERE action LIKE 'authentication.group.%' AND details->>'userId' = $1
           ORDER BY action, details->>'groupId', occurred_at`,
          [userId],
        )
      ).rows;
    // Each read is a real authorized API operation, so it uses the memberships current now.
    const reads = async (headers: Headers) => {
      const result: Record<string, number> = {};
      for (const [name, id] of Object.entries(namespaces)) {
        result[name] = (await app.inject({ url: `/namespaces/${id}`, headers })).statusCode;
      }
      return result;
    };

    const people = {} as Record<"alice" | "bob", Person>;
    const firstSessions = {} as Record<"alice" | "bob", Headers>;
    let policyId: string;
    await t.test(
      "first sign-in creates each account with the Groups its claim values select",
      async () => {
        for (const [name, groups] of [
          ["alice", ["staff", "team-ui", "team-backend"]],
          ["bob", ["staff", "team-ui"]],
        ] as const) {
          const { callback } = await login(name, groups, {
            email: `${name}@example.test`,
            email_verified: true,
          });
          assert.equal(callback.headers.location, "/console/", callback.body);
          const cookie = cookieHeaderFromSetCookie(callback.headers["set-cookie"]);
          const session = await currentSession(app, cookie);
          const userId = session.user.id;
          people[name] = {
            subject: name,
            userId,
            principalId: await accountPrincipalId(pool, userId),
          };
          firstSessions[name] = { cookie, origin, "x-occ-session-key": session.sessionKey };
        }
        // The account and its matched memberships exist after the one enrollment callback.
        assert.deepEqual(await memberships(people.alice.principalId), [
          "group_config_backend",
          "group_config_eng",
          "group_config_staff",
          "group_config_ui",
        ]);
        assert.deepEqual(await memberships(people.bob.principalId), [
          "group_config_eng",
          "group_config_staff",
          "group_config_ui",
        ]);
        assert.deepEqual(await reads(firstSessions.alice), {
          "team-ui": 200,
          "team-backend": 200,
          "team-shared": 200,
        });
        // Bob's claim has no team-backend value, so the backend binding does not reach him.
        assert.deepEqual(await reads(firstSessions.bob), {
          "team-ui": 200,
          "team-backend": 403,
          "team-shared": 200,
        });
        const enrol = await waitFor("Alice's enrollment audit", async () => {
          const events = await groupEvents(people.alice.userId);
          return events.length === 4 ? events : undefined;
        });
        policyId = enrol[0].details.policyId;
        assert.equal(typeof policyId, "string");
        assert.deepEqual(
          enrol.map(({ action, details }) => [action, details]),
          ["group_config_backend", "group_config_eng", "group_config_staff", "group_config_ui"].map(
            (groupId) => [
              "authentication.group.enrol",
              { userId: people.alice.userId, groupId, providerId, subject: "alice", policyId },
            ],
          ),
        );
      },
    );

    await t.test(
      "a later sign-in removes the mapped membership the claim no longer selects",
      async () => {
        const current = await signIn(people.alice, ["staff", "team-ui"]);
        // Authorization loads memberships for each operation, so the session Alice opened
        // before the change loses the backend Namespace as well.
        for (const headers of [firstSessions.alice, current]) {
          assert.deepEqual(await reads(headers), {
            "team-ui": 200,
            "team-backend": 403,
            "team-shared": 200,
          });
        }
        // The groupIds Group has another source than the rules and stays. The team-ui rule
        // still selects group_config_eng, so losing team-backend does not remove it.
        assert.deepEqual(await memberships(people.alice.principalId), [
          "group_config_eng",
          "group_config_staff",
          "group_config_ui",
        ]);
        const removals = await waitFor("Alice's removal audit", async () => {
          const events = (await groupEvents(people.alice.userId)).filter(
            ({ action }) => action === "authentication.group.unenrol",
          );
          return events.length > 0 ? events : undefined;
        });
        assert.equal(removals.length, 1);
        assert.deepEqual(removals[0].details, {
          userId: people.alice.userId,
          groupId: "group_config_backend",
          providerId,
          subject: "alice",
          policyId,
        });
      },
    );

    await t.test("older tokens and ties cannot restore a removed grant", async () => {
      const before = await groupEvents(people.alice.userId);
      const both = ["staff", "team-ui", "team-backend"];
      // The provider issued these tokens before or at the removal. They arrive after it.
      for (const iat of [issuedAt + 1, issuedAt + 2]) {
        const session = await signIn(people.alice, both, iat);
        assert.equal((await reads(session))["team-backend"], 403);
        assert.equal((await reads(firstSessions.alice))["team-backend"], 403);
      }
      // An older snapshot must not remove a current grant either.
      await signIn(people.alice, ["staff"], issuedAt + 1);
      assert.equal((await reads(firstSessions.alice))["team-ui"], 200);
      assert.deepEqual(await groupEvents(people.alice.userId), before);

      // Even a newer token that changes no memberships supersedes intermediate claims.
      await signIn(people.alice, ["staff", "team-ui"], issuedAt + 2.5);
      await signIn(people.alice, both, issuedAt + 2.25);
      assert.deepEqual(await groupEvents(people.alice.userId), before);

      // A newer token can grant again. At the same issuance time, removal wins.
      await signIn(people.alice, both, issuedAt + 3);
      assert.equal((await reads(firstSessions.alice))["team-backend"], 200);
      await signIn(people.alice, ["staff", "team-ui"], issuedAt + 3);
      assert.equal((await reads(firstSessions.alice))["team-backend"], 403);
    });

    await t.test("attached subjects share the account's ordering for one provider", async () => {
      const alice = people.alice;
      const alternate = { ...alice, subject: "alice-alternate" };
      await assertProviderAttached(app, adminHeaders, alice.userId, "oidc", alternate.subject);

      // A new method has no history of its own. The previous removal still applies.
      const both = ["staff", "team-ui", "team-backend"];
      const first = await signIn(alternate, both, issuedAt + 2);
      assert.equal((await reads(first))["team-backend"], 403);

      // Keep a session open while the other subject revokes access.
      const existing = await signIn(alice, both, issuedAt + 4);
      assert.equal((await reads(existing))["team-backend"], 200);
      await signIn(alternate, ["staff", "team-ui"], issuedAt + 6);
      assert.equal((await reads(existing))["team-backend"], 403);

      const before = await groupEvents(alice.userId);
      for (const iat of [issuedAt + 5, issuedAt + 6]) {
        const delayed = await signIn(alice, both, iat);
        for (const headers of [existing, delayed]) {
          assert.deepEqual(await reads(headers), {
            "team-ui": 200,
            "team-backend": 403,
            "team-shared": 200,
          });
        }
      }
      assert.deepEqual(await groupEvents(alice.userId), before);

      // A fresh claim from either subject can grant access. An older one cannot revoke it.
      await signIn(alice, both, issuedAt + 8);
      await signIn(alternate, ["staff"], issuedAt + 7);
      assert.equal((await reads(existing))["team-backend"], 200);

      // Replacing both methods ends sessions but must preserve the account's last removal.
      await signIn(alternate, ["staff"], issuedAt + 10);
      const account = await readAccount(app, adminHeaders, alice.userId);
      const methods = account.methods.filter((item) => item.providerId === providerId);
      assert.equal(methods.length, 2);
      for (const method of methods) {
        const detached = await changeAccount(
          app,
          adminHeaders,
          alice.userId,
          `methods/${method.methodId}/detach`,
        );
        assert.equal(detached.statusCode, 200, detached.body);
      }
      await assertProviderAttached(app, adminHeaders, alice.userId, "oidc", alice.subject);
      const reattached = await signIn(alice, both, issuedAt + 9);
      assert.equal((await reads(reattached))["team-backend"], 403);
    });

    await t.test("refused sign-ins change no membership", async () => {
      const before = await allMemberships();
      const events = await groupEvents(people.bob.userId);
      // Each claim would change Bob's mapped memberships if the callback applied it:
      // a missing claim, malformed values, and values that fail admission (no staff).
      for (const groups of [undefined, 1, ["staff", 1], ["team-ui", "team-backend"]]) {
        const { callback } = await login(people.bob.subject, groups);
        assert.match(callback.headers.location, /authError=oidc/, JSON.stringify(groups));
      }
      assert.deepEqual(await allMemberships(), before);
      assert.deepEqual(await groupEvents(people.bob.userId), events);
    });

    await t.test(
      "an admitted person who matches no rule keeps only the groupIds Groups",
      async () => {
        // Matching is exact and case-sensitive, so "Team-UI" does not select the team-ui rule.
        // Bob loses both Groups of that rule.
        const headers = await signIn(people.bob, ["staff", "Team-UI"]);
        assert.deepEqual(await memberships(people.bob.principalId), ["group_config_staff"]);
        assert.deepEqual(await reads(headers), {
          "team-ui": 403,
          "team-backend": 403,
          "team-shared": 200,
        });
      },
    );

    await t.test("a disabled account keeps its memberships", async () => {
      assert.equal(
        (await changeAccount(app, adminHeaders, people.bob.userId, "disable")).statusCode,
        200,
      );
      // The claim would add the backend Group, but a disabled account is refused first.
      const before = await allMemberships();
      const { callback } = await login(people.bob.subject, ["staff", "team-backend"]);
      assert.match(callback.headers.location, /account-disabled/);
      assert.deepEqual(await allMemberships(), before);
    });

    await t.test("SCIM status reports Group assignment for rules without groupIds", async () => {
      // Without groupIds, only the rules make sign-in assign Groups, which a SCIM operator
      // must know before choosing who owns memberships.
      await app.close();
      app = await compose({ ...policy, groupIds: [] });
      const status = await app.inject({
        url: "/api/auth/scim",
        headers: await signedInHeaders(app, origin, admin, address()),
      });
      assert.equal(status.statusCode, 200, status.body);
      assert.deepEqual(status.json().data.oidc.enrollment, {
        createAccount: true,
        assignGroups: true,
      });
    });

    await t.test("startup refuses rules for unconfigured or shared Groups", async () => {
      await app.close();
      // Sign-in deletes mapped memberships, which PostgreSQL allows only in configured Groups.
      // An Installation Group that exists without the configured prefix is refused like an
      // unknown one.
      await pool.query("INSERT INTO occ.iam_groups (id, name) VALUES ('ops', 'ops')");
      for (const groupId of ["group_config_ops", "ops"]) {
        await assert.rejects(
          compose({ ...policy, groupMappings: [{ claimValue: "team-ops", groupIds: [groupId] }] }),
          {
            name: "ScopeViolationError",
            message: /^Enrollment groupMappings require configured Installation Groups\.$/,
          },
          groupId,
        );
      }
      const shared = /groupMappings cannot name a Group from groupIds or iam\.defaultUserGroups/;
      await assert.rejects(
        compose({ ...policy, groupIds: ["group_config_staff", "group_config_ui"] }),
        { message: shared },
      );
      // Explicit groupIds leave the default Groups out of enrollment, but a default Group
      // still gets members at account creation, so it cannot also be a mapped Group.
      await assert.rejects(
        compose(policy, { ...iamConfiguration, defaultUserGroups: ["backend"] }),
        { message: shared },
      );

      // Each provider's sign-in sets the members of its mapped Groups, so another provider
      // can neither map one nor assign it through groupIds.
      const rule = (groupId: string) => ({
        groupMappings: [{ claimValue: "team-ui", groupIds: [groupId] }],
      });
      const provider = (prefix: string, client: string, secret: string, enrollment: object) => ({
        [`${prefix}_ISSUER`]: settings.OCC_AUTH_OIDC_ISSUER,
        [`${prefix}_AUTHORIZATION_URL`]: settings.OCC_AUTH_OIDC_AUTHORIZATION_URL,
        [`${prefix}_TOKEN_URL`]: settings.OCC_AUTH_OIDC_TOKEN_URL,
        [`${prefix}_JWKS_URL`]: settings.OCC_AUTH_OIDC_JWKS_URL,
        [`${prefix}_CLIENT_ID`]: client,
        [`${prefix}_CLIENT_SECRET`]: secret,
        [`${prefix}_ENROLLMENT`]: JSON.stringify({ ...policy, ...enrollment }),
      });
      const named = (partner: object): SignInSettings => ({
        ...defaultInstallSettings,
        OCC_AGENT_NATIVE_ADMIN_ENABLED: "false",
        OCC_AUTH_RECOVERY_USER_ID: admin.id,
        OCC_AUTH_OIDC_PROVIDERS: "corp,partner",
        ...provider("OCC_AUTH_OIDC_CORP", clientId, clientSecret, rule("group_config_ui")),
        ...provider("OCC_AUTH_OIDC_PARTNER", "partner-client", "partner-secret", partner),
      });
      // Distinct mapped Groups start, so the refusals below come only from the shared Group.
      app = await composeApp(named(rule("group_config_backend")), { iamConfiguration });
      await app.close();
      await assert.rejects(composeApp(named(rule("group_config_ui")), { iamConfiguration }), {
        message: /^OIDC enrollment groupMappings name Group group_config_ui in two providers\.$/,
      });
      // A partner sign-in would add the Group that a corp sign-in without team-ui removes.
      await assert.rejects(
        composeApp(named({ groupIds: ["group_config_ui"], groupMappings: [] }), {
          iamConfiguration,
        }),
        {
          message:
            /^OIDC enrollment groupMappings name Group group_config_ui from another provider's groupIds\.$/,
        },
      );
    });
  },
);
