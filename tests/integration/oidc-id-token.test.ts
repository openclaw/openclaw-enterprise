import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { humanLoginConfiguration } from "../../apps/controller/src/auth/index.ts";
import { verifyIdToken, type IdTokenExpectation } from "../../apps/controller/src/auth/id-token.ts";
import {
  exchangeOidcSubject,
  oidcLoginConfiguration,
  oidcLoginConfigurations,
  oidcNonce,
  oidcProviderId,
  validateOidcProviders,
} from "../../apps/controller/src/auth/oidc.ts";
import type { ProviderFailure } from "../../apps/controller/src/auth/provider-transport.ts";
import { syntheticCredentialUrl } from "../fixtures/synthetic-credential-url.mjs";
import { encodeSegment as encode, idTokenSigner, rsaSigningKey } from "../helpers/id-token.ts";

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
  // Same issuer with a different client ID produces a distinct provider instance.
  assert.notEqual(oidcProviderId({ issuer, clientId: `${clientId}2` }), id);
  // Different issuer with the same client ID produces a distinct provider instance.
  assert.notEqual(oidcProviderId({ issuer: issuer.slice(0, -1), clientId }), id);
  assert.notEqual(oidcProviderId({ issuer: "https://partner.idp.example.test/", clientId }), id);
  // The separator keeps (issuer, client) pairs from colliding by concatenation.
  assert.notEqual(
    oidcProviderId({ issuer: "https://a.example.test/x", clientId: "y" }),
    oidcProviderId({ issuer: "https://a.example.test/", clientId: "xy" }),
  );
});

test("named multi-provider OIDC configuration parses providers and enforces strict validation", () => {
  const namedEnv = (
    key: string,
    host: string,
    overrides: Readonly<Record<string, string | undefined>> = {},
  ): Record<string, string | undefined> => {
    const prefix = `OCC_AUTH_OIDC_${key.replaceAll("-", "_").toUpperCase()}_`;
    return {
      [`${prefix}ISSUER`]: `https://${host}/`,
      [`${prefix}AUTHORIZATION_URL`]: `https://${host}/authorize`,
      [`${prefix}TOKEN_URL`]: `https://${host}/oauth/token`,
      [`${prefix}JWKS_URL`]: `https://${host}/.well-known/jwks.json`,
      [`${prefix}CLIENT_ID`]: `${key}-client`,
      [`${prefix}CLIENT_SECRET`]: `${key}-secret`,
      ...Object.fromEntries(
        Object.entries(overrides).map(([suffix, value]) => [`${prefix}${suffix}`, value]),
      ),
    };
  };

  // Multi-provider parse: legacyCallback on at most one, default displayName = key.
  const multiEnv = {
    OCC_AUTH_OIDC_PROVIDERS: "corp,partner",
    ...namedEnv("corp", "corp.idp.example.test", {
      DISPLAY_NAME: "Corp SSO",
      TOKEN_AUTH: "client_secret_basic",
      LEGACY_CALLBACK: "true",
    }),
    ...namedEnv("partner", "partner.idp.example.test"),
  };
  assert.deepEqual(oidcLoginConfigurations(multiEnv), [
    {
      key: "corp",
      route: "oidc",
      config: {
        issuer: "https://corp.idp.example.test/",
        authorizationUrl: "https://corp.idp.example.test/authorize",
        tokenUrl: "https://corp.idp.example.test/oauth/token",
        jwksUrl: "https://corp.idp.example.test/.well-known/jwks.json",
        clientId: "corp-client",
        clientSecret: "corp-secret",
        tokenAuth: "client_secret_basic",
        displayName: "Corp SSO",
      },
    },
    {
      key: "partner",
      route: "oidc/partner",
      config: {
        issuer: "https://partner.idp.example.test/",
        authorizationUrl: "https://partner.idp.example.test/authorize",
        tokenUrl: "https://partner.idp.example.test/oauth/token",
        jwksUrl: "https://partner.idp.example.test/.well-known/jwks.json",
        clientId: "partner-client",
        clientSecret: "partner-secret",
        tokenAuth: "client_secret_post",
        displayName: "partner",
      },
    },
  ]);

  // Hyphenated key maps `-` to `_` in environment variable names and keeps key as default label.
  const hyphenated = oidcLoginConfigurations({
    OCC_AUTH_OIDC_PROVIDERS: "corp-sso",
    ...namedEnv("corp-sso", "corp-sso.idp.example.test", { LEGACY_CALLBACK: "false" }),
  });
  assert.equal(hyphenated.length, 1);
  assert.equal(hyphenated[0]?.key, "corp-sso");
  assert.equal(hyphenated[0]?.route, "oidc/corp-sso");
  assert.equal(hyphenated[0]?.config.displayName, "corp-sso");

  // humanLoginConfiguration returns oidcProviders (with recoveryUserId) and omits legacy oidc.
  const human = humanLoginConfiguration({
    ...multiEnv,
    OCC_AUTH_RECOVERY_USER_ID: "recovery-user",
  });
  assert.equal(human.oidc, undefined);
  assert.equal(human.oidcProviders?.length, 2);
  assert.deepEqual(
    human.oidcProviders?.map((provider) => [
      provider.key,
      provider.route,
      provider.config.displayName,
      provider.config.recoveryUserId,
    ]),
    [
      ["corp", "oidc", "Corp SSO", "recovery-user"],
      ["partner", "oidc/partner", "partner", "recovery-user"],
    ],
  );

  // Up to 8 providers are accepted; 9 are refused.
  const eightKeys = Array.from({ length: 8 }, (_, index) => `p${index + 1}`);
  const eightEnv: Record<string, string | undefined> = {
    OCC_AUTH_OIDC_PROVIDERS: eightKeys.join(","),
    ...Object.assign({}, ...eightKeys.map((key) => namedEnv(key, `${key}.idp.example.test`))),
  };
  assert.equal(oidcLoginConfigurations(eightEnv).length, 8);
  assert.throws(
    () =>
      oidcLoginConfigurations({
        ...eightEnv,
        OCC_AUTH_OIDC_PROVIDERS: [...eightKeys, "p9"].join(","),
        ...namedEnv("p9", "p9.idp.example.test"),
      }),
    /OCC_AUTH_OIDC_PROVIDERS allows at most 8 providers/,
  );

  // Same issuer with different clientId and different issuer with same clientId are both distinct.
  const sameIssuerDistinctClients = oidcLoginConfigurations({
    OCC_AUTH_OIDC_PROVIDERS: "a,b",
    ...namedEnv("a", "shared.idp.example.test", { CLIENT_ID: "client-a" }),
    ...namedEnv("b", "shared.idp.example.test", { CLIENT_ID: "client-b" }),
  });
  assert.notEqual(
    oidcProviderId(sameIssuerDistinctClients[0]!.config),
    oidcProviderId(sameIssuerDistinctClients[1]!.config),
  );
  const distinctIssuersSameClient = oidcLoginConfigurations({
    OCC_AUTH_OIDC_PROVIDERS: "a,b",
    ...namedEnv("a", "a.idp.example.test", { CLIENT_ID: "shared-client" }),
    ...namedEnv("b", "b.idp.example.test", { CLIENT_ID: "shared-client" }),
  });
  assert.notEqual(
    oidcProviderId(distinctIssuersSameClient[0]!.config),
    oidcProviderId(distinctIssuersSameClient[1]!.config),
  );

  // Refusals: mixing legacy flat vars with OCC_AUTH_OIDC_PROVIDERS.
  for (const legacyExtra of [
    { OCC_AUTH_OIDC_ISSUER: issuer },
    { OCC_AUTH_OIDC_DISPLAY_NAME: "Legacy" },
    { OCC_AUTH_OIDC_TOKEN_AUTH: "client_secret_basic" },
    { OCC_AUTH_OIDC_ENROLLMENT: "{}" },
  ]) {
    assert.throws(
      () => oidcLoginConfigurations({ ...multiEnv, ...legacyExtra }),
      /Legacy OCC_AUTH_OIDC_\* variables cannot be combined with OCC_AUTH_OIDC_PROVIDERS/,
    );
  }

  // Refusals: orphan or misspelled OCC_AUTH_OIDC_* vars in both legacy and named modes.
  for (const orphan of [
    { ...environment, OCC_AUTH_OIDC_TYPO: "x" },
    { ...environment, OCC_AUTH_OIDC_CORP_ISSUER: "https://corp.idp.example.test/" },
    { OCC_AUTH_OIDC_TYPO: "x" },
    { ...multiEnv, OCC_AUTH_OIDC_CORP_TYPO: "x" },
    { ...multiEnv, OCC_AUTH_OIDC_EXTRA_ISSUER: "https://extra.idp.example.test/" },
  ]) {
    assert.throws(() => oidcLoginConfigurations(orphan), /Unexpected OIDC environment variable:/);
  }

  // Refusals: empty, whitespace, trailing-comma, duplicate, and invalid key syntax.
  assert.throws(
    () => oidcLoginConfigurations({ OCC_AUTH_OIDC_PROVIDERS: "" }),
    /OCC_AUTH_OIDC_PROVIDERS must list at least one provider key/,
  );
  for (const badKeys of [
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
  ]) {
    assert.throws(
      () => oidcLoginConfigurations({ OCC_AUTH_OIDC_PROVIDERS: badKeys }),
      /OCC_AUTH_OIDC_PROVIDERS contains an invalid provider key/,
      badKeys,
    );
  }
  assert.throws(
    () =>
      oidcLoginConfigurations({
        OCC_AUTH_OIDC_PROVIDERS: "corp,corp",
        ...namedEnv("corp", "corp.idp.example.test"),
      }),
    /OCC_AUTH_OIDC_PROVIDERS contains duplicate provider key "corp"/,
  );

  // Refusals: two LEGACY_CALLBACK=true or invalid boolean values.
  assert.throws(
    () =>
      oidcLoginConfigurations({
        ...multiEnv,
        OCC_AUTH_OIDC_PARTNER_LEGACY_CALLBACK: "true",
      }),
    /Duplicate OIDC provider route "oidc"/,
  );
  for (const badFlag of ["", "yes", "1", "TRUE"]) {
    assert.throws(
      () =>
        oidcLoginConfigurations({
          ...multiEnv,
          OCC_AUTH_OIDC_PARTNER_LEGACY_CALLBACK: badFlag,
        }),
      /OCC_AUTH_OIDC_PARTNER_LEGACY_CALLBACK must be true or false/,
      badFlag,
    );
  }

  // Refusals: whitespace-only or invalid named DISPLAY_NAME.
  for (const blank of ["", "   ", "\u3000\u00a0", "Corp\nSSO", "x".repeat(41)]) {
    assert.throws(
      () =>
        oidcLoginConfigurations({
          ...multiEnv,
          OCC_AUTH_OIDC_PARTNER_DISPLAY_NAME: blank,
        }),
      /OCC_AUTH_OIDC_PARTNER_DISPLAY_NAME must be 1 to 40 printable characters/,
      JSON.stringify(blank),
    );
  }

  // Refusals: NUL and control characters in issuer, clientId, clientSecret, and endpoints.
  for (const control of ["\0", "\u0007", "\u001b", "\u007f"]) {
    assert.throws(
      () =>
        oidcLoginConfiguration({
          ...environment,
          OCC_AUTH_OIDC_ISSUER: `https://tenant.idp.example.test/${control}`,
        }),
      /OCC_AUTH_OIDC_ISSUER must be an https URL/,
    );
    for (const variable of [
      "OCC_AUTH_OIDC_AUTHORIZATION_URL",
      "OCC_AUTH_OIDC_TOKEN_URL",
      "OCC_AUTH_OIDC_JWKS_URL",
    ] as const) {
      assert.throws(
        () =>
          oidcLoginConfiguration({
            ...environment,
            [variable]: `${environment[variable]}${control}`,
          }),
        new RegExp(`${variable} must be an https URL on port 443 with a DNS host name`),
      );
    }
    for (const variable of ["OCC_AUTH_OIDC_CLIENT_ID", "OCC_AUTH_OIDC_CLIENT_SECRET"] as const) {
      assert.throws(
        () =>
          oidcLoginConfiguration({
            ...environment,
            [variable]: `value${control}end`,
          }),
        new RegExp(`${variable} must not contain control characters`),
      );
    }
    assert.throws(
      () =>
        oidcLoginConfigurations({
          ...multiEnv,
          OCC_AUTH_OIDC_CORP_CLIENT_SECRET: `secret${control}x`,
        }),
      /OCC_AUTH_OIDC_CLIENT_SECRET must not contain control characters/,
    );
  }

  // Refusals: duplicate (issuer, clientId) pair across two named providers.
  assert.throws(
    () =>
      oidcLoginConfigurations({
        OCC_AUTH_OIDC_PROVIDERS: "corp,partner",
        ...namedEnv("corp", "same.idp.example.test", { CLIENT_ID: "same-client" }),
        ...namedEnv("partner", "same.idp.example.test", { CLIENT_ID: "same-client" }),
      }),
    /OIDC sign-in providers must use distinct issuer and client ID pairs/,
  );

  // Refusals: case-folded and Unicode label collisions.
  for (const [firstLabel, secondLabel] of [
    ["Corp SSO", "corp sso"],
    ["Équipe", "équipe"],
    ["PARTNER", undefined], // collides with partner's default displayName = "partner"
  ] as const) {
    assert.throws(
      () =>
        oidcLoginConfigurations({
          OCC_AUTH_OIDC_PROVIDERS: "corp,partner",
          ...namedEnv("corp", "corp.idp.example.test", { DISPLAY_NAME: firstLabel }),
          ...namedEnv(
            "partner",
            "partner.idp.example.test",
            secondLabel === undefined ? {} : { DISPLAY_NAME: secondLabel },
          ),
        }),
      /Duplicate OIDC sign-in button label/,
      `${firstLabel} vs ${secondLabel ?? "<default>"}`,
    );
  }

  // Refusals: "Google" label collision when Google is enabled (single and named OIDC),
  // allowed when Google is disabled.
  const googleEnv = {
    OCC_AUTH_GOOGLE_CLIENT_ID: "g.apps.googleusercontent.com",
    OCC_AUTH_GOOGLE_CLIENT_SECRET: "g-secret",
    OCC_AUTH_RECOVERY_USER_ID: "recovery-user",
  };
  for (const label of ["Google", "google", "GOOGLE"]) {
    // Single-provider OIDC: allowed without Google, refused with Google.
    assert.equal(
      humanLoginConfiguration({
        ...environment,
        OCC_AUTH_OIDC_DISPLAY_NAME: label,
        OCC_AUTH_RECOVERY_USER_ID: "recovery-user",
      }).oidc?.displayName,
      label,
    );
    assert.throws(
      () =>
        humanLoginConfiguration({
          ...environment,
          ...googleEnv,
          OCC_AUTH_OIDC_DISPLAY_NAME: label,
        }),
      /Duplicate OIDC sign-in button label/,
      `single OIDC with Google enabled: ${label}`,
    );
    // Named OIDC: allowed without Google, refused with Google.
    assert.equal(
      humanLoginConfiguration({
        ...multiEnv,
        OCC_AUTH_OIDC_PARTNER_DISPLAY_NAME: label,
        OCC_AUTH_RECOVERY_USER_ID: "recovery-user",
      }).oidcProviders?.[1]?.config.displayName,
      label,
    );
    assert.throws(
      () =>
        humanLoginConfiguration({
          ...multiEnv,
          ...googleEnv,
          OCC_AUTH_OIDC_PARTNER_DISPLAY_NAME: label,
        }),
      /Duplicate OIDC sign-in button label/,
      `named OIDC with Google enabled: ${label}`,
    );
  }
  // Named OIDC whose key itself defaults to "google" collides only when Google is enabled.
  const googleKeyNamedEnv = {
    OCC_AUTH_OIDC_PROVIDERS: "google",
    ...namedEnv("google", "google-named.idp.example.test"),
  };
  assert.equal(
    humanLoginConfiguration({
      ...googleKeyNamedEnv,
      OCC_AUTH_RECOVERY_USER_ID: "recovery-user",
    }).oidcProviders?.[0]?.config.displayName,
    "google",
  );
  assert.throws(
    () => humanLoginConfiguration({ ...googleKeyNamedEnv, ...googleEnv }),
    /Duplicate OIDC sign-in button label/,
  );

  // Direct validateOidcProviders sanity check.
  const parsedMulti = oidcLoginConfigurations(multiEnv);
  assert.equal(validateOidcProviders(parsedMulti, { googleEnabled: true }).length, 2);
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
