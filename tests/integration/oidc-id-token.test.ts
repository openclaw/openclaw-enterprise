import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { startApi, startupFailureFields } from "../../apps/controller/src/api-startup.ts";
import { humanLoginConfiguration } from "../../apps/controller/src/auth/index.ts";
import { verifyIdToken, type IdTokenExpectation } from "../../apps/controller/src/auth/id-token.ts";
import {
  exchangeOidcSubject,
  oidcLoginConfiguration,
  oidcLoginConfigurations,
  oidcNonce,
  oidcProviderId,
} from "../../apps/controller/src/auth/oidc.ts";
import type { ProviderFailure } from "../../apps/controller/src/auth/provider-transport.ts";
import { emitOccLogEvent } from "../../apps/controller/src/logging.ts";
import { syntheticCredentialUrl } from "../fixtures/synthetic-credential-url.mjs";
import { encodeSegment as encode, idTokenSigner, rsaSigningKey } from "../helpers/id-token.ts";
import { captureLogs, logAt } from "./common-logging-output.ts";

// An Auth0-shaped issuer: the trailing slash is part of `iss`.
const issuer = "https://tenant.idp.example.test/";
const clientId = "fixture-oidc-client";
const subject = "auth0|65f0c1d2e3a4b5c6d7e8f901";
const nonce = oidcNonce("test-only-authentication-secret", "s".repeat(43));
const now = Date.UTC(2030, 0, 1);
const seconds = Math.floor(now / 1000);
const environment = {
  OCC_AUTH_OIDC_ISSUER: issuer,
  OCC_AUTH_OIDC_AUTHORIZATION_URL: "https://tenant.idp.example.test/authorize",
  OCC_AUTH_OIDC_TOKEN_URL: "https://tenant.idp.example.test/oauth/token",
  OCC_AUTH_OIDC_JWKS_URL: "https://tenant.idp.example.test/.well-known/jwks.json",
  OCC_AUTH_OIDC_CLIENT_ID: clientId,
  OCC_AUTH_OIDC_CLIENT_SECRET: "fixture-oidc-secret",
};

const current = rsaSigningKey("current-kid");
const other = rsaSigningKey("other-kid");
const weak = rsaSigningKey("weak-kid", 1024);
const jwks = { keys: [other.jwk, current.jwk, weak.jwk] };
const sign = idTokenSigner(current);

function claims(overrides: Record<string, unknown> = {}) {
  return {
    iss: issuer,
    aud: clientId,
    sub: subject,
    iat: seconds - 10,
    exp: seconds + 3600,
    nonce,
    ...overrides,
  };
}

function token(payload = claims(), options?: Parameters<typeof sign>[1]): string {
  return sign(payload, options);
}

function verified(value: string, expected: Partial<IdTokenExpectation> = {}) {
  return verifyIdToken(value, {
    issuers: new Set([issuer]),
    clientId,
    nonce,
    jwks,
    now,
    ...expected,
  })?.sub;
}

test("OIDC configuration is all or none and pins each configured HTTPS endpoint", () => {
  assert.equal(oidcLoginConfiguration({}), undefined);
  assert.deepEqual(oidcLoginConfiguration(environment), {
    issuer,
    authorizationUrl: "https://tenant.idp.example.test/authorize",
    tokenUrl: "https://tenant.idp.example.test/oauth/token",
    jwksUrl: "https://tenant.idp.example.test/.well-known/jwks.json",
    clientId,
    clientSecret: "fixture-oidc-secret",
    tokenAuth: "client_secret_post",
    displayName: "single sign-on",
  });
  const signedSubject = oidcLoginConfiguration({
    ...environment,
    OCC_SCIM_SOURCE: "directory",
    OCC_SCIM_ANCHOR: "sub",
    OCC_AUTH_OIDC_SCOPES: "  openid  email openid  ",
  });
  assert.equal(signedSubject?.directoryAnchor, "sub");
  assert.deepEqual(signedSubject?.scopes, ["openid", "email"]);
  assert.throws(
    () => oidcLoginConfiguration({ ...environment, OCC_AUTH_OIDC_SCOPES: "email" }),
    /OCC_AUTH_OIDC_SCOPES must be space-delimited OAuth scope tokens including openid/,
  );
  assert.throws(
    () => oidcLoginConfiguration({ ...environment, OCC_AUTH_OIDC_SCOPES: "openid email\tprofile" }),
    /OCC_AUTH_OIDC_SCOPES must be space-delimited OAuth scope tokens including openid/,
  );
  assert.throws(
    () =>
      oidcLoginConfiguration({
        ...environment,
        OCC_SCIM_SOURCE: "directory",
        OCC_SCIM_ANCHOR: "verified-email",
        OCC_AUTH_OIDC_SCOPES: "openid",
      }),
    /must be sub or oid/,
  );
  const keycloak = oidcLoginConfiguration({
    ...environment,
    OCC_AUTH_OIDC_ISSUER: "https://sso.example.test/realms/acme",
    OCC_AUTH_OIDC_AUTHORIZATION_URL:
      "https://sso.example.test:443/realms/acme/protocol/openid-connect/auth",
    OCC_AUTH_OIDC_TOKEN_URL: "https://SSO.example.test/realms/acme/protocol/openid-connect/token",
    OCC_AUTH_OIDC_JWKS_URL: "https://sso.example.test/realms/acme/protocol/openid-connect/certs",
    OCC_AUTH_OIDC_TOKEN_AUTH: "client_secret_basic",
    OCC_AUTH_OIDC_DISPLAY_NAME: "Acme SSO",
  });
  // The issuer stays the configured string; the URLs are normalized.
  assert.ok(keycloak);
  assert.equal(keycloak.issuer, "https://sso.example.test/realms/acme");
  assert.equal(
    keycloak.authorizationUrl,
    "https://sso.example.test/realms/acme/protocol/openid-connect/auth",
  );
  assert.equal(
    keycloak.tokenUrl,
    "https://sso.example.test/realms/acme/protocol/openid-connect/token",
  );
  assert.equal(keycloak.tokenAuth, "client_secret_basic");
  assert.equal(keycloak.displayName, "Acme SSO");

  for (const name of Object.keys(environment)) {
    assert.throws(
      () => oidcLoginConfiguration({ ...environment, [name]: undefined }),
      /OIDC sign-in requires issuer/,
      name,
    );
    assert.throws(
      () => oidcLoginConfiguration({ ...environment, [name]: " " }),
      /OIDC sign-in requires issuer/,
      name,
    );
  }
  assert.throws(
    () => oidcLoginConfiguration({ OCC_AUTH_OIDC_DISPLAY_NAME: "SSO" }),
    /OIDC sign-in requires issuer/,
  );
  for (const value of [
    "http://tenant.idp.example.test/",
    "https://tenant.idp.example.test:8443/",
    // `iss` is compared with the configured string, so even the default port is refused.
    "https://tenant.idp.example.test:443/",
    syntheticCredentialUrl({
      username: "user",
      password: "pass",
      host: "tenant.idp.example.test",
      port: undefined,
      pathname: "/",
    }),
    "https://tenant.idp.example.test/?tenant=1",
    "https://tenant.idp.example.test/#x",
    "https://203.0.113.10/",
    "https://[2001:db8::1]/",
    "https://localhost/",
    "not a url",
  ]) {
    assert.throws(
      () => oidcLoginConfiguration({ ...environment, OCC_AUTH_OIDC_ISSUER: value }),
      /OCC_AUTH_OIDC_ISSUER must be an https URL/,
      value,
    );
  }
  for (const variable of [
    "OCC_AUTH_OIDC_AUTHORIZATION_URL",
    "OCC_AUTH_OIDC_TOKEN_URL",
    "OCC_AUTH_OIDC_JWKS_URL",
  ]) {
    for (const value of [
      "http://tenant.idp.example.test/x",
      "https://127.0.0.1/x",
      "https://169.254.169.254/x",
      "https://localhost/x",
      "https://oauth2.exam\tple.test/token",
      "https://@oauth2.example.test/token",
      "https://other.example.test\\@oauth2.example.test/token",
      "https://toKen.example.test/token",
      "https://ſso.example.test/jwks",
      "https://tenant.idp.example.test:444/x",
      "https://tenant.idp.example.test/x?y=1",
      "https://tenant.idp.example.test/x?",
      "https://tenant.idp.example.test/x#",
      "https://u@tenant.idp.example.test/x",
    ]) {
      assert.throws(
        () => oidcLoginConfiguration({ ...environment, [variable]: value }),
        new RegExp(`${variable} must be an https URL on port 443 with a DNS host name`),
        `${variable}=${value}`,
      );
    }
  }
  assert.throws(
    () => oidcLoginConfiguration({ ...environment, OCC_AUTH_OIDC_TOKEN_AUTH: "private_key_jwt" }),
    /OCC_AUTH_OIDC_TOKEN_AUTH must be client_secret_post or client_secret_basic/,
  );
  for (const value of ["x".repeat(41), "Acme\nSSO", "Acme‮SSO"]) {
    assert.throws(
      () => oidcLoginConfiguration({ ...environment, OCC_AUTH_OIDC_DISPLAY_NAME: value }),
      /OCC_AUTH_OIDC_DISPLAY_NAME must be 1 to 40 printable characters/,
    );
  }
});

test("the provider instance is the exact issuer and client pair", () => {
  const id = oidcProviderId({ issuer, clientId });
  assert.match(id, /^oidc:[0-9a-f]{64}$/);
  assert.notEqual(oidcProviderId({ issuer: issuer.slice(0, -1), clientId }), id);
  assert.notEqual(oidcProviderId({ issuer, clientId: `${clientId}2` }), id);
  assert.notEqual(oidcProviderId({ issuer: "https://partner.idp.example.test/", clientId }), id);
  // The separator keeps (issuer, client) pairs from colliding by concatenation.
  assert.notEqual(
    oidcProviderId({ issuer: "https://a.example.test/x", clientId: "y" }),
    oidcProviderId({ issuer: "https://a.example.test/", clientId: "xy" }),
  );
});

function namedProviders(...keys: string[]) {
  const env: Record<string, string> = { OCC_AUTH_OIDC_PROVIDERS: keys.join(",") };
  for (const key of keys) {
    const p = `OCC_AUTH_OIDC_${key.replaceAll("-", "_").toUpperCase()}`;
    const u = `https://${key}.idp.example.test/`;
    env[`${p}_ISSUER`] = u;
    env[`${p}_AUTHORIZATION_URL`] = `${u}authorize`;
    env[`${p}_TOKEN_URL`] = `${u}oauth/token`;
    env[`${p}_JWKS_URL`] = `${u}.well-known/jwks.json`;
    env[`${p}_CLIENT_ID`] = `${key}-client`;
    env[`${p}_CLIENT_SECRET`] = `${key}-secret`;
  }
  return env;
}

const namedPair = namedProviders("corp", "partner");
const multiEnv = {
  ...namedPair,
  OCC_AUTH_OIDC_CORP_DISPLAY_NAME: "Corp SSO",
  OCC_AUTH_OIDC_CORP_TOKEN_AUTH: "client_secret_basic",
  OCC_AUTH_OIDC_CORP_LEGACY_CALLBACK: "true",
};
const recovery = { OCC_AUTH_RECOVERY_USER_ID: "recovery-user" };
const bad = (env: Record<string, string | undefined>, rx: RegExp, msg?: string) =>
  assert.throws(() => oidcLoginConfigurations(env), rx, msg);

test("named OIDC providers preserve per-provider settings, scopes, legacy callback, and distinct pairs", () => {
  const expectedConfig = (key: string, tokenAuth: string, displayName: string) => {
    const u = `https://${key}.idp.example.test/`;
    return {
      issuer: u,
      authorizationUrl: `${u}authorize`,
      tokenUrl: `${u}oauth/token`,
      jwksUrl: `${u}.well-known/jwks.json`,
      clientId: `${key}-client`,
      clientSecret: `${key}-secret`,
      tokenAuth,
      displayName,
    };
  };
  assert.deepEqual(oidcLoginConfigurations(multiEnv), [
    {
      key: "corp",
      route: "oidc",
      config: expectedConfig("corp", "client_secret_basic", "Corp SSO"),
    },
    {
      key: "partner",
      route: "oidc/partner",
      config: expectedConfig("partner", "client_secret_post", "partner"),
    },
  ]);

  const human = humanLoginConfiguration({ ...multiEnv, ...recovery });
  assert.deepEqual(
    human.oidcProviders?.map((p) => [
      p.key,
      p.route,
      p.config.displayName,
      p.config.recoveryUserId,
    ]),
    [
      ["corp", "oidc", "Corp SSO", "recovery-user"],
      ["partner", "oidc/partner", "partner", "recovery-user"],
    ],
  );
  const hyphen = oidcLoginConfigurations({
    ...namedProviders("corp-sso"),
    OCC_AUTH_OIDC_CORP_SSO_LEGACY_CALLBACK: "false",
  });
  assert.deepEqual(
    hyphen.map((p) => [p.key, p.route, p.config.displayName]),
    [["corp-sso", "oidc/corp-sso", "corp-sso"]],
  );

  const [corp, partner] = oidcLoginConfigurations({
    ...multiEnv,
    OCC_AUTH_OIDC_CORP_SCOPES: "openid profile",
  });
  assert.deepEqual(corp?.config.scopes, ["openid", "profile"]);
  assert.equal(partner?.config.scopes, undefined);

  const keys = Array.from({ length: 8 }, (_, i) => `p${i + 1}`);
  assert.equal(oidcLoginConfigurations(namedProviders(...keys)).length, 8);

  const sameIssuer = {
    OCC_AUTH_OIDC_PARTNER_ISSUER: "https://corp.idp.example.test/",
    OCC_AUTH_OIDC_PARTNER_AUTHORIZATION_URL: "https://corp.idp.example.test/authorize",
    OCC_AUTH_OIDC_PARTNER_TOKEN_URL: "https://corp.idp.example.test/oauth/token",
    OCC_AUTH_OIDC_PARTNER_JWKS_URL: "https://corp.idp.example.test/.well-known/jwks.json",
  };
  const sameClient = { OCC_AUTH_OIDC_PARTNER_CLIENT_ID: "corp-client" };
  for (const shared of [sameIssuer, sameClient]) {
    const [a, b] = oidcLoginConfigurations({ ...namedPair, ...shared });
    assert.ok(a && b && oidcProviderId(a.config) !== oidcProviderId(b.config));
  }

  for (const [env, rx] of [
    [namedProviders(...keys, "p9"), /at most 8 providers/],
    [namedProviders("corp", "corp"), /duplicate provider key "corp"/],
    [{ OCC_AUTH_OIDC_PROVIDERS: "" }, /at least one provider key/],
    [{ ...multiEnv, OCC_AUTH_OIDC_CORP_SCOPES: "profile" }, /openid/],
    [{ ...multiEnv, OCC_SCIM_SOURCE: "directory" }, /flat OIDC/],
    [{ ...namedProviders("corp"), OCC_SCIM_ANCHOR: "oid" }, /flat OIDC/],
    [{ ...namedPair, ...sameIssuer, ...sameClient }, /distinct issuer and client ID pairs/],
    [
      { ...multiEnv, OCC_AUTH_OIDC_PARTNER_LEGACY_CALLBACK: "true" },
      /Duplicate OIDC provider route "oidc"/,
    ],
  ] as const) {
    bad(env, rx);
  }
  const badKeys = [
    " ",
    "corp, partner",
    " corp",
    "corp,",
    ",corp",
    "corp,,partner",
    "Corp",
    "corp_sso",
    "1corp",
    "-corp",
    "a".repeat(33),
  ];
  for (const k of badKeys) {
    bad({ OCC_AUTH_OIDC_PROVIDERS: k }, /invalid provider key/, JSON.stringify(k));
  }
  const mixed: Record<string, string>[] = [
    { OCC_AUTH_OIDC_ISSUER: issuer },
    { OCC_AUTH_OIDC_DISPLAY_NAME: "Legacy" },
    { OCC_AUTH_OIDC_TOKEN_AUTH: "client_secret_basic" },
    { OCC_AUTH_OIDC_ENROLLMENT: "{}" },
  ];
  for (const m of mixed) {
    bad({ ...multiEnv, ...m }, /Legacy OCC_AUTH_OIDC_\* variables cannot be combined/);
  }
  for (const orphan of [
    { ...environment, OCC_AUTH_OIDC_TYPO: "x" },
    { ...environment, OCC_AUTH_OIDC_CORP_ISSUER: "https://corp.idp.example.test/" },
    { OCC_AUTH_OIDC_TYPO: "x" },
    { ...multiEnv, OCC_AUTH_OIDC_CORP_TYPO: "x" },
    { ...multiEnv, OCC_AUTH_OIDC_EXTRA_ISSUER: "https://extra.idp.example.test/" },
  ]) {
    bad(orphan, /Unexpected OIDC environment variable:/);
  }
  for (const f of ["", "yes", "1", "TRUE"]) {
    bad({ ...multiEnv, OCC_AUTH_OIDC_PARTNER_LEGACY_CALLBACK: f }, /must be true or false/, f);
  }
});

test("OIDC rejects control characters, invalid/duplicate labels, and reserves Google when enabled", () => {
  const urlVars = [
    "OCC_AUTH_OIDC_ISSUER",
    "OCC_AUTH_OIDC_AUTHORIZATION_URL",
    "OCC_AUTH_OIDC_TOKEN_URL",
    "OCC_AUTH_OIDC_JWKS_URL",
  ] as const;
  for (const c of ["\0", "\u0007", "\u001b", "\u007f"]) {
    for (const v of urlVars) {
      const rx = new RegExp(`${v} must be an https URL on port 443 with a DNS host name`);
      assert.throws(() => oidcLoginConfiguration({ ...environment, [v]: environment[v] + c }), rx);
    }
    for (const v of ["OCC_AUTH_OIDC_CLIENT_ID", "OCC_AUTH_OIDC_CLIENT_SECRET"]) {
      const rx = new RegExp(`${v} must not contain control characters`);
      assert.throws(() => oidcLoginConfiguration({ ...environment, [v]: `value${c}end` }), rx);
    }
    bad(
      { ...multiEnv, OCC_AUTH_OIDC_CORP_CLIENT_SECRET: `secret${c}x` },
      /OCC_AUTH_OIDC_CORP_CLIENT_SECRET must not contain control characters/,
    );
  }

  for (const label of ["", "   ", "\u3000\u00a0", "Corp\nSSO", "x".repeat(41)]) {
    bad({ ...multiEnv, OCC_AUTH_OIDC_PARTNER_DISPLAY_NAME: label }, /1 to 40 printable characters/);
  }
  const dup = /Duplicate OIDC sign-in button label/;
  const pairs: [string, string?][] = [
    ["Corp SSO", "corp sso"],
    ["Corp  SSO", "Corp SSO"],
    ["Équipe", "équipe"],
    ["PARTNER"],
  ];
  for (const [cLabel, pLabel] of pairs) {
    const env: Record<string, string> = { ...namedPair, OCC_AUTH_OIDC_CORP_DISPLAY_NAME: cLabel };
    if (pLabel !== undefined) {
      env.OCC_AUTH_OIDC_PARTNER_DISPLAY_NAME = pLabel;
    }
    bad(env, dup);
  }

  const google = {
    OCC_AUTH_GOOGLE_CLIENT_ID: "g.apps.googleusercontent.com",
    OCC_AUTH_GOOGLE_CLIENT_SECRET: "g-secret",
  };
  assert.equal(
    humanLoginConfiguration({ ...multiEnv, ...recovery, ...google }).oidcProviders?.length,
    2,
  );
  for (const label of ["Google", "google", "GOOGLE"]) {
    const flat = { ...environment, ...recovery, OCC_AUTH_OIDC_DISPLAY_NAME: label };
    const named = { ...multiEnv, ...recovery, OCC_AUTH_OIDC_PARTNER_DISPLAY_NAME: label };
    assert.equal(humanLoginConfiguration(flat).oidcProviders?.[0]?.config.displayName, label);
    assert.equal(humanLoginConfiguration(named).oidcProviders?.[1]?.config.displayName, label);
    assert.throws(() => humanLoginConfiguration({ ...flat, ...google }), dup, label);
    assert.throws(() => humanLoginConfiguration({ ...named, ...google }), dup, label);
  }
  const byKey = { ...namedProviders("google"), ...recovery };
  assert.equal(humanLoginConfiguration(byKey).oidcProviders?.[0]?.config.displayName, "google");
  assert.throws(() => humanLoginConfiguration({ ...byKey, ...google }), dup);
});

test("API startup logs OIDC remedies without provider settings or credentials", async () => {
  const api = {
    NODE_ENV: "development",
    OCC_HOST: "127.0.0.1",
    OCC_PORT: "8080",
    OCC_AUTH_BASE_URL: "https://console.occ-dev-example.oce.localhost:8443",
    OCC_AGENT_NATIVE_ADMIN_DOMAIN: "agents.occ-dev-example.oce.localhost",
    ...recovery,
  };
  const { OCC_AUTH_OIDC_CORP_CLIENT_ID: _, ...typoBase } = namedProviders("corp");
  const leaked =
    /CLIENT_IDD|private[-_ ]marker|fixture-oidc-|(?:corp|partner)-(?:secret|client)|idp\.example\.test/i;
  const cases: [Record<string, string>, RegExp][] = [
    [{ ...typoBase, OCC_AUTH_OIDC_CORP_CLIENT_IDD: "private-marker" }, /missing or empty OIDC/],
    [{ ...environment, OCC_AUTH_OIDC_DISPLAY_NAME: "private-marker".repeat(4) }, /DISPLAY_NAME/],
    [{ ...environment, OCC_AUTH_OIDC_PRIVATE_MARKER: "" }, /Remove unknown OCC_AUTH_OIDC_/],
    [{ ...environment, OCC_AUTH_OIDC_CLIENT_SECRET: "private-marker\u200bvalue" }, /credentials/],
    [
      {
        ...multiEnv,
        OCC_AUTH_OIDC_CORP_DISPLAY_NAME: "Private Marker",
        OCC_AUTH_OIDC_PARTNER_DISPLAY_NAME: "private marker",
      },
      /distinct DISPLAY_NAME/,
    ],
  ];
  for (const [settings, remedy] of cases) {
    await assert.rejects(startApi({ ...api, ...settings }), (error: unknown) => {
      const fields = startupFailureFields(error);
      const { logger, lines } = captureLogs("occ-api");
      emitOccLogEvent(logger, { event: "startup-error", ...fields });
      const event = logAt(lines, 0);
      assert.equal(event.code, "OIDC_PROVIDER_SETTINGS_INVALID");
      assert.ok(typeof event.reason === "string" && remedy.test(event.reason));
      assert.deepEqual(fields, { code: event.code, reason: event.reason });
      assert.doesNotMatch(JSON.stringify({ fields, lines }), leaked);
      return true;
    });
  }
  await assert.rejects(
    startApi({ ...api, ...multiEnv, OCC_AUTH_SECRET: "short" }),
    (e: unknown) => {
      assert.deepEqual(startupFailureFields(e), { code: "AUTH_SECRET_INVALID" });
      return true;
    },
  );
});

test("a valid ID token yields its subject", () => {
  assert.equal(verified(token()), subject);
  assert.equal(verified(token(claims({ azp: clientId }))), subject);
  assert.equal(verified(token(claims({ aud: [clientId], azp: clientId }))), subject);
  assert.equal(verified(token(claims({ aud: [clientId] }))), subject);
  assert.equal(verified(token(claims({ nbf: seconds + 60 }))), subject);
  assert.equal(verified(token(claims({ sub: "~".repeat(255) }))), "~".repeat(255));
});

test("issuer, audience and nonce must match exactly", () => {
  // The configured issuer is compared byte for byte, trailing slash included.
  assert.equal(verified(token(claims({ iss: issuer.slice(0, -1) }))), undefined);
  assert.equal(verified(token(claims({ iss: `${issuer}/` }))), undefined);
  assert.equal(verified(token(claims({ iss: "https://TENANT.idp.example.test/" }))), undefined);
  assert.equal(verified(token(claims({ iss: "https://accounts.google.com" }))), undefined);
  assert.equal(verified(token(claims({ aud: "other" }))), undefined);
  assert.equal(verified(token(claims({ aud: [clientId, "api"] }))), undefined);
  // The client is the only trusted audience: an extra one is refused even when azp names
  // the client, and so are empty, malformed or duplicate lists.
  assert.equal(verified(token(claims({ aud: [clientId, "api"], azp: clientId }))), undefined);
  assert.equal(verified(token(claims({ aud: ["api", clientId], azp: clientId }))), undefined);
  assert.equal(verified(token(claims({ aud: [clientId, clientId], azp: clientId }))), undefined);
  assert.equal(verified(token(claims({ aud: [clientId, 7], azp: clientId }))), undefined);
  assert.equal(verified(token(claims({ aud: [] }))), undefined);
  assert.equal(verified(token(claims({ aud: [[clientId]] }))), undefined);
  assert.equal(verified(token(claims({ aud: undefined }))), undefined);
  assert.equal(verified(token(claims({ azp: "other" }))), undefined);
  assert.equal(verified(token(claims({ aud: [clientId], azp: "other" }))), undefined);
  assert.equal(verified(token(claims({ nonce: "other" }))), undefined);
  assert.equal(verified(token(claims({ nonce: undefined }))), undefined);
  assert.equal(verified(token(claims({ nonce: "" })), { nonce: "" }), undefined);
  assert.equal(
    nonce,
    createHmac("sha256", "test-only-authentication-secret")
      .update(`oce-oidc-nonce\0${"s".repeat(43)}`)
      .digest("base64url"),
  );
});

test("exp, iat and nbf are enforced", () => {
  assert.equal(verified(token(claims({ exp: seconds }))), undefined);
  assert.equal(verified(token(claims({ exp: undefined }))), undefined);
  assert.equal(verified(token(claims({ iat: seconds + 61 }))), undefined);
  assert.equal(verified(token(claims({ iat: seconds + 60 }))), subject);
  assert.equal(verified(token(claims({ iat: seconds - 3601 }))), undefined);
  assert.equal(verified(token(claims({ iat: seconds - 3600 }))), subject);
  assert.equal(verified(token(claims({ iat: String(seconds) }))), undefined);
  assert.equal(verified(token(claims({ nbf: seconds + 61 }))), undefined);
  assert.equal(verified(token(claims({ nbf: String(seconds) }))), undefined);
  assert.equal(verified(token(claims({ nbf: null }))), undefined);
});

test("only RS256 from a 2,048-bit JWKS key named by kid verifies", () => {
  const payload = claims();
  const unsigned = `${encode({ alg: "none", kid: current.kid })}.${encode(payload)}.`;
  assert.equal(verified(unsigned), undefined);
  assert.equal(verified(`${unsigned}AA`), undefined);
  const hsInput = `${encode({ alg: "HS256", kid: current.kid })}.${encode(payload)}`;
  const modulus = current.jwk.n;
  assert.ok(typeof modulus === "string", "Expected an RSA modulus");
  for (const secret of ["fixture-oidc-secret", modulus]) {
    // HS256 under the client secret or the published RSA modulus is never a signature.
    const hs = createHmac("sha256", secret).update(hsInput).digest("base64url");
    assert.equal(verified(`${hsInput}.${hs}`), undefined);
  }
  assert.equal(
    verified(token(payload, { header: { alg: "RS512", kid: current.kid }, algorithm: "sha512" })),
    undefined,
  );
  // The header's alg is checked itself, not only implied by the signature that verifies.
  assert.equal(verified(token(payload, { header: { alg: "RS512", kid: current.kid } })), undefined);
  assert.equal(verified(token(payload, { header: { alg: "RS256" } })), undefined);
  assert.equal(verified(token(payload, { header: { alg: "RS256", kid: "unknown" } })), undefined);
  // A correctly signed token is refused when its key is below the floor.
  assert.equal(
    verified(token(payload, { header: { alg: "RS256", kid: weak.kid }, key: weak.privateKey })),
    undefined,
  );
  // Signed by a key the JWKS does not name for this kid.
  assert.equal(
    verified(token(payload, { header: { alg: "RS256", kid: current.kid }, key: other.privateKey })),
    undefined,
  );
  // Keys carried or located by the header are refused even when the JWKS key verifies.
  for (const member of ["jwk", "jku", "x5c", "x5u", "crit"]) {
    assert.equal(
      verified(token(payload, { header: { alg: "RS256", kid: current.kid, [member]: "x" } })),
      undefined,
      member,
    );
  }
  // A signature never carries over to another payload.
  const [header, , signature] = token(payload).split(".");
  assert.equal(verified(`${header}.${encode(claims({ sub: "1" }))}.${signature}`), undefined);
  // The JWKS key must itself be an RS256 signing key.
  assert.equal(
    verified(token(payload), { jwks: { keys: [{ ...current.jwk, alg: "RS512" }] } }),
    undefined,
  );
  assert.equal(
    verified(token(payload), { jwks: { keys: [{ ...current.jwk, use: "enc" }] } }),
    undefined,
  );
  assert.equal(
    verified(token(payload), { jwks: { keys: [{ ...current.jwk, kty: "EC" }] } }),
    undefined,
  );
  // A header without kid never selects a JWKS key, even one that has no kid either.
  assert.equal(
    verified(token(payload, { header: { alg: "RS256" } }), {
      jwks: { keys: [{ ...current.jwk, kid: undefined }] },
    }),
    undefined,
  );
  for (const unusable of [{ keys: [] }, {}, null, "not a jwks"]) {
    assert.equal(verified(token(payload), { jwks: unusable }), undefined);
  }
});

test("malformed tokens are rejected", () => {
  const valid = token();
  assert.equal(verified(`${valid}.AAAA`), undefined);
  assert.equal(verified(valid.split(".").slice(0, 2).join(".")), undefined);
  const [header, payload, signature] = valid.split(".");
  assert.ok(header && payload && signature, "Expected three signed token segments");
  // Segments are unpadded base64url: padding and the standard alphabet are refused.
  assert.equal(verified(`${header}.${payload}.${signature}=`), undefined);
  assert.equal(verified(`${header}.${payload.slice(0, -1)}+.${signature}`), undefined);
  assert.equal(verified(`${encode("not json")}.${payload}.${signature}`), undefined);
  assert.equal(verified(""), undefined);
});

test("subject must be 1-255 printable ASCII characters", () => {
  assert.equal(verified(token(claims({ sub: undefined }))), undefined);
  assert.equal(verified(token(claims({ sub: "" }))), undefined);
  assert.equal(verified(token(claims({ sub: "1".repeat(256) }))), undefined);
  assert.equal(verified(token(claims({ sub: "has space" }))), undefined);
  assert.equal(verified(token(claims({ sub: "é" }))), undefined);
  assert.equal(verified(token(claims({ sub: 42 }))), undefined);
});

test("code exchange fetches only the pinned token and JWKS URLs", async (t) => {
  const configuredOidc = oidcLoginConfiguration(environment);
  assert.ok(configuredOidc);
  const { enrollment, ...config } = configuredOidc;
  assert.equal(enrollment, undefined, "OIDC fixture must not configure enrollment");
  const redirectURI = "https://console.example.test/api/auth/providers/oidc/callback";
  const live = claims({
    iat: Math.floor(Date.now() / 1000) - 5,
    exp: Math.floor(Date.now() / 1000) + 600,
  });
  const json = (value: unknown, status = 200) => Response.json(value, { status });
  let respond: (url: string) => Response | Promise<Response> = (url) =>
    url === environment.OCC_AUTH_OIDC_TOKEN_URL
      ? json({ access_token: "fixture-access", id_token: token(live), token_type: "Bearer" })
      : json(jwks);
  const requests: {
    url: string;
    method: string;
    redirect: RequestInit["redirect"];
    body: RequestInit["body"];
    authorization: string | null;
  }[] = [];
  t.mock.method(globalThis, "fetch", (async (input, init) => {
    const url = String(input);
    assert.ok(init, "The provider transport must supply request options");
    requests.push({
      url,
      method: init.method ?? "GET",
      redirect: init.redirect,
      body: init.body,
      authorization: new Headers(init.headers).get("authorization"),
    });
    return respond(url);
  }) satisfies typeof fetch);

  assert.deepEqual(
    await exchangeOidcSubject(config, "code-1", "v".repeat(43), redirectURI, nonce),
    { subject },
  );
  assert.deepEqual(
    requests.map(({ url, method, redirect }) => [url, method, redirect]),
    [
      [environment.OCC_AUTH_OIDC_TOKEN_URL, "POST", "error"],
      [environment.OCC_AUTH_OIDC_JWKS_URL, "GET", "error"],
    ],
  );
  const [postRequest] = requests;
  assert.ok(postRequest);
  const post = new URLSearchParams(String(postRequest.body));
  assert.equal(post.get("client_id"), clientId);
  assert.equal(post.get("client_secret"), "fixture-oidc-secret");
  assert.equal(post.get("code"), "code-1");
  assert.equal(post.get("code_verifier"), "v".repeat(43));
  assert.equal(post.get("redirect_uri"), redirectURI);
  assert.equal(postRequest.authorization, null);

  // client_secret_basic moves the credentials into the Authorization header.
  requests.length = 0;
  assert.deepEqual(
    await exchangeOidcSubject(
      { ...config, tokenAuth: "client_secret_basic" },
      "code-1",
      "v".repeat(43),
      redirectURI,
      nonce,
    ),
    { subject },
  );
  const [basicRequest] = requests;
  assert.ok(basicRequest);
  const basic = new URLSearchParams(String(basicRequest.body));
  assert.equal(basic.has("client_secret"), false);
  assert.equal(
    basicRequest.authorization,
    `Basic ${Buffer.from(`${clientId}:fixture-oidc-secret`).toString("base64")}`,
  );

  const rejectedIdentity = { denial: "EXTERNAL_IDENTITY_REJECTED" };
  // The bounded failure is what the callback logs for operators.
  const unavailable = (failure: ProviderFailure) => ({ denial: "PROVIDER_UNAVAILABLE", failure });
  assert.deepEqual(
    await exchangeOidcSubject(config, "code-1", "v".repeat(43), redirectURI, "other"),
    rejectedIdentity,
  );
  respond = (url) =>
    url === environment.OCC_AUTH_OIDC_TOKEN_URL ? json({ access_token: "x" }) : json(jwks);
  assert.deepEqual(
    await exchangeOidcSubject(config, "code-1", "v".repeat(43), redirectURI, nonce),
    rejectedIdentity,
  );
  respond = () => json({ error: "invalid_grant" }, 400);
  assert.deepEqual(
    await exchangeOidcSubject(config, "code-1", "v".repeat(43), redirectURI, nonce),
    rejectedIdentity,
  );
  // Key rotation: the JWKS is read for each callback, so a new key verifies at once.
  const rotated = rsaSigningKey("rotated-kid");
  respond = (url) =>
    url === environment.OCC_AUTH_OIDC_TOKEN_URL
      ? json({
          id_token: token(live, {
            header: { alg: "RS256", kid: rotated.kid },
            key: rotated.privateKey,
          }),
        })
      : json({ keys: [rotated.jwk] });
  assert.deepEqual(
    await exchangeOidcSubject(config, "code-1", "v".repeat(43), redirectURI, nonce),
    { subject },
  );
  respond = (url) =>
    url === environment.OCC_AUTH_OIDC_TOKEN_URL
      ? json({ id_token: token(live) })
      : new Response("x".repeat(64 * 1024 + 1));
  assert.deepEqual(
    await exchangeOidcSubject(config, "code-1", "v".repeat(43), redirectURI, nonce),
    unavailable({ step: "jwks", cause: "oversized_response" }),
  );
  respond = () => json({}, 503);
  assert.deepEqual(
    await exchangeOidcSubject(config, "code-1", "v".repeat(43), redirectURI, nonce),
    unavailable({ step: "token", cause: "http_status", status: 503 }),
  );
  respond = () => Promise.reject(new TypeError("fetch failed"));
  assert.deepEqual(
    await exchangeOidcSubject(config, "code-1", "v".repeat(43), redirectURI, nonce),
    unavailable({ step: "token", cause: "network" }),
  );
});
