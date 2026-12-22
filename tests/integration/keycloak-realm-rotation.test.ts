import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { keycloakIssuer } from "../../scripts/ci/keycloak.ts";
import {
  createKeycloakTestRealm,
  keycloakRealmAdmin,
  rotateKeycloakClientSecret,
} from "../helpers/ci-keycloak-realm.ts";
import { keycloakClientTokenUrl } from "../helpers/ci-keycloak-urls.ts";
import { authOperation, record } from "../helpers/postgres-sign-in-test-boundaries.ts";
import { readKeycloakSecrets } from "./keycloak-session-lifecycle-cases.ts";

const issuer = process.env.OCC_TEST_KEYCLOAK_ISSUER;
const secretsFile = process.env.OCC_TEST_KEYCLOAK_SECRETS_FILE;

test(
  "Keycloak rotates a client secret before cleanup removes the disposable realm",
  {
    skip:
      !(issuer && secretsFile && process.env.NODE_EXTRA_CA_CERTS) &&
      "Prepare the keycloak-oidc CI lane.",
  },
  async (t) => {
    assert.ok(issuer === keycloakIssuer && secretsFile);
    const { admin } = await authOperation("read Keycloak credentials", async () =>
      readKeycloakSecrets(JSON.parse(await readFile(secretsFile, "utf8"))),
    );
    const realm = await createKeycloakTestRealm(t, issuer, admin);

    // The cleanup hook runs first. Check both public discovery and authenticated access.
    const discoveryStatus = async () => {
      const response = await fetch(`${realm.issuer}/.well-known/openid-configuration`, {
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel();
      return response.status;
    };
    assert.equal(await discoveryStatus(), 200);
    t.after(async () => {
      assert.equal(await discoveryStatus(), 404, "cleanup removed the disposable realm");
      await assert.rejects(
        keycloakRealmAdmin(realm.issuer, admin, "GET", "/clients"),
        /answered HTTP 404/,
      );
    });

    const clientId = "rotation-client";
    const original = randomBytes(32).toString("base64url");
    await keycloakRealmAdmin(realm.issuer, admin, "POST", "/clients", {
      clientId,
      secret: original,
      enabled: true,
      publicClient: false,
      standardFlowEnabled: false,
      serviceAccountsEnabled: true,
    });

    // Use the same valid grant for all three requests so only the secret changes.
    const tokenUrl = keycloakClientTokenUrl(realm.issuer, realm.tokenUrl);
    async function checkSecret(secret: string, expected: 200 | 401) {
      const response = await fetch(tokenUrl, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: clientId,
          client_secret: secret,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      assert.equal(response.status, expected);
      const result = record(
        await authOperation("parse Keycloak token response", () => response.json()),
      );
      if (expected === 200) {
        assert.ok(typeof result.access_token === "string" && result.access_token.length > 0);
      } else {
        assert.ok(result.error === "invalid_client" || result.error === "unauthorized_client");
      }
    }

    await checkSecret(original, 200);
    const replacement = await rotateKeycloakClientSecret(
      realm.issuer,
      admin,
      clientId,
      original,
      tokenUrl,
    );
    await checkSecret(original, 401);
    await checkSecret(replacement, 200);
  },
);
