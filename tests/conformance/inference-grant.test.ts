import assert from "node:assert/strict";
import test from "node:test";

import type { InferenceClient } from "../../packages/contracts/src/credential-clients.ts";
import {
  type InferenceTemplateVersion,
  resolveInferenceGrant,
} from "../../packages/contracts/src/inference-grant.ts";
import { inferenceIssuers } from "../../packages/contracts/src/inference-issuers.ts";

const namespaceId = "team";
const resource = "2ff814a6-3304-4ab8-85cb-cd0e6f879c1d";
const scope = `${resource}/.default`;
const createdAt = "2026-01-01T00:00:00.000Z";
const authority = inferenceIssuers.resolve(
  { kind: "entra-public-cloud", tenantId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
  "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
);
assert.ok(authority);
const client: InferenceClient = {
  ...authority,
  kind: "oauth2-client-credentials",
  id: "client",
  namespaceId,
  displayName: "Inference",
  createdAt,
};
const route = {
  host: "adb-1234567890123456.12.azuredatabricks.net",
  port: 443,
  method: "POST",
  path: "/ai-gateway/codex/v1/responses",
} as const;
const current: InferenceTemplateVersion = {
  mode: "inference",
  credentialClientId: client.id,
  scope,
  destinations: [route],
  templateId: "template",
  version: 2,
  createdAt,
};
const template = { id: current.templateId, namespaceId, current };
const request = {
  namespaceId,
  credentialClientId: client.id,
  scope,
  templateId: template.id,
  templateVersion: current.version,
};

test("a grant pins the application, token authority and one reviewed workspace", () => {
  const grant = resolveInferenceGrant(request, client, template);
  assert.deepEqual(grant, {
    ...request,
    issuerProfile: client.issuerProfile,
    issuer: client.issuer,
    clientId: client.clientId,
    tokenEndpointAuthMethod: "client_secret_post",
    tokenUrl: client.allowedTokenUrls[0],
    resource,
    destination: route,
  });
  // A newer version can authorize another workspace but cannot satisfy the old request.
  const nextRoute = { ...route, host: "adb-56789.4.azuredatabricks.net" };
  const next = { ...template, current: { ...current, version: 3, destinations: [nextRoute] } };
  assert.equal(resolveInferenceGrant(request, client, next), undefined);
  assert.deepEqual(
    resolveInferenceGrant({ ...request, templateVersion: 3 }, client, next)?.destination,
    nextRoute,
  );
});

test("inference approval cannot cross Clients, Namespaces, purposes or token authorities", () => {
  for (const candidate of [
    { ...client, namespaceId: "other" },
    { ...client, id: "other" },
    { ...client, kind: "oauth2" as const },
    { ...client, issuerProfile: "other" },
    { ...client, tokenEndpointAuthMethod: "client_secret_basic" as const },
    { ...client, allowedTokenUrls: ["https://other.example.org/token"] },
  ]) {
    assert.equal(resolveInferenceGrant(request, candidate, template), undefined);
  }
  for (const candidate of [
    { id: template.id, current },
    { ...template, namespaceId: "other" },
    { ...template, id: "other" },
    { ...template, current: { ...current, templateId: "other" } },
    { ...template, current: { ...current, credentialClientId: "other" } },
    { ...template, current: { ...current, mode: "static" as const } },
  ]) {
    assert.equal(resolveInferenceGrant(request, client, candidate), undefined);
  }
  const broader = { ...request, scope: `${scope} offline_access` };
  assert.equal(resolveInferenceGrant(broader, client, template), undefined);
  assert.equal(
    resolveInferenceGrant(broader, client, {
      ...template,
      current: { ...current, scope: broader.scope },
    }),
    undefined,
  );
});

test("the Azure Databricks grant refuses aliases, overrides and additional requests", () => {
  for (const destinations of [
    [],
    [route, { ...route, host: "adb-56789.4.azuredatabricks.net" }],
    [{ ...route, host: "*.azuredatabricks.net" }],
    [{ ...route, host: route.host + ".example.org" }],
    [{ ...route, host: route.host + "." }],
    [{ ...route, host: "accounts.azuredatabricks.net" }],
    [{ ...route, port: 80 }],
    [{ ...route, method: "GET" as const }],
    [{ ...route, path: "/ai-gateway/codex/v1/**" }],
    [{ ...route, path: route.path + "?other" }],
    [{ ...route, query: "other" }],
    [{ ...route, protocol: "http" }],
  ]) {
    assert.equal(
      resolveInferenceGrant(request, client, {
        ...template,
        current: { ...current, destinations },
      }),
      undefined,
    );
  }
});
