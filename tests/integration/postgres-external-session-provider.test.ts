import assert from "node:assert/strict";
import test from "node:test";
import { asRecord } from "../../packages/utils/src/index.ts";
import {
  assertProviderAttached,
  clientAddresses,
  consoleOrigin as origin,
  currentSession,
  defaultInstallSettings,
  fakeOidc,
  fixtureOidcIssuer,
  googleUpgradeSettings,
  memoryLogger,
  oidcUpgradeSettings,
} from "../helpers/production-sign-in.mjs";
import { fakeGoogle, googleSignIn } from "../helpers/google-sign-in.ts";
import { cookieHeaderFromSetCookie } from "../helpers/auth-session.ts";
import { providerInstanceId } from "../helpers/human-login-transport.ts";
import type { OidcIssuerEndpoints } from "../helpers/oidc-provider.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import {
  preparePostgresSignInInstallation,
  type SignInApp,
} from "../helpers/postgres-sign-in-installation.ts";
import {
  accountPrincipalId,
  attachOidc,
  events,
  first,
  namedOidcProviders,
  oidcSignIn,
  passwordSignIn,
  readAccount,
  signedInHeaders,
} from "../helpers/postgres-sign-in-test-boundaries.ts";
import type { SignInSettings } from "../helpers/sign-in-chart.ts";
import { waitUntil } from "../helpers/wait-for.ts";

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

    const log = memoryLogger();
    async function restart(options: ProviderOptions = {}, overrides: SecretOverrides = {}) {
      await app?.close();
      app = undefined;
      // close() drains this app's writer, but a shutdown timeout can lose observations.
      const gap = events(log.events.splice(0)).some(
        ({ event, state }) => event === "audit.delivery_health" && state === "gap",
      );
      app = await composeApp(settingsFor(admin.id, options), {
        secrets: { ...secrets, ...overrides },
        logger: log.logger,
      });
      assert.equal(gap, false, "session audits must finish delivery without gaps");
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
    const endedIds = async () => new Set((await ended()).map(({ id }) => id));
    const memberPrincipal = () => accountPrincipalId(pool, member.id);
    async function assertSessionEnded(before: ReadonlySet<string>, providerId: string) {
      const audits = (await ended()).filter(({ id }) => !before.has(id));
      assert.equal(audits.length, 1, `one audit for the ${providerId} session`);
      const audit = first(audits);
      assert.equal(audit.kind, "mutation");
      assert.equal(audit.outcome, "success");
      assert.equal(audit.actorId, await memberPrincipal());
      assert.ok(audit.details);
      assert.equal(audit.details.userId, member.id);
      assert.equal(audit.details.providerId, providerId);
      assert.equal(audit.details.reason, "PROVIDER_NOT_CONFIGURED");
      const { rows } = await pool.query<{ provider_id: string }>(
        "SELECT provider_id FROM occ.account WHERE id = $1",
        [audit.details.methodId],
      );
      const method = first(rows);
      assert.equal(method.provider_id, providerId);
    }

    // Restarts under a changed configuration and expects exactly `gone` to have ended.
    async function assertEnds(
      cookies: SessionCookies,
      options: ProviderOptions,
      overrides: SecretOverrides,
      gone: ExternalProvider,
    ) {
      const before = await endedIds();
      const expected = Object.fromEntries(kinds.map((kind) => [kind, kind !== gone]));
      try {
        await restart(options, overrides);
        // The previous writer has stopped. Only reading the session should end it.
        assert.deepEqual(await endedIds(), before);
        assert.deepEqual(await live(cookies), expected);
        // A second read neither revives the session nor audits it again.
        assert.deepEqual(await live(cookies), expected);
        await waitUntil(`the ${gone} session end audit`, async () =>
          (await ended()).some(
            ({ id, details }) => !before.has(id) && details?.providerId === instances[gone],
          ),
        );
      } finally {
        await restart();
      }
      await assertSessionEnded(before, instances[gone]);
      // Restoring the configuration does not revive an ended session.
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
      const before = await endedIds();
      await restart();
      assert.deepEqual(await live(cookies), {
        password: true,
        google: true,
        oidc: true,
      });
      await restart();
      assert.deepEqual(await endedIds(), before);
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
      "named OIDC isolates secret rotation, provider removal, and client ID changes",
      async () => {
        const { corp, partner } = namedOidcProviders(t, {
          corp: {
            issuer: "https://corp.session-provider.example.test/",
            clientId: "session-corp-client",
            clientSecret: "session-corp-secret-v1",
          },
          partner: {
            issuer: "https://partner.session-provider.example.test/",
            clientId: "session-partner-client",
            clientSecret: "session-partner-secret",
          },
        });
        const corpProviderId = providerInstanceId("oidc", corp.identity);
        async function restartNamed(
          providers: "corp,partner" | "partner",
          overrides: SecretOverrides = {},
        ) {
          await app?.close();
          app = undefined;
          const settings = {
            ...defaultInstallSettings,
            OCC_AGENT_NATIVE_ADMIN_ENABLED: "false",
            OCC_AUTH_RECOVERY_USER_ID: admin.id,
            OCC_AUTH_PASSWORD_SIGN_IN: "recovery-only",
            OCC_AUTH_OIDC_PROVIDERS: providers,
            ...(providers === "partner" ? {} : corp.settings),
            ...partner.settings,
          };
          app = await composeApp(settings, {
            secrets: { ...secrets, ...corp.secrets, ...partner.secrets, ...overrides },
          });
        }

        await restartNamed("corp,partner");
        const recovery = await signedInHeaders(runningApp(), origin, admin, address());
        for (const [key, provider] of [
          ["corp", corp],
          ["partner", partner],
        ] as const) {
          const attached = await attachOidc(
            runningApp(),
            recovery,
            member.id,
            `${key}-session-sub`,
            {
              key,
              ...provider.expected,
            },
          );
          assert.equal(attached.statusCode, 200, key);
        }
        const startCorp = () =>
          corp.start(runningApp(), "oidc/corp", { subject: "corp-session-sub" }, address());
        const startPartner = () =>
          partner.start(
            runningApp(),
            "oidc/partner",
            { subject: "partner-session-sub" },
            address(),
          );
        const firstCorp = await startCorp();
        const corpCookie = callbackCookie("oidc", await firstCorp.callback(runningApp()));
        const firstPartner = await startPartner();
        const partnerCookie = callbackCookie("oidc", await firstPartner.callback(runningApp()));
        const user = (cookie: string) => sessionUserId(runningApp(), cookie);
        async function assertOtherSessions() {
          assert.equal(await user(partnerCookie), member.id);
          assert.equal(await user(recovery.cookie), admin.id);
        }
        assert.equal(await user(corpCookie), member.id);
        await assertOtherSessions();

        // Sessions survive rotation. Pending attempts cannot finish with the replacement secret.
        const inflightCorp = await startCorp();
        const inflightPartner = await startPartner();
        await restartNamed("corp,partner", {
          "occ-oidc-corp/client-secret": "session-corp-secret-v2",
        });
        assert.equal(await user(corpCookie), member.id);
        await assertOtherSessions();

        const corpRequestsBefore = corp.idp.requests;
        const staleCorp = await inflightCorp.callback(runningApp());
        assert.equal(staleCorp.statusCode, 302);
        assert.equal(staleCorp.headers.location, "/console/?authError=oidc/corp");
        assert.equal(corp.idp.requests, corpRequestsBefore, "stale attempt rejected before IdP");
        const validPartner = await inflightPartner.callback(runningApp());
        assert.equal(validPartner.statusCode, 302);
        assert.equal(await user(callbackCookie("oidc", validPartner)), member.id);

        // Removing a provider ends its session on first read, with one audit even after a second read.
        const beforeRemoval = await endedIds();
        await restartNamed("partner");
        assert.deepEqual(await endedIds(), beforeRemoval, "no session-end audit at startup");
        await assertOtherSessions();
        assert.equal(
          (await passwordSignIn(runningApp(), origin, admin, address())).statusCode,
          200,
        );
        assert.equal(await currentSession(runningApp(), corpCookie), null);
        assert.equal(await currentSession(runningApp(), corpCookie), null);
        await restartNamed("partner");
        await assertSessionEnded(beforeRemoval, corpProviderId);
        await assertOtherSessions();

        // Changing only the client ID also retires the original instance on read.
        await restartNamed("corp,partner");
        const freshCorp = await startCorp();
        const freshCookie = callbackCookie("oidc", await freshCorp.callback(runningApp()));
        assert.equal(await user(freshCookie), member.id);
        const beforeChange = await endedIds();
        await restartNamed("corp,partner", {
          "occ-oidc-corp/client-id": "session-corp-client-rotated",
        });
        assert.deepEqual(await endedIds(), beforeChange, "no session-end audit at startup");
        assert.equal(await currentSession(runningApp(), freshCookie), null);
        await assertOtherSessions();
        await restartNamed("corp,partner");
        await assertSessionEnded(beforeChange, corpProviderId);
      },
    );
  },
);
