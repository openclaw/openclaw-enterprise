import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { controlledOAuthIssuer } from "./oauth-issuer.ts";

// One synthetic account for the browser, PostgreSQL and private inference flows.
// Distinct access tokens let the recipient prove which grant it received.
export async function modelAccount(
  t: TestContext,
  tls?: Parameters<typeof controlledOAuthIssuer>[1],
) {
  const issuer = await controlledOAuthIssuer(t, tls);
  const access = randomUUID();
  const renewed = randomUUID();
  const refresh = randomUUID();
  issuer.setTokenHandler(({ parameters }) => {
    const renewal = parameters.get("grant_type") === "refresh_token";
    if (renewal) {
      assert.ok(parameters.get("refresh_token") === refresh);
    } else {
      assert.equal(parameters.get("grant_type"), "authorization_code");
    }
    return Response.json({
      token_type: "Bearer",
      access_token: renewal ? renewed : access,
      refresh_token: refresh,
      expires_in: 3600,
      scope: "inference",
    });
  });
  return {
    access,
    renewed,
    refresh,
    issuer,
    client: {
      kind: "oauth2",
      displayName: "Research client",
      issuer: issuer.issuer,
      clientId: randomUUID(),
      allowedTokenUrls: [issuer.tokenUrl],
      tokenEndpointAuthMethod: "none",
    },
    template: {
      displayName: "Research sign-in",
      mode: "oauth",
      oauthMetadata: {
        grantType: "authorization_code",
        setup: "manual",
        issuer: issuer.issuer,
        authorizationUrl: issuer.authorizationUrl,
        tokenUrl: issuer.tokenUrl,
        scopes: ["inference"],
      },
    },
    // Simulate only the issuer redirect. OCC consumes the actual state and exchanges the code over TLS.
    authorize(authorizationUrl: string, redirectUri: string) {
      const params = new URL(authorizationUrl).searchParams;
      assert.equal(params.get("redirect_uri"), redirectUri);
      const state = params.get("state");
      assert.ok(state);
      const callback = new URL(redirectUri);
      callback.search = new URLSearchParams({ state, code: randomUUID() }).toString();
      return callback;
    },
  };
}
