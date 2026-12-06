import { repositoryAccessSelections } from "../../packages/contracts/src/index.ts";
/// <reference lib="es2024.promise" />

import {
  createModelCredentialSecret,
  enterManualModel,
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
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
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
  IAMAccessBindingWire,
  IAMRoleWire,
  SecretWire,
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
import { createConsoleAppFixture as createBaseConsoleAppFixture } from "../helpers/console-app.mjs";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";
import {
  accessBindingPostRequests,
  apiRequests,
  createSlackSourceConsoleFixture,
  detailUrl,
  expectReachableReason,
  holdRequests,
  login,
  setSlackSelection,
  slackSelectionValue,
  nativeValues,
  newPage,
  nonAuthWriteRequests,
  pathRequests,
  revealNativeConfiguration,
  secretPostRequests,
  selectSecret,
  settlePageRequests,
  repositoryCheckbox,
  waitForEnabled,
  waitForInputValue,
  statusTone,
} from "./console-agents-browser-helpers.ts";
import { trackSettledFetches } from "./console-fetch-accounting.ts";
import {
  STARTER_CONTROL_UI,
  configurationPostRequests,
  agentProvisionPostRequests,
  routeInstallationProvisioning,
  routeInstallationWithoutProvisioning,
  nativeSandboxDriver,
  agentPostRequests,
  createRepositoryLaunchFixture,
} from "./console-agents-test-support.ts";
import {
  expectDeploymentOutcome,
  openFailureDetails,
} from "./console-deployment-activity-helpers.ts";
import {
  AGENT_CREATE_ACCESS_CHECK,
  AGENT_SAVE_DENIED,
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

const defaultCodexPreset = JSON.parse(
  await readFile(new URL("../../deploy/presets/default-codex.json", import.meta.url), "utf8"),
);
const createConsoleAppFixture = (t: TestContext, options = {}) =>
  createBaseConsoleAppFixture(t, { defaultPresets: [defaultCodexPreset], ...options });

function submittedBody<Body>(request: { body: unknown } | undefined): Body {
  assert.ok(request?.body, "expected a submitted request body");
  return request.body as Body;
}

test("Agent creation stores its API key separately, grants exact access, and saves a draft without a revision", async (t) => {
  const audit = new InMemoryAuditSink();
  const state = new InMemoryPlatformState({ auditSink: audit });
  const secretDriver = createTestSecretDriver();
  const fixture = await createConsoleAppFixture(t, { state, secretDriver });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Agent authoring", { ready: true });
  const key = "at-explicit-api-key-not-auto-detected";
  const values = nativeValues("create", { harnessId: "codex", providerModel: "gpt-5.1" });
  const { page } = await newPage(t, fixture);
  // Exercise the supported draft path; dedicated provisioning has separate workflow coverage.
  await routeInstallationWithoutProvisioning(page, fixture);
  const requests = apiRequests(page, fixture.origin);

  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Create Agent" }).waitFor();
  await useDefaultPreset(page);
  assert.equal(await page.getByRole("link", { name: "Backends", exact: true }).count(), 0);
  assert.deepEqual(await optionValues(page.getByLabel("Provider", { exact: true })), [
    { value: "openai", text: "OpenAI" },
    { value: "anthropic", text: "Anthropic" },
  ]);
  const harness = page.getByLabel("Harness", { exact: true });
  assert.deepEqual(await optionValues(harness), [
    { value: "codex", text: "Codex" },
    { value: "openclaw", text: "OpenClaw" },
  ]);
  assert.equal(await harness.inputValue(), "codex");
  assert.equal(await page.getByLabel("Execution mode").inputValue(), "dedicated");
  assert.equal(await page.getByLabel("Execution mode").isDisabled(), true);
  assert.deepEqual(await optionValues(page.getByLabel("Authentication method", { exact: true })), [
    { value: "api_key", text: "OpenAI API key" },
    { value: "codex_pat", text: "Service Accounts" },
    { value: "credential_source", text: "ChatGPT OAuth (Experimental)" },
  ]);
  assert.equal(await page.getByLabel("Model credential", { exact: true }).isVisible(), false);
  const apiKeySecret = page.getByLabel("API key Secret", { exact: true });
  await apiKeySecret.waitFor();
  assert.equal(await apiKeySecret.evaluate((node) => node.tagName), "INPUT");
  assert.equal(await apiKeySecret.evaluate((node: HTMLInputElement) => node.required), true);
  assert.equal(await page.getByRole("link", { name: "Create an API key", exact: true }).count(), 0);
  await page.getByLabel("Authentication method", { exact: true }).selectOption("codex_pat");
  await page.getByLabel("Service account token Secret", { exact: true }).waitFor();
  assert.equal(
    await page.getByLabel("Service account token Secret", { exact: true }).inputValue(),
    "",
  );
  assert.equal(await page.getByRole("link", { name: "Create an API key", exact: true }).count(), 0);
  assert.equal(await page.getByLabel("Execution mode").isDisabled(), true);
  assert.equal(await page.getByLabel("Model", { exact: true }).isVisible(), true);
  await page.getByLabel("Authentication method", { exact: true }).selectOption("api_key");
  assert.equal(await page.getByLabel("Harness", { exact: true }).isEnabled(), true);
  await apiKeySecret.waitFor();
  assert.equal(await apiKeySecret.inputValue(), "");
  assert.equal(await page.getByRole("link", { name: "OpenAI admin", exact: true }).count(), 0);
  await page.getByLabel("Agent name").fill("Console-created Agent");
  const secret = await enterManualModel(page, key, "gpt-5.1");
  assert.ok(secret, "Expected the created model credential Secret");
  for (const [filename, content] of Object.entries(WORKSPACE_DEFAULTS)) {
    assert.equal(await page.getByLabel(filename, { exact: true }).inputValue(), content);
  }
  // Textareas preserve literal markup as content and normalize browser newlines to LF.
  const customIdentity = "# Identity\r\n<em>Workspace author</em>\r\n";
  await openCreateTab(page, "workspace");
  await page.getByLabel("IDENTITY.md", { exact: true }).fill(customIdentity);
  await page.getByLabel("USER.md", { exact: true }).fill("");
  await openCreateTab(page, "basics");
  await page.getByLabel("Agent name").fill("Console-created Agent");
  await page.getByLabel("Harness", { exact: true }).selectOption("codex");
  await openAdvancedSettings(page);
  await page.getByLabel("Configuration JSON").fill(JSON.stringify(values, null, 2));
  const stagedValues = JSON.parse(await page.getByLabel("Configuration JSON").inputValue());
  await openCreateTab(page, "basics");
  await page.getByLabel("Agent name").fill("A".repeat(200));

  const configurationResponse = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/configurations` &&
      response.request().method() === "POST",
  );
  const createResponse = await submitCreateAgent(page, fixture, namespace.id);
  const configuration = await (await configurationResponse).json();
  const created = await createResponse.json();
  assert.equal(secretDriver.valueFor(secret), key);
  assert.equal(secretDriver.calls.filter((call) => call.operation === "create").length, 1);
  for (const payload of [secret, configuration, created]) {
    assert.equal(JSON.stringify(payload).includes(key), false);
  }
  assert.equal(configuration.data.kind, "agent");
  assert.deepEqual(configuration.data.values, stagedValues);
  assert.deepEqual(configuration.data.secretBindings ?? {}, {});
  assert.equal(created.data.name, "A".repeat(200));
  assert.equal(created.data.namespaceId, namespace.id);
  assert.equal(created.data.configurationId, configuration.data.id);
  assert.equal(created.data.executionMode, "dedicated");
  assert.deepEqual(agentProvisionPostRequests(requests, namespace.id), []);
  assert.equal(created.data.backendId, null);
  assert.deepEqual(created.data.harnessAuth, { method: "api_key", source: secret.ref });
  const createdPageText = await page.locator("body").textContent();
  assert.ok(createdPageText !== null);
  assert.equal(createdPageText.includes(key), false);
  assert.equal(created.data.activeRevisionId, undefined);
  const submittedWorkspace = submittedBody<CreateAgentBody>(
    agentPostRequests(requests, namespace.id)[0],
  );
  assert.deepEqual(submittedWorkspace.initialWorkspaceFiles, {
    ...WORKSPACE_DEFAULTS,
    "IDENTITY.md": customIdentity.replaceAll("\r\n", "\n"),
    "USER.md": "",
  });
  assert.equal(submittedWorkspace.workspaceDefaultsId, WORKSPACE_DEFAULTS_ID);
  assert.equal(Object.hasOwn(created.data, "initialWorkspaceFiles"), false);
  assert.equal(Object.hasOwn(created.data, "workspaceDefaultsId"), false);

  await page.waitForURL((url) => {
    return (
      url.pathname === `/console/agents/${created.data.id}` &&
      url.searchParams.get("namespace") === namespace.id &&
      url.searchParams.get("revision") === "draft"
    );
  });
  await page
    .getByRole("combobox", { name: "Viewing version", exact: true })
    .getByRole("option", { name: "Draft · Editable Configuration", exact: true, selected: true })
    .waitFor({ state: "attached" });
  await page.getByRole("heading", { name: "Prepare this version" }).waitFor();
  await page.getByText("No version is currently selected for service.").waitFor();
  // A never-deployed Agent has no Stop card and reports no stop request (finding 1899). The
  // card is hidden while versions load too, so wait for the empty version list first.
  await page.getByText(/^No readable versions\. Creating an Agent alone does not create/).waitFor();
  await page.locator("section.stop-note").waitFor({ state: "hidden" });
  assert.equal(await page.getByText(/Stop requested/).count(), 0);
  await page.getByRole("tab", { name: "Configuration", exact: true }).waitFor();
  await revealNativeConfiguration(page, "View native Configuration");
  await page.getByText('"marker": "create"').waitFor();
  // The summary identifies its Secret, while credential values remain private.
  const boundSecret = page.getByRole("link", {
    name: secret.name,
    exact: true,
  });
  await boundSecret.waitFor();
  // It opens the console Secrets page on that Secret, not the API path (finding D757).
  assert.equal(
    await boundSecret.getAttribute("href"),
    `/console/secrets?namespace=${namespace.id}&secret=${secret.id}`,
  );
  const visibleConfiguration = await page.locator("body").textContent();
  assert.ok(visibleConfiguration !== null);
  assert.equal(visibleConfiguration.includes(key), false);

  const savedConfiguration = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${configuration.data.id}`,
  );
  assert.deepEqual(savedConfiguration.data.values, stagedValues);
  assert.deepEqual(savedConfiguration.data.secretBindings ?? {}, {});
  const revisions = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/agents/${created.data.id}/revisions`,
  );
  assert.equal(revisions.status, 200);
  assert.deepEqual(revisions.data, []);
  assert.deepEqual(
    nonAuthWriteRequests(requests).map((request) => [request.method, request.path]),
    [
      ["POST", `/namespaces/${namespace.id}/secrets`],
      // The preflight checks the pair before the form saves its Configuration.
      ["POST", `/namespaces/${namespace.id}/agents/validate`],
      ["POST", `/namespaces/${namespace.id}/configurations`],
      ["POST", `/namespaces/${namespace.id}/agents`],
      ["POST", `/namespaces/${namespace.id}/iam/roles`],
      ["POST", `/namespaces/${namespace.id}/iam/access-bindings`],
    ],
  );
  assert.deepEqual(configurationPostRequests(requests, namespace.id)[0]?.body, {
    kind: "agent",
    values: stagedValues,
  });

  const roles = await fixture.request("GET", `/namespaces/${namespace.id}/iam/roles`);
  const access = await fixture.request("GET", `/namespaces/${namespace.id}/iam/access-bindings`);
  assert.equal(roles.status, 200);
  assert.equal(access.status, 200);
  const [role]: IAMRoleWire[] = roles.data;
  const bindings: IAMAccessBindingWire[] = access.data;
  assert.equal(roles.data.length, 1);
  assert.ok(role);
  assert.deepEqual(role.permissions, [{ action: "operate", resourceKind: "secret" }]);
  assert.deepEqual(
    bindings.map(({ id, ...binding }) => binding),
    [
      {
        namespaceId: namespace.id,
        subjectKind: "identity",
        subjectId: created.data.servicePrincipalId,
        roleId: role.id,
        resourceKind: "secret",
        resourceId: secret.id,
      },
    ],
  );
  assert.ok(audit.events.some((event) => event.resource.id === created.data.id));
  assert.equal(JSON.stringify(audit.events).includes(key), false);

  // The server still enforces the exact source grant when the form is saved.
  restrict(fixture.policy, "operate", "secret", {
    namespaceId: namespace.id,
    resourceId: secret.id,
  });
  await page.getByRole("tab", { name: "Credentials", exact: true }).click();
  const savedSecretInput = page.getByLabel("API key Secret");
  assert.equal(await savedSecretInput.evaluate((node) => node.tagName), "INPUT");
  await waitForInputValue(savedSecretInput, secret.name);
  const deniedBinding = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents/${created.data.id}` &&
      response.request().method() === "PATCH",
  );
  await page.getByRole("button", { name: "Save authentication source" }).click();
  assert.equal((await deniedBinding).status(), 403);
  await page.getByText(AGENT_SAVE_DENIED, { exact: true }).waitFor();
  assert.deepEqual(
    (await fixture.request("GET", `/namespaces/${namespace.id}/agents/${created.data.id}`)).data
      .harnessAuth,
    created.data.harnessAuth,
  );

  restrict(fixture.policy, "create", "agent", { namespaceId: namespace.id });
  requests.length = 0;
  // With the permission answer the start page refuses at once (finding 1521). Without one the
  // form opens, and the API still refuses the creation itself.
  await page.route(`**/namespaces/${namespace.id}/permissions`, (route) =>
    route.fulfill({ status: 503, contentType: "application/json", body: "{}" }),
  );
  await page.goto(`${fixture.origin}/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Create Agent" }).waitFor();
  await useDefaultPreset(page);
  await openCreateTab(page, "repositories");
  await page.getByText(REPOSITORY_CHOICES_CREATE_DENIED, { exact: true }).waitFor();
  await enterManualModel(page, "denied-agent-key", "gpt-5.1");
  await page.getByLabel("Agent name").fill("Denied Agent");
  await openAdvancedSettings(page);
  await page.getByLabel("Configuration JSON").fill(JSON.stringify(values, null, 2));
  assert.equal(await page.getByRole("button", { name: "Create Agent" }).isDisabled(), true);
  await page
    .locator("#create-agent-form")
    .evaluate((form: HTMLFormElement) => form.requestSubmit());
  assert.equal(configurationPostRequests(requests, namespace.id).length, 0);
  assert.equal(agentPostRequests(requests, namespace.id).length, 0);
  assert.match(page.url(), new RegExp(`/console/agents/new\\?namespace=${namespace.id}$`));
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
  const modelSecret = await fixture.createSecret(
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
  assert.equal(agent.harnessAuth?.method, "api_key");
  assert.equal(agent.harnessAuth.source.namespaceId, namespace.id);
  assert.notEqual(agent.harnessAuth.source.id, modelSecret.id);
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
    /You can continue without repository access/,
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
  await enterManualModel(page, "repository-fixture-model-key", "gpt-5.1");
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
  test(`Agent creation blocks ${failure.name} discovery and retries before any write`, async (t) => {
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
    assert.equal(configurationPostRequests(requests, namespace.id).length, 0);
    assert.equal(agentPostRequests(requests, namespace.id).length, 0);
    assert.doesNotMatch(await page.locator("body").innerText(), /untrusted-server-detail/);

    await page.unroute(path, failDiscovery);
    await page.getByRole("button", { name: "Retry repository choices", exact: true }).click();
    await page.getByText(/No approved repositories are available/).waitFor();
    await waitForEnabled(page.getByRole("button", { name: "Create Agent" }));
    await submitCreateAgent(page, fixture, namespace.id, { status: 201 });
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
  const statuses = page.getByRole("status");
  const optional = statuses.filter({ hasText: "Leave all unselected" });
  const locked = statuses.filter({ hasText: "Repository choices are locked." });
  const added = statuses.filter({ hasText: "example/application added." });
  await optional.waitFor();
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
  assert.equal(await locked.isVisible(), true);
  assert.equal(await optional.count(), 0);
  assert.equal(await added.isVisible(), true);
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
  // Reload clears profile selections even when the new read fails.
  assert.equal(await added.count(), 0);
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
  await statuses.filter({ hasText: "Select current repositories" }).waitFor();
  assert.equal(await added.count(), 0);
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
  await added.waitFor();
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
  const modelSecret = await enterManualModel(page, "repository-fixture-model-key", "gpt-5.1");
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
  await page
    .getByRole("status")
    .filter({ hasText: /No approved repositories are available.*You can continue without/ })
    .waitFor();
  await openCreateTab(page, "basics");
  await selectSecret(page, "API key Secret", modelSecret);
  // The Create Agent form has no Save changes control; Create Agent applies the binding.
  await page.getByText("Secret selected. Create Agent binds it.", { exact: true }).waitFor();
  assert.equal(await page.getByText("Save changes to apply it.").count(), 0);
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
    // The Secret is saved through the real API before provisioning hands off to this version.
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

test("Dedicated Agent creation opens deployment details after provisioning with a saved model Secret", async (t) => {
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

  await page.route(`**/namespaces/${namespace.id}/secrets`, async (route, request) => {
    if (request.method() !== "POST") {
      await route.fallback();
      return;
    }
    // The model Secret uses the real API; provisioning and deployment progression are simulated.
    const response = await route.fetch();
    const saved: SecretWire = (await response.json()).data;
    agent.harnessAuth = { method: "api_key", source: saved.ref };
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
  await createModelCredentialSecret(page, "model-secret-value");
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
    secretPostRequests(requests, namespace.id).map((request) => request.body),
    [{ name: "Provisioned Agent model credential", value: "model-secret-value" }],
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
  await page.getByText("This installation creates draft Agents for later deployment.").waitFor();
  await assert.rejects(
    page
      .getByRole("heading", { name: "Credentials", exact: true })
      .waitFor({ state: "visible", timeout: 300 }),
    /Timeout/,
  );

  await page.getByLabel("Agent name").fill("Unsupported Dedicated Agent");
  await createModelCredentialSecret(page, "unsupported-model-key");
  await openAdvancedSettings(page);
  await page.getByLabel("Configuration JSON").fill(JSON.stringify(values, null, 2));
  const createdAgent: AgentWire = await createAgentThroughForm(page, fixture, namespace.id);
  // Navigation follows the model Secret grant; the Agent POST alone does not finish creation.
  await page.waitForURL((url) => url.pathname.startsWith("/console/agents/agt_"));

  assert.equal(agentProvisionPostRequests(requests, namespace.id).length, 0);
  const configurationWrites = configurationPostRequests(requests, namespace.id);
  assert.equal(configurationWrites.length, 1);
  const configuration = submittedBody<CreateConfigurationBody>(configurationWrites[0]);
  assert.deepEqual(configuration.values, values);
  assert.equal(configuration.secretBindings, undefined);
  assert.equal(accessBindingPostRequests(requests, namespace.id).length, 1);
  const [preflight] = pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/validate`);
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
  await setSlackSelection(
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
    await slackSelectionValue(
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
    await setSlackSelection(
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
          await slackSelectionValue(
            savedDialog.getByRole("combobox", {
              name: "Allowed people in direct messages",
              exact: true,
            }),
          ),
          "",
        );
      }
      await setSlackSelection(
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

test("Dedicated Agent creation reuses its saved model Secret reference after provisioning failure", async (t) => {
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

  await page.route(`**/namespaces/${namespace.id}/secrets`, async (route, request) => {
    if (request.method() !== "POST") {
      await route.fallback();
      return;
    }
    // Keep model Secret persistence real while simulating an uncertain provisioning response.
    const response = await route.fetch();
    const saved: SecretWire = (await response.json()).data;
    agent.harnessAuth = { method: "codex_pat", source: saved.ref };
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
  await createModelCredentialSecret(page, "model-secret-value");
  await openAdvancedSettings(page);
  await page.getByLabel("Configuration JSON").fill(JSON.stringify(values, null, 2));
  const firstProvisionResponse = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents/provision` &&
      response.request().method() === "POST",
  );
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
    secretPostRequests(requests, namespace.id).map((request) => request.body),
    [{ name: "Retried Agent model credential", value: "model-secret-value" }],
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
  // Status and the collapsed Runtime details name the Embedded draft path.
  await page
    .getByText(
      "Embedded Agents are saved as drafts. Deploy them from the Agent page after creation.",
    )
    .waitFor();
  assert.equal(
    await page.locator(".launch-runtime > summary").textContent(),
    "Runtime details · Embedded",
  );
  // Slack is simply unavailable for Embedded Agents, not an error.
  const embeddedChannelNote = page.getByText(CHANNELS_NEED_DEDICATED);
  await openCreateTab(page, "channels");
  await embeddedChannelNote.waitFor();
  assert.equal(await embeddedChannelNote.getAttribute("class"), "hint");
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
  const fixture = await createConsoleAppFixture(t, {
    nativeWorkerSupport: "custom-image",
    sandboxDriver: nativeSandboxDriver(),
  });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Template edits", { ready: true });
  const { page, artifacts } = await newPage(t, fixture);
  // This Installation admits only Dedicated OpenClaw (#2670). A server that reports native worker
  // support but not the OpenClaw execution modes leaves both modes selectable, which is how this
  // test reaches both templates.
  await routeInstallationWithoutProvisioning(page, fixture, {
    nativeWorkers: { support: "custom-image" },
  });

  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Create Agent" }).waitFor();
  await useDefaultPreset(page);
  const mode = page.getByLabel("Execution mode");
  const harness = page.getByLabel("Harness", { exact: true });
  await openAdvancedSettings(page);
  const configuration = page.getByLabel("Configuration JSON");
  assert.equal(JSON.parse(await configuration.inputValue()).agents?.defaults?.model, undefined);
  await openCreateTab(page, "basics");
  await page.getByLabel("Agent name").fill("Template initial credential");
  await createModelCredentialSecret(page, "template-edit-key");
  await page.getByRole("button", { name: "Enter model ID manually", exact: true }).click();
  await page.getByLabel("Model ID", { exact: true }).fill("gpt-5.1");
  await page.getByLabel("Model ID", { exact: true }).press("Tab");
  const dedicatedTemplate = JSON.parse(await configuration.inputValue());
  assert.equal(dedicatedTemplate.agents.defaults.model, "codex/gpt-5.1");
  assert.deepEqual(dedicatedTemplate.models.providers.codex.models, [
    { id: "gpt-5.1", name: "gpt-5.1" },
  ]);
  assert.ok(dedicatedTemplate.plugins.entries.codex);

  // Switching to OpenClaw defaults to Embedded; Dedicated is an explicit opt-in.
  await harness.selectOption("openclaw");
  assert.equal(await mode.inputValue(), "embedded");
  const nativeHarnessWarning = page.getByText(
    "Experimental: Dedicated OpenClaw requires a runtime build with native worker-inference support. Released OpenClaw images may not include it yet.",
    { exact: true },
  );
  assert.equal(await nativeHarnessWarning.isHidden(), true);
  await page.locator(".launch-runtime:not([open]) > summary").click();
  await mode.selectOption("dedicated");
  assert.equal(await harness.inputValue(), "openclaw");
  assert.equal(await nativeHarnessWarning.isVisible(), true);

  const nativeDedicatedTemplate = JSON.parse(await configuration.inputValue());
  assert.equal(nativeDedicatedTemplate.agents.defaults.model, "openai/gpt-5.1");
  assert.equal(nativeDedicatedTemplate.plugins?.entries?.codex, undefined);
  assert.equal(nativeDedicatedTemplate.models.providers.openai.models[0].cost.input, 0);
  await page.screenshot({
    path: join(artifacts, "agent-create-native-harness.png"),
    fullPage: true,
  });

  await mode.selectOption("embedded");
  assert.equal(await harness.inputValue(), "openclaw");
  assert.equal(await nativeHarnessWarning.isHidden(), true);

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

  await page.getByLabel("Agent name").fill("Template same provider credential");
  await createModelCredentialSecret(page, "same-provider-replacement-key");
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
  await page.getByLabel("Agent name").fill("Template codex replacement credential");
  await createModelCredentialSecret(page, "replacement-template-key");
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
  assert.equal(await page.getByLabel("API key Secret", { exact: true }).inputValue(), "");
  assert.equal(JSON.parse(await configuration.inputValue()).agents.defaults.model, undefined);
  await page.getByLabel("Agent name").fill("Template returned OpenAI credential");
  await enterManualModel(page, "returned-openai-key", "gpt-returned-model");
  assert.equal(
    JSON.parse(await configuration.inputValue()).agents.defaults.model,
    "codex/gpt-returned-model",
  );
  await page.getByLabel("Agent name").fill("Discarded draft");
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Start over" }).click();
  await useDefaultPreset(page);
  assert.equal(await page.getByLabel("Agent name").inputValue(), "");
  assert.equal(JSON.parse(await configuration.inputValue()).agents?.defaults?.model, undefined);
  assert.equal(await page.getByLabel("API key Secret", { exact: true }).inputValue(), "");
});

test("Agent creation blocks an incompatible fallback after changing provider until the configuration is corrected", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Provider fallback change", { ready: true });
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
  assert.equal(await page.getByLabel("API key Secret", { exact: true }).inputValue(), "");
  await page.getByLabel("Agent name").fill("Anthropic fallback credential");
  await enterManualModel(page, "test-fallback-anthropic-key", "claude-sonnet-4-6");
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
  const agent = await createAgentThroughForm(page, fixture, namespace.id);
  await page.waitForURL((url) => url.pathname === `/console/agents/${agent.id}`);
  assert.equal(agent.executionMode, "embedded");
  const persisted = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
  );
  assert.equal(persisted.data.values.agents.defaults.model, "anthropic/claude-sonnet-4-6");
  assert.equal(pathRequests(requests, "POST", `/namespaces/${namespace.id}/secrets`).length, 2);
  assert.equal(configurationPostRequests(requests, namespace.id).length, 1);
  assert.equal(agentPostRequests(requests, namespace.id).length, 1);
});

test("Agent creation saves native models for dedicated and embedded harnesses", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Starter model", { ready: true });
  const { page } = await newPage(t, fixture);
  // Exercise the supported draft path; dedicated provisioning has separate workflow coverage.
  await routeInstallationWithoutProvisioning(page, fixture, {
    nativeWorkers: { support: "custom-image" },
  });
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);

  for (const [mode, provider, harness, selectedModel] of [
    ["dedicated", "codex", "codex", "gpt-6-astra"],
    ["dedicated", "openai", "openclaw", "gpt-5.6-sol"],
    ["embedded", "openai", "openclaw", "gpt-5.6-luna"],
  ] as const) {
    await page.goto(`${fixture.origin}/console/agents/new?namespace=${namespace.id}`);
    await page.getByRole("heading", { name: "Create Agent" }).waitFor();
    await useDefaultPreset(page);
    await page.getByLabel("Harness", { exact: true }).selectOption(harness);
    if (harness === "openclaw" && mode === "dedicated") {
      await page.locator(".launch-runtime:not([open]) > summary").click();
      await page.getByLabel("Execution mode").selectOption(mode);
    }
    await page.getByLabel("Model", { exact: true }).selectOption(selectedModel);
    await page.getByLabel("Agent name").fill(`${mode}-${selectedModel}`);
    const selectedSecret = await createModelCredentialSecret(
      page,
      `test-${mode}-${selectedModel}-key`,
    );
    assert.ok(selectedSecret, "Expected the created model credential Secret");
    const agent = await createAgentThroughForm(page, fixture, namespace.id);
    assert.equal(agent.executionMode, mode);
    assert.deepEqual(agent.harnessAuth, { method: "api_key", source: selectedSecret.ref });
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
  }
});

test("Create Agent offers browser chat only on an enabled installation and submits an explicit opt-in", async (t) => {
  const fixture = await createConsoleAppFixture(t, {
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
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Native admin create", { ready: true });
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
