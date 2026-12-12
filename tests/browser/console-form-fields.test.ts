import {
  openAdvancedSettings,
  waitForCreateFormReads,
  useDefaultPreset,
} from "./console-agents-ui-test-support.ts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Locator, Page } from "playwright";

import { apiErrorResponse } from "../helpers/api-error-response.ts";
import { createConsoleAppFixture as createBaseConsoleAppFixture } from "../helpers/console-app.mjs";
import { createReadyConsoleNamespace } from "../helpers/console-ready-namespace.ts";
import {
  apiRequests,
  consoleViewports,
  countInvalidEvents,
  detailUrl,
  fileBrowser,
  focusedId,
  holdRequests,
  login,
  nativeValues,
  newPage,
  nonAuthWriteRequests,
  shippedPreset,
} from "./console-agents-browser-helpers.ts";
import {
  directModelOptions,
  routeInstallationWithoutProvisioning,
} from "./console-agents-test-support.ts";

// Form fields share one pattern (UX plan C3): a label, the control, its error, then its help.
// The console checks required fields itself, so the browser's transient bubble never shows; it
// writes a persistent error under each field, links it with aria-describedby and aria-invalid,
// and moves focus to the first field to fix.

const browser = fileBrowser();

const defaultCodexPreset = await shippedPreset("default-codex");
const standardCodexPreset = await shippedPreset("standard-codex");
// The app options of every test here: the default Codex Preset.
const presets = { defaultPresets: [defaultCodexPreset] };
const modelPresets = { ...presets, ...directModelOptions };
const createConsoleAppFixture = (t: TestContext, options = {}) =>
  createBaseConsoleAppFixture(t, { ...presets, ...options });

function presetId(preset: unknown) {
  assert.ok(
    typeof preset === "object" && preset && "id" in preset && typeof preset.id === "string",
    "created Preset has an ID",
  );
  return preset.id;
}

// A control's accessible name and description as Chromium's accessibility tree computes them,
// which is what a screen reader announces on focus.
async function accessible(page: Page, locator: Locator) {
  await locator.evaluate((node) => node.setAttribute("data-ax-probe", ""));
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
    const { nodeId } = await cdp.send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector: "[data-ax-probe]",
    });
    const { nodes } = await cdp.send("Accessibility.getPartialAXTree", {
      nodeId,
      fetchRelatives: false,
    });
    const [node] = nodes;
    assert.ok(node, "Chromium exposes the field in its accessibility tree");
    return {
      name: node.name?.value ?? "",
      description: node.description?.value ?? "",
      invalid: node.properties?.find((property) => property.name === "invalid")?.value?.value,
    };
  } finally {
    await cdp.detach();
    await locator.evaluate((node) => node.removeAttribute("data-ax-probe"));
  }
}

// The field's error sits under its control (or the control's wrapper), inside the same field,
// and reads in the danger colour.
const errorPlacement = (control: Locator) =>
  control.evaluate((node) => {
    const error = globalThis.document.getElementById(`${node.id}-error`);
    if (!error || error.hidden) {
      return null;
    }
    const field = node.closest(".field, .form-field, .channel-field");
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
    };
  });

async function assertFieldError(
  page: Page,
  control: Locator,
  { name, error, help }: { name: string; error: string; help?: string },
) {
  const shown = await accessible(page, control);
  assert.equal(shown.name, name, `${name}: accessible name`);
  assert.equal(shown.invalid, "true", `${name}: aria-invalid`);
  assert.ok(shown.description.includes(error), `${name}: described by "${shown.description}"`);
  if (help) {
    assert.ok(shown.description.includes(help), `${name}: described by its help`);
  }
  const placement = await errorPlacement(control);
  assert.deepEqual(placement, { text: error, inField: true, below: true, danger: true }, name);
}

// The Create Agent form's fields: one console with the default Codex Preset, a Namespace for each
// case.
test("Create Agent form fields", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();

  for (const viewport of consoleViewports) {
    await t.test(
      `Use Preset checks its variables without the browser bubble at ${viewport.width}px`,
      async (t) => {
        const namespace = await fixture.createNamespace(`Preset fields ${viewport.width}`, {
          ready: true,
        });
        const preset = await fixture.request("POST", `/namespaces/${namespace.id}/presets`, {
          body: standardCodexPreset,
        });
        assert.equal(preset.status, 201, JSON.stringify(preset.body));
        const { page } = await newPage(t, fixture, { browser, context: { viewport } });
        const invalidEvents = await countInvalidEvents(page);
        await routeInstallationWithoutProvisioning(page, fixture);
        await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
        const selector = page.getByLabel("Preset", { exact: true });
        await selector.selectOption(presetId(preset.data));
        const name = page.getByLabel("Name", { exact: true });
        const model = page.locator(".create-preset").getByLabel("Model", { exact: true });
        await name.waitFor();
        // A single-line value is an input, not a resizable textarea.
        assert.equal(await name.evaluate((node) => node.tagName), "INPUT");
        // The Preset select has the shared input chrome and control height.
        const chrome = await selector.evaluate((node) => {
          const probe = globalThis.document.createElement("span");
          probe.style.color = "var(--color-border-strong)";
          globalThis.document.body.append(probe);
          const strong = globalThis.getComputedStyle(probe).color;
          probe.remove();
          const style = globalThis.getComputedStyle(node);
          return {
            edge: style.borderTopWidth === "1px" && style.borderTopColor === strong,
            height: Math.round(node.getBoundingClientRect().height),
          };
        });
        const inputHeight = await name.evaluate((node) =>
          Math.round(node.getBoundingClientRect().height),
        );
        assert.equal(chrome.edge, true, "the Preset select has the input edge");
        assert.equal(chrome.height, inputHeight, "the Preset select is as tall as the inputs");
        assert.ok(inputHeight >= 40, `controls are at least --control-h tall (${inputHeight})`);

        await page.getByRole("button", { name: "Use Preset", exact: true }).click();
        assert.deepEqual(await invalidEvents(), [], "no browser validation bubble");
        assert.equal(await focusedId(page), await name.getAttribute("id"), "focus on the first");
        await assertFieldError(page, name, {
          name: "Name",
          error: "Name is required.",
          help: "Name for the new Agent",
        });
        await assertFieldError(page, model, {
          name: "Model",
          error: "Model is required.",
          help: "Codex model ID without the codex/ prefix",
        });
        // The Preset group's own alert stays empty: the errors are under the fields.
        assert.equal(
          await page.getByRole("group", { name: "Preset" }).getByRole("alert").textContent(),
          "",
        );
        // The refused variables fill no form from the Preset.
        assert.equal(await page.getByText("From Preset · Standard Codex").count(), 0);

        // Fixing a field clears its error; the others stay until the next check.
        await name.fill("Field Agent");
        const fixed = await accessible(page, name);
        assert.equal(fixed.invalid, "false");
        assert.equal(fixed.description, "Name for the new Agent");
        assert.equal(await errorPlacement(name), null);
        assert.equal((await accessible(page, model)).invalid, "true");
        // The next check moves focus to the first field still wrong.
        await page.getByRole("button", { name: "Use Preset", exact: true }).click();
        assert.equal(await focusedId(page), await model.getAttribute("id"));
        assert.deepEqual(await invalidEvents(), []);
      },
    );
  }

  // Only the variable that names the Agent is a single-line input. Any other string variable may hold
  // several lines (instructions, a workspace file), even with a one-line default, so it keeps a
  // textarea; and spaces are a value there, not a missing one.
  await t.test(
    "Preset string variables keep several lines and spaces; only the Agent name is an input",
    async (t) => {
      const namespace = await fixture.createNamespace("Preset controls", { ready: true });
      const preset = await fixture.request("POST", `/namespaces/${namespace.id}/presets`, {
        body: {
          name: "Preset controls",
          template: {
            variables: {
              agentName: { type: "string" },
              notes: { type: "string" },
              prefix: { type: "string", default: "One line" },
              lines: { type: "string", default: "First\nSecond" },
            },
            agent: {
              name: "{{ vars.agentName }}",
              initialWorkspaceFiles: { "USER.md": "{{ vars.notes }}" },
            },
            configuration: {
              values: { messages: { responsePrefix: "{{ vars.prefix }} {{ vars.lines }}" } },
            },
          },
        },
      });
      assert.equal(preset.status, 201, JSON.stringify(preset.body));
      const { page } = await newPage(t, fixture, { browser });
      const invalidEvents = await countInvalidEvents(page);
      await routeInstallationWithoutProvisioning(page, fixture);
      await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
      await page.getByLabel("Preset", { exact: true }).selectOption(presetId(preset.data));
      await page.getByLabel("Agent Name", { exact: true }).waitFor();
      const tag = (label: string) =>
        page.getByLabel(label, { exact: true }).evaluate((node) => node.tagName);
      assert.deepEqual(
        [await tag("Agent Name"), await tag("Notes"), await tag("Prefix"), await tag("Lines")],
        ["INPUT", "TEXTAREA", "TEXTAREA", "TEXTAREA"],
      );
      await page.getByLabel("Agent Name", { exact: true }).fill("Preset controls");
      await page.getByLabel("Notes", { exact: true }).fill(" ");
      await page.getByLabel("Prefix", { exact: true }).fill("One\nline");
      await page.getByRole("button", { name: "Use Preset", exact: true }).click();
      await openAdvancedSettings(page);
      const values = JSON.parse(
        await page.getByLabel("Configuration JSON", { exact: true }).inputValue(),
      );
      assert.equal(values.messages.responsePrefix, "One\nline First\nSecond");
      assert.deepEqual(await invalidEvents(), [], "no browser validation bubble");
      assert.equal(await page.locator(".field-error:visible").count(), 0, "no field errors");
    },
  );

  await t.test(
    "Create Agent checks its fields without the browser bubble and focuses the first",
    async (t) => {
      const namespace = await fixture.createNamespace("Create fields", { ready: true });
      const { page } = await newPage(t, fixture, { browser });
      const invalidEvents = await countInvalidEvents(page);
      await routeInstallationWithoutProvisioning(page, fixture);
      const requests = apiRequests(page, fixture.origin);
      await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
      await useDefaultPreset(page);
      await waitForCreateFormReads(page);
      const name = page.getByLabel("Agent name", { exact: true });
      await name.fill("   ");
      await page.getByRole("button", { name: "Create Agent", exact: true }).click();
      assert.deepEqual(await invalidEvents(), [], "no browser validation bubble");
      assert.equal(await focusedId(page), "agent-name");
      // Spaces alone are no name: the API trims them.
      await assertFieldError(page, name, {
        name: "Agent name",
        error: "Agent name is required.",
        help: "Unique within this Namespace.",
      });
      assert.deepEqual(nonAuthWriteRequests(requests), []);
    },
  );

  await t.test(
    "the Credential Source dialog checks required fields without the browser bubble",
    async (t) => {
      const namespace = await fixture.createNamespace("Source fields", { ready: true });
      const { page } = await newPage(t, fixture, { browser });
      const invalidEvents = await countInvalidEvents(page);
      const requests = apiRequests(page, fixture.origin);
      await login(page, fixture, `/console/credentials?namespace=${namespace.id}`);
      await page.getByRole("button", { name: "Create Credential Source", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Create Credential Source", exact: true });
      await dialog
        .getByLabel("Preset or Connection Template", { exact: true })
        .selectOption("model:openai");
      const name = dialog.getByLabel("Source name", { exact: true });
      const value = dialog.getByLabel("Credential value", { exact: true });
      await dialog.getByRole("button", { name: "Create Source", exact: true }).click();
      assert.deepEqual(await invalidEvents(), [], "no browser validation bubble");
      assert.equal(await focusedId(page), await name.getAttribute("id"));
      await assertFieldError(page, name, {
        name: "Source name",
        error: "Source name is required.",
      });
      await assertFieldError(page, value, {
        name: "Credential value",
        error: "Credential value is required.",
      });
      assert.deepEqual(nonAuthWriteRequests(requests), []);
    },
  );
});

test("Share Agent checks its fields without the browser bubble", async (t) => {
  const fixture = await createConsoleAppFixture(t, {
    provisionedPeople: ["first-field-recipient", "second-field-recipient"],
  });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Share fields");
  const agent = await fixture.createAgent(namespace.id, "Share fields", nativeValues("fields"));
  const { page } = await newPage(t, fixture, { browser });
  const invalidEvents = await countInvalidEvents(page);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "access"));
  const panel = page.getByRole("region", { name: "Share Agent", exact: true });
  const principal = panel.getByLabel("Existing person’s Principal ID", { exact: true });
  const acknowledge = panel.getByRole("checkbox");
  const share = panel.getByRole("button", { name: "Share Agent", exact: true });
  await panel.locator("#share-principal-id:enabled").waitFor();
  assert.match(
    (await accessible(page, acknowledge)).name,
    /full native administration of this Agent.*Removing the Agent grant leaves the Namespace discovery grant in place/,
  );
  await share.click();
  assert.deepEqual(await invalidEvents(), [], "no browser validation bubble");
  assert.equal(await focusedId(page), "share-principal-id");
  await assertFieldError(page, principal, {
    name: "Existing person’s Principal ID",
    error: "Existing person’s Principal ID is required.",
    help: "Use the Principal ID returned when the person was provisioned in this Installation. This does not create an account.",
  });
  const consent = await accessible(page, acknowledge);
  assert.equal(consent.invalid, "true");
  assert.equal(consent.description, "Check this box to continue.");
  const [firstRecipient, secondRecipient] = fixture.provisionedAccounts;
  assert.ok(firstRecipient && secondRecipient, "Both share recipients were provisioned");
  await principal.fill(firstRecipient.principal.id);
  await acknowledge.check();
  assert.equal((await accessible(page, principal)).invalid, "false");
  assert.equal((await accessible(page, acknowledge)).invalid, "false");

  async function assertShareNeedsAcknowledgment() {
    assert.equal(await acknowledge.isChecked(), false);
    const error = await accessible(page, acknowledge);
    assert.equal(error.invalid, "true");
    assert.equal(error.description, "Check this box to continue.");
    assert.equal(
      await acknowledge.evaluate((control) => control === control.ownerDocument.activeElement),
      true,
    );
    assert.deepEqual(nonAuthWriteRequests(requests), []);
    assert.deepEqual(await invalidEvents(), []);
  }

  await principal.fill(secondRecipient.principal.id);
  assert.equal(await acknowledge.isChecked(), false, "Changing the recipient clears consent");
  await share.click();
  await assertShareNeedsAcknowledgment();

  await principal.fill(firstRecipient.principal.id);
  assert.equal(
    await acknowledge.isChecked(),
    false,
    "Returning to a recipient does not restore consent",
  );
  await acknowledge.check();
  // A value change without an edit event still requires fresh acknowledgment on submit.
  await principal.evaluate((input: HTMLInputElement, id) => {
    input.value = id;
  }, secondRecipient.principal.id);
  assert.equal(
    await acknowledge.isChecked(),
    true,
    "The silent change leaves consent checked until submit",
  );
  await share.click();
  await assertShareNeedsAcknowledgment();

  await acknowledge.check();
  await principal.fill(`  ${secondRecipient.principal.id}  `);
  assert.equal(await acknowledge.isChecked(), true, "Whitespace does not change the recipient");
  await share.click();
  await panel.getByText("Agent access is shared.", { exact: false }).waitFor();
  assert.equal(await acknowledge.isChecked(), false, "Successful sharing clears consent");
  const bindings = nonAuthWriteRequests(requests)
    .filter((request) => request.method === "POST" && request.path.endsWith("/iam/access-bindings"))
    .map((request) => request.body);
  assert.equal(bindings.length, 2);
  assert.partialDeepStrictEqual(bindings, [
    {
      subjectId: secondRecipient.principal.id,
      resourceKind: "namespace",
      resourceId: namespace.id,
    },
    { subjectId: secondRecipient.principal.id, resourceKind: "agent", resourceId: agent.id },
  ]);
  assert.deepEqual(await invalidEvents(), []);
});

// Selecting Add new credential clears the Source picker's required error before a write.
test("choosing a model credential clears its required error", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(
    t,
    "Picker fields",
    modelPresets,
  );
  const { page } = await newPage(t, fixture, { browser });
  const invalidEvents = await countInvalidEvents(page);
  await routeInstallationWithoutProvisioning(page, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await waitForCreateFormReads(page);
  await page.getByLabel("Agent name", { exact: true }).fill("Picker Agent");
  const picker = page.getByLabel("Model credential", { exact: true });
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  assert.deepEqual(await invalidEvents(), [], "no browser validation bubble");
  await assertFieldError(page, picker, {
    name: "Model credential",
    error: "Model credential is required.",
  });
  await picker.selectOption("new");
  assert.equal(await errorPlacement(picker), null, "the required error is gone");
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

// No shipped form needs these two today: every form's own submit handler checks its fields
// again, and none has a required field inside a collapsed section. So the shared helpers are
// pinned on a form built for the test (finding 1983).
test("the shared submit check stops a failing form and opens the collapsed section to fix", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  const { page } = await newPage(t, fixture, { browser });
  await page.goto(new URL("/console/", fixture.origin).href);
  const outcome = await page.evaluate(async () => {
    const path = "/console/dom.mjs";
    const {
      element,
      validateOnSubmit,
    }: typeof import("../../apps/controller/src/console/dom.mts") = await import(path);
    const name = element("input", { id: "helper-name", type: "text", value: "Named" });
    const token = element("input", { id: "helper-token", type: "text", required: true });
    const section = element(
      "details",
      {},
      element("summary", {}, "Advanced"),
      element(
        "div",
        { className: "form-field" },
        element("label", { for: "helper-token" }, "Token"),
        token,
      ),
    );
    const form = element(
      "form",
      {},
      element(
        "div",
        { className: "form-field" },
        element("label", { for: "helper-name" }, "Name"),
        name,
      ),
      section,
      element("button", { type: "submit" }, "Save"),
    );
    globalThis.document.body.append(form);
    validateOnSubmit(form);
    // The form's own handler, which (unlike the shipped ones) checks nothing itself.
    const submitted: string[] = [];
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      submitted.push(token.value);
    });
    const state = () => ({
      submitted: [...submitted],
      open: section.open,
      focused: globalThis.document.activeElement?.id ?? null,
      invalid: token.getAttribute("aria-invalid"),
      error: globalThis.document.getElementById("helper-token-error")?.hidden === false,
    });
    form.requestSubmit();
    const refused = state();
    token.value = "secret-free";
    token.dispatchEvent(new Event("input", { bubbles: true }));
    form.requestSubmit();
    const accepted = state();
    form.remove();
    return { refused, accepted };
  });
  assert.deepEqual(outcome.refused, {
    submitted: [],
    open: true,
    focused: "helper-token",
    invalid: "true",
    error: true,
  });
  assert.deepEqual(outcome.accepted, {
    submitted: ["secret-free"],
    open: true,
    focused: "helper-token",
    invalid: null,
    error: false,
  });
});

for (const viewport of consoleViewports) {
  test(`Create Agent names a missing model credential at ${viewport.width}px`, async (t) => {
    const { fixture, namespace } = await createReadyConsoleNamespace(
      t,
      "Credential label",
      modelPresets,
    );
    const { page } = await newPage(t, fixture, { browser, context: { viewport } });
    await routeInstallationWithoutProvisioning(page, fixture);
    const requests = apiRequests(page, fixture.origin);
    await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
    await useDefaultPreset(page);
    await waitForCreateFormReads(page);
    await page.getByLabel("Agent name", { exact: true }).fill("Credential Agent");
    const picker = page.getByLabel("Model credential", { exact: true });
    await page.getByRole("button", { name: "Create Agent", exact: true }).click();
    await assertFieldError(page, picker, {
      name: "Model credential",
      error: "Model credential is required.",
    });
    assert.equal(await focusedId(page), await picker.getAttribute("id"));
    await picker.selectOption("new");
    assert.equal(await errorPlacement(picker), null);
    await page.getByRole("dialog", { name: "Create Credential Source" }).waitFor();
    assert.equal(await page.locator("#credential-source-choice").inputValue(), "plain");
    assert.deepEqual(nonAuthWriteRequests(requests), []);
  });
}

test("a refused Source creation clears the write-only value and prevents another submission", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Source refusal", presets);
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, `/console/credentials?namespace=${namespace.id}`);
  await page.getByRole("button", { name: "Create Credential Source", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Create Credential Source", exact: true });
  await dialog
    .getByLabel("Preset or Connection Template", { exact: true })
    .selectOption("model:openai");
  await dialog.getByLabel("Source name", { exact: true }).fill("Refused key");
  const value = dialog.getByLabel("Credential value", { exact: true });
  await value.fill("synthetic-refused-value");
  const pending = await holdRequests(t, page, `**/namespaces/${namespace.id}/credential-sources`, {
    once: true,
    method: "POST",
    fulfill: apiErrorResponse(403, "FORBIDDEN", "refused"),
  });
  const submit = dialog.getByRole("button", { name: "Create Source", exact: true });
  await submit.click();
  await pending.requested;
  assert.equal(await submit.isDisabled(), true);
  assert.equal(await value.isDisabled(), true);
  pending.release();
  await dialog.getByText("Source not confirmed", { exact: true }).waitFor();
  assert.equal(await value.inputValue(), "");
  assert.equal(await submit.isDisabled(), true);
});
