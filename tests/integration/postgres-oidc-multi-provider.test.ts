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
  type SessionHeaders,
  type SignInApp,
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

const endpoints = (issuer: string, token = "oauth/token", jwks = ".well-known/jwks.json") => {
  const base = issuer.endsWith("/") ? issuer : `${issuer}/`;
  return Object.freeze({
    issuer,
    authorizationUrl: `${base}authorize`,
    tokenUrl: `${base}${token}`,
    jwksUrl: `${base}${jwks}`,
  });
};
const corpIssuer = endpoints("https://corp.idp.example.test/");
const partnerIssuer = endpoints("https://partner.idp.example.test", "token", "jwks");
const hostCookie = "__Host-openclaw_occ.session_token";
const jsonData = (label: string, res: Pick<InjectedResponse, "json">) =>
  recordData(parseAuthResponse(label, res));

function assertRefused(cb: InjectedResponse, route: string, label = route) {
  assert.equal(cb.statusCode, 302, label);
  assert.equal(cb.headers.location, `/console/?authError=${route}`, label);
  const cookies = String(cb.headers["set-cookie"] ?? "");
  assert.ok(!cookies.includes(sessionCookieName) && !cookies.includes(hostCookie), label);
}

test(
  "PostgreSQL multi-provider OIDC isolates identities, routes, enrollment, and cross-provider attempts",
  requiresPostgres,
  async (t) => {
    let app: SignInApp | undefined;
    const ctrl = () => {
      assert.ok(app, "the controller is running");
      return app;
    };
    const corpSecret = "multi-corp-secret";
    const { corp, partner } = namedOidcProviders(t, {
      corp: { issuer: corpIssuer, clientId: "multi-corp-client", clientSecret: corpSecret },
      partner: {
        issuer: partnerIssuer,
        clientId: "multi-partner-client",
        clientSecret: "multi-partner-secret",
      },
    });
    const corpBind = { key: "corp", ...corp.expected };
    const partnerBind = { key: "partner", ...partner.expected };
    const corpId = providerInstanceId("oidc", corp.identity);
    const partnerId = providerInstanceId("oidc", partner.identity);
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
      const {
        rows: [r],
      } = await pool.query<{ a: unknown; b: unknown }>(
        `SELECT (SELECT count(*)::int FROM occ.human_authentication_attempts) AS a,
                (SELECT count(*)::int FROM occ.iam_access_bindings) AS b`,
      );
      return [
        integer(auth.users),
        integer(auth.methods),
        integer(auth.sessions),
        integer(r?.a),
        integer(r?.b),
      ];
    }

    const denials = () => loginDenialCount(state, "EXTERNAL_IDENTITY_REJECTED", "oidc");
    const waitAudits = (desc: string, ids: readonly string[]) =>
      waitFor(desc, async () => {
        const list = await state.transact((u) => u.audit.list());
        const has = (id: string) =>
          list.some((e) => e.action === "authentication.login" && e.details?.attemptId === id);
        return ids.every(has) ? list : undefined;
      });
    const adminHdrs = () => signedInHeaders(ctrl(), origin, admin, address());
    const attachOk = async (h: SessionHeaders, uid: string, sub: string, bind: typeof corpBind) => {
      const res = await attachOidc(ctrl(), h, uid, sub, bind);
      assert.equal(res.statusCode, 200, res.body);
    };
    const signIn = async (
      route: string,
      idp: typeof corp,
      authz: { subject: string; claims?: Record<string, unknown> },
    ) => {
      const attempt = await idp.start(ctrl(), route, authz, address());
      return { attemptId: attempt.attemptId, callback: await attempt.callback(ctrl()) };
    };
    const createNs = async (headers: SessionHeaders, name: string) => {
      const res = await injectLocalhost(ctrl(), "POST", "/namespaces", { headers, body: { name } });
      assert.equal(res.statusCode, 201, res.body);
      return text(jsonData("create namespace", res).id);
    };
    async function sessionFor(cb: InjectedResponse) {
      assert.equal(cb.statusCode, 302);
      assert.equal(cb.headers.location, "/console/");
      const cookie = cookieHeaderFromSetCookie(cb.headers["set-cookie"]);
      assert.ok(cookie.length > 0, "callback issued cookies");
      const s = record(await currentSession(ctrl(), cookie));
      return {
        userId: text(record(s.user).id),
        headers: { cookie, origin, "x-occ-session-key": text(s.sessionKey) },
      };
    }
    async function assertNsAccess(headers: Record<string, string>, ok: string, denied: string) {
      assert.equal((await ctrl().inject({ url: `/namespaces/${ok}`, headers })).statusCode, 200);
      assert.equal(
        (await ctrl().inject({ url: `/namespaces/${denied}`, headers })).statusCode,
        403,
      );
    }

    await t.test(
      "discovery, routing, unknown/legacy-route refusals, and all-named host-only-exchange",
      async () => {
        const discover = async () =>
          jsonData("discovery", response(await ctrl().inject({ url: "/api/auth/providers" })));
        const corpSignIn = { label: "Corp SSO", authorizationUrl: corpIssuer.authorizationUrl };
        const partnerEntry = {
          key: "partner",
          route: "oidc/partner",
          label: "partner",
          authorizationUrl: partnerIssuer.authorizationUrl,
        };
        const postAuth = (path: string, body?: Record<string, unknown>) =>
          injectLocalhost(ctrl(), "POST", path, {
            remoteAddress: address(),
            headers: { origin },
            body,
          });
        async function assertRouteClosed(route: string) {
          const base = `/api/auth/providers/${route}`;
          assert.equal((await postAuth(`${base}/start`)).statusCode, 403, `start ${route}`);
          const cb = await injectLocalhost(
            ctrl(),
            "GET",
            `${base}/callback?state=${"s".repeat(43)}&code=bad-code`,
            {
              remoteAddress: address(),
              headers: { cookie: `__Host-occ_login_attempt=${"b".repeat(43)}` },
            },
          );
          assertRefused(cb, route);
          assert.equal(
            (await postAuth(`${base}/result`, { attemptId: "a".repeat(43) })).statusCode,
            403,
            `result ${route}`,
          );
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

        const hdrs = await adminHdrs();
        const before = await stateCounts();
        await assertRouteClosed("oidc/unknown");
        await assertRouteClosed("oidc/corp");
        const badBind = { ...partner.expected, key: "unknown" };
        assertApiError(
          await attachOidc(ctrl(), hdrs, alice.id, "sub-x", badBind),
          409,
          "RESOURCE_CONFLICT",
        );
        assert.deepEqual(await stateCounts(), before, "refused routes wrote zero state");

        // All-named mode (no legacyCallback) with host-only-exchange enabled.
        await ctrl().close();
        app = undefined;
        const hostOnly = {
          domain: "agents.oce.example.internal",
          sessionMode: "host-only-exchange",
        } as const;
        const cfg = await productionSignInConfiguration(t, {
          databaseUrl,
          settings: allNamed,
          secrets,
        });
        app = await composeProduction({ ...cfg, nativeAdmin: { ...hostOnly, enabled: true } });
        assert.deepEqual(await discover(), {
          google: false,
          oidc: false,
          oidcProviders: [{ key: "corp", route: "oidc/corp", ...corpSignIn }, partnerEntry],
          password: true,
          sessionBinding: true,
        });

        const namedHdrs = await adminHdrs();
        const beforeLegacy = await stateCounts();
        await assertRouteClosed("oidc");
        assertApiError(
          await attachOidc(ctrl(), namedHdrs, alice.id, "legacy-refused"),
          409,
          "RESOURCE_CONFLICT",
        );
        assert.deepEqual(await stateCounts(), beforeLegacy);

        await attachOk(namedHdrs, bob.id, "shared-sub-001", partnerBind);
        const { callback } = await signIn("oidc/partner", partner, { subject: "shared-sub-001" });
        const cookie = [callback.headers["set-cookie"] ?? []]
          .flat()
          .find((c) => c.startsWith(`${hostCookie}=`) && !/Max-Age=0(?:;|$)/i.test(c));
        assert.ok(cookie, "host-only-exchange issues a host-only session cookie");
        assert.doesNotMatch(cookie, /; Domain=/i);
        assert.equal((await sessionFor(callback)).userId, bob.id);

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
        const hdrs = await adminHdrs();
        await attachOk(hdrs, alice.id, "shared-sub-001", corpBind);

        const aliceLogin = await signIn("oidc", corp, { subject: "shared-sub-001" });
        assert.equal((await sessionFor(aliceLogin.callback)).userId, alice.id);
        const bobLogin = await signIn("oidc/partner", partner, { subject: "shared-sub-001" });
        assert.equal((await sessionFor(bobLogin.callback)).userId, bob.id);

        const deniedSub = "shared-unattached-sub";
        const corpDenied = await signIn("oidc", corp, { subject: deniedSub });
        const partnerDenied = await signIn("oidc/partner", partner, { subject: deniedSub });
        assertRefused(corpDenied.callback, "oidc");
        assertRefused(partnerDenied.callback, "oidc/partner");

        const expected = [
          [aliceLogin, "success", "shared-sub-001", corpId],
          [bobLogin, "success", "shared-sub-001", partnerId],
          [corpDenied, "denied", deniedSub, corpId],
          [partnerDenied, "denied", deniedSub, partnerId],
        ] as const;
        const audit = await waitAudits(
          "multi-provider login audits",
          expected.map(([a]) => a.attemptId),
        );
        for (const [a, outcome, sub, pid] of expected) {
          const rows = audit.filter(
            (e) => e.action === "authentication.login" && e.details?.attemptId === a.attemptId,
          );
          assert.equal(rows.length, 1);
          assert.deepEqual(
            [
              rows[0]?.outcome,
              rows[0]?.details?.provider,
              rows[0]?.details?.providerId,
              rows[0]?.details?.subject,
            ],
            [outcome, "oidc", pid, sub],
          );
        }

        assert.notEqual(alice.id, bob.id);
        assert.notEqual(
          await accountPrincipalId(pool, alice.id),
          await accountPrincipalId(pool, bob.id),
        );

        // Explicit admin multi-attachment with a scoped read grant on dual.
        const nsAllowed = await createNs(hdrs, "Multi OIDC allowed");
        const nsSibling = await createNs(hdrs, "Multi OIDC sibling");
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

        await attachOk(hdrs, dual.id, "dual-corp-sub", corpBind);
        await attachOk(hdrs, dual.id, "dual-partner-sub", partnerBind);
        const { rows: methodRows } = await pool.query<{
          provider_id: unknown;
          account_id: unknown;
        }>(
          "SELECT provider_id, account_id FROM occ.account WHERE user_id = $1 AND identity_only ORDER BY provider_id",
          [dual.id],
        );
        const expectedDualMethods: [string, string][] = [
          [corpId, "dual-corp-sub"],
          [partnerId, "dual-partner-sub"],
        ];
        expectedDualMethods.sort(([a], [b]) => a.localeCompare(b));
        assert.deepEqual(
          methodRows.map((r) => [text(r.provider_id), text(r.account_id)]),
          expectedDualMethods,
        );
        const dualAttachAudits = await waitFor("dual attach audits", async () => {
          const ids = (await state.transact((u) => u.audit.list()))
            .filter(
              (e) => e.action === "authentication.method.attach" && e.details?.userId === dual.id,
            )
            .map((e) => e.details?.providerId);
          return ids.length >= 2 ? ids : undefined;
        });
        assert.deepEqual(dualAttachAudits, [corpId, partnerId]);

        for (const [route, idp, sub] of [
          ["oidc", corp, "dual-corp-sub"],
          ["oidc/partner", partner, "dual-partner-sub"],
        ] as const) {
          const { userId, headers } = await sessionFor(
            (await signIn(route, idp, { subject: sub })).callback,
          );
          assert.equal(userId, dual.id, route);
          assert.equal(await accountPrincipalId(pool, userId), dualPrincipal, route);
          await assertNsAccess(headers, nsAllowed, nsSibling);
          const createRes = await ctrl().inject({
            method: "POST",
            url: "/namespaces",
            headers,
            payload: { name: "Denied admin create" },
          });
          assert.equal(createRes.statusCode, 403, `${route} admin create denied`);
          assert.equal(
            (await ctrl().inject({ url: "/api/auth/recovery", headers })).statusCode,
            403,
          );
        }
      },
    );

    await t.test(
      "independent per-provider enrollment isolates claims, roles, groups, and email collisions",
      async () => {
        const hdrs = await adminHdrs();
        const nsCorp = await createNs(hdrs, "Corp enrollment scope");
        const nsPartner = await createNs(hdrs, "Partner enrollment scope");
        const groupCorp = "multi-oidc-corp-group";
        const groupPartner = "multi-oidc-partner-group";
        await pool.query("INSERT INTO occ.iam_groups (id, name) VALUES ($1, $2), ($3, $4)", [
          groupCorp,
          "Corp Employees",
          groupPartner,
          "Partner Teams",
        ]);
        const policy = (claim: string, val: string, nsId: string, gid: string) =>
          JSON.stringify({
            admission: { groupsClaim: claim, anyOf: [val] },
            createAccount: {
              enabled: true,
              role: { id: roles.admin.id, scope: { namespaceId: nsId } },
            },
            groupIds: [gid],
          });
        const corpPolicy = {
          OCC_AUTH_OIDC_CORP_ENROLLMENT: policy("groups", "employees", nsCorp, groupCorp),
        };
        await restart({
          ...corpPolicy,
          OCC_AUTH_OIDC_PARTNER_ENROLLMENT: policy("teams", "partners", nsPartner, groupPartner),
        });

        const groupsOf = async (pid: string) =>
          (
            await pool.query<{ group_id: unknown }>(
              "SELECT group_id FROM occ.iam_group_memberships WHERE principal_id = $1 ORDER BY group_id",
              [pid],
            )
          ).rows.map((r) => text(r.group_id));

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
        for (const [route, idp, sub, claims, grp, okNs, badNs, expectedProviderId] of [
          ["oidc", corp, "corp-enrolled-sub", corpClaims, groupCorp, nsCorp, nsPartner, corpId],
          [
            "oidc/partner",
            partner,
            "partner-enrolled-sub",
            partnerClaims,
            groupPartner,
            nsPartner,
            nsCorp,
            partnerId,
          ],
        ] as const) {
          const { userId, headers } = await sessionFor(
            (await signIn(route, idp, { subject: sub, claims })).callback,
          );
          assert.deepEqual(await groupsOf(await accountPrincipalId(pool, userId)), [grp]);
          await assertNsAccess(headers, okNs, badNs);
          const attachAudits = await waitFor(`${route} enrollment attach audit`, async () => {
            const ids = (await state.transact((u) => u.audit.list()))
              .filter(
                (e) => e.action === "authentication.method.attach" && e.details?.userId === userId,
              )
              .map((e) => e.details?.providerId);
            return ids.length > 0 ? ids : undefined;
          });
          assert.deepEqual(attachAudits, [expectedProviderId]);
        }

        const assertNoEnroll = async (
          route: string,
          idp: typeof corp,
          sub: string,
          claims: Record<string, unknown>,
        ) => {
          const before = await stateCounts();
          const res = await signIn(route, idp, { subject: sub, claims });
          assertRefused(res.callback, route);
          assert.deepEqual(await stateCounts(), before, sub);
          return res;
        };

        const beforeCol = await denials();
        const col = await assertNoEnroll("oidc/partner", partner, "partner-email-collider", {
          ...partnerClaims,
          email: corpClaims.email,
          name: "Colliding Partner",
        });
        await waitAudits("email collision login denial audit", [col.attemptId]);
        assert.equal(await denials(), beforeCol + 1);

        for (const [route, idp, sub, claims] of [
          [
            "oidc",
            corp,
            "corp-wrong-claims",
            { teams: ["partners"], email: "wrong-corp@example.test", email_verified: true },
          ],
          [
            "oidc/partner",
            partner,
            "partner-wrong-claims",
            { groups: ["employees"], email: "wrong-partner@example.test", email_verified: true },
          ],
        ] as const) {
          await assertNoEnroll(route, idp, sub, claims);
        }
        await restart(corpPolicy);
        await assertNoEnroll("oidc/partner", partner, "partner-no-enrollment-sub", {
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
        const confirm = (route: string, attemptId: string, cookie: string) =>
          injectLocalhost(ctrl(), "POST", `/api/auth/providers/${route}/result`, {
            remoteAddress: address(),
            session: { cookie, origin },
            body: { attemptId },
          });
        async function assertRedeemOnce(
          route: string,
          attemptId: string,
          s: Awaited<ReturnType<typeof sessionFor>>,
        ) {
          const res = await confirm(route, attemptId, s.headers.cookie);
          assert.equal(res.statusCode, 200);
          const key = text(jsonData(`${route} result`, res).sessionKey);
          assert.ok(key.length > 0 && key === s.headers["x-occ-session-key"]);
          assert.equal((await confirm(route, attemptId, s.headers.cookie)).statusCode, 401);
        }

        // Cross-provider callback and receipt refusal leave valid attempt/receipt intact.
        const attempt = await corp.start(ctrl(), "oidc", { subject: "shared-sub-001" }, address());
        const beforeCross = await stateCounts();
        assertRefused(await attempt.callback(ctrl(), "oidc/partner"), "oidc/partner");
        assert.deepEqual(await stateCounts(), beforeCross);
        const aliceSession = await sessionFor(await attempt.callback(ctrl()));
        assert.equal(aliceSession.userId, alice.id);

        const crossRes = await confirm(
          "oidc/partner",
          attempt.attemptId,
          aliceSession.headers.cookie,
        );
        assert.equal(crossRes.statusCode, 401);
        assert.equal(crossRes.headers["set-cookie"], undefined, "refusal keeps corp receipt");
        await assertRedeemOnce("oidc", attempt.attemptId, aliceSession);

        type TokenClaims = { iss?: string; aud?: string };
        async function partnerCbWithCorpToken(overrides: TokenClaims) {
          const pending = await partner.start(
            ctrl(),
            "oidc/partner",
            { subject: "shared-sub-001" },
            address(),
          );
          const nonce = pending.url.searchParams.get("nonce");
          assert.ok(nonce);
          const grant = new URL(corpIssuer.authorizationUrl);
          grant.search = pending.url.search;
          const redirect = `${origin}/api/auth/providers/oidc/callback`;
          grant.searchParams.set("client_id", corp.identity.clientId);
          grant.searchParams.set("redirect_uri", redirect);
          const code = corp.idp.authorize(grant, { subject: "shared-sub-001", claims: overrides });

          const origAnswer = partner.idp.answer;
          let delivered: unknown;
          partner.idp.answer = async (req) => {
            if (req.url !== partnerIssuer.tokenUrl) {
              return origAnswer(req);
            }
            const body = new URLSearchParams(await req.text());
            body.set("client_id", corp.identity.clientId);
            body.set("client_secret", corpSecret);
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
            const callback = await pending.callback(ctrl());
            assert.ok(typeof delivered === "string");
            const verified = verifyIdToken(delivered, {
              issuers: new Set([overrides.iss ?? corpIssuer.issuer]),
              clientId: overrides.aud ?? corp.identity.clientId,
              nonce,
              jwks: corp.idp.jwks,
              now: Date.now(),
            });
            assert.equal(verified?.sub, "shared-sub-001");
            return { callback, attemptId: pending.attemptId };
          } finally {
            partner.idp.answer = origAnswer;
          }
        }

        async function assertTokenRefused(label: string, claims: TokenClaims, pid = partnerId) {
          const before = await authRowCounts(pool);
          const denied = await denials();
          const ref = await partnerCbWithCorpToken(claims);
          assertRefused(ref.callback, "oidc/partner", label);
          const audit = await waitAudits(`${label} denial audit`, [ref.attemptId]);
          const rows = audit.filter(
            (e) => e.action === "authentication.login" && e.details?.attemptId === ref.attemptId,
          );
          assert.equal(rows.length, 1);
          assert.deepEqual(
            [rows[0]?.outcome, rows[0]?.details?.providerId, rows[0]?.details?.subject],
            ["denied", pid, undefined],
          );
          assert.deepEqual(await authRowCounts(pool), before, label);
          assert.equal(await denials(), denied + 1, label);
        }

        await assertTokenRefused("foreign issuer, audience and signing key", {});
        await assertTokenRefused("foreign signing key", {
          iss: partnerIssuer.issuer,
          aud: partner.identity.clientId,
        });

        const normalPartner = await signIn("oidc/partner", partner, { subject: "shared-sub-001" });
        const partnerSession = await sessionFor(normalPartner.callback);
        assert.equal(partnerSession.userId, bob.id);
        await assertRedeemOnce("oidc/partner", normalPartner.attemptId, partnerSession);

        // Shared issuer & JWKS: only the intended client audience may accept the signed token.
        await restart({
          OCC_AUTH_OIDC_PARTNER_ISSUER: corpIssuer.issuer,
          OCC_AUTH_OIDC_PARTNER_JWKS_URL: corpIssuer.jwksUrl,
        });
        await attachOk(await adminHdrs(), bob.id, "shared-sub-001", {
          ...partnerBind,
          expectedIssuer: corpIssuer.issuer,
        });
        const sharedPid = providerInstanceId("oidc", {
          issuer: corpIssuer.issuer,
          clientId: partner.identity.clientId,
        });
        await assertTokenRefused("the other configured client's audience", {}, sharedPid);
        const accepted = await partnerCbWithCorpToken({ aud: partner.identity.clientId });
        assert.equal((await sessionFor(accepted.callback)).userId, bob.id);
      },
    );
  },
);
