import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { verifyIdToken } from "../../apps/controller/src/auth/id-token.ts";
import { cookieHeaderFromSetCookie } from "../../packages/utils/src/http.ts";
import { assertApiError } from "../helpers/api-error.ts";
import { providerInstanceId } from "../helpers/human-login-transport.ts";
import { composeProduction } from "../helpers/password-hasher.ts";
import { databaseUrl, requiresPostgres } from "../helpers/postgres-database.mjs";
import { preparePostgresSignInInstallation } from "../helpers/postgres-sign-in-installation.ts";
import {
  accountPrincipalId,
  attachOidc,
  injectLocalhost,
  integer,
  namedOidcProviders,
  parseAuthResponse,
  record,
  recordData,
  response,
  signedInHeaders,
  text,
  type InjectedResponse,
  type SignInApp,
  type SessionHeaders,
} from "../helpers/postgres-sign-in-test-boundaries.ts";
import {
  authRowCounts,
  clientAddresses,
  consoleOrigin as origin,
  currentSession,
  defaultInstallSettings,
  googleUpgradeSettings,
  loginDenialCount,
  productionSignInConfiguration,
  sessionCookieName,
} from "../helpers/production-sign-in.mjs";
import { waitFor } from "../helpers/wait-for.ts";

const corpIssuer = Object.freeze({
  issuer: "https://corp.idp.example.test/",
  authorizationUrl: "https://corp.idp.example.test/authorize",
  tokenUrl: "https://corp.idp.example.test/oauth/token",
  jwksUrl: "https://corp.idp.example.test/.well-known/jwks.json",
});
const partnerIssuer = Object.freeze({
  issuer: "https://partner.idp.example.test",
  authorizationUrl: "https://partner.idp.example.test/authorize",
  tokenUrl: "https://partner.idp.example.test/token",
  jwksUrl: "https://partner.idp.example.test/jwks",
});

const hostSessionCookieName = "__Host-openclaw_occ.session_token";

function setCookieValues(res: InjectedResponse): string[] {
  return [res.headers["set-cookie"] ?? []].flat();
}

function assertRefused(callback: InjectedResponse, route: string, label = route) {
  assert.equal(callback.statusCode, 302, label);
  assert.equal(callback.headers.location, `/console/?authError=${route}`, label);
  const cookies = String(callback.headers["set-cookie"] ?? "");
  assert.ok(
    !cookies.includes(sessionCookieName) && !cookies.includes(hostSessionCookieName),
    label,
  );
}

function responseData(label: string, res: Pick<InjectedResponse, "json">) {
  return recordData(parseAuthResponse(label, res));
}

test(
  "PostgreSQL multi-provider OIDC isolates identities, routes, enrollment, and cross-provider attempts",
  requiresPostgres,
  async (t) => {
    let app: SignInApp | undefined;
    const activeApp = () => {
      assert.ok(app, "the controller is running");
      return app;
    };
    const corpClientSecret = "multi-corp-secret";
    const { corp, partner } = namedOidcProviders(t, {
      corp: { issuer: corpIssuer, clientId: "multi-corp-client", clientSecret: corpClientSecret },
      partner: {
        issuer: partnerIssuer,
        clientId: "multi-partner-client",
        clientSecret: "multi-partner-secret",
      },
    });
    const corpBinding = { key: "corp", ...corp.expected };
    const partnerBinding = { key: "partner", ...partner.expected };
    const corpProviderId = providerInstanceId("oidc", corp.identity);
    const partnerProviderId = providerInstanceId("oidc", partner.identity);
    const secrets = {
      "occ-auth/secret": "multi-oidc-auth-test-secret-at-least-32-bytes",
      ...corp.secrets,
      ...partner.secrets,
      "occ-google-login/client-id": "multi-oidc.apps.googleusercontent.com",
      "occ-google-login/client-secret": "multi-oidc-google-secret",
    };
    const { pool, state, onboard, composeApp } = await preparePostgresSignInInstallation(
      t,
      () => [app],
      {
        email: "multi-oidc-recovery@example.test",
        password: "multi-oidc-member-password",
        secrets,
      },
    );

    const address = clientAddresses("198.24");
    const {
      admin,
      roles,
      accounts: { alice, bob, dual },
    } = await onboard({
      remoteAddress: address(),
      accounts: {
        alice: { email: "multi-alice@example.test" },
        bob: { email: "multi-bob@example.test" },
        dual: { email: "multi-dual@example.test" },
      },
    });

    const allNamed = {
      ...defaultInstallSettings,
      OCC_AGENT_NATIVE_ADMIN_ENABLED: "false",
      OCC_AUTH_RECOVERY_USER_ID: admin.id,
      OCC_AUTH_OIDC_PROVIDERS: "corp,partner",
      ...corp.settings,
      ...partner.settings,
      OCC_AUTH_OIDC_CORP_DISPLAY_NAME: "Corp SSO",
    };
    async function restart(overrides: Record<string, string> = {}) {
      await app?.close();
      app = undefined;
      app = await composeApp({
        ...allNamed,
        OCC_AUTH_OIDC_CORP_LEGACY_CALLBACK: "true",
        ...overrides,
      });
    }

    async function stateCounts() {
      const auth = record(await authRowCounts(pool));
      const counts = (
        await pool.query<{ attempts: unknown; bindings: unknown }>(
          `SELECT (SELECT count(*)::int FROM occ.human_authentication_attempts) AS attempts,
                (SELECT count(*)::int FROM occ.iam_access_bindings) AS bindings`,
        )
      ).rows[0];
      return {
        users: integer(auth.users),
        methods: integer(auth.methods),
        sessions: integer(auth.sessions),
        attempts: integer(counts?.attempts),
        bindings: integer(counts?.bindings),
      };
    }
    const denials = () => loginDenialCount(state, "EXTERNAL_IDENTITY_REJECTED", "oidc");
    async function waitForLoginAudits(description: string, attemptIds: readonly string[]) {
      return waitFor(description, async () => {
        const events = await state.transact((unit) => unit.audit.list());
        return attemptIds.every((attemptId) =>
          events.some(
            (event) =>
              event.action === "authentication.login" && event.details?.attemptId === attemptId,
          ),
        )
          ? events
          : undefined;
      });
    }

    async function signIn(
      route: string,
      provider: typeof corp,
      authorization: { subject: string; claims?: Record<string, unknown> },
    ) {
      const attempt = await provider.start(activeApp(), route, authorization, address());
      return { attemptId: attempt.attemptId, callback: await attempt.callback(activeApp()) };
    }

    async function createNamespace(headers: SessionHeaders, name: string) {
      const created = await injectLocalhost(activeApp(), "POST", "/namespaces", {
        headers,
        body: { name },
      });
      assert.equal(created.statusCode, 201, created.body);
      return text(responseData("create namespace", created).id);
    }

    async function sessionFor(callback: InjectedResponse) {
      assert.equal(callback.statusCode, 302);
      assert.equal(callback.headers.location, "/console/");
      const cookie = cookieHeaderFromSetCookie(callback.headers["set-cookie"]);
      assert.ok(cookie.length > 0, "callback issued cookies");
      const session = record(await currentSession(activeApp(), cookie));
      const userId = text(record(session.user).id);
      const headers = { cookie, origin, "x-occ-session-key": text(session.sessionKey) };
      return { userId, headers };
    }

    async function assertNamespaceAccess(
      headers: Record<string, string>,
      allowed: string,
      sibling: string,
    ) {
      const read = (id: string) => activeApp().inject({ url: `/namespaces/${id}`, headers });
      assert.equal((await read(allowed)).statusCode, 200, "allowed Namespace");
      assert.equal((await read(sibling)).statusCode, 403, "sibling Namespace");
    }

    await t.test(
      "discovery, routing, unknown/legacy-route refusals, and all-named host-only-exchange",
      async () => {
        const discover = async () =>
          responseData(
            "provider discovery",
            response(await activeApp().inject({ url: "/api/auth/providers" })),
          );
        const corpSignIn = { label: "Corp SSO", authorizationUrl: corpIssuer.authorizationUrl };
        const partnerEntry = {
          key: "partner",
          route: "oidc/partner",
          label: "partner",
          authorizationUrl: partnerIssuer.authorizationUrl,
        };
        async function assertRouteClosed(route: string) {
          const path = `/api/auth/providers/${route}`;
          const start = await injectLocalhost(activeApp(), "POST", `${path}/start`, {
            remoteAddress: address(),
            headers: { origin },
          });
          assert.equal(start.statusCode, 403, `start ${route}`);
          const callback = await injectLocalhost(
            activeApp(),
            "GET",
            `${path}/callback?state=${"s".repeat(43)}&code=bad-code`,
            {
              remoteAddress: address(),
              headers: { cookie: `__Host-occ_login_attempt=${"b".repeat(43)}` },
            },
          );
          assertRefused(callback, route);
          const result = await injectLocalhost(activeApp(), "POST", `${path}/result`, {
            remoteAddress: address(),
            headers: { origin },
            body: { attemptId: "a".repeat(43) },
          });
          assert.equal(result.statusCode, 403, `result ${route}`);
        }

        await restart();
        assert.deepEqual(await discover(), {
          google: false,
          oidc: true,
          oidcSignIn: corpSignIn,
          oidcProviders: [{ key: "corp", route: "oidc", ...corpSignIn }, partnerEntry],
          password: true,
          sessionBinding: true,
        });

        const adminHeaders = await signedInHeaders(activeApp(), origin, admin, address());
        const before = await stateCounts();
        // Neither an unknown key nor the named alias of a legacy callback accepts sign-in.
        await assertRouteClosed("oidc/unknown");
        await assertRouteClosed("oidc/corp");
        const unknownAttach = await attachOidc(activeApp(), adminHeaders, alice.id, "sub-x", {
          ...partner.expected,
          key: "unknown",
        });
        assertApiError(unknownAttach, 409, "RESOURCE_CONFLICT");
        assert.deepEqual(await stateCounts(), before, "refused routes wrote zero state");

        // Switch to all-named mode (no legacyCallback) with host-only-exchange enabled.
        await activeApp().close();
        app = undefined;
        const hostOnly = {
          domain: "agents.oce.example.internal",
          sessionMode: "host-only-exchange",
        } as const;
        const config = await productionSignInConfiguration(t, {
          databaseUrl,
          settings: allNamed,
          secrets,
        });
        app = await composeProduction({ ...config, nativeAdmin: { ...hostOnly, enabled: true } });
        assert.deepEqual(await discover(), {
          google: false,
          oidc: false,
          oidcProviders: [{ key: "corp", route: "oidc/corp", ...corpSignIn }, partnerEntry],
          password: true,
          sessionBinding: true,
        });

        // In all-named mode, legacy /oidc routes and legacy attach fail closed with zero state written.
        const allNamedAdminHeaders = await signedInHeaders(activeApp(), origin, admin, address());
        const beforeLegacyRefusal = await stateCounts();
        await assertRouteClosed("oidc");
        assertApiError(
          await attachOidc(activeApp(), allNamedAdminHeaders, alice.id, "legacy-refused"),
          409,
          "RESOURCE_CONFLICT",
        );
        assert.deepEqual(await stateCounts(), beforeLegacyRefusal);

        // Signing in via named provider under host-only-exchange issues a host-only session cookie.
        assert.equal(
          (
            await attachOidc(
              activeApp(),
              allNamedAdminHeaders,
              bob.id,
              "shared-sub-001",
              partnerBinding,
            )
          ).statusCode,
          200,
        );
        const { callback } = await signIn("oidc/partner", partner, { subject: "shared-sub-001" });
        const hostOnlyCookie = setCookieValues(callback).find(
          (cookie) =>
            cookie.startsWith(`${hostSessionCookieName}=`) && !/Max-Age=0(?:;|$)/i.test(cookie),
        );
        assert.ok(hostOnlyCookie, "host-only-exchange issues a host-only session cookie");
        assert.doesNotMatch(hostOnlyCookie, /; Domain=/i);
        assert.equal((await sessionFor(callback)).userId, bob.id);

        // Host-only exchange must reject Google even when native admin access is disabled.
        const withGoogle = await productionSignInConfiguration(t, {
          databaseUrl,
          settings: { ...allNamed, ...googleUpgradeSettings(admin.id) },
          secrets,
        });
        await assert.rejects(
          composeProduction({ ...withGoogle, nativeAdmin: { ...hostOnly, enabled: false } }),
          /Host-only exchange requires guarded OIDC sign-in without Google/,
        );
      },
    );

    await t.test(
      "same sub across providers stays isolated and explicit multi-attachment yields identical RBAC",
      async () => {
        await restart();
        const adminHeaders = await signedInHeaders(activeApp(), origin, admin, address());

        // Attach the exact same subject string to alice (corp) and bob (already attached on partner).
        assert.equal(
          (await attachOidc(activeApp(), adminHeaders, alice.id, "shared-sub-001", corpBinding))
            .statusCode,
          200,
        );
        const aliceSignIn = await signIn("oidc", corp, { subject: "shared-sub-001" });
        assert.equal((await sessionFor(aliceSignIn.callback)).userId, alice.id);
        const bobSignIn = await signIn("oidc/partner", partner, { subject: "shared-sub-001" });
        assert.equal((await sessionFor(bobSignIn.callback)).userId, bob.id);

        // Both success and denial must identify the issuer and client when subjects coincide.
        const deniedSubject = "shared-unattached-sub";
        const corpDenied = await signIn("oidc", corp, { subject: deniedSubject });
        const partnerDenied = await signIn("oidc/partner", partner, { subject: deniedSubject });
        assertRefused(corpDenied.callback, "oidc");
        assertRefused(partnerDenied.callback, "oidc/partner");
        const expectedLogins = [
          [aliceSignIn, "success", "shared-sub-001", corpProviderId],
          [bobSignIn, "success", "shared-sub-001", partnerProviderId],
          [corpDenied, "denied", deniedSubject, corpProviderId],
          [partnerDenied, "denied", deniedSubject, partnerProviderId],
        ] as const;
        const audit = await waitForLoginAudits(
          "multi-provider login audit events",
          expectedLogins.map(([attempt]) => attempt.attemptId),
        );
        for (const [attempt, outcome, subject, providerId] of expectedLogins) {
          const matches = audit.filter(
            (event) =>
              event.action === "authentication.login" &&
              event.details?.attemptId === attempt.attemptId,
          );
          assert.equal(matches.length, 1);
          const [event] = matches;
          assert.equal(event?.outcome, outcome);
          assert.equal(event?.details?.provider, "oidc");
          assert.equal(event?.details?.providerId, providerId);
          assert.equal(event?.details?.subject, subject);
        }

        const alicePrincipal = await accountPrincipalId(pool, alice.id);
        const bobPrincipal = await accountPrincipalId(pool, bob.id);
        assert.notEqual(alice.id, bob.id);
        assert.notEqual(alicePrincipal, bobPrincipal);

        // Explicit admin multi-attachment: attach both corp and partner to dual with a scoped read grant.
        const nsAllowed = await createNamespace(adminHeaders, "Multi OIDC allowed");
        const nsSibling = await createNamespace(adminHeaders, "Multi OIDC sibling");
        const dualPrincipal = await accountPrincipalId(pool, dual.id);
        const nsReaderRole = `role_multi_ns_read_${randomUUID()}`;
        await pool.query(
          "INSERT INTO occ.iam_roles (id, namespace_id, name, permissions) VALUES ($1, $2, 'Namespace reader', $3::jsonb)",
          [
            nsReaderRole,
            nsAllowed,
            JSON.stringify([{ action: "read", resourceKind: "namespace" }]),
          ],
        );
        await pool.query(
          "INSERT INTO occ.iam_access_bindings (id, namespace_id, identity_subject_id, role_id, resource_kind, resource_id) VALUES ($1, $2, $3, $4, 'namespace', $2)",
          [randomUUID(), nsAllowed, dualPrincipal, nsReaderRole],
        );

        assert.equal(
          (await attachOidc(activeApp(), adminHeaders, dual.id, "dual-corp-sub", corpBinding))
            .statusCode,
          200,
        );
        assert.equal(
          (await attachOidc(activeApp(), adminHeaders, dual.id, "dual-partner-sub", partnerBinding))
            .statusCode,
          200,
        );

        const dualMethods = (
          await pool.query<{ provider_id: unknown; account_id: unknown }>(
            "SELECT provider_id, account_id FROM occ.account WHERE user_id = $1 AND identity_only ORDER BY provider_id",
            [dual.id],
          )
        ).rows.map((row) => [text(row.provider_id), text(row.account_id)]);
        const expectedDualMethods: [string, string][] = [
          [corpProviderId, "dual-corp-sub"],
          [partnerProviderId, "dual-partner-sub"],
        ];
        expectedDualMethods.sort(([left], [right]) => left.localeCompare(right));
        assert.deepEqual(dualMethods, expectedDualMethods);

        for (const [route, provider, subject] of [
          ["oidc", corp, "dual-corp-sub"],
          ["oidc/partner", partner, "dual-partner-sub"],
        ] as const) {
          const { callback } = await signIn(route, provider, { subject });
          const { userId, headers } = await sessionFor(callback);
          assert.equal(userId, dual.id, route);
          assert.equal(await accountPrincipalId(pool, userId), dualPrincipal, route);
          await assertNamespaceAccess(headers, nsAllowed, nsSibling);

          // Neither sign-in method grants Installation administration.
          assert.equal(
            (
              await activeApp().inject({
                method: "POST",
                url: "/namespaces",
                headers,
                payload: { name: "Denied admin create" },
              })
            ).statusCode,
            403,
            `${route} admin create denied`,
          );
          assert.equal(
            (await activeApp().inject({ url: "/api/auth/recovery", headers })).statusCode,
            403,
            `${route} admin recovery denied`,
          );
        }
      },
    );

    await t.test(
      "independent per-provider enrollment isolates claims, roles, groups, and email collisions",
      async () => {
        const adminHeaders = await signedInHeaders(activeApp(), origin, admin, address());
        const nsCorp = await createNamespace(adminHeaders, "Corp enrollment scope");
        const nsPartner = await createNamespace(adminHeaders, "Partner enrollment scope");
        const groupCorp = "multi-oidc-corp-group";
        const groupPartner = "multi-oidc-partner-group";
        await pool.query("INSERT INTO occ.iam_groups (id, name) VALUES ($1, $2), ($3, $4)", [
          groupCorp,
          "Corp Employees",
          groupPartner,
          "Partner Teams",
        ]);
        const corpEnrollment = {
          OCC_AUTH_OIDC_CORP_ENROLLMENT: JSON.stringify({
            admission: { groupsClaim: "groups", anyOf: ["employees"] },
            createAccount: {
              enabled: true,
              role: { id: roles.admin.id, scope: { namespaceId: nsCorp } },
            },
            groupIds: [groupCorp],
          }),
        };
        await restart({
          ...corpEnrollment,
          OCC_AUTH_OIDC_PARTNER_ENROLLMENT: JSON.stringify({
            admission: { groupsClaim: "teams", anyOf: ["partners"] },
            createAccount: {
              enabled: true,
              role: { id: roles.admin.id, scope: { namespaceId: nsPartner } },
            },
            groupIds: [groupPartner],
          }),
        });

        const memberships = async (principalId: string) =>
          (
            await pool.query<{ group_id: unknown }>(
              "SELECT group_id FROM occ.iam_group_memberships WHERE principal_id = $1 ORDER BY group_id",
              [principalId],
            )
          ).rows.map((row) => text(row.group_id));

        // Each provider admits a distinct claim and grants only its own Group and Namespace.
        const corpClaims = {
          groups: ["employees"],
          email: "shared-email@example.test",
          email_verified: true,
          name: "Corp Employee",
        };
        const partnerClaims = {
          teams: ["partners"],
          email: "partner-member@example.test",
          email_verified: true,
          name: "Partner Member",
        };
        async function assertEnrolled(
          callback: InjectedResponse,
          group: string,
          allowed: string,
          sibling: string,
        ) {
          const { userId, headers } = await sessionFor(callback);
          assert.deepEqual(await memberships(await accountPrincipalId(pool, userId)), [group]);
          await assertNamespaceAccess(headers, allowed, sibling);
        }
        const employee = await signIn("oidc", corp, {
          subject: "corp-enrolled-sub",
          claims: corpClaims,
        });
        await assertEnrolled(employee.callback, groupCorp, nsCorp, nsPartner);
        const member = await signIn("oidc/partner", partner, {
          subject: "partner-enrolled-sub",
          claims: partnerClaims,
        });
        await assertEnrolled(member.callback, groupPartner, nsPartner, nsCorp);

        async function assertNoEnrollment(
          route: string,
          provider: typeof corp,
          subject: string,
          claims: Record<string, unknown>,
        ) {
          const before = await stateCounts();
          const result = await signIn(route, provider, { subject, claims });
          assertRefused(result.callback, route);
          assert.deepEqual(await stateCounts(), before, subject);
          return result;
        }

        // A verified email from another provider must not link an existing account.
        const beforeCollision = await denials();
        const collision = await assertNoEnrollment(
          "oidc/partner",
          partner,
          "partner-email-collider",
          {
            ...partnerClaims,
            email: corpClaims.email,
            name: "Colliding Partner",
          },
        );
        await waitForLoginAudits("email collision login denial audit", [collision.attemptId]);
        assert.equal(await denials(), beforeCollision + 1);

        // Valid claims for one provider cannot admit a subject at the other.
        await assertNoEnrollment("oidc", corp, "corp-wrong-claims", {
          teams: ["partners"],
          email: "wrong-corp@example.test",
          email_verified: true,
        });
        await assertNoEnrollment("oidc/partner", partner, "partner-wrong-claims", {
          groups: ["employees"],
          email: "wrong-partner@example.test",
          email_verified: true,
        });

        // Removing only the partner policy closes enrollment there even for matching claims.
        await restart(corpEnrollment);
        await assertNoEnrollment("oidc/partner", partner, "partner-no-enrollment-sub", {
          teams: ["partners"],
          email: "partner-no-enroll@example.test",
          email_verified: true,
        });
      },
    );

    await t.test(
      "cross-provider callback, receipt, and ID token replays are rejected without consuming valid state",
      async () => {
        await restart();

        // Deliver the same code, state and browser binding twice. Only the original route
        // can consume the attempt and issue Alice's session.
        const attempt = await corp.start(
          activeApp(),
          "oidc",
          { subject: "shared-sub-001" },
          address(),
        );
        const beforeCrossCallback = await stateCounts();
        assertRefused(await attempt.callback(activeApp(), "oidc/partner"), "oidc/partner");
        assert.deepEqual(await stateCounts(), beforeCrossCallback);
        const { userId, headers } = await sessionFor(await attempt.callback(activeApp()));
        assert.equal(userId, alice.id);

        // The wrong route must leave the receipt intact. The right route can redeem it once.
        const confirm = (route: string, attemptId: string, cookie: string) =>
          injectLocalhost(activeApp(), "POST", `/api/auth/providers/${route}/result`, {
            remoteAddress: address(),
            session: { cookie, origin },
            body: { attemptId },
          });
        const crossResult = await confirm("oidc/partner", attempt.attemptId, headers.cookie);
        assert.equal(crossResult.statusCode, 401);
        assert.equal(crossResult.headers["set-cookie"], undefined, "refusal keeps corp receipt");
        const validCorpResult = await confirm("oidc", attempt.attemptId, headers.cookie);
        assert.equal(validCorpResult.statusCode, 200);
        const returnedKey = text(responseData("corp result", validCorpResult).sessionKey);
        assert.ok(
          returnedKey === headers["x-occ-session-key"],
          "receipt identifies Alice's session",
        );
        assert.equal((await confirm("oidc", attempt.attemptId, headers.cookie)).statusCode, 401);

        type TokenClaims = { iss?: string; aud?: string };
        async function partnerCallbackWithCorpToken(claimOverrides: TokenClaims) {
          const pending = await partner.start(
            activeApp(),
            "oidc/partner",
            { subject: "shared-sub-001" },
            address(),
          );
          // Carry the partner attempt's nonce and PKCE challenge into a corp grant.
          const nonce = pending.url.searchParams.get("nonce");
          assert.ok(nonce);
          const grant = new URL(corpIssuer.authorizationUrl);
          grant.search = pending.url.search;
          const redirect = `${origin}/api/auth/providers/oidc/callback`;
          grant.searchParams.set("client_id", corp.identity.clientId);
          grant.searchParams.set("redirect_uri", redirect);
          const code = corp.idp.authorize(grant, {
            subject: "shared-sub-001",
            claims: claimOverrides,
          });

          const answer = partner.idp.answer;
          let delivered: unknown;
          partner.idp.answer = async (request) => {
            if (request.url !== partnerIssuer.tokenUrl) {
              return answer(request);
            }
            // Substitute only the token response. The controller fetches the configured JWKS.
            const body = new URLSearchParams(await request.text());
            body.set("client_id", corp.identity.clientId);
            body.set("client_secret", corpClientSecret);
            body.set("redirect_uri", redirect);
            body.set("code", code);
            const issued = await corp.idp.answer(
              new Request(corpIssuer.tokenUrl, { method: "POST", body }),
            );
            if (issued.status === 200) {
              delivered = record(await issued.clone().json()).id_token;
            }
            return issued;
          };
          try {
            const callback = await pending.callback(activeApp());
            // Check the exact response against the signing issuer's keys and the
            // requested claims. An invalid token could otherwise hide a routing bug.
            assert.ok(typeof delivered === "string");
            const claims = verifyIdToken(delivered, {
              issuers: new Set([claimOverrides.iss ?? corpIssuer.issuer]),
              clientId: claimOverrides.aud ?? corp.identity.clientId,
              nonce,
              jwks: corp.idp.jwks,
              now: Date.now(),
            });
            assert.equal(claims?.sub, "shared-sub-001");
            return { callback, attemptId: pending.attemptId };
          } finally {
            partner.idp.answer = answer;
          }
        }

        async function assertTokenRefused(
          label: string,
          claims: TokenClaims,
          providerId = partnerProviderId,
        ) {
          const before = await authRowCounts(pool);
          const denied = await denials();
          const refusal = await partnerCallbackWithCorpToken(claims);
          assertRefused(refusal.callback, "oidc/partner", label);
          const audit = await waitForLoginAudits(`${label} login denial audit`, [
            refusal.attemptId,
          ]);
          const matches = audit.filter(
            (event) =>
              event.action === "authentication.login" &&
              event.details?.attemptId === refusal.attemptId,
          );
          assert.equal(matches.length, 1);
          assert.equal(matches[0]?.outcome, "denied");
          assert.equal(matches[0]?.details?.providerId, providerId);
          assert.equal(
            matches[0]?.details?.subject,
            undefined,
            "never attribute an unverified subject",
          );
          assert.deepEqual(await authRowCounts(pool), before, label);
          assert.equal(await denials(), denied + 1, label);
        }

        // Even matching partner claims cannot authorize a signature outside its JWKS.
        await assertTokenRefused("foreign issuer, audience and signing key", {});
        await assertTokenRefused("foreign signing key", {
          iss: partnerIssuer.issuer,
          aud: partner.identity.clientId,
        });

        // A genuine partner token for the same subject still signs Bob in.
        const normalPartner = await signIn("oidc/partner", partner, { subject: "shared-sub-001" });
        const partnerSession = await sessionFor(normalPartner.callback);
        assert.equal(partnerSession.userId, bob.id);
        const redeemPartner = () =>
          confirm("oidc/partner", normalPartner.attemptId, partnerSession.headers.cookie);
        const partnerResult = await redeemPartner();
        assert.equal(partnerResult.statusCode, 200);
        const partnerKey = text(responseData("partner result", partnerResult).sessionKey);
        assert.ok(
          partnerKey.length > 0 && partnerKey === partnerSession.headers["x-occ-session-key"],
        );
        assert.equal((await redeemPartner()).statusCode, 401);

        // Now both clients trust the same issuer and JWKS. The same subject
        // belongs to Alice at corp and Bob at partner. Only the intended client
        // may accept a token, even with a valid signature and callback nonce.
        await restart({
          OCC_AUTH_OIDC_PARTNER_ISSUER: corpIssuer.issuer,
          OCC_AUTH_OIDC_PARTNER_JWKS_URL: corpIssuer.jwksUrl,
        });
        const adminHeaders = await signedInHeaders(activeApp(), origin, admin, address());
        const attached = await attachOidc(activeApp(), adminHeaders, bob.id, "shared-sub-001", {
          ...partnerBinding,
          expectedIssuer: corpIssuer.issuer,
        });
        assert.equal(attached.statusCode, 200, attached.body);
        await assertTokenRefused(
          "the other configured client's audience",
          {},
          providerInstanceId("oidc", {
            issuer: corpIssuer.issuer,
            clientId: partner.identity.clientId,
          }),
        );
        const accepted = await partnerCallbackWithCorpToken({ aud: partner.identity.clientId });
        assert.equal((await sessionFor(accepted.callback)).userId, bob.id);
      },
    );
  },
);
