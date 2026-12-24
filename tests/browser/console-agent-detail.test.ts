import { openAdvancedSettings, LIVE_BUTTON } from "./console-agents-ui-test-support.ts";
import "./console-agent-detail-deployment.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { syntheticCredentialUrl } from "../fixtures/synthetic-credential-url.mjs";
import type { Locator, Page, Request } from "playwright";
import type { TSchema } from "typebox";
import { IsSchema } from "typebox/schema";
import { Check } from "typebox/value";
import { InMemoryAuditSink } from "../../packages/audit/src/index.ts";
import { OpenClawController } from "../../packages/occ/src/index.ts";
import type { ControllerWorkspaceFileReadRequest } from "../../apps/controller/src/gateway/contracts.ts";
import {
  AgentResponse,
  AgentRevisionResponse,
  AgentRevisionListResponse,
  AgentCallerPermissionsResponse,
  ConfigurationResponse,
  CredentialSourceResponse,
} from "../../packages/contracts/src/api/resources.ts";
import { apiErrorResponse } from "../helpers/api-error-response.ts";
import { createConsoleAppFixture, fileConsoleApp } from "../helpers/console-app.mjs";
import { createReadyComputeDriver } from "../helpers/development.ts";
import {
  persistedDeploymentError,
  accessBindingPostRequests,
  accessibleDescription,
  AGENT_READ,
  apiRequests,
  createSlackSourceConsoleFixture,
  detailUrl,
  expectNoText,
  expectReachableReason,
  expireSessionsWhenSettled,
  hasFocus,
  grantInstallationAdministration,
  holdRequests,
  inViewport,
  login,
  loginThroughForm,
  MEMBER_WRITE,
  nativeValues,
  newPage,
  nextFrames,
  nonAuthWriteRequests,
  pathRequests,
  recordLayoutShifts,
  revealNativeConfiguration,
  revokeAdministratorGrant,
  revokeMemberGrant,
  settlePageRequests,
  statusTone,
  takeLayoutShifts,
  versionChooser,
  waitForChosenVersion,
  waitForEnabled,
  waitForInputValue,
  waitForShownInputValue,
} from "./console-agents-browser-helpers.ts";

import {
  settledFetches,
  trackSettledFetches,
  waitForIdleFetches,
  waitForSettledFetches,
} from "./console-fetch-accounting.ts";
import { createRuntimeAuthFixture } from "./console-agents-runtime-auth-fixture.ts";
import { responseTo } from "./console-action-helpers.ts";
import { createProxyModelFixture } from "./console-proxy-model-fixture.ts";
import { refocus, refocusHeld, tagView, viewTag } from "./console-refocus-helpers.ts";
import {
  withholdPermissionSummary,
  agentStopRequests,
  replyWithDifferentAgentId,
  configurationPatchRequests,
} from "./console-agents-test-support.ts";
import {
  AGENT_DEPLOY_NOT_INCLUDED,
  AGENT_SOURCES_DENIED,
  CONFIGURATION_EDITS_PENDING,
  GENERIC_DENIAL,
  RELOAD_DRAFT_BEFORE_SAVING,
  STOP_CONFIRMATION,
  STOP_REPEAT_CONFIRMATION,
  STOP_REQUESTED,
  STOP_RUNNING_VERSION,
  STOP_STATUS_REFRESH_FAILED,
  STOPPED_NO_VERSION,
  WORKSPACE_FILES_UNAVAILABLE,
  notIncluded,
  stopRefused,
  stopStatusRefreshFailed,
  READ_ONLY_DRAFT_NOTICE,
} from "../helpers/refusal-text.mjs";
import {
  AGENT_CREATE_DENIED,
  CONFIGURATION_UPDATE_DENIED,
  PLUGINS_READ_ONLY,
} from "../helpers/refusal-access.ts";
import { grantRole, liftRestriction, restrict } from "../helpers/iam-grants.ts";
import { importConsoleModule } from "../helpers/console-browser-module.ts";

type ConsoleFixture = Awaited<ReturnType<typeof createConsoleAppFixture>>;

function wireBody<T extends TSchema>(fixture: ConsoleFixture, schema: T, value: unknown) {
  const schemas = Object.fromEntries(
    Object.entries(fixture.app.getSchemas()).map(([id, entry]): [string, TSchema] => {
      assert.ok(IsSchema(entry));
      return [id, entry];
    }),
  );
  assert.ok(Check(schemas, schema, value), "Expected the controller response schema");
  return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function object(value: unknown): Record<string, unknown> {
  assert.ok(isObject(value));
  return value;
}

function text(value: unknown): string {
  assert.ok(typeof value === "string");
  return value;
}

declare global {
  interface Window {
    reloadedText?: (string | null)[];
    __createActionSeen?: boolean;
  }
}

test("Agent credentials replace a saved Credential Source and retain a known binding without discovery read", async (t) => {
  const fixture = await createConsoleAppFixture(t, { dedicatedModelDelivery: () => "direct" });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Harness Source picker", { ready: true });
  const first = await fixture.createStaticSource(
    namespace.id,
    "Original model credential",
    "synthetic-first",
  );
  const replacement = await fixture.createStaticSource(
    namespace.id,
    "Replacement model credential",
    "synthetic-replacement",
  );
  const agent = await fixture.createAgent(
    namespace.id,
    "Harness Picker Agent",
    nativeValues("harness-picker"),
    {
      harnessAuth: { method: "credential_source", sourceId: first.id },
      credentialSources: [{ sourceId: first.id }],
      executionMode: "dedicated",
    },
  );
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  const picker = page.getByLabel("Model credential", { exact: true });
  await picker.selectOption(replacement.id);
  // The save checks the replacement Source itself, rather than treating its readable listing
  // as permission to bind it. A refusal leaves the persisted Agent and staged choice intact.
  const operateDenial = restrict(fixture.policy, "operate", "credential_source", {
    namespaceId: namespace.id,
    resourceId: replacement.id,
  });
  const refused = responseTo(page, "PATCH", fixture.origin + path);
  const save = page.getByRole("button", { name: "Save authentication source", exact: true });
  await save.click();
  assert.equal((await refused).status(), 403);
  assert.deepEqual((await fixture.request("GET", path)).data.harnessAuth, {
    method: "credential_source",
    sourceId: first.id,
  });
  assert.equal(await picker.inputValue(), replacement.id);
  liftRestriction(fixture.policy, operateDenial);
  const saved = responseTo(page, "PATCH", fixture.origin + path);
  await save.click();
  assert.equal((await saved).status(), 200);
  const current = wireBody(fixture, AgentResponse, (await fixture.request("GET", path)).body).data;
  assert.deepEqual(current.harnessAuth, { method: "credential_source", sourceId: replacement.id });
  assert.deepEqual(current.credentialSources, [{ sourceId: replacement.id }]);
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
    0,
  );

  // Source read controls discovery, while an admitted known ID with exact operate remains saveable.
  const denial = restrict(fixture.policy, "read", "credential_source", {
    namespaceId: namespace.id,
  });
  await page.reload();
  await waitForInputValue(picker, replacement.id);
  assert.equal(
    await picker.locator(`option[value="${replacement.id}"]`).textContent(),
    `Current Credential Source · ${replacement.id}`,
  );
  assert.equal(await picker.locator(`option[value="${first.id}"]`).count(), 0);
  const knownSave = responseTo(page, "PATCH", fixture.origin + path);
  await page.getByRole("button", { name: "Save authentication source", exact: true }).click();
  assert.equal((await knownSave).status(), 200);
  liftRestriction(fixture.policy, denial);
});

test("an update-only Agent editor replaces a direct model Source without Create or Installation APIs", async (t) => {
  const fixture = await createConsoleAppFixture(t, { dedicatedModelDelivery: () => "direct" });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Update-only model editor", { ready: true });
  const current = await fixture.createStaticSource(
    namespace.id,
    "Current model key",
    "synthetic-current",
  );
  const replacement = await fixture.createStaticSource(
    namespace.id,
    "Replacement model key",
    "synthetic-replacement",
  );
  const agent = await fixture.createAgent(
    namespace.id,
    "Update-only Agent",
    nativeValues("update-only", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: current.id },
      credentialSources: [{ sourceId: current.id }],
    },
  );
  const editor = await fixture.createNamespaceMember("update-only-model-editor", namespace.id, [
    ...AGENT_READ,
    ["create", "credential_source"],
    ["read", "credential_source"],
  ]);
  grantRole(fixture.policy, editor.principal.id, {
    id: `agent-update-${randomUUID()}`,
    namespaceId: namespace.id,
    permissions: { agent: ["update"] },
    resource: { kind: "agent", id: agent.id },
  });
  for (const source of [current, replacement]) {
    grantRole(fixture.policy, editor.principal.id, {
      id: `source-operate-${randomUUID()}`,
      namespaceId: namespace.id,
      permissions: { credential_source: ["operate"] },
      resource: { kind: "credential_source", id: source.id },
    });
  }
  const session = await fixture.signIn(editor.credentials);
  const capabilityPath = `/namespaces/${namespace.id}/agent-capabilities`;
  assert.equal((await fixture.request("GET", capabilityPath, { session })).status, 403);

  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const permissions = responseTo(page, "GET", fixture.origin + path + "/permissions");
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"),
    editor.credentials,
  );
  const advice = object(object(await (await permissions).json()).data);
  assert.equal(advice.update, true);
  assert.equal(object(advice.modelDelivery).dedicatedModelDelivery, "direct");
  const picker = page.getByLabel("Model credential", { exact: true });
  // Permissions can arrive before the editor mounts. Refocus needs a visible view to hold.
  await waitForShownInputValue(picker, current.id);
  // Returning to the tab revalidates the permission summary, including the placement hint.
  const reread = responseTo(page, "GET", fixture.origin + path + "/permissions");
  await refocusHeld(t, page);
  const refreshed = object(object(await (await reread).json()).data);
  assert.equal(object(refreshed.modelDelivery).dedicatedModelDelivery, "direct");
  assert.equal(await picker.isEnabled(), true);
  await picker.selectOption(replacement.id);
  const save = responseTo(page, "PATCH", fixture.origin + path);
  await page.getByRole("button", { name: "Save authentication source", exact: true }).click();
  assert.equal((await save).status(), 200);
  const saved = (await fixture.request("GET", path)).data;
  assert.deepEqual(saved.harnessAuth, { method: "credential_source", sourceId: replacement.id });
  assert.deepEqual(saved.credentialSources, [{ sourceId: replacement.id }]);

  // A real later revocation must close credential custody as well as the Agent PATCH path.
  await page.getByLabel("Authentication source", { exact: true }).selectOption("api_key");
  await picker.selectOption("new");
  await page.getByLabel("Source name", { exact: true }).fill("Not admitted");
  await page.getByLabel("Credential value", { exact: true }).fill("synthetic-unsent-value");
  const create = page.getByRole("button", { name: "Create Source", exact: true });
  assert.equal(await create.isEnabled(), true);
  const denial = restrict(fixture.policy, "update", "agent", {
    namespaceId: namespace.id,
    resourceId: agent.id,
  });
  const revoked = responseTo(page, "GET", fixture.origin + path + "/permissions");
  await refocusHeld(t, page);
  assert.equal(object(object(await (await revoked).json()).data).update, false);
  assert.equal(await picker.isDisabled(), true);
  await create.waitFor({ state: "hidden" });
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
    0,
  );
  liftRestriction(fixture.policy, denial);
  assert.equal(pathRequests(requests, "GET", capabilityPath).length, 0);
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/validate`).length,
    0,
  );
  assert.equal(
    requests.filter(({ path }) => path === "/installation" || path.startsWith("/installation/"))
      .length,
    0,
  );
});

test("canceling model credential creation clears the key before switching to a PAT", async (t) => {
  const fixture = await createConsoleAppFixture(t, { dedicatedModelDelivery: () => "direct" });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Authentication method switch", { ready: true });
  const first = await fixture.createStaticSource(
    namespace.id,
    "Original model credential",
    "synthetic-first",
  );
  const enrolled = await fixture.request("POST", `/namespaces/${namespace.id}/credential-sources`, {
    body: {
      name: "Saved Codex PAT",
      type: "static",
      secret: "synthetic-pat",
      config: { provider_preset: "codex-pat" },
    },
  });
  assert.equal(enrolled.status, 201);
  const pat = wireBody(fixture, CredentialSourceResponse, enrolled.body).data;
  const agent = await fixture.createAgent(
    namespace.id,
    "Method switch Agent",
    nativeValues("switch", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: first.id },
      credentialSources: [{ sourceId: first.id }],
    },
  );
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  const method = page.getByLabel("Authentication source", { exact: true });
  await method.selectOption("api_key");
  await page.getByLabel("Model credential", { exact: true }).selectOption("new");
  const value = page.getByLabel("Credential value", { exact: true });
  await value.fill("synthetic-api-key-that-must-not-be-reused");
  const oldInput = await value.evaluateHandle((node) => node as HTMLInputElement);

  const modal = page.getByRole("dialog", { name: "Create Credential Source" });
  assert.equal(await modal.getByLabel("Preset or Connection Template").inputValue(), "plain");
  await page.keyboard.press("Escape");
  await modal.waitFor({ state: "detached" });
  // The pending key cannot carry over, and the saved PAT must still be selectable.
  await method.selectOption("codex_pat");
  assert.equal(await oldInput.evaluate((node) => node.value), "");
  const picker = page.getByLabel("Model credential", { exact: true });
  await picker.selectOption("new");
  assert.equal(
    await modal.getByLabel("Preset or Connection Template").inputValue(),
    "model:codex-pat",
  );
  assert.equal(await value.inputValue(), "");
  await modal.getByRole("button", { name: "Cancel" }).click();
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
    0,
  );

  // A create receipt can arrive before this Source is listed. It only applies to its own method.
  await method.selectOption("api_key");
  await picker.selectOption("new");
  // Reopen before the browser delivers the previous dialog's queued close event.
  // The submit button must target the visible form even in that same turn.
  const submitsToOpenDialog = await picker.evaluate((select: HTMLSelectElement) => {
    document.querySelector<HTMLDialogElement>("dialog[open]")!.requestClose();
    select.value = "new";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    const submit = document.querySelector<HTMLButtonElement>("dialog[open] button[type=submit]");
    return submit?.form?.closest("dialog")?.open;
  });
  assert.equal(submitsToOpenDialog, true);
  await modal.getByLabel("Source name").fill("New API key");
  await value.fill("synthetic-new-api-key");
  await modal.getByRole("button", { name: "Create Source", exact: true }).click();
  await modal.waitFor({ state: "detached" });
  assert.match(await picker.inputValue(), /^cs_/);
  await method.selectOption("codex_pat");
  assert.equal(await picker.locator("option:checked").getAttribute("value"), "");
  await picker.selectOption(pat.id);
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const saving = responseTo(page, "PATCH", fixture.origin + path);
  await page.getByRole("button", { name: "Save authentication source", exact: true }).click();
  assert.equal((await saving).status(), 200);
  assert.deepEqual((await fixture.request("GET", path)).data.harnessAuth, {
    method: "credential_source",
    sourceId: pat.id,
  });
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
    1,
  );
});

test("Automation deep link survives sign-in and session expiry", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Automation sign-in return", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Scheduled Agent", nativeValues("cron"));
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const destination = detailUrl(fixture, namespace.id, agent.id, revision.id, "automations");
  const { page } = await newPage(t, fixture);
  const tab = page.getByRole("tab", { name: "Automations", selected: true, exact: true });
  await trackSettledFetches(page);

  await loginThroughForm(page, fixture, destination);
  await page.waitForURL(destination.href, { timeout: 5_000 });
  await tab.waitFor();

  // Expire the actual Console session. The next job-list read must prompt sign-in again.
  await expireSessionsWhenSettled(page, fixture);
  await page.getByRole("button", { name: "Refresh automations", exact: true }).click();
  await page.getByText("Your session has expired").waitFor();
  await page.getByLabel("Email", { exact: true }).fill(fixture.credentials.email);
  await page.getByLabel("Password", { exact: true }).fill(fixture.credentials.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL(destination.href, { timeout: 5_000 });
  await tab.waitFor();
});

test("Automation schedule switch ignores inactive fields", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Automation schedule change", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Scheduled Agent", nativeValues("cron"));
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  const path = `/namespaces/${namespace.id}/agents/${agent.id}/automations`;
  const endpoint = fixture.origin + path;
  // Supply the empty Gateway-backed list so the editor opens. The save still goes to OCC.
  await page.route(
    (url) => url.pathname === path && url.searchParams.has("offset"),
    (route) => route.fulfill({ json: { data: { jobs: [], nextOffset: null } } }),
  );
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, revision.id, "automations"),
  );
  await page.getByRole("button", { name: "New automation", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New automation", exact: true });
  await dialog.getByLabel("Name", { exact: true }).fill("Shift handoff");
  await dialog.getByLabel("Prompt", { exact: true }).fill("Summarize the shift notes.");
  const interval = dialog.getByLabel("Repeat every", { exact: true });
  await interval.fill("-1");
  const schedule = dialog.getByLabel("Schedule", { exact: true });
  await schedule.selectOption("cron");
  await dialog.getByLabel("Cron expression", { exact: true }).fill("0 9 * * 1-5");
  await dialog.getByLabel("Time zone (optional)", { exact: true }).fill("America/New_York");
  await schedule.selectOption("every");
  assert.equal(await interval.inputValue(), "-1", "switching kinds keeps the entered interval");
  const create = dialog.getByRole("button", { name: "Create automation", exact: true });
  await create.click();
  assert.equal(await interval.evaluate((input) => input.matches(":invalid:focus")), true);
  await schedule.selectOption("cron");
  const [request] = await Promise.all([
    page.waitForRequest((request) => request.url() === endpoint && request.method() === "POST", {
      timeout: 5_000,
    }),
    create.click(),
  ]);
  assert.deepEqual(request.postDataJSON(), {
    name: "Shift handoff",
    prompt: "Summarize the shift notes.",
    enabled: true,
    schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "America/New_York" },
  });
  assert.equal((await request.response())?.status(), 503, "no native Gateway is configured here");
});

async function automationBrowser(t: TestContext, timezoneId?: string) {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Automation browser", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Scheduled Agent", nativeValues("cron"));
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(
    t,
    fixture,
    timezoneId === undefined ? {} : { context: { timezoneId } },
  );
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const endpoint = fixture.origin + path + "/automations";
  const listUrl = endpoint + "?offset=0&limit=20";
  async function open() {
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, revision.id, "automations"),
    );
  }
  async function editor() {
    await page.getByRole("button", { name: "New automation", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "New automation", exact: true });
    await dialog.getByLabel("Name", { exact: true }).fill("Shift handoff");
    await dialog.getByLabel("Prompt", { exact: true }).fill("Summarize the shift notes.");
    return {
      dialog,
      create: dialog.getByRole("button", { name: "Create automation", exact: true }),
    };
  }
  return { fixture, namespace, agent, revision, page, path, endpoint, listUrl, open, editor };
}

test("Automation editor rejects a local daylight-saving gap without shifting the time", async (t) => {
  const { page, listUrl, endpoint, open, editor } = await automationBrowser(t, "America/New_York");
  await page.route(listUrl, (route) =>
    route.fulfill({ json: { data: { jobs: [], nextOffset: null } } }),
  );
  await open();
  const { dialog, create } = await editor();
  await dialog.getByLabel("Schedule", { exact: true }).selectOption("at");
  const date = dialog.getByLabel("Date and time", { exact: true });
  await date.fill("2027-03-14T02:30");
  await create.click();
  await dialog
    .getByText("That date and time does not exist in your time zone. Choose another time.")
    .waitFor({ timeout: 5_000 });
  assert.equal(await date.inputValue(), "2027-03-14T02:30");

  await date.fill("2027-03-14T03:30:15.125");
  const [saved] = await Promise.all([responseTo(page, "POST", endpoint), create.click()]);
  assert.deepEqual(saved.request().postDataJSON().schedule, {
    kind: "at",
    at: "2027-03-14T07:30:15.125Z",
  });
  assert.equal(saved.status(), 503, "the fixture does not run a Gateway");
});

test("Automation editor converts decimal intervals to exact safe whole milliseconds", async (t) => {
  const { page, listUrl, endpoint, open, editor } = await automationBrowser(t);
  await page.route(listUrl, (route) =>
    route.fulfill({ json: { data: { jobs: [], nextOffset: null } } }),
  );
  await open();
  const { dialog, create } = await editor();
  const interval = dialog.getByLabel("Repeat every", { exact: true });
  const unit = dialog.getByLabel("Interval unit", { exact: true });
  const error = dialog.getByText("Enter a positive interval in whole milliseconds.", {
    exact: true,
  });
  for (const [value, label] of [
    ["1.0001", "Seconds"],
    ["9007199254740992", "Milliseconds"],
  ] as const) {
    await unit.selectOption({ label });
    await interval.fill(value);
    await create.click();
    await error.waitFor({ timeout: 5_000 });
  }

  await unit.selectOption({ label: "Seconds" });
  await interval.fill("1.001");
  const [saved] = await Promise.all([responseTo(page, "POST", endpoint), create.click()]);
  assert.deepEqual(saved.request().postDataJSON().schedule, { kind: "every", everyMs: 1001 });
  assert.equal(saved.status(), 503, "the fixture does not run a Gateway");
});

test("Automation edit preserves an unchanged name and releases navigation before the list refresh", async (t) => {
  const { page, listUrl, endpoint, open } = await automationBrowser(t);
  const job = {
    id: "handoff-job",
    name: "  Shift handoff  ",
    enabled: true,
    schedule: { kind: "cron", expr: "0 9 * * 1-5" },
    payload: { kind: "agentTurn", message: "Summarize the shift notes." },
    configRevision: "before-edit",
  };
  const nativeJob = {
    ...job,
    id: "native-job",
    name: "Native reminder",
    payload: { kind: "systemEvent", text: "Check the shift notes." },
  };
  const edited = {
    ...job,
    payload: { kind: "agentTurn", message: "Summarize notes and list open follow-ups." },
    configRevision: "after-edit",
  };
  const jobUrl = endpoint + "/" + job.id;
  // The browser executes the actual Console and its edit flow. These replies stand in for the
  // Gateway’s records; the assertions below check what the editor sends and when it lets us leave.
  await page.route(listUrl, (route) =>
    route.fulfill({ json: { data: { jobs: [job, nativeJob], nextOffset: null } } }),
  );
  await page.route(jobUrl, (route) =>
    route.request().method() === "GET" ? route.fulfill({ json: { data: job } }) : route.fallback(),
  );
  await open();
  const nativeRow = page.locator(".automation-row").filter({ hasText: "Native reminder" });
  await nativeRow.getByText("The Console can only edit jobs that run a prompt.").waitFor();
  assert.equal(await nativeRow.getByRole("button", { name: /^Edit/ }).count(), 0);
  await nativeRow.getByRole("button", { name: "Pause Native reminder", exact: true }).waitFor();
  await nativeRow.getByText("0 9 * * 1-5 (Gateway time zone)", { exact: false }).waitFor();

  await page.getByRole("button", { name: "New automation", exact: true }).click();
  const create = page.getByRole("dialog", { name: "New automation", exact: true });
  await create.getByText(/does not send a run notification/).waitFor();
  const unit = create.getByLabel("Interval unit", { exact: true });
  assert.equal(await unit.inputValue(), "60000");
  assert.deepEqual(await unit.getByRole("option").allTextContents(), [
    "Hours",
    "Minutes",
    "Seconds",
    "Milliseconds",
  ]);
  await create.getByLabel("Schedule", { exact: true }).selectOption("at");
  await create.getByText("Choose a future date and time in your browser’s time zone.").waitFor();
  await create.getByRole("button", { name: "Cancel", exact: true }).click();

  await page.getByRole("button", { name: "Edit Shift handoff", exact: true }).click();
  const edit = page.getByRole("dialog", { name: "Edit automation", exact: true });
  await edit.getByText("Leave blank to use the Gateway’s time zone.").waitFor();
  assert.equal(await edit.getByLabel("Name", { exact: true }).inputValue(), job.name);
  await edit.getByLabel("Prompt", { exact: true }).fill(edited.payload.message);
  const saving = await holdRequests(t, page, jobUrl, {
    method: "PATCH",
    once: true,
    fulfill: { json: { data: edited } },
  });
  const reloading = await holdRequests(t, page, listUrl, {
    once: true,
    fulfill: { json: { data: { jobs: [edited, nativeJob], nextOffset: null } } },
  });
  const patch = page.waitForRequest(
    (request) => request.method() === "PATCH" && request.url() === jobUrl,
  );
  await edit.getByRole("button", { name: "Save changes", exact: true }).click();
  await saving.requested;
  await edit.getByText("Saving…", { exact: true }).waitFor();
  assert.deepEqual((await patch).postDataJSON(), {
    prompt: edited.payload.message,
    expectedConfigRevision: job.configRevision,
  });
  saving.release();
  await reloading.requested;
  await page.getByText("Automation updated.", { exact: true }).waitFor();
  await page.getByRole("tab", { name: "Deployment", exact: true }).click({ timeout: 5_000 });
  await page.waitForURL((url) => url.searchParams.get("tab") === "deployment");
  const refreshed = responseTo(page, "GET", listUrl);
  reloading.release();
  assert.equal((await refreshed).status(), 200);
  await page.getByRole("tab", { name: "Deployment", selected: true, exact: true }).waitFor();
});

test("Automation editor blocks a stale retry and saves a new edit after refresh", async (t) => {
  const { fixture, page, listUrl, endpoint, open } = await automationBrowser(t);
  const everyMinutes = (minutes: number) => ({ kind: "every", everyMs: minutes * 60_000 });
  const job = {
    id: "handoff-job",
    name: "Shift handoff",
    enabled: false,
    schedule: everyMinutes(15),
    sessionTarget: "isolated",
    delivery: { mode: "none" },
    payload: { kind: "agentTurn", message: "Summarize the shift notes." },
    configRevision: "original",
  };
  const changed = { ...job, schedule: everyMinutes(30), configRevision: "rescheduled" };
  const renamed = { ...changed, name: "Team handoff", configRevision: "renamed" };
  const jobUrl = endpoint + "/" + job.id;
  const context = page.context();

  // Both Console tabs read the same simulated Gateway record. Only confirmed edits advance it.
  let current = job;
  const ok = (data: unknown) => ({ json: { data, meta: { requestId: `req_${randomUUID()}` } } });
  await context.route(listUrl, (route) =>
    route.fulfill(
      ok({ jobs: [current], total: 1, offset: 0, limit: 20, hasMore: false, nextOffset: null }),
    ),
  );
  await context.route(jobUrl, (route) =>
    route.request().method() === "GET" ? route.fulfill(ok(current)) : route.fallback(),
  );

  const dialog = (tab: Page) => tab.getByRole("dialog", { name: "Edit automation", exact: true });
  const save = (tab: Page) =>
    dialog(tab).getByRole("button", { name: "Save changes", exact: true });
  async function edit(tab: Page) {
    const [read] = await Promise.all([
      responseTo(tab, "GET", jobUrl),
      tab.getByRole("button", { name: "Edit Shift handoff", exact: true }).click(),
    ]);
    assert.equal(read.status(), 200);
    return dialog(tab).getByLabel("Repeat every", { exact: true });
  }

  // Check the browser's actual PATCH before supplying the scripted success or conflict.
  async function submit(tab: Page, body: unknown, next: typeof job | null) {
    const reply = await holdRequests(t, tab, jobUrl, {
      method: "PATCH",
      once: true,
      fulfill: next
        ? ok(next)
        : apiErrorResponse(409, "RESOURCE_CONFLICT", "The native cron job changed."),
    });
    const [patch] = await Promise.all([
      tab.waitForRequest((request) => request.method() === "PATCH" && request.url() === jobUrl),
      save(tab).click(),
    ]);
    await reply.requested;
    assert.deepEqual(patch.postDataJSON(), body);
    if (next) {
      current = next;
    }
    reply.release();
    assert.equal((await patch.response())?.status(), next ? 200 : 409);
  }

  await open();
  const requests = apiRequests(page, fixture.origin);
  const stale = await edit(page);
  await stale.fill("20");

  // Finish the second tab's save and list refresh while the first tab still holds its draft.
  const other = await context.newPage();
  await other.goto(page.url());
  const interval = await edit(other);
  await interval.fill("30");
  await submit(
    other,
    { schedule: changed.schedule, expectedConfigRevision: job.configRevision },
    changed,
  );
  const confirmed = "Every 30 minutes · Paused";
  await other.getByText("Automation updated.", { exact: true }).waitFor();
  await other.getByText(confirmed, { exact: true }).waitFor();

  await submit(
    page,
    { schedule: everyMinutes(20), expectedConfigRevision: job.configRevision },
    null,
  );
  await dialog(page)
    .getByText(
      "The automation changed or was removed. Close this dialog, then refresh automations.",
    )
    .waitFor();
  assert.equal(await save(page).isDisabled(), true);
  await stale.press("Enter");
  await settlePageRequests(page);
  assert.equal(nonAuthWriteRequests(requests).length, 1, "Enter must not resubmit the stale form");

  await dialog(page).getByRole("button", { name: "Cancel", exact: true }).click();
  const [refresh] = await Promise.all([
    responseTo(page, "GET", listUrl),
    page.getByRole("button", { name: "Refresh automations", exact: true }).click(),
  ]);
  assert.equal(refresh.status(), 200);
  await page.getByText(confirmed, { exact: true }).waitFor();
  const reopened = await edit(page);
  assert.equal(await reopened.inputValue(), "30");
  await dialog(page).getByLabel("Name", { exact: true }).fill(renamed.name);
  await settlePageRequests(page);
  assert.equal(nonAuthWriteRequests(requests).length, 1, "Recovery must not replay the old edit");

  await submit(
    page,
    { name: renamed.name, expectedConfigRevision: changed.configRevision },
    renamed,
  );
  await page.getByText("Automation updated.", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Edit Team handoff", exact: true }).waitFor();
  await page.getByText(confirmed, { exact: true }).waitFor();
  await settlePageRequests(page);
  assert.equal(nonAuthWriteRequests(requests).length, 2);
});

test("Mounted Automations retires stale reads and preserves a pending save across runtime changes", async (t) => {
  const { fixture, namespace, agent, revision, page, path, endpoint, listUrl, open, editor } =
    await automationBrowser(t);
  const requests = apiRequests(page, fixture.origin);
  await trackSettledFetches(page);
  const jobs = (name: string) => ({
    json: { data: { jobs: [{ id: "job-1", name, enabled: true }], nextOffset: null } },
  });
  let list = jobs("Old shift job");
  await page.route(listUrl, (route) => route.fulfill(list));
  await open();
  const panel = page.getByRole("region", { name: "Agent automations", exact: true });
  const original = await panel.elementHandle();
  assert.ok(original);
  const refresh = panel.getByRole("button", { name: "Refresh automations", exact: true });
  const newJob = panel.getByRole("button", { name: "New automation", exact: true });
  const stopped = panel.getByText("Start the Agent to manage its automations.", { exact: true });
  await panel.getByText("Old shift job", { exact: true }).waitFor();

  // Hold an answer from the old runtime across another actor's stop request.
  const late = await holdRequests(t, page, listUrl, { once: true, fulfill: list });
  await refresh.click();
  await late.requested;
  assert.equal((await fixture.request("POST", path + "/stop")).status, 202);
  await refocusHeld(t, page);
  await stopped.waitFor({ timeout: 5_000 });
  for (const button of [newJob, refresh]) {
    assert.equal(await button.getAttribute("aria-disabled"), "true");
  }
  late.release();
  await waitForIdleFetches(page);
  assert.equal(await panel.getByText("Old shift job", { exact: true }).count(), 0);

  list = jobs("Current shift job");
  const controller: unknown = fixture.controller;
  assert.ok(controller instanceof OpenClawController);
  assert.ok(
    await controller.transact((unit) =>
      unit.agents.compareAndClearActiveRevision(namespace.id, agent.id, revision.id),
    ),
  );
  const restarted = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  await refocusHeld(t, page);
  await panel.getByText("Current shift job", { exact: true }).waitFor({ timeout: 5_000 });
  assert.equal(await original.evaluate((element) => element.isConnected), true);
  await waitForEnabled(newJob);

  // Refocus starts a revision-list read for an unknown serving version. Open the editor from
  // the still-mounted list, then let the runtime update settle before the write response.
  await fixture.seedActiveAgentRevision(namespace.id, agent.id, restarted.revision.id);
  let admissionRead = true;
  const newer = await holdRequests(
    t,
    page,
    (url) => {
      if (url.pathname !== path + "/revisions") {
        return false;
      }
      if (admissionRead) {
        admissionRead = false;
        return false;
      }
      return true;
    },
    { once: true },
  );
  await refocusHeld(t, page);
  await newer.requested;
  const { dialog, create } = await editor();
  const saving = await holdRequests(t, page, endpoint, {
    method: "POST",
    once: true,
    afterServer: true,
  });
  await create.click();
  assert.equal((await saving.requested)?.status(), 503);
  list = jobs("Replacement shift job");
  newer.release();
  await panel.getByText("Replacement shift job", { exact: true }).waitFor({ timeout: 5_000 });
  await dialog.getByText("Saving…", { exact: true }).waitFor();
  saving.release();
  await dialog.getByText("Could not save automation", { exact: true }).waitFor();
  assert.equal(await create.isDisabled(), true);
  assert.equal(pathRequests(requests, "POST", path + "/automations").length, 1);
});

test("session expiry clears an unsent model credential value without creating a Source", async (t) => {
  const fixture = await createConsoleAppFixture(t, { dedicatedModelDelivery: () => "direct" });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Source session expiry", { ready: true });
  const first = await fixture.createStaticSource(
    namespace.id,
    "Saved credential",
    "synthetic-saved",
  );
  const agent = await fixture.createAgent(
    namespace.id,
    "Expiring Source Agent",
    nativeValues("expiry", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: first.id },
      credentialSources: [{ sourceId: first.id }],
    },
  );
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const requests = apiRequests(page, fixture.origin);
  const path = `/namespaces/${namespace.id}/credential-sources`;
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  await page.getByLabel("Authentication source", { exact: true }).selectOption("api_key");
  await page.getByLabel("Model credential", { exact: true }).selectOption("new");
  const field = page.getByLabel("Credential value", { exact: true });
  await field.fill("synthetic-unsent-value");
  const input = await field.evaluateHandle((node) => node as HTMLInputElement);
  await expireSessionsWhenSettled(page, fixture);
  await refocus(page);
  await page.getByText("Your session has expired").waitFor();
  assert.equal(await input.evaluate((node) => node.value), "");
  assert.equal(pathRequests(requests, "POST", path).length, 0);
});

test("the Agent Network proxy editor sends a Source reference and refuses URL credentials", async (t) => {
  const { fixture, namespace } = await createSlackSourceConsoleFixture(t, "Network proxy editor");
  const agent = await fixture.createAgent(
    namespace.id,
    "Proxy editor Agent",
    nativeValues("proxy-editor"),
  );
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const input = page.getByLabel("Network proxy URL");
  await input.waitFor();
  const help = await accessibleDescription(input);
  assert.ok(help.includes("Gateway channel traffic"));

  // A narrow window and enlarged text must leave the full format example readable.
  const viewport = page.viewportSize();
  assert.ok(viewport);
  await page.setViewportSize({ width: 360, height: 844 });
  const example = await page
    .getByText(/^For Basic authentication, select a Credential Source/)
    .evaluate((hint) => {
      const fontSize = hint.style.fontSize;
      hint.style.fontSize = "24px";
      const selection = hint.ownerDocument.getSelection();
      selection?.selectAllChildren(hint);
      const root = hint.ownerDocument.documentElement;
      const result = {
        selected: selection?.toString(),
        hintWidth: hint.clientWidth,
        textWidth: hint.scrollWidth,
        pageWidth: root.scrollWidth,
        viewportWidth: root.clientWidth,
      };
      selection?.removeAllRanges();
      hint.style.fontSize = fontSize;
      return result;
    });
  await page.setViewportSize(viewport);
  assert.ok(example.selected?.includes("Basic <base64(username:password)>"));
  assert.ok(
    example.hintWidth > 0 && example.textWidth <= example.hintWidth,
    JSON.stringify(example),
  );
  assert.ok(example.pageWidth <= example.viewportWidth, JSON.stringify(example));

  const password = randomUUID();
  const unsafe = syntheticCredentialUrl({
    protocol: "https",
    username: "proxy-user",
    password,
    host: "proxy.example",
  });

  // A URL can contain a password before server validation runs. The browser must refuse it locally.
  await input.fill(unsafe);
  await page.getByRole("button", { name: "Save Network proxy for next deployment" }).press("Enter");
  const message = "Use an HTTP or HTTPS proxy endpoint without credentials.";
  const error = page.getByRole("status").filter({ hasText: message });
  await error.waitFor();
  assert.equal(await hasFocus(input), true);
  assert.equal(
    requests.some(
      ({ method, path }) =>
        method === "PATCH" && path === `/namespaces/${namespace.id}/agents/${agent.id}`,
    ),
    false,
  );
  assert.equal(await accessibleDescription(input), `${message} ${help}`);
  assert.equal(await input.getAttribute("aria-invalid"), "true");
  const nativeError = () =>
    input.evaluate((field: HTMLInputElement) => [
      field.validity.customError,
      field.validationMessage,
    ]);
  assert.deepEqual(await nativeError(), [true, message]);

  await input.fill("https://proxy.example:8443");
  await error.waitFor({ state: "hidden" });
  assert.equal(await accessibleDescription(input), help);
  assert.equal(await input.getAttribute("aria-invalid"), null);
  assert.deepEqual(await nativeError(), [false, ""]);

  const picker = page.getByLabel("Proxy credential", { exact: true });
  const sourcesPath = `/namespaces/${namespace.id}/credential-sources`;
  // Opening the draft and editing the endpoint do not discover unrelated credentials.
  assert.ok(!requests.some(({ method, path }) => method === "GET" && path === sourcesPath));
  // A member can create and operate on a known Source without discovering any Sources.
  const denial = restrict(fixture.policy, "read", "credential_source", {
    namespaceId: namespace.id,
  });
  const listing = responseTo(page, "GET", fixture.origin + sourcesPath);
  await picker.focus();
  const listed = await listing;
  assert.equal(listed.status(), 200);
  assert.deepEqual((await listed.json()).data, []);
  await page.getByRole("button", { name: "Refresh proxy credential list", exact: true }).waitFor();
  await picker.selectOption("new");
  await page.getByLabel("Source name").fill("Proxy Basic authentication");
  const credential = `Basic ${Buffer.from(`proxy-user:${password}`).toString("base64")}`;
  await page.getByLabel("Credential value").fill(credential);
  // The pending response will select the created Source. Keep the editor locked until then.
  const enrollment = await holdRequests(t, page, fixture.origin + sourcesPath, {
    method: "POST",
    afterServer: true,
    once: true,
  });
  await page.getByRole("button", { name: "Create Source", exact: true }).click();
  await enrollment.requested;
  assert.equal(await picker.isDisabled(), true);
  enrollment.release();
  await page.getByText(/^Credential Source created:/).waitFor();
  assert.doesNotMatch(
    await page.locator("#agent-network-proxy-credential-status").innerText(),
    /Listing confirms read access/,
  );
  liftRestriction(fixture.policy, denial);
  assert.equal(await picker.isEnabled(), true);
  const sourceId = await picker.inputValue();
  assert.match(sourceId, /^cs_/);
  assert.equal(await page.locator("#credential-source-value").count(), 0);

  // Inspect the request the Console sends. The enforcing Kubernetes lane covers proxy admission.
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const saving = page.waitForRequest(
    (request) => request.method() === "PATCH" && request.url().endsWith(agentPath),
  );
  await page.getByRole("button", { name: "Save Network proxy for next deployment" }).click();
  assert.deepEqual((await saving).postDataJSON(), {
    networkProxy: { url: "https://proxy.example:8443", credentialSourceId: sourceId },
  });
  assert.equal(pathRequests(requests, "POST", `/namespaces/${namespace.id}/secrets`).length, 0);
});

// Proxy placement still needs an explicit exact Source grant to the Agent principal. The
// TokenService and IAM routes use the selected production Drivers; Kubernetes and the Gateway
// client are fixtures, so these cases do not establish a running proxy or a model turn.
async function proxyHarnessFixture(t: TestContext, name: string, stateOwnedIAM = false) {
  const { fixture, namespace } = await createProxyModelFixture(t, name, { stateOwnedIAM });
  async function enroll(name: string) {
    const result = await fixture.request("POST", `/namespaces/${namespace.id}/credential-sources`, {
      body: {
        name,
        type: "static",
        secret: "synthetic-model-value",
        config: { provider_preset: "openai" },
      },
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return wireBody(fixture, CredentialSourceResponse, result.body).data;
  }
  async function createAgent(name: string, source: Awaited<ReturnType<typeof enroll>>) {
    return fixture.createAgent(namespace.id, name, nativeValues(name), {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: source.id },
      credentialSources: [{ sourceId: source.id }],
    });
  }
  return { fixture, namespace, enroll, createAgent };
}

const HARNESS_GRANT_REFUSED =
  "Authentication source saved, but the request to grant this Agent access to the selected credential source was refused. Retry credential access or reload the authentication source. Deployment checks Credential Source access. If the Agent lacks access, ask an Installation administrator to grant it.";
const HARNESS_GRANT_MISSING =
  "This Agent lacks access to its authentication Credential Source. Deployment checks Credential Source access. If the Agent lacks access, ask an Installation administrator to grant it. Select Save authentication source to grant access now.";
const HARNESS_SAVED_FOR_MEMBER =
  "Authentication source saved. Deployment checks Credential Source access. If the Agent lacks access, ask an Installation administrator to grant it.";

test("Proxy authentication retains the saved Source after a grant refusal and retries only the exact access grant", async (t) => {
  const { fixture, namespace, enroll, createAgent } = await proxyHarnessFixture(
    t,
    "Proxy grant retry",
  );
  const first = await enroll("Original proxy credential");
  const replacement = await enroll("Replacement proxy credential");
  const agent = await createAgent("Proxy grant Agent", first);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const iamPath = `/namespaces/${namespace.id}/iam/access-bindings`;
  await page.route(fixture.origin + iamPath, (route) =>
    route.request().method() === "POST"
      ? route.fulfill(
          apiErrorResponse(403, "FORBIDDEN", "masked IAM denial", {
            requestId: "req_00000000-0000-4000-8000-000000000633",
          }),
        )
      : route.continue(),
  );
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  await page.getByLabel("Model credential", { exact: true }).selectOption(replacement.id);
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const saved = responseTo(page, "PATCH", fixture.origin + path);
  await page.getByRole("button", { name: "Save authentication source", exact: true }).click();
  assert.equal((await saved).status(), 200);
  const warning = page.getByRole("alert").filter({
    hasText: `${HARNESS_GRANT_REFUSED} Request ID: req_00000000-0000-4000-8000-000000000633`,
  });
  await warning.waitFor();
  assert.deepEqual(await statusTone(warning), {
    className: "status",
    tone: "warning",
    role: "alert",
  });
  assert.equal(await hasFocus(warning), true);
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByRole("tab", { name: "Credentials", exact: true }).click();
  const keptWarning = page.getByRole("alert").filter({ hasText: HARNESS_GRANT_REFUSED });
  await keptWarning.waitFor();
  assert.deepEqual(await statusTone(keptWarning), {
    className: "status",
    tone: "warning",
    role: "alert",
  });
  assert.deepEqual((await fixture.request("GET", path)).data.harnessAuth, {
    method: "credential_source",
    sourceId: replacement.id,
  });
  assert.deepEqual(
    accessBindingPostRequests(requests, namespace.id).map(({ body }) => {
      const { subjectId, resourceKind, resourceId } = object(body);
      return [subjectId, resourceKind, resourceId];
    }),
    [[agent.servicePrincipalId, "credential_source", replacement.id]],
  );
  assert.equal(await page.getByRole("button", { name: "Deploy new version" }).isDisabled(), true);

  // Retrying an already saved Source checks the Agent, then retries IAM; it must not patch the
  // Agent or enroll a second credential.
  requests.length = 0;
  const retryRefusal = responseTo(page, "POST", fixture.origin + iamPath);
  await page.getByRole("button", { name: "Retry credential access", exact: true }).click();
  assert.equal((await retryRefusal).status(), 403);
  await waitForEnabled(page.getByRole("button", { name: "Retry credential access", exact: true }));
  assert.equal(pathRequests(requests, "PATCH", path).length, 0);
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
    0,
  );

  // A denied retry read must retain the truthful save receipt but discard protected Agent metadata.
  const restriction = restrict(fixture.policy, "read", "agent", { resourceId: agent.id });
  requests.length = 0;
  const refused = responseTo(page, "GET", fixture.origin + path);
  await page.getByRole("button", { name: "Retry credential access", exact: true }).click();
  assert.equal((await refused).status(), 403);
  await page
    .getByText(
      "Authentication source saved. Could not read the Agent before retrying credential access. No access grant was sent.",
      { exact: true },
    )
    .waitFor();
  assert.deepEqual(nonAuthWriteRequests(requests), []);
  assert.equal((await page.content()).includes(replacement.name), false);
  liftRestriction(fixture.policy, restriction);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.unroute(fixture.origin + iamPath);
  requests.length = 0;
  // Freshly opening the saved Source offers the grant step without reenrolling it.
  await page.getByRole("button", { name: "Save authentication source", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Authentication source saved." }).waitFor();
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
    0,
  );
  assert.deepEqual(
    accessBindingPostRequests(requests, namespace.id).map(({ body }) => object(body).resourceId),
    [replacement.id],
  );
});

test("a Proxy member saves a Source without probing IAM; an administrator can grant exact Agent access", async (t) => {
  const { fixture, namespace, enroll, createAgent } = await proxyHarnessFixture(
    t,
    "Proxy member grant",
  );
  const first = await enroll("Original member credential");
  const replacement = await enroll("Member credential");
  const agent = await createAgent("Member Harness Agent", first);
  const writer = await fixture.createNamespaceMember("member-write", namespace.id, [
    ...MEMBER_WRITE.filter(([, kind]) => kind !== "credential_source"),
    ["read", "credential_source"],
    ["operate", "credential_source"],
  ]);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"),
    writer.credentials,
  );
  await page.getByLabel("Model credential", { exact: true }).selectOption(replacement.id);
  await page.getByRole("button", { name: "Save authentication source", exact: true }).click();
  await page.getByText(HARNESS_SAVED_FOR_MEMBER, { exact: true }).waitFor();
  assert.deepEqual(
    requests.filter(({ path }) => path.includes("/iam/")),
    [],
  );
  assert.equal(await page.getByRole("button", { name: "Retry credential access" }).count(), 0);
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  assert.deepEqual((await fixture.request("GET", path)).data.harnessAuth, {
    method: "credential_source",
    sourceId: replacement.id,
  });

  const { page: admin } = await newPage(t, fixture);
  const adminRequests = apiRequests(admin, fixture.origin);
  await login(admin, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  await admin.getByText(HARNESS_GRANT_MISSING, { exact: true }).waitFor();
  await admin.getByRole("button", { name: "Save authentication source", exact: true }).click();
  await admin.getByRole("status").filter({ hasText: "Authentication source saved." }).waitFor();
  assert.deepEqual(
    accessBindingPostRequests(adminRequests, namespace.id).map(({ body }) => {
      const { subjectId, resourceKind, resourceId } = object(body);
      return [subjectId, resourceKind, resourceId];
    }),
    [[agent.servicePrincipalId, "credential_source", replacement.id]],
  );
});

test("Credentials refreshes the missing Source grant warning when Deploy is revoked", async (t) => {
  const { fixture, namespace, enroll, createAgent } = await proxyHarnessFixture(
    t,
    "Deploy advice",
    true,
  );
  const source = await enroll("Saved model");
  const agent = await createAgent("Deploy advice", source);
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  const warning = page.getByText(
    /^This Agent lacks access to its authentication Credential Source/,
  );
  await warning.filter({ hasText: "Deployment grants this Agent access" }).waitFor();

  // Returning to the window rechecks Deploy while the same reader can still edit the Source.
  t.after(revokeAdministratorGrant(fixture, ["deploy", "agent"]));
  const refreshed = responseTo(
    page,
    "GET",
    fixture.origin + `/namespaces/${namespace.id}/agents/${agent.id}/permissions`,
  );
  await refocus(page);
  const { data } = wireBody(
    fixture,
    AgentCallerPermissionsResponse,
    await (await refreshed).json(),
  );
  assert.equal(data.deploy, false);
  assert.equal(data.update, true);
  await warning.filter({ hasText: "Ask someone who can deploy this Agent" }).waitFor();
});

test("Credentials refreshes the failed grant receipt when Deploy is revoked", async (t) => {
  const { fixture, namespace, enroll, createAgent } = await proxyHarnessFixture(
    t,
    "Grant receipt",
    true,
  );
  const original = await enroll("Original model");
  const replacement = await enroll("Replacement model");
  const agent = await createAgent("Grant receipt", original);
  const { page } = await newPage(t, fixture);
  const grantPath = fixture.origin + `/namespaces/${namespace.id}/iam/access-bindings`;
  const requestId = "req_00000000-0000-4000-8000-000000000633";
  // Only the follow-up grant fails. The Agent PATCH and permission refresh use the real routes.
  await page.route(grantPath, (route) =>
    route.request().method() === "POST"
      ? route.fulfill(apiErrorResponse(403, "FORBIDDEN", "Grant denied", { requestId }))
      : route.continue(),
  );
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  await page.getByLabel("Model credential", { exact: true }).selectOption(replacement.id);
  await page.getByRole("button", { name: "Save authentication source", exact: true }).click();
  const receipt = page.getByRole("alert").filter({ hasText: requestId });
  await receipt.filter({ hasText: "Deployment grants this Agent access" }).waitFor();
  t.after(revokeAdministratorGrant(fixture, ["deploy", "agent"]));
  await refocus(page);
  await receipt
    .filter({ hasText: "Ask someone who can deploy this Agent" })
    .waitFor({ timeout: 5000 });
  assert.match(
    await receipt.innerText(),
    /Retry credential access or reload the authentication source/,
  );
  await waitForEnabled(page.getByRole("button", { name: "Retry credential access", exact: true }));
  await waitForEnabled(
    page.getByRole("button", { name: "Reload authentication source", exact: true }),
  );
});

test("the Proxy missing-grant warning follows the saved Source across tab and selection changes", async (t) => {
  const { fixture, namespace, enroll, createAgent } = await proxyHarnessFixture(
    t,
    "Proxy parked grant",
  );
  const saved = await enroll("Saved proxy credential");
  const other = await enroll("Other proxy credential");
  const agent = await createAgent("Parked Grant Agent", saved);
  const account = await fixture.createNamespaceMember(
    "parked-source-administrator",
    namespace.id,
    AGENT_READ,
  );
  const revoke = grantInstallationAdministration(fixture, account.principal);
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const held = await holdRequests(t, page, `**/namespaces/${namespace.id}/iam/**`);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"),
    account.credentials,
  );
  await held.requested;
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  const deploy = page.getByRole("button", { name: "Deploy new version" });
  await waitForEnabled(deploy);
  const deployWarning = page
    .locator(".agent-draft-actions .card-actions")
    .getByText(
      "This Agent lacks access to its authentication Credential Source. Ask an Installation administrator to grant access before deploying.",
      { exact: true },
    );
  assert.equal(await deployWarning.count(), 0);
  held.release();
  await waitForIdleFetches(page);
  await deployWarning.waitFor({ timeout: 5000 });
  await waitForEnabled(deploy);
  await page.getByRole("tab", { name: "Credentials", exact: true }).click();
  await page.getByText(HARNESS_GRANT_MISSING, { exact: true }).waitFor();
  const picker = page.getByLabel("Model credential", { exact: true });
  await picker.selectOption(other.id);
  await expectNoText(page, HARNESS_GRANT_MISSING, () => picker.inputValue());
  await picker.selectOption(saved.id);
  await page.getByText(HARNESS_GRANT_MISSING, { exact: true }).waitFor();
  const save = page.getByRole("button", { name: "Save authentication source", exact: true });
  await waitForEnabled(save);

  // After administration and Agent update are revoked, this reader cannot refresh IAM.
  // The rebuilt card must report current authority rather than carry an unverified grant claim.
  await waitForIdleFetches(page);
  revoke();
  // Access was visible under the prior permission answer. The real IAM route refuses this read
  // after revocation, and the Console must discard the unverified missing-grant claim.
  const bindingsRead = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === `/namespaces/${namespace.id}/iam/access-bindings`,
  );
  await page.getByRole("tab", { name: "Access", exact: true }).click();
  assert.equal((await bindingsRead).status(), 403);
  await page.getByRole("tab", { name: "Configuration", selected: true }).waitFor();
  await page.getByRole("tab", { name: "Credentials", exact: true }).click();
  const updateDenied =
    "Your access does not include saving these settings. Ask an Installation administrator for Agent update on this Agent.";
  await page.getByText(updateDenied, { exact: true }).waitFor();
  assert.equal(await page.getByText(HARNESS_GRANT_MISSING, { exact: true }).count(), 0);
  assert.equal(await save.isDisabled(), true);
  assert.equal(await deployWarning.count(), 0);
});

test("a refused Proxy grant read does not falsely hold Deploy", async (t) => {
  const { fixture, namespace, enroll, createAgent } = await proxyHarnessFixture(
    t,
    "Unread proxy grant",
  );
  const source = await enroll("Ungranted proxy credential");
  const agent = await createAgent("Unread Grant Agent", source);
  const { page } = await newPage(t, fixture);
  const roles = `${fixture.origin}/namespaces/${namespace.id}/iam/roles`;
  await page.route(roles, (route) =>
    route.fulfill(apiErrorResponse(403, "FORBIDDEN", "Access denied.")),
  );
  const refused = responseTo(page, "GET", roles);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  assert.equal((await refused).status(), 403);
  await settlePageRequests(page);
  await waitForEnabled(page.getByRole("button", { name: "Deploy new version" }));
  assert.equal(await page.getByText(HARNESS_GRANT_MISSING, { exact: true }).count(), 0);
});

const configurationFocusApp = fileConsoleApp();

test("Returning from Plugins preserves the reading position of a Configuration selection", async (t) => {
  const fixture = await configurationFocusApp(t);
  const namespace = await fixture.createNamespace("Reading position", { ready: true });
  const agent = await fixture.createAgent(
    namespace.id,
    "Reading position Agent",
    nativeValues("base"),
  );
  const { page } = await newPage(t, fixture);
  await page.setViewportSize({ width: 540, height: 900 });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  await openAdvancedSettings(page);
  const editor = page.getByLabel("Configuration JSON", { exact: true });
  const marker = "here";
  const trailingLines = Array<string>(24).fill("trailing line");
  const draft = JSON.stringify(
    { notes: ["Plan details ".repeat(72), marker, ...trailingLines] },
    null,
    2,
  );
  await editor.fill(draft);
  await page.keyboard.press("Control+End");
  // Move past the closing object, the closing array, and its trailing entries.
  for (let i = 0; i < trailingLines.length + 2; i++) {
    await page.keyboard.press("ArrowUp");
  }
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  for (let i = 0; i < marker.length; i++) {
    await page.keyboard.press("Shift+ArrowLeft");
  }

  const position = () =>
    editor.evaluate((node) => {
      if (!(node instanceof HTMLTextAreaElement)) {
        throw new Error("Configuration JSON must be a textarea");
      }
      return {
        selection: [node.selectionStart, node.selectionEnd, node.selectionDirection],
        scroll: node.scrollTop,
        maxScroll: node.scrollHeight - node.clientHeight,
      };
    });
  const before = await position();
  const start = draft.lastIndexOf(marker);
  assert.deepEqual(before.selection, [start, start + marker.length, "backward"]);
  assert.ok(before.scroll > 0 && before.scroll < before.maxScroll);

  const configuration = page.getByRole("tab", { name: "Configuration", exact: true });
  for (const widen of [false, true]) {
    await page.getByRole("tab", { name: "Plugins", exact: true }).click();
    await editor.waitFor({ state: "hidden" });
    if (widen) {
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    await configuration.click();
    await editor.waitFor();
    assert.ok(await hasFocus(configuration));
    const returned = await position();
    if (widen) {
      // The shorter wrapped entry now puts the selection on the first screen.
      assert.ok(returned.maxScroll < before.maxScroll);
      assert.deepEqual(returned.selection, before.selection);
      assert.equal(returned.scroll, 0);
    } else {
      assert.deepEqual(returned, before);
    }
    for (let i = 0; i < 20 && !(await hasFocus(editor)); i++) {
      await page.keyboard.press("Tab");
    }
    await nextFrames(page);
    assert.ok(await hasFocus(editor));
    assert.deepEqual(await position(), returned);
  }
  await page.keyboard.type("X");
  assert.equal(
    await editor.inputValue(),
    draft.slice(0, start) + "X" + draft.slice(start + marker.length),
  );

  // Select at the end, then wheel away without changing the selection.
  const edited = await editor.inputValue();
  await page.keyboard.press("Control+End");
  await page.keyboard.press("Shift+ArrowLeft");
  await editor.hover();
  assert.ok((await position()).scroll > 0);
  await page.mouse.wheel(0, -2000);
  await page.waitForFunction(
    () => document.querySelector<HTMLTextAreaElement>("#configuration-json")?.scrollTop === 0,
  );
  await page.keyboard.press("Shift+Tab");
  await configuration.hover();
  await page.mouse.wheel(0, -20000);
  await page.waitForFunction(() => window.scrollY === 0);
  await nextFrames(page);
  assert.ok(!(await hasFocus(editor)));
  assert.equal((await position()).scroll, 0);
  assert.ok(await editor.evaluate((node) => node.getBoundingClientRect().top >= innerHeight));

  await page.keyboard.press("Tab");
  await nextFrames(page);
  assert.ok(await hasFocus(editor));
  assert.equal(await editor.inputValue(), edited);
  assert.deepEqual((await position()).selection, [edited.length - 1, edited.length, "backward"]);
  assert.ok(
    await inViewport(editor),
    "Tab should reveal the focused Configuration JSON editor before typing",
  );
  await page.keyboard.type("Y");
  assert.equal(await editor.inputValue(), edited.slice(0, -1) + "Y");
});

test("Returning from v1 resumes typing at the active end of an unsaved Configuration selection", async (t) => {
  const fixture = await configurationFocusApp(t);
  const namespace = await fixture.createNamespace("Draft caret", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Draft caret Agent", nativeValues("v1"));
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const requests = apiRequests(page, fixture.origin);
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  await openAdvancedSettings(page);
  const editor = page.getByLabel("Configuration JSON", { exact: true });
  const notes = JSON.stringify(Array<string>(60).fill("note"), null, 2);
  const draft = `{ "notes": ${notes},\n"note": "first draft here" }`;
  const start = draft.indexOf("draft");
  await editor.fill(draft);
  // Moving the selection after the last edit changes where typing should resume.
  await editor.evaluate((node, offset) => {
    if (!(node instanceof HTMLTextAreaElement)) {
      throw new Error("Configuration JSON must be a textarea");
    }
    node.setSelectionRange(offset, offset + "draft".length, "backward");
  }, start);

  const chooser = versionChooser(page);
  await chooser.selectOption(revision.id);
  await editor.waitFor({ state: "detached" });
  await waitForChosenVersion(page, 1);
  await chooser.selectOption("draft");
  await editor.waitFor();
  await nextFrames(page);
  assert.ok(await hasFocus(page.getByRole("heading", { level: 1 })));
  for (let i = 0; i < 20 && !(await hasFocus(editor)); i++) {
    await page.keyboard.press("Tab");
  }
  assert.ok(await hasFocus(editor));
  assert.equal(await editor.inputValue(), draft);
  const range = await editor.evaluate((node) => {
    if (!(node instanceof HTMLTextAreaElement)) {
      throw new Error("Configuration JSON must be a textarea");
    }
    return [node.selectionStart, node.selectionEnd];
  });
  assert.deepEqual(range, [start, start]);
  await page.keyboard.type("X");
  assert.equal(await editor.inputValue(), draft.replace("draft", "Xdraft"));

  // Refocusing the rebuilt editor must respect a new, deliberate selection.
  await page.keyboard.press("Shift+ArrowLeft");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  assert.ok(await hasFocus(editor));
  await page.keyboard.type("Y");
  assert.equal(await editor.inputValue(), draft.replace("draft", "Ydraft"));

  // The direct action must reveal the caret before typing scrolls it into view.
  await chooser.selectOption(revision.id);
  await editor.waitFor({ state: "detached" });
  await waitForChosenVersion(page, 1);
  await page
    .getByRole("button", { name: "Edit current Configuration", exact: true })
    .press("Enter");
  await editor.waitFor();
  await nextFrames(page);
  assert.ok(await hasFocus(editor));
  const returned = await editor.evaluate((node) => {
    if (!(node instanceof HTMLTextAreaElement)) {
      throw new Error("Configuration JSON must be a textarea");
    }
    // The insertion point is on the last short line, just above the bottom padding.
    const style = getComputedStyle(node);
    const top = node.getBoundingClientRect().top + node.clientTop;
    const lineBottom = top + node.scrollHeight - node.scrollTop - parseFloat(style.paddingBottom);
    return {
      selection: [node.selectionStart, node.selectionEnd],
      lineTop: lineBottom - parseFloat(style.lineHeight),
      lineBottom,
      visibleTop: Math.max(top, 0),
      visibleBottom: Math.min(top + node.clientHeight, window.innerHeight),
    };
  });
  assert.deepEqual(returned.selection, [start + 1, start + 1]);
  assert.ok(
    returned.lineTop >= returned.visibleTop && returned.lineBottom <= returned.visibleBottom,
    `Restored caret line must be visible: ${JSON.stringify(returned)}`,
  );
  await page.keyboard.type("Z");
  assert.equal(await editor.inputValue(), draft.replace("draft", "YZdraft"));
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

for (const [focus, refocus] of [
  ["status", false],
  ["editor", false],
  ["navigation", false],
  ["status", true],
  ["navigation", true],
] as const) {
  const when = refocus ? " during a tab return" : "";
  test(`Configuration save conflict preserves ${focus} focus${when}`, async (t) => {
    const fixture = await configurationFocusApp(t);
    const namespace = await fixture.createNamespace(`Conflict ${focus}${when}`, { ready: true });
    const agent = await fixture.createAgent(
      namespace.id,
      "Conflict focus Agent",
      nativeValues("base"),
    );
    const { page } = await newPage(t, fixture);
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
    );
    await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
    await openAdvancedSettings(page);
    const editor = page.getByLabel("Configuration JSON", { exact: true });
    const draft = JSON.stringify(nativeValues("local draft"), null, 2);
    await editor.fill(draft);
    const path = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
    const url = new URL(path, fixture.origin).href;
    const held = await holdRequests(t, page, url, { method: "PATCH", once: true });
    const save = page.getByRole("button", { name: "Save Configuration", exact: true });
    await waitForEnabled(save);
    await save.focus();
    await page.keyboard.press("Enter");
    await held.requested;
    assert.equal(await hasFocus(page.getByText("Checking Configuration…", { exact: true })), true);
    const navigation = page.getByRole("link", { name: "Agents", exact: true });
    if (focus === "editor") {
      // Read-only JSON must still support keyboard selection while the write is pending.
      await editor.click();
      await editor.press("ControlOrMeta+a");
    } else if (focus === "navigation" && !refocus) {
      await navigation.focus();
    }
    const selection = () =>
      editor.evaluate((node) => {
        if (!(node instanceof HTMLTextAreaElement)) {
          throw new Error("Configuration JSON must be a textarea");
        }
        return [node.selectionStart, node.selectionEnd, node.selectionDirection];
      });
    const selected = await selection();
    if (focus === "editor") {
      assert.deepEqual(selected.slice(0, 2), [0, draft.length]);
    }
    const scroll = await page.evaluate(() => [scrollX, scrollY]);
    // A real concurrent write wins after preflight, before the held PATCH reaches OCC.
    await fixture.updateConfiguration(
      namespace.id,
      agent.configurationId,
      nativeValues("concurrent edit"),
    );
    const before = await fixture.request("GET", path);
    assert.equal(before.status, 200);
    const releaseConflict = async () => {
      const response = responseTo(page, "PATCH", url);
      held.release();
      assert.equal((await response).status(), 409);
      // The alert's DOM updates while the inert view is absent from the accessibility tree.
      await page.locator('#configuration-editor-feedback[role="alert"]').waitFor();
    };
    if (refocus) {
      await tagView(page);
      const session = responseTo(page, "GET", `${fixture.origin}/api/auth/session`);
      await refocusHeld(t, page, async () => {
        if (focus === "navigation") {
          await navigation.focus();
          assert.equal(await hasFocus(navigation), true);
          // A later blur must not give the save permission to reclaim focus.
          await navigation.blur();
        }
        await releaseConflict();
      });
      assert.equal((await session).status(), 200);
      assert.equal(await viewTag(page), "kept");
    } else {
      await releaseConflict();
    }
    const reload = page.getByRole("button", { name: "Reload draft", exact: true });
    await reload.waitFor();
    const alert = page.getByRole("alert").filter({ hasText: RELOAD_DRAFT_BEFORE_SAVING });
    await alert.waitFor();
    assert.equal(await editor.inputValue(), draft);
    assert.equal(await editor.getAttribute("readonly"), "");
    assert.equal(await save.isDisabled(), true);
    const after = await fixture.request("GET", path);
    assert.equal(after.status, 200);
    assert.deepEqual(after.data, before.data);
    assert.deepEqual(after.data.values, nativeValues("concurrent edit"));
    if (focus === "status") {
      assert.equal(await reload.isEnabled(), true);
      assert.equal(await accessibleDescription(reload), RELOAD_DRAFT_BEFORE_SAVING);
      assert.equal(await hasFocus(reload), true);
      assert.equal(await inViewport(alert), true);
    } else if (focus === "navigation" && refocus) {
      assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
    } else {
      assert.equal(await hasFocus(focus === "editor" ? editor : navigation), true);
      assert.deepEqual(await page.evaluate(() => [scrollX, scrollY]), scroll);
      if (focus === "editor") {
        assert.deepEqual(await selection(), selected);
      }
    }
  });
}

test("Configuration save protects unsaved Network proxy edits", async (t) => {
  const computeDriver = createReadyComputeDriver("configuration-and-proxy", {
    async admitGatewayChannelProxy() {
      return "synthetic-routing-intent";
    },
  });
  const fixture = await createConsoleAppFixture(t, { computeDriver });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Configuration and proxy drafts", {
    ready: true,
  });
  const agent = await fixture.createAgent(
    namespace.id,
    "Configuration and proxy Agent",
    nativeValues("original"),
  );
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const configurationPath = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));

  const editor = page.getByLabel("Configuration JSON", { exact: true });
  const save = page.getByRole("button", { name: "Save Configuration", exact: true });
  const proxy = page.getByLabel("Network proxy URL", { exact: true });
  const cancelProxy = page.getByRole("button", { name: "Cancel proxy edits", exact: true });
  const nextValues = nativeValues("edited");
  const draft = JSON.stringify(nextValues, null, 2);
  const proxyDraft = "https://saved-proxy.invalid:8443";
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  await openAdvancedSettings(page);
  await editor.fill(draft);
  await waitForEnabled(save);
  await proxy.fill(proxyDraft);

  // Saving Configuration rebuilds the tab. Let the user resolve the proxy edit first.
  assert.equal(await save.isEnabled(), false, "Configuration save would discard the proxy draft");
  assert.match(await accessibleDescription(save), /Gateway channel proxy.*Cancel proxy edits/);
  await save.focus();
  assert.equal(await hasFocus(save), true);
  await page.keyboard.press("Enter");
  await settlePageRequests(page);
  assert.equal(pathRequests(requests, "PATCH", configurationPath).length, 0);
  assert.equal(await proxy.inputValue(), proxyDraft);
  assert.equal(await editor.inputValue(), draft);

  // The server has saved the proxy, but Configuration must wait until the tab knows that.
  const saveProxy = page.getByRole("button", { name: "Save Network proxy for next deployment" });
  const proxyPatch = await holdRequests(t, page, `${fixture.origin}${agentPath}`, {
    method: "PATCH",
    afterServer: true,
    once: true,
  });
  await saveProxy.dblclick();
  const proxyResponse = await proxyPatch.requested;
  assert.ok(proxyResponse);
  assert.equal(proxyResponse.status(), 200);
  assert.deepEqual(wireBody(fixture, AgentResponse, await proxyResponse.json()).data.networkProxy, {
    url: proxyDraft,
  });
  assert.equal(await saveProxy.isEnabled(), false);
  assert.equal(await save.isEnabled(), false);
  assert.match(await accessibleDescription(save), /Wait for the Network proxy save to finish/);
  const writes = () => nonAuthWriteRequests(requests).map(({ method, path }) => [method, path]);
  assert.deepEqual(writes(), [["PATCH", agentPath]]);
  proxyPatch.release();
  const savedNotice = page.getByText("Network proxy saved. Deploy a new version to apply it.", {
    exact: true,
  });
  await savedNotice.waitFor();
  await waitForEnabled(save);
  assert.equal(await editor.inputValue(), draft);

  await proxy.fill("https://discarded-proxy.invalid:8443");
  assert.equal(await savedNotice.isVisible(), false);
  assert.equal(await save.isEnabled(), false);
  await cancelProxy.click();
  assert.equal(await proxy.inputValue(), proxyDraft);
  assert.equal(await editor.inputValue(), draft);
  const patch = await holdRequests(t, page, `${fixture.origin}${configurationPath}`, {
    method: "PATCH",
    afterServer: true,
    once: true,
  });
  await save.click();
  const response = await patch.requested;
  assert.ok(response);
  assert.equal(response.status(), 200);
  assert.deepEqual(
    wireBody(fixture, ConfigurationResponse, await response.json()).data.values,
    nextValues,
  );
  assert.equal(await save.evaluate((button: HTMLButtonElement) => button.disabled), true);
  assert.equal(await save.evaluate((button) => getComputedStyle(button).cursor), "progress");
  assert.equal(await proxy.isEditable(), false, "Proxy editing waits for the Configuration save");
  patch.release();
  await page.getByText("Configuration saved.", { exact: true }).waitFor();
  await proxy.waitFor();
  await waitForEnabled(proxy);
  assert.equal(await proxy.isEditable(), true);
  assert.equal(await proxy.inputValue(), proxyDraft);
  await settlePageRequests(page);
  assert.deepEqual(writes(), [
    ["PATCH", agentPath],
    ["PATCH", configurationPath],
  ]);
});

test("Agent detail blocks repeat Configuration saves after an uncertain draft update", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Uncertain Configuration", { ready: true });
  const agent = await fixture.createAgent(
    namespace.id,
    "Uncertain Configuration Agent",
    nativeValues("before-unknown"),
  );
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const configurationPath = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  let interceptedPatches = 0;
  await page.route(`**${configurationPath}`, async (route, request) => {
    if (request.method() !== "PATCH") {
      await route.continue();
      return;
    }
    interceptedPatches += 1;
    await route.fetch();
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "DEPENDENCY_UNAVAILABLE", message: "masked Configuration response" },
        meta: { requestId: "req_00000000-0000-4000-8000-000000000503" },
      }),
    });
  });

  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByRole("heading", { name: "Uncertain Configuration Agent" }).waitFor();
  requests.length = 0;

  const nextValues = nativeValues("after-unknown");
  await page.locator(LIVE_BUTTON, { hasText: "Deploy new version" }).waitFor();
  await page.getByRole("button", { name: "Edit Configuration" }).click();
  await openAdvancedSettings(page);
  await page.getByLabel("Configuration JSON").fill(JSON.stringify(nextValues, null, 2));
  await page.getByText(CONFIGURATION_EDITS_PENDING).waitFor();
  assert.equal(await page.getByRole("button", { name: "Deploy new version" }).isDisabled(), true);
  await page.getByRole("button", { name: "Save Configuration" }).click();

  await page.getByText("Outcome unknown. Configuration may have been saved.").waitFor();
  assert.equal(await page.getByRole("button", { name: "Save Configuration" }).isDisabled(), true);
  assert.equal(await page.getByRole("tab", { name: "Channels" }).isDisabled(), true);
  await page.evaluate(() => {
    const next = new URL(globalThis.location.href);
    next.searchParams.set("tab", "channels");
    globalThis.history.pushState(globalThis.history.state, "", next);
    globalThis.dispatchEvent(new globalThis.PopStateEvent("popstate"));
  });
  await page.getByText("Outcome unknown. Reload this draft before leaving the editor.").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("tab"), "configuration");
  assert.match(
    await page.getByLabel("Configuration JSON").inputValue(),
    /"marker": "after-unknown"/,
  );
  assert.equal(interceptedPatches, 1);
  assert.equal(configurationPatchRequests(requests, namespace.id, agent.configurationId).length, 1);
  const saved = wireBody(
    fixture,
    ConfigurationResponse,
    (await fixture.request("GET", configurationPath)).body,
  );
  assert.equal(saved.data.generation, 2);
  assert.deepEqual(saved.data.values, nextValues);

  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByRole("heading", { name: "Namespaces", exact: true }).waitFor();
  await page.goBack();
  await page.getByLabel("Configuration JSON").waitFor();
  assert.equal(await page.getByRole("button", { name: "Save Configuration" }).isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: "Deploy new version" }).isDisabled(), true);
  await page.getByRole("button", { name: "Reload draft" }).click();
  await page.getByText(/generation 2/).waitFor();
  await revealNativeConfiguration(page, "View native Configuration");
  await page.getByText('"marker": "after-unknown"').waitFor();
  assert.equal(interceptedPatches, 1);

  // The controller accepts this next edit, but the 200 describes another Configuration.
  // Require the same no-repeat recovery as a lost reply; confirm exactly one write reached OCC.
  const otherValues = nativeValues("after-unconfirmed-success");
  await page.unroute(`**${configurationPath}`);
  await page.route(`**${configurationPath}`, async (route, request) => {
    if (request.method() !== "PATCH") {
      return route.continue();
    }
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    const { data, meta } = wireBody(fixture, ConfigurationResponse, await response.json());
    assert.equal(data.id, agent.configurationId);
    assert.deepEqual(data.values, otherValues);
    await route.fulfill({ response, json: { data: { ...data, id: `cfg_${randomUUID()}` }, meta } });
  });
  const save = page.getByRole("button", { name: "Save Configuration", exact: true });
  const editor = page.getByLabel("Configuration JSON");
  requests.length = 0;
  await page.getByRole("button", { name: "Edit Configuration" }).click();
  await editor.fill(JSON.stringify(otherValues));
  await save.click();
  const unknown = page.getByText("Outcome unknown. Configuration may have been saved.");
  const incorrectlySaved = page.getByText("Configuration saved.", { exact: true });
  await unknown.or(incorrectlySaved).first().waitFor();
  assert.equal(await unknown.isVisible(), true);
  assert.equal(await save.isDisabled(), true);
  assert.equal(configurationPatchRequests(requests, namespace.id, agent.configurationId).length, 1);
  const confirmed = wireBody(
    fixture,
    ConfigurationResponse,
    (await fixture.request("GET", configurationPath)).body,
  );
  assert.equal(confirmed.data.generation, saved.data.generation + 1);
  assert.deepEqual(confirmed.data.values, otherValues);
});

test("Agent stop confirmation uses the real API, preserves Agent state, and deploy resumes", async (t) => {
  const { fixture, namespace, state } = await createRuntimeAuthFixture(t, "Stop success");
  const agent = await fixture.createAgent(namespace.id, "Stop Candidate", nativeValues("stop"), {
    harnessAuth: { method: "runtime" },
  });
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const requests = apiRequests(page, fixture.origin);

  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "workspace"),
  );
  await page.getByRole("heading", { name: "Stop Candidate" }).waitFor();
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  // A slow permission answer reveals the page at FIRST_ACTIVITY_WAIT_MS, before the native admin
  // status read it gates is sent. Clear the log only after that first read, so the reread below
  // is the only one after the stop.
  await waitForSettledFetches(
    page,
    `/namespaces/${namespace.id}/agents/${agent.id}/native-admin`,
    1,
  );
  requests.length = 0;

  await page.getByRole("button", { name: "Stop Agent" }).click();
  let dialog = page.getByRole("dialog", { name: "Stop this Agent?" });
  await dialog
    .getByText(/Configuration, versions, Credentials, and workspace data are retained/i)
    .waitFor();
  // The dialog names its target Agent as text, and in its accessible description.
  await dialog.getByText("Stop Candidate", { exact: true }).waitFor();
  assert.equal(
    await accessibleDescription(dialog),
    `Agent: Stop Candidate Agent ID: ${agent.id} ${STOP_CONFIRMATION}`,
  );
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(agentStopRequests(requests, namespace.id, agent.id).length, 0);
  await page.getByRole("button", { name: "Stop Agent" }).click();
  dialog = page.getByRole("dialog", { name: "Stop this Agent?" });
  await dialog
    .getByText(/Configuration, versions, Credentials, and workspace data are retained/i)
    .waitFor();
  const stopResponse = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/stop` &&
      response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "Stop Agent" }).click();
  const response = await stopResponse;
  assert.equal(response.status(), 202);
  const stoppedBody = wireBody(fixture, AgentResponse, await response.json());
  assert.equal(stoppedBody.data.desiredRuntimeState, "stopped");
  assert.equal(stoppedBody.data.activeRevisionId, active.revision.id);

  await page.getByRole("status").getByText("Stop requested.").waitFor();
  await page.getByText(STOP_REQUESTED, { exact: true }).waitFor();
  // The card names the version as the page does, and the overview reports the request
  // (finding 1899).
  const stopRegion = page.getByRole("region", { name: "Stop Agent", exact: true });
  await stopRegion.getByText("v1", { exact: true }).waitFor();
  const summary = page.getByRole("region", { name: "Agent state at a glance" });
  await summary.getByText("Stop requested", { exact: true }).waitFor();
  await summary
    .getByText(
      "Shutdown completion is not shown here. Deploy a new version to start this Agent again.",
    )
    .waitFor();
  // Only Request Stop again and Refresh remain; no disabled Stop beside them.
  assert.equal(await page.getByRole("button", { name: "Stop Agent" }).count(), 0);
  assert.deepEqual(await stopRegion.getByRole("button").allTextContents(), [
    "Request Stop again",
    "Refresh stop status",
  ]);
  assert.deepEqual(
    agentStopRequests(requests, namespace.id, agent.id).map((request) => [
      request.method,
      request.path,
      request.body,
    ]),
    [["POST", `/namespaces/${namespace.id}/agents/${agent.id}/stop`, null]],
  );
  const stopped = wireBody(
    fixture,
    AgentResponse,
    (await fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`)).body,
  );
  assert.equal(stopped.data.desiredRuntimeState, "stopped");
  assert.equal(stopped.data.activeRevisionId, active.revision.id);
  assert.deepEqual(stopped.data.harnessAuth, { method: "runtime" });
  assert.equal(stopped.data.configurationId, agent.configurationId);
  // Changing only the requested runtime state must reload dependent panels,
  // even while the selected revision remains unchanged pending worker shutdown.
  const stopIndex = requests.findIndex((request) => request.path.endsWith("/stop"));
  assert.ok(
    requests.findIndex((request) => request.path.endsWith("/native-admin")) > stopIndex,
    "native admin status must be reread after stop admission",
  );
  const revisions = wireBody(
    fixture,
    AgentRevisionListResponse,
    (await fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}/revisions`)).body,
  );
  assert.deepEqual(
    revisions.data.map((revision) => revision.id),
    [active.revision.id],
  );
  await page.getByRole("tab", { name: "Workspace files" }).click();
  await page.getByRole("heading", { name: "Workspace files", exact: true }).waitFor();
  // The standing explainer is quiet: an info block that announces nothing.
  assert.deepEqual(
    await statusTone(page.getByText(/^These files belong to the Agent's live workspace\./)),
    { className: "status", tone: "info", role: null },
  );

  const cleared = await state.transact((unit) =>
    unit.agents.compareAndClearActiveRevision(namespace.id, agent.id, active.revision.id),
  );
  assert.ok(cleared);
  assert.equal(cleared.desiredRuntimeState, "stopped");
  assert.equal(cleared.activeRevisionId, undefined);
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByRole("button", { name: "Refresh stop status" }).click();
  await page
    .getByRole("region", { name: "Stop Agent", exact: true })
    .getByText("No current version", { exact: true })
    .waitFor();
  await page.getByText(STOPPED_NO_VERSION).waitFor();
  // A completed stop also clears the selected version, but no deployment is in progress: a new
  // stop intent must not say it cancels one, nor report one cancelled (finding D691). No gateway
  // runs either, so it says it only repeats the stop request (finding D815).
  await page.getByRole("button", { name: "Request Stop again", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "Stop this Agent?" });
  await dialog.getByText(STOP_REPEAT_CONFIRMATION, { exact: true }).waitFor();
  assert.equal(await dialog.getByText(/runtime gateway/).count(), 0);
  assert.equal(await dialog.getByText(/deployment in progress/).count(), 0);
  const repeated = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/stop` &&
      response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "Stop Agent" }).click();
  assert.equal((await repeated).status(), 202);
  await dialog.waitFor({ state: "hidden" });
  await page.getByText(STOPPED_NO_VERSION).waitFor();
  assert.equal(await page.getByText(/deployment in progress is cancelled/).count(), 0);

  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByRole("button", { name: "Open draft", exact: true }).last().click();
  await page.getByLabel("Development mode").check();
  await page.getByRole("button", { name: "Deploy new version" }).click();
  await page.waitForURL(/revision=rev_/);
  const running = wireBody(
    fixture,
    AgentResponse,
    (await fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`)).body,
  );
  assert.equal(running.data.desiredRuntimeState, "running");
  assert.equal(running.data.configurationId, agent.configurationId);
  assert.deepEqual(running.data.harnessAuth, { method: "runtime" });
});

// Stop changes only the Agent's runtime state and current version, so the page updates those
// regions in place. Reloading the page for it collapsed the version detail to its loading state,
// scrolled the Stop result away and dropped focus to the page (finding 1419).
test("Agent stop and Refresh stop status update the page in place and keep focus", async (t) => {
  const { fixture, namespace, state } = await createRuntimeAuthFixture(t, "Stop in place", {
    publicOrigin: true,
    workspaceFilesAccess: {
      async read({ filename }: ControllerWorkspaceFileReadRequest) {
        return { status: "ok", file: { name: filename, content: `Saved ${filename}` } };
      },
    },
  });
  const agent = await fixture.createAgent(namespace.id, "In Place Stop", nativeValues("in-place"), {
    harnessAuth: { method: "runtime" },
  });
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, {
    context: { viewport: { width: 1280, height: 720 } },
  });
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
  );
  await waitForChosenVersion(page);
  await page.waitForFunction(
    () => !globalThis.document.body.textContent.includes("Loading configuration…"),
  );
  const stopRegion = page.getByRole("region", { name: "Stop Agent", exact: true });
  const stop = stopRegion.getByRole("button", { name: "Stop Agent", exact: true });
  await stop.scrollIntoViewIfNeeded();
  // Mark the rendered version detail and record any loading state the page shows again.
  await page.evaluate(() => {
    const doc = globalThis.document;
    const detail = doc.querySelector(".agent-version-detail");
    if (!(detail instanceof HTMLElement)) {
      throw new Error("Expected version detail");
    }
    detail.dataset.stopMarker = "kept";
    const reloadedText: (string | null)[] = [];
    globalThis.window.reloadedText = reloadedText;
    new globalThis.MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (/Loading (version details|configuration)/.test(node.textContent ?? "")) {
            reloadedText.push(node.textContent);
          }
        }
      }
    }).observe(doc.body, { childList: true, subtree: true });
  });
  const requests = apiRequests(page, fixture.origin);
  const scrollBefore = await page.evaluate(() => globalThis.scrollY);
  assert.ok(scrollBefore > 0);
  const focusedText = () => page.evaluate(() => globalThis.document.activeElement?.textContent);
  const keptInPlace = () =>
    page.evaluate(() => {
      const detail = globalThis.document.querySelector(".agent-version-detail");
      if (detail !== null && !(detail instanceof HTMLElement)) {
        throw new Error("Expected version detail");
      }
      return { marker: detail?.dataset.stopMarker, reloadedText: globalThis.window.reloadedText };
    });

  await stop.click();
  await page
    .getByRole("dialog", { name: "Stop this Agent?" })
    .getByRole("button", { name: "Stop Agent" })
    .click();
  await stopRegion.getByRole("status").getByText("Stop requested.").waitFor();
  // A closed dialog has no dialog role, so wait for its close handler to remove the element.
  await page.locator("dialog.agent-stop-dialog").waitFor({ state: "detached" });
  assert.deepEqual(await keptInPlace(), { marker: "kept", reloadedText: [] });
  assert.equal(await focusedText(), "Refresh stop status");
  // The page did not jump back up to rebuild above the reader.
  assert.ok((await page.evaluate(() => globalThis.scrollY)) >= scrollBefore - 1);

  // Stop acceptance does not clear the current version. Open Workspace in the interval
  // before the worker clears it, and keep an unsaved edit in the mounted editor.
  const workspace = page.getByRole("tab", { name: "Workspace files", exact: true });
  const file = page.getByLabel("AGENTS.md", { exact: true });
  const draft = "Unsaved workspace edit during Stop";
  await workspace.click();
  await page.getByText("AGENTS.md loaded.", { exact: true }).waitFor();
  await file.fill(draft);
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();

  // The worker clears the current version; Refresh stop status shows it without a reload too.
  await state.transact((unit) =>
    unit.agents.compareAndClearActiveRevision(namespace.id, agent.id, active.revision.id),
  );
  await stopRegion.getByRole("button", { name: "Refresh stop status" }).click();
  await stopRegion.getByText("No current version", { exact: true }).waitFor();
  const summary = page.getByRole("region", { name: "Agent state at a glance" });
  await summary.getByText("None", { exact: true }).waitFor();
  // The overview still reports the stop request once no version is selected.
  await summary
    .getByText("Deploy a new version to start this Agent again.", { exact: true })
    .waitFor();
  assert.equal(await summary.getByText("Stop requested", { exact: true }).isVisible(), true);
  assert.deepEqual(await keptInPlace(), { marker: "kept", reloadedText: [] });
  assert.equal(await focusedText(), "Refresh stop status");
  // The viewed version is no longer current, and tabs built from the old state are rebuilt.
  const unavailable = page.getByText(WORKSPACE_FILES_UNAVAILABLE, { exact: true });

  await page.getByText(/^Historical version · read-only admitted snapshot/).waitFor();
  assert.equal(
    await page
      .getByRole("combobox", { name: "Viewing version", exact: true })
      .getByRole("option")
      .filter({ hasText: "Selected for service" })
      .count(),
    0,
  );
  await workspace.click();
  await unavailable.waitFor();
  assert.equal(await file.count(), 0, "returning must not resurrect the old editor");

  // Files are live Agent data, not a revision snapshot. A later serving revision restores
  // the unsaved draft, but must not silently write it to the workspace.
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await stopRegion.getByRole("button", { name: "Refresh stop status" }).click();
  await workspace.click();
  await page
    .getByText("Unsaved edits restored. Reload replaces them with the current file.")
    .waitFor();
  assert.equal(await file.inputValue(), draft);
  assert.equal(
    requests.filter((r) => r.method === "PUT" && r.path.includes("/workspace/files/")).length,
    0,
  );
});

test("Refresh stop status switches to deletion recovery when another actor starts deletion", async (t) => {
  const { fixture, namespace, state } = await createRuntimeAuthFixture(t, "Deletion discovered");
  const agent = await fixture.createAgent(
    namespace.id,
    "Deletion Candidate",
    nativeValues("deletion"),
    { harnessAuth: { method: "runtime" } },
  );
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  await state.transact((unit) =>
    unit.agents.transitionAgentDesiredRuntimeState(namespace.id, agent.id, "running", "stopped"),
  );
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, active.revision.id));
  const refreshStop = page.getByRole("button", { name: "Refresh stop status" });
  await refreshStop.waitFor();
  requests.length = 0;

  // Another actor changes lifecycle state after this page loads; the operator only reads it.
  const deleting = await state.transact((unit) =>
    unit.agents.transitionAgentStatus(namespace.id, agent.id, "active", "deleting"),
  );
  assert.ok(deleting);
  assert.equal(deleting.status, "deleting");
  await refreshStop.click();
  await page.getByText(/Deletion was requested\./).waitFor();
  assert.equal(await page.getByRole("button", { name: "Delete Agent", exact: true }).count(), 0);
  assert.equal(
    await page.getByRole("button", { name: "Request deletion again" }).isVisible(),
    true,
  );
  assert.equal(
    await page.evaluate(() => globalThis.document.activeElement?.textContent),
    "Refresh deletion status",
  );
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

// An Agent created through the API starts with desiredRuntimeState stopped and no version,
// so no stop was ever requested and nothing runs to stop (finding 1394). The page shows no
// Stop card and reports no stop request until a deploy creates a version (finding 1899).
test("Agent detail has no Stop row for an Agent that was never deployed", async (t) => {
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Never deployed");
  const agent = await fixture.createAgent(namespace.id, "Never Deployed", nativeValues("never"), {
    harnessAuth: { method: "runtime" },
  });
  assert.equal(agent.desiredRuntimeState, "stopped");
  assert.equal(agent.activeRevisionId, undefined);
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByRole("heading", { name: "Never Deployed" }).waitFor();
  // The version list loaded empty, so the console knows there is no version to stop.
  await page.getByText(/^No readable versions\. Creating an Agent alone does not create/).waitFor();
  const stopRegion = page.getByRole("region", { name: "Stop Agent", exact: true });
  await page.locator("section.stop-note").waitFor({ state: "hidden" });
  assert.equal(await stopRegion.count(), 0);
  assert.equal(await page.getByText("Requested runtime state").isVisible(), false);
  const summary = page.getByRole("region", { name: "Agent state at a glance" });
  assert.equal(await summary.getByText("Stop requested").isVisible(), false);
  // The danger zone keeps its Delete row (UX spec 3.9).
  await waitForDangerZoneRows(page, { stop: false, delete: true });
  assert.deepEqual(
    await page
      .getByRole("region", { name: "Danger zone", exact: true })
      .getByRole("heading", { level: 3 })
      .allTextContents(),
    ["Delete Agent"],
  );

  // Once a deployed version is selected for service, something runs, so Stop returns.
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  await page.goto(detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration").href);
  await waitForChosenVersion(page);
  await stopRegion.getByRole("button", { name: "Stop Agent", exact: true }).waitFor();
  assert.equal(await stopRegion.getByText("No version is selected.").count(), 0);
});

// A viewer who reads no version of a deployed Agent sees the Stop card while a version is
// selected. Once the worker clears it, that viewer cannot tell the Agent from a never-deployed
// one, but a card they just used stays in place with focus on its heading (finding 1899).
test("Agent stop keeps a used card for a viewer who reads no version", async (t) => {
  const { fixture, namespace, state } = await createRuntimeAuthFixture(t, "Stop unreadable");
  const agent = await fixture.createAgent(namespace.id, "Unreadable Stop", nativeValues("unread"), {
    harnessAuth: { method: "runtime" },
  });
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const operator = await fixture.createNamespaceMember("agent-stop-unreadable", namespace.id, [
    ["read", "namespace"],
    ["read", "agent"],
    ["read", "configuration"],
    ["operate", "agent"],
  ]);
  const { page } = await newPage(t, fixture);
  await login(
    page,
    fixture,
    `/console/agents/${agent.id}?namespace=${namespace.id}`,
    operator.credentials,
  );
  await page.getByText("Operator access", { exact: true }).waitFor();
  const tabs = page.getByRole("tablist", { name: "Agent configuration views" });
  // Agent operate keeps the live workspace and Stop available without AgentRevision read.
  await tabs.getByRole("tab", { name: "Workspace files", selected: true }).waitFor();
  assert.deepEqual(await tabs.getByRole("tab").allTextContents(), [
    "Workspace files",
    "Automations",
  ]);
  assert.equal(await page.getByRole("button", { name: "Open draft" }).count(), 0);
  assert.equal(await page.getByLabel("Viewing version", { exact: true }).isVisible(), false);
  assert.equal(
    await page.getByText("A version you cannot read", { exact: true }).isVisible(),
    false,
  );
  const stopRegion = page.getByRole("region", { name: "Stop Agent", exact: true });
  await stopRegion.getByRole("button", { name: "Stop Agent", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Stop this Agent?" })
    .getByRole("button", { name: "Stop Agent" })
    .click();
  await stopRegion.getByRole("status").getByText("Stop requested.").waitFor();
  const summary = page.getByRole("region", { name: "Agent state at a glance" });
  await summary.getByText("Stop requested", { exact: true }).waitFor();

  await state.transact((unit) =>
    unit.agents.compareAndClearActiveRevision(namespace.id, agent.id, active.revision.id),
  );
  await stopRegion.getByRole("button", { name: "Refresh stop status" }).click();
  await stopRegion.getByText("No current version", { exact: true }).waitFor();
  assert.equal(await stopRegion.getByRole("button").count(), 0);
  assert.equal(
    await page.evaluate(() => globalThis.document.activeElement?.id),
    "agent-stop-title",
  );
  assert.equal(await summary.getByText("Stop requested", { exact: true }).count(), 0);
});

test("Agent stop uncertainty requires refresh before another stop request", async (t) => {
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Stop uncertainty");
  const agent = await fixture.createAgent(
    namespace.id,
    "Uncertain Stop Candidate",
    nativeValues("uncertain-stop"),
    {
      harnessAuth: { method: "runtime" },
    },
  );
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const stopPath = `${agentPath}/stop`;
  await trackSettledFetches(page);
  let interceptedStops = 0;
  await page.route(`**${stopPath}`, async (route, request) => {
    if (request.method() !== "POST") {
      await route.continue();
      return;
    }
    interceptedStops += 1;
    await replyWithDifferentAgentId(route, agent.id, 202);
  });

  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
  );
  await page.getByRole("heading", { name: "Uncertain Stop Candidate" }).waitFor();
  requests.length = 0;

  await page.getByRole("button", { name: "Stop Agent" }).click();
  await page
    .getByRole("dialog", { name: "Stop this Agent?" })
    .getByRole("button", { name: "Stop Agent" })
    .click();
  await page.getByText("Outcome unknown. Stop may have been accepted.").waitFor();
  // Only Refresh is offered until a readback settles the outcome.
  const stopControls = page
    .getByRole("region", { name: "Stop Agent", exact: true })
    .getByRole("button");
  assert.deepEqual(await stopControls.allTextContents(), ["Refresh stop status"]);
  assert.equal(interceptedStops, 1);
  assert.equal(agentStopRequests(requests, namespace.id, agent.id).length, 1);
  const stopped = wireBody(
    fixture,
    AgentResponse,
    (await fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`)).body,
  );
  assert.equal(stopped.data.desiredRuntimeState, "stopped");

  // A read for a different Agent cannot unlock another destructive request either.
  await page.route(
    fixture.origin + agentPath,
    (route) => replyWithDifferentAgentId(route, agent.id, 200),
    { times: 1 },
  );
  await page.getByRole("button", { name: "Refresh stop status" }).click();
  await page.getByText(STOP_STATUS_REFRESH_FAILED).waitFor();
  assert.deepEqual(await stopControls.allTextContents(), ["Refresh stop status"]);

  // A refused status read names the Agent read it checks, not a bare denial (finding 2538).
  await page.route(
    fixture.origin + agentPath,
    (route) => route.fulfill(apiErrorResponse(403, "FORBIDDEN", GENERIC_DENIAL)),
    { times: 1 },
  );
  await page.getByRole("button", { name: "Refresh stop status" }).click();
  await page
    .getByText(
      stopStatusRefreshFailed(notIncluded("reading this Agent's status", "Agent read on it")),
      { exact: true },
    )
    .waitFor();
  assert.deepEqual(await stopControls.allTextContents(), ["Refresh stop status"]);

  // Even this Agent's active status cannot tell us whether it is requested to run or stop.
  // Omit only the desired state from the controller's real, committed Stop readback.
  await page.route(
    fixture.origin + agentPath,
    async (route) => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      const { data, meta } = wireBody(fixture, AgentResponse, await response.json());
      const { desiredRuntimeState, ...rest } = data;
      assert.equal(rest.id, agent.id);
      assert.equal(rest.namespaceId, namespace.id);
      assert.equal(rest.status, "active");
      assert.equal(desiredRuntimeState, "stopped");
      await route.fulfill({ response, json: { data: rest, meta } });
    },
    { times: 1 },
  );
  const reads = await settledFetches(page, agentPath);
  await page.getByRole("button", { name: "Refresh stop status" }).click();
  await waitForSettledFetches(page, agentPath, reads + 1);
  assert.deepEqual(await stopControls.allTextContents(), ["Refresh stop status"]);
  assert.equal(agentStopRequests(requests, namespace.id, agent.id).length, 1);

  const refresh = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}` &&
      response.request().method() === "GET",
  );
  await page.getByRole("button", { name: "Refresh stop status" }).click();
  assert.equal((await refresh).status(), 200);
  await page.getByRole("status").getByText("Stop requested.").waitFor();
  assert.equal(interceptedStops, 1);
  assert.equal(agentStopRequests(requests, namespace.id, agent.id).length, 1);
  // Readback permits an explicit new intent; it never resends the masked request.
  await waitForEnabled(page.getByRole("button", { name: "Request Stop again" }));
});

test("An uncertain repeated Stop offers only Refresh stop status", async (t) => {
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Repeat uncertainty");
  const agent = await fixture.createAgent(namespace.id, "Repeat Unknown", nativeValues("rep-unk"), {
    harnessAuth: { method: "runtime" },
  });
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const stopPath = `/namespaces/${namespace.id}/agents/${agent.id}/stop`;
  assert.equal((await fixture.request("POST", stopPath)).status, 202);
  const { page } = await newPage(t, fixture);
  await page.route(`**${stopPath}`, (route, request) =>
    request.method() === "POST"
      ? route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "DEPENDENCY_UNAVAILABLE", message: "masked stop response" },
            meta: { requestId: "req_00000000-0000-4000-8000-000000000503" },
          }),
        })
      : route.continue(),
  );
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
  );
  const stopRegion = page.getByRole("region", { name: "Stop Agent", exact: true });
  await stopRegion.getByRole("button", { name: "Request Stop again", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Stop this Agent?" })
    .getByRole("button", { name: "Stop Agent" })
    .click();
  await stopRegion.getByText("Outcome unknown. Stop may have been accepted.").waitFor();
  // No disabled Request Stop again beside Refresh (finding 1899).
  assert.deepEqual(await stopRegion.getByRole("button").allTextContents(), ["Refresh stop status"]);
});

// A Stop whose answer was lost before it reached the API leaves the Agent running; the readback
// says so as information, not a warning, and offers Stop again (finding 2035).
test("an uncertain Stop the API never received reads back as still requested to run", async (t) => {
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Unsent stop");
  const agent = await fixture.createAgent(namespace.id, "Unsent Stop", nativeValues("unsent"), {
    harnessAuth: { method: "runtime" },
  });
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const stopPath = `/namespaces/${namespace.id}/agents/${agent.id}/stop`;
  const { page } = await newPage(t, fixture);
  await page.route(`**${stopPath}`, (route, request) =>
    request.method() === "POST"
      ? route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "DEPENDENCY_UNAVAILABLE", message: "masked stop response" },
            meta: { requestId: "req_00000000-0000-4000-8000-000000002035" },
          }),
        })
      : route.continue(),
  );
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
  );
  const stopRegion = page.getByRole("region", { name: "Stop Agent", exact: true });
  await stopRegion.getByRole("button", { name: "Stop Agent", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Stop this Agent?" })
    .getByRole("button", { name: "Stop Agent" })
    .click();
  await stopRegion.getByText("Outcome unknown. Stop may have been accepted.").waitFor();
  const current = wireBody(
    fixture,
    AgentResponse,
    (await fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`)).body,
  );
  assert.equal(current.data.desiredRuntimeState, "running");
  await stopRegion.getByRole("button", { name: "Refresh stop status", exact: true }).click();
  const notice = stopRegion.getByText("The Agent is still requested to run.", { exact: true });
  await notice.waitFor();
  assert.deepEqual(await statusTone(notice), { className: "status", tone: "info", role: "status" });
  await waitForEnabled(stopRegion.getByRole("button", { name: "Stop Agent", exact: true }));
});

test("Agent stop denial keeps the Agent running with permission feedback", async (t) => {
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Stop denial");
  const agent = await fixture.createAgent(
    namespace.id,
    "Denied Stop Candidate",
    nativeValues("stop-denied"),
    {
      harnessAuth: { method: "runtime" },
    },
  );
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const limited = await fixture.createNamespaceMember(
    "agent-stop-denied",
    namespace.id,
    AGENT_READ,
  );
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);

  await withholdPermissionSummary(page, fixture, namespace.id, agent.id);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
    limited.credentials,
  );
  await page.getByRole("heading", { name: "Denied Stop Candidate" }).waitFor();
  requests.length = 0;

  await page.getByRole("button", { name: "Stop Agent" }).click();
  const denied = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/stop` &&
      response.request().method() === "POST",
  );
  await page
    .getByRole("dialog", { name: "Stop this Agent?" })
    .getByRole("button", { name: "Stop Agent" })
    .click();
  assert.equal((await denied).status(), 403);

  await page.getByText(stopRefused("Denied Stop Candidate")).waitFor();
  assert.equal(agentStopRequests(requests, namespace.id, agent.id).length, 1);
  // Stop stays reachable but unavailable: the API would refuse it again (finding 2955).
  assert.equal(
    await page.getByRole("button", { name: "Stop Agent" }).getAttribute("aria-disabled"),
    "true",
  );
  const current = wireBody(
    fixture,
    AgentResponse,
    (await fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`)).body,
  );
  assert.equal(current.data.desiredRuntimeState, "running");
  assert.equal(current.data.activeRevisionId, active.revision.id);
});

test("a read-only principal sees Agent mutation controls disabled or absent before any denial", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Read-only controls", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Read-only Agent", nativeValues("ro"));
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const viewer = await fixture.createNamespaceMember(
    "agent-controls-viewer",
    namespace.id,
    AGENT_READ,
  );
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);

  await login(page, fixture, `/console/agents?namespace=${namespace.id}`, viewer.credentials);
  await page.getByRole("link", { name: "Read-only Agent", exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Create Agent" }).count(), 0);

  const current = detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration");
  await page.goto(current.href);
  await page.getByRole("heading", { name: "Read-only Agent" }).waitFor();
  await page.getByText("View access", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Open draft" }).count(), 0);
  // The answer denies operate and delete, so the page has no danger zone at all (UX spec 3.9):
  // a reader is not offered Stop or Delete, disabled or not.
  await waitForDangerZoneRows(page, { stop: false, delete: false });
  assert.equal(await page.getByRole("region", { name: "Danger zone" }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Stop Agent" }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Delete Agent" }).count(), 0);
  for (const reason of ["stopping", "deleting"]) {
    const text = page.getByText(`Your access does not include ${reason} this Agent.`);
    assert.equal(await text.isVisible(), false, reason);
  }

  const draft = detailUrl(fixture, namespace.id, agent.id, "draft", "configuration");
  await page.goto(draft.href);
  await page.getByText(AGENT_DEPLOY_NOT_INCLUDED, { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Deploy new version" }).isDisabled(), true);
  assert.equal(
    await page.getByRole("button", { name: "Turn off managed mode for next deployment" }).count(),
    0,
  );
  // A caller without the control learns who can change the setting (finding 2690).
  await page
    .getByText("Only an Installation administrator can change Gateway managed mode.", {
      exact: true,
    })
    .waitFor();

  // The summary is a probe, not an attempted operation: no write was sent and nothing was
  // audited as a denial for the summary or the gated operations.
  assert.equal(nonAuthWriteRequests(requests).length, 0);
  const auditSink: unknown = fixture.auditSink;
  assert.ok(auditSink instanceof InMemoryAuditSink);
  const auditEvents = auditSink.list();
  const deniedActions = auditEvents
    .filter((event) => event.kind === "authorization_denial")
    .map((event) => event.action);
  for (const action of [
    "openclaw.namespaces.permissions.read",
    "openclaw.agents.permissions.read",
    "openclaw.agents.delete",
    "openclaw.agents.stop",
    "openclaw.agents.deploy",
  ]) {
    assert.equal(deniedActions.includes(action), false, action);
  }
});

// Waits until the danger zone shows exactly the given rows. The zone is attached at the end of
// the page build and the view is held back while it loads, so neither a missing zone nor a
// pending view counts: a row is judged by the hidden flag its component sets, the zone by
// whether it renders.
async function waitForDangerZoneRows(page: Page, rows: { stop: boolean; delete: boolean }) {
  await page.waitForFunction(({ stop, delete: remove }) => {
    const zone = globalThis.document.querySelector("section.danger-zone");
    const stopRow = zone?.querySelector("section.stop-note");
    const deleteRow = zone?.querySelector("section.deletion-note");
    if (
      !zone ||
      !(stopRow instanceof HTMLElement) ||
      !(deleteRow instanceof HTMLElement) ||
      zone.closest(".agent-detail-pending")
    ) {
      return false;
    }
    return (
      !stopRow.hidden === stop &&
      !deleteRow.hidden === remove &&
      zone.getClientRects().length > 0 === (stop || remove)
    );
  }, rows);
}

// Stop and Delete were two full cards, each a heading, a paragraph and one button (finding
// 1910). They are now the two rows of one danger zone card; the paragraphs moved into the
// confirmations, and only a confirmation's own button is filled (UX spec 3.9, plan D2).
for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`Only Configuration shows the Stop and Delete danger zone at ${viewport.width}px`, async (t) => {
    const fixture = await createConsoleAppFixture(t);
    await fixture.bootstrap();
    const namespace = await fixture.createNamespace("Danger zone", { ready: true });
    const agent = await fixture.createAgent(namespace.id, "Danger Zone Agent", nativeValues("dz"));
    const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
    const { page } = await newPage(t, fixture, { context: { viewport } });
    const requests = apiRequests(page, fixture.origin);
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, active.revision.id, "workspace"),
    );
    await page.getByRole("heading", { name: "Danger Zone Agent" }).first().waitFor();
    const zone = page.getByRole("region", { name: "Danger zone", exact: true });
    await page.getByRole("heading", { name: "Workspace files", exact: true }).waitFor();
    assert.equal(await zone.count(), 0);
    await page.getByRole("tab", { name: "Configuration", exact: true }).click();
    await zone.waitFor();
    const tabs = page.getByRole("tablist", { name: "Agent configuration views" });
    for (const name of await tabs.getByRole("tab", { selected: false }).allTextContents()) {
      await tabs.getByRole("tab", { name, exact: true }).click();
      await tabs.getByRole("tab", { name, selected: true, exact: true }).waitFor();
      assert.equal(await zone.count(), 0, name);
    }
    await page.getByRole("tab", { name: "Configuration", exact: true }).click();
    await waitForDangerZoneRows(page, { stop: true, delete: true });
    assert.equal(await page.locator(".card--danger").count(), 1);
    assert.equal(await zone.locator(".card--danger").count(), 1);
    assert.deepEqual(await zone.getByRole("heading", { level: 3 }).allTextContents(), [
      "Stop Agent",
      "Delete Agent",
    ]);
    // The zone closes the page: nothing renders below it.
    assert.equal(await zone.evaluate((node) => node.nextElementSibling === null), true);

    const rows = [
      {
        name: "Stop Agent",
        sentence: STOP_RUNNING_VERSION,
        dialog: "Stop this Agent?",
        confirm: "Stop Agent",
        prose: /Configuration, versions, Credentials, and workspace data are retained\./,
      },
      {
        name: "Delete Agent",
        sentence:
          "Permanently deletes this Agent, its versions and its workspace data. Cannot be undone.",
        dialog: "Delete Danger Zone Agent?",
        confirm: "Permanently delete Agent",
        prose:
          /This permanently deletes the Agent, its version history, and its workspace data\. This cannot be undone\./,
      },
    ];
    const danger = "rgb(185, 28, 28)";
    for (const row of rows) {
      const region = zone.getByRole("region", { name: row.name, exact: true });
      // One sentence under the title, and the confirmation's prose is not on the page.
      assert.deepEqual(await region.locator(".danger-zone-text p").allTextContents(), [
        row.sentence,
      ]);
      assert.equal(await page.getByText(row.prose).count(), 0);
      const action = region.getByRole("button", { name: row.name, exact: true });
      const [title, button] = await Promise.all([
        region.getByRole("heading", { name: row.name, exact: true }).boundingBox(),
        action.boundingBox(),
      ]);
      assert.ok(title);
      assert.ok(button);
      if (viewport.width >= 1440) {
        // Title and sentence at the left, the button at the right of the same row.
        assert.ok(button.x > title.x + title.width, `${row.name} button beside its text`);
        assert.ok(button.y < title.y + 60, `${row.name} button on the title's row`);
      } else {
        assert.ok(button.y > title.y + title.height, `${row.name} button under its text`);
      }
      // The row's button is outlined; only the confirmation's is filled.
      const paint = (locator: Locator) =>
        locator.evaluate((node) => {
          const style = globalThis.getComputedStyle(node);
          return { color: style.color, border: style.borderTopColor, fill: style.backgroundColor };
        });
      const outlined = await paint(action);
      assert.equal(outlined.color, danger);
      assert.equal(outlined.border, danger);
      assert.notEqual(outlined.fill, danger);

      await action.click();
      const dialog = page.getByRole("dialog", { name: row.dialog });
      await dialog.getByText(row.prose).waitFor();
      const confirm = dialog.getByRole("button", { name: row.confirm, exact: true });
      assert.deepEqual(await paint(confirm), {
        color: "rgb(255, 255, 255)",
        border: danger,
        fill: danger,
      });
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await page.locator("dialog[open]").waitFor({ state: "detached" });
    }
    assert.deepEqual(nonAuthWriteRequests(requests), []);
  });
}

// A viewer the answer allows to delete but not to operate gets the Delete row only.
test("the danger zone offers only the rows the caller's permission answer allows", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Delete only", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Delete Only Agent", nativeValues("do"));
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const deleter = await fixture.createNamespaceMember("danger-zone-deleter", namespace.id, [
    ...AGENT_READ,
    ["delete", "agent"],
  ]);
  const { page } = await newPage(t, fixture);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
    deleter.credentials,
  );
  await page.getByRole("heading", { name: "Delete Only Agent" }).first().waitFor();
  await waitForDangerZoneRows(page, { stop: false, delete: true });
  const zone = page.getByRole("region", { name: "Danger zone", exact: true });
  assert.deepEqual(await zone.getByRole("heading", { level: 3 }).allTextContents(), [
    "Delete Agent",
  ]);
  assert.equal(await page.getByRole("button", { name: "Stop Agent" }).count(), 0);
  assert.equal(
    await zone.getByRole("button", { name: "Delete Agent", exact: true }).isEnabled(),
    true,
  );
  // The lone row has no divider above it.
  assert.equal(
    await zone
      .locator("section.deletion-note")
      .evaluate((node) => globalThis.getComputedStyle(node).borderTopStyle),
    "none",
  );
});

// Only a negative answer hides a row: without an answer the page keeps both, and the API decides.
test("the danger zone keeps both rows when the permission answer fails", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("No permission answer", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Unanswered Agent", nativeValues("ua"));
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  const permissionPath = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/permissions`;
  await page.route(permissionPath, (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "DEPENDENCY_UNAVAILABLE", message: "Unavailable." } }),
    }),
  );
  const answered = page.waitForResponse((response) => response.url() === permissionPath);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
  );
  assert.equal((await answered).status(), 503);
  await page.getByRole("heading", { name: "Unanswered Agent" }).first().waitFor();
  await waitForDangerZoneRows(page, { stop: true, delete: true });
  await settlePageRequests(page);
  const zone = page.getByRole("region", { name: "Danger zone", exact: true });
  for (const name of ["Stop Agent", "Delete Agent"]) {
    assert.equal(await zone.getByRole("button", { name, exact: true }).isEnabled(), true, name);
  }
});

// A denied Create Agent never appears during a fresh list load on desktop or mobile.
for (const screen of ["desktop", "phone"]) {
  test(`a member without Agent create sees no Create Agent action on ${screen}`, async (t) => {
    const viewport =
      screen === "desktop" ? { width: 1440, height: 900 } : { width: 390, height: 844 };
    const fixture = await createConsoleAppFixture(t);
    await fixture.bootstrap();
    const listed = await fixture.createNamespace("Member list", { ready: true });
    const empty = await fixture.createNamespace("Member empty", { ready: true });
    await fixture.createAgent(listed.id, "Member visible Agent", nativeValues("m1"));
    // Allow row deletion so this layout check isolates the missing Create action.
    const member = await fixture.createAccountWithPolicy("agent-list-member", (principal) => {
      for (const namespace of [listed, empty]) {
        fixture.policy.roles.push({
          id: `role-agent-list-member-${namespace.id}`,
          namespaceId: namespace.id,
          permissions: [
            { action: "read", resourceKind: "namespace" },
            { action: "read", resourceKind: "agent" },
            { action: "delete", resourceKind: "agent" },
          ],
        });
        fixture.policy.bindings.push({
          id: `binding-agent-list-member-${namespace.id}`,
          namespaceId: namespace.id,
          subjectKind: "identity",
          subjectId: principal.id,
          roleId: `role-agent-list-member-${namespace.id}`,
        });
      }
    });
    const { page } = await newPage(t, fixture, { context: { viewport } });
    await login(page, fixture, `/console/agents?namespace=${listed.id}`, member.credentials);
    await page.getByText("Member visible Agent", { exact: true }).waitFor();

    // A full load has no recent input to excuse a shift.
    await page.addInitScript(recordLayoutShifts);
    await page.addInitScript(() => {
      globalThis.window.__createActionSeen = false;
      new globalThis.MutationObserver(() => {
        if (
          [...globalThis.document.querySelectorAll("button")].some(
            (node) => node.textContent === "Create Agent",
          )
        ) {
          globalThis.window.__createActionSeen = true;
        }
      }).observe(globalThis.document, { subtree: true, childList: true, attributes: true });
    });
    await page.reload();
    const note = page.getByText(AGENT_CREATE_DENIED);
    await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();
    await page.getByText("Reading deployment…").first().waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => globalThis.window.__createActionSeen), false);
    assert.equal(await note.count(), 0);
    const { shifts } = await takeLayoutShifts(page);
    // Headless Chromium reports a body entry when the page gets shorter; the list must not move.
    const listShifts = shifts.filter((entry) =>
      entry.sources.some((source) => !source.node.startsWith("BODY")),
    );
    assert.deepEqual(listShifts, []);

    // The empty state explains which Agents the member can see.
    await page.goto(`${fixture.origin}/console/agents?namespace=${empty.id}`);
    assert.equal(
      await page.getByRole("heading", { name: /^No Agents/ }).textContent(),
      "No Agents to show",
    );
    assert.equal(await note.count(), 0);
    await page
      .getByText("Agents you can read in this Namespace appear here.", { exact: true })
      .waitFor();
    assert.equal(await page.getByText(/Create an Agent in this Namespace/).count(), 0);

    // Create Agent by URL refuses up front instead of at submit.
    await page.goto(`${fixture.origin}/console/agents/new?namespace=${empty.id}`);
    await page.getByRole("heading", { name: "Creating Agents is not available" }).waitFor();
    await page.getByText(AGENT_CREATE_DENIED).waitFor();
    assert.equal(await page.getByRole("button", { name: "Start over" }).count(), 0);
    assert.equal(await page.getByRole("link", { name: "← Agents" }).isVisible(), true);
  });
}

test("a version editor without Agent update can recover a failed deployment from the draft", async (t) => {
  const { FIRST_ACTIVITY_WAIT_MS } = await importConsoleModule("agents/detail.mjs");
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Version editor");
  const agent = await fixture.createAgent(
    namespace.id,
    "Version editor Agent",
    nativeValues("v1"),
    {
      harnessAuth: { method: "runtime" },
    },
  );
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const failed = await fixture.deployAgent(namespace.id, agent.id);
  const editor = await fixture.createNamespaceMember("version-editor", namespace.id, [
    ...AGENT_READ,
    ["deploy", "agent"],
    ["update", "configuration"],
  ]);
  const path = "/namespaces/" + namespace.id + "/agents/" + agent.id;
  const { page } = await newPage(t, fixture);
  // The fixture has no deployment worker; supply its persisted failure record for v2.
  await page.route(`${fixture.origin}${path}/deployments/${failed.id}`, (route) =>
    route.fulfill({
      status: 200,
      json: {
        data: {
          deploymentId: failed.id,
          namespaceId: namespace.id,
          agentId: agent.id,
          status: "failed",
          error: persistedDeploymentError("RUNTIME_MODEL_PROBE_FAILED"),
          warnings: [],
          progress: null,
        },
        meta: { requestId: "req_test_version_editor_failure" },
      },
    }),
  );
  const requests = apiRequests(page, fixture.origin);
  // Hold the permission answer until the Versions list is built: the draft entry and the chooser
  // option must be labelled again when it lands (finding 2405).
  const firstPermissions = await holdRequests(t, page, `${fixture.origin}${path}/permissions`, {
    afterServer: true,
    once: true,
  });
  await page.clock.install();
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
    editor.credentials,
  );
  await firstPermissions.requested;
  // The held answer keeps the page behind its stand-in until the overview's bounded wait runs
  // out; run it out rather than wait for it.
  await page.clock.fastForward(FIRST_ACTIVITY_WAIT_MS);
  await versionChooser(page).waitFor();
  const summary = page.waitForResponse((r) => r.url().endsWith(path + "/permissions"));
  firstPermissions.release();
  const response = await summary;
  assert.equal(response.status(), 200);
  assert.deepEqual(wireBody(fixture, AgentCallerPermissionsResponse, await response.json()).data, {
    update: false,
    deploy: true,
    operate: false,
    interact: false,
    delete: false,
    administer: false,
    configurationUpdate: true,
    configurationRead: true,
    configurationSecretsOperate: true,
    configurationSecretsOperateDeniedBindings: [],
    agentSourcesOperate: false,
    deployGrantsSources: false,
    sandboxPolicyRead: false,
    readLogs: false,
  });

  // The header label confirms the page applied the permission answer before recovery is used.
  await page
    .locator(".agent-toolbar-actions")
    .getByRole("button", { name: "Open draft" })
    .waitFor();
  // Without Agent update the Versions list's draft entry is not called editable, nor read-only:
  // this caller can save the Configuration (finding 2405).
  await versionChooser(page).locator('option[value="draft"]').waitFor({ state: "attached" });
  // The narrow-width version chooser names the draft the same way.
  assert.equal(
    await page.locator("#revision-selector option[value=draft]").textContent(),
    "Draft · Editable Configuration",
  );
  const recovery = page.getByRole("region", { name: "Deployment needs attention" });
  await recovery
    .getByText("v2 failed its startup model check (RUNTIME_MODEL_PROBE_FAILED).", { exact: false })
    .waitFor();
  // This caller may edit the Configuration, so recovery opens it as such (finding 2450).
  await recovery.getByRole("link", { name: "Open Configuration draft", exact: true }).click();
  await recovery.getByRole("link", { name: "Open Configuration draft", exact: true }).waitFor();
  await page.getByRole("button", { name: "Edit Configuration" }).click();
  await openAdvancedSettings(page);
  await page.getByLabel("Configuration JSON").fill(JSON.stringify(nativeValues("edited")));
  // Hold the save's permission reread before it reaches the API, so the refreshed details render
  // first and the reread sees Configuration update revoked after the save.
  const permission = await holdRequests(t, page, `${fixture.origin}${path}/permissions`, {
    once: true,
  });
  const saving = page.waitForResponse(
    (r) =>
      r.request().method() === "PATCH" &&
      r.url().endsWith("/configurations/" + agent.configurationId),
  );
  await page.getByRole("button", { name: "Save Configuration" }).click();
  const saved = await saving;
  assert.equal(saved.status(), 200);
  assert.deepEqual(
    wireBody(fixture, ConfigurationResponse, await saved.json()).data.values,
    nativeValues("edited"),
  );
  await permission.requested;
  await page.getByText("Configuration saved.", { exact: true }).waitFor();
  assert.equal(
    await recovery.getByRole("link", { name: "Open Configuration draft", exact: true }).isVisible(),
    true,
  );
  const restoreGrants = revokeMemberGrant(fixture, "version-editor", ["update", "configuration"]);
  const reread = page.waitForResponse((r) => r.url().endsWith(path + "/permissions"));
  permission.release();
  assert.equal(
    wireBody(fixture, AgentCallerPermissionsResponse, await (await reread).json()).data
      .configurationUpdate,
    false,
  );
  // The reread applies to recovery: the Configuration is now read-only, so this deployer is
  // offered the draft to read and deploy.
  await recovery.getByRole("link", { name: "Open Configuration" }).waitFor({ state: "detached" });
  await recovery.getByRole("link", { name: "Open draft", exact: true }).waitFor();

  restoreGrants();
  await page.reload();

  const deploying = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith(path + "/deploy"),
  );
  await page.getByLabel("Development mode").check();
  await page.getByRole("button", { name: "Deploy new version" }).click();
  const deployed = await deploying;
  assert.equal(deployed.status(), 202);
  assert.equal(
    wireBody(fixture, AgentRevisionResponse, await deployed.json()).data.agentId,
    agent.id,
  );
  assert.equal(pathRequests(requests, "PATCH", path).length, 0);
});

// The Agent page's copy for a caller without Configuration update (finding 2421).
const CONFIGURATION_READ_ONLY = CONFIGURATION_UPDATE_DENIED;
const CHANNELS_READ_ONLY = `These are the version draft’s channel settings. ${CONFIGURATION_READ_ONLY}`;
// Slack Socket Mode reading its tokens from SLACK_APP_TOKEN and SLACK_BOT_TOKEN, which a test
// binds to Credential Sources or leaves unbound.
const SOCKET_SLACK = {
  enabled: true,
  mode: "socket",
  appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
  botToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" },
  dmPolicy: "allowlist",
  groupPolicy: "allowlist",
  allowFrom: ["U123"],
  channels: { C123: { requireMention: true } },
};

// A member who can only read the Agent views its draft: the saved JSON with no editor whose
// Save answers 403, and no editor's copy or checklist (finding 2421).
test("a reader without update views the version draft read-only", async (t) => {
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Draft reader");
  const agent = await fixture.createAgent(namespace.id, "Draft reader Agent", nativeValues("v1"), {
    harnessAuth: { method: "runtime" },
  });
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const reader = await fixture.createNamespaceMember("draft-reader", namespace.id, AGENT_READ);
  const path = "/namespaces/" + namespace.id + "/agents/" + agent.id;
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const permissions = page.waitForResponse((r) => r.url().endsWith(path + "/permissions"));
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
    reader.credentials,
  );
  assert.deepEqual(
    wireBody(fixture, AgentCallerPermissionsResponse, await (await permissions).json()).data,
    {
      update: false,
      deploy: false,
      operate: false,
      interact: false,
      delete: false,
      administer: false,
      configurationUpdate: false,
      configurationRead: true,
      configurationSecretsOperate: false,
      configurationSecretsOperateDeniedBindings: [],
      agentSourcesOperate: false,
      deployGrantsSources: false,
      sandboxPolicyRead: false,
      readLogs: false,
    },
  );
  await page.getByText(CONFIGURATION_READ_ONLY, { exact: true }).waitFor();
  await page.getByText("View native Configuration", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Edit Configuration" }).count(), 0);
  assert.equal(
    await page.getByRole("button", { name: "Enable gateway password access" }).count(),
    0,
  );
  await page.getByText(READ_ONLY_DRAFT_NOTICE, { exact: true }).waitFor();
  assert.equal(await page.getByText(/New version\. Changes affect/).count(), 0);
  // The draft card names the draft; Deploy says why it is disabled, with no editor's steps.
  await page
    .getByRole("heading", { name: "Version draft", exact: true, includeHidden: true })
    .waitFor({ state: "attached" });
  assert.equal(await page.getByRole("heading", { name: "Prepare this version" }).count(), 0);
  assert.equal(
    await page.getByText("Edit and save Configuration, plugins, or Channels").isVisible(),
    false,
  );
  await page.getByText(AGENT_DEPLOY_NOT_INCLUDED, { exact: true }).waitFor();
  const entry = versionChooser(page).locator('option[value="draft"]');
  await entry.filter({ hasText: "Read-only Configuration" }).waitFor({ state: "attached" });

  // Plugin selections are an Agent-side save. The reader reads them, with no editor's copy, and
  // the page does not ask for the policy capabilities, a read that needs Agent update and would
  // answer 403 (finding 2436).
  await page.getByRole("tab", { name: "Plugins", exact: true }).click();
  await page.getByText(PLUGINS_READ_ONLY, { exact: true }).waitFor();
  // The version notice addresses the reader too, not an editor whose changes reach the next
  // deployment (finding 2455).
  await page.getByText(READ_ONLY_DRAFT_NOTICE, { exact: true }).waitFor();
  assert.equal(await page.getByText(/^Plugin changes to this Agent appear/).count(), 0);
  // A read-only summary: no editor, no disabled Save or Discard, no instructions (finding 2455).
  assert.equal(await page.getByLabel("Plugin selections JSON", { exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: /Save plugin|Discard/ }).count(), 0);
  await expectNoText(
    page,
    /remains editable|Save selections on this Agent|No plugin changes|Select plugins/,
  );
  assert.deepEqual(pathRequests(requests, "GET", `${path}/plugins/capabilities`), []);

  // A viewer can inspect the admitted version and its deployment independently of draft access.
  await page.goto(
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration").href,
  );
  await page.getByText("View access", { exact: true }).waitFor();
  await page.getByRole("heading", { name: "Configuration snapshot" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Open draft", exact: true }).count(), 0);
  assert.equal(await page.getByRole("link", { name: /^Draft / }).count(), 0);
  const tabs = page.getByRole("tablist", { name: "Agent configuration views" });
  assert.deepEqual(await tabs.getByRole("tab").allTextContents(), [
    "Configuration",
    "Plugins",
    "Channels",
    "Workspace files",
    "Automations",
    "Deployment",
  ]);
  await tabs.getByRole("tab", { name: "Workspace files" }).click();
  await page.getByRole("tab", { name: /AGENTS.md/ }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Save AGENTS.md" }).count(), 0);
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

// The permission answer can land after a version's page or the Plugins tab is drawn. A reader's
// Edit current Configuration disappears in place, and the Plugins tab waits
// for the answer before it reads the policy capabilities, which need Agent update (finding 2436).
test("a late permission answer hides a reader's draft entry and skips plugin capabilities", async (t) => {
  const { FIRST_ACTIVITY_WAIT_MS } = await importConsoleModule("agents/detail.mjs");
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Late plugin reader");
  const agent = await fixture.createAgent(namespace.id, "Late plugin Agent", nativeValues("v1"), {
    harnessAuth: { method: "runtime" },
  });
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const reader = await fixture.createNamespaceMember(
    "late-plugin-reader",
    namespace.id,
    AGENT_READ,
  );
  const path = "/namespaces/" + namespace.id + "/agents/" + agent.id;
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const capabilities = () => pathRequests(requests, "GET", `${path}/plugins/capabilities`);
  const firstAnswer = await holdRequests(t, page, `${fixture.origin}${path}/permissions`, {
    afterServer: true,
    once: true,
  });
  await page.clock.install();
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
    reader.credentials,
  );
  await firstAnswer.requested;
  // The held answer keeps the page behind its stand-in until the overview's bounded wait runs
  // out; run it out rather than wait for it.
  await page.clock.fastForward(FIRST_ACTIVITY_WAIT_MS);
  const snapshot = page
    .locator("section.agent-card")
    .filter({ has: page.getByRole("heading", { name: "Configuration snapshot" }) });
  const settings = page
    .locator("section.agent-card")
    .filter({ has: page.getByRole("heading", { name: "Settings", exact: true }) });
  // While permissions are pending, the snapshot is readable without exposing draft actions.
  await snapshot.getByRole("heading", { name: "Configuration snapshot" }).waitFor();
  assert.equal(
    await settings.getByRole("button", { name: "Edit current Configuration" }).count(),
    0,
  );
  const draftLinks = snapshot.getByRole("link", { name: /^Draft (credentials|repositories)$/ });
  assert.equal(await draftLinks.count(), 0);
  firstAnswer.release();
  await page.getByText("View access", { exact: true }).waitFor();
  assert.equal(await settings.getByRole("button", { name: "Open draft", exact: true }).count(), 0);
  assert.equal(
    await settings.getByRole("button", { name: "Edit current Configuration" }).count(),
    0,
  );
  assert.equal(await draftLinks.count(), 0);

  const secondAnswer = await holdRequests(t, page, `${fixture.origin}${path}/permissions`, {
    afterServer: true,
    once: true,
  });
  await page.goto(detailUrl(fixture, namespace.id, agent.id, "draft", "plugins").href);
  await secondAnswer.requested;
  await page.getByLabel("Plugin selections JSON", { exact: true }).waitFor({ state: "attached" });
  assert.deepEqual(capabilities(), []);
  secondAnswer.release();
  await page.getByText(PLUGINS_READ_ONLY, { exact: true }).waitFor();
  assert.deepEqual(capabilities(), []);
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

test("Agent Refresh restores draft navigation after Configuration read is regranted", async (t) => {
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Restored draft read");
  const agent = await fixture.createAgent(namespace.id, "Draft read Agent", nativeValues("draft"), {
    harnessAuth: { method: "runtime" },
  });
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const member = await fixture.createNamespaceMember("restored-draft-read", namespace.id, [
    ...AGENT_READ,
    ["update", "configuration"],
  ]);
  const restore = revokeMemberGrant(fixture, "restored-draft-read", ["read", "configuration"]);
  const { page } = await newPage(t, fixture);
  const draft = detailUrl(fixture, namespace.id, agent.id, "draft", "configuration");
  await login(page, fixture, draft, member.credentials);
  await page.getByRole("heading", { name: "Configuration unavailable" }).waitFor();

  // Regrant read while this browser tab still remembers the refusal.
  restore();
  await page.goto(
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration").href,
  );
  await page.getByRole("heading", { name: "Configuration snapshot" }).waitFor();
  const openDraft = page.getByRole("button", { name: "Open draft", exact: true });
  assert.equal(await openDraft.count(), 0);

  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await openDraft.waitFor();
  const configUrl = `${fixture.origin}/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  const read = responseTo(page, "GET", configUrl);
  await openDraft.click();
  assert.equal((await read).status(), 200);
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).waitFor();
});

// Agent update and Configuration update are separate grants. A member with only Agent update
// keeps the Agent's own editors, but the draft's Configuration, its Versions entry and Channels
// say they are read-only, so no Save answers 403 (finding 2421).
test("an Agent editor without Configuration update sees the Configuration read-only", async (t) => {
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Agent-only editor");
  const agent = await fixture.createAgent(namespace.id, "Agent-only Agent", nativeValues("v1"), {
    harnessAuth: { method: "runtime" },
  });
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const member = await fixture.createNamespaceMember("agent-only-editor", namespace.id, [
    ...AGENT_READ,
    ["update", "agent"],
  ]);
  const path = "/namespaces/" + namespace.id + "/agents/" + agent.id;
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const permissions = page.waitForResponse((r) => r.url().endsWith(path + "/permissions"));
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
    member.credentials,
  );
  assert.deepEqual(
    wireBody(fixture, AgentCallerPermissionsResponse, await (await permissions).json()).data,
    {
      update: true,
      deploy: false,
      operate: false,
      interact: false,
      delete: false,
      administer: false,
      configurationUpdate: false,
      configurationRead: true,
      configurationSecretsOperate: false,
      configurationSecretsOperateDeniedBindings: [],
      agentSourcesOperate: true,
      deployGrantsSources: false,
      sandboxPolicyRead: false,
      readLogs: false,
    },
  );
  await page.getByText(CONFIGURATION_READ_ONLY, { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Edit Configuration" }).count(), 0);
  // The draft stays a new version (this member can change the Agent's own settings), but its
  // Configuration is not called editable.
  const entry = page.locator("#revision-selector option[value=draft]");
  await entry.filter({ hasText: "Read-only Configuration" }).waitFor({ state: "attached" });
  assert.equal(
    await page.locator("#revision-selector option[value=draft]").textContent(),
    "Draft · Read-only Configuration",
  );
  // Agent update alone keeps the draft a member can change, so the notice is not a reader's.
  await page
    .getByText(
      "New version. Changes affect future deployments using this Configuration. Admitted versions stay unchanged.",
      { exact: true },
    )
    .waitFor();
  await page.getByRole("tab", { name: "Channels", exact: true }).click();
  await page.getByText(CHANNELS_READ_ONLY, { exact: true }).waitFor();
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

// Deploy is its own grant. A member who can deploy the draft but change none of it reads it, and
// keeps the checklist of what the next deployment needs. Deploy's status says what is missing and
// that this member cannot change the draft to fix it (finding 2421).
test("a deployer without update keeps the draft checklist", async (t) => {
  const fixture = await createConsoleAppFixture(t, { dedicatedModelDelivery: () => "direct" });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Draft deployer", { ready: true });
  // Slack is on and its token Sources are not bound, so the draft is not ready to deploy.
  const agent = await fixture.createAgent(
    namespace.id,
    "Draft deployer Agent",
    nativeValues("slack", { harnessId: "codex", channels: { slack: SOCKET_SLACK } }),
    { executionMode: "dedicated" },
  );
  // Exact Source operate is sufficient for a known startup binding; discovery read is absent.
  const deployer = await fixture.createNamespaceMember("draft-deployer", namespace.id, [
    ...AGENT_READ,
    ["deploy", "agent"],
  ]);
  assert.equal(agent.harnessAuth?.method, "credential_source");
  grantRole(fixture.policy, deployer.principal.id, {
    id: `source-operate-${randomUUID()}`,
    namespaceId: namespace.id,
    permissions: { credential_source: ["operate"] },
    resource: { kind: "credential_source", id: agent.harnessAuth.sourceId },
  });
  const path = "/namespaces/" + namespace.id + "/agents/" + agent.id;
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const permissions = page.waitForResponse((r) => r.url().endsWith(path + "/permissions"));
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
    deployer.credentials,
  );
  const answer = wireBody(
    fixture,
    AgentCallerPermissionsResponse,
    await (await permissions).json(),
  ).data;
  assert.equal(answer.deploy, true);
  assert.equal(answer.update, false);
  assert.equal(answer.configurationUpdate, false);
  assert.equal(answer.modelDelivery?.dedicatedModelDelivery, "direct");
  await page.getByText("Harness destination", { exact: true }).click();
  await page
    .getByText(
      "Startup API keys use the Installation-configured provider destination. Codex PATs use their fixed destination. Model provider overrides are unavailable.",
      { exact: true },
    )
    .waitFor();
  assert.equal(await page.getByLabel("Harness settings", { exact: true }).isVisible(), false);
  assert.equal(
    requests.some(({ method, path }) => method === "GET" && path.includes("/credential-sources/")),
    false,
  );
  await page.getByText(READ_ONLY_DRAFT_NOTICE, { exact: true }).waitFor();
  await page.getByRole("heading", { name: "Prepare this version", exact: true }).waitFor();
  assert.equal(await page.getByRole("heading", { name: "Version draft", exact: true }).count(), 0);
  await page
    .locator(".agent-draft-actions")
    .getByText(/\. Your access does not include changing this version draft\.$/)
    .waitFor();
});

// The permission answer can land after the draft is drawn; nothing waits for it. When it denies
// Configuration update, the Channels tab, the draft card and the Credentials tab's Channel
// credentials panel turn read-only in place (findings 2421, 2432).
test("a late permission answer turns a reader's Channels and channel credentials read-only", async (t) => {
  const { FIRST_ACTIVITY_WAIT_MS } = await importConsoleModule("agents/detail.mjs");
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Late reader answer", { ready: true });
  // Slack is on and its token Sources are not bound yet, so an editor's draft offers to set them.
  const agent = await fixture.createAgent(
    namespace.id,
    "Late reader Agent",
    nativeValues("slack", { harnessId: "codex", channels: { slack: SOCKET_SLACK } }),
    { executionMode: "dedicated" },
  );
  const reader = await fixture.createNamespaceMember("late-reader", namespace.id, [
    ...AGENT_READ,
    ["read", "credential_source"],
  ]);
  const path = "/namespaces/" + namespace.id + "/agents/" + agent.id;
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const firstPermissions = await holdRequests(t, page, `${fixture.origin}${path}/permissions`, {
    afterServer: true,
    once: true,
  });
  await page.clock.install();
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "channels"),
    reader.credentials,
  );
  await firstPermissions.requested;
  // The held answer keeps the page behind its stand-in until the overview's bounded wait runs
  // out; run it out rather than wait for it.
  await page.clock.fastForward(FIRST_ACTIVITY_WAIT_MS);
  // Until the answer lands the page assumes an editor.
  await page.getByText(/^Save and Disable update only the shared Configuration draft\./).waitFor();
  await page.getByRole("button", { name: "Set up credentials", exact: true }).waitFor();
  const answer = page.waitForResponse((r) => r.url().endsWith(path + "/permissions"));
  firstPermissions.release();
  assert.equal(
    wireBody(fixture, AgentCallerPermissionsResponse, await (await answer).json()).data
      .configurationUpdate,
    false,
  );
  await page.getByText(CHANNELS_READ_ONLY, { exact: true }).waitFor();
  // Each channel card, Slack and Microsoft Teams, says why its editor is unavailable.
  const readOnlyCards = page.getByText("Read-only with your access.", { exact: true });
  await readOnlyCards.first().waitFor();
  assert.equal(await readOnlyCards.count(), 2);
  // A reader's card offers no editor's action; Deploy says why it is disabled.
  await page
    .getByRole("button", { name: "Set up credentials", exact: true })
    .waitFor({ state: "hidden" });
  await page.getByText(AGENT_DEPLOY_NOT_INCLUDED, { exact: true }).waitFor();

  // The Channel credentials panel was built before the answer, with enabled pickers.
  await page.getByRole("tab", { name: "Credentials", exact: true }).click();
  await page.getByRole("heading", { name: "Channel credentials" }).waitFor();
  await page
    .getByText(
      "Your access does not include editing this Configuration, so its channel credentials are read-only.",
      { exact: true },
    )
    .waitFor();
  assert.equal(await page.getByLabel("Slack app token").isDisabled(), true);
  assert.equal(await page.getByLabel("Slack bot token").isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: "Save channel credentials" }).count(), 0);
  // A disabled picker says what is bound, not how to choose or create a credential (finding 2438).
  const channelSecrets = page.locator("section.channel-secrets");
  assert.equal(
    await channelSecrets.getByRole("option", { name: "Choose a Credential Source" }).count(),
    2,
  );
  assert.equal(
    await channelSecrets.getByText("Choose an existing Secret or create a new one.").count(),
    0,
  );
  // At desktop width the Channel credentials card is as wide as the Harness authentication card
  // above it (finding 2438).
  await page.setViewportSize({ width: 1440, height: 900 });
  const width = (locator: Locator) =>
    locator.evaluate((node) => node.getBoundingClientRect().width);
  assert.equal(
    await width(channelSecrets),
    await width(page.locator("form:has(#harness-auth-method)")),
  );
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

// Agent PATCH checks its Harness Source independently from the Configuration's Source.
test("Agent save hints report a denied Harness Source without making Configuration read-only", async (t) => {
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(t, "Harness names");
  const bound = (await enroll("Plugin token", "synthetic")).source;
  const agent = await fixture.createAgent(
    namespace.id,
    "Harness names Agent",
    nativeValues("${EXTERNAL_PLUGIN_A}", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      secretBindings: { EXTERNAL_PLUGIN_A: { source: bound.ref, delivery: { type: "env" } } },
    },
  );
  const member = await fixture.createNamespaceMember("harness-names", namespace.id, [
    ...AGENT_READ,
    ["update", "configuration"],
    ["update", "agent"],
    ["read", "credential_source"],
  ]);
  // The caller operates exactly the Configuration Source, but not the separate Harness Source.
  grantRole(fixture.policy, member.principal.id, {
    id: `source-operate-${randomUUID()}`,
    namespaceId: namespace.id,
    permissions: { credential_source: ["operate"] },
    resource: { kind: "credential_source", id: bound.id },
  });
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const auth = wireBody(fixture, AgentResponse, (await fixture.request("GET", path)).body).data
    .harnessAuth;
  assert.equal(auth?.method, "credential_source");
  assert.ok(auth && auth.method === "credential_source");
  const session = await fixture.signIn(member.credentials);
  for (const body of [{ plugins: {} }, { harnessAuth: auth }]) {
    const refused = await fixture.request("PATCH", path, {
      session,
      body: { configurationId: agent.configurationId, ...body },
    });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
  }
  const { page } = await newPage(t, fixture);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"),
    member.credentials,
  );
  const reason = AGENT_SOURCES_DENIED;
  await page.getByText(reason, { exact: true }).waitFor();
  await page.getByRole("tab", { name: "Credentials", exact: true }).click();
  await page.getByText(reason, { exact: true }).waitFor();
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).waitFor();
  assert.equal(await page.getByText(reason, { exact: true }).count(), 0);
});

// A tab parked before the answer landed is shown again with the answer applied (finding 2421).
test("a Channels tab parked before a reader's permission answer returns read-only", async (t) => {
  const { FIRST_ACTIVITY_WAIT_MS } = await importConsoleModule("agents/detail.mjs");
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Parked reader tab");
  const agent = await fixture.createAgent(namespace.id, "Parked reader Agent", nativeValues("v1"), {
    harnessAuth: { method: "runtime" },
  });
  const reader = await fixture.createNamespaceMember("parked-reader", namespace.id, AGENT_READ);
  const path = "/namespaces/" + namespace.id + "/agents/" + agent.id;
  const { page } = await newPage(t, fixture);
  const firstPermissions = await holdRequests(t, page, `${fixture.origin}${path}/permissions`, {
    afterServer: true,
    once: true,
  });
  await page.clock.install();
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "channels"),
    reader.credentials,
  );
  await firstPermissions.requested;
  // The held answer keeps the page behind its stand-in until the overview's bounded wait runs
  // out; run it out rather than wait for it.
  await page.clock.fastForward(FIRST_ACTIVITY_WAIT_MS);
  await page.getByText(/^Save and Disable update only the shared Configuration draft\./).waitFor();
  // Park the editor's Channels view, then let the answer land on the Configuration tab.
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByRole("button", { name: "Edit Configuration" }).waitFor();
  firstPermissions.release();
  await page.getByText(CONFIGURATION_READ_ONLY, { exact: true }).waitFor();
  await page.getByRole("tab", { name: "Channels", exact: true }).click();
  await expectNoText(page, /^Save and Disable update only the shared Configuration draft\./, () =>
    page.getByText(CHANNELS_READ_ONLY, { exact: true }).waitFor(),
  );
});

// A draft refresh reads the permission answer again. When the reread revokes Configuration
// update after the rebuilt tab was drawn, the notice, the Versions entry and the Configuration
// tab turn read-only without a page Refresh (finding 2421).
test("a permission reread after a save turns the draft read-only", async (t) => {
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Reread revocation");
  const agent = await fixture.createAgent(namespace.id, "Reread Agent", nativeValues("v1"), {
    harnessAuth: { method: "runtime" },
  });
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const editor = await fixture.createNamespaceMember("reread-editor", namespace.id, [
    ...AGENT_READ,
    ["update", "configuration"],
  ]);
  const path = "/namespaces/" + namespace.id + "/agents/" + agent.id;
  const { page } = await newPage(t, fixture);
  const permissions = page.waitForResponse((r) => r.url().endsWith(path + "/permissions"));
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
    editor.credentials,
  );
  assert.equal(
    wireBody(fixture, AgentCallerPermissionsResponse, await (await permissions).json()).data
      .configurationUpdate,
    true,
  );
  const entry = versionChooser(page).locator('option[value="draft"]');
  await entry.filter({ hasText: "Editable Configuration" }).waitFor({ state: "attached" });
  // Configuration update alone keeps the draft editable, so the notice is not a reader's.
  await page
    .getByText(
      "New version. Changes affect future deployments using this Configuration. Admitted versions stay unchanged.",
      { exact: true },
    )
    .waitFor();
  await page.getByRole("button", { name: "Edit Configuration" }).click();
  await openAdvancedSettings(page);
  await page.getByLabel("Configuration JSON").fill(JSON.stringify(nativeValues("edited")));
  // The save reaches the API with the grant; the grant is revoked before its answer returns, so
  // the draft refresh's reread denies Configuration update.
  const patch = await holdRequests(
    t,
    page,
    `${fixture.origin}/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
    { method: "PATCH", afterServer: true, once: true },
  );
  const reread = await holdRequests(t, page, `${fixture.origin}${path}/permissions`, {
    afterServer: true,
    once: true,
  });
  await page.getByRole("button", { name: "Save Configuration" }).click();
  await patch.requested;
  revokeMemberGrant(fixture, "reread-editor", ["update", "configuration"]);
  patch.release();
  await reread.requested;
  // The rebuilt tab is drawn from the previous answer while the reread is held.
  await page.getByText("Configuration saved.", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Edit Configuration" }).waitFor();
  const answer = page.waitForResponse((r) => r.url().endsWith(path + "/permissions"));
  reread.release();
  assert.equal(
    wireBody(fixture, AgentCallerPermissionsResponse, await (await answer).json()).data
      .configurationUpdate,
    false,
  );
  await page.getByText(READ_ONLY_DRAFT_NOTICE, { exact: true }).waitFor();
  await entry.filter({ hasText: "Read-only Configuration" }).waitFor({ state: "attached" });
  await page.getByText(CONFIGURATION_READ_ONLY, { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Edit Configuration" }).count(), 0);
});

test("a negative permission answer reaching an open Stop or Delete dialog prevents submission", async (t) => {
  const { FIRST_ACTIVITY_WAIT_MS } = await importConsoleModule("agents/detail.mjs");
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Open confirmation");
  const agent = await fixture.createAgent(
    namespace.id,
    "Confirmation race Agent",
    nativeValues("race"),
    {
      harnessAuth: { method: "runtime" },
    },
  );
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const viewer = await fixture.createNamespaceMember(
    "confirmation-viewer",
    namespace.id,
    AGENT_READ,
  );
  const url = detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration");
  const permissionPath =
    fixture.origin + "/namespaces/" + namespace.id + "/agents/" + agent.id + "/permissions";
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await page.clock.install();
  for (const action of ["Stop", "Delete"]) {
    // Delay delivery, not authorization: these are the controller's actual flags for this viewer.
    const permissions = await holdRequests(t, page, permissionPath, {
      afterServer: true,
      timeout: 0,
    });
    if (action === "Stop") {
      await login(page, fixture, url, viewer.credentials);
    } else {
      await page.goto(url.href);
    }
    const received = await permissions.requested;
    assert.ok(received);
    // The held answer keeps the page behind its stand-in until the overview's bounded wait runs
    // out; run it out rather than wait for it.
    await page.clock.fastForward(FIRST_ACTIVITY_WAIT_MS);
    assert.deepEqual(
      {
        status: received.status(),
        data: wireBody(fixture, AgentCallerPermissionsResponse, await received.json()).data,
      },
      {
        status: 200,
        data: {
          update: false,
          deploy: false,
          operate: false,
          interact: false,
          delete: false,
          administer: false,
          configurationUpdate: false,
          configurationRead: true,
          configurationSecretsOperate: false,
          configurationSecretsOperateDeniedBindings: [],
          agentSourcesOperate: false,
          deployGrantsSources: false,
          sandboxPolicyRead: false,
          readLogs: false,
        },
      },
    );

    await page.getByRole("button", { name: action + " Agent", exact: true }).click();
    const dialog = page.getByRole("dialog");
    const confirm = dialog.getByRole("button", {
      name: action === "Stop" ? "Stop Agent" : "Permanently delete Agent",
    });
    await confirm.focus();
    permissions.release();
    const refusal = dialog.getByText(/Your access does not include/);
    await refusal.waitFor();
    const reason = text(await refusal.textContent()).trim();
    assert.equal(await confirm.isDisabled(), true);
    assert.equal(
      await page.evaluate(() => globalThis.document.activeElement?.textContent),
      "Cancel",
    );
    // The confirmation stays in the Tab order, described by the refusal, and sends nothing
    // (finding 2935).
    await expectReachableReason(page, confirm, reason);
    // Exercise the submit guard separately from the button's disabled behavior.
    await confirm.dispatchEvent("click");
    await settlePageRequests(page);
    assert.deepEqual(nonAuthWriteRequests(requests), []);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await page.locator("dialog[open]").waitFor({ state: "detached" });
    // The row this viewer used stays, with the reason, instead of vanishing under them.
    const row = page.getByRole("region", { name: action + " Agent", exact: true });
    await row
      .getByRole("status")
      .getByText(/Your access does not include/)
      .waitFor();
    const control = row.getByRole("button", { name: action + " Agent", exact: true });
    assert.equal(await control.isDisabled(), true);
    // Focus returns to the row's control, which stays focusable and says why, as on the Agents
    // list (findings 2926, 2935).
    await page
      .waitForFunction(
        (name) => {
          const active = globalThis.document.activeElement;
          return (
            active?.closest("section")?.querySelector("h3")?.textContent === name &&
            active.getAttribute("aria-disabled") === "true"
          );
        },
        action + " Agent",
        { timeout: 3000 },
      )
      .catch(async (error) => {
        const active = await page.evaluate(() => globalThis.document.activeElement?.outerHTML);
        throw new Error(`focus is on ${active?.slice(0, 200)}`, { cause: error });
      });
    await expectReachableReason(page, control, reason);
    await page.unroute(permissionPath);
  }
});

test("a null revision-history rejection preserves the readable draft Configuration", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Rejected history", { ready: true });
  const agent = await fixture.createAgent(
    namespace.id,
    "Rejected History Agent",
    nativeValues("rejected-history"),
  );
  const { page }: { page: Page } = await newPage(t, fixture);
  await page.addInitScript((path: string) => {
    const originalFetch = globalThis.fetch.bind(globalThis);
    const target = new URL(path, globalThis.location.origin);
    let rejected = false;
    globalThis.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, globalThis.location.href);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (!rejected && method === "GET" && url.href === target.href) {
        rejected = true;
        // Inject a JS boundary rejection: falsy reasons must not look like empty history.
        return Promise.reject(null);
      }
      return originalFetch(input, init);
    };
  }, `/namespaces/${namespace.id}/agents/${agent.id}/revisions`);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByText(/Version history unavailable\./).waitFor({ state: "visible" });
  await page
    .locator(".configuration-draft-editor")
    .getByText("View native Configuration")
    .waitFor({ state: "visible" });
  assert.equal(await page.getByText(/No readable versions\./).count(), 0);
});

// A `null` passed to replaceChildren is painted as the text "null" (finding 1567).
test("the draft Configuration card paints no stray text beside its controls", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Configuration card", { ready: true });
  const agent = await fixture.createAgent(
    namespace.id,
    "Configuration Card Agent",
    nativeValues("card"),
  );
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByRole("heading", { name: "Configuration Card Agent" }).waitFor();
  const card = page.locator(".configuration-draft-editor");
  const strayText = () =>
    card.evaluate((node) =>
      [...node.childNodes]
        .filter((child) => child.nodeType === child.TEXT_NODE)
        .map((child) => child.textContent),
    );

  await card.getByText("View native Configuration").waitFor();
  assert.deepEqual(await strayText(), []);

  await page.getByRole("button", { name: "Edit Configuration" }).click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await card.getByText("View native Configuration").waitFor();
  assert.deepEqual(await strayText(), []);
});

// Replacing a denied Source changes the Agent-side permission answer. A previously drawn tab
// must wait for that answer and become editable when the real reread completes.
test("a parked Plugins tab becomes editable after a denied Slack Source is replaced", async (t) => {
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
    t,
    "Slack Source permission refresh",
  );
  const app = (await enroll("App", "xapp")).source;
  const denied = (await enroll("Denied bot")).source;
  const replacement = (await enroll("Replacement bot")).source;
  const agent = await fixture.createAgent(
    namespace.id,
    "Source permission Agent",
    nativeValues("source-permissions", {
      harnessId: "codex",
      channels: { slack: SOCKET_SLACK },
    }),
    {
      executionMode: "dedicated",
      secretBindings: {
        SLACK_APP_TOKEN: { source: app.ref, delivery: { type: "env" } },
        SLACK_BOT_TOKEN: { source: denied.ref, delivery: { type: "env" } },
      },
    },
  );
  restrict(fixture.policy, "operate", "credential_source", {
    namespaceId: namespace.id,
    resourceId: denied.id,
  });
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  await page.getByText(PLUGINS_READ_ONLY, { exact: true }).waitFor();
  await page.getByRole("tab", { name: "Credentials", exact: true }).click();
  await page.getByLabel("Slack bot token", { exact: true }).selectOption(replacement.id);
  const reread = await holdRequests(
    t,
    page,
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/permissions`,
    {
      method: "GET",
      once: true,
      afterServer: true,
    },
  );
  await page.getByRole("button", { name: "Save channel credentials" }).click();
  await reread.requested;
  await page.getByRole("tab", { name: "Plugins", exact: true }).click();
  await page.getByText(PLUGINS_READ_ONLY, { exact: true }).waitFor();
  reread.release();
  await page.getByRole("button", { name: "Save plugin selections" }).waitFor();
});

test("a member authentication save receipt follows Deploy permission", async (t) => {
  const { fixture, namespace, enroll, createAgent } = await proxyHarnessFixture(
    t,
    "Authentication receipt",
    true,
  );
  const first = await enroll("First model");
  const second = await enroll("Second model");
  const agent = await createAgent("Authentication receipt", first);
  const member = await fixture.createNamespaceMember("receipt-editor", namespace.id, MEMBER_WRITE);
  const { page } = await newPage(t, fixture);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"),
    member.credentials,
  );
  const picker = page.getByLabel("Model credential", { exact: true });
  await picker.selectOption(second.id);
  await page.getByRole("button", { name: "Save authentication source", exact: true }).click();
  const receipt = page.getByRole("status").filter({ hasText: "Authentication source saved." });
  await receipt.filter({ hasText: "Deployment grants this Agent access" }).waitFor();
  t.after(revokeMemberGrant(fixture, "receipt-editor", ["deploy", "agent"]));
  await refocus(page);
  await receipt
    .filter({ hasText: "Ask someone who can deploy this Agent" })
    .waitFor({ timeout: 5000 });
  assert.equal(await picker.inputValue(), second.id);
  await picker.selectOption(first.id);
  assert.equal(await receipt.count(), 0);
});
