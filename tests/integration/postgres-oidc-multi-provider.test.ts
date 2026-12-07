import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { isBindingValue } from "../../apps/controller/src/auth/session-binding.ts";
import { cookieHeaderFromSetCookie } from "../../packages/utils/src/http.ts";
import { assertApiError } from "../helpers/api-error.ts";
import { providerInstanceId } from "../helpers/human-login-transport.ts";
import { createOidcProvider, type OidcIssuerEndpoints } from "../helpers/oidc-provider.ts";
import { composeProduction } from "../helpers/password-hasher.ts";
import { databaseUrl, requiresPostgres } from "../helpers/postgres-database.mjs";
import { preparePostgresSignInInstallation } from "../helpers/postgres-sign-in-installation.ts";
import {
  accountPrincipalId,
  injectLocalhost,
  integer,
  parseAuthResponse,
  record,
  recordData,
  response,
  signedInHeaders,
  text,
  type InjectedResponse,
  type SignInApp,
} from "../helpers/postgres-sign-in-test-boundaries.ts";
import {
  authRowCounts,
  clientAddresses,
  consoleOrigin as origin,
  currentSession,
  loginDenialCount,
  productionSignInConfiguration,
  sessionCookieName,
} from "../helpers/production-sign-in.mjs";
import type { SignInSettings } from "../helpers/sign-in-chart.ts";

const authSecret = "multi-oidc-auth-test-secret-at-least-32-bytes";
const corpClientId = "multi-corp-client";
const corpClientSecret = "multi-corp-secret";
const partnerClientId = "multi-partner-client";
const partnerClientSecret = "multi-partner-secret";
const googleClientId = "multi-oidc.apps.googleusercontent.com";
const googleClientSecret = "multi-oidc-google-secret";
const secrets = Object.freeze({
  "occ-auth/secret": authSecret,
  "occ-oidc-corp/client-id": corpClientId,
  "occ-oidc-corp/client-secret": corpClientSecret,
  "occ-oidc-partner/client-id": partnerClientId,
  "occ-oidc-partner/client-secret": partnerClientSecret,
  "occ-google-login/client-id": googleClientId,
  "occ-google-login/client-secret": googleClientSecret,
});

const corpIssuer: OidcIssuerEndpoints = Object.freeze({
  issuer: "https://corp.idp.example.test/",
  authorizationUrl: "https://corp.idp.example.test/authorize",
  tokenUrl: "https://corp.idp.example.test/oauth/token",
  jwksUrl: "https://corp.idp.example.test/.well-known/jwks.json",
});
const partnerIssuer: OidcIssuerEndpoints = Object.freeze({
  issuer: "https://partner.idp.example.test",
  authorizationUrl: "https://partner.idp.example.test/authorize",
  tokenUrl: "https://partner.idp.example.test/token",
  jwksUrl: "https://partner.idp.example.test/jwks",
});
const corpProviderId = providerInstanceId("oidc", {
  issuer: corpIssuer.issuer,
  clientId: corpClientId,
});
const partnerProviderId = providerInstanceId("oidc", {
  issuer: partnerIssuer.issuer,
  clientId: partnerClientId,
});
const secretRef = (name: string, key: string) => ({ secretKeyRef: { name, key } });
const gatewayApiKeyPath = "/etc/openclaw/gateway-api-key/key";

interface MultiProviderOptions {
  readonly corpLegacyCallback?: boolean;
  readonly corpEnrollment?: Record<string, unknown>;
  readonly partnerEnrollment?: Record<string, unknown>;
  readonly includeGoogle?: boolean;
}

function multiOidcSettings(
  adminId: string,
  {
    corpLegacyCallback = true,
    corpEnrollment,
    partnerEnrollment,
    includeGoogle = false,
  }: MultiProviderOptions = {},
): SignInSettings {
  return {
    OCC_AUTH_SECRET: secretRef("occ-auth", "secret"),
    OCC_AUTH_BASE_URL: origin,
    OCC_AUTH_RECOVERY_USER_ID: adminId,
    OCC_AUTH_OIDC_PROVIDERS: "corp,partner",
    OCC_AUTH_OIDC_CORP_ISSUER: corpIssuer.issuer,
    OCC_AUTH_OIDC_CORP_AUTHORIZATION_URL: corpIssuer.authorizationUrl,
    OCC_AUTH_OIDC_CORP_TOKEN_URL: corpIssuer.tokenUrl,
    OCC_AUTH_OIDC_CORP_JWKS_URL: corpIssuer.jwksUrl,
    OCC_AUTH_OIDC_CORP_CLIENT_ID: secretRef("occ-oidc-corp", "client-id"),
    OCC_AUTH_OIDC_CORP_CLIENT_SECRET: secretRef("occ-oidc-corp", "client-secret"),
    OCC_AUTH_OIDC_CORP_DISPLAY_NAME: "Corp SSO",
    ...(corpLegacyCallback ? { OCC_AUTH_OIDC_CORP_LEGACY_CALLBACK: "true" } : {}),
    ...(corpEnrollment === undefined
      ? {}
      : { OCC_AUTH_OIDC_CORP_ENROLLMENT: JSON.stringify(corpEnrollment) }),
    OCC_AUTH_OIDC_PARTNER_ISSUER: partnerIssuer.issuer,
    OCC_AUTH_OIDC_PARTNER_AUTHORIZATION_URL: partnerIssuer.authorizationUrl,
    OCC_AUTH_OIDC_PARTNER_TOKEN_URL: partnerIssuer.tokenUrl,
    OCC_AUTH_OIDC_PARTNER_JWKS_URL: partnerIssuer.jwksUrl,
    OCC_AUTH_OIDC_PARTNER_CLIENT_ID: secretRef("occ-oidc-partner", "client-id"),
    OCC_AUTH_OIDC_PARTNER_CLIENT_SECRET: secretRef("occ-oidc-partner", "client-secret"),
    ...(partnerEnrollment === undefined
      ? {}
      : { OCC_AUTH_OIDC_PARTNER_ENROLLMENT: JSON.stringify(partnerEnrollment) }),
    ...(includeGoogle
      ? {
          OCC_AUTH_GOOGLE_CLIENT_ID: secretRef("occ-google-login", "client-id"),
          OCC_AUTH_GOOGLE_CLIENT_SECRET: secretRef("occ-google-login", "client-secret"),
        }
      : {}),
    OCC_AGENT_NATIVE_ADMIN_ENABLED: "false",
    OCC_AGENT_NATIVE_ADMIN_DOMAIN: "agents.oce.example.internal",
    OCC_GATEWAY_API_KEY_PATH: gatewayApiKeyPath,
  };
}

function setCookieValues(res: InjectedResponse): string[] {
  return [res.headers["set-cookie"] ?? []].flat();
}

function sessionCookie(res: InjectedResponse): string {
  const cookie = cookieHeaderFromSetCookie(res.headers["set-cookie"]);
  assert.ok(cookie.length > 0, "callback issued cookies");
  return cookie;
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
    const { pool, state, onboard, composeApp } = await preparePostgresSignInInstallation(
      t,
      () => [app],
      {
        email: "multi-oidc-recovery@example.test",
        password: "multi-oidc-member-password",
        secrets,
      },
    );

    const corpIdp = createOidcProvider({
      issuer: corpIssuer,
      clientId: corpClientId,
      clientSecret: corpClientSecret,
    });
    const partnerIdp = createOidcProvider({
      issuer: partnerIssuer,
      clientId: partnerClientId,
      clientSecret: partnerClientSecret,
    });
    let partnerTokenOverride: (() => Response) | undefined;
    const originalFetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin === new URL(corpIssuer.issuer).origin) {
        return corpIdp.answer(request);
      }
      if (url.origin === new URL(partnerIssuer.issuer).origin) {
        if (url.href === partnerIssuer.tokenUrl && partnerTokenOverride !== undefined) {
          return Promise.resolve(partnerTokenOverride());
        }
        return partnerIdp.answer(request);
      }
      return originalFetch(input, init);
    });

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

    async function restart(options: MultiProviderOptions = {}) {
      await app?.close();
      app = undefined;
      app = await composeApp(multiOidcSettings(admin.id, options));
      return app;
    }

    async function stateCounts() {
      const auth = record(await authRowCounts(pool));
      const attempts = integer(
        (
          await pool.query<{ count: unknown }>(
            "SELECT count(*)::int AS count FROM occ.human_authentication_attempts",
          )
        ).rows[0]?.count,
      );
      const bindings = integer(
        (
          await pool.query<{ count: unknown }>(
            "SELECT count(*)::int AS count FROM occ.iam_access_bindings",
          )
        ).rows[0]?.count,
      );
      return {
        users: integer(auth.users),
        methods: integer(auth.methods),
        sessions: integer(auth.sessions),
        attempts,
        bindings,
      };
    }

    async function startNamed(route: string, remoteAddress = address()) {
      return injectLocalhost(activeApp(), "POST", `/api/auth/providers/${route}/start`, {
        remoteAddress,
        headers: { origin },
      });
    }

    async function signInRoute(
      route: string,
      idp: ReturnType<typeof createOidcProvider>,
      authorization: { subject: string; claims?: Record<string, unknown> },
      remoteAddress = address(),
    ) {
      const start = await startNamed(route, remoteAddress);
      assert.equal(start.statusCode, 200, `${route} start: ${start.body}`);
      const data = responseData(`${route} start`, start);
      const url = text(data.url);
      const attemptId = text(data.attemptId);
      assert.ok(isBindingValue(attemptId));
      const attemptState = new URL(url).searchParams.get("state");
      assert.ok(isBindingValue(attemptState));
      const code = idp.authorize(url, authorization);
      const bindingCookie = cookieHeaderFromSetCookie(start.headers["set-cookie"]);
      const callback = response(
        await activeApp().inject({
          url: `/api/auth/providers/${route}/callback?state=${attemptState}&code=${code}`,
          remoteAddress,
          headers: { cookie: bindingCookie },
        }),
      );
      return { start, callback, attemptId, url, state: attemptState, code, bindingCookie };
    }

    async function attachNamed(
      adminHeaders: Record<string, string>,
      userId: string,
      providerPath: string,
      subject: string,
    ) {
      const account = responseData(
        "read account",
        response(
          await activeApp().inject({ url: `/api/auth/accounts/${userId}`, headers: adminHeaders }),
        ),
      );
      return injectLocalhost(
        activeApp(),
        "POST",
        `/api/auth/accounts/${userId}/providers/${providerPath}`,
        {
          headers: adminHeaders,
          body: { subject, expectedVersion: integer(account.version) },
        },
      );
    }

    await t.test(
      "discovery, routing, unknown/legacy-route refusals, and all-named host-only-exchange",
      async () => {
        await restart({ corpLegacyCallback: true });
        assert.deepEqual(
          responseData(
            "provider discovery",
            response(await activeApp().inject({ url: "/api/auth/providers" })),
          ),
          {
            google: false,
            oidc: true,
            oidcSignIn: { label: "Corp SSO", authorizationUrl: corpIssuer.authorizationUrl },
            oidcProviders: [
              {
                key: "corp",
                route: "oidc",
                label: "Corp SSO",
                authorizationUrl: corpIssuer.authorizationUrl,
              },
              {
                key: "partner",
                route: "oidc/partner",
                label: "partner",
                authorizationUrl: partnerIssuer.authorizationUrl,
              },
            ],
            password: true,
            sessionBinding: true,
          },
        );

        const adminHeaders = await signedInHeaders(activeApp(), origin, admin, address());
        const before = await stateCounts();

        // Unknown :providerKey and legacyCallback provider accessed at /oidc/corp/* fail closed
        // without creating any attempt, user, method, session, or binding rows.
        for (const badKey of ["unknown", "corp"]) {
          const refusedStart = await startNamed(`oidc/${badKey}`);
          assert.equal(refusedStart.statusCode, 403, `start oidc/${badKey}`);
          const refusedCallback = response(
            await activeApp().inject({
              url: `/api/auth/providers/oidc/${badKey}/callback?state=${"s".repeat(43)}&code=bad-code`,
              remoteAddress: address(),
              headers: { cookie: `__Host-occ_login_attempt=${"b".repeat(43)}` },
            }),
          );
          assert.equal(refusedCallback.statusCode, 302, `callback oidc/${badKey}`);
          assert.equal(refusedCallback.headers.location, `/console/?authError=oidc/${badKey}`);
          assert.equal(
            String(refusedCallback.headers["set-cookie"] ?? "").includes(sessionCookieName),
            false,
          );
          const refusedResult = await injectLocalhost(
            activeApp(),
            "POST",
            `/api/auth/providers/oidc/${badKey}/result`,
            {
              remoteAddress: address(),
              headers: { origin },
              body: { attemptId: "a".repeat(43) },
            },
          );
          assert.equal(refusedResult.statusCode, 403, `result oidc/${badKey}`);
        }
        const unknownAttach = await attachNamed(adminHeaders, alice.id, "oidc/unknown", "sub-x");
        assertApiError(unknownAttach, 409, "RESOURCE_CONFLICT");
        assert.deepEqual(await stateCounts(), before, "refused routes wrote zero state");

        // Switch to all-named mode (no legacyCallback) with host-only-exchange enabled.
        await activeApp().close();
        app = undefined;
        const allNamedBase = await productionSignInConfiguration(t, {
          databaseUrl,
          settings: multiOidcSettings(admin.id, { corpLegacyCallback: false }),
          secrets,
        });
        app = await composeProduction({
          ...allNamedBase,
          nativeAdmin: {
            enabled: true,
            domain: "agents.oce.example.internal",
            sessionMode: "host-only-exchange",
          },
        });
        const allNamedDiscovery = responseData(
          "all-named discovery",
          response(await activeApp().inject({ url: "/api/auth/providers" })),
        );
        assert.equal(allNamedDiscovery.oidcSignIn, undefined);
        assert.deepEqual(allNamedDiscovery, {
          google: false,
          oidc: false,
          oidcProviders: [
            {
              key: "corp",
              route: "oidc/corp",
              label: "Corp SSO",
              authorizationUrl: corpIssuer.authorizationUrl,
            },
            {
              key: "partner",
              route: "oidc/partner",
              label: "partner",
              authorizationUrl: partnerIssuer.authorizationUrl,
            },
          ],
          password: true,
          sessionBinding: true,
        });

        // In all-named mode, legacy /oidc routes and legacy attach fail closed with zero state written.
        const allNamedAdminHeaders = await signedInHeaders(activeApp(), origin, admin, address());
        const beforeLegacyRefusal = await stateCounts();
        assert.equal((await startNamed("oidc")).statusCode, 403);
        const legacyCb = response(
          await activeApp().inject({
            url: `/api/auth/providers/oidc/callback?state=${"s".repeat(43)}&code=bad-code`,
            remoteAddress: address(),
            headers: { cookie: `__Host-occ_login_attempt=${"b".repeat(43)}` },
          }),
        );
        assert.equal(legacyCb.statusCode, 302);
        assert.equal(legacyCb.headers.location, "/console/?authError=oidc");
        assert.equal(
          (
            await injectLocalhost(activeApp(), "POST", "/api/auth/providers/oidc/result", {
              remoteAddress: address(),
              headers: { origin },
              body: { attemptId: "a".repeat(43) },
            })
          ).statusCode,
          403,
        );
        assertApiError(
          await attachNamed(allNamedAdminHeaders, alice.id, "oidc", "legacy-refused"),
          409,
          "RESOURCE_CONFLICT",
        );
        assert.deepEqual(await stateCounts(), beforeLegacyRefusal);

        // Signing in via named provider under host-only-exchange issues a host-only session cookie.
        assert.equal(
          (await attachNamed(allNamedAdminHeaders, bob.id, "oidc/partner", "shared-sub-001"))
            .statusCode,
          200,
        );
        const hostOnlySignIn = await signInRoute("oidc/partner", partnerIdp, {
          subject: "shared-sub-001",
        });
        assert.equal(hostOnlySignIn.callback.headers.location, "/console/");
        const hostOnlyCookie = setCookieValues(hostOnlySignIn.callback).find(
          (cookie) =>
            cookie.startsWith("__Host-openclaw_occ.session_token=") &&
            !/Max-Age=0(?:;|$)/i.test(cookie),
        );
        assert.ok(hostOnlyCookie, "host-only-exchange issues a host-only session cookie");
        assert.doesNotMatch(hostOnlyCookie, /; Domain=/i);
        assert.equal(
          text(
            record(
              record(await currentSession(activeApp(), sessionCookie(hostOnlySignIn.callback)))
                .user,
            ).id,
          ),
          bob.id,
        );

        // Combining Google with all-named OIDC under host-only-exchange is refused.
        const withGoogleConfig = await productionSignInConfiguration(t, {
          databaseUrl,
          settings: multiOidcSettings(admin.id, {
            corpLegacyCallback: false,
            includeGoogle: true,
          }),
          secrets,
        });
        await assert.rejects(
          composeProduction({
            ...withGoogleConfig,
            nativeAdmin: {
              enabled: false,
              domain: "agents.oce.example.internal",
              sessionMode: "host-only-exchange",
            },
          }),
          /Host-only exchange requires guarded OIDC sign-in without Google/,
        );
      },
    );

    await t.test(
      "same sub across providers stays isolated and explicit multi-attachment yields identical RBAC",
      async () => {
        await restart({ corpLegacyCallback: true });
        const adminHeaders = await signedInHeaders(activeApp(), origin, admin, address());

        // Attach the exact same subject string to alice (corp) and bob (already attached on partner).
        assert.equal(
          (await attachNamed(adminHeaders, alice.id, "oidc/corp", "shared-sub-001")).statusCode,
          200,
        );
        const aliceSignIn = await signInRoute("oidc", corpIdp, { subject: "shared-sub-001" });
        assert.equal(aliceSignIn.callback.headers.location, "/console/");
        const aliceSession = record(
          await currentSession(activeApp(), sessionCookie(aliceSignIn.callback)),
        );
        assert.equal(text(record(aliceSession.user).id), alice.id);

        const bobSignIn = await signInRoute("oidc/partner", partnerIdp, {
          subject: "shared-sub-001",
        });
        assert.equal(bobSignIn.callback.headers.location, "/console/");
        const bobSession = record(
          await currentSession(activeApp(), sessionCookie(bobSignIn.callback)),
        );
        assert.equal(text(record(bobSession.user).id), bob.id);

        // Even when subjects match, both outcomes must identify the exact issuer/client instance.
        const deniedSubject = "shared-unattached-sub";
        const corpDenied = await signInRoute("oidc", corpIdp, { subject: deniedSubject });
        const partnerDenied = await signInRoute("oidc/partner", partnerIdp, {
          subject: deniedSubject,
        });
        const audit = await state.transact((unit) => unit.audit.list());
        for (const [attempt, outcome, subject, providerId] of [
          [aliceSignIn, "success", "shared-sub-001", corpProviderId],
          [bobSignIn, "success", "shared-sub-001", partnerProviderId],
          [corpDenied, "denied", deniedSubject, corpProviderId],
          [partnerDenied, "denied", deniedSubject, partnerProviderId],
        ] as const) {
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
        const createNamespace = async (name: string) => {
          const created = response(
            await activeApp().inject({
              method: "POST",
              url: "/namespaces",
              headers: adminHeaders,
              payload: { name },
            }),
          );
          assert.equal(created.statusCode, 201, created.body);
          return text(responseData("create namespace", created).id);
        };
        const nsAllowed = await createNamespace("Multi OIDC allowed");
        const nsSibling = await createNamespace("Multi OIDC sibling");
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
          (await attachNamed(adminHeaders, dual.id, "oidc", "dual-corp-sub")).statusCode,
          200,
        );
        assert.equal(
          (await attachNamed(adminHeaders, dual.id, "oidc/partner", "dual-partner-sub")).statusCode,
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

        const observedDual: Array<{ userId: string; principalId: string }> = [];
        for (const [route, idp, sub] of [
          ["oidc", corpIdp, "dual-corp-sub"],
          ["oidc/partner", partnerIdp, "dual-partner-sub"],
        ] as const) {
          const result = await signInRoute(route, idp, { subject: sub });
          assert.equal(result.callback.headers.location, "/console/");
          const cookie = sessionCookie(result.callback);
          const session = record(await currentSession(activeApp(), cookie));
          const userId = text(record(session.user).id);
          const principalId = await accountPrincipalId(pool, userId);
          observedDual.push({ userId, principalId });
          const headers = { cookie, origin, "x-occ-session-key": text(session.sessionKey) };
          // Permitted scoped Namespace read.
          assert.equal(
            (await activeApp().inject({ url: `/namespaces/${nsAllowed}`, headers })).statusCode,
            200,
            `${route} allowed read`,
          );
          // Denied sibling Namespace read and Installation administration.
          assert.equal(
            (await activeApp().inject({ url: `/namespaces/${nsSibling}`, headers })).statusCode,
            403,
            `${route} sibling denied`,
          );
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
        assert.deepEqual(observedDual, [
          { userId: dual.id, principalId: dualPrincipal },
          { userId: dual.id, principalId: dualPrincipal },
        ]);
      },
    );

    await t.test(
      "independent per-provider enrollment isolates claims, roles, groups, and email collisions",
      async () => {
        const adminHeaders = await signedInHeaders(activeApp(), origin, admin, address());
        const createNamespace = async (name: string) => {
          const created = response(
            await activeApp().inject({
              method: "POST",
              url: "/namespaces",
              headers: adminHeaders,
              payload: { name },
            }),
          );
          assert.equal(created.statusCode, 201, created.body);
          return text(responseData("create namespace", created).id);
        };
        const nsCorp = await createNamespace("Corp enrollment scope");
        const nsPartner = await createNamespace("Partner enrollment scope");
        const groupCorp = "multi-oidc-corp-group";
        const groupPartner = "multi-oidc-partner-group";
        await pool.query("INSERT INTO occ.iam_groups (id, name) VALUES ($1, $2), ($3, $4)", [
          groupCorp,
          "Corp Employees",
          groupPartner,
          "Partner Teams",
        ]);
        const corpEnrollment = {
          admission: { groupsClaim: "groups", anyOf: ["employees"] },
          createAccount: {
            enabled: true,
            role: { id: roles.admin.id, scope: { namespaceId: nsCorp } },
          },
          groupIds: [groupCorp],
        };
        const partnerEnrollment = {
          admission: { groupsClaim: "teams", anyOf: ["partners"] },
          createAccount: {
            enabled: true,
            role: { id: roles.admin.id, scope: { namespaceId: nsPartner } },
          },
          groupIds: [groupPartner],
        };
        await restart({ corpLegacyCallback: true, corpEnrollment, partnerEnrollment });

        const memberships = async (principalId: string) =>
          (
            await pool.query<{ group_id: unknown }>(
              "SELECT group_id FROM occ.iam_group_memberships WHERE principal_id = $1 ORDER BY group_id",
              [principalId],
            )
          ).rows.map((row) => text(row.group_id));

        // Corp enrolls with groups: ["employees"] into nsCorp + groupCorp.
        const corpEnrolled = await signInRoute("oidc", corpIdp, {
          subject: "corp-enrolled-sub",
          claims: {
            groups: ["employees"],
            email: "shared-email@example.test",
            email_verified: true,
            name: "Corp Employee",
          },
        });
        assert.equal(corpEnrolled.callback.headers.location, "/console/");
        const corpCookie = sessionCookie(corpEnrolled.callback);
        const corpSession = record(await currentSession(activeApp(), corpCookie));
        const corpUserId = text(record(corpSession.user).id);
        const corpPrincipalId = await accountPrincipalId(pool, corpUserId);
        assert.deepEqual(await memberships(corpPrincipalId), [groupCorp]);
        const corpHeaders = {
          cookie: corpCookie,
          origin,
          "x-occ-session-key": text(corpSession.sessionKey),
        };
        assert.equal(
          (await activeApp().inject({ url: `/namespaces/${nsCorp}`, headers: corpHeaders }))
            .statusCode,
          200,
        );
        assert.equal(
          (await activeApp().inject({ url: `/namespaces/${nsPartner}`, headers: corpHeaders }))
            .statusCode,
          403,
        );

        // Partner enrolls with teams: ["partners"] into nsPartner + groupPartner.
        const partnerEnrolled = await signInRoute("oidc/partner", partnerIdp, {
          subject: "partner-enrolled-sub",
          claims: {
            teams: ["partners"],
            email: "partner-member@example.test",
            email_verified: true,
            name: "Partner Member",
          },
        });
        assert.equal(partnerEnrolled.callback.headers.location, "/console/");
        const partnerCookie = sessionCookie(partnerEnrolled.callback);
        const partnerSession = record(await currentSession(activeApp(), partnerCookie));
        const partnerUserId = text(record(partnerSession.user).id);
        const partnerPrincipalId = await accountPrincipalId(pool, partnerUserId);
        assert.deepEqual(await memberships(partnerPrincipalId), [groupPartner]);
        const partnerHeaders = {
          cookie: partnerCookie,
          origin,
          "x-occ-session-key": text(partnerSession.sessionKey),
        };
        assert.equal(
          (await activeApp().inject({ url: `/namespaces/${nsPartner}`, headers: partnerHeaders }))
            .statusCode,
          200,
        );
        assert.equal(
          (await activeApp().inject({ url: `/namespaces/${nsCorp}`, headers: partnerHeaders }))
            .statusCode,
          403,
        );

        // Same email across providers: enrollment denies colliding email on second provider with zero rows.
        const beforeCollision = await stateCounts();
        const denialsBeforeCollision = await loginDenialCount(
          state,
          "EXTERNAL_IDENTITY_REJECTED",
          "oidc",
        );
        const emailCollision = await signInRoute("oidc/partner", partnerIdp, {
          subject: "partner-email-collider",
          claims: {
            teams: ["partners"],
            email: "shared-email@example.test",
            email_verified: true,
            name: "Colliding Partner",
          },
        });
        assert.equal(emailCollision.callback.statusCode, 302);
        assert.equal(emailCollision.callback.headers.location, "/console/?authError=oidc/partner");
        assert.equal(
          String(emailCollision.callback.headers["set-cookie"] ?? "").includes(sessionCookieName),
          false,
        );
        assert.deepEqual(await stateCounts(), beforeCollision);
        assert.equal(
          await loginDenialCount(state, "EXTERNAL_IDENTITY_REJECTED", "oidc"),
          denialsBeforeCollision + 1,
        );

        // Wrong provider's claims fail with zero rows created.
        for (const [route, idp, sub, wrongClaims] of [
          [
            "oidc",
            corpIdp,
            "corp-wrong-claims",
            { teams: ["partners"], email: "wrong-corp@example.test", email_verified: true },
          ],
          [
            "oidc/partner",
            partnerIdp,
            "partner-wrong-claims",
            { groups: ["employees"], email: "wrong-partner@example.test", email_verified: true },
          ],
        ] as const) {
          const beforeWrong = await stateCounts();
          const refused = await signInRoute(route, idp, {
            subject: sub,
            claims: { ...wrongClaims },
          });
          assert.equal(refused.callback.statusCode, 302, route);
          assert.equal(refused.callback.headers.location, `/console/?authError=${route}`);
          assert.deepEqual(await stateCounts(), beforeWrong, `${route} wrong claims wrote no rows`);
        }

        // Disabling enrollment on partner while keeping corp enrollment leaves partner closed to unknowns.
        await restart({ corpLegacyCallback: true, corpEnrollment });
        const beforeUnenrolled = await stateCounts();
        const partnerDenied = await signInRoute("oidc/partner", partnerIdp, {
          subject: "partner-no-enrollment-sub",
          claims: {
            teams: ["partners"],
            email: "partner-no-enroll@example.test",
            email_verified: true,
          },
        });
        assert.equal(partnerDenied.callback.statusCode, 302);
        assert.equal(partnerDenied.callback.headers.location, "/console/?authError=oidc/partner");
        assert.deepEqual(await stateCounts(), beforeUnenrolled);
      },
    );

    await t.test(
      "cross-provider callback, receipt, and ID token replays are rejected without consuming valid state",
      async () => {
        await restart({ corpLegacyCallback: true });

        // 1. corp code + state + binding cookie sent to partner /callback -> rejected, does NOT consume corp attempt.
        const corpIp = address();
        const corpStart = await startNamed("oidc", corpIp);
        assert.equal(corpStart.statusCode, 200);
        const corpStartData = responseData("corp start", corpStart);
        const corpUrl = text(corpStartData.url);
        const corpAttemptId = text(corpStartData.attemptId);
        const corpState = new URL(corpUrl).searchParams.get("state");
        assert.ok(isBindingValue(corpState));
        const corpCode = corpIdp.authorize(corpUrl, { subject: "shared-sub-001" });
        const corpBinding = cookieHeaderFromSetCookie(corpStart.headers["set-cookie"]);

        const beforeCrossCallback = await stateCounts();
        const crossCallback = response(
          await activeApp().inject({
            url: `/api/auth/providers/oidc/partner/callback?state=${corpState}&code=${corpCode}`,
            remoteAddress: corpIp,
            headers: { cookie: corpBinding },
          }),
        );
        assert.equal(crossCallback.statusCode, 302);
        assert.equal(crossCallback.headers.location, "/console/?authError=oidc/partner");
        assert.equal(
          String(crossCallback.headers["set-cookie"] ?? "").includes(sessionCookieName),
          false,
        );
        assert.deepEqual(
          await stateCounts(),
          beforeCrossCallback,
          "cross-provider callback neither created a session nor consumed corp's attempt",
        );

        // The unconsumed corp attempt still completes cleanly at corp's callback.
        const validCorpCallback = response(
          await activeApp().inject({
            url: `/api/auth/providers/oidc/callback?state=${corpState}&code=${corpCode}`,
            remoteAddress: corpIp,
            headers: { cookie: corpBinding },
          }),
        );
        assert.equal(validCorpCallback.statusCode, 302);
        assert.equal(validCorpCallback.headers.location, "/console/");
        const corpCookies = sessionCookie(validCorpCallback);
        const corpSession = record(await currentSession(activeApp(), corpCookies));
        assert.equal(text(record(corpSession.user).id), alice.id);

        // 2. corp receipt cookie + attemptId posted to partner /result -> 401, does NOT consume corp receipt.
        const crossResult = await injectLocalhost(
          activeApp(),
          "POST",
          "/api/auth/providers/oidc/partner/result",
          {
            remoteAddress: address(),
            session: { cookie: corpCookies, origin },
            body: { attemptId: corpAttemptId },
          },
        );
        assert.equal(crossResult.statusCode, 401);
        assert.equal(crossResult.headers["set-cookie"], undefined, "refusal keeps corp receipt");

        const validCorpResult = await injectLocalhost(
          activeApp(),
          "POST",
          "/api/auth/providers/oidc/result",
          {
            remoteAddress: address(),
            session: { cookie: corpCookies, origin },
            body: { attemptId: corpAttemptId },
          },
        );
        assert.equal(validCorpResult.statusCode, 200, validCorpResult.body);
        assert.equal(
          text(responseData("corp result", validCorpResult).sessionKey),
          text(corpSession.sessionKey),
        );
        // Once consumed by corp, replaying the receipt at corp fails.
        assert.equal(
          (
            await injectLocalhost(activeApp(), "POST", "/api/auth/providers/oidc/result", {
              remoteAddress: address(),
              session: { cookie: corpCookies, origin },
              body: { attemptId: corpAttemptId },
            })
          ).statusCode,
          401,
        );

        // 3. corp-signed ID token replayed at partner's token endpoint -> rejected, zero session.
        const mintCorpToken = async (
          nonce: string,
          claimOverrides: Record<string, unknown> = {},
        ) => {
          const verifier = "v".repeat(43);
          const challenge = createHash("sha256").update(verifier).digest("base64url");
          const redirectUri = `${origin}/api/auth/providers/oidc/callback`;
          const authUrl = new URL(corpIssuer.authorizationUrl);
          authUrl.searchParams.set("client_id", corpClientId);
          authUrl.searchParams.set("scope", "openid");
          authUrl.searchParams.set("nonce", nonce);
          authUrl.searchParams.set("code_challenge_method", "S256");
          authUrl.searchParams.set("code_challenge", challenge);
          authUrl.searchParams.set("redirect_uri", redirectUri);
          const mintedCode = corpIdp.authorize(authUrl, {
            subject: "shared-sub-001",
            claims: claimOverrides,
          });
          const tokenRes = await corpIdp.answer(
            new Request(corpIssuer.tokenUrl, {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({
                grant_type: "authorization_code",
                client_id: corpClientId,
                client_secret: corpClientSecret,
                code: mintedCode,
                code_verifier: verifier,
                redirect_uri: redirectUri,
              }),
            }),
          );
          assert.equal(tokenRes.status, 200);
          return text(record(await tokenRes.json()).id_token);
        };

        for (const [label, claimOverrides] of [
          ["raw corp ID token (iss/aud/JWKS mismatch)", {}],
          [
            "corp-signed ID token with partner iss/aud (JWKS mismatch)",
            { iss: partnerIssuer.issuer, aud: partnerClientId },
          ],
        ] as const) {
          const partnerIp = address();
          const partnerStart = await startNamed("oidc/partner", partnerIp);
          assert.equal(partnerStart.statusCode, 200);
          const partnerUrl = text(responseData("partner start", partnerStart).url);
          const partnerState = new URL(partnerUrl).searchParams.get("state");
          const partnerNonce = new URL(partnerUrl).searchParams.get("nonce");
          assert.ok(isBindingValue(partnerState) && typeof partnerNonce === "string");
          const replayedIdToken = await mintCorpToken(partnerNonce, { ...claimOverrides });
          const partnerCode = partnerIdp.authorize(partnerUrl, { subject: "shared-sub-001" });
          const partnerBinding = cookieHeaderFromSetCookie(partnerStart.headers["set-cookie"]);
          const beforeReplay = await authRowCounts(pool);
          const denialsBeforeReplay = await loginDenialCount(
            state,
            "EXTERNAL_IDENTITY_REJECTED",
            "oidc",
          );
          partnerTokenOverride = () =>
            new Response(
              JSON.stringify({
                access_token: "replayed-corp-access",
                token_type: "Bearer",
                expires_in: 3600,
                id_token: replayedIdToken,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          try {
            const replayed = response(
              await activeApp().inject({
                url: `/api/auth/providers/oidc/partner/callback?state=${partnerState}&code=${partnerCode}`,
                remoteAddress: partnerIp,
                headers: { cookie: partnerBinding },
              }),
            );
            assert.equal(replayed.statusCode, 302, label);
            assert.equal(replayed.headers.location, "/console/?authError=oidc/partner", label);
            assert.equal(
              String(replayed.headers["set-cookie"] ?? "").includes(sessionCookieName),
              false,
              label,
            );
            assert.deepEqual(await authRowCounts(pool), beforeReplay, label);
            assert.equal(
              await loginDenialCount(state, "EXTERNAL_IDENTITY_REJECTED", "oidc"),
              denialsBeforeReplay + 1,
              label,
            );
          } finally {
            partnerTokenOverride = undefined;
          }
        }

        // Confirm partner still signs bob in normally once replay override is cleared.
        const normalPartner = await signInRoute("oidc/partner", partnerIdp, {
          subject: "shared-sub-001",
        });
        assert.equal(normalPartner.callback.headers.location, "/console/");
        assert.equal(
          text(
            record(
              record(await currentSession(activeApp(), sessionCookie(normalPartner.callback))).user,
            ).id,
          ),
          bob.id,
        );
      },
    );
  },
);
