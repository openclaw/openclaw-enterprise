import assert from "node:assert/strict";
import type { TestContext } from "node:test";

import { CodexPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { AgentPluginPolicyCapabilitiesResponse } from "../../packages/contracts/src/api/resources.ts";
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
      discoveryCredential: "required",
      catalog: "default",
    },
  );
  const catalog = await fixture.request("POST", path, { session, body: {} });
  assert.equal(catalog.status, 403, JSON.stringify(catalog.body));
  // A missing or incompatible model Source blocks discovery before token resolution.
  for (const [auth, reason] of [
    [{ modelPreset: "openai" }, "incompatible_credential"],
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
    assert.equal((await fixture.request("POST", plugins, { body: {} })).status, 409);
  }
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

  const role = fixture.policy.roles.find((item) => item.id === "hosted-policy-editor-role");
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
    body: { pluginId: remoteId },
  });
  assertApiError(deleting, 409, "AGENT_DELETING");
  const capabilitiesDeleting = await fixture.request("GET", `${path}/capabilities`, { session });
  assertApiError(capabilitiesDeleting, 409, "AGENT_DELETING");
  assert.equal(resolutions.mock.calls.length, 0);
}
