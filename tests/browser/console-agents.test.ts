import { repositoryAccessSelections } from "../../packages/contracts/src/index.ts";
/// <reference lib="es2024.promise" />

import {
  enterModelCredential,
  enterManualModel,
  enterModelId,
  openAdvancedSettings,
  openCreateTab,
  optionValues,
  runProvisioningPolls,
  waitForCreateFormReads,
  submitCreateAgent,
  createAgentThroughForm,
  expectCreateAccess,
  expectCreateRefused,
  useDefaultPreset,
} from "./console-agents-ui-test-support.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import defaultCodexPreset from "../../deploy/presets/default-codex.json" with { type: "json" };
import { join } from "node:path";
import test from "node:test";
import type { Page, Route } from "playwright";
import { Check } from "typebox/value";

import type {
  CreateAgentBody,
  CreateConfigurationBody,
  ProvisionAgentBody,
} from "../../packages/contracts/src/api/common.ts";
import { JsonValue } from "../../packages/contracts/src/api/common.ts";
import {
  AgentRevisionListResponse,
  AgentRevisionReadResponse,
} from "../../packages/contracts/src/api/resources.ts";
import type {
  AgentRevisionSummaryWire,
  AgentRevisionWire,
  AgentWire,
  AgentDeploymentStatusWire,
  AgentProvisioningResponse,
  AgentProvisioningStatusResponse,
  CredentialSourceWire,
} from "../../packages/contracts/src/api/resources.ts";
import {
  WORKSPACE_DEFAULTS,
  WORKSPACE_DEFAULTS_ID,
  type IAMDriver,
} from "../../packages/contracts/src/index.ts";

import { NativeIAMDriver } from "../../packages/iam/src/index.ts";
import { InMemoryAuditSink } from "../../packages/audit/src/index.ts";
import { InMemoryPlatformState } from "../../packages/occ/src/index.ts";
import { apiErrorResponse, proxyErrorResponse } from "../helpers/api-error-response.ts";
import { googleWorkloadIdentity } from "../helpers/google-workload-identity.ts";
import { modelAccount } from "../helpers/model-account.ts";
import { responseTo } from "./console-action-helpers.ts";
import { createProxyModelFixture } from "./console-proxy-model-fixture.ts";
import {
  accessBindingPostRequests,
  apiRequests,
  createSlackSourceConsoleFixture,
  detailUrl,
  expectReachableReason,
  holdRequests,
  login,
  setDirectorySelection,
  directorySelectionValue,
  nativeValues,
  newPage,
  nonAuthWriteRequests,
  pathRequests,
  revealNativeConfiguration,
  revokeAdministratorGrant,
  settlePageRequests,
  repositoryCheckbox,
  waitForEnabled,
  statusTone,
} from "./console-agents-browser-helpers.ts";
import { trackSettledFetches } from "./console-fetch-accounting.ts";
import {
  STARTER_CONTROL_UI,
  configurationPostRequests,
  agentProvisionPostRequests,
  routeInstallationProvisioning,
  routeInstallationWithoutProvisioning,
  raceAgentName,
  nativeSandboxDriver,
  agentPostRequests,
  createRepositoryLaunchFixture,
  createModelConsoleAppFixture as createConsoleAppFixture,
} from "./console-agents-test-support.ts";
import {
  expectDeploymentOutcome,
  openFailureDetails,
} from "./console-deployment-activity-helpers.ts";
import {
  AGENT_CREATE_ACCESS_CHECK,
  DEPENDENCY_UNAVAILABLE,
  GENERIC_DENIAL,
  CHANNELS_NEED_DEDICATED,
  REPOSITORY_ACCESS_NOT_CONFIGURED,
} from "../helpers/refusal-text.mjs";
import {
  ADMINISTRATOR_ACCESS_DENIED,
  createDenied,
  AGENT_CREATE_PERMISSIONS_UNREAD,
  REPOSITORY_CHOICES_CREATE_DENIED,
} from "../helpers/refusal-access.ts";
import { restrict } from "../helpers/iam-grants.ts";

function submittedBody<Body>(request: { body: unknown } | undefined): Body {
  assert.ok(request?.body, "expected a submitted request body");
  return request.body as Body;
}

test("Agent creation enrolls one model Source, preserves workspace files and saves a draft without a revision", async (t) => {
  const audit = new InMemoryAuditSink();
  const state = new InMemoryPlatformState({ auditSink: audit });
  const fixture = await createConsoleAppFixture(t, { state });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Agent authoring", { ready: true });
  const key = "at-explicit-api-key-not-auto-detected";
  const values = nativeValues("create", { harnessId: "codex", providerModel: "gpt-5.1" });
  const { page } = await newPage(t, fixture);
  await routeInstallationWithoutProvisioning(page, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  assert.deepEqual(await optionValues(page.getByLabel("Provider", { exact: true })), [
    { value: "openai", text: "OpenAI" },
    { value: "anthropic", text: "Anthropic" },
  ]);
  assert.equal(await page.getByLabel("Harness", { exact: true }).inputValue(), "codex");
  assert.equal(await page.getByLabel("Execution mode").inputValue(), "dedicated");
  await page.getByLabel("Agent name").fill("Console-created Agent");
  const sourceResponse = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/credential-sources` &&
      response.request().method() === "POST",
  );
  await enterManualModel(page, key, "gpt-5.1");
  for (const [filename, content] of Object.entries(WORKSPACE_DEFAULTS)) {
    assert.equal(await page.getByLabel(filename, { exact: true }).inputValue(), content);
  }
  const customIdentity = "# Identity\r\n<em>Workspace author</em>\r\n";
  await openCreateTab(page, "workspace");
  await page.getByLabel("IDENTITY.md", { exact: true }).fill(customIdentity);
  await page.getByLabel("USER.md", { exact: true }).fill("");
  await openAdvancedSettings(page);
  await page.getByLabel("Configuration JSON").fill(JSON.stringify(values, null, 2));
  const stagedValues = JSON.parse(await page.getByLabel("Configuration JSON").inputValue());
  assert.equal(await page.getByLabel("Development mode").isVisible(), false);
  await openCreateTab(page, "basics");
  await page.getByLabel("Agent name").fill("A".repeat(200));
  const configurationResponse = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/configurations` &&
      response.request().method() === "POST",
  );
  const createResponse = await submitCreateAgent(page, fixture, namespace.id, { status: 201 });
  const source = (await (await sourceResponse).json()).data;
  const configuration = await (await configurationResponse).json();
  const created = await createResponse.json();
  assert.match(source.id, /^cs_/);
  for (const payload of [source, configuration, created, audit.events]) {
    assert.equal(JSON.stringify(payload).includes(key), false);
  }
  assert.deepEqual(configuration.data.values, stagedValues);
  assert.deepEqual(configuration.data.secretBindings ?? {}, {});
  assert.equal(created.data.name, "A".repeat(200));
  assert.equal(created.data.configurationId, configuration.data.id);
  assert.equal(created.data.executionMode, "dedicated");
  assert.deepEqual(created.data.harnessAuth, { method: "credential_source", sourceId: source.id });
  assert.deepEqual(created.data.credentialSources, [{ sourceId: source.id }]);
  assert.equal(created.data.activeRevisionId, undefined);
  const submitted = submittedBody<CreateAgentBody>(agentPostRequests(requests, namespace.id)[0]);
  assert.deepEqual(submitted.initialWorkspaceFiles, {
    ...WORKSPACE_DEFAULTS,
    "IDENTITY.md": customIdentity.replaceAll("\r\n", "\n"),
    "USER.md": "",
  });
  assert.equal(submitted.workspaceDefaultsId, WORKSPACE_DEFAULTS_ID);
  assert.equal(Object.hasOwn(created.data, "initialWorkspaceFiles"), false);
  await page.waitForURL(
    (url) =>
      url.pathname === `/console/agents/${created.data.id}` &&
      url.searchParams.get("revision") === "draft",
  );
  await page.getByRole("heading", { name: "Prepare this version" }).waitFor();
  await page.getByText(/^No readable versions\. Creating an Agent alone does not create/).waitFor();
  await page.locator("section.stop-note").waitFor({ state: "hidden" });
  await revealNativeConfiguration(page, "View native Configuration");
  await page.getByText('"marker": "create"').waitFor();
  assert.equal((await page.locator("body").innerText()).includes(key), false);
  const revisions = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/agents/${created.data.id}/revisions`,
  );
  assert.deepEqual(revisions.data, []);
  assert.deepEqual(
    nonAuthWriteRequests(requests).map(({ method, path }) => [method, path]),
    [
      ["POST", `/namespaces/${namespace.id}/agents/validate`],
      ["POST", `/namespaces/${namespace.id}/credential-sources`],
      ["POST", `/namespaces/${namespace.id}/agents/validate`],
      ["POST", `/namespaces/${namespace.id}/configurations`],
      ["POST", `/namespaces/${namespace.id}/agents`],
    ],
  );
  assert.deepEqual(agentProvisionPostRequests(requests, namespace.id), []);
  assert.ok(audit.events.some((event) => event.resource.id === created.data.id));
});

test("Agent creation keeps loading and empty repository discovery safe for an ordinary Agent", async (t) => {
  const { fixture, namespace } = await createRepositoryLaunchFixture(t, () => [
    {
      repositoryRef: "other-team",
      repositoryId: "801",
      repository: "example/other-team",
      namespaces: [{ namespaceId: `ns_${randomUUID()}`, profiles: ["git-read", "git-write"] }],
    },
  ]);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const options = await holdRequests(
    t,
    page,
    `**/namespaces/${namespace.id}/agents/repository-options`,
  );

  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await openCreateTab(page, "repositories");
  await page.getByText("Loading approved repositories…").waitFor();
  assert.equal(await page.getByRole("button", { name: "Create Agent" }).isDisabled(), true);
  options.release();
  await page.getByText(/No approved repositories are available/).waitFor();
  await waitForCreateFormReads(page);
  await waitForEnabled(page.getByRole("button", { name: "Create Agent" }));

  await enterManualModel(page, "repository-fixture-model-key", "gpt-5.1");
  await page.getByLabel("Agent name").fill("Ordinary Agent");
  const createdResponse = await submitCreateAgent(page, fixture, namespace.id);
  const created = await createdResponse.json();
  assert.equal(Object.hasOwn(created.data, "repositoryBindings"), false);
  assert.equal(
    Object.hasOwn(
      submittedBody<CreateAgentBody>(agentPostRequests(requests, namespace.id).at(-1)),
      "repositoryBindings",
    ),
    false,
  );
});

test("Dedicated repository Agent saves its selected access without creating runtime credentials", async (t) => {
  const { fixture, namespace } = await createRepositoryLaunchFixture(t, (namespaceId: string) => [
    {
      repositoryRef: "application",
      repositoryId: "807",
      repository: "example/application",
      namespaces: [{ namespaceId, profiles: ["git-read", "git-write", "git-full"] }],
    },
  ]);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const unrelatedSource = await fixture.createStaticSource(
    namespace.id,
    "Dedicated model",
    "fixture-model-key",
  );
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await enterManualModel(page, "repository-fixture-model-key", "gpt-5.1");
  await page.getByLabel("Agent name").fill("Dedicated repository Agent");
  assert.equal(await page.getByLabel("Execution mode").inputValue(), "dedicated");
  await openCreateTab(page, "repositories");
  await repositoryCheckbox(page, "example/application").click();
  // The intro names repository access where the Installation offers it (finding 2423).
  await page
    .getByText(
      "Choose a model and repository access. Add Slack when you want this Agent to work with your team.",
      { exact: true },
    )
    .waitFor();
  await page.locator("#repository-default-git-full").check();
  const agent = await createAgentThroughForm(page, fixture, namespace.id);
  assert.equal(agent.executionMode, "dedicated");
  assert.deepEqual(repositoryAccessSelections(agent.repositoryAccess), [
    { repositoryRef: "application", profile: "git-full" },
  ]);
  assert.equal(agent.harnessAuth?.method, "credential_source");
  assert.ok(agent.harnessAuth && agent.harnessAuth.method === "credential_source");
  assert.notEqual(agent.harnessAuth.sourceId, unrelatedSource.id);
  const sameAgent = await fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`);
  assert.deepEqual(
    repositoryAccessSelections(sameAgent.data.repositoryAccess),
    repositoryAccessSelections(agent.repositoryAccess),
  );

  // Runtime credentials are generated by deployment, not draft creation.
  assert.equal(
    pathRequests(
      requests,
      "GET",
      `/namespaces/${namespace.id}/agents/${agent.id}/runtime-credentials`,
    ).length,
    0,
  );
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/${agent.id}/deploy`).length,
    0,
  );
  assert.equal(agentPostRequests(requests, namespace.id).length, 1);
});

test("Agent creation distinguishes unavailable repository choices from denied Agent creation", async (t) => {
  const unavailableFixture = await createConsoleAppFixture(t);
  await unavailableFixture.bootstrap();
  const unavailableNamespace = await unavailableFixture.createNamespace("No Repo Driver", {
    ready: true,
  });
  const { page: unavailablePage } = await newPage(t, unavailableFixture);
  await login(
    unavailablePage,
    unavailableFixture,
    `/console/agents/new?namespace=${unavailableNamespace.id}`,
  );
  const optionsResponse = unavailablePage.waitForResponse((response) =>
    response.url().endsWith("/agents/repository-options"),
  );
  await useDefaultPreset(unavailablePage);
  // No Repo Driver is a fixed state: discovery answers no options and says why (finding 2387).
  const options = await optionsResponse;
  assert.equal(options.status(), 200);
  const optionsBody = await options.json();
  assert.deepEqual([optionsBody.data, optionsBody.meta.notConfigured], [[], true]);
  await openCreateTab(unavailablePage, "repositories");
  await unavailablePage.getByText(REPOSITORY_ACCESS_NOT_CONFIGURED, { exact: false }).waitFor();
  assert.match(
    await unavailablePage
      .getByRole("status")
      .filter({
        hasText: REPOSITORY_ACCESS_NOT_CONFIGURED,
      })
      .innerText(),
    /You can continue without repository grants/,
  );
  // Without repository access the intro offers only what the form has (finding 2423).
  await unavailablePage
    .getByText("Choose a model. Add Slack when you want this Agent to work with your team.", {
      exact: true,
    })
    .waitFor();
  const setupGuide = unavailablePage.getByRole("link", { name: "Set up repository access" });
  assert.equal(
    await setupGuide.getAttribute("href"),
    "https://github.com/openclaw/openclaw-enterprise/blob/main/docs/guides/repository-credentials/team-runbook.md",
  );
  await waitForCreateFormReads(unavailablePage);
  await waitForEnabled(unavailablePage.getByRole("button", { name: "Create Agent" }));
  // A missing repository composition cannot recover by retrying, so no Retry is offered.
  assert.equal(
    await unavailablePage.getByRole("button", { name: "Retry repository choices" }).isVisible(),
    false,
  );
  const unavailableRequests = apiRequests(unavailablePage, unavailableFixture.origin);
  await enterManualModel(unavailablePage, "repository-fixture-model-key", "gpt-5.1");
  await unavailablePage.getByLabel("Agent name").fill("Authorized ordinary Agent");
  const ordinaryResponse = unavailablePage.waitForResponse(
    (response) =>
      response.url().endsWith(`/namespaces/${unavailableNamespace.id}/agents`) &&
      response.request().method() === "POST",
  );
  await unavailablePage.getByRole("button", { name: "Create Agent" }).click();
  const ordinary = await ordinaryResponse;
  assert.equal(ordinary.status(), 201);
  assert.equal(Object.hasOwn((await ordinary.json()).data, "repositoryBindings"), false);
  assert.equal(configurationPostRequests(unavailableRequests, unavailableNamespace.id).length, 1);

  const { fixture: deniedFixture, namespace: deniedNamespace } =
    await createRepositoryLaunchFixture(t, (namespaceId: string) => [
      {
        repositoryRef: "application",
        repositoryId: "802",
        repository: "example/application",
        namespaces: [{ namespaceId, profiles: ["git-read"] }],
      },
    ]);
  restrict(deniedFixture.policy, "create", "agent", { namespaceId: deniedNamespace.id });
  const { page: deniedPage } = await newPage(t, deniedFixture);
  const deniedRequests = apiRequests(deniedPage, deniedFixture.origin);
  // Without a permission answer the form opens (with one it refuses at once, finding 1521), so
  // the repository and creation reads show their own denials.
  await deniedPage.route(`**/namespaces/${deniedNamespace.id}/permissions`, (route) =>
    route.fulfill({ status: 503, contentType: "application/json", body: "{}" }),
  );
  await login(deniedPage, deniedFixture, `/console/agents/new?namespace=${deniedNamespace.id}`);
  await useDefaultPreset(deniedPage);
  const repositoryDenial = deniedPage.getByText(REPOSITORY_CHOICES_CREATE_DENIED, { exact: true });
  await openCreateTab(deniedPage, "repositories");
  await repositoryDenial.waitFor();
  // A refusal is a danger alert, not a quiet hint (finding 2006).
  assert.deepEqual(await statusTone(repositoryDenial), {
    className: "status",
    tone: "danger",
    role: "alert",
  });
  // The disabled state must reflect both reads' outcome, not a read still pending.
  await waitForCreateFormReads(deniedPage);
  assert.equal(await deniedPage.getByRole("button", { name: "Create Agent" }).isDisabled(), true);
  await deniedPage
    .locator("#create-agent-form")
    .evaluate((form: HTMLFormElement) => form.requestSubmit());
  assert.equal(configurationPostRequests(deniedRequests, deniedNamespace.id).length, 0);
  assert.equal(agentPostRequests(deniedRequests, deniedNamespace.id).length, 0);
});

test("Agent creation blocks a repository-options Namespace conflict before any write", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Conflicted repository options", { ready: true });
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await page.route(`**/namespaces/${namespace.id}/agents/repository-options`, (route) =>
    route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "RESOURCE_CONFLICT", message: "Namespace lifecycle conflict" },
        meta: { requestId: "req_00000000-0000-4000-8000-000000000409" },
      }),
    }),
  );

  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await openCreateTab(page, "repositories");
  await page.getByText("This Namespace no longer accepts new Agents.").waitFor();
  assert.equal(await page.getByRole("button", { name: "Create Agent" }).isDisabled(), true);
  await page
    .locator("#create-agent-form")
    .evaluate((form: HTMLFormElement) => form.requestSubmit());
  assert.equal(configurationPostRequests(requests, namespace.id).length, 0);
  assert.equal(agentPostRequests(requests, namespace.id).length, 0);
});

test("Agent creation blocks selective Agent-create IAM unavailability even when Configuration creation is allowed", async (t) => {
  const { fixture, namespace } = await createRepositoryLaunchFixture(t, (namespaceId: string) => [
    {
      repositoryRef: "application",
      repositoryId: "808",
      repository: "example/application",
      namespaces: [{ namespaceId, profiles: ["git-read"] }],
    },
  ]);
  const source = await fixture.createStaticSource(
    namespace.id,
    "Repository model",
    "repository-fixture-model-key",
  );
  const originalIAM = fixture.controller.selectedDriver("iam");
  const id = "selective-native-state-iam";
  const healthyIAM = new NativeIAMDriver(
    { loadNativeIAMState: async () => fixture.policy },
    { id },
  );
  const unavailableIAM = new NativeIAMDriver(
    {
      loadNativeIAMState: async () => {
        throw new Error("Native IAM state unavailable");
      },
    },
    { id },
  );
  // Fault only the state dependency for Agent-create authorization. Every actual decision and
  // identity lookup still runs Native IAM, so a healthy Configuration write is independently proved.
  fixture.controller.registerDriver({
    id,
    capability: "iam",
    implementation: "test-selective-native-state",
    lookupIdentity: (input) => healthyIAM.lookupIdentity(input),
    authorize: (request) =>
      request.action === "create" && request.resource.kind === "agent"
        ? unavailableIAM.authorize(request)
        : healthyIAM.authorize(request),
  } satisfies IAMDriver);
  fixture.controller.selectDriver("iam", id);
  const allowed = await fixture.request("POST", `/namespaces/${namespace.id}/configurations`, {
    body: { kind: "agent", values: nativeValues("independent-configuration") },
  });
  assert.equal(allowed.status, 201);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  const optionsResponse = page.waitForResponse((response) =>
    response.url().endsWith("/agents/repository-options"),
  );
  await useDefaultPreset(page);
  const options = await optionsResponse;
  assert.equal(options.status(), 503);
  assert.equal((await options.json()).error.code, "DEPENDENCY_UNAVAILABLE");
  await page.getByLabel("Model credential", { exact: true }).selectOption(source.id);
  await enterModelId(page, "gpt-5.1");
  await page.getByLabel("Agent name").fill("Authorization unavailable Agent");
  assert.equal(await page.getByRole("button", { name: "Create Agent" }).isDisabled(), true);
  // The Repositories tab holds the failure and its retry. On Basics, the action row gives the
  // reason, describes Create Agent with it, and opens that tab.
  const block = page.locator("#create-agent-repository-block");
  assert.match(await block.innerText(), /^Repository choices prevent Create Agent\. /);
  assert.equal(
    await page
      .getByRole("button", {
        name: "Create Agent",
        description: /^Repository choices prevent Create Agent\. /,
      })
      .count(),
    1,
  );
  await block.getByRole("button", { name: "Open Repositories", exact: true }).click();
  assert.equal(
    await page.locator("#create-tab-repositories").getAttribute("aria-selected"),
    "true",
  );
  await page.getByRole("button", { name: "Retry repository choices", exact: true }).waitFor();
  await page
    .locator("#create-agent-form")
    .evaluate((form: HTMLFormElement) => form.requestSubmit());
  await settlePageRequests(page);
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
    0,
  );
  assert.equal(configurationPostRequests(requests, namespace.id).length, 0);
  assert.equal(agentPostRequests(requests, namespace.id).length, 0);
  fixture.controller.selectDriver("iam", originalIAM.id);
  await page.getByRole("button", { name: "Retry repository choices", exact: true }).click();
  await page.getByText("Select repositories for this Agent.", { exact: false }).waitFor();
  await waitForEnabled(page.getByRole("button", { name: "Create Agent" }));
  assert.equal(await block.isVisible(), false);
});

for (const failure of [
  { name: "not found", status: 404, code: "NOT_FOUND" },
  // A rate limit in front of the API: the route itself sends no 429.
  { name: "proxy rate limited", status: 429, proxy: true },
  { name: "internal error", status: 500, code: "INTERNAL_ERROR" },
  { name: "dependency unavailable", status: 503, code: "DEPENDENCY_UNAVAILABLE" },
  { name: "missing error code", status: 503 },
  { name: "unknown error code", status: 503, code: "UNKNOWN_FAILURE" },
  { name: "optional code with wrong status", status: 500, code: "REPOSITORY_OPTIONS_UNAVAILABLE" },
  { name: "malformed envelope", status: 200, body: {} },
  { name: "malformed options", status: 200, body: { data: {} } },
  { name: "unexpected success status", status: 201, body: { data: [] } },
  {
    name: "malformed option fields",
    status: 200,
    body: { data: [{ repositoryRef: "application" }] },
  },
  { name: "transport failure" },
]) {
  test(`Agent creation blocks ${failure.name} discovery and retries before saving the Configuration`, async (t) => {
    const { fixture, namespace } = await createRepositoryLaunchFixture(t, () => [
      {
        repositoryRef: "other-team",
        repositoryId: "805",
        repository: "example/other-team",
        namespaces: [{ namespaceId: `ns_${randomUUID()}`, profiles: ["git-read"] }],
      },
    ]);
    const { page } = await newPage(t, fixture);
    const requests = apiRequests(page, fixture.origin);
    const path = `**/namespaces/${namespace.id}/agents/repository-options`;
    // These responses exercise the browser's HTTP boundary, not server authorization decisions.
    const failDiscovery = (route: Route) =>
      failure.status === undefined
        ? route.abort("failed")
        : failure.proxy
          ? route.fulfill(proxyErrorResponse(failure.status))
          : route.fulfill({
              status: failure.status,
              contentType: "application/json",
              body: JSON.stringify(
                failure.body ?? {
                  error: { code: failure.code, message: "untrusted-server-detail" },
                },
              ),
            });
    await page.route(path, failDiscovery);
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    await useDefaultPreset(page);
    await enterManualModel(page, "repository-fixture-model-key", "gpt-5.1");
    await page.getByLabel("Agent name").fill("Discovery retry Agent");
    await page.locator('.repository-options[aria-busy="false"]').waitFor({ state: "attached" });
    assert.equal(await page.getByRole("button", { name: "Create Agent" }).isDisabled(), true);
    await page
      .locator("#create-agent-form")
      .evaluate((form: HTMLFormElement) => form.requestSubmit());
    await settlePageRequests(page);
    assert.equal(
      pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
      1,
    );
    assert.equal(configurationPostRequests(requests, namespace.id).length, 0);
    assert.equal(agentPostRequests(requests, namespace.id).length, 0);
    assert.doesNotMatch(await page.locator("body").innerText(), /untrusted-server-detail/);

    await page.unroute(path, failDiscovery);
    await page.getByRole("button", { name: "Retry repository choices", exact: true }).click();
    await page.getByText(/No approved repositories are available/).waitFor();
    await waitForEnabled(page.getByRole("button", { name: "Create Agent" }));
    await submitCreateAgent(page, fixture, namespace.id, { status: 201 });
    assert.equal(
      pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
      1,
    );
    assert.equal(configurationPostRequests(requests, namespace.id).length, 1);
    assert.equal(agentPostRequests(requests, namespace.id).length, 1);
  });
}

test("Agent repository selection enforces the 16-item limit without narrow viewport overflow", async (t) => {
  const { fixture, namespace } = await createRepositoryLaunchFixture(t, (namespaceId: string) =>
    Array.from({ length: 17 }, (_, index) => ({
      repositoryRef: `repository-${index + 1}`,
      repositoryId: String(900 + index),
      repository: `example/repository-${index + 1}`,
      namespaces: [{ namespaceId, profiles: ["git-read"] }],
    })),
  );
  const { page } = await newPage(t, fixture);
  await page.setViewportSize({ width: 360, height: 800 });
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await openCreateTab(page, "repositories");
  await page.getByText("Select repositories for this Agent.", { exact: false }).waitFor();

  await page.locator("#repository-default-git-read").check();
  for (let index = 1; index <= 16; index += 1) {
    await page.getByLabel("Find a repository").fill(`example/repository-${index}`);
    await repositoryCheckbox(page, `example/repository-${index}`).check();
  }
  await page.getByLabel("Find a repository").fill("example/repository-17");
  assert.equal(await page.locator(".repository-card").count(), 5);
  await page.getByRole("button", { name: "Show all 16 selected" }).click();
  assert.equal(await page.locator(".repository-card").count(), 16);
  assert.equal(await repositoryCheckbox(page, "example/repository-17").isDisabled(), true);
  await page.getByLabel("Find a repository").fill("example/repository-1");
  const selected = repositoryCheckbox(page, "example/repository-1");
  assert.equal(await selected.isEnabled(), true);
  await selected.uncheck();
  assert.equal(await selected.isChecked(), false);
  await page.getByLabel("Find a repository").fill("example/repository-17");
  await repositoryCheckbox(page, "example/repository-17").check();
  // The page keeps a stable scrollbar gutter, so its content may be narrower than the viewport;
  // it must not overflow it.
  const width = await page.locator("html").evaluate((node) => ({
    clientWidth: node.clientWidth,
    scrollWidth: node.scrollWidth,
  }));
  assert.equal(width.clientWidth, 360);
  assert.ok(width.scrollWidth <= width.clientWidth, JSON.stringify(width));
});

test("Agent creation recovers from stale authoritative admission without replacing its Configuration", async (t) => {
  const { fixture, namespace } = await createRepositoryLaunchFixture(t, (namespaceId: string) => [
    {
      repositoryRef: "application",
      repositoryId: "803",
      repository: "example/application",
      namespaces: [{ namespaceId, profiles: ["git-read", "git-write"] }],
    },
  ]);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await openCreateTab(page, "repositories");
  await page.getByText("Select repositories for this Agent.", { exact: false }).waitFor();
  await repositoryCheckbox(page, "example/application").click();
  await page.locator("#repository-default-git-read").check();
  await openCreateTab(page, "basics");
  await page.getByLabel("Harness", { exact: true }).selectOption("openclaw");
  await enterManualModel(page, "repository-fixture-model-key", "gpt-5.1");
  await page.getByLabel("Agent name").fill("Recovered Repository Agent");

  // Agent create is denied once the form's preflight passes, so the save is refused after the
  // Configuration is saved.
  await page.route(
    `${fixture.origin}/namespaces/${namespace.id}/agents/validate`,
    async (route) => {
      const response = await route.fetch();
      restrict(fixture.policy, "create", "agent", { namespaceId: namespace.id });
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  const savedConfigurationResponse = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/configurations` &&
      response.request().method() === "POST",
  );
  await submitCreateAgent(page, fixture, namespace.id, { status: 403 });
  const savedConfiguration = await (await savedConfigurationResponse).json();
  await page.getByRole("heading", { name: "Recover from a rejected Agent save" }).waitFor();
  await page
    .getByText(
      /Repository-scoped Agent creation returned a known rejection.*Configuration .* remains saved/,
    )
    .waitFor();
  await openCreateTab(page, "repositories");
  assert.equal(
    await page.getByRole("button", { name: "Remove example/application" }).isDisabled(),
    true,
  );
  await waitForEnabled(page.getByRole("button", { name: "Start a new draft" }));

  await page.getByRole("button", { name: "Reload repository choices" }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: /could not be reloaded because Agent creation is denied/ })
    .waitFor();
  assert.equal(
    await page.getByRole("heading", { name: "Recover from a rejected Agent save" }).isVisible(),
    true,
  );
  assert.equal(await page.getByRole("button", { name: "Create Agent" }).isDisabled(), true);
  await waitForEnabled(page.getByRole("button", { name: "Start a new draft" }));
  assert.equal(agentPostRequests(requests, namespace.id).length, 1);

  fixture.policy.restrictions.pop();
  const repositoryOptionsPath = `**/namespaces/${namespace.id}/agents/repository-options`;
  const failRepositoryReload = (route: Route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "DEPENDENCY_UNAVAILABLE", message: "repository policy unavailable" },
        meta: { requestId: "req_00000000-0000-4000-8000-000000000503" },
      }),
    });
  await page.route(repositoryOptionsPath, failRepositoryReload);

  await page.getByRole("button", { name: "Reload repository choices" }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: /^Repository choices could not be reloaded\. Configuration / })
    .waitFor();
  // The repository picker's own line is a danger block, so an alert too (finding 2005).
  await page
    .getByRole("alert")
    .filter({ hasText: /^Repository choices could not be reloaded\. Service unavailable\./ })
    .waitFor();
  await page.unroute(repositoryOptionsPath, failRepositoryReload);
  assert.equal(
    await page.getByRole("heading", { name: "Recover from a rejected Agent save" }).isVisible(),
    true,
  );
  await page
    .getByText(`Configuration saved: ${savedConfiguration.data.id}.`, { exact: false })
    .waitFor();
  assert.equal(await page.locator(".repository-options input").count(), 0);
  assert.equal(await page.getByRole("button", { name: "Create Agent" }).isDisabled(), true);
  await waitForEnabled(page.getByRole("button", { name: "Start a new draft" }));
  assert.equal(agentPostRequests(requests, namespace.id).length, 1);

  // Even a post-authorization optional outage cannot satisfy a repository-scoped retry.
  const optionalRepositoryOutage = (route: Route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({
        error: {
          code: "REPOSITORY_OPTIONS_UNAVAILABLE",
          message: "Repository choices are unavailable.",
        },
      }),
    });
  await page.route(repositoryOptionsPath, optionalRepositoryOutage);
  await page.getByRole("button", { name: "Reload repository choices" }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: /^Repository choices could not be reloaded\. Configuration / })
    .waitFor();
  assert.equal(await page.getByRole("button", { name: "Create Agent" }).isDisabled(), true);
  await page
    .locator("#create-agent-form")
    .evaluate((form: HTMLFormElement) => form.requestSubmit());
  await settlePageRequests(page);
  assert.equal(agentPostRequests(requests, namespace.id).length, 1);
  await page.unroute(repositoryOptionsPath, optionalRepositoryOutage);

  const conflictRepositoryReload = (route: Route) =>
    route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "RESOURCE_CONFLICT", message: "Namespace lifecycle conflict" },
        meta: { requestId: "req_00000000-0000-4000-8000-000000000409" },
      }),
    });
  await page.route(repositoryOptionsPath, conflictRepositoryReload);
  await page.getByRole("button", { name: "Reload repository choices" }).click();
  await page
    .getByRole("alert")
    .filter({
      hasText:
        /^Repository choices could not be reloaded because this Namespace no longer accepts new Agents\. /,
    })
    .waitFor();
  await page
    .getByRole("alert")
    .getByText("This Namespace no longer accepts new Agents.", { exact: true })
    .waitFor();
  await page.unroute(repositoryOptionsPath, conflictRepositoryReload);
  assert.equal(await page.getByRole("button", { name: "Create Agent" }).isDisabled(), true);
  assert.equal(agentPostRequests(requests, namespace.id).length, 1);

  await page.getByRole("button", { name: "Reload repository choices" }).click();
  await page.getByText(/Repository choices reloaded/).waitFor();
  await waitForEnabled(repositoryCheckbox(page, "example/application"));
  assert.equal(await page.locator(".repository-card").count(), 0);
  // Refreshing policy permits editing; it must not turn this saved attempt into an ordinary Agent.
  assert.equal(await page.getByRole("button", { name: "Create Agent" }).isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: "Start a new draft" }).isVisible(), true);
  await page
    .locator("#create-agent-form")
    .evaluate((form: HTMLFormElement) => form.requestSubmit());
  await settlePageRequests(page);
  assert.equal(agentPostRequests(requests, namespace.id).length, 1);
  assert.equal(configurationPostRequests(requests, namespace.id).length, 1);
  await repositoryCheckbox(page, "example/application").click();
  assert.equal(await page.getByRole("button", { name: "Create Agent" }).isDisabled(), true);
  await page.locator("#repository-default-git-read").check();
  assert.equal(await page.getByRole("button", { name: "Create Agent" }).isEnabled(), true);
  await page.getByRole("button", { name: "Remove example/application" }).click();
  assert.equal(await page.getByRole("button", { name: "Create Agent" }).isDisabled(), true);
  await page
    .locator("#create-agent-form")
    .evaluate((form: HTMLFormElement) => form.requestSubmit());
  await settlePageRequests(page);
  assert.equal(agentPostRequests(requests, namespace.id).length, 1);
  await repositoryCheckbox(page, "example/application").click();
  await page.locator("#repository-default-git-read").check();
  const createdResponse = await submitCreateAgent(page, fixture, namespace.id);
  const created = await createdResponse.json();
  assert.deepEqual(repositoryAccessSelections(created.data.repositoryAccess), [
    { repositoryRef: "application", profile: "git-read" },
  ]);
  assert.equal(configurationPostRequests(requests, namespace.id).length, 1);
  assert.equal(agentPostRequests(requests, namespace.id).length, 2);
  assert.equal(created.data.configurationId, savedConfiguration.data.id);
});

test("Agent creation does not expose recovery actions after an unknown admission outcome", async (t) => {
  const { fixture, namespace } = await createRepositoryLaunchFixture(t, (namespaceId: string) => [
    {
      repositoryRef: "application",
      repositoryId: "804",
      repository: "example/application",
      namespaces: [{ namespaceId, profiles: ["git-read"] }],
    },
  ]);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await page.route(`**/namespaces/${namespace.id}/agents`, async (route) => {
    if (route.request().method() === "POST") {
      await route.abort("failed");
      return;
    }
    await route.continue();
  });
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await openCreateTab(page, "repositories");
  await page.getByText("Select repositories for this Agent.", { exact: false }).waitFor();
  await repositoryCheckbox(page, "example/application").click();
  await page.locator("#repository-default-git-read").check();
  await openCreateTab(page, "basics");
  await page.getByLabel("Harness", { exact: true }).selectOption("openclaw");
  await enterManualModel(page, "repository-fixture-model-key", "gpt-5.1");
  await page.getByLabel("Agent name").fill("Unknown Outcome Agent");

  await page.getByRole("button", { name: "Create Agent" }).click();
  await page.getByText(/Outcome unknown/).waitFor();
  assert.equal(
    await page
      .getByRole("heading", {
        name: "Recover from a rejected Agent save",
        includeHidden: true,
      })
      .isVisible(),
    false,
  );
  assert.equal(await page.getByRole("button", { name: "Create Agent" }).isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: "Start over" }).isDisabled(), true);
  assert.equal(
    await page.getByRole("button", { name: "Start a new draft", includeHidden: true }).isDisabled(),
    true,
  );
  await openCreateTab(page, "repositories");
  assert.equal(
    await page.getByRole("button", { name: "Remove example/application" }).isDisabled(),
    true,
  );
  assert.equal(agentPostRequests(requests, namespace.id).length, 1);
  await page
    .locator("#create-agent-form")
    .evaluate((form: HTMLFormElement) => form.requestSubmit());
  await settlePageRequests(page);
  assert.equal(agentPostRequests(requests, namespace.id).length, 1);
});

test("Agent repository recovery with empty current policy requires an explicit new draft", async (t) => {
  const { fixture, namespace, replacePolicy } = await createRepositoryLaunchFixture(
    t,
    (namespaceId: string) => [
      {
        repositoryRef: "application",
        repositoryId: "806",
        repository: "example/application",
        namespaces: [{ namespaceId, profiles: ["git-read"] }],
      },
    ],
    { reloadablePolicy: true },
  );
  const { page } = await newPage(t, fixture, {
    context: { viewport: { width: 1440, height: 900 } },
  });
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await openCreateTab(page, "repositories");
  await repositoryCheckbox(page, "example/application").click();
  await page.locator("#repository-default-git-read").check();
  await openCreateTab(page, "basics");
  await page.getByLabel("Harness", { exact: true }).selectOption("openclaw");
  await enterManualModel(page, "repository-fixture-model-key", "gpt-5.1");
  await page.getByLabel("Agent name").fill("Repository policy removed");
  // Agent create is denied once the form's preflight passes, so the save is refused after the
  // Configuration is saved.
  await page.route(
    `${fixture.origin}/namespaces/${namespace.id}/agents/validate`,
    async (route) => {
      const response = await route.fetch();
      restrict(fixture.policy, "create", "agent", { namespaceId: namespace.id });
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  const savedResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/namespaces/${namespace.id}/configurations`) &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Create Agent" }).click();
  const saved = (await (await savedResponse).json()).data;
  await page.getByRole("heading", { name: "Recover from a rejected Agent save" }).waitFor();
  fixture.policy.restrictions.pop();
  // The real registry policy now approves only another Namespace.
  replacePolicy([
    {
      repositoryRef: "application",
      repositoryId: "806",
      repository: "example/application",
      namespaces: [{ namespaceId: `ns_${randomUUID()}`, profiles: ["git-read"] }],
    },
  ]);
  const reload = page.getByRole("button", { name: "Reload repository choices" });
  const startDraft = page.getByRole("button", { name: "Start a new draft" });
  await reload.click();
  await page.getByText(/Repository choices reloaded/).waitFor();
  await openCreateTab(page, "repositories");
  const empty = page.getByText(/No approved repositories are available/);
  await empty.waitFor();
  assert.doesNotMatch(await empty.innerText(), /You can continue/);
  assert.equal(await page.locator(".repository-options input").count(), 0);
  assert.equal(await page.getByRole("button", { name: "Create Agent" }).isDisabled(), true);
  await page
    .locator("#create-agent-form")
    .evaluate((form: HTMLFormElement) => form.requestSubmit());
  await settlePageRequests(page);
  assert.equal(configurationPostRequests(requests, namespace.id).length, 1);
  assert.equal(agentPostRequests(requests, namespace.id).length, 1);

  // Check both recovery actions together before a locator click can scroll either into view.
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const bar = await page.locator("#create-agent-form ~ .form-actions").boundingBox();
  assert.ok(bar);
  for (const action of [reload, startDraft]) {
    assert.ok(await action.isEnabled(), `${action} must be enabled`);
    const box = await action.boundingBox();
    assert.ok(box);
    assert.ok(
      box.x >= bar.x && box.x + box.width <= bar.x + bar.width,
      `${action} must stay within the width of the sticky action bar`,
    );
    assert.ok(box.y >= 0 && box.y + box.height <= bar.y, `${action} must clear the bar`);
    const hit = await action.evaluate(
      (button, { x, y }) => button.contains(document.elementFromPoint(x, y)),
      { x: box.x + box.width / 2, y: box.y + box.height / 2 },
    );
    assert.ok(hit, `${action} must be the pointer target at its center`);
  }

  page.once("dialog", (dialog) => dialog.accept());
  await startDraft.click();
  await useDefaultPreset(page);
  await openCreateTab(page, "repositories");
  await empty.waitFor();
  assert.match(await empty.innerText(), /You can continue without repository grants/);
  await openCreateTab(page, "basics");
  const attempt = submittedBody<CreateAgentBody>(agentPostRequests(requests, namespace.id)[0]);
  assert.ok(attempt.harnessAuth?.method === "credential_source");
  await page
    .getByLabel("Model credential", { exact: true })
    .selectOption(attempt.harnessAuth.sourceId);
  const model = page.getByLabel("Model ID", { exact: true });
  if (!(await model.isVisible())) {
    await page.getByRole("button", { name: "Enter model ID manually", exact: true }).click();
  }
  await model.fill("gpt-5.1");
  await model.press("Tab");
  await page.getByLabel("Agent name").fill("Explicit ordinary draft");
  const created = await createAgentThroughForm(page, fixture, namespace.id);
  assert.equal(Object.hasOwn(created, "repositoryBindings"), false);
  assert.notEqual(created.configurationId, saved.id);
  assert.equal(
    (await fixture.request("GET", `/namespaces/${namespace.id}/configurations/${saved.id}`)).status,
    200,
  );
});

async function routeProvisionedRevision(
  page: Page,
  agent: AgentWire,
  revisionId: string,
  configuration: AgentRevisionWire["configuration"],
  configurationGeneration: number,
  deployment: Pick<AgentDeploymentStatusWire, "status" | "progress" | "error">,
) {
  const path = `**/namespaces/${agent.namespaceId}/agents/${agent.id}`;
  const metadata = {
    id: revisionId,
    namespaceId: agent.namespaceId,
    agentId: agent.id,
    revision: 1,
    development: true,
    backendId: agent.backendId,
    configurationId: agent.configurationId,
    configurationGeneration,
    createdAt: agent.createdAt,
    harness: {
      id: "codex",
      version: "test",
      mode: agent.executionMode,
      overrides: {},
      configuration: {},
    },
  };
  const meta = { requestId: `req_${randomUUID()}` };
  await page.route(`${path}/deployments/${revisionId}`, (route) => {
    const data = {
      deploymentId: revisionId,
      namespaceId: agent.namespaceId,
      agentId: agent.id,
      ...deployment,
      cleanup: null,
      warnings: [],
    } satisfies AgentDeploymentStatusWire;
    return route.fulfill({ json: { data, meta } });
  });
  await page.route(`${path}/revisions`, (route) => {
    const summary = {
      ...metadata,
      deploymentStatus: deployment.status,
      deploymentErrorCode: deployment.error?.code ?? null,
    } satisfies AgentRevisionSummaryWire;
    const json = { data: [summary], meta: { ...meta, nextCursor: null } };
    assert.ok(Check(AgentRevisionListResponse, json), "Expected a revision list response");
    return route.fulfill({ json });
  });
  await page.route(`${path}/revisions/${revisionId}`, (route) => {
    // The Source is saved through the real API before provisioning hands off to this version.
    assert.ok(agent.harnessAuth);
    const data = {
      ...metadata,
      configurationKind: "agent",
      configuration,
      gatewayManagedMode: agent.gatewayManagedMode,
      harnessAuth: agent.harnessAuth,
      compute: { id: "kubernetes-test", implementation: "kubernetes" },
    } satisfies AgentRevisionWire;
    const json = { data, meta };
    assert.ok(
      Check({ SafeJsonValue: JsonValue }, AgentRevisionReadResponse, json),
      "Expected a revision detail response",
    );
    return route.fulfill({ json });
  });
}

test("Dedicated Agent creation opens deployment details after provisioning with a saved model Source", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Provisioned create", { ready: true });
  const values = nativeValues("provision", { harnessId: "codex", providerModel: "gpt-5.1" });
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const agentId = "agt_00000000-0000-4000-8000-00000000feed";
  const revisionId = "rev_00000000-0000-4000-8000-00000000feed";
  let allowProvisioningSuccess = false;
  let provisioningReads = 0;
  let provisionBody: ProvisionAgentBody | undefined;
  await routeInstallationProvisioning(page, fixture);
  await page.route(`**/namespaces/${namespace.id}/agents/repository-options`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: [
          {
            repositoryRef: "application",
            displayName: "example/application",
            allowedProfiles: ["git-write"],
          },
        ],
        meta: { requestId: "req_repository_choices" },
      }),
    }),
  );

  const agent: AgentWire = {
    id: agentId,
    namespaceId: namespace.id,
    name: "Provisioned Agent",
    status: "active",
    desiredRuntimeState: "running",
    configurationId: "cfg_00000000-0000-4000-8000-00000000feed",
    executionMode: "dedicated",
    backendId: null,
    gatewayManagedMode: true,
    harnessAuth: null,
    servicePrincipalId: "identity_provisioned_agent",
    createdAt: new Date().toISOString(),
  };
  const workspacePreset = await fixture.request("POST", `/namespaces/${namespace.id}/presets`, {
    body: {
      name: "Provision workspace preset",
      template: {
        agent: {
          name: agent.name,
          executionMode: "dedicated",
          initialWorkspaceFiles: {
            "AGENTS.md": "# Provision preset\n",
            "USER.md": "Provision user",
          },
        },
      },
    },
  });
  assert.equal(workspacePreset.status, 201, JSON.stringify(workspacePreset.body));

  const json = (data: unknown, status = 200) => ({
    status,
    contentType: "application/json",
    body: JSON.stringify({
      data,
      meta: { requestId: "req_00000000-0000-4000-8000-000000000001" },
    }),
  });

  await page.route(`**/namespaces/${namespace.id}/credential-sources`, async (route, request) => {
    if (request.method() !== "POST") {
      await route.fallback();
      return;
    }
    // The model Source uses the real API; provisioning and deployment progression are simulated.
    const response = await route.fetch();
    const saved: CredentialSourceWire = (await response.json()).data;
    agent.harnessAuth = { method: "credential_source", sourceId: saved.id };
    agent.credentialSources = [{ sourceId: saved.id }];
    await route.fulfill({ response });
  });
  await page.route(`**/namespaces/${namespace.id}/agents/provision`, async (route, request) => {
    provisionBody = request.postDataJSON() as ProvisionAgentBody;
    await route.fulfill(
      json(
        {
          provisioning: {
            requestId: provisionBody.requestId,
            workId: "work_create",
            status: "queued",
            phase: "admitted",
            attemptCount: 1,
            updatedAt: agent.createdAt,
            url: `/namespaces/${namespace.id}/agents/provision/work_create`,
          },
        } satisfies AgentProvisioningResponse["data"],
        202,
      ),
    );
  });
  await page.route(`**/namespaces/${namespace.id}/agents/${agentId}`, async (route, request) => {
    if (request.method() === "GET") {
      await route.fulfill(json(agent));
      return;
    }
    await route.fallback();
  });
  await page.route(`**/namespaces/${namespace.id}/agents/provision/work_create`, async (route) => {
    provisioningReads += 1;
    assert.ok(provisionBody, "the provisioning request was submitted before polling");
    await route.fulfill(
      json({
        requestId: provisionBody.requestId,
        workId: "work_create",
        status: allowProvisioningSuccess ? "succeeded" : "running",
        phase: allowProvisioningSuccess ? "handoff" : "configuration",
        attemptCount: 1,
        updatedAt: agent.createdAt,
        url: `/namespaces/${namespace.id}/agents/provision/work_create`,
        ...(allowProvisioningSuccess
          ? { configurationId: agent.configurationId, agentId, revisionId }
          : {}),
      } satisfies AgentProvisioningStatusResponse["data"]),
    );
  });
  const deployment: Pick<AgentDeploymentStatusWire, "status" | "progress" | "error"> = {
    status: "queued",
    progress: { lastAttempt: null, nextAttemptAt: agent.createdAt },
    error: null,
  };
  await routeProvisionedRevision(page, agent, revisionId, values, 2, deployment);
  await page.route(
    `**/namespaces/${namespace.id}/agents/${agentId}/native-admin`,
    async (route) => {
      await route.fulfill(json({ status: "unsupported" }));
    },
  );
  await page.route(
    `**/namespaces/${namespace.id}/agents/${agentId}/workspace/files/*`,
    async (route) => {
      const { pathname } = new URL(route.request().url());
      const name = decodeURIComponent(pathname.slice(pathname.lastIndexOf("/") + 1));
      await route.fulfill(json({ name, content: `# ${name}\n` }));
    },
  );

  await trackSettledFetches(page);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Create Agent" }).waitFor();
  await page.getByLabel("Preset", { exact: true }).selectOption(workspacePreset.data.id);
  await page.getByRole("button", { name: "Use Preset" }).click();
  await page.getByLabel("Agent name", { exact: true }).waitFor();
  await openCreateTab(page, "repositories");
  await repositoryCheckbox(page, "example/application").click();
  await page.locator(".repository-profile-group .repository-customize summary").click();
  await page.locator("#repository-default-issues").uncheck();
  await enterModelCredential(page, "model-secret-value");
  await openAdvancedSettings(page);
  assert.equal(
    await page.getByLabel("AGENTS.md", { exact: true }).inputValue(),
    "# Provision preset\n",
  );
  assert.equal(await page.getByLabel("USER.md", { exact: true }).inputValue(), "Provision user");
  await openCreateTab(page, "workspace");
  await page.getByLabel("AGENTS.md", { exact: true }).fill("# Provision edited\n");
  await openCreateTab(page, "configuration");
  await page.getByLabel("Configuration JSON").fill(JSON.stringify(values, null, 2));
  await page.getByLabel("Development mode").check();
  const provisionResponse = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents/provision` &&
      response.request().method() === "POST",
  );
  await runProvisioningPolls(
    page,
    async () => {
      await page.getByRole("button", { name: "Create Agent" }).click();
      const accepted = await provisionResponse;
      assert.equal(accepted.status(), 202);
      const admission: AgentProvisioningResponse = await accepted.json();
      assert.equal(admission.data.provisioning.requestId, provisionBody?.requestId);
      assert.notEqual(admission.data.provisioning.requestId, admission.meta.requestId);
      await openCreateTab(page, "basics");
      assert.equal(await page.getByLabel("Harness", { exact: true }).isDisabled(), true);
      allowProvisioningSuccess = true;
    },
    `/namespaces/${namespace.id}/agents/provision/work_create`,
    1,
  );
  await page.waitForURL((url) => {
    return (
      url.pathname === `/console/agents/${agentId}` &&
      url.searchParams.get("namespace") === namespace.id &&
      url.searchParams.get("revision") === revisionId &&
      url.searchParams.get("tab") === "configuration"
    );
  });
  // Creation must hand off to the detail page while deployment is still queued.
  const deploymentPanel = await expectDeploymentOutcome(page, "Queued");
  assert.equal(await page.getByRole("heading", { name: "Create Agent", exact: true }).count(), 0);
  deployment.status = "failed";
  deployment.progress = null;
  deployment.error = {
    code: "DEPENDENCY_UNAVAILABLE",
    message: "Deployment reconciliation failed.",
  };
  await deploymentPanel.getByRole("button", { name: "Refresh deployment", exact: true }).click();
  await openFailureDetails(page);
  await expectDeploymentOutcome(page, "Failed", { folded: false });
  await deploymentPanel
    .getByText("DEPENDENCY_UNAVAILABLE: Deployment reconciliation failed.", { exact: true })
    .waitFor();

  assert.ok(provisionBody);
  assert.match(provisionBody.requestId, /^req_[0-9a-f-]{36}$/);
  assert.equal(provisionBody.name, agent.name);
  assert.deepEqual(provisionBody.repositoryAccess, {
    defaultProfile: "git-write",
    repositories: [{ repositoryRef: "application" }],
  });
  assert.equal(provisionBody.executionMode, "dedicated");
  assert.deepEqual(provisionBody.initialWorkspaceFiles, {
    ...WORKSPACE_DEFAULTS,
    "AGENTS.md": "# Provision edited\n",
    "USER.md": "Provision user",
  });
  assert.equal(provisionBody.workspaceDefaultsId, WORKSPACE_DEFAULTS_ID);
  assert.deepEqual(provisionBody.harnessAuth, agent.harnessAuth);
  assert.deepEqual(provisionBody.configuration, { kind: "agent", values });
  assert.equal(Object.hasOwn(provisionBody, "secrets"), false);
  assert.deepEqual(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).map(
      ({ body }) => body,
    ),
    [{ name: "Provisioned Agent model credential", type: "static", secret: "model-secret-value" }],
  );
  assert.equal(agentProvisionPostRequests(requests, namespace.id).length, 1);
  assert.equal(configurationPostRequests(requests, namespace.id).length, 0);
  assert.equal(agentPostRequests(requests, namespace.id).length, 0);
  assert.ok(provisioningReads >= 1);
});

test("Dedicated Agent creation keeps provisioning when optional repository discovery is unavailable", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Model-only provision", { ready: true });
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await routeInstallationProvisioning(page, fixture);
  // The real discovery endpoint reports the fixture's missing optional Repo Driver.
  // Admission can still reject creation; the browser must not silently save a draft.
  await page.route(`**/namespaces/${namespace.id}/agents/provision`, (route) =>
    route.fulfill({
      status: 403,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "FORBIDDEN", message: "Agent creation permission changed." },
      }),
    }),
  );
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await openCreateTab(page, "repositories");
  await page.getByText(REPOSITORY_ACCESS_NOT_CONFIGURED, { exact: false }).waitFor();
  await openCreateTab(page, "basics");
  await page.getByLabel("Agent name", { exact: true }).fill("Model-only Agent");
  await enterManualModel(page, "model-only-test-key", "gpt-5.1");
  await page.getByLabel("Development mode").check();
  const admission = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/namespaces/${namespace.id}/agents/provision`) &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Create Agent" }).click();
  assert.equal((await admission).status(), 403);
  // This viewer read the Installation, which only an Installation administrator can, so the
  // denial does not send them to one.
  await page.getByText(ADMINISTRATOR_ACCESS_DENIED, { exact: true }).waitFor();
  const submitted = agentProvisionPostRequests(requests, namespace.id);
  assert.equal(submitted.length, 1);
  const body = submittedBody<ProvisionAgentBody>(submitted[0]);
  assert.equal(body.executionMode, "dedicated");
  assert.equal(Object.hasOwn(body, "repositoryBindings"), false);
  assert.equal(configurationPostRequests(requests, namespace.id).length, 0);
  assert.equal(agentPostRequests(requests, namespace.id).length, 0);

  // A named denial (finding 2534) asks an Installation administrator, which this caller is, so
  // the form keeps the plain text (finding 2113).
  const requestId = `req_${randomUUID()}`;
  await page.unroute(`**/namespaces/${namespace.id}/agents/provision`);
  await page.route(`**/namespaces/${namespace.id}/agents/provision`, (route) =>
    route.fulfill(
      apiErrorResponse(403, "FORBIDDEN", createDenied("Agent", namespace.id), { requestId }),
    ),
  );
  await page.getByRole("button", { name: "Create Agent" }).click();
  await page
    .getByText(`${ADMINISTRATOR_ACCESS_DENIED} Request ID: ${requestId}`, { exact: true })
    .waitFor();
  assert.equal(agentProvisionPostRequests(requests, namespace.id).length, 2);
});

test("Dedicated Agent creation uses regular create when provisioning is unsupported", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Unsupported provision", { ready: true });
  const values = nativeValues("unsupported-provision", {
    harnessId: "codex",
    providerModel: "gpt-5.1",
  });
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await routeInstallationWithoutProvisioning(page, fixture);

  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Create Agent" }).waitFor();
  await useDefaultPreset(page);
  await page
    .getByText(
      "This Agent will be saved as a draft with its Credential Source. Deploy it from the Agent page after creation.",
    )
    .waitFor();
  await assert.rejects(
    page
      .getByRole("heading", { name: "Credentials", exact: true })
      .waitFor({ state: "visible", timeout: 300 }),
    /Timeout/,
  );

  await page.getByLabel("Agent name").fill("Unsupported Dedicated Agent");
  await enterModelCredential(page, "unsupported-model-key");
  await openAdvancedSettings(page);
  await page.getByLabel("Configuration JSON").fill(JSON.stringify(values, null, 2));
  const createdAgent: AgentWire = await createAgentThroughForm(page, fixture, namespace.id);
  // Navigation follows the model Source admission; the Agent POST alone does not finish creation.
  await page.waitForURL((url) => url.pathname.startsWith("/console/agents/agt_"));

  assert.equal(agentProvisionPostRequests(requests, namespace.id).length, 0);
  const configurationWrites = configurationPostRequests(requests, namespace.id);
  assert.equal(configurationWrites.length, 1);
  const configuration = submittedBody<CreateConfigurationBody>(configurationWrites[0]);
  assert.deepEqual(configuration.values, values);
  assert.equal(configuration.secretBindings, undefined);
  assert.equal(accessBindingPostRequests(requests, namespace.id).length, 0);
  const [, preflight] = pathRequests(
    requests,
    "POST",
    `/namespaces/${namespace.id}/agents/validate`,
  );
  assert.deepEqual(
    (preflight?.body as { configuration?: { values?: unknown } })?.configuration?.values,
    values,
  );
  assert.deepEqual(
    agentPostRequests(requests, namespace.id).map((request) => request.body),
    [
      {
        name: "Unsupported Dedicated Agent",
        executionMode: "dedicated",
        initialWorkspaceFiles: WORKSPACE_DEFAULTS,
        workspaceDefaultsId: WORKSPACE_DEFAULTS_ID,
        repositoryAccess: { defaultProfile: "git-full", repositories: [] },
        harnessAuth: createdAgent.harnessAuth,
        credentialSources: createdAgent.credentialSources,
        configurationId: createdAgent.configurationId,
      },
    ],
  );
});

test("Slack Source-backed access settings reject invalid DM senders and persist policy changes", async (t) => {
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
    t,
    "Slack access policies",
  );
  const app = (await enroll("Slack access app", "xapp")).source;
  const bot = (await enroll("Slack access bot")).source;
  const values = nativeValues("slack-access", {
    harnessId: "codex",
    channels: {
      slack: {
        enabled: true,
        mode: "socket",
        appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
        botToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" },
        channels: { CUNSUPPORTED123: { requireMention: true, users: ["*"] } },
        dmPolicy: "disabled",
        groupPolicy: "allowlist",
        replyToModeByChatType: { channel: "all" },
      },
    },
  });
  const createdAgent = await fixture.createAgent(namespace.id, "Slack access Agent", values, {
    executionMode: "dedicated",
    secretBindings: {
      SLACK_APP_TOKEN: { source: app.ref, delivery: { type: "env" } },
      SLACK_BOT_TOKEN: { source: bot.ref, delivery: { type: "env" } },
    },
  });
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  // This case tests exact-ID access persistence, not external directory discovery. Refuse
  // incidental directory lookups without exporting or sending the enrolled bot credential.
  await page.route(`**/namespaces/${namespace.id}/channel-directory/lookup`, (route) =>
    route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Directory unavailable.")),
  );
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, createdAgent.id, "draft", "channels"),
  );
  await page.getByRole("button", { name: "Edit Slack", exact: true }).click();
  let savedDialog = page.getByRole("dialog", { name: "Edit Slack" });
  const everyone = savedDialog.getByLabel("Who can use the agent in these channels?");
  assert.equal(await everyone.inputValue(), "everyone");
  assert.equal(
    await savedDialog
      .getByRole("combobox", { name: "Allowed people in these channels", exact: true })
      .isVisible(),
    false,
  );
  await everyone.selectOption("selected");
  await setDirectorySelection(
    savedDialog.getByRole("combobox", { name: "Allowed people in these channels", exact: true }),
    "USENDER123",
  );
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      response.url().endsWith(`/configurations/${createdAgent.configurationId}`),
  );
  await savedDialog.getByRole("button", { name: "Save configuration", exact: true }).click();
  assert.equal((await saved).status(), 200);
  await page.reload();
  await page.getByRole("button", { name: "Edit Slack", exact: true }).click();
  savedDialog = page.getByRole("dialog", { name: "Edit Slack" });
  assert.equal(
    await directorySelectionValue(
      savedDialog.getByRole("combobox", { name: "Allowed people in these channels", exact: true }),
    ),
    "USENDER123",
  );
  assert.equal(
    await savedDialog.getByLabel("Who can use the agent in these channels?").inputValue(),
    "selected",
  );
  const savedConfiguration = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${createdAgent.configurationId}`,
  );
  assert.deepEqual(savedConfiguration.data.values.channels.slack.channels, {
    CUNSUPPORTED123: { requireMention: true, users: ["USENDER123"] },
  });
  assert.equal(savedConfiguration.data.values.channels.slack.replyToMode, undefined);
  assert.deepEqual(savedConfiguration.data.values.channels.slack.replyToModeByChatType, {
    channel: "all",
  });
  assert.equal(savedConfiguration.data.values.channels.slack.groupPolicy, "allowlist");
  assert.equal(savedConfiguration.data.values.channels.slack.dmPolicy, "disabled");
  assert.equal(Object.hasOwn(savedConfiguration.data.values.channels.slack, "allowFrom"), false);

  // Exercise DM policy changes through the normal Agent editor and real Configuration API.
  // An empty or wildcard allowlist must not produce a write or broaden channel access.
  await savedDialog.getByLabel("Direct-message policy").selectOption("allowlist");
  for (const invalid of ["", "*"]) {
    await setDirectorySelection(
      savedDialog.getByRole("combobox", { name: "Allowed people in direct messages", exact: true }),
      invalid,
    );
    requests.length = 0;
    await savedDialog.getByRole("button", { name: "Save configuration", exact: true }).click();
    await savedDialog
      .getByText("Enter specific allowed DM user IDs, or choose a different direct-message policy.")
      .waitFor();
    assert.equal(nonAuthWriteRequests(requests).length, 0);
  }
  for (const [policy, senders] of [
    ["allowlist", ["UDIRECT123"]],
    ["open", ["*"]],
    ["disabled", ["*"]],
    ["pairing", ["UPREAPPROVED123"]],
  ] as const) {
    await savedDialog.getByLabel("Direct-message policy").selectOption(policy);
    if (policy === "allowlist" || policy === "pairing") {
      if (policy === "pairing") {
        assert.equal(
          await directorySelectionValue(
            savedDialog.getByRole("combobox", {
              name: "Allowed people in direct messages",
              exact: true,
            }),
          ),
          "",
        );
      }
      await setDirectorySelection(
        savedDialog.getByRole("combobox", {
          name: "Allowed people in direct messages",
          exact: true,
        }),
        senders.join(", "),
      );
    }
    const policySaved = page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" &&
        response.url().endsWith(`/configurations/${createdAgent.configurationId}`),
    );
    await savedDialog.getByRole("button", { name: "Save configuration", exact: true }).click();
    assert.equal((await policySaved).status(), 200);
    await page.reload();
    await page.getByRole("button", { name: "Edit Slack", exact: true }).click();
    savedDialog = page.getByRole("dialog", { name: "Edit Slack" });
    assert.equal(await savedDialog.getByLabel("Direct-message policy").inputValue(), policy);
    const persisted = await fixture.request(
      "GET",
      `/namespaces/${namespace.id}/configurations/${createdAgent.configurationId}`,
    );
    assert.deepEqual(persisted.data.values.channels.slack, {
      ...savedConfiguration.data.values.channels.slack,
      dmPolicy: policy,
      allowFrom: senders,
    });
  }
});

test("Dedicated Agent creation reuses its saved model Source reference after provisioning failure", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Provision retry", { ready: true });
  const values = nativeValues("provision-retry", {
    harnessId: "codex",
    providerModel: "gpt-5.1",
  });
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await routeInstallationProvisioning(page, fixture);
  await page.route(`**/namespaces/${namespace.id}/agents/repository-options`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: [], meta: { requestId: "req_repository_choices" } }),
    }),
  );
  const agentId = "agt_00000000-0000-4000-8000-00000000babe";
  const revisionId = "rev_00000000-0000-4000-8000-00000000babe";
  const createdAt = new Date().toISOString();
  const bodies: ProvisionAgentBody[] = [];
  const agent: AgentWire = {
    id: agentId,
    namespaceId: namespace.id,
    name: "Retried Agent",
    status: "active",
    desiredRuntimeState: "running",
    configurationId: "cfg_00000000-0000-4000-8000-00000000babe",
    executionMode: "dedicated",
    backendId: null,
    gatewayManagedMode: true,
    harnessAuth: null,
    servicePrincipalId: "identity_retried_agent",
    createdAt,
    activeRevisionId: revisionId,
  };
  const json = (data: unknown, status = 200) => ({
    status,
    contentType: "application/json",
    body: JSON.stringify({
      data,
      meta: { requestId: "req_00000000-0000-4000-8000-000000000001" },
    }),
  });

  await page.route(`**/namespaces/${namespace.id}/credential-sources`, async (route, request) => {
    if (request.method() !== "POST") {
      await route.fallback();
      return;
    }
    // Keep model Source persistence real while simulating an uncertain provisioning response.
    const response = await route.fetch();
    const saved: CredentialSourceWire = (await response.json()).data;
    agent.harnessAuth = { method: "credential_source", sourceId: saved.id };
    agent.credentialSources = [{ sourceId: saved.id }];
    await route.fulfill({ response });
  });
  await page.route(`**/namespaces/${namespace.id}/agents/provision`, async (route, request) => {
    const body: ProvisionAgentBody = request.postDataJSON();
    bodies.push(body);
    if (bodies.length === 1) {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "DEPENDENCY_UNAVAILABLE",
            // The catch-all outage text names no reason, so the outcome stays unknown.
            message: DEPENDENCY_UNAVAILABLE,
          },
          meta: { requestId: "req_00000000-0000-4000-8000-000000000503" },
        }),
      });
      return;
    }
    await route.fulfill(
      json(
        {
          provisioning: {
            requestId: body.requestId,
            workId: "work_retry",
            status: "succeeded",
            phase: "handoff",
            attemptCount: 1,
            updatedAt: createdAt,
            configurationId: agent.configurationId,
            agentId,
            revisionId,
            url: `/namespaces/${namespace.id}/agents/provision/work_retry`,
          },
        } satisfies AgentProvisioningResponse["data"],
        202,
      ),
    );
  });
  await page.route(`**/namespaces/${namespace.id}/agents/${agentId}`, async (route, request) => {
    if (request.method() === "GET") {
      await route.fulfill(json(agent));
      return;
    }
    await route.fallback();
  });
  await routeProvisionedRevision(page, agent, revisionId, values, 1, {
    status: "succeeded",
    progress: null,
    error: null,
  });
  await page.route(
    `**/namespaces/${namespace.id}/agents/${agentId}/native-admin`,
    async (route) => {
      await route.fulfill(json({ status: "unsupported" }));
    },
  );
  await page.route(
    `**/namespaces/${namespace.id}/agents/${agentId}/workspace/files/*`,
    async (route) => {
      const { pathname } = new URL(route.request().url());
      const name = decodeURIComponent(pathname.slice(pathname.lastIndexOf("/") + 1));
      await route.fulfill(json({ name, content: `# ${name}\n` }));
    },
  );

  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Create Agent" }).waitFor();
  await useDefaultPreset(page);
  await page.getByLabel("Agent name").fill(agent.name);
  await page.getByLabel("Authentication method").selectOption("codex_pat");
  await enterModelCredential(page, "model-secret-value");
  await openAdvancedSettings(page);
  await page.getByLabel("Configuration JSON").fill(JSON.stringify(values, null, 2));
  const firstProvisionResponse = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents/provision` &&
      response.request().method() === "POST",
  );
  await page.getByLabel("Development mode").check();
  await page.getByRole("button", { name: "Create Agent" }).click();
  assert.equal((await firstProvisionResponse).status(), 503);
  await page
    .getByText("Outcome unknown. Retry resubmits the same request ID and saved references")
    .waitFor();
  await openCreateTab(page, "basics");
  assert.equal(await page.getByLabel("Agent name").isDisabled(), true);
  await openCreateTab(page, "configuration");
  assert.equal(await page.getByLabel("Configuration JSON").isDisabled(), true);
  assert.equal(await page.getByLabel("Harness", { exact: true }).inputValue(), "codex");
  await openCreateTab(page, "basics");
  assert.equal(await page.getByLabel("Harness", { exact: true }).isDisabled(), true);
  const retryResponse = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents/provision` &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Retry provisioning request" }).click();
  const accepted = await retryResponse;
  assert.equal(accepted.status(), 202);
  const admission: AgentProvisioningResponse = await accepted.json();
  assert.equal(admission.data.provisioning.requestId, bodies[0]?.requestId);
  assert.notEqual(admission.data.provisioning.requestId, admission.meta.requestId);

  await page.waitForURL((url) => {
    return (
      url.pathname === `/console/agents/${agentId}` &&
      url.searchParams.get("namespace") === namespace.id &&
      url.searchParams.get("revision") === revisionId &&
      url.searchParams.get("tab") === "configuration"
    );
  });
  assert.equal(bodies.length, 2);
  const [first, retry] = bodies;
  assert.ok(first && retry);
  assert.equal(retry.requestId, first.requestId);
  assert.deepEqual(retry, first);
  assert.equal(first.name, agent.name);
  assert.deepEqual(first.harnessAuth, agent.harnessAuth);
  assert.equal(Object.hasOwn(first, "secrets"), false);
  assert.deepEqual(first.configuration, { kind: "agent", values });
  assert.deepEqual(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).map(
      ({ body }) => body,
    ),
    [
      {
        name: "Retried Agent model credential",
        type: "static",
        secret: "model-secret-value",
        config: { provider_preset: "codex-pat" },
      },
    ],
  );
});

test("Agent creation explains a denied capability check instead of offering a retry", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Capability denial", { ready: true });
  const { page } = await newPage(t, fixture);
  // Without a permission answer that grants Agent create, a denied Installation read keeps the
  // refusal; a member with permission to create Agents in the Namespace can continue.
  let permissions: { agents: { create: boolean } } | null = null;
  await page.route(`**/namespaces/${namespace.id}/permissions`, (route) =>
    permissions
      ? route.fulfill({ json: { data: permissions } })
      : route.fulfill({ status: 503, contentType: "application/json", body: "{}" }),
  );
  let status = 403;
  await page.route(`${fixture.origin}/installation`, async (route) => {
    await route.fulfill({
      status,
      contentType: "application/json",
      body: JSON.stringify({
        error: {
          code: status === 403 ? "FORBIDDEN" : "DEPENDENCY_UNAVAILABLE",
          message: status === 403 ? GENERIC_DENIAL : DEPENDENCY_UNAVAILABLE,
        },
        meta: { requestId: "req_00000000-0000-4000-8000-000000000002" },
      }),
    });
  });

  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.locator("#create-agent-form").waitFor();
  // A failed permission read is not a denial: the form says so above the form, not in the hint
  // under its fields, and offers that check again (findings 2092, 2110).
  await expectCreateAccess(page, {
    tone: "warning",
    body: AGENT_CREATE_PERMISSIONS_UNREAD,
    retry: true,
  });
  const retry = page.getByRole("button", { name: "Retry capability check" });
  const create = page.getByRole("button", { name: "Create Agent", exact: true });
  assert.equal(await create.isDisabled(), true);
  // Create Agent names the check it waits on.
  assert.equal(await create.getAttribute("aria-describedby"), "create-agent-access");
  // Without capabilities the harness hint states the requirement, not an outcome.
  const harnessHint = page.locator("#agent-harness-hint");
  assert.equal(await harnessHint.textContent(), "Codex requires OpenAI and Dedicated execution.");
  // A known denial replaces the form with the refusal a fresh load shows (finding 2908).
  permissions = { agents: { create: false } };
  await page.getByRole("button", { name: "Retry permission check" }).click();
  // This permission fixture omits Installation administration, so the guidance is neutral.
  await expectCreateRefused(page, AGENT_CREATE_ACCESS_CHECK);

  // A transient failure still offers the retry.
  status = 503;
  permissions = null;
  await page.goto(`${fixture.origin}/console/agents/new?namespace=${namespace.id}`);
  await page.locator("#create-agent-form").waitFor();
  await page.getByText(/^Installation capabilities unavailable\. /).waitFor();
  await retry.waitFor();
  assert.equal(await harnessHint.textContent(), "Codex requires OpenAI and Dedicated execution.");
});

// Finding 2945. Codex uses Dedicated execution, so the Execution mode select is unavailable with
// the Codex harness. It was natively disabled, so Tab skipped it and the hint that says why. It
// stays in the Tab order now, described by that hint, and changes nothing; OpenClaw enables it.
test("Execution mode locked by the Codex harness stays reachable with its hint", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Codex mode lock", { ready: true });
  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Create Agent" }).waitFor();
  await page.locator("#create-agent-form").waitFor();
  await page.getByText("Checking installation capabilities…").waitFor({ state: "detached" });
  const harness = page.getByLabel("Harness", { exact: true });
  await harness.selectOption("codex");
  await page.locator(".launch-runtime > summary").click();
  const mode = page.getByLabel("Execution mode");
  assert.equal(await mode.inputValue(), "dedicated");
  assert.equal(await mode.isDisabled(), true);
  const hint = (await page.locator("#execution-mode-hint").textContent())?.trim() ?? "";
  assert.match(hint, /^Codex uses Dedicated execution\./);
  await expectReachableReason(page, mode, hint);
  assert.equal(await mode.inputValue(), "dedicated");

  // OpenClaw lets the reader choose the mode again.
  await harness.selectOption("openclaw");
  await waitForEnabled(mode);
  assert.equal(await mode.getAttribute("aria-disabled"), null);
});

// Dedicated Pi needs direct model delivery to its own Harness Pod and no Sandbox Driver. This
// fixture has neither a Sandbox nor a Credential Proxy, so the real Installation capabilities
// offer Pi; the saved draft must select Pi with Dedicated execution and the API key Source.
test("Agent creation offers Dedicated Pi where it can run and saves a Pi draft", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Pi authoring", { ready: true });
  const key = "pi-api-key-not-auto-detected";
  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await page.getByText("Checking installation capabilities…").waitFor({ state: "detached" });
  const harness = page.getByLabel("Harness", { exact: true });
  const piOption = harness.locator('option[value="pi"]');
  assert.equal(await piOption.textContent(), "Pi (Experimental)");
  assert.equal(await piOption.evaluate((option: HTMLOptionElement) => option.hidden), false);

  // Anthropic cannot run Pi, so the option disappears with that provider.
  await page.getByLabel("Provider", { exact: true }).selectOption("anthropic");
  await waitForOptionHidden(piOption, true);
  await page.getByLabel("Provider", { exact: true }).selectOption("openai");
  await waitForOptionHidden(piOption, false);

  await page.getByLabel("Agent name").fill("Pi Agent");
  await harness.selectOption("pi");
  assert.equal(
    (await page.locator("#agent-harness-hint").textContent())?.trim(),
    "This Agent will run Pi with Dedicated execution. Pi uses its own tools, not OpenClaw tools.",
  );
  await page.locator(".launch-runtime > summary").click();
  const mode = page.getByLabel("Execution mode");
  assert.equal(await mode.inputValue(), "dedicated");
  assert.equal(await mode.isDisabled(), true);
  assert.equal(
    (await page.locator("#execution-mode-hint").textContent())?.trim(),
    "Pi uses Dedicated execution.",
  );

  const sourceResponse = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/credential-sources` &&
      response.request().method() === "POST",
  );
  await enterManualModel(page, key, "gpt-5.1");
  const configurationResponse = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/configurations` &&
      response.request().method() === "POST",
  );
  const created = await (
    await submitCreateAgent(page, fixture, namespace.id, { status: 201 })
  ).json();
  const source = (await (await sourceResponse).json()).data;
  const configuration = (await (await configurationResponse).json()).data;
  assert.deepEqual(configuration.values.agents.defaults.models, {
    "openai/gpt-5.1": { agentRuntime: { id: "pi" } },
  });
  assert.equal(configuration.values.plugins?.entries?.acpx, undefined);
  assert.equal(created.data.executionMode, "dedicated");
  assert.deepEqual(created.data.harnessAuth, { method: "credential_source", sourceId: source.id });
  assert.equal(JSON.stringify([source, configuration, created]).includes(key), false);
});

async function waitForOptionHidden(option: ReturnType<Page["locator"]>, hidden: boolean) {
  await option.evaluate(
    (element: HTMLOptionElement, expected: boolean) =>
      new Promise<void>((resolve) => {
        const check = () => (element.hidden === expected ? resolve() : setTimeout(check, 50));
        check();
      }),
    hidden,
  );
}

test("Agent creation withholds Dedicated OpenClaw unless the Installation reports native worker support", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Pinned runtime", { ready: true });
  // The pinned runtime supports native workers, but no Sandbox Driver can provision them, so
  // the Installation cannot admit dedicated OpenClaw and does not report it (finding 1608).
  const installation = await fixture.request("GET", "/installation");
  assert.equal(installation.data.capabilities?.nativeWorkers, undefined);
  const { page } = await newPage(t, fixture);
  // An older server without the capability still disables Dedicated in the client.
  await routeInstallationWithoutProvisioning(page, fixture);

  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Create Agent" }).waitFor();
  await page.locator("#create-agent-form").waitFor();
  await page.getByText("Checking installation capabilities…").waitFor({ state: "detached" });
  const mode = page.getByLabel("Execution mode");
  await page.getByLabel("Harness", { exact: true }).selectOption("openclaw");
  assert.equal(await mode.inputValue(), "embedded");
  assert.equal(await mode.locator('option[value="dedicated"]').isDisabled(), true);
  // The disabled option explains itself instead of claiming Dedicated is supported.
  const harnessHint = await page.locator("#agent-harness-hint").textContent();
  assert.ok(harnessHint);
  assert.equal(
    harnessHint,
    "This Agent will run OpenClaw with Embedded execution. Choose Codex for Dedicated execution.",
  );
  assert.doesNotMatch(harnessHint, /supports Dedicated/);
  const modeHint = page.locator("#execution-mode-hint");
  const embeddedHint = await modeHint.textContent();
  assert.ok(embeddedHint);
  assert.match(embeddedHint, /Dedicated OpenClaw is unavailable/);
  assert.doesNotMatch(embeddedHint, /supports Dedicated/);
  // The blocking alert is reserved for a Dedicated selection; Embedded remains creatable.
  assert.equal(
    await page
      .getByText(/Dedicated OpenClaw is unavailable: this installation has no Sandbox/)
      .isHidden(),
    true,
  );
  // Status names the Source-backed draft path; Runtime details still identify Embedded execution.
  await page
    .getByText(
      "This Agent will be saved as a draft with its Credential Source. Deploy it from the Agent page after creation.",
    )
    .waitFor();
  assert.equal(
    await page.locator(".launch-runtime > summary").textContent(),
    "Runtime details · Embedded",
  );
  // Channels are simply unavailable for Embedded Agents, not an error: the Slack and Microsoft
  // Teams cards each say so as a hint.
  const embeddedChannelNotes = page.getByText(CHANNELS_NEED_DEDICATED);
  await openCreateTab(page, "channels");
  await embeddedChannelNotes.first().waitFor();
  assert.deepEqual(
    await embeddedChannelNotes.evaluateAll((nodes) => nodes.map((node) => node.className)),
    ["hint", "hint"],
  );
  // Codex keeps Dedicated execution; only native OpenClaw depends on the runtime.
  await openCreateTab(page, "basics");
  await page.getByLabel("Harness", { exact: true }).selectOption("codex");
  // The select itself is unavailable with Codex (aria-disabled, finding 2945), so the option's own
  // state is read: Dedicated is not refused.
  assert.equal(
    await mode
      .locator('option[value="dedicated"]')
      .evaluate((node: HTMLOptionElement) => node.disabled),
    false,
  );
  const dedicatedHint = await modeHint.textContent();
  assert.ok(dedicatedHint);
  assert.match(
    dedicatedHint,
    /OpenClaw uses Dedicated execution with a Sandbox Driver that provisions it, and Embedded execution without a Sandbox Driver/,
  );
  assert.match(dedicatedHint, /Slack requires Dedicated execution/);
  assert.equal(
    await page.locator(".launch-runtime > summary").textContent(),
    "Runtime details · Dedicated",
  );

  // Bootstrap, the only Installation write, cannot declare the capability either.
  const other = await createConsoleAppFixture(t, { sandboxDriver: nativeSandboxDriver() });
  const declared = await other.request("POST", "/installation/bootstrap", {
    body: {
      name: "Declared runtime",
      capabilities: { nativeWorkers: { support: "custom-image" } },
    },
  });
  assert.equal(declared.status, 400, JSON.stringify(declared.body));
  await other.bootstrap();
  assert.deepEqual((await other.request("GET", "/installation")).data.capabilities?.nativeWorkers, {
    support: "pinned-runtime",
  });
});

test("Agent creation preserves unrelated edited JSON across model changes and resets to the selected template", async (t) => {
  // Without a Sandbox the same Installation offers Dedicated Codex and Embedded OpenClaw.
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Template edits", { ready: true });
  const replacement = await fixture.createStaticSource(
    namespace.id,
    "Replacement model key",
    "replacement-template-key",
  );
  const { page } = await newPage(t, fixture);
  await routeInstallationWithoutProvisioning(page, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Create Agent" }).waitFor();
  await useDefaultPreset(page);
  const mode = page.getByLabel("Execution mode");
  const harness = page.getByLabel("Harness", { exact: true });
  await openAdvancedSettings(page);
  const configuration = page.getByLabel("Configuration JSON");
  const emptyTemplate = await configuration.inputValue();
  assert.equal(JSON.parse(emptyTemplate).agents?.defaults?.model, undefined);
  await openCreateTab(page, "basics");
  await page.getByLabel("Agent name").fill("Template initial credential");
  const initialId = await enterModelCredential(page, "template-edit-key");
  await page.getByRole("button", { name: "Enter model ID manually", exact: true }).click();
  await page.getByLabel("Model ID", { exact: true }).fill("gpt-5.1");
  await page.getByLabel("Model ID", { exact: true }).press("Tab");
  const dedicatedTemplate = JSON.parse(await configuration.inputValue());
  assert.equal(dedicatedTemplate.agents.defaults.model, "codex/gpt-5.1");
  assert.deepEqual(dedicatedTemplate.models.providers.codex.models, [
    { id: "gpt-5.1", name: "gpt-5.1" },
  ]);
  assert.ok(dedicatedTemplate.plugins.entries.codex);

  // A built-in provider can start with a manual ID, then return to the same
  // single-model template after the operator deselects the extra model.
  await page.getByRole("button", { name: "Choose multiple models" }).click();
  const alternate = page.getByRole("checkbox", { name: "Use gpt-6-sol", exact: true });
  await alternate.check();
  assert.deepEqual(JSON.parse(await configuration.inputValue()).agents.defaults.modelPolicy.allow, [
    "codex/gpt-5.1",
    "codex/gpt-6-sol",
  ]);
  await alternate.uncheck();
  await page.getByRole("button", { name: "Choose one model", exact: true }).click();
  assert.equal(await page.getByLabel("Model ID", { exact: true }).inputValue(), "gpt-5.1");
  assert.deepEqual(JSON.parse(await configuration.inputValue()), dedicatedTemplate);

  await harness.selectOption("openclaw");
  assert.equal(await mode.inputValue(), "embedded");
  assert.equal(await harness.inputValue(), "openclaw");
  const embeddedTemplate = JSON.parse(await configuration.inputValue());
  assert.equal(embeddedTemplate.agents.defaults.model, "openai/gpt-5.1");
  assert.equal(embeddedTemplate.models.providers.openai.models[0].id, "gpt-5.1");
  assert.equal(embeddedTemplate.models.providers.openai.models[0].name, "gpt-5.1");
  assert.equal(embeddedTemplate.plugins?.entries?.codex, undefined);

  const custom = nativeValues("manual-edit");
  const customModel = custom.agents.defaults.models["openai/gpt-4.1"];
  assert.ok(customModel);
  Object.assign(customModel, { alias: "Primary assistant", params: { temperature: 0.4 } });
  const openai = custom.models.providers.openai;
  assert.ok(openai);
  const extraModel = { id: "additional-model", name: "Additional model", contextWindow: 64000 };
  const customProvider = Object.assign(openai, {
    baseUrl: "https://models.example.test/v1",
    api: "openai-completions",
    headers: { "X-Custom-Transport": "enterprise-route" },
    models: [...openai.models, extraModel],
  });
  Object.assign(custom.gateway.controlUi, {
    allowedOrigins: ["https://custom-control.example.test"],
  });
  const edited = JSON.stringify(custom, null, 2);
  await openAdvancedSettings(page);
  await configuration.fill(edited);
  const modelInput = page.getByLabel("Model ID", { exact: true });
  await openCreateTab(page, "basics");
  await modelInput.fill("gpt-4.1-updated");
  await modelInput.press("Tab");
  const assertCustomTransport = async () => {
    const provider: typeof customProvider = JSON.parse(await configuration.inputValue()).models
      .providers.openai;
    assert.equal(provider.baseUrl, customProvider.baseUrl);
    assert.equal(provider.api, customProvider.api);
    assert.deepEqual(provider.headers, customProvider.headers);
    assert.deepEqual(
      provider.models.find((entry) => entry.id === extraModel.id),
      extraModel,
    );
  };
  await assertCustomTransport();
  assert.equal(
    JSON.parse(await configuration.inputValue()).agents.defaults.model,
    "openai/gpt-4.1-updated",
  );

  const picker = page.getByLabel("Model credential", { exact: true });
  await picker.selectOption(replacement.id);
  await modelInput.waitFor();
  assert.equal(await modelInput.inputValue(), "gpt-4.1-updated");
  await assertCustomTransport();
  await modelInput.fill("gpt-4.1");
  await modelInput.press("Tab");
  await assertCustomTransport();
  assert.equal(await harness.inputValue(), "openclaw");
  assert.equal(await page.getByLabel("Execution mode").inputValue(), "embedded");
  assert.equal(
    JSON.parse(await configuration.inputValue()).agents.defaults.models["openai/gpt-4.1"]
      .agentRuntime.id,
    "openclaw",
  );

  await harness.selectOption("codex");
  const retained = JSON.parse(await configuration.inputValue());
  assert.equal(retained.agents.defaults.model, "codex/gpt-4.1");
  assert.deepEqual(retained.models.providers.codex, {
    baseUrl: "http://127.0.0.1:9",
    api: "openai-responses",
    models: [{ id: "gpt-4.1", name: "gpt-4.1" }],
  });
  assert.equal(retained.models.providers.openai, undefined);
  assert.equal(retained.plugins.entries.knowledge.config.marker, "manual-edit");
  assert.deepEqual(retained.agents.defaults.models["codex/gpt-4.1"], {
    alias: "Primary assistant",
    params: { temperature: 0.4 },
    agentRuntime: { id: "codex" },
  });

  // Model and key edits must preserve the operator's existing Codex execution policy.
  const customCodex = structuredClone(retained.plugins.entries.codex);
  Object.assign(customCodex.config.appServer, {
    sandbox: "workspace-write",
    approvalPolicy: "never",
    remoteWorkspaceRoot: "/workspace/custom-agent",
  });
  retained.plugins.entries.codex = customCodex;
  await openCreateTab(page, "configuration");
  await configuration.fill(JSON.stringify(retained));
  await openCreateTab(page, "basics");
  await modelInput.fill("gpt-4.1-codex-updated");
  await modelInput.press("Tab");
  assert.deepEqual(JSON.parse(await configuration.inputValue()).plugins.entries.codex, customCodex);

  // Replacing the credential preserves the selected model and custom execution policy.
  await picker.selectOption(initialId);
  const nextModel = page.getByLabel("Model ID", { exact: true });
  await nextModel.waitFor();
  assert.equal(await nextModel.inputValue(), "gpt-4.1-codex-updated");
  assert.deepEqual(JSON.parse(await configuration.inputValue()).plugins.entries.codex, customCodex);
  page.once("dialog", (dialog) => dialog.accept());
  await openCreateTab(page, "configuration");
  await page.getByRole("button", { name: "Reset template" }).click();
  const resetTemplate = JSON.parse(await configuration.inputValue());
  assert.equal(resetTemplate.agents.defaults.model, "codex/gpt-4.1-codex-updated");
  assert.ok(resetTemplate.plugins.entries.codex);
  await openCreateTab(page, "basics");
  await nextModel.fill("gpt-reset-model");
  await nextModel.press("Tab");
  assert.deepEqual(
    JSON.parse(await configuration.inputValue()).agents.defaults.models["codex/gpt-reset-model"],
    {
      agentRuntime: { id: "codex" },
    },
  );
  await page.getByLabel("Provider", { exact: true }).selectOption("anthropic");
  await page.getByLabel("Agent name").fill("Template Anthropic credential");
  await enterManualModel(page, "anthropic-template-key", "claude-template-model");
  const anthropicTemplate = JSON.parse(await configuration.inputValue());
  assert.deepEqual(anthropicTemplate.models.providers.anthropic, {
    baseUrl: "https://api.anthropic.com",
    api: "anthropic-messages",
    models: [{ id: "claude-template-model", name: "claude-template-model" }],
  });
  assert.equal(anthropicTemplate.models.providers.codex, undefined);
  await page.getByLabel("Provider", { exact: true }).selectOption("openai");
  assert.equal(await harness.inputValue(), "codex");
  assert.equal(await page.getByLabel("Execution mode").inputValue(), "dedicated");
  assert.equal(await page.getByLabel("Model credential", { exact: true }).inputValue(), "");
  assert.equal(JSON.parse(await configuration.inputValue()).agents.defaults.model, undefined);
  await page.getByLabel("Agent name").fill("Template returned OpenAI credential");
  await enterManualModel(page, "returned-openai-key", "gpt-returned-model");
  assert.equal(
    JSON.parse(await configuration.inputValue()).agents.defaults.model,
    "codex/gpt-returned-model",
  );
  // Codex can also run an authored openai/ catalog with a provider-level runtime.
  const advanced = structuredClone(dedicatedTemplate);
  advanced.agents.defaults = { model: "openai/gpt-5.1" };
  advanced.models.providers = {
    openai: { ...advanced.models.providers.codex, agentRuntime: { id: "codex" } },
  };
  await openCreateTab(page, "configuration");
  await configuration.fill(JSON.stringify(advanced));
  await openCreateTab(page, "basics");
  await page.getByRole("button", { name: "Choose multiple models" }).click();
  await alternate.check();
  await page.getByRole("radio", { name: "Default gpt-6-sol", exact: true }).check();
  const routed = JSON.parse(await configuration.inputValue());
  assert.equal(routed.agents.defaults.model, "openai/gpt-6-sol");
  assert.deepEqual(routed.agents.defaults.models["openai/gpt-5.1"], {
    agentRuntime: { id: "codex" },
  });
  assert.equal(routed.models.providers.codex, undefined);
  assert.deepEqual(
    routed.models.providers.openai.models.map(({ id }: { id: string }) => id),
    ["gpt-5.1", "gpt-6-sol"],
  );

  // Clearing the model in JSON must not let the previous default reappear
  // when the operator selects the first checkbox in the new Configuration.
  await openCreateTab(page, "configuration");
  await configuration.fill(emptyTemplate);
  await openCreateTab(page, "basics");
  assert.equal(
    await page.getByRole("radio", { name: "Default gpt-6-sol", exact: true }).isChecked(),
    false,
  );
  await page.getByRole("checkbox", { name: "Use gpt-6-astra", exact: true }).check();
  const restarted = JSON.parse(await configuration.inputValue());
  assert.equal(restarted.agents.defaults.model, "codex/gpt-6-astra");
  assert.deepEqual(restarted.models.providers.codex.models, [
    { id: "gpt-6-astra", name: "gpt-6-astra" },
  ]);

  await page.getByLabel("Agent name").fill("Discarded draft");
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Start over" }).click();
  await useDefaultPreset(page);
  assert.equal(await page.getByLabel("Agent name").inputValue(), "");
  assert.equal(JSON.parse(await configuration.inputValue()).agents?.defaults?.model, undefined);
  assert.equal(await page.getByLabel("Model credential", { exact: true }).inputValue(), "");
});

test("Agent creation blocks an incompatible fallback after changing provider until the configuration is corrected", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Provider fallback change", { ready: true });
  const anthropic = await fixture.createStaticSource(
    namespace.id,
    "Anthropic model key",
    "test-fallback-anthropic-key",
  );
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await enterManualModel(page, "fallback-openai-key", "gpt-5.1");
  await page.getByLabel("Harness", { exact: true }).selectOption("openclaw");
  await openAdvancedSettings(page);
  const configuration = page.getByLabel("Configuration JSON");
  const values = JSON.parse(await configuration.inputValue());
  values.agents.defaults.model = {
    primary: "openai/gpt-5.1",
    fallbacks: ["openai/gpt-4.1"],
  };
  await configuration.fill(JSON.stringify(values));
  await openCreateTab(page, "basics");
  await page.getByLabel("Provider", { exact: true }).selectOption("anthropic");
  assert.equal(await page.getByLabel("Model credential", { exact: true }).inputValue(), "");
  await page.getByLabel("Model credential", { exact: true }).selectOption(anthropic.id);
  await enterModelId(page, "claude-sonnet-4-6");
  assert.deepEqual(JSON.parse(await configuration.inputValue()).agents.defaults.model, {
    primary: "anthropic/claude-sonnet-4-6",
    fallbacks: ["openai/gpt-4.1"],
  });
  await page.getByLabel("Agent name").fill("Corrected fallback Agent");
  const writesBeforeInvalidCreate = nonAuthWriteRequests(requests).length;
  await page.getByRole("button", { name: "Create Agent" }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: /fallback.*provider|provider.*fallback/i })
    .waitFor();
  assert.equal(nonAuthWriteRequests(requests).length, writesBeforeInvalidCreate);

  // A provider change preserves edited fallbacks; resetting is an explicit correction.
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Reset template" }).click();
  assert.equal(
    JSON.parse(await configuration.inputValue()).agents.defaults.model,
    "anthropic/claude-sonnet-4-6",
  );
  await openCreateTab(page, "basics");
  await page.getByRole("button", { name: "Choose multiple models" }).click();
  await page.getByRole("checkbox", { name: "Use claude-opus-4-6", exact: true }).check();
  const agent = await createAgentThroughForm(page, fixture, namespace.id);
  await page.waitForURL((url) => url.pathname === `/console/agents/${agent.id}`);
  assert.equal(agent.executionMode, "embedded");
  const persisted = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
  );
  assert.equal(persisted.data.values.agents.defaults.model, "anthropic/claude-sonnet-4-6");
  assert.deepEqual(persisted.data.values.agents.defaults.modelPolicy.allow, [
    "anthropic/claude-sonnet-4-6",
    "anthropic/claude-opus-4-6",
  ]);
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
    1,
  );
  assert.equal(configurationPostRequests(requests, namespace.id).length, 1);
  assert.equal(agentPostRequests(requests, namespace.id).length, 1);
});

test("Create Agent connects a saved provider account and discovers models with its OAuth Source", async (t) => {
  const account = await modelAccount(t);
  const { issuer } = account;
  const { fixture, namespace } = await createProxyModelFixture(t, "Model accounts", {
    defaultPresets: [defaultCodexPreset],
    publicOrigin: true,
    oauthIssuer: issuer.operations,
  });
  const host = "inference.example.com";
  const template = await fixture.request("POST", "/connection-templates", {
    body: {
      ...account.template,
      destinations: [{ methods: ["POST"], host, port: 443, path: "/team/responses" }],
    },
  });
  assert.equal(template.status, 201, JSON.stringify(template.body));
  const keyTemplate = await fixture.request("POST", "/connection-templates", {
    body: {
      displayName: "Research key",
      mode: "static",
      destinations: [{ methods: ["POST"], host, port: 443, path: "/team/responses" }],
    },
  });
  assert.equal(keyTemplate.status, 201, JSON.stringify(keyTemplate.body));
  const key = await fixture.request("POST", `/namespaces/${namespace.id}/credential-sources`, {
    body: {
      type: "static",
      name: "Team key",
      connectionTemplateId: keyTemplate.data.id,
      secret: "test-research-key",
    },
  });
  assert.equal(key.status, 201, JSON.stringify(key.body));
  await fixture.createStaticSource(namespace.id, "Other key", "test-other-key");
  const client = await fixture.request("POST", "/credential-clients", {
    body: { ...account.client, namespaceId: namespace.id },
  });
  assert.equal(client.status, 201, JSON.stringify(client.body));
  const { page } = await newPage(t, fixture);
  await page.context().route(`${issuer.authorizationUrl}?*`, async (route) => {
    const callback = account.authorize(
      route.request().url(),
      template.data.current.oauthMetadata.redirectUri,
    );
    await route.fulfill({ status: 302, headers: { location: callback.href } });
  });
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, `https://${host}/team/models`);
    const auth = new Headers(init.headers).get("authorization");
    if (auth === "Bearer test-research-key") {
      return Response.json({ data: [{ id: "key-only" }] });
    }
    assert.equal(auth, "Bearer " + account.access);
    return Response.json({
      data: [
        { id: "research-chat", max_model_len: 65536 },
        { id: "openai/research-chat", max_model_len: 8192 },
        { id: "openai/backup", max_model_len: 32768 },
      ],
    });
  });
  await routeInstallationWithoutProvisioning(page, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await page.getByLabel("Agent name").fill("Research assistant");
  await page.getByRole("button", { name: "Add model provider", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Add model provider" });
  await editor.getByLabel("Provider name").fill("Research");
  await editor.getByLabel("Inference base URL").fill(`https://${host}/team`);
  await editor.getByText(`POST https://${host}/team/responses`).waitFor();
  await editor.getByRole("checkbox", { name: "Research sign-in · OAuth account" }).check();
  await editor.getByRole("checkbox", { name: "Research key · API key" }).check();
  await editor.getByRole("button", { name: "Save provider" }).click();
  await page.getByText("Model provider saved. Choose a matching Model credential.").waitFor();
  const provider = page.getByLabel("Provider", { exact: true });
  const id = await provider.inputValue();
  const credential = page.getByLabel("Model credential", { exact: true });
  await credential.selectOption("new");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Research sign-in · OAuth account" }).click();
  await dialog.getByLabel("Credential Client").selectOption(client.data.id);
  assert.equal(await dialog.getByLabel("Credential value").count(), 0);
  await dialog.getByRole("button", { name: "Continue to sign in" }).click();
  const discovered = page.getByRole("checkbox", { name: "Use research-chat" });
  await discovered.waitFor();
  const sourceId = await credential.inputValue();
  assert.ok(sourceId.startsWith("cs_"));
  // Reusing the existing account after switching back requires neither a new consent nor a static key.
  await provider.selectOption("openai");
  assert.equal(await credential.inputValue(), "");
  assert.equal(
    (await optionValues(credential)).some((opt) => opt.value === sourceId),
    false,
  );
  await provider.selectOption(id);
  const restoreCreate = revokeAdministratorGrant(fixture, ["create", "credential_source"]);
  await credential.selectOption("new");
  await dialog.getByText(createDenied("CredentialSource", namespace.id)).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Continue to sign in" }).count(), 0);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  // Reusing either saved credential doesn't require permission to enroll another one.
  await credential.selectOption({ label: "Team key · API key · " + key.data.id });
  assert.equal(await credential.getByRole("option", { name: /Other key/ }).count(), 0);
  await page.getByRole("checkbox", { name: "Use key-only" }).waitFor();
  assert.equal(await discovered.isVisible(), false);
  await credential.selectOption(sourceId);
  await discovered.check();
  await page.getByLabel("Harness", { exact: true }).selectOption("openclaw");
  await page.getByRole("checkbox", { name: "Use openai/backup" }).check();
  // The primary row uses its full reference. The alternative's prefix belongs to its wire ID.
  await openAdvancedSettings(page);
  const json = page.getByLabel("Configuration JSON");
  const draft = JSON.parse(await json.inputValue());
  draft.models.providers.openai.models[0].id = draft.agents.defaults.model;
  await json.fill(JSON.stringify(draft));
  const agent = await createAgentThroughForm(page, fixture, namespace.id);
  restoreCreate();
  assert.equal(agent.modelProviderId, id);
  const saved = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
  );
  assert.deepEqual(saved.data.values.models.providers.openai.models, [
    { id: "openai/research-chat", name: "research-chat", contextWindow: 65536 },
    { id: "openai/backup", name: "openai/backup", contextWindow: 32768 },
  ]);
  assert.deepEqual(agent.harnessAuth, { method: "credential_source", sourceId });
  assert.equal(issuer.requests.length, 1);
  await page.waitForURL((url) => url.pathname === `/console/agents/${agent.id}`);
  await page.getByRole("tab", { name: "Credentials", exact: true }).click();
  await credential.waitFor();
  assert.equal(await credential.inputValue(), sourceId);
  await credential.selectOption("new");
  await dialog.getByRole("button", { name: "Research key · API key" }).click();
  await dialog.getByLabel("Credential value", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  assert.equal(await credential.inputValue(), sourceId);
});

test("Create Agent binds a saved provider to a matching Namespace credential", async (t) => {
  const { fixture, namespace } = await createProxyModelFixture(t, "Reusable provider", {
    defaultPresets: [defaultCodexPreset],
  });
  // Only the inference server is scripted. OCC resolves the selected key and lists its models.
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const ids =
      new Headers(init.headers).get("authorization") === "Bearer test-inference-key"
        ? ["qwen3-8b", "qwen3-32b", "qwen3-coder"]
        : ["qwen3-8b", "test-only"];
    return Response.json({ data: ids.map((id) => ({ id })) });
  });
  const host = "inference.example.com";
  const template = await fixture.request("POST", "/connection-templates", {
    body: {
      displayName: "Research inference",
      mode: "static",
      destinations: [{ methods: ["POST"], host, port: 443, path: "/v1/responses" }],
    },
  });
  assert.equal(template.status, 201, JSON.stringify(template.body));
  const provider = await fixture.request("POST", "/model-providers", {
    body: {
      displayName: "Research inference",
      baseUrl: `https://${host}/v1`,
      protocol: "openai-responses",
      discovery: "all",
      defaultModelId: "qwen3-8b",
      models: [],
      connectionTemplateIds: [template.data.id],
    },
  });
  assert.equal(provider.status, 201, JSON.stringify(provider.body));

  const sourcePath = `/namespaces/${namespace.id}/credential-sources`;
  const other = await fixture.request("POST", sourcePath, {
    body: {
      type: "static",
      name: "Test team",
      connectionTemplateId: template.data.id,
      secret: "test-team-key",
    },
  });
  assert.equal(other.status, 201, JSON.stringify(other.body));
  const { page } = await newPage(t, fixture);
  await routeInstallationWithoutProvisioning(page, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await page.getByLabel("Agent name").fill("Research assistant");
  const providers = page.getByLabel("Provider", { exact: true });
  await providers.selectOption(provider.data.id);
  const models = page.getByRole("table", { name: "Models offered by this provider" });
  const lookup = `/namespaces/${namespace.id}/agents/models`;
  const requests = apiRequests(page, fixture.origin);
  const credential = page.getByLabel("Model credential", { exact: true });
  await page.getByText("Choose a credential to see available models.").waitFor();
  // Give the first key a delayed response. The newly enrolled key must own the list.
  const holdLookup = () =>
    holdRequests(t, page, fixture.origin + lookup, {
      method: "POST",
      once: true,
      afterServer: true,
    });
  const held = await holdLookup();
  await credential.selectOption(other.data.id);
  await held.requested;
  const sourceId = await enterModelCredential(page, "test-inference-key");
  const chosen = models.getByRole("radio", { name: "Default qwen3-8b" });
  await chosen.waitFor();
  held.release();
  await settlePageRequests(page);
  assert.ok(await chosen.isChecked());
  assert.equal(await models.getByRole("checkbox", { name: "Use test-only" }).count(), 0);
  assert.deepEqual(
    pathRequests(requests, "POST", lookup).map(({ body }) => body),
    [
      { modelProviderId: provider.data.id, sourceId: other.data.id },
      { modelProviderId: provider.data.id, sourceId },
    ],
  );
  // A key change must not drop a selection or clear Undo during an invalid Codex edit.
  await models.getByRole("checkbox", { name: "Use qwen3-coder" }).check();
  const pending = await holdLookup();
  await credential.selectOption(other.data.id);
  await pending.requested;
  await openAdvancedSettings(page);
  const json = page.getByLabel("Configuration JSON");
  const original = await json.inputValue();
  const draft = JSON.parse(original);
  draft.plugins.allow = "codex";
  const invalid = JSON.stringify(draft);
  await json.fill(invalid);
  pending.release();
  await page
    .getByText("Fix Configuration JSON, then retry model discovery.")
    .waitFor({ state: "attached" });
  assert.equal(await json.inputValue(), invalid);
  assert.equal(await json.getAttribute("aria-invalid"), "true");
  await json.press("ControlOrMeta+z");
  assert.equal(await json.inputValue(), original);
  await openCreateTab(page, "basics");
  // After correction, retry reconciles both the checklist and the saved model policy.
  const retry = page.getByRole("button", { name: "Retry model discovery" });
  await retry.click();
  await models.getByRole("checkbox", { name: "Use test-only" }).waitFor();
  assert.deepEqual(Object.keys(JSON.parse(await json.inputValue()).agents.defaults.models), [
    "codex/qwen3-8b",
  ]);

  // Switching providers must not carry a key across the template boundary.
  await providers.selectOption("openai");
  assert.equal(await credential.inputValue(), "");
  assert.equal(
    (await optionValues(credential)).some(({ value }) => value === sourceId),
    false,
  );
  await providers.selectOption(provider.data.id);
  await credential.selectOption(sourceId);
  const small = models.getByRole("checkbox", { name: "Use qwen3-8b" });
  const coder = models.getByRole("checkbox", { name: "Use qwen3-coder" });
  const smallDefault = models.getByRole("radio", { name: "Default qwen3-8b" });
  const coderDefault = models.getByRole("radio", { name: "Default qwen3-coder" });
  await small.check();
  assert.equal(await smallDefault.isChecked(), true);
  assert.equal(await coderDefault.isDisabled(), true);
  await coder.check();
  // Changing the default must keep the previous model selectable.
  await smallDefault.press("ArrowDown");
  assert.equal(await coderDefault.isChecked(), true);
  assert.equal(await small.isChecked(), true);
  // Changing Harness while the inventory is loading keeps the explicit choices.
  const refresh = await holdLookup();
  await credential.selectOption("");
  await credential.selectOption(sourceId);
  await refresh.requested;
  const harness = page.getByLabel("Harness", { exact: true });
  await harness.selectOption("openclaw");
  refresh.release();
  await coderDefault.waitFor();
  assert.ok(await coderDefault.isChecked());
  assert.ok(await small.isChecked());
  await harness.selectOption("codex");
  // Unchecking a manual choice keeps an independently authored fallback intact.
  await openAdvancedSettings(page);
  const withFallback = JSON.parse(await json.inputValue());
  withFallback.agents.defaults.model = {
    primary: "codex/qwen3-coder",
    fallbacks: ["codex/qwen3-8b"],
  };
  await json.fill(JSON.stringify(withFallback));
  await openCreateTab(page, "basics");
  await small.uncheck();
  assert.equal(await coderDefault.isChecked(), true);
  // An unrelated choice must not restore the fallback as a manual option.
  const extra = models.getByRole("checkbox", { name: "Use qwen3-32b" });
  await extra.check();
  await extra.uncheck();
  assert.equal(await small.isChecked(), false);
  const fallbackOnly = JSON.parse(await json.inputValue());
  assert.deepEqual(fallbackOnly.agents.defaults.modelPolicy.allow, ["codex/qwen3-coder"]);
  assert.deepEqual(fallbackOnly.agents.defaults.model, withFallback.agents.defaults.model);
  assert.deepEqual(fallbackOnly.models, withFallback.models);
  await small.check();

  // After a name collision the Configuration is saved. Replacing the credential on retry
  // must not silently switch the models displayed for that locked Configuration.
  await raceAgentName(page, fixture, namespace.id, "Research assistant");
  await submitCreateAgent(page, fixture, namespace.id, { status: 409 });
  await page.getByLabel("Agent name").fill("Renamed assistant");
  const lookups = pathRequests(requests, "POST", lookup).length;
  await credential.selectOption(other.data.id);
  assert.ok(await small.isDisabled());
  assert.ok(await coderDefault.isChecked());
  await credential.selectOption(sourceId);
  assert.equal(pathRequests(requests, "POST", lookup).length, lookups);
  const agent = await createAgentThroughForm(page, fixture, namespace.id);
  assert.equal(agent.modelProviderId, provider.data.id);
  assert.deepEqual(agent.harnessAuth, { method: "credential_source", sourceId });
  assert.deepEqual(agent.credentialSources, [{ sourceId }]);
  const configuration = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
  );
  const saved = configuration.data.values;
  assert.deepEqual(saved.agents.defaults.model, withFallback.agents.defaults.model);
  assert.deepEqual(
    new Set(saved.agents.defaults.modelPolicy.allow),
    new Set(["codex/qwen3-8b", "codex/qwen3-coder"]),
  );
  assert.deepEqual(
    new Set(saved.models.providers.codex.models.map(({ id }: { id: string }) => id)),
    new Set(["qwen3-8b", "qwen3-coder"]),
  );
  await page.waitForURL((url) => url.pathname === `/console/agents/${agent.id}`);
  await page.getByRole("button", { name: "Deploy new version", exact: true }).waitFor();
  assert.equal(await page.getByText("Harness destination", { exact: true }).isVisible(), false);
});

test("Create Agent applies the Vertex AI preset and preserves the endpoint model ID", async (t) => {
  const { fixture, namespace } = await createProxyModelFixture(t, "Vertex", {
    defaultPresets: [defaultCodexPreset],
  });
  const { page } = await newPage(t, fixture);
  await routeInstallationWithoutProvisioning(page, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await page.getByLabel("Agent name").fill("Team assistant");
  await page.getByRole("button", { name: "Add model provider", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Add model provider" });
  await editor.getByRole("radio", { name: "Specific models" }).check();
  const save = editor.getByRole("button", { name: "Save provider" });
  await save.click();
  const required = editor.getByText(/^(Provider name|Inference base URL) is required\.$/);
  assert.equal(await required.count(), 2);
  const presets = editor.getByText("Presets", { exact: true });
  await presets.click();
  const project = editor.getByLabel("Google Cloud project ID");
  assert.equal(await project.isVisible(), false);
  await editor.getByLabel("Provider preset").selectOption({ label: "Google Vertex AI" });
  await project.fill("test-project");
  const apply = editor.getByRole("button", { name: "Apply preset" });
  await apply.click();
  assert.equal(await required.count(), 0);
  await editor
    .getByText(
      "POST https://aiplatform.googleapis.com/v1/projects/test-project/locations/global/endpoints/openapi/chat/completions",
    )
    .waitFor();
  await presets.click();
  await editor.getByLabel("Location").fill("us-central1");
  await apply.click();
  await editor.getByRole("button", { name: "Create connection template" }).click();
  await page
    .getByRole("dialog", { name: "Create connection template" })
    .getByLabel("Authentication method")
    .selectOption("gcp-workload-identity");
  await page.getByRole("button", { name: "Create template", exact: true }).click();
  await editor
    .getByRole("checkbox", { name: "Google Vertex AI · Google workload identity" })
    .waitFor();
  await save.click();
  await page.getByText("Model provider saved. Choose a matching Model credential.").waitFor();

  // The provider has no Static Template. The Google SDK uses simulated GKE metadata and IAM.
  const account = "research@project.iam.gserviceaccount.com";
  const issuer = await googleWorkloadIdentity(t, account, "/unused");
  issuer.useGke();
  issuer.gke.email = issuer.gke.pool;
  const picker = page.getByLabel("Model credential", { exact: true });
  await picker.selectOption("new");
  const dialog = page.getByRole("dialog", { name: "Create Credential Source" });
  const email = dialog.getByLabel("Google service account email");
  const submit = dialog.getByRole("button", { name: "Create Source", exact: true });
  // Google rejected the target before the Source was saved. Correct it in the same draft.
  await email.fill("denied@project.iam.gserviceaccount.com");
  await submit.click();
  await dialog.getByRole("alert").waitFor();
  assert.match(await dialog.innerText(), /Could not obtain a Google access token/);
  assert.ok(await submit.isEnabled());
  await email.fill(account);
  const registering = responseTo(
    page,
    "POST",
    `${fixture.origin}/namespaces/${namespace.id}/credential-sources`,
  );
  await submit.click();
  const registered = await registering;
  assert.equal(registered.status(), 201, await registered.text());
  const sourceId = (await registered.json()).data.id;
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await picker.inputValue(), sourceId);
  const agent = await createAgentThroughForm(page, fixture, namespace.id);
  assert.deepEqual(agent.harnessAuth, { method: "credential_source", sourceId });
  const { data: provider } = await fixture.request(
    "GET",
    `/model-providers/${agent.modelProviderId}`,
  );
  assert.equal(
    provider.baseUrl,
    "https://us-central1-aiplatform.googleapis.com/v1/projects/test-project/locations/us-central1/endpoints/openapi",
  );
  assert.equal(provider.protocol, "openai-completions");
  assert.equal(provider.discovery, undefined);
  const { data } = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
  );
  const wireId = "google/gemini-3.1-flash-lite";
  assert.equal(data.values.agents.defaults.model, `openai/${wireId}`);
  assert.deepEqual(data.values.agents.defaults.models[`openai/${wireId}`], {
    agentRuntime: { id: "openclaw" },
  });
  assert.equal(data.values.models.providers.openai.models[0].id, wireId);
});

test("Create Agent registers a Chat Completions provider with a custom base path and saves selected models", async (t) => {
  let inventory: string[] | undefined;
  const { fixture, namespace } = await createProxyModelFixture(t, "Private inference", {
    defaultPresets: [defaultCodexPreset],
  });
  t.mock.method(globalThis, "fetch", async () =>
    inventory
      ? Response.json({ data: inventory.map((id) => ({ id })) })
      : new Response(null, { status: 503 }),
  );
  const host = "model.tenant.svc.cluster.local";
  const template = await fixture.request("POST", "/connection-templates", {
    body: {
      displayName: "Private inference",
      mode: "static",
      destinations: [
        { methods: ["POST"], host, port: 8443, path: "/team/inference/chat/completions" },
      ],
    },
  });
  assert.equal(template.status, 201, JSON.stringify(template.body));
  const credential = await fixture.request(
    "POST",
    `/namespaces/${namespace.id}/credential-sources`,
    {
      body: {
        name: "Private inference credential",
        type: "static",
        connectionTemplateId: template.data.id,
        secret: "test-inference-key",
      },
    },
  );
  assert.equal(credential.status, 201, JSON.stringify(credential.body));

  const { page } = await newPage(t, fixture);
  await routeInstallationWithoutProvisioning(page, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await page.getByLabel("Agent name").fill("Chat assistant");
  const add = page.getByRole("button", { name: "Add model provider", exact: true });
  await add.click();
  const editor = page.getByRole("dialog", { name: "Add model provider" });
  await editor.getByRole("button", { name: "Cancel", exact: true }).click();
  await add.click();
  await editor.getByLabel("Provider name").fill("Private chat");
  await editor.getByLabel("API format").selectOption("openai-completions");
  await editor.getByLabel("Inference base URL").fill(`https://${host}:8443/team/inference`);
  await editor
    .getByText(`POST https://${host}:8443/team/inference/chat/completions`, { exact: true })
    .waitFor();
  await editor.getByRole("checkbox", { name: "Private inference · API key" }).check();
  await editor.getByRole("radio", { name: "Specific models" }).check();
  await editor.getByLabel("Model ID", { exact: true }).fill("unlisted");
  for (const id of ["custom-chat", "custom-chat-large"]) {
    await editor.getByRole("button", { name: "Add model", exact: true }).click();
    await editor.getByLabel("Model ID", { exact: true }).last().fill(id);
  }
  await editor.getByLabel("Default model", { exact: true }).selectOption("unlisted");
  await editor.getByRole("button", { name: "Save provider", exact: true }).click();
  await page.getByText("Model provider saved. Choose a matching Model credential.").waitFor();
  assert.equal(await page.getByLabel("Agent name").inputValue(), "Chat assistant");
  assert.equal(await page.getByLabel("Harness", { exact: true }).inputValue(), "openclaw");
  const providerId = await page.getByLabel("Provider", { exact: true }).inputValue();
  const provider = await fixture.request("GET", `/model-providers/${providerId}`);
  assert.equal(provider.status, 200, JSON.stringify(provider.body));
  assert.equal(provider.data.baseUrl, `https://${host}:8443/team/inference`);
  assert.equal(provider.data.protocol, "openai-completions");
  assert.deepEqual(provider.data.connectionTemplateIds, [template.data.id]);
  const sourceId = credential.data.id;
  await page.getByLabel("Model credential", { exact: true }).selectOption(sourceId);
  // An outage offers the configured list. A successful but empty intersection must not.
  const models = page.getByRole("table", { name: "Models offered by this provider" });
  const unlisted = models.getByRole("checkbox", { name: "Use unlisted" });
  await unlisted.waitFor();
  assert.ok(await unlisted.isChecked());
  inventory = ["not-configured"];
  const retry = page.getByRole("button", { name: "Retry model discovery" });
  await retry.click();
  await page.getByText(/This credential lists no matching models/).waitFor();
  assert.equal(await models.isVisible(), false);

  // Recovery must remove the old choice. Neither listed model needs metadata overrides.
  inventory = ["not-configured", "custom-chat", "custom-chat-large"];
  await retry.click();
  const custom = models.getByRole("checkbox", { name: "Use custom-chat", exact: true });
  await custom.waitFor();
  assert.equal(await models.getByRole("checkbox", { checked: true }).count(), 0);
  await custom.check();
  assert.equal(await models.getByRole("checkbox").count(), 2);
  await models.getByRole("checkbox", { name: "Use custom-chat-large" }).check();
  await models.getByRole("radio", { name: "Default custom-chat-large" }).check();
  const agent = await createAgentThroughForm(page, fixture, namespace.id);
  assert.equal(agent.executionMode, "dedicated");
  assert.equal(agent.modelProviderId, providerId);
  assert.deepEqual(agent.harnessAuth, { method: "credential_source", sourceId });
  const configuration = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
  );
  assert.equal(configuration.data.values.agents.defaults.model, "openai/custom-chat-large");
  assert.deepEqual(
    new Set(
      configuration.data.values.models.providers.openai.models.map(({ id }: { id: string }) => id),
    ),
    new Set(["custom-chat", "custom-chat-large"]),
  );
});

test("Agent creation saves native models for dedicated and embedded harnesses", async (t) => {
  const dedicated = await createProxyModelFixture(t, "Dedicated starter models", {
    defaultPresets: [defaultCodexPreset],
  });
  const embeddedFixture = await createConsoleAppFixture(t);
  await embeddedFixture.bootstrap();
  const embedded = {
    fixture: embeddedFixture,
    namespace: await embeddedFixture.createNamespace("Embedded starter model", { ready: true }),
  };
  const { page: dedicatedPage, artifacts } = await newPage(t, dedicated.fixture);
  const embeddedPage = (await newPage(t, embedded.fixture)).page;
  for (const { fixture, namespace, page } of [
    { ...dedicated, page: dedicatedPage },
    { ...embedded, page: embeddedPage },
  ]) {
    await routeInstallationWithoutProvisioning(page, fixture);
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  }

  for (const [mode, provider, harness, selectedModel] of [
    ["dedicated", "codex", "codex", "gpt-6-astra"],
    ["dedicated", "openai", "openclaw", "gpt-5.6-sol"],
    ["embedded", "openai", "openclaw", "gpt-5.6-luna"],
  ] as const) {
    const { fixture, namespace } = mode === "dedicated" ? dedicated : embedded;
    const page = mode === "dedicated" ? dedicatedPage : embeddedPage;
    await page.goto(`${fixture.origin}/console/agents/new?namespace=${namespace.id}`);
    await page.getByRole("heading", { name: "Create Agent" }).waitFor();
    await useDefaultPreset(page);
    await page.getByLabel("Harness", { exact: true }).selectOption(harness);
    if (harness === "openclaw" && mode === "dedicated") {
      await page.locator(".launch-runtime:not([open]) > summary").click();
      await page.getByLabel("Execution mode").selectOption(mode);
    }
    await page.getByLabel("Model", { exact: true }).selectOption(selectedModel);
    const nativeHarnessWarning = page.getByText(
      "Experimental: Dedicated OpenClaw requires a runtime build with native worker-inference support. Released OpenClaw images may not include it yet.",
      { exact: true },
    );
    assert.equal(
      await nativeHarnessWarning.isVisible(),
      harness === "openclaw" && mode === "dedicated",
    );
    if (harness === "openclaw" && mode === "dedicated") {
      await page.screenshot({
        path: join(artifacts, "agent-create-native-harness.png"),
        fullPage: true,
      });
    }
    await page.getByLabel("Agent name").fill(`${mode}-${selectedModel}`);
    await enterModelCredential(page, `test-${mode}-${selectedModel}-key`);
    const agent = await createAgentThroughForm(page, fixture, namespace.id);
    assert.equal(agent.executionMode, mode);
    assert.equal(agent.harnessAuth?.method, "credential_source");
    assert.ok(agent.harnessAuth && agent.harnessAuth.method === "credential_source");
    assert.deepEqual(agent.credentialSources, [{ sourceId: agent.harnessAuth.sourceId }]);
    const configuration = await fixture.request(
      "GET",
      `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
    );
    // Starters leave the gateway authentication mode to the selected Compute Driver
    // (no mode or token, #314) and reference only its generated password, which the
    // in-Pod gateway CLI needs (D381), while preserving the separate credentials for
    // dedicated Codex execution.
    assert.deepEqual(configuration.data.values.gateway.auth, {
      password: { source: "env", provider: "default", id: "OPENCLAW_GATEWAY_PASSWORD" },
    });
    assert.deepEqual(configuration.data.values.gateway.controlUi, STARTER_CONTROL_UI);
    if (harness === "codex") {
      assert.equal(
        configuration.data.values.plugins.entries.codex.config.appServer.authToken,
        "${APP_SERVER_TOKEN}",
      );
    } else {
      assert.equal(configuration.data.values.plugins?.entries?.codex, undefined);
      assert.equal(configuration.data.values.models.providers.codex, undefined);
    }
    const modelReference = `${provider}/${selectedModel}`;
    assert.equal(configuration.data.values.agents.defaults.model, modelReference);
    assert.deepEqual(configuration.data.values.agents.defaults.models, {
      [modelReference]: { agentRuntime: { id: harness } },
    });
    const [savedModel] = configuration.data.values.models.providers[provider].models;
    assert.equal(configuration.data.values.models.providers[provider].models.length, 1);
    assert.equal(savedModel.id, selectedModel);
    assert.equal(savedModel.name, selectedModel);
    if (harness === "openclaw" && mode === "dedicated") {
      assert.equal(savedModel.cost.input, 0);
    }
  }
});

test("Create Agent offers browser chat only on an enabled installation and submits an explicit opt-in", async (t) => {
  const { fixture, namespace } = await createProxyModelFixture(t, "Native admin create", {
    defaultPresets: [defaultCodexPreset],
    https: true,
    development: { enabled: false },
    originHost: "console.example.test",
    publicOrigin: true,
    nativeAdmin: {
      enabled: true,
      domain: "agents.example.test",
    },
    nativeAdminGatewayApiKey: async () => "synthetic-native-admin-gateway-key",
    agentProvisioning: true,
  });
  const { page } = await newPage(t, fixture, {
    args: [...fixture.browserArgs, "--host-resolver-rules=MAP console.example.test 127.0.0.1"],
  });
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.locator("#create-agent-form").waitFor();
  await waitForCreateFormReads(page);
  const toggle = page.getByRole("checkbox", { name: "Enable browser chat" });
  assert.equal(await toggle.isChecked(), false);
  assert.equal(await toggle.isEnabled(), true);
  await page.getByLabel("Agent name", { exact: true }).fill("Native admin test");
  await enterManualModel(page, "synthetic-model-key");

  // The checkbox must leave the draft alone even when Create Agent can submit it.
  const create = page.getByRole("button", { name: "Create Agent", exact: true });
  await waitForEnabled(create);
  const createClicks = await create.evaluateHandle((button) => {
    const count = { value: 0 };
    button.addEventListener("click", () => count.value++);
    return count;
  });
  await toggle.press("Enter");
  assert.equal(
    await createClicks.evaluate((count) => count.value),
    0,
    "Enter on Enable browser chat activated Create Agent",
  );
  assert.equal(await toggle.isChecked(), false);

  await toggle.press("Space");
  assert.equal(await toggle.isChecked(), true);
  await toggle.uncheck();
  await toggle.check();
  // This browser fixture has no durable provisioning queue. Exercise the real API's
  // refusal without claiming a deployment; PostgreSQL coverage proves the saved version.
  const response = await submitCreateAgent(page, fixture, namespace.id, {
    path: "agents/provision",
  });
  assert.equal(await createClicks.evaluate((count) => count.value), 1);
  await createClicks.dispose();
  assert.equal(response.request().postDataJSON().nativeAdmin, true);
  assert.equal(response.status(), 503);
  assert.equal(await toggle.isChecked(), true, "a refused create retains the opt-in");
});
