import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type {
  HarnessAuthBinding,
  HarnessExecutionMode,
  Restriction,
  SecretBindings,
} from "../../packages/contracts/src/index.ts";

import { apiErrorResponse } from "../helpers/api-error-response.ts";
import { createConsoleAppFixture } from "../helpers/console-app.mjs";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import {
  apiRequests,
  createSlackSourceConsoleFixture,
  detailUrl,
  expectNoText,
  expectReachableReason,
  holdRequests,
  login,
  nativeValues,
  newPage,
  nonAuthWriteRequests,
  pathRequests,
  waitForEnabled,
} from "./console-agents-browser-helpers.ts";
import { responseTo } from "./console-action-helpers.ts";
import { slackAgentValues } from "./console-slack-agent.ts";
import { createRuntimeAuthFixture } from "./console-agents-runtime-auth-fixture.ts";
import {
  agentPrincipalDenied,
  CONFIGURATION_EDITS_PENDING,
  DEPENDENCY_UNAVAILABLE,
  READ_UNAVAILABLE,
  namespaceListDenied,
} from "../helpers/refusal-text.mjs";
import { liftRestriction } from "../helpers/iam-grants.ts";

type Fixture = Awaited<ReturnType<typeof createConsoleAppFixture>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown, message: string): Record<string, unknown> {
  assert.ok(isRecord(value), message);
  return value;
}

function records(value: unknown, message: string): Record<string, unknown>[] {
  assert.ok(Array.isArray(value) && value.every(isRecord), message);
  return value;
}

function stringField(value: unknown, message: string): string {
  assert.ok(typeof value === "string", message);
  return value;
}

async function createNamespace(fixture: Fixture, name: string) {
  const namespace = record(await fixture.createNamespace(name, { ready: true }), "Namespace");
  return { id: stringField(namespace.id, "Namespace ID") };
}

async function createAgent(
  fixture: Fixture,
  namespaceId: string,
  name: string,
  values: Readonly<Record<string, unknown>>,
  options: {
    executionMode?: HarnessExecutionMode;
    harnessAuth?: HarnessAuthBinding | null;
    secretBindings?: SecretBindings;
  },
) {
  const agent = record(await fixture.createAgent(namespaceId, name, values, options), "Agent");
  return {
    id: stringField(agent.id, "Agent ID"),
    namespaceId: stringField(agent.namespaceId, "Agent Namespace ID"),
    configurationId: stringField(agent.configurationId, "Agent Configuration ID"),
    servicePrincipalId: stringField(agent.servicePrincipalId, "Agent service principal ID"),
    harnessAuth: agent.harnessAuth,
  };
}

function responseData(payload: unknown): Record<string, unknown> {
  return record(record(payload, "Response envelope").data, "Response data");
}

const slack = {
  enabled: true,
  mode: "socket",
  appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
  botToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" },
  dmPolicy: "allowlist",
  groupPolicy: "allowlist",
  allowFrom: ["U123"],
  channels: { C123: { requireMention: true } },
};

test("draft Agent offers deployment without a generated-credential step", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await createNamespace(fixture, "Runtime credential gate");
  const agent = await createAgent(
    fixture,
    namespace.id,
    "Credential-gated Agent",
    nativeValues("gate", { harnessId: "codex" }),
    { executionMode: "dedicated" },
  );
  const { page, artifacts } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByText("Ready to deploy.", { exact: true }).waitFor();
  // The deploy explanation is in the page's disclosure, beside the draft's next step.
  await page.getByText("What this page can tell you", { exact: true }).click();
  await page.getByText(/Connection credentials are generated automatically/).waitFor();
  await page.getByRole("tab", { name: "Credentials", exact: true }).click();
  await page.getByRole("button", { name: "Save authentication source" }).waitFor();
  assert.equal(await page.getByRole("heading", { name: "Channel credentials" }).count(), 0);
  await expectNoText(page, /Slack app token|Slack bot token/);
  assert.equal(await page.getByRole("button", { name: "Set up credentials" }).isVisible(), false);
  assert.equal(
    await page.getByRole("button", { name: "Provision generated runtime credentials" }).count(),
    0,
  );
  const deploy = page.getByRole("button", { name: "Deploy new version" });
  await waitForEnabled(deploy);

  // A one-click first deployment still requires this Agent's model Secret grant.
  const originalBindings = [...fixture.policy.bindings];
  fixture.policy.bindings.splice(
    0,
    fixture.policy.bindings.length,
    ...originalBindings.filter((binding) => binding.subjectId !== agent.servicePrincipalId),
  );
  const deniedDeployment = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/agents/${agent.id}/deploy`) &&
      response.request().method() === "POST",
  );
  await deploy.click();
  assert.equal((await deniedDeployment).status(), 403);
  // The API names the grant the Agent's own principal lacks and who gives it; the console shows
  // that. The administrator may read the model Secret, so it is named (finding 2592).
  const source = record(
    record(agent.harnessAuth, "Agent harness authentication").source,
    "Model Secret reference",
  );
  const sourceId = stringField(source.id, "Model Secret ID");
  await page
    .getByRole("alert")
    .filter({
      hasText: agentPrincipalDenied(`Agent ${agent.id}`, `Secret ${sourceId}`),
    })
    .waitFor();
  await waitForEnabled(deploy);
  fixture.policy.bindings.splice(0, fixture.policy.bindings.length, ...originalBindings);

  // A missing tenant RoleBinding refuses the credential check before admission (D396).
  const DEPLOY_CLUSTER_RBAC_REFUSED =
    "Deployment refused: the cluster denied the control plane access to this Agent's connection credentials. Ask an operator to grant the control plane the Kubernetes RoleBindings this Namespace needs, then deploy again.";
  const deployUrl = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/deploy`;
  await page.route(deployUrl, (route) =>
    route.fulfill(
      apiErrorResponse(
        503,
        "RUNTIME_CREDENTIALS_CLUSTER_RBAC",
        "The cluster denied OCC access needed for this Agent's runtime credentials.",
      ),
    ),
  );
  await deploy.click();
  await page
    .getByRole("alert")
    .filter({
      hasText: DEPLOY_CLUSTER_RBAC_REFUSED,
    })
    .waitFor();
  await waitForEnabled(deploy);
  await page.unroute(deployUrl);

  const deployResponse = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/deploy` &&
      response.request().method() === "POST",
  );
  await deploy.click();
  assert.equal((await deployResponse).status(), 202);
  await page.screenshot({ path: join(artifacts, "runtime-credentials.png"), fullPage: true });
});

// A 503 that refused the deploy before admission created no version, so Deploy names its reason
// and stays available, as Create Agent does for the same codes. Any other 503 may have created
// one: it reads as outcome unknown and Deploy stays disabled until a refresh (finding 1638).
test("Deploy names a 503 refused before admission and keeps Deploy available", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await createNamespace(fixture, "Deploy refusals");
  const agent = await createAgent(
    fixture,
    namespace.id,
    "Deploy refusal Agent",
    nativeValues("refusal", { harnessId: "codex" }),
    { executionMode: "dedicated" },
  );
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByText("Ready to deploy.", { exact: true }).waitFor();
  const deploy = page.getByRole("button", { name: "Deploy new version" });
  const deployUrl = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/deploy`;
  let answer:
    | {
        status: number;
        error: { message: string; code?: string; details?: { path: string; code: string }[] };
      }
    | undefined;
  let deployRequests = 0;
  await page.route(deployUrl, (route) => {
    deployRequests += 1;
    assert.ok(answer, "Deploy must not reach admission before a reply is configured");
    return route.fulfill({
      status: answer.status,
      contentType: "application/json",
      body: JSON.stringify({ error: answer.error, meta: { requestId: `req_${randomUUID()}` } }),
    });
  });
  // A named outage of Deploy's own check reads before the request is a failed read, not a
  // refusal of the deploy. (The Agent read answers outages with the catch-all text; a named one
  // here only checks that Deploy never treats a read's answer as a refusal.)
  await page.route(
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`,
    (route) =>
      route.fulfill(
        apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "The Agent store is unavailable."),
      ),
    { times: 1 },
  );
  await deploy.click();
  await page.getByRole("alert").filter({ hasText: READ_UNAVAILABLE }).waitFor();
  assert.equal(await page.getByText("The Agent store is unavailable.").count(), 0);
  assert.equal(deployRequests, 0);
  for (const { status = 503, error, text, available } of [
    {
      // Channel credential validation runs before the deploy's transaction.
      error: {
        code: "CHANNEL_CREDENTIAL_UNAVAILABLE",
        message:
          "Channel credential validation is temporarily unavailable. Retry before deploying.",
        details: [{ path: "/channels/slack/botToken", code: "INVALID_VALUE" }],
      },
      text: "Channel credential validation is temporarily unavailable. Retry before deploying.",
      available: true,
    },
    {
      // Direct Harness Secret authentication still has a named ownership refusal before admission.
      error: {
        code: "DEPENDENCY_UNAVAILABLE",
        message:
          "The selected Secret Driver does not own the Harness authentication Secret. Bind a Secret stored through the selected driver: set harnessAuth to another Secret, or create a new Secret with the key and bind that.",
      },
      text: "The selected Secret Driver does not own the Harness authentication Secret.",
      available: true,
    },
    {
      // The catch-all outage names no reason.
      error: {
        code: "DEPENDENCY_UNAVAILABLE",
        message: DEPENDENCY_UNAVAILABLE,
      },
      text: "Outcome unknown.",
      available: false,
    },
    {
      // The API could not confirm its own commit.
      error: {
        code: "DEPENDENCY_UNAVAILABLE",
        message:
          "The operation outcome is unknown. Do not retry automatically; inspect current state before a deliberate new action.",
      },
      text: "Outcome unknown.",
      available: false,
    },
    {
      // A 503 without a code, such as a proxy's, names no refusal whatever it says.
      error: { message: "Channel credential validation is temporarily unavailable." },
      text: "Outcome unknown.",
      available: false,
    },
    {
      // Only a 503 names a refusal: a gateway's 502 says nothing about the request.
      status: 502,
      error: { code: "CHANNEL_CREDENTIAL_UNAVAILABLE", message: "Synthetic named outage." },
      text: "Outcome unknown.",
      available: false,
    },
  ]) {
    answer = { status, error };
    const label = JSON.stringify(answer);
    await waitForEnabled(deploy);
    await deploy.click();
    const alert = page.getByRole("alert").filter({ hasText: text });
    await alert.waitFor();
    assert.equal(await page.getByText(/Outcome unknown/).count(), available ? 0 : 1, label);
    assert.equal(await page.getByText("Deploying…", { exact: true }).count(), 0, label);
    assert.equal(await deploy.isEnabled(), available, label);
    if (!available) {
      // An unknown outcome keeps Deploy disabled until the reader refreshes.
      await page.reload();
      await page.getByText("Ready to deploy.", { exact: true }).waitFor();
    }
  }
  const revisions = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/agents/${agent.id}/revisions`,
  );
  assert.equal(records(revisions.data, "Agent revisions").length, 0);
});

test("active Agent can deploy the current saved draft as a new version", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await createNamespace(fixture, "Agent redeployment");
  const agent = await createAgent(
    fixture,
    namespace.id,
    "Redeployable Agent",
    nativeValues("first", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
    },
  );
  const first = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const firstRevision = record(first.revision, "Seeded revision");
  const firstRevisionId = stringField(firstRevision.id, "Seeded revision ID");
  const currentDraft = record(
    await fixture.updateConfiguration(
      namespace.id,
      agent.configurationId,
      nativeValues("current-draft", { harnessId: "codex" }),
    ),
    "Current draft",
  );
  const { page, artifacts } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const deploymentRequests = () =>
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/${agent.id}/deploy`);

  await login(
    page,
    fixture,
    `/console/agents/${agent.id}?namespace=${encodeURIComponent(namespace.id)}`,
  );
  await page
    .getByLabel("Viewing version", { exact: true })
    .getByRole("option", { selected: true })
    .filter({ hasText: /^v1/ })
    .waitFor({ state: "attached" });

  await page.screenshot({ path: join(artifacts, "revision-deploy.png"), fullPage: true });

  // The viewed version stays immutable; create a draft before deploying v2.
  await page.getByRole("button", { name: "Open draft" }).first().click();
  assert.deepEqual(deploymentRequests(), []);
  const deployResponse = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/deploy` &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Deploy new version" }).click();
  const response = await deployResponse;
  assert.equal(response.status(), 202);
  assert.equal(deploymentRequests().length, 1);
  const deployed = responseData(await response.json());
  const deployedId = stringField(deployed.id, "Deployed revision ID");
  await page.waitForURL(
    (url) =>
      url.searchParams.get("revision") === deployedId &&
      url.searchParams.get("tab") === "configuration",
  );

  await page.screenshot({ path: join(artifacts, "revision-deployed.png"), fullPage: true });

  const revisions = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/agents/${agent.id}/revisions`,
  );
  assert.equal(revisions.status, 200);
  // Revision summaries list newest first; each saved Configuration is on its exact read.
  assert.deepEqual(
    records(revisions.data, "Agent revisions").map(({ id, configurationGeneration }) => [
      id,
      configurationGeneration,
    ]),
    [
      [deployedId, currentDraft.generation],
      [firstRevisionId, 1],
    ],
  );
  const savedConfiguration = async (id: string) => {
    const result = await fixture.request(
      "GET",
      `/namespaces/${namespace.id}/agents/${agent.id}/revisions/${encodeURIComponent(id)}`,
    );
    assert.equal(result.status, 200);
    return record(result.data, "Saved revision").configuration;
  };
  assert.deepEqual(await savedConfiguration(firstRevisionId), firstRevision.configuration);
  const configuration = record(await savedConfiguration(deployedId), "Deployed Configuration");
  const plugins = record(configuration.plugins, "Plugins");
  const entries = record(plugins.entries, "Plugin entries");
  const knowledge = record(entries.knowledge, "Knowledge plugin");
  assert.equal(record(knowledge.config, "Knowledge plugin configuration").marker, "current-draft");
});

test("unsaved Configuration blocks deployment from an admitted revision", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await createNamespace(fixture, "Revision draft guard");
  const agent = await createAgent(
    fixture,
    namespace.id,
    "Guarded Agent",
    nativeValues("saved", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
    },
  );
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const deployPath = `/namespaces/${namespace.id}/agents/${agent.id}/deploy`;
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByRole("button", { name: "Edit Configuration" }).click();
  const advanced = page.locator(".launch-advanced:not([open]) > summary");
  if (await advanced.count()) {
    await advanced.click();
  }
  await page
    .getByLabel("Configuration JSON")
    .fill(JSON.stringify(nativeValues("unsaved", { harnessId: "codex" }), null, 2));
  await page.getByText(CONFIGURATION_EDITS_PENDING).waitFor();
  assert.equal(await page.getByRole("button", { name: "Deploy new version" }).isDisabled(), true);
  assert.equal(pathRequests(requests, "POST", deployPath).length, 0);
});

test("revision deployment blocks unavailable reads and does not replay a lost response", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await createNamespace(fixture, "Revision deployment recovery");
  const agent = await createAgent(
    fixture,
    namespace.id,
    "Recovery Agent",
    nativeValues("recovery", { harnessId: "codex" }),
    { executionMode: "dedicated" },
  );
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  let configurationUnavailable = true;
  await page.route(
    `${fixture.origin}/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
    async (route) => {
      if (configurationUnavailable) {
        await route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Unavailable"));
        return;
      }
      await route.fallback();
    },
  );
  let deploymentRequests = 0;
  await page.route(
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/deploy`,
    async (route) => {
      deploymentRequests += 1;
      // Admit the real API mutation, then lose its reply to the browser.
      const response = await route.fetch();
      assert.equal(response.status(), 202);
      await route.abort("connectionfailed");
    },
  );
  await login(page, fixture, `/console/agents/${agent.id}?namespace=${namespace.id}`);
  await page.getByRole("button", { name: "Open draft" }).first().click();
  const deploy = page.getByRole("button", { name: "Deploy new version" });
  await page.getByRole("alert").filter({ hasText: READ_UNAVAILABLE }).first().waitFor();
  assert.equal(deploymentRequests, 0);
  assert.equal(await deploy.count(), 0);
  configurationUnavailable = false;
  await page.reload();
  await waitForEnabled(deploy);
  await deploy.click();
  await page.getByText(/Outcome unknown/).waitFor();
  assert.equal(await deploy.isDisabled(), true);
  assert.equal(deploymentRequests, 1);
  const revisions = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/agents/${agent.id}/revisions`,
  );
  assert.equal(revisions.status, 200);
  assert.equal(records(revisions.data, "Agent revisions").length, 2);
});

// Slack defaults to enabled when the flag is omitted. Missing Source bindings must still hold
// deployment, including additional referenced fields such as a signing credential.
test("Slack credential gate checks Source bindings when enabled is omitted", async (t) => {
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
    t,
    "Implicit Slack Source gate",
  );
  const app = (await enroll("App", "xapp")).source;
  const bot = (await enroll("Bot")).source;
  const { enabled, ...implicitSlack } = slack;
  const agent = await createAgent(
    fixture,
    namespace.id,
    "Implicit Slack Agent",
    nativeValues("implicit-slack", {
      harnessId: "codex",
      channels: { slack: { ...implicitSlack, signingSecret: "${SLACK_SIGNING_SECRET}" } },
    }),
    {
      executionMode: "dedicated",
      secretBindings: {
        SLACK_APP_TOKEN: { source: app.ref, delivery: { type: "env" } },
        SLACK_BOT_TOKEN: { source: bot.ref, delivery: { type: "env" } },
      },
    },
  );
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  await page.getByRole("heading", { name: "Channel credentials" }).waitFor();
  await page
    .getByText(
      "Complete these in Credentials before deploying: Slack credential bindings (SLACK_SIGNING_SECRET).",
      { exact: true },
    )
    .waitFor();
  const list = page.locator("section.channel-secrets .credential-status-list");
  assert.deepEqual(await list.locator("dt").allTextContents(), [
    "Slack app token",
    "Slack bot token",
    "SLACK_SIGNING_SECRET",
  ]);
  assert.deepEqual(await list.locator("dd").allTextContents(), ["Bound", "Bound", "Missing"]);
  assert.equal(await page.getByRole("button", { name: "Deploy new version" }).isDisabled(), true);
  assert.equal(
    await page.getByRole("button", { name: "Save channel credentials" }).isDisabled(),
    true,
  );
});

test("swapped Slack token references use variable-key Source picker labels", async (t) => {
  const { fixture, namespace } = await createSlackSourceConsoleFixture(
    t,
    "Swapped Slack Source labels",
  );
  const agent = await createAgent(
    fixture,
    namespace.id,
    "Swapped Slack Agent",
    nativeValues("swapped", {
      harnessId: "codex",
      channels: {
        slack: { ...slack, appToken: "${SLACK_BOT_TOKEN}", botToken: "${SLACK_APP_TOKEN}" },
      },
    }),
    { executionMode: "dedicated" },
  );
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  await page.getByRole("heading", { name: "Channel credentials" }).waitFor();
  assert.equal(await page.getByLabel("Slack app token", { exact: true }).count(), 0);
  assert.equal(await page.getByLabel("Slack bot token", { exact: true }).count(), 0);
  await page.getByLabel("SLACK_APP_TOKEN", { exact: true }).waitFor();
  await page.getByLabel("SLACK_BOT_TOKEN", { exact: true }).waitFor();
});

// A Codex Agent on a Credentials tab whose ServiceAccount list is
// denied after Console admission. With `heldList`, the list waits for `list.release()`, so a test
// can change the method while it is in flight. `denied()` checks the refusal and lifts the denial.
async function deniedIssuedAccountList(t: TestContext, { heldList = false } = {}) {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await createNamespace(fixture, "Issued-account feedback");
  const agent = await createAgent(
    fixture,
    namespace.id,
    "Issued-account Agent",
    nativeValues("issued-account-feedback", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      harnessAuth: null,
    },
  );
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const accountsPath = `/namespaces/${namespace.id}/service-accounts`;
  const restriction: Restriction = {
    id: "deny-issued-account-namespace-read",
    namespaceId: namespace.id,
    resourceKind: "namespace",
    resourceId: namespace.id,
    action: "read",
    effect: "deny",
  };
  // Namespace access changes after Console admission. Native IAM must produce the list's 403;
  // denied ServiceAccount reads alone would instead filter the collection to an empty 200.
  const deny = () => fixture.policy.restrictions.push(restriction);
  const held = heldList
    ? await holdRequests(t, page, `${fixture.origin}${accountsPath}`, { method: "GET", once: true })
    : null;
  if (!held) {
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === accountsPath) {
        deny();
      }
    });
  }
  const deniedList = page.waitForResponse(
    (response) => new URL(response.url()).pathname === accountsPath,
  );
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  await page.getByLabel("Authentication source", { exact: true }).selectOption("service_account");
  return {
    page,
    requests,
    // The held list reaches the server, and is denied, only once released.
    list: held && {
      requested: () => held.requested,
      release() {
        deny();
        held.release();
      },
    },
    async denied() {
      assert.equal((await deniedList).status(), 403);
      liftRestriction(fixture.policy, restriction);
    },
    method: page.getByLabel("Authentication source", { exact: true }),
    issuedAccount: page.getByLabel("Issued ChatGPT service account", { exact: true }),
    // The refusal names the grant the list checks and who can grant it.
    feedback: page.getByText(
      `Service Accounts unavailable. ${namespaceListDenied("Service Accounts")}`,
      { exact: true },
    ),
  };
}

test("Credentials shows issued-account denial only while that source is selected", async (t) => {
  const { page, requests, denied, method, issuedAccount, feedback } =
    await deniedIssuedAccountList(t);
  await denied();
  await feedback.waitFor();
  assert.equal(await issuedAccount.inputValue(), "");
  assert.equal(await issuedAccount.isDisabled(), true);
  // The select cannot be used, but a keyboard reader still reaches it and hears why (finding 2925).
  await expectReachableReason(page, issuedAccount, await feedback.textContent());

  // Other methods remain usable without presenting the issued-account permission error.
  for (const source of ["api_key", "runtime"]) {
    await method.selectOption(source);
    assert.equal(await feedback.isVisible(), false);
  }
  await method.selectOption("service_account");
  assert.equal(await feedback.isVisible(), true);
  assert.equal(await issuedAccount.inputValue(), "");
  assert.equal(await issuedAccount.isDisabled(), true);
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

test("an issued-account denial read under ChatGPT OAuth is reachable after switching back", async (t) => {
  const { page, requests, list, denied, method, issuedAccount, feedback } =
    await deniedIssuedAccountList(t, { heldList: true });
  // The list fails while the codex Agent's ChatGPT OAuth method hides its feedback, so the select
  // has no reason to read and is natively disabled.
  assert.ok(list, "The issued-account request must be held");
  await list.requested();
  await method.selectOption("device_login");
  list.release();
  await denied();
  await feedback.waitFor({ state: "attached" });
  assert.equal(await feedback.isVisible(), false);
  assert.equal(
    await issuedAccount.evaluate(
      (node) =>
        node instanceof HTMLSelectElement && node.disabled && !node.hasAttribute("aria-disabled"),
    ),
    true,
  );
  // Switching to the issued account source shows the failed read's reason, so a keyboard reader
  // reaches the select again and hears it (finding 2928).
  await method.selectOption("service_account");
  await feedback.waitFor();
  await expectReachableReason(page, issuedAccount, await feedback.textContent());
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

test("operator-managed console binding saves and deploys without a managed credential gate", async (t) => {
  const runtime = await createRuntimeAuthFixture(t, "runtime");
  const { fixture } = runtime;
  const namespace = { id: stringField(record(runtime.namespace, "Namespace").id, "Namespace ID") };
  const agent = await createAgent(
    fixture,
    namespace.id,
    "Operator-managed Agent",
    createHarnessConfiguration("openclaw", "gpt-5.1"),
    { harnessAuth: null },
  );
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  await page.getByLabel("Authentication source").selectOption("runtime");
  await page
    .getByText("Configured on the runtime host; OpenClaw Enterprise does not check it.", {
      exact: true,
    })
    .waitFor();
  assert.equal(await page.getByLabel("API key Secret").isVisible(), false);
  const save = page.waitForResponse(
    (r) => r.url().endsWith(`/agents/${agent.id}`) && r.request().method() === "PATCH",
  );
  await page.getByRole("button", { name: "Save authentication source" }).click();
  const saved = await save;
  assert.equal(saved.status(), 200);
  assert.deepEqual(responseData(await saved.json()).harnessAuth, { method: "runtime" });
  await page.getByRole("button", { name: "Deploy new version" }).waitFor();
  await page.getByText(/Gateway readiness does not confirm model access/).waitFor();
  // Runtime removes only the credential gate, not failed-history protection.
  const revisionsPath = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/revisions`;
  await page.route(revisionsPath, (route) =>
    route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", DEPENDENCY_UNAVAILABLE)),
  );
  await page.reload();
  await page
    .getByText("Version history is required before deploying this new version.", { exact: true })
    .waitFor();
  assert.equal(
    await page.getByText("This Configuration will be used for the first deployment.").count(),
    0,
  );
  assert.equal(await page.getByRole("button", { name: "Deploy new version" }).isDisabled(), true);
  await page.unroute(revisionsPath);
  await page.reload();
  await page.getByText(/Gateway readiness does not confirm model access/).waitFor();
  const afterReload = apiRequests(page, fixture.origin);
  const deployed = page.waitForResponse(
    (r) => r.url().endsWith(`/agents/${agent.id}/deploy`) && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Deploy new version" }).click();
  const response = await deployed;
  assert.equal(response.status(), 202);
  assert.deepEqual(responseData(await response.json()).harnessAuth, { method: "runtime" });
  assert.deepEqual(
    afterReload.filter(({ path }) => path.includes("/runtime-credentials")),
    [],
    "operator auth must not wait on a managed-credential endpoint",
  );
  // This proves the real UI/API admission boundary; no worker or SSH runtime is substituted.
});

test("refreshing a Slack Source picker preserves staged choices and discovers a newly enrolled Source", async (t) => {
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
    t,
    "Slack Source refresh",
  );
  const app = (await enroll("Original app", "xapp")).source;
  const bot = (await enroll("Original bot", "xoxb")).source;
  const staged = (await enroll("Staged app", "xapp")).source;
  const agent = await fixture.createAgent(
    namespace.id,
    "Source picker draft",
    slackAgentValues("picker", { channels: {} }),
    {
      executionMode: "dedicated",
      secretBindings: {
        SLACK_APP_TOKEN: { source: app.ref, delivery: { type: "env" } },
        SLACK_BOT_TOKEN: { source: bot.ref, delivery: { type: "env" } },
      },
    },
  );
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  const appField = page.getByLabel("Slack app token", { exact: true });
  const botField = page.getByLabel("Slack bot token", { exact: true });
  await appField.selectOption(staged.id);

  // Another authorized session enrolls a Source after this picker loaded its inventory.
  const later = (await enroll("Later bot", "xoxb")).source;
  const refreshed = responseTo(
    page,
    "GET",
    `${fixture.origin}/namespaces/${namespace.id}/credential-sources`,
  );
  await botField
    .locator("..")
    .getByRole("button", { name: "Refresh Source list", exact: true })
    .click();
  assert.equal((await refreshed).status(), 200);
  await botField.locator(`option[value="${later.id}"]`).waitFor({ state: "attached" });
  assert.equal(
    await appField.inputValue(),
    staged.id,
    "refresh must preserve another picker's staged Source",
  );
  await botField.selectOption(later.id);

  const configuration = `${fixture.origin}/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  const saved = responseTo(page, "PATCH", configuration);
  await page.getByRole("button", { name: "Save channel credentials", exact: true }).click();
  assert.equal((await saved).status(), 200);
  const current = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
  );
  assert.deepEqual(current.data.secretBindings.SLACK_APP_TOKEN.source, staged.ref);
  assert.deepEqual(current.data.secretBindings.SLACK_BOT_TOKEN.source, later.ref);
});
