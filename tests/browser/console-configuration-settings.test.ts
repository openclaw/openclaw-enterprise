import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Page } from "playwright";

import { apiErrorResponse } from "../helpers/api-error-response.ts";
import { createReadyConsoleNamespace } from "../helpers/console-ready-namespace.ts";
import { responseTo } from "./console-action-helpers.ts";
import {
  asksBeforeUnload,
  detailUrl,
  fileBrowser,
  login,
  nativeValues,
  newPage,
} from "./console-agents-browser-helpers.ts";
import { directModelOptions } from "./console-agents-test-support.ts";
import {
  createAgentThroughForm,
  enterManualModel,
  openCreateTab,
} from "./console-agents-ui-test-support.ts";

// The Configuration tab's Settings view: a form generated from the runtime schema the controller
// serves, over the same document as the Configuration JSON editor. These tests read the real
// schema route and save through the real Configuration route of the in-memory controller.

// One Chromium for the file; each test still gets its own context.
const browser = fileBrowser();

const viewSwitch = (page: Page) => page.getByRole("group", { name: "Configuration editor" });
const viewButton = (page: Page, view: "Settings" | "JSON") =>
  viewSwitch(page).getByRole("button", { name: view, exact: true });
// The section select, and the text of the section it shows.
const sectionSelect = (page: Page) => page.getByRole("combobox", { name: "Section", exact: true });
const shownSection = (page: Page) => sectionSelect(page).locator("option:checked").textContent();
const settingRow = (page: Page, path: string) =>
  page.locator(`.configuration-row[data-path="${path}"]`);
const jsonEditor = (page: Page) => page.getByLabel("Configuration JSON", { exact: true });

// An Agent draft's Configuration tab, with `extra` settings beside the fixture's own.
async function openDraft(
  t: TestContext,
  name: string,
  extra: Record<string, unknown> = {},
  prepare?: (page: Page, namespaceId: string) => Promise<unknown>,
) {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, name);
  const values = { ...nativeValues("saved"), ...extra };
  const agent = await fixture.createAgent(namespace.id, `${name} Agent`, values);
  const configurationPath = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: { width: 1280, height: 900 } },
  });
  await prepare?.(page, namespace.id);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const saved = async (): Promise<unknown> =>
    (await fixture.request("GET", configurationPath)).data.values;
  return { fixture, namespace, agent, page, values, configurationPath, saved };
}

async function saveConfiguration(page: Page, origin: string, configurationPath: string) {
  const patched = responseTo(page, "PATCH", `${origin}${configurationPath}`);
  await page.getByRole("button", { name: "Save Configuration", exact: true }).click();
  assert.equal((await patched).status(), 200);
  await page.getByRole("status").filter({ hasText: "Configuration saved." }).waitFor();
}

test("a setting changed in Settings shows in the JSON and saves", async (t) => {
  const { fixture, page, values, configurationPath, saved } = await openDraft(t, "Settings edit");

  // The saved draft reads as a form. It opens on a section that sets something, and a dot marks
  // each such section: the fixture sets the default model, so Agents has one.
  // The first press reads the schema, then shows the form.
  await viewButton(page, "Settings").click();
  await sectionSelect(page).waitFor();
  assert.equal(await viewButton(page, "Settings").getAttribute("aria-pressed"), "true");
  assert.match((await shownSection(page)) ?? "", / •$/);
  assert.equal(
    await sectionSelect(page)
      .locator("option", { hasText: /^Agents •$/ })
      .count(),
    1,
  );
  assert.equal(
    await sectionSelect(page)
      .locator("option", { hasText: /^Logging$/ })
      .count(),
    1,
  );
  assert.equal(await page.getByRole("button", { name: "Save Configuration" }).count(), 0);

  // Edit Configuration opens the editor in the view last chosen, with the switch focused.
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  await page.getByRole("button", { name: "Save Configuration", exact: true }).waitFor();
  assert.equal(await viewButton(page, "Settings").getAttribute("aria-pressed"), "true");
  assert.equal(
    await viewButton(page, "Settings").evaluate(
      (button) => button === globalThis.document.activeElement,
    ),
    true,
  );
  assert.equal(await jsonEditor(page).isVisible(), false);

  // Search finds a setting in another section and opens that section on its row.
  const search = page.getByRole("combobox", { name: "Search settings", exact: true });
  await search.fill("log level");
  await page.getByRole("option", { name: /^Log Level in Logging/ }).click();
  const level = settingRow(page, "logging.level").getByRole("combobox");
  await level.waitFor();
  assert.equal(await shownSection(page), "Logging");
  await level.selectOption({ label: "debug" });
  await page
    .getByRole("status")
    .filter({ hasText: "Save or cancel these Configuration edits before deploying." })
    .waitFor();

  // The section now sets something, so its option gains the dot.
  await sectionSelect(page)
    .locator("option:checked", { hasText: /^Logging •$/ })
    .waitFor({
      state: "attached",
    });

  // The JSON view holds the same document, with the one change.
  await viewButton(page, "JSON").click();
  const expected = { ...values, logging: { level: "debug" } };
  assert.deepEqual(JSON.parse(await jsonEditor(page).inputValue()), expected);

  await saveConfiguration(page, fixture.origin, configurationPath);
  assert.deepEqual(await saved(), expected);
});

test("a JSON edit shows in Settings, and Reset removes the setting", async (t) => {
  const { fixture, page, values, configurationPath, saved } = await openDraft(t, "Settings reset", {
    diagnostics: { flags: ["alpha"] },
    transcripts: { autoStart: [{ providerId: "meet" }] },
    session: { resetByChannel: { slack: { mode: "idle" } } },
  });
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  await jsonEditor(page).fill(JSON.stringify({ ...values, logging: { level: "warn" } }));

  // JSON the form cannot read keeps the JSON view and says why.
  const draft = await jsonEditor(page).inputValue();
  await jsonEditor(page).fill("{");
  await viewButton(page, "Settings").click();
  await page
    .getByText("Correct the Configuration JSON before you switch to Settings.", { exact: true })
    .waitFor();
  assert.equal(await viewButton(page, "JSON").getAttribute("aria-pressed"), "true");
  await jsonEditor(page).fill(draft);

  // Settings shows the edited value in its section, which the select reaches.
  await viewButton(page, "Settings").click();
  await sectionSelect(page).selectOption({ label: "Logging •" });
  const level = settingRow(page, "logging.level").getByRole("combobox");
  assert.equal(await level.evaluate((select: HTMLSelectElement) => select.value), "3");
  assert.equal(await level.locator("option:checked").textContent(), "warn");

  // Reset removes the setting, and the group it emptied, from the document.
  await page.getByRole("button", { name: "Reset Log Level to default", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "No Configuration changes to save." }).waitFor();
  await viewButton(page, "JSON").click();
  assert.deepEqual(JSON.parse(await jsonEditor(page).inputValue()), values);

  // The last item removed leaves an empty list, an empty list of objects, or no entries. The
  // runtime can read an empty list otherwise than no list (no skills, not every skill), so only
  // Reset removes the setting.
  await viewButton(page, "Settings").click();
  const search = page.getByRole("combobox", { name: "Search settings", exact: true });
  for (const [path, row, remove] of [
    ["diagnostics.flags", "diagnostics.flags", "Remove alpha"],
    ["transcripts.autoStart", "transcripts.autoStart.0", "Remove meet"],
    ["session.resetByChannel", "session.resetByChannel.slack", "Remove slack"],
  ] as const) {
    await search.fill(path);
    await search.press("Enter");
    await settingRow(page, row).getByRole("button", { name: remove, exact: true }).click();
    await settingRow(page, row).getByRole("button", { name: remove, exact: true }).waitFor({
      state: "detached",
    });
  }
  const emptied = {
    diagnostics: { flags: [] },
    transcripts: { autoStart: [] },
    session: { resetByChannel: {} },
  };
  assert.deepEqual(JSON.parse(await jsonEditor(page).inputValue()), { ...values, ...emptied });
  // The emptied list says that it is set, and has Reset.
  await search.fill("diagnostics.flags");
  await search.press("Enter");
  await settingRow(page, "diagnostics.flags").getByPlaceholder("Empty. Add a value…").waitFor();
  await settingRow(page, "diagnostics.flags")
    .getByRole("button", { name: /^Reset .* to default$/ })
    .waitFor();

  // A text setting saves as text, with the emptied lists.
  await search.fill("ack reaction emoji");
  await search.press("Enter");
  const reaction = settingRow(page, "messages.ackReaction").getByRole("textbox");
  await reaction.fill("eyes");
  await reaction.press("Tab");
  await saveConfiguration(page, fixture.origin, configurationPath);
  assert.deepEqual(await saved(), { ...values, ...emptied, messages: { ackReaction: "eyes" } });
});

test("a search with no match says so and changes nothing", async (t) => {
  const { page } = await openDraft(t, "Settings search");
  await viewButton(page, "Settings").click();
  const search = page.getByRole("combobox", { name: "Search settings", exact: true });
  await search.fill("no such setting anywhere");
  await page.getByText("No settings match.", { exact: true }).waitFor();
  assert.equal(await search.getAttribute("aria-expanded"), "false");
  assert.equal(await page.getByRole("listbox").getByRole("option").count(), 0);
  // Escape closes the list and keeps the page.
  await search.press("Escape");
  assert.equal(await page.getByText("No settings match.", { exact: true }).isVisible(), false);
  assert.equal(await viewButton(page, "Settings").getAttribute("aria-pressed"), "true");
});

test("keys the schema does not have are named, kept by a Settings edit, and saved", async (t) => {
  // OCC does not check Configuration values against the runtime schema, so a document can hold
  // a key this runtime does not know. The form has no row for it and must not drop it.
  // The keys can sit in a group, in a named entry, or in an item of a list.
  const unknown = {
    futureSection: { keep: true },
    logging: { futureKnob: 7 },
    session: { resetByChannel: { slack: { mode: "idle", futureKnob: 1 } } },
    transcripts: { autoStart: [{ providerId: "meet", futureKnob: 2 }] },
    // Text with a line break, which a one-line text box would drop.
    memory: { search: { queryInstruction: "prefix\nsuffix" } },
  };
  const { fixture, page, values, configurationPath, saved } = await openDraft(
    t,
    "Settings unknown",
    unknown,
  );
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  await viewButton(page, "Settings").click();
  await page
    .getByText(
      "4 settings are not in this runtime's schema: futureSection, logging.futureKnob, session.resetByChannel.slack.futureKnob and 1 more. Edit them in JSON.",
    )
    .waitFor();

  // Open JSON shows the document that holds them, with the editor focused.
  await page.getByRole("button", { name: "Open JSON", exact: true }).click();
  assert.equal(await viewButton(page, "JSON").getAttribute("aria-pressed"), "true");
  assert.equal(
    await jsonEditor(page).evaluate((editor) => editor === globalThis.document.activeElement),
    true,
  );
  assert.deepEqual(JSON.parse(await jsonEditor(page).inputValue()), values);

  // A Settings edit beside an unknown key keeps it, and the save sends both.
  await viewButton(page, "Settings").click();
  const search = page.getByRole("combobox", { name: "Search settings", exact: true });
  // Text with a line break has no text box, which would write it back on one line. The save
  // below sends it as it was.
  await search.fill("memory.search.queryInstruction");
  await search.press("Enter");
  const instruction = settingRow(page, "memory.search.queryInstruction");
  await instruction.getByRole("button", { name: /^Edit in JSON: / }).waitFor();
  assert.equal(await instruction.locator("input, textarea").count(), 0);
  await search.fill("log level");
  await search.press("Enter");
  await settingRow(page, "logging.level").getByRole("combobox").selectOption({ label: "error" });
  await saveConfiguration(page, fixture.origin, configurationPath);
  assert.deepEqual(await saved(), {
    ...values,
    logging: { futureKnob: 7, level: "error" },
  });
});

test("Settings and Save keep the original JSON when a number would change", async (t) => {
  const { fixture, page, values, configurationPath, saved } = await openDraft(t, "Numeric draft");
  let patches = 0;
  page.on("request", (request) => {
    if (request.method() === "PATCH" && request.url() === fixture.origin + configurationPath) {
      patches += 1;
    }
  });
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  const editor = jsonEditor(page);
  const draft = (token: string) =>
    JSON.stringify(values).replace(/^\{/, `{"futureSection":{"amount":${token}},`);
  for (const [token, message] of [
    ["9007199254740993", /would be rounded/],
    ["1e-400", /saved as zero/],
    ["1e400", /Use a number closer to zero/],
  ] as const) {
    const text = draft(token);
    await editor.fill(text);
    await viewButton(page, "Settings").click();
    await page.locator("#configuration-json-error").getByText(message).waitFor();
    assert.equal(await viewButton(page, "JSON").getAttribute("aria-pressed"), "true");
    assert.equal(await editor.inputValue(), text);
    // Save must catch the number even without switching views.
    await editor.fill(text + "\n");
    assert.equal(await page.locator("#configuration-json-error").isHidden(), true);
    await page.getByRole("button", { name: "Save Configuration", exact: true }).click();
    await page.locator("#configuration-json-error").getByText(message).waitFor();
    assert.equal(await editor.inputValue(), text + "\n");
    assert.equal(patches, 0);
    assert.deepEqual(await saved(), values);
  }
  // A draft too deep for the form to rewrite must also stay in JSON.
  const deep = draft("[".repeat(20_000) + "0.125" + "]".repeat(20_000));
  await editor.fill(deep);
  await viewButton(page, "Settings").click();
  await page
    .getByText("Correct the Configuration JSON before you switch to Settings.", { exact: true })
    .waitFor();
  assert.equal(await editor.inputValue(), deep);

  // Only the last amount survives parsing. Settings and Save must agree.
  await editor.fill(draft('1e400,"amount":9.50e-2'));
  await viewButton(page, "Settings").click();
  const search = page.getByRole("combobox", { name: "Search settings", exact: true });
  await search.fill("ack reaction emoji");
  await search.press("Enter");
  await settingRow(page, "messages.ackReaction").getByRole("textbox").fill("eyes");
  await saveConfiguration(page, fixture.origin, configurationPath);
  assert.equal(patches, 1);
  assert.deepEqual(await saved(), {
    ...values,
    futureSection: { amount: 0.095 },
    messages: { ackReaction: "eyes" },
  });
});

test("Save ignores numbers in a superseded Configuration object", async (t) => {
  const { fixture, page, values, configurationPath, saved } = await openDraft(t, "Last value");
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  const draft = JSON.stringify(values).replace(
    /^\{/,
    '{"extra":{"n":[1e-400,9007199254740993]},"extra":{"n":2},',
  );
  await jsonEditor(page).fill(draft);
  await saveConfiguration(page, fixture.origin, configurationPath);
  assert.deepEqual(await saved(), { ...values, extra: { n: 2 } });
});

test("a refused schema read leaves the JSON editor, which still saves", async (t) => {
  let schemaReads = 0;
  const { fixture, page, values, configurationPath, saved } = await openDraft(
    t,
    "Settings refused",
    {},
    (routed, namespaceId) =>
      routed.route(`**/namespaces/${namespaceId}/agents/configuration-schema`, async (route) => {
        schemaReads += 1;
        await route.fulfill(
          apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Refused for this test."),
        );
      }),
  );
  const edit = page.getByRole("button", { name: "Edit Configuration", exact: true });
  await edit.waitFor();
  await page.getByText("View native Configuration", { exact: true }).waitFor();
  // The schema is about 2 MB. A reader of the JSON does not download it.
  assert.equal(schemaReads, 0);

  // The reader selects Settings and the read fails: a line says so, and the JSON stays.
  const unreadable = page.getByRole("status").filter({
    hasText: "The Console cannot read the runtime schema. Select Settings to try again.",
  });
  await viewButton(page, "Settings").click();
  await unreadable.waitFor();
  assert.equal(schemaReads, 1);
  assert.equal(await viewButton(page, "JSON").getAttribute("aria-pressed"), "true");
  assert.equal(await page.getByRole("combobox", { name: "Search settings" }).count(), 0);
  // The next press reads again.
  const again = page.waitForResponse((response) =>
    response.url().endsWith("/agents/configuration-schema"),
  );
  await viewButton(page, "Settings").click();
  await again;
  assert.equal(schemaReads, 2);

  await edit.click();
  await viewButton(page, "Settings").click();
  await unreadable.waitFor();
  assert.equal(await jsonEditor(page).isVisible(), true);
  const expected = { ...values, logging: { level: "debug" } };
  await jsonEditor(page).fill(JSON.stringify(expected));
  await saveConfiguration(page, fixture.origin, configurationPath);
  assert.deepEqual(await saved(), expected);
});

test("Edit current Configuration opens the draft in the Settings view a reader chose", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Settings current");
  const agent = await fixture.createAgent(namespace.id, "Settings Current", nativeValues("saved"));
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: { width: 1280, height: 800 } },
  });
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration").href,
  );
  // A deployed version reads as a form too, with nothing to edit.
  await viewButton(page, "Settings").click();
  await sectionSelect(page).waitFor();
  assert.equal(await page.getByRole("button", { name: /^Reset / }).count(), 0);

  await page.getByRole("button", { name: "Edit current Configuration", exact: true }).click();
  await page.waitForURL(/revision=draft/);
  await page.getByRole("button", { name: "Save Configuration", exact: true }).waitFor();
  // The JSON is hidden, so the pressed switch takes focus and the Settings card comes into view
  // under the draft's notice.
  await page.waitForFunction(() => {
    const active = globalThis.document.activeElement;
    const notice = globalThis.document.querySelector(".version-selection-notice");
    const card = active?.closest(".configuration-document");
    if (active?.getAttribute("aria-pressed") !== "true" || !notice || !card) {
      return false;
    }
    const shown = notice.getBoundingClientRect();
    const top = card.getBoundingClientRect().top;
    return shown.top >= 0 && top > shown.bottom && top + 80 <= globalThis.innerHeight;
  });
  assert.equal(await viewButton(page, "Settings").getAttribute("aria-pressed"), "true");
  assert.equal(await jsonEditor(page).isVisible(), false);
});

test("text typed in a setting is unsaved work before the setting loses focus", async (t) => {
  const { page, values } = await openDraft(t, "Settings typing");
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  await viewButton(page, "Settings").click();
  const search = page.getByRole("combobox", { name: "Search settings", exact: true });
  await search.fill("ack reaction emoji");
  await search.press("Enter");
  const reaction = settingRow(page, "messages.ackReaction").getByRole("textbox");
  await reaction.waitFor();
  // The open, unchanged editor is no unsaved work: a reload does not ask.
  assert.equal(await asksBeforeUnload(page), false);

  // The reader types and stays in the box. The draft that a reload would lose is the
  // Configuration JSON, so the typed text is in it at once and a reload asks first.
  const typing = await reaction.elementHandle();
  await reaction.pressSequentially("eyes");
  assert.deepEqual(JSON.parse(await jsonEditor(page).inputValue()), {
    ...values,
    messages: { ackReaction: "eyes" },
  });
  assert.equal(await asksBeforeUnload(page), true);
  // The box being typed in is the same one, with the caret where the reader left it.
  assert.equal(
    await page.evaluate((box) => box === globalThis.document.activeElement, typing),
    true,
  );
  await reaction.pressSequentially("!");
  assert.equal(await reaction.inputValue(), "eyes!");

  // An emptied box is an empty string, which this setting uses to turn the reaction off. The
  // runtime's default comes back with Reset, which removes the setting.
  await reaction.fill("");
  await reaction.press("Tab");
  assert.deepEqual(JSON.parse(await jsonEditor(page).inputValue()), {
    ...values,
    messages: { ackReaction: "" },
  });
  // The rows are drawn again after the edit; the box then says that it is empty, not default.
  await settingRow(page, "messages.ackReaction")
    .getByPlaceholder("Empty", { exact: true })
    .waitFor();
  // The rows are drawn again a moment after Reset. A reader who has gone to the search by then
  // keeps their place: the redraw does not take focus back to the row.
  const reset = page.getByRole("button", {
    name: "Reset Ack Reaction Emoji to default",
    exact: true,
  });
  await reset.evaluate((button: HTMLElement) => {
    button.click();
    globalThis.document
      .querySelector<HTMLElement>('[role="combobox"][aria-label="Search settings"]')
      ?.focus();
  });
  await reset.waitFor({ state: "detached" });
  await page.getByRole("status").filter({ hasText: "No Configuration changes to save." }).waitFor();
  assert.deepEqual(JSON.parse(await jsonEditor(page).inputValue()), values);
  assert.equal(await search.evaluate((box) => box === globalThis.document.activeElement), true);

  // Text that the schema requires a character of has no empty value: an emptied box is unset.
  await search.fill("node worker run container image");
  await search.press("Enter");
  const image = settingRow(page, "nodeHost.workerRuns.containerImage").getByRole("textbox");
  await image.fill("example.test/worker:1");
  await image.fill("");
  await image.press("Tab");
  assert.deepEqual(JSON.parse(await jsonEditor(page).inputValue()), values);

  // The same holds for text with a pattern that "" does not match (a color), and for a
  // credential: an empty one is never a value to keep.
  for (const [path, text] of [
    ["ui.seamColor", "#ff0000"],
    ["gateway.auth.token", "made-up-test-token"],
  ] as const) {
    await search.fill(path);
    await search.press("Enter");
    const box = settingRow(page, path).locator("input");
    await box.fill(text);
    assert.equal(await asksBeforeUnload(page), true);
    await box.fill("");
    await box.press("Tab");
    assert.deepEqual(JSON.parse(await jsonEditor(page).inputValue()), values, path);
  }
});

test("Settings keeps what a reader typed when the next click changes the same list", async (t) => {
  const { page, values } = await openDraft(t, "Settings typed", {
    diagnostics: { flags: ["alpha"] },
    // The port comes first in its group.
    gateway: { port: 18789, ...(nativeValues("saved").gateway as object) },
  });
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  const draft = await jsonEditor(page).inputValue();
  await viewButton(page, "Settings").click();
  const search = page.getByRole("combobox", { name: "Search settings", exact: true });

  // An emptied number box unsets the setting at once, so a reload asks first. A number that the
  // reader then types again keeps its place in the JSON: the draft is the same text and a
  // reload does not ask.
  await search.fill("gateway.port");
  await search.press("Enter");
  const port = settingRow(page, "gateway.port").getByRole("spinbutton");
  await port.fill("");
  assert.equal("port" in JSON.parse(await jsonEditor(page).inputValue()).gateway, false);
  assert.equal(await asksBeforeUnload(page), true);
  await port.pressSequentially("18789");
  // Leaving the box draws the rows again, after a timer. The next steps type in the new box, so
  // they wait until the old one is gone.
  const typedIn = await port.elementHandle();
  await port.press("Tab");
  await page.waitForFunction((box) => !box?.isConnected, typedIn);
  assert.equal(await jsonEditor(page).inputValue(), draft);
  assert.equal(await asksBeforeUnload(page), false);

  // Text that is no number ("7e") leaves the setting as it was, not at the 7 typed before it.
  const portValue = async (): Promise<unknown> =>
    JSON.parse(await jsonEditor(page).inputValue()).gateway.port;
  await port.press("ControlOrMeta+a");
  await port.pressSequentially("7");
  assert.equal(await portValue(), 7);
  await port.pressSequentially("e");
  assert.equal(await portValue(), 18789);
  await port.fill("18789");
  await port.press("Tab");
  assert.equal(await jsonEditor(page).inputValue(), draft);

  await search.fill("diagnostics flags");
  await search.press("Enter");

  // The typed flag commits as its box loses focus to the click on Remove. The click then
  // removes "alpha" from the list that has the new flag, not from the list as it was drawn.
  const flags = settingRow(page, "diagnostics.flags");
  // A press waits on the document for its release. Once it ends, no listener is left there to
  // keep the form after the reader closes it.
  const cdp = await page.context().newCDPSession(page);
  const { result: documentHandle } = await cdp.send("Runtime.evaluate", { expression: "document" });
  const pressListeners = async () =>
    (
      await cdp.send("DOMDebugger.getEventListeners", { objectId: documentHandle.objectId ?? "" })
    ).listeners.filter(({ type }) => type === "pointerup" || type === "pointercancel").length;
  const listenersBefore = await pressListeners();
  await flags.locator("input").pressSequentially("beta");
  await flags.getByRole("button", { name: "Remove alpha", exact: true }).click();
  await flags.getByRole("button", { name: "Remove beta", exact: true }).waitFor();
  assert.equal(await pressListeners(), listenersBefore);
  // A list can repeat a value, as a list of arguments does: the same text adds a second item.
  await flags.locator("input").fill("beta");
  await flags.locator("input").press("Enter");
  await flags.getByRole("button", { name: "Remove beta", exact: true }).nth(1).waitFor();
  // A third value moves the list into the opened row. Its text box is then named for the
  // setting, as the row's label names the box of a short list.
  await flags.locator("input").fill("gamma");
  await flags.locator("input").press("Enter");
  const listName = (await flags.locator(".configuration-row-toggle").first().textContent()) ?? "";
  assert.notEqual(listName, "");
  // The box offers the schema's values, so its role is combobox.
  const opened = flags.getByRole("combobox", { name: listName, exact: true });
  // An item keeps the spaces around it, and an item of one space is kept, as an argument can
  // need. Only an empty box adds nothing.
  for (const item of ["  keep me  ", " ", ""]) {
    await opened.fill(item);
    await opened.press("Enter");
  }
  await flags.getByRole("button", { name: "Remove gamma", exact: true }).click();
  await flags.getByRole("button", { name: "Remove gamma", exact: true }).waitFor({
    state: "detached",
  });
  await viewButton(page, "JSON").click();
  assert.deepEqual(JSON.parse(await jsonEditor(page).inputValue()), {
    ...values,
    diagnostics: { flags: ["beta", "beta", "  keep me  ", " "] },
  });

  // A setting that takes text or a number keeps digits as text when a number would not read
  // back the same: a long ID, or a value with a leading zero.
  await viewButton(page, "Settings").click();
  await search.fill("automations default delivery thread");
  await search.press("Enter");
  const thread = settingRow(page, "cron.delivery.threadId").getByRole("textbox");
  const typed = async (text: string): Promise<unknown> => {
    await thread.fill(text);
    await thread.press("Tab");
    await viewButton(page, "JSON").click();
    const document = JSON.parse(await jsonEditor(page).inputValue());
    await viewButton(page, "Settings").click();
    return document.cron.delivery.threadId;
  };
  assert.equal(await typed("1234567890123456789"), "1234567890123456789");
  assert.equal(await typed("007"), "007");
  assert.equal(await typed("42"), 42);
  // Text keeps the spaces around it, as an MCP server's environment value can need.
  assert.equal(await typed("  keep me  "), "  keep me  ");

  // An entry can take a name that every object inherits, such as "constructor". "__proto__"
  // cannot be a key that an assignment adds, so the form refuses it.
  await search.fill("auth.profiles");
  await search.press("Enter");
  const profiles = settingRow(page, "auth.profiles");
  const addEntry = async (name: string) => {
    await profiles.getByRole("button", { name: /^Add to / }).click();
    const box = profiles.getByRole("textbox", { name: /entry name$/ });
    await box.fill(name);
    await box.press("Enter");
  };
  await addEntry("constructor");
  await settingRow(page, "auth.profiles.constructor").waitFor();
  await addEntry("__proto__");
  await profiles.getByText("Enter another name.", { exact: true }).waitFor();
  assert.deepEqual(Object.keys(JSON.parse(await jsonEditor(page).inputValue()).auth.profiles), [
    "constructor",
  ]);
});

test("a setting with no form control sends the reader to the JSON, and the form keeps its value", async (t) => {
  // The form has the controls of OpenClaw's own Control UI. tools.github is one of two kinds of
  // object, and the Gateway token here is a Secret reference: neither has a control.
  const github = { profileId: "profile-v1", gitAuthor: { name: "Agent" } };
  const token = { source: "env", provider: "default", id: "GATEWAY_TOKEN" };
  const { page, values } = await openDraft(t, "Settings structured", { tools: { github } });
  const document = {
    ...values,
    gateway: { ...(values.gateway as object), auth: { token }, port: "18789" },
    tools: { github },
    // Text where named entries belong, and an object where a list belongs.
    session: { resetByChannel: "all" },
    diagnostics: { flags: { verbose: true } },
    // Text where a whole section belongs.
    talk: "keep-me",
  };
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  await jsonEditor(page).fill(JSON.stringify(document));
  await viewButton(page, "Settings").click();
  const search = page.getByRole("combobox", { name: "Search settings", exact: true });

  // A text setting that holds an object offers no text box, which would replace the object.
  await search.fill("gateway token");
  await search.press("Enter");
  const tokenRow = settingRow(page, "gateway.auth.token");
  await tokenRow.getByRole("button", { name: "Edit in JSON: Token", exact: true }).waitFor();
  assert.equal(await tokenRow.getByRole("textbox").count(), 0);
  // Nor does a number that holds text offer a number box, which would show it as empty.
  await search.fill("gateway.port");
  await search.press("Enter");
  const portRow = settingRow(page, "gateway.port");
  await portRow.getByRole("button", { name: /^Edit in JSON: / }).waitFor();
  assert.equal(await portRow.getByRole("spinbutton").count(), 0);
  // Nor do named entries or a list that hold another shape offer Add, which would replace it.
  for (const path of ["session.resetByChannel", "diagnostics.flags"]) {
    await search.fill(path);
    await search.press("Enter");
    const row = settingRow(page, path);
    await row.getByRole("button", { name: /^Edit in JSON: / }).waitFor();
    assert.equal(await row.getByRole("button", { name: /^Add to / }).count(), 0, path);
    assert.equal(await row.locator("input").count(), 0, path);
  }

  // A section that holds another shape shows it as one row. Its settings, which would replace
  // it, are not offered.
  await sectionSelect(page).selectOption("talk");
  await settingRow(page, "talk")
    .getByRole("button", { name: /^Edit in JSON: / })
    .waitFor();
  assert.equal(await page.locator(".configuration-settings-list .configuration-row").count(), 1);

  // Another change in the form keeps both values.
  await search.fill("log level");
  await search.press("Enter");
  await settingRow(page, "logging.level").getByRole("combobox").selectOption({ label: "debug" });

  await search.fill("github cli identity");
  await search.press("Enter");
  await settingRow(page, "tools.github")
    .getByRole("button", { name: /^Edit in JSON: / })
    .click();
  assert.equal(await viewButton(page, "JSON").getAttribute("aria-pressed"), "true");
  assert.equal(
    await jsonEditor(page).evaluate((editor) => editor === globalThis.document.activeElement),
    true,
  );
  assert.deepEqual(JSON.parse(await jsonEditor(page).inputValue()), {
    ...document,
    logging: { level: "debug" },
  });
  // The form sent the reader to the JSON for one setting. That is no choice of view: the next
  // view, here the saved document after Cancel, shows Settings again.
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await sectionSelect(page).waitFor();
  assert.equal(await viewButton(page, "Settings").getAttribute("aria-pressed"), "true");
});

// Create Agent shows the same views over its Configuration JSON, inside the form. Each test
// completes Basics first, so that Create Agent and an Enter that submitted the form reach the
// Configuration.
async function openCreate(t: TestContext, name: string) {
  // Create offers a new model credential only where the Installation can deliver it.
  const { fixture, namespace } = await createReadyConsoleNamespace(t, name, directModelOptions);
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: { width: 1280, height: 900 } },
  });
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.locator("#create-agent-form").waitFor();
  // A Harness change clears the model credential, so choose the Harness first.
  await page.getByLabel("Harness", { exact: true }).selectOption("openclaw");
  await enterManualModel(page, "settings-create-model-key", "gpt-5.1");
  await page.getByLabel("Agent name").fill(`${name} Agent`);
  await openCreateTab(page, "configuration");
  let creates = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/agents(\/provision)?$/.test(request.url())) {
      creates += 1;
    }
  });
  return { fixture, namespace, page, creates: () => creates };
}

test("Create Agent saves a setting from Settings, and Enter in a setting does not create the Agent", async (t) => {
  const { fixture, namespace, page, creates } = await openCreate(t, "Settings create");
  const template: unknown = JSON.parse(await jsonEditor(page).inputValue());
  assert.ok(typeof template === "object" && template !== null);

  await viewButton(page, "Settings").click();
  const search = page.getByRole("combobox", { name: "Search settings", exact: true });
  await search.waitFor();
  assert.equal(await jsonEditor(page).isVisible(), false);
  await search.fill("ack reaction emoji");
  await search.press("Enter");
  const reaction = settingRow(page, "messages.ackReaction").getByRole("textbox");
  await reaction.fill("eyes");
  // Text typed in a setting is an edit of the form before the setting loses focus.
  assert.equal(await asksBeforeUnload(page), true);
  // The form is complete, so an Enter that submitted it would create the Agent. Enter changes
  // the setting, as on the Agent page.
  await reaction.press("Enter");
  await page.getByRole("button", { name: /^Reset .* to default$/ }).waitFor();
  assert.equal(
    await page.locator("#create-tab-configuration").getAttribute("aria-selected"),
    "true",
  );
  await viewButton(page, "JSON").click();
  const expected = { ...template, messages: { ackReaction: "eyes" } };
  assert.deepEqual(JSON.parse(await jsonEditor(page).inputValue()), expected);
  assert.equal(creates(), 0);

  // Create Agent sends the document the Settings view wrote.
  await viewButton(page, "Settings").click();
  const created = await createAgentThroughForm(page, fixture, namespace.id);
  assert.equal(creates(), 1);
  const saved = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${created.configurationId}`,
  );
  assert.partialDeepStrictEqual(saved.data.values, { messages: { ackReaction: "eyes" } });
});

test("Create Agent Settings counts as an edit, follows Reset template, and gives way to a Configuration JSON error", async (t) => {
  const { page, creates } = await openCreate(t, "Settings follow");

  await viewButton(page, "Settings").click();
  const search = page.getByRole("combobox", { name: "Search settings", exact: true });
  await search.fill("log level");
  await search.press("Enter");
  const level = settingRow(page, "logging.level").getByRole("combobox");
  await level.selectOption({ label: "debug" });
  const reset = page.getByRole("button", { name: "Reset Log Level to default", exact: true });
  await reset.waitFor();

  // A change made in Settings is an edit of the form, so Reset template asks first. It then
  // writes the JSON from the form: Settings stays, and shows the template.
  let asked = "";
  page.once("dialog", (dialog) => {
    asked = dialog.message();
    void dialog.accept();
  });
  await page.getByRole("button", { name: "Reset template", exact: true }).click();
  await reset.waitFor({ state: "detached" });
  assert.equal(asked, "Discard your edited launch settings?");
  assert.equal(await viewButton(page, "Settings").getAttribute("aria-pressed"), "true");
  const template = await jsonEditor(page).inputValue();
  assert.equal("logging" in JSON.parse(template), false);

  // A number JSON cannot hold is valid syntax, but Settings would write it back as null. The
  // JSON view stays and says why.
  await viewButton(page, "JSON").click();
  await jsonEditor(page).fill(template.replace(/^\s*\{/, '{"metadata":{"thresholds":[1,1e400]},'));
  await viewButton(page, "Settings").click();
  await page.getByText(/Use a number closer to zero/).waitFor();
  assert.equal(await viewButton(page, "JSON").getAttribute("aria-pressed"), "true");

  const tiny = template.replace(/^\s*\{/, '{"futureSection":{"ratio":-1e-400},');
  await jsonEditor(page).fill(tiny);
  await viewButton(page, "Settings").click();
  await page.getByText(/saved as zero/).waitFor();
  assert.equal(await viewButton(page, "JSON").getAttribute("aria-pressed"), "true");
  assert.equal(await jsonEditor(page).inputValue(), tiny);

  // The form reports a model list it cannot merge under the Configuration JSON. From Settings,
  // that selects the Configuration tab and the JSON view, with the editor focused.
  const unmergeable = JSON.parse(template);
  unmergeable.models = { providers: { openai: { models: "gpt-5.1" } } };
  await jsonEditor(page).fill(JSON.stringify(unmergeable, null, 2));
  await viewButton(page, "Settings").click();
  assert.equal(await jsonEditor(page).isVisible(), false);
  await openCreateTab(page, "basics");
  const model = page.getByLabel("Model ID", { exact: true });
  await model.fill("gpt-5.2");
  await model.press("Tab");
  await page
    .locator("#configuration-json-error")
    .getByText(/^Set models\.providers\.openai\.models to an array of model objects/)
    .waitFor();
  assert.equal(
    await page.locator("#create-tab-configuration").getAttribute("aria-selected"),
    "true",
  );
  assert.equal(await viewButton(page, "JSON").getAttribute("aria-pressed"), "true");
  assert.equal(
    await jsonEditor(page).evaluate((editor) => editor === globalThis.document.activeElement),
    true,
  );
  assert.equal(creates(), 0);
});
