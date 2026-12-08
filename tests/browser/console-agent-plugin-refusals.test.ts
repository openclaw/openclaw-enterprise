import { openAdvancedSettings, openCreateTab } from "./console-agents-ui-test-support.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import type { Page, Response } from "playwright";
import { OpenClawController, type PlatformStateStore } from "../../packages/occ/src/index.ts";
import type { Restriction } from "../../packages/contracts/src/index.ts";

import { OCCPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { InMemoryAuditSink } from "../../packages/audit/src/index.ts";
import { createConsoleAppFixture } from "../helpers/console-app.mjs";
import { installDeviceTokenService } from "../helpers/device-token-service.ts";
import { createProviderSandboxDriver } from "../helpers/runtime-logs.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";
import { responseTo } from "./console-action-helpers.ts";
import {
  apiRequests,
  detailUrl,
  fileBrowser,
  inViewport,
  login,
  nativeValues,
  newPage,
  settlePageRequests,
  writeRequests,
} from "./console-agents-browser-helpers.ts";
import { CODEX_PLACEMENT_REFUSAL } from "../helpers/refusal-text.mjs";
import { liftRestriction, restrict } from "../helpers/iam-grants.ts";
import { callbackGate } from "../helpers/wait-for.ts";

type Fixture = Awaited<ReturnType<typeof createConsoleAppFixture>>;

function record(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  assert.ok(typeof value === "string");
  return value;
}

function entity(value: unknown): Record<string, unknown> & { id: string } {
  const result = record(value);
  return { ...result, id: text(result.id) };
}

function agentEntity(value: unknown) {
  const result = entity(value);
  return { ...result, configurationId: text(result.configurationId) };
}

function responseData(value: unknown) {
  return record(record(value).data);
}

function controller(fixture: Fixture): OpenClawController {
  const value: unknown = fixture.controller;
  assert.ok(value instanceof OpenClawController);
  return value;
}

// Every test opens its own context in one Chromium per file.
const browser = fileBrowser();
const pluginId = "occ-plugin:diffs";
const selections = JSON.stringify({
  [pluginId]: { enabled: true, toolDefaults: { approval: "none" } },
});

async function pluginFixture(t: TestContext, options: Record<string, unknown> = {}) {
  const fixture = await createConsoleAppFixture(t, options);
  await fixture.bootstrap();
  const driver = new OCCPluginDriver();
  controller(fixture).registerDriver(driver);
  controller(fixture).selectDriver("plugin", driver.id);
  return fixture;
}

// What a reader sees of the focused refusal, and whether the page scrolls sideways.
const refusalView = (page: Page) =>
  page
    .getByRole("alert")
    .filter({ hasText: "every tool" })
    .evaluate((alert) => {
      if (!(alert instanceof HTMLElement)) {
        throw new Error("Expected an HTML alert");
      }
      const { top, bottom } = alert.getBoundingClientRect();
      const status = [...globalThis.document.querySelectorAll("[role=status]")].find((node) =>
        node.textContent.includes("Configuration saved:"),
      );
      return {
        text: alert.textContent,
        focused: globalThis.document.activeElement === alert,
        // The danger status block (UX plan C1).
        error: alert.classList.contains("status") && alert.dataset.tone === "danger",
        // Sub-pixel layout can end the line a fraction past the viewport it was aligned to.
        inView: top >= 0 && bottom <= globalThis.innerHeight + 1,
        rect: [Math.round(top), Math.round(bottom), globalThis.innerHeight, globalThis.scrollY],
        beforeSavedStatus: status
          ? Boolean(
              alert.compareDocumentPosition(status) & globalThis.Node.DOCUMENT_POSITION_FOLLOWING,
            )
          : null,
        sideways: globalThis.document.documentElement.scrollWidth - globalThis.innerWidth,
      };
    });

// Fills Create Agent from a standard Preset (OpenClaw unless `harness` says otherwise) on a
// fixture built with `options`, with `entries` merged into the Configuration's `agents` and
// `selected` as the plugin selections, at `width`.
async function filledCreateForm(
  t: TestContext,
  name: string,
  entries: Record<string, unknown>,
  {
    width = 1280,
    selected = selections,
    harness = "openclaw",
    options = {},
  }: {
    width?: number;
    selected?: string;
    harness?: "openclaw" | "codex";
    options?: Record<string, unknown>;
  } = {},
) {
  const preset = record(
    JSON.parse(
      await readFile(
        new URL(`../../deploy/presets/standard-${harness}.json`, import.meta.url),
        "utf8",
      ),
    ),
  );
  const audit = new InMemoryAuditSink();
  const fixture = await pluginFixture(t, {
    ...options,
    defaultPresets: [preset],
    auditSink: audit,
  });
  const namespace = entity(await fixture.createNamespace(name, { ready: true }));
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: { width, height: 900 } },
  });
  // Every API write the form sends, by method and path.
  const requests = apiRequests(page, fixture.origin);
  const writes = () => writeRequests(requests).map(({ method, path }) => `${method} ${path}`);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption({ label: text(preset.name) });
  await page.getByLabel("Name", { exact: true }).fill(name.toLowerCase().replaceAll(" ", "-"));
  await page.locator(".create-preset").getByLabel("Model", { exact: true }).fill("gpt-4.1");
  await page.getByLabel("Model Secret", { exact: true }).fill("synthetic-model-key");
  await page.getByRole("button", { name: "Use Preset" }).click();
  await openAdvancedSettings(page);
  const configuration = page.getByLabel("Configuration JSON");
  const parsed = record(JSON.parse(await configuration.inputValue()));
  const values = { ...parsed, agents: { ...record(parsed.agents), ...entries } };
  await configuration.fill(JSON.stringify(values, null, 2));
  await openCreateTab(page, "plugins");
  await page.locator("summary", { hasText: "Plugin selections JSON" }).first().click();
  const pluginJson = page.getByLabel("Plugin selections JSON");
  await pluginJson.fill(selected);
  await pluginJson.press("Tab");
  const agentsUrl = `${fixture.origin}/namespaces/${namespace.id}/agents`;
  const isPost = (url: string) => (response: Response) =>
    response.url() === url && response.request().method() === "POST";
  return {
    fixture,
    audit,
    namespace,
    page,
    configuration,
    values,
    pluginJson,
    writes,
    // What happened before the form was submitted.
    since: { writes: writes().length, audit: audit.events.length },
    agentsUrl,
    isAgentPost: isPost(agentsUrl),
    isPreflight: isPost(`${agentsUrl}/validate`),
  };
}

// Submits the form with the keyboard, as a reader of the focused refusal would.
async function submitWithKeyboard(page: Page) {
  await page.getByRole("button", { name: "Create Agent", exact: true }).focus();
  await page.keyboard.press("Enter");
}

// The form above, refused by Agent create after it saved its Secret and Configuration. The
// first attempt, without the plugin, passes the preflight and is then denied Agent create,
// which leaves the Configuration saved. The retry selects the plugin; with the Configuration
// saved there is no preflight, and Agent create refuses the pair. Returns the page and the
// POST /agents matcher.
async function refusedCreateForm(
  t: TestContext,
  name: string,
  entries: Record<string, unknown>,
  width = 1280,
) {
  const form = await filledCreateForm(t, name, entries, { width, selected: "{}" });
  const { fixture, namespace, page, configuration, pluginJson, agentsUrl, isAgentPost } = form;
  const denied: Restriction = {
    id: "deny-first-agent-create",
    namespaceId: namespace.id,
    resourceKind: "agent",
    action: "create",
    effect: "deny",
  };
  await page.route(
    `${agentsUrl}/validate`,
    async (route) => {
      const response = await route.fetch();
      fixture.policy.restrictions.push(denied);
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  const deniedCreate = page.waitForResponse(isAgentPost);
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  assert.equal((await deniedCreate).status(), 403);
  liftRestriction(fixture.policy, denied);
  await page.getByRole("button", { name: "Create Agent", disabled: false }).waitFor();
  // The Configuration is saved now, and its editor with it.
  assert.equal(await configuration.isDisabled(), true);
  await pluginJson.fill(selections);
  await pluginJson.press("Tab");
  const refused = page.waitForResponse(isAgentPost);
  await submitWithKeyboard(page);
  assert.equal((await refused).status(), 400);
  await page.getByRole("alert").filter({ hasText: "every tool" }).waitFor();
  await page.getByRole("button", { name: "Create Agent", disabled: false }).waitFor();
  return { page, pluginJson, isAgentPost };
}

// Nothing reached the API but the preflight: no Secret, Configuration or Agent exists.
async function assertNothingSaved(form: Awaited<ReturnType<typeof filledCreateForm>>) {
  const { fixture, audit, namespace, writes, since } = form;
  assert.deepEqual(writes().slice(since.writes), [
    `POST /namespaces/${namespace.id}/agents/validate`,
  ]);
  assert.deepEqual(
    record(await fixture.request("GET", `/namespaces/${namespace.id}/agents`)).data,
    [],
  );
  assert.deepEqual(
    record(await fixture.request("GET", `/namespaces/${namespace.id}/secrets`)).data,
    [],
  );
  assert.deepEqual(
    audit.events.slice(since.audit).filter((event) => event.kind === "mutation"),
    [],
  );
}

const inPlaceFix = new RegExp(
  `This form cannot edit saved Configuration cfg_[0-9a-f-]+\\. Deselect plugin ${pluginId} under Plugins and select Create Agent again;`,
);

test("Create Agent retires denied plugin choices until an explicit reload", async (t) => {
  const original = { "occ-plugin:slack@1.0.0": { enabled: false } };
  const draft = JSON.stringify(original, null, 2) + "\n";
  const { page, fixture, namespace, pluginJson, agentsUrl, writes } = await filledCreateForm(
    t,
    "Catalog refresh",
    {},
    {
      width: 390,
      selected: draft,
      options: { sandboxDriver: createProviderSandboxDriver().driver },
    },
  );
  const dialog = page.getByRole("dialog", { name: "Configure plugins" });
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  const open = page.getByRole("button", { name: "Configure plugins", exact: true });
  const load = button("Load plugins");
  const search = dialog.getByLabel("Search plugins");
  const row = button("Google Workspace");
  const catalog = () => responseTo(page, "POST", `${agentsUrl}/plugins`);
  // Execution mode is on Basics; the plugin controls are on Plugins.
  await openCreateTab(page, "basics");
  await page.locator(".launch-runtime:not([open]) > summary").click();
  await page.getByLabel("Execution mode", { exact: true }).selectOption("dedicated");
  await openCreateTab(page, "plugins");
  await open.press("Enter");
  await row.waitFor();
  const searched = catalog();
  await search.fill("Google");
  assert.equal((await searched).status(), 200);
  await row.press("Enter");
  assert.equal(await button("Add Google Workspace").isEnabled(), true);
  await button("Back to plugins").press("Enter");

  // Only Agent create permission changes. The same search used to leave the old row actionable.
  const denied = restrict(fixture.policy, "create", "agent", { namespaceId: namespace.id });
  const refused = catalog();
  await load.press("Enter");
  const response = await refused;
  assert.equal(response.status(), 403);
  const requestId = text(record(record(await response.json()).meta).requestId);
  await dialog.getByRole("button", { name: "Load plugins", disabled: false }).waitFor();
  assert.equal(await row.count(), 0, "the denied catalog must not offer the previous row");
  const notice = dialog.getByRole("status").filter({ hasText: requestId });
  assert.equal(await notice.isVisible(), true);
  assert.equal(await inViewport(notice), true);
  assert.equal(await search.inputValue(), "Google");
  assert.equal(await pluginJson.inputValue(), draft);

  // Returning to the picker after access is restored still needs a deliberate retry.
  liftRestriction(fixture.policy, denied);
  const mark = writes().length;
  await button("Configured plugins").press("Enter");
  assert.equal(await notice.isVisible(), true);
  await button("Done").press("Enter");
  await open.press("Enter");
  await button("Available plugins").press("Enter");
  assert.equal(await row.count(), 0);
  assert.equal(await search.inputValue(), "Google");
  assert.deepEqual(writes().slice(mark), []);
  await page.keyboard.press("Shift+Tab");
  assert.equal(await load.evaluate((node) => node === document.activeElement), true);
  const recovered = catalog();
  await page.keyboard.press("Enter");
  const fresh = await recovered;
  assert.equal(fresh.status(), 200);
  assert.deepEqual(fresh.request().postDataJSON(), { harnessId: "openclaw", q: "Google" });
  await row.press("Enter");
  assert.equal(await pluginJson.inputValue(), draft);
  await button("Add Google Workspace").press("Enter");
  assert.deepEqual(JSON.parse(await pluginJson.inputValue()), {
    ...original,
    "occ-plugin:google@1.0.0": { enabled: true },
  });
});

test("Create Agent ignores account consent across a denied catalog refresh", async (t) => {
  const slack = "occ-plugin:slack@1.0.0";
  const draft = JSON.stringify({ [slack]: { enabled: true } }, null, 2);
  const secretDriver = createTestSecretDriver();
  let state: PlatformStateStore | undefined;
  const { page, fixture, namespace, pluginJson, agentsUrl, writes } = await filledCreateForm(
    t,
    "Catalog account",
    {},
    {
      selected: draft,
      options: {
        sandboxDriver: createProviderSandboxDriver().driver,
        secretDriver,
        wrapState(current: PlatformStateStore) {
          state = current;
          return current;
        },
      },
    },
  );
  // Real Source enrollment and catalog eligibility. Stub the consent chooser and provider tab below.
  assert.ok(state);
  await installDeviceTokenService(controller(fixture), state, secretDriver);
  const template = await fixture.request("POST", "/connection-templates", {
    body: {
      namespaceId: namespace.id,
      displayName: "Slack bearer",
      mode: "static",
      destinations: [{ method: "POST", host: "mcp.slack.com", port: 443, path: "/mcp" }],
    },
  });
  assert.equal(template.status, 201);
  const base = `/namespaces/${namespace.id}`;
  async function enroll(name: string) {
    const source = await fixture.request("POST", `${base}/credential-sources`, {
      body: {
        name,
        type: "static",
        connectionTemplateId: entity(template.data).id,
        secret: crypto.randomUUID(),
      },
    });
    assert.equal(source.status, 201);
    return entity(source.data).id;
  }
  const sourceId = await enroll("Eligible account");
  const catalog = () => responseTo(page, "POST", `${agentsUrl}/plugins`);
  const dialog = page.getByRole("dialog", { name: "Configure plugins" });
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  const account = dialog.getByRole("combobox", { name: "Slack user account" });
  // Execution mode is on Basics; the plugin controls are on Plugins.
  await openCreateTab(page, "basics");
  await page.locator(".launch-runtime:not([open]) > summary").click();
  const initial = catalog();
  await page.getByLabel("Execution mode", { exact: true }).selectOption("dedicated");
  await openCreateTab(page, "plugins");
  await page.getByRole("button", { name: "Configure plugins", exact: true }).click();
  const response = await initial;
  assert.equal(response.status(), 200);
  const slots = responseData(await response.json()).credentialSlots;
  assert.ok(Array.isArray(slots));
  const slot = slots.map(record).find((s) => s.pluginId === slack && s.id === "account");
  assert.ok(slot && Array.isArray(slot.issuers));
  // Use the same recipient and issuer the catalog supplied. No provider receives a request.
  const recipient = record(slot.recipient);
  const tokenUrl = "https://login.example.test/token";
  const provider = `${fixture.origin}/controlled-consent?state=held`;
  const consentTemplate = {
    id: `ctp_${crypto.randomUUID()}`,
    namespaceId: namespace.id,
    displayName: "Slack consent",
    current: {
      mode: "mcp_discovery",
      issuer: text(slot.issuers[0]),
      configured: true,
      useSharedCallback: true,
      redirectUri: `${fixture.origin}/oauth/callback`,
      observed: {
        authorizationResponseIssParameterSupported: true,
        tokenEndpointAuthMethods: ["none"],
      },
      tokenUrl,
      mcp: { serverUrl: recipient.serverUrl, resource: recipient.resource },
      scopes: [],
    },
  };
  const client = {
    kind: "oauth2",
    id: `ccr_${crypto.randomUUID()}`,
    displayName: "Controlled client",
    allowedTokenUrls: [tokenUrl],
    tokenEndpointAuthMethod: "none",
  };
  await page.route(`**${base}/connection-templates`, (route) =>
    route.fulfill({ json: { data: [consentTemplate], meta: {} } }),
  );
  await page.route(`**${base}/connections/oauth-clients?*`, (route) =>
    route.fulfill({ json: { data: [client], meta: {} } }),
  );
  await page.route(`**${base}/connections`, (route) => {
    const data = {
      authorizationUrl: provider,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    return route.fulfill({ json: { data, meta: {} } });
  });
  await page
    .context()
    .route(provider, (route) => route.fulfill({ contentType: "text/html", body: "Sign in" }));
  async function beginConsent() {
    await button("Slack").click();
    await account.locator(`option[value="${sourceId}"]`).waitFor({ state: "attached" });
    await button("Connect account").click();
    const opened = page.waitForEvent("popup");
    await page
      .getByRole("dialog", { name: "Connect an account" })
      .getByRole("button", { name: "Connect account" })
      .click();
    const popup = await opened;
    await popup.waitForURL(provider);
    return async (savedId: string) => {
      const closed = popup.waitForEvent("close");
      await popup.evaluate((id) => {
        const channel = new BroadcastChannel(sessionStorage.getItem("oce.pluginAccountConsent")!);
        channel.postMessage({ outcome: "saved", sourceId: id });
        channel.close();
      }, savedId);
      await closed;
    };
  }
  const deny = () => restrict(fixture.policy, "create", "agent", { namespaceId: namespace.id });
  async function refresh(status: number) {
    const reply = catalog();
    await button("Load plugins").click();
    assert.equal((await reply).status(), status);
    await dialog.getByRole("button", { name: "Load plugins", disabled: false }).waitFor();
  }

  // A popup started before the refusal must not retry or stage even after a successful manual load.
  const late = await beginConsent();
  const denied = deny();
  await refresh(403);
  await button("Configured plugins").click();
  await dialog.getByRole("button", { name: /slack/i }).click();
  assert.equal(await account.isDisabled(), true);
  assert.equal(await account.locator(`option[value="${sourceId}"]`).count(), 0);
  assert.equal(await dialog.getByRole("button", { name: /Connect account|Try again/ }).count(), 0);
  liftRestriction(fixture.policy, denied);
  await button("Available plugins").click();
  await refresh(200);
  await button("Slack").waitFor();
  const mark = writes().length;
  await late(sourceId);
  await settlePageRequests(page);
  assert.deepEqual(writes().slice(mark), []);
  assert.equal(await pluginJson.inputValue(), draft);

  // A saved account in the old catalog is not evidence when consent's own refresh returns 403.
  const finish = await beginConsent();
  const refusedRefresh = deny();
  const refused = catalog();
  await finish(sourceId);
  assert.equal((await refused).status(), 403);
  await dialog.getByRole("button", { name: "Load plugins", disabled: false }).waitFor();
  assert.equal(await pluginJson.inputValue(), draft);
  liftRestriction(fixture.policy, refusedRefresh);
  await refresh(200);
  // A new consent can still stage an account first listed in its own accepted response.
  const fresh = await beginConsent();
  const newId = await enroll("Newly connected account");
  const accepted = catalog();
  await fresh(newId);
  assert.equal((await accepted).status(), 200);
  await dialog.getByText(/Account connected/).waitFor();
  const selection = record(record(JSON.parse(await pluginJson.inputValue()))[slack]);
  assert.deepEqual(record(selection.driverPolicy).credentials, { account: newId });
});

test("Create Agent keeps the form ready to retry when the configuration check times out", async (t) => {
  const form = await filledCreateForm(t, "Configuration check timeout", {}, { selected: "{}" });
  const { page, agentsUrl, configuration } = form;
  const entered = await configuration.inputValue();
  // The real check succeeds, but its reply does not reach the form before the client deadline.
  const checked = callbackGate<number>("the configuration check's server answer");
  await page.route(`${agentsUrl}/validate`, (route) =>
    checked.run(async () => checked.resolve((await route.fetch()).status())),
  );
  await submitWithKeyboard(page);
  assert.equal(await checked.reached(), 204);
  // Chromium's virtual time advances the native AbortSignal.timeout, unlike a JavaScript clock.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setVirtualTimePolicy", { policy: "advance", budget: 15_001 });
  await page.getByRole("button", { name: "Create Agent", disabled: false }).waitFor();
  assert.equal(
    await page.getByRole("alert").and(page.locator(":focus")).textContent(),
    "The configuration check timed out. Your entries are still here. Try Create Agent again.",
  );
  assert.equal(await configuration.inputValue(), entered);
  await assertNothingSaved(form);
});

// Create Agent saved its Secret and Configuration before Agent create refused the plugin pair,
// and the saved Configuration locked its editor, so the refusal's own fix (edit the setting)
// was out of reach (finding 1863). The form now asks the API first and saves nothing. A long
// setting path must still wrap at phone width (finding 1868).
test("Create Agent refuses a plugin pair before saving anything and keeps the form editable", async (t) => {
  const form = await filledCreateForm(
    t,
    "Plugin preflight",
    {
      ownership: "explicit",
      entries: { main: {}, research_assistant_planning: { tools: { deny: ["*"] } } },
    },
    { width: 360 },
  );
  const { page, configuration, values, isPreflight, isAgentPost } = form;
  const refused = page.waitForResponse(isPreflight);
  await submitWithKeyboard(page);
  assert.equal((await refused).status(), 400);
  await page.getByRole("button", { name: "Create Agent", disabled: false }).waitFor();
  const view = await refusalView(page);
  t.diagnostic(JSON.stringify(view));
  assert.equal(view.error, true);
  assert.equal(view.focused, true);
  assert.equal(view.inView, true, "the focused refusal is on screen");
  assert.ok(view.sideways <= 0, `page scrolls ${view.sideways} px sideways`);
  assert.match(
    view.text,
    /^Configuration setting agents\.entries\.research_assistant_planning\.tools\.deny denies every tool/,
  );
  assert.doesNotMatch(view.text, /cannot edit saved Configuration/);
  await assertNothingSaved(form);
  assert.equal(await configuration.isDisabled(), false, "the Configuration stays editable");
  assert.equal(await form.pluginJson.isDisabled(), false);
  // The Configuration can be fixed in place and the plugin kept: a sole main entry, which
  // initial workspace files need too.
  delete values.agents.ownership;
  values.agents.entries = { main: {} };
  await openAdvancedSettings(page);
  await configuration.fill(JSON.stringify(values, null, 2));
  const created = page.waitForResponse(isAgentPost);
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  const response = await created;
  assert.equal(response.status(), 201, await response.text());
  assert.deepEqual(Object.keys(record(responseData(await response.json()).plugins)), [pluginId]);
  await page.waitForURL(/\/console\/agents\/agt_/);
});

// Kubernetes Compute with runtime storage but no gateway routing cannot place a Dedicated Agent.
// The preflight passed, so the form saved its Secret and Configuration before Agent create
// refused, and the saved Configuration locked the harness (finding 2391). The preflight now
// names the binding Agent create will use (only the method of the Secret the Preset saves next)
// and refuses first. Kubernetes Compute offers Agent provisioning for every Dedicated Agent, which
// skipped the preflight and saved the Secret before provisioning refused (finding 2395), so this
// fixture keeps provisioning.
test("Create Agent refuses a Dedicated Agent the Installation cannot place before saving anything", async (t) => {
  const form = await filledCreateForm(
    t,
    "Unplaceable Codex",
    {},
    {
      selected: "{}",
      harness: "codex",
      options: { channelRuntime: true, routed: false, agentProvisioning: true },
    },
  );
  const { fixture, page, configuration, isPreflight } = form;
  const installation: unknown = await fixture.request("GET", "/installation");
  assert.deepEqual(record(responseData(installation).capabilities).agentProvisioning, {
    executionModes: ["dedicated"],
  });
  await page.getByLabel("Development mode").check();
  const refused = page.waitForResponse(isPreflight);
  await submitWithKeyboard(page);
  const response = await refused;
  assert.equal(response.status(), 400);
  assert.deepEqual(record(response.request().postDataJSON()).harnessAuth, { method: "api_key" });
  const alert = page.getByRole("alert").filter({ hasText: "Dedicated Agents need" });
  await alert.waitFor();
  assert.ok(text(await alert.textContent()).startsWith(CODEX_PLACEMENT_REFUSAL));
  await page.getByRole("button", { name: "Create Agent", disabled: false }).waitFor();
  await assertNothingSaved(form);
  // Nothing is saved, so the form can still follow that advice.
  assert.equal(await configuration.isDisabled(), false);
  await openCreateTab(page, "basics");
  assert.equal(await page.getByLabel("Harness", { exact: true }).isDisabled(), false);
});

// With several roster entries, deselecting the plugin only led to the next refusal: initial
// workspace files need main to be the only entry (ui-fix-1018). The preflight checks that too.
test("Create Agent refuses a roster that initial workspace files cannot reach before saving anything", async (t) => {
  const form = await filledCreateForm(
    t,
    "Roster preflight",
    { ownership: "explicit", entries: { main: {}, research: {} } },
    { selected: "{}" },
  );
  const { page, configuration, values, isPreflight, isAgentPost } = form;
  const refused = page.waitForResponse(isPreflight);
  await submitWithKeyboard(page);
  assert.equal((await refused).status(), 400);
  const alert = page.getByRole("alert").filter({ hasText: "must hold only main" });
  await alert.waitFor();
  await page.getByRole("button", { name: "Create Agent", disabled: false }).waitFor();
  assert.ok(
    text(await alert.textContent()).startsWith(
      "Configuration setting agents.entries must hold only main, or be omitted, for initial workspace files: only the main Agent reads them.",
    ),
  );
  assert.equal(await alert.evaluate((node) => globalThis.document.activeElement === node), true);
  await assertNothingSaved(form);
  assert.equal(await configuration.isDisabled(), false);
  delete values.agents.ownership;
  values.agents.entries = { main: {} };
  await openAdvancedSettings(page);
  await configuration.fill(JSON.stringify(values, null, 2));
  const created = page.waitForResponse(isAgentPost);
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  const response = await created;
  assert.equal(response.status(), 201, await response.text());
});

// A plugin refusal after Create Agent saved its Configuration (a retry, which has no
// preflight) landed under the fold, below a "Configuration saved" line that read as progress
// (finding 1862). Its own fixes edit the Configuration, which the form no longer can, and the
// fix left there went unnamed (finding 1863).
test("Create Agent shows a plugin refusal in view, first and wrapped, with the fix it allows", async (t) => {
  const { page } = await refusedCreateForm(
    t,
    "Plugin refusal phone",
    { entries: { main: { tools: { deny: ["diffs"] } } } },
    360,
  );
  const view = await refusalView(page);
  t.diagnostic(JSON.stringify(view));
  assert.equal(view.focused, true);
  assert.equal(view.inView, true, "the focused refusal is on screen");
  assert.equal(view.beforeSavedStatus, true, "the refusal leads the saved-resources line");
  assert.ok(view.sideways <= 0, `page scrolls ${view.sideways} px sideways`);
  assert.match(view.text, /agents\.entries\.main\.tools\.deny blocks every tool/);
  assert.match(view.text, inPlaceFix);
});

test("Create Agent completes after deselecting the plugin a refusal names", async (t) => {
  const { page, pluginJson, isAgentPost } = await refusedCreateForm(t, "Plugin refusal fix", {
    entries: { main: { tools: { deny: ["diffs"] } } },
  });
  assert.match((await refusalView(page)).text, inPlaceFix);
  await pluginJson.fill("{}");
  await pluginJson.press("Tab");
  const created = page.waitForResponse(isAgentPost);
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  const response = await created;
  assert.equal(response.status(), 201, await response.text());
  await page.waitForURL(/\/console\/agents\/agt_/);
});

// Without a plugin in the refusal the form adds nothing: the API's sentence stands alone.
test("Create Agent adds no plugin guidance to a refusal that names no selected plugin", async (t) => {
  const preset = record(
    JSON.parse(
      await readFile(
        new URL("../../deploy/presets/standard-openclaw.json", import.meta.url),
        "utf8",
      ),
    ),
  );
  const fixture = await pluginFixture(t, { defaultPresets: [preset] });
  const namespace = entity(await fixture.createNamespace("Plain refusal create", { ready: true }));
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByLabel("Preset", { exact: true }).selectOption({ label: "Standard OpenClaw" });
  await page.getByLabel("Name", { exact: true }).fill("plain-refusal");
  await page.locator(".create-preset").getByLabel("Model", { exact: true }).fill("gpt-4.1");
  await page.getByLabel("Model Secret", { exact: true }).fill("synthetic-model-key");
  await page.getByRole("button", { name: "Use Preset" }).click();
  await openAdvancedSettings(page);
  await openCreateTab(page, "plugins");
  await page.locator("summary", { hasText: "Plugin selections JSON" }).first().click();
  await page.getByLabel("Plugin selections JSON").fill(selections);
  const agentsUrl = `${fixture.origin}/namespaces/${namespace.id}/agents`;
  const reason = "Agent name is reserved for this test.";
  await page.route(agentsUrl, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 400,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "INVALID_REQUEST", message: reason },
            meta: { requestId: "req_test_plain_refusal" },
          }),
        })
      : route.fallback(),
  );
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  const alert = page.getByRole("alert").filter({ hasText: reason });
  await alert.waitFor();
  const message = text(await alert.textContent());
  assert.ok(message.startsWith(reason), message);
  assert.doesNotMatch(message, /deselect plugin|cannot edit saved Configuration/i);
});

// The Plugins tab showed a refusal in the muted status line and dropped focus to the page
// when Save disabled (finding 1864).
test("the Plugins tab shows a plugin refusal as a focused error", async (t) => {
  const fixture = await pluginFixture(t);
  const namespace = entity(await fixture.createNamespace("Plugin refusal tab", { ready: true }));
  const values = record(nativeValues("refusal"));
  delete record(record(values.plugins).entries).knowledge;
  values.tools = {
    ...(values.tools === undefined ? {} : record(values.tools)),
    byProvider: { openai: { deny: ["diffs"] } },
  };
  const agent = agentEntity(await fixture.createAgent(namespace.id, "Deny Agent", values));
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: { width: 390, height: 900 } },
  });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "plugins"));
  await page.locator("summary", { hasText: "Plugin selections JSON" }).first().click();
  const pluginJson = page.getByLabel("Plugin selections JSON");
  await pluginJson.fill(selections);
  await pluginJson.press("Tab");
  const patched = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/agents/${agent.id}`) && response.request().method() === "PATCH",
  );
  await page.getByRole("button", { name: "Save plugin selections" }).focus();
  await page.keyboard.press("Enter");
  assert.equal((await patched).status(), 400);
  await page.getByRole("alert").filter({ hasText: "every tool" }).waitFor();
  await page.getByRole("button", { name: "Save plugin selections", disabled: false }).waitFor();
  const view = await refusalView(page);
  t.diagnostic(JSON.stringify(view));
  assert.equal(view.error, true);
  assert.equal(view.focused, true);
  assert.equal(view.inView, true);
  assert.equal(
    view.text,
    `Configuration setting tools.byProvider.openai.deny blocks every tool of plugin ${pluginId}; remove the matching deny entry or deselect the plugin.`,
  );
  // An edit clears the refusal.
  await pluginJson.fill("{}");
  assert.equal(await page.getByRole("alert").filter({ hasText: "every tool" }).count(), 0);
});
