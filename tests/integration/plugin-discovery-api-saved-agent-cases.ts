import assert from "node:assert/strict";
import type { TestContext } from "node:test";

import { CodexPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { ErrorResponse } from "../../packages/contracts/src/api/common.ts";
import {
  AgentPluginCatalogResponse,
  AgentPluginDetailsResponse,
  AgentPluginPolicyCapabilitiesResponse,
} from "../../packages/contracts/src/api/resources.ts";
import { assertApiError } from "../helpers/api-error.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { grantRole } from "../helpers/iam-grants.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";
import {
  accessToken,
  createDiscoveryConsole,
  createFixture,
  createSavedAgent,
  remoteId,
} from "./plugin-discovery-api-fixture.ts";

export async function authorizesBeforeDriverSupport(t: TestContext) {
  // Both read methods are present, but this Driver cannot qualify an account.
  const fixture = await createFixture(t, { discoveryCredential: "required" });
  const { path } = await createSavedAgent(fixture);
  const actor = await fixture.createAccountWithPolicy("ungranted-plugin-editor", () => {});
  const session = await fixture.signIn(actor.credentials);

  for (const [suffix, body] of [
    ["", {}],
    ["/details", { pluginId: remoteId }],
  ] as const) {
    const denied = await fixture.request("POST", `${path}${suffix}`, { session, body });
    assertApiError(denied, 403, "FORBIDDEN");
  }
  const capabilities = await fixture.request("GET", `${path}/capabilities`);
  const { data } = fixture.fixtureResponse(
    capabilities,
    200,
    AgentPluginPolicyCapabilitiesResponse,
    "capabilities",
  );
  assert.equal(data.discoveryUnavailableReason, "unsupported");
  assert.equal((await fixture.request("POST", path, { body: {} })).status, 501);
  assert.deepEqual(fixture.calls, []);
}

export async function usesCuratedCatalogForApiKeyAgent(t: TestContext) {
  const fixture = await createDiscoveryConsole(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Curated Agent plugins", { ready: true });
  const driver = new CodexPluginDriver({ catalogSource: "openai-curated" });
  fixture.controller.registerDriver(driver);
  fixture.controller.selectDriver("plugin", driver.id);
  const agent = await fixture.createAgent(
    namespace.id,
    "Curated API-key Agent",
    createHarnessConfiguration("codex", "gpt-5.1"),
    { executionMode: "dedicated" },
  );
  const path = `/namespaces/${namespace.id}/agents/${agent.id}/plugins`;
  const editor = await fixture.createAccountWithPolicy("curated-plugin-editor", (principal) => {
    grantRole(fixture.policy, principal.id, {
      id: "curated-plugin-editor-role",
      bindingId: "curated-plugin-editor-binding",
      namespaceId: namespace.id,
      permissions: { agent: ["read", "update"] },
      resource: { kind: "agent", id: agent.id },
    });
  });
  const session = await fixture.signIn(editor.credentials);

  const installation = await fixture.request("GET", "/installation", { session });
  assert.equal(installation.status, 403, JSON.stringify(installation.body));
  const capabilities = await fixture.request("GET", `${path}/capabilities`, { session });
  assert.equal(capabilities.status, 200, JSON.stringify(capabilities.body));
  assert.equal(capabilities.headers.get("cache-control"), "no-store");
  assert.deepEqual(
    fixture.fixtureResponse(
      capabilities,
      200,
      AgentPluginPolicyCapabilitiesResponse,
      "capabilities",
    ).data,
    {
      driver: { id: driver.id, implementation: driver.implementation },
      ...driver.policyCapabilities,
      discoveryCredential: "none",
      catalog: "default",
      deploymentUnavailableReason: "incompatible_login",
      deploymentRequirement: driver.deploymentRequirement,
    },
  );

  // Agent read/update suffices for static discovery; no Source operate grant or model-key read is used.
  const catalog = await fixture.request("POST", path, { session, body: {} });
  assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
  const linear = fixture
    .fixtureResponse(catalog, 200, AgentPluginCatalogResponse, "plugin catalog")
    .data.plugins.find((entry) => entry.id === "codex-plugin:linear@openai-curated-remote");
  assert.equal(linear?.selectableWithoutTools, true);
  assert.ok(linear);
  const details = await fixture.request("POST", `${path}/details`, {
    session,
    body: { pluginId: linear.remoteId },
  });
  assert.equal(details.status, 200, JSON.stringify(details.body));
  assert.deepEqual(
    fixture.fixtureResponse(details, 200, AgentPluginDetailsResponse, "details").data,
    linear,
  );
  // The id the list just returned names the same entry; it is not a plugin the Driver lacks.
  const byListedId = await fixture.request("POST", `${path}/details`, {
    session,
    body: { pluginId: linear.id },
  });
  assert.equal(byListedId.status, 200, JSON.stringify(byListedId.body));
  assert.deepEqual(
    fixture.fixtureResponse(byListedId, 200, AgentPluginDetailsResponse, "byListedId").data,
    linear,
  );
  // An id without its marketplace stays unknown, and the refusal names the listed id.
  const unversioned = await fixture.request("POST", `${path}/details`, {
    session,
    body: { pluginId: "codex-plugin:linear" },
  });
  assertApiError(unversioned, 400, "INVALID_REQUEST");
  assert.match(
    fixture.fixtureResponse(unversioned, 400, ErrorResponse, "plugin discovery refusal").error
      .message,
    /does not offer: codex-plugin:linear\. Use codex-plugin:linear@openai-curated-remote\.$/,
  );

  const embedded = await fixture.createAgent(
    namespace.id,
    "Embedded Agent",
    createHarnessConfiguration("openclaw", "gpt-5.1"),
    { executionMode: "embedded" },
  );
  const unsupported = await fixture.request(
    "POST",
    `/namespaces/${namespace.id}/agents/${embedded.id}/plugins`,
    { body: {} },
  );
  assert.equal(unsupported.status, 501, JSON.stringify(unsupported.body));

  const role = fixture.policy.roles.find((item) => item.id === "curated-plugin-editor-role");
  assert.ok(role);
  role.permissions = [{ action: "read", resourceKind: "agent" }];
  const denied = await fixture.request("POST", path, { session, body: {} });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  const capabilitiesDenied = await fixture.request("GET", `${path}/capabilities`, { session });
  assert.equal(capabilitiesDenied.status, 403, JSON.stringify(capabilitiesDenied.body));
  role.permissions.push({ action: "update", resourceKind: "agent" });
  const deletion = await fixture.request(
    "DELETE",
    `/namespaces/${namespace.id}/agents/${agent.id}`,
  );
  assert.equal(deletion.status, 202, JSON.stringify(deletion.body));
  const deleting = await fixture.request("POST", `${path}/details`, {
    session,
    body: { pluginId: linear.remoteId },
  });
  assertApiError(deleting, 409, "AGENT_DELETING");
  const capabilitiesDeleting = await fixture.request("GET", `${path}/capabilities`, { session });
  assertApiError(capabilitiesDeleting, 409, "AGENT_DELETING");
}

export async function readsHostedCapabilitiesWithoutSecret(t: TestContext) {
  const secretDriver = createTestSecretDriver();
  const fixture = await createDiscoveryConsole(t, { secretDriver });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Hosted Agent policy", { ready: true });
  const driver = new CodexPluginDriver();
  fixture.controller.registerDriver(driver);
  fixture.controller.selectDriver("plugin", driver.id);
  const source = await fixture.createStaticSource(
    namespace.id,
    "Hosted Agent token",
    accessToken,
    "codex-pat",
  );
  const agent = await fixture.createAgent(
    namespace.id,
    "Hosted Agent",
    createHarnessConfiguration("codex", "gpt-5.1"),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: source.id },
    },
  );
  const editor = await fixture.createAccountWithPolicy("hosted-policy-editor", (principal) => {
    grantRole(fixture.policy, principal.id, {
      id: "hosted-policy-editor-role",
      bindingId: "hosted-policy-editor-binding",
      namespaceId: namespace.id,
      permissions: { agent: ["read", "update"] },
      resource: { kind: "agent", id: agent.id },
    });
  });
  const session = await fixture.signIn(editor.credentials);
  const resolutions = t.mock.method(
    fixture.controller.selectedDriver("token_service"),
    "resolveCredential",
  );
  const path = `/namespaces/${namespace.id}/agents/${agent.id}/plugins`;

  const installation = await fixture.request("GET", "/installation", { session });
  assert.equal(installation.status, 403, JSON.stringify(installation.body));
  const capabilities = await fixture.request("GET", `${path}/capabilities`, { session });
  assert.equal(capabilities.status, 200, JSON.stringify(capabilities.body));
  assert.deepEqual(
    fixture.fixtureResponse(
      capabilities,
      200,
      AgentPluginPolicyCapabilitiesResponse,
      "capabilities",
    ).data,
    {
      driver: { id: driver.id, implementation: driver.implementation },
      ...driver.policyCapabilities,
      discoveryCredential: "required",
      catalog: "default",
    },
  );
  const catalog = await fixture.request("POST", path, { session, body: {} });
  assert.equal(catalog.status, 403, JSON.stringify(catalog.body));
  // Hosted search and deployment both require a compatible account.
  for (const [auth, reason] of [
    [{ modelPreset: "openai" }, "incompatible_login"],
    [{ harnessAuth: null }, "credential_required"],
  ] as const) {
    const unavailable = await fixture.createAgent(
      namespace.id,
      `Hosted ${reason}`,
      createHarnessConfiguration("codex", "gpt-5.1"),
      { executionMode: "dedicated", ...auth },
    );
    const plugins = `/namespaces/${namespace.id}/agents/${unavailable.id}/plugins`;
    const result = await fixture.request("GET", `${plugins}/capabilities`);
    const data = fixture.fixtureResponse(
      result,
      200,
      AgentPluginPolicyCapabilitiesResponse,
      reason,
    ).data;
    assert.equal(data.discoveryUnavailableReason, reason);
    assert.equal(data.deploymentUnavailableReason, reason);
    assert.equal((await fixture.request("POST", plugins, { body: {} })).status, 409);
  }
  assert.equal(resolutions.mock.calls.length, 0);
}
