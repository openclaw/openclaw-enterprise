import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { AccessTokenGrantStore } from "../../apps/controller/src/backends/token-service/oauth-connection.ts";
import type {
  OAuthConnectionClient,
  OAuthConnectionGrant,
  OAuthConnectionRegistration,
} from "../../packages/contracts/src/index.ts";
import { controlledOAuthIssuer } from "../helpers/oauth-issuer.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";

/** Two API owners share custody and send through the production HTTPS transport. */
export async function oauthCustody(
  t: TestContext,
  issuer: Awaited<ReturnType<typeof controlledOAuthIssuer>>,
  registration: OAuthConnectionRegistration,
  grant: OAuthConnectionGrant,
) {
  const driver = createTestSecretDriver();
  const service = new AccessTokenGrantStore(driver);
  const worker = new AccessTokenGrantStore(driver);
  const custody = {
    sourceType: "oauth2-refresh-token" as const,
    sourceId: "source",
    secret: {
      installationId: "ins_test",
      id: JSON.stringify(["token_service", "instance", "credential_source", "ns_test", "source"]),
    },
  };
  const { schedule } = await service.create(custody, grant, t.signal);
  const client: OAuthConnectionClient = {
    registration,
    fetchToken: (request) =>
      issuer.operations.fetchToken({ setup: "manual", tokenUrl: registration.tokenUrl }, request),
  };
  return {
    driver,
    custody: { ...custody, resolveClient: async () => client },
    schedule,
    service,
    worker,
    client,
  };
}

export function rotatedTokens() {
  return Response.json({
    access_token: randomUUID(),
    refresh_token: randomUUID(),
    expires_in: 120,
    token_type: "Bearer",
  });
}

export async function rotatingGrant(t: TestContext) {
  const issuer = await controlledOAuthIssuer(t);
  issuer.setTokenHandler(rotatedTokens);
  const grant = {
    requestedScopes: ["read", "write"],
    grantedScopes: ["read"],
    refreshToken: randomUUID(),
    accessToken: randomUUID(),
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };
  const registration: OAuthConnectionRegistration = {
    issuer: issuer.issuer,
    tokenUrl: issuer.tokenUrl,
    clientId: "test-client",
    tokenEndpointAuthMethod: "none",
  };
  return {
    ...(await oauthCustody(t, issuer, registration, grant)),
    issuer,
    grant,
    received: () => issuer.requests.map(({ parameters }) => parameters.get("refresh_token")),
  };
}
