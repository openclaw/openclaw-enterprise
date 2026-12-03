import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { parseAgentCredentialSources } from "../../packages/occ/src/agent-credential-access.ts";
import {
  InMemoryPlatformState,
  validStandaloneCredentialDeployment,
} from "../../packages/occ/src/state/platform-state.ts";
import {
  completeAgentDeletion,
  isolateRevisionHistory,
  refuseGrantsAfterDeletion,
  refuseInvalidBackendIds,
} from "./platform-state-memory-cases.ts";
import { verifyPlatformStateStoreContract } from "./platform-state-store.contract.ts";

test(
  "memory policy refuses new grants to an Agent after deletion admission",
  refuseGrantsAfterDeletion,
);
test(
  "memory Agent deletion completion removes the AccessBindings the PostgreSQL finalizer removes",
  completeAgentDeletion,
);
test("the memory platform state adapter satisfies the shared ownership and atomicity contract", async () => {
  await verifyPlatformStateStoreContract(new InMemoryPlatformState());
});
test(
  "memory revision histories stay isolated across committed and rolled-back appends",
  isolateRevisionHistory,
);
test(
  "memory state refuses an Agent backendId outside the API's Backend ID rule",
  refuseInvalidBackendIds,
);

test("parseAgentCredentialSources validates optional direct environment names and rejects duplicates or denylisted values", () => {
  const first = `cs_${randomUUID()}`;
  const second = `cs_${randomUUID()}`;
  assert.equal(parseAgentCredentialSources(undefined), undefined);
  assert.deepEqual(
    parseAgentCredentialSources([
      { sourceId: first },
      { sourceId: second, environment: "REST_API_TOKEN" },
    ]),
    [{ sourceId: first }, { sourceId: second, environment: "REST_API_TOKEN" }],
  );
  assert.deepEqual(parseAgentCredentialSources([{ sourceId: first, environment: undefined }]), [
    { sourceId: first },
  ]);
  for (const invalid of [
    [{ sourceId: first, environment: "PATH" }],
    [{ sourceId: first, environment: "LD_PRELOAD" }],
    [{ sourceId: first, environment: "OCE_DIRECT_API_0" }],
    [{ sourceId: first, environment: "GITHUB_TOKEN" }],
    [{ sourceId: first, environment: "rest_api_token" }],
    [{ sourceId: first, environment: "A".repeat(129) }],
    [{ sourceId: first, environment: null }],
    [{ sourceId: first, environment: "REST_API_TOKEN", extra: true }],
    [
      { sourceId: first, environment: "REST_API_TOKEN" },
      { sourceId: second, environment: "REST_API_TOKEN" },
    ],
    [
      { sourceId: first, environment: "REST_API_TOKEN" },
      { sourceId: first, environment: "OTHER_TOKEN" },
    ],
  ]) {
    assert.throws(
      () => parseAgentCredentialSources(invalid),
      /Agent credential sources are invalid/,
      JSON.stringify(invalid),
    );
  }
});

test("validStandaloneCredentialDeployment accepts valid credential_source bindings and rejects malformed ones", () => {
  const namespaceId = `ns_${randomUUID()}`;
  const modelSourceId = `cs_${randomUUID()}`;
  const directSourceId = `cs_${randomUUID()}`;
  const templateId = `ctp_${randomUUID()}`;
  const instanceId = randomUUID();
  const modelReq = {
    binary: "/usr/bin/model-client",
    host: "api.openai.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "POST", path: "/v1/responses" },
  };
  const directReq = {
    binary: "/usr/bin/curl",
    host: "api.example.org",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "GET", path: "/v1/**" },
  };
  const validRevision = {
    namespaceId,
    executionAdmission: { version: 8 as const, mode: "standalone" as const },
    harness: {
      id: "codex",
      version: "1.0.0",
      mode: "dedicated" as const,
      overrides: {},
      configuration: {},
    },
    sandboxDriverId: "sandbox",
    harnessAuth: {
      method: "credential_source" as const,
      sourceId: modelSourceId,
      sourceType: "static",
      tokenServiceInstanceId: instanceId,
    },
    credentialSources: [
      { sourceId: modelSourceId, sourceType: "static", tokenServiceInstanceId: instanceId },
      {
        sourceId: directSourceId,
        sourceType: "static",
        tokenServiceInstanceId: instanceId,
        connectionTemplate: { id: templateId, version: 1 },
      },
    ],
    credentialDeployment: {
      driver: { id: "sandbox", implementation: "openshell", configurationId: "a".repeat(64) },
      proxyDriverId: "staged-proxy",
      networkAccessPolicy: { allowed: [modelReq, directReq] },
      bindings: [
        {
          bindingRef: "model",
          sourceRef: { kind: "credential_source" as const, namespaceId, id: modelSourceId },
          consumer: { kind: "model" as const, providerId: "openai" },
          projection: { environment: "OPENAI_API_KEY" },
        },
        {
          bindingRef: `credential_source:${directSourceId}`,
          sourceRef: { kind: "credential_source" as const, namespaceId, id: directSourceId },
          consumer: { kind: "credential_source" as const, sourceId: directSourceId },
          projection: { environment: "REST_API_TOKEN" },
        },
      ],
      injectionPolicies: [
        {
          bindingRef: "model",
          allowedRequests: [{ ...modelReq, presentation: { header: "authorization" } }],
        },
        {
          bindingRef: `credential_source:${directSourceId}`,
          allowedRequests: [{ ...directReq, presentation: { header: "authorization" } }],
        },
      ],
    },
  };
  assert.equal(validStandaloneCredentialDeployment(validRevision), true);

  // Reject missing connectionTemplate snapshot
  const withoutTemplate = structuredClone(validRevision);
  delete withoutTemplate.credentialSources[1]!.connectionTemplate;
  assert.equal(validStandaloneCredentialDeployment(withoutTemplate), false);

  // Reject non-443 port
  const non443 = structuredClone(validRevision);
  non443.credentialDeployment.injectionPolicies[1]!.allowedRequests[0]!.ports = [
    { from: 8443, to: 8443 },
  ];
  assert.equal(validStandaloneCredentialDeployment(non443), false);

  // Reject non-standard HTTP method
  const badMethod = structuredClone(validRevision);
  badMethod.credentialDeployment.injectionPolicies[1]!.allowedRequests[0]!.requestPolicy.method =
    "OPTIONS";
  assert.equal(validStandaloneCredentialDeployment(badMethod), false);

  // Reject wildcard, IPv4 literal, and single-label hosts
  for (const rejectedHost of ["*.example.org", "127.0.0.1", "169.254.169.254", "localhost"]) {
    const candidate = structuredClone(validRevision);
    candidate.credentialDeployment.injectionPolicies[1]!.allowedRequests[0]!.host = rejectedHost;
    assert.equal(validStandaloneCredentialDeployment(candidate), false, rejectedHost);
  }
});
