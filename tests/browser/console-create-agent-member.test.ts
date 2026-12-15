import {
  expectCreateAccess,
  expectCreateRefused,
  waitForCreateFormReads,
  openCreateTab,
  useDefaultPreset,
} from "./console-agents-ui-test-support.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { provisioningJob, routeProvisioningJob } from "./console-provisioning-job-fixture.ts";
import test, { type TestContext } from "node:test";
import type { Page, Route } from "playwright";

import type { ErrorResponse } from "../../packages/contracts/src/api/common.ts";
import {
  AgentListResponse,
  AgentResponse,
  type ConfigurationResponse,
  NamespaceListResponse,
  type NamespaceWire,
  type CredentialSourceWire,
} from "../../packages/contracts/src/api/resources.ts";

import { apiErrorResponse } from "../helpers/api-error-response.ts";
import { authorizationDenials, createConsoleAppFixture } from "../helpers/console-app.mjs";
import { createReadyConsoleNamespace } from "../helpers/console-ready-namespace.ts";
import { grantConfiguredNamespaceRole, liftRestriction, restrict } from "../helpers/iam-grants.ts";
import {
  focusedId,
  hasFocus,
  holdRequests,
  login,
  MEMBER_WRITE,
  memberWriteWithout,
  newPage,
  settledView,
  shippedPreset,
  waitForEnabled,
} from "./console-agents-browser-helpers.ts";
import { fulfillPatchedJson } from "./console-patched-response.ts";
import { responseTo } from "./console-action-helpers.ts";
import { refocus } from "./console-refocus-helpers.ts";
import {
  AGENT_CREATE_DENIED,
  CONFIGURATION_CREATE_REFUSED,
  AGENT_CREATE_PERMISSIONS_UNREAD,
} from "../helpers/refusal-access.ts";

// Create Agent for a Namespace member (UX plan A2, spec 3.11; findings 1901, 493). The real
// Native IAM Driver answers every read and write: the member's GET /installation is refused, and
// the Namespace's permission answer says whether it may create Agents.

const defaultCodexPreset = await shippedPreset("default-codex");

const ACCESS_FROM_PRESET =
  "You can create Agents in Member team. Installation-wide capabilities are not readable with your access, so the options below come from this Namespace's Presets.";
const MEMBER_CREDENTIAL_ACCESS =
  "Deploying the new Agent gives it access to the Credential Sources it uses.";

// Every console API answer, as "METHOD path status".
function apiResponses(page: Page, origin: string) {
  const answers: string[] = [];
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (url.origin === origin && !url.pathname.startsWith("/console")) {
      answers.push(`${response.request().method()} ${url.pathname} ${response.status()}`);
    }
  });
  return answers;
}

// The new-Agent repository choices reads among them.
const repositoryReads = (answers: string[]) =>
  answers.filter((answer) => answer.includes("/repository-options "));

function grantSourceOperate(
  fixture: Awaited<ReturnType<typeof createConsoleAppFixture>>,
  namespaceId: string,
  principal: { id: string },
  sourceId: string,
) {
  const roleId = `source-operate-${principal.id}`;
  if (!fixture.policy.roles.some(({ id }) => id === roleId)) {
    fixture.policy.roles.push({
      id: roleId,
      namespaceId,
      permissions: [{ action: "operate", resourceKind: "credential_source" }],
    });
  }
  const id = `${roleId}-${sourceId}`;
  fixture.policy.bindings.push({
    id,
    namespaceId,
    subjectKind: "identity",
    subjectId: principal.id,
    roleId,
    resourceKind: "credential_source",
    resourceId: sourceId,
  });
  return {
    revoke() {
      const index = fixture.policy.bindings.findIndex((binding) => binding.id === id);
      assert.notEqual(index, -1);
      fixture.policy.bindings.splice(index, 1);
    },
  };
}

async function setup(t: TestContext, agentProvisioning = false) {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Member team", {
    defaultPresets: [defaultCodexPreset],
    agentProvisioning,
    dedicatedModelDelivery: () => "direct",
  });
  const source = await fixture.createStaticSource(
    namespace.id,
    "Team OpenAI key",
    "synthetic-member-team",
  );
  return { fixture, namespace, source };
}

async function fillDefaultPreset(page: Page, source: CredentialSourceWire, name: string) {
  await useDefaultPreset(page);
  await fillDefaultPresetFields(page, source, name);
}

async function fillDefaultPresetFields(page: Page, source: CredentialSourceWire, name: string) {
  await page.getByLabel("Agent name", { exact: true }).fill(name);
  await page.getByLabel("Model credential", { exact: true }).selectOption(source.id);
  const model = page.getByLabel("Model ID", { exact: true });
  if (!(await model.isVisible())) {
    await page.getByRole("button", { name: "Enter model ID manually", exact: true }).click();
  }
  await model.fill("gpt-5.1");
  await model.press("Tab");
  await waitForCreateFormReads(page);
}

test("a member with Agent create completes the default Preset path without Installation access", async (t) => {
  const { fixture, namespace, source } = await setup(t);
  const writer = await fixture.createNamespaceMember("member-write", namespace.id, MEMBER_WRITE);
  const { page } = await newPage(t, fixture);
  const answers = apiResponses(page, fixture.origin);
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`, writer.credentials);
  const open = page.getByRole("button", { name: "Create Agent", exact: true });
  await waitForEnabled(open);
  await open.click();
  await fillDefaultPreset(page, source, "Member Agent");

  // The real API refused the Installation read; the form reads the Namespace's Agent
  // capabilities instead (RFC-0026), goes on, and says why, above the form.
  // Each form the page opened read it once: the new form, then the one Use Preset filled.
  const installationReads = answers.filter((answer) => answer.startsWith("GET /installation "));
  assert.ok(installationReads.length > 0);
  assert.ok(installationReads.every((answer) => answer === "GET /installation 403"));
  assert.deepEqual(
    answers.filter((answer) => answer.includes("/agent-capabilities ")),
    Array(2).fill(`GET /namespaces/${namespace.id}/agent-capabilities 200`),
  );
  // A known grant reads the repository choices once for each form; the refused Installation
  // read adds none.
  assert.deepEqual(
    repositoryReads(answers),
    Array(2).fill(`GET /namespaces/${namespace.id}/agents/repository-options 200`),
  );
  // Above the form, not mid-form.
  await expectCreateAccess(page, {
    tone: "info",
    body: `${ACCESS_FROM_PRESET} ${MEMBER_CREDENTIAL_ACCESS}`,
  });
  // This Installation offers no guided provisioning, so the line under the fields claims no deploy outcome.
  assert.equal(
    await page.locator("#create-agent-capability-status").textContent(),
    "This Agent will be saved as a draft with its Credential Source. Deploy it from the Agent page after creation.",
  );
  assert.equal(await page.getByRole("button", { name: "Retry capability check" }).isHidden(), true);
  // The form names the Preset it started from.
  assert.equal(
    await page.locator("#create-agent-form .badge").first().textContent(),
    "From Preset · default-codex",
  );

  // Create is enabled with no unexplained refusal, and the real API creates the Agent.
  const submit = page.getByRole("button", { name: "Create Agent", exact: true });
  assert.equal(await submit.isEnabled(), true);
  const createdResponse = responseTo(
    page,
    "POST",
    `${fixture.origin}/namespaces/${namespace.id}/agents`,
  );
  await submit.click();
  const response = await createdResponse;
  assert.equal(response.status(), 201);
  const { data: created }: AgentResponse = await response.json();
  assert.equal(created.name, "Member Agent");
  assert.deepEqual(created.harnessAuth, { method: "credential_source", sourceId: source.id });
  // The member's deploy grants the Agent its credential access (RFC-0026), so the form opens the
  // saved Agent's draft, where the member deploys it.
  await page.waitForURL(
    (url) =>
      url.pathname.endsWith(`/agents/${created.id}`) &&
      url.searchParams.get("revision") === "draft",
  );
  // Every write the console tried was the member's own Namespace work; nothing touched the
  // Installation.
  assert.deepEqual(
    answers.filter((answer) => !answer.startsWith("GET ") && !answer.includes("/auth/")),
    [
      `POST /namespaces/${namespace.id}/agents/validate 204`,
      `POST /namespaces/${namespace.id}/configurations 201`,
      `POST /namespaces/${namespace.id}/agents 201`,
    ],
  );
  // The Namespace permission answer already said the member does not administer the
  // Installation, so the session sends no probe and the form no IAM read the API is certain to
  // refuse and audit as a denial, and offers no retry of it (findings 2109, 2620).
  assert.deepEqual(
    answers.filter((answer) => answer.startsWith("GET /observability ")),
    [],
  );
  assert.deepEqual(
    answers.filter((answer) => answer.includes("/iam/")),
    [],
  );
  assert.equal(await page.getByRole("button", { name: "Retry credential access" }).count(), 0);
});

test("a member provisions the default Preset's Agent when the Installation offers guided provisioning", async (t) => {
  const { fixture, namespace, source } = await setup(t, true);
  const writer = await fixture.createNamespaceMember("member-write", namespace.id, MEMBER_WRITE);
  const { page } = await newPage(t, fixture);
  const answers = apiResponses(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`, writer.credentials);
  await fillDefaultPreset(page, source, "Member Agent");

  // The Namespace's Agent capabilities include guided provisioning (RFC-0026), so the member's
  // form provisions and deploys a Dedicated Agent as an administrator's does.
  assert.ok(answers.includes("GET /installation 403"));
  await page.getByLabel("Development mode").check();
  assert.equal(
    await page.locator("#create-agent-capability-status").textContent(),
    "Dedicated Agents are provisioned and deployed when created.",
  );
  // This in-memory console fixture cannot queue provisioning work, so the route admits a request
  // that passes the provisioning schema as one queued job. The PostgreSQL member provisioning
  // test proves the API's admission and the worker for a member.
  const work = provisioningJob(namespace.id, `work_${randomUUID()}`);
  const served = await routeProvisioningJob(page, fixture, work, [
    work.job("queued", { phase: "admitted", attemptCount: 0 }),
  ]);
  const provisionPath = `/namespaces/${namespace.id}/agents/provision`;
  // Registered before the click, so the route's 202 is in the answers before they are checked.
  const admitted = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === provisionPath && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  assert.equal((await admitted).status(), 202);
  assert.equal(served.submitted, 1);
  await page.getByText("Provisioning queued…", { exact: true }).waitFor();
  // The provisioning request, which the route answered, was the console's only write: it saved no
  // draft Configuration or Agent and sent no IAM request, since the worker grants the Agent its
  // Credential Source.
  assert.deepEqual(
    answers.filter((answer) => !answer.startsWith("GET ") && !answer.includes("/auth/")),
    [`POST ${provisionPath} 202`],
  );
  assert.deepEqual(
    answers.filter((answer) => answer.includes("/iam/")),
    [],
  );
});

test("composing an Agent name does not create a draft until the member presses Enter again", async (t) => {
  const { fixture, namespace, source } = await setup(t);
  const member = await fixture.createNamespaceMember(
    "member-write",
    namespace.id,
    memberWriteWithout(["deploy", "agent"]),
  );
  const { page } = await newPage(t, fixture);
  const answers = apiResponses(page, fixture.origin);
  const writes = () =>
    answers.filter((answer) => !answer.startsWith("GET ") && !answer.includes("/auth/"));
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`, member.credentials);
  await fillDefaultPreset(page, source, "Agent");
  const name = page.getByLabel("Agent name", { exact: true });
  await name.press("End");

  // Observe the implicit submit synchronously, before any network response can arrive.
  const events = await page.locator("#create-agent-form").evaluateHandle((form) => {
    const seen = { composingEnter: false, submits: 0 };
    form.addEventListener("keydown", (event) => {
      if (event instanceof KeyboardEvent && event.key === "Enter") {
        seen.composingEnter = event.isTrusted && event.isComposing;
      }
    });
    form.addEventListener("submit", () => {
      seen.submits++;
    });
    return seen;
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "김", selectionStart: 1, selectionEnd: 1 });
  const submit = page.getByRole("button", { name: "Create Agent", exact: true });
  assert.equal(await submit.isEnabled(), true);
  await page.keyboard.press("Enter");
  assert.deepEqual(await events.jsonValue(), { composingEnter: true, submits: 0 });
  assert.equal(await name.inputValue(), "Agent김");
  assert.equal(await hasFocus(name), true);
  assert.deepEqual(writes(), []);

  // Commit the full name, then submit it deliberately with ordinary Enter.
  await page.keyboard.insertText("김민서");
  const createdResponse = responseTo(
    page,
    "POST",
    `${fixture.origin}/namespaces/${namespace.id}/agents`,
  );
  await page.keyboard.press("Enter");
  assert.deepEqual(await events.jsonValue(), { composingEnter: false, submits: 1 });
  const response = await createdResponse;
  assert.equal(response.status(), 201);
  const { data: created }: AgentResponse = await response.json();
  assert.equal(created.name, "Agent김민서");
  await page.waitForURL(
    (url) =>
      url.pathname.endsWith(`/agents/${created.id}`) &&
      url.searchParams.get("revision") === "draft",
  );
  assert.deepEqual(writes(), [
    `POST /namespaces/${namespace.id}/agents/validate 204`,
    `POST /namespaces/${namespace.id}/configurations 201`,
    `POST /namespaces/${namespace.id}/agents 201`,
  ]);
});

test("a member without Agent create never sees the form, and Create Agent names why", async (t) => {
  const { fixture, namespace } = await setup(t);
  const limited = await fixture.createNamespaceMember(
    "member-no-create",
    namespace.id,
    memberWriteWithout(["create", "agent"]),
  );
  const { page } = await newPage(t, fixture);
  const answers = apiResponses(page, fixture.origin);
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`, limited.credentials);
  const open = page.getByRole("button", {
    name: "Create Agent",
    exact: true,
    // The list's reason gives the Create Agent page's next step (finding 2508).
    description: AGENT_CREATE_DENIED,
  });
  await open.waitFor();
  assert.equal(await open.isDisabled(), true);

  await page.goto(`${fixture.origin}/console/agents/new?namespace=${namespace.id}`);
  // Namespace Roles cannot grant Agent create, so the note sends the member to whoever can
  // create the Agent rather than promising access (finding 2496).
  await expectCreateRefused(page, AGENT_CREATE_DENIED);
  assert.deepEqual(
    answers.filter((answer) => answer.startsWith("GET /installation ")),
    [],
  );
});

test("an administrator's form reads the Installation and shows no access note", async (t) => {
  const { fixture, namespace, source } = await setup(t);
  const { page } = await newPage(t, fixture);
  const answers = apiResponses(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await fillDefaultPreset(page, source, "Administrator Agent");
  // Once for the new form and once for the form Use Preset filled.
  assert.deepEqual(
    answers.filter((answer) => answer.startsWith("GET /installation ")),
    ["GET /installation 200", "GET /installation 200"],
  );
  assert.equal(await page.locator("#create-agent-access").isHidden(), true);
  assert.equal(
    await page.locator("#create-agent-form .badge").first().textContent(),
    "From Preset · default-codex",
  );
  assert.equal(
    await page.getByRole("button", { name: "Create Agent", exact: true }).isEnabled(),
    true,
  );
});

const ACCESS_WITHOUT_PRESET =
  "You can create Agents in Member team. Installation-wide capabilities are not readable with your access, so Create Agent checks the Configuration with the server before saving it.";
const PERMISSIONS_UNREAD = AGENT_CREATE_PERMISSIONS_UNREAD;
const REPOSITORY_CHOICES_HELD = "Repository choices load after your permission check.";
const CHECKING_PERMISSIONS = "Checking your permissions in this Namespace…";

function unavailable(route: Route) {
  return route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again."));
}

test("a member whose permission check failed is told so and retries only that check", async (t) => {
  const { fixture, namespace } = await setup(t);
  const writer = await fixture.createNamespaceMember("member-write", namespace.id, MEMBER_WRITE);
  const { page } = await newPage(t, fixture);
  const answers = apiResponses(page, fixture.origin);
  const permissionsPath = `${fixture.origin}/namespaces/${namespace.id}/permissions`;
  await page.route(permissionsPath, unavailable);
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`, writer.credentials);
  // An unknown answer keeps Create Agent; the API decides.
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await page.locator("#create-agent-form").waitFor();

  // The refused Installation read and the failed permission check do not add up to "your account
  // lacks Installation access": the form says which check failed and offers it again (finding 2110),
  // in a warning above the form rather than the hint under its fields (finding 2092).
  const status = page.locator("#create-agent-capability-status");
  await expectCreateAccess(page, { tone: "warning", body: PERMISSIONS_UNREAD, retry: true });
  assert.equal(await status.textContent(), "");
  // New-Agent repository choices authorize Agent create: they wait for the answer (finding 2909).
  await openCreateTab(page, "repositories");
  await page
    .locator("section.repository-selection")
    .getByText(REPOSITORY_CHOICES_HELD, { exact: true })
    .waitFor();
  const submit = page.getByRole("button", { name: "Create Agent", exact: true });
  assert.equal(await submit.isDisabled(), true);
  const retry = page.getByRole("button", { name: "Retry permission check", exact: true });
  await waitForEnabled(retry);
  const permissionReads = () =>
    answers.filter((answer) => answer.startsWith(`GET /namespaces/${namespace.id}/permissions `));
  const failedReads = permissionReads().length;

  // A retry that fails again says so again and stays available.
  const failing = await holdRequests(t, page, permissionsPath, {
    once: true,
    fulfill: apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "x"),
  });
  await retry.click();
  await failing.requested;
  await expectCreateAccess(page, { tone: "info", body: CHECKING_PERMISSIONS, retry: true });
  assert.equal(await retry.isDisabled(), true);
  failing.release();
  await expectCreateAccess(page, { tone: "warning", body: PERMISSIONS_UNREAD, retry: true });
  await waitForEnabled(retry);
  // The retry takes focus back, so the reader can try again.
  assert.equal(await hasFocus(retry), true);
  assert.equal(await submit.isDisabled(), true);

  // The retry rereads the permission answer only: the Installation read stays refused.
  const reread = await holdRequests(t, page, permissionsPath, { once: true });
  await retry.click();
  await reread.requested;
  await expectCreateAccess(page, { tone: "info", body: CHECKING_PERMISSIONS, retry: true });
  assert.equal(await retry.isDisabled(), true);
  reread.release();
  await expectCreateAccess(page, {
    tone: "info",
    body: `${ACCESS_WITHOUT_PRESET} ${MEMBER_CREDENTIAL_ACCESS}`,
  });
  // The hidden retry hands focus to the answer, not the page.
  assert.equal(await focusedId(page), "create-agent-access");
  assert.equal(
    await status.textContent(),
    "This Agent will be saved as a draft with its Credential Source. Deploy it from the Agent page after creation.",
  );
  assert.equal(await retry.count(), 0);
  // Each form the page opened (with its default Preset, then No Preset) read it once.
  const installationReads = answers.filter((answer) => answer.startsWith("GET /installation "));
  assert.ok(installationReads.length > 0);
  assert.ok(installationReads.every((answer) => answer === "GET /installation 403"));
  assert.deepEqual(permissionReads().slice(failedReads), [
    `GET /namespaces/${namespace.id}/permissions 503`,
    `GET /namespaces/${namespace.id}/permissions 200`,
  ]);
  // The granting answer starts the repository read the form held.
  await waitForCreateFormReads(page);
  assert.deepEqual(repositoryReads(answers), [
    `GET /namespaces/${namespace.id}/agents/repository-options 200`,
  ]);

  // Start over keeps the answer: the new form goes straight to the member path.
  await page.getByRole("button", { name: "Start over", exact: true }).click();
  await page.locator("#create-agent-form").waitFor();
  await page.locator("#create-agent-access").waitFor();
  assert.equal(await page.getByText(PERMISSIONS_UNREAD).count(), 0);
  assert.equal(permissionReads().length, failedReads + 2);
});

test("a permission retry that refuses Agent create shows the fresh-load refusal and reads no repository choices", async (t) => {
  const { fixture, namespace } = await setup(t);
  const limited = await fixture.createNamespaceMember(
    "member-no-create",
    namespace.id,
    memberWriteWithout(["create", "agent"]),
  );
  const { page } = await newPage(t, fixture);
  const answers = apiResponses(page, fixture.origin);
  const createPath = `/console/agents/new?namespace=${namespace.id}`;
  const permissionsPath = `${fixture.origin}/namespaces/${namespace.id}/permissions`;
  // The page's permission read fails, so the form opens without the answer.
  await page.route(permissionsPath, unavailable);
  await login(page, fixture, createPath, limited.credentials);
  await page.locator("#create-agent-form").waitFor();
  await expectCreateAccess(page, { tone: "warning", body: PERMISSIONS_UNREAD, retry: true });
  await waitForCreateFormReads(page);
  // New-Agent repository choices authorize Agent create, so the API would refuse and audit their
  // read. Until the answer allows create, the section only follows the check above it: no read,
  // no refusal of its own and no retry that cannot help (finding 2909).
  await openCreateTab(page, "repositories");
  await page
    .locator("section.repository-selection")
    .getByText(REPOSITORY_CHOICES_HELD, { exact: true })
    .waitFor();
  assert.equal(await page.getByText(AGENT_CREATE_DENIED).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Retry repository choices" }).count(), 0);
  assert.deepEqual(repositoryReads(answers), []);

  // The retry answers "no Agent create": the page becomes what a fresh load with that answer
  // shows, and the answer takes focus, as the access block's answer does (finding 2908).
  await page.unroute(permissionsPath, unavailable);
  const retry = page.getByRole("button", { name: "Retry permission check", exact: true });
  await waitForEnabled(retry);
  await retry.click();
  const refusal = await expectCreateRefused(page, AGENT_CREATE_DENIED);
  assert.equal(await hasFocus(refusal), true);
  await page.goto(`${fixture.origin}${createPath}`);
  await expectCreateRefused(page, AGENT_CREATE_DENIED);
  assert.deepEqual(repositoryReads(answers), []);
  assert.equal(
    authorizationDenials(fixture.auditSink, "openclaw.agents.repository_options.list").length,
    0,
  );
});

test("a draft that saved its Configuration keeps it when a permission retry refuses Agent create", async (t) => {
  const { fixture, namespace, source } = await setup(t);
  const writer = await fixture.createNamespaceMember("member-write", namespace.id, MEMBER_WRITE);
  const { page } = await newPage(t, fixture);
  const answers = apiResponses(page, fixture.origin);
  // A Restriction lands right after the create preflight: the Configuration saves and the API
  // refuses the Agent, so the form keeps a draft that names the saved Configuration.
  await page.route(
    `${fixture.origin}/namespaces/${namespace.id}/agents/validate`,
    async (route: Route) => {
      const response = await route.fetch();
      restrict(fixture.policy, "create", "agent", { namespaceId: namespace.id });
      await route.fulfill({ response });
    },
  );
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`, writer.credentials);
  await fillDefaultPreset(page, source, "Kept member Agent");
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  const saved = page.getByText(/^Configuration saved: \S+\. Retries reuse/);
  await saved.waitFor();

  // The member returns to the kept draft while the permission read fails.
  const permissionsPath = `${fixture.origin}/namespaces/${namespace.id}/permissions`;
  await page.route(permissionsPath, unavailable);
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: "Agents", exact: true })
    .click();
  await page.locator(settledView).waitFor();
  const readsBefore = repositoryReads(answers).length;
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await expectCreateAccess(page, { tone: "warning", body: PERMISSIONS_UNREAD, retry: true });
  await saved.waitFor();

  // The retry refuses Agent create: the saved Configuration stays in view under the refusal,
  // and the held repository section settles without a read, a denial of its own or a retry.
  await page.unroute(permissionsPath, unavailable);
  const retry = page.getByRole("button", { name: "Retry permission check", exact: true });
  await waitForEnabled(retry);
  await retry.click();
  await expectCreateAccess(page, { tone: "danger", body: AGENT_CREATE_DENIED });
  assert.equal(await focusedId(page), "create-agent-access");
  await saved.waitFor();
  await openCreateTab(page, "repositories");
  await page
    .locator("section.repository-selection")
    .getByText("Repository choices are not shown.", { exact: true })
    .waitFor();
  assert.equal(await page.getByRole("button", { name: "Retry repository choices" }).count(), 0);
  assert.equal(
    await page.getByRole("button", { name: "Create Agent", exact: true }).isDisabled(),
    true,
  );
  assert.deepEqual(repositoryReads(answers).slice(readsBefore), []);
  assert.equal(
    authorizationDenials(fixture.auditSink, "openclaw.agents.repository_options.list").length,
    0,
  );
});

async function dismissSavedConfigurationCancel(page: Page, id: string) {
  const confirmation = page.waitForEvent("dialog");
  const cancelClick = page.getByRole("button", { name: "Cancel", exact: true }).click();
  const dialog = await confirmation;
  const warning = dialog.message();
  await dialog.dismiss();
  await cancelClick;
  assert.equal(
    warning,
    `Discard this draft? Configuration ${id} will remain saved. A new draft can save another Configuration.`,
  );
}

for (const { persona, resource } of [
  { persona: "member", resource: "Source" },
  { persona: "administrator", resource: "Source" },
  { persona: "member", resource: "Configuration" },
  { persona: "administrator", resource: "Agent" },
] as const) {
  test(`${persona === "member" ? "a member" : "an administrator"} can retry an Agent save refused after saving its Configuration (${resource})`, async (t) => {
    const { fixture, namespace, source } = await setup(t);
    const member =
      persona === "member"
        ? await fixture.createAccountWithPolicy("agent-creator", (principal) => {
            // Create permissions come from Installation configuration. The member can use only
            // the selected Source, through the exact binding below.
            grantConfiguredNamespaceRole(fixture.policy, principal.id, {
              name: "agent-creator",
              namespaceId: namespace.id,
              permissions: {
                namespace: ["read"],
                preset: ["read"],
                agent: ["read", "create"],
                configuration: ["read", "create"],
                credential_source: ["read"],
              },
            });
          })
        : undefined;
    const memberOperate =
      member && grantSourceOperate(fixture, namespace.id, member.principal, source.id);
    const { page } = await newPage(t, fixture);
    const answers = apiResponses(page, fixture.origin);
    const scope = `/namespaces/${namespace.id}`;
    const configurationUrl = fixture.origin + scope + "/configurations";
    const agentUrl = fixture.origin + scope + "/agents";
    await login(
      page,
      fixture,
      `/console/agents/new?namespace=${namespace.id}`,
      member?.credentials ?? fixture.credentials,
    );
    await fillDefaultPreset(page, source, "Kept Agent");
    if (member) {
      assert.ok(answers.includes("GET /installation 403"));
    }
    const submit = page.getByRole("button", { name: "Create Agent", exact: true });
    const post = await holdRequests(t, page, agentUrl, { method: "POST", once: true });
    const configSaved = responseTo(page, "POST", configurationUrl);
    const agentRefused = responseTo(page, "POST", agentUrl);
    await submit.click();

    const configurationResponse = await configSaved;
    assert.equal(configurationResponse.status(), 201);
    const { data: configuration }: ConfigurationResponse = await configurationResponse.json();
    // Validation and the Configuration write succeeded. Change access only for the Agent POST.
    await post.requested;
    const { action, kind, resourceId, message, reason } = (
      {
        Configuration: {
          action: "read",
          kind: "configuration",
          resourceId: configuration.id,
          message: `Not authorized: this needs Configuration read on Configuration ${configuration.id}. Ask an Installation administrator to grant it.`,
          reason: "You need Configuration read on the saved Configuration.",
        },
        Agent: {
          action: "create",
          kind: "agent",
          resourceId: namespace.id,
          message: `Not authorized: a Restriction in Namespace ${namespace.id} denies Agent create, even for Installation administrators. Check your access and the applicable IAM Restriction.`,
          reason: "You need Agent create in this Namespace.",
        },
        Source: {
          action: "operate",
          kind: "credential_source",
          resourceId: source.id,
          message: `Not authorized: this needs CredentialSource operate on CredentialSource ${source.id}. Ask an Installation administrator to grant it.`,
          reason: "You need CredentialSource operate on a Credential Source used by this Agent.",
        },
      } as const
    )[resource];
    let restoreAccess: () => void;
    if (resource === "Source" && member && memberOperate) {
      memberOperate.revoke();
      restoreAccess = () => grantSourceOperate(fixture, namespace.id, member.principal, source.id);
    } else {
      const denial = restrict(fixture.policy, action, kind, {
        namespaceId: namespace.id,
        resourceId,
      });
      restoreAccess = () => liftRestriction(fixture.policy, denial);
    }
    post.release();
    const refusalResponse = await agentRefused;
    assert.equal(refusalResponse.status(), 403);
    const { error, meta }: ErrorResponse = await refusalResponse.json();
    assert.equal(error.code, "FORBIDDEN");
    const alert = page.getByRole("alert").filter({ hasText: "Agent creation was refused." });
    await alert.waitFor();
    assert.equal(error.message, message);
    assert.ok(meta?.requestId);
    const guidance = member
      ? "Ask an Installation administrator to check your access."
      : "Review grants and IAM Restrictions.";
    assert.equal(
      await alert.innerText(),
      resource === "Source"
        ? `Agent creation was refused. ${message} If access changes, select Create Agent again here. Request ID: ${meta.requestId}`
        : `Agent creation was refused. ${reason} ${guidance} If access changes, select Create Agent again here. Request ID: ${meta.requestId}`,
    );
    await page
      .getByRole("status")
      .filter({
        hasText: `Configuration saved: ${configuration.id}. Retries reuse these resources.`,
      })
      .waitFor();
    assert.equal(
      await page.getByLabel("Model credential", { exact: true }).inputValue(),
      source.id,
    );

    await dismissSavedConfigurationCancel(page, configuration.id);
    restoreAccess();
    assert.deepEqual((await fixture.request("GET", scope + "/agents")).data, []);
    const agentSaved = responseTo(page, "POST", agentUrl);
    await submit.click();
    const agentResponse = await agentSaved;
    assert.equal(agentResponse.status(), 201);
    const { data: agent }: AgentResponse = await agentResponse.json();
    assert.equal(agent.configurationId, configuration.id);
    assert.deepEqual(agent.harnessAuth, { method: "credential_source", sourceId: source.id });
    await page.waitForURL((url) => url.pathname === `/console/agents/${agent.id}`);
    assert.deepEqual(
      answers.filter((answer) => /^POST .*\/(agents(?:\/validate)?|configurations) /.test(answer)),
      [
        `POST ${scope}/agents/validate 204`,
        `POST ${scope}/configurations 201`,
        `POST ${scope}/agents 403`,
        `POST ${scope}/agents 201`,
      ],
    );
  });
}

test("untrusted Agent denials stay generic and an interrupted retry keeps the draft locked", async (t) => {
  const { fixture, namespace, source } = await setup(t);
  const { page } = await newPage(t, fixture);
  const scope = `/namespaces/${namespace.id}`;
  const agentUrl = fixture.origin + scope + "/agents";
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await fillDefaultPreset(page, source, "Restricted Agent");
  const submit = page.getByRole("button", { name: "Create Agent", exact: true });
  const alert = page.getByRole("alert").filter({ hasText: "Agent creation was refused." });
  const configurationSaved = responseTo(page, "POST", fixture.origin + scope + "/configurations");
  const unrelatedSource = "cs_00000000-0000-4000-8000-000000000099";
  const unrelatedConfiguration = "cfg_00000000-0000-4000-8000-000000000099";
  const unrelatedNamespace = "ns_00000000-0000-4000-8000-000000000099";
  const generic = "Your access does not include this action. Review grants and IAM Restrictions.";
  const agentCreate =
    "You need Agent create in this Namespace. Review grants and IAM Restrictions. If access changes, select Create Agent again here.";
  // A different resource or extra advice cannot supply the reason or retry instruction.
  for (const [message, expected] of [
    [
      `Not authorized: this needs Configuration read on Configuration ${unrelatedConfiguration}. Ask an Installation administrator to grant it.`,
      generic,
    ],
    [
      `Not authorized: this needs Agent create in Namespace ${unrelatedNamespace}. Review this permission with whoever manages IAM.`,
      generic,
    ],
    [
      `Not authorized: this needs Agent create in Namespace ${namespace.id}. Review this permission with whoever manages IAM.`,
      agentCreate,
    ],
    [
      `Not authorized: this needs CredentialSource operate on CredentialSource ${unrelatedSource}. Ask an Installation administrator to grant it.`,
      generic,
    ],
    [
      `Not authorized: this needs CredentialSource operate on CredentialSource ${source.id}. Ask an Installation administrator to grant it. Lift the Restriction.`,
      generic,
    ],
    [
      "Not authorized: this needs CredentialSource operate on a CredentialSource this request uses. Ask an Installation administrator to grant it.",
      generic,
    ],
  ] as const) {
    await page.route(
      agentUrl,
      (route) => route.fulfill(apiErrorResponse(403, "FORBIDDEN", message)),
      { times: 1 },
    );
    const refused = responseTo(page, "POST", agentUrl);
    await submit.click();
    const refusal = await refused;
    assert.equal(refusal.status(), 403);
    const { meta }: ErrorResponse = await refusal.json();
    assert.ok(meta?.requestId);
    const currentAlert = alert.filter({ hasText: meta.requestId });
    await currentAlert.waitFor();
    assert.equal(
      await currentAlert.innerText(),
      `Agent creation was refused. ${expected} Request ID: ${meta.requestId}`,
    );
    await waitForEnabled(submit);
  }
  const configurationResponse = await configurationSaved;
  assert.equal(configurationResponse.status(), 201);
  const { data: configuration }: ConfigurationResponse = await configurationResponse.json();
  await page
    .getByRole("status")
    .filter({ hasText: `Configuration saved: ${configuration.id}.` })
    .waitFor();

  // Losing the next Agent response locks the draft even after earlier definitive refusals.
  await page.route(agentUrl, (route) => route.abort("failed"), { times: 1 });
  await submit.click();
  const unknown = page.getByRole("alert").filter({ hasText: "Outcome unknown." });
  await unknown.waitFor();
  assert.equal(await submit.isDisabled(), true);
  assert.equal(await alert.isVisible(), false);
  assert.doesNotMatch(await unknown.innerText(), /Create Agent again|No Agent was created/);
  await dismissSavedConfigurationCancel(page, configuration.id);
  assert.equal(await submit.isDisabled(), true);
});

test("a malformed Agent success response leaves creation locked and names the Configuration on Cancel", async (t) => {
  const { fixture, namespace, source } = await setup(t);
  const { page } = await newPage(t, fixture);
  const scope = `/namespaces/${namespace.id}`;
  const agentUrl = fixture.origin + scope + "/agents";
  // The Controller really saves the Agent. Drop its identity from the success response so
  // the form cannot confirm the write and must offer neither another POST nor credential grants.
  await page.route(
    agentUrl,
    (route) =>
      fulfillPatchedJson(route, AgentResponse, ({ data, ...body }) => ({
        ...body,
        data: { ...data, id: null },
      })),
    { times: 1 },
  );
  const answers = apiResponses(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await fillDefaultPreset(page, source, "Unconfirmed Agent");
  const submit = page.getByRole("button", { name: "Create Agent", exact: true });
  const configurationSaved = responseTo(page, "POST", fixture.origin + scope + "/configurations");
  const agentSaved = responseTo(page, "POST", agentUrl);
  await submit.click();
  const configurationResponse = await configurationSaved;
  assert.equal(configurationResponse.status(), 201);
  const { data: configuration }: ConfigurationResponse = await configurationResponse.json();
  const agentResponse = await agentSaved;
  assert.equal(agentResponse.status(), 201);
  assert.equal((await agentResponse.json()).data.id, null);
  const unknown = page.getByRole("alert").filter({ hasText: "Outcome unknown." });
  await unknown.waitFor();
  assert.equal(await submit.isDisabled(), true);
  assert.doesNotMatch(await unknown.innerText(), /Create Agent again|No Agent was created/);
  await dismissSavedConfigurationCancel(page, configuration.id);
  assert.equal(await submit.isDisabled(), true);
  const inventory = await fixture.request("GET", scope + "/agents");
  const { data: agents } = fixture.fixtureResponse(
    inventory,
    200,
    AgentListResponse,
    "list Agents",
  );
  assert.deepEqual(
    agents.map(({ name, configurationId }) => ({ name, configurationId })),
    [{ name: "Unconfirmed Agent", configurationId: configuration.id }],
  );
  assert.deepEqual(
    answers.filter((answer) => answer.startsWith(`POST ${scope}/`)),
    [
      `POST ${scope}/agents/validate 204`,
      `POST ${scope}/configurations 201`,
      `POST ${scope}/agents 201`,
    ],
  );
});

test("a temporary Installation read failure keeps an administrator off the member path", async (t) => {
  const { fixture, namespace } = await setup(t);
  const { page } = await newPage(t, fixture);
  const answers = apiResponses(page, fixture.origin);
  const installationPath = `${fixture.origin}/installation`;
  await page.route(installationPath, unavailable);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.locator("#create-agent-form").waitFor();
  // The permission answer grants Agent create, but only a refusal means the Installation is not
  // readable with this access: an outage offers the retry (finding 2113).
  await page.getByText(/^Installation capabilities unavailable\. /).waitFor();
  assert.equal(await page.locator("#create-agent-access").isHidden(), true);
  assert.equal(
    await page.getByRole("button", { name: "Create Agent", exact: true }).isDisabled(),
    true,
  );
  await page.unroute(installationPath, unavailable);
  await page.getByRole("button", { name: "Retry capability check", exact: true }).click();
  await waitForCreateFormReads(page);
  await page.getByText(/^Installation capabilities unavailable\. /).waitFor({ state: "detached" });
  assert.equal(await page.locator("#create-agent-access").isHidden(), true);
  // The form No Preset opened read the Installation once, then the retry read it again.
  assert.deepEqual(answers.filter((answer) => answer.startsWith("GET /installation ")).slice(-2), [
    "GET /installation 503",
    "GET /installation 200",
  ]);
});

test("a member's form links Create Agent to why a Namespace that turned failed refuses it", async (t) => {
  const { fixture, namespace } = await setup(t);
  const writer = await fixture.createNamespaceMember("member-write", namespace.id, MEMBER_WRITE);
  const { page } = await newPage(t, fixture);
  let status: NamespaceWire["status"] = "provisioning";
  await page.route(`${fixture.origin}/namespaces`, (route) =>
    fulfillPatchedJson(route, NamespaceListResponse, (body) => {
      body.data = body.data.map((item) => (item.id === namespace.id ? { ...item, status } : item));
      return body;
    }),
  );
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`, writer.credentials);
  await page.locator("#create-agent-form").waitFor();
  await page.locator("#create-agent-access").waitFor();
  const submit = page.getByRole("button", { name: "Create Agent", exact: true });
  assert.equal(await submit.getAttribute("aria-describedby"), null);
  status = "failed";
  await refocus(page);
  await page
    .getByText("This Namespace cannot hold new Agents, so Create Agent is unavailable.", {
      exact: true,
    })
    .waitFor();
  // Settled without the Installation's capabilities, the member's form names why (finding 2113).
  assert.equal(await submit.isDisabled(), true);
  assert.equal(await submit.getAttribute("aria-describedby"), "create-agent-capability-status");
});

test("a member can be denied Configuration create while selecting a readable model Source", async (t) => {
  const { fixture, namespace, source } = await setup(t);
  const member = await fixture.createNamespaceMember(
    "member-no-configuration",
    namespace.id,
    memberWriteWithout(["create", "configuration"]),
  );
  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`, member.credentials);
  await fillDefaultPreset(page, source, "Member Agent");
  const refused = responseTo(
    page,
    "POST",
    `${fixture.origin}/namespaces/${namespace.id}/configurations`,
  );
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  assert.equal((await refused).status(), 403);
  await page.getByRole("alert").filter({ hasText: CONFIGURATION_CREATE_REFUSED }).waitFor();
});

test("a Source creation denial saves neither a Source nor an Agent", async (t) => {
  const { fixture, namespace } = await setup(t);
  const member = await fixture.createNamespaceMember(
    "member-no-source-create",
    namespace.id,
    memberWriteWithout(["create", "credential_source"]),
  );
  const { page } = await newPage(t, fixture);
  const answers = apiResponses(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`, member.credentials);
  await useDefaultPreset(page);
  await page.getByLabel("Agent name", { exact: true }).fill("Refused Source Agent");
  await page.getByLabel("Model credential", { exact: true }).selectOption("new");
  await page.locator("#credential-source-value").fill("synthetic-refused-key");
  await page.getByRole("button", { name: "Create Source", exact: true }).click();
  const alert = page.getByRole("alert").filter({ visible: true }).first();
  await alert.waitFor();
  assert.ok(
    answers.includes(`POST /namespaces/${namespace.id}/credential-sources 403`),
    `${answers.join("\n")}\n${await alert.innerText()}`,
  );
  assert.deepEqual(
    answers.filter((answer) => /POST .*\/(configurations|agents) /.test(answer)),
    [],
  );
  const list = await fixture.request("GET", `/namespaces/${namespace.id}/credential-sources`);
  assert.equal(
    (list.data as CredentialSourceWire[]).some(
      (item) => item.name === "Refused Source Agent model credential",
    ),
    false,
  );
});
