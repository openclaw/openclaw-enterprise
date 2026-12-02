import { randomUUID } from "node:crypto";
import { OAuthGrantStore } from "../../apps/controller/src/backends/token-service/oauth-connection.ts";
import type {
  OAuthConnectionClient,
  OAuthConnectionGrant,
  OAuthConnectionRegistration,
} from "../../packages/contracts/src/index.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";

/** The loopback issuer uses native fetch. From the moment we call it, the grant may have left. */
export function loopbackClient(registration: OAuthConnectionRegistration): OAuthConnectionClient {
  return {
    registration,
    async fetchToken({ init, attempt }) {
      await attempt.claim();
      attempt.sending();
      return fetch(registration.tokenUrl, init);
    },
  };
}

export function connectionGrant(
  issuer: string,
): OAuthConnectionRegistration & OAuthConnectionGrant {
  return {
    issuer,
    tokenUrl: issuer + "/token",
    clientId: "test-client",
    requestedScopes: ["read", "write"],
    tokenEndpointAuthMethod: "none",
    refreshToken: randomUUID(),
    accessToken: randomUUID(),
    grantedScopes: ["read"],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };
}

export async function oauthCustody(grant: OAuthConnectionGrant, signal: AbortSignal) {
  const driver = createTestSecretDriver();
  const store = driver.privateSecrets;
  const service = new OAuthGrantStore(store);
  const worker = new OAuthGrantStore(store);
  const { custody, schedule } = await service.create(
    {
      sourceId: "source",
      secret: {
        installationId: "ins_test",
        id: JSON.stringify(["token_service", "instance", "credential_source", "ns_test", "source"]),
      },
    },
    grant,
    signal,
  );
  return { driver, custody, schedule, service, worker };
}
