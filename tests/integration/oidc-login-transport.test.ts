import assert from "node:assert/strict";
import { createServer } from "node:https";
import test from "node:test";
import {
  Agent,
  buildConnector,
  getGlobalDispatcher,
  setGlobalDispatcher,
} from "../../apps/controller/node_modules/undici/index.js";
import { humanLoginConfiguration } from "../../apps/controller/src/auth/index.ts";
import {
  oidcLoginConfiguration,
  oidcLoginConfigurations,
  oidcNonce,
} from "../../apps/controller/src/auth/oidc.ts";
import { refusingPort } from "../helpers/available-port.ts";
import { selfSigned } from "../helpers/certificates.ts";
import { listen } from "../helpers/listen.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import {
  assertSafeEqual,
  assertSafeThrows,
  attemptBinding,
  callbackState,
  createIdTokenSigner,
  createLoginFixture,
  expectDenied,
  expectProviderUnavailable,
  loginOrigin as origin,
  loginSecret as secret,
  providerAttemptId,
  providerInstanceId,
  responseFields,
  testOversizedProviderBodies,
  until,
  type LoginFixtureOptions,
} from "../helpers/human-login-transport.ts";
import {
  parseAuthorizationUrl,
  readProviderRequestBody,
  redirectProviderFetch,
  startProviderServer,
  type ProviderHandler,
} from "../helpers/provider-http-transport.ts";

const subject = "auth0|65f0c1d2e3a4b5c6d7e8f901";
const environment = {
  OCC_AUTH_OIDC_ISSUER: "https://tenant.idp.example.test/",
  OCC_AUTH_OIDC_AUTHORIZATION_URL: "https://tenant.idp.example.test/authorize",
  OCC_AUTH_OIDC_TOKEN_URL: "https://tenant.idp.example.test/oauth/token",
  OCC_AUTH_OIDC_JWKS_URL: "https://tenant.idp.example.test/.well-known/jwks.json",
  OCC_AUTH_OIDC_CLIENT_ID: "fixture-oidc-client",
  OCC_AUTH_OIDC_CLIENT_SECRET: "fixture-oidc-client-secret",
};
const configuredOidc = oidcLoginConfiguration(environment);
assert.ok(configuredOidc, "OIDC fixture configuration was missing");
const { enrollment, ...oidc } = configuredOidc;
assert.equal(enrollment, undefined, "OIDC fixture must not configure enrollment");
const pinned = new Set([oidc.tokenUrl, oidc.jwksUrl]);

const providerId = providerInstanceId("oidc", { issuer: oidc.issuer, clientId: oidc.clientId });

const signer = createIdTokenSigner();
function idToken(state = callbackState, overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return signer.sign({
    iss: oidc.issuer,
    aud: oidc.clientId,
    sub: subject,
    iat: now - 5,
    exp: now + 3600,
    nonce: oidcNonce(secret, state),
    ...overrides,
  });
}

function loginFixture(providers: LoginFixtureOptions["providers"] = { oidc }) {
  return createLoginFixture({ provider: "oidc", providers });
}

test("OIDC sign-in configuration shares the recovery user with Google", () => {
  const recovery = { OCC_AUTH_RECOVERY_USER_ID: "recovery-user" };
  assertSafeEqual(
    humanLoginConfiguration({ ...environment, ...recovery }),
    {
      oidc: { ...oidc, recoveryUserId: "recovery-user" },
    },
    "sign-in configuration did not match",
  );
  assertSafeThrows(
    () => humanLoginConfiguration(environment),
    /OIDC sign-in requires its provider settings and a recovery user ID/,
  );
  assertSafeThrows(
    () => humanLoginConfiguration({ ...environment, OCC_AUTH_RECOVERY_USER_ID: " " }),
    /OIDC sign-in requires its provider settings and a recovery user ID/,
  );
});

test("OIDC callback uses independently configured TLS token and JWKS hosts", async (t) => {
  // This has the same issuer/endpoint shape as Google's public OIDC metadata.
  const splitEnvironment = {
    ...environment,
    OCC_AUTH_OIDC_ISSUER: "https://accounts.idp.example.test",
    OCC_AUTH_OIDC_AUTHORIZATION_URL: "https://accounts.idp.example.test/o/oauth2/v2/auth",
    OCC_AUTH_OIDC_TOKEN_URL: "https://oauth2.idp.example.test/token",
    OCC_AUTH_OIDC_JWKS_URL: "https://www.idp.example.test/oauth2/v3/certs",
  };
  const configured = oidcLoginConfiguration(splitEnvironment);
  assert.ok(configured);
  const { enrollment: splitEnrollment, ...split } = configured;
  assert.equal(splitEnrollment, undefined);
  const directory = await temporaryDirectory(t, "oidc-split-hosts-");
  const tls = await selfSigned(directory, {
    commonName: "oauth2.idp.example.test",
    subjectAltName:
      "DNS:oauth2.idp.example.test,DNS:www.idp.example.test,DNS:untrusted.example.test",
  });
  const wire: {
    host: string | undefined;
    path: string | undefined;
    method: string | undefined;
    body: string;
    authorization: string | undefined;
  }[] = [];
  let redirectToken = false;
  const token = () =>
    signer.sign({
      iss: split.issuer,
      aud: split.clientId,
      sub: subject,
      iat: Math.floor(Date.now() / 1000) - 5,
      exp: Math.floor(Date.now() / 1000) + 600,
      nonce: oidcNonce(secret, callbackState),
    });
  function server() {
    return createServer({ key: tls.key, cert: tls.cert }, async (request, response) => {
      const body = await readProviderRequestBody(request);
      wire.push({
        host: request.headers.host,
        path: request.url,
        method: request.method,
        body,
        authorization: request.headers.authorization,
      });
      if (request.headers.host === "oauth2.idp.example.test" && request.url === "/token") {
        if (redirectToken) {
          response.writeHead(307, { location: "https://untrusted.example.test/stolen" }).end();
        } else {
          response.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              id_token: token(),
              token_endpoint: "https://untrusted.example.test/stolen",
            }),
          );
        }
      } else if (
        request.headers.host === "www.idp.example.test" &&
        request.url === "/oauth2/v3/certs"
      ) {
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(signer.jwks));
      } else {
        response.writeHead(400).end();
      }
    });
  }
  const ports = new Map([
    ["oauth2.idp.example.test", await listen(t, server())],
    ["www.idp.example.test", await listen(t, server())],
    ["untrusted.example.test", await listen(t, server())],
  ]);
  const connect = buildConnector({ ca: tls.cert });
  const dispatcher = new Agent({
    connect(options, callback) {
      const port = ports.get(options.hostname);
      if (
        port === undefined ||
        options.protocol !== "https:" ||
        (options.port !== "" && options.port !== "443")
      ) {
        callback(new Error("Unexpected OIDC TLS destination"), null);
        return;
      }
      connect(
        { ...options, hostname: "127.0.0.1", servername: options.hostname, port: String(port) },
        callback,
      );
    },
  });
  const original = getGlobalDispatcher();
  t.after(async () => {
    setGlobalDispatcher(original);
    await dispatcher.destroy();
  });
  setGlobalDispatcher(dispatcher);
  const fixture = loginFixture({ oidc: split });
  const start = await fixture.start();
  const authorization = parseAuthorizationUrl((await responseFields(start)).get("url"));
  assert.equal(`${authorization.origin}${authorization.pathname}`, split.authorizationUrl);
  assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authorization.href.includes(split.clientSecret), false);
  await expectDenied(await fixture.callback());
  assert.deepEqual(fixture.subjects, [[providerInstanceId("oidc", split), subject]]);
  assert.deepEqual(
    wire.map(({ host, path, method }) => [host, path, method]),
    [
      ["oauth2.idp.example.test", "/token", "POST"],
      ["www.idp.example.test", "/oauth2/v3/certs", "GET"],
    ],
  );
  assert.equal(new URLSearchParams(wire[0]!.body).get("client_secret"), split.clientSecret);
  assert.equal(wire[1]!.body, "");
  assert.equal(wire[1]!.authorization, undefined);

  // A redirect must not send the confidential exchange to any second host.
  redirectToken = true;
  wire.length = 0;
  await expectProviderUnavailable(await loginFixture({ oidc: split }).callback());
  assert.deepEqual(
    wire.map(({ host, path }) => [host, path]),
    [["oauth2.idp.example.test", "/token"]],
  );
});

test("OIDC login fetches only its pinned URLs and binds the ID token to the attempt", async (t) => {
  let serve: ProviderHandler = () => {
    throw new Error("Provider handler was not selected");
  };
  const { requests, port } = await startProviderServer(t, (request, response) =>
    serve(request, response),
  );
  const providerOrigin = `http://127.0.0.1:${port}`;
  // Only the pinned destinations are redirected to the fake IdP; anything else fails.
  redirectProviderFetch(t, pinned, providerOrigin);
  let exchange: URLSearchParams | undefined;
  const provider =
    (token = idToken()): ProviderHandler =>
    async (request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url === "/oauth/token") {
        const body = await readProviderRequestBody(request);
        exchange = new URLSearchParams(body);
        response.end(JSON.stringify({ access_token: "fixture-access", id_token: token }));
      } else {
        assertSafeEqual(request.url, "/.well-known/jwks.json", "unexpected provider endpoint");
        response.end(JSON.stringify(signer.jwks));
      }
    };

  await t.test("start requests only openid with PKCE, state and nonce", async () => {
    const fixture = loginFixture();
    const response = await fixture.start();
    assert.equal(response.status, 200);
    const url = (await responseFields(response)).get("url");
    const authorization = parseAuthorizationUrl(url);
    assertSafeEqual(
      `${authorization.origin}${authorization.pathname}`,
      oidc.authorizationUrl,
      "authorization attempt did not match",
    );
    const parameters = authorization.searchParams;
    assertSafeEqual(parameters.get("scope"), "openid", "authorization attempt did not match");
    assertSafeEqual(
      parameters.get("client_id"),
      oidc.clientId,
      "authorization attempt did not match",
    );
    assertSafeEqual(parameters.get("response_type"), "code", "authorization attempt did not match");
    assertSafeEqual(
      parameters.get("code_challenge_method"),
      "S256",
      "authorization attempt did not match",
    );
    assertSafeEqual(
      parameters.get("redirect_uri"),
      `${origin}/api/auth/providers/oidc/callback`,
      "authorization attempt did not match",
    );
    const state = parameters.get("state");
    assert.ok(state !== null, "attempt state was missing");
    assertSafeEqual(
      parameters.get("nonce"),
      oidcNonce(secret, state),
      "authorization attempt did not match",
    );
    const [attempt] = fixture.attempts;
    // Rotating the client secret voids pending attempts but keeps enrollment.
    assert.ok(attempt, "start attempt was not recorded");
    assertSafeEqual(
      attempt.providerId,
      providerAttemptId(providerId, oidc.clientSecret),
      "authorization attempt did not match",
    );
    assert.equal(fixture.login.oidcProviderId, providerId);
    assertSafeEqual(
      fixture.login.oidcSignIn,
      {
        label: "single sign-on",
        authorizationUrl: oidc.authorizationUrl,
      },
      "sign-in configuration did not match",
    );
    assert.equal(fixture.login.googleProviderId, undefined);
    assert.equal((await fixture.start("10.0.0.1", "google")).status, 404);
  });

  await t.test("callback exchanges a 4,000-character code and snapshots (iss, sub)", async () => {
    const fixture = loginFixture();
    serve = provider();
    const code = "c".repeat(4000);
    const before = requests.length;
    await expectDenied(await fixture.callback(`state=${callbackState}&code=${code}`));
    // No session here (State is a fixture); the exchange and snapshot are what count.
    assertSafeEqual(
      requests.slice(before),
      ["/oauth/token", "/.well-known/jwks.json"],
      "provider request paths did not match",
    );
    assert.ok(exchange, "provider exchange was not observed");
    assertSafeEqual(exchange.get("code"), code, "exchange code did not match");
    assertSafeEqual(
      exchange.get("client_secret"),
      oidc.clientSecret,
      "exchange client secret did not match",
    );
    assertSafeEqual(
      fixture.subjects,
      [[providerId, subject]],
      "recorded identity observation did not match",
    );
    assertSafeEqual(
      fixture.denials,
      [["EXTERNAL_IDENTITY_REJECTED", "oidc", { subject }]],
      "recorded identity observation did not match",
    );
  });

  await t.test("a code over 4,096 characters is refused before any exchange", async () => {
    const fixture = loginFixture();
    const before = requests.length;
    await expectDenied(await fixture.callback(`state=${callbackState}&code=${"c".repeat(4097)}`));
    assert.equal(requests.length, before);
    assertSafeEqual(fixture.denials, [], "recorded identity observation did not match");
    assert.deepEqual(fixture.unmatched, ["oidc"]);
  });

  await t.test("tokens for another issuer, client or nonce are rejected", async () => {
    for (const overrides of [
      { iss: "https://tenant.idp.example.test" },
      { aud: "other-client" },
      { nonce: "other" },
    ]) {
      const fixture = loginFixture();
      serve = provider(idToken(callbackState, overrides));
      await expectDenied(await fixture.callback());
      assertSafeEqual(fixture.subjects, [], "recorded identity observation did not match");
      assertSafeEqual(
        fixture.denials,
        [["EXTERNAL_IDENTITY_REJECTED", "oidc"]],
        "recorded identity observation did not match",
      );
    }
  });

  await t.test("a redirecting token endpoint is not followed", async () => {
    const fixture = loginFixture();
    serve = (_request, response) => {
      response.writeHead(302, { location: `${providerOrigin}/elsewhere` });
      response.end();
    };
    const before = requests.length;
    await expectProviderUnavailable(await fixture.callback());
    assertSafeEqual(
      requests.slice(before),
      ["/oauth/token"],
      "provider request paths did not match",
    );
    assertSafeEqual(
      fixture.denials,
      [["PROVIDER_UNAVAILABLE", "oidc"]],
      "recorded identity observation did not match",
    );
    assertSafeEqual(
      fixture.operationalLogs(),
      [unavailableLog({ step: "token", cause: "redirect" })],
      "operational log did not match",
    );
  });

  await testOversizedProviderBodies(t, {
    endpoints: [
      ["/oauth/token", "token"],
      ["/.well-known/jwks.json", "jwks"],
    ],
    serve: (handler) => {
      serve = handler;
    },
    provider,
    login: loginFixture,
  });

  await t.test("an unavailable JWKS logs one warning with the HTTP status", async () => {
    const fixture = loginFixture();
    serve = (request, response) => {
      if (request.url === "/oauth/token") {
        provider()(request, response);
        return;
      }
      response.writeHead(503, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "jwks down", detail: "fixture-code" }));
    };
    await expectProviderUnavailable(await fixture.callback());
    assertSafeEqual(
      fixture.denials,
      [["PROVIDER_UNAVAILABLE", "oidc"]],
      "recorded identity observation did not match",
    );
    assertSafeEqual(
      fixture.operationalLogs(),
      [unavailableLog({ step: "jwks", cause: "http_status", status: 503 })],
      "operational log did not match",
    );
    assertNoSecrets(fixture.operationalLogs());
  });

  await t.test("a provider-reported server_error logs the authorization step", async () => {
    const fixture = loginFixture();
    const before = requests.length;
    await expectProviderUnavailable(
      await fixture.callback(`state=${callbackState}&error=server_error&error_description=x`),
    );
    assert.equal(requests.length, before);
    assertSafeEqual(
      fixture.denials,
      [["PROVIDER_UNAVAILABLE", "oidc"]],
      "recorded identity observation did not match",
    );
    assertSafeEqual(
      fixture.operationalLogs(),
      [unavailableLog({ step: "authorization", cause: "provider_error" })],
      "operational log did not match",
    );
  });

  await t.test("a rejected exchange is audited but logs no provider warning", async () => {
    const fixture = loginFixture();
    serve = (_request, response) => {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "invalid_grant" }));
    };
    await expectDenied(await fixture.callback());
    assertSafeEqual(
      fixture.denials,
      [["EXTERNAL_IDENTITY_REJECTED", "oidc"]],
      "recorded identity observation did not match",
    );
    assertSafeEqual(fixture.operationalLogs(), [], "operational log did not match");
  });

  await t.test("a refused client secret logs one warning instead of a rejection", async () => {
    const fixture = loginFixture();
    serve = (_request, response) => {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "invalid_client", error_description: "fixture-code" }));
    };
    await expectProviderUnavailable(await fixture.callback());
    assertSafeEqual(
      fixture.denials,
      [["PROVIDER_UNAVAILABLE", "oidc"]],
      "recorded identity observation did not match",
    );
    assertSafeEqual(
      fixture.operationalLogs(),
      [unavailableLog({ step: "token", cause: "client_rejected" })],
      "operational log did not match",
    );
    assertNoSecrets(fixture.operationalLogs());
  });

  await t.test("an unreadable 4xx token answer stays a rejection without a warning", async () => {
    const fixture = loginFixture();
    serve = (_request, response) => {
      response.writeHead(401, { "content-type": "text/html" });
      response.end("<html>invalid_client</html>");
    };
    await expectDenied(await fixture.callback());
    assertSafeEqual(
      fixture.denials,
      [["EXTERNAL_IDENTITY_REJECTED", "oidc"]],
      "recorded identity observation did not match",
    );
    assertSafeEqual(fixture.operationalLogs(), [], "operational log did not match");
  });

  await t.test("Google and OIDC share the start budget", async () => {
    const fixture = loginFixture({
      oidc,
      google: { clientId: "g.apps.googleusercontent.com", clientSecret: "g", allowedDomains: [] },
    });
    for (let i = 0; i < 15; i += 1) {
      for (const name of ["google", "oidc"]) {
        assert.equal((await fixture.start("10.0.8.1", name)).status, 200);
      }
    }
    for (const name of ["google", "oidc"]) {
      assert.equal((await fixture.start("10.0.8.1", name)).status, 429);
    }
    assert.equal((await fixture.start("10.0.8.2")).status, 200);
  });
});

function unavailableLog(fields: Record<string, string | number>) {
  return {
    severity: "WARN",
    service: "occ-api",
    event: "authentication.provider-unavailable-warning",
    provider: "oidc",
    providerId,
    ...fields,
  };
}

function assertNoSecrets(lines: readonly Record<string, unknown>[]) {
  const text = JSON.stringify(lines);
  for (const value of [
    "fixture-code",
    oidc.clientSecret,
    "fixture-access",
    "tenant.idp.example.test",
    "127.0.0.1",
    "jwks down",
  ]) {
    assert.ok(!text.includes(value), "a credential or provider detail reached logs");
  }
}

test("an unreachable OIDC token endpoint logs connect_refused with its code", async (t) => {
  // A held port refuses connections; a released one could be taken by a parallel test.
  const refusing = await refusingPort();
  t.after(() => refusing.release());
  redirectProviderFetch(t, pinned, `http://127.0.0.1:${refusing.port}`);
  const fixture = loginFixture();
  await expectProviderUnavailable(await fixture.callback());
  assertSafeEqual(
    fixture.denials,
    [["PROVIDER_UNAVAILABLE", "oidc"]],
    "recorded identity observation did not match",
  );
  assertSafeEqual(
    fixture.operationalLogs(),
    [unavailableLog({ step: "token", cause: "connect_refused", code: "ECONNREFUSED" })],
    "operational log did not match",
  );
  assertNoSecrets(fixture.operationalLogs());
});

test("a TLS failure at the OIDC token endpoint logs cause tls", async (t) => {
  // A plain-HTTP listener answers the TLS handshake with garbage.
  const { port } = await startProviderServer(t, (_request, response) => response.end("{}"));
  redirectProviderFetch(t, pinned, `https://127.0.0.1:${port}`);
  const fixture = loginFixture();
  await expectProviderUnavailable(await fixture.callback());
  assertSafeEqual(
    fixture.denials,
    [["PROVIDER_UNAVAILABLE", "oidc"]],
    "recorded identity observation did not match",
  );
  const [line, ...rest] = fixture.operationalLogs();
  assertSafeEqual(rest, [], "operational log did not match");
  assert.ok(line, "provider warning was missing");
  assertSafeEqual(
    line.event,
    "authentication.provider-unavailable-warning",
    "operational log did not match",
  );
  assertSafeEqual(line.step, "token", "operational log did not match");
  assertSafeEqual(line.cause, "tls", "operational log did not match");
  assertNoSecrets(fixture.operationalLogs());
});

test("three named OIDC providers isolate callback concurrency while sharing the start budget", async (t) => {
  const providersEnv = {
    OCC_AUTH_OIDC_PROVIDERS: "a,b,c",
    OCC_AUTH_OIDC_A_ISSUER: "https://a.idp.example.test/",
    OCC_AUTH_OIDC_A_AUTHORIZATION_URL: "https://a.idp.example.test/a/authorize",
    OCC_AUTH_OIDC_A_TOKEN_URL: "https://a.idp.example.test/a/token",
    OCC_AUTH_OIDC_A_JWKS_URL: "https://a.idp.example.test/a/jwks",
    OCC_AUTH_OIDC_A_CLIENT_ID: "client-a",
    OCC_AUTH_OIDC_A_CLIENT_SECRET: "secret-a",
    OCC_AUTH_OIDC_B_ISSUER: "https://b.idp.example.test/",
    OCC_AUTH_OIDC_B_AUTHORIZATION_URL: "https://b.idp.example.test/b/authorize",
    OCC_AUTH_OIDC_B_TOKEN_URL: "https://b.idp.example.test/b/token",
    OCC_AUTH_OIDC_B_JWKS_URL: "https://b.idp.example.test/b/jwks",
    OCC_AUTH_OIDC_B_CLIENT_ID: "client-b",
    OCC_AUTH_OIDC_B_CLIENT_SECRET: "secret-b",
    OCC_AUTH_OIDC_C_ISSUER: "https://c.idp.example.test/",
    OCC_AUTH_OIDC_C_AUTHORIZATION_URL: "https://c.idp.example.test/c/authorize",
    OCC_AUTH_OIDC_C_TOKEN_URL: "https://c.idp.example.test/c/token",
    OCC_AUTH_OIDC_C_JWKS_URL: "https://c.idp.example.test/c/jwks",
    OCC_AUTH_OIDC_C_CLIENT_ID: "client-c",
    OCC_AUTH_OIDC_C_CLIENT_SECRET: "secret-c",
  };
  const configured = oidcLoginConfigurations(providersEnv).map((entry) => {
    const { enrollment: configuredEnrollment, ...config } = entry.config;
    assert.equal(configuredEnrollment, undefined);
    return { ...entry, config };
  });
  const providerC = configured.find((entry) => entry.key === "c");
  assert.ok(providerC, "expected named provider c");
  const providerCId = providerInstanceId("oidc", {
    issuer: providerC.config.issuer,
    clientId: providerC.config.clientId,
  });
  const multiPinned = new Set(
    configured.flatMap(({ config }) => [config.tokenUrl, config.jwksUrl]),
  );

  const heldResponses: { a: Array<() => void>; b: Array<() => void> } = { a: [], b: [] };
  const releaseHeld = () => {
    for (const key of ["a", "b"] as const) {
      while (heldResponses[key].length > 0) {
        heldResponses[key].shift()?.();
      }
    }
  };
  t.after(releaseHeld);

  const { port } = await startProviderServer(t, async (request, response) => {
    if (request.url === "/a/token" || request.url === "/b/token") {
      await readProviderRequestBody(request);
      const bucket = request.url === "/a/token" ? heldResponses.a : heldResponses.b;
      await new Promise<void>((resolve) => {
        const done = () => resolve();
        bucket.push(done);
        response.once("close", done);
      });
      if (!response.writableEnded) {
        response.writeHead(503, { "content-type": "application/json" });
        response.end(JSON.stringify({}));
      }
      return;
    }
    if (request.url === "/c/token") {
      await readProviderRequestBody(request);
      const now = Math.floor(Date.now() / 1000);
      const tokenC = signer.sign({
        iss: providerC.config.issuer,
        aud: providerC.config.clientId,
        sub: subject,
        iat: now - 5,
        exp: now + 3600,
        nonce: oidcNonce(secret, callbackState),
      });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ access_token: "fixture-access-c", id_token: tokenC }));
      return;
    }
    if (request.url === "/c/jwks") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(signer.jwks));
      return;
    }
    response.writeHead(404).end();
  });
  redirectProviderFetch(t, multiPinned, `http://127.0.0.1:${port}`);

  const createdAt = new Date();
  const user = {
    id: "healthy-provider-c-user",
    name: "Healthy User",
    email: "healthy-c@example.test",
    emailVerified: true,
    image: null,
    createdAt,
    updatedAt: createdAt,
  };
  const createMultiFixture = () =>
    createLoginFixture({
      provider: "oidc",
      providers: { oidcProviders: configured },
      trustedClientAddress: true,
      providerDeadlineMs: 5_000,
      state: {
        snapshotExternal: async (snapshotProviderId, snapshotSubject) => {
          if (snapshotProviderId !== providerCId) {
            return undefined;
          }
          return {
            user,
            proof: {
              userId: user.id,
              principalId: "fixture-principal-c",
              methodId: "fixture-method-c",
              version: 1,
              methodVersion: 1,
              providerId: providerCId,
              subject: snapshotSubject,
            },
          };
        },
        issueSession: async (_proof, session) => ({
          ...session,
          resultExpiresAt: createdAt.getTime() + 120_000,
          createdAt,
          updatedAt: createdAt,
          expiresAt: new Date(createdAt.getTime() + 28_800_000),
        }),
      },
    });
  const namedCallback = (
    fixture: ReturnType<typeof createLoginFixture>,
    route: string,
    ip: string,
    query = `state=${callbackState}&code=fixture-code`,
  ) =>
    fixture.auth.handler(
      new Request(`${origin}/api/auth/oce/providers/${route}/callback?${query}`, {
        headers: {
          cookie: `__Host-occ_login_attempt=${attemptBinding}`,
          "x-occ-client-ip": ip,
        },
      }),
    );

  await t.test(
    "holding providers a and b at global max (4 + 4 = 8) does not starve c",
    async () => {
      const fixture = createMultiFixture();
      const pending: Promise<Response>[] = [];
      try {
        for (let i = 1; i <= 4; i += 1) {
          pending.push(namedCallback(fixture, "oidc/a", `10.0.10.${i}`));
        }
        for (let i = 5; i <= 8; i += 1) {
          pending.push(namedCallback(fixture, "oidc/b", `10.0.10.${i}`));
        }
        await until(() => heldResponses.a.length === 4 && heldResponses.b.length === 4);
        // Both stalled providers are saturated at their own per-provider concurrency caps (4).
        assert.equal((await namedCallback(fixture, "oidc/a", "10.0.10.9")).status, 429);
        assert.equal((await namedCallback(fixture, "oidc/b", "10.0.10.10")).status, 429);
        // Healthy provider c still completes its callback with 200 while all 8 slots on a+b are held.
        const healthy = await namedCallback(fixture, "oidc/c", "10.0.10.11");
        assert.equal(healthy.status, 200);
        assertSafeEqual(await healthy.json(), { authenticated: true }, "healthy c callback body");
      } finally {
        releaseHeld();
        await Promise.all(pending);
      }
    },
  );

  await t.test(
    "holding providers a and b from the same trusted-proxy IP (2 + 2 = 4) does not starve c",
    async () => {
      const fixture = createMultiFixture();
      const sharedIp = "10.0.11.1";
      const pending: Promise<Response>[] = [];
      try {
        for (let i = 0; i < 2; i += 1) {
          pending.push(namedCallback(fixture, "oidc/a", sharedIp));
          pending.push(namedCallback(fixture, "oidc/b", sharedIp));
        }
        await until(() => heldResponses.a.length === 2 && heldResponses.b.length === 2);
        // Both stalled providers are saturated for this trusted-proxy IP (2 each).
        assert.equal((await namedCallback(fixture, "oidc/a", sharedIp)).status, 429);
        assert.equal((await namedCallback(fixture, "oidc/b", sharedIp)).status, 429);
        // Healthy provider c still completes with 200 from the exact same trusted-proxy IP.
        const healthy = await namedCallback(fixture, "oidc/c", sharedIp);
        assert.equal(healthy.status, 200);
        assertSafeEqual(
          await healthy.json(),
          { authenticated: true },
          "healthy c same-IP callback body",
        );
      } finally {
        releaseHeld();
        await Promise.all(pending);
      }
    },
  );

  await t.test("named providers share the 30/min start budget per trusted-proxy IP", async () => {
    const fixture = createMultiFixture();
    const sharedIp = "10.0.12.1";
    for (let i = 0; i < 10; i += 1) {
      for (const route of ["oidc/a", "oidc/b", "oidc/c"]) {
        assert.equal((await fixture.start(sharedIp, route)).status, 200);
      }
    }
    for (const route of ["oidc/a", "oidc/b", "oidc/c"]) {
      assert.equal((await fixture.start(sharedIp, route)).status, 429);
    }
    assert.equal((await fixture.start("10.0.12.2", "oidc/c")).status, 200);
  });
});
