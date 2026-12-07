import assert from "node:assert/strict";
import test from "node:test";
import { asRecord } from "../../packages/utils/src/index.ts";
import {
  assertProviderAttached,
  clientAddresses,
  consoleOrigin as origin,
  currentSession,
  fakeOidc,
  fixtureOidcIssuer,
  googleUpgradeSettings,
  oidcUpgradeSettings,
} from "../helpers/production-sign-in.mjs";
import { fakeGoogle, googleSignIn } from "../helpers/google-sign-in.ts";
import { cookieHeaderFromSetCookie } from "../helpers/auth-session.ts";
import { providerInstanceId } from "../helpers/human-login-transport.ts";
import { createOidcProvider, type OidcIssuerEndpoints } from "../helpers/oidc-provider.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import {
  preparePostgresSignInInstallation,
  type SignInApp,
} from "../helpers/postgres-sign-in-installation.ts";
import {
  accountPrincipalId,
  attachOidc,
  first,
  oidcSignIn,
  passwordSignIn,
  readAccount,
  signedInHeaders,
} from "../helpers/postgres-sign-in-test-boundaries.ts";
import type { SignInSettings } from "../helpers/sign-in-chart.ts";

const googleClientId = "session-provider.apps.googleusercontent.com";
const oidcClientId = "session-provider-oidc-client";
const oidcClientSecret = "session-provider-oidc-client-secret";
const secrets = Object.freeze({
  "occ-auth/secret": "session-provider-auth-test-secret-at-least-32-bytes",
  "occ-google-login/client-id": googleClientId,
  "occ-google-login/client-secret": "session-provider-google-client-secret",
  "occ-oidc-login/client-id": oidcClientId,
  "occ-oidc-login/client-secret": oidcClientSecret,
});
const instances = {
  google: providerInstanceId("google", { clientId: googleClientId }),
  oidc: providerInstanceId("oidc", { issuer: fixtureOidcIssuer.issuer, clientId: oidcClientId }),
};
// The same host with another issuer path: a new OIDC provider instance.
const movedIssuer = Object.freeze({
  ...fixtureOidcIssuer,
  issuer: "https://tenant.idp.example.test/v2/",
});
const subjects = {
  google: "110000000000000000071",
  oidc: "auth0|6500000000000000000000b1",
};
const externalProviders = ["google", "oidc"] as const;
const kinds = ["password", ...externalProviders] as const;
type ExternalProvider = (typeof externalProviders)[number];
type SignInKind = (typeof kinds)[number];
type SessionCookies = Readonly<Record<SignInKind, string>>;
type ProviderOptions = {
  providers?: readonly ExternalProvider[];
  issuer?: OidcIssuerEndpoints;
};
type SecretOverrides = Readonly<Record<string, string>>;
type ProviderCallback = {
  body: string;
  headers: { location?: string | undefined; "set-cookie"?: string | readonly string[] | undefined };
};

// Settings for the providers named in `providers` (both by default).
function settingsFor(
  adminId: string,
  { providers = externalProviders, issuer }: ProviderOptions = {},
): SignInSettings {
  return {
    ...(providers.includes("google") ? googleUpgradeSettings(adminId) : {}),
    ...(providers.includes("oidc") ? oidcUpgradeSettings(adminId, issuer) : {}),
  };
}

function callbackCookie(provider: ExternalProvider, callback: ProviderCallback): string {
  assert.equal(callback.headers.location, "/console/", `${provider}: ${callback.body}`);
  return cookieHeaderFromSetCookie(callback.headers["set-cookie"]);
}

async function sessionUserId(app: SignInApp, cookie: string): Promise<unknown> {
  const session: unknown = await currentSession(app, cookie);
  return asRecord(asRecord(session)?.user)?.id;
}

// The provider fixtures replace only the providers' own endpoints. State, audit, IAM, Better
// Auth, the guarded human-login profile and Fastify are production code.
test(
  "PostgreSQL sessions end when their external provider instance is no longer configured",
  requiresPostgres,
  async (t) => {
    let app: SignInApp | undefined;
    const { pool, state, onboard, composeApp } = await preparePostgresSignInInstallation(
      t,
      () => [app],
      {
        email: "session-provider-recovery@example.test",
        password: "session-provider-member-password",
        secrets,
      },
    );
    const google = fakeGoogle(t, {
      clientId: googleClientId,
      clientSecret: secrets["occ-google-login/client-secret"],
    });
    const idp = fakeOidc(t, { clientId: oidcClientId, clientSecret: oidcClientSecret });
    const address = clientAddresses("198.23");
    const {
      admin,
      accounts: { member },
    } = await onboard({
      remoteAddress: address(),
      accounts: { member: { email: "session-provider-member@example.test" } },
    });

    function runningApp(): SignInApp {
      assert.ok(app, "Expected the sign-in application to be running");
      return app;
    }

    async function restart(options: ProviderOptions = {}, overrides: SecretOverrides = {}) {
      await app?.close();
      app = undefined;
      app = await composeApp(settingsFor(admin.id, options), {
        secrets: { ...secrets, ...overrides },
      });
    }
    // One session of the member per sign-in method, all under the full configuration.
    async function signInEverywhere(): Promise<SessionCookies> {
      const app = runningApp();
      const callbacks = {
        google: (await googleSignIn(app, origin, google, { subject: subjects.google }, address()))
          .callback,
        oidc: (await oidcSignIn(app, origin, idp, { subject: subjects.oidc }, address())).callback,
      };
      const cookies = {
        password: (await signedInHeaders(app, origin, member, address())).cookie,
        google: callbackCookie("google", callbacks.google),
        oidc: callbackCookie("oidc", callbacks.oidc),
      };
      for (const kind of kinds) {
        assert.equal(await sessionUserId(app, cookies[kind]), member.id, kind);
      }
      return cookies;
    }
    async function live(cookies: SessionCookies): Promise<Record<SignInKind, boolean>> {
      const app = runningApp();
      return {
        password: (await sessionUserId(app, cookies.password)) === member.id,
        google: (await sessionUserId(app, cookies.google)) === member.id,
        oidc: (await sessionUserId(app, cookies.oidc)) === member.id,
      };
    }
    const ended = async () =>
      (await state.transact((unit) => unit.audit.list())).filter(
        ({ action }) => action === "authentication.session.end",
      );
    const memberPrincipal = () => accountPrincipalId(pool, member.id);
    // Restarts under a changed configuration and expects exactly `gone` to have ended.
    async function assertEnds(
      cookies: SessionCookies,
      options: ProviderOptions,
      overrides: SecretOverrides,
      gone: ExternalProvider,
    ) {
      const before = (await ended()).length;
      await restart(options, overrides);
      const expected = Object.fromEntries(kinds.map((kind) => [kind, kind !== gone]));
      assert.deepEqual(await live(cookies), expected);
      // A second read neither revives the session nor audits it again.
      assert.deepEqual(await live(cookies), expected);
      const audits = (await ended()).slice(before);
      assert.equal(audits.length, 1, `one audit for the ${gone} session`);
      const audit = first(audits);
      assert.equal(audit.kind, "mutation");
      assert.equal(audit.outcome, "success");
      assert.equal(audit.actorId, await memberPrincipal());
      assert.ok(audit.details);
      assert.equal(audit.details.userId, member.id);
      assert.equal(audit.details.providerId, instances[gone]);
      assert.equal(audit.details.reason, "PROVIDER_NOT_CONFIGURED");
      const { rows } = await pool.query<{ provider_id: string }>(
        "SELECT provider_id FROM occ.account WHERE id = $1",
        [audit.details.methodId],
      );
      const method = first(rows);
      assert.equal(method.provider_id, instances[gone]);
      // Restoring the configuration does not revive an ended session.
      await restart();
      assert.deepEqual(await live(cookies), expected);
    }

    await t.test("attached identities sign in under every configured provider", async () => {
      await restart();
      const app = runningApp();
      const adminHeaders = await signedInHeaders(app, origin, admin, address());
      for (const provider of externalProviders) {
        await assertProviderAttached(app, adminHeaders, member.id, provider, subjects[provider]);
      }
      const methods = (await readAccount(app, adminHeaders, member.id)).methods
        .map(({ providerId }) => providerId)
        .filter((providerId) => providerId !== "credential")
        .sort();
      assert.deepEqual(methods, Object.values(instances).sort());
      await signInEverywhere();
    });

    await t.test("an unchanged configuration keeps every session", async () => {
      const cookies = await signInEverywhere();
      const before = (await ended()).length;
      await restart();
      assert.deepEqual(await live(cookies), {
        password: true,
        google: true,
        oidc: true,
      });
      assert.equal((await ended()).length, before);
    });

    await t.test("an OIDC issuer change ends only OIDC sessions", async () => {
      await assertEnds(await signInEverywhere(), { issuer: movedIssuer }, {}, "oidc");
    });

    await t.test("an OIDC client ID change ends only OIDC sessions", async () => {
      await assertEnds(
        await signInEverywhere(),
        {},
        { "occ-oidc-login/client-id": "session-provider-other-oidc-client" },
        "oidc",
      );
    });

    await t.test("an OIDC client secret rotation keeps every session", async () => {
      const cookies = await signInEverywhere();
      await restart({}, { "occ-oidc-login/client-secret": "session-provider-rotated-secret" });
      assert.deepEqual(await live(cookies), {
        password: true,
        google: true,
        oidc: true,
      });
      await restart();
    });

    await t.test("removing OIDC ends only OIDC sessions", async () => {
      await assertEnds(await signInEverywhere(), { providers: ["google"] }, {}, "oidc");
    });

    await t.test("a Google client ID change ends only Google sessions", async () => {
      await assertEnds(
        await signInEverywhere(),
        {},
        { "occ-google-login/client-id": "other.apps.googleusercontent.com" },
        "google",
      );
    });

    await t.test("removing Google ends only Google sessions", async () => {
      await assertEnds(await signInEverywhere(), { providers: ["oidc"] }, {}, "google");
    });

    await t.test("password sessions survive when only one external provider remains", async () => {
      const cookies = await signInEverywhere();
      await restart({ providers: ["oidc"] });
      assert.deepEqual(await live(cookies), {
        password: true,
        google: false,
        oidc: true,
      });
      // The member's password still signs in; recovery-only is not configured.
      assert.equal((await passwordSignIn(runningApp(), origin, member, address())).statusCode, 200);
    });

    await t.test(
      "named multi-provider OIDC isolates secret rotation, removal, and issuer/client changes",
      async () => {
        const corpIssuer: OidcIssuerEndpoints = {
          issuer: "https://corp.session-provider.example.test/",
          authorizationUrl: "https://corp.session-provider.example.test/authorize",
          tokenUrl: "https://corp.session-provider.example.test/oauth/token",
          jwksUrl: "https://corp.session-provider.example.test/.well-known/jwks.json",
        };
        const partnerIssuer: OidcIssuerEndpoints = {
          issuer: "https://partner.session-provider.example.test/",
          authorizationUrl: "https://partner.session-provider.example.test/authorize",
          tokenUrl: "https://partner.session-provider.example.test/oauth/token",
          jwksUrl: "https://partner.session-provider.example.test/.well-known/jwks.json",
        };
        const corpClientId = "session-corp-client";
        const corpClientSecret = "session-corp-secret-v1";
        const partnerClientId = "session-partner-client";
        const partnerClientSecret = "session-partner-secret";
        const corpProviderId = providerInstanceId("oidc", {
          issuer: corpIssuer.issuer,
          clientId: corpClientId,
        });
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
        const originalFetch = globalThis.fetch;
        t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
          const request = new Request(input, init);
          const url = new URL(request.url);
          if (url.origin === new URL(corpIssuer.issuer).origin) {
            return corpIdp.answer(request);
          }
          if (url.origin === new URL(partnerIssuer.issuer).origin) {
            return partnerIdp.answer(request);
          }
          return originalFetch(input, init);
        });
        const secretRef = (name: string, key: string) => ({ secretKeyRef: { name, key } });
        const namedSecrets: Readonly<Record<string, string>> = {
          ...secrets,
          "occ-oidc-corp/client-id": corpClientId,
          "occ-oidc-corp/client-secret": corpClientSecret,
          "occ-oidc-partner/client-id": partnerClientId,
          "occ-oidc-partner/client-secret": partnerClientSecret,
        };
        const namedSettings = ({
          includeCorp = true,
          corpIssuerOverride = corpIssuer,
        }: {
          includeCorp?: boolean;
          corpIssuerOverride?: OidcIssuerEndpoints;
        } = {}): SignInSettings => ({
          OCC_AUTH_SECRET: secretRef("occ-auth", "secret"),
          OCC_AUTH_BASE_URL: origin,
          OCC_AUTH_RECOVERY_USER_ID: admin.id,
          OCC_AUTH_PASSWORD_SIGN_IN: "recovery-only",
          OCC_AUTH_OIDC_PROVIDERS: includeCorp ? "corp,partner" : "partner",
          ...(includeCorp
            ? {
                OCC_AUTH_OIDC_CORP_ISSUER: corpIssuerOverride.issuer,
                OCC_AUTH_OIDC_CORP_AUTHORIZATION_URL: corpIssuerOverride.authorizationUrl,
                OCC_AUTH_OIDC_CORP_TOKEN_URL: corpIssuerOverride.tokenUrl,
                OCC_AUTH_OIDC_CORP_JWKS_URL: corpIssuerOverride.jwksUrl,
                OCC_AUTH_OIDC_CORP_CLIENT_ID: secretRef("occ-oidc-corp", "client-id"),
                OCC_AUTH_OIDC_CORP_CLIENT_SECRET: secretRef("occ-oidc-corp", "client-secret"),
              }
            : {}),
          OCC_AUTH_OIDC_PARTNER_ISSUER: partnerIssuer.issuer,
          OCC_AUTH_OIDC_PARTNER_AUTHORIZATION_URL: partnerIssuer.authorizationUrl,
          OCC_AUTH_OIDC_PARTNER_TOKEN_URL: partnerIssuer.tokenUrl,
          OCC_AUTH_OIDC_PARTNER_JWKS_URL: partnerIssuer.jwksUrl,
          OCC_AUTH_OIDC_PARTNER_CLIENT_ID: secretRef("occ-oidc-partner", "client-id"),
          OCC_AUTH_OIDC_PARTNER_CLIENT_SECRET: secretRef("occ-oidc-partner", "client-secret"),
          OCC_AGENT_NATIVE_ADMIN_ENABLED: "false",
          OCC_AGENT_NATIVE_ADMIN_DOMAIN: "agents.oce.example.internal",
          OCC_GATEWAY_API_KEY_PATH: "/etc/openclaw/gateway-api-key/key",
        });
        async function restartNamed(
          options: { includeCorp?: boolean; corpIssuerOverride?: OidcIssuerEndpoints } = {},
          secretOverrides: SecretOverrides = {},
        ) {
          await app?.close();
          app = undefined;
          app = await composeApp(namedSettings(options), {
            secrets: { ...namedSecrets, ...secretOverrides },
          });
        }
        async function startNamedAttempt(
          route: string,
          idpFixture: ReturnType<typeof createOidcProvider>,
          subject: string,
          remoteAddress = address(),
        ) {
          const start = await runningApp().inject({
            method: "POST",
            url: `/api/auth/providers/${route}/start`,
            remoteAddress,
            headers: { origin },
          });
          assert.equal(start.statusCode, 200, `${route} start: ${start.body}`);
          const url = String(asRecord(asRecord(start.json())?.data)?.url);
          const attemptState = new URL(url).searchParams.get("state");
          assert.ok(attemptState, "expected state in authorization URL");
          const code = idpFixture.authorize(url, { subject });
          const bindingCookie = cookieHeaderFromSetCookie(start.headers["set-cookie"]);
          return { route, attemptState, code, bindingCookie, remoteAddress };
        }
        async function finishNamedAttempt(attempt: Awaited<ReturnType<typeof startNamedAttempt>>) {
          return runningApp().inject({
            url: `/api/auth/providers/${attempt.route}/callback?state=${attempt.attemptState}&code=${attempt.code}`,
            remoteAddress: attempt.remoteAddress,
            headers: { cookie: attempt.bindingCookie },
          });
        }

        await restartNamed();
        const recoveryHeaders = await signedInHeaders(runningApp(), origin, admin, address());
        const corpAttachment = await attachOidc(
          runningApp(),
          recoveryHeaders,
          member.id,
          "corp-session-sub",
          { key: "corp", expectedIssuer: corpIssuer.issuer, expectedClientId: corpClientId },
        );
        assert.equal(corpAttachment.statusCode, 200, corpAttachment.body);
        const partnerAttachment = await attachOidc(
          runningApp(),
          recoveryHeaders,
          member.id,
          "partner-session-sub",
          {
            key: "partner",
            expectedIssuer: partnerIssuer.issuer,
            expectedClientId: partnerClientId,
          },
        );
        assert.equal(partnerAttachment.statusCode, 200, partnerAttachment.body);
        const corpCallback = await finishNamedAttempt(
          await startNamedAttempt("oidc/corp", corpIdp, "corp-session-sub"),
        );
        const partnerCallback = await finishNamedAttempt(
          await startNamedAttempt("oidc/partner", partnerIdp, "partner-session-sub"),
        );
        const corpCookie = callbackCookie("oidc", corpCallback);
        const partnerCookie = callbackCookie("oidc", partnerCallback);
        const recoveryCookie = recoveryHeaders.cookie;
        assert.equal(await sessionUserId(runningApp(), corpCookie), member.id);
        assert.equal(await sessionUserId(runningApp(), partnerCookie), member.id);
        assert.equal(await sessionUserId(runningApp(), recoveryCookie), admin.id);

        // Start in-flight attempts on both providers before rotating corp's clientSecret.
        const inflightCorp = await startNamedAttempt("oidc/corp", corpIdp, "corp-session-sub");
        const inflightPartner = await startNamedAttempt(
          "oidc/partner",
          partnerIdp,
          "partner-session-sub",
        );

        // 1. Rotating corp's clientSecret keeps all active sessions valid, rejects the
        // pre-rotation corp attempt, and leaves the pre-rotation partner attempt valid.
        await restartNamed({}, { "occ-oidc-corp/client-secret": "session-corp-secret-v2" });
        assert.equal(await sessionUserId(runningApp(), corpCookie), member.id);
        assert.equal(await sessionUserId(runningApp(), partnerCookie), member.id);
        assert.equal(await sessionUserId(runningApp(), recoveryCookie), admin.id);

        const corpRequestsBefore = corpIdp.requests;
        const staleCorp = await finishNamedAttempt(inflightCorp);
        assert.equal(staleCorp.statusCode, 302);
        assert.equal(staleCorp.headers.location, "/console/?authError=oidc/corp");
        assert.equal(corpIdp.requests, corpRequestsBefore, "stale attempt rejected before IdP");

        const validPartner = await finishNamedAttempt(inflightPartner);
        assert.equal(validPartner.statusCode, 302);
        assert.equal(
          await sessionUserId(runningApp(), callbackCookie("oidc", validPartner)),
          member.id,
        );

        // 2. Removing corp performs no startup wipe, then lazily ends ONLY corp's session
        // on read with 1 PROVIDER_NOT_CONFIGURED audit while partner and recovery stay live.
        const endedBeforeRemoval = (await ended()).length;
        await restartNamed({ includeCorp: false });
        assert.equal(
          (await ended()).length,
          endedBeforeRemoval,
          "provider removal does not wipe sessions at startup",
        );
        assert.equal(await sessionUserId(runningApp(), partnerCookie), member.id);
        assert.equal(await sessionUserId(runningApp(), recoveryCookie), admin.id);
        assert.equal(
          (await passwordSignIn(runningApp(), origin, admin, address())).statusCode,
          200,
          "recovery password sign-in stays working",
        );

        assert.equal(await sessionUserId(runningApp(), corpCookie), undefined);
        // Second read neither revives the ended session nor writes a duplicate audit.
        assert.equal(await sessionUserId(runningApp(), corpCookie), undefined);
        const removalAudits = (await ended()).slice(endedBeforeRemoval);
        assert.equal(removalAudits.length, 1);
        const removalAudit = first(removalAudits);
        assert.equal(removalAudit.kind, "mutation");
        assert.equal(removalAudit.outcome, "success");
        assert.equal(removalAudit.actorId, await memberPrincipal());
        assert.ok(removalAudit.details);
        assert.equal(removalAudit.details.userId, member.id);
        assert.equal(removalAudit.details.providerId, corpProviderId);
        assert.equal(removalAudit.details.reason, "PROVIDER_NOT_CONFIGURED");
        assert.equal(await sessionUserId(runningApp(), partnerCookie), member.id);
        assert.equal(await sessionUserId(runningApp(), recoveryCookie), admin.id);

        // 3. Changing corp's clientId likewise lazily ends only corp's session on read.
        await restartNamed({ includeCorp: true });
        const freshCorpCookie = callbackCookie(
          "oidc",
          await finishNamedAttempt(
            await startNamedAttempt("oidc/corp", corpIdp, "corp-session-sub"),
          ),
        );
        assert.equal(await sessionUserId(runningApp(), freshCorpCookie), member.id);
        const endedBeforeClientChange = (await ended()).length;
        await restartNamed(
          { includeCorp: true },
          { "occ-oidc-corp/client-id": "session-corp-client-rotated" },
        );
        assert.equal((await ended()).length, endedBeforeClientChange, "no startup wipe");
        assert.equal(await sessionUserId(runningApp(), freshCorpCookie), undefined);
        assert.equal(await sessionUserId(runningApp(), partnerCookie), member.id);
        assert.equal(await sessionUserId(runningApp(), recoveryCookie), admin.id);
        const clientChangeAudits = (await ended()).slice(endedBeforeClientChange);
        assert.equal(clientChangeAudits.length, 1);
        assert.equal(first(clientChangeAudits).details?.providerId, corpProviderId);
        assert.equal(first(clientChangeAudits).details?.reason, "PROVIDER_NOT_CONFIGURED");
      },
    );
  },
);
