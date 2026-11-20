/// <reference lib="es2024.promise" />

import {
  focusedDescription,
  focusedText,
  openAdvancedSettings,
  LIVE_BUTTON,
  watchForReload,
} from "./console-agents-ui-test-support.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import type { Locator, Page, Route } from "playwright";

import type {
  CreateAgentBody,
  UpdateConfigurationBody,
} from "../../packages/contracts/src/api/common.ts";
import type {
  AgentWire,
  ConfigurationWire,
  CredentialSourceWire,
  NamespaceWire,
  SecretWire,
} from "../../packages/contracts/src/api/resources.ts";

import { CodexPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { apiErrorResponse, proxyErrorResponse } from "../helpers/api-error-response.ts";
import { createConsoleAppFixture } from "../helpers/console-app.mjs";
import { responseTo } from "./console-action-helpers.ts";
import {
  accessBindingPostRequests,
  apiRequests,
  CHANNEL_SECRETS_SAVED_DEPLOY,
  createSlackSourceConsoleFixture,
  detailUrl,
  expectNoText,
  fileBrowser,
  holdRequests,
  login,
  nativeValues,
  newPage,
  nonAuthWriteRequests,
  pathRequests,
  recordFocusTrail,
  recordLayoutShifts,
  selectSecret,
  setSlackSelection,
  stopFocusTrail,
  takeLayoutShifts,
  waitForEnabled,
  waitForFocusFrames,
  waitForInputValue,
  waitForShownInputValue,
  secretOptionLabel,
} from "./console-agents-browser-helpers.ts";
import {
  settledFetches,
  trackSettledFetches,
  waitForIdleFetches,
  waitForSettledFetches,
} from "./console-fetch-accounting.ts";
import { createRuntimeAuthFixture } from "./console-agents-runtime-auth-fixture.ts";
import { createRepositoryLaunchFixture } from "./console-agents-test-support.ts";
import { createReadyConsoleNamespace } from "../helpers/console-ready-namespace.ts";
import { within } from "../helpers/wait-for.ts";
import {
  CHANNEL_SECRETS_CONFIGURATION_CHANGED,
  referenceFormRefusal,
  unreadableSlackTokenRefusal,
  RELOAD_DRAFT_BEFORE_SAVING,
  REPOSITORY_ACCESS_CHANGED,
  REPOSITORY_ACCESS_NOT_CONFIGURED,
  RESOURCE_CONFLICT,
  SAVED_CONFIGURATION_CHANGED,
  unsubstitutedReferenceRefusal,
} from "../helpers/refusal-text.mjs";

// Saves and reloads on the Agent page's tabs, and every Reload draft, re-navigated to the same
// URL: the page collapsed to its summary, reread the session, versions, permissions and
// deployments (about 12 reads), jumped to the top, dropped focus and showed no saved message
// (findings 1445 and 1446). They now refresh in place.

type Fixture = Awaited<ReturnType<typeof createConsoleAppFixture>>;
type Draft = {
  fixture: Fixture;
  namespace: Pick<NamespaceWire, "id">;
  agent: Pick<AgentWire, "id" | "configurationId">;
};
type Requests = ReturnType<typeof apiRequests>;
type Viewport = NonNullable<ReturnType<Page["viewportSize"]>>;

const scrollY = (page: Page) => page.evaluate(() => globalThis.scrollY);
// A refresh in place rereads the Agent's permission answer, so a grant applies to the rebuilt
// editors (finding 1538); a page load also rereads the Namespace's.
const pageReloadReads = (requests: Requests) =>
  requests
    .filter((request) => request.method === "GET")
    .map((request) => request.path)
    .filter((path) => /\/api\/auth\/session|\/revisions|\/permissions|\/deployments/.test(path))
    // The permission answers are read again by an in-place refresh too: the draft's Deploy gate
    // follows the Secret operate answer (finding 2546).
    .filter((path) => !/\/agents\/[^/]+\/permissions(\/secrets)?$/.test(path));

// Every test opens its own context in one Chromium per file.
const browser = fileBrowser();

// Opens an Agent draft tab. The default viewport is short, so a reload's jump to the top shows
// as a lost scroll position.
async function openTab(
  t: TestContext,
  fixture: Fixture,
  namespace: Draft["namespace"],
  agent: Draft["agent"],
  tab: string,
  options: {
    viewport?: Viewport | undefined;
    beforeLogin?: ((page: Page) => Promise<unknown> | undefined) | undefined;
  } = {},
) {
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: options.viewport ?? { width: 1280, height: 600 } },
  });
  await options.beforeLogin?.(page);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", tab).href);
  return page;
}

// Scrolls `control` below the first screen and starts watching the page. check() asserts the
// page was updated in place: the same summary node, no loading text, none of a page load's
// reads, and the scroll position kept.
async function watchPlace(page: Page, fixture: Fixture, control: Locator) {
  await control.scrollIntoViewIfNeeded();
  const before = await scrollY(page);
  assert.ok(before > 0, "the control sits below the first screen");
  const kept = await watchForReload(page);
  const requests = apiRequests(page, fixture.origin);
  return {
    requests,
    async check() {
      assert.deepEqual(await kept(), { marker: "kept", reloadedText: [] });
      assert.deepEqual(pageReloadReads(requests), []);
      assert.ok((await scrollY(page)) > before / 2, "the page kept its scroll position");
    },
  };
}

// `prepare` sets up the bootstrapped fixture before the Agent is created.
async function plainAgent(
  t: TestContext,
  name: string,
  values = nativeValues("before"),
  options?: Pick<CreateAgentBody, "harnessAuth" | "executionMode">,
  prepare?: (fixture: Fixture) => void,
): Promise<Draft> {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  prepare?.(fixture);
  const namespace = await fixture.createNamespace(name, { ready: true });
  const agent = await fixture.createAgent(namespace.id, name, values, options);
  return { fixture, namespace, agent };
}

// A credential binding as the API stores it.
const envBinding = (secret: Pick<SecretWire | CredentialSourceWire, "ref">) => ({
  source: secret.ref,
  delivery: { type: "env" },
});

type SlackValues = { channels: { slack: Record<string, unknown> } };

// Codex with Slack in Socket Mode, reading both tokens through Source-backed env bindings.
const slackValues = () =>
  nativeValues("channels", {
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
  });

type SlackAgent = Draft & {
  app: CredentialSourceWire;
  bot: CredentialSourceWire;
  enroll: Awaited<ReturnType<typeof createSlackSourceConsoleFixture>>["enroll"];
};
async function slackAgent(t: TestContext, name: string): Promise<SlackAgent> {
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(t, name);
  const app = (await enroll(`${name} app token`, "xapp")).source;
  const bot = (await enroll(`${name} bot token`)).source;
  const agent = await fixture.createAgent(namespace.id, name, slackValues(), {
    executionMode: "dedicated",
    secretBindings: {
      SLACK_APP_TOKEN: envBinding(app),
      SLACK_BOT_TOKEN: envBinding(bot),
    },
  });
  return { fixture, namespace, agent, app, bot, enroll };
}

async function slackAgentWithNewSources(t: TestContext, name: string) {
  const context = await slackAgent(t, name);
  const secondApp = (await context.enroll("Second app token", "xapp")).source;
  const secondBot = (await context.enroll("Second bot token")).source;
  return { ...context, secondApp, secondBot };
}

type SlackAgentWithNewSources = Awaited<ReturnType<typeof slackAgentWithNewSources>>;

const configurationPath = ({ namespace, agent }: Pick<Draft, "namespace" | "agent">) =>
  `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;

test("saving a Configuration with negative zero confirms the value sent as JSON", async (t) => {
  const c = await plainAgent(t, "JSON Configuration");
  const page = await openTab(t, c.fixture, c.namespace, c.agent, "configuration");
  await page.getByRole("button", { name: "Edit Configuration" }).click();
  await openAdvancedSettings(page);
  const json = JSON.stringify(nativeValues("signed zero")).replace('"signed zero"', "-0");
  await page.getByLabel("Configuration JSON").fill(json);
  const url = c.fixture.origin + configurationPath(c);
  const patched = page.waitForResponse((r) => r.url() === url && r.request().method() === "PATCH");
  await page.getByRole("button", { name: "Save Configuration", exact: true }).click();
  const response = await patched;
  assert.equal(response.status(), 200);
  const sent = response.request().postDataJSON().values;
  assert.equal(sent.plugins.entries.knowledge.config.marker, 0);
  assert.deepEqual((await response.json()).data.values, sent);
  const saved = page.getByText("Configuration saved.", { exact: true });
  await saved.or(page.getByText(/Outcome unknown. Configuration may have been saved/)).waitFor();
  assert.equal(await saved.isVisible(), true);
});

// The collaboration and safety toggles stage each change in the Configuration JSON, through the
// editor's own draft and save checks, so the two never disagree and one Save keeps both. Unset
// settings show what a deployment runs with: OpenClaw leaves collaborative steering on,
// and deployment admission keeps apply_patch in the workspace.
test("collaboration and safety toggles stage their settings in the Configuration JSON and save with it", async (t) => {
  const c = await plainAgent(t, "Gateway Safety");
  const page = await openTab(t, c.fixture, c.namespace, c.agent, "configuration");
  const toggle = (name: string) => page.getByRole("checkbox", { name, exact: true });
  const strict = toggle("Strict mode");
  const steering = toggle("Other participants can steer a running turn");
  const applyPatch = toggle("apply_patch changes files only in the workspace");
  const source = (id: string) => page.locator(`#gateway-safety-${id}-hint .gateway-safety-source`);
  await steering.waitFor();
  assert.deepEqual(
    [await strict.isChecked(), await steering.isChecked(), await applyPatch.isChecked()],
    [false, true, true],
  );
  assert.equal(await source("collaborative-steering").textContent(), "Default: on. ");
  assert.equal(await source("apply-patch-workspace").textContent(), "Default: on. ");

  // Strict mode opens the editor with every locked-down value written, and keeps focus.
  await strict.check();
  const json = page.getByLabel("Configuration JSON");
  await json.waitFor();
  const strictValues = JSON.parse(await json.inputValue());
  assert.deepEqual(strictValues, {
    ...nativeValues("before"),
    messages: { queue: { allowCollaborativeSteering: false } },
    tools: { exec: { applyPatch: { workspaceOnly: true } } },
  });
  assert.equal(await strict.evaluate((node) => node === globalThis.document.activeElement), true);
  assert.equal(await steering.isChecked(), false);
  assert.equal(await source("collaborative-steering").textContent(), "Set in Configuration. ");

  // A JSON edit shows in the toggles; unreadable JSON leaves them unavailable, with the reason.
  await json.fill(
    JSON.stringify({ ...strictValues, messages: { queue: { allowCollaborativeSteering: true } } }),
  );
  await page.locator("#gateway-safety-collaborative-steering:checked").waitFor();
  assert.equal(await strict.isChecked(), false);
  // The Gateway queues another participant's message unless the owner explicitly selects reject.
  const steeringHint = page.locator("#gateway-safety-collaborative-steering-hint");
  const sharedIdentityHelp =
    "OCE native admin and workspace access share one Gateway identity, so this setting does not separate OCE users.";
  assert.match(
    (await steeringHint.textContent()) ?? "",
    /Participants are channel users or local operators with distinct Gateway identities\./,
  );
  assert.ok((await steeringHint.textContent())?.includes(sharedIdentityHelp));
  assert.match(
    (await steeringHint.textContent()) ?? "",
    /Off: their message runs as a separate turn after it\.$/,
  );
  const rejectSteering = {
    ...strictValues,
    messages: {
      queue: { allowCollaborativeSteering: false, collaborativeSteeringFallback: "reject" },
    },
  };
  await json.fill(JSON.stringify(rejectSteering));
  await steeringHint.filter({ hasText: "Off: the Gateway refuses their message" }).waitFor();
  assert.ok((await steeringHint.textContent())?.includes(sharedIdentityHelp));
  await json.fill("{");
  await page
    .getByText("Correct the Configuration JSON to change these settings.", { exact: true })
    .waitFor();
  assert.equal(await steering.isDisabled(), true);
  assert.match(
    (await steering.getAttribute("aria-describedby")) ?? "",
    /\bgateway-safety-reason\b/,
  );

  // Returning steering to its default removes only that setting and preserves the fallback.
  await json.fill(JSON.stringify(rejectSteering, null, 2));
  await page
    .locator('#gateway-safety-strict:checked:enabled:not([aria-disabled="true"])')
    .waitFor();
  await steering.check();
  const edited = JSON.parse(await json.inputValue());
  assert.deepEqual(edited, {
    ...nativeValues("before"),
    messages: { queue: { collaborativeSteeringFallback: "reject" } },
    tools: { exec: { applyPatch: { workspaceOnly: true } } },
  });
  const url = c.fixture.origin + configurationPath(c);
  const patched = page.waitForResponse((r) => r.url() === url && r.request().method() === "PATCH");
  await page.getByRole("button", { name: "Save Configuration", exact: true }).click();
  assert.deepEqual((await patched).request().postDataJSON().values, edited);
  await page.getByText("Configuration saved.", { exact: true }).waitFor();
  // The saved Configuration now sets apply_patch; steering follows the default again.
  assert.equal(await source("apply-patch-workspace").textContent(), "Set in Configuration. ");
  assert.equal(await source("collaborative-steering").textContent(), "Default: on. ");
});

// Configuration save refuses an enabled channel's token reference without a Secret binding
// (finding 2319). The Slack drawer names the missing token under its picker and sends nothing; the
// JSON editor, which cannot bind Secrets, shows the API's refusal, naming the setting and the
// binding, under the Configuration JSON.
test("an unbound Slack token is refused at save, under its picker and under the Configuration JSON", async (t) => {
  // The bundled Kubernetes Compute's implementation, under which OCC applies the rule.
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(t, "Unbound Slack", {
    computeImplementation: "kubernetes-local",
  });
  const app = (await enroll("Unbound Slack app token", "xapp")).source;
  const botSource = (await enroll("Unbound Slack bot token")).source;
  const values = nativeValues("unbound", { harnessId: "codex" });
  const agent = await fixture.createAgent(namespace.id, "Unbound Slack", values, {
    executionMode: "dedicated",
  });
  const c = { fixture, namespace, agent };
  const page = await openTab(t, fixture, namespace, agent, "channels");
  const requests = apiRequests(page, fixture.origin);
  await page.getByRole("button", { name: "Configure Slack", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configure Slack" });
  await dialog.getByLabel("Direct-message policy").selectOption("disabled");
  await setSlackSelection(
    dialog.getByRole("combobox", { name: "Channels", exact: true }),
    "CUNBOUND123",
  );
  await dialog.getByLabel("Who can use the agent in these channels?").selectOption("everyone");
  await dialog.getByLabel("Slack app token", { exact: true }).selectOption(app.id);
  await dialog.getByRole("button", { name: "Save configuration", exact: true }).click();
  const bot = dialog.getByLabel("Slack bot token", { exact: true });
  await dialog.getByText("Slack bot token is required.", { exact: true }).waitFor();
  assert.equal(await bot.getAttribute("aria-invalid"), "true");
  assert.equal(await bot.evaluate((node) => node === globalThis.document.activeElement), true);
  assert.deepEqual(nonAuthWriteRequests(requests), []);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();

  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByRole("button", { name: "Edit Configuration" }).click();
  await openAdvancedSettings(page);
  const slack = {
    ...values,
    channels: {
      slack: {
        enabled: true,
        mode: "socket",
        appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
        botToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" },
      },
    },
  };
  const editor = page.getByLabel("Configuration JSON");
  await editor.fill(JSON.stringify(slack, null, 2));
  const url = fixture.origin + configurationPath(c);
  const save = page.getByRole("button", { name: "Save Configuration", exact: true });
  // The Configuration editor now owns bindings too. It prevents an incomplete save and exposes
  // Source pickers for the referenced keys rather than sending a known-refused request.
  await page.locator("#slack-binding-slack-app-token").waitFor();
  await page.locator("#slack-binding-slack-bot-token").waitFor();
  assert.equal(await save.isDisabled(), true);
  assert.equal(pathRequests(requests, "PATCH", configurationPath(c)).length, 0);
  // A token `${` the runtime does not substitute is refused under the Configuration JSON too
  // (finding 2477).
  await editor.fill(
    JSON.stringify(
      { ...slack, channels: { slack: { ...slack.channels.slack, appToken: "${slack_app}" } } },
      null,
      2,
    ),
  );
  const unsubstituted = page.waitForResponse(
    (r) => r.url() === url && r.request().method() === "PATCH",
  );
  await page.locator("#slack-binding-slack-app-token").selectOption(app.id);
  await page.locator("#slack-binding-slack-bot-token").selectOption(botSource.id);
  await save.click();
  assert.equal((await unsubstituted).status(), 400);
  await page
    .locator("#configuration-json-error")
    .filter({
      hasText: unsubstitutedReferenceRefusal("channels.slack.appToken", "${slack_app}"),
    })
    .waitFor();
  assert.equal(await editor.getAttribute("aria-invalid"), "true");
  assert.equal(await page.getByText(/which the runtime does not substitute/).count(), 1);
  const stored = (await fixture.request("GET", configurationPath(c))).data;
  assert.equal(stored.generation, 1);
  assert.deepEqual(stored.values.channels, {});
});

// A bound Slack token written as `$NAME`, with a fallback or inside other text is refused by the
// Configuration Driver, which accepts only a whole `${NAME}` or a SecretRef. Its message named an
// inline credential, as an alert only (finding 2493): it now names the form, under the editor,
// and the whole `${NAME}` it recommends saves.
test("a bound Slack token reference that is not the whole value is refused under the Configuration JSON", async (t) => {
  // The bundled Kubernetes Compute's rule passes a bound reference; the storage Driver answers.
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
    t,
    "Bound reference forms",
    {
      computeImplementation: "kubernetes-local",
      filesystemConfiguration: true,
    },
  );
  const app = (await enroll("Bound forms app token", "xapp")).source;
  const bot = (await enroll("Bound forms bot token")).source;
  const values = slackValues();
  const agent = await fixture.createAgent(namespace.id, "Bound reference forms", values, {
    executionMode: "dedicated",
    secretBindings: { SLACK_APP_TOKEN: envBinding(app), SLACK_BOT_TOKEN: envBinding(bot) },
  });
  const c = { fixture, namespace, agent };
  const page = await openTab(t, fixture, namespace, agent, "configuration");
  await page.getByRole("button", { name: "Edit Configuration" }).click();
  await openAdvancedSettings(page);
  const editor = page.getByLabel("Configuration JSON");
  const url = fixture.origin + configurationPath(c);
  const saveWith = async (botToken: unknown) => {
    const slack = { ...values.channels.slack, botToken };
    await editor.fill(JSON.stringify({ ...values, channels: { slack } }, null, 2));
    const patched = page.waitForResponse(
      (r) => r.url() === url && r.request().method() === "PATCH",
    );
    await page.getByRole("button", { name: "Save Configuration", exact: true }).click();
    return (await patched).status();
  };
  const form = (name: string) => referenceFormRefusal("channels.slack.botToken", name);
  for (const [botToken, refusal] of [
    ["$SLACK_BOT_TOKEN", form("shorthand")],
    ["${SLACK_BOT_TOKEN:-}", form("fallback")],
    ["xoxb-${SLACK_BOT_TOKEN}", form("otherText")],
    // A trailing space is not text around the reference (finding 2503).
    ["${SLACK_BOT_TOKEN} ", form("otherText")],
    // A token pasted as the value names the setting the same way (finding 2517).
    ["xoxb-pasted-token-value", form("inline")],
    // An object the Slack Channel Driver cannot read is refused by the Slack token rule, whose
    // message asks for a binding, so the editor adds where the console makes one. The console's
    // matcher must cover these as well as the string forms (findings 2514, 2518, 2528).
    [
      { source: "file", provider: "default", id: "/run/slack/bot" },
      unreadableSlackTokenRefusal("channels.slack.botToken", "secretRef"),
    ],
    [
      { value: "xoxb-object-token-value" },
      unreadableSlackTokenRefusal("channels.slack.botToken", "object"),
    ],
  ] as const) {
    const label = JSON.stringify(botToken);
    assert.equal(await saveWith(botToken), 400, label);
    await page.locator("#configuration-json-error").getByText(refusal, { exact: true }).waitFor();
    assert.equal(await editor.getAttribute("aria-invalid"), "true", label);
    assert.equal(await page.getByText(refusal).count(), 1, label);
    assert.equal(await page.locator("#configuration-editor-feedback").textContent(), "");
  }
  // No refusal shows the token value.
  await expectNoText(page, /xoxb-object-token-value|xoxb-pasted-token-value/);
  assert.equal(await saveWith("${SLACK_BOT_TOKEN}"), 200);
  await page.getByText("Configuration saved.", { exact: true }).waitFor();
  const stored = (await fixture.request("GET", configurationPath(c))).data;
  assert.equal(stored.values.channels.slack.botToken, "${SLACK_BOT_TOKEN}");
});

// Each save or Reload draft refreshes the draft in place, names the saved generation, moves
// focus to the control that remains, and leaves a draft that can be deployed.
const inPlaceCases: {
  name: string;
  setup(t: TestContext): Promise<Draft>;
  tab: string;
  viewport?: Viewport;
  beforeLogin?(page: Page, context: Draft): Promise<void>;
  prepare(page: Page, context: Draft): Promise<Locator>;
  saved: string;
  focus: string;
  described?: boolean;
  description?: string;
  deployable?: boolean;
  verify?(page: Page, context: Draft, requests: Requests): Promise<void>;
}[] = [
  {
    name: "saving the draft Configuration updates the Agent page in place",
    async setup(t) {
      const { fixture, namespace } = await createRuntimeAuthFixture(t, "Configuration in place");
      const agent = await fixture.createAgent(
        namespace.id,
        "Saved In Place",
        nativeValues("before"),
        { harnessAuth: { method: "runtime" } },
      );
      await fixture.seedActiveAgentRevision(namespace.id, agent.id);
      return { fixture, namespace, agent };
    },
    tab: "configuration",
    viewport: { width: 1280, height: 720 },
    async prepare(page) {
      await page.getByRole("heading", { name: "Prepare this version" }).waitFor();
      await page.locator(".agent-draft-actions .primary").and(page.locator(LIVE_BUTTON)).waitFor();
      await page.getByRole("button", { name: "Edit Configuration" }).click();
      await openAdvancedSettings(page);
      const editor = page.getByLabel("Configuration JSON");
      await editor.fill(JSON.stringify(nativeValues("after"), null, 2));
      return page.getByRole("button", { name: "Save Configuration" });
    },
    saved: "Configuration saved.",
    focus: "Edit Configuration",
    described: true,
    async verify(page, c, requests) {
      // Two reads of the saved Configuration and none of an Agent page reload's reads.
      const reads = requests
        .filter((request) => request.method === "GET")
        .map((request) => request.path);
      const configurationReads = reads.filter((path) => path === configurationPath(c));
      assert.equal(configurationReads.length, 2, reads.join(" "));
      assert.equal(new URL(page.url()).searchParams.get("tab"), "configuration");
      // The refreshed draft is current: deploying it passes the preflight against the saved
      // state.
      const deploying = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          response.url().endsWith(`/namespaces/${c.namespace.id}/agents/${c.agent.id}/deploy`),
      );
      await page.getByRole("button", { name: "Deploy new version" }).click();
      assert.equal((await deploying).status(), 202);
    },
  },
  {
    name: "channel saves and Reload draft update the Agent page in place",
    setup: (t) => slackAgent(t, "Channels In Place"),
    tab: "channels",
    async prepare(page) {
      await page.getByRole("heading", { name: "Channels In Place" }).waitFor();
      await page.getByRole("button", { name: "Deploy new version", disabled: false }).waitFor();
      return page.getByRole("button", { name: "Disable Slack" });
    },
    saved: "Channels saved.",
    // Disable is gone; focus stays on the provider's remaining action.
    focus: "Edit Slack",
    described: true,
    async verify(page, c) {
      assert.equal(await page.getByRole("button", { name: "Disable Slack" }).count(), 0);
      const saved = await c.fixture.request("GET", configurationPath(c));
      assert.equal(saved.data.values.channels.slack.enabled, false);
    },
  },
  {
    name: "Reload draft after a lost channel save updates the Agent page in place",
    setup: (t) => slackAgent(t, "Channel Reload In Place"),
    tab: "channels",
    // The API commits, but the browser cannot know that the response was lost.
    async beforeLogin(page, c) {
      await page.route(`**${configurationPath(c)}`, async (route, request) => {
        if (request.method() !== "PATCH") {
          await route.continue();
          return;
        }
        assert.equal((await route.fetch()).status(), 200);
        await route.abort("failed");
      });
    },
    async prepare(page) {
      await page.getByRole("heading", { name: "Channel Reload In Place" }).waitFor();
      await page.getByRole("button", { name: "Deploy new version", disabled: false }).waitFor();
      await page.getByRole("button", { name: "Disable Slack" }).click();
      const reload = page.getByRole("button", { name: "Reload draft" });
      await reload.waitFor();
      return reload;
    },
    saved: "Draft reloaded.",
    focus: "Draft reloaded.",
    async verify(page) {
      assert.equal(await page.getByRole("button", { name: "Reload draft" }).count(), 0);
      assert.equal(await page.getByRole("button", { name: "Disable Slack" }).count(), 0);
    },
  },
  {
    name: "Reload draft in the Configuration editor updates the Agent page in place",
    setup: (t) => plainAgent(t, "Configuration Reload In Place"),
    tab: "configuration",
    async prepare(page, c) {
      await page.getByRole("heading", { name: "Configuration Reload In Place" }).waitFor();
      await page.getByRole("button", { name: "Edit Configuration" }).click();
      await openAdvancedSettings(page);
      const editor = page.getByLabel("Configuration JSON");
      await editor.fill(JSON.stringify(nativeValues("mine"), null, 2));
      const changed = await c.fixture.request("PATCH", configurationPath(c), {
        body: { values: nativeValues("theirs") },
      });
      assert.equal(changed.status, 200);
      await page.getByRole("button", { name: "Save Configuration" }).click();
      const reload = page.getByRole("button", { name: "Reload draft" });
      await reload.waitFor();
      return reload;
    },
    saved: "Draft reloaded.",
    // The reader's edits are carried over the reread document (finding 1512), so Save
    // Configuration is the next step and deployment waits for it.
    focus: "Save Configuration",
    described: true,
    description:
      'Draft reloaded. Your edits are applied over the reloaded Configuration. Another browser also changed /plugins/entries/knowledge/config/marker (saved: "theirs"); yours are shown. Review them, then save.',
    deployable: false,
  },
];

for (const c of inPlaceCases) {
  test(c.name, async (t) => {
    const context = await c.setup(t);
    const { fixture, namespace, agent } = context;
    const page = await openTab(t, fixture, namespace, agent, c.tab, {
      viewport: c.viewport,
      beforeLogin: (routed) => c.beforeLogin?.(routed, context),
    });
    const control = await c.prepare(page, context);
    const place = await watchPlace(page, fixture, control);
    await control.click();
    await page.getByRole("status").filter({ hasText: c.saved }).waitFor();
    await page.getByText(/Configuration .* · generation 2$/).waitFor();
    await place.check();
    assert.equal(await focusedText(page), c.focus);
    if (c.described) {
      assert.equal(await focusedDescription(page), c.description ?? c.saved);
    }
    // The saved status, generation, focus and placement do not synchronize the deployment gate.
    await page
      .getByRole("button", { name: "Deploy new version", disabled: !(c.deployable ?? true) })
      .waitFor();
    await c.verify?.(page, context, place.requests);
  });
}

// The authentication source save re-navigated the same way. It now refreshes in place from
// the saved Agent, and a second save checks against that saved state instead of the page's
// first read. Reload authentication source keeps focus too (finding 1446).
test("saving and reloading the authentication source update the Agent page in place", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Authentication in place");
  const first = await fixture.createSecret(namespace.id, "First harness Secret", "hidden-first");
  const second = await fixture.createSecret(namespace.id, "Second harness Secret", "hidden-second");
  const agent = await fixture.createAgent(
    namespace.id,
    "Authentication In Place",
    nativeValues("auth", { harnessId: "codex" }),
    { harnessAuth: { method: "api_key", source: first.ref }, executionMode: "dedicated" },
  );
  const page = await openTab(t, fixture, namespace, agent, "credentials", {
    viewport: { width: 390, height: 844 },
  });
  await page.getByRole("heading", { name: "Authentication In Place" }).waitFor();
  const secretField = page.getByLabel("API key Secret");
  await waitForInputValue(secretField, secretOptionLabel(first));
  // The card starts at its padding, and Save and Reload keep the shared action gap instead of
  // touching (finding 2386).
  assert.deepEqual(
    await page.locator("form.agent-card").evaluate((card) => {
      const save = [...card.querySelectorAll("button")].find(
        (button) => button.textContent === "Save authentication source",
      )!;
      const reload = [...card.querySelectorAll("button")].find(
        (button) => button.textContent === "Reload authentication source",
      )!;
      const top =
        card.getBoundingClientRect().top +
        card.clientTop +
        parseFloat(getComputedStyle(card).paddingTop);
      return {
        firstBlockOffset: Math.round(card.firstElementChild!.getBoundingClientRect().top - top),
        separated:
          reload.getBoundingClientRect().top - save.getBoundingClientRect().bottom >= 8 ||
          reload.getBoundingClientRect().left - save.getBoundingClientRect().right >= 8,
      };
    }),
    { firstBlockOffset: 0, separated: true },
  );
  const kept = await watchForReload(page);
  const saveAuthentication = page.getByRole("button", { name: "Save authentication source" });
  const savedAgent = async () =>
    (await fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`)).data
      .harnessAuth;

  for (const secret of [second, first]) {
    await selectSecret(page, "API key Secret", secret);
    await saveAuthentication.scrollIntoViewIfNeeded();
    assert.ok((await scrollY(page)) > 0, "the Save button sits below the first screen");
    await saveAuthentication.click();
    await page.getByRole("status").filter({ hasText: "Authentication source saved." }).waitFor();
    await waitForInputValue(secretField, secretOptionLabel(secret));
    assert.deepEqual(await kept(), { marker: "kept", reloadedText: [] });
    assert.equal(await focusedText(page), "Save authentication source");
    assert.equal(await focusedDescription(page), "Authentication source saved.");
    // The staged Secret hint can disappear after save. Keep the action in view as the card shrinks.
    assert.ok(
      await saveAuthentication.evaluate((button) => {
        const { top, height } = button.getBoundingClientRect();
        const center = top + height / 2;
        return center >= 0 && center < globalThis.innerHeight;
      }),
      "the Save button stays in the viewport after the authentication source is saved",
    );
    assert.deepEqual(await savedAgent(), { method: "api_key", source: secret.ref });
  }

  const reload = page.getByRole("button", { name: "Reload authentication source" });
  await selectSecret(page, "API key Secret", second);
  await reload.click();
  await waitForInputValue(secretField, secretOptionLabel(first));
  assert.deepEqual(await kept(), { marker: "kept", reloadedText: [] });
  assert.equal(await focusedText(page), "Reload authentication source");

  // Leaving the tab while Reload reads must not keep a Credentials form with its controls off.
  const agentPath = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`;
  const read = await holdRequests(t, page, agentPath);
  await reload.click();
  await read.requested;
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByRole("button", { name: "Edit Configuration" }).waitFor();
  read.release();
  await page.unroute(agentPath);
  await page.getByRole("tab", { name: "Credentials", exact: true }).click();
  await waitForInputValue(secretField, secretOptionLabel(first));
  await saveAuthentication.waitFor();
  await waitForEnabled(saveAuthentication);
  await waitForEnabled(reload);
});

// The Credentials tab's heading touched its first label, and the Repositories tab without
// repository access nested the picker's card inside the tab's card (finding 2402).
test("the Credentials and Repositories tabs are one card each with a heading gap", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "One card");
  const first = await fixture.createSecret(namespace.id, "First harness Secret", "hidden-first");
  const agent = await fixture.createAgent(
    namespace.id,
    "One Card",
    nativeValues("card", { harnessId: "codex" }),
    { harnessAuth: { method: "api_key", source: first.ref }, executionMode: "dedicated" },
  );
  const page = await openTab(t, fixture, namespace, agent, "credentials");
  const secretField = page.getByLabel("API key Secret");
  await waitForShownInputValue(secretField, secretOptionLabel(first));
  const gap = await page
    .locator("fieldset.harness-auth-fields")
    .evaluate(
      (fieldset) =>
        fieldset.querySelector("label")!.getBoundingClientRect().top -
        fieldset.querySelector("legend")!.getBoundingClientRect().bottom,
    );
  assert.ok(gap >= 8, `the heading sits ${gap}px above the first label`);

  // This Installation has no repository settings: the tab shows one card, without the picker's
  // own border and background inside it, and no empty band below its last block.
  await page.getByRole("tab", { name: "Repositories", exact: true }).click();
  const card = page.locator(".agent-card:has(> .repository-selection)");
  await card.getByText(REPOSITORY_ACCESS_NOT_CONFIGURED, { exact: false }).waitFor();
  assert.deepEqual(
    await card.evaluate((node) => {
      const picker = node.querySelector<HTMLElement>(":scope > .repository-selection")!;
      const style = getComputedStyle(picker);
      const last = picker.querySelector('[role="status"]')!.getBoundingClientRect();
      const box = node.getBoundingClientRect();
      return {
        border: style.borderTopWidth,
        background: style.backgroundColor,
        band: Math.round(
          box.bottom -
            node.clientTop -
            parseFloat(getComputedStyle(node).paddingBottom) -
            last.bottom,
        ),
      };
    }),
    { border: "0px", background: "rgba(0, 0, 0, 0)", band: 0 },
  );
});

// Refresh sharing, the Configuration editor's Cancel and the Create Agent shortcuts replaced or
// disabled the control the reader used, dropping keyboard focus to the document (finding 1446).
test("Refresh sharing, the Configuration editor and the Create Agent shortcuts keep keyboard focus", async (t) => {
  const preset = JSON.parse(
    await readFile(new URL("../../deploy/presets/default-codex.json", import.meta.url), "utf8"),
  );
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Kept focus", {
    defaultPresets: [preset],
  });
  const agent = await fixture.createAgent(namespace.id, "Kept Focus", nativeValues("focus"));
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "access").href);
  await page.getByRole("heading", { name: "Kept Focus" }).waitFor();

  const sharing = page.getByRole("region", { name: "Share Agent", exact: true });
  await sharing.getByText("Current policy loaded.", { exact: false }).waitFor();
  await sharing.getByRole("button", { name: "Refresh sharing" }).focus();
  await page.keyboard.press("Enter");
  await sharing.getByRole("button", { name: "Refresh sharing", disabled: false }).waitFor();
  await page.waitForFunction(() => globalThis.document.activeElement?.tagName !== "BODY");
  assert.equal(await focusedText(page), "Refresh sharing");

  // Edit Configuration opens the editor in place of the pressed button; the editor takes
  // focus instead of the document, without scrolling the page to fit it (finding 1620).
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  const edit = page.getByRole("button", { name: "Edit Configuration" });
  await edit.evaluate((node) => node.scrollIntoView({ block: "end" }));
  const editScroll = await page.evaluate(() => globalThis.scrollY);
  await edit.focus();
  await page.keyboard.press("Enter");
  await page.getByLabel("Configuration JSON").waitFor();
  assert.equal(
    await page.evaluate(() => globalThis.document.activeElement?.id),
    "configuration-json",
  );
  assert.equal(await page.evaluate(() => globalThis.scrollY), editScroll);
  await page.getByRole("button", { name: "Cancel", exact: true }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Edit Configuration" }).waitFor();
  assert.equal(await focusedText(page), "Edit Configuration");

  // Use Preset replaces the form, and with it the button that had focus: focus goes to the page
  // heading, not the document.
  await page.goto(`${fixture.origin}/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption({ label: "default-codex" });
  await page.getByRole("button", { name: "Use Preset", exact: true }).focus();
  await page.keyboard.press("Enter");
  await page.getByText("From Preset · default-codex", { exact: true }).waitFor();
  await page.waitForFunction(() => globalThis.document.activeElement?.tagName !== "BODY");
  assert.equal(await page.evaluate(() => globalThis.document.activeElement?.tagName), "H1");
});

test("saving and reloading plugin selections update the Agent page in place", async (t) => {
  const { fixture, namespace, agent } = await plainAgent(
    t,
    "Plugins In Place",
    nativeValues("plugins", { harnessId: "codex" }),
    { executionMode: "dedicated", harnessAuth: null },
    (created) => {
      const pluginDriver = new CodexPluginDriver();
      created.controller.registerDriver(pluginDriver);
      created.controller.selectDriver("plugin", pluginDriver.id);
    },
  );
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const page = await openTab(t, fixture, namespace, agent, "plugins");
  await page.getByRole("heading", { name: "Plugins In Place" }).waitFor();
  await page.locator("summary").filter({ hasText: "Plugin selections JSON" }).click();
  const json = page.getByLabel("Plugin selections JSON", { exact: true });
  const edited = { "codex-plugin:linear@openai-curated-remote": { enabled: false } };
  await json.fill(JSON.stringify(edited));
  const save = page.getByRole("button", { name: "Save plugin selections", exact: true });
  const place = await watchPlace(page, fixture, save);

  // Until the rebuilt tab mounts, the saved editor stays locked: an edit made there would be
  // dropped by the rebuild (review of #2551).
  const reread = await holdRequests(t, page, `**${configurationPath({ namespace, agent })}`, {
    once: true,
    method: "GET",
  });
  await save.click();
  await reread.requested;
  await page.getByRole("status").filter({ hasText: "Plugin selections saved." }).waitFor();
  // The plugin fields go inert while saving; the JSON stays readable but read-only.
  assert.equal(
    await json.evaluate(
      (node: HTMLTextAreaElement) =>
        node.disabled || node.readOnly || node.closest("[inert]") !== null,
    ),
    true,
  );
  assert.equal(await save.isDisabled(), true);
  reread.release();
  await page.locator("summary").filter({ hasText: "Plugin selections JSON" }).waitFor();
  await page.waitForFunction(
    () => globalThis.document.activeElement?.getAttribute("role") === "status",
  );
  await place.check();
  // Save is disabled with nothing left to save, so the saved status takes focus.
  assert.equal(await focusedText(page), "Plugin selections saved.");
  assert.deepEqual(JSON.parse(await json.inputValue()), edited);
  assert.deepEqual((await fixture.request("GET", agentPath)).data.plugins, edited);
  assert.equal(new URL(page.url()).searchParams.get("tab"), "plugins");

  // A change saved elsewhere asks for a reload, which also rebuilds in place.
  const elsewhere = { "codex-plugin:linear@openai-curated-remote": { enabled: true } };
  await fixture.updateAgent(namespace.id, agent.id, {
    configurationId: agent.configurationId,
    plugins: elsewhere,
  });
  // The rebuilt tab starts with its JSON collapsed, as a fresh page does.
  await page.locator("summary").filter({ hasText: "Plugin selections JSON" }).click();
  await json.fill("{}");
  await save.click();
  const reload = page.getByRole("button", { name: "Reload plugin selections" });
  await reload.waitFor();
  // Save disabled itself, so Reload takes focus, described by why (finding 1998).
  assert.deepEqual(
    await reload.evaluate((node) => ({
      focused: node === globalThis.document.activeElement,
      description: (node.getAttribute("aria-describedby") ?? "")
        .split(/\s+/)
        .map((id) => globalThis.document.getElementById(id)?.textContent),
    })),
    {
      focused: true,
      description: ["Plugin selections changed. Reload this Agent before saving again."],
    },
  );
  await reload.click();
  await page.getByRole("status").filter({ hasText: "Plugin selections reloaded." }).waitFor();
  await place.check();
  assert.deepEqual(JSON.parse(await json.inputValue()), elsewhere);
  assert.equal(await save.isDisabled(), true);
  // The rebuilt editor is clean, so the tabs are free to leave again.
  assert.equal(await page.getByRole("tab", { name: "Channels", exact: true }).isEnabled(), true);
});

const repositoryAccess = (defaultProfile: string) => ({
  defaultProfile,
  repositories: [{ repositoryRef: "application" }],
});

// An Agent with Contributor access to one repository its Namespace may use.
async function repositoryAgent(t: TestContext, name: string) {
  const { fixture, namespace } = await createRepositoryLaunchFixture(t, (namespaceId: string) => [
    {
      repositoryRef: "application",
      repositoryId: "1600",
      repository: "example/application",
      namespaces: [{ namespaceId, profiles: ["git-read", "git-write", "git-full"] }],
    },
  ]);
  const agent = await fixture.createAgent(namespace.id, name, nativeValues("repositories"));
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const saved = await fixture.request("PATCH", agentPath, {
    body: {
      configurationId: agent.configurationId,
      repositoryAccess: repositoryAccess("git-full"),
    },
  });
  assert.equal(saved.status, 200);
  return { fixture, namespace, agent, agentPath };
}

test("repository saves, Cancel and Reload draft update the Agent page in place", async (t) => {
  const { fixture, namespace, agent, agentPath } = await repositoryAgent(
    t,
    "Repositories In Place",
  );
  const page = await openTab(t, fixture, namespace, agent, "repositories");
  await page.getByText("Contributor · Agent default", { exact: true }).waitFor();
  assert.equal(await page.locator(".repository-access-details").count(), 0);
  const save = page.getByRole("button", { name: "Save repository access" });
  const cancel = page.getByRole("button", { name: "Cancel", exact: true });
  const place = await watchPlace(page, fixture, save);
  // Save, Cancel and Reload draft each read the permission answer again while they read the
  // Configuration, and that reread can land last. Each rebuild waits for it: rebuilt before it,
  // the tab had no editor yet, so the saved status was lost, the tab strip took focus and the
  // page lost its place (finding 2892). Hold the reread until the Configuration is back.
  const rereadPermissionsLast = async (action: () => Promise<void>) => {
    const permissions = await holdRequests(t, page, `${fixture.origin}${agentPath}/permissions`, {
      once: true,
      method: "GET",
    });
    const configurationRead = page.waitForResponse(
      (response) =>
        response.request().method() === "GET" &&
        response.url() ===
          `${fixture.origin}/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
    );
    await action();
    await Promise.all([permissions.requested, configurationRead]);
    permissions.release();
  };

  await page.locator("#repository-default-git-read").check();
  await rereadPermissionsLast(() => save.click());
  await page.getByRole("status").filter({ hasText: "Repository access saved." }).waitFor();
  await place.check();
  assert.equal(await focusedText(page), "Repository access saved.");
  assert.equal(await save.isDisabled(), true);
  assert.deepEqual(
    (await fixture.request("GET", agentPath)).data.repositoryAccess,
    repositoryAccess("git-read"),
  );

  // Cancel drops the edit and rebuilds from the saved state in place.
  await page.locator("#repository-default-git-full").check();
  assert.equal(await save.isEnabled(), true);
  await rereadPermissionsLast(() => cancel.click());
  await page.waitForFunction(
    () =>
      globalThis.document.querySelector<HTMLInputElement>("#repository-default-git-read")
        ?.checked === true,
  );
  await place.check();
  assert.equal(await focusedText(page), "Cancel");
  assert.equal(await save.isDisabled(), true);

  // A change saved elsewhere asks for Reload draft, which rebuilds in place too.
  const concurrent = await fixture.request("PATCH", agentPath, {
    body: {
      configurationId: agent.configurationId,
      repositoryAccess: repositoryAccess("git-write"),
    },
  });
  assert.equal(concurrent.status, 200);
  await page.locator("#repository-default-git-full").check();
  await save.click();
  await page.getByText(REPOSITORY_ACCESS_CHANGED).waitFor();
  const reload = page.getByRole("button", { name: "Reload draft", exact: true });
  await rereadPermissionsLast(() => reload.click());
  await page.getByRole("status").filter({ hasText: "Draft reloaded." }).waitFor();
  await place.check();
  await page
    .getByText("Contributor · no issue management · Agent default", { exact: true })
    .waitFor();
  assert.equal(await save.isDisabled(), true);
  await waitForEnabled(cancel);
  await waitForEnabled(page.getByRole("tab", { name: "Channels", exact: true }));
  assert.equal(pathRequests(place.requests, "PATCH", agentPath).length, 1);
});

// Cancel rereads the Agent before the tab is rebuilt. A repository-choices read that finished
// in that window re-enabled the editor being replaced, so the cancelled edit could be changed
// and saved again (review of #2551).
test("repository Cancel keeps the replaced editor locked while choices finish loading", async (t) => {
  const { fixture, namespace, agent, agentPath } = await repositoryAgent(
    t,
    "Repositories Cancel Lock",
  );
  const { page } = await newPage(t, fixture, { browser });
  const requests = apiRequests(page, fixture.origin);
  const options = await holdRequests(t, page, `${fixture.origin}${agentPath}/repository-options`, {
    once: true,
    method: "GET",
  });
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "repositories").href,
  );
  await options.requested;
  const remove = page.getByRole("button", { name: /^Remove/ });
  await remove.click();
  const save = page.getByRole("button", { name: "Save repository access" });
  const cancel = page.getByRole("button", { name: "Cancel", exact: true });
  const reread = await holdRequests(t, page, `${fixture.origin}${agentPath}`, {
    once: true,
    method: "GET",
  });
  await cancel.click();
  await reread.requested;
  options.release();
  await page.waitForResponse((response) => response.url().endsWith("/repository-options"));
  const profile = page.locator("#repository-default-git-read");
  // Loading the choices sets aria-busy="false", re-renders and updates the editor in one
  // synchronous step, so the editor's final state is set once this is seen. It must stay
  // locked, so no field can make the cancelled edit savable again.
  await page.locator('.repository-options[aria-busy="false"]').waitFor({ state: "attached" });
  assert.equal(await cancel.isDisabled(), true, "the cancelled editor is still shown");
  assert.equal(await profile.isDisabled(), true);
  assert.equal(await save.isDisabled(), true);
  assert.equal(pathRequests(requests, "PATCH", agentPath).length, 0);

  reread.release();
  await remove.waitFor();
  assert.equal(await save.isDisabled(), true);
  assert.equal(pathRequests(requests, "PATCH", agentPath).length, 0);
  assert.deepEqual((await fixture.request("GET", agentPath)).data.repositoryAccess.repositories, [
    { repositoryRef: "application" },
  ]);
});

// Another browser re-saves the Configuration unchanged, so its generation moves under the page.
async function changeElsewhere(c: Draft) {
  const current = await c.fixture.request("GET", configurationPath(c));
  const changed = await c.fixture.request("PATCH", configurationPath(c), {
    body: { values: current.data.values },
  });
  assert.equal(changed.status, 200);
}

// Another browser binds `secret` to the Slack token `token`, and may change the values too.
async function rebindElsewhere(
  c: Draft,
  token: "SLACK_APP_TOKEN" | "SLACK_BOT_TOKEN",
  secret: Pick<SecretWire | CredentialSourceWire, "ref">,
  values: (current: SlackValues) => SlackValues = (current) => current,
) {
  const current = (await c.fixture.request("GET", configurationPath(c))).data;
  const changed = await c.fixture.request("PATCH", configurationPath(c), {
    body: {
      values: values(current.values),
      secretBindings: { ...current.secretBindings, [token]: envBinding(secret) },
    },
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
}

// Select replacement Sources in the channel credentials form.
async function selectNewSlackSources(page: Page, c: SlackAgentWithNewSources) {
  await page.getByLabel("Slack app token", { exact: true }).selectOption(c.secondApp.id);
  await page.getByLabel("Slack bot token", { exact: true }).selectOption(c.secondBot.id);
}

// A save that disables its own button, or a conflict that leaves Reload draft as the next step,
// dropped focus to body (finding 1481). Focus now lands on the saved status, or on Reload draft
// described by the conflict.
const outcomeFocusCases = [
  {
    name: "saving channel credentials leaves focus on the saved status",
    tab: "credentials",
    async act(page: Page, c: SlackAgentWithNewSources) {
      await selectNewSlackSources(page, c);
      await page.getByRole("button", { name: "Save channel credentials" }).click();
    },
    message: CHANNEL_SECRETS_SAVED_DEPLOY,
    focus: CHANNEL_SECRETS_SAVED_DEPLOY,
  },
  {
    name: "a channel credentials conflict focuses Reload draft",
    tab: "credentials",
    async act(page: Page, c: SlackAgentWithNewSources) {
      await selectNewSlackSources(page, c);
      await changeElsewhere(c);
      await page.getByRole("button", { name: "Save channel credentials" }).click();
    },
    message: CHANNEL_SECRETS_CONFIGURATION_CHANGED,
    focus: "Reload draft",
    described: true,
  },
  {
    name: "a Configuration conflict focuses Reload draft",
    tab: "configuration",
    async act(page: Page, c: SlackAgentWithNewSources) {
      await page.getByRole("button", { name: "Edit Configuration" }).click();
      await openAdvancedSettings(page);
      const values = nativeValues("mine", { harnessId: "codex" });
      await page.getByLabel("Configuration JSON").fill(JSON.stringify(values, null, 2));
      await changeElsewhere(c);
      await page.getByRole("button", { name: "Save Configuration" }).click();
    },
    message: RELOAD_DRAFT_BEFORE_SAVING,
    focus: "Reload draft",
    described: true,
  },
];

for (const c of outcomeFocusCases) {
  test(c.name, async (t) => {
    const context = await slackAgentWithNewSources(t, "Save Outcome Focus");
    const { fixture, namespace, agent } = context;
    const page = await openTab(t, fixture, namespace, agent, c.tab);
    await page.getByRole("heading", { name: "Save Outcome Focus" }).waitFor();
    await c.act(page, context);
    await page.getByText(c.message).waitFor();
    assert.equal(await focusedText(page), c.focus);
    if (c.described) {
      assert.equal(await focusedDescription(page), c.message);
    }
  });
}

// A Slack edit kept while the reader leaves the Agent page reopens when they return. When the
// saved Configuration changed meanwhile, the reopened editor says so and Save stays disabled,
// even after another edit: saving would replace the newer settings.
test("a kept Slack edit reopened over a changed Configuration cannot be saved", async (t) => {
  const context = await slackAgent(t, "Channels Stale");
  const { fixture, namespace } = context;
  const { page } = await newPage(t, fixture, { browser });
  await login(
    page,
    fixture,
    new URL(`/console/agents?namespace=${namespace.id}`, fixture.origin).href,
  );
  await page.getByRole("link", { name: "Channels Stale", exact: true }).click();
  await page.getByRole("heading", { name: "Channels Stale" }).waitFor();
  await page.getByRole("tab", { name: "Channels", exact: true }).click();
  await page.getByRole("button", { name: "Edit Slack", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit Slack" });
  const mention = dialog.getByLabel("Require a mention", { exact: true });
  const save = dialog.getByRole("button", { name: "Save configuration", exact: true });
  await waitForInputValue(dialog.getByLabel("Slack bot token", { exact: true }), context.bot.id);
  await mention.uncheck();
  await waitForEnabled(save);
  await page.goBack();
  await page.goBack();
  await changeElsewhere(context);
  await page.goForward();
  await page.goForward();
  await dialog
    .getByText(
      "The saved Configuration changed while you were editing. Cancel this editor to use current settings.",
      { exact: true },
    )
    .waitFor();
  assert.equal(await save.isDisabled(), true);
  // The reopened editor's first field shows its suggestions; the keyboard reaches the box.
  await mention.focus();
  await page.keyboard.press("Space");
  assert.equal(await mention.isChecked(), true);
  assert.equal(await save.isDisabled(), true);
  assert.equal((await fixture.request("GET", configurationPath(context))).data.generation, 2);
});

// A Slack save whose answer was lost leaves its edit kept but unresolved: the editor reopened on
// return says the outcome is unknown and keeps Save disabled, even after another edit, so the
// same settings are not written blind a second time.
test("a kept Slack edit from a save with an unknown outcome cannot be saved again", async (t) => {
  const context = await slackAgent(t, "Channels Unknown");
  const { fixture, namespace, agent } = context;
  const page = await openTab(t, fixture, namespace, agent, "channels");
  await page.route(`**${configurationPath(context)}`, async (route, request) => {
    if (request.method() !== "PATCH") {
      await route.fallback();
      return;
    }
    // The connection drops, so the page cannot tell whether the write landed. It did not, so
    // the saved Configuration is unchanged and only the unknown outcome blocks the save.
    await route.abort("connectionreset");
  });
  await page.getByRole("heading", { name: "Channels Unknown" }).waitFor();
  await page.getByRole("button", { name: "Edit Slack", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit Slack" });
  const mention = dialog.getByLabel("Require a mention", { exact: true });
  const save = dialog.getByRole("button", { name: "Save configuration", exact: true });
  await waitForInputValue(dialog.getByLabel("Slack bot token", { exact: true }), context.bot.id);
  await mention.uncheck();
  await save.click();
  await dialog.waitFor({ state: "detached" });
  // The sidebar leaves with the unresolved edit kept, and Back returns to it.
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: "Namespaces", exact: true })
    .click();
  await page.getByRole("heading", { name: "Namespaces", exact: true }).waitFor();
  await page.goBack();
  await dialog
    .getByText(
      "Outcome unknown. Cancel this editor and reload the page to inspect saved settings before saving again.",
      { exact: true },
    )
    .waitFor();
  assert.equal(await save.isDisabled(), true);
  await mention.focus();
  await page.keyboard.press("Space");
  assert.equal(await mention.isChecked(), true);
  assert.equal(await save.isDisabled(), true);
  assert.equal((await fixture.request("GET", configurationPath(context))).data.generation, 1);
});

// A Channels save that conflicted with another browser's save failed the same way on every
// retry: Cancel, reopening the editor and tab switches kept the page's old generation, and only
// a browser reload recovered (finding 1480). The section now offers Reload draft.
test("a Channels conflict offers Reload draft, which recovers in place", async (t) => {
  const context = await slackAgent(t, "Channels Conflict");
  const { fixture, namespace, agent } = context;
  const page = await openTab(t, fixture, namespace, agent, "channels");
  await page.getByRole("heading", { name: "Channels Conflict" }).waitFor();
  const edit = page.getByRole("button", { name: "Edit Slack", exact: true });
  const dialog = page.getByRole("dialog", { name: "Edit Slack" });
  await changeElsewhere(context);
  await edit.click();
  // Save waits for a change (finding 2482), which Reload draft then carries.
  await dialog.getByLabel("Require a mention", { exact: true }).click();
  await dialog.getByRole("button", { name: "Save configuration" }).click();
  const message = `${RELOAD_DRAFT_BEFORE_SAVING} Reload draft reopens your Slack edits over the saved settings.`;
  await page.getByRole("alert").filter({ hasText: message }).waitFor();
  await dialog.waitFor({ state: "detached" });
  assert.equal(await focusedText(page), "Reload draft");
  assert.equal(await focusedDescription(page), message);
  // The editor cannot reopen against the old generation, and nothing deploys from it.
  assert.equal(await edit.isDisabled(), true);
  assert.equal(await page.getByRole("button", { name: "Deploy new version" }).isDisabled(), true);

  await page.getByRole("button", { name: "Reload draft" }).click();
  await page.getByRole("status").filter({ hasText: "Draft reloaded." }).waitFor();
  // The editor reopens over the reread settings with the carried edit.
  await dialog.getByRole("button", { name: "Save configuration" }).click();
  await page.getByRole("status").filter({ hasText: "Channels saved." }).waitFor();
  assert.equal((await fixture.request("GET", configurationPath(context))).data.generation, 3);
});

// A Channels conflict closed the editor and dropped its edits with no warning: DM policy,
// allowlists and a Secret chosen there (finding 1504). The conflict now names the chosen
// Secret, and Reload draft reopens only the reader's edits over the reread settings, so the
// other browser's changes are kept too.
test("a Channels conflict keeps the editor's edits for Reload draft", async (t) => {
  const context = await slackAgent(t, "Channels Carry");
  const { fixture, namespace, agent } = context;
  const carriedBot = (await context.enroll("Carried bot token")).source;
  const otherApp = (await context.enroll("Other app token", "xapp")).source;
  const page = await openTab(t, fixture, namespace, agent, "channels");
  await page.getByRole("heading", { name: "Channels Carry" }).waitFor();
  const edit = page.getByRole("button", { name: "Edit Slack", exact: true });
  const dialog = page.getByRole("dialog", { name: "Edit Slack" });
  await edit.click();
  await dialog.getByLabel("Direct-message policy").selectOption("allowlist");
  await setSlackSelection(
    dialog.getByRole("combobox", { name: "Allowed people in direct messages", exact: true }),
    "UCARRY123",
  );
  await dialog.getByLabel("Slack bot token", { exact: true }).selectOption(carriedBot.id);
  // Another browser turns off mentions and swaps the app token Secret.
  await rebindElsewhere(context, "SLACK_APP_TOKEN", otherApp, (values) => ({
    ...values,
    channels: { slack: { ...values.channels.slack, requireMention: false } },
  }));
  await dialog.getByRole("button", { name: "Save configuration" }).click();
  const message = `${RELOAD_DRAFT_BEFORE_SAVING} Reload draft reopens your Slack edits over the saved settings, including Credential Source bindings.`;
  await page.getByRole("alert").filter({ hasText: message }).waitFor();
  await dialog.waitFor({ state: "detached" });
  assert.equal(await focusedText(page), "Reload draft");
  assert.equal(await focusedDescription(page), message);

  await page.getByRole("button", { name: "Reload draft" }).click();
  await dialog.waitFor();
  const note =
    "Your edits are applied over the reloaded settings: Direct-message policy, Allowed people in direct messages (added UCARRY123), Slack bot token. Review them, then save.";
  await dialog.getByRole("status").filter({ hasText: note }).waitFor();
  assert.equal(await dialog.getByLabel("Direct-message policy").inputValue(), "allowlist");
  assert.equal(await dialog.getByLabel("Require a mention").isChecked(), false);
  await dialog.getByRole("button", { name: "Save configuration" }).click();
  await page.getByRole("status").filter({ hasText: "Channels saved." }).waitFor();
  const saved = (await fixture.request("GET", configurationPath(context))).data;
  assert.equal(saved.generation, 3);
  assert.equal(saved.values.channels.slack.dmPolicy, "allowlist");
  assert.deepEqual(saved.values.channels.slack.allowFrom, ["UCARRY123"]);
  assert.equal(saved.values.channels.slack.requireMention, false);
  assert.deepEqual(saved.secretBindings.SLACK_APP_TOKEN, envBinding(otherApp));
  assert.deepEqual(saved.secretBindings.SLACK_BOT_TOKEN, envBinding(carriedBot));
});

// A Secret picked and then picked back is no edit: carrying it would put the old binding back
// over another browser's change.
test("a Channels conflict does not carry a Secret picked back to the saved one", async (t) => {
  const context = await slackAgent(t, "Channels Pick Back");
  const { fixture, namespace, agent } = context;
  const original = (await fixture.request("GET", configurationPath(context))).data.secretBindings
    .SLACK_BOT_TOKEN;
  const originalBot = { id: original.source.id, name: "Channels Pick Back bot token" };
  const tempBot = (await context.enroll("Temporary bot token")).source;
  const otherBot = (await context.enroll("Other bot token")).source;
  const page = await openTab(t, fixture, namespace, agent, "channels");
  await page.getByRole("heading", { name: "Channels Pick Back" }).waitFor();
  const edit = page.getByRole("button", { name: "Edit Slack", exact: true });
  const dialog = page.getByRole("dialog", { name: "Edit Slack" });
  await edit.click();
  await dialog.getByLabel("Direct-message policy").selectOption("disabled");
  await dialog.getByLabel("Slack bot token", { exact: true }).selectOption(tempBot.id);
  await dialog.getByLabel("Slack bot token", { exact: true }).selectOption(originalBot.id);
  await rebindElsewhere(context, "SLACK_BOT_TOKEN", otherBot);
  await dialog.getByRole("button", { name: "Save configuration" }).click();
  const message = `${RELOAD_DRAFT_BEFORE_SAVING} Reload draft reopens your Slack edits over the saved settings.`;
  await page.getByRole("alert").filter({ hasText: message }).waitFor();
  assert.equal(await focusedDescription(page), message);

  await page.getByRole("button", { name: "Reload draft" }).click();
  await dialog
    .getByRole("status")
    .filter({
      hasText:
        "Your edits are applied over the reloaded settings: Direct-message policy. Review them, then save.",
    })
    .waitFor();
  await waitForInputValue(dialog.getByLabel("Slack bot token", { exact: true }), otherBot.id);
  await dialog.getByRole("button", { name: "Save configuration" }).click();
  await page.getByRole("status").filter({ hasText: "Channels saved." }).waitFor();
  const saved = (await fixture.request("GET", configurationPath(context))).data;
  assert.deepEqual(saved.secretBindings.SLACK_BOT_TOKEN, envBinding(otherBot));
});

// Sets the Agent's Slack settings as another browser would, through the API.
async function saveSlackElsewhere(c: Draft, slack: Record<string, unknown>) {
  const current = await c.fixture.request("GET", configurationPath(c));
  const changed = await c.fixture.request("PATCH", configurationPath(c), {
    body: {
      values: {
        ...current.data.values,
        channels: { slack: { ...current.data.values.channels.slack, ...slack } },
      },
    },
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
}

// Edits Slack, lets another browser save first, then saves and reloads the carried draft. A
// `slack` object, even {}, is saved first and moves the Configuration to generation 2 before the
// page opens; `undefined` opens the page at generation 1.
async function carrySlackEdit(
  t: TestContext,
  name: string,
  slack: Record<string, unknown> | undefined,
  edit: (dialog: Locator) => Promise<unknown>,
  elsewhere: (c: SlackAgent) => Promise<void>,
) {
  const context = await slackAgent(t, name);
  const { fixture, namespace, agent } = context;
  if (slack !== undefined) {
    await saveSlackElsewhere(context, slack);
  }
  const page = await openTab(t, fixture, namespace, agent, "channels");
  await page.getByRole("heading", { name }).waitFor();
  const dialog = page.getByRole("dialog", { name: "Edit Slack" });
  await page.getByRole("button", { name: "Edit Slack", exact: true }).click();
  await edit(dialog);
  await elsewhere(context);
  await dialog.getByRole("button", { name: "Save configuration" }).click();
  await page.getByRole("button", { name: "Reload draft" }).click();
  return { context, page, dialog };
}

// The editor Reload draft reopens has no opener left on the rebuilt page; closing it returned
// focus to the document body.
test("closing an editor reopened by Reload draft focuses Edit Slack", async (t) => {
  const { page, dialog } = await carrySlackEdit(
    t,
    "Channels Reopened Close",
    undefined,
    (opened) => opened.getByLabel("Direct-message policy").selectOption("disabled"),
    changeElsewhere,
  );
  await dialog.getByRole("button", { name: "Close" }).click();
  await dialog.waitFor({ state: "detached" });
  assert.equal(await focusedText(page), "Edit Slack");
});

// A carried list replaced the reread list, so a person another browser revoked in the meantime
// came back (finding 1509). The reader's added person is applied to the reread list instead.
test("a carried Slack list adds the reader's entry without undoing another browser's revoke", async (t) => {
  const { context, page, dialog } = await carrySlackEdit(
    t,
    "Carried List",
    { channels: { C0000AAA: { requireMention: true, users: ["U0000AAA", "U0000BBB"] } } },
    (opened) =>
      setSlackSelection(
        opened.getByRole("combobox", { name: "Allowed people in these channels", exact: true }),
        "U0000AAA, U0000BBB, U0000CCC",
      ),
    (c) =>
      saveSlackElsewhere(c, {
        channels: { C0000AAA: { requireMention: true, users: ["U0000AAA"] } },
      }),
  );
  await dialog
    .getByRole("status")
    .filter({
      hasText:
        "Your edits are applied over the reloaded settings: Allowed people in these channels (added U0000CCC). Review them, then save.",
    })
    .waitFor();
  await dialog.getByRole("button", { name: "Save configuration" }).click();
  await page.getByRole("status").filter({ hasText: "Channels saved." }).waitFor();
  const saved = (await context.fixture.request("GET", configurationPath(context))).data;
  assert.deepEqual(saved.values.channels.slack.channels.C0000AAA.users, ["U0000AAA", "U0000CCC"]);
});

// Changing the DM policy from open clears "*" from the DM user list by itself. That cleared list
// was carried as the reader's edit and erased another browser's allowlist (finding 1509). Now
// only the policy is carried, and since the other browser changed it too, both are shown.
test("a carried DM policy keeps another browser's DM users and names its saved policy", async (t) => {
  const { context, page, dialog } = await carrySlackEdit(
    t,
    "Carried Policy",
    { dmPolicy: "open", allowFrom: ["*"] },
    (opened) => opened.getByLabel("Direct-message policy").selectOption("pairing"),
    (c) => saveSlackElsewhere(c, { dmPolicy: "allowlist", allowFrom: ["U0000DDD", "U0000EEE"] }),
  );
  await dialog
    .getByRole("status")
    .filter({
      hasText:
        "Your edits are applied over the reloaded settings: Direct-message policy (also changed in another browser, saved as “Allowlist — selected users only”). Review them, then save.",
    })
    .waitFor();
  assert.equal(await dialog.getByLabel("Direct-message policy").inputValue(), "pairing");
  await dialog.getByRole("button", { name: "Save configuration" }).click();
  await page.getByRole("status").filter({ hasText: "Channels saved." }).waitFor();
  const saved = (await context.fixture.request("GET", configurationPath(context))).data;
  assert.equal(saved.values.channels.slack.dmPolicy, "pairing");
  assert.deepEqual(saved.values.channels.slack.allowFrom, ["U0000DDD", "U0000EEE"]);
});

// A DM user the reader added is ignored by the save once another browser opened DMs to anyone,
// so the note says it was not applied instead of listing it as applied (finding 1509).
test("a carried DM user is named as not applied when another browser opened DMs", async (t) => {
  const { context, dialog } = await carrySlackEdit(
    t,
    "Carried Off",
    { dmPolicy: "allowlist", allowFrom: ["U0000AAA"] },
    (opened) =>
      setSlackSelection(
        opened.getByRole("combobox", { name: "Allowed people in direct messages", exact: true }),
        "U0000AAA, U0000BBB",
      ),
    (c) => saveSlackElsewhere(c, { dmPolicy: "open", allowFrom: ["*"] }),
  );
  await dialog
    .getByRole("status")
    .filter({
      hasText:
        "Not applied, because the reloaded settings turn it off: Allowed people in direct messages. Review them, then save.",
    })
    .waitFor();
  // Nothing is left to save, so Save waits for a change (finding 2482); the other browser's
  // settings stay as saved.
  assert.equal(await dialog.getByRole("button", { name: "Save configuration" }).isDisabled(), true);
  const saved = (await context.fixture.request("GET", configurationPath(context))).data;
  assert.equal(saved.values.channels.slack.dmPolicy, "open");
  assert.deepEqual(saved.values.channels.slack.allowFrom, ["*"]);
});

// Carried edits reopened over whatever Reload draft found: after another browser moved the
// Agent to a Configuration other Agents may share, saving wrote them there; and a carried draft
// the editor could not reopen stayed for a later visit (finding 1510).
type DeclinedCarry = SlackAgent & { other?: Pick<ConfigurationWire, "id"> };
const declinedCarryCases: {
  name: string;
  note: string;
  elsewhere(context: DeclinedCarry): Promise<void>;
  check(context: DeclinedCarry): Promise<void>;
}[] = [
  {
    name: "moved to another Configuration",
    async elsewhere(c) {
      const current = (await c.fixture.request("GET", configurationPath(c))).data;
      // The fixture keeps the current values' unbound Slack references, as an older release did.
      const other = await c.fixture.createConfiguration(c.namespace.id, current.values, {
        secretBindings: current.secretBindings,
      });
      c.other = other;
      const moved = await c.fixture.request(
        "PATCH",
        `/namespaces/${c.namespace.id}/agents/${c.agent.id}`,
        { body: { configurationId: other.id } },
      );
      assert.equal(moved.status, 200, JSON.stringify(moved.body));
    },
    note: "Your Slack edits were not reapplied: this Agent now uses another Configuration.",
    async check(c) {
      assert.ok(c.other, "expected the replacement Configuration");
      const other = (
        await c.fixture.request("GET", `/namespaces/${c.namespace.id}/configurations/${c.other.id}`)
      ).data;
      assert.equal(other.generation, 1);
      assert.equal(other.values.channels.slack.dmPolicy, undefined);
    },
  },
  {
    name: "no longer editable here",
    // A wildcard channel is edited only in native Configuration JSON.
    elsewhere: (c) => saveSlackElsewhere(c, { channels: { "*": { requireMention: true } } }),
    note: "Your Slack edits were not reapplied: the reloaded settings cannot be edited here.",
    async check(c) {
      assert.equal(
        (await c.fixture.request("GET", configurationPath(c))).data.values.channels.slack.dmPolicy,
        undefined,
      );
    },
  },
];

for (const c of declinedCarryCases) {
  test(`carried Slack edits are dropped with a note when the Agent was ${c.name}`, async (t) => {
    const { context, page, dialog } = await carrySlackEdit(
      t,
      "Declined Carry",
      {},
      (opened) => opened.getByLabel("Direct-message policy").selectOption("disabled"),
      c.elsewhere,
    );
    await page.getByRole("status").filter({ hasText: c.note }).waitFor();
    assert.equal(await dialog.count(), 0);
    await c.check(context);
    // The declined draft is forgotten: a later visit to Channels does not try it again.
    await page.getByRole("link", { name: "← Agents", exact: true }).click();
    await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
    await page.getByRole("link", { name: "Declined Carry", exact: true }).click();
    await page.getByRole("tab", { name: "Channels", exact: true }).click();
    await page.getByRole("button", { name: "Edit Slack", exact: true }).waitFor();
    assert.equal(await page.getByRole("status").filter({ hasText: c.note }).count(), 0);
    assert.equal(await dialog.count(), 0);
  });
}

const CONFIGURATION_RESERVED =
  "The Configuration is reserved for provisioning and is not available for this operation.";

// A Configuration reserved for provisioning also answers 409 RESOURCE_CONFLICT. The console took
// it for another browser's save and offered a Reload draft that met the same refusal forever
// (finding 1511). Only the stale-generation refusal, marked by its /expectedGeneration detail,
// offers Reload draft now. The API answer is replayed here in the exact shape the controller
// returns for a reservation (proved in postgres-agent-provisioning.test.ts).
// A Kubernetes resourceVersion conflict answers the catch-all "already exists" sentence instead,
// which names nothing to fix, so each save shows its own conflict text (finding 1639).
const SAVED_STATE_CONFLICT =
  "The request conflicts with the saved state. Check for an existing Agent name or changed Configuration, then refresh.";
// Deploy would deliver the saved bindings, not the refused choices shown (finding 1640).
const UNSAVED_SECRETS_GATE =
  "Save the channel Credential Source choices before deploying, or reload the page to discard unsaved changes.";
const configurationSaveCases: {
  name: string;
  tab: string;
  genericText: string;
  staleText?: string;
  act(test: {
    page: Page;
    context: SlackAgentWithNewSources;
    configurationEdit: string;
  }): Promise<void>;
}[] = [
  {
    name: "Channels",
    tab: "channels",
    genericText: SAVED_STATE_CONFLICT,
    async act({ page }) {
      await page.getByRole("button", { name: "Edit Slack", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Edit Slack" });
      await dialog.getByLabel("Direct-message policy").selectOption("disabled");
      await dialog.getByRole("button", { name: "Save configuration" }).click();
    },
  },
  {
    name: "Configuration editor",
    tab: "configuration",
    genericText: SAVED_STATE_CONFLICT,
    async act({ page, configurationEdit }) {
      await page.getByRole("button", { name: "Edit Configuration" }).click();
      await openAdvancedSettings(page);
      const values = nativeValues(configurationEdit, { harnessId: "codex" });
      await page.getByLabel("Configuration JSON").fill(JSON.stringify(values, null, 2));
      await page.getByRole("button", { name: "Save Configuration" }).click();
    },
  },
  {
    name: "channel credentials",
    tab: "credentials",
    genericText:
      "Credential metadata conflicts with the saved Agent state or selected Credential Sources.",
    staleText: CHANNEL_SECRETS_CONFIGURATION_CHANGED,
    async act({ page, context }) {
      await selectNewSlackSources(page, context);
      await page.getByRole("button", { name: "Save channel credentials" }).click();
    },
  },
];

for (const [c, generic] of configurationSaveCases.flatMap((c) => [
  [c, false] as const,
  [c, true] as const,
])) {
  test(`a ${c.name} save refused ${generic ? "with the catch-all conflict" : "for provisioning"} shows ${generic ? "its own conflict text" : "the refusal"}, not Reload draft`, async (t) => {
    const context = await slackAgentWithNewSources(t, `Reserved ${c.name}`);
    const { fixture, namespace, agent } = context;
    const refusal = generic ? RESOURCE_CONFLICT : CONFIGURATION_RESERVED;
    let writes = 0;
    const page = await openTab(t, fixture, namespace, agent, c.tab, {
      beforeLogin: (routed) =>
        routed.route(`**${configurationPath(context)}`, async (route) => {
          if (route.request().method() !== "PATCH") {
            await route.continue().catch(() => {});
            return;
          }
          writes += 1;
          await route.fulfill(
            apiErrorResponse(409, "RESOURCE_CONFLICT", refusal, {
              requestId: "req_00000000-0000-4000-8000-000000000001",
            }),
          );
        }),
    });
    await page.getByRole("heading", { name: `Reserved ${c.name}` }).waitFor();
    await page.getByRole("button", { name: "Deploy new version", disabled: false }).waitFor();
    const requests = apiRequests(page, fixture.origin);
    await c.act({ page, context, configurationEdit: "reserved" });
    const outcome = generic ? c.genericText : refusal;
    if (c.tab === "credentials") {
      await page
        .locator("section.channel-secrets [role=alert]")
        .filter({ hasText: outcome })
        .waitFor();
    } else {
      await page.getByText(outcome).first().waitFor();
    }
    assert.equal(await page.getByText(RESOURCE_CONFLICT).count(), 0);
    if (c.tab === "credentials") {
      // The refused write did not bind these Secrets. Keep both choices in the rebuilt form.
      await waitForInputValue(page.getByLabel("Slack app token"), context.secondApp.id);
      await waitForInputValue(page.getByLabel("Slack bot token"), context.secondBot.id);
      assert.equal(accessBindingPostRequests(requests, namespace.id).length, 0);
      // Deploy would deliver the saved bindings, not the choices shown (finding 1640).
      await page.getByText(UNSAVED_SECRETS_GATE).waitFor();
      assert.equal(
        await page.getByRole("button", { name: "Deploy new version" }).isDisabled(),
        true,
      );
    }
    assert.equal(writes, 1);
    assert.equal(await page.getByRole("button", { name: "Reload draft" }).count(), 0);
    assert.equal(await page.getByText(SAVED_CONFIGURATION_CHANGED).count(), 0);
  });
}

// Deploy delivers saved bindings, so an unsaved Source choice blocks it until saved or discarded (finding 1640).
test("an unsaved channel Source choice blocks Deploy new version until it is saved", async (t) => {
  const context = await slackAgent(t, "Unsaved Secrets");
  const { fixture, namespace, agent, bot } = context;
  const secondBot = (await context.enroll("Second bot token")).source;
  const page = await openTab(t, fixture, namespace, agent, "credentials");
  await page.getByRole("heading", { name: "Unsaved Secrets" }).waitFor();
  const deploy = page.getByRole("button", { name: "Deploy new version" });
  await page.getByRole("button", { name: "Deploy new version", disabled: false }).waitFor();
  await page.getByLabel("Slack bot token", { exact: true }).selectOption(secondBot.id);
  await page.getByText(UNSAVED_SECRETS_GATE).waitFor();
  assert.equal(await deploy.isDisabled(), true);
  // Choosing the saved Source again leaves nothing unsaved.
  await page.getByLabel("Slack bot token", { exact: true }).selectOption(bot.id);
  await page.getByRole("button", { name: "Deploy new version", disabled: false }).waitFor();
  assert.equal(await page.getByText(UNSAVED_SECRETS_GATE).count(), 0);
  await page.getByLabel("Slack bot token", { exact: true }).selectOption(secondBot.id);
  await page.getByText(UNSAVED_SECRETS_GATE).waitFor();
  await page.getByRole("button", { name: "Save channel credentials" }).click();
  await page.getByText(CHANNEL_SECRETS_SAVED_DEPLOY).waitFor();
  await page.getByRole("button", { name: "Deploy new version", disabled: false }).waitFor();
  assert.equal(await page.getByText(UNSAVED_SECRETS_GATE).count(), 0);
});

// The Deploy gate names a missing Slack binding before an unsaved Source choice, so first-time
// setup still says what is missing while another token is being changed (#2714 review). Saving
// the choice alone would not make the draft deployable.
test("the Deploy gate names a missing Slack binding before an unsaved Source choice", async (t) => {
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
    t,
    "Missing and unsaved",
  );
  const bot = (await enroll("Missing and unsaved bot")).source;
  const secondBot = (await enroll("Second bot token")).source;
  // Slack names both tokens, but only the bot token is bound.
  const agent = await fixture.createAgent(namespace.id, "Missing and unsaved", slackValues(), {
    executionMode: "dedicated",
    secretBindings: { SLACK_BOT_TOKEN: envBinding(bot) },
  });
  const page = await openTab(t, fixture, namespace, agent, "credentials");
  await page.getByRole("heading", { name: "Missing and unsaved" }).waitFor();
  const missing = page.getByText(
    /^Complete these in Credentials before deploying: Slack credential bindings/,
  );
  await missing.waitFor();
  const deploy = page.getByRole("button", { name: "Deploy new version" });
  assert.equal(await deploy.isDisabled(), true);
  const gate = await missing.textContent();
  assert.ok(gate);
  // Changing the bound token leaves the app token missing: the gate keeps naming it.
  await page.getByLabel("Slack bot token", { exact: true }).selectOption(secondBot.id);
  await waitForInputValue(page.getByLabel("Slack bot token"), secondBot.id);
  await expectNoText(page, UNSAVED_SECRETS_GATE);
  assert.equal(await page.getByText(gate, { exact: true }).count(), 1);
  assert.equal(await deploy.isDisabled(), true);
});

// Reload draft after a Configuration conflict dropped the JSON editor's edits (finding 1512).
// They are now merged over the reread document key by key: the other browser's change stays,
// and a value both changed keeps the reader's and names the saved one. An object where each
// browser changed other keys is named too, since those keys may belong together (finding 1524).
test("a Configuration conflict merges the JSON edits over the reread document", async (t) => {
  const context = await slackAgent(t, "Carried JSON");
  const { fixture, namespace, agent } = context;
  const page = await openTab(t, fixture, namespace, agent, "configuration");
  await page.getByRole("heading", { name: "Carried JSON" }).waitFor();
  const before = (await fixture.request("GET", configurationPath(context))).data.values;
  const withKnowledge = (
    values: ReturnType<typeof nativeValues>,
    config: Record<string, unknown>,
  ) => ({
    ...values,
    plugins: {
      ...values.plugins,
      entries: {
        ...values.plugins.entries,
        knowledge: {
          ...values.plugins.entries.knowledge,
          config: { ...values.plugins.entries.knowledge.config, ...config },
        },
      },
    },
  });
  await page.getByRole("button", { name: "Edit Configuration" }).click();
  await openAdvancedSettings(page);
  await page
    .getByLabel("Configuration JSON")
    .fill(JSON.stringify(withKnowledge(before, { marker: "mine", note: "kept" }), null, 2));
  const changed = await fixture.request("PATCH", configurationPath(context), {
    body: { values: withKnowledge(before, { marker: "theirs", thresholds: [4] }) },
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  await page.getByRole("button", { name: "Save Configuration" }).click();
  await page.getByRole("button", { name: "Reload draft" }).click();
  const review =
    'Your edits are applied over the reloaded Configuration. Another browser also changed /plugins/entries/knowledge/config/marker (saved: "theirs"); yours are shown. Both browsers changed different keys in /plugins/entries/knowledge/config; check they still fit together. Review them, then save.';
  const reloaded = `Draft reloaded. ${review}`;
  await page.getByRole("status").filter({ hasText: reloaded }).waitFor();
  assert.equal(await focusedText(page), "Save Configuration");
  assert.equal(await focusedDescription(page), reloaded);

  const editor = page.getByLabel("Configuration JSON");
  const mergedText = await editor.inputValue();
  const save = page.getByRole("button", { name: "Save Configuration" });
  async function refreshAndCheckReview(expected = review) {
    const original = await editor.elementHandle();
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await page.waitForFunction((node) => !node.isConnected, original);
    await original.dispose();
    assert.equal(await editor.inputValue(), mergedText);
    await page.getByRole("status").filter({ hasText: expected }).waitFor();
    await save.focus();
    assert.equal(await focusedDescription(page), expected);
  }
  // An unavailable permission summary must hide saved values without leaving Save unwarned.
  const permissions = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/permissions`;
  await page.route(
    permissions,
    (route) => route.fulfill({ status: 503, json: { error: "unavailable" } }),
    { times: 1 },
  );
  const summary = page.waitForResponse(permissions);
  await refreshAndCheckReview("Review the merged draft. Saving may replace other changes.");
  assert.equal((await summary).status(), 503);
  assert.equal(await save.isEnabled(), true);
  await refreshAndCheckReview();

  // A failed preflight takes priority, but the same unsaved merge still needs review.
  const url = fixture.origin + configurationPath(context);
  await page.route(url, (route) => route.fulfill({ status: 503, json: { error: "unavailable" } }), {
    times: 1,
  });
  const read = page.waitForResponse(url);
  await save.click();
  const failedRead = await read;
  assert.equal(failedRead.request().method(), "GET");
  assert.equal(failedRead.status(), 503);
  await page.getByRole("alert").filter({ hasText: "The read could not be completed" }).waitFor();
  await refreshAndCheckReview();

  // Neither a rate limit nor a provisioning reservation changes the saved generation.
  for (const refusal of [
    {
      response: { status: 429, json: { error: "too_many_requests" } },
      message: "Too many requests",
    },
    {
      response: apiErrorResponse(409, "RESOURCE_CONFLICT", CONFIGURATION_RESERVED, {
        requestId: "req_00000000-0000-4000-8000-000000000001",
      }),
      message: CONFIGURATION_RESERVED,
    },
  ]) {
    const refusePatch = (route: Route) =>
      route.request().method() === "PATCH" ? route.fulfill(refusal.response) : route.fallback();
    await page.route(url, refusePatch);
    const patched = page.waitForResponse(
      (r) => r.url() === url && r.request().method() === "PATCH",
    );
    await save.click();
    assert.equal((await patched).status(), refusal.response.status);
    await page.unroute(url, refusePatch);
    await page.getByRole("alert").filter({ hasText: refusal.message }).waitFor();
    assert.equal((await fixture.request("GET", configurationPath(context))).data.generation, 2);
    await refreshAndCheckReview();
  }

  await save.click();
  await page.getByRole("status").filter({ hasText: "Configuration saved." }).waitFor();
  const saved = (await fixture.request("GET", configurationPath(context))).data;
  assert.equal(saved.generation, 3);
  assert.deepEqual(
    saved.values,
    withKnowledge(before, { marker: "mine", note: "kept", thresholds: [4] }),
  );
});

// Picks a second bot token Secret on the Credentials tab, lets another browser save first, and
// saves into the conflict. By default the other browser binds a new app token Secret.
// `agentRead` may answer the page's Agent reads, and returns true when it did.
async function channelCredentialsConflict(
  t: TestContext,
  name: string,
  {
    agentRead,
    elsewhere,
  }: {
    agentRead?: (route: Route) => Promise<boolean>;
    elsewhere?(context: SlackAgent): Promise<void>;
  } = {},
) {
  const context = await slackAgent(t, name);
  const { fixture, namespace, agent } = context;
  const secondBot = (await context.enroll("Second bot token")).source;
  const otherApp = elsewhere ? undefined : (await context.enroll("Other app token", "xapp")).source;
  const page = await openTab(t, fixture, namespace, agent, "credentials", {
    // Only callers that answer the Agent reads install a route.
    beforeLogin:
      agentRead === undefined
        ? undefined
        : (routed) =>
            routed.route(`**/namespaces/${namespace.id}/agents/${agent.id}`, async (route) => {
              if (route.request().method() !== "GET" || !(await agentRead(route))) {
                await route.continue().catch(() => {});
              }
            }),
  });
  await page.getByRole("heading", { name }).waitFor();
  await page.getByLabel("Slack bot token", { exact: true }).selectOption(secondBot.id);
  if (elsewhere) {
    await elsewhere(context);
  } else {
    assert.ok(otherApp);
    await rebindElsewhere(context, "SLACK_APP_TOKEN", otherApp);
  }
  await page.getByRole("button", { name: "Save channel credentials" }).click();
  await page.getByText(CHANNEL_SECRETS_CONFIGURATION_CHANGED).waitFor();
  return { context: { ...context, secondBot, otherApp }, page };
}

// The channel credentials panel keeps Source choices across a conflict and Reload draft
// (finding 1512), applying them over the reread bindings so another
// browser's change to the other token stays.
test("a channel credentials conflict carries the chosen Source over the reread bindings", async (t) => {
  const { context, page } = await channelCredentialsConflict(t, "Carried Secrets");
  const { fixture, secondBot, otherApp } = context;
  assert.ok(otherApp);
  // The choice stays visible while the panel waits for Reload draft.
  await waitForInputValue(page.getByLabel("Slack bot token"), secondBot.id);
  await page.getByRole("button", { name: "Reload draft" }).click();
  await page
    .getByRole("status")
    .filter({
      hasText:
        "Your Credential Source choices are applied over the reloaded bindings: Slack bot token. Review them, then save.",
    })
    .waitFor();
  await waitForInputValue(page.getByLabel("Slack bot token"), secondBot.id);
  await waitForInputValue(page.getByLabel("Slack app token"), otherApp.id);
  await page.getByRole("button", { name: "Save channel credentials" }).click();
  await page.getByText(CHANNEL_SECRETS_SAVED_DEPLOY).waitFor();
  const saved = (await fixture.request("GET", configurationPath(context))).data;
  assert.deepEqual(saved.secretBindings.SLACK_BOT_TOKEN, envBinding(secondBot));
  assert.deepEqual(saved.secretBindings.SLACK_APP_TOKEN, envBinding(otherApp));
});

test("Reload draft does not reapply Slack Source choices after another actor disables Slack", async (t) => {
  const { context, page } = await channelCredentialsConflict(t, "Disabled Slack Source conflict", {
    async elsewhere(other) {
      const current = (await other.fixture.request("GET", configurationPath(other))).data;
      await other.fixture.updateConfiguration(other.namespace.id, other.agent.configurationId, {
        ...current.values,
        channels: { slack: { ...current.values.channels.slack, enabled: false } },
      });
    },
  });
  await page.getByRole("button", { name: "Reload draft" }).click();
  await page
    .getByText(
      "Your Credential Source choices were not reapplied: Slack is off in the reloaded Configuration.",
      { exact: true },
    )
    .waitFor();
  const saved = (await context.fixture.request("GET", configurationPath(context))).data;
  assert.equal(saved.values.channels.slack.enabled, false);
  assert.equal(saved.secretBindings.SLACK_BOT_TOKEN.source.id, context.bot.id);
  assert.notEqual(saved.secretBindings.SLACK_BOT_TOKEN.source.id, context.secondBot.id);
});

// The carried choices lived in a page variable, so the page load that follows a failed Reload
// draft reread dropped them (finding 1525). The draft store now keeps them for that page.
test("carried channel Source choices survive the page load after a failed reread", async (t) => {
  let failAgentRead = false;
  let failedReads = 0;
  const { context, page } = await channelCredentialsConflict(t, "Reloaded Secrets", {
    async agentRead(route) {
      if (!failAgentRead) {
        return false;
      }
      failAgentRead = false;
      failedReads += 1;
      await route.abort("failed");
      return true;
    },
  });
  const { fixture, secondBot, otherApp } = context;
  assert.ok(otherApp);
  failAgentRead = true;
  const requests = apiRequests(page, fixture.origin);
  await page.getByRole("button", { name: "Reload draft" }).click();
  await page
    .getByRole("status")
    .filter({
      hasText:
        "Your Credential Source choices are applied over the reloaded bindings: Slack bot token. Review them, then save.",
    })
    .waitFor();
  assert.equal(failedReads, 1);
  // Only the page load reads the session, versions and permissions again.
  assert.notDeepEqual(pageReloadReads(requests), []);
  await waitForInputValue(page.getByLabel("Slack bot token"), secondBot.id);
  await waitForInputValue(page.getByLabel("Slack app token"), otherApp.id);
  await page.getByRole("button", { name: "Save channel credentials" }).click();
  await page.getByText(CHANNEL_SECRETS_SAVED_DEPLOY).waitFor();
  const saved = (await fixture.request("GET", configurationPath(context))).data;
  assert.deepEqual(saved.secretBindings.SLACK_BOT_TOKEN, envBinding(secondBot));
  assert.deepEqual(saved.secretBindings.SLACK_APP_TOKEN, envBinding(otherApp));
});

// Hold the real save's answer and the metadata reread separately so readers can reach the
// Summary link while saving and move again before the reread completes.
async function holdSummaryModelKeySave(
  t: TestContext,
  {
    viewport,
    metadataUnavailable = false,
  }: { viewport?: Viewport; metadataUnavailable?: boolean } = {},
) {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Summary Name");
  const model = await fixture.createSecret(namespace.id, "Summary model key", "hidden-model");
  const agent = await fixture.createAgent(namespace.id, "Summary Name", nativeValues("before"), {
    harnessAuth: { method: "api_key", source: model.ref },
  });
  const page = await openTab(t, fixture, namespace, agent, "configuration", {
    viewport,
    beforeLogin: trackSettledFetches,
  });
  await page.getByRole("heading", { name: "Summary Name" }).waitFor();
  const link = page.getByRole("link", { name: "Summary model key", exact: true });
  await link.waitFor();
  const href = await link.getAttribute("href");
  assert.ok(href);
  const linkIsFocused = () => link.evaluate((node) => node === globalThis.document.activeElement);
  const metadataLoading = await page.evaluateHandle(() => {
    const seen: string[] = [];
    new globalThis.MutationObserver(() => {
      for (const node of globalThis.document.querySelectorAll(".secret-reference")) {
        if (node.textContent.includes("Loading metadata")) {
          seen.push(node.textContent);
        }
      }
    }).observe(globalThis.document.body, { childList: true, subtree: true, characterData: true });
    return seen;
  });
  await page.getByRole("button", { name: "Edit Configuration" }).click();
  await openAdvancedSettings(page);
  await page.getByLabel("Configuration JSON").fill(JSON.stringify(nativeValues("after"), null, 2));

  const patch = await holdRequests(t, page, `**${configurationPath({ namespace, agent })}`, {
    once: true,
    method: "PATCH",
    afterServer: true,
  });
  const secretPath = `/namespaces/${namespace.id}/secrets/${model.id}`;
  const metadata = await holdRequests(t, page, `**${secretPath}`, {
    once: true,
    method: "GET",
    fulfill: metadataUnavailable ? proxyErrorResponse(503) : null,
  });
  await page.getByRole("button", { name: "Save Configuration" }).focus();
  await page.keyboard.press("Enter");
  assert.equal((await patch.requested)?.status(), 200);
  assert.equal(await focusedText(page), "Checking Configuration…");
  // Back past the editor and the Settings card's Settings | JSON switch.
  for (const stop of ["configuration-json", "JSON", "Settings"]) {
    await page.keyboard.press("Shift+Tab");
    assert.equal(
      await page.evaluate(() => {
        const focused = globalThis.document.activeElement;
        return focused?.id || focused?.textContent;
      }),
      stop,
    );
  }
  await page.keyboard.press("Shift+Tab");
  assert.equal(await linkIsFocused(), true, "the model key link is reachable while saving");

  return {
    page,
    origin: fixture.origin,
    link,
    href,
    linkIsFocused,
    model,
    agent,
    async refresh() {
      patch.release();
      await page.getByRole("status").filter({ hasText: "Configuration saved." }).waitFor();
      await metadata.requested;
      assert.equal(await link.isVisible(), true);
      assert.equal(await link.getAttribute("href"), href);
      assert.deepEqual(await metadataLoading.jsonValue(), []);
      assert.equal(
        await linkIsFocused(),
        true,
        "the rebuilt Summary keeps focus on the model key link",
      );
    },
    async finishReread() {
      const priorReads = await settledFetches(page, secretPath);
      const response = responseTo(page, "GET", fixture.origin + secretPath);
      metadata.release();
      assert.equal((await response).status(), metadataUnavailable ? 503 : 200);
      await waitForSettledFetches(page, secretPath, priorReads + 1);
    },
  };
}

// The cached name avoids "Loading metadata…" moving the cards below during a save
// (CLS 0.073, finding 1482). The reader can still follow the link after the reread.
test("a Configuration save keeps the focused Summary model key link through the Secret reread", async (t) => {
  const { page, link, href, linkIsFocused, model, agent, refresh, finishReread } =
    await holdSummaryModelKeySave(t);
  await refresh();
  await finishReread();
  assert.equal(await link.getAttribute("href"), href);
  assert.equal(
    await linkIsFocused(),
    true,
    "the metadata response leaves the model key link focused",
  );

  const opened = page.context().waitForEvent("page");
  await page.keyboard.press("Enter");
  const metadataPage = await opened;
  await metadataPage
    .getByRole("dialog", { name: model.name, exact: true })
    .getByRole("link", { name: agent.name, exact: true })
    .waitFor();
  await metadataPage.close();
});

test("a Configuration save keeps the reader below the focused Summary model key after scrolling away", async (t) => {
  const viewport = { width: 1280, height: 360 };
  const { page, link, linkIsFocused, refresh, finishReread } = await holdSummaryModelKeySave(t, {
    viewport,
  });
  const keyIsAboveViewport = () => link.evaluate((node) => node.getBoundingClientRect().bottom < 0);
  // Wheel over the page margin to read the lower cards while the key still holds keyboard focus.
  await page.mouse.move(viewport.width - 10, viewport.height - 40);
  const pageHeight = await page.evaluate(() => globalThis.document.documentElement.scrollHeight);
  await page.mouse.wheel(0, pageHeight);
  await page.waitForFunction(() => {
    const root = globalThis.document.scrollingElement;
    return root !== null && root.scrollHeight - root.scrollTop - root.clientHeight <= 1;
  });
  assert.equal(await keyIsAboveViewport(), true, "the wheel moved the key above the viewport");
  assert.equal(await linkIsFocused(), true);

  await refresh();
  await finishReread();
  assert.equal(await linkIsFocused(), true);
  assert.equal(
    await keyIsAboveViewport(),
    true,
    "restoring focus keeps the key above the viewport",
  );
});

test("a failed Summary model key reread focuses its unavailable status without offering an action", async (t) => {
  const { page, origin, link, refresh, finishReread } = await holdSummaryModelKeySave(t, {
    metadataUnavailable: true,
  });
  await refresh();
  await finishReread();
  const status = page.getByRole("status").filter({ hasText: "Metadata unavailable" });
  await status.waitFor();
  assert.equal(await link.count(), 0, "the failed reread removes the cached link");
  assert.equal(
    await status.evaluate((node) => node === globalThis.document.activeElement),
    true,
    "the reader stays on the model key status when its focused link disappears",
  );

  const requests = apiRequests(page, origin);
  const url = page.url();
  const pageCount = page.context().pages().length;
  await page.keyboard.press("Enter");
  assert.equal(await status.evaluate((node) => node === globalThis.document.activeElement), true);
  assert.equal(page.url(), url);
  assert.equal(page.context().pages().length, pageCount, "Enter does not open Secret metadata");
  assert.deepEqual(nonAuthWriteRequests(requests), [], "Enter does not send another save");
});

test("a failed Summary model key reread leaves focus where the reader moved it", async (t) => {
  const { page, link, linkIsFocused, refresh, finishReread } = await holdSummaryModelKeySave(t, {
    metadataUnavailable: true,
  });
  await refresh();
  await page.keyboard.press("Tab");
  const elsewhere = await page.locator(":focus:not(body)").elementHandle();
  assert.equal(await linkIsFocused(), false, "Tab moves focus to another control");

  await finishReread();
  await page.getByRole("status").filter({ hasText: "Metadata unavailable" }).waitFor();
  assert.equal(await link.count(), 0);
  assert.equal(
    await elsewhere.evaluate((node) => node === globalThis.document.activeElement),
    true,
    "the asynchronous status leaves the reader's new focus alone",
  );
});

// A channel save's own state clears before the saved draft refreshes, so only the refresh keeps
// the other tabs locked until the rebuilt tab is in place; no test checked it (finding 1487).
test("the other tabs stay locked while a saved channel draft refreshes", async (t) => {
  const context = await slackAgent(t, "Refresh Lock");
  const { fixture, namespace, agent } = context;
  // The page's third Configuration read (load, save preflight, refresh) waits; a hand-written
  // count, not Playwright's { times }.
  let reads = 0;
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  const { promise: refreshing, resolve: markRefreshing } = Promise.withResolvers<void>();
  t.after(() => release());
  const page = await openTab(t, fixture, namespace, agent, "channels", {
    beforeLogin: (routed) =>
      routed.route(`**${configurationPath(context)}`, async (route) => {
        if (route.request().method() === "GET" && ++reads === 3) {
          markRefreshing();
          await held;
        }
        await route.continue().catch(() => {});
      }),
  });
  await page.getByRole("heading", { name: "Refresh Lock" }).waitFor();
  await page.getByRole("button", { name: "Deploy new version", disabled: false }).waitFor();
  const plugins = page.getByRole("tab", { name: "Plugins", exact: true });
  await waitForEnabled(plugins);
  await page.getByRole("button", { name: "Disable Slack" }).click();
  await within(refreshing, "the held Configuration refresh");
  assert.equal(await plugins.isDisabled(), true);
  assert.equal(
    await page.getByRole("tab", { name: "Credentials", exact: true }).isDisabled(),
    true,
  );
  release();
  await page.getByRole("status").filter({ hasText: "Channels saved." }).waitFor();
  await waitForEnabled(plugins);
});

// Save Configuration collapses the ~400 px editor to its summary when the save lands, about
// 0.7 s after the click on a live cluster, past the input's 500 ms grace. Stop Agent then
// moved up into view: CLS 0.074 (finding 1482).
test("a Configuration save that lands late does not move the cards below the editor", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Late save");
  const agent = await fixture.createAgent(namespace.id, "Late Save", nativeValues("before"));
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const path = configurationPath({ namespace, agent });
  const page = await openTab(t, fixture, namespace, agent, "configuration", {
    viewport: { width: 1280, height: 1000 },
    // The save lands 900 ms after the click.
    beforeLogin: (routed) =>
      routed.route(`**${path}`, async (route) => {
        if (route.request().method() === "PATCH") {
          await new Promise((resolve) => setTimeout(resolve, 900));
        }
        await route.fallback().catch(() => {});
      }),
  });
  await page.getByRole("heading", { name: "Late Save" }).waitFor();
  await page.getByRole("button", { name: "Edit Configuration" }).click();
  await openAdvancedSettings(page);
  await page.getByLabel("Configuration JSON").fill(JSON.stringify(nativeValues("after"), null, 2));
  const save = page.getByRole("button", { name: "Save Configuration" });
  const danger = page.getByRole("heading", { name: "Danger zone", exact: true });
  const dangerOffset = () =>
    danger.evaluate((heading) => heading.getBoundingClientRect().top - globalThis.innerHeight);
  // A reader scrolls the editor's actions into view, then saves once the page is still.
  await save.evaluate((control) => control.scrollIntoView({ block: "center" }));
  await page.evaluate(() => globalThis.document.fonts.ready);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const before = await dangerOffset();
  assert.ok(before >= 0, `Danger zone starts below the viewport (offset: ${before}px)`);
  await page.evaluate(recordLayoutShifts);
  const patched = responseTo(page, "PATCH", new URL(path, fixture.origin).href);
  await save.click();
  assert.equal((await patched).status(), 200);
  await page.getByRole("status").filter({ hasText: "Configuration saved." }).waitFor();
  await new Promise((resolve) => setTimeout(resolve, 500));
  // The tab and the cards below it. Headless Chromium also reports the body itself when the
  // page gets shorter, on main as well, which a reader does not see.
  const { shifts } = await takeLayoutShifts(page);
  const shift = shifts
    .filter((entry) => entry.sources.some((source) => !source.node.startsWith("BODY.")))
    .reduce((sum, entry) => sum + entry.value, 0);
  t.diagnostic(`shift ${shift}: ${JSON.stringify(shifts)}`);
  const after = await dangerOffset();
  assert.ok(after >= 0, `Danger zone stays below the viewport after saving (offset: ${after}px)`);
  assert.ok(shift < 0.01, `shift ${shift}`);
  // The saved summary's next step is in view, where Save Configuration was.
  const edit = page.getByRole("button", { name: "Edit Configuration" });
  assert.equal(await edit.isVisible(), true);
  const editView = await edit.evaluate((control) => {
    const { top, bottom } = control.getBoundingClientRect();
    return {
      focused: globalThis.document.activeElement === control,
      inView: top >= 0 && bottom <= globalThis.innerHeight,
    };
  });
  assert.deepEqual(editView, { focused: true, inView: true });
});

// A deployed Agent's Configuration tab with an unsaved edit in the JSON editor.
async function editedConfiguration(t: TestContext) {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Team");
  const agent = await fixture.createAgent(namespace.id, "Field Guide", nativeValues("before"));
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const page = await openTab(t, fixture, namespace, agent, "configuration");
  const edit = page.getByRole("button", { name: "Edit Configuration" });
  await edit.click();
  await openAdvancedSettings(page);
  await page.getByLabel("Configuration JSON").fill(JSON.stringify(nativeValues("after"), null, 2));
  return { page, namespace, agent, edit };
}

// Pressing Save disabled it while it held focus, so focus fell to the body for the whole
// "Checking Configuration…" wait (finding 1646). The status takes it, as Deploy's does, until
// Edit Configuration takes it once the save lands.
test("a keyboard Configuration save keeps focus on its status while the save is checked", async (t) => {
  const { page, namespace, agent, edit } = await editedConfiguration(t);

  // The save's reread of the Configuration is held, as on a slow link.
  const reread = await holdRequests(t, page, `**${configurationPath({ namespace, agent })}`, {
    once: true,
    method: "GET",
  });
  const save = page.getByRole("button", { name: "Save Configuration" });
  await save.focus();
  // Every node that holds focus from here until Edit Configuration has it.
  await recordFocusTrail(page, [], { until: "^BUTTON#\\d+: Edit Configuration$" });
  await page.keyboard.press("Enter");
  await reread.requested;
  await waitForFocusFrames(page, 12);
  reread.release();
  await page.waitForFunction(() => globalThis.focusFrames.stopped);
  const { trail } = await stopFocusTrail(page);
  assert.deepEqual(
    trail.map((entry) => entry.replace(/#\d+/, "")),
    ["BUTTON: Save Configuration", "P: Checking Configuration…", "BUTTON: Edit Configuration"],
    trail.join(" | "),
  );
  await page.getByRole("status").filter({ hasText: "Configuration saved." }).waitFor();
  assert.equal(await edit.evaluate((node) => node === globalThis.document.activeElement), true);
});

// The reader who moved on keeps focus, so no focused control names "Configuration saved.": the
// status announces itself instead, by taking its text after it is shown (finding 1641).
test("a late Configuration save leaves focus on the Agents link when the reader moved there", async (t) => {
  const { page, namespace, agent, edit } = await editedConfiguration(t);

  const saved = await holdRequests(t, page, `**${configurationPath({ namespace, agent })}`, {
    once: true,
    method: "PATCH",
    afterServer: true,
  });
  await page.getByRole("button", { name: "Save Configuration" }).click();
  await saved.requested;
  await page.getByRole("link", { name: "← Agents", exact: true }).focus();
  // The texts each status showed, sampled after every rendered frame.
  const statusTexts = await page.evaluateHandle(() => {
    const shown = new Map<Element, string[]>();
    const sample = () => {
      let saved = false;
      for (const status of globalThis.document.querySelectorAll('[role="status"]')) {
        const texts = shown.get(status) ?? [];
        if (texts.at(-1) !== status.textContent) {
          texts.push(status.textContent);
        }
        shown.set(status, texts);
        saved ||= status.textContent === "Configuration saved.";
      }
      if (!saved) {
        globalThis.requestAnimationFrame(() => setTimeout(sample));
      }
    };
    sample();
    return shown;
  });
  saved.release();

  await edit.waitFor();
  // The status was shown empty first, so its text arrived as a change.
  const texts = await page.waitForFunction(
    (all) =>
      [...all].find(
        ([status, shown]) => status.isConnected && shown.at(-1) === "Configuration saved.",
      )?.[1],
    statusTexts,
  );
  assert.deepEqual(await texts.jsonValue(), ["", "Configuration saved."]);
  assert.equal(await edit.getAttribute("aria-describedby"), null);
  assert.equal(await focusedText(page), "← Agents");
});

// A save from another browser that landed between a save's reread and its PATCH was silently
// overwritten (finding 1505). The PATCH now names the generation the page read, and the API's
// 409 leaves Reload draft as the next step, as a conflict found by the reread does.
for (const c of configurationSaveCases) {
  test(`a ${c.name} save raced after its reread is refused and offers Reload draft`, async (t) => {
    const context = await slackAgentWithNewSources(t, `Raced ${c.name}`);
    const { fixture, namespace, agent } = context;
    const patches: UpdateConfigurationBody[] = [];
    const before = (await fixture.request("GET", configurationPath(context))).data.values;
    const page = await openTab(t, fixture, namespace, agent, c.tab, {
      // Another browser saves after the page's preflight reread, just before its PATCH.
      beforeLogin: (routed) =>
        routed.route(`**${configurationPath(context)}`, async (route) => {
          if (route.request().method() === "PATCH") {
            patches.push(route.request().postDataJSON());
            await changeElsewhere(context);
          }
          await route.continue().catch(() => {});
        }),
    });
    await page.getByRole("heading", { name: `Raced ${c.name}` }).waitFor();
    await page.getByRole("button", { name: "Deploy new version", disabled: false }).waitFor();
    await c.act({ page, context, configurationEdit: "raced" });
    const message = c.staleText ?? RELOAD_DRAFT_BEFORE_SAVING;
    await page.getByText(message).first().waitFor();
    assert.equal(await focusedText(page), "Reload draft");
    assert.equal(patches.length, 1);
    assert.equal(patches[0]?.expectedGeneration, 1);
    assert.equal(await page.getByRole("button", { name: "Deploy new version" }).isDisabled(), true);
    // The other browser's save stands; the page's edit did not replace it.
    const saved = (await fixture.request("GET", configurationPath(context))).data;
    assert.equal(saved.generation, 2);
    assert.deepEqual(saved.values, before);

    await page.getByRole("button", { name: "Reload draft" }).click();
    await page.getByRole("status").filter({ hasText: "Draft reloaded." }).waitFor();
  });
}

// Edit current Configuration, low on a version's page, switched to the draft at the top of the
// page and focused its heading; the editor still needed an Edit Configuration click about
// 1,500 px below (finding 2061). It now opens the draft with the editor open, in view and focused.
// The editor came to the very top, with the draft's "New version" notice out of view, so nothing
// on screen said this was the draft (finding 2086): the notice now sits at the top, above it.
const draftEditorInView = (page: Page) =>
  page.waitForFunction(() => {
    const active = globalThis.document.activeElement;
    const notice = globalThis.document.querySelector(".version-selection-notice");
    if (active?.id !== "configuration-json" || !notice?.textContent.startsWith("New version.")) {
      return false;
    }
    const editor = active.getBoundingClientRect();
    const shown = notice.getBoundingClientRect();
    return (
      shown.top >= 0 &&
      shown.top < 120 &&
      editor.top > shown.bottom &&
      editor.top + 80 <= globalThis.innerHeight
    );
  });

test("Edit current Configuration opens the draft's Configuration editor in view and focused", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Edit current");
  const agent = await fixture.createAgent(namespace.id, "Edit Current", nativeValues("current"));
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: { width: 390, height: 844 } },
  });
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration").href,
  );
  const start = page.getByRole("button", { name: "Edit current Configuration" });
  await start.scrollIntoViewIfNeeded();
  await start.click();
  await page.waitForURL(/revision=draft/);
  const editor = page.getByLabel("Configuration JSON");
  await editor.waitFor();
  await draftEditorInView(page);
  assert.equal(await page.getByRole("button", { name: "Edit Configuration" }).count(), 0);

  // The draft page can show before its Configuration read lands: the editor opens once it does.
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.goto(detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration").href);
  await start.waitFor();
  await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();
  const draftRead = await holdRequests(
    t,
    page,
    `${fixture.origin}/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
    { method: "GET", once: true },
  );
  await start.scrollIntoViewIfNeeded();
  await start.click();
  await page.waitForURL(/revision=draft/);
  await draftRead.requested;
  await page.waitForFunction(
    () => globalThis.document.activeElement?.closest(".agent-tabs") !== null,
  );
  draftRead.release();
  await draftEditorInView(page);

  // Unsaved edits keep the draft in its editor: going to v1 and back through Edit current
  // Configuration brings that editor, with the edits, into view and focus.
  await editor.fill(`${await editor.inputValue()}\n`);
  await page
    .getByRole("combobox", { name: "Viewing version", exact: true })
    .selectOption(revision.id);
  await page.waitForURL((next) => next.searchParams.get("revision") === revision.id);
  await start.scrollIntoViewIfNeeded();
  await start.click();
  await page.waitForURL(/revision=draft/);
  await draftEditorInView(page);
  assert.match(await editor.inputValue(), /\n$/);
});

// A window too short for the notice and the editor's first lines together brings the editor
// itself to the top (finding 2086).
test("Edit current Configuration in a short window brings the editor to the top", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Edit short");
  const agent = await fixture.createAgent(namespace.id, "Edit Short", nativeValues("current"));
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: { width: 1440, height: 420 } },
  });
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration").href,
  );
  const start = page.getByRole("button", { name: "Edit current Configuration" });
  await start.scrollIntoViewIfNeeded();
  await start.click();
  await page.waitForURL(/revision=draft/);
  await page.waitForFunction(() => {
    const active = globalThis.document.activeElement;
    const box = active?.getBoundingClientRect();
    const notice = globalThis.document.querySelector(".version-selection-notice");
    // The editor, not the notice, is at the top: the notice is above the window.
    return (
      active?.id === "configuration-json" &&
      box !== undefined &&
      notice !== null &&
      box.top >= 0 &&
      box.top < 120 &&
      notice.getBoundingClientRect().bottom <= 0
    );
  });
});

// A draft already shown and kept for a return is restored, not rebuilt, when Edit current
// Configuration opens it again: that return opens its editor too (finding 2089).
test("Edit current Configuration opens the editor of a kept draft it returns to", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Edit kept");
  const agent = await fixture.createAgent(namespace.id, "Edit Kept", nativeValues("current"));
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: { width: 1440, height: 900 } },
  });
  await trackSettledFetches(page);
  // A settled deployment record and no polls, so each page is kept as it was left.
  await page.route(
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/deployments/${revision.id}`,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          data: {
            deploymentId: revision.id,
            namespaceId: namespace.id,
            agentId: agent.id,
            status: "succeeded",
            error: null,
            warnings: [],
            progress: null,
          },
          meta: { requestId: "req_test_edit_kept" },
        }),
      }),
  );
  // A serving Agent with browser chat turned off offers a context link to the draft.
  await page.route(
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/native-admin`,
    (route) =>
      route.fulfill({
        status: 200,
        json: {
          data: { status: "unsupported", reason: "not-enabled" },
          meta: { requestId: "req_test_edit_kept_chat" },
        },
      }),
  );
  await page.clock.install({ time: new Date("2026-10-20T12:00:00Z") });
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration").href,
  );
  const start = page.getByRole("button", { name: "Edit current Configuration" });
  await start.scrollIntoViewIfNeeded();
  await start.click();
  await page.waitForURL(/revision=draft/);
  await draftEditorInView(page);
  const editor = page.getByLabel("Configuration JSON", { exact: true });
  const original = await editor.elementHandle();
  const requests = apiRequests(page, fixture.origin);
  const hasFocus = (control: Locator) =>
    control.evaluate((node) => node === document.activeElement);
  async function reopenDraft(via: "button" | "picker" | "header" | "link") {
    // A draft left with a read still pending is rebuilt on return.
    await waitForIdleFetches(page);
    await page.goBack();
    await page.waitForURL((next) => next.searchParams.get("revision") === revision.id);
    await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();
    await page.evaluate(() => {
      const active = globalThis.document.activeElement;
      if (active instanceof HTMLElement) {
        active.blur();
      }
    });
    if (via === "button") {
      await start.scrollIntoViewIfNeeded();
      await start.click();
      await page.waitForURL(/revision=draft/);
      await draftEditorInView(page);
    } else {
      if (via === "link") {
        await page.getByRole("link", { name: "Open draft", exact: true }).press("Enter");
      } else if (via === "header") {
        await page.getByRole("button", { name: "Open draft", exact: true }).press("Enter");
      } else {
        await page.getByRole("combobox", { name: "Viewing version", exact: true }).press("Home");
      }
      await page.waitForURL(/revision=draft/);
      await editor.waitFor();
      if (via === "link") {
        const tab = page.getByRole("tab", { name: "Configuration", exact: true });
        assert.ok(await hasFocus(tab));
      } else {
        await page.waitForFunction(() => document.activeElement?.tagName === "H1");
      }
      for (let i = 0; i < 20 && !(await hasFocus(editor)); i++) {
        await page.keyboard.press("Tab");
      }
      assert.ok(await hasFocus(editor));
    }
    assert.ok(await editor.evaluate((node, previous) => node === previous, original));
  }
  await reopenDraft("button");

  // Returning to this same textarea must leave an insertion point at the active end.
  const draft = '{ "note": "first draft here" }';
  const left = draft.indexOf("draft");
  const right = left + "draft".length;
  for (const via of ["button", "picker", "header", "link"] as const) {
    for (const [direction, caret, expected] of [
      ["backward", left, "first Xdraft here"],
      ["forward", right, "first draftX here"],
    ] as const) {
      await t.test(via + " with a " + direction + " selection", async () => {
        await editor.fill(draft);
        const selection = await editor.evaluate(
          (node: HTMLTextAreaElement, { left, right, direction }) => {
            node.setSelectionRange(left, right, direction);
            return [node.selectionStart, node.selectionEnd, node.selectionDirection];
          },
          { left, right, direction },
        );
        assert.deepEqual(selection, [left, right, direction]);
        await reopenDraft(via);
        const range = await editor.evaluate((node: HTMLTextAreaElement) => [
          node.selectionStart,
          node.selectionEnd,
        ]);
        await page.keyboard.type("X");
        assert.deepEqual(
          { range, text: await editor.inputValue() },
          { range: [caret, caret], text: draft.replace("first draft here", expected) },
        );
      });
    }
  }
  await original.dispose();
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});
