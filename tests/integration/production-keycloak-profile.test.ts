import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { temporaryDirectorySync } from "../helpers/temporary-directory.ts";
import { chartTooling, helmTemplate, parseProductionChart } from "../helpers/production-chart.ts";
import { objectAt, readPreflight, render, renderCliFromFile } from "./profile-renderer-fixture.ts";

type Data = Record<string, unknown>;

function record(value: unknown): Data {
  assert.ok(isRecord(value));
  return value;
}

function isRecord(value: unknown): value is Data {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function array(value: unknown): unknown[] {
  assert.ok(Array.isArray(value));
  return value;
}

function occurrences(value: unknown, expected: string): number {
  if (value === expected) {
    return 1;
  }
  if (Array.isArray(value)) {
    return value.reduce((count, item) => count + occurrences(item, expected), 0);
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value).reduce<number>(
      (count, item) => count + occurrences(item, expected),
      0,
    );
  }
  return 0;
}

async function renderedApi(directory: string) {
  const documents = (await parseProductionChart(helmTemplate({ directory }))).map(record);
  const api = documents.find(
    (document) =>
      document.kind === "Deployment" &&
      record(document.metadata).name === "openclaw-enterprise-api",
  );
  assert.ok(api, "the API Deployment must render");
  const pod = record(record(record(api.spec).template).spec);
  const apiContainer = array(pod.containers)
    .map(record)
    .find((container) => container.name === "api");
  assert.ok(apiContainer, "the API container must render");
  const env = array(apiContainer.env).map(record);
  return { documents, pod, env };
}

const tooling = await chartTooling();

test(
  "production Keycloak example renders an attached-only pilot through the chart",
  tooling,
  async (t) => {
    const directory = temporaryDirectorySync(t, "oce-keycloak-profile-");
    const example = "deploy/examples/production/keycloak-profile-input.json";
    renderCliFromFile("openclaw", example, directory);
    const preflight = readPreflight(directory);
    assert.equal(preflight.ok, true);
    assert.deepEqual(preflight.errors, []);
    assert.deepEqual(preflight.warnings, []);

    const { documents, env } = await renderedApi(directory);
    assert.equal(occurrences(documents, "oidc-ca"), 0);
    const enrollment = env.find((entry) => entry.name === "OCC_AUTH_OIDC_ENROLLMENT");
    assert.ok(enrollment && typeof enrollment.value === "string");
    assert.deepEqual(JSON.parse(enrollment.value), {
      additionalScopes: [],
      admission: { anyOf: ["/oce-pilot"], groupsClaim: "groups" },
      createAccount: { enabled: false, requireVerifiedEmail: true },
      groupIds: [],
    });
    assert.equal(
      env.find((entry) => entry.name === "OCC_AUTH_OIDC_ISSUER")?.value,
      "https://sso.example.com/realms/acme",
    );
    for (const [name, key] of [
      ["OCC_AUTH_OIDC_CLIENT_ID", "client-id"],
      ["OCC_AUTH_OIDC_CLIENT_SECRET", "client-secret"],
    ]) {
      const entry = env.find((item) => item.name === name);
      assert.ok(entry, `${name} must be configured on the API container`);
      const reference = record(record(entry.valueFrom).secretKeyRef);
      assert.equal(reference.name, "occ-oidc-login");
      assert.equal(reference.key, key);
    }
    assert.equal(
      occurrences(documents, "occ-oidc-login"),
      2,
      "only the two API environment variables may consume the OIDC credential Secret",
    );

    // Keep the browser and issuer public while the API reaches the IdP over private TLS.
    const input: unknown = JSON.parse(readFileSync(example, "utf8"));
    const oidc = objectAt(input, "controlPlane", "oidc");
    const endpoint = "https://idp.identity.svc/realms/acme/protocol/openid-connect";
    Object.assign(oidc, {
      tokenUrl: `${endpoint}/token`,
      jwksUrl: `${endpoint}/certs`,
      caSecretName: "identity-ca",
      caSecretKey: "issuer-roots.pem",
    });
    const privateDirectory = temporaryDirectorySync(t, "oce-keycloak-private-");
    const output = await render("openclaw", input, privateDirectory);
    assert.match(output.preflight.prerequisites.join("\n"), /sslmode=verify-full.*sslrootcert/);
    const privateApi = await renderedApi(output.directory);
    for (const [name, expected] of [
      ["OCC_AUTH_OIDC_ISSUER", "https://sso.example.com/realms/acme"],
      [
        "OCC_AUTH_OIDC_AUTHORIZATION_URL",
        "https://sso.example.com/realms/acme/protocol/openid-connect/auth",
      ],
      ["OCC_AUTH_OIDC_TOKEN_URL", `${endpoint}/token`],
      ["OCC_AUTH_OIDC_JWKS_URL", `${endpoint}/certs`],
      ["NODE_EXTRA_CA_CERTS", "/etc/openclaw/api-extra-ca/ca.crt"],
    ] as const) {
      assert.equal(privateApi.env.find((entry) => entry.name === name)?.value, expected, name);
    }
    const volume = array(privateApi.pod.volumes)
      .map(record)
      .find((item) => item.name === "oidc-ca");
    assert.deepEqual(volume?.secret, {
      secretName: "identity-ca",
      items: [{ key: "issuer-roots.pem", path: "ca.crt" }],
    });
    assert.equal(occurrences(privateApi.documents, "identity-ca"), 1);
  },
);
