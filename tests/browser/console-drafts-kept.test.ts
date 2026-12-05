import {
  enterModelCredential,
  enterManualModel,
  submitCreateAgent,
  createAgentThroughForm,
  waitForCreateFormReads,
  LIVE_BUTTON,
  openCreateTab,
  useDefaultPreset,
} from "./console-agents-ui-test-support.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { InMemoryPlatformState, OpenClawController } from "../../packages/occ/src/index.ts";
import type { Page } from "playwright";
import type { Agent, Namespace, SecretBinding } from "../../packages/contracts/src/index.ts";

import { CodexPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { apiErrorResponse, proxyErrorResponse } from "../helpers/api-error-response.ts";
import { createConsoleAppFixture as createBaseConsoleAppFixture } from "../helpers/console-app.mjs";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";
import { createTestKubernetesComputeDriver } from "../helpers/kubernetes-compute.ts";
import { installDeviceTokenService } from "../helpers/device-token-service.ts";
import {
  apiRequests,
  asksBeforeUnload,
  createSlackSourceConsoleFixture,
  detailUrl,
  holdRequests,
  login,
  nativeValues,
  newPage,
  pathRequests,
  repositoryCheckbox,
  revokeAdministratorGrant,
  settlePageRequests,
  settledView,
  waitForCondition,
  waitForInputValue,
  writeRequests,
} from "./console-agents-browser-helpers.ts";
import {
  configurationPostRequests,
  createRepositoryLaunchFixture,
  raceAgentName,
  routeInstallationWithoutProvisioning,
} from "./console-agents-test-support.ts";
import { provisioningJob, routeProvisioningJob } from "./console-provisioning-job-fixture.ts";
import {
  AGENT_CREATE_RESTRICTED,
  AGENT_NAME_CONFLICT,
  CHANNEL_SECRETS_CONFIGURATION_CHANGED,
  REPOSITORY_EDITS_PENDING,
  RESOURCE_NOT_FOUND,
} from "../helpers/refusal-text.mjs";
import { liftRestriction, restrict } from "../helpers/iam-grants.ts";
import { callbackGate } from "../helpers/wait-for.ts";
import { createDraftStore } from "../../apps/controller/src/console/drafts.mts";

// Legacy resource fields enter the suite as unknown; the checks below narrow them.
type NamespaceFixture = {
  fixture: Awaited<ReturnType<typeof createBaseConsoleAppFixture>>;
  namespace: unknown;
};

// Legacy fixtures return untyped JSON. Check only the fields these scenarios consume.
function record(value: unknown): Record<string, unknown> {
  const isRecord = (input: unknown): input is Record<string, unknown> =>
    typeof input === "object" && input !== null && !Array.isArray(input);
  assert.ok(isRecord(value));
  return value;
}

function text(value: unknown): string {
  assert.ok(typeof value === "string");
  return value;
}

function resource(value: unknown): Pick<Namespace, "id"> {
  const data = record(value);
  return { id: text(data.id) };
}

function checkedController(value: unknown): OpenClawController {
  assert.ok(value instanceof OpenClawController);
  return value;
}

function agentFields(value: unknown): Pick<
  Agent,
  "id" | "name" | "namespaceId" | "configurationId" | "servicePrincipalId"
> & {
  harnessAuth: unknown;
} {
  const data = record(value);
  return {
    id: text(data.id),
    name: text(data.name),
    namespaceId: text(data.namespaceId),
    configurationId: text(data.configurationId),
    servicePrincipalId: text(data.servicePrincipalId),
    harnessAuth: data.harnessAuth,
  };
}

// Unsaved drafts survive a refused Create and a failed Namespace read, and a pending save holds
// every way off the page (findings 1934, 1935, 1937). The rules that keep untouched forms and
// saved choices from asking before a reload are pinned too (finding 1938).

const defaultCodexPreset: unknown = JSON.parse(
  await readFile(new URL("../../deploy/presets/default-codex.json", import.meta.url), "utf8"),
);
const standardCodexPreset = record(
  JSON.parse(
    await readFile(new URL("../../deploy/presets/standard-codex.json", import.meta.url), "utf8"),
  ),
);
const createConsoleAppFixture = (t: TestContext) =>
  createBaseConsoleAppFixture(t, { defaultPresets: [defaultCodexPreset] });

async function createSourceConsoleFixture(t: TestContext) {
  const state = new InMemoryPlatformState();
  const secretDriver = createTestSecretDriver();
  const fixture = await createBaseConsoleAppFixture(t, {
    defaultPresets: [defaultCodexPreset],
    state,
    secretDriver,
    dedicatedModelDelivery: () => "direct",
  });
  await fixture.bootstrap();
  assert.ok(fixture.controller);
  await installDeviceTokenService(fixture.controller, state, secretDriver);
  return fixture;
}

const sidebarLink = (page: Page, name: string) =>
  page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name, exact: true });
const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true });
// A page load renders the whole shell more than once (the held or pending page, then the page),
// and each render replaces the sidebar. A click whose press and release straddle a render is
// lost, so a step that clicks after a navigation waits for that load to settle (finding 2504).
const settled = (page: Page) => page.locator(settledView).waitFor();
// Refocusing the window rechecks the session and Namespace access.
const refocus = (page: Page) => page.evaluate(() => globalThis.dispatchEvent(new Event("focus")));

// Fails the next `/namespaces` read, as a dropped connection would. Await `reached()` for it.
async function failNextNamespacesRead(page: Page) {
  const failed = callbackGate("the failed /namespaces read");
  let armed = true;
  await page.route("**/namespaces", async (route) => {
    if (!armed || route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    armed = false;
    await failed.run(async () => {
      await route.abort("connectionreset");
      failed.resolve();
    });
  });
  return failed;
}

async function startDefaultPreset(page: Page) {
  await useDefaultPreset(page);
  await page.getByLabel("Agent name", { exact: true }).waitFor();
}

const envBinding = (source: { ref: SecretBinding["source"] }): SecretBinding => ({
  source: source.ref,
  delivery: { type: "env" },
});

async function createSlackAgent(t: TestContext, name: string) {
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(t, name, {
    defaultPresets: [defaultCodexPreset],
  });
  const { source: app } = await enroll(`${name} app token`, "xapp");
  const { source: bot } = await enroll(`${name} bot token`, "xoxb");
  const agent = agentFields(
    await fixture.createAgent(
      namespace.id,
      name,
      nativeValues("kept", {
        harnessId: "codex",
        channels: {
          slack: {
            enabled: true,
            mode: "socket",
            appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
            botToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" },
            channels: {},
          },
        },
      }),
      {
        executionMode: "dedicated",
        secretBindings: { SLACK_APP_TOKEN: envBinding(app), SLACK_BOT_TOKEN: envBinding(bot) },
      },
    ),
  );
  return { fixture, namespace, enroll, agent, app, bot };
}

test("a refused Create stays a draft for a reload and a return, and the retry reuses what it saved", async (t) => {
  const fixture = await createSourceConsoleFixture(t);
  const namespace = resource(await fixture.createNamespace("Refused create", { ready: true }));
  const preset = await fixture.request("POST", `/namespaces/${namespace.id}/presets`, {
    body: standardCodexPreset,
  });
  assert.equal(preset.status, 201, JSON.stringify(preset.body));
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(text(record(preset.data).id));
  await page.getByLabel("Name", { exact: true }).fill("Existing Agent");
  await page.locator(".create-preset").getByLabel("Model", { exact: true }).fill("gpt-5.1");
  await page.getByRole("button", { name: "Use Preset" }).click();
  await enterModelCredential(page, "synthetic-refused-key");
  const name = page.getByLabel("Agent name", { exact: true });
  await name.waitFor();
  assert.equal(await asksBeforeUnload(page), true);

  // Another create takes the name after the preflight, so the Credential Source and Configuration are saved
  // before the API refuses the Agent.
  await raceAgentName(page, fixture, namespace.id, "Existing Agent");
  await submitCreateAgent(page, fixture, namespace.id, { status: 409 });
  await page.getByText(AGENT_NAME_CONFLICT).waitFor();
  // The form is still the reader's to fix, so a reload asks first (finding 1934).
  assert.equal(await asksBeforeUnload(page), true);

  await sidebarLink(page, "Agents").click();
  await heading(page, "Agents").waitFor();
  assert.equal(await asksBeforeUnload(page), true);
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await name.waitFor();
  assert.equal(await name.inputValue(), "Existing Agent");
  // The kept form names, and reuses, the Credential Source and Configuration the refused attempt saved.
  const savedLine = page.getByText(
    /^Credential Source saved: \S+\. Configuration saved: \S+\. Retries reuse/,
  );
  await savedLine.waitFor();
  const savedMatch = /^Credential Source saved: (\S+)\. Configuration saved: (\S+)\./.exec(
    text(await savedLine.textContent()),
  );
  assert.ok(savedMatch);
  const [, sourceId, configurationId] = savedMatch;

  // The restored form shows the Source that the retry will use.
  assert.equal(await page.getByLabel("Model credential", { exact: true }).inputValue(), sourceId);
  assert.equal(await page.getByLabel("Model credential", { exact: true }).isDisabled(), true);
  await name.fill("Kept Agent");
  const data = agentFields(await createAgentThroughForm(page, fixture, namespace.id));
  await page.waitForURL((url) => url.pathname === `/console/agents/${data.id}`);
  assert.equal(data.name, "Kept Agent");
  assert.equal(data.configurationId, configurationId);
  assert.equal(record(data.harnessAuth).sourceId, sourceId);
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
    1,
  );
  assert.equal(configurationPostRequests(requests, namespace.id).length, 1);
  // A created Agent leaves no draft behind.
  assert.equal(await asksBeforeUnload(page), false);
});

test("a draft kept after a refusal between the Credential Source and the Configuration keeps that Source", async (t) => {
  const fixture = await createSourceConsoleFixture(t);
  const namespace = resource(
    await fixture.createNamespace("Refused configuration", { ready: true }),
  );
  const preset = await fixture.request("POST", `/namespaces/${namespace.id}/presets`, {
    body: standardCodexPreset,
  });
  assert.equal(preset.status, 201, JSON.stringify(preset.body));
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  // A rate limit in front of the API refuses the first Configuration write (the route itself
  // sends no 429); nothing was saved by it.
  let refuse = true;
  await page.route(`**/namespaces/${namespace.id}/configurations`, async (route, request) => {
    if (!refuse || request.method() !== "POST") {
      await route.fallback();
      return;
    }
    refuse = false;
    await route.fulfill(proxyErrorResponse(429));
  });
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(text(record(preset.data).id));
  await page.getByLabel("Name", { exact: true }).fill("Refused configuration Agent");
  await page.locator(".create-preset").getByLabel("Model", { exact: true }).fill("gpt-5.1");
  await page.getByRole("button", { name: "Use Preset" }).click();
  await enterModelCredential(page, "synthetic-refused-key");
  const name = page.getByLabel("Agent name", { exact: true });
  await name.waitFor();
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  const savedLine = page.getByText(/^Credential Source saved: \S+\. Retries reuse/);
  await savedLine.waitFor();
  const savedMatch = /^Credential Source saved: (\S+)\./.exec(text(await savedLine.textContent()));
  assert.ok(savedMatch);
  const [, sourceId] = savedMatch;

  await sidebarLink(page, "Agents").click();
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await name.waitFor();
  await savedLine.waitFor();
  // A retry keeps the saved Source fixed and neither re-enrolls nor silently grants it.
  const picker = page.getByLabel("Model credential", { exact: true });
  assert.equal(await picker.isDisabled(), true);

  const data = agentFields(await createAgentThroughForm(page, fixture, namespace.id));
  await page.waitForURL((url) => url.pathname === `/console/agents/${data.id}`);
  assert.equal(record(data.harnessAuth).sourceId, sourceId);
  assert.equal(
    pathRequests(requests, "POST", `/namespaces/${namespace.id}/credential-sources`).length,
    1,
  );
  const stored = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/credential-sources/${sourceId}`,
  );
  assert.equal(stored.status, 200);
});

test("an administrator's kept draft that a Restriction now refuses says why Create Agent waits", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = resource(await fixture.createNamespace("Restricted later", { ready: true }));
  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.locator("#create-agent-form").waitFor();
  const name = page.getByLabel("Agent name", { exact: true });
  await name.fill("Kept administrator draft");
  await waitForCreateFormReads(page);
  await sidebarLink(page, "Agents").click();
  await settled(page);

  // A deny Restriction now refuses Agent create, administration included. The kept draft comes
  // back with that answer and a readable Installation: no block above the form explains the
  // disabled Create Agent, so the repository section names the Restriction instead of waiting
  // for a check that already answered (finding 2909).
  restrict(fixture.policy, "create", "agent", { namespaceId: namespace.id });
  await page.goBack();
  await name.waitFor();
  assert.equal(await name.inputValue(), "Kept administrator draft");
  await openCreateTab(page, "repositories");
  await page
    .getByText(`Repository choices are not shown. ${AGENT_CREATE_RESTRICTED}`, { exact: true })
    .waitFor();
  assert.equal(await page.getByRole("button", { name: "Retry repository choices" }).count(), 0);
  // The Installation read itself succeeded: nothing offers to retry it.
  assert.equal(await page.getByRole("button", { name: "Retry capability check" }).count(), 0);
  assert.equal(
    await page.getByRole("button", { name: "Create Agent", exact: true }).isDisabled(),
    true,
  );
});

test("a failed Namespace read keeps drafts; a read that no longer lists their Namespace drops them", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = resource(await fixture.createNamespace("Kept drafts", { ready: true }));
  const other = resource(await fixture.createNamespace("Other drafts", { ready: true }));
  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await startDefaultPreset(page);
  await page.getByLabel("Agent name", { exact: true }).fill("Kept draft");

  const failed = await failNextNamespacesRead(page);
  await sidebarLink(page, "Namespaces").click();
  await failed.reached();
  await heading(page, "Could not reach OpenClaw Enterprise").waitFor();
  // Hiding private content does not need dropping the in-memory draft (finding 1935).
  assert.equal(await asksBeforeUnload(page), true);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await heading(page, "Namespaces").waitFor();
  await settled(page);
  await sidebarLink(page, "Agents").click();
  await settled(page);
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await waitForInputValue(page.getByLabel("Agent name", { exact: true }), "Kept draft");

  // Another Namespace's pages keep the draft; a read that no longer lists its Namespace drops it.
  // Until the switch settles, the held Create Agent form still shows its own Create Agent button.
  await page.getByLabel("Namespace", { exact: true }).selectOption(other.id);
  await settled(page);
  await page.getByRole("button", { name: "Create Agent", exact: true }).waitFor();
  assert.equal(await asksBeforeUnload(page), true);
  const revoked = restrict(fixture.policy, "read", "namespace", { namespaceId: namespace.id });
  await sidebarLink(page, "Namespaces").click();
  await heading(page, "Namespaces").waitFor();
  await settled(page);
  await page.getByText("Other drafts", { exact: true }).waitFor();
  assert.equal(await page.getByText("Kept drafts", { exact: true }).count(), 0);
  assert.equal(await asksBeforeUnload(page), false);

  liftRestriction(fixture.policy, revoked);
  await sidebarLink(page, "Agents").click();
  await settled(page);
  await page.getByRole("button", { name: "Create Agent", exact: true }).waitFor();
  await page.getByLabel("Namespace", { exact: true }).selectOption(namespace.id);
  await settled(page);
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await page.locator("#create-agent-form").waitFor();
  assert.equal(await page.getByLabel("Agent name", { exact: true }).inputValue(), "");
  // The chooser of a ready Namespace adds no status line, and no stray "null" text.
  assert.equal(
    await page
      .locator('.content [aria-live="polite"]:not([inert])')
      .first()
      .evaluate((view) =>
        [...view.childNodes].some((node) => {
          if (node.nodeType !== globalThis.Node.TEXT_NODE) {
            return false;
          }
          if (node.textContent === null) {
            throw new Error("Expected text node content");
          }
          return node.textContent.includes("null");
        }),
      ),
    false,
  );
});

test("a failed Namespace recheck keeps the Agent page's Configuration edit", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = resource(await fixture.createNamespace("Kept editor", { ready: true }));
  const agent = agentFields(
    await fixture.createAgent(namespace.id, "Kept editor Agent", nativeValues("kept")),
  );
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByRole("button", { name: "Edit Configuration" }).click();
  const editor = page.getByLabel("Configuration JSON", { exact: true });
  await editor.fill('{"edited": true}');

  const failed = await failNextNamespacesRead(page);
  await refocus(page);
  await failed.reached();
  await heading(page, "Could not reach OpenClaw Enterprise").waitFor();
  assert.equal(await asksBeforeUnload(page), true);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await waitForInputValue(editor, '{"edited": true}');
  assert.equal(await asksBeforeUnload(page), true);
});

test("a pending save holds the sidebar links and Back on the Agent page", async (t) => {
  const { fixture, namespace, agent } = await createSlackAgent(t, "Pending leave Agent");
  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  await page.getByRole("link", { name: "Pending leave Agent" }).click();
  const openTab = async (name: string, id: string) => {
    await page.getByRole("tab", { name, exact: true }).click();
    await page.waitForURL((url) => url.searchParams.get("tab") === id);
  };
  await openTab("Channels", "channels");
  // Channels kept while Repositories is open comes back as the same DOM, and with it its own
  // note, not the Repositories editor's (finding 1962).
  const disableSlack = page.getByRole("button", { name: "Disable Slack" });
  await disableSlack.evaluate((node) => {
    node.dataset.retained = "true";
  });
  await openTab("Repositories", "repositories");
  await openTab("Channels", "channels");
  assert.equal(await disableSlack.getAttribute("data-retained"), "true");
  const deploy = page.getByRole("button", { name: "Deploy new version" });
  await page.locator(LIVE_BUTTON, { hasText: "Deploy new version" }).waitFor();
  const held = await holdRequests(
    t,
    page,
    `**/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
    { method: "PATCH" },
  );
  await disableSlack.click();
  await held.requested;
  const pageUrl = page.url();
  const note = page.getByText(
    "Wait for channel settings save to finish before leaving the editor.",
  );
  try {
    // The sidebar refuses as ← Agents does (finding 1937).
    await sidebarLink(page, "Agents").click();
    await note.waitFor();
    assert.equal(page.url(), pageUrl);
    await sidebarLink(page, "Namespaces").click();
    assert.equal(page.url(), pageUrl);
    // So does Back to another page (the Agents list, before the Agent and its three tab
    // changes). The browser returns to this entry without discarding the intervening tabs.
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          globalThis.addEventListener("popstate", resolve, { once: true });
          globalThis.history.go(-4);
        }),
    );
    await page.waitForURL(pageUrl);
    assert.equal(await deploy.isDisabled(), true);
    await note.waitFor();
    // On a phone the refusal closes the navigation drawer, which would hide the reason.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator(".mobile-toggle").click();
    await page.locator(".shell.drawer-open").waitFor();
    await sidebarLink(page, "Agents").click();
    assert.equal(await page.locator(".shell.drawer-open").count(), 0);
    assert.equal(page.url(), pageUrl);
    assert.equal(await note.isVisible(), true);
    await page.setViewportSize({ width: 1280, height: 720 });
  } finally {
    held.release();
  }
  await page.getByText(/Configuration .*generation 2/).waitFor();
  // The refused traversal kept all four entries, so the same traversal now reaches the list.
  await page.evaluate(() => globalThis.history.go(-4));
  await heading(page, "Agents").waitFor();
});

// Each write that holds the page names itself beside its control when the sidebar, Back or
// ← Agents is refused; they refused in silence before (findings 1962, 1965). A reload or tab
// close asks first while it runs (finding 2125).
for (const pending of [
  {
    kind: "a deploy",
    tab: "configuration",
    reason: "This page stays open until the deploy request finishes.",
    beside: ".agent-draft-actions",
    hold: ({ namespace, agent }) => [`**/namespaces/${namespace.id}/agents/${agent.id}/deploy`],
    start: (page: Page) => page.getByRole("button", { name: "Deploy new version" }).click(),
  },
  {
    kind: "an authentication save",
    tab: "credentials",
    reason: "This page stays open until the authentication save finishes.",
    beside: "form.agent-card",
    hold: ({ namespace, agent }) => [
      `**/namespaces/${namespace.id}/agents/${agent.id}`,
      { method: "PATCH" },
    ],
    start: (page: Page) => page.getByRole("button", { name: "Save authentication source" }).click(),
  },
  {
    kind: "a channel credential save",
    tab: "credentials",
    reason: "This page stays open until the channel credential bindings save finishes.",
    beside: ".channel-secrets",
    hold: ({ namespace, agent }) => [
      `**/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
      { method: "PATCH" },
    ],
    start: async (page, { replacementId }) => {
      assert.ok(replacementId);
      await page.getByLabel("Slack app token", { exact: true }).selectOption(replacementId);
      await page.getByRole("button", { name: "Save channel credentials" }).click();
    },
  },
  {
    kind: "a plugin save",
    tab: "plugins",
    reason: "Wait for plugin selections to finish saving before leaving this tab.",
    beside: "section.agent-card",
    hold: ({ namespace, agent }) => [
      `**/namespaces/${namespace.id}/agents/${agent.id}`,
      { method: "PATCH" },
    ],
    start: async (page) => {
      await page.locator("summary", { hasText: "Plugin selections JSON" }).first().click();
      await page
        .getByLabel("Plugin selections JSON")
        .fill(JSON.stringify({ "codex-plugin:linear@openai-curated-remote": { enabled: true } }));
      await page.getByRole("button", { name: "Save plugin selections" }).click();
    },
  },
] satisfies {
  kind: string;
  tab: string;
  reason: string;
  beside: string;
  hold: (resources: {
    namespace: Pick<Namespace, "id">;
    agent: Pick<Agent, "id" | "configurationId">;
  }) => [string, Parameters<typeof holdRequests>[3]?];
  start: (page: Page, resources: { replacementId?: string }) => Promise<void>;
}[]) {
  test(`${pending.kind} holds the sidebar, Back and ← Agents and says why`, async (t) => {
    const { fixture, namespace, agent, enroll } = await createSlackAgent(t, "Pending reason Agent");
    if (pending.tab === "plugins") {
      const driver = new CodexPluginDriver();
      checkedController(fixture.controller).registerDriver(driver);
      checkedController(fixture.controller).selectDriver("plugin", driver.id);
    }
    const replacementId =
      pending.kind === "a channel credential save"
        ? (await enroll("Replacement app", "xapp")).source.id
        : undefined;
    const { page } = await newPage(t, fixture);
    await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
    await page.getByRole("link", { name: "Pending reason Agent" }).click();
    if (pending.tab !== "configuration") {
      const tabLabel = pending.tab === "plugins" ? "Plugins" : "Credentials";
      await page.getByRole("tab", { name: tabLabel, exact: true }).click();
      await page.waitForURL((url) => url.searchParams.get("tab") === pending.tab);
    }
    await page.locator(LIVE_BUTTON, { hasText: "Deploy new version" }).waitFor();
    const [heldUrl, heldOptions] = pending.hold({ namespace, agent });
    const held = await holdRequests(t, page, heldUrl, heldOptions);
    await pending.start(page, { ...(replacementId ? { replacementId } : {}) });
    await held.requested;
    const pageUrl = page.url();
    const reason = page.getByText(pending.reason, { exact: true });
    // Each refusal shows the note again; it is removed first so a silent one would fail.
    const refusedWithReason = async (leave: () => Promise<unknown>) => {
      await reason.evaluateAll((nodes) => nodes.forEach((node) => node.remove()));
      await leave();
      await reason.waitFor();
      await page.waitForURL(pageUrl);
    };
    try {
      assert.equal(await asksBeforeUnload(page), true);
      await refusedWithReason(() => sidebarLink(page, "Agents").click());
      // Back to the Agents list, past the tab change where one was made.
      await refusedWithReason(() =>
        page.evaluate(
          (steps) =>
            new Promise((resolve) => {
              globalThis.addEventListener("popstate", resolve, { once: true });
              globalThis.history.go(steps);
            }),
          pending.tab === "configuration" ? -1 : -2,
        ),
      );
      await refusedWithReason(() => page.getByRole("link", { name: "← Agents" }).click());
      // One note, in a live region, beside the control whose request holds the page.
      assert.equal(await reason.count(), 1);
      assert.equal(await reason.getAttribute("role"), "status");
      assert.equal(await reason.isVisible(), true);
      assert.equal(
        await reason.evaluate((node, beside) => {
          if (node.parentElement === null) {
            throw new Error("Expected leave note parent");
          }
          return Boolean(
            node.parentElement.closest(beside) || node.previousElementSibling?.matches(beside),
          );
        }, pending.beside),
        true,
        `the note sits beside ${pending.beside}`,
      );
      // A double click writes the note's text once, so a screen reader reads it once, and the
      // first refusal's delayed write does not repeat it (finding 1976).
      await reason.evaluateAll((nodes) => nodes.forEach((node) => node.remove()));
      await page.evaluate((text) => {
        const observation: { writes: number; observer?: MutationObserver } = { writes: 0 };
        observation.observer = new globalThis.MutationObserver((records) => {
          for (const record of records) {
            for (const node of record.addedNodes) {
              if (node.textContent === text) {
                observation.writes += 1;
              }
            }
          }
        });
        Object.assign(globalThis, { leaveNoteObservation: observation });
        observation.observer.observe(globalThis.document.body, {
          childList: true,
          subtree: true,
        });
      }, pending.reason);
      await sidebarLink(page, "Agents").dblclick();
      await reason.waitFor();
      // Outlasts the note's 100 ms delayed write: a timer set later with a longer delay runs after it.
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 150)));
      assert.equal(
        await page.evaluate(() => {
          const browserGlobal: object = globalThis;
          if (!("leaveNoteObservation" in browserGlobal)) {
            throw new Error("Missing leave-note observation");
          }
          const observation = browserGlobal.leaveNoteObservation;
          if (
            typeof observation !== "object" ||
            observation === null ||
            !("observer" in observation) ||
            !(observation.observer instanceof MutationObserver) ||
            !("writes" in observation) ||
            typeof observation.writes !== "number"
          ) {
            throw new Error("Invalid leave-note observation");
          }
          observation.observer.disconnect();
          return observation.writes;
        }),
        1,
      );
      assert.equal(page.url(), pageUrl);
    } finally {
      held.release();
    }
    // The note goes with the hold.
    await reason.waitFor({ state: "detached" });
    // The save's reread may still be settling the form; then a reload asks no more.
    await waitForCondition(
      async () => !(await asksBeforeUnload(page)),
      "a reload still asks after the write",
    );
  });
}

test("a pending plugin save blocks navigation to the deletion controls", async (t) => {
  const { fixture, namespace, agent } = await createSlackAgent(t, "Plugin Delete Agent");
  const driver = new CodexPluginDriver();
  checkedController(fixture.controller).registerDriver(driver);
  checkedController(fixture.controller).selectDriver("plugin", driver.id);
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  await page.locator(LIVE_BUTTON, { hasText: "Deploy new version" }).waitFor();
  // Hold the response while the reader tries to leave Plugins for Configuration.
  const held = await holdRequests(t, page, `**/namespaces/${namespace.id}/agents/${agent.id}`, {
    method: "PATCH",
    once: true,
    afterServer: true,
  });
  await page.locator("summary", { hasText: "Plugin selections JSON" }).first().click();
  await page
    .getByLabel("Plugin selections JSON")
    .fill(JSON.stringify({ "codex-plugin:linear@openai-curated-remote": { enabled: true } }));
  await page.getByRole("button", { name: "Save plugin selections" }).click();
  await held.requested;

  const configuration = page.getByRole("tab", { name: "Configuration", exact: true });
  assert.equal(await configuration.isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: "Delete Agent" }).count(), 0);
  held.release();
  await configuration.click();
  await page.getByRole("button", { name: "Delete Agent", exact: true }).waitFor();
});

async function backDuringConfigurationSave(
  t: TestContext,
  syntheticMarker?: number | "maximum-safe-position",
) {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = resource(await fixture.createNamespace("Save and Back", { ready: true }));
  const agent = agentFields(
    await fixture.createAgent(namespace.id, "Draft history", nativeValues("before")),
  );
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  await page.getByRole("tab", { name: "Channels" }).click();
  await page.getByRole("tab", { name: "Channels", selected: true }).waitFor();
  const channelsUrl = page.url();
  if (syntheticMarker !== undefined) {
    // Controlled corruption, not a product-created marker: the next normal position minus
    // this destination is -offset. 2**32 wraps to zero; 100 cannot fit this history stack.
    // The maximum safe position instead makes the fallback's next marker overflow.
    await page.evaluate((marker) => {
      const state: unknown = history.state;
      if (
        typeof state !== "object" ||
        state === null ||
        !("consolePosition" in state) ||
        typeof state.consolePosition !== "number" ||
        !Number.isSafeInteger(state.consolePosition)
      ) {
        throw new Error("Expected a marked Channels entry");
      }
      const consolePosition =
        marker === "maximum-safe-position"
          ? Number.MAX_SAFE_INTEGER
          : state.consolePosition + 1 + marker;
      history.replaceState({ ...state, consolePosition }, "");
    }, syntheticMarker);
  }
  await page.getByRole("tab", { name: "Configuration" }).click();
  await page.getByRole("button", { name: "Edit Configuration" }).click();
  const configurationUrl = page.url();

  const editor = page.getByLabel("Configuration JSON", { exact: true });
  const originalEditor = await editor.elementHandle();
  assert.ok(originalEditor);
  const values = nativeValues("after");
  await editor.fill(JSON.stringify(values, null, 2));
  const path = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  const requests = apiRequests(page, fixture.origin);
  // The controller applies the edit once. Back arrives while this editor still awaits its answer.
  const held = await holdRequests(t, page, `**${path}`, { method: "PATCH", afterServer: true });
  const documentRequested = Promise.withResolvers<"document-request">();
  const documentRequests: string[] = [];
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.resourceType() === "document") {
      documentRequests.push(request.url());
      documentRequested.resolve("document-request");
    }
  });
  await page.getByRole("button", { name: "Save Configuration" }).click();
  await held.requested;
  try {
    if (syntheticMarker !== undefined) {
      assert.ok(await page.evaluate(() => history.length < 100));
    }
    // Listen before Back: a reload request must fail the test directly, not as a later
    // timeout waiting for the editor. The no-op case must also restore the address.
    const restored = (async () => {
      await page
        .getByText("Wait for Configuration save to finish before leaving the editor.", {
          exact: true,
        })
        .waitFor();
      await page.waitForURL(configurationUrl);
      return "restored";
    })();
    // Trigger native Back without making Playwright wait for a document load first.
    await page.evaluate(() => history.back());
    assert.equal(await Promise.race([documentRequested.promise, restored]), "restored");
    assert.equal(await originalEditor.evaluate((node) => node.isConnected), true);
    if (syntheticMarker === "maximum-safe-position") {
      const state: unknown = await page.evaluate(() => history.state);
      assert.equal(record(state).consolePosition, null);
    }
    assert.equal(
      await editor.evaluate((node) => {
        if (!(node instanceof HTMLTextAreaElement)) {
          throw new Error("Expected Configuration textarea");
        }
        return node.readOnly;
      }),
      true,
    );
  } finally {
    held.release();
  }
  await page.getByText("Configuration saved.", { exact: true }).waitFor();
  const saved = await fixture.request("GET", path);
  assert.equal(saved.status, 200);
  assert.deepEqual(record(saved.data).values, values);
  await page.goBack();
  assert.equal(page.url(), channelsUrl, "one Back after the save should reach Channels");
  await page.getByRole("tab", { name: "Channels", selected: true }).waitFor();
  await page.goForward();
  await page.getByRole("tab", { name: "Configuration", selected: true }).waitFor();
  assert.equal(page.url(), configurationUrl);
  if (syntheticMarker === "maximum-safe-position") {
    // Forward returned to the untracked fallback entry; ordinary navigation starts at one.
    await page.getByRole("tab", { name: "Channels" }).click();
    await page.getByRole("tab", { name: "Channels", selected: true }).waitFor();
    const state: unknown = await page.evaluate(() => history.state);
    assert.equal(record(state).consolePosition, 1);
  }
  await settlePageRequests(page);
  assert.deepEqual(documentRequests, []);
  assert.equal(pathRequests(requests, "PATCH", path).length, 1);
}

test("Back during a Configuration save preserves the previous Agent tab", async (t) => {
  await backDuringConfigurationSave(t);
});

test("Back during a Configuration save survives a synthetic marker that wraps to zero", async (t) => {
  await backDuringConfigurationSave(t, 2 ** 32);
});

test("Back during a Configuration save survives a synthetic marker outside the history stack", async (t) => {
  await backDuringConfigurationSave(t, 100);
});

test("Back during a Configuration save leaves an overflowing synthetic marker untracked", async (t) => {
  await backDuringConfigurationSave(t, "maximum-safe-position");
});

test("Back refused by unsaved repository changes preserves the previous Agent tab", async (t) => {
  const repository = "example/application";
  const { fixture, namespace: rawNamespace }: NamespaceFixture =
    await createRepositoryLaunchFixture(t, (namespaceId) => [
      {
        repositoryRef: "application",
        repositoryId: "1965",
        repository,
        namespaces: [{ namespaceId, profiles: ["git-read"] }],
      },
    ]);
  const namespace = resource(rawNamespace);
  const agent = agentFields(
    await fixture.createAgent(namespace.id, "Repository history", nativeValues("draft")),
  );
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  const requests = apiRequests(page, fixture.origin);
  await page.getByRole("tab", { name: "Channels" }).click();
  await page.getByRole("tab", { name: "Channels", selected: true }).waitFor();
  const channelsUrl = page.url();
  await page.getByRole("tab", { name: "Repositories" }).click();
  const choice = repositoryCheckbox(page, repository);
  await choice.check();
  await page.locator("#repository-default-git-read").check();
  const repositoriesUrl = page.url();
  assert.equal(
    new URL(repositoriesUrl).search,
    `?revision=draft&tab=repositories&namespace=${namespace.id}`,
  );

  // Wait for the return after the editor refuses Back, then check the settled page.
  await Promise.all([
    page.waitForEvent("framenavigated", (frame) => frame.url() === repositoriesUrl),
    page.goBack(),
  ]);
  await settled(page);
  assert.equal(await choice.isChecked(), true, "Back kept the unsaved selection");
  assert.equal(page.url(), repositoriesUrl, "Back kept the original Repositories address");
  await page.getByText(REPOSITORY_EDITS_PENDING).waitFor();

  // Cancel rereads the saved access in place. Wait for its unselected repository before Back.
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await choice.and(page.locator("input:not(:checked):enabled")).waitFor();
  assert.equal(await choice.isChecked(), false);
  await page.goBack();
  assert.equal(page.url(), channelsUrl, "one Back after Cancel should reach Channels");
  await page.getByRole("tab", { name: "Channels", selected: true }).waitFor();
  await page.goForward();
  await page.getByRole("tab", { name: "Repositories", selected: true }).waitFor();
  assert.equal(page.url(), repositoriesUrl);
  await settlePageRequests(page);
  assert.deepEqual(writeRequests(requests), [], "no repository write");
});

test("an uncertain Configuration save holds ← Agents, but the sidebar may leave the kept draft", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = resource(await fixture.createNamespace("Uncertain leave", { ready: true }));
  const agent = agentFields(
    await fixture.createAgent(namespace.id, "Uncertain leave Agent", nativeValues("u")),
  );
  const { page } = await newPage(t, fixture);
  await page.route(
    `**/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
    async (route, request) => {
      if (request.method() !== "PATCH") {
        await route.fallback();
        return;
      }
      // The write lands, but its answer does not say so.
      await route.fetch();
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "DEPENDENCY_UNAVAILABLE", message: "masked" } }),
      });
    },
  );
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByRole("button", { name: "Edit Configuration" }).click();
  const editor = page.getByLabel("Configuration JSON", { exact: true });
  await editor.fill(JSON.stringify(nativeValues("uncertain"), null, 2));
  await page.getByRole("button", { name: "Save Configuration" }).click();
  await page.getByText("Outcome unknown. Configuration may have been saved.").waitFor();
  const pageUrl = page.url();
  await page.getByRole("link", { name: "← Agents" }).click();
  await page.getByText("Outcome unknown. Reload this draft before leaving the editor.").waitFor();
  assert.equal(page.url(), pageUrl);
  // No write is in flight: the sidebar leaves, and the uncertain draft is kept for the return.
  await sidebarLink(page, "Namespaces").click();
  await heading(page, "Namespaces").waitFor();
  assert.equal(await asksBeforeUnload(page), true);
  await page.goBack();
  await waitForInputValue(editor, JSON.stringify(nativeValues("uncertain"), null, 2));
  assert.equal(await page.getByRole("button", { name: "Save Configuration" }).isDisabled(), true);
});

test("untouched forms, unchanged drawers and search text do not ask before a reload", async (t) => {
  const { fixture, namespace } = await createSlackAgent(t, "Nothing to lose Agent");
  const { page } = await newPage(t, fixture);
  const dialogs: string[] = [];
  page.on("dialog", async (dialog) => {
    dialogs.push(`${dialog.type()}: ${dialog.message()}`);
    await dialog.dismiss();
  });
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  await page.getByRole("link", { name: "Nothing to lose Agent" }).waitFor();

  // Agent search text is no unsaved work.
  await page.getByRole("searchbox", { name: "Search Agents" }).fill("Nothing");
  assert.equal(await asksBeforeUnload(page), false);

  // An untouched Create form has nothing to lose; the manual model switch is a change.
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await startDefaultPreset(page);
  assert.equal(await asksBeforeUnload(page), false);
  await page.getByRole("button", { name: "Enter model ID manually", exact: true }).click();
  assert.equal(await asksBeforeUnload(page), true);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.deepEqual(dialogs.splice(0), ["confirm: Discard this draft?"]);
  page.removeAllListeners("dialog");
  page.on("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Create Agent", exact: true }).waitFor();
  assert.equal(await asksBeforeUnload(page), false);

  // An open, unchanged Slack drawer has nothing to lose.
  await page.getByRole("link", { name: "Nothing to lose Agent" }).click();
  await page.getByRole("tab", { name: "Channels", exact: true }).click();
  await page.getByRole("button", { name: "Edit Slack" }).click();
  await page.getByRole("button", { name: "Save configuration" }).waitFor();
  assert.equal(await asksBeforeUnload(page), false);
});

test("a changed Preset variable still asks before a reload after a return", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = resource(await fixture.createNamespace("Touched Preset", { ready: true }));
  const preset = await fixture.request("POST", `/namespaces/${namespace.id}/presets`, {
    body: standardCodexPreset,
  });
  assert.equal(preset.status, 201, JSON.stringify(preset.body));
  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption(text(record(preset.data).id));
  const variable = page.getByLabel("Name", { exact: true });
  await variable.fill("Touched draft");
  assert.equal(await asksBeforeUnload(page), true);
  await page.getByRole("link", { name: "← Agents" }).click();
  await page.getByRole("button", { name: "Create Agent", exact: true }).waitFor();
  // A changed Preset list rebuilds the step from its draft instead of reusing the shown page.
  const added = await fixture.request("POST", `/namespaces/${namespace.id}/presets`, {
    body: { ...standardCodexPreset, name: "added-preset" },
  });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await waitForInputValue(variable, "Touched draft");
  assert.equal(await asksBeforeUnload(page), true);
});

test("Source choices carried through Reload draft do not ask before a reload", async (t) => {
  const { fixture, namespace, agent, enroll } = await createSlackAgent(t, "Carried choices Agent");
  const { source: secondBot } = await enroll("Second bot token", "xoxb");
  const { source: otherApp } = await enroll("Other app token", "xapp");
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  await page.getByRole("heading", { name: "Carried choices Agent" }).waitFor();
  await page.getByLabel("Slack bot token", { exact: true }).selectOption(secondBot.id);
  // Another browser rebinds the app token first.
  const configurationPath = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  const current = record((await fixture.request("GET", configurationPath)).data);
  const changed = await fixture.request("PATCH", configurationPath, {
    body: {
      values: current.values,
      secretBindings: { ...record(current.secretBindings), SLACK_APP_TOKEN: envBinding(otherApp) },
    },
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  await page.getByRole("button", { name: "Save channel credentials" }).click();
  await page.getByText(CHANNEL_SECRETS_CONFIGURATION_CHANGED).waitFor();

  const reread = await holdRequests(t, page, `**/namespaces/${namespace.id}/agents/${agent.id}`, {
    once: true,
    method: "GET",
  });
  await page.getByRole("button", { name: "Reload draft" }).click();
  await reread.requested;
  // The carried choices name stored Sources: a reload would lose nothing (finding 1938).
  assert.equal(await asksBeforeUnload(page), false);
  reread.release();
  // Check after asynchronous Source discovery confirms the carried selection; that
  // confirmation must not erase the notice or the other browser's saved app binding.
  await waitForInputValue(page.getByLabel("Slack bot token", { exact: true }), secondBot.id);
  await waitForInputValue(page.getByLabel("Slack app token", { exact: true }), otherApp.id);
  await page
    .getByRole("status")
    .filter({
      hasText:
        "Your Credential Source choices are applied over the reloaded bindings: Slack bot token. Review them, then save.",
    })
    .waitFor();
});

test("Reload draft retains an inline Slack Source without discovery access", async (t) => {
  const { fixture, namespace, agent, enroll } = await createSlackAgent(t, "Inline Source reload");
  const { source: otherApp } = await enroll("Concurrent app token", "xapp");
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "channels"));
  await page.getByRole("button", { name: "Edit Slack", exact: true }).click();
  let drawer = page.getByRole("dialog", { name: "Edit Slack", exact: true });
  let bot = drawer.getByLabel("Slack bot token", { exact: true });
  await bot.selectOption("new");
  const field = bot.locator("..");
  await field.getByLabel("Slack bot token Source name").fill("Inline bot token");
  await field.getByLabel("Slack bot token value").fill("xoxb-inline-reload-token");
  const sourcePath = `${fixture.origin}/namespaces/${namespace.id}/credential-sources`;
  const created = page.waitForResponse(
    (response) => response.url() === sourcePath && response.request().method() === "POST",
  );
  await field.getByRole("button", { name: "Create credential", exact: true }).click();
  const enrollment = await created;
  assert.equal(enrollment.status(), 201);
  const source = record(record(await enrollment.json()).data);
  const sourceId = text(source.id);
  await waitForInputValue(bot, sourceId);

  // A different editor moves the saved Configuration. The Source remains an unsaved Channel
  // choice, so Reload must carry it without requiring discovery read on that known exact ID.
  const configurationPath = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  const current = record((await fixture.request("GET", configurationPath)).data);
  const changed = await fixture.request("PATCH", configurationPath, {
    body: {
      values: current.values,
      secretBindings: { ...record(current.secretBindings), SLACK_APP_TOKEN: envBinding(otherApp) },
    },
  });
  assert.equal(changed.status, 200);
  await drawer.getByRole("button", { name: "Save configuration", exact: true }).click();
  const reload = page.getByRole("button", { name: "Reload draft", exact: true });
  await reload.waitFor();
  const restoreRead = revokeAdministratorGrant(fixture, ["read", "credential_source"]);
  try {
    const discovery = page.waitForResponse(
      (response) => response.url() === sourcePath && response.request().method() === "GET",
    );
    await reload.click();
    const listed = await discovery;
    assert.equal(listed.status(), 200);
    assert.deepEqual(record(await listed.json()).data, []);
    drawer = page.getByRole("dialog", { name: "Edit Slack", exact: true });
    bot = drawer.getByLabel("Slack bot token", { exact: true });
    await waitForInputValue(bot, sourceId);
    const write = page.waitForResponse(
      (response) =>
        response.url() === fixture.origin + configurationPath &&
        response.request().method() === "PATCH",
    );
    await drawer.getByRole("button", { name: "Save configuration", exact: true }).click();
    assert.equal((await write).status(), 200);
    const saved = record((await fixture.request("GET", configurationPath)).data);
    assert.deepEqual(record(record(saved.secretBindings).SLACK_BOT_TOKEN).source, source.ref);
  } finally {
    restoreRead();
  }
});

test("Slack Source creation holds Back and keeps recovery after cancel", async (t) => {
  const { fixture, namespace } = await createSlackSourceConsoleFixture(t, "Pending Slack Source", {
    defaultPresets: [defaultCodexPreset],
  });
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await startDefaultPreset(page);
  await openCreateTab(page, "channels");
  await page.getByRole("button", { name: "Configure Slack", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "Configure Slack", exact: true });
  const bot = drawer.getByLabel("Slack bot token", { exact: true });
  await bot.selectOption("new");
  const field = bot.locator("..");
  await field.getByLabel("Slack bot token Source name").fill("Pending bot token");
  await field.getByLabel("Slack bot token value").fill("xoxb-pending-fixture-token");
  const path = `/namespaces/${namespace.id}/credential-sources`;
  const held = await holdRequests(t, page, fixture.origin + path, {
    once: true,
    method: "POST",
    afterServer: true,
  });
  await field.getByRole("button", { name: "Create credential", exact: true }).click();

  // The Source is already durable, but only this page can receive and select its exact ID.
  // Back must leave the page mounted rather than abandon the reply and invite a duplicate.
  const serverResponse = await held.requested;
  assert.ok(serverResponse);
  assert.equal(serverResponse.status(), 201);
  const sourceId = text(record(record(await serverResponse.json()).data).id);
  const createUrl = page.url();
  assert.equal(await asksBeforeUnload(page), true);
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        globalThis.addEventListener("popstate", resolve, { once: true });
        globalThis.history.back();
      }),
  );
  await page.waitForURL(createUrl);
  assert.equal(await drawer.isVisible(), true);
  assert.equal(pathRequests(requests, "POST", path).length, 1);
  held.release();
  await waitForInputValue(bot, sourceId);

  // A conflict is not proof that the owner did not store a credential. Keep the nonsecret
  // recovery marker when the reader leaves this view and returns within the document.
  await bot.selectOption("new");
  await field.getByLabel("Slack bot token Source name").fill("Pending bot token");
  await field.getByLabel("Slack bot token value").fill("xoxb-retry-fixture-token");
  const conflict = page.waitForResponse(
    (response) =>
      response.url() === fixture.origin + path && response.request().method() === "POST",
  );
  await field.getByRole("button", { name: "Create credential", exact: true }).click();
  assert.equal((await conflict).status(), 409);
  await field.getByRole("button", { name: "Cancel", exact: true }).click();
  await drawer.getByRole("button", { name: "Cancel", exact: true }).click();
  const retainedSource = await fixture.request("GET", `${path}/${sourceId}`);
  assert.equal(retainedSource.status, 200);
  assert.equal(
    record(retainedSource.data).state,
    "ready",
    "canceling setup does not delete the Source",
  );
  await page.goBack();
  await heading(page, "Agents").waitFor();
  await page.goForward();
  await openCreateTab(page, "channels");
  await page.getByRole("button", { name: "Configure Slack", exact: true }).click();
  const returned = page.getByRole("dialog", { name: "Configure Slack", exact: true });
  const returnedBot = returned.getByLabel("Slack bot token", { exact: true });
  assert.equal(await returnedBot.locator('option[value="new"]').isDisabled(), true);
  await returned
    .getByText(/credential save for "Pending bot token" could not be confirmed/i)
    .waitFor();
  assert.equal(pathRequests(requests, "POST", path).length, 2);
});

// A refusal keeps the Create form as a draft only when a retry cannot repeat a write: an
// uncertain outcome, an admitted provisioning job, a job that created its Agent and a repository
// policy refusal keep none (finding 1965).
// The sidebar leaves the refused form and Create Agent opens a new one: no kept draft
// reopens the refused form or asks before a reload.
async function expectNoKeptDraft(page: Page) {
  await sidebarLink(page, "Agents").click();
  await heading(page, "Agents").waitFor();
  assert.equal(await asksBeforeUnload(page), false);
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await page.locator("#create-agent-form").waitFor();
  assert.equal(await page.getByLabel("Agent name", { exact: true }).inputValue(), "");
  assert.equal(await asksBeforeUnload(page), false);
}

// This is the actual Kubernetes Compute provisioning capability; only Namespace cluster readiness
// and the admitted job/result are controlled boundaries for draft-retention UI proof.
async function createProvisioningFixture(t: TestContext) {
  const computeDriver = Object.assign(
    createTestKubernetesComputeDriver("draft-retention-provisioning", { gatewayRuntime: true }),
    {
      async ensureNamespace(namespace: Namespace) {
        return { namespaceId: namespace.id, namespaceReady: true };
      },
    },
  );
  const fixture = await createBaseConsoleAppFixture(t, {
    defaultPresets: [defaultCodexPreset],
    computeDriver,
    dedicatedModelDelivery: () => "direct" as const,
  });
  await fixture.bootstrap();
  return fixture;
}

// A Dedicated Codex Agent with a saved model Source, which the Installation provisions.
async function fillProvisionedAgent(
  page: Page,
  fixture: Awaited<ReturnType<typeof createConsoleAppFixture>>,
  namespace: Pick<Namespace, "id">,
  name: string,
  sourceId: string,
) {
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.locator("#create-agent-form").waitFor();
  await page.getByLabel("Agent name").fill(name);
  await page.getByLabel("Model credential", { exact: true }).selectOption(sourceId);
  await page.getByLabel("Model", { exact: true }).selectOption("gpt-6-sol");
}

test("an uncertain Create outcome keeps no draft", async (t) => {
  const fixture = await createSourceConsoleFixture(t);
  const namespace = resource(await fixture.createNamespace("Uncertain create", { ready: true }));
  const source = await fixture.createStaticSource(
    namespace.id,
    "Uncertain model key",
    "synthetic-key",
  );
  const { page } = await newPage(t, fixture);
  await routeInstallationWithoutProvisioning(page, fixture);
  await page.route(`**/namespaces/${namespace.id}/agents`, async (route, request) => {
    if (request.method() !== "POST") {
      await route.fallback();
      return;
    }
    // The Agent is created, but the answer does not say so: a retry could create another.
    const created = await route.fetch();
    assert.equal(created.status(), 201);
    await route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "masked"));
  });
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await startDefaultPreset(page);
  await enterManualModel(page, "synthetic-guard-model-key", "gpt-5.1");
  await page.getByLabel("Model credential", { exact: true }).selectOption(source.id);
  await page.getByLabel("Agent name", { exact: true }).fill("Uncertain Agent");
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await page.getByText(/^Outcome unknown\. The result could not be confirmed\./).waitFor();
  await expectNoKeptDraft(page);
});

test("a refused read of an admitted provisioning job keeps no draft", async (t) => {
  const fixture = await createProvisioningFixture(t);
  const namespace = resource(await fixture.createNamespace("Admitted create", { ready: true }));
  const source = await fixture.createStaticSource(
    namespace.id,
    "Admitted model key",
    "synthetic-key",
  );
  const { page } = await newPage(t, fixture);
  // The job is admitted, then its status read is refused: the request ID stays the job's.
  const work = provisioningJob(namespace.id, "work_1");
  await routeProvisioningJob(page, fixture, work, null);
  await page.route(`**${work.url}`, (route) =>
    route.fulfill(apiErrorResponse(404, "NOT_FOUND", RESOURCE_NOT_FOUND)),
  );
  await fillProvisionedAgent(page, fixture, namespace, "Admitted Agent", source.id);
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await page.getByText(/^Resource unavailable in this Namespace\./).waitFor();
  await expectNoKeptDraft(page);
});

test("a failed provisioning job that names its Agent keeps no draft", async (t) => {
  const fixture = await createProvisioningFixture(t);
  const namespace = resource(await fixture.createNamespace("Failed job create", { ready: true }));
  const source = await fixture.createStaticSource(
    namespace.id,
    "Failed model key",
    "synthetic-key",
  );
  const { page } = await newPage(t, fixture);
  // The job created its Agent and first version, then the deployment failed: no Retry, and a
  // kept draft would create the Agent again.
  const work = provisioningJob(namespace.id, "work_1");
  await routeProvisioningJob(page, fixture, work, [
    work.job("failed", {
      phase: "handoff",
      agentId: "agt_00000000-0000-4000-8000-000000001965",
      revisionId: "rev_00000000-0000-4000-8000-000000001965",
      error: {
        code: "PROVISIONING_DEPLOYMENT_FAILED",
        message: "The initial deployment failed.",
      },
    }),
  ]);
  await fillProvisionedAgent(page, fixture, namespace, "Failed job Agent", source.id);
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await page.getByText(/^The initial deployment failed\. Open this Agent/).waitFor();
  await expectNoKeptDraft(page);
});

test("a repository-scoped Agent refusal keeps no draft", async (t) => {
  const { fixture, namespace: rawNamespace }: NamespaceFixture =
    await createRepositoryLaunchFixture(t, (namespaceId) => [
      {
        repositoryRef: "application",
        repositoryId: "1965",
        repository: "example/application",
        namespaces: [{ namespaceId, profiles: ["git-read"] }],
      },
    ]);
  const namespace = resource(rawNamespace);
  const source = await fixture.createStaticSource(
    namespace.id,
    "Repository model key",
    "synthetic-key",
  );
  const { page } = await newPage(t, fixture);
  // Agent create is denied once the preflight passes, so the Configuration is saved first.
  let deny = true;
  await page.route(
    `${fixture.origin}/namespaces/${namespace.id}/agents/validate`,
    async (route) => {
      const response = await route.fetch();
      if (deny) {
        deny = false;
        restrict(fixture.policy, "create", "agent", { namespaceId: namespace.id });
      }
      await route.fulfill({ response });
    },
  );
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await startDefaultPreset(page);
  await enterManualModel(page, "synthetic-guard-model-key", "gpt-5.1");
  await page.getByLabel("Model credential", { exact: true }).selectOption(source.id);
  await page.getByLabel("Agent name", { exact: true }).fill("Repository Agent");
  await openCreateTab(page, "repositories");
  await repositoryCheckbox(page, "example/application").click();
  await page.locator("#repository-default-git-read").check();
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  // The retry is locked until a repository reload, which a restored draft would skip.
  await heading(page, "Recover from a rejected Agent save").waitFor();
  fixture.policy.restrictions.pop();
  await expectNoKeptDraft(page);
});

test("draft scope retirement preserves exact neighbors and literal null namespaces", () => {
  const store = createDraftStore();
  const parent = store.scope("namespace", "agent");
  const child = store.scope("namespace", "agent", "child");
  const nearby = store.scope("namespace", "agents");
  const global = store.scope(null);
  const literalNull = store.scope("null");
  const capture = () => "parent draft";
  parent.track("child", capture);
  child.track("child", () => "child draft");
  nearby.track("child", () => "nearby draft");
  global.track("child", () => "global draft");
  literalNull.track("child", () => "literal null draft");
  store.flush();

  parent.clear();
  // A reply from the retired view must not restore its draft.
  parent.record("child", capture);
  assert.equal(parent.get("child"), undefined);
  assert.equal(child.get("child"), "child draft");
  assert.equal(nearby.get("child"), "nearby draft");

  assert.equal(global.get("child"), "global draft");
  store.retainNamespaces(new Set(["null"]));
  assert.equal(child.get("child"), undefined);
  assert.equal(nearby.get("child"), undefined);
  assert.equal(global.get("child"), undefined);
  assert.equal(literalNull.get("child"), "literal null draft");
});
