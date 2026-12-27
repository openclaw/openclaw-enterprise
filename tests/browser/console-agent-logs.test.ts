/// <reference lib="es2024.collection" />
/// <reference lib="es2024.promise" />

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import type { Locator, Page, Response, Route } from "playwright";

import {
  AgentResponse,
  type AgentRevisionWire,
  type AgentWire,
  type NamespaceWire,
} from "../../packages/contracts/src/api/resources.ts";
import type { InMemoryPlatformState } from "../../packages/occ/src/index.ts";
import type {
  AgentRuntimeEvent,
  AgentRuntimeLogChunk,
  ComputeDriver,
  Permission,
  PermissionAction,
  SandboxLogLine,
} from "../../packages/contracts/src/index.ts";
import { apiErrorResponse } from "../helpers/api-error-response.ts";
import {
  authorizationDenials,
  createConsoleAppFixture,
  fileConsoleApp,
} from "../helpers/console-app.mjs";
import { grantRole } from "../helpers/iam-grants.ts";
import {
  STOP_REQUESTED_FIRST_DEPLOYMENT,
  VERSION_READ_DENIED_HEADING,
} from "../helpers/refusal-text.mjs";
import {
  RUNTIME_STATUS_DENIED,
  RUNTIME_STATUS_OPERATE_DENIED,
  RUNTIME_STATUS_VERSION_UNREADABLE,
} from "../helpers/refusal-access.ts";
import { createRuntimeLogComputeDriver } from "../helpers/runtime-logs.ts";
import {
  deploymentStatusResponse,
  routeFailedDeployment,
  accessibleDescription,
  apiRequests,
  detailUrl,
  expectReachableReason,
  fileBrowser,
  holdRequests,
  login,
  nativeValues,
  newPage,
  settlePageRequests,
  settledView,
  waitForCondition,
  waitForEnabled,
} from "./console-agents-browser-helpers.ts";
import { responseTo } from "./console-action-helpers.ts";

import {
  settledFetches,
  trackSettledFetches,
  waitForIdleFetches,
  waitForSettledFetches,
} from "./console-fetch-accounting.ts";
import { withholdPermissionSummary } from "./console-agents-test-support.ts";
import { createProxyModelFixture } from "./console-proxy-model-fixture.ts";
import { workspaceGatewayClient } from "../integration/sandbox-workspace-gateway-fixture.ts";
import { refocus } from "./console-refocus-helpers.ts";
import { within } from "../helpers/wait-for.ts";

type ConsoleFixture = Awaited<ReturnType<typeof createConsoleAppFixture>>;
type LogLine = AgentRuntimeLogChunk["lines"][number];
type LogsView = typeof import("../../apps/controller/src/console/agents/logs-view.mts");
type FixtureRole = { permissions: Permission[] };
type LogTestWindow = typeof globalThis & {
  shownScroll: number[];
  inFlightFetchCount(): number;
};

// The JavaScript Compute fixture adds these test controls to its ready Driver.
type LogTestDriver = ReturnType<typeof createRuntimeLogComputeDriver> & {
  state: {
    lines: LogLine[];
    previousLines: LogLine[];
    harnessLines: LogLine[];
    harnessPod: { ready: boolean; stale?: boolean } | { created: false } | undefined;
    events: AgentRuntimeEvent[];
    extraPods: { name: string; uid: string }[];
    gatewayPod: boolean;
    podlessRevisions: string[];
    restartCount: number;
    observedAt?: string;
    readPodUid?: string;
    describeError: Error | undefined;
    readError: Error | undefined;
  };
  calls: { operation: string; revisionId?: string }[];
  podName(revision: { id: string }): string;
  runtimeLogging?: ComputeDriver["runtimeLogging"];
};

// The console runs against the production controller app, IAM, cursor signing and
// sanitizer. The Compute Driver serves in-memory Pod state in place of a cluster.
// The tests share one app (fileConsoleApp) and its Compute Driver: each test gets its own
// Namespace, Agent and revision, and starts and ends with the Driver's Pod state, calls and
// properties as they were when it was made. The Driver's methods hold its `state` and `calls`, so
// tests change those in place and never replace them.
const computeDriver = createRuntimeLogComputeDriver() as LogTestDriver;
const initialDriver = { ...computeDriver, state: structuredClone(computeDriver.state) };
// The app's own State, so a test can record what the worker records (a completed stop).
const logsState: { state?: InMemoryPlatformState } = {};
const logsApp = fileConsoleApp({
  computeDriver,
  agentRuntimeLogs: { enabled: true, cursorSecret: `console-logs-${randomUUID()}` },
  wrapState: (base: InMemoryPlatformState) => (logsState.state = base),
});
let logsNamespaces = 0;

function resetComputeDriver() {
  for (const key of Object.keys(computeDriver)) {
    if (!Object.hasOwn(initialDriver, key)) {
      Reflect.deleteProperty(computeDriver, key);
    }
  }
  Object.assign(computeDriver, initialDriver, { state: computeDriver.state });
  for (const key of Object.keys(computeDriver.state)) {
    Reflect.deleteProperty(computeDriver.state, key);
  }
  Object.assign(computeDriver.state, structuredClone(initialDriver.state));
  computeDriver.calls.length = 0;
}

// What Logs says when a read is refused after the same read succeeded: the caller's access
// changed, so it does not restate the rule (finding 2550).
const LOGS_ACCESS_CHANGED =
  "Your access to this Agent changed, so its logs are no longer shown. Refresh to check your access, or ask an Installation administrator.";
const STATUS_ACCESS_CHANGED =
  "Your access to this Agent changed, so its runtime status is no longer shown. Refresh to check your access, or ask an Installation administrator.";
const LOGS_CHANGED = /^Your access to this Agent changed, so its logs are no longer shown\./;
const STATUS_CHANGED =
  /^Your access to this Agent changed, so its runtime status is no longer shown\./;

async function logsFixture(t: TestContext) {
  const fixture: ConsoleFixture = await logsApp(t);
  resetComputeDriver();
  t.after(resetComputeDriver);
  logsNamespaces += 1;
  const namespace = await fixture.createNamespace(`Runtime logs ${logsNamespaces}`, {
    ready: true,
  });
  const agent = await fixture.createAgent(namespace.id, "Logs Agent", nativeValues("v1"));
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;

  async function requestStop() {
    const response = await fixture.request("POST", `${agentPath}/stop`);
    const stopped = fixture.fixtureResponse(response, 202, AgentResponse, "Stop Agent").data;
    assert.equal(stopped.id, agent.id);
    assert.equal(stopped.namespaceId, namespace.id);
    assert.equal(stopped.desiredRuntimeState, "stopped");
  }

  async function clearActiveRevision(revisionId: string) {
    assert.ok(
      await logsState.state?.transact((unit) =>
        unit.agents.compareAndClearActiveRevision(namespace.id, agent.id, revisionId),
      ),
    );
  }

  return {
    fixture,
    computeDriver,
    namespace,
    agent,
    revisionId: active.revision.id,
    agentPath,
    requestStop,
    clearActiveRevision,
  };
}

type LogsFixture = Awaited<ReturnType<typeof logsFixture>>;

// Count a settled Agent read even if it failed. Each case checks what the page learned.
async function advanceAgentPoll(page: Page, path: string) {
  const before = await settledFetches(page, path);
  await page.clock.runFor(10_000);
  await waitForSettledFetches(page, path, before + 1);
}

async function settleAgentPoll(page: Page, agentPath: string) {
  await advanceAgentPoll(page, agentPath);
  await waitForIdleFetches(page);
}

function line(second: number, raw: string) {
  return { time: `2026-09-30T12:00:${String(second).padStart(2, "0")}.000000001Z`, raw };
}

// Enough earlier output that the pane scrolls.
function earlierOutput(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    time: `2026-09-30T11:59:00.${String(index + 1).padStart(9, "0")}Z`,
    raw: `earlier output ${index + 1}`,
  }));
}

// A recorded deployment result, which keeps the Agent view cacheable for Back.
function succeededDeployment(namespace: NamespaceWire, agent: AgentWire, revisionId: string) {
  return {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      data: {
        deploymentId: revisionId,
        namespaceId: namespace.id,
        agentId: agent.id,
        status: "succeeded",
        error: null,
        warnings: [],
        progress: null,
      },
      meta: { requestId: "req_logs_deployment" },
    }),
  };
}

// The locale cases open one context each in a single Chromium instead of launching ten.
const browser = fileBrowser();

const atBottom = (node: Element) => node.scrollTop + node.clientHeight >= node.scrollHeight - 24;
// End can settle one pixel short because content and viewport heights are rounded.
const atFullBottom = (node: Element) =>
  Math.abs(node.scrollHeight - node.clientHeight - node.scrollTop) <= 1;

// Wait for a keyboard smooth scroll to both reach its target and emit scrollend so a later
// filter resize or opposite-direction key press cannot race an active compositor animation.
async function settlePaneScroll(
  pane: Locator,
  action: () => Promise<void>,
  predicate: (node: Element) => boolean,
  message: string,
) {
  await pane.evaluate((node) => {
    const state = node as Element & { __scrollEnded?: boolean };
    state.__scrollEnded = false;
    node.addEventListener(
      "scrollend",
      () => {
        state.__scrollEnded = true;
      },
      { once: true },
    );
  });
  await action();
  await waitForCondition(
    async () =>
      (await pane.evaluate(
        (node) => (node as Element & { __scrollEnded?: boolean }).__scrollEnded === true,
      )) && (await pane.evaluate(predicate)),
    message,
  );
}

function logWordBounds(message: Locator, word: string) {
  return message.evaluate((span, word) => {
    const text = span.firstChild;
    if (!(text instanceof Text)) {
      throw new Error("Expected a log message");
    }
    const start = text.data.indexOf(word);
    const range = globalThis.document.createRange();
    range.setStart(text, start);
    range.setEnd(text, start + word.length);
    const { left, right, top, height } = range.getBoundingClientRect();
    return { left, right, y: top + height / 2 };
  }, word);
}

function logRequests(requests: ReturnType<typeof apiRequests>, revisionId: string) {
  return requests.filter(({ path }) => path.includes(`/deployments/${revisionId}/runtime/logs`));
}

// Records DOM writes to the nodes each selector matches now. A text or screenshot check cannot
// tell an untouched live region from one rewritten with the same text, which assistive
// technology may announce again, so steadiness is asserted on the writes themselves.
function recordWrites(page: Page, targets: readonly (readonly [string, MutationObserverInit])[]) {
  return page.evaluateHandle((targets) => {
    const changes: string[] = [];
    const observer = new globalThis.MutationObserver((records) => {
      for (const record of records) {
        const node =
          record.target instanceof Element ? record.target : record.target.parentElement!;
        changes.push(`${record.type} ${node.id || node.className}`);
      }
    });
    for (const [selector, options] of targets) {
      const nodes = globalThis.document.querySelectorAll(selector);
      if (nodes.length === 0) {
        throw new Error(`Nothing matches ${selector}.`);
      }
      for (const node of nodes) {
        observer.observe(node, options);
      }
    }
    return changes;
  }, targets);
}

test("a failed deployment's Logs link opens its version in view without reloading", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  const failed = await fixture.deployAgent(namespace.id, agent.id);
  computeDriver.state.lines = [line(1, "startup failed before activation")];
  const { page } = await newPage(t, fixture, {
    context: { viewport: { width: 1440, height: 900 } },
  });
  // Simulate a recorded startup failure; navigation and runtime-log reads use the real app.
  await page.route(
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/deployments/${failed.id}`,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          data: {
            deploymentId: failed.id,
            namespaceId: namespace.id,
            agentId: agent.id,
            status: "failed",
            error: { code: "DEPENDENCY_UNAVAILABLE", message: "Deployment reconciliation failed." },
            warnings: [],
            progress: null,
          },
          meta: { requestId: "req_test_logs_navigation" },
        }),
      }),
  );

  // Draft and current-version views must both open the failed version; its own
  // Configuration view switches tabs without replacing the document either.
  for (const [index, selected] of ["draft", revisionId, failed.id].entries()) {
    const url = detailUrl(fixture, namespace.id, agent.id, selected, "configuration");
    if (index === 0) {
      await login(page, fixture, url);
    } else {
      await page.goto(url.href);
    }
    const link = page.getByRole("link", { name: "Open v2 Logs" });
    await link.waitFor();
    await page.evaluate(() => {
      globalThis.document.documentElement.dataset.logsNavigationMarker = "true";
    });
    await link.click();
    await page.waitForURL(
      (url) =>
        url.searchParams.get("revision") === failed.id && url.searchParams.get("tab") === "logs",
    );
    const pane = page.getByRole("log", { name: "Runtime log output" });
    await pane.getByText("startup failed before activation").waitFor();
    assert.equal(
      await page.evaluate(() => globalThis.document.documentElement.dataset.logsNavigationMarker),
      "true",
    );
    await page.waitForFunction(() => {
      const tab = globalThis.document.querySelector('.agent-tabs button[aria-selected="true"]');
      const panel = globalThis.document.querySelector(".agent-logs");
      if (!tab || !panel) {
        return false;
      }
      const bounds = panel.getBoundingClientRect();
      return (
        tab.textContent === "Logs" &&
        globalThis.document.activeElement === tab &&
        bounds.top >= 0 &&
        bounds.top < globalThis.innerHeight
      );
    });
    assert.ok(
      computeDriver.calls.some(
        ({ operation, revisionId }) => operation === "read" && revisionId === failed.id,
      ),
    );
  }
});

// Clicking the Logs tab scrolled the page 357 px (307 px at 390x844) up to a second later,
// moving the strip the reader had just used (finding 1518).
for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`the Logs tab opens under the strip it was clicked in at ${viewport.width}x${viewport.height}`, async (t) => {
    const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
    computeDriver.state.lines = [line(1, "tab click output")];
    const { page } = await newPage(t, fixture, { context: { viewport } });
    await trackSettledFetches(page);
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, revisionId, "configuration"),
    );
    await page.getByRole("heading", { name: "Configuration snapshot", exact: true }).waitFor();
    await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();
    // The overview shows after at most 2 s even if its deployment read is still out; when that
    // read lands it grows the status above the strip. Measure the strip once the reads are in.
    await waitForIdleFetches(page);
    const logsTab = page.getByRole("tab", { name: "Logs", exact: true });
    // Scroll after reading the overview, keeping the strip visible even when the compact
    // desktop summary already places it above the viewport's midpoint.
    await page.evaluate(() => {
      const strip = globalThis.document.querySelector(".agent-tabs")!.getBoundingClientRect();
      const target = Math.min(globalThis.innerHeight / 2, strip.top / 2);
      globalThis.scrollBy(0, strip.top - target);
    });
    const before = await page.evaluate(() => ({
      scrollY: globalThis.scrollY,
      strip: globalThis.document.querySelector(".agent-tabs")!.getBoundingClientRect().top,
    }));
    assert.ok(before.scrollY > 0, "the page is scrolled before opening Logs");
    await logsTab.click();
    await page
      .getByRole("log", { name: "Runtime log output" })
      .getByText("tab click output")
      .waitFor();
    // The scroll came after the Logs view's first reads and two more frames; wait past them.
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 1000)));
    const after = await page.evaluate(() => ({
      scrollY: globalThis.scrollY,
      strip: globalThis.document.querySelector(".agent-tabs")!.getBoundingClientRect().top,
    }));
    assert.ok(
      Math.abs(after.strip - before.strip) <= 1,
      `the tab strip moved from ${before.strip} to ${after.strip} (scroll ${before.scrollY} -> ${after.scrollY})`,
    );
    assert.equal(
      await logsTab.evaluate((node) => node === globalThis.document.activeElement),
      true,
    );
  });

  test(`the first Logs response keeps focus on the version chooser at ${viewport.width}x${viewport.height}`, async (t) => {
    const logs = await logsFixture(t);
    const { fixture, computeDriver, namespace, agent, revisionId } = logs;
    const marker = "first log output after moving focus";
    computeDriver.state.lines = [line(1, marker)];
    const { page } = await newPage(t, fixture, { context: { viewport, reducedMotion: "reduce" } });
    await trackSettledFetches(page);
    // Hold the first-view deadline until the successful response can be released.
    await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
    await page.clock.pauseAt(new Date("2026-09-30T12:00:01Z"));
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, revisionId, "configuration"),
    );
    await page.getByRole("heading", { name: "Configuration snapshot", exact: true }).waitFor();
    await waitForIdleFetches(page);
    await page.clock.runFor(100);

    const logPath = revisionLogsPath(logs);
    const firstLog = await holdRequests(t, page, (url) => url.pathname === logPath, {
      method: "GET",
      once: true,
      afterServer: true,
    });
    const logsTab = page.getByRole("tab", { name: "Logs", exact: true });
    const chooser = page.getByRole("combobox", { name: "Viewing version" });
    const chooserFocused = () =>
      chooser.evaluate((node) => node === globalThis.document.activeElement);

    await logsTab.focus();
    await page.keyboard.press("Enter");
    assert.equal((await firstLog.requested)?.status(), 200);
    assert.equal(await logsTab.getAttribute("aria-selected"), "true");
    assert.equal(await logsTab.evaluate((node) => node.matches(":focus")), true);
    for (let steps = 0; steps < 12 && !(await chooserFocused()); steps += 1) {
      await page.keyboard.press("Shift+Tab");
    }
    assert.equal(await chooserFocused(), true, "Shift+Tab moved focus to the version chooser");
    await page.locator(".agent-logs-pending").waitFor({ state: "attached" });
    assert.equal(await settledFetches(page, logPath), 0);
    const scrollBefore = await page.evaluate(() => globalThis.scrollY);

    firstLog.release();
    await page.getByRole("log", { name: "Runtime log output" }).getByText(marker).waitFor();
    await waitForIdleFetches(page);
    // Advance past the post-render frame and timer. Reduced motion makes any scroll immediate.
    await page.clock.runFor(100);

    assert.equal(await logsTab.getAttribute("aria-selected"), "true");
    assert.equal(
      await chooserFocused(),
      true,
      "the first Logs response moved focus from the chooser",
    );
    assert.equal(await page.evaluate(() => globalThis.scrollY), scrollBefore);
  });
}

test("phone-width routes, resizing and history keep the selected Agent tab visible", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  computeDriver.state.lines = [line(1, "phone-width output")];
  const { page } = await newPage(t, fixture, {
    context: { viewport: { width: 390, height: 844 } },
  });
  await trackSettledFetches(page);
  // Simulate a terminal deployment record so Back can retain the whole mounted view.
  await page.route(
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/deployments/${revisionId}`,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          data: {
            deploymentId: revisionId,
            namespaceId: namespace.id,
            agentId: agent.id,
            status: "succeeded",
            error: null,
            warnings: [],
            progress: null,
          },
          meta: { requestId: "req_tabs_back" },
        }),
      }),
  );
  const url = detailUrl(fixture, namespace.id, agent.id, revisionId, "logs");
  await login(page, fixture, url);
  await page
    .getByRole("log", { name: "Runtime log output" })
    .getByText("phone-width output")
    .waitFor();

  // An emulated resize applies without waiting for a frame, so script can lay the page out at a
  // size that never renders. A visibility check at 1440 px forces a layout at that width, where
  // every tab fits, which clamps the strip's scroll to 0. A 390 px resize applied before the next
  // frame then leaves the strip's ResizeObserver, which reveals the selected tab, nothing to
  // report: the strip's width at 390 px is the last size it reported (finding 1727). A browser
  // window's resize reaches the page with a rendered frame, so each resize here waits for the
  // frame in which the console's observer sees the new width.
  async function resize(width: number, height: number) {
    await page.setViewportSize({ width, height });
    const rendered = await page.evaluate(
      () =>
        new Promise((resolve) => {
          // Observers report in creation order, so in the same frame this one reports after the
          // console's.
          const observer = new globalThis.ResizeObserver(() => {
            observer.disconnect();
            resolve(globalThis.innerWidth);
          });
          observer.observe(globalThis.document.querySelector(".agent-tabs")!);
        }),
    );
    assert.equal(rendered, width);
  }

  async function assertSelectedTabVisible(name: string) {
    const selected = page.locator('.agent-tabs button[aria-selected="true"]');
    assert.equal(await selected.textContent(), name);
    await page.waitForFunction(() => {
      const button = globalThis.document.querySelector('.agent-tabs button[aria-selected="true"]');
      if (!button) {
        throw new Error("Missing selected Agent tab");
      }
      const strip = button.closest(".agent-tabs")!.getBoundingClientRect();
      const bounds = button.getBoundingClientRect();
      // Scroll extents are integer CSS pixels; DOMRects retain subpixels.
      // Keep the visibility check strict beyond that rounding uncertainty.
      return bounds.left >= strip.left - 1 && bounds.right <= strip.right + 1;
    });
  }

  // A direct route has no pointer action to scroll its off-screen selected tab.
  await assertSelectedTabVisible("Logs");
  const output = await page.getByRole("log", { name: "Runtime log output" }).elementHandle();
  await resize(1440, 900);
  await assertSelectedTabVisible("Logs");
  // Resizing the mounted view must also reveal the selection without recreating its panel.
  await resize(390, 844);
  await assertSelectedTabVisible("Logs");
  assert.equal(await output.evaluate((node) => node.isConnected), true);
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByText("View admitted native configuration", { exact: true }).click();
  await waitForIdleFetches(page);
  const disclosure = await page.locator(".native-document").elementHandle();

  // Browser history also selects tabs without scrolling them through a click.
  await page.goBack();
  await page
    .getByRole("log", { name: "Runtime log output" })
    .getByText("phone-width output")
    .waitFor();
  await assertSelectedTabVisible("Logs");
  await page.goForward();
  await page.getByRole("heading", { name: "Configuration snapshot", exact: true }).waitFor();
  await assertSelectedTabVisible("Configuration");
  assert.equal(
    await disclosure.evaluate(
      (node) => node.isConnected && node instanceof HTMLDetailsElement && node.open,
    ),
    true,
  );

  // A whole view retained for Back must resume observing after its tab strip was detached.
  await page.goBack();
  await page.getByRole("log", { name: "Runtime log output" }).waitFor();
  await resize(1440, 900);
  const strip = await page.locator(".agent-tabs").elementHandle();
  await waitForIdleFetches(page);
  await page.getByRole("link", { name: "← Agents", exact: true }).click();
  await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
  assert.equal(await strip.evaluate((node) => node.isConnected), false);
  await page.goBack();
  await page.locator('.agent-tabs button[aria-selected="true"]:enabled').waitFor();
  assert.equal(await strip.evaluate((node) => node.isConnected), true);
  await resize(390, 844);
  await assertSelectedTabVisible("Logs");

  // Arrow focus stays on Deployment when the strip narrows, while Logs remains selected.
  await resize(1440, 900);
  const logs = page.getByRole("tab", { name: "Logs", exact: true });
  const deployment = page.getByRole("tab", { name: "Deployment", exact: true });
  await logs.press("ArrowLeft");
  assert.equal(await deployment.evaluate((tab) => tab === document.activeElement), true);
  await resize(390, 844);
  assert.equal(await logs.getAttribute("aria-selected"), "true");
  const geometry = await deployment.evaluate((tab) => {
    const tabList = tab.closest(".agent-tabs")!;
    const stripBounds = tabList.getBoundingClientRect();
    const bounds = tab.getBoundingClientRect();
    const style = getComputedStyle(tabList);
    return {
      focused: tab === document.activeElement && tab.matches(":focus-visible"),
      before: bounds.left - stripBounds.left,
      after: stripBounds.right - bounds.right,
      fadeBefore: Number.parseFloat(style.getPropertyValue("--agent-tabs-fade-before")),
      fadeAfter: Number.parseFloat(style.getPropertyValue("--agent-tabs-fade-after")),
    };
  });
  assert.equal(geometry.focused, true);
  assert.ok(geometry.fadeBefore > 0 && geometry.fadeAfter > 0, "both strip edges fade");
  // The outline is inset, so keeping the whole button clear of the fades also clears its ring.
  assert.ok(geometry.before >= geometry.fadeBefore - 1, "Deployment clears the leading fade");
  assert.ok(geometry.after >= geometry.fadeAfter - 1, "Deployment clears the trailing fade");
});

test("the Logs tab shows runtime status, sanitized output and follows with a cursor", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  const secret = `ghp_${randomUUID().replaceAll("-", "")}`;
  computeDriver.state.restartCount = 1;
  computeDriver.state.events = [
    {
      type: "Warning",
      container: "gateway",
      reason: "BackOff",
      message: "Back-off restarting failed container",
      count: 3,
      lastObservedAt: "2026-09-30T11:59:00Z",
    },
  ];
  computeDriver.state.lines = [
    line(
      1,
      '{"event":"runtime.startup_phase","container":"gateway","phase":"config","outcome":"ok","ms":12,"sinceStartMs":40}',
    ),
    line(2, `pushing with ${secret}`),
    line(3, '{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"delta":"hi"}}'),
    // A pretty-printed JSON value, as Codex prints it: withheld as one run, never called corrupt.
    line(3, "{"),
    line(3, '  "id": 7,'),
    line(3, '  "result": {}'),
    line(3, "}"),
    line(
      4,
      '{"event":"codex.model_probe","attempt":1,"elapsedMs":900,"exitCode":1,"signal":null,"code":"AUTHENTICATION_FAILED"}',
    ),
  ];
  computeDriver.state.previousLines = [line(0, "output before the restart")];

  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const url = detailUrl(fixture, namespace.id, agent.id, revisionId, "logs");
  await login(page, fixture, url);

  const card = page.locator(".runtime-pod");
  await card.getByRole("heading", { name: "Gateway" }).waitFor();
  await card.getByText("OOMKilled · exit 137", { exact: false }).waitFor();
  // Events name the container they concern.
  await card.getByText("gateway · BackOff ×3: Back-off restarting failed container").waitFor();
  // A container that restarted keeps its warnings styled as current.
  await card.getByRole("list", { name: "Recent warning Events" }).waitFor();
  assert.equal(await card.getByText("Earlier warnings.", { exact: false }).count(), 0);
  const pane = page.getByRole("log", { name: "Runtime log output" });
  await pane.getByText("runtime.startup_phase").waitFor();

  // Selecting a word in the summary should leave its fields open for reference.
  const row = pane.locator("details", { hasText: "runtime.startup_phase" });
  const summary = row.locator("summary");
  const message = summary.getByText("runtime.startup_phase", { exact: true });
  const field = row.getByText("config", { exact: true });
  await summary.click();
  await field.waitFor();
  await message.scrollIntoViewIfNeeded();
  const word = "startup";
  const { left, right, y } = await logWordBounds(message, word);
  await page.mouse.move(left + 1, y);
  await page.mouse.down();
  await page.mouse.move(right - 1, y, { steps: 8 });
  await page.mouse.up();
  assert.equal(await page.evaluate(() => globalThis.getSelection()?.toString()), word);
  assert.equal(await field.isVisible(), true, "selecting the message leaves its fields visible");

  await summary.press("Enter");
  assert.equal(await field.isVisible(), false);
  await summary.press("Space");
  assert.equal(await field.isVisible(), true);
  await message.click();
  assert.equal(await field.isVisible(), false, "a separate click still closes the row");

  await pane.getByText("pushing with [redacted:token]").waitFor();
  // The reason code in parentheses is the one `occ agent logs` prints for the same rows.
  await pane.getByText("1 structured output line withheld (unrecognised_structured)").waitFor();
  await pane
    .getByText("4 multi-line, unparseable or deeply nested JSON lines withheld (malformed)")
    .waitFor();
  assert.equal(await pane.getByText(/malformed structured/).count(), 0);
  // A failure code shows on the collapsed row, not only after expanding it.
  const probe = pane.locator(".log-row", { hasText: "codex.model_probe" });
  assert.equal(
    await probe.locator("summary .log-code").textContent(),
    "code=AUTHENTICATION_FAILED",
  );
  assert.equal(await probe.locator("summary .log-code").isVisible(), true);
  assert.equal(await page.getByText(secret).count(), 0);
  await page.getByText("Kubernetes keeps the current and the previous instance.").waitFor();

  // Follow polls with the view's cursor and labels a restart instead of hiding it.
  computeDriver.state.restartCount = 2;
  computeDriver.state.lines = [line(4, "after the restart")];
  await page.getByRole("button", { name: "Follow" }).click();
  await pane.getByText("after the restart").waitFor();
  await pane.getByText("Container restarted", { exact: true }).waitFor();
  assert.ok(logRequests(requests, revisionId).some(({ path }) => path.includes("cursor=v2.")));
  await page.getByRole("button", { name: "Following" }).click();

  // The previous instance is a separate view and disables follow.
  await page.getByLabel("Previous instance").check();
  await pane.getByText("output before the restart").waitFor();
  assert.equal(await page.getByRole("button", { name: "Follow" }).isDisabled(), true);
  assert.ok(logRequests(requests, revisionId).some(({ path }) => path.includes("previous=true")));

  // Drafts have no runtime and no Logs tab.
  await page.goto(detailUrl(fixture, namespace.id, agent.id, "draft", "logs").href);
  await page.getByRole("tab", { name: "Configuration", exact: true }).waitFor();
  assert.equal(await page.getByRole("tab", { name: "Logs", exact: true }).count(), 0);
});

test("log timestamps distinguish the repeated hour when daylight saving time ends", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  computeDriver.state.lines = [
    { time: "2026-11-01T05:30:00Z", raw: "before the clocks went back" },
    { time: "2026-11-01T06:30:00Z", raw: "after the clocks went back" },
  ];
  const { page } = await newPage(t, fixture, {
    context: { locale: "en-US", timezoneId: "America/New_York" },
  });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revisionId, "logs"));

  const log = page.getByRole("log", { name: "Runtime log output" });
  const timestamp = (hasText: string) =>
    log.locator(".log-row", { hasText }).locator(".log-time").innerText();
  assert.match(await timestamp("before the clocks went back"), /1:30:00\s+AM\s+GMT-4$/u);
  assert.match(await timestamp("after the clocks went back"), /1:30:00\s+AM\s+GMT-5$/u);
});

// The UTC offset made timestamps wrap onto a second line in the fixed 170 px (150 px at 1100 px
// and below) time column above 760 px, so every log row took two lines (findings 1681, 1697).
// In a Logs card under 662 px (a 1000 px window and below, or about 1101-1280 px beside the
// version list) the message moves below the time instead of shrinking to a sliver. At 521-527 px
// the phone layout squeezed the time column, and under about 400 px the level beside it did
// (finding 1844): there the time takes its own line, down to a 320 px window. The column was
// sized for en-US, so ko-KR wrapped at every width, and es-MX and ar-EG with a long UTC offset
// (finding 1861): the console now measures the widest timestamp of the locale and time zone,
// and a cell too narrow for it shrinks the text rather than wrapping it.
test("log timestamps with their UTC offset stay on one line", async (t) => {
  const { fixture, computeDriver, namespace } = await logsFixture(t);
  // 12/31, a two-digit hour: the longest en-US form, with Adelaide's GMT+10:30. The other lines
  // have another level or a shorter timestamp, and their columns line up with the first.
  computeDriver.state.lines = [
    { time: "2026-12-31T02:29:59Z", raw: "longest timestamp" },
    {
      time: "2026-01-01T20:00:00Z",
      raw: JSON.stringify({ level: "error", message: "shorter timestamp" }),
    },
    // Lord Howe's GMT+10:30 applies only in the southern winter.
    { time: "2026-07-31T02:29:59Z", raw: "winter timestamp" },
  ];
  // The first case signs in; later contexts start with its session cookie.
  const locales = [
    ["en-US", "Australia/Adelaide", /^12\/31\/2026, 12:59:59\sPM\sGMT\+10:30$/u],
    ["en-US", "Asia/Kolkata", /^12\/31\/2026, 7:59:59\sAM\sGMT\+5:30$/u],
    ["en-US", "America/New_York", /^12\/30\/2026, 9:29:59\sPM\sGMT-5$/u],
    ["fr-FR", "Europe/Paris", /^31\/12\/2026\s03:29:59\sUTC\+1$/u],
    ["de-DE", "Europe/Berlin", /^31\.12\.2026,\s03:29:59\sGMT\+1$/u],
    ["ko-KR", "Asia/Seoul", /^2026\.\s12\.\s31\.\s오전\s11시\s29분\s59초\sGMT\+9$/u],
    ["ko-KR", "Australia/Adelaide", /^2026\.\s12\.\s31\.\s오후\s12시\s59분\s59초\sGMT\+10:30$/u],
    ["ar-EG", "Australia/Adelaide", /^٣١\S*\/١٢\S*\/٢٠٢٦،?\s١٢:٥٩:٥٩\sم\sغرينتش\+١٠:٣٠$/u],
    ["en-AU", "Australia/Lord_Howe", /^31\/12\/2026, 1:29:59\spm\sGMT\+11$/u],
    ["es-MX", "Australia/Adelaide", /^31\/12\/2026, 12:59:59\sp\.\s?m\.\sGMT\+10:30$/u],
  ] as const;
  let signedIn;
  for (const [index, [locale, timezoneId, shown]] of locales.entries()) {
    // Each case reads its own Agent's logs: one Agent's reads are rate limited per principal
    // (burst 10, then 2 a second), and ten cases in one Chromium read faster than that.
    const agent = await fixture.createAgent(
      namespace.id,
      `Logs Agent ${index}`,
      nativeValues("v1"),
    );
    const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
    const { page } = await newPage(t, fixture, {
      browser,
      context: {
        locale,
        timezoneId,
        ...(signedIn === undefined ? {} : { storageState: signedIn }),
      },
    });
    const url = detailUrl(fixture, namespace.id, agent.id, revision.id, "logs");
    if (signedIn === undefined) {
      await login(page, fixture, url);
      signedIn = await page.context().storageState();
    } else {
      await page.goto(url.href);
    }
    const log = page.getByRole("log", { name: "Runtime log output" });
    const time = log.locator(".log-row", { hasText: "longest timestamp" }).locator(".log-time");
    assert.match(await time.innerText(), shown);
    await log.getByText("winter timestamp").waitFor();
    for (const width of [
      1440, 1300, 1200, 1101, 1100, 1001, 1000, 761, 760, 662, 600, 527, 524, 521, 520, 480, 404,
      402, 397, 390, 360, 320,
    ]) {
      await page.setViewportSize({ width, height: 900 });
      const where = `${locale} ${timezoneId} at ${width}px`;
      // One read of the laid-out pane per width: 220 cases, so round trips set the test's time.
      const seen = await log.evaluate((pane) => {
        const all = (selector: string) => [...pane.querySelectorAll(selector)];
        const cells = all(".log-time");
        const longest = all(".log-row")
          .find((row) => row.textContent.includes("longest timestamp"))
          ?.querySelector(".log-time");
        if (!longest) {
          throw new Error("no time cell in the longest timestamp's row");
        }
        const content = longest.closest(".log-line")!.querySelector(".log-content")!;
        const box = content.getBoundingClientRect();
        return {
          cells: cells.map((cell) => {
            const range = cell.ownerDocument.createRange();
            range.selectNodeContents(cell);
            const rects = [...range.getClientRects()];
            const box = cell.getBoundingClientRect();
            return {
              text: cell.textContent,
              lines: new Set(rects.map((rect) => Math.round(rect.top))).size,
              left: Math.min(...rects.map((rect) => rect.left)) - box.left,
              right: box.right - Math.max(...rects.map((rect) => rect.right)),
            };
          }),
          starts: Object.fromEntries(
            [".log-time", ".log-level", ".log-origin"].map((column) => [
              column,
              all(column).map((cell) => cell.getBoundingClientRect().left),
            ]),
          ),
          times: cells.map((cell) => {
            const { width } = cell.getBoundingClientRect();
            return `${width} ${getComputedStyle(cell.firstElementChild!).fontSize}`;
          }),
          overflow: pane.scrollWidth > pane.clientWidth,
          message: {
            beside: box.top < longest.getBoundingClientRect().bottom,
            width: box.width,
          },
        };
      });
      assert.equal(seen.cells.length, 3);
      for (const cell of seen.cells) {
        assert.equal(cell.lines, 1, `one line for ${cell.text}, ${where}`);
        // The text stays inside its cell, so it never runs into the level beside it.
        assert.ok(
          cell.left >= -0.5 && cell.right >= -0.5,
          `${cell.text} inside its cell, ${where}`,
        );
      }
      // Rows with different levels and timestamp lengths keep one time width and font size.
      for (const [column, starts] of Object.entries(seen.starts)) {
        assert.equal(new Set(starts).size, 1, `${column} aligned, ${where}`);
      }
      assert.equal(new Set(seen.times).size, 1, `one time width and size, ${where}: ${seen.times}`);
      assert.ok(!seen.overflow, `no horizontal log overflow, ${where}`);
      // A message beside the time keeps about 200 px (196 px beside en-US's at a 662 px card);
      // beside a longer timestamp, in a card up to 762 px, it moves below.
      assert.ok(
        !seen.message.beside || seen.message.width >= 195,
        `message ${seen.message.width}px wide beside the time, ${where}`,
      );
    }
  }
});

// Each Logs pane probed 288 timestamps to size its time column, although the width depends
// only on the locale, time zone and font: 2-9 ms per pane, a 78 ms long task in ar-EG without an
// Arabic font (finding 1867). Later panes reuse the first measurement.
test("later Logs panes reuse the measured time column width", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  computeDriver.state.lines = [{ time: "2026-12-31T02:29:59Z", raw: "longest timestamp" }];
  const { page } = await newPage(t, fixture, {
    context: { locale: "ko-KR", timezoneId: "Australia/Adelaide" },
  });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revisionId, "logs"));
  const log = page.getByRole("log", { name: "Runtime log output" });
  await log.getByText("longest timestamp").waitFor();
  const reused = await log.evaluate(async (shown) => {
    // The module instance the page runs, not a second copy.
    const resource = globalThis.performance
      .getEntriesByType("resource")
      .find((entry) => new URL(entry.name).pathname.endsWith("/agents/logs-view.mjs"));
    if (!resource) {
      throw new Error("The Console did not load agents/logs-view.mjs");
    }
    const { fitLogTimeColumn }: LogsView = await import(resource.name);
    let probes = 0;
    const observer = new globalThis.MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          probes += node instanceof Element && node.classList.contains("log-time-probe") ? 1 : 0;
        }
      }
    });
    observer.observe(globalThis.document.body, { childList: true, subtree: true });
    // What sizes the column: its width, the text in 11px ems, and the long-time layout.
    const sizing = (pane: HTMLElement | SVGElement) => [
      pane.style.getPropertyValue("--log-time-width"),
      pane.style.getPropertyValue("--log-time-ems"),
      pane.hasAttribute("data-long-time"),
    ];
    const panes = [];
    for (let index = 0; index < 2; index += 1) {
      const pane = globalThis.document.createElement("div");
      pane.className = "log-pane";
      shown.after(pane);
      panes.push([fitLogTimeColumn(pane), ...sizing(pane)]);
      pane.remove();
    }
    const missed = observer.takeRecords();
    observer.disconnect();
    for (const record of missed) {
      for (const node of record.addedNodes) {
        probes += node instanceof Element && node.classList.contains("log-time-probe") ? 1 : 0;
      }
    }
    return { probes, panes, shown: sizing(shown) };
  });
  // ko-KR with GMT+10:30 is wider than en-US, so the long-time layout applies too.
  assert.equal(reused.shown[2], true);
  assert.deepEqual(reused, {
    probes: 0,
    panes: [
      [true, ...reused.shown],
      [true, ...reused.shown],
    ],
    shown: reused.shown,
  });
});

// Above 1100 px the Logs card sits beside the version list, narrower than at 1001-1100 px.
// Breakpoints on the window squeezed the message column to 0 px at 1101 px, one character per
// line (finding 1713); the rows now follow the card's width. The test above keeps timestamps whole.
test("the log message column stays readable beside the version list", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  computeDriver.state.lines = [
    { time: "2026-12-31T02:29:59Z", raw: "failed to resolve remote control preferences" },
  ];
  const { page } = await newPage(t, fixture, {
    context: { locale: "en-US", timezoneId: "Australia/Adelaide" },
  });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revisionId, "logs"));
  const log = page.getByRole("log", { name: "Runtime log output" });
  await log.getByText("failed to resolve remote control preferences").waitFor();
  for (const width of [390, 1000, 1101, 1200, 1300, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const message = await log
      .locator(".log-content")
      .evaluate((cell) => cell.getBoundingClientRect().width);
    assert.ok(message >= 200, `message column ${message}px wide at ${width}px`);
  }
});

// The Pod cards share the status strip's width. Fixed-width columns left a dedicated Agent's two
// cards at about 265 px each beside the version list, Pod names and container states wrapping
// over 3-4 lines next to about 280 px of blank strip (finding 2100, at 1440 on a live install).
// Here the strip is a little narrower, so the old layout leaves that gap from 1600 px.
test("runtime Pod cards fill the status strip and pair status facts on wide desktop cards", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  computeDriver.state.harnessPod = { ready: true };
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revisionId, "logs"));
  const strip = page.locator(".runtime-strip");
  await strip.getByRole("heading", { name: "Agent (Harness)" }).waitFor();
  await strip.getByRole("heading", { name: "Gateway" }).waitFor();
  const gateway = strip.getByRole("article", { name: /^Gateway Pod / });
  for (const width of [1440, 1600, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const { row, tracks, cards } = await strip.evaluate((node) => {
      const box = node.getBoundingClientRect();
      return {
        row: { left: box.left, right: box.right },
        tracks: globalThis.getComputedStyle(node).gridTemplateColumns.split(" "),
        cards: [...node.querySelectorAll(".runtime-pod")].map((card) => {
          const rect = card.getBoundingClientRect();
          return { top: rect.top, left: rect.left, right: rect.right };
        }),
      };
    });
    assert.equal(cards.length, 2);
    // No column is left without a card, whatever the strip's width.
    const used = tracks.filter((track) => Number.parseFloat(track) > 0);
    assert.ok(used.length <= cards.length, `columns ${tracks.join(" ")} at ${width}px`);
    // Each row of cards starts at the strip's left edge and its last card ends at its right edge.
    const rows = Map.groupBy(cards, ({ top }) => Math.round(top));
    assert.equal(rows.size, width === 390 ? 2 : 1, `card rows at ${width}px`);
    for (const rowCards of rows.values()) {
      const first = rowCards[0];
      const last = rowCards.at(-1);
      assert.ok(first && last);
      assert.ok(Math.abs(first.left - row.left) <= 1, `first card starts at ${width}px`);
      assert.ok(
        Math.abs(last.right - row.right) <= 1,
        `cards end ${row.right - last.right}px before the strip's edge at ${width}px`,
      );
    }
    const facts = await gateway.locator("dt").evaluateAll((terms) =>
      terms.map((term) => ({
        label: term.textContent,
        top: term.getBoundingClientRect().top,
        valueTop: term.nextElementSibling!.getBoundingClientRect().top,
      })),
    );
    for (const { label, top, valueTop } of facts) {
      assert.equal(top, valueTop, `${label} and its value share a row at ${width}px`);
    }
    const factRows = [...Map.groupBy(facts, ({ top }) => top).values()];
    assert.deepEqual(
      factRows.map((row) => row.map(({ label }) => label)),
      width === 390
        ? [["Phase"], ["Ready"], ["Container"], ["Restarts"], ["State"], ["Age"]]
        : [
            ["Phase", "Ready"],
            ["Container", "Restarts"],
            ["State", "Age"],
          ],
      `Gateway status rows at ${width}px`,
    );
  }
});

test("log levels stay on one line and keep log columns aligned", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  const levels = ["error", "warn", "info", "debug"];
  computeDriver.state.lines = [
    ...levels.map((level, i) =>
      line(i, JSON.stringify({ level, subsystem: "gateway", message: level + " message" })),
    ),
    line(4, "plain output with a long token " + "x".repeat(160)),
  ];
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revisionId, "logs"));
  const pane = page.getByRole("log", { name: "Runtime log output" });
  await pane.getByText("error message", { exact: true }).waitFor();
  await page.getByLabel("Include debug").check();
  await pane.getByText("debug message", { exact: true }).waitFor();

  for (const width of [320, 390, 524, 700, 780, 900, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    const fittingLevels = await pane.locator(".log-level").evaluateAll((badges) =>
      badges.flatMap((badge) => {
        const range = badge.ownerDocument.createRange();
        range.selectNodeContents(badge);
        const [word, wrapped] = range.getClientRects();
        const box = badge.getBoundingClientRect();
        return word && !wrapped && word.left >= box.left && word.right <= box.right
          ? [badge.textContent]
          : [];
      }),
    );
    // Plain output has no declared level; its UNKNOWN label needs to fit, too.
    assert.deepEqual(
      fittingLevels,
      [...levels, "unknown"],
      "whole level labels at " + width + "px",
    );
    for (const column of [".log-origin", ".log-content"]) {
      const starts = await pane
        .locator(column)
        .evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect().left));
      assert.equal(
        new Set(starts).size,
        1,
        column + " stays aligned across log levels at " + width + "px",
      );
    }
    assert.ok(
      await pane.evaluate((log) => log.scrollWidth <= log.clientWidth),
      "no horizontal log overflow",
    );
  }
});

test("invisible and bidirectional characters in log text show as visible escapes", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  computeDriver.state.events = [
    {
      type: "Warning",
      container: "gateway",
      reason: "BackOff",
      message: "pulling report\u202egnp.exe",
      count: 1,
      lastObservedAt: "2026-09-30T11:59:00Z",
    },
  ];
  computeDriver.state.lines = [
    // U+202E would display the rest of the line reversed ("invoice for exe.pdf").
    line(1, "invoice for \u202efdp.exe, zero\u200bwidth and \u2066isolate\u2069 end"),
    line(
      2,
      '{"event":"runtime.startup_phase","container":"gateway","phase":"conf\u202eig","outcome":"ok","ms":12,"sinceStartMs":40}',
    ),
    line(3, "plain text, emoji \u{1f600} and \u6f22\u5b57 stay as they are"),
    // A tag character hides ASCII outside the Basic Multilingual Plane.
    line(4, "tagged\u{e0041} line"),
  ];

  const { page } = await newPage(t, fixture);
  const url = detailUrl(fixture, namespace.id, agent.id, revisionId, "logs");
  await login(page, fixture, url);

  const pane = page.getByRole("log", { name: "Runtime log output" });
  const text = pane.locator(".log-message", { hasText: "invoice for" });
  await text.waitFor();
  assert.equal(
    await text.textContent(),
    "invoice for \\u202efdp.exe, zero\\u200bwidth and \\u2066isolate\\u2069 end",
  );
  // The filter matches what the row shows.
  assert.match(
    (await pane.locator(".log-row", { hasText: "invoice for" }).getAttribute("data-search")) ?? "",
    /invoice for \\u202efdp\.exe/,
  );
  const phase = pane.locator(".log-row", { hasText: "runtime.startup_phase" });
  await phase.locator("summary").click();
  await phase.locator("dd", { hasText: "conf" }).waitFor();
  assert.equal(await phase.locator("dd", { hasText: "conf" }).textContent(), "conf\\u202eig");
  assert.equal(
    await pane.locator(".log-message", { hasText: "plain text" }).textContent(),
    "plain text, emoji \u{1f600} and \u6f22\u5b57 stay as they are",
  );
  assert.equal(
    await pane.locator(".log-message", { hasText: "tagged" }).textContent(),
    "tagged\\U000e0041 line",
  );
  // Pasting the original text into the filter still finds the escaped row.
  await page.getByLabel("Filter", { exact: true }).fill("for \u202efdp");
  await pane.locator(".log-row", { hasText: "invoice for" }).waitFor({ state: "visible" });
  await page
    .locator(".runtime-pod")
    .getByText("gateway · BackOff: pulling report\\u202egnp.exe")
    .waitFor();
});

test("startup warnings on a Ready Pod without restarts read as history", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  // A healthy first deploy: readiness probes failed while the Gateway started, then it
  // became Ready with no restarts.
  computeDriver.state.events = [
    {
      type: "Warning",
      container: "gateway",
      reason: "Unhealthy",
      message: "Readiness probe failed: Gateway /readyz unavailable: ECONNREFUSED",
      count: 8,
      lastObservedAt: "2026-09-30T11:00:20Z",
    },
  ];
  computeDriver.state.lines = [line(1, "gateway ready")];
  const { page } = await newPage(t, fixture);
  const url = detailUrl(fixture, namespace.id, agent.id, revisionId, "logs");
  await login(page, fixture, url);

  const card = page.locator(".runtime-pod");
  const earlier = card.getByRole("list", { name: "Earlier warning Events" });
  await earlier
    .getByText("gateway · Unhealthy ×8: Readiness probe failed: Gateway /readyz unavailable")
    .waitFor();
  await card.getByText("Earlier warnings. The Pod is Ready now and has not restarted.").waitFor();
  assert.equal(await card.getByRole("list", { name: "Recent warning Events" }).count(), 0);
  // The muted text color, not the warning color, marks them as recovered.
  const colors = await earlier.evaluate((list) => {
    const view = list.ownerDocument.defaultView!;
    const probe = list.ownerDocument.createElement("span");
    probe.style.color = "var(--warning)";
    list.append(probe);
    const warning = view.getComputedStyle(probe).color;
    probe.remove();
    return { list: view.getComputedStyle(list).color, warning };
  });
  assert.notEqual(colors.list, colors.warning);
});

// Runtime status is reread every 10 s and usually comes back unchanged. Rebuilding the
// aria-live status strip, the Source and Pod pickers and the retention text with the same
// content made screen readers announce them again on every poll (finding 1420), and the
// "Observed <time>" status line changed on every poll (finding 1425).
test("an unchanged runtime status poll leaves the status strip and pickers untouched", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  computeDriver.state.lines = [...earlierOutput(48), line(1, "steady output")];
  // A second Pod shows the Pod picker as well.
  computeDriver.state.extraPods = [
    { name: "gateway-second", uid: "5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f" },
  ];
  const { page } = await newPage(t, fixture);
  await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revisionId, "logs"));
  await page.getByRole("log", { name: "Runtime log output" }).getByText("steady output").waitFor();
  const strip = page.locator(".runtime-strip");
  await strip.locator(".runtime-pod").nth(1).waitFor();
  const source = page.locator("#runtime-log-source");
  const picker = page.locator("#runtime-log-pod");
  await picker.waitFor();
  const selectedPod = JSON.stringify([computeDriver.podName({ id: revisionId }), "gateway"]);
  assert.equal(await picker.inputValue(), selectedPod);
  await source.focus();
  await page.keyboard.press("Tab");
  assert.equal(await picker.evaluate((node) => node.matches(":focus-visible")), true);
  const content = { childList: true, subtree: true, characterData: true };
  const rewrites = await recordWrites(
    page,
    [
      "#runtime-log-source",
      "#runtime-log-pod",
      ".runtime-strip",
      ".log-retention",
      ".agent-logs [role='status']",
    ].map((selector) => [selector, content] as const),
  );
  // The observation time sits outside every status region, with aria-live=off, because it
  // changes on every poll and a status region would announce each one (finding 1425).
  const observedLine = page.locator(".agent-logs [aria-live='off']");
  assert.match((await observedLine.textContent()) ?? "", /^Observed /);

  // Only the observation time changes; it shows outside the observed regions.
  computeDriver.state.observedAt = "2026-09-30T12:00:10.000Z";
  const before = await observedLine.textContent();
  await page.clock.runFor(10_000);
  await page.waitForFunction(
    (text) =>
      globalThis.document.querySelector(".agent-logs [aria-live='off']")!.textContent !== text,
    before,
  );
  assert.deepEqual(await rewrites.jsonValue(), []);
  assert.equal(await picker.evaluate((node) => node.matches(":focus-visible")), true);

  // A real change still updates the strip.
  computeDriver.state.restartCount = 4;
  await page.clock.runFor(10_000);
  await strip.getByText("4", { exact: true }).first().waitFor();
  assert.ok((await rewrites.jsonValue()).length > 0);
  await rewrites.dispose();

  // The selected stream remains available, but its picker disappears when the other Pod leaves.
  // On a narrow screen, removing the stacked card can move both pickers above the viewport.
  await page.setViewportSize({ width: 390, height: 844 });
  await picker.evaluate((node) => {
    globalThis.scrollBy({ top: node.getBoundingClientRect().top - 48, behavior: "instant" });
  });
  const pickerTop = await picker.evaluate((node) => node.getBoundingClientRect().top);
  assert.ok(pickerTop >= 0 && pickerTop <= 50, "the focused Pod picker is near the top edge");
  assert.equal(await picker.evaluate((node) => node.matches(":focus-visible")), true);
  computeDriver.state.extraPods = [];
  const status = responseTo(
    page,
    "GET",
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/deployments/${revisionId}/runtime`,
  );
  await page.clock.runFor(10_000);
  assert.equal((await status).status(), 200);
  await picker.waitFor({ state: "hidden" });
  assert.equal(await picker.inputValue(), selectedPod);
  assert.equal(await source.evaluate((node) => node.matches(":focus-visible")), true);
  assert.equal(
    await source.evaluate((node) => {
      const { top, bottom } = node.getBoundingClientRect();
      return top >= 0 && bottom <= globalThis.innerHeight;
    }),
    true,
    "the Source picker remains in the viewport after receiving focus",
  );
});

test("a failed status refresh keeps the Pod cards dated with their last observation", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  computeDriver.state.lines = [line(1, "steady output")];
  computeDriver.state.observedAt = "2026-09-30T12:00:00.000Z";
  const { page } = await newPage(t, fixture);
  await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  await trackSettledFetches(page);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revisionId, "logs"));
  await page.getByRole("log", { name: "Runtime log output" }).getByText("steady output").waitFor();
  await waitForIdleFetches(page);
  const cards = page.locator(".runtime-pod");
  const observation = page.locator(".agent-logs [aria-live='off']");
  const status = page.locator(".agent-logs > p > [role='status']");
  const initial = (await observation.textContent()) ?? "";
  assert.match(initial, /^Observed /);
  const cardCount = await cards.count();
  assert.ok(cardCount > 0);
  const statusPath = `/deployments/${revisionId}/runtime`;
  async function poll() {
    const response = page.waitForResponse((res) =>
      new URL(res.url()).pathname.endsWith(statusPath),
    );
    await page.clock.runFor(10_000);
    const result = await response;
    await waitForIdleFetches(page);
    return result.status();
  }

  // A Driver failure keeps the cards, but they must not read as current health: the status
  // line names when they were observed, and the Driver's own error text never reaches it.
  computeDriver.state.describeError = new Error("private cluster connection details");
  assert.equal(await poll(), 503);
  assert.equal(await cards.count(), cardCount);
  assert.equal(await observation.textContent(), "");
  const stale = (await status.textContent()) ?? "";
  assert.ok(
    stale.startsWith(
      `Showing runtime status last observed ${initial.slice("Observed ".length)}. Current runtime status is unavailable. Checking again shortly.`,
    ),
    stale,
  );
  assert.doesNotMatch(stale, /private cluster/);

  // The next poll still runs, and a fresh observation replaces the dated message.
  computeDriver.state.describeError = undefined;
  computeDriver.state.observedAt = "2026-09-30T12:02:00.000Z";
  assert.equal(await poll(), 200);
  const recovered = (await observation.textContent()) ?? "";
  assert.match(recovered, /^Observed /);
  assert.notEqual(recovered, initial);
  assert.equal(await status.textContent(), "");
  assert.equal(await cards.count(), cardCount);
});

test("a status poll that changes the log source starts its tail; retaining the source spends no read", async (t) => {
  const logs = await logsFixture(t);
  const state = logs.computeDriver.state;
  state.harnessPod = { ready: true };
  state.harnessLines = [line(1, "output from the selected Agent")];
  state.lines = [line(2, "output from the remaining Gateway")];
  const { page, requests } = await openRetainedLogs(t, logs, logs.fixture.credentials);
  const source = page.locator("#runtime-log-source");
  const pane = page.getByRole("log", { name: "Runtime log output" });
  await source.selectOption("agent");
  const agentLine = pane.getByText("output from the selected Agent");
  await agentLine.waitFor();
  const reads = () => logRequests(requests, logs.revisionId);
  const before = reads().length;

  // The status changes, but the selected Agent stream still exists.
  state.extraPods = [{ name: "another-gateway-pod", uid: randomUUID() }];
  await page.clock.runFor(10_000);
  await page.locator(".runtime-pod").getByText("another-gateway-pod").waitFor();
  await waitForIdleFetches(page);
  assert.equal(await source.inputValue(), "agent");
  assert.equal(await agentLine.isVisible(), true);
  assert.equal(reads().length, before);

  // The Agent Pod goes away. The picker already falls back to Gateway; the output must too.
  state.harnessPod = { created: false };
  await page.clock.runFor(10_000);
  await source.locator('option[value="agent"]:disabled').waitFor({ state: "attached" });
  await waitForIdleFetches(page);
  assert.equal(await source.inputValue(), "gateway");
  const next = reads().slice(before);
  assert.equal(next.length, 1, "read the new source once");
  const { searchParams } = new URL(next[0]!.path, logs.fixture.origin);
  assert.equal(searchParams.get("source"), "gateway");
  assert.equal(searchParams.get("tailLines"), "200");
  assert.equal(searchParams.has("cursor"), false);
  assert.equal(await agentLine.count(), 0);
  await pane.getByText("output from the remaining Gateway").waitFor();
});

test("a status poll that replaces the selected Pod drops even an in-flight page from it", async (t) => {
  const logs = await logsFixture(t);
  const state = logs.computeDriver.state;
  const old = { name: "gateway-before-rollout", uid: randomUUID() };
  state.extraPods = [old];
  const { page, requests } = await openRetainedLogs(t, logs, logs.fixture.credentials);
  const picker = page.locator("#runtime-log-pod");
  const pane = page.getByRole("log", { name: "Runtime log output" });
  state.readPodUid = old.uid;
  state.lines = [line(1, "output from the selected Pod")];
  await picker.selectOption({ label: old.name + " / gateway" });
  const oldLine = pane.getByText("output from the selected Pod");
  await oldLine.waitFor();

  const url = "**/runtime/logs?*cursor=*";
  const held = await holdRequests(t, page, url, { once: true, afterServer: true });
  const late = "last output from the old Pod";
  state.lines.push(line(2, late));
  await page.getByRole("button", { name: "Follow", exact: true }).click();
  await page.clock.runFor(2_000);
  await held.requested;
  const reads = () => logRequests(requests, logs.revisionId);
  const before = reads().length;
  const wasPainted = await watchPainted(page, { text: late });

  // The reader has already moved past the picker when its selection disappears.
  const previous = page.locator("#runtime-log-previous");
  await page.locator("#runtime-log-source").focus();
  await page.keyboard.press("Tab");
  assert.equal(await picker.evaluate((node) => node.matches(":focus-visible")), true);
  await page.keyboard.press("Tab");
  assert.equal(await previous.evaluate((node) => node.matches(":focus-visible")), true);
  state.extraPods = [];
  delete state.readPodUid;
  state.lines = [line(3, "first output from the remaining Pod")];
  await page.clock.runFor(10_000);
  await picker.waitFor({ state: "hidden" });
  assert.equal(await previous.evaluate((node) => node.matches(":focus-visible")), true);
  assert.equal(
    await picker
      .getByRole("option", { name: old.name + " / gateway", includeHidden: true })
      .count(),
    0,
  );
  assert.equal(await oldLine.count(), 0, "do not label the old output as the new selection");

  const delivered = page.waitForResponse(url);
  held.release();
  const oldResponse = await delivered;
  assert.equal(oldResponse.status(), 200);
  assert.ok((await oldResponse.text()).includes(late), "the old response really arrived");
  await pane.getByText("first output from the remaining Pod").waitFor();
  const next = reads().slice(before);
  assert.equal(next.length, 1, "read the replacement Pod once");
  const { searchParams } = new URL(next[0]!.path, logs.fixture.origin);
  assert.equal(searchParams.has("cursor"), false);
  assert.equal(searchParams.get("tailLines"), "200");
  assert.deepEqual(JSON.parse(await picker.inputValue()), [searchParams.get("pod"), "gateway"]);
  assert.equal(await wasPainted(), false, "the old response never repainted");
});

test("a rejected cursor starts one new view and later restarts wait for it", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  computeDriver.state.lines = [line(1, "first view line")];
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const url = detailUrl(fixture, namespace.id, agent.id, revisionId, "logs");
  await login(page, fixture, url);
  const pane = page.getByRole("log", { name: "Runtime log output" });
  await pane.getByText("first view line").waitFor();

  // Tamper with the first follow cursor, then hold the replacement view's read.
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  let state = "untouched";
  await page.route(`**/deployments/${revisionId}/runtime/logs?*`, async (route, request) => {
    const target = new URL(request.url());
    const cursor = target.searchParams.get("cursor");
    if (state === "untouched" && cursor !== null) {
      state = "tampered";
      const last = cursor.at(-1) === "A" ? "B" : "A";
      target.searchParams.set("cursor", `${cursor.slice(0, -1)}${last}`);
      await route.continue({ url: target.href });
      return;
    }
    if (state === "tampered" && cursor === null) {
      state = "holding";
      held.resolve();
      await release.promise;
      state = "released";
    }
    await route.continue();
  });
  await page.getByRole("button", { name: "Follow" }).click();
  await within(held.promise, "the replacement view's held log read");
  // A restart while the replacement read is in flight waits for it.
  computeDriver.state.lines = [line(1, "first view line"), line(2, "debug floor line")];
  const readsWhileHeld = logRequests(requests, revisionId).length;
  await page.getByLabel("Include debug").check();
  await settlePageRequests(page);
  assert.equal(logRequests(requests, revisionId).length, readsWhileHeld);
  release.resolve();
  await pane.getByText("debug floor line").waitFor();
  // The queued restart read the new debug view.
  const after = logRequests(requests, revisionId).at(-1);
  assert.ok(after);
  assert.equal(new URL(after.path, fixture.origin).searchParams.has("minLevel"), false);
  await page.getByRole("button", { name: "Following" }).click();
});

test("level chips and the text filter narrow only the loaded window; download saves the sanitized tail", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  const secret = `ghp_${randomUUID().replaceAll("-", "")}`;
  computeDriver.state.lines = [
    line(
      1,
      '{"time":"2026-09-30T12:00:01Z","level":"error","message":"model call failed","subsystem":"agents"}',
    ),
    line(
      2,
      '{"time":"2026-09-30T12:00:02Z","level":"warn","message":"slow channel","subsystem":"slack"}',
    ),
    line(
      3,
      '{"time":"2026-09-30T12:00:03Z","level":"info","message":"Gateway ready","subsystem":"gateway"}',
    ),
    line(4, `plain output with ${secret}`),
    line(5, '{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"delta":"hi"}}'),
    line(6, "Harness model authentication probe failed."),
    line(
      7,
      '{"time":"2026-09-30T12:00:07Z","level":"debug","message":"heartbeat tick","subsystem":"gateway"}',
    ),
  ];

  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const url = detailUrl(fixture, namespace.id, agent.id, revisionId, "logs");
  await login(page, fixture, url);
  const pane = page.getByRole("log", { name: "Runtime log output" });
  await pane.getByText("Gateway ready").waitFor();
  await page
    .getByText("Filters search only the lines loaded in this view, not the whole container log.")
    .waitFor();
  const reads = logRequests(requests, revisionId).length;
  // By default the server returns info and above; debug lines are never loaded.
  assert.ok(logRequests(requests, revisionId).every(({ path }) => path.includes("minLevel=info")));
  assert.equal(await pane.getByText("heartbeat tick").count(), 0);

  // Level chips hide lines client-side; withheld rows stay visible.
  const filters = page.getByRole("group", { name: "Log filters" });
  await filters.getByRole("button", { name: "info", exact: true }).click();
  await filters.getByRole("button", { name: "unknown", exact: true }).click();
  assert.equal(
    await filters.getByRole("button", { name: "info", exact: true }).getAttribute("aria-pressed"),
    "false",
  );
  await pane.getByText("Gateway ready").waitFor({ state: "hidden" });
  await pane.getByText(/plain output with/).waitFor({ state: "hidden" });
  // The wrapper's plain failure line is an error, so hiding `unknown` keeps it.
  await pane.getByText("Harness model authentication probe failed.").waitFor();
  assert.equal(await pane.getByText("model call failed").isVisible(), true);
  assert.equal(
    await pane.getByText("1 structured output line withheld (unrecognised_structured)").isVisible(),
    true,
  );
  await page
    .getByText(
      "Showing 3 of 5 loaded lines. Filters search only the lines loaded in this view, not the whole container log.",
    )
    .waitFor();

  // The text filter is case-insensitive over message, subsystem and fields.
  await filters.getByRole("button", { name: "info", exact: true }).click();
  await filters.getByRole("button", { name: "unknown", exact: true }).click();
  // At the bottom of the page, shortening the log used to move Filter away from the pointer.
  await page.keyboard.press("End");
  await page.waitForFunction(() => {
    const root = globalThis.document.documentElement;
    return root.scrollTop > 0 && root.scrollHeight - root.scrollTop <= root.clientHeight + 1;
  });
  const filter = page.getByRole("searchbox", { name: "Filter" });
  const box = await filter.boundingBox();
  assert.ok(box);
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.click(point.x, point.y);
  const atPointer = () =>
    filter.evaluate(
      (input, { x, y }) => input === globalThis.document.elementFromPoint(x, y),
      point,
    );
  assert.ok(await atPointer(), "the pointer starts over Filter");
  await page.getByLabel("Filter", { exact: true }).fill("SLACK");
  await pane.getByText("model call failed").waitFor({ state: "hidden" });
  assert.equal(await pane.getByText("slow channel").isVisible(), true);
  await page.getByText(/^Showing 1 of 5 loaded lines\./).waitFor();
  assert.ok(await atPointer(), "Filter stays under the pointer with one match");
  // Filtering never asks the server again.
  assert.equal(logRequests(requests, revisionId).length, reads);
  await page.getByLabel("Filter", { exact: true }).fill("");
  await pane.getByText("Gateway ready").waitFor();

  // Download: one request through the console session, saved under a stable name.
  const downloadRequest = page.waitForRequest((request) => request.url().includes("download=true"));
  const downloadEvent = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download" }).click();
  const request = await downloadRequest;
  const saved = await downloadEvent;
  const requested = new URL(request.url());
  assert.equal(requested.pathname.endsWith(`/deployments/${revisionId}/runtime/logs`), true);
  assert.deepEqual(Object.fromEntries(requested.searchParams), {
    source: "gateway",
    pod: computeDriver.podName({ id: revisionId }),
    container: "gateway",
    minLevel: "info",
    download: "true",
  });
  assert.equal(request.method(), "GET");
  const pod = computeDriver.podName({ id: revisionId });
  assert.equal(saved.suggestedFilename(), `${agent.id}-${revisionId}-gateway-${pod}.log`);
  const body = await readFile(await saved.path(), "utf8");
  assert.match(body, /ERROR openclaw \[agents\] model call failed/);
  assert.match(body, /plain output with \[redacted:token\]/);
  assert.match(body, /WITHHELD 1 unrecognised_structured/);
  assert.equal(body.includes(secret), false);
  assert.equal(body.includes("jsonrpc"), false);
  assert.equal(body.includes("heartbeat tick"), false);

  // Include debug starts a new server read without the level floor.
  await page.getByLabel("Include debug").check();
  await pane.getByText("heartbeat tick").waitFor();
  assert.equal(logRequests(requests, revisionId).at(-1)?.path.includes("minLevel="), false);
});

test("an operator without administer sees status but no log text and is never re-polled", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  computeDriver.state.lines = [line(1, "operator must not see this")];
  const { account: operator } = await logsMember(fixture, namespace, "runtime-operator", [
    "read",
    "operate",
  ]);
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const requests = apiRequests(page, fixture.origin);
  // A fake clock, so the 10 s status poll below runs without waiting it out in real time.
  await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  const url = detailUrl(fixture, namespace.id, agent.id, revisionId, "logs");
  await login(page, fixture, url, operator.credentials);

  await page.locator(".runtime-pod").getByRole("heading", { name: "Gateway" }).waitFor();
  await page.getByRole("tab", { name: "Runtime", selected: true }).waitFor();
  assert.equal(await page.getByRole("log", { name: "Runtime log output" }).count(), 0);
  assert.equal(await page.getByText("operator must not see this").count(), 0);
  assert.equal(await page.getByRole("button", { name: "Refresh logs" }).count(), 0);
  // The permission answer says log text is denied, so the read the API would refuse and audit
  // is never sent (finding D758).
  const denied = logRequests(requests, revisionId).length;
  assert.equal(denied, 0);
  // Log text was never allowed, so the refusal revokes nothing: status is not asked again at
  // once (finding 1597's re-ask is for a revocation).
  await settlePageRequests(page);
  assert.equal(
    requests.filter(({ path }) => path.endsWith(`/deployments/${revisionId}/runtime`)).length,
    1,
  );
  // Status keeps polling every 10 s; the denied log view is not requested again.
  await page.clock.runFor(10_000);
  await waitForCondition(
    () =>
      requests.filter(({ path }) => path.endsWith(`/deployments/${revisionId}/runtime`)).length >=
      2,
    "the runtime strip refreshes",
  );
  await waitForIdleFetches(page);
  assert.equal(logRequests(requests, revisionId).length, denied);
});

test("a log reader without operate reads log text in the Logs tab without runtime status", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  computeDriver.state.restartCount = 1;
  computeDriver.state.lines = [line(1, "log reader can see this")];
  computeDriver.state.previousLines = [line(0, "output before the restart")];
  const { account: reader } = await logsMember(fixture, namespace, "runtime-log-reader", [
    "read",
    "read_logs",
  ]);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const url = detailUrl(fixture, namespace.id, agent.id, revisionId, "logs");
  await login(page, fixture, url, reader.credentials);

  // Runtime status needs operate; log text needs only read_logs, so the tab still reads it. The
  // reader holds AgentRevision read, so the strip asks only for operate (finding D753).
  await page.getByText(RUNTIME_STATUS_OPERATE_DENIED, { exact: true }).waitFor();
  const pane = page.getByRole("log", { name: "Runtime log output" });
  await pane.getByText("log reader can see this").waitFor();
  const pod = computeDriver.podName({ id: revisionId });
  await page.getByText(`Showing gateway in ${pod}.`).waitFor();
  assert.equal(await page.locator(".runtime-pod").count(), 0);
  await waitForEnabled(page.locator("#runtime-log-source"));
  // Without status the console names no Pod; OCC reads the source's current Pod.
  const [first] = logRequests(requests, revisionId);
  assert.ok(first);
  assert.equal(new URL(first.path, fixture.origin).searchParams.has("pod"), false);
  // The download is named after the Pod the page read, as with a Pod picker.
  const downloadResponse = page.waitForResponse((response) =>
    response.url().includes("download=true"),
  );
  const downloadEvent = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download" }).click();
  const saved = await downloadEvent;
  assert.equal(saved.suggestedFilename(), `${agent.id}-${revisionId}-gateway-${pod}.log`);
  const currentResponse = await downloadResponse;
  assert.equal(currentResponse.status(), 200);
  assert.equal(
    currentResponse.headers()["content-disposition"],
    `attachment; filename="${agent.id}-${revisionId}-gateway-${pod}.log"`,
  );
  const currentBody = await readFile(await saved.path(), "utf8");
  assert.equal(currentBody, await currentResponse.text());
  assert.match(currentBody.split("\n")[0] ?? "", / instance=current /);
  assert.match(currentBody, /log reader can see this/);
  assert.equal(currentBody.includes("output before the restart"), false);

  // A Pod can disappear after the page read but before this separate audited read.
  // The real Compute fixture reports no current Harness Pod; OCC emits stream:null.
  computeDriver.state.harnessPod = { ready: true };
  computeDriver.state.harnessLines = [line(1, "last Harness Pod output")];
  await page.locator("#runtime-log-source").selectOption("agent");
  await pane.getByText("last Harness Pod output").waitFor();
  computeDriver.state.harnessPod = { created: false };
  const noPodResponse = page.waitForResponse((response) =>
    response.url().includes("download=true"),
  );
  const noPodDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download" }).click();
  const emptyResponse = await noPodResponse;
  const emptyDownload = await noPodDownload;
  assert.equal(emptyResponse.status(), 200);
  const downloadQuery = new URL(emptyResponse.url()).searchParams;
  assert.equal(downloadQuery.has("pod"), false);
  assert.equal(downloadQuery.has("cursor"), false);
  const emptyBytes = await emptyResponse.body();
  const [header] = emptyBytes.toString("utf8").split("\n");
  assert.ok(header);
  assert.ok(header.startsWith(`# agent=${agent.id} revision=${revisionId} source=agent `));
  assert.equal(header.includes(" pod="), false);
  assert.match(header, / instance=current /);
  assert.equal(emptyBytes.includes("last Harness Pod output"), false);
  assert.equal(emptyDownload.suggestedFilename(), `${agent.id}-${revisionId}-agent-no-pod.log`);
  assert.deepEqual(await readFile(await emptyDownload.path()), emptyBytes);
  computeDriver.state.harnessPod = undefined;
  await page.locator("#runtime-log-source").selectOption("gateway");
  await pane.getByText("log reader can see this").waitFor();

  // The page's stream reports the restart, so the previous instance is readable.
  await page.getByLabel("Previous instance").check();
  await pane.getByText("output before the restart").waitFor();
  // Both the API attachment and the Console save identify this separate instance.
  const previousResponse = page.waitForResponse((response) =>
    response.url().includes("download=true"),
  );
  const previousDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download" }).click();
  const priorResponse = await previousResponse;
  const priorDownload = await previousDownload;
  assert.equal(priorResponse.status(), 200);
  assert.equal(new URL(priorResponse.url()).searchParams.get("previous"), "true");
  assert.equal(
    priorResponse.headers()["content-disposition"],
    `attachment; filename="${agent.id}-${revisionId}-gateway-${pod}-previous.log"`,
  );
  assert.equal(
    priorDownload.suggestedFilename(),
    `${agent.id}-${revisionId}-gateway-${pod}-previous.log`,
  );
  const priorBody = await readFile(await priorDownload.path(), "utf8");
  assert.equal(priorBody, await priorResponse.text());
  assert.match(priorBody.split("\n")[0] ?? "", / instance=previous /);
  assert.match(priorBody, /output before the restart/);
  assert.equal(priorBody.includes("log reader can see this"), false);
  await page.getByLabel("Previous instance").uncheck();
  await pane.getByText("log reader can see this").waitFor();

  // Follow continues the view with its cursor.
  computeDriver.state.lines = [line(1, "log reader can see this"), line(2, "a later line")];
  await page.getByRole("button", { name: "Follow" }).click();
  await pane.getByText("a later line").waitFor();
  assert.ok(logRequests(requests, revisionId).some(({ path }) => path.includes("cursor=v2.")));
  await page.getByRole("button", { name: "Following" }).click();

  // A source this version does not have is explained, not a generic failure.
  await page.locator("#runtime-log-source").selectOption("sandbox");
  await page.getByText(/This version has no sandbox log source/).waitFor();

  // Reopening the tab remembers the status denial and still reads log text; with no
  // Pod list there is no Harness hint.
  const statusReads = () =>
    requests.filter(({ path }) => path.endsWith(`/deployments/${revisionId}/runtime`)).length;
  const before = statusReads();
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByRole("tab", { name: "Logs", exact: true }).click();
  await pane.getByText("log reader can see this").waitFor();
  await waitForEnabled(page.locator("#runtime-log-source"));
  assert.equal(statusReads(), before);
  assert.equal(await page.getByRole("note").count(), 0);
});

test("the Logs tab explains cluster RBAC, unsupported Drivers and unavailable reads", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  const { RuntimeLogsForbiddenByClusterError } = await import("../../packages/occ/src/index.ts");
  computeDriver.state.readError = new RuntimeLogsForbiddenByClusterError();
  const { page } = await newPage(t, fixture);
  const url = detailUrl(fixture, namespace.id, agent.id, revisionId, "logs");
  await login(page, fixture, url);
  await page
    .getByText(/Ask your platform operator to enable agentRuntimeLogs in the Helm chart/)
    .waitFor();

  computeDriver.state.readError = new Error(`private detail ${randomUUID()}`);
  await page.getByRole("button", { name: "Refresh logs" }).click();
  await page.getByText(/Runtime status or logs are unavailable/).waitFor();
  assert.equal(await page.getByText(/private detail/).count(), 0);

  computeDriver.state.readError = undefined;
  computeDriver.state.describeError = new Error("cluster unreachable");
  computeDriver.runtimeLogging = "driver";
  await page.reload();
  await page
    .getByText(/This Compute Driver does not expose runtime status or logs/)
    .first()
    .waitFor();
});

// Finding 2929. A version with no running Pod leaves Previous instance, Follow, Refresh logs and
// Download unavailable, and the output status says why. They were natively disabled, so Tab
// skipped them and that reason; each stays in the Tab order now, described by it.
test("log controls a version with no running Pod leaves unavailable name that reason", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  computeDriver.state.gatewayPod = false;
  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revisionId, "logs"));
  const reason = "This version has no running Pod for this source.";
  await page.getByRole("status").filter({ hasText: reason }).waitFor();
  for (const control of [
    page.getByLabel("Previous instance"),
    page.getByRole("button", { name: "Follow" }),
    page.getByRole("button", { name: "Refresh logs" }),
    page.getByRole("button", { name: "Download" }),
  ]) {
    assert.equal(await control.isDisabled(), true);
    await expectReachableReason(page, control, reason);
  }
  // No read was sent for a selection with no Pod.
  assert.equal(computeDriver.calls.filter(({ operation }) => operation === "read").length, 0);
});

// Finding 2975 (dogfood r56 row 12, r59 row 23). The Agent was stopped and redeployed from
// elsewhere while its Logs stayed open: the view kept the stopped version, still named as
// selected for service, and said only that it had no running Pod. Its status poll now rereads
// the Agent, so the page names the new version and the view links to that version's Logs.
test("Logs of a stopped version name the redeployed version and link to its Logs", async (t) => {
  const logs = await logsFixture(t);
  const { fixture, computeDriver, namespace, agent, revisionId, agentPath } = logs;
  computeDriver.state.lines = [line(1, "the first version serves")];
  // The Agent's own address, as the dogfood reader opened it: no version chosen.
  const page = await openLogsWithClock(t, logs, undefined);
  const pane = runtimeLogOutput(page);
  await pane.getByText("the first version serves").waitFor();
  const notice = page.locator(".log-running-version");
  const noPod = "This version has no running Pod for this source.";

  // A stop leaves no version running: the view says so and names no other version.
  await logs.requestStop();
  computeDriver.state.podlessRevisions.push(revisionId);
  await page.clock.runFor(10_000);
  await page.getByRole("status").filter({ hasText: noPod }).waitFor();
  // The reread shows the stop on the page, which a poll of the version alone never did.
  await page.getByText("Stop requested", { exact: true }).waitFor();
  assert.equal(await notice.innerText(), "");

  // Another operator deploys a new version; the next poll names it and links to its Logs.
  const before = (await fixture.request("GET", agentPath)).data;
  const { revision } = await fixture.seedActiveAgentRevision(
    namespace.id,
    agent.id,
    before.activeRevisionId,
  );
  await page.clock.runFor(10_000);
  await notice.getByText("v2 is selected for service.").waitFor();
  assert.match(await page.locator("main").innerText(), /Selected for service\s+v2/);
  // The stopped version stays selected and keeps its true no-Pod reason.
  assert.equal(new URL(page.url()).searchParams.get("revision"), null);
  await expectReachableReason(page, page.getByRole("button", { name: "Refresh logs" }), noPod);
  const open = notice.getByRole("link", { name: "Open v2 Logs" });
  await open.click();
  await page.waitForURL((url) => url.searchParams.get("revision") === revision.id);
  await page.getByText(computeDriver.podName(revision)).first().waitFor();
  await waitForEnabled(page.getByRole("button", { name: "Refresh logs" }));
  assert.equal(await notice.innerText(), "");

  // The version selected for service names no other version when its own Pod is gone.
  computeDriver.state.podlessRevisions.push(revision.id);
  const agentReads = await settledFetches(page, agentPath);
  await page.clock.runFor(10_000);
  await page.getByRole("status").filter({ hasText: noPod }).waitFor();
  await waitForSettledFetches(page, agentPath, agentReads + 1);
  assert.equal(await notice.innerText(), "");
});

// A version picked on purpose stays selected. The Logs notice only links to the version
// selected for service after an Agent read confirms it.
test("Logs of an older version stay on it and link only to a confirmed serving version", async (t) => {
  const logs = await logsFixture(t);
  const { fixture, computeDriver, namespace, agent, revisionId, agentPath } = logs;
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id, revisionId);
  computeDriver.state.podlessRevisions.push(revisionId);
  const agentUrl = `${fixture.origin}${agentPath}`;
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await trackSettledFetches(page);
  await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  let agentUnavailable = false;
  const unavailable = apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Agent unavailable.");
  await page.route(agentUrl, (route) =>
    agentUnavailable && route.request().method() === "GET"
      ? route.fulfill(unavailable)
      : route.fallback(),
  );
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revisionId, "logs"));
  const notice = page.locator(".log-running-version");
  const caption = notice.getByText("v2 is selected for service.");
  const noPod = page
    .getByRole("status")
    .filter({ hasText: "This version has no running Pod for this source." });
  await caption.waitFor();
  await noPod.waitFor();
  const viewedUrl = page.url();
  assert.equal(new URL(viewedUrl).searchParams.get("revision"), revisionId);
  const link = notice.getByRole("link", { name: "Open v2 Logs" });
  const target = await link.getAttribute("href");
  assert.ok(target);
  const href = new URL(target, viewedUrl);
  assert.equal(href.searchParams.get("revision"), revision.id);
  assert.equal(href.searchParams.get("tab"), "logs");
  const serving = await fixture.request("GET", agentPath);
  assert.equal(serving.status, 200);
  assert.equal(serving.data.activeRevisionId, revision.id);
  assert.equal(serving.data.desiredRuntimeState, "running");

  // A status poll still sees the empty runtime, but its best-effort Agent read fails.
  const agentReads = await settledFetches(page, agentPath);
  agentUnavailable = true;
  const failed = responseTo(page, "GET", agentUrl);
  await page.clock.runFor(10_000);
  assert.equal((await failed).status(), 503);
  await waitForSettledFetches(page, agentPath, agentReads + 1);
  assert.equal(
    await notice.innerText(),
    "",
    "hide the alternate version after a failed Agent read",
  );
  assert.equal(await link.count(), 0);
  assert.equal(await noPod.isVisible(), true);
  assert.equal(page.url(), viewedUrl);

  // The same version is still selected, so the notice must return even with the same label.
  agentUnavailable = false;
  const confirmed = responseTo(page, "GET", agentUrl);
  await page.clock.runFor(10_000);
  assert.equal((await confirmed).status(), 200);
  await caption.waitFor();
  assert.equal(await link.getAttribute("href"), target);
  assert.equal(page.url(), viewedUrl);
  assert.deepEqual(
    requests.filter(({ method, path }) => method !== "GET" && path.startsWith(agentPath)),
    [],
  );

  // Hold a successful Logs read until a later Deployment overview fails to refresh history.
  await waitForIdleFetches(page);
  const release = await holdAgentRead(t, page, agentUrl, async () => {
    await page.clock.runFor(10_000);
  });
  const historyUrl = `${agentUrl}/revisions`;
  await page.route(historyUrl, (route) =>
    route.request().method() === "GET" ? route.fulfill(unavailable) : route.fallback(),
  );
  await page.getByRole("tab", { name: "Deployment", exact: true }).click();
  const overviewAgent = responseTo(page, "GET", agentUrl);
  const failedHistory = responseTo(page, "GET", historyUrl);
  await page.getByRole("button", { name: "Refresh deployment", exact: true }).click();
  assert.equal((await overviewAgent).status(), 200);
  assert.equal((await failedHistory).status(), 503);
  const summary = page.getByRole("region", { name: "Agent state at a glance" });
  await summary.getByText("Last known selection", { exact: true }).waitFor();
  assert.match(await summary.innerText(), /Last known selection\s+v2/);
  await page.unroute(historyUrl);

  // Returning to Logs and delivering the older answer cannot confirm the last known selection.
  await page.getByRole("tab", { name: "Logs", exact: true }).click();
  await noPod.waitFor();
  const returnedUrl = page.url();
  assert.equal(new URL(returnedUrl).searchParams.get("revision"), revisionId);
  assert.equal(await notice.innerText(), "", "clear the version notice while Logs is parked");
  assert.equal((await release()).activeRevisionId, revision.id);
  await waitForIdleFetches(page);
  assert.match(await summary.innerText(), /Last known selection\s+v2/);
  assert.equal(await link.count(), 0);
  assert.equal(page.url(), returnedUrl);

  // Only a fresh Agent read restores the confirmed summary and the same Logs link.
  const recovered = responseTo(page, "GET", agentUrl);
  await page.clock.runFor(10_000);
  assert.equal((await recovered).status(), 200);
  await caption.waitFor();
  assert.match(await summary.innerText(), /Selected for service\s+v2/);
  assert.equal(await link.getAttribute("href"), target);
  assert.equal(page.url(), returnedUrl);

  // Once the Agent is stopped, no version runs, so the view names none.
  await logs.requestStop();
  await page.clock.runFor(10_000);
  await page.getByText("Stop requested", { exact: true }).waitFor();
  await waitForCondition(
    async () => (await notice.innerText()) === "",
    "the notice still names a version after the stop",
  );
});

// A redeploy from elsewhere usually replaces the version while the Agent keeps running: only the
// selected version changes. The poll's Agent reread must see that change alone (finding 2975).
// The notice is redrawn only when the version it names changes, so a keyboard reader on its link
// keeps focus through later polls.
test("Logs of a version replaced while the Agent runs name the new version and keep focus on its link", async (t) => {
  const logs = await logsFixture(t);
  const { fixture, computeDriver, namespace, agent, revisionId, agentPath } = logs;
  computeDriver.state.lines = [line(1, "the first version serves")];
  const page = await openLogsWithClock(t, logs, undefined);
  await runtimeLogOutput(page).getByText("the first version serves").waitFor();
  const notice = page.locator(".log-running-version");

  // Another operator's deployment selects v2 and v1's Pod goes; the Agent stays running.
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id, revisionId);
  computeDriver.state.podlessRevisions.push(revisionId);
  assert.equal((await fixture.request("GET", agentPath)).data.desiredRuntimeState, "running");
  await page.clock.runFor(10_000);
  await notice.getByText("v2 is selected for service.").waitFor();
  const open = notice.getByRole("link", { name: "Open v2 Logs" });
  const href = new URL((await open.getAttribute("href")) ?? "", page.url());
  assert.equal(href.searchParams.get("revision"), revision.id);

  await open.focus();
  for (let poll = 0; poll < 2; poll += 1) {
    await settleAgentPoll(page, agentPath);
    assert.equal(
      await open.evaluate((node) => node === globalThis.document.activeElement),
      true,
      `poll ${poll + 1} keeps focus on the link`,
    );
  }
});

// The same poll shows a deletion from elsewhere. A stopped Agent being deleted keeps its version
// and requested runtime state, so the deleting status alone must update the page, which then
// shows only its deletion row.
test("Logs of a stopped version show a deletion from elsewhere", async (t) => {
  const logs = await logsFixture(t);
  const { fixture, computeDriver, revisionId, agentPath } = logs;
  await logs.requestStop();
  computeDriver.state.podlessRevisions.push(revisionId);
  const page = await openLogsWithClock(t, logs, logs.revisionId);
  await page
    .getByRole("status")
    .filter({ hasText: "This version has no running Pod for this source." })
    .waitFor();
  const before = (await fixture.request("GET", agentPath)).data;
  assert.equal((await fixture.request("DELETE", agentPath)).status, 202);
  const after = (await fixture.request("GET", agentPath)).data;
  assert.equal(after.status, "deleting");
  assert.equal(after.activeRevisionId, before.activeRevisionId);
  assert.equal(after.desiredRuntimeState, before.desiredRuntimeState);
  await advanceAgentPoll(page, agentPath);
  await page.locator(".badge").filter({ hasText: "Deleting" }).waitFor();
  assert.equal(await runtimeLogOutput(page).count(), 0);
});

// The notice rests on runtime status: without a Pod answer the view cannot say this version has
// none. A status poll refused after operate is revoked clears it, and none follows to redraw it.
test("a refused status poll clears the notice naming the version selected for service", async (t) => {
  const logs = await logsFixture(t);
  const { fixture, computeDriver, namespace, agent, revisionId } = logs;
  await fixture.seedActiveAgentRevision(namespace.id, agent.id, revisionId);
  computeDriver.state.podlessRevisions.push(revisionId);
  const { account, role } = await logsMember(fixture, namespace, "notice-revoke", [
    "read",
    "operate",
    "read_logs",
  ]);
  const { page } = await newPage(t, fixture);
  await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, revisionId, "logs"),
    account.credentials,
  );
  const notice = page.locator(".log-running-version");
  await notice.getByText("v2 is selected for service.").waitFor();

  changeGrant(role, "operate", false);
  await Promise.all([expectGetStatus(page, revisionRuntime(logs), 403), page.clock.runFor(10_000)]);
  await waitForCondition(
    async () => (await notice.innerText()) === "",
    "the notice stays after the status refusal",
  );
});

// The Agent's own Logs address (no version chosen) open on v1, whose deployment completed, as
// `credentials`. v1 then runs without its Pod, and another session stops the Agent; the worker's
// stop clears its selected version. `poll` runs one status poll (10 s), which rereads the Agent,
// and answers the version list reads so far.
async function openStoppedLogs(
  t: TestContext,
  logs: LogsFixture,
  credentials = logs.fixture.credentials,
  pageOptions = {},
) {
  const { fixture, computeDriver, namespace, agent, revisionId, agentPath } = logs;
  computeDriver.state.lines = [line(1, "the first version serves")];
  const revisionsPath = `${agentPath}/revisions`;
  const { page } = await newPage(t, fixture, pageOptions);
  // The first version's deployment completed, as the worker records it.
  await page.route(`${fixture.origin}${agentPath}/deployments/${revisionId}`, (route) =>
    route.fulfill(succeededDeployment(namespace, agent, revisionId)),
  );
  await trackSettledFetches(page);
  await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, undefined, "logs"),
    credentials,
  );
  await page
    .getByRole("log", { name: "Runtime log output" })
    .getByText("the first version serves")
    .waitFor();
  const summary = page.getByRole("region", { name: "Agent state at a glance" });
  const shows = (pattern: RegExp) =>
    waitForCondition(async () => pattern.test(await summary.innerText()), String(pattern));
  await shows(/Latest visible deployment\s+v1\s+·\s+Completed/);
  const poll = async () => {
    // The runtime status route admits each caller 2 reads a second per Agent after a burst of
    // 10, in real time; longer runs of polls stay under that.
    await new Promise((resolve) => setTimeout(resolve, 500));
    await settleAgentPoll(page, agentPath);
    return settledFetches(page, revisionsPath);
  };

  // The selected version runs without its Pod: the polls list no versions.
  computeDriver.state.podlessRevisions.push(revisionId);
  const running = await poll();
  await page
    .getByRole("status")
    .filter({ hasText: "This version has no running Pod for this source." })
    .waitFor();
  assert.equal(await poll(), running);

  await logs.requestStop();
  await logs.clearActiveRevision(revisionId);
  await poll();
  await shows(/Selected for service\s+None/);
  return { page, shows, poll };
}

async function routeQueuedDeployment(
  page: Page,
  { fixture, namespace, agent, agentPath }: LogsFixture,
  { id, createdAt }: Pick<AgentRevisionWire, "id" | "createdAt">,
) {
  await page.route(`${fixture.origin}${agentPath}/deployments/${id}`, (route) =>
    route.fulfill(
      deploymentStatusResponse(
        { id, namespaceId: namespace.id, agentId: agent.id, createdAt },
        { status: "queued", attempt: undefined, nextAttemptAt: undefined },
      ),
    ),
  );
}

// Finding 2978 (dogfood r60, D818). The Agent was stopped and redeployed from elsewhere while its
// Logs stayed open, and the new version's deployment failed. A failed deployment selects no
// version, so the Agent read each poll makes showed only that the Agent runs again: the page kept
// the stopped version's "Completed", listed no newer version, and nothing said a deployment had
// failed. While the Agent runs with no version selected, the poll now lists the versions again,
// so the page shows the newer version's deployment and its failure. It does not list them while
// a version is selected or while the newest deployment is in progress, and with no change to
// the Agent at most once a minute (finding 2988).
test("Logs of a stopped version show a redeploy from elsewhere that failed", async (t) => {
  const logs = await logsFixture(t);
  const { fixture, namespace, agent } = logs;
  const { page, shows, poll } = await openStoppedLogs(t, logs);

  // It deploys a new version, which runs with no version selected while its deployment is queued.
  // The in-memory app has no worker records, so the record is the API's shape, fulfilled.
  const deployed = await fixture.deployAgent(namespace.id, agent.id);
  await routeQueuedDeployment(page, logs, deployed);
  const queued = await poll();
  await shows(/Latest visible deployment\s+v2\s+·\s+Queued/);
  assert.equal(await poll(), queued);

  // The deployment fails: the page names it as the latest one and leads with its failure.
  await routeFailedDeployment(page, fixture, {
    namespaceId: namespace.id,
    agentId: agent.id,
    deploymentId: deployed.id,
    code: "RUNTIME_MODEL_PROBE_TIMEOUT",
  });
  await poll();
  await shows(/Latest visible deployment\s+v2\s+·\s+Failed/);
  await page.getByRole("region", { name: "Deployment needs attention" }).waitFor();
  const failed = await poll();
  assert.equal(await poll(), failed);
});

// Finding 2988. After a failed redeploy the Agent runs with no version selected, and another
// redeploy leaves its read unchanged, so the page stayed on v2's failure while v3 was queued,
// and showed v2's error again once v3 failed. With no change, the poll lists the versions once a
// minute: v3 shows within a minute, then its own failure.
test("Logs show a second redeploy from elsewhere after a failed one, then its own failure", async (t) => {
  const logs = await logsFixture(t);
  const { fixture, namespace, agent, agentPath } = logs;
  const { page, shows, poll } = await openStoppedLogs(t, logs);
  const second = await fixture.deployAgent(namespace.id, agent.id);
  await routeFailedDeployment(page, fixture, {
    namespaceId: namespace.id,
    agentId: agent.id,
    deploymentId: second.id,
    code: "RUNTIME_MODEL_PROBE_TIMEOUT",
  });
  const listed = await poll();
  await shows(/Latest visible deployment\s+v2\s+·\s+Failed/);

  // Another session deploys again. The Agent read is the same as after v2's failure.
  const before = (await fixture.request("GET", agentPath)).data;
  const third = await fixture.deployAgent(namespace.id, agent.id);
  const after = (await fixture.request("GET", agentPath)).data;
  assert.deepEqual(
    [after.desiredRuntimeState, after.activeRevisionId, after.status],
    [before.desiredRuntimeState, before.activeRevisionId, before.status],
  );
  await routeQueuedDeployment(page, logs, third);
  // Polls soon after the last list read do not read it again; one within the minute after does.
  for (let index = 0; index < 3; index += 1) {
    assert.equal(await poll(), listed, `poll ${index + 1} lists the versions`);
  }
  for (let index = 0; index < 4; index += 1) {
    await poll();
  }
  await shows(/Latest visible deployment\s+v3\s+·\s+Queued/);
  // Once v3 is listed, its queued deployment stops the list reads.
  assert.equal(await settledFetches(page, `${agentPath}/revisions`), listed + 1);

  // v3 fails: the page leads with v3's failure, not v2's.
  await routeFailedDeployment(page, fixture, {
    namespaceId: namespace.id,
    agentId: agent.id,
    deploymentId: third.id,
  });
  await poll();
  await shows(/Latest visible deployment\s+v3\s+·\s+Failed/);
  const attention = page.getByRole("region", { name: "Deployment needs attention" });
  await attention.getByText("v3 deployment failed", { exact: true }).waitFor();
  const shown = await attention.innerText();
  assert.match(shown, /v3 did not deploy successfully \(DEPENDENCY_UNAVAILABLE\)/);
  assert.doesNotMatch(shown, /v2|RUNTIME_MODEL_PROBE_TIMEOUT/);

  // Within the minute after v3 was listed, another session stops the Agent and deploys v4. Only
  // an unchanged Agent waits for the minute: the poll that sees it running again lists v4 at once.
  await logs.requestStop();
  const beforeFourth = await poll();
  const fourth = await fixture.deployAgent(namespace.id, agent.id);
  await routeQueuedDeployment(page, logs, fourth);
  assert.equal(await poll(), beforeFourth + 1, "the poll after the redeploy lists the versions");
  await shows(/Latest visible deployment\s+v4\s+·\s+Queued/);
});

// Bind the response to a newly sent request. An earlier poll can answer at the same URL.
function nextGet(page: Page, matches: (url: URL) => boolean) {
  return page.waitForRequest((r) => r.method() === "GET" && matches(new URL(r.url())));
}

async function expectGetStatus(page: Page, matches: (url: URL) => boolean, expected: number) {
  const answer = nextGet(page, matches).then((request) => request.response());
  const response = await within(answer, "the next GET response");
  assert.ok(response, "the GET received a response");
  assert.equal(response.status(), expected);
}

async function holdGet(
  t: TestContext,
  page: Page,
  matches: (url: URL) => boolean,
  read: () => Promise<unknown>,
  fulfill?: Parameters<Route["fulfill"]>[0],
) {
  const held = await holdRequests(t, page, matches, {
    once: true,
    method: "GET",
    ...(fulfill ? { fulfill } : { afterServer: true }),
  });
  const [request, answer] = await Promise.all([
    nextGet(page, matches),
    within(held.requested, "the held GET"),
    read(),
  ]);
  if (!fulfill) {
    assert.equal(answer?.status(), 200);
  }
  return async () => {
    const delivered = page.waitForResponse((response) => response.request() === request);
    held.release();
    return { response: await delivered, answer };
  };
}

async function holdAgentRead(
  t: TestContext,
  page: Page,
  url: string,
  read: () => Promise<unknown>,
) {
  const release = await holdGet(t, page, (candidate) => candidate.href === url, read);
  return async () => {
    const { response, answer } = await release();
    assert.equal(response.status(), 200);
    assert.ok(answer);
    const body = await response.body();
    assert.ok(body.equals(await answer.body()), "the held Agent answer reached the browser");
    const { data }: { data: AgentWire } = JSON.parse(body.toString());
    return data;
  };
}

// Finding 2998. Each Logs status poll rereads the Agent while the viewed version has no running
// Pod. A reread sent before this page's own Stop and answered after it carried the running state
// from before the Stop: the page showed "Not running" and offered Stop Agent again over "Stop
// requested" until the next poll. An answer that a newer Agent state overtook is now dropped.
test("a Logs reread answered after this page's Stop keeps the Stop", async (t) => {
  const logs = await logsFixture(t);
  const { fixture, namespace, agent, agentPath } = logs;
  const { page, shows, poll } = await openStoppedLogs(t, logs);
  // Another session deploys v2, which stays queued: the Agent runs with no version selected.
  const deployed = await fixture.deployAgent(namespace.id, agent.id);
  await routeQueuedDeployment(page, logs, deployed);
  await poll();
  await shows(/Latest visible deployment\s+v2\s+·\s+Queued/);
  const stopRow = page.getByRole("region", { name: "Stop Agent", exact: true });
  const stop = stopRow.getByRole("button", { name: "Stop Agent", exact: true });

  // The next poll's Agent read takes the server's answer now, while the Agent still runs, and
  // is answered only after this page's Stop.
  const agentReads = await settledFetches(page, agentPath);
  const release = await holdAgentRead(t, page, `${fixture.origin}${agentPath}`, async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await page.clock.runFor(10_000);
  });
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await stop.click();
  await page
    .getByRole("dialog", { name: "Stop this Agent?" })
    .getByRole("button", { name: "Stop Agent", exact: true })
    .click();
  // v2 is still queued and no version is selected, so this Stop cancels a first deployment.
  const requested = stopRow.getByText(STOP_REQUESTED_FIRST_DEPLOYMENT, { exact: true });
  await requested.waitFor();
  assert.equal((await fixture.request("GET", agentPath)).data.desiredRuntimeState, "stopped");

  // The pre-Stop answer lands: the page keeps the Stop it accepted.
  assert.equal((await release()).desiredRuntimeState, "running");
  await waitForSettledFetches(page, agentPath, agentReads + 1);
  await waitForIdleFetches(page);
  await shows(/Runtime\s+Stop requested/);
  assert.equal(await requested.count(), 1);
  assert.equal(await stop.count(), 0);
  assert.equal(await stopRow.getByRole("button", { name: "Request Stop again" }).count(), 1);
});

// Finding 2988. A caller with read on some versions only is never listed a newer one it cannot
// read, so the Agent ran with no version selected beside the listed v1's "Completed", and each
// 10 s poll listed the versions again and rebuilt the version chooser, which closed it if open.
// A list read with nothing new now leaves the chooser as it is, and with no change to the Agent
// the poll lists the versions at most once a minute.
test("Logs of a redeploy the caller cannot read list the versions once a minute and keep the chooser", async (t) => {
  const logs = await logsFixture(t);
  const { fixture, namespace, agent, revisionId, agentPath } = logs;
  const { account } = await logsMember(
    fixture,
    namespace,
    "hidden-newer",
    ["read", "operate", "read_logs"],
    { versionRead: false },
  );
  // Read on v1 alone, through the real Native IAM Driver.
  grantRole(fixture.policy, account.principal.id, {
    id: "role-hidden-newer-v1",
    namespaceId: namespace.id,
    permissions: { agent_revision: ["read"] },
    resource: { kind: "agent_revision", id: revisionId },
  });
  const { page, poll } = await openStoppedLogs(t, logs, account.credentials);
  const revisionsPath = `${agentPath}/revisions`;

  // Another session deploys v2, which this caller cannot read: the list still shows v1 alone.
  const hidden = await fixture.deployAgent(namespace.id, agent.id);
  const listed = await poll();
  const chooser = page.locator("#revision-selector");
  assert.deepEqual(
    await chooser
      .locator("option")
      .evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value)),
    ["draft", revisionId],
  );
  assert.ok(!(await page.locator("main").innerText()).includes(hidden.id));
  const node = await chooser.elementHandle();
  assert.ok(node);
  await chooser.focus();
  const kept = async () =>
    node.evaluate((select) => select.isConnected && select === globalThis.document.activeElement);

  for (let index = 0; index < 3; index += 1) {
    assert.equal(await poll(), listed, `poll ${index + 1} lists the versions`);
    assert.equal(await kept(), true, `poll ${index + 1} keeps the focused chooser`);
  }
  for (let index = 0; index < 4; index += 1) {
    await poll();
    assert.equal(await kept(), true, `poll ${index + 4} keeps the focused chooser`);
  }
  assert.equal(await settledFetches(page, revisionsPath), listed + 1);
});

// Finding 3000 (dogfood r62, D824). A caller with read on v1 alone opened the Agent while v2, which
// she cannot read, was selected for service. Logs of that version read no runtime status (finding
// D794), so they polled nothing, and a refocus recheck read the Agent without applying it: a stop
// and a redeploy made elsewhere left "A version you cannot read" selected until a reload.
async function openUnreadableCurrent(
  t: TestContext,
  logs: LogsFixture,
  name: string,
  tab: string,
  actions: PermissionAction[] = ["read", "operate", "read_logs"],
  pageOptions = {},
) {
  const { fixture, computeDriver, namespace, agent, revisionId } = logs;
  computeDriver.state.lines = [line(1, "the hidden version serves")];
  const { account } = await logsMember(fixture, namespace, name, actions, {
    versionRead: false,
  });
  // Read on v1 alone, through the real Native IAM Driver.
  const grantVersion = (id: string) =>
    grantRole(fixture.policy, account.principal.id, {
      id: `role-${name}-${id}`,
      namespaceId: namespace.id,
      permissions: { agent_revision: ["read"] },
      resource: { kind: "agent_revision", id },
    });
  grantVersion(revisionId);
  const { revision: hidden } = await fixture.seedActiveAgentRevision(
    namespace.id,
    agent.id,
    revisionId,
  );
  const { page } = await newPage(t, fixture, pageOptions);
  await trackSettledFetches(page);
  const requests = apiRequests(page, fixture.origin);
  await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, undefined, tab),
    account.credentials,
  );
  const summary = page.getByRole("region", { name: "Agent state at a glance" });
  const shows = (pattern: RegExp) =>
    waitForCondition(async () => pattern.test(await summary.innerText()), String(pattern));
  await page
    .getByText(actions.includes("operate") ? "Operator access" : "View access", {
      exact: true,
    })
    .waitFor();
  await page
    .getByRole("tab", { name: tab === "logs" ? "Logs" : "Workspace files", selected: true })
    .waitFor();
  assert.equal(await summary.getByText("Selected for service", { exact: true }).isVisible(), false);
  assert.equal(await page.getByRole("tab", { name: "Configuration", exact: true }).count(), 0);

  // Another session stops the Agent; the stop clears its selected version.
  const stopElsewhere = async () => {
    await logs.requestStop();
    await logs.clearActiveRevision(hidden.id);
  };
  const expectNoUnreadableVersionDetails = async () => {
    const shown = await page.locator("main").innerText();
    assert.doesNotMatch(shown, /does not exist|You cannot read the version that was selected/);
    assert.ok(!shown.includes(hidden.id.slice(0, 12)), shown);
  };
  return {
    grantVersion,
    hidden,
    expectNoUnreadableVersionDetails,
    page,
    requests,
    shows,
    stopElsewhere,
  };
}

test("a refocus shows a stop made elsewhere while a version the caller cannot read was selected", async (t) => {
  const logs = await logsFixture(t);
  const { expectNoUnreadableVersionDetails, page, shows, stopElsewhere } =
    await openUnreadableCurrent(t, logs, "hidden-current-refocus", "configuration");
  await stopElsewhere();
  const agentReads = await settledFetches(page, logs.agentPath);
  await refocus(page);
  await page.locator(settledView).waitFor();
  await waitForSettledFetches(page, logs.agentPath, agentReads + 1);
  // The page applies the Agent's state in place, as a reload would show it.
  await shows(/Selected for service\s+None/);
  await expectNoUnreadableVersionDetails();
  assert.equal(await page.getByRole("tab", { name: "Configuration", exact: true }).count(), 0);
  await page.getByRole("tab", { name: "Deployment", exact: true }).click();
  await waitForIdleFetches(page);
  assert.equal(await page.getByRole("heading", { name: VERSION_READ_DENIED_HEADING }).count(), 0);
  await expectNoUnreadableVersionDetails();
});

// Finding 3012 (dogfood r63, D825): the stop showed only in the page summary, which at 390 px wide
// sits far above the Logs view, so nothing in view changed. The view now says so in place, as a
// status announced once, in the summary's words. The view stays where the reader has it as
// the summary grows. At 1440 the browser's scroll anchor was the
// sidebar's account row, which pinned the page to its end and moved the view up by that growth.
for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`Logs of a version the caller cannot read show a stop and a redeploy made elsewhere at ${viewport.width}x${viewport.height}`, async (t) => {
    const logs = await logsFixture(t);
    const { fixture, namespace, agent, agentPath } = logs;
    const {
      grantVersion,
      hidden,
      expectNoUnreadableVersionDetails,
      page,
      requests,
      shows,
      stopElsewhere,
    } = await openUnreadableCurrent(t, logs, "hidden-current-poll", "logs", undefined, {
      context: { viewport },
    });
    await page.getByText(RUNTIME_STATUS_VERSION_UNREADABLE, { exact: true }).waitFor();
    await page.locator(settledView).waitFor();
    await waitForIdleFetches(page);
    const denied = authorizationDenials(fixture.auditSink).length;
    const view = page.locator("section.agent-logs");
    const notice = view.locator(".log-serving-change");
    assert.equal(await notice.filter({ hasText: /\S/ }).count(), 0);
    const viewTop = async () => (await view.boundingBox())?.y;
    const topBefore = await viewTop();

    // The poll rereads the Agent alone, so the stop shows without a reload.
    await stopElsewhere();
    await settleAgentPoll(page, agentPath);
    await shows(/Selected for service\s+None/);
    await expectNoUnreadableVersionDetails();
    const STOPPED =
      "Stop requested. This Agent will not start again until a new version is deployed.";
    await notice.getByText(STOPPED, { exact: true }).waitFor();
    // It is a status where the reader is, so a screen reader announces it there.
    assert.equal(await view.getByRole("status").filter({ hasText: STOPPED }).count(), 1);
    const box = await notice.boundingBox();
    assert.ok(box && box.y >= 0 && box.y + box.height <= viewport.height, JSON.stringify(box));
    // The summary grew above the view; the view did not move.
    const topAfter = await viewTop();
    assert.ok(
      topBefore !== undefined && topAfter !== undefined && Math.abs(topAfter - topBefore) < 1,
      JSON.stringify({ topBefore, topAfter }),
    );
    // A later poll leaves the status untouched, so it is not announced again.
    const writes = await recordWrites(page, [
      [".log-serving-change", { childList: true, subtree: true, characterData: true }],
    ]);
    await settleAgentPoll(page, agentPath);
    assert.deepEqual(await writes.jsonValue(), []);
    await writes.dispose();

    // Another session deploys v3, which this caller may read: the view names it and links to it.
    const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id, undefined);
    grantVersion(revision.id);
    await settleAgentPoll(page, agentPath);
    await shows(/Selected for service\s+v3/);
    await notice
      .getByText("This version is no longer selected for service.", { exact: true })
      .waitFor();
    const running = page.locator(".log-running-version");
    await running.getByText("v3 is selected for service.").waitFor();
    await running.getByRole("link", { name: "Open v3 Logs" }).waitFor();

    // Nothing read the hidden version's runtime status, and no read was refused or audited.
    assert.equal(
      requests.some(({ path }) => path.endsWith(`/deployments/${hidden.id}/runtime`)),
      false,
    );
    assert.equal(authorizationDenials(fixture.auditSink).length, denied);
  });
}

// A refocus recheck reads the Agent before the page applies it. A poll that lands meanwhile carries
// a newer state, so the recheck's older answer is dropped, as a poll's own reread is (finding
// 2998). Applied, it showed the stopped version as selected for service again.
test("a refocus recheck's older Agent answer leaves a newer poll's state", async (t) => {
  const logs = await logsFixture(t);
  const { hidden, page, shows, stopElsewhere } = await openUnreadableCurrent(
    t,
    logs,
    "hidden-current-race",
    "logs",
  );
  await page.getByText(RUNTIME_STATUS_VERSION_UNREADABLE, { exact: true }).waitFor();
  await waitForIdleFetches(page);
  // The recheck's Agent read takes the server's answer now, while v2 is still selected, and is
  // answered only after the poll below.
  const release = await holdAgentRead(t, page, `${logs.fixture.origin}${logs.agentPath}`, () =>
    refocus(page),
  );

  // Another session stops the Agent, and the next poll shows it.
  await stopElsewhere();
  await page.clock.runFor(10_000);
  await shows(/Selected for service\s+None/);

  // The recheck's answer from before the stop lands: the page keeps the newer state.
  assert.equal((await release()).activeRevisionId, hidden.id);
  await page.locator(settledView).waitFor();
  await waitForIdleFetches(page);
  await shows(/Selected for service\s+None/);
  assert.doesNotMatch(
    await page.getByRole("region", { name: "Agent state at a glance" }).innerText(),
    /version you cannot read/,
  );
});

// Finding 3005. A reader without Agent operate is never sent a status read, and her remembered
// denial returned before the poll above, so her Logs polled nothing: a stop made elsewhere showed
// only after a refocus. The poll rereads the Agent alone, which needs neither operate nor a
// version read, and still sends no status read, so no denial is audited on a timer.
test("Logs of a version a reader without operate cannot read show a stop made elsewhere", async (t) => {
  const logs = await logsFixture(t);
  const { fixture, agentPath } = logs;
  const { expectNoUnreadableVersionDetails, page, requests, shows, stopElsewhere } =
    await openUnreadableCurrent(t, logs, "hidden-current-reader", "logs", ["read", "read_logs"]);
  await page.getByText(RUNTIME_STATUS_DENIED, { exact: true }).waitFor();
  await waitForIdleFetches(page);
  const denied = authorizationDenials(fixture.auditSink).length;

  await stopElsewhere();
  await advanceAgentPoll(page, agentPath);
  await shows(/Selected for service\s+None/);
  await expectNoUnreadableVersionDetails();
  await waitForIdleFetches(page);
  assert.equal(
    requests.some(({ path }) => path.endsWith("/runtime")),
    false,
  );
  assert.equal(authorizationDenials(fixture.auditSink).length, denied);
});

async function openLogsWithoutOperate(
  t: TestContext,
  { fixture, namespace, agent }: LogsFixture,
  memberName: string,
  permissionSummary: "available" | "withheld",
) {
  const { account } = await logsMember(fixture, namespace, memberName, ["read", "read_logs"]);
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const requests = apiRequests(page, fixture.origin);
  if (permissionSummary === "withheld") {
    await withholdPermissionSummary(page, fixture, namespace.id, agent.id);
  }
  await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, undefined, "logs"),
    account.credentials,
  );
  return { page, requests };
}

// The same reader on a version she can read: her status denial is remembered too, so a stop and
// a redeploy made elsewhere showed only after a refocus (finding 3005). The Agent poll names the
// new version and links to its Logs (finding 2975) without a status read.
test("Logs whose runtime status is denied show a stop and a redeploy made elsewhere", async (t) => {
  const logs = await logsFixture(t);
  const { fixture, computeDriver, namespace, agent, revisionId, agentPath } = logs;
  computeDriver.state.lines = [line(1, "the first version serves")];
  const { page, requests } = await openLogsWithoutOperate(
    t,
    logs,
    "status-denied-poll",
    "available",
  );
  await page.getByText(RUNTIME_STATUS_OPERATE_DENIED, { exact: true }).waitFor();
  await runtimeLogOutput(page).getByText("the first version serves").waitFor();
  await waitForIdleFetches(page);
  const denied = authorizationDenials(fixture.auditSink).length;

  // Another session stops the Agent; the next poll shows it.
  await logs.requestStop();
  computeDriver.state.podlessRevisions.push(revisionId);
  await settleAgentPoll(page, agentPath);
  await page.getByText("Stop requested", { exact: true }).waitFor();

  // Another session deploys v2; the next poll names it and links to its Logs.
  const before = (await fixture.request("GET", agentPath)).data;
  await fixture.seedActiveAgentRevision(namespace.id, agent.id, before.activeRevisionId);
  await settleAgentPoll(page, agentPath);
  const notice = page.locator(".log-running-version");
  await notice.getByText("v2 is selected for service.").waitFor();
  await notice.getByRole("link", { name: "Open v2 Logs" }).waitFor();
  assert.match(await page.locator("main").innerText(), /Selected for service\s+v2/);

  // No status read was sent, so no denial was audited.
  assert.equal(
    requests.some(({ path }) => path.endsWith("/runtime")),
    false,
  );
  assert.equal(authorizationDenials(fixture.auditSink).length, denied);
});

// Finding 3010. With no permission answer the page still asks for status (finding 2454), and a
// reader without operate is refused. That fresh refusal returned with no poll, unlike a remembered
// one (finding 3005), so a stop made elsewhere showed only after Back or a tab rebuild. The poll
// rereads the Agent alone and never asks for status again, so the one audited denial stays one.
test("Logs whose first status read is refused show a stop made elsewhere", async (t) => {
  const logs = await logsFixture(t);
  const { fixture, computeDriver, revisionId, agentPath } = logs;
  computeDriver.state.lines = [line(1, "the refused reader's version serves")];
  const { page, requests } = await openLogsWithoutOperate(
    t,
    logs,
    "status-refused-poll",
    "withheld",
  );
  // The real Native IAM Driver refuses the status read; log text needs no operate.
  await page.getByText(RUNTIME_STATUS_DENIED).waitFor();
  await runtimeLogOutput(page).getByText("the refused reader's version serves").waitFor();
  await waitForIdleFetches(page);
  const statusReads = () => requests.filter(({ path }) => path.endsWith("/runtime")).length;
  assert.equal(statusReads(), 1);
  const denied = authorizationDenials(fixture.auditSink).length;

  // Another session stops the Agent; the next poll shows it.
  await logs.requestStop();
  computeDriver.state.podlessRevisions.push(revisionId);
  await advanceAgentPoll(page, agentPath);
  await page.getByText("Stop requested", { exact: true }).waitFor();
  await waitForIdleFetches(page);

  // No second status read was sent, so no second denial was audited.
  assert.equal(statusReads(), 1);
  assert.equal(authorizationDenials(fixture.auditSink).length, denied);
});

// Finding 2993 (dogfood r61, D823). A redeploy from elsewhere failed while Logs stayed open: the
// recovery card above the tabs named the failure, about 700 px above the Logs view at 390 px wide,
// and the Logs view said nothing. The view now repeats the card's lead and next step in place,
// without the raw code, links to the failed version's deployment, and clears once a later
// deployment succeeds. It is drawn in place: nothing scrolls to it or takes focus.
for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`Logs say in place that a redeploy from elsewhere failed at ${viewport.width}x${viewport.height}`, async (t) => {
    const logs = await logsFixture(t);
    const { fixture, namespace, agent, agentPath } = logs;
    const { page, shows, poll } = await openStoppedLogs(t, logs, fixture.credentials, {
      context: { viewport },
    });
    const view = page.locator("section.agent-logs");
    const notice = view.locator(".log-deployment-failure");
    assert.equal(await notice.filter({ hasText: /\S/ }).count(), 0);
    const filter = page.locator("#runtime-log-filter");
    await filter.focus();

    const deployed = await fixture.deployAgent(namespace.id, agent.id);
    const error = await routeFailedDeployment(page, fixture, {
      namespaceId: namespace.id,
      agentId: agent.id,
      deploymentId: deployed.id,
      code: "RUNTIME_MODEL_PROBE_FAILED",
    });
    assert.ok(error);
    await poll();
    await shows(/Latest visible deployment\s+v2\s+·\s+Failed/);
    await notice.getByText("v2 failed its startup model check.", { exact: false }).waitFor();
    // The card's words without its code, which the card itself still shows.
    assert.equal(
      await notice.locator(".status-body").innerText(),
      `v2 failed its startup model check. ${error.message}`,
    );
    assert.doesNotMatch(await notice.innerText(), /RUNTIME_MODEL_PROBE_FAILED/);
    const link = notice.getByRole("link", { name: "View v2 deployment" });
    const href = new URL((await link.getAttribute("href")) ?? "", page.url());
    assert.equal(href.searchParams.get("revision"), deployed.id);
    assert.equal(href.searchParams.get("tab"), "deployment");
    // It appears in view where the reader is, without taking focus from them.
    assert.equal(await filter.evaluate((node) => node === globalThis.document.activeElement), true);
    const box = await notice.boundingBox();
    assert.ok(box && box.y >= 0 && box.y + box.height <= viewport.height, JSON.stringify(box));
    // The line is a status, so a screen reader announces it where the reader is.
    assert.equal(
      await view
        .getByRole("status")
        .filter({ hasText: "v2 failed its startup model check." })
        .count(),
      1,
    );

    // A refocus recheck rereads the permission answer, which redraws the card with the same
    // failure. The line is left as it is, so a keyboard reader on its link keeps focus.
    await link.focus();
    await refocus(page);
    await page.locator(settledView).waitFor();
    await waitForIdleFetches(page);
    await waitForCondition(
      () => link.evaluate((node) => node === globalThis.document.activeElement),
      "the refocus took focus from the line's link",
    );
    // A Logs view built after the failure was found shows the line from its first view.
    await page.getByRole("tab", { name: "Configuration", exact: true }).click();
    await page.getByRole("tab", { name: "Configuration", exact: true, selected: true }).waitFor();
    await page.getByRole("tab", { name: "Logs", exact: true }).click();
    await notice.getByText("v2 failed its startup model check.", { exact: false }).waitFor();

    // A later deployment from elsewhere succeeds: the failure no longer applies.
    const before = (await fixture.request("GET", agentPath)).data;
    const { revision } = await fixture.seedActiveAgentRevision(
      namespace.id,
      agent.id,
      before.activeRevisionId,
    );
    await page.route(`${fixture.origin}${agentPath}/deployments/${revision.id}`, (route) =>
      route.fulfill(succeededDeployment(namespace, agent, revision.id)),
    );
    await poll();
    await shows(/Latest visible deployment\s+v3\s+·\s+Completed/);
    await waitForCondition(
      async () => (await notice.innerText()) === "",
      "the failure stays after a later deployment succeeded",
    );
  });
}

// Finding 2944. A running container that has never restarted has no previous instance, so
// Previous instance is unavailable. It was natively disabled with no reason: Tab skipped it and
// nothing said why. A hint says so now, and the checkbox stays in the Tab order, described by
// it. After a restart the hint goes and the checkbox reads the previous instance.
test("Previous instance names why it is unavailable until the container restarts", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  computeDriver.state.lines = [line(1, "first instance output")];
  computeDriver.state.previousLines = [line(0, "output before the restart")];
  const { page } = await newPage(t, fixture);
  await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revisionId, "logs"));
  const pane = page.getByRole("log", { name: "Runtime log output" });
  await pane.getByText("first instance output").waitFor();
  const previous = page.getByLabel("Previous instance");
  const reason = "This container has not restarted, so there is no previous instance.";
  const hint = page.getByText(reason, { exact: true });
  await hint.waitFor();
  assert.equal(await previous.isDisabled(), true);
  await expectReachableReason(page, previous, reason);
  // The other log controls stay usable.
  await waitForEnabled(page.getByRole("button", { name: "Follow" }));
  await waitForEnabled(page.getByRole("button", { name: "Refresh logs" }));

  // The next status poll reports a restart: the reason goes and the previous instance reads.
  computeDriver.state.restartCount = 1;
  await page.clock.runFor(10_000);
  await hint.waitFor({ state: "hidden" });
  await waitForEnabled(previous);
  assert.equal(await previous.getAttribute("aria-disabled"), null);
  assert.equal(await previous.getAttribute("aria-describedby"), null);
  await previous.check();
  await pane.getByText("output before the restart").waitFor();
});

const rateLimitRequestId = "req_12345678-1234-1234-1234-123456789abc";

function rateLimitedResponse(retryAfter?: number, requestId = rateLimitRequestId) {
  return {
    status: 429,
    contentType: "application/json",
    headers: retryAfter ? { "Retry-After": String(retryAfter) } : {},
    body: JSON.stringify({
      error: {
        code: "RUNTIME_LOGS_RATE_LIMITED",
        message: "Too many runtime log requests. Wait for Retry-After and try again.",
      },
      meta: { requestId },
    }),
  };
}

function runtimeLogOutput(page: Page) {
  return page.getByRole("log", { name: "Runtime log output" });
}

function revisionRuntimePath({ agentPath, revisionId }: LogsFixture) {
  return `${agentPath}/deployments/${revisionId}/runtime`;
}

function revisionLogsPath(logs: LogsFixture) {
  return `${revisionRuntimePath(logs)}/logs`;
}

async function openLogsWithClock(
  t: TestContext,
  { fixture, namespace, agent }: LogsFixture,
  revisionId: string | undefined,
) {
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revisionId, "logs"));
  return page;
}

async function logsBeforeRateLimit(t: TestContext) {
  const logs = await logsFixture(t);
  logs.computeDriver.state.lines = [line(1, "output before the rate limit")];
  const { page } = await openRetainedLogs(t, logs);
  await page.getByRole("log").getByText("output before the rate limit").waitFor();
  return page;
}

test("rate-limited manual log reads explain when to retry without reading again", async (t) => {
  const page = await logsBeforeRateLimit(t);
  const reads: string[] = [];
  let seconds: number | undefined;
  await page.route("**/runtime/logs?*", (route) => {
    reads.push(
      new URL(route.request().url()).searchParams.has("download") ? "Download" : "Refresh logs",
    );
    return route.fulfill(rateLimitedResponse(seconds));
  });

  for (const [action, retryAfter, advice] of [
    ["Refresh logs", 7, "Try again in 7 seconds."],
    ["Download", 1, "Try again in 1 second."],
    ["Refresh logs", undefined, "Try again shortly."],
  ] as const) {
    seconds = retryAfter;
    await page.getByRole("button", { name: action }).click();
    await waitForIdleFetches(page);
    assert.equal(
      await page.locator(".log-error").textContent(),
      `Too many requests. ${advice} Request ID: ${rateLimitRequestId}`,
    );
    // Runtime status keeps polling, but a manual log read is audited and must not repeat.
    await page.clock.runFor(15_000);
    await waitForIdleFetches(page);
    assert.deepEqual(reads.splice(0), [action]);
    assert.equal(
      await page.getByRole("button", { name: "Follow" }).getAttribute("aria-pressed"),
      "false",
    );
  }
});

test("rate limits keep Follow and status automatic, but not a download made while following", async (t) => {
  const page = await logsBeforeRateLimit(t);
  const counts = { follow: 0, status: 0, download: 0 };
  const poll = Promise.withResolvers<void>();
  const download = Promise.withResolvers<void>();
  const downloadId = `req_${randomUUID()}`;
  t.after(() => {
    poll.resolve();
    download.resolve();
  });
  await page.route(/\/runtime(?:\/logs\?|$)/, async (route) => {
    const url = new URL(route.request().url());
    const read = url.searchParams.has("download")
      ? "download"
      : url.pathname.endsWith("/logs")
        ? "follow"
        : "status";
    counts[read]++;
    if (read === "follow" && counts.follow === 1) {
      await poll.promise;
    }
    if (read === "download") {
      await download.promise;
      return route.fulfill(rateLimitedResponse(13, downloadId));
    }
    return route.fulfill(rateLimitedResponse(read === "follow" ? 1 : 13));
  });
  const logError = page.locator(".log-error");
  const waiting = `Too many requests. Waiting before the next read. Request ID: ${rateLimitRequestId}`;
  await page.getByRole("button", { name: "Follow", exact: true }).click();
  await page.clock.runFor(2_000);
  await waitForCondition(() => counts.follow === 1, "the first poll is held");
  await page.getByRole("button", { name: "Download" }).click();
  await waitForCondition(() => counts.download === 1, "Download starts during the poll");

  // The poll reports its error after Download starts, but the manual request is newer.
  poll.resolve();
  await logError.filter({ hasText: waiting }).waitFor();
  assert.equal(await logError.textContent(), waiting);
  download.resolve();
  await waitForIdleFetches(page);
  assert.equal(await logError.isVisible(), true);
  assert.equal(
    await logError.textContent(),
    `Too many requests. Try again in 13 seconds. Request ID: ${downloadId}`,
  );

  // A one-second Retry-After does not shorten Follow's two-second minimum.
  await page.clock.runFor(1_999);
  assert.equal(counts.follow, 1);
  await page.clock.runFor(1);
  await waitForIdleFetches(page);
  assert.equal(counts.follow, 2);
  assert.equal(await logError.textContent(), waiting, "the next poll can replace the notice");

  // Status has its own ten-second poll. Neither automatic read repeats the download.
  await page.clock.runFor(6_000);
  await waitForIdleFetches(page);
  // The Pod cards stay, so the strip dates them with their last observation.
  const strip = (await page.locator(".agent-logs > p > [role='status']").textContent()) ?? "";
  assert.match(strip, /^Showing runtime status last observed /u);
  assert.ok(strip.endsWith(`. ${waiting}`), strip);
  assert.equal(counts.status, 1);
  await page.clock.runFor(10_000);
  await waitForIdleFetches(page);
  assert.equal(counts.status, 2);
  assert.equal(counts.download, 1);
});

// Each journey gets a fresh Agent/member rate-limit bucket. Browser clock advances in
// Follow tests do not replenish the real Controller's status/log read budget.
async function malformedLogsJourney(t: TestContext, following: boolean) {
  const logs = await logsFixture(t);
  const { fixture, computeDriver, namespace, agent, revisionId } = logs;
  const { account, role } = await logsMember(
    fixture,
    namespace,
    following ? "malformed-follow" : "malformed-refresh",
    ["read", "operate", "read_logs"],
  );
  const beforeText = "synthetic output already displayed";
  computeDriver.state.lines = [line(1, beforeText)];
  const { page } = await newPage(t, fixture);
  if (following) {
    await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  }
  await trackSettledFetches(page);
  const deploymentPath = `/namespaces/${namespace.id}/agents/${agent.id}/deployments/${revisionId}`;
  await page.route(`${fixture.origin}${deploymentPath}`, (route) =>
    route.fulfill(succeededDeployment(namespace, agent, revisionId)),
  );
  const logPath = revisionLogsPath(logs);
  const originAndPath = (url: URL) =>
    url.origin === fixture.origin && url.pathname === logPath && !url.searchParams.has("download");
  const next = () =>
    page.waitForResponse(
      (response) => response.request().method() === "GET" && originAndPath(new URL(response.url())),
    );
  const first = next();
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, revisionId, "logs"),
    account.credentials,
  );
  const pane = runtimeLogOutput(page);
  const row = (text: string) => pane.getByText(text, { exact: true });
  const error = page.locator(".log-error");
  const refresh = page.getByRole("button", {
    name: "Refresh logs",
    exact: true,
  });
  const outputStatus = page.locator(".log-output-status");
  function dataIn(body: unknown) {
    assert.ok(body && typeof body === "object" && "data" in body);
    assert.ok(body.data && typeof body.data === "object");
    return body.data;
  }
  function validPage(body: unknown) {
    const data = dataIn(body);
    assert.ok("records" in data && Array.isArray(data.records));
    assert.ok("cursor" in data && typeof data.cursor === "string" && data.cursor.length > 0);
    assert.ok("revisionId" in data && data.revisionId === revisionId);
    const records: readonly unknown[] = data.records;
    return { ...data, records, cursor: data.cursor };
  }
  const baseline = await first;
  assert.equal(baseline.status(), 200);
  const baselineData = validPage(await baseline.json());
  const exactURL = baseline.url();
  await row(beforeText).waitFor();
  await waitForIdleFetches(page);
  const oldStatus = await outputStatus.textContent();
  assert.match(oldStatus ?? "", /^Showing /);
  async function refreshAndObserve(status: number) {
    const answer = next();
    await refresh.click();
    const received = await answer;
    assert.equal(received.url(), exactURL, "only a same-selection refresh is in scope");
    assert.equal(received.status(), status);
    await waitForIdleFetches(page);
    return received;
  }

  type LogPageCorruption = Partial<Record<"records" | "cursor" | "stream", unknown>>;

  async function corruptNextPage(
    expectedURL: string,
    change: (data: ReturnType<typeof validPage>) => LogPageCorruption,
  ) {
    let altered = 0;
    await page.route(
      originAndPath,
      async (route) => {
        assert.equal(route.request().method(), "GET");
        assert.equal(route.request().url(), expectedURL);
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        const original: unknown = await response.json();
        const data = validPage(original);
        assert.ok(original && typeof original === "object");
        altered += 1;
        await route.fulfill({
          response,
          json: { ...original, data: { ...data, ...change(data) } },
        });
      },
      { times: 1 },
    );
    return () => altered;
  }
  return {
    computeDriver,
    role,
    page,
    beforeText,
    pane,
    row,
    error,
    outputStatus,
    oldStatus,
    baselineData,
    exactURL,
    next,
    validPage,
    refreshAndObserve,
    corruptNextPage,
  };
}

function malformedLaterRecord(data: { records: readonly unknown[] }) {
  const first = data.records[0];
  assert.equal(data.records.length, 2);
  assert.ok(first && typeof first === "object" && "type" in first && first.type === "line");
  assert.ok("message" in first && first.message === "replacement first row");
  return { records: [first, null] };
}

test("same-selection logs refresh retains output on malformed pages and recovers", async (t) => {
  const {
    computeDriver,
    role,
    page,
    beforeText,
    pane,
    row,
    error,
    outputStatus,
    oldStatus,
    exactURL,
    validPage,
    refreshAndObserve,
    corruptNextPage,
  } = await malformedLogsJourney(t, false);
  const recoveryText = "synthetic output after retry";
  computeDriver.state.readError = new Error("synthetic dependency unavailable");
  await refreshAndObserve(503);
  assert.match((await error.textContent()) ?? "", /Runtime status or logs are unavailable/);
  assert.equal(await row(beforeText).isVisible(), true);
  assert.equal(await pane.locator(".log-row").count(), 1);
  assert.equal(await outputStatus.textContent(), oldStatus);

  computeDriver.state.readError = undefined;
  // Mutate only a checked real response. A valid first entry followed by a broken one
  // must not replace the old output with a partially rendered page.
  computeDriver.state.lines = [line(2, "replacement first row"), line(3, "replacement last row")];
  const corruptions: {
    name: string;
    change: Parameters<typeof corruptNextPage>[1];
  }[] = [
    { name: "null records", change: () => ({ records: null }) },
    {
      name: "malformed later record",
      change: malformedLaterRecord,
    },
    { name: "object cursor", change: () => ({ cursor: {} }) },
    { name: "missing stream", change: () => ({ stream: undefined }) },
    {
      name: "nonnumeric restart count",
      change(data) {
        assert.ok("stream" in data && data.stream && typeof data.stream === "object");
        return { stream: { ...data.stream, restartCount: "one" } };
      },
    },
  ];
  for (const corruption of corruptions) {
    const altered = await corruptNextPage(exactURL, corruption.change);
    await refreshAndObserve(200);
    assert.equal(altered(), 1, corruption.name);
    assert.match((await error.textContent()) ?? "", /Runtime status or logs are unavailable/);
    assert.equal(await pane.locator(".log-row").count(), 1, corruption.name);
    assert.equal(await row(beforeText).isVisible(), true, corruption.name);
    assert.equal(await outputStatus.textContent(), oldStatus, corruption.name);
  }

  computeDriver.state.lines = [line(4, recoveryText)];
  const repaired = await refreshAndObserve(200);
  validPage(await repaired.json());
  await row(recoveryText).waitFor();
  assert.equal(await error.textContent(), "");
  assert.equal(await pane.locator(".log-row").count(), 1);
  assert.equal(await row(beforeText).isVisible(), false);

  changeGrant(role, "read_logs", false);
  await refreshAndObserve(403);
  await page.getByText(LOGS_CHANGED).waitFor();
  assert.equal(await pane.locator(".log-row").count(), 0);
  assert.equal(await row(recoveryText).isVisible(), false);
});

test("Follow retains output and cursor after a malformed later record and recovers", async (t) => {
  const {
    computeDriver,
    page,
    beforeText,
    pane,
    row,
    error,
    outputStatus,
    oldStatus,
    baselineData,
    exactURL,
    next,
    validPage,
    corruptNextPage,
  } = await malformedLogsJourney(t, true);
  computeDriver.state.lines = [line(2, "replacement first row"), line(3, "replacement last row")];
  const followURL = new URL(exactURL);
  followURL.searchParams.delete("tailLines");
  followURL.searchParams.set("cursor", baselineData.cursor);
  const altered = await corruptNextPage(followURL.href, (data) => ({
    ...malformedLaterRecord(data),
    cursor: "must-not-be-committed",
  }));
  const follow = page.getByRole("button", { name: "Follow", exact: true });
  const answer = next();
  await follow.click();
  await page.clock.runFor(2_000);
  assert.equal((await answer).status(), 200);
  await waitForIdleFetches(page);
  assert.equal(altered(), 1);
  assert.match((await error.textContent()) ?? "", /Runtime status or logs are unavailable/);
  assert.equal(await pane.locator(".log-row").count(), 1);
  assert.equal(await row(beforeText).isVisible(), true);
  assert.equal(await outputStatus.textContent(), oldStatus);

  // The failed Follow page must not consume its cursor or append its valid first row.
  const resumed = next();
  await page.clock.runFor(10_000);
  const resumedResponse = await resumed;
  assert.equal(resumedResponse.status(), 200);
  assert.equal(resumedResponse.url(), followURL.href);
  assert.equal(new URL(resumedResponse.url()).searchParams.get("cursor"), baselineData.cursor);
  validPage(await resumedResponse.json());
  await row("replacement last row").waitFor();
  await waitForIdleFetches(page);
  assert.equal(await pane.locator(".log-row").count(), 3);
  assert.equal(await row("replacement first row").isVisible(), true);
  assert.equal(await row(beforeText).isVisible(), true);
  assert.equal(await error.textContent(), "");
  await page.getByRole("button", { name: "Following", exact: true }).click();
  assert.equal(await follow.isVisible(), true);
  assert.equal(await follow.getAttribute("aria-pressed"), "false");
});

// A rate-limited Refresh logs emptied the pane before its read, so only the error remained, and
// "Try again in 1 second" stayed long after that second had passed (finding 1715).
test("a rate-limited Refresh logs keeps the loaded lines and says when to try again", async (t) => {
  const page = await logsBeforeRateLimit(t);
  const log = runtimeLogOutput(page);
  const rows = log.locator(".log-row");
  const refresh = page.getByRole("button", { name: "Refresh logs", exact: true });
  const previousOutput = "output before the rate limit";
  const currentOutput = "gateway connection restored";
  async function expectOnlyRow(message: string) {
    await rows.getByText(message, { exact: true }).waitFor();
    assert.equal(await rows.count(), 1);
    assert.deepEqual(await rows.locator(".log-message").allTextContents(), [message]);
  }
  const logError = page.locator(".log-error");
  const outputStatus = page.locator(".log-output-status");
  const shownStatus = await outputStatus.textContent();
  assert.match(shownStatus ?? "", /^Showing /u);
  let answer: ReturnType<typeof rateLimitedResponse> | null = rateLimitedResponse(7);
  await page.route("**/runtime/logs?*", (route) =>
    answer ? route.fulfill(answer) : route.fallback(),
  );

  await refresh.click();
  await waitForIdleFetches(page);
  assert.equal(
    await logError.textContent(),
    `Too many requests. Try again in 7 seconds. Request ID: ${rateLimitRequestId}`,
  );
  await expectOnlyRow(previousOutput);
  assert.equal(await outputStatus.textContent(), shownStatus);
  await page.clock.runFor(6_999);
  assert.match((await logError.textContent()) ?? "", /Try again in 7 seconds\./u);
  await page.clock.runFor(1);
  assert.equal(
    await logError.textContent(),
    `Too many requests. You can try again now. Request ID: ${rateLimitRequestId}`,
  );

  // The next refresh replaces the kept lines with its own page.
  computeDriver.state.lines = [line(2, currentOutput)];
  answer = null;
  const successfulRead = page.waitForResponse(/\/runtime\/logs\?/u);
  await refresh.click();
  assert.equal((await successfulRead).status(), 200);
  await waitForIdleFetches(page);
  assert.equal(await logError.isHidden(), true);
  assert.equal(await log.getByText(previousOutput, { exact: true }).count(), 0);
  await expectOnlyRow(currentOutput);

  // A second Refresh while one reads queues another. When that one is rate limited, the status
  // still names the lines shown, not "Reading output…".
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  let doubleReads = 0;
  const doubleRefresh = async (route: Route) => {
    doubleReads += 1;
    if (doubleReads === 1) {
      await held;
      return route.fallback();
    }
    return route.fulfill(rateLimitedResponse(2));
  };
  await page.route("**/runtime/logs?*", doubleRefresh);
  await refresh.click();
  await waitForCondition(() => doubleReads === 1, "the first refresh is held");
  await refresh.click();
  release();
  await waitForCondition(() => doubleReads === 2, "the queued refresh reads");
  await waitForIdleFetches(page);
  assert.match((await logError.textContent()) ?? "", /Try again in 2 seconds\./u);
  assert.equal(await outputStatus.textContent(), shownStatus);
  await expectOnlyRow(currentOutput);
  await page.unroute("**/runtime/logs?*", doubleRefresh);

  // Following lines whose cursor was rejected cannot be read on from, so the new view clears them
  // first, even when it is rate limited: the next read would repeat them.
  let followReads = 0;
  const rejectCursor = (route: Route) => {
    followReads += 1;
    return route.fulfill(
      followReads === 1
        ? {
            status: 400,
            contentType: "application/json",
            body: JSON.stringify({
              error: { code: "RUNTIME_LOGS_CURSOR_INVALID", message: "Start a new view." },
              meta: { requestId: rateLimitRequestId },
            }),
          }
        : rateLimitedResponse(5),
    );
  };
  await page.route("**/runtime/logs?*", rejectCursor);
  await page.getByRole("button", { name: "Follow", exact: true }).click();
  await page.clock.runFor(2_000);
  await waitForCondition(() => followReads === 2, "the rejected cursor starts a new view");
  await waitForIdleFetches(page);
  assert.equal(await rows.count(), 0);
  await page.getByRole("button", { name: "Following", exact: true }).click();
  await page.unroute("**/runtime/logs?*", rejectCursor);

  // A read for another selection still clears the lines first: they belong to the old one.
  await refresh.click();
  await waitForIdleFetches(page);
  await expectOnlyRow(currentOutput);
  answer = rateLimitedResponse(3);
  await page.getByLabel("Include debug").check();
  await waitForIdleFetches(page);
  assert.match((await logError.textContent()) ?? "", /Try again in 3 seconds\./u);
  assert.equal(await rows.count(), 0);
  assert.equal(await outputStatus.textContent(), "");
});

// Follow polls every two seconds. One that brings nothing new must not write to the rows or the
// live statuses: a write would clear text the reader selected and re-announce the same status.
test("Follow leaves filtered rows and status lines untouched on an idle poll", async (t) => {
  const logs = await logsFixture(t);
  const { computeDriver } = logs;
  computeDriver.state.lines = [line(1, "keep first"), line(2, "hide first")];
  const page = await openLogsWithClock(t, logs, logs.revisionId);
  const pane = runtimeLogOutput(page);
  await pane.getByText("hide first").waitFor();
  await page.locator("#runtime-log-filter").fill("keep");
  await pane.getByText("hide first").waitFor({ state: "hidden" });
  const status = page.locator(".log-filter-status");
  const scope = "Filters search only the lines loaded in this view, not the whole container log.";
  assert.equal(await status.textContent(), `Showing 1 of 2 loaded lines. ${scope}`);
  const content = { childList: true, subtree: true, characterData: true };
  // Only the rows loaded now: Follow is expected to append new ones.
  const writes = await recordWrites(page, [
    [".log-pane > *", { attributeFilter: ["hidden"] }],
    [".log-filter-status", content],
    [".log-output-status", content],
  ]);
  const path = revisionLogsPath(logs);
  const before = await settledFetches(page, path);
  const idle = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === path && url.searchParams.has("cursor");
  });
  await page.getByRole("button", { name: "Follow", exact: true }).click();
  await page.clock.runFor(2_000);
  assert.deepEqual((await (await idle).json()).data.records, []);
  // The response alone is too early: the page must also have handled its body.
  await waitForSettledFetches(page, path, before + 1);
  assert.deepEqual(await writes.jsonValue(), []);

  // New lines are filtered as they arrive; only the count changes for the rows shown before.
  computeDriver.state.lines.push(line(3, "keep later"), line(4, "hide later"));
  await page.clock.runFor(2_000);
  await waitForSettledFetches(page, path, before + 2);
  await pane.getByText("keep later").waitFor();
  assert.equal(await pane.getByText("hide later").isVisible(), false);
  assert.equal(await pane.getByText("hide first").isVisible(), false);
  assert.equal(await pane.getByText("keep first").isVisible(), true);
  assert.equal(await status.textContent(), `Showing 2 of 4 loaded lines. ${scope}`);
  assert.deepEqual(await writes.jsonValue(), ["childList log-filter-status"]);
  await writes.dispose();

  // With no filter the status text does not depend on the rows, so appended lines leave the
  // live region alone instead of re-announcing it on every poll.
  await page.locator("#runtime-log-filter").fill("");
  await status.filter({ hasText: /^Filters search only/u }).waitFor();
  const unfiltered = await recordWrites(page, [[".log-filter-status", content]]);
  computeDriver.state.lines.push(line(5, "keep unfiltered"));
  for (let second = 6; second <= 53; second++) {
    computeDriver.state.lines.push(line(second, `keep batch ${second}`));
  }
  await page.clock.runFor(2_000);
  await waitForSettledFetches(page, path, before + 3);
  await pane.getByText("keep unfiltered").waitFor();
  assert.deepEqual(await unfiltered.jsonValue(), []);
  await unfiltered.dispose();

  // Clearing a filter while following the tail should keep the next line in view.
  const filter = page.getByRole("searchbox", { name: "Filter" });
  await filter.fill("keep first");
  assert.equal(await pane.locator("[data-level]:not([hidden])").count(), 1);
  await filter.press("ControlOrMeta+a");
  await filter.press("Backspace");
  assert.equal(await filter.inputValue(), "");
  const overflows = (node: Element) => node.scrollHeight > node.clientHeight;
  assert.equal(await pane.evaluate(overflows), true);
  assert.equal(await pane.evaluate(atBottom), true, "clearing Filter keeps Follow live");

  computeDriver.state.lines.push(line(54, "newest after clearing Filter"));
  await page.clock.runFor(2_000);
  await pane.getByText("newest after clearing Filter").waitFor();
  assert.equal(await pane.evaluate(atBottom), true);

  // A reader who scrolled up keeps their place when more rows become visible.
  await filter.fill("keep");
  assert.equal(await pane.evaluate(overflows), true);
  await settlePaneScroll(
    pane,
    () => pane.press("Home"),
    (node) => node.scrollTop === 0,
    "the oldest log line",
  );
  await filter.fill("");
  assert.equal(await pane.evaluate((node) => node.scrollTop), 0);

  // At 320 px the paused hint wraps. Changing the hint must leave the log in place.
  await page.setViewportSize({ width: 320, height: 844 });
  await page.evaluate(async () => {
    await document.fonts.ready;
  });

  // Scrolling with the wheel leaves focus on Following, so End alone won't resume reads.
  await settlePaneScroll(pane, () => pane.press("End"), atFullBottom, "the newest log line");
  const following = page.getByRole("button", { name: "Following", exact: true });
  await following.focus();
  await pane.hover();
  await page.mouse.wheel(0, -400);
  await waitForCondition(async () => !(await pane.evaluate(atBottom)), "leaving the log tail");
  const paneTop = () => pane.evaluate((node) => node.getBoundingClientRect().top + window.scrollY);
  const beforePauseTop = await paneTop();
  const readsBeforePause = await settledFetches(page, path);
  computeDriver.state.lines.push(line(55, "waiting while the reader scrolls"));
  await page.clock.runFor(2_000);
  const pauseHint = "Paused. Scroll to the bottom or press End in the log.";
  const pause = page.getByRole("status").filter({ hasText: pauseHint });
  assert.equal(await pause.isVisible(), true, "the reader can see how to resume log updates");
  assert.equal(await accessibleDescription(pane), pauseHint);
  assert.equal(await paneTop(), beforePauseTop, "pausing leaves the log pane in place");
  assert.equal(await following.evaluate((node) => node === document.activeElement), true);
  await page.keyboard.press("End");
  await page.clock.runFor(2_000);
  await waitForIdleFetches(page);
  assert.equal(await pane.evaluate(atBottom), false, "End outside the log leaves it paused");
  assert.equal(await settledFetches(page, path), readsBeforePause);
  await pane.focus();
  assert.equal(await pane.evaluate((node) => node === document.activeElement), true);
  await settlePaneScroll(
    pane,
    () => page.keyboard.press("End"),
    atFullBottom,
    "End reaches the newest loaded line",
  );
  await pause.waitFor({ state: "hidden" });
  assert.equal(await paneTop(), beforePauseTop, "resuming leaves the log pane in place");
  await page.clock.runFor(2_000);
  await waitForSettledFetches(page, path, readsBeforePause + 1);
  await pane.getByText("waiting while the reader scrolls", { exact: true }).waitFor();
  assert.equal(await pause.isVisible(), false);
  assert.equal((await accessibleDescription(pane)).includes(pauseHint), false);
  await waitForCondition(() => pane.evaluate(atFullBottom), "the last line has settled");
  await filter.fill("keep");
  assert.equal(await pane.evaluate(overflows), true);

  // Reading earlier lines pauses automatic updates, but a manual Refresh is still active.
  await settlePaneScroll(
    pane,
    () => pane.press("Home"),
    (node) => node.scrollTop === 0,
    "the oldest log line",
  );
  await page.clock.runFor(2_000);
  assert.equal(await pause.isVisible(), true);
  computeDriver.state.lines = [];
  const refresh = await holdRequests(t, page, (url) => url.pathname === path, {
    once: true,
    method: "GET",
    afterServer: true,
  });
  try {
    await page.getByRole("button", { name: "Refresh logs" }).click();
    assert.equal((await refresh.requested)?.status(), 200);
    await page.clock.runFor(2_000);
    assert.equal(await page.locator(".log-output-status").textContent(), "Reading output…");
    assert.equal(await pause.isVisible(), false);
    assert.equal((await accessibleDescription(pane)).includes(pauseHint), false);
    await following.click();
    const hint = page.getByRole("status").filter({ hasText: "Updates pause when you scroll up." });
    assert.equal(await hint.isVisible(), false, "stopping Follow hides the hint");
  } finally {
    refresh.release();
  }
  // A refresh whose tail is now empty still recounts the cleared pane.
  await page.locator(".log-output-status", { hasText: /^No info-or-higher output/ }).waitFor();
  assert.equal(await status.textContent(), `Showing 0 of 0 loaded lines. ${scope}`);
});

// Font metrics put the count's wrap boundary at slightly different phone widths.
for (const width of [348, 360]) {
  test(`Follow keeps selected text in place when the filtered count gains a digit at ${width}px`, async (t) => {
    const logs = await logsFixture(t);
    logs.computeDriver.state.lines = earlierOutput(99);
    const { fixture, namespace, agent, revisionId } = logs;
    const { page } = await newPage(t, fixture);
    await page.setViewportSize({ width, height: 844 });
    await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revisionId, "logs"));
    const pane = runtimeLogOutput(page);
    const message = pane.getByText("earlier output 98", { exact: true });
    await message.waitFor();
    await page.getByLabel("Filter", { exact: true }).fill("output");
    const status = page.getByRole("status").filter({ hasText: /^Showing / });
    await status.filter({ hasText: /^Showing 99 of 99 loaded lines\./ }).waitFor();
    await page.getByRole("button", { name: "Follow", exact: true }).click();
    await message.scrollIntoViewIfNeeded();
    assert.equal(await pane.evaluate(atBottom), true);
    const { left, right, y } = await logWordBounds(message, "output");
    const selection = () => page.evaluate(() => globalThis.getSelection()?.toString());
    await page.mouse.move(left + 1, y);
    await page.mouse.down();
    try {
      await page.mouse.move((left + right) / 2, y, { steps: 4 });
      assert.equal(await selection(), "out");
      // The count can wrap above the pane even when its scroll offset stays fixed.
      const poll = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.origin === logs.fixture.origin &&
          url.pathname === revisionLogsPath(logs) &&
          url.searchParams.has("cursor")
        );
      });
      logs.computeDriver.state.lines.push(line(1, "new output"));
      assert.equal((await poll).status(), 200);
      await status.filter({ hasText: /^Showing 100 of 100 loaded lines\./ }).waitFor();
      await page.mouse.move(right - 1, y, { steps: 4 });
      assert.equal((await logWordBounds(message, "output")).y, y);
    } finally {
      await page.mouse.up();
    }
    assert.equal(await selection(), "output");
    logs.computeDriver.state.lines.push(line(2, "continued output"));
    await pane.getByText("continued output", { exact: true }).waitFor();
    assert.equal(await pane.evaluate(atBottom), true);
    assert.equal(await selection(), "output");
  });
}

test("Follow reports the first output after an empty tail, and a failed refresh keeps it", async (t) => {
  const logs = await logsFixture(t);
  const { computeDriver } = logs;
  computeDriver.state.lines = [];
  const page = await openLogsWithClock(t, logs, logs.revisionId);
  const status = page.locator(".log-output-status");
  await status.filter({ hasText: "No info-or-higher output in the last 200 lines." }).waitFor();

  // The first followed line replaces the empty-tail explanation.
  computeDriver.state.lines.push(line(1, "first followed output"));
  await page.getByRole("button", { name: "Follow", exact: true }).click();
  await page.clock.runFor(2_000);
  const pane = runtimeLogOutput(page);
  await pane.getByText("first followed output").waitFor();
  await waitForIdleFetches(page);
  const shown = await status.textContent();
  assert.match(shown ?? "", /^Showing gateway in /u);

  // A rate-limited Refresh keeps the lines, and puts back the status that describes them.
  await page.getByRole("button", { name: "Following", exact: true }).click();
  await page.route("**/runtime/logs?*", (route) => route.fulfill(rateLimitedResponse(5)));
  await page.getByRole("button", { name: "Refresh logs" }).click();
  await waitForIdleFetches(page);
  assert.match((await page.locator(".log-error").textContent()) ?? "", /Try again in 5 seconds\./u);
  await pane.getByText("first followed output").waitFor();
  assert.equal(await status.textContent(), shown);
});

// A refresh keeps its lines until its page arrives, but only for the selection they belong to:
// another source picked while that refresh is still reading clears them at once, before any read
// for it lands (owner review of #2792).
test("a source picked while a refresh reads clears the kept lines at once", async (t) => {
  const logs = await logsFixture(t);
  logs.computeDriver.state.lines = [line(1, "gateway output")];
  logs.computeDriver.state.harnessPod = { ready: true };
  logs.computeDriver.state.harnessLines = [line(1, "agent output")];
  const { page } = await openRetainedLogs(t, logs);
  const log = runtimeLogOutput(page);
  const outputStatus = page.locator(".log-output-status");
  await log.getByText("gateway output").waitFor();
  await page.locator("#runtime-log-source").selectOption("agent");
  await log.getByText("agent output").waitFor();
  await waitForIdleFetches(page);

  const refresh = await holdRequests(t, page, "**/runtime/logs?*", { once: true });
  await page.getByRole("button", { name: "Refresh logs" }).click();
  try {
    await refresh.requested;
    // A refresh of the same source keeps the Agent line while it reads.
    assert.equal(await log.getByText("agent output").count(), 1);
    await page.locator("#runtime-log-source").selectOption("gateway");
    // Checked while the refresh is still held: the Agent line is gone under the Gateway picker.
    assert.equal(await log.locator(".log-row").count(), 0);
    assert.equal(await outputStatus.textContent(), "Reading output…");
  } finally {
    refresh.release();
  }
  await log.getByText("gateway output").waitFor();
  await waitForIdleFetches(page);
  assert.equal(await log.getByText("agent output").count(), 0);
  assert.match((await outputStatus.textContent()) ?? "", /^Showing gateway in /u);
});

test("switching log sources clears settled rate-limit feedback while the next source reads", async (t) => {
  const logs = await logsFixture(t);
  logs.computeDriver.state.lines = [line(1, "gateway output before switching")];
  logs.computeDriver.state.harnessPod = { ready: true };
  logs.computeDriver.state.harnessLines = [line(1, "agent output before the rate limit")];
  const { page } = await openRetainedLogs(t, logs);
  const log = runtimeLogOutput(page);
  const source = page.locator("#runtime-log-source");
  const logError = page.locator(".log-error");
  const outputStatus = page.locator(".log-output-status");
  const logPath = revisionLogsPath(logs);
  const matchesLogRead = (url: URL) =>
    url.origin === logs.fixture.origin && url.pathname === logPath;
  await log.getByText("gateway output before switching").waitFor();
  await source.selectOption("agent");
  await log.getByText("agent output before the rate limit").waitFor();
  await waitForIdleFetches(page);

  await page.route(matchesLogRead, (route) => route.fulfill(rateLimitedResponse(5)), {
    times: 1,
  });
  const [rateLimited] = await Promise.all([
    page.waitForResponse((response) => matchesLogRead(new URL(response.url()))),
    page.getByRole("button", { name: "Refresh logs" }).click(),
  ]);
  assert.equal(rateLimited.status(), 429);
  assert.equal(new URL(rateLimited.url()).searchParams.get("source"), "agent");
  await waitForIdleFetches(page);
  assert.equal(
    await logError.textContent(),
    `Too many requests. Try again in 5 seconds. Request ID: ${rateLimitRequestId}`,
  );

  logs.computeDriver.state.lines = [line(2, "new gateway output")];
  const gateway = await holdRequests(t, page, matchesLogRead, {
    once: true,
    method: "GET",
    afterServer: true,
  });
  let gatewayResponse: Awaited<typeof gateway.requested>;
  try {
    await source.selectOption("gateway");
    gatewayResponse = await gateway.requested;
    assert.ok(gatewayResponse, "the Gateway read reached the controller");
    assert.equal(new URL(gatewayResponse.url()).searchParams.get("source"), "gateway");
    assert.equal(await source.inputValue(), "gateway");
    assert.equal(await outputStatus.textContent(), "Reading output…");
    assert.equal(
      await logError.isHidden(),
      true,
      "the Agent error is hidden during the Gateway read",
    );

    await page.clock.runFor(5_000);
    assert.equal(await outputStatus.textContent(), "Reading output…");
    assert.equal(await logError.isHidden(), true, "the Agent retry hint stays hidden after expiry");
  } finally {
    gateway.release();
  }
  assert.equal(gatewayResponse.status(), 200);
  await log.getByText("new gateway output").waitFor();
  await waitForIdleFetches(page);
});

async function rateLimitDuringDownload(page: Page, logs: LogsFixture, read: () => Promise<void>) {
  const path = revisionLogsPath(logs);
  const matches = (url: URL) =>
    url.origin === logs.fixture.origin &&
    url.pathname === path &&
    url.searchParams.has("tailLines");
  await page.route(matches, (route) => route.fulfill(rateLimitedResponse(7)), { times: 1 });
  await Promise.all([expectGetStatus(page, matches, 429), read()]);
  // The download is still outstanding. Wait for the pane to show the refusal, not for idle.
  const logError = page.locator(".log-error");
  const waiting = `Too many requests. Try again in 7 seconds. Request ID: ${rateLimitRequestId}`;
  await logError.filter({ hasText: waiting }).waitFor();
  return { logError, waiting };
}

test("a status refresh keeps Download disabled while a download is pending", async (t) => {
  const logs = await logsFixture(t);
  logs.computeDriver.state.lines = [line(1, "download stays pending")];
  const { page, requests, statusReads, logReads } = await openRetainedLogs(t, logs);
  const log = runtimeLogOutput(page);
  await log.getByText("download stays pending").waitFor();
  await waitForIdleFetches(page);
  const download = page.getByRole("button", { name: "Download", exact: true });
  let files = 0;
  page.on("download", () => {
    files += 1;
  });
  const before = statusReads();
  const reads = logReads();
  const release = await holdGet(t, page, revisionLogRead(logs, "download"), () => download.click());
  assert.equal(await download.isDisabled(), true);
  await page.clock.runFor(10_000);
  await waitForCondition(() => statusReads() > before, "the runtime status refreshes");
  await waitForIdleFetches(page, { except: revisionLogsPath(logs) });
  assert.equal(await download.isDisabled(), true);
  assert.equal(logReads(), reads + 1, "the status poll must not repeat the download");
  await download.click({ force: true });
  assert.equal(requests.filter(({ path }) => path.includes("download=true")).length, 1);

  // Another selection has no rows to fall back on. Its only feedback belongs to its own read.
  const { logError, waiting } = await rateLimitDuringDownload(page, logs, () =>
    page.getByLabel("Include debug").check(),
  );
  assert.equal(await log.locator(".log-row").count(), 0);
  await page.clock.runFor(2_000);
  const [file, { answer }] = await Promise.all([page.waitForEvent("download"), release()]);
  await waitForEnabled(download);
  await waitForIdleFetches(page);
  assert.ok(answer);
  assert.equal(new URL(answer.url()).searchParams.get("minLevel"), "info");
  const pod = logs.computeDriver.podName({ id: logs.revisionId });
  assert.equal(file.suggestedFilename(), `${logs.agent.id}-${logs.revisionId}-gateway-${pod}.log`);
  assert.match(await answer.text(), /download stays pending/);
  assert.deepEqual(await readFile(await file.path()), await answer.body());
  assert.equal(await logError.isVisible(), true);
  assert.equal(await logError.textContent(), waiting);

  // The seven seconds start at the 429, not when the file arrived two seconds later.
  await page.clock.runFor(4_999);
  assert.equal(await logError.textContent(), waiting);
  await page.clock.runFor(1);
  await waitForIdleFetches(page);
  assert.equal(await logError.isVisible(), true);
  assert.equal(
    await logError.textContent(),
    `Too many requests. You can try again now. Request ID: ${rateLimitRequestId}`,
  );
  assert.equal(logReads(), reads + 2, "only the download and the new selection read logs");
  assert.equal(files, 1);
});

for (const [status, code] of [
  [504, "RUNTIME_LOGS_TIMEOUT"],
  [403, "FORBIDDEN"],
  [401, "UNAUTHENTICATED"],
] as const) {
  test(`a pending log download returns ${status} after a same-selection refresh`, async (t) => {
    const { page, logs, pane } = await openAuthorizedRuntimeLogs(
      t,
      `download-${status}`,
      "kept line",
    );
    const download = page.getByRole("button", { name: "Download", exact: true });
    const release = await holdGet(
      t,
      page,
      revisionLogRead(logs, "download"),
      () => download.click(),
      apiErrorResponse(status, code, "The log download failed."),
    );
    const { logError, waiting } = await rateLimitDuringDownload(page, logs, () =>
      page.getByRole("button", { name: "Refresh logs" }).click(),
    );
    assert.equal((await release()).response.status(), status);
    // Request order decides which error to show, never whether access still applies.
    if (status === 401) {
      await page.getByText("Your session has expired.", { exact: true }).waitFor();
      assert.equal(await pane.count(), 0);
      return;
    }
    await waitForIdleFetches(page);
    if (status === 403) {
      await page.getByText(LOGS_CHANGED).waitFor();
      assert.equal(await pane.locator(".log-row").count(), 0);
      assert.equal(await download.isDisabled(), true);
      return;
    }
    assert.equal(await logError.textContent(), waiting);
    assert.equal(await pane.getByText("kept line").isVisible(), true);
    assert.equal(await download.isEnabled(), true);

    // A new download for this view can still clear the notice on success.
    await page.clock.runFor(7_000);
    await Promise.all([page.waitForEvent("download"), download.click()]);
    await waitForIdleFetches(page);
    assert.equal(await logError.isHidden(), true);
  });
}

test("a successful log refresh does not hide a pending download failure", async (t) => {
  const { page, logs, pane, requests, logReads } = await openAuthorizedRuntimeLogs(
    t,
    "download-refresh",
    "initial output",
  );
  const [first] = logRequests(requests, logs.revisionId);
  assert.ok(first);
  const download = page.getByRole("button", { name: "Download", exact: true });
  const logError = page.locator(".log-error");
  let files = 0;
  page.on("download", () => {
    files += 1;
  });
  const requestId = `req_${randomUUID()}`;
  for (const [failure, message] of [
    [
      apiErrorResponse(504, "RUNTIME_LOGS_TIMEOUT", "The read timed out.", { requestId }),
      `The read timed out. Try again. Request ID: ${requestId}`,
    ],
    [
      { status: 200, contentType: "text/html", body: "<!doctype html><title>Sign in</title>" },
      "Runtime status or logs are unavailable. Try again shortly.",
    ],
    [
      rateLimitedResponse(3),
      `Too many requests. Try again in 3 seconds. Request ID: ${rateLimitRequestId}`,
    ],
  ] as const) {
    const before = logReads();
    const release = await holdGet(
      t,
      page,
      revisionLogRead(logs, "download"),
      () => download.click(),
      failure,
    );
    // The exact same query must commit its new rows before the older download fails.
    const output = `refreshed before HTTP ${failure.status}`;
    logs.computeDriver.state.lines = [line(2, output)];
    const [refresh]: [Response, void] = await Promise.all([
      responseTo(page, "GET", `${logs.fixture.origin}${first.path}`),
      page.getByRole("button", { name: "Refresh logs" }).click(),
    ]);
    assert.equal(refresh.status(), 200);
    const row = pane.getByText(output, { exact: true });
    await row.waitFor();
    assert.equal(await logError.isHidden(), true);

    assert.equal((await release()).response.status(), failure.status);
    await waitForIdleFetches(page);
    assert.equal(await logError.isVisible(), true);
    assert.equal(await logError.textContent(), message);
    if (failure.status === 429) {
      await page.clock.runFor(2_999);
      assert.equal(await logError.textContent(), message);
      await page.clock.runFor(1);
      await waitForIdleFetches(page);
      assert.equal(
        await logError.textContent(),
        `Too many requests. You can try again now. Request ID: ${rateLimitRequestId}`,
      );
    }
    assert.equal(await row.isVisible(), true);
    assert.equal(await download.isEnabled(), true);
    assert.equal(logReads(), before + 2, "no automatic retry of either manual read");
    assert.equal(files, 0);
  }
});

test("a pending refresh lets a download replace an older log retry hint", async (t) => {
  const { page, logs, requests, logReads } = await openAuthorizedRuntimeLogs(
    t,
    "download-older-hint",
    "loaded output",
  );
  const [first] = logRequests(requests, logs.revisionId);
  assert.ok(first);
  const sameRead = (url: URL) => url.href === `${logs.fixture.origin}${first.path}`;
  const refresh = page.getByRole("button", { name: "Refresh logs" });
  const download = page.getByRole("button", { name: "Download", exact: true });
  const logError = page.locator(".log-error");
  let files = 0;
  page.on("download", () => {
    files += 1;
  });

  for (const expireOldHint of [false, true]) {
    await page.route(sameRead, (route) => route.fulfill(rateLimitedResponse(2)), { times: 1 });
    await Promise.all([expectGetStatus(page, sameRead, 429), refresh.click()]);
    await waitForIdleFetches(page);
    const before = logReads();
    const downloadId = `req_${randomUUID()}`;
    const releaseDownload = await holdGet(
      t,
      page,
      revisionLogRead(logs, "download"),
      () => download.click(),
      rateLimitedResponse(3, downloadId),
    );
    const releaseRefresh = await holdGet(t, page, sameRead, () => refresh.click());

    // A change to the old hint is not a response from the held refresh.
    if (expireOldHint) {
      await page.clock.runFor(2_000);
    }
    const oldHint = expireOldHint ? "You can try again now." : "Try again in 2 seconds.";
    assert.equal(
      await logError.textContent(),
      `Too many requests. ${oldHint} Request ID: ${rateLimitRequestId}`,
    );
    assert.equal((await releaseDownload()).response.status(), 429);
    await waitForEnabled(download);
    const waiting = `Too many requests. Try again in 3 seconds. Request ID: ${downloadId}`;
    assert.equal(await logError.isVisible(), true);
    assert.equal(await logError.textContent(), waiting);

    // The old two-second timer, if still armed, must not overwrite the download's wait.
    await page.clock.runFor(2_999);
    assert.equal(await logError.textContent(), waiting);
    await page.clock.runFor(1);
    assert.equal(
      await logError.textContent(),
      `Too many requests. You can try again now. Request ID: ${downloadId}`,
    );
    assert.equal((await releaseRefresh()).response.status(), 200);
    await waitForIdleFetches(page);
    assert.equal(await logError.isHidden(), true);
    assert.equal(logReads(), before + 2, "neither manual request retried");
    assert.equal(files, 0);
  }
});

async function sandboxLogsFixture(t: TestContext) {
  const computeDriver = createRuntimeLogComputeDriver({
    sandboxNamespaceName: () => "tenant-console",
  });
  const gateway = workspaceGatewayClient();
  const sandboxState: { lines: SandboxLogLine[]; error: Error | undefined } = {
    lines: [],
    error: undefined,
  };
  const logRequests: Parameters<typeof gateway.getSandboxLogs>[0][] = [];
  gateway.getSandboxLogs = async (request) => {
    logRequests.push(request);
    if (sandboxState.error) {
      throw sandboxState.error;
    }
    return { lines: sandboxState.lines, bufferTotal: sandboxState.lines.length };
  };
  // Use the log fixture's runtime login so the revision needs no managed model
  // credential. The OpenShell Driver reads Gateway logs and OCC sanitizes the records.
  const { fixture, namespace } = await createProxyModelFixture(t, "Sandbox logs", {
    gatewayClient: gateway,
    computeDriver,
    agentRuntimeLogs: { enabled: true, cursorSecret: `console-logs-${randomUUID()}` },
  });
  const agent = await fixture.createAgent(
    namespace.id,
    "Sandbox Agent",
    nativeValues("v1", { harnessId: "codex" }),
    { executionMode: "dedicated", harnessAuth: { method: "runtime" } },
  );
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const sandboxLine = (
    second: number,
    message: string,
    fields: Record<string, string> = {},
  ): SandboxLogLine => ({
    sandboxId: "7c0e5d4a-1b2c-4d3e-8f90-a1b2c3d4e5f6",
    time: `2026-09-30T12:00:0${second}.000000000Z`,
    level: "OCSF",
    target: "ocsf",
    message,
    source: "sandbox",
    fields,
  });
  async function openTab(tab: "logs" | "policy") {
    const { page } = await newPage(t, fixture);
    await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revision.id, tab));
    return page;
  }
  return { openTab, namespace, computeDriver, logRequests, sandboxState, sandboxLine };
}

test("the Sandbox source shows redacted policy decisions without a Pod picker", async (t) => {
  const { openTab, namespace, computeDriver, logRequests, sandboxState, sandboxLine } =
    await sandboxLogsFixture(t);
  const secret = `Zq9${randomUUID().replaceAll("-", "")}`;
  sandboxState.lines = [
    sandboxLine(
      1,
      `PROC:LAUNCH [INFO] git(42) [cmd:git clone https://x-access-token:${secret}@github.com/acme/repo.git]`,
    ),
    sandboxLine(
      2,
      "NET:OPEN [MED] DENIED python3(7) -> blocked.example.com:443 [policy:default engine:opa]",
    ),
    sandboxLine(
      3,
      "NET:OPEN [MED] DENIED curl(9) -> 169.254.169.254:80 [policy:- engine:ssrf] [reason:resolves to always-blocked address]",
    ),
    sandboxLine(
      4,
      "HTTP:GET [INFO] ALLOWED GET https://api.github.com/zen [policy:github_api engine:opa]",
      { policy_generation: "12" },
    ),
  ];

  const page = await openTab("logs");
  const pane = page.getByRole("log", { name: "Runtime log output" });
  await page.locator("#runtime-log-source").selectOption("sandbox");
  await pane
    .getByText("NET:OPEN [MED] DENIED python3(7) -> blocked.example.com:443", {
      exact: false,
    })
    .waitFor();
  await page.getByText(/OpenShell keeps the last 2000 lines per sandbox/).waitFor();
  // Every decision names its rule and engine; a missing policy generation reads "unknown"
  // and a sandbox decision is never presented as attributed to a Gateway line.
  const rows = pane.locator(".log-row");
  const rowFor = (text: string) => rows.filter({ hasText: text });
  assert.equal(
    await rowFor("blocked.example.com").locator(".log-provenance").textContent(),
    "rule default · engine opa · policy generation unknown",
  );
  assert.equal(
    await rowFor("169.254.169.254").locator(".log-provenance").textContent(),
    "rule no matching rule · engine ssrf · policy generation unknown",
  );
  assert.equal(
    await rowFor("api.github.com/zen").locator(".log-provenance").textContent(),
    "rule github_api · engine opa · policy generation 12",
  );
  assert.equal(await rows.locator(".log-join").count(), 3);
  assert.equal(
    await rowFor("blocked.example.com").locator(".log-join").textContent(),
    "Gateway lines: inferred (time window)",
  );
  assert.match(
    (await rowFor("blocked.example.com").locator(".log-join").getAttribute("title")) ?? "",
    /does not record which Agent turn made this request/,
  );
  // A process launch is not a policy decision: no provenance, no join label.
  assert.equal(await rowFor("PROC:LAUNCH").locator(".log-provenance").count(), 0);
  await page.getByText(/Showing policy decisions and supervisor output of sandbox /).waitFor();
  assert.equal(await page.getByText(secret).count(), 0);
  assert.equal(await page.locator("#runtime-log-pod").isVisible(), false);
  assert.equal(await page.getByLabel("Previous instance").isDisabled(), true);
  assert.ok(logRequests.at(-1)?.sandbox);
  assert.ok(
    computeDriver.calls.some(
      (call) => call.operation === "resolveSandboxNamespace" && call.namespaceId === namespace.id,
    ),
  );

  // OpenShell reports gRPC PERMISSION_DENIED; its real Driver maps that to the Console refusal.
  sandboxState.error = Object.assign(new Error("permission denied"), { code: 7 });
  await page.getByRole("button", { name: "Refresh logs" }).click();
  await page
    .getByText(/grant the OpenClaw Enterprise gateway identity the sandbox:read scope/)
    .waitFor();
});

test("the Policy denials tab keeps the history warning visible for empty and incomplete logs", async (t) => {
  const { openTab, logRequests, sandboxState, sandboxLine } = await sandboxLogsFixture(t);
  const page = await openTab("policy");
  const tab = page.locator(".sandbox-policy");
  await tab.getByText("0 in loaded window", { exact: true }).waitFor();
  assert.equal(logRequests.at(-1)?.lines, 1_000);
  const history = tab.getByText("Limited denial history", { exact: true });
  assert.ok(await history.isVisible());
  assert.ok(
    await tab
      .getByText(
        "Only the latest 1,000 sandbox log entries are checked for policy denials. Older denials may no longer appear. Check suggested rules for previously blocked connections.",
        { exact: true },
      )
      .isVisible(),
  );

  // OCC withholds the structured line and cuts the large response at its byte limit.
  sandboxState.lines = [
    sandboxLine(1, '{"event":"diagnostic"}'),
    sandboxLine(
      2,
      "NET:OPEN [MED] DENIED python3(7) -> blocked.example.com:443 [policy:default engine:opa]",
    ),
    ...Array.from({ length: 80 }, () => sandboxLine(3, "diagnostic ".repeat(700))),
  ];
  const follow = tab.getByRole("checkbox", { name: "Follow policy denials" });
  await follow.check();
  const withheld = tab.getByText("1 record withheld since the last refresh.");
  const truncated = tab.getByText("Some log output was truncated.");
  await withheld.waitFor();
  await follow.uncheck();
  await tab.getByRole("button", { name: /Show newest/ }).click();
  await tab.getByRole("searchbox", { name: "Filter loaded denials" }).fill("unmatched");
  await tab.getByText("No denials match this filter.").waitFor();
  assert.ok(await withheld.isVisible());
  assert.ok(await truncated.isVisible());
  assert.ok(await history.isVisible());

  // A complete refresh clears only the notices for the previous read.
  sandboxState.lines = [];
  await tab.getByRole("button", { name: "Refresh denials" }).click();
  await tab.getByText("No denials in this window.").waitFor();
  assert.equal(await withheld.isVisible(), false);
  assert.equal(await truncated.isVisible(), false);
  assert.ok(await history.isVisible());
});

// Policy denials learns from the viewed version's snapshot whether it ran in a Sandbox. When the
// snapshot read fails, the tab reads the Sandbox log once and lets the answer decide: this version
// runs without a Sandbox, so RUNTIME_LOGS_SOURCE_UNAVAILABLE shows the reason the snapshot would
// have given, not a read error (finding 2484).
test("Policy denials says a version runs without a Sandbox when only the log answer can tell", async (t) => {
  const { fixture, namespace, agent, revisionId, agentPath } = await logsFixture(t);
  const { account: reader } = await logsMember(fixture, namespace, "policy-log-reader", [
    "read",
    "read_logs",
  ]);
  grantRole(fixture.policy, reader.principal.id, {
    id: "role-policy-log-editor",
    namespaceId: namespace.id,
    permissions: { agent: ["update"] },
  });
  const logsPath = `${agentPath}/deployments/${revisionId}/runtime/logs`;
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await trackSettledFetches(page);
  // The version's snapshot read fails, so the page cannot tell whether it ran in a Sandbox.
  await page.route(`${fixture.origin}${agentPath}/revisions/${revisionId}`, (route) =>
    route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Revision unavailable.")),
  );
  const logAnswer = page.waitForResponse((response) =>
    response.url().startsWith(`${fixture.origin}${logsPath}?`),
  );
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, revisionId, "policy"),
    reader.credentials,
  );
  const answered = await logAnswer;
  assert.equal(answered.status(), 400);
  assert.equal((await answered.json()).error.code, "RUNTIME_LOGS_SOURCE_UNAVAILABLE");
  const noSandbox = page.getByText(
    "This Agent version runs without a Sandbox, so no policy denials are recorded for it.",
    { exact: true },
  );
  await noSandbox.waitFor();
  assert.equal(await page.getByText("Limited denial history").isVisible(), false);
  await settlePageRequests(page);
  await waitForIdleFetches(page);
  assert.equal(await page.getByText(/no such runtime log source|window: unavailable/).count(), 0);
  assert.equal(
    requests.filter(({ path }) => path.startsWith(`${logsPath}?`)).length,
    1,
    "one Sandbox log read",
  );
});

test("a Gateway view points at an unready Harness Pod instead of reading as a network fault", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  computeDriver.state.harnessPod = { ready: false };
  computeDriver.state.lines = [
    line(1, "codex app-server remote WebSocket connection failed: connect ECONNREFUSED"),
  ];
  computeDriver.state.harnessLines = [line(2, "Harness model authentication probe failed.")];
  const { page } = await newPage(t, fixture);
  const url = detailUrl(fixture, namespace.id, agent.id, revisionId, "logs");
  await login(page, fixture, url);
  await page.locator("#runtime-log-source").selectOption("gateway");
  await page
    .getByRole("log", { name: "Runtime log output" })
    .getByText(/ECONNREFUSED/)
    .waitFor();
  const hint = page.getByRole("note").filter({ hasText: "The Agent (Harness) Pod is not ready" });
  await hint.waitFor();
  assert.match((await hint.textContent()) ?? "", /read the Agent \(Harness\) source for the cause/);

  await page.locator("#runtime-log-source").selectOption("agent");
  await hint.waitFor({ state: "hidden" });
  await page
    .getByRole("log", { name: "Runtime log output" })
    .getByText("Harness model authentication probe failed.")
    .waitFor();
  assert.equal(await page.getByText(/ECONNREFUSED/).count(), 0);

  // A ready Harness adds no hint to the Gateway view.
  computeDriver.state.harnessPod = { ready: true };
  await page.reload();
  await page.locator("#runtime-log-source").selectOption("gateway");
  await page
    .getByRole("log", { name: "Runtime log output" })
    .getByText(/ECONNREFUSED/)
    .waitFor();
  assert.equal(await hint.count(), 0);
});

test("the Gateway hint skips a rollout's old Harness Pod and reports a previously ready Harness Pod no longer observed", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  // A rollout keeps an unready old Harness Pod beside a ready one: no hint.
  computeDriver.state.harnessPod = { ready: true, stale: true };
  computeDriver.state.lines = [line(1, "Gateway connection failed: connect ECONNREFUSED")];
  const { page } = await newPage(t, fixture);
  const url = detailUrl(fixture, namespace.id, agent.id, revisionId, "logs");
  await trackSettledFetches(page);
  await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  await page.clock.pauseAt(new Date("2026-09-30T12:00:01Z"));
  const statusPath = `/namespaces/${namespace.id}/agents/${agent.id}/deployments/${revisionId}/runtime`;
  const statusReply = () =>
    page.waitForResponse((response) => response.url() === `${fixture.origin}${statusPath}`);
  const initial = statusReply();
  await login(page, fixture, url);
  const present = await initial;
  assert.equal(present.status(), 200);
  assert.ok(
    (await present.json()).data.pods.some(
      (pod: { role: string; phase: string; ready: boolean }) =>
        pod.role === "agent" && pod.phase === "Running" && pod.ready,
    ),
  );
  await page
    .locator(".runtime-pod")
    .getByText(`agent-${revisionId.slice(4, 12)}-old`)
    .waitFor();
  await page.locator("#runtime-log-source").selectOption("gateway");
  await page
    .getByRole("log", { name: "Runtime log output" })
    .getByText(/ECONNREFUSED/)
    .waitFor();
  assert.equal(await page.getByRole("note").count(), 0);

  // Settle the ready observation before changing it; the paused clock prevents a poll racing it.
  await waitForIdleFetches(page);
  const before = await settledFetches(page, statusPath);
  // A later empty observation does not mean this previously ready Harness never started.
  computeDriver.state.harnessPod = { created: false };
  const next = statusReply();
  await page.clock.runFor(10_000);
  const absent = await next;
  assert.equal(absent.status(), 200);
  assert.equal(
    (await absent.json()).data.pods.some((pod: { role: string }) => pod.role === "agent"),
    false,
  );
  // A network response alone does not prove the page has applied its body.
  await waitForSettledFetches(page, statusPath, before + 1);
  await waitForIdleFetches(page);
  const missing = page.getByRole("note");
  await missing.waitFor();
  assert.equal(
    await missing.textContent(),
    "No current Agent (Harness) Pod was reported. Check Deployment activity for the latest status.",
  );
  await page
    .getByRole("log", { name: "Runtime log output" })
    .getByText(/ECONNREFUSED/)
    .waitFor();
});

// A reader with neither runtime grant lands on readable Configuration from a Logs link.
test("a reader without runtime grants is not offered Logs or status", async (t) => {
  const { fixture, namespace, agent, revisionId } = await logsFixture(t);
  const { account: reader } = await logsMember(fixture, namespace, "runtime-reader", ["read"]);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const url = detailUrl(fixture, namespace.id, agent.id, revisionId, "logs");
  await login(page, fixture, url, reader.credentials);

  await page.getByRole("heading", { name: "Configuration snapshot" }).waitFor();
  assert.equal(await page.getByRole("tab", { name: "Logs", exact: true }).count(), 0);
  await settlePageRequests(page);
  assert.equal(
    requests.filter(({ path }) => path.endsWith(`/deployments/${revisionId}/runtime`)).length,
    0,
  );
  assert.equal(logRequests(requests, revisionId).length, 0);
});

// The strip says what keeps runtime status from a caller whose version read was refused. An
// operator holds Agent operate, so only the version is missing: her status read was sent, refused
// and audited on every Logs visit, and the strip showed the refusal with a Request ID. Now the
// page's refused version read stands for it, and the strip says in words that status is not
// shown (finding D794). A reader's answer also denies operate, so her strip names both grants
// (finding D753) and her status read is not sent either (finding 2454). Log text needs no
// version read: both still read it.
test("the runtime strip reads no status for a version the caller cannot read", async (t) => {
  const { fixture, namespace, agent, revisionId } = await logsFixture(t);
  computeDriver.state.lines = [line(1, "unreadable version output")];
  const statusPath = `/deployments/${revisionId}/runtime`;
  const cases = [
    {
      name: "runtime-operator-no-version",
      permissions: ["read", "operate", "read_logs"] satisfies PermissionAction[],
      text: RUNTIME_STATUS_VERSION_UNREADABLE,
    },
    {
      name: "runtime-reader-no-version",
      permissions: ["read", "read_logs"] satisfies PermissionAction[],
      text: RUNTIME_STATUS_DENIED,
    },
  ];
  const statusDenials = () =>
    authorizationDenials(fixture.auditSink, "openclaw.agent_deployments.runtime.read").length;
  for (const { name, permissions, text } of cases) {
    const { account } = await logsMember(fixture, namespace, name, permissions, {
      versionRead: false,
    });
    const { page } = await newPage(t, fixture);
    const requests = apiRequests(page, fixture.origin);
    const denied = statusDenials();
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, revisionId, "logs"),
      account.credentials,
    );
    // No read was refused, so no Request ID follows the sentence.
    await page.getByText(text, { exact: true }).waitFor();
    await page
      .getByRole("log", { name: "Runtime log output" })
      .getByText("unreadable version output")
      .waitFor();
    await settlePageRequests(page);
    assert.equal(
      requests.some(({ path }) => path.endsWith(statusPath)),
      false,
      name,
    );
    assert.equal(statusDenials(), denied, name);
    await page.close();
  }
});

async function signInAgain(page: Page, credentials: ConsoleFixture["credentials"]) {
  // A new document would start with empty denial caches even if sign-out forgot to clear them.
  const marker = randomUUID();
  await page.evaluate((key) => Reflect.set(globalThis.document, key, true), marker);
  await page.locator(".account-toggle").click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.getByLabel("Email", { exact: true }).fill(credentials.email);
  await page.getByLabel("Password").fill(credentials.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((url) => url.pathname === "/console/agents");
  assert.ok(
    await page.evaluate((key) => Object.hasOwn(globalThis.document, key), marker),
    "sign-in must preserve the document that observed the denial",
  );
}

async function returnToLogs(page: Page, url: URL) {
  await page.evaluate((target) => {
    globalThis.history.pushState(null, "", target);
    globalThis.dispatchEvent(new globalThis.PopStateEvent("popstate"));
  }, url.pathname + url.search);
}

test("a status denial for one operator does not carry over to the next sign-in on the tab", async (t) => {
  const { fixture, namespace, agent, revisionId } = await logsFixture(t);
  const { account: reader } = await logsMember(fixture, namespace, "runtime-switch-reader", [
    "read",
    "read_logs",
  ]);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const url = detailUrl(fixture, namespace.id, agent.id, revisionId, "logs");
  await login(page, fixture, url, reader.credentials);
  await page.getByText(/Runtime status requires Agent operate/).waitFor();

  // Sign out and in as the administrator without reloading the page.
  await signInAgain(page, fixture.credentials);
  const statusReads = () =>
    requests.filter(({ path }) => path.endsWith(`/deployments/${revisionId}/runtime`)).length;
  const before = statusReads();
  await returnToLogs(page, url);

  await page.locator(".runtime-pod").getByRole("heading", { name: "Gateway" }).waitFor();
  await page.getByRole("log", { name: "Runtime log output" }).waitFor();
  assert.ok(statusReads() > before);
  assert.equal(await page.getByText(/Runtime status requires Agent operate/).count(), 0);
});

test("Back restores a followed Logs view without replaying its reads and keeps polling", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  // Detaching the scrolling pane for Back's cache resets its offset, which must not leave
  // follow paused as though the reader had scrolled up.
  computeDriver.state.lines = [...earlierOutput(120), line(1, "before leaving")];
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const requests = apiRequests(page, fixture.origin);
  await page.route(
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/deployments/${revisionId}`,
    (route) => route.fulfill(succeededDeployment(namespace, agent, revisionId)),
  );
  await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  const url = detailUrl(fixture, namespace.id, agent.id, revisionId, "logs");
  await login(page, fixture, url);
  const pane = page.getByRole("log", { name: "Runtime log output" });
  await pane.getByText("before leaving").waitFor();
  await page.getByRole("button", { name: "Follow" }).click();
  for (const [second, tick] of [
    [2, "first poll"],
    [3, "second poll"],
  ] as const) {
    computeDriver.state.lines = [...computeDriver.state.lines, line(second, tick)];
    await page.clock.runFor(2_000);
    await pane.getByText(tick).waitFor();
  }
  const panel = await pane.elementHandle();
  assert.equal(await panel.evaluate((node) => node.scrollHeight > node.clientHeight), true);
  const logPaths = () =>
    requests.filter(({ path }) => path.includes("/runtime/logs")).map(({ path }) => path);
  const statusReads = () => requests.filter(({ path }) => path.endsWith("/runtime")).length;
  const readBeforeLeaving = new Set(logPaths());
  const logReadsBeforeLeaving = logPaths().length;

  // Both timers fire while the view is cached and stop.
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByRole("heading", { name: "Namespaces" }).waitFor();
  // The heading shows before the Namespaces page has checked access. Advancing the clock past
  // the console's 15 s request timeout while a session or Namespace read is pending fails it
  // ("Could not reach OpenClaw Enterprise") and drops every cached view, so
  // let the page finish its reads first.
  await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
  await waitForIdleFetches(page);
  await page.clock.runFor(25_000);
  const statusBeforeBack = statusReads();
  computeDriver.state.lines = [...computeDriver.state.lines, line(9, "after back")];
  await page.goBack();
  // The cached view stays inert, its controls disabled, until Back revalidates it.
  await page
    .locator(".agent-logs button[aria-pressed='true']:enabled", { hasText: "Following" })
    .waitFor();
  assert.equal(await panel.evaluate((node) => node.isConnected), true);

  // The restored view resumes from its cursor; Back replays none of its earlier reads.
  await page.clock.runFor(2_000);
  await pane.getByText("after back").waitFor();
  // The reader was at the bottom when leaving and stays there as new lines arrive.
  assert.equal(await panel.evaluate(atBottom), true);
  assert.ok(statusReads() > statusBeforeBack);
  const readAfterBack = logPaths().slice(logReadsBeforeLeaving);
  assert.ok(readAfterBack.length > 0);
  assert.deepEqual(
    readAfterBack.filter((path) => readBeforeLeaving.has(path) || path.includes("tailLines")),
    [],
  );
});

// An Agent page stays hidden behind the page it replaces until its overview's first reads
// settle (#2597). A Logs view whose first reads settled before that scrolled a pane with no
// layout, so it opened at its oldest line and Follow never read again: the pane looked scrolled
// up (finding 1536).
test("a Logs view that loads before its Agent page reveals opens at the newest output and follows", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  computeDriver.state.lines = [...earlierOutput(120), line(1, "newest before reveal")];
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  // The overview reveals once its deployment read settles: hold that read.
  const deployment = await holdRequests(
    t,
    page,
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/deployments/${revisionId}`,
    { fulfill: succeededDeployment(namespace, agent, revisionId) },
  );
  // A paused clock keeps the overview's bounded wait from revealing the page instead.
  await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  await page.clock.pauseAt(new Date("2026-09-30T12:00:01Z"));
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revisionId, "logs"));
  await deployment.requested;
  // The Logs view's first reads settle while the Agent page is still hidden.
  await page.locator(".agent-logs:not(.agent-logs-pending)").waitFor({ state: "attached" });
  assert.equal(await page.locator(".agent-detail-pending").count(), 1);
  deployment.release();

  const pane = page.getByRole("log", { name: "Runtime log output" });
  await pane.getByText("newest before reveal").waitFor();
  assert.equal(await pane.evaluate((node) => node.scrollHeight > node.clientHeight), true);
  assert.equal(await pane.evaluate(atBottom), true);
  await page.getByRole("button", { name: "Follow" }).click();
  computeDriver.state.lines = [...computeDriver.state.lines, line(2, "followed output")];
  await page.clock.runFor(2_000);
  await pane.getByText("followed output").waitFor();
  assert.equal(await pane.evaluate(atBottom), true);

  const waitForLogRead = (parameter: "cursor" | "tailLines") =>
    page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.origin === fixture.origin &&
        url.pathname.endsWith(`/deployments/${revisionId}/runtime/logs`) &&
        url.searchParams.has(parameter)
      );
    });
  const selection = () => page.evaluate(() => globalThis.getSelection()?.toString());
  const top = () => pane.evaluate((node) => node.scrollTop);
  async function selectDuringPoll(text: string, first: number, last: number) {
    for (let second = first; second <= last; second++) {
      computeDriver.state.lines.push(line(second, `burst output ${second}`));
    }
    const message = pane.getByText(text, { exact: true });
    await message.scrollIntoViewIfNeeded();
    assert.equal(await pane.evaluate(atBottom), true);
    const { left, right, y } = await logWordBounds(message, "output");
    const before = await top();
    await page.mouse.move(left + 1, y);
    await page.mouse.down();
    try {
      await page.mouse.move((left + right) / 2, y, { steps: 4 });
      assert.equal(await selection(), "out");
      // Let the real cursor request start halfway through the drag.
      const response = waitForLogRead("cursor");
      await page.clock.runFor(2_000);
      assert.equal((await response).status(), 200);
      await pane.getByText(`burst output ${last}`, { exact: true }).waitFor();
      assert.equal(await top(), before, "the drag keeps the same text under the pointer");
      await page.mouse.move(right - 1, y, { steps: 4 });
    } finally {
      await page.mouse.up();
    }
    assert.equal(await selection(), "output");
    await waitForIdleFetches(page);
  }

  await selectDuringPoll("earlier output 119", 3, 50);
  computeDriver.state.lines.push(line(51, "after selection"));
  await page.clock.runFor(2_000);
  await pane.getByText("after selection", { exact: true }).waitFor();
  assert.equal(await pane.evaluate(atBottom), true);
  assert.equal(await selection(), "output");

  // A failed Refresh keeps the current rows. Follow should still catch up after backoff.
  await selectDuringPoll("burst output 49", 52, 57);
  assert.equal(await pane.evaluate(atBottom), false);
  computeDriver.state.readError = new Error("synthetic dependency unavailable");
  const refresh = waitForLogRead("tailLines");
  await page.getByRole("button", { name: "Refresh logs", exact: true }).click();
  assert.equal((await refresh).status(), 503);
  const error = page.locator(".log-error");
  await error.waitFor();
  assert.match((await error.textContent()) ?? "", /Runtime status or logs are unavailable/);
  await waitForIdleFetches(page);
  computeDriver.state.readError = undefined;
  computeDriver.state.lines.push(line(58, "output after failed Refresh"));
  await page.clock.runFor(10_000);
  assert.equal(await pane.evaluate(atBottom), true, "Follow resumes after the failed Refresh");
  await pane.getByText("output after failed Refresh", { exact: true }).waitFor();
  assert.equal(await pane.evaluate(atBottom), true);
  assert.equal(await error.isVisible(), false);
});

// Records the window's scroll offset whenever the Agent page is shown, from before the console's
// module runs: a page shown at the top and then scrolled to its output is a jump.
function recordShownScroll() {
  const seen: number[] = [];
  (globalThis as LogTestWindow).shownScroll = seen;
  const record = () => {
    const view = globalThis.document.querySelector('.content [aria-live="polite"]:not([hidden])');
    if (
      view?.querySelector(".agent-current-summary") &&
      !view.classList.contains("agent-detail-pending")
    ) {
      const offset = Math.round(globalThis.scrollY);
      if (seen.at(-1) !== offset) {
        seen.push(offset);
      }
    }
  };
  new globalThis.MutationObserver(record).observe(globalThis.document, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  });
  globalThis.addEventListener("scroll", record, { passive: true });
}

// A fresh load, reload or sign-in landing on an Agent's Logs URL showed the page at the top, then
// jumped 441-2448 px down to the output when the first log read landed (finding 1552). The page
// now waits for that output too, within the overview's bound, and shows already scrolled to it.
test("a Logs URL entry shows the page at its output, never at the top first", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  computeDriver.state.lines = [...earlierOutput(120), line(1, "newest on entry")];
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  await page.addInitScript(
    `document.addEventListener("readystatechange", () => {
      if (document.readyState === "interactive") (${recordShownScroll})();
    });`,
  );
  // A paused clock keeps the bounded waits from revealing the page instead.
  await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  await page.clock.pauseAt(new Date("2026-09-30T12:00:01Z"));
  const url = detailUrl(fixture, namespace.id, agent.id, revisionId, "logs");
  const pane = page.getByRole("log", { name: "Runtime log output" });
  for (const entry of ["sign-in landing", "reload"]) {
    // The first log read lands after every other read of the page has settled.
    const logRead = await holdRequests(t, page, `**/deployments/${revisionId}/runtime/logs?*`, {
      once: true,
    });
    if (entry === "reload") {
      await page.reload();
    } else {
      await login(page, fixture, url.href);
    }
    await logRead.requested;
    await page.waitForFunction(() => (globalThis as LogTestWindow).inFlightFetchCount() === 1);
    assert.equal(await page.locator(".agent-detail-pending").count(), 1, entry);
    logRead.release();

    await pane.getByText("newest on entry").waitFor();
    await page.locator(".agent-detail-pending").waitFor({ state: "detached" });
    // Let any later scroll (a frame after the output settles) run.
    await page.clock.runFor(100);
    const shown = await page.evaluate(() => (globalThis as LogTestWindow).shownScroll);
    assert.equal(shown.length, 1, `${entry}: the page moved after it showed (${shown})`);
    assert.ok(shown[0]! > 0, `${entry}: the output is below the fold, so the page scrolls to it`);
    // The version's detail, where the output starts, is at the top of the window.
    const detail = await page.locator(".agent-version-detail").boundingBox();
    assert.ok(detail);
    assert.ok(Math.abs(detail.y) <= 1, `${entry}: detail at ${detail.y}`);
    assert.equal(await pane.evaluate(atBottom), true, entry);
  }
});

// A member's Agent page always has reads it is refused (native administration, runtime status).
// Any failed read made the view non-reusable, so Back rebuilt it: Follow switched off and every
// read, a fresh 200-line tail included, replayed (finding 1553). A refusal the view shows is now a
// settled answer. Back still checks what the view shows, and output whose access was revoked since
// is never painted from the cached view.
test("a member's Back reuses a followed Logs view, and not once log access is revoked", async (t) => {
  // A paused clock keeps a follow read from being in flight when the member leaves.
  const { logs, role, page, requests, pane } = await openMemberLogs(
    t,
    "runtime-member",
    ["read", "read_logs"],
    { lines: [...earlierOutput(120), line(1, "member before leaving")] },
  );
  const { computeDriver, agent } = logs;
  await pane.getByText("member before leaving").waitFor();
  // The member is refused runtime status, and the view says so. The permission answer already
  // says the member lacks Agent administer, so native administration is never asked.
  await page.getByText(/Runtime status requires Agent operate/).waitFor();
  await page.getByRole("button", { name: "Follow" }).click();
  computeDriver.state.lines = [...computeDriver.state.lines, line(2, "member first poll")];
  await page.clock.runFor(2_000);
  await pane.getByText("member first poll").waitFor();
  await waitForIdleFetches(page);
  const panel = await pane.elementHandle();
  const nativeAdminReads = () =>
    requests.filter(({ path }) => path.endsWith(`/agents/${agent.id}/native-admin`)).length;
  assert.equal(nativeAdminReads(), 0);
  const logPaths = () =>
    requests.filter(({ path }) => path.includes("/runtime/logs")).map(({ path }) => path);

  const leave = async () => {
    await page.getByRole("link", { name: "Namespaces", exact: true }).click();
    await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
    await waitForIdleFetches(page);
  };
  await leave();
  const readBeforeLeaving = new Set(logPaths());
  const logReadsBeforeLeaving = logPaths().length;
  computeDriver.state.lines = [...computeDriver.state.lines, line(3, "member after back")];
  await page.goBack();
  // The cached view comes back with Follow still on, and resumes from its cursor.
  await page
    .locator(".agent-logs button[aria-pressed='true']:enabled", { hasText: "Following" })
    .waitFor();
  assert.equal(await panel.evaluate((node) => node.isConnected), true);
  await pane.getByText("member after back").waitFor();
  await waitForIdleFetches(page);
  const readAfterBack = logPaths().slice(logReadsBeforeLeaving);
  assert.deepEqual(
    readAfterBack.filter((path) => readBeforeLeaving.has(path) || path.includes("tailLines")),
    [],
  );
  // Back does not ask native administration either (each refusal would be an audited denial).
  assert.equal(nativeAdminReads(), 0);

  // Log access is revoked while the member is away: Back must not paint the cached output.
  await leave();
  changeGrant(role, "read_logs", false);
  const wasPainted = await watchPainted(page, { text: "member before leaving" });
  await page.goBack();
  await page.getByRole("heading", { name: "Configuration snapshot" }).waitFor();
  assert.equal(await page.getByRole("tab", { name: "Logs", exact: true }).count(), 0);
  assert.equal(await wasPainted(), false);
  assert.equal(await panel.evaluate((node) => node.isConnected), false);
  assert.equal(await pane.getByText("member before leaving").count(), 0);
});

// Marks the Agent view node, so a test can tell a remounted retained view from a rebuilt one.
const tagView = (page: Page) =>
  page.evaluate(() => {
    globalThis.document.querySelector<HTMLElement>(
      '.content [aria-live="polite"]',
    )!.dataset.navTag = "kept";
  });
const viewKept = (page: Page) =>
  page.evaluate(
    () =>
      globalThis.document.querySelector<HTMLElement>('.content [aria-live="polite"]')?.dataset
        .navTag === "kept",
  );

// Back's check covers runtime status and the version's saved snapshot as well: once either is
// refused, the cached view is not mounted again (finding 1553).
test("Back rebuilds an Agent view whose runtime status or version read was refused since", async (t) => {
  const {
    role: operatorRole,
    page,
    pane,
  } = await openAuthorizedRuntimeLogs(t, "runtime-operator", "operator output");
  const revoke = (kind: Permission["resourceKind"], revoked: PermissionAction) => {
    operatorRole.permissions = operatorRole.permissions.filter(
      ({ action, resourceKind }) => !(resourceKind === kind && action === revoked),
    );
  };
  // The Logs tab settles a frame after its output shows; only a settled page is retained.
  await page.clock.runFor(100);
  // Unchanged access: Back mounts the same view.
  await leaveTaggedView(page);
  await page.goBack();
  await pane.getByText("operator output").waitFor();
  assert.equal(await viewKept(page), true);

  // Runtime status refused since (its operate grant also changes the Agent's permission answer):
  // the cached Pod cards are never mounted again.
  await leaveTaggedView(page);
  revoke("agent", "operate");
  const wasPainted = await watchPainted(page, { selector: ".runtime-pod" });
  await page.goBack();
  await page.getByText(STATUS_CHANGED).waitFor();
  await pane.getByText("operator output").waitFor();
  assert.equal(await viewKept(page), false);
  assert.equal(await wasPainted(), false);

  // The version's saved snapshot refused since: Back rebuilds the page.
  await leaveTaggedView(page);
  revoke("agent_revision", "read");
  await page.goBack();
  // Log text has its own permission. Back removes the unavailable snapshot while
  // retaining the caller's ability to read the output.
  await pane.getByText("operator output").waitFor();
  assert.equal(await page.getByRole("tab", { name: "Configuration", exact: true }).count(), 0);
  assert.equal(await viewKept(page), false);
});

// A member with `agentPermissions` on the Agent, plus read on its Namespace, Configuration and
// versions. Tests change `role.permissions` to grant or revoke while the page is open.
async function logsMember(
  fixture: ConsoleFixture,
  namespace: NamespaceWire,
  name: string,
  agentPermissions: PermissionAction[],
  { versionRead = true } = {},
) {
  let role: FixtureRole | undefined;
  const account = await fixture.createAccountWithPolicy(name, (principal: { id: string }) => {
    ({ role } = grantRole(fixture.policy, principal.id, {
      id: `role-${name}`,
      bindingId: `binding-${name}`,
      namespaceId: namespace.id,
      resource: undefined,
      permissions: {
        namespace: ["read"],
        agent: agentPermissions,
        configuration: ["read"],
        agent_revision: versionRead ? ["read"] : [],
      },
    }));
  });
  assert.ok(role, "created the log reader role");
  return { account, role };
}

const changeGrant = (role: FixtureRole, action: PermissionAction, granted: boolean) => {
  const others = role.permissions.filter(
    (permission) => !(permission.resourceKind === "agent" && permission.action === action),
  );
  role.permissions = granted ? [...others, { resourceKind: "agent", action }] : others;
};

async function leaveTaggedView(page: Page) {
  await waitForIdleFetches(page);
  await tagView(page);
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
  await waitForIdleFetches(page);
}

// Opens the version's Logs tab (or `tab`) on a paused clock. The deployment read answers with
// `deployment.response`, a recorded result by default, which keeps the view cacheable for Back.
async function openRetainedLogs(
  t: TestContext,
  { fixture, namespace, agent, revisionId }: Awaited<ReturnType<typeof logsFixture>>,
  credentials = fixture.credentials,
  { tab = "logs", firstDeployment = succeededDeployment(namespace, agent, revisionId) } = {},
) {
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const requests = apiRequests(page, fixture.origin);
  const deployment = { response: firstDeployment };
  await page.route(
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/deployments/${revisionId}`,
    (route) => route.fulfill(deployment.response),
  );
  await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  await page.clock.pauseAt(new Date("2026-09-30T12:00:01Z"));
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, revisionId, tab),
    credentials,
  );
  const leave = async () => {
    await waitForIdleFetches(page);
    // The Logs tab settles a frame after its output shows; only a settled page is retained.
    await page.clock.runFor(100);
    await leaveTaggedView(page);
  };
  const statusReads = () =>
    requests.filter(({ path }) => path.endsWith(`/deployments/${revisionId}/runtime`)).length;
  const permissionReads = () =>
    requests.filter(({ path }) => path.endsWith(`/agents/${agent.id}/permissions`)).length;
  const logReads = () => logRequests(requests, revisionId).length;
  return { page, requests, deployment, leave, statusReads, permissionReads, logReads };
}

async function openMemberLogs(
  t: TestContext,
  memberName: string,
  permissions: PermissionAction[],
  { lines, tab = "logs" }: { lines?: LogLine[]; tab?: string } = {},
) {
  const logs = await logsFixture(t);
  if (lines !== undefined) {
    logs.computeDriver.state.lines = lines;
  }
  const { account, role } = await logsMember(logs.fixture, logs.namespace, memberName, permissions);
  const view = await openRetainedLogs(t, logs, account.credentials, { tab });
  return { ...view, logs, account, role, pane: runtimeLogOutput(view.page) };
}

async function openAuthorizedRuntimeLogs(t: TestContext, memberName: string, initialText: string) {
  const view = await openMemberLogs(t, memberName, ["read", "operate", "read_logs"], {
    lines: [line(1, initialText)],
  });
  await view.pane.getByText(initialText).waitFor();
  const pods = view.page.locator(".runtime-pod");
  await pods.first().waitFor();
  return { ...view, pods };
}

// Record if the text or element appears at any point after this call. Checking only the final
// DOM would miss the Console briefly restoring revoked output from a cached view.
async function watchPainted(page: Page, target: { text: string } | { selector: string }) {
  const observation = await page.evaluateHandle((target) => {
    let painted = false;
    const text = "text" in target;
    const observer = new MutationObserver(() => {
      painted ||= text
        ? document.body.textContent.includes(target.text)
        : document.querySelector(target.selector) !== null;
    });
    observer.observe(document, {
      subtree: true,
      childList: true,
      characterData: text,
      attributes: !text,
    });
    return () => {
      observer.disconnect();
      return painted;
    };
  }, target);
  return async () => {
    try {
      return await observation.evaluate((read) => read());
    } finally {
      await observation.dispose();
    }
  };
}

const refusedRoute = (status: 403 | 404) =>
  status === 403
    ? apiErrorResponse(403, "FORBIDDEN", "Access denied.")
    : apiErrorResponse(404, "NOT_FOUND", "Deployment not found.");

// A follow poll refused on the page drops the output read before the refusal, and Back
// rebuilds the view rather than mount it again (findings 1562, 1565). Refresh asks again
// (finding 2566).
test("a refused follow poll clears the shown output, Back rebuilds the view, and Refresh reads again", async (t) => {
  const { role, page, logReads, leave, pane } = await openMemberLogs(
    t,
    "refused-poll",
    ["read", "read_logs"],
    { lines: [line(1, "read before revoke")] },
  );
  await pane.getByText("read before revoke").waitFor();
  await page.getByText(/Showing gateway in/).waitFor();
  await page.getByRole("button", { name: "Follow" }).click();
  changeGrant(role, "read_logs", false);
  await page.clock.runFor(2_000);
  await page.getByText(LOGS_CHANGED).waitFor();
  assert.equal(await page.getByText("read before revoke").count(), 0);
  assert.equal(await pane.locator(":scope > *").count(), 0);
  assert.equal(await page.getByText(/Showing gateway in/).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Follow" }).isDisabled(), true);
  const readsAfterRefusal = logReads();

  await leave();
  const wasPainted = await watchPainted(page, { text: "read before revoke" });
  await page.goBack();
  await page.getByRole("heading", { name: "Configuration snapshot" }).waitFor();
  assert.equal(await page.getByRole("tab", { name: "Logs", exact: true }).count(), 0);
  await waitForIdleFetches(page);
  assert.equal(await viewKept(page), false);
  assert.equal(await wasPainted(), false);
  // The refusal is remembered: neither Back's check nor the rebuilt view asks again.
  assert.equal(logReads(), readsAfterRefusal);

  // The message says Refresh checks access again: with the grant restored, the console Refresh
  // reads the logs instead of reusing the remembered refusal (finding 2566).
  changeGrant(role, "read_logs", true);
  // The rebuilt page enables Refresh once its first reads' bounded wait has run on the paused clock.
  await page.clock.runFor(2_000);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await pane.getByText("read before revoke").waitFor();
  await waitForIdleFetches(page);
  assert.equal(await page.getByText(LOGS_CHANGED).count(), 0);
  assert.ok(logReads() > readsAfterRefusal, "Refresh reads the logs again");
});

function revisionLogRead(logs: LogsFixture, operation: "follow" | "download") {
  const path = revisionLogsPath(logs);
  return (url: URL) => {
    const query = url.searchParams;
    return (
      url.origin === logs.fixture.origin &&
      url.pathname === path &&
      (operation === "follow"
        ? Boolean(query.get("cursor")) && !query.has("download")
        : query.get("download") === "true" && !query.has("cursor"))
    );
  };
}

function revisionRuntime(logs: LogsFixture) {
  const url = `${logs.fixture.origin}${revisionRuntimePath(logs)}`;
  return (candidate: URL) => candidate.href === url;
}

async function expectStatusAfterRefusedFollow(page: Page, logs: LogsFixture, expected: number) {
  await Promise.all([
    expectGetStatus(page, revisionRuntime(logs), expected),
    expectGetStatus(page, revisionLogRead(logs, "follow"), 403),
    page.clock.runFor(2_000),
  ]);
}

// Hold a real, authorized response in transit. The other read then gets a real 403 after
// read_logs is revoked; neither an old page nor an old download may undo that refusal.
for (const delayed of ["follow", "download"]) {
  test(`a log access refusal wins over a delayed successful ${delayed}`, async (t) => {
    const { logs, role, page, logReads, pane } = await openMemberLogs(
      t,
      `late-${delayed}`,
      ["read", "read_logs"],
      { lines: [line(1, "shown before revocation")] },
    );
    await pane.getByText("shown before revocation").waitFor();
    logs.computeDriver.state.lines.push(line(2, "authorized before revocation"));

    const downloadButton = page.getByRole("button", { name: "Download", exact: true });
    const follow = {
      matches: revisionLogRead(logs, "follow"),
      start: async () => {
        await page.getByRole("button", { name: "Follow", exact: true }).click();
        await page.clock.runFor(2_000);
      },
    };
    const download = {
      matches: revisionLogRead(logs, "download"),
      start: () => downloadButton.click(),
    };
    const [first, second] = delayed === "follow" ? [follow, download] : [download, follow];
    // Observe the download link click synchronously, without preventing it or relying on
    // when the browser reports a completed file. Do not count the user's Download button.
    await page.evaluate(() => {
      globalThis.document.addEventListener(
        "click",
        (event) => {
          if (
            event.target instanceof globalThis.HTMLAnchorElement &&
            event.target.hasAttribute("download")
          ) {
            globalThis.document.documentElement.dataset.logDownloaded = "true";
          }
        },
        true,
      );
    });
    const release = await holdGet(t, page, first.matches, first.start);

    changeGrant(role, "read_logs", false);
    await Promise.all([expectGetStatus(page, second.matches, 403), second.start()]);
    const denied = page.getByText(LOGS_CHANGED);
    await denied.waitFor();
    const { response: ok } = await release();
    assert.equal(ok.status(), 200);
    assert.match(await ok.text(), /authorized before revocation/);
    await waitForIdleFetches(page);

    assert.equal(
      await pane.locator(":scope > *").count(),
      0,
      "discard rows, including the delayed page",
    );
    assert.equal(
      await page.locator("[data-log-downloaded]").count(),
      0,
      "discard the delayed download",
    );
    assert.equal(await denied.isVisible(), true);
    assert.equal(await downloadButton.isDisabled(), true);
    const reads = logReads();
    await page.clock.runFor(4_000);
    assert.equal(logReads(), reads, "do not retry the refusal");
  });
}

test("a permission recheck discards a pending log download after Runtime replaces Logs", async (t) => {
  const { logs, role, page } = await openAuthorizedRuntimeLogs(t, "download-recheck", "log text");
  await waitForIdleFetches(page);
  await page.clock.runFor(100);
  await page.locator(settledView).waitFor();
  const panel = await page.locator(".agent-logs").elementHandle();
  const download = page.getByRole("button", { name: "Download", exact: true });
  let downloads = 0;
  page.on("download", () => {
    downloads += 1;
  });
  const release = await holdGet(t, page, revisionLogRead(logs, "download"), () => download.click());

  // The Controller admitted the download before the policy changed. Keep operate so the
  // same panel remains mounted as Runtime while its log permission is withdrawn.
  changeGrant(role, "read_logs", false);
  await refocus(page);
  await page.getByRole("tab", { name: "Runtime", selected: true }).waitFor();
  await page.locator(".runtime-pod").first().waitFor();
  assert.equal(await panel.evaluate((node) => node.isConnected), true, "keep the original panel");
  const { response } = await release();
  assert.equal(response.status(), 200);
  assert.match(await response.text(), /log text/);
  await waitForIdleFetches(page);
  await page.clock.runFor(200);
  assert.equal(downloads, 0);
  assert.equal(await download.count(), 0);
});

// Back checks runtime status itself, not only through the permission answer: a status read
// refused since, with that answer unchanged, keeps the cached Pod cards off screen. The answer
// still allows operate, so the refusal is not a lost grant: nothing asks again.
test("Back rebuilds a Logs view whose status read alone is refused since", async (t) => {
  const { logs, page, leave } = await openAuthorizedRuntimeLogs(
    t,
    "status-refused",
    "operator output",
  );
  await leave();
  let refusals = 0;
  await page.route(`${logs.fixture.origin}${revisionRuntimePath(logs)}`, (route) => {
    refusals += 1;
    return route.fulfill(refusedRoute(403));
  });
  const wasPainted = await watchPainted(page, { selector: ".runtime-pod" });
  await page.goBack();
  await page.getByText(STATUS_CHANGED).waitFor();
  await waitForIdleFetches(page);
  assert.equal(await viewKept(page), false);
  assert.equal(await wasPainted(), false);
  // Only Back's check asked: the rebuilt view takes its refusal.
  assert.equal(refusals, 1);
  await leave();
  await page.goBack();
  await page.getByText(STATUS_CHANGED).waitFor();
  await waitForIdleFetches(page);
  await page.clock.runFor(10_000);
  await waitForIdleFetches(page);
  assert.equal(refusals, 1);
});

async function followAsMember(t: TestContext, memberName: string) {
  const view = await openAuthorizedRuntimeLogs(t, memberName, "read before the revoke");
  await view.page.getByRole("button", { name: "Follow" }).click();
  return view;
}

// One revoke of a role holding both read_logs and operate cleared the refused output at once, but
// left the Pod cards under the log refusal until the next status poll refused, 1.4-3.8 s later
// (finding 1597). The log refusal now asks for status once at once, on no new timer; a first
// log read refused (log text never allowed) asks nothing more.
test("a follow poll refused with operate revoked too clears the Pod cards at once", async (t) => {
  const { logs, role, page, statusReads, pane, pods } = await followAsMember(t, "one-revoke");
  const before = statusReads();

  changeGrant(role, "read_logs", false);
  changeGrant(role, "operate", false);
  // Only the follow poll's timer runs, well short of the 10 s status poll.
  await expectStatusAfterRefusedFollow(page, logs, 403);
  await page.getByText(LOGS_CHANGED).waitFor();
  await page.getByText(STATUS_CHANGED).waitFor();
  await waitForIdleFetches(page);
  assert.equal(await pods.count(), 0, "the Pod cards clear with the log refusal");
  assert.equal(await pane.locator(":scope > *").count(), 0);
  assert.equal(statusReads(), before + 1);
  // The refusal is remembered: no status poll follows.
  await page.clock.runFor(20_000);
  await waitForIdleFetches(page);
  assert.equal(statusReads(), before + 1);
});

// After an administrator removed a member's Agent grant mid-session, Logs restated the rule
// ("Log text requires Agent read_logs ...") to a member who had it, and switching tabs showed the
// Configuration read before the revoke (finding 2550). A refusal after the same read succeeded
// now says the access changed, and the next tab reads the page again, as Refresh does.
test("a revoke seen by Logs says access changed, and a tab change reads the page again", async (t) => {
  const { role, page, pane } = await followAsMember(t, "revoked-agent");

  for (const permission of ["read", "operate", "read_logs"] satisfies PermissionAction[]) {
    changeGrant(role, permission, false);
  }
  await page.clock.runFor(2_000);
  await page.getByText(LOGS_ACCESS_CHANGED, { exact: true }).waitFor();
  await page.getByText(STATUS_ACCESS_CHANGED, { exact: true }).waitFor();
  assert.equal(await page.getByText(/Log text requires|Runtime status requires/).count(), 0);
  assert.equal(await pane.locator(":scope > *").count(), 0);

  // The page read the Configuration before the revoke. The tab change reads the Agent again
  // and is refused, instead of showing that Configuration.
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.waitForURL((url) => url.searchParams.get("tab") === "configuration");
  await page.clock.runFor(1_000);
  await page.getByRole("heading", { name: "Access denied", exact: true }).waitFor();
  assert.equal(await page.locator(".agent-tabs").count(), 0);
});

// A status read authorized before the revoke can answer after the log refusal. The refusal's
// own status read supersedes it, so its stale answer neither brings the Pod cards back after a
// refused status nor overrides a fresh one (finding 1597).
for (const { name, revoked, podsKept, staleFails = false } of [
  { name: "operate revoked too", revoked: ["read_logs", "operate"], podsKept: false },
  { name: "only read_logs revoked", revoked: ["read_logs"], podsKept: true },
  // A superseded failure is ignored too: no error over the fresh answer's Pod cards.
  {
    name: "only read_logs revoked, the stale read failing",
    revoked: ["read_logs"],
    podsKept: true,
    staleFails: true,
  },
] satisfies {
  name: string;
  revoked: PermissionAction[];
  podsKept: boolean;
  staleFails?: boolean;
}[]) {
  test(`a status read in flight at a log refusal yields to a fresh one: ${name}`, async (t) => {
    const { logs, role, page, statusReads, pane, pods } = await followAsMember(t, "stale-status");
    // The next status poll is answered with the grants it was authorized under (or, in the
    // failing case, refused without reaching the server), then held.
    const release = await holdGet(
      t,
      page,
      revisionRuntime(logs),
      () => page.clock.runFor(10_000),
      staleFails
        ? apiErrorResponse(504, "RUNTIME_LOGS_TIMEOUT", "The runtime status or log read timed out.")
        : undefined,
    );
    // The follow poll due at the same time settles first, so the next one is on the clock.
    await page.waitForFunction(() => (globalThis as LogTestWindow).inFlightFetchCount() === 1);
    const before = statusReads();

    for (const permission of revoked) {
      changeGrant(role, permission, false);
    }
    await expectStatusAfterRefusedFollow(page, logs, podsKept ? 200 : 403);
    await page.getByText(LOGS_CHANGED).waitFor();
    const { response } = await release();
    assert.equal(response.status(), staleFails ? 504 : 200);
    await waitForIdleFetches(page);
    assert.equal(await pane.locator(":scope > *").count(), 0);
    assert.equal(statusReads(), before + 1);
    if (podsKept) {
      assert.ok((await pods.count()) > 0, "a fresh status answer keeps the Pod cards");
      assert.equal(
        await page
          .getByText(/Runtime status requires Agent operate|runtime status is no longer shown/)
          .count(),
        0,
      );
      assert.equal(await page.getByText("The read timed out. Try again.").count(), 0);
    } else {
      assert.equal(await pods.count(), 0, "the stale answer does not bring the Pod cards back");
      await page.getByText(STATUS_CHANGED).waitFor();
    }
    // The fresh read alone schedules the next poll, one interval on; a refused status stops.
    await page.clock.runFor(9_000);
    await waitForIdleFetches(page);
    assert.equal(statusReads(), before + 1);
    await page.clock.runFor(1_000);
    await waitForIdleFetches(page);
    assert.equal(statusReads(), before + (podsKept ? 2 : 1));
  });
}

// Losing operate hides the last status, not log text the member still has permission to read.
test("a refused status poll clears the Pod details and keeps authorized log reads", async (t) => {
  const { logs, role, page, requests, pane, pods } = await openAuthorizedRuntimeLogs(
    t,
    "lose-operate",
    "before losing operate",
  );
  const reads = () => logRequests(requests, logs.revisionId);
  const initialReads = reads().length;

  changeGrant(role, "operate", false);
  await Promise.all([expectGetStatus(page, revisionRuntime(logs), 403), page.clock.runFor(10_000)]);
  await page.getByText(STATUS_CHANGED).waitFor();
  await waitForIdleFetches(page);
  assert.equal(await pods.count(), 0, "do not keep showing the last authorized Pod status");
  assert.equal(await page.locator("#runtime-log-pod option").count(), 0);
  assert.equal(reads().length, initialReads, "a status denial must not spend a log read");

  logs.computeDriver.state.lines.push(line(2, "after losing operate"));
  await page.getByRole("button", { name: "Follow", exact: true }).click();
  await page.clock.runFor(2_000);
  await pane.getByText("after losing operate").waitFor();
  assert.equal(await pane.getByText("before losing operate").count(), 1, "keep the log cursor");
  const next = new URL(reads().at(-1)!.path, logs.fixture.origin).searchParams;
  assert.equal(next.has("pod"), false, "read logs without the old status-only Pod choice");
  assert.ok(next.get("cursor"));
});

// Back compares a read the view shows as refused or missing like data (finding 1553): an
// unchanged 404 keeps the view, a 403 granted since and a shown read refused since rebuild it
// (finding 1562). The Deployment tab exposes Refresh deployment without runtime log reads.
test("Back keeps a view whose refusal is unchanged and rebuilds one granted or refused since", async (t) => {
  const logs = await logsFixture(t);
  const { page, deployment, leave } = await openRetainedLogs(t, logs, logs.fixture.credentials, {
    tab: "deployment",
    firstDeployment: refusedRoute(404),
  });
  const refresh = page.getByRole("button", { name: "Refresh deployment" });
  const back = async () => {
    await page.goBack();
    // A rebuilt page reveals once its first reads settle or the reveal wait passes.
    await waitForIdleFetches(page);
    await page.clock.runFor(2_000);
    await refresh.waitFor();
    await waitForIdleFetches(page);
    return viewKept(page);
  };
  await refresh.waitFor();

  // A missing deployment record is the read's answer, not a failure: Back reuses the view.
  await leave();
  assert.equal(await back(), true);

  // A refusal this tab does not remember is asked again: once granted, Back rebuilds.
  deployment.response = refusedRoute(403);
  await leave();
  assert.equal(await back(), false);
  await leave();
  deployment.response = succeededDeployment(logs.namespace, logs.agent, logs.revisionId);
  assert.equal(await back(), false);

  // A read refused after it showed data: Back rebuilds, even though the refusal still stands.
  deployment.response = refusedRoute(403);
  await refresh.click();
  await waitForIdleFetches(page);
  await leave();
  assert.equal(await back(), false);
});

// Agent operate can grant Pod status independently of log text. After its revocation
// Back must remove the runtime panel. A new sign-in with read_logs opens log output again.
test("runtime status follows operate and a new sign-in reads permitted log text", async (t) => {
  const { logs, account, role, page, logReads, leave } = await openMemberLogs(
    t,
    "restored",
    ["read", "operate"],
    { lines: [line(1, "granted output")] },
  );
  await page.getByRole("tab", { name: "Runtime", selected: true }).waitFor();
  await page.locator(".runtime-pod").first().waitFor();
  assert.equal(await page.getByRole("log", { name: "Runtime log output" }).count(), 0);
  assert.equal(logReads(), 0);

  await leave();
  changeGrant(role, "operate", false);
  await page.goBack();
  await page.getByRole("heading", { name: "Configuration snapshot" }).waitFor();
  assert.equal(await page.getByRole("tab", { name: "Logs", exact: true }).count(), 0);
  assert.equal(await page.locator(".runtime-pod").count(), 0);

  changeGrant(role, "read_logs", true);
  await signInAgain(page, account.credentials);
  const url = detailUrl(logs.fixture, logs.namespace.id, logs.agent.id, logs.revisionId, "logs");
  await returnToLogs(page, url);
  await runtimeLogOutput(page).getByText("granted output").waitFor();
  assert.equal(await page.getByText(/Log text requires Agent read_logs/).count(), 0);
});

async function reopenLogs(page: Page) {
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByRole("tab", { name: "Logs", exact: true }).click();
}

// Switching tabs rebuilds Logs. A remembered status denial is compared with a fresh permission
// answer there, so an operate grant shows without a page rebuild; with nothing denied, the
// switch reads no permission answer (finding 1579).
test("a Logs tab rebuilt after an operate grant reads status again without a page rebuild", async (t) => {
  const { role, page, statusReads, permissionReads } = await openMemberLogs(t, "regranted", [
    "read",
    "read_logs",
  ]);
  await page.getByText(/Runtime status requires Agent operate/).waitFor();
  await waitForIdleFetches(page);
  // The page's answer says no operate, so the first view does not ask (finding 2454). That
  // answer was read as the view opened, so it is not read again.
  assert.equal(statusReads(), 0);
  assert.equal(permissionReads(), 1);

  changeGrant(role, "operate", true);
  await reopenLogs(page);
  await page.locator(".runtime-pod").first().waitFor();
  await waitForIdleFetches(page);
  assert.equal(statusReads(), 1);
  assert.equal(await page.getByText(/Runtime status requires Agent operate/).count(), 0);

  const permissionsBefore = permissionReads();
  await reopenLogs(page);
  await page.locator(".runtime-pod").first().waitFor();
  await waitForIdleFetches(page);
  assert.equal(statusReads(), 2);
  assert.equal(permissionReads(), permissionsBefore);
});

// The page read its answer before an operate grant, then the reader opened Logs for the first
// time. A remembered denial is compared with a fresh answer, which is not audited, so status
// shows on that first visit instead of the next one.
test("an operate grant after the page loaded shows status on the first Logs visit", async (t) => {
  const { role, page, permissionReads } = await openMemberLogs(
    t,
    "granted-later",
    ["read", "read_logs"],
    { tab: "configuration" },
  );
  await page.getByRole("tab", { name: "Logs", exact: true }).waitFor();
  await waitForIdleFetches(page);
  const permissionsBefore = permissionReads();

  changeGrant(role, "operate", true);
  await page.getByRole("tab", { name: "Logs", exact: true }).click();
  await page.locator(".runtime-pod").first().waitFor();
  await waitForIdleFetches(page);
  assert.equal(await page.getByText(/Runtime status requires Agent operate/).count(), 0);
  assert.equal(permissionReads() - permissionsBefore, 1);
});

// An unknown permission answer keeps today's behaviour: the status and log text reads are still
// sent, and an operator sees runtime status and log text (findings 2454, D758).
test("an unknown permission answer still reads runtime status and log text", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  computeDriver.state.lines = [line(1, "read without a permission answer")];
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await withholdPermissionSummary(page, fixture, namespace.id, agent.id);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revisionId, "logs"));
  await page.locator(".runtime-pod").first().waitFor();
  assert.ok(requests.some(({ path }) => path.endsWith(`/deployments/${revisionId}/runtime`)));
  assert.equal(await page.getByText(/Runtime status requires Agent operate/).count(), 0);
  await page
    .getByRole("log", { name: "Runtime log output" })
    .getByText("read without a permission answer")
    .waitFor();
});

// The page read its answer before operate was revoked. The refusal is compared with a fresh
// answer, so it counts as a lost grant and a later grant shows status again.
test("a status refusal after a revocation the page did not read is asked again once granted", async (t) => {
  const { role, page } = await openMemberLogs(t, "revoked-unread", [
    "read",
    "operate",
    "read_logs",
  ]);
  await page.locator(".runtime-pod").first().waitFor();
  await waitForIdleFetches(page);

  changeGrant(role, "operate", false);
  await reopenLogs(page);
  await page.getByText(/Runtime status requires Agent operate/).waitFor();
  await waitForIdleFetches(page);
  changeGrant(role, "operate", true);
  await reopenLogs(page);
  await page.locator(".runtime-pod").first().waitFor();
  assert.equal(await page.getByText(/Runtime status requires Agent operate/).count(), 0);
});

// A status refusal while the answer allows operate is not asked again on the page (a fresh
// answer that still allows operate changes nothing), but a new sign-in asks again.
test("a status refusal taken while operate is allowed is asked again after a new sign-in", async (t) => {
  const { logs, account, page, requests, permissionReads } = await openMemberLogs(
    t,
    "refused-with-operate",
    ["read", "operate", "read_logs"],
  );
  await page.locator(".runtime-pod").first().waitFor();
  await waitForIdleFetches(page);
  const statusPath = revisionRuntimePath(logs);
  const statusReads = () => requests.filter(({ path }) => path === statusPath).length;
  const reopenDeniedLogs = async () => {
    await reopenLogs(page);
    await page.getByText(/Runtime status requires Agent operate/).waitFor();
    await waitForIdleFetches(page);
  };
  await page.route(`${logs.fixture.origin}${statusPath}`, (route) =>
    route.fulfill(refusedRoute(403)),
  );
  await reopenDeniedLogs();
  const refusedReads = statusReads();
  const permissionsBefore = permissionReads();
  await reopenDeniedLogs();
  assert.equal(statusReads(), refusedReads);
  assert.equal(permissionReads(), permissionsBefore + 1);

  await page.unroute(`${logs.fixture.origin}${statusPath}`);
  await signInAgain(page, account.credentials);
  const url = detailUrl(logs.fixture, logs.namespace.id, logs.agent.id, logs.revisionId, "logs");
  await returnToLogs(page, url);
  await page.locator(".runtime-pod").first().waitFor();
  assert.equal(statusReads(), refusedReads + 1);
});

// An unfollowed view's Back check reads on from its cursor; the view shows that page instead
// of discarding an audited read (finding 1564).
test("Back shows the lines its check read in an unfollowed Logs view", async (t) => {
  const logs = await logsFixture(t);
  logs.computeDriver.state.lines = [line(1, "before leaving")];
  const { page, logReads, leave } = await openRetainedLogs(t, logs, logs.fixture.credentials);
  const pane = runtimeLogOutput(page);
  await pane.getByText("before leaving").waitFor();
  await leave();
  const before = logReads();
  logs.computeDriver.state.lines = [...logs.computeDriver.state.lines, line(2, "while away")];
  await page.goBack();
  await pane.getByText("while away").waitFor();
  await waitForIdleFetches(page);
  assert.equal(await viewKept(page), true);
  assert.equal(logReads() - before, 1);
  assert.equal(await pane.getByText("before leaving").count(), 1);
});

// Once a Pod runs again, no log control keeps the stale no-Pod reason (class of finding 2899).
test("a Pod that comes back drops the no-Pod reason", async (t) => {
  const { fixture, computeDriver, namespace, agent, revisionId } = await logsFixture(t);
  computeDriver.state.gatewayPod = false;
  computeDriver.state.lines = [line(1, "the Pod is back")];
  const { page } = await newPage(t, fixture);
  await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revisionId, "logs"));
  const reason = "This version has no running Pod for this source.";
  await page.getByRole("status").filter({ hasText: reason }).waitFor();
  // With no Pod, its restarts are unknown: only the no-Pod reason shows, not the restart note.
  assert.equal(
    await page
      .getByText("This container has not restarted, so there is no previous instance.", {
        exact: true,
      })
      .count(),
    0,
  );
  computeDriver.state.gatewayPod = true;
  await page.clock.runFor(10_000);
  await page.getByText("the Pod is back").waitFor();
  await page.clock.runFor(1_000);
  const state = (locator: Locator) =>
    locator.evaluate((node: HTMLButtonElement | HTMLSelectElement) => ({
      disabled: node.disabled,
      ariaDisabled: node.getAttribute("aria-disabled"),
      reason: node.dataset.disabledReason ?? null,
    }));
  // No restarts, so Previous instance stays unavailable, but not for the old no-Pod reason: the
  // note that the container has not restarted describes it now (finding 2944).
  const previous = page.getByLabel("Previous instance");
  const previousState = await state(previous);
  assert.deepEqual(
    { ...previousState, reason: null },
    {
      disabled: false,
      ariaDisabled: "true",
      reason: null,
    },
  );
  assert.equal(
    await page.evaluate(
      (id) => globalThis.document.getElementById(id)?.textContent,
      previousState.reason ?? "",
    ),
    "This container has not restarted, so there is no previous instance.",
  );
  for (const name of ["Follow", "Refresh logs", "Download"]) {
    assert.deepEqual(await state(page.getByRole("button", { name })), {
      disabled: false,
      ariaDisabled: null,
      reason: null,
    });
  }
});
