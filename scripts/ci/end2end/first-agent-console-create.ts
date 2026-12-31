import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import type { ProvisionAgentBody } from "../../../packages/contracts/src/api/common.ts";
import type {
  AgentProvisioningResponse,
  AgentReadResponse,
  AgentRevisionReadResponse,
} from "../../../packages/contracts/src/api/resources.ts";
import {
  enterModelId,
  openCreateTab,
  submitCreateAgent,
} from "../../../tests/browser/console-agents-ui-test-support.ts";
import { record } from "../records.ts";
import type { Fixture } from "./first-agent-api.ts";
import type { FirstAgentConsole } from "./first-agent-console.ts";

export async function createConsoleAgent(
  ui: FirstAgentConsole,
  f: Fixture,
  name: string,
  model: string,
  sourceId: string,
  config: { values: Record<string, unknown> },
) {
  const { page } = ui;
  const { origin } = new URL(page.url());
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await page.getByLabel("Agent name", { exact: true }).fill(name);
  assert.equal(await page.getByLabel("Harness", { exact: true }).inputValue(), "codex");
  assert.equal(await page.getByLabel("Execution mode", { exact: true }).inputValue(), "dedicated");

  // Only the approved Source reference enters the browser. The installer owns its PAT.
  await page.getByLabel("Authentication method", { exact: true }).selectOption("codex_pat");
  const credential = page.getByLabel("Model credential", { exact: true });
  await credential.selectOption(sourceId);
  assert.ok((await credential.locator("option:checked").textContent())?.includes(name + "-model"));
  await enterModelId(page, model);
  await page.getByRole("checkbox", { name: "Enable browser chat", exact: true }).check();
  await openCreateTab(page, "configuration");
  await page
    .getByLabel("Configuration JSON", { exact: true })
    .fill(JSON.stringify(config.values, null, 2));
  await page.getByLabel("Development mode").check();

  const namespaceId = f.namespace.id;
  const response = await submitCreateAgent(page, { origin }, namespaceId, {
    path: "agents/provision",
  });
  assert.equal(response.status(), 202);
  const plan: ProvisionAgentBody = response.request().postDataJSON();
  assert.ok(plan.nativeAdmin && plan.development);
  assert.ok(isDeepStrictEqual(plan.configuration.values, config.values));
  const accepted: AgentProvisioningResponse = await response.json();
  assert.equal(accepted.data.provisioning.requestId, plan.requestId);

  // Only the initiating operator can read the job. Follow the Console's handoff to
  // its first revision. Shared QA deployment checks wait for it without redeploying.
  await page.waitForURL(
    (url) =>
      url.origin === origin &&
      /^\/console\/agents\/agt_[a-f0-9-]+$/.test(url.pathname) &&
      url.searchParams.get("namespace") === namespaceId &&
      url.searchParams.has("revision"),
    { timeout: 180_000 },
  );
  const destination = new URL(page.url());
  const agentId = destination.pathname.split("/").at(-1);
  const revisionId = destination.searchParams.get("revision");
  assert.ok(agentId && revisionId && revisionId.startsWith("rev_"));
  const path = `/namespaces/${namespaceId}/agents/${agentId}`;
  const agent: AgentReadResponse["data"] = await f.api("GET", path);
  assert.ok(!("configurationReadError" in agent));
  assert.equal(agent.id, agentId);
  assert.equal(agent.namespaceId, namespaceId);
  assert.equal(agent.name, name);
  assert.equal(agent.executionMode, "dedicated");
  assert.equal(agent.gatewayManagedMode, true);
  assert.deepEqual(agent.harnessAuth, { method: "credential_source", sourceId });
  assert.deepEqual(agent.credentialSources, [{ sourceId }]);

  const revision: AgentRevisionReadResponse["data"] = await f.api(
    "GET",
    path + "/revisions/" + encodeURIComponent(revisionId),
  );
  assert.ok(!("configurationReadError" in revision));
  assert.equal(revision.id, revisionId);
  assert.equal(revision.namespaceId, namespaceId);
  assert.equal(revision.agentId, agent.id);
  assert.equal(revision.configurationId, agent.configurationId);
  assert.equal(revision.revision, 1);
  assert.ok(revision.development && revision.gatewayManagedMode);
  assert.equal(revision.harness.id, "codex");
  assert.equal(revision.harness.mode, "dedicated");
  assert.deepEqual(revision.harnessAuth, agent.harnessAuth);
  const drivers = record(record(record(f).configuration).drivers);
  assert.ok(revision.sandboxDriverId && revision.sandboxDriverId === record(drivers.sandbox).id);
  const configuration = record(revision.configuration);
  assert.equal(record(record(configuration.agents).defaults).model, "codex/" + model);
  const gateway = record(configuration.gateway);
  assert.equal(record(gateway.auth).mode, "trusted-proxy");
  assert.equal(record(gateway.controlUi).enabled, true);
  return { agent, revision };
}

export async function captureConsoleAgent(
  ui: FirstAgentConsole,
  agent: { id: string; name: string },
) {
  await ui.openAgent(agent);
  const { page } = ui;
  await page.getByRole("heading", { name: agent.name, exact: true }).waitFor();
  const summary = page.getByRole("region", { name: "Agent state at a glance", exact: true });
  await summary.getByText("v1 · Completed", { exact: true }).waitFor();
  await page.getByRole("link", { name: "Open Agent UI", exact: true }).waitFor();
  await ui.capture("agent", summary);
}
