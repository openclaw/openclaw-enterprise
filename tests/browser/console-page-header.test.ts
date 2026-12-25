import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright";

import {
  detailUrl,
  fileBrowser,
  login,
  nativeValues,
  newPage,
  settledView,
} from "./console-agents-browser-helpers.ts";
import { createReadyConsoleNamespace } from "../helpers/console-ready-namespace.ts";
import { restrict } from "../helpers/iam-grants.ts";

// The page header (UX plan D3, spec 3.2): collections show the Namespace selector as one compact
// 32 px control beside Refresh; an Agent's page and Create Agent lead with ← Agents and carry the
// Agent ID and the selector in a meta row under the title, so a long Agent name never runs into
// the header's controls and the phone header ends by 240 px.

// One Chromium for the file; each case still gets its own context.
const browser = fileBrowser();

// A 40-character Agent name, the length the plan row measures at 1024 px.
const LONG_NAME = "Quarterly release review and signoff bot";

// The header's layout: its bottom on the page, the title, every visible control in it (with the
// region it sits in), and the Namespace selector's box.
const headerLayout = (page: Page) =>
  page.locator(".content .page-header").evaluate((header) => {
    const box = (node: Element | Range) => {
      const rect = node.getBoundingClientRect();
      return {
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        height: rect.height,
      };
    };
    const select = header.querySelector("#namespace-selector");
    const selector = select?.closest(".namespace-selector");
    const label = selector?.querySelector("label");
    if (!select || !selector || !label) {
      throw new Error("Page header has no labelled Namespace selector");
    }
    const title = header.querySelector("h1");
    // The title's text, not the block: an h1 is as wide as its column.
    const range = globalThis.document.createRange();
    if (!title) {
      throw new Error("Page header has no title");
    }
    range.selectNodeContents(title);
    return {
      bottom: header.getBoundingClientRect().bottom + globalThis.scrollY,
      title: { text: title.textContent, ...box(title), lines: range.getClientRects().length },
      titleText: box(range),
      controls: Array.from(
        header.querySelectorAll<HTMLAnchorElement | HTMLButtonElement | HTMLSelectElement>(
          "a, button, select",
        ),
      )
        .filter((node) => node.getClientRects().length)
        .map((node) => ({
          name:
            node.getAttribute("aria-label") ||
            ("labels" in node && node.labels?.[0]?.textContent) ||
            node.textContent,
          region: node.closest(".page-meta")
            ? "meta"
            : node.closest(".page-actions")
              ? "actions"
              : "header",
          ...box(node),
        })),
      selector: {
        region: selector.closest(".page-meta")
          ? "meta"
          : selector.closest(".page-actions")
            ? "actions"
            : "header",
        ...box(selector),
        labelInside:
          label.getBoundingClientRect().left >= selector.getBoundingClientRect().left &&
          label.getBoundingClientRect().right <= select.getBoundingClientRect().left + 1 &&
          Math.abs(label.getBoundingClientRect().top - select.getBoundingClientRect().top) <
            selector.getBoundingClientRect().height,
      },
    };
  });

type Box = Pick<DOMRect, "top" | "bottom" | "left" | "right">;

const overlaps = (a: Box, b: Box) =>
  a.left < b.right - 0.5 &&
  b.left < a.right - 0.5 &&
  a.top < b.bottom - 0.5 &&
  b.top < a.bottom - 0.5;

test("collections show a compact Namespace selector beside Refresh and Settings shows none", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Header scope");
  await fixture.createAgent(namespace.id, "Header Agent", nativeValues("collection"));
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    const size = `${viewport.width}x${viewport.height}`;
    const { page } = await newPage(t, fixture, { browser, context: { viewport } });
    await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
    await page.locator(settledView).getByRole("link", { name: "Header Agent" }).waitFor();
    const selector = page.getByRole("combobox", { name: "Namespace", exact: true });
    await page.locator("#namespace-selector:not(:disabled)").waitFor();
    assert.equal(await selector.inputValue(), namespace.id, size);

    const layout = await headerLayout(page);
    t.diagnostic(`${size} ${JSON.stringify(layout.selector)}`);
    assert.equal(layout.selector.region, "actions", size);
    assert.equal(layout.selector.height, 32, `${size}: the selector is one 32 px control`);
    assert.ok(layout.selector.right - layout.selector.left <= 240, size);
    assert.equal(layout.selector.labelInside, true, `${size}: the label is the control's prefix`);
    const refresh = layout.controls.find((control) => control.name === "Refresh");
    assert.ok(refresh, `${size}: Refresh is present`);
    assert.equal(refresh.region, "actions", size);
    assert.ok(
      Math.abs(
        (refresh.top + refresh.bottom) / 2 - (layout.selector.top + layout.selector.bottom) / 2,
      ) < 1,
      `${size}: Refresh and the selector share a line`,
    );

    await page.goto(new URL(`/console/settings?namespace=${namespace.id}`, fixture.origin).href);
    await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
    await page.locator(settledView).waitFor();
    assert.equal(await page.locator("#namespace-selector").count(), 0, `${size}: Settings`);
  }
});

test("an Agent's page leads with ← Agents and keeps its ID and Namespace under a long name", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Header detail");
  const agent = await fixture.createAgent(namespace.id, LONG_NAME, nativeValues("detail"));
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1101, height: 768 },
    { width: 1100, height: 768 },
    { width: 1024, height: 768 },
    { width: 390, height: 844 },
  ]) {
    const size = `${viewport.width}x${viewport.height}`;
    const { page } = await newPage(t, fixture, {
      browser,
      context: { viewport, permissions: ["clipboard-read", "clipboard-write"] },
    });
    await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, active.revision.id).href);
    await page.getByRole("heading", { name: LONG_NAME, level: 1 }).waitFor();
    await page
      .locator(".content .page-header")
      .getByRole("button", { name: "Open draft" })
      .waitFor();
    await page.locator("#namespace-selector:not(:disabled)").waitFor();

    const header = page.locator(".content .page-header");
    // One way back, in the header: the page view no longer repeats it.
    assert.equal(await page.getByRole("link", { name: "← Agents", exact: true }).count(), 1);
    assert.equal(await header.getByRole("link", { name: "← Agents", exact: true }).count(), 1);
    assert.equal(
      await header.locator(".page-meta").getByText(agent.id, { exact: true }).count(),
      1,
      `${size}: the ID is in the meta row`,
    );

    const layout = await headerLayout(page);
    t.diagnostic(`${size} ${JSON.stringify(layout)}`);
    const regions = Object.fromEntries(
      layout.controls.map((control) => [control.name, control.region]),
    );
    assert.deepEqual(
      regions,
      {
        "← Agents": "header",
        Refresh: "actions",
        "Open draft": "actions",
        "Copy Agent ID": "meta",
        Namespace: "meta",
      },
      size,
    );
    assert.equal(layout.selector.height, 32, size);
    // ← Agents comes first, the title's text runs into no control, and the meta row is under it.
    const back = layout.controls.find((control) => control.name === "← Agents");
    assert.ok(back, `${size}: back link is present`);
    assert.ok(back.bottom <= layout.title.top, `${size}: ← Agents is above the title`);
    for (const control of layout.controls) {
      assert.equal(
        overlaps(layout.titleText, control),
        false,
        `${size}: title over ${control.name}`,
      );
    }
    assert.ok(
      layout.selector.top >= layout.title.bottom,
      `${size}: the selector is under the title`,
    );
    const actions = layout.controls.filter((control) => control.region === "actions");
    if (viewport.width <= 1100) {
      // Tablet and phone actions share the back row, leaving the title its own full row.
      for (const action of actions) {
        assert.ok(action.bottom <= layout.title.top, `${size}: ${action.name} is above the title`);
        assert.ok(action.left >= back.right, `${size}: ${action.name} is right of the back link`);
        assert.ok(
          Math.abs(action.top - back.top) < 1,
          `${size}: ${action.name} shares the back row`,
        );
      }
    } else {
      for (const action of actions) {
        assert.ok(
          action.left >= layout.title.right,
          `${size}: ${action.name} is right of the title`,
        );
      }
    }

    if (viewport.width === 390) {
      // A long phone title may wrap, but the header still ends before the old 8-row header did.
      assert.ok(layout.bottom <= 240 + 34 * (layout.title.lines - 1), `${size}: ${layout.bottom}`);
    }

    // Replacing the rail with a picker must not introduce horizontal overflow on phones.
    const picker = page.getByRole("combobox", { name: "Viewing version", exact: true });
    const bounds = await picker.boundingBox();
    assert.ok(bounds, `${size}: picker is visible`);
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= viewport.width, `${size}: picker fits`);

    // The copy button puts the ID on the clipboard and says so.
    await header.getByRole("button", { name: "Copy Agent ID" }).click();
    await header.getByRole("status").filter({ hasText: "Copied" }).waitFor();
    assert.equal(await page.evaluate(() => globalThis.navigator.clipboard.readText()), agent.id);
  }
});

test("Copy Agent ID gives manual copy instructions when clipboard writes are unavailable", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Header clipboard");
  const agentName = "Clipboard";
  const agent = await fixture.createAgent(namespace.id, agentName, nativeValues("copy"));
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: { width: 390, height: 844 } },
  });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id).href);
  await page.getByRole("button", { name: "Deploy new version" }).waitFor();
  await page.locator("#namespace-selector:not(:disabled)").waitFor();
  const header = page.locator(".content .page-header");
  const heading = header.getByRole("heading", { name: agentName, level: 1, exact: true });
  const copy = header.getByRole("button", { name: "Copy Agent ID" });
  const status = header.locator(".page-meta-id").getByRole("status", { includeHidden: true });
  const guidance = "Copy selection";
  const before = await headerLayout(page);
  const clickCopy = async () => {
    await page.evaluate(() => globalThis.document.getSelection()?.removeAllRanges());
    await copy.click();
  };
  const selectedText = () => page.evaluate(() => globalThis.document.getSelection()?.toString());
  const assertManualCopy = async () => {
    assert.equal(await selectedText(), agent.id);
    assert.equal(await status.textContent(), guidance);
    assert.ok(await status.isVisible(), "manual copy guidance is visible in the header");
  };
  // Control only clipboard availability and settlement. Use the real button and DOM selection.
  const useClipboard = (mode: "write" | "deny" | "missing") =>
    page.evaluate((mode) => {
      Object.defineProperty(globalThis.navigator, "clipboard", {
        configurable: true,
        value:
          mode === "missing"
            ? undefined
            : {
                writeText: () =>
                  mode === "deny"
                    ? Promise.reject(new DOMException("", "NotAllowedError"))
                    : Promise.resolve(),
              },
      });
    }, mode);

  // Keep the pointer over Namespace while Enter triggers the clipboard fallback.
  await page.setViewportSize({ width: 920, height: 900 });
  await page.locator(settledView).waitFor();
  const selector = header.getByRole("combobox", { name: "Namespace", exact: true });
  const isOpen = () => selector.evaluate((node) => node.matches(":open"));
  await useClipboard("missing");
  await copy.focus();
  await selector.hover();
  await page.keyboard.press("Enter");
  await status.filter({ hasText: guidance }).waitFor();

  await page.mouse.down();
  await page.mouse.up();
  const openedWithoutMoving = await isOpen();
  // The headless shell keeps :open after Escape; blur directly to reset this
  // unrelated popup state before the fresh-click check below.
  await selector.evaluate((node) => node.blur());
  assert.equal(await isOpen(), false);

  // A fresh click distinguishes a missed target from an unavailable menu.
  await selector.click();
  assert.equal(await isOpen(), true);
  await selector.evaluate((node) => node.blur());
  assert.equal(await isOpen(), false);
  assert.equal(await selector.inputValue(), namespace.id);
  assert.equal(openedWithoutMoving, true, "the click still opens Namespace after copy fallback");
  await page.setViewportSize({ width: 390, height: 844 });

  await useClipboard("write");
  await clickCopy();
  await status.filter({ hasText: "Copied" }).waitFor();
  // A denied copy must replace earlier success with the recovery action.
  await useClipboard("deny");
  await clickCopy();
  await assertManualCopy();

  await useClipboard("missing");
  await clickCopy();
  await assertManualCopy();
  const fallback = await headerLayout(page);
  assert.ok(fallback.bottom <= 240, `header bottom with recovery guidance ${fallback.bottom}`);
  const copyWidth = (layout: Awaited<ReturnType<typeof headerLayout>>) => {
    const control = layout.controls.find(({ name }) => name === "Copy Agent ID");
    assert.ok(control);
    return control.right - control.left;
  };
  assert.equal(copyWidth(fallback), copyWidth(before));

  // An older write can finish after the next click. It must leave the latest feedback alone.
  const deferWrite = () =>
    page.evaluateHandle(() => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      let written: string | undefined;
      Object.defineProperty(globalThis.navigator, "clipboard", {
        configurable: true,
        value: {
          writeText(text: string) {
            written = text;
            return promise;
          },
        },
      });
      return {
        resolve,
        reject: () => reject(new DOMException("", "NotAllowedError")),
        written: () => written,
      };
    });
  const olderWrite = await deferWrite();
  await clickCopy();
  assert.equal(await status.textContent(), "", "the pending copy clears previous feedback");
  await useClipboard("deny");
  await clickCopy();
  await assertManualCopy();
  await olderWrite.evaluate((write) => write.resolve());
  await olderWrite.dispose();
  await assertManualCopy();

  const startKeyboardCopy = async () => {
    const write = await deferWrite();
    await copy.press("Enter");
    assert.equal(await write.evaluate((write) => write.written()), agent.id);
    assert.equal(await status.textContent(), "", "the pending copy clears previous feedback");
    return write;
  };

  // A late denial must leave text selected after the copy starts.
  const delayed = await startKeyboardCopy();
  await heading.dblclick();
  assert.equal(await selectedText(), agentName);
  await delayed.evaluate((write) => write.reject());
  await delayed.dispose();
  await status.filter({ hasText: /\S/ }).waitFor();
  assert.equal(await selectedText(), agentName, "denial preserves the newer selection");
  assert.equal(await status.textContent(), "Copy the ID manually");

  // The ID can still be selected when the selection present at activation hasn't changed.
  const unchanged = await startKeyboardCopy();
  assert.equal(await selectedText(), agentName);
  await unchanged.evaluate((write) => write.reject());
  await unchanged.dispose();
  await status.filter({ hasText: guidance }).waitFor();
  await assertManualCopy();
});

test("Copy Agent ID keeps a newer full-ID selection when clipboard writes fail", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Header ID selection");
  const agent = await fixture.createAgent(namespace.id, "ID selection", nativeValues("selection"));
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: { width: 920, height: 900 } },
  });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id).href);
  await page.getByRole("button", { name: "Deploy new version" }).waitFor();

  const header = page.locator(".content .page-header");
  const copy = header.getByRole("button", { name: "Copy Agent ID" });
  const id = header.locator(".resource-id");
  const status = header.locator(".page-meta-id").getByRole("status", { includeHidden: true });
  // The write can fail after the reader selects the ID; preserve that selection.
  const deferred = await page.evaluateHandle(() => {
    const { promise, reject } = Promise.withResolvers<void>();
    let written: string | undefined;
    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: true,
      value: {
        writeText(text: string) {
          written = text;
          return promise;
        },
      },
    });
    return {
      reject: () => reject(new DOMException("", "NotAllowedError")),
      written: () => written,
    };
  });

  await copy.focus();
  await copy.press("Enter");
  assert.equal(await deferred.evaluate((write) => write.written()), agent.id);
  assert.equal(await status.textContent(), "", "the pending copy reports no success yet");
  await id.selectText();
  assert.equal(await page.evaluate(() => globalThis.document.getSelection()?.toString()), agent.id);
  await deferred.evaluate((write) => write.reject());
  await deferred.dispose();
  await status.filter({ hasText: "Copy selection" }).waitFor();
  assert.equal(
    await page.evaluate(() => globalThis.document.getSelection()?.toString()),
    agent.id,
    "denial preserves the selected ID",
  );
  assert.equal(
    await copy.evaluate((button) => document.activeElement === button),
    true,
    "the copy button keeps keyboard focus",
  );
});

test("a phone keeps the Agent header compact and the Namespace focus outline in view", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Header phone");
  const agent = await fixture.createAgent(
    namespace.id,
    "Research assistant",
    nativeValues("phone"),
  );
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: { width: 390, height: 844 } },
  });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id).href);
  await page.getByRole("button", { name: "Deploy new version" }).waitFor();
  const select = page.locator("#namespace-selector:not(:disabled)");
  await select.waitFor();
  const layout = await headerLayout(page);
  t.diagnostic(JSON.stringify(layout));
  assert.equal(layout.title.lines, 1);
  assert.ok(layout.bottom <= 240, `header bottom ${layout.bottom}`);
  // The selector spans the meta row on a phone.
  const content = await page
    .locator(".content .page-header")
    .evaluate((node) => node.getBoundingClientRect().width);
  assert.ok(layout.selector.right - layout.selector.left >= content - 1);

  await page.locator(settledView).waitFor();
  const focused = () => select.evaluate((node) => node.matches(":focus-visible"));
  for (let step = 0; step < 20 && !(await focused()); step += 1) {
    await page.keyboard.press("Tab");
  }
  assert.ok(await focused(), "Namespace is reachable with Tab");
  await page.keyboard.press("Tab");
  assert.ok(!(await focused()));

  // Leave the select partly above the viewport so Shift+Tab must scroll it back into view.
  const partiallyVisible = await select.evaluate((node) => {
    globalThis.scrollBy({ top: node.getBoundingClientRect().top + 5, behavior: "instant" });
    const rect = node.getBoundingClientRect();
    return rect.top < 0 && rect.bottom > 0;
  });
  assert.ok(partiallyVisible);
  await page.keyboard.press("Shift+Tab");
  assert.ok(await focused(), "Shift+Tab returns to Namespace");

  // The browser focuses the select, but the outline surrounds both the label and the select.
  const outline = await page.locator(".page-header .namespace-selector").evaluate((wrapper) => {
    const rect = wrapper.getBoundingClientRect();
    const style = globalThis.getComputedStyle(wrapper);
    const width = Number.parseFloat(style.outlineWidth);
    const extent = width + Number.parseFloat(style.outlineOffset);
    return {
      visible: width > 0 && style.outlineStyle !== "none",
      top: rect.top - extent,
      left: rect.left - extent,
      right: globalThis.innerWidth - rect.right - extent,
      bottom: globalThis.innerHeight - rect.bottom - extent,
    };
  });
  assert.ok(outline.visible, "Namespace has a keyboard focus outline");
  assert.ok(
    Math.min(outline.top, outline.left, outline.right, outline.bottom) >= 0,
    `Namespace outline clearance: ${JSON.stringify(outline)}`,
  );
});

test("Create Agent leads with ← Agents, the Namespace under its title, and its sections as tabs", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Header create");
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: { width: 1440, height: 900 } },
  });
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Create Agent", level: 1 }).waitFor();
  await page.locator("#create-agent-form").waitFor();
  await page.locator("#namespace-selector:not(:disabled)").waitFor();
  // The header keeps ← Agents, Refresh and the Namespace selector. The action row under the
  // form does not name the Namespace again.
  const layout = await headerLayout(page);
  assert.deepEqual(
    Object.fromEntries(layout.controls.map((control) => [control.name, control.region])),
    { "← Agents": "header", Refresh: "actions", Namespace: "meta" },
  );
  const bar = page.locator("#create-agent-form ~ .form-actions");
  assert.equal(await bar.getByText("Header create").count(), 0);
  assert.deepEqual(
    await bar
      .getByRole("button")
      .evaluateAll((nodes) =>
        nodes
          .filter((node) => !(node as HTMLElement).hidden)
          .map((node) => node.textContent?.trim()),
      ),
    ["Cancel", "Start over", "Create Agent"],
  );
  // One tab per section, Basics first; its first field chooses the Preset, No Preset first.
  assert.deepEqual(await page.getByRole("tab").allTextContents(), [
    "Basics",
    "Configuration",
    "Plugins",
    "Channels",
    "Repositories",
    "Workspace files",
  ]);
  assert.equal(
    await page.getByRole("tab", { name: "Basics", exact: true }).getAttribute("aria-selected"),
    "true",
  );
  const preset = page.getByLabel("Preset", { exact: true });
  assert.equal(await preset.locator("option").first().textContent(), "No Preset");
  // Each tab shows its own section alone. Left, Right, Home and End select the tab they reach.
  const shown = () =>
    page
      .locator("[id^=create-panel-][role=tabpanel]:visible")
      .evaluateAll((nodes) => nodes.map((node) => node.id));
  const focused = () => page.evaluate(() => globalThis.document.activeElement?.id);
  assert.deepEqual(await shown(), ["create-panel-basics"]);
  await page.getByRole("tab", { name: "Basics", exact: true }).focus();
  for (const [key, id] of [
    ["ArrowRight", "configuration"],
    ["End", "workspace"],
    ["ArrowRight", "basics"],
    ["ArrowLeft", "workspace"],
    ["Home", "basics"],
  ] as const) {
    await page.keyboard.press(key);
    assert.deepEqual(await shown(), [`create-panel-${id}`], key);
    assert.equal(await focused(), `create-tab-${id}`, key);
  }
  // The Channels editor is outside the form, whose card does not show empty beside it.
  await page.getByRole("tab", { name: "Channels", exact: true }).click();
  await page.getByRole("button", { name: "Configure Slack", exact: true }).waitFor();
  assert.equal(await page.locator("#create-agent-form").isVisible(), false);
  // Create Agent selects the tab that holds the first field to correct, and focuses the field.
  await page.locator('#create-agent-form .repository-options[aria-busy="false"]').waitFor({
    state: "attached",
  });
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await page.getByText("Agent name is required.", { exact: true }).waitFor();
  assert.deepEqual(await shown(), ["create-panel-basics"]);
  assert.equal(await focused(), "agent-name");
  // The intro promises nothing the Installation may not offer: repository access needs
  // repository settings (finding 2404).
  assert.match(
    (await page.locator(".content .muted").first().textContent()) ?? "",
    /^Choose a model/,
  );
  if (process.env.OCC_TEST_CONSOLE_ARTIFACT_DIR) {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.screenshot({
        path: `${process.env.OCC_TEST_CONSOLE_ARTIFACT_DIR}/create-agent-${width}.png`,
        fullPage: true,
      });
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  await page.getByRole("link", { name: "← Agents", exact: true }).click();
  await page.getByRole("heading", { name: "Agents", exact: true, level: 1 }).waitFor();
  assert.equal(new URL(page.url()).pathname, "/console/agents");
});

// Settings has no Namespace control, so a Namespace that turned unreadable while it sat in the URL
// gets no recovery there: "Switch Namespace" would have nothing to focus. Backends still has the
// compact control, so its recovery keeps working.
test("Settings offers no Namespace recovery, which needs the selector it no longer has", async (t) => {
  const { fixture } = await createReadyConsoleNamespace(t, "Readable scope");
  const revoked = await fixture.createNamespace("Revoked scope", { ready: true });
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, `/console/backends?namespace=${revoked.id}`);
  await page.locator("#namespace-selector:not(:disabled)").waitFor();
  restrict(fixture.policy, "read", "namespace", { namespaceId: revoked.id });

  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  const recover = page.getByRole("button", { name: "Switch Namespace", exact: true });
  await recover.click();
  assert.equal(
    await page
      .locator(".page-header #namespace-selector")
      .evaluate((node) => node === node.ownerDocument.activeElement),
    true,
    "Backends: Switch Namespace focuses the compact selector",
  );

  await page.goto(new URL(`/console/settings?namespace=${revoked.id}`, fixture.origin).href);
  await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  await page.locator(settledView).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("namespace"), revoked.id);
  assert.equal(await page.locator("#namespace-selector").count(), 0);
  assert.equal(await recover.count(), 0, "Settings: no recovery without a selector");
  assert.equal(await page.getByText("Namespace unavailable", { exact: false }).count(), 0);
});
