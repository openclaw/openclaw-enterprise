import {
  enterManualModel,
  openAdvancedSettings,
  waitForLiveControls,
  openCreateTab,
  useDefaultPreset,
} from "./console-agents-ui-test-support.ts";
import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright";

import type { AgentWire, NamespaceWire } from "../../packages/contracts/src/api/resources.ts";

import { apiErrorResponse } from "../helpers/api-error-response.ts";
import { createConsoleAppFixture } from "../helpers/console-app.mjs";
import { createReadyConsoleNamespace } from "../helpers/console-ready-namespace.ts";
import { directModelOptions } from "./console-agents-test-support.ts";
import {
  detailUrl,
  fileBrowser,
  focusedId,
  login,
  nativeValues,
  nextFrames,
  newPage,
  shippedPreset,
} from "./console-agents-browser-helpers.ts";
import { SAVED_CONFIGURATION_CHANGED } from "../helpers/refusal-text.mjs";

const defaultCodexPreset = await shippedPreset("default-codex");

// The Configuration editor's errors read as errors and its hints as hints, including after the
// editor is rebuilt from a kept draft (finding 1940).

// One Chromium for the file; each test still gets its own context.
const browser = fileBrowser();

// "danger" for an error (the danger status block, UX plan C1), otherwise the line's class.
const feedbackClass = (page: Page) =>
  page
    .locator("#configuration-editor-feedback")
    .evaluate((node) =>
      node.className === "status" ? node.getAttribute("data-tone") : node.className,
    );

function jsonErrorVisibility(node: HTMLTextAreaElement, actionsSelector?: string) {
  let visibleBottom = window.innerHeight;
  if (actionsSelector) {
    const actions = document.querySelector(actionsSelector);
    if (!actions) {
      throw new Error(`Missing sticky actions: ${actionsSelector}`);
    }
    visibleBottom = Math.min(visibleBottom, actions.getBoundingClientRect().top);
  }
  const { paddingTop, lineHeight } = getComputedStyle(node);
  const clientTop = node.getBoundingClientRect().top + node.clientTop;
  const firstLineTop = clientTop + Number.parseFloat(paddingTop) - node.scrollTop;
  const firstLineBottom = firstLineTop + Number.parseFloat(lineHeight);
  const diagnostic = document.getElementById("configuration-json-error")!.getBoundingClientRect();
  return {
    selection: [node.selectionStart, node.selectionEnd],
    firstLineVisible:
      node.scrollTop === 0 &&
      firstLineTop >= Math.max(0, clientTop) &&
      firstLineBottom <= Math.min(visibleBottom, clientTop + node.clientHeight),
    diagnosticVisible:
      diagnostic.height > 0 &&
      diagnostic.top >= 0 &&
      diagnostic.bottom <= visibleBottom &&
      diagnostic.left >= 0 &&
      diagnostic.right <= document.documentElement.clientWidth,
  };
}

async function openEditor(
  page: Page,
  fixture: Awaited<ReturnType<typeof createConsoleAppFixture>>,
  namespace: NamespaceWire,
  agent: AgentWire,
  marker: string,
) {
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  await openAdvancedSettings(page);
  await page
    .getByLabel("Configuration JSON", { exact: true })
    .fill(JSON.stringify(nativeValues(marker), null, 2));
}

// Leaving for a global route keeps the draft; coming back rebuilds the editor from it.
async function leaveAndReturn(page: Page) {
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByRole("heading", { name: "Namespaces", exact: true }).waitFor();
  await page.goBack();
  await waitForLiveControls(page, ["configuration-json"]);
}

test("Configuration keeps invalid drafts and reveals syntax errors on keyboard Save", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Number range feedback");
  const agent = await fixture.createAgent(
    namespace.id,
    "Number range Agent",
    nativeValues("saved"),
  );
  const configurationPath = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  const { page } = await newPage(t, fixture, { browser });
  let patches = 0;
  page.on("request", (request) => {
    if (request.method() === "PATCH" && new URL(request.url()).pathname === configurationPath) {
      patches += 1;
    }
  });
  await openEditor(page, fixture, namespace, agent, "corrected");
  const json = page.getByLabel("Configuration JSON", { exact: true });
  const corrected = (await json.inputValue()) + "\n".repeat(100); // Scrolls even on a tall screen.
  const save = page.getByRole("button", { name: "Save Configuration", exact: true });
  const saveFromEditor = async () => {
    // Tab past the Gateway variable field and Add binding to reach Save.
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    assert.equal(await save.evaluate((node) => node === document.activeElement), true);
    await page.keyboard.press("Enter");
  };
  const error = page.locator("#configuration-json-error");
  const draft = JSON.stringify(nativeValues("corrected")).replace(
    '"thresholds":[1,2,3]',
    '"thresholds":[1,1e400,3]',
  );
  assert.ok(draft.includes("1e400"));
  await json.fill(draft);
  await save.click();
  await error
    .getByText("A number is too large or too small to save. Use a number closer to zero.", {
      exact: true,
    })
    .waitFor();
  assert.equal(await focusedId(page), "configuration-json");
  assert.equal(await json.inputValue(), draft);
  assert.equal(patches, 0);

  // A curly quote deep in a pasted list gives a longer repair instruction in a narrow window.
  await page.setViewportSize({ width: 320, height: 480 });
  const labels = Array.from({ length: 48 }, (_, index) => `"intake-queue-${index + 1}"`);
  const listDraft = corrected.replace(
    '"marker": "corrected"',
    `"marker": "corrected", "routingLabels": [${labels.join(", ")}, "manual-review"]`,
  );
  const pasted = listDraft.replace('"manual-review"', '“manual-review"');
  const quote = pasted.indexOf("“");
  assert.ok(quote >= 0);
  await json.fill(pasted);
  await page.keyboard.press("Control+End");
  await saveFromEditor();
  await error.getByText(/curly quote “.*straight quote/u).waitFor();
  await nextFrames(page);
  assert.equal(patches, 0);
  assert.equal(await json.inputValue(), pasted);
  assert.equal(await focusedId(page), "configuration-json");
  assert.deepEqual(
    await json.evaluate((node: HTMLTextAreaElement) => [node.selectionStart, node.selectionEnd]),
    [quote, quote],
  );
  // Measure the rendered lines before typing can scroll the field.
  const instructionVisible = await error.evaluate((node) => {
    const text = document.createRange();
    text.selectNodeContents(node);
    const bounds = text.getBoundingClientRect();
    return bounds.height > 0 && bounds.top >= 0 && bounds.bottom <= window.innerHeight;
  });
  assert.ok(instructionVisible, "the full repair instruction is visible before typing");
  await page.keyboard.press("Delete");
  await page.keyboard.type('"');
  assert.equal(await json.inputValue(), listDraft);
  assert.equal(await error.isHidden(), true);

  // Save from the end of the draft so focus alone cannot leave the first line in view.
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 640, height: 360 },
  ]) {
    await page.setViewportSize(viewport);
    await json.fill(corrected);
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("x");
    const syntaxDraft = await json.inputValue();
    await page.keyboard.press("Control+End");
    assert.ok((await json.evaluate((node) => node.scrollTop)) > 0, "first line starts offscreen");
    await saveFromEditor();
    const syntaxMessage = "Invalid JSON at line 1, column 2. Enter a valid JSON object.";
    await error.getByText(syntaxMessage).waitFor();
    assert.equal(await focusedId(page), "configuration-json");
    assert.equal(await json.inputValue(), syntaxDraft);
    assert.equal(patches, 0);

    const visible = await json.evaluate(jsonErrorVisibility);
    assert.deepEqual(
      visible,
      { selection: [1, 1], firstLineVisible: true, diagnosticVisible: true },
      `the first line and the full diagnostic are visible together at ${viewport.width}×${viewport.height}`,
    );

    if (viewport.width === 1440) {
      await page.setViewportSize({ width: 761, height: 513 });
      await nextFrames(page);
      assert.equal(await focusedId(page), "configuration-json");
      assert.equal(await json.inputValue(), syntaxDraft);
      assert.equal(await error.textContent(), syntaxMessage);
      assert.equal(patches, 0);
      const resized = await json.evaluate(jsonErrorVisibility);
      assert.deepEqual(resized.selection, visible.selection);
      assert.equal(resized.firstLineVisible, true, "Configuration keeps the caret line visible");
      assert.equal(resized.diagnosticVisible, true, "Configuration keeps the error visible");
    }

    // Repair from the caret, without moving focus or scrolling to the diagnostic.
    await page.keyboard.press("Delete");
    assert.equal(await json.inputValue(), corrected);
    assert.equal(await error.isHidden(), true);
  }

  // Persist through the real Controller and read back the saved Configuration independently.
  const savedResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      new URL(response.url()).pathname === configurationPath,
  );
  await saveFromEditor();
  assert.equal((await savedResponse).status(), 200);
  await page.getByText("Configuration saved.", { exact: true }).waitFor();
  assert.equal(patches, 1);
  const saved = await fixture.request("GET", configurationPath);
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.values, nativeValues("corrected"));
});

test("a refused or stale Configuration save is an error; editing again is a hint", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Configuration feedback");
  const agent = await fixture.createAgent(namespace.id, "Feedback Agent", nativeValues("saved"));
  const configurationPath = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  const { page } = await newPage(t, fixture, { browser });
  let patchAnswer = "refuse";
  await page.route(`**${configurationPath}`, async (route, request) => {
    if (request.method() !== "PATCH") {
      await route.continue();
      return;
    }
    if (patchAnswer === "refuse") {
      await route.fulfill(
        apiErrorResponse(400, "INVALID_REQUEST", "Refused for this test.", {
          requestId: "req_00000000-0000-4000-8000-000000000400",
        }),
      );
      return;
    }
    // Another browser saves between this page's reread and its PATCH.
    await fixture.updateConfiguration(namespace.id, agent.configurationId, nativeValues("other"));
    await route.continue();
  });
  await openEditor(page, fixture, namespace, agent, "refused");

  await page.getByRole("button", { name: "Save Configuration", exact: true }).click();
  await page.getByText("Refused for this test.").waitFor();
  assert.equal(await feedbackClass(page), "danger");

  // The next note is guidance again, not a leftover error colour.
  await page.getByLabel("Configuration JSON", { exact: true }).press("End");
  await page.getByLabel("Configuration JSON", { exact: true }).press("Enter");
  await page
    .locator("#configuration-editor-feedback")
    .getByText("Save or cancel these Configuration edits before deploying.", { exact: true })
    .waitFor();
  assert.equal(await feedbackClass(page), "hint");

  patchAnswer = "stale";
  await page.getByRole("button", { name: "Save Configuration", exact: true }).click();
  await page.getByText(SAVED_CONFIGURATION_CHANGED).waitFor();
  assert.equal(await feedbackClass(page), "danger");

  // The rebuilt editor still needs a reload, and says so as an error.
  await leaveAndReturn(page);
  await page
    .locator("#configuration-editor-feedback")
    .getByText("Reload this draft before saving again.", { exact: true })
    .waitFor();
  assert.equal(await feedbackClass(page), "danger");
});

test("an unknown Configuration save outcome stays an error when the editor is rebuilt", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Unknown feedback");
  const agent = await fixture.createAgent(namespace.id, "Unknown Agent", nativeValues("saved"));
  const configurationPath = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  const { page } = await newPage(t, fixture, { browser });
  await page.route(`**${configurationPath}`, async (route, request) => {
    if (request.method() !== "PATCH") {
      await route.continue();
      return;
    }
    await route.fetch();
    await route.fulfill(
      apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "masked Configuration response", {
        requestId: "req_00000000-0000-4000-8000-000000000503",
      }),
    );
  });
  const outcomeUnknown = page
    .locator("#configuration-editor-feedback")
    .getByText(
      "Outcome unknown. Configuration may have been saved. Reload this draft before saving again.",
      { exact: true },
    );
  await openEditor(page, fixture, namespace, agent, "unknown");
  await page.getByRole("button", { name: "Save Configuration", exact: true }).click();
  await outcomeUnknown.waitFor();
  assert.equal(await feedbackClass(page), "danger");

  await leaveAndReturn(page);
  await outcomeUnknown.waitFor();
  assert.equal(await feedbackClass(page), "danger");
});

test("Create Agent: number-range model edits preserve drafts; syntax, shape, reset and model mismatch feedback", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Create JSON feedback", {
    defaultPresets: [defaultCodexPreset],
    ...directModelOptions,
  });
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Create Agent" }).waitFor();
  await useDefaultPreset(page);
  await enterManualModel(page, "unused-json-feedback-key", "gpt-4.1");
  await page.getByLabel("Agent name").fill("JSON feedback Agent");
  await openAdvancedSettings(page);
  const json = page.getByLabel("Configuration JSON", { exact: true });
  const jsonError = page.locator("#configuration-json-error");
  const template = await json.inputValue();
  const model = page.getByLabel("Model ID", { exact: true });

  // Establish normal Tab focus on this form before comparing syntax and shape failures.
  await openCreateTab(page, "basics");
  await model.fill("gpt-5.4");
  await model.press("Tab");
  await nextFrames(page);
  const normalFocus = await page.evaluateHandle(() => document.activeElement);
  assert.notEqual(await focusedId(page), "configuration-json");
  for (const draft of ["{ invalid", "[]"]) {
    await openCreateTab(page, "configuration");
    await json.fill(draft);
    await openCreateTab(page, "basics");
    await model.fill("gpt-4.1");
    await model.press("Tab");
    await nextFrames(page);
    assert.equal(await normalFocus.evaluate((node) => node === document.activeElement), true);
    assert.equal(await json.inputValue(), draft);
    assert.equal(await jsonError.isHidden(), true);
    await page.getByRole("button", { name: "Choose a model from the list", exact: true }).click();
    assert.equal(await focusedId(page), "agent-model");
    await page.getByRole("button", { name: "Enter model ID manually", exact: true }).click();
    assert.equal(await model.evaluate((node) => node === document.activeElement), true);
    assert.equal(await json.inputValue(), draft);
    // Ensure the next manual change fires even when the selected model survived the toggle.
    await model.fill("gpt-5.4");
    await model.press("Tab");
  }

  // Valid JSON syntax can still contain a number that serialization would replace with null.
  const overflow = template.replace(/^\s*\{/, '{"metadata":{"thresholds":[1,-1e400,3]},');
  assert.notEqual(overflow, template);
  const originalViewport = page.viewportSize();
  assert.ok(originalViewport);
  await openCreateTab(page, "configuration");
  // Enlarge the editor using Chromium's native resize grip before shortening the window.
  await json.scrollIntoViewIfNeeded();
  const beforeResize = await json.boundingBox();
  assert.ok(beforeResize);
  const gripX = beforeResize.x + beforeResize.width - 4;
  const gripY = beforeResize.y + beforeResize.height - 4;
  await page.mouse.move(gripX, gripY);
  await page.mouse.down();
  try {
    await page.mouse.move(gripX, gripY + 24, { steps: 4 });
  } finally {
    await page.mouse.up();
  }
  const resizedHeight = await json.evaluate((node) => node.getBoundingClientRect().height);
  assert.ok(resizedHeight > beforeResize.height, "the native resize grip enlarges the editor");

  // Just above the compact navigation breakpoint, the sidebar makes the error wrap.
  const splitViewport = { width: 761, height: 513 };
  await page.setViewportSize(splitViewport);
  await json.fill(overflow);
  // A number-range error has no caret location. Keep the user's selection on the first line.
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("Shift+ArrowRight");
  const editorView = (node: HTMLTextAreaElement) => ({
    scrollTop: node.scrollTop,
    height: node.clientHeight,
  });
  const beforeError = await json.evaluate(editorView);
  const firstLineSelection = [0, 1];
  assert.deepEqual(
    await json.evaluate((node: HTMLTextAreaElement) => [node.selectionStart, node.selectionEnd]),
    firstLineSelection,
  );
  // Model ID is on Basics; the editor keeps its selection while its tab is hidden.
  await openCreateTab(page, "basics");
  await model.fill("gpt-4.1");
  await model.press("Tab");
  await jsonError
    .getByText("A number is too large or too small to save. Use a number closer to zero.", {
      exact: true,
    })
    .waitFor();
  assert.equal(await focusedId(page), "configuration-json");
  assert.equal(await json.inputValue(), overflow);
  const { selection, diagnosticVisible } = await json.evaluate(
    jsonErrorVisibility,
    "#create-agent-form ~ .form-actions",
  );
  const editor = await json.boundingBox();
  assert.deepEqual(await json.evaluate(editorView), beforeError);
  assert.deepEqual(
    { selection, editorTopVisible: editor !== null && editor.y >= 0, diagnosticVisible },
    { selection: firstLineSelection, editorTopVisible: true, diagnosticVisible: true },
    `Create Agent keeps the selection and shows the editor and number error above its actions at ${splitViewport.width}×${splitViewport.height}`,
  );
  await page.setViewportSize(originalViewport);
  assert.equal(
    await json.evaluate((node) => node.getBoundingClientRect().height),
    resizedHeight,
    "the editor returns to the user's chosen height when the window has room",
  );
  for (const name of ["Choose a model from the list", "Enter model ID manually"]) {
    // The JSON message selected the Configuration tab; the model buttons are on Basics.
    await openCreateTab(page, "basics");
    await page.getByRole("button", { name, exact: true }).click();
    assert.equal(await focusedId(page), "configuration-json");
    assert.equal(await json.inputValue(), overflow);
  }
  await json.fill(overflow.replace("-1e400", "-1.5e2"));
  await openCreateTab(page, "basics");
  await model.fill("gpt-5.4");
  await model.press("Tab");
  await nextFrames(page);
  const corrected: unknown = JSON.parse(await json.inputValue());
  assert.partialDeepStrictEqual(corrected, { metadata: { thresholds: [1, -150, 3] } });
  assert.equal(await jsonError.isHidden(), true);
  assert.equal(await normalFocus.evaluate((node) => node === document.activeElement), true);
  await openCreateTab(page, "configuration");
  await json.fill(template);
  await openCreateTab(page, "basics");
  await model.fill("gpt-4.1");
  await model.press("Tab");

  // A stray closing brace after the object is located (finding 1939).
  await openCreateTab(page, "configuration");
  await json.fill(`${template}}`);
  await page.getByRole("button", { name: "Create Agent" }).click();
  const lines = template.split("\n");
  await jsonError
    .getByText(
      `Invalid JSON at line ${lines.length}, column ${template.length - template.lastIndexOf("\n")}. Enter a valid JSON object.`,
      { exact: true },
    )
    .waitFor();

  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "Reset template", exact: true }).click();
  // The template, rebuilt (its keys may come back in another order).
  assert.deepEqual(JSON.parse(await json.inputValue()), JSON.parse(template));
  assert.equal(await jsonError.isHidden(), true);
  assert.equal(await json.getAttribute("aria-invalid"), null);

  // Submit from the end of the draft. The very next key should repair the earlier typo.
  const misplacedComma = template.replace(/^\s*\{/, "$&,");
  assert.notEqual(misplacedComma, template);
  const commaOffset = misplacedComma.indexOf(",");
  const create = page.getByRole("button", { name: "Create Agent", exact: true });
  const shortViewport = { width: 1024, height: 360 };
  const actions = "#create-agent-form ~ .form-actions";
  const repairVisible = {
    selection: [commaOffset, commaOffset],
    firstLineVisible: true,
    diagnosticVisible: true,
  };
  for (const [viewport, shrink] of [
    [originalViewport, false],
    [shortViewport, false],
    [originalViewport, true],
  ] as const) {
    await page.setViewportSize(viewport);
    await json.fill(misplacedComma);
    await json.press("Control+End");
    await create.press("Enter");
    await jsonError
      .getByText("Invalid JSON at line 1, column 2. Enter a valid JSON object.", { exact: true })
      .waitFor();
    assert.equal(await focusedId(page), "configuration-json");
    assert.equal(await json.inputValue(), misplacedComma);
    assert.deepEqual(
      await json.evaluate(jsonErrorVisibility, actions),
      repairVisible,
      `Create Agent shows the caret line and full diagnostic above its actions at ${viewport.width}×${viewport.height}`,
    );
    if (shrink) {
      // Resizing without touching the editor must leave the same repair visible and focused.
      await page.setViewportSize(shortViewport);
      await nextFrames(page);
      assert.equal(await focusedId(page), "configuration-json");
      assert.deepEqual(
        await json.evaluate(jsonErrorVisibility, actions),
        repairVisible,
        "Create Agent keeps the caret line and full diagnostic visible when the window shrinks",
      );
    }
    await page.keyboard.press("Delete");
    assert.equal(await json.inputValue(), template, "one Delete repairs the misplaced comma");
    assert.equal(await jsonError.isHidden(), true);
    assert.equal(await page.getByLabel("Agent name").inputValue(), "JSON feedback Agent");
  }
  await page.setViewportSize(originalViewport);

  // A range error preserves the user's selection, even on the last line of a long draft.
  const longDraft = overflow.trimEnd();
  await json.fill(longDraft);
  await json.press("Control+End");
  await page.keyboard.press("Shift+ArrowLeft");
  await create.press("Enter");
  for (const viewport of [originalViewport, shortViewport, { width: 320, height: 480 }]) {
    await page.setViewportSize(viewport);
    await nextFrames(page);
    assert.equal(await focusedId(page), "configuration-json");
    assert.equal((await json.evaluate(jsonErrorVisibility, actions)).diagnosticVisible, true);
    const end = await json.evaluate((node: HTMLTextAreaElement) => ({
      selection: [node.selectionStart, node.selectionEnd, node.selectionDirection],
      extent: node.scrollHeight - node.clientHeight,
      remaining: node.scrollHeight - node.scrollTop - node.clientHeight,
      lineHeight: Number.parseFloat(getComputedStyle(node).lineHeight),
    }));
    assert.deepEqual(end.selection, [longDraft.length - 1, longDraft.length, "backward"]);
    assert.ok(end.extent > 0, "the draft scrolls inside the editor");
    assert.ok(end.remaining < end.lineHeight, "the selected last line stays inside the editor");
  }
  await page.setViewportSize(originalViewport);

  // The selected model under the OpenAI prefix, which Codex does not run: the primary-model
  // mismatch, the most common one (finding 1951).
  const values = JSON.parse(template);
  const selected = values.agents.defaults.model;
  const primary = typeof selected === "string" ? selected : selected.primary;
  assert.equal(primary, "codex/gpt-4.1");
  values.agents.defaults.model = "openai/gpt-4.1";
  await json.fill(JSON.stringify(values, null, 2));
  await page.getByRole("button", { name: "Create Agent" }).click();
  await page
    .getByText(
      "Configuration must use the selected provider and model. Update the JSON or reset the template before saving.",
      { exact: true },
    )
    .waitFor();
  assert.equal(await focusedId(page), "configuration-json");

  values.agents.defaults.model = {
    primary,
    fallbacks: ["another-provider/model"],
  };
  await json.fill(JSON.stringify(values, null, 2));
  await page.getByRole("button", { name: "Create Agent" }).click();
  await page
    .getByText(
      "Fallback models must use the selected provider and execution mode. Update the Configuration JSON or reset the template before saving.",
      { exact: true },
    )
    .waitFor();
  assert.equal(await focusedId(page), "configuration-json");
});
