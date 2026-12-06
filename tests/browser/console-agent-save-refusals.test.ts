import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Page, Response } from "playwright";
import { Check } from "typebox/value";

import { ErrorResponse } from "../../packages/contracts/src/api/common.ts";
import type { AgentWire, NamespaceWire } from "../../packages/contracts/src/api/resources.ts";

import { liftRestriction, restrict } from "../helpers/iam-grants.ts";
import { apiErrorResponse } from "../helpers/api-error-response.ts";
import type { createConsoleAppFixture } from "../helpers/console-app.mjs";
import { createReadyConsoleNamespace } from "../helpers/console-ready-namespace.ts";
import { confirmAgentAction, responseTo } from "./console-action-helpers.ts";
import {
  AGENT_READ,
  apiRequests,
  createSlackSourceConsoleFixture,
  detailUrl,
  expectReachableReason,
  fileBrowser,
  holdRequests,
  login,
  nativeValues,
  newPage,
  nextFrames,
  nonAuthWriteRequests,
  pathRequests,
  settlePageRequests,
  waitForEnabled,
  grantMember,
  grantStaleConfigurationUpdate,
  revokeMemberGrant,
} from "./console-agents-browser-helpers.ts";
import {
  createRepositoryLaunchFixture,
  withholdPermissionSummary,
} from "./console-agents-test-support.ts";
import {
  settledFetches,
  trackSettledFetches,
  waitForIdleFetches,
  waitForSettledFetches,
} from "./console-fetch-accounting.ts";
import { createPolicyConsole } from "./console-sandbox-policy-fixture.ts";
import {
  AGENT_SOURCES_DENIED,
  AGENT_STOP_DENIED,
  AGENT_UPDATE_DENIED,
  CONFIGURATION_SAVE_DENIED,
  stopRefused,
} from "../helpers/refusal-text.mjs";
import {
  DIAGNOSTICS_DENIED,
  WORKSPACE_SAVE_DENIED,
  REPOSITORY_CHOICES_AGENT_DENIED,
  SAVE_READ_REFUSED,
  WORKSPACE_SAVE_REFUSED,
} from "../helpers/refusal-access.ts";

// Every test opens its own context in one Chromium per file.
const browser = fileBrowser();

// A member who can read an Agent and its Configuration, but not change them, was offered Save
// on the Configuration JSON editor, the Slack drawer and the Agent-side editors. Each save
// answered 403 and the console showed a bare "Access denied" sentence, naming no permission (finding 1530, D618). Configuration saves now name the
// grant they need; Agent-side saves are disabled up front when the permission answer denies
// Agent update.

const AGENT_CONFIGURATION_READ_DENIED =
  "Saving these settings needs read access to this Agent's Configuration, which your access does not include. Ask an Installation administrator for Configuration read on it.";

// A member who can read the Namespace's Agents and Configurations but change nothing.
const READER = "save-refusal-reader";
function createReader(
  fixture: Pick<Awaited<ReturnType<typeof createConsoleAppFixture>>, "createNamespaceMember">,
  namespace: Pick<NamespaceWire, "id">,
) {
  return fixture.createNamespaceMember(READER, namespace.id, AGENT_READ);
}

async function readOnlyMember(t: TestContext, name: string, slack = false) {
  const prepared = slack ? await createSlackSourceConsoleFixture(t, name) : undefined;
  const { fixture, namespace } = prepared ?? (await createReadyConsoleNamespace(t, name));
  const harness = await fixture.createSecret(namespace.id, `${name} model key`, "hidden-model-key");
  const app = prepared ? (await prepared.enroll(`${name} app token`, "xapp")).source : undefined;
  const bot = prepared ? (await prepared.enroll(`${name} bot token`, "xoxb")).source : undefined;
  const agent = await fixture.createAgent(
    namespace.id,
    name,
    nativeValues("refusal", {
      harnessId: "codex",
      channels:
        app && bot
          ? {
              slack: {
                enabled: true,
                mode: "socket",
                appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
                botToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" },
                channels: {},
              },
            }
          : {},
    }),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "api_key", source: harness.ref },
      secretBindings:
        app && bot
          ? {
              SLACK_APP_TOKEN: { source: app.ref, delivery: { type: "env" } },
              SLACK_BOT_TOKEN: { source: bot.ref, delivery: { type: "env" } },
            }
          : {},
    },
  );
  const member = await createReader(fixture, namespace);
  if (slack) {
    grantMember(fixture, READER, [
      ["read", "credential_source"],
      ["operate", "credential_source"],
      ["operate", "secret"],
    ]);
  }
  const { page } = await newPage(t, fixture, { browser });
  await grantStaleConfigurationUpdate(page);
  return { fixture, namespace, agent, member, page };
}

async function refusalRequestId(response: Response) {
  const body: unknown = await response.json();
  assert.ok(Check(ErrorResponse, body), "Expected an API refusal with a request ID");
  const { requestId } = body.meta;
  assert.match(requestId, /^req_\S+$/);
  return requestId;
}

// The stale permission summary opens the editor. The real PATCH must still be refused.
async function openConfigurationAsReader(
  t: TestContext,
  name: string,
  tab: "configuration" | "channels",
) {
  const { fixture, namespace, agent, member, page } = await readOnlyMember(
    t,
    name,
    tab === "channels",
  );
  const configurationId = agent.configurationId;
  const path = `/namespaces/${namespace.id}/configurations/${configurationId}`;
  const before = await fixture.request("GET", path);
  assert.equal(before.status, 200);
  const requests = apiRequests(page, fixture.origin);
  const draft = detailUrl(fixture, namespace.id, agent.id, "draft", tab);
  await login(page, fixture, draft.href, member.credentials);
  return {
    page,
    configurationId,
    url: fixture.origin + path,
    async assertUnchanged() {
      assert.equal(pathRequests(requests, "PATCH", path).length, 1);
      const after = await fixture.request("GET", path);
      assert.equal(after.status, 200);
      assert.equal(after.data.generation, before.data.generation);
      assert.deepEqual(after.data.values, before.data.values);
      assert.deepEqual(after.data.secretBindings, before.data.secretBindings);
    },
  };
}

test("a refused JSON editor save names Configuration update and keeps the edits", async (t) => {
  const { page, url, assertUnchanged } = await openConfigurationAsReader(
    t,
    "Refused JSON editor",
    "configuration",
  );
  await page.getByRole("button", { name: "Edit Configuration" }).click();
  const editor = page.getByLabel("Configuration JSON");
  const edited = JSON.stringify(nativeValues("edited by a reader"), null, 2);
  await editor.fill(edited);
  const refused = responseTo(page, "PATCH", url);
  await page.getByRole("button", { name: "Save Configuration" }).click();
  assert.equal((await refused).status(), 403);
  await page.getByText(CONFIGURATION_SAVE_DENIED, { exact: true }).waitFor();
  assert.equal(await editor.inputValue(), edited);
  await assertUnchanged();
});

test("a refused Slack drawer save names Configuration update and keeps the edits", async (t) => {
  const { page, configurationId, url, assertUnchanged } = await openConfigurationAsReader(
    t,
    "Refused Slack drawer",
    "channels",
  );
  await page.getByRole("button", { name: "Edit Slack", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit Slack" });
  const policy = dialog.getByLabel("Direct-message policy");
  await policy.selectOption("disabled");
  const refused = responseTo(page, "PATCH", url);
  await dialog.getByRole("button", { name: "Save configuration" }).click();
  const response = await refused;
  assert.equal(response.status(), 403);
  const requestId = await refusalRequestId(response);
  assert.match(configurationId, /^cfg_\S+$/);
  await dialog
    .getByText(
      `Not authorized: this needs Configuration update on Configuration ${configurationId}. Ask an Installation administrator to grant it. Request ID: ${requestId}`,
      { exact: true },
    )
    .waitFor();
  assert.equal(await policy.inputValue(), "disabled");
  await assertUnchanged();
});

// A member who can only read the Configuration sees what the saved document runs with, but no
// toggle takes an edit no Save could keep; the reason is linked to each toggle.
test("a member who can only read the Configuration sees the collaboration and safety settings unavailable", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Safety Reader");
  const agent = await fixture.createAgent(namespace.id, "Safety Reader", {
    ...nativeValues("reader"),
    messages: { queue: { allowCollaborativeSteering: false } },
  });
  const member = await createReader(fixture, namespace);
  const { page } = await newPage(t, fixture, { browser });
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "configuration").href,
    member.credentials,
  );
  await page.getByText("These settings are read-only with your access.", { exact: true }).waitFor();
  for (const [name, checked] of [
    ["Strict mode", true],
    ["Other participants can steer a running turn", false],
    ["apply_patch changes files only in the workspace", true],
  ] as const) {
    const toggle = page.getByRole("checkbox", { name, exact: true });
    assert.equal(await toggle.isChecked(), checked, name);
    assert.equal(await toggle.isDisabled(), true, name);
    assert.match((await toggle.getAttribute("aria-describedby")) ?? "", /gateway-safety-reason/);
  }
  assert.equal(
    await page
      .locator("#gateway-safety-collaborative-steering-hint .gateway-safety-source")
      .textContent(),
    "Set in Configuration. ",
  );
});

// Every field a tab's Save would write is disabled or inert: an edit no Save can keep would
// only block leaving the tab or Deploy (finding 1539). An unavailable field with its reason is
// aria-disabled and ignores edits (finding 2899).
const editableFields = (page: Page, scope = ".agent-card") =>
  page.locator(scope).evaluateAll((cards) =>
    cards
      .flatMap((card) =>
        Array.from(
          card.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
            "input, select, textarea",
          ),
        ),
      )
      .filter(
        (field) =>
          field.type !== "hidden" &&
          !field.disabled &&
          field.getAttribute("aria-disabled") !== "true" &&
          !("readOnly" in field && field.readOnly) &&
          !field.closest("[inert]"),
      )
      .map((field) => field.id || field.getAttribute("aria-label") || field.name),
  );

// The Agent-side editors: each Save sends an Agent update.
const agentSaves = (repositorySave?: string) => [
  // Without a save the plugin selections show as a read-only summary with no editor or Save
  // (finding 2455).
  { tab: "plugins", absentSave: "Save plugin selections" },
  // Channel bindings save to the Configuration separately.
  {
    tab: "credentials",
    save: "Save authentication source",
    field: "Authentication source",
    scope: "form:has(#harness-auth-method)",
  },
  // Repository fields need a repository Driver; the repository test covers them.
  { tab: "repositories", save: repositorySave },
];

// Opens each Agent-side editor as the signed-in member and checks it shows `note`, offers no
// Save and takes no edit, and that nothing was written.
async function assertAgentSavesDisabled(
  { fixture, namespace, agent, member, page }: Awaited<ReturnType<typeof readOnlyMember>>,
  note: string,
  saves: ReturnType<typeof agentSaves>,
) {
  const requests = apiRequests(page, fixture.origin);
  for (const [index, { tab, save, absentSave, field, scope }] of saves.entries()) {
    const url = detailUrl(fixture, namespace.id, agent.id, "draft", tab).href;
    if (index === 0) {
      await login(page, fixture, url, member.credentials);
    } else {
      await page.goto(url);
    }
    await page.getByRole("status").filter({ hasText: note }).waitFor();
    if (save) {
      // The note is the proof where Save is also disabled for an unedited form.
      const button = page.getByRole("button", { name: save, exact: true });
      assert.equal(await button.isDisabled(), true, `${save} is disabled`);
    }
    assert.deepEqual(await editableFields(page, scope), [], `no ${tab} field takes an edit`);
    if (absentSave) {
      assert.equal(await page.getByRole("button", { name: absentSave }).count(), 0);
    }
    if (field) {
      // The saved settings stay in view.
      assert.equal(await page.getByLabel(field, { exact: true }).isVisible(), true);
    }
  }
  assert.deepEqual(nonAuthWriteRequests(requests), []);
}

// Repository access reads as a summary: its choices read needs Agent update (finding 2454).
test("a member without Agent update sees the Agent-side saves and fields disabled with the reason", async (t) => {
  await assertAgentSavesDisabled(
    await readOnlyMember(t, "Agent Saves Off"),
    AGENT_UPDATE_DENIED,
    agentSaves(),
  );
});

// Each Agent update also checks operate on every source the Agent binds:
// here the Harness authentication Secret. A member with Agent update
// but no Secret operate was offered these saves, and each answered 403 (finding 2441).
test("an Agent editor without operate on the bound Secrets sees the Agent-side saves disabled", async (t) => {
  const member = await readOnlyMember(t, "Agent Sources Off");
  grantMember(member.fixture, READER, [["update", "agent"]]);
  // As on Plugins, repository access reads as a summary with the note: no save could keep an
  // edit, so the editor and its choices read are not offered.
  await assertAgentSavesDisabled(member, AGENT_SOURCES_DENIED, agentSaves());
  await member.page
    .getByText(
      "The version draft selects no repositories. The Agent runs without repository access.",
    )
    .waitFor();
  // The answer the page showed: Agent update, but not the bound sources.
  const session = await member.fixture.signIn(member.member.credentials);
  const answer = await member.fixture.request(
    "GET",
    `/namespaces/${member.namespace.id}/agents/${member.agent.id}/permissions`,
    { session },
  );
  assert.equal(answer.data.update, true);
  assert.equal(answer.data.agentSourcesOperate, false);
});

// Each Agent update also needs Configuration read. When that read is the missing grant, the note
// names it instead of source operate, which this member has. The permission answer is held until
// the draft has read the Configuration, and the read is revoked meanwhile, so the real answer
// arrives after the editors are drawn.
test("an Agent editor whose Configuration read was revoked is told to ask for it", async (t) => {
  const { fixture, namespace, agent, member, page } = await readOnlyMember(t, "Read Revoked");
  grantMember(fixture, READER, [
    ["update", "agent"],
    ["operate", "secret"],
  ]);
  const answer = await holdRequests(
    t,
    page,
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/permissions`,
    { once: true },
  );
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "credentials").href,
    member.credentials,
  );
  await answer.requested;
  const save = page.getByRole("button", { name: "Save authentication source", exact: true });
  await save.waitFor();
  revokeMemberGrant(fixture, READER, ["read", "configuration"]);
  answer.release();
  await page.getByRole("status").filter({ hasText: AGENT_CONFIGURATION_READ_DENIED }).waitFor();
  assert.equal(await page.getByRole("status").filter({ hasText: AGENT_SOURCES_DENIED }).count(), 0);
  assert.equal(await save.isDisabled(), true);
});

function createRepositoryFixture(t: TestContext, repositoryId: string) {
  return createRepositoryLaunchFixture(t, (namespaceId: string) => [
    {
      repositoryRef: "application",
      repositoryId,
      repository: "example/application",
      namespaces: [{ namespaceId, profiles: ["git-read", "git-write", "git-full"] }],
    },
  ]);
}

test("a member without Agent update cannot edit repository access", async (t) => {
  const { fixture, namespace } = await createRepositoryFixture(t, "1600");
  const agent = await fixture.createAgent(namespace.id, "Repository Reader", nativeValues("repo"));
  const saved = await fixture.request("PATCH", `/namespaces/${namespace.id}/agents/${agent.id}`, {
    body: {
      configurationId: agent.configurationId,
      repositoryAccess: {
        defaultProfile: "git-full",
        repositories: [{ repositoryRef: "application" }],
      },
    },
  });
  assert.equal(saved.status, 200);
  const member = await createReader(fixture, namespace);
  const { page } = await newPage(t, fixture, { browser });
  const requests = apiRequests(page, fixture.origin);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "repositories").href,
    member.credentials,
  );
  // Listing repository choices needs Agent update, so the reader is not sent that read: the
  // saved access shows as a summary with no editor (finding 2454).
  await page.getByText("application · Contributor", { exact: true }).waitFor();
  await page.getByRole("status").filter({ hasText: AGENT_UPDATE_DENIED }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Remove application" }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Cancel", exact: true }).count(), 0);
  assert.deepEqual(await editableFields(page), []);
  assert.deepEqual(
    pathRequests(
      requests,
      "GET",
      `/namespaces/${namespace.id}/agents/${agent.id}/repository-options`,
    ),
    [],
  );
  await page.getByRole("tab", { name: "Plugins", exact: true }).click();
  await page.getByRole("heading", { name: "Plugin selections", exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Save plugin selections" }).count(), 0);
});

// An unknown permission answer keeps today's behaviour: the editor shows and its choices are
// read, and the API still authorizes every save (finding 2454).
test("an unknown permission answer keeps the repository access editor", async (t) => {
  const { fixture, namespace } = await createRepositoryFixture(t, "1601");
  const agent = await fixture.createAgent(namespace.id, "Repository Editor", nativeValues("repo"));
  const { page } = await newPage(t, fixture, { browser });
  const requests = apiRequests(page, fixture.origin);
  await withholdPermissionSummary(page, fixture, namespace.id, agent.id);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "repositories").href,
  );
  await page.getByText("Default repository access", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Save repository access", exact: true }).waitFor();
  assert.notDeepEqual(
    pathRequests(
      requests,
      "GET",
      `/namespaces/${namespace.id}/agents/${agent.id}/repository-options`,
    ),
    [],
  );
  assert.equal(await page.getByText(/read-only with your access/).count(), 0);
});

// Without a permission answer a reader's console still reads the repository choices. The API
// refuses them for lack of Agent update, and the status says so and who grants it, not that the
// choices are "denied" (finding D753).
test("a refused repository choices read names the Agent update it needs", async (t) => {
  const { fixture, namespace } = await createRepositoryFixture(t, "1602");
  const agent = await fixture.createAgent(namespace.id, "Repository Choices", nativeValues("repo"));
  const member = await createReader(fixture, namespace);
  const { page } = await newPage(t, fixture, { browser });
  await withholdPermissionSummary(page, fixture, namespace.id, agent.id);
  const refused = responseTo(
    page,
    "GET",
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/repository-options`,
  );
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "repositories").href,
    member.credentials,
  );
  assert.equal((await refused).status(), 403);
  await page.getByText(REPOSITORY_CHOICES_AGENT_DENIED, { exact: true }).waitFor();
});

// The permission answer was read once per page, so a grant applied only after a full page
// Refresh (finding 1538). Reload authentication source reads it again.
test("a granted Agent update enables the Agent-side save on the next draft refresh", async (t) => {
  const { fixture, namespace, agent, member, page } = await readOnlyMember(t, "Agent Granted");
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "credentials").href,
    member.credentials,
  );
  const save = page.getByRole("button", { name: "Save authentication source", exact: true });
  const note = page.getByRole("status").filter({ hasText: AGENT_UPDATE_DENIED });
  await note.waitFor();
  assert.equal(await save.isDisabled(), true);
  grantMember(fixture, READER, [["update", "agent"]]);
  await page.getByRole("button", { name: "Reload authentication source", exact: true }).click();
  await note.waitFor({ state: "detached" });
  // Each Agent update also checks operate on the Secrets the Agent and its Configuration bind,
  // which this member lacks: the reread names that grant instead (finding 2441).
  const sourcesNote = page.getByRole("status").filter({ hasText: AGENT_SOURCES_DENIED });
  await sourcesNote.waitFor();
  assert.equal(await save.isDisabled(), true);
  grantMember(fixture, READER, [["operate", "secret"]]);
  await page.getByRole("button", { name: "Reload authentication source", exact: true }).click();
  await sourcesNote.waitFor({ state: "detached" });
  await page
    .getByRole("button", { name: "Save authentication source", exact: true, disabled: false })
    .waitFor();
  await waitForEnabled(page.getByLabel("Authentication source", { exact: true }));
});

// A plugin edit left unsaved on another tab was kept as a draft. Once a reread answer denied
// Agent update, Plugins showed its summary but the kept edit still counted as unsaved: Deploy
// said "Save or discard plugin changes" and nothing could discard it (finding 2463). The summary
// shows the Agent as read, so it drops the kept edit and Deploy no longer waits for it.
test("a plugin edit kept across a revoked Agent update no longer holds Deploy", async (t) => {
  const { fixture, namespace, agent, member, page } = await readOnlyMember(t, "Plugin Draft");
  const requests = apiRequests(page, fixture.origin);
  grantMember(fixture, READER, [
    ["update", "agent"],
    ["deploy", "agent"],
    ["operate", "secret"],
  ]);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "plugins").href,
    member.credentials,
  );
  const deploy = page.getByRole("button", { name: "Deploy new version", exact: true });
  const held = page.getByText("Save or discard plugin changes before deploying.", {
    exact: true,
  });
  async function expectPluginHold() {
    await held.waitFor();
    assert.equal(await deploy.isDisabled(), true);
  }
  const credentialsTab = page.getByRole("tab", { name: "Credentials", exact: true });
  const pluginsTab = page.getByRole("tab", { name: "Plugins", exact: true });
  const plugins = page.getByRole("tabpanel", { name: "Plugins", exact: true });
  const cleanNotice = plugins.getByText("No plugin changes to save.", { exact: true });
  const unsavedNotice = plugins.getByText("Unsaved plugin changes.", { exact: true });
  await cleanNotice.waitFor();
  await waitForEnabled(deploy);
  await plugins.locator("summary").filter({ hasText: "Plugin selections JSON" }).click();
  const json = plugins.getByLabel("Plugin selections JSON", { exact: true });
  await waitForEnabled(json);
  const edit = JSON.stringify({ "codex-plugin:linear@openai-curated-remote": {} });
  await json.fill(edit);
  await unsavedNotice.waitFor();
  await cleanNotice.waitFor({ state: "hidden" });
  await expectPluginHold();

  // A tab switch alone can reuse the same editor. Refresh before checking the restored draft.
  const firstEditor = await json.elementHandle();
  const reload = page.getByRole("button", { name: "Reload authentication source", exact: true });
  await credentialsTab.click();
  const firstReload = await reload.elementHandle();
  await reload.click();
  await page.waitForFunction((node) => !node.isConnected, firstReload);
  await firstReload.dispose();
  await waitForEnabled(reload);
  await pluginsTab.click();
  await unsavedNotice.waitFor();
  await cleanNotice.waitFor({ state: "hidden" });
  assert.equal(await json.evaluate((node, initial) => node !== initial, firstEditor), true);
  await firstEditor.dispose();
  assert.equal(await json.inputValue(), edit);
  await expectPluginHold();

  // Reload authentication source rereads the permission after Agent update is revoked.
  await credentialsTab.click();
  revokeMemberGrant(fixture, READER, ["update", "agent"]);
  await reload.click();
  await page.getByRole("status").filter({ hasText: AGENT_UPDATE_DENIED }).waitFor();
  await expectPluginHold();

  await pluginsTab.click();
  await page.getByRole("heading", { name: "Plugin selections", exact: true }).waitFor();
  await page.getByText("No plugins are selected.", { exact: true }).waitFor();
  await unsavedNotice.waitFor({ state: "detached" });
  await cleanNotice.waitFor({ state: "detached" });
  await held.waitFor({ state: "detached" });
  await waitForEnabled(deploy);
  // Returning to Credentials must not bring back the hold from the discarded edit.
  await credentialsTab.click();
  await page.getByRole("status").filter({ hasText: AGENT_UPDATE_DENIED }).waitFor();
  assert.equal(await held.count(), 0);
  await settlePageRequests(page);
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

// A save first rereads what it saves. A 403 from that read is a missing read grant, not a
// missing update grant (finding 1540). The read is revoked once the editor is ready.
const readRefusals = [
  {
    name: "authentication source",
    tab: "credentials",
    resourceKind: "agent",
    resourceId: (agent: AgentWire) => agent.id,
    save: "Save authentication source",
    deniedHeading: "Access denied",
    async edit(page: Page) {
      await page.getByLabel("Authentication source", { exact: true }).waitFor();
    },
  },
  {
    name: "Configuration JSON editor",
    tab: "configuration",
    resourceKind: "configuration",
    resourceId: (agent: AgentWire) => agent.configurationId,
    save: "Save Configuration",
    deniedHeading: "Configuration unavailable",
    async edit(page: Page) {
      await page.getByRole("button", { name: "Edit Configuration" }).click();
      await page
        .getByLabel("Configuration JSON")
        .fill(JSON.stringify(nativeValues("edited after a revoke"), null, 2));
    },
  },
] as const;

for (const c of readRefusals) {
  test(`a refused read before saving the ${c.name} names read access`, async (t) => {
    const { fixture, namespace } = await createReadyConsoleNamespace(t, `Read ${c.tab}`);
    const secret = await fixture.createSecret(
      namespace.id,
      "Protected harness association",
      "synthetic-value",
    );
    const marker = "protected-saved-document-marker";
    const agent = await fixture.createAgent(
      namespace.id,
      `Protected ${c.tab} Agent title`,
      nativeValues(marker),
      {
        executionMode: "dedicated",
        harnessAuth: { method: "api_key", source: secret.ref },
      },
    );
    const { page } = await newPage(t, fixture, { browser });
    const requests = apiRequests(page, fixture.origin);
    const url = detailUrl(fixture, namespace.id, agent.id, "draft", c.tab).href;
    await login(page, fixture, url);
    await c.edit(page);
    const resourceId = c.resourceId(agent);
    const restriction = restrict(fixture.policy, "read", c.resourceKind, {
      namespaceId: namespace.id,
      resourceId,
    });
    const path = `/namespaces/${namespace.id}/${c.resourceKind}s/${resourceId}`;
    const response = responseTo(page, "GET", fixture.origin + path);
    await page.getByRole("button", { name: c.save, exact: true }).click();
    const refusal = await response;
    assert.equal(refusal.status(), 403);
    const requestId = await refusalRequestId(refusal);
    await page.getByText(SAVE_READ_REFUSED, { exact: true }).waitFor();
    await page.getByText(`Request ID: ${requestId}`, { exact: true }).waitFor();
    assert.equal((await page.locator("body").innerText()).split(requestId).length - 1, 1);
    assert.deepEqual(nonAuthWriteRequests(requests), []);
    // A truthful receipt survives, but the denied preflight must retire all protected editors.
    const expectProtectedContentGone = async () => {
      const html = await page.content();
      for (const value of [secret.id, secret.name, marker, "edited after a revoke"]) {
        assert.equal(html.includes(value), false, value);
      }
      assert.equal(await page.getByLabel("Configuration JSON", { exact: true }).count(), 0);
      assert.equal(await page.getByLabel("API key Secret", { exact: true }).count(), 0);
      if (c.tab === "credentials") {
        assert.equal(html.includes(agent.name), false);
        assert.equal(
          await page.getByRole("button", { name: /^Deploy(?: new version)?$/ }).count(),
          0,
        );
      }
    };
    await expectProtectedContentGone();
    assert.equal((await page.content()).includes(agent.name), false);
    // Fresh admission and history must not reattach the discarded editor or its draft.
    const deniedHeading = page.getByRole("heading", { name: c.deniedHeading, exact: true });
    const passiveRefusal = c.tab === "credentials" ? responseTo(page, "GET", refusal.url()) : null;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    if (passiveRefusal) {
      const passive = await passiveRefusal;
      assert.equal(passive.status(), 403);
      const passiveId = await refusalRequestId(passive);
      assert.notEqual(passiveId, requestId);
      await page
        .getByText(`Request ID: ${passiveId}`, { exact: true })
        .waitFor({ state: "attached" });
      await page.getByText("Request details", { exact: true }).click();
      await page.getByText(`Request ID: ${passiveId}`, { exact: true }).waitFor();
      assert.equal((await page.locator("body").innerText()).split(passiveId).length - 1, 1);
    }
    await deniedHeading.waitFor();
    await expectProtectedContentGone();
    await page.getByRole("link", { name: "Namespaces", exact: true }).click();
    await page.getByRole("heading", { name: "Namespaces", exact: true }).waitFor();
    await page.goBack();
    await deniedHeading.waitFor();
    await expectProtectedContentGone();
    assert.deepEqual(nonAuthWriteRequests(requests), []);
    liftRestriction(fixture.policy, restriction);
    const restored = responseTo(page, "GET", refusal.url());
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    assert.equal((await restored).status(), 200);
    if (c.tab === "configuration") {
      // Restoring access reads saved values, never the draft captured before revocation.
      await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
      const value = await page.getByLabel("Configuration JSON", { exact: true }).inputValue();
      assert.ok(value.includes(marker));
      assert.equal(value.includes("edited after a revoke"), false);
    } else {
      await page.getByLabel("API key Secret", { exact: true }).waitFor();
    }
    assert.deepEqual(nonAuthWriteRequests(requests), []);
  });
}

// Simulate a workspace PUT refusal after editing. The Console must name Agent operate.
test("a refused workspace file save names Agent operate", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Workspace Refusal");
  const agent = await fixture.createAgent(namespace.id, "Workspace Refusal", nativeValues("ws"));
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, { browser });
  await page.route(
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/*`,
    (route) =>
      route.request().method() === "PUT"
        ? route.fulfill({
            status: 403,
            contentType: "application/json",
            body: JSON.stringify({ error: { code: "FORBIDDEN", message: "Forbidden." } }),
          })
        : route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ data: { name: "AGENTS.md", content: "before" } }),
          }),
  );
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "workspace").href,
  );
  const editor = page.getByLabel("AGENTS.md", { exact: true });
  await page.getByText("AGENTS.md loaded.", { exact: true }).waitFor();
  await editor.fill("after");
  const refused = responseTo(
    page,
    "PUT",
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/AGENTS.md`,
  );
  await page.getByRole("button", { name: "Save AGENTS.md", exact: true }).click();
  assert.equal((await refused).status(), 403);
  await page.getByText(WORKSPACE_SAVE_REFUSED, { exact: true }).waitFor();
  assert.equal(await editor.inputValue(), "after");
});

const OPERATE_REASON = WORKSPACE_SAVE_DENIED;

// Only file transport needs a stand-in for the absent gateway. The API and IAM answer permissions.
async function serveWorkspaceFiles(page: Page, agentUrl: string) {
  const contents = new Map<string, string>();
  const writes: string[] = [];
  await page.route(`${agentUrl}/workspace/files/*`, (route) => {
    const name = decodeURIComponent(new URL(route.request().url()).pathname.split("/").at(-1)!);
    if (route.request().method() !== "GET") {
      writes.push(name);
      return route.fulfill({ status: 403, contentType: "application/json", body: "{}" });
    }
    const content = contents.get(name) ?? `# ${name}\n`;
    return route.fulfill({ json: { data: { name, content } } });
  });
  return { contents, writes };
}

// Once permissions confirm view access, the loaded files stay readable without Save actions
// or an editor's denial notice (findings 521, D443).
test("a member without Agent operate reads workspace files without Save actions", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Workspace Reader");
  const agent = await fixture.createAgent(namespace.id, "Workspace Reader", nativeValues("ws"));
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const member = await createReader(fixture, namespace);
  const { page } = await newPage(t, fixture, { browser });
  const agentUrl = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`;
  const { contents, writes } = await serveWorkspaceFiles(page, agentUrl);
  const permissions = await holdRequests(t, page, `${agentUrl}/permissions`, {
    once: true,
    method: "GET",
    afterServer: true,
  });
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "workspace").href,
    member.credentials,
  );
  await permissions.requested;
  const heading = page.getByRole("heading", { name: "Live Agent workspace", exact: true });
  await heading.waitFor();
  await page.getByText("AGENTS.md loaded.", { exact: true }).waitFor();
  permissions.release();
  await page.getByText("View access", { exact: true }).waitFor();
  assert.equal(await heading.isVisible(), false);
  assert.equal(await page.getByText(OPERATE_REASON, { exact: true }).isVisible(), false);

  async function expectReadOnlyFile(name: string, expected: string) {
    await page.getByText(`${name} loaded.`, { exact: true }).waitFor();
    const editor = page.getByLabel(name, { exact: true });
    await editor.waitFor();
    assert.equal(await editor.inputValue(), expected);
    assert.equal(await editor.isEnabled(), true, `${name} remains selectable`);
    assert.equal(await editor.isEditable(), false, `${name} is read-only`);
    const save = page.getByRole("button", { name: `Save ${name}`, exact: true });
    assert.equal(await save.count(), 0);
  }

  for (const name of ["AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md"]) {
    await page
      .getByRole("tablist", { name: "Workspace file", exact: true })
      .getByRole("tab", { name: new RegExp(name.replace(".", "\\.")) })
      .click();
    await expectReadOnlyFile(name, `# ${name}\n`);

    const updated = `# ${name} after reload\n`;
    contents.set(name, updated);
    const reloaded = responseTo(page, "GET", `${agentUrl}/workspace/files/${name}`);
    await page.getByRole("button", { name: `Reload ${name}`, exact: true }).click();
    assert.equal((await reloaded).status(), 200);
    await expectReadOnlyFile(name, updated);
  }
  await nextFrames(page);
  await settlePageRequests(page);
  assert.deepEqual(writes, []);
});

// The page's other operate-gated controls follow the same observed answer as Workspace: the Stop
// row hides and each version's Run diagnostics disables while operate is denied (finding 2328).
async function expectOperateControls(page: Page, allowed: boolean) {
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  const stopRow = page.getByRole("region", { name: "Stop Agent", exact: true });
  await stopRow.waitFor({ state: allowed ? "visible" : "hidden" });
  await page.getByRole("tab", { name: "Deployment", exact: true }).click();
  const run = page.getByRole("button", { name: "Run diagnostics for this version", exact: true });
  await run.waitFor();
  const denial = page.getByText(DIAGNOSTICS_DENIED, { exact: true });
  await denial.waitFor({ state: allowed ? "hidden" : "visible" });
  assert.equal(await run.isDisabled(), !allowed);
  await page.getByRole("tab", { name: "Workspace files", exact: true }).click();
}

// A reader without Agent operate on the Agent's Workspace tab. Runtime status answers 403, so
// Logs remembers a status denial and every later Logs visit rereads the permission answer from
// the real API and IAM policy; `operate` grants or removes Agent operate there.
async function operateScenario(t: TestContext, name: string) {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, name);
  const agent = await fixture.createAgent(namespace.id, name, nativeValues("ws-operate"));
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const member = await fixture.createNamespaceMember("workspace-operate-reader", namespace.id, [
    ...AGENT_READ,
    ["update", "agent"],
    ["read_logs", "agent"],
  ]);
  const { page } = await newPage(t, fixture, { browser });
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const permissionsPath = `${agentPath}/permissions`;
  const permissionsUrl = fixture.origin + permissionsPath;
  await trackSettledFetches(page);
  await page.route(
    `${fixture.origin}${agentPath}/deployments/${active.revision.id}/runtime`,
    (route) =>
      route.fulfill({
        status: 403,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "FORBIDDEN", message: "Forbidden." } }),
      }),
  );
  await serveWorkspaceFiles(page, fixture.origin + agentPath);
  const binding = {
    id: "binding-workspace-operate",
    namespaceId: namespace.id,
    subjectKind: "identity" as const,
    subjectId: member.principal.id,
    roleId: "role-workspace-operate",
  };
  fixture.policy.roles.push({
    id: binding.roleId,
    namespaceId: namespace.id,
    permissions: [{ action: "operate", resourceKind: "agent" }],
  });
  return {
    fixture,
    namespace,
    agent,
    page,
    permissionsUrl,
    editor: page.getByLabel("AGENTS.md", { exact: true }),
    // Opens the Workspace tab. By default it waits, as a reader without operate, for the reason
    // and then every file; `answered: false` is for a page whose permission read fails.
    open: async ({ answered = true } = {}) => {
      await login(
        page,
        fixture,
        detailUrl(fixture, namespace.id, agent.id, active.revision.id, "workspace").href,
        member.credentials,
      );
      if (answered) {
        await page.getByText(OPERATE_REASON, { exact: true }).waitFor();
        for (const file of ["AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md"]) {
          // All files load before retention, including the editors hidden by the picker.
          await page.getByText(`${file} loaded.`, { exact: true }).waitFor({ state: "attached" });
        }
      }
    },
    operate(allowed: boolean) {
      const index = fixture.policy.bindings.findIndex((entry) => entry.id === binding.id);
      if (allowed && index === -1) {
        fixture.policy.bindings.push(binding);
      } else if (!allowed && index !== -1) {
        fixture.policy.bindings.splice(index, 1);
      }
    },
    // The first Logs visit records the status denial without a fresh permission read.
    async rememberStatusDenial() {
      await page.getByRole("tab", { name: "Logs", exact: true }).click();
      await page.getByText(/Runtime status requires Agent operate/).waitFor();
      await page.getByRole("tab", { name: "Workspace files", exact: true }).click();
    },
    async rereadThroughLogs() {
      // Logs can reuse an outstanding read. Start with none so only the new answer counts.
      await waitForIdleFetches(page);
      const before = await settledFetches(page, permissionsPath);
      const answered = responseTo(page, "GET", permissionsUrl);
      await page.getByRole("tab", { name: "Logs", exact: true }).click();
      assert.equal((await answered).status(), 200);
      // Let the page apply the answer while the Workspace editor is still parked.
      await waitForSettledFetches(page, permissionsPath, before + 1);
      await page.getByRole("tab", { name: "Workspace files", exact: true }).click();
    },
  };
}

// The Workspace editor is kept while the reader visits Logs. Logs can observe a newer Agent
// operate answer. Coming back must apply that answer and keep any unsaved text; Stop and Run
// diagnostics follow it too, without a reload.
test("restoring Workspace applies the operate answer the page already observed", async (t) => {
  const scenario = await operateScenario(t, "Workspace operate restore");
  const { page, editor } = scenario;
  await scenario.open();
  assert.equal(await editor.isEditable(), false);
  await expectOperateControls(page, false);

  await scenario.rememberStatusDenial();
  await page.getByText(OPERATE_REASON, { exact: true }).waitFor();
  scenario.operate(true);
  await scenario.rereadThroughLogs();
  await page.getByText("AGENTS.md loaded.", { exact: true }).waitFor();
  assert.equal(await page.getByText(OPERATE_REASON, { exact: true }).count(), 0);
  assert.equal(await editor.isEditable(), true);
  await expectOperateControls(page, true);
  await page.getByText("AGENTS.md loaded.", { exact: true }).waitFor();
  await editor.fill("kept across the revocation");

  scenario.operate(false);
  await scenario.rereadThroughLogs();
  await page.getByText(OPERATE_REASON, { exact: true }).waitFor();
  assert.equal(await editor.isEditable(), false);
  assert.equal(await editor.inputValue(), "kept across the revocation");
  await expectOperateControls(page, false);
  assert.equal(await editor.inputValue(), "kept across the revocation");
});

// An answer that arrives after Workspace is shown again applies to the shown editor, not only to
// parked ones, and to the page's other operate-gated controls (finding 2328).
test("an operate answer that arrives while Workspace is shown applies to it", async (t) => {
  const scenario = await operateScenario(t, "Workspace operate shown");
  const { page, editor } = scenario;
  await scenario.open();
  await scenario.rememberStatusDenial();
  scenario.operate(true);
  const reread = await holdRequests(t, page, scenario.permissionsUrl, {
    once: true,
    method: "GET",
    afterServer: true,
  });
  await page.getByRole("tab", { name: "Logs", exact: true }).click();
  await reread.requested;
  // The restored Workspace is the retained one (every file loaded first): a rebuilt tab would
  // take the held read itself and hide a regression in the mounted-tab apply.
  await page.getByRole("tab", { name: "Workspace files", exact: true }).click();
  await page.getByText(OPERATE_REASON, { exact: true }).waitFor();
  reread.release();
  await page.getByText(OPERATE_REASON, { exact: true }).waitFor({ state: "hidden" });
  assert.equal(await editor.isEditable(), true);
  await expectOperateControls(page, true);
});

// A Stop refused while the permission answer was unavailable names the missing grant. When a
// later answer denies operate and a grant follows, the row returns without that refusal.
test("a Stop refusal clears once a later answer grants Agent operate", async (t) => {
  const scenario = await operateScenario(t, "Stop refusal grant");
  const { page } = scenario;
  await withholdPermissionSummary(page, scenario.fixture, scenario.namespace.id, scenario.agent.id);
  await scenario.open({ answered: false });
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  const stopRow = page.getByRole("region", { name: "Stop Agent", exact: true });
  await stopRow.getByRole("button", { name: "Stop Agent", exact: true }).click();
  await confirmAgentAction(page, "Stop this Agent?", "Stop");
  const refusal = page.getByText(stopRefused("Stop refusal grant"), { exact: true });
  await refusal.waitFor();
  await page.unroute(scenario.permissionsUrl);
  await scenario.rememberStatusDenial();
  // The row stays because this viewer used it; the denial disables Stop and adds its notice.
  // Exact: the refusal repeats the reason after "Stop was refused:".
  const notice = stopRow.getByText(AGENT_STOP_DENIED, { exact: true });
  await scenario.rereadThroughLogs();
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await notice.waitFor();
  // The refused Stop stays in the Tab order, described by that notice (finding 2935).
  const stop = stopRow.getByRole("button", { name: "Stop Agent", exact: true });
  await expectReachableReason(page, stop, AGENT_STOP_DENIED);
  scenario.operate(true);
  await scenario.rereadThroughLogs();
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await notice.waitFor({ state: "hidden" });
  await waitForEnabled(stop);
  // The grant leaves no stale reason on Stop.
  assert.deepEqual(
    await stop.evaluate((node) => ({
      ariaDisabled: node.getAttribute("aria-disabled"),
      describedby: node.getAttribute("aria-describedby"),
    })),
    { ariaDisabled: null, describedby: null },
  );
  assert.equal(await refusal.count(), 0);
});

// After this viewer's Stop is accepted, a later answer that denies Agent operate keeps the row
// (they used it). Request Stop again stays in the Tab order, described by the denial notice,
// and activating it opens no confirmation and sends nothing (finding 2946).
test("a refused Request Stop again stays reachable with its reason", async (t) => {
  const scenario = await operateScenario(t, "Repeat stop refusal");
  const { page } = scenario;
  scenario.operate(true);
  await scenario.open({ answered: false });
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  const stopRow = page.getByRole("region", { name: "Stop Agent", exact: true });
  const stop = stopRow.getByRole("button", { name: "Stop Agent", exact: true });
  await waitForEnabled(stop);
  await stop.click();
  await confirmAgentAction(page, "Stop this Agent?", "Stop");
  const repeat = stopRow.getByRole("button", { name: "Request Stop again", exact: true });
  await waitForEnabled(repeat);
  scenario.operate(false);
  await scenario.rememberStatusDenial();
  await scenario.rereadThroughLogs();
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await stopRow.getByText(AGENT_STOP_DENIED, { exact: true }).waitFor();
  await expectReachableReason(page, repeat, AGENT_STOP_DENIED);
  assert.equal(await page.getByRole("dialog", { name: "Stop this Agent?" }).count(), 0);
});

for (const reply of [
  "an incomplete preview",
  "a mismatched application receipt",
  "a lost application receipt",
] as const) {
  test(`Agent policy handles ${reply} without repeating a mutation`, async (t) => {
    const grant = {
      id: "python-docs",
      binary: "/usr/bin/python3.11",
      host: "example.org",
      ports: [{ from: 443, to: 443 }],
    };
    const { fixture, namespace, agent, base } = await createPolicyConsole(t, [grant]);
    const seeded = await fixture.request("PUT", base, {
      body: { expectedVersion: 1, additions: [grant] },
    });
    assert.equal(seeded.status, 200);
    const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
    const { page } = await newPage(t, fixture, { browser });
    const requests = apiRequests(page, fixture.origin);
    const preview = reply === "an incomplete preview";
    const url = detailUrl(fixture, namespace.id, agent.id, revision.id, "policy");
    await login(page, fixture, url.href);
    await page.getByRole("button", { name: "Manage rules", exact: true }).click();
    await page.getByLabel("Actions for network rule 1", { exact: true }).click();
    await page.getByRole("button", { name: "Remove rule", exact: true }).click();
    const refresh = page.getByRole("button", { name: "Refresh policy", exact: true });

    // Allow the controller to complete the request before corrupting or losing its receipt.
    await page.route(fixture.origin + base + (preview ? "/validate" : "/apply"), async (route) => {
      const response = await route.fetch();
      assert.equal(response.status(), preview ? 200 : 202);
      const { data, meta } = await response.json();
      if (preview) {
        assert.deepEqual(data.data.additions, []);
        await route.fulfill({ response, json: { data: { success: true, data: {} }, meta } });
        return;
      }
      assert.equal(await refresh.isDisabled(), true);
      assert.deepEqual(data.additions, []);
      assert.equal(data.application.revisionId, revision.id);
      if (reply === "a lost application receipt") {
        await route.abort("failed");
      } else {
        const application = { ...data.application, policyVersion: 2 };
        await route.fulfill({ response, json: { data: { ...data, application }, meta } });
      }
    });
    const review = page.getByRole("button", { name: "Review changes", exact: true });
    await review.click();
    if (preview) {
      await page
        .getByRole("alert")
        .filter({ hasText: "could not read the validated rules" })
        .waitFor();
      assert.equal(
        await page.getByRole("button", { name: "Save for later", exact: true }).count(),
        0,
      );
      assert.equal(pathRequests(requests, "PUT", base).length, 0);
      assert.equal(await review.isEnabled(), true);
    } else {
      // A pre-mutation read arrives while the Console is reconciling the committed change.
      const policyUrl = fixture.origin + base;
      const stale = await holdRequests(t, page, policyUrl, {
        once: true,
        method: "GET",
        afterServer: true,
      });
      await refresh.click();
      await stale.requested;
      const lostReceipt = reply === "a lost application receipt";
      const reconcile = await holdRequests(t, page, policyUrl, {
        once: true,
        method: "GET",
        afterServer: true,
        loseResponse: lostReceipt,
      });
      await page.getByRole("button", { name: "Save and apply to current revision" }).click();
      await reconcile.requested;
      const delivered = responseTo(page, "GET", policyUrl);
      stale.release();
      const staleResponse = await delivered;
      assert.equal(staleResponse.status(), 200);
      assert.equal((await staleResponse.json()).data.policy.version, 2);
      await nextFrames(page);
      assert.equal(await refresh.isDisabled(), true);
      reconcile.release();
      if (lostReceipt) {
        const dialog = page.getByRole("dialog");
        // The failed reconciliation keeps the summary's retry action behind the open dialog.
        await page.getByText("Retry policy read", { exact: true }).waitFor();
        assert.equal(
          await dialog.getByRole("button", { name: "Done", exact: true }).isEnabled(),
          true,
        );
        assert.equal(await refresh.isEnabled(), true);
        const reads = pathRequests(requests, "GET", base).length;
        await refresh.click();
        await dialog.getByText(/Policy v3 reloaded/).waitFor();
        assert.equal(pathRequests(requests, "GET", base).length, reads + 1);
      }
      await page.getByText(/Policy v3 reloaded/).waitFor();
      await page.getByRole("dialog").getByText("Applying…", { exact: true }).waitFor();
    }

    const { policy } = (await fixture.request("GET", base)).data;
    assert.equal(pathRequests(requests, "PUT", base).length, 0);
    assert.deepEqual(
      pathRequests(requests, "POST", base + "/apply").map(({ body }) => body),
      preview ? [] : [{ expectedVersion: 2, revisionId: revision.id, additions: [] }],
    );
    assert.equal(
      pathRequests(requests, "POST", `/namespaces/${namespace.id}/agents/${agent.id}/deploy`)
        .length,
      0,
    );
    assert.equal(policy.application?.state, preview ? undefined : "pending");
    assert.equal(policy.version, preview ? 2 : 3);
    assert.deepEqual(policy.additions, preview ? [grant] : []);
  });
}

// A transport failure does not establish revoked read access: keep the staged document,
// and permit one explicit retry after the dependency recovers.
for (const c of readRefusals) {
  test(`a transient read before saving the ${c.name} retains the editor for explicit retry`, async (t) => {
    const { fixture, namespace } = await createReadyConsoleNamespace(t, "Transient save read");
    const agent = await fixture.createAgent(
      namespace.id,
      "Transient save Agent",
      nativeValues("transient-read"),
    );
    const { page } = await newPage(t, fixture, { browser });
    const requests = apiRequests(page, fixture.origin);
    await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", c.tab).href);
    await c.edit(page);
    const path = `/namespaces/${namespace.id}/${c.resourceKind}s/${c.resourceId(agent)}`;
    const url = fixture.origin + path;
    await page.route(url, (route) =>
      route.request().method() === "GET"
        ? route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Temporarily unavailable"))
        : route.continue(),
    );
    const save = page.getByRole("button", { name: c.save, exact: true });
    const response = responseTo(page, "GET", url);
    await save.click();
    assert.equal((await response).status(), 503);
    await waitForEnabled(save);
    await page.getByRole("heading", { name: agent.name, exact: true }).waitFor();
    if (c.tab === "configuration") {
      assert.ok(
        (await page.getByLabel("Configuration JSON", { exact: true }).inputValue()).includes(
          "edited after a revoke",
        ),
      );
    }
    assert.deepEqual(nonAuthWriteRequests(requests), []);
    await page.unroute(url);
    const saved = responseTo(page, "PATCH", url);
    await save.click();
    assert.equal((await saved).status(), 200);
    await settlePageRequests(page);
    assert.equal(pathRequests(requests, "PATCH", path).length, 1);
    if (c.tab === "configuration") {
      const stored = await fixture.request("GET", path);
      assert.equal(stored.status, 200);
      assert.equal(
        stored.data.values.plugins.entries.knowledge.config.marker,
        "edited after a revoke",
      );
    }
  });
}
