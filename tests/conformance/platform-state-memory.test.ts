import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { parseAgentCredentialSources } from "../../packages/occ/src/agent-credential-access.ts";
import { AgentCredentialSourceBindingError } from "../../packages/occ/src/errors.ts";
import {
  credentialSourcesMatch,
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
    "not-an-array",
    [null],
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
      { sourceId: first, environment: "Z_AI_API_KEY" },
      { sourceId: second, environment: "ZAI_API_KEY" },
    ],
    [
      { sourceId: first, environment: "ZAI_API_KEY" },
      { sourceId: second, environment: "Z_AI_API_KEY" },
    ],
    [
      { sourceId: first, environment: "REST_API_TOKEN" },
      { sourceId: first, environment: "OTHER_TOKEN" },
    ],
  ]) {
    assert.throws(
      () => parseAgentCredentialSources(invalid),
      (error) =>
        error instanceof AgentCredentialSourceBindingError &&
        /Agent credential sources are invalid/.test(error.message),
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
      credentialServiceInstanceId: instanceId,
    },
    credentialSources: [
      { sourceId: modelSourceId, sourceType: "static", credentialServiceInstanceId: instanceId },
      {
        sourceId: directSourceId,
        sourceType: "static",
        credentialServiceInstanceId: instanceId,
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

  // Reject malformed names
  for (const malformed of ["lower", "1TOKEN", `T${"A".repeat(128)}`]) {
    const candidate = structuredClone(validRevision);
    candidate.credentialDeployment.bindings[1]!.projection.environment = malformed;
    assert.equal(validStandaloneCredentialDeployment(candidate), false, malformed);
  }

  // A stored name that the reserved-name rule refuses today still decodes: the rule follows
  // the OpenClaw pin, and admission, not the stored-revision reader, applies it.
  for (const reserved of ["PATH", "LD_PRELOAD", "GITHUB_TOKEN", "OPENCLAW_STATE_DIR"]) {
    const candidate = structuredClone(validRevision);
    candidate.credentialDeployment.bindings[1]!.projection.environment = reserved;
    assert.equal(validStandaloneCredentialDeployment(candidate), true, reserved);
    assert.throws(
      () => parseAgentCredentialSources([{ sourceId: directSourceId, environment: reserved }]),
      AgentCredentialSourceBindingError,
      reserved,
    );
  }
});

test("credentialSourcesMatch requires exact bidirectional direct sourceId and environment parity", () => {
  const namespaceId = `ns_${randomUUID()}`;
  const modelSourceId = `cs_${randomUUID()}`;
  const directSourceId = `cs_${randomUUID()}`;
  const extraSourceId = `cs_${randomUUID()}`;
  const templateId = `ctp_${randomUUID()}`;
  const instanceId = randomUUID();
  const baseOwner = {
    id: `agt_${randomUUID()}`,
    namespaceId,
    name: "direct-agent",
    configurationId: `cfg_${randomUUID()}`,
    backendId: null,
    executionMode: "dedicated" as const,
    gatewayManagedMode: false,
    harnessAuth: { method: "credential_source" as const, sourceId: modelSourceId },
    credentialSources: [
      { sourceId: modelSourceId },
      { sourceId: directSourceId, environment: "CRM_API_TOKEN" },
    ],
    servicePrincipalId: `service-agent-${randomUUID()}`,
    desiredRuntimeState: "stopped" as const,
    status: "active" as const,
    createdAt: new Date().toISOString(),
  };
  const directReq = {
    binary: "/usr/bin/curl",
    host: "api.crm.example",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "GET", path: "/v1/**" },
  };
  const modelReq = {
    binary: "/usr/local/bin/node",
    host: "api.openai.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "POST", path: "/v1/responses" },
  };
  const baseRevision = {
    id: `rev_${randomUUID()}`,
    namespaceId,
    agentId: baseOwner.id,
    revision: 1,
    backendId: null,
    configurationId: baseOwner.configurationId,
    configurationKind: "agent" as const,
    configurationGeneration: 1,
    configuration: {},
    gatewayManagedMode: false,
    executionAdmission: { version: 8 as const, mode: "standalone" as const },
    harness: {
      id: "openclaw",
      version: "1.0.0",
      mode: "dedicated" as const,
      overrides: {},
      configuration: {},
    },
    compute: { id: "k8s", implementation: "kubernetes" },
    sandboxDriverId: "openshell",
    harnessAuth: {
      method: "credential_source" as const,
      sourceId: modelSourceId,
      sourceType: "static",
      credentialServiceInstanceId: instanceId,
    },
    credentialSources: [
      { sourceId: modelSourceId, sourceType: "static", credentialServiceInstanceId: instanceId },
      {
        sourceId: directSourceId,
        sourceType: "static",
        credentialServiceInstanceId: instanceId,
        connectionTemplate: { id: templateId, version: 1 },
      },
    ],
    credentialDeployment: {
      driver: { id: "openshell", implementation: "openshell", configurationId: "a".repeat(64) },
      proxyDriverId: "openshell",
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
          projection: { environment: "CRM_API_TOKEN" },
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
    servicePrincipalId: baseOwner.servicePrincipalId,
    createdAt: new Date().toISOString(),
  };

  assert.equal(credentialSourcesMatch(baseOwner, baseRevision), true);

  // Mismatched environment name between owner draft and revision binding
  const wrongEnv = structuredClone(baseRevision);
  wrongEnv.credentialDeployment.bindings[1]!.projection.environment = "OTHER_API_TOKEN";
  assert.equal(credentialSourcesMatch(baseOwner, wrongEnv), false);

  // Owner specifies direct environment, revision omits direct deployment binding
  const missingBinding = structuredClone(baseRevision);
  missingBinding.credentialDeployment.bindings = [baseRevision.credentialDeployment.bindings[0]!];
  assert.equal(credentialSourcesMatch(baseOwner, missingBinding), false);

  // Revision emits direct binding not carrying an environment on owner draft
  const ownerWithoutEnv = {
    ...baseOwner,
    credentialSources: [{ sourceId: modelSourceId }, { sourceId: directSourceId }],
  };
  assert.equal(credentialSourcesMatch(ownerWithoutEnv, baseRevision), false);

  // Revision emits extra direct binding for another sourceId
  const extraBinding = structuredClone(baseRevision);
  extraBinding.credentialDeployment.bindings.push({
    bindingRef: `credential_source:${extraSourceId}`,
    sourceRef: { kind: "credential_source", namespaceId, id: extraSourceId },
    consumer: { kind: "credential_source", sourceId: extraSourceId },
    projection: { environment: "EXTRA_TOKEN" },
  });
  assert.equal(credentialSourcesMatch(baseOwner, extraBinding), false);

  // Owner erroneously sets environment on harnessAuth model sourceId
  const envOnModel = {
    ...baseOwner,
    credentialSources: [
      { sourceId: modelSourceId, environment: "BAD_MODEL_ENV" },
      { sourceId: directSourceId, environment: "CRM_API_TOKEN" },
    ],
  };
  assert.equal(credentialSourcesMatch(envOnModel, baseRevision), false);
});
