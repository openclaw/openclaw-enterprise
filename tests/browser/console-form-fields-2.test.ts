import {
  openAdvancedSettings,
  openCreateTab,
  openCreateSecretDialog,
  waitForCreateFormReads,
  useDefaultPreset,
} from "./console-agents-ui-test-support.ts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { BrowserContextOptions, Locator, Page } from "playwright";

import { apiErrorResponse } from "../helpers/api-error-response.ts";
import { RESOURCE_CONFLICT } from "../helpers/refusal-text.mjs";
import { createConsoleAppFixture } from "../helpers/console-app.mjs";
import { createReadyConsoleNamespace } from "../helpers/console-ready-namespace.ts";
import {
  apiRequests,
  consoleViewports,
  countInvalidEvents,
  detailUrl,
  fileBrowser,
  hasFocus,
  holdRequests,
  login,
  nativeValues,
  newPage,
  nonAuthWriteRequests,
  selectSecret,
  shippedPreset,
  waitForEnabled,
} from "./console-agents-browser-helpers.ts";
import { routeInstallationWithoutProvisioning } from "./console-agents-test-support.ts";

// The forms #2907 left on the browser's check (finding 1979): Plugin selections, the
// authentication source form and the workspace file editor. Each now checks its fields itself
// (UX plan C3): no transient bubble, a persistent error under the field, linked with
// aria-describedby and aria-invalid, and focus on the first field to fix. Slack channel
// credentials switched too, but Save stays disabled until both tokens are bound, and a bound
// picker passes, so no supported state reaches its check.

const browser = fileBrowser();

const defaultCodexPreset = await shippedPreset("default-codex");

// The control's error as a reader meets it: under the control, inside its field, in the danger
// colour, linked to the control, which has focus.
const shownError = (control: Locator) =>
  control.evaluate((node) => {
    const error = globalThis.document.getElementById(`${node.id}-error`);
    if (!error || error.hidden) {
      return null;
    }
    // Plugin selections JSON is a textarea in its own disclosure, not a labelled field.
    const field = node.closest(".field, .form-field, .channel-field, details.plugin-json");
    const probe = globalThis.document.createElement("span");
    probe.style.color = "var(--color-danger)";
    globalThis.document.body.append(probe);
    const danger = globalThis.getComputedStyle(probe).color;
    probe.remove();
    return {
      text: error.textContent,
      inField: Boolean(field?.contains(error)),
      below: error.getBoundingClientRect().top >= node.getBoundingClientRect().bottom,
      danger: globalThis.getComputedStyle(error).color === danger,
      linked:
        node.getAttribute("aria-invalid") === "true" &&
        (node.getAttribute("aria-describedby") ?? "").split(/\s+/).includes(error.id),
      focused: globalThis.document.activeElement === node,
    };
  });

async function assertShownError(control: Locator, text: string) {
  assert.deepEqual(await shownError(control), {
    text,
    inField: true,
    below: true,
    danger: true,
    linked: true,
    focused: true,
  });
}

const PLUGIN_JSON_ERROR = "Enter a valid Plugin selections JSON object.";

async function openPluginJson(page: Page) {
  // Create Agent keeps the plugin fields on the Plugins tab; an Agent page needs no such step.
  await page.locator("#agent-plugins").waitFor({ state: "attached" });
  if (await page.locator("#create-tab-plugins").count()) {
    await openCreateTab(page, "plugins");
  }
  await page.locator("summary", { hasText: "Plugin selections JSON" }).first().click();
  return page.getByLabel("Plugin selections JSON", { exact: true });
}

test("the authentication source form shows a missing Secret under its field", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Auth fields");
  const agent = await fixture.createAgent(namespace.id, "Auth Fields", nativeValues("af"), {
    harnessAuth: null,
  });
  const { page } = await newPage(t, fixture, { browser });
  const invalidEvents = await countInvalidEvents(page);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  const method = page.getByLabel("Authentication source", { exact: true });
  const save = page.getByRole("button", { name: "Save authentication source", exact: true });
  await method.selectOption("api_key");
  await save.click();
  assert.deepEqual(await invalidEvents(), [], "no browser validation bubble");
  await assertShownError(
    page.getByLabel("API key Secret", { exact: true }),
    "API key Secret is required.",
  );
  // A source without a Secret field drops the error with the field.
  await method.selectOption("runtime");
  assert.equal(await page.locator("#harness-auth-secret-error:not([hidden])").count(), 0);
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

test("the workspace file editor shows an oversized file's error under the file", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Workspace fields");
  const agent = await fixture.createAgent(namespace.id, "Workspace Fields", nativeValues("wf"));
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, { browser });
  const invalidEvents = await countInvalidEvents(page);
  const writes: string[] = [];
  await page.route(
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/*`,
    (route) => {
      if (route.request().method() !== "GET") {
        writes.push(route.request().method());
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ data: { name: "AGENTS.md", content: "before" } }),
      });
    },
  );
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "workspace"),
  );
  const editor = page.getByLabel("AGENTS.md", { exact: true });
  const reload = page.getByRole("button", { name: "Reload AGENTS.md", exact: true });
  await page.getByText("AGENTS.md loaded.", { exact: true }).waitFor();
  await editor.fill("a".repeat(16_385));
  const save = page.getByRole("button", { name: "Save AGENTS.md", exact: true });
  // Only the rule the file breaks (finding 2366).
  const error = "Use at most 16 KiB (16,384 UTF-8 bytes) in AGENTS.md.";
  // A second Save without an edit is checked the same way, not by the browser.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await save.click();
    assert.deepEqual(await invalidEvents(), [], `no browser validation bubble (${attempt})`);
    await assertShownError(editor, error);
  }
  assert.deepEqual(writes, []);
  // Its help stays linked beside the error, and an edit clears the error.
  assert.match(
    (await editor.getAttribute("aria-describedby")) ?? "",
    /\bworkspace-AGENTS\.md-hint\b/,
    "help stays linked",
  );
  await editor.fill("after");
  assert.equal(await shownError(editor), null);
  await editor.fill("x\0y");
  await save.click();
  await assertShownError(editor, "Use valid Unicode without NUL characters in AGENTS.md.");
  assert.deepEqual(writes, []);
  // A saved file keeps focus on its editor, though Save is disabled while it saves and after
  // (finding 2366).
  await editor.fill("after");
  await save.click();
  await page.getByText("AGENTS.md saved.", { exact: true }).waitFor();
  assert.equal(await hasFocus(editor), true, "focus stays on the saved file");
  // Reload replaces the file without an input event; the error goes with the refused text.
  await editor.fill("a".repeat(16_385));
  await save.click();
  await assertShownError(editor, error);
  await reload.click();
  await page.getByText("AGENTS.md loaded.", { exact: true }).waitFor();
  assert.equal(await editor.inputValue(), "before");
  assert.equal(await shownError(editor), null);
  assert.equal(await editor.getAttribute("aria-invalid"), null);
  assert.equal(await hasFocus(reload), true, "focus returns to Reload");
  // Focus the reader moves out of the file's form while it saves stays where they put it.
  const write = await holdRequests(
    t,
    page,
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/*`,
    {
      once: true,
      method: "PUT",
      fulfill: {
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ data: { name: "AGENTS.md", content: "moved" } }),
      },
    },
  );
  await editor.fill("moved");
  await save.click();
  await write.requested;
  const agentsLink = page.getByRole("link", { name: "← Agents" });
  await agentsLink.focus();
  write.release();
  await page.getByText("AGENTS.md saved.", { exact: true }).waitFor();
  assert.equal(await hasFocus(agentsLink), true, "focus stays where the reader moved it");
});

// A Reload that finds the file gone empties the editor for a new file: the refused text's error
// goes with it, as it does on a Reload that reads the file (finding 1996).
test("the workspace file editor drops an oversized file's error when Reload finds no file", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Workspace missing");
  const agent = await fixture.createAgent(namespace.id, "Workspace Missing", nativeValues("wm"));
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, { browser });
  const writes: string[] = [];
  let missing = false;
  await page.route(
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/*`,
    (route) => {
      if (route.request().method() !== "GET") {
        writes.push(route.request().method());
      }
      return route.fulfill(
        missing
          ? apiErrorResponse(404, "NOT_FOUND", "The requested workspace file was not found.")
          : {
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ data: { name: "AGENTS.md", content: "before" } }),
            },
      );
    },
  );
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "workspace"),
  );
  const editor = page.getByLabel("AGENTS.md", { exact: true });
  await page.getByText("AGENTS.md loaded.", { exact: true }).waitFor();
  await editor.fill("a".repeat(16_385));
  await page.getByRole("button", { name: "Save AGENTS.md", exact: true }).click();
  await assertShownError(editor, "Use at most 16 KiB (16,384 UTF-8 bytes) in AGENTS.md.");
  // Removed elsewhere since it loaded.
  missing = true;
  await page.getByRole("button", { name: "Reload AGENTS.md", exact: true }).click();
  await page.getByText("AGENTS.md is missing. Save to create it.", { exact: true }).waitFor();
  assert.equal(await editor.inputValue(), "");
  assert.equal(await shownError(editor), null);
  assert.equal(await editor.getAttribute("aria-invalid"), null);
  assert.deepEqual(writes, []);
});

// Choosing an issued ChatGPT service account without picking one is the console's check too: the
// error under the account list, which takes focus, not only the grey status line (finding 1997).
test("the authentication source form shows a missing service account under its field", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Account fields");
  const agent = await fixture.createAgent(
    namespace.id,
    "Account Fields",
    nativeValues("acf", { harnessId: "codex" }),
    { executionMode: "dedicated", harnessAuth: null },
  );
  const { page } = await newPage(t, fixture, { browser });
  const invalidEvents = await countInvalidEvents(page);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
  await page.getByLabel("Authentication source", { exact: true }).selectOption("service_account");
  // The list is enabled once the Namespace's accounts are read; it has none.
  await page
    .getByText("No issued ChatGPT accounts available in this Namespace.", { exact: true })
    .waitFor();
  await page.getByRole("button", { name: "Save authentication source", exact: true }).click();
  assert.deepEqual(await invalidEvents(), [], "no browser validation bubble");
  await assertShownError(
    page.getByLabel("Issued ChatGPT service account", { exact: true }),
    "Issued ChatGPT service account is required.",
  );
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

// Plugin selections on a draft Agent's Plugins tab: one console, an Agent for each case.
test("Plugin selections JSON", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Plugin fields");
  let agents = 0;
  const pluginsTab = async (t: TestContext, context?: BrowserContextOptions) => {
    agents += 1;
    const agent = await fixture.createAgent(
      namespace.id,
      `Plugin Fields ${agents}`,
      nativeValues(`pf${agents}`),
    );
    const { page } = await newPage(t, fixture, { browser, context });
    return { agent, page, url: detailUrl(fixture, namespace.id, agent.id, "draft", "plugins") };
  };

  for (const viewport of consoleViewports) {
    await t.test(
      `Plugin selections JSON shows its error under the field at ${viewport.width}px`,
      async (t) => {
        const { page, url } = await pluginsTab(t, { viewport });
        const invalidEvents = await countInvalidEvents(page);
        const requests = apiRequests(page, fixture.origin);
        await login(page, fixture, url);
        const pluginJson = await openPluginJson(page);
        await pluginJson.fill("[]");
        // The section closes so the check must open it again.
        await page.locator("summary", { hasText: "Plugin selections JSON" }).first().click();
        await page.getByRole("button", { name: "Save plugin selections", exact: true }).click();
        assert.deepEqual(await invalidEvents(), [], "no browser validation bubble");
        await assertShownError(pluginJson, PLUGIN_JSON_ERROR);
        // The status line does not repeat the error.
        assert.equal(await page.getByText(PLUGIN_JSON_ERROR, { exact: true }).count(), 1);
        assert.deepEqual(nonAuthWriteRequests(requests), []);
        // An edit clears the error.
        await pluginJson.fill("{}");
        assert.equal(await shownError(pluginJson), null);
        assert.equal(await pluginJson.getAttribute("aria-invalid"), null);
      },
    );
  }

  // A Plugins save outcome takes focus only from the page or the disabled Save button: a reader
  // who moved focus while the save ran keeps it (finding 1978).
  const outcomes = [
    {
      name: "refusal",
      // The API's catch-all conflict names nothing, so the tab keeps its own sentence.
      response: apiErrorResponse(409, "RESOURCE_CONFLICT", RESOURCE_CONFLICT),
      shown: (page: Page) =>
        page.getByRole("alert").filter({
          hasText:
            "Plugin changes conflict with the current Agent state. Refresh this Agent before retrying.",
        }),
      takesFocus: (page: Page) =>
        page.getByRole("alert").filter({ hasText: "Plugin changes conflict" }),
    },
    {
      name: "unknown outcome",
      response: apiErrorResponse(500, "INTERNAL_ERROR", "Held."),
      shown: (page: Page) =>
        page.getByText(
          "Outcome unknown. Plugin selections may have been saved. Reload this Agent before trying again.",
          { exact: true },
        ),
      takesFocus: (page: Page) =>
        page.getByRole("button", { name: "Reload plugin selections", exact: true }),
    },
  ];
  for (const outcome of outcomes) {
    for (const moved of [false, true]) {
      await t.test(
        `a Plugins save ${outcome.name} ${moved ? "leaves focus where the reader moved it" : "takes focus from the Save button"}`,
        async (t) => {
          const { agent, page, url } = await pluginsTab(t);
          await login(page, fixture, url);
          const pluginJson = await openPluginJson(page);
          await pluginJson.fill("{}\n");
          const patch = await holdRequests(
            t,
            page,
            `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`,
            { method: "PATCH", fulfill: outcome.response },
          );
          await page.getByRole("button", { name: "Save plugin selections", exact: true }).focus();
          await page.keyboard.press("Enter");
          await patch.requested;
          if (moved) {
            // Plugin selections JSON is read-only while the save runs, but still takes focus.
            await pluginJson.focus();
          }
          patch.release();
          await outcome.shown(page).waitFor();
          // The outcome and its focus move are one task: once it shows, focus has settled.
          const target = moved ? pluginJson : outcome.takesFocus(page);
          assert.equal(
            await hasFocus(target),
            true,
            moved ? "focus stays on Plugin selections JSON" : "the outcome takes focus",
          );
        },
      );
    }
  }
});

// Create Agent and its inline Create Secret dialog check what the API would refuse before any
// write, naming the field and the rule (findings 2339-2341). The API stays the authority.
test("Create Agent refuses what the API would refuse before any write", async (t) => {
  const fixture = await createConsoleAppFixture(t, { defaultPresets: [defaultCodexPreset] });
  await fixture.bootstrap();
  const NAME_RULE = "Remove tabs, line breaks and other control characters from the name.";
  // The form lists the Namespace's Secrets when it opens, so a Secret to choose exists first.
  const createForm = async (t: TestContext, label: string, secretName?: string) => {
    const namespace = await fixture.createNamespace(label, { ready: true });
    const secret = secretName
      ? await fixture.createSecret(namespace.id, secretName, `${label} value`)
      : null;
    const { page } = await newPage(t, fixture, { browser });
    const invalidEvents = await countInvalidEvents(page);
    await routeInstallationWithoutProvisioning(page, fixture);
    const requests = apiRequests(page, fixture.origin);
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    await useDefaultPreset(page);
    await waitForCreateFormReads(page);
    if (secret) {
      // A complete form apart from the field under test, so that field is the first to fix.
      await selectSecret(page, "API key Secret", secret);
      const model = page.getByLabel("Model ID", { exact: true });
      if (!(await model.isVisible())) {
        await page.getByRole("button", { name: "Enter model ID manually", exact: true }).click();
      }
      await model.fill("gpt-4.1");
    }
    return { page, invalidEvents, requests };
  };

  await t.test("Create puts the caret at the Plugin selections JSON error", async (t) => {
    const { page, invalidEvents, requests } = await createForm(
      t,
      "Plugin JSON repair",
      "Plugin key",
    );
    await page.getByLabel("Agent name", { exact: true }).fill("Plugin JSON repair");
    const create = page.getByRole("button", { name: "Create Agent", exact: true });
    await waitForEnabled(create);
    const plugins = await openPluginJson(page);
    const corrected = "\n".repeat(53) + '{"sample":{"enabled":true}}';
    const pasted = corrected.replace('{"', "{“");
    const offset = pasted.indexOf("“");
    const message =
      'Invalid JSON at line 54, column 2: replace the curly quote “ there with a straight quote (").';
    const selection = () =>
      plugins.evaluate((node: HTMLTextAreaElement) => [node.selectionStart, node.selectionEnd]);
    const lastLineInEditor = () =>
      plugins.evaluate((node) => node.scrollTop + node.clientHeight >= node.scrollHeight - 1);
    await plugins.fill(pasted);
    for (const viewport of consoleViewports) {
      await page.setViewportSize(viewport);
      await plugins.press("Control+Home");
      assert.equal(
        await lastLineInEditor(),
        false,
        "the typo starts below the editor's visible text",
      );
      // Repeat without editing at the phone width. Closing the disclosure leaves focus recovery
      // to the explicit Create action both times.
      await page.locator(".plugin-json > summary").click();
      await create.press("Enter");
      assert.equal(await shownError(plugins).then((error) => error?.text), message);
      await assertShownError(plugins, message);
      assert.deepEqual(await selection(), [offset, offset]);
      assert.equal(await plugins.inputValue(), pasted);
      assert.equal(await lastLineInEditor(), true, "the editor reveals the typo before typing");
      const editor = await plugins.boundingBox();
      const error = await page.locator("#agent-plugins-error").boundingBox();
      const actions = await page.locator("#create-agent-form ~ .form-actions").boundingBox();
      assert.ok(editor && editor.y >= 0, "the editor starts in view");
      assert.ok(
        error && actions && error.y + error.height <= Math.min(viewport.height, actions.y) + 1,
        "the full error is visible above the sticky actions",
      );
    }
    await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.type('"');
    assert.equal(await plugins.inputValue(), corrected);
    assert.equal(await shownError(plugins), null);
    assert.equal(await plugins.getAttribute("aria-invalid"), null);

    // A range or shape error has no offending character. Keep the operator's selection.
    for (const [value, error] of [
      [
        '{"sample":{"limit":1e400}}',
        "A number is too large or too small to save. Use a number closer to zero.",
      ],
      ["[]", "Enter a valid JSON object, not an array or a single value."],
    ] as const) {
      await plugins.fill(value);
      await plugins.press("Control+Home");
      await plugins.press("Shift+ArrowRight");
      await create.press("Enter");
      await assertShownError(plugins, error);
      assert.deepEqual(await selection(), [0, 1]);
      assert.equal(await plugins.inputValue(), value);
    }
    assert.deepEqual(await invalidEvents(), [], "no browser validation bubble");
    assert.deepEqual(nonAuthWriteRequests(requests), [], "validation and editing save nothing");
  });

  await t.test(
    "Plugin selections JSON errors respect field order and a Harness reset",
    async (t) => {
      const { page, invalidEvents, requests } = await createForm(
        t,
        "Plugin JSON order",
        "Order key",
      );
      const name = page.getByLabel("Agent name", { exact: true });
      await name.fill("Plugin JSON order");
      const create = page.getByRole("button", { name: "Create Agent", exact: true });
      const plugins = await openPluginJson(page);
      await openAdvancedSettings(page);
      const configuration = page.getByLabel("Configuration JSON", { exact: true });
      const validConfiguration = await configuration.inputValue();
      const malformedConfiguration = "{,}";
      const configurationMessage = "Invalid JSON at line 1, column 2. Enter a valid JSON object.";
      const malformedPlugins = '{“sample":{}}';
      await openCreateTab(page, "plugins");
      await plugins.fill(malformedPlugins);
      await waitForEnabled(create);
      await create.press("Enter");
      assert.equal((await shownError(plugins))?.focused, true);

      await openCreateTab(page, "basics");
      await name.fill("");
      await create.press("Enter");
      await assertShownError(name, "Agent name is required.");
      await name.fill("Plugin JSON order");
      await openCreateTab(page, "configuration");
      await configuration.fill(malformedConfiguration);
      await create.press("Enter");
      await assertShownError(configuration, configurationMessage);
      assert.equal(await configuration.inputValue(), malformedConfiguration);
      assert.equal(await plugins.inputValue(), malformedPlugins);

      await configuration.fill(validConfiguration);
      await create.press("Enter");
      assert.equal((await shownError(plugins))?.focused, true);
      const harness = page.getByLabel("Harness", { exact: true });
      assert.equal(await harness.inputValue(), "codex");
      await openCreateTab(page, "basics");
      await harness.selectOption("openclaw");
      assert.equal(await plugins.inputValue(), "{}");
      assert.equal(await shownError(plugins), null);
      assert.equal(await plugins.getAttribute("aria-invalid"), null);
      assert.equal(
        await plugins.evaluate((node: HTMLTextAreaElement) => node.validity.customError),
        false,
      );
      // Keep the replacement untouched and make only Configuration invalid before Create.
      await openCreateTab(page, "configuration");
      await configuration.fill(malformedConfiguration);
      await waitForEnabled(create);
      await create.press("Enter");
      await assertShownError(configuration, configurationMessage);
      assert.deepEqual(await invalidEvents(), [], "no browser validation bubble");
      assert.deepEqual(nonAuthWriteRequests(requests), [], "nothing is saved");
    },
  );

  // Finding 2340: a control character in the Agent name was sent, and in the existing-Secret
  // flow the Configuration was saved before the API refused the name.
  await t.test("the Agent name follows the API's Name rule", async (t) => {
    const { page, invalidEvents, requests } = await createForm(t, "Agent name rule", "Name key");
    const name = page.getByLabel("Agent name", { exact: true });
    const create = page.getByRole("button", { name: "Create Agent", exact: true });
    for (const value of ["Support\tbot", "Support\u0085bot", "Support\u2028bot"]) {
      await name.fill(value);
      await create.click();
      assert.deepEqual(await invalidEvents(), [], "no browser validation bubble");
      await assertShownError(name, NAME_RULE);
    }
    assert.deepEqual(nonAuthWriteRequests(requests), [], "nothing is saved");
  });

  // Finding 2341: an oversized or NUL workspace file was refused by the API with a message that
  // named no file, inside a section the reader could not see.
  await t.test("initial workspace files follow the Workspace tab's rule", async (t) => {
    const { page, invalidEvents, requests } = await createForm(t, "Workspace rule", "Files key");
    await page.getByLabel("Agent name", { exact: true }).fill("Workspace rule");
    await openCreateTab(page, "workspace");
    const agents = page.getByLabel("AGENTS.md", { exact: true });
    const create = page.getByRole("button", { name: "Create Agent", exact: true });
    const workspaceTab = page.locator("#create-tab-workspace");
    const tooLarge = "Use at most 16 KiB (16,384 UTF-8 bytes) in AGENTS.md.";
    for (const [content, error] of [
      ["a".repeat(16_385), tooLarge],
      ["\u00e9".repeat(8_193), tooLarge],
      ["x\0y", "Use valid Unicode without NUL characters in AGENTS.md."],
    ] as const) {
      await agents.fill(content);
      // Another tab shows, so the check must select the Workspace files tab to show the file.
      await openCreateTab(page, "basics");
      await create.click();
      assert.deepEqual(await invalidEvents(), [], "no browser validation bubble");
      assert.equal(await workspaceTab.getAttribute("aria-selected"), "true");
      assert.equal(await page.locator("#create-panel-basics").isVisible(), false);
      await assertShownError(agents, error);
    }
    assert.deepEqual(nonAuthWriteRequests(requests), [], "nothing is saved");
  });

  // The Gateway channel proxy is on the Channels tab, outside the form. A URL the form refuses
  // must select that tab, or the field to correct stays hidden and takes no focus.
  await t.test("a refused Network proxy URL selects the Channels tab", async (t) => {
    const { page, requests } = await createForm(t, "Proxy rule", "Proxy key");
    await page.getByLabel("Agent name", { exact: true }).fill("Proxy rule");
    await openCreateTab(page, "channels");
    const proxy = page.getByLabel("Network proxy URL", { exact: true });
    await proxy.fill("http://proxy.example/path");
    await openCreateTab(page, "basics");
    await page.getByRole("button", { name: "Create Agent", exact: true }).click();
    await page
      .getByText("Use an HTTP or HTTPS proxy endpoint without credentials or a path.", {
        exact: true,
      })
      .waitFor();
    assert.equal(await page.locator("#create-tab-channels").getAttribute("aria-selected"), "true");
    assert.equal(await hasFocus(proxy), true, "the field to correct takes focus");
    assert.deepEqual(nonAuthWriteRequests(requests), [], "nothing is saved");
  });

  // Direct API credentials are on Basics. A row the form refuses must select that tab from
  // another one, or the row to correct stays hidden and takes no focus.
  await t.test("an unfinished Direct API credential selects the Basics tab", async (t) => {
    const { page, requests } = await createForm(t, "Direct rule", "Direct key");
    await page.getByLabel("Agent name", { exact: true }).fill("Direct rule");
    await page.getByRole("button", { name: "Add API credential", exact: true }).click();
    await openCreateTab(page, "workspace");
    await page.getByRole("button", { name: "Create Agent", exact: true }).click();
    await page.getByText("Choose a Credential Source.", { exact: true }).waitFor();
    assert.equal(await page.locator("#create-tab-basics").getAttribute("aria-selected"), "true");
    const source = page
      .locator("section.direct-credentials-section")
      .getByLabel("Credential Source", { exact: true });
    assert.equal(await hasFocus(source), true, "the row to correct takes focus");
    assert.deepEqual(nonAuthWriteRequests(requests), [], "nothing is saved");
  });

  // Finding 2339: the dialog checked only that its fields were filled, and its password input
  // dropped a pasted value's line breaks.
  await t.test("the inline Create Secret dialog follows the API's Secret rules", async (t) => {
    const { page, invalidEvents, requests } = await createForm(t, "Secret dialog rules");
    // The suggested Name carries the Agent name and arrives without an input event: the submit
    // checks it too.
    await page.getByLabel("Agent name", { exact: true }).fill("Support\tbot");
    await openCreateSecretDialog(page, "API key Secret");
    const dialog = page.getByRole("dialog", { name: "Create model credential Secret" });
    const name = dialog.getByLabel("Name", { exact: true });
    const value = dialog.getByLabel("Value", { exact: true });
    const submit = dialog.getByRole("button", { name: "Create Secret", exact: true });
    // The value help says in plain words what is kept, short enough for the phone sheet
    // (finding 2388).
    assert.match(
      await dialog.locator(".secret-value-field").innerText(),
      /The value is never read back\. Spaces kept; line breaks normalized\./,
    );
    assert.equal(await name.inputValue(), "Support\tbot model credential");
    await value.fill("token");
    await submit.click();
    assert.deepEqual(await invalidEvents(), [], "no browser validation bubble");
    await assertShownError(name, NAME_RULE);
    // An edited Name is checked too.
    await name.fill("model\tkey");
    await submit.click();
    assert.deepEqual(await invalidEvents(), [], "no browser validation bubble");
    await assertShownError(name, NAME_RULE);
    // Show value unmasks the value and says so; pressing it again masks it.
    const reveal = dialog.getByRole("button", { name: "Show value", exact: true });
    await reveal.click();
    const hide = dialog.getByRole("button", { name: "Hide value", exact: true });
    assert.equal(await hide.getAttribute("aria-pressed"), "true");
    assert.equal(
      await value.evaluate((node) => node.classList.contains("secret-value--masked")),
      false,
    );
    await hide.click();
    assert.equal(await reveal.getAttribute("aria-pressed"), "false");
    assert.equal(
      await value.evaluate((node) => node.classList.contains("secret-value--masked")),
      true,
    );
    await name.fill("Model key");
    for (const [content, rule] of [
      ["to\0ken", "Use valid UTF-8 without NUL characters."],
      ["\u00e9".repeat(32_769), "Use at most 65,536 UTF-8 bytes."],
    ] as const) {
      await value.fill(content);
      await submit.click();
      assert.deepEqual(await invalidEvents(), [], "no browser validation bubble");
      await assertShownError(value, rule);
    }
    assert.deepEqual(nonAuthWriteRequests(requests), [], "no Secret is created");
    // A multiline credential is sent exactly as entered.
    const multiline = "-----BEGIN KEY-----\nline two\n  indented\n-----END KEY-----";
    await value.fill(multiline);
    await submit.click();
    await dialog.waitFor({ state: "hidden" });
    const created = nonAuthWriteRequests(requests).filter((request) =>
      request.path.endsWith("/secrets"),
    );
    assert.deepEqual(
      created.map((request) => request.body),
      [{ name: "Model key", value: multiline }],
    );
  });
});
