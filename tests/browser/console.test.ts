import { useDefaultPreset } from "./console-agents-ui-test-support.ts";
import assert from "node:assert/strict";
import { cp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ServerResponse } from "node:http";
import type { APIResponse, Locator, Page, Request, Response, Route } from "playwright";
import type { createFastifyApp } from "../../apps/controller/src/index.ts";
import type { Namespace, Restriction } from "../../packages/contracts/src/index.ts";

import { UNTRUSTED_ORIGIN_MESSAGE } from "../../apps/controller/src/admission/admission-verifier.ts";
import { loadConsoleTheme } from "../../apps/controller/src/composition/console-theme.ts";

import { createReadyConsoleNamespace } from "../helpers/console-ready-namespace.ts";
import { apiErrorResponse } from "../helpers/api-error-response.ts";
import {
  describePendingBrowserRequests,
  noteBrowserEvent,
} from "../helpers/browser-failure-diagnostics.ts";
import {
  createConsoleAppFixture as createBaseConsoleAppFixture,
  fileConsoleApp,
} from "../helpers/console-app.mjs";
import {
  AGENT_READ,
  accessibleDescription,
  apiRequests,
  expectNoText,
  expireSessions,
  expireSessionsWhenSettled,
  holdRequests,
  login,
  loginThroughForm,
  nativeValues,
  newPage,
  nextFrames,
  nonAuthWriteRequests,
  settledView,
  shippedPreset,
  settlePageRequests,
  waitForEnabled,
  writeRequests,
} from "./console-agents-browser-helpers.ts";
import {
  settledFetches,
  trackSettledFetches,
  waitForIdleFetches,
  waitForSettledFetches,
} from "./console-fetch-accounting.ts";
import { nativeAdminComputeDriver, nativeAdminValues } from "./console-agents-test-support.ts";
import { responseTo } from "./console-action-helpers.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";
import { within } from "../helpers/wait-for.ts";
import { WORKSPACE_FILES_UNAVAILABLE, SIGN_IN_UNAVAILABLE } from "../helpers/refusal-text.mjs";
import { NO_READABLE_NAMESPACES, NAMESPACE_UNAVAILABLE } from "../helpers/refusal-access.ts";

type App = ReturnType<typeof createFastifyApp>;
type RouteHandler = Parameters<App["get"]>[1]["handler"];
type FastifyRequest = Parameters<RouteHandler>[0];
type FastifyReply = Parameters<RouteHandler>[1];

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonObject(value: unknown): Record<string, unknown> {
  assert.ok(isJsonObject(value));
  return value;
}

// The legacy fixture returns decoded JSON. Only identity and display name are read here.
function namedResource(value: unknown): Pick<Namespace, "id" | "name"> {
  const resource = jsonObject(value);
  assert.ok(typeof resource.id === "string");
  assert.ok(typeof resource.name === "string");
  return { id: resource.id, name: resource.name };
}

const defaultCodexPreset = await shippedPreset("default-codex");
async function signInNamespace(t: TestContext, name: string) {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, name, {
    defaultPresets: [defaultCodexPreset],
  });
  return { fixture, namespace: namedResource(namespace) };
}

const createConsoleAppFixture = (
  t: TestContext,
  options: {
    observabilityUrl?: string;
    consoleTheme?: Awaited<ReturnType<typeof loadConsoleTheme>>;
    onSend?: (request: FastifyRequest, reply: FastifyReply, payload: unknown) => Promise<unknown>;
  } = {},
) => createBaseConsoleAppFixture(t, { defaultPresets: [defaultCodexPreset], ...options });
// The sign-in page tests share one app (fileConsoleApp): they make no Namespace, change no
// policy and end no session. Every other test keeps an app of its own.
const signInApp = fileConsoleApp({ defaultPresets: [defaultCodexPreset] });

async function createThemeFixture(t: TestContext, directory: string) {
  const fixture = await createConsoleAppFixture(t, {
    consoleTheme: await loadConsoleTheme(directory),
  });
  await fixture.bootstrap();
  const namespace = namedResource(await fixture.createNamespace("Theme workflow", { ready: true }));
  const agent = namedResource(await fixture.createAgent(namespace.id, "Theme assistant"));
  return { fixture, namespace, agent };
}

test("mounted theme brands sign-in, Agent navigation and mobile without losing session behavior", async (t) => {
  const directory = await temporaryDirectory(t, "occ-browser-theme-");
  await cp(new URL("../../deploy/examples/console-theme/", import.meta.url), directory, {
    recursive: true,
  });
  const { fixture, namespace } = await createThemeFixture(t, directory);
  const { page } = await newPage(t, fixture);
  await page.goto(`${fixture.origin}/console/login`);
  await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
  assert.equal(await page.title(), "Example Agents");
  assert.equal(await page.locator(".brand-name").textContent(), "Example Agents");
  assert.equal(await page.locator(".brand img").getAttribute("src"), "/console/theme/logo.png");
  assert.equal(
    await page.evaluate(() =>
      globalThis
        .getComputedStyle(globalThis.document.documentElement)
        .getPropertyValue("--color-accent")
        .trim(),
    ),
    "#2457C5",
  );
  assert.deepEqual(
    await page
      .locator(".brand img")
      .boundingBox()
      .then((box) => {
        assert.ok(box);
        const { width, height } = box;
        return { width, height };
      }),
    { width: 40, height: 40 },
  );
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  assert.deepEqual(
    await page
      .locator(".sidebar .brand img")
      .boundingBox()
      .then((box) => {
        assert.ok(box);
        const { width, height } = box;
        return { width, height };
      }),
    { width: 48, height: 48 },
  );
  await page.getByText("Theme assistant", { exact: true }).click();
  await page.getByRole("heading", { name: "Theme assistant", exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.locator(".topbar .brand-name").textContent(), "Example Agents");
  const logo = await page.locator(".topbar .brand img").evaluate((node) => {
    const { width, height, filter } = globalThis.getComputedStyle(node);
    return { width, height, filter };
  });
  assert.deepEqual(
    logo,
    { width: "48px", height: "48px", filter: "none" },
    "the theme logo keeps its own artwork",
  );
  await page.getByRole("button", { name: "Open navigation", exact: true }).click();
  await page.locator(".sidebar nav").waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1280, height: 900 });

  await checkSelectedNavigation(page, "desktop");

  await page.locator(".sidebar .account-toggle").click();
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).first().click();
  await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
  assert.equal(await page.locator(".brand-name").textContent(), "Example Agents");
});

const routeHoldTimeoutMs = 30_000;
const mobile = {
  context: { hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } },
};

// Match the accent to the surface so an accent-colored label or underline disappears.
for (const { name, accent, text, canvas } of [
  { name: "pale", accent: "#F7F5F0", text: "#17212B", canvas: "rgb(247, 245, 240)" },
  { name: "dark", accent: "#101820", text: "#F1F5F9", canvas: "rgb(16, 24, 32)" },
]) {
  test(`mounted ${name} accent keeps keyboard selection readable at phone width`, async (t) => {
    const directory = await temporaryDirectory(t, "occ-browser-theme-");
    const colors = {
      bg: accent,
      surface: accent,
      surface2: accent,
      surfaceHover: accent,
      accent,
      onAccent: text,
      text,
      focus: text,
    };
    await writeFile(join(directory, "theme.json"), JSON.stringify({ schemaVersion: 1, colors }));
    const { fixture, namespace, agent } = await createThemeFixture(t, directory);
    const { page } = await newPage(t, fixture, mobile);
    await login(
      page,
      fixture,
      `/console/agents/${agent.id}?namespace=${namespace.id}&tab=configuration`,
    );
    assert.deepEqual(
      await page.locator("html").evaluate((node) => {
        const style = globalThis.getComputedStyle(node);
        return {
          accent: style.getPropertyValue("--color-accent").trim(),
          canvas: style.backgroundColor,
        };
      }),
      { accent, canvas },
    );
    await checkSelectedNavigation(page, "phone");
  });
}

async function checkSelectedNavigation(page: Page, layout: "desktop" | "phone") {
  const textColor = await page
    .locator("html")
    .evaluate((node) => globalThis.getComputedStyle(node).color);
  const readTab = (tab: Locator) =>
    tab.evaluate((node) => {
      const { color, borderBottomColor, borderBottomWidth, borderBottomStyle } =
        globalThis.getComputedStyle(node);
      const indicator =
        borderBottomWidth === "0px"
          ? null
          : { color: borderBottomColor, width: borderBottomWidth, style: borderBottomStyle };
      return { color, indicator };
    });
  const expected = [
    { color: textColor, indicator: { color: textColor, width: "2px", style: "solid" } },
    { color: textColor, indicator: null },
  ];
  const select = async (from: Locator, to: Locator, key: "ArrowRight" | "Tab") => {
    await page.locator(settledView).waitFor();
    assert.deepEqual(await readTab(from), expected[0]);
    if (layout === "desktop") {
      await to.click();
      return;
    }
    await from.press(key);
    assert.deepEqual(
      await to.evaluate((node) => {
        const { outlineWidth, outlineColor } = globalThis.getComputedStyle(node);
        return {
          focused: node.matches(":focus-visible"),
          outlined: Number.parseFloat(outlineWidth) > 0,
          outlineColor,
        };
      }),
      { focused: true, outlined: true, outlineColor: textColor },
    );
    await page.keyboard.press("Enter");
  };
  const tabs = page.getByRole("tablist", { name: "Agent configuration views" });
  const configuration = (selected: boolean) =>
    tabs.getByRole("tab", { name: "Configuration", exact: true, selected });
  const plugins = (selected: boolean) =>
    tabs.getByRole("tab", { name: "Plugins", exact: true, selected });
  await select(configuration(true), plugins(false), "ArrowRight");
  const agentTabs = await Promise.all([readTab(plugins(true)), readTab(configuration(false))]);
  assert.deepEqual(agentTabs, expected);

  if (layout === "phone") {
    await page.getByRole("button", { name: "Open navigation", exact: true }).click();
  }
  await page
    .locator(".sidebar nav")
    .getByRole("link", { name: "Credentials", exact: true })
    .click();
  const sections = page.getByRole("navigation", { name: "Credential sections" });
  const current = page.locator('[aria-current="page"]');
  const inactive = page.locator(':not([aria-current="page"])');
  const credentials = sections.getByRole("link", { name: "Credentials", exact: true });
  const templates = sections.getByRole("link", { name: "Connection templates", exact: true });
  await select(credentials.and(current), templates.and(inactive), "Tab");
  const links = await Promise.all([
    readTab(templates.and(current)),
    readTab(credentials.and(inactive)),
  ]);
  assert.deepEqual(links, expected);
}

test("a collection body disconnected after headers shows interruption and Retry reloads real data", async (t) => {
  let interruptNextRead = false;
  let interruptedBody: ServerResponse | undefined;
  const fixture = await createConsoleAppFixture(t, {
    async onSend(request, reply, payload) {
      if (
        !interruptNextRead ||
        request.method !== "GET" ||
        !request.url.endsWith("/agents") ||
        reply.statusCode !== 200
      ) {
        return payload;
      }
      interruptNextRead = false;
      // The real authorized API already produced this list. Deliver its headers
      // and only a prefix, then break the socket after the browser sees headers.
      assert.ok(typeof payload === "string", "Expected a serialized Controller response body");
      reply.hijack();
      const headers: Record<string, string | number | string[] | undefined> = reply.getHeaders();
      reply.raw.writeHead(reply.statusCode, {
        ...headers,
        "content-length": Buffer.byteLength(payload),
      });
      reply.raw.write(payload.slice(0, 10));
      interruptedBody = reply.raw;
      return payload;
    },
  });
  t.after(() => interruptedBody?.destroy());
  await fixture.bootstrap();
  const namespace = namedResource(
    await fixture.createNamespace("Body interruption", { ready: true }),
  );
  await fixture.createAgent(namespace.id, "Research assistant");
  const { page, artifacts } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  await page.getByText("Research assistant", { exact: true }).waitFor();

  interruptNextRead = true;
  const headers = page.waitForResponse((response) =>
    response.url().endsWith(`/namespaces/${namespace.id}/agents`),
  );
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  const received = await headers;
  assert.equal(received.status(), 200);
  assert.ok(Number((await received.allHeaders())["content-length"]) > 10);
  assert.ok(interruptedBody);
  interruptedBody.destroy(new Error("Test connection closed after response headers"));
  await page.getByRole("button", { name: "Retry", exact: true }).waitFor();
  await page.screenshot({ path: join(artifacts, "response-body-interrupted.png") });
  await page.getByRole("heading", { name: "Request interrupted", exact: true }).waitFor();
  assert.equal(await page.getByText("Research assistant", { exact: true }).count(), 0);
  const writesBeforeRetry = writeRequests(requests).length;
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await page.getByText("Research assistant", { exact: true }).waitFor();
  assert.equal(writeRequests(requests).length, writesBeforeRetry);
  assert.equal(
    await page.getByRole("combobox", { name: "Namespace", exact: true }).inputValue(),
    namespace.id,
  );
});

// Whether the locator's element holds focus, and what does (role, accessible text, class), so a
// failed check names the element that took focus instead of saying `false !== true`.
// Playwright resolves a locator and runs evaluate in separate steps. A shell render between
// them (the loading page 250 ms into a load, say) hands evaluate the node it replaced, detached,
// while focus is already on the replacement (finding 2016). A detached node is no verdict, so
// resolve the locator again.
async function focusState(locator: Locator) {
  for (let attempt = 1; ; attempt += 1) {
    const sample = await locator.evaluate((node) => {
      const active = globalThis.document.activeElement;
      const describe = (element: Element | null) => {
        if (!element || element === globalThis.document.body) {
          return element ? "<body>" : "nothing";
        }
        const role = element.getAttribute("role");
        // getAttribute, not className: an SVG element's className is an object.
        const className = element.getAttribute("class");
        const name = (element.getAttribute("aria-label") ?? element.textContent ?? "").trim();
        return (
          `<${element.localName}${role ? ` role=${role}` : ""}` +
          `${className ? ` class="${className}"` : ""}> "${name.slice(0, 60)}"` +
          `${element.isConnected ? "" : " (detached)"}`
        );
      };
      return {
        held: node === active,
        detached: !node.isConnected,
        active: describe(active),
        target: describe(node),
      };
    });
    if (!sample.detached || attempt === 5) {
      return sample;
    }
  }
}

async function openShellMenu(page: Page) {
  await page.locator(".account-toggle").click();
}

function mainIsInert(page: Page) {
  return page.locator("main").evaluate((node) => {
    if (!(node instanceof HTMLElement)) {
      throw new Error("Expected HTML content");
    }
    return node.inert;
  });
}

async function chooseNamespace(
  page: Page,
  name: string,
  options?: Parameters<Locator["selectOption"]>[1],
) {
  await page
    .getByRole("combobox", { name: "Namespace", exact: true })
    .selectOption({ label: name }, options);
}

function deferred() {
  return Promise.withResolvers<void>();
}

async function waitForRoutePhase(
  promise: Promise<void>,
  description: string,
  release: () => void,
  signal?: AbortSignal,
  describeState?: () => string,
) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const deadline = new Promise<never>((_, reject) => {
    function fail(reason?: unknown) {
      // Read the hold's state before release() changes it.
      const state = describeState?.();
      release();
      const error = new Error(
        `${description} did not finish within ${routeHoldTimeoutMs}ms${state ? ` (${state})` : ""}`,
      );
      if (reason !== undefined) {
        error.cause = reason;
      }
      reject(error);
    }

    if (signal?.aborted) {
      fail(signal.reason);
      return;
    }

    timeout = setTimeout(() => fail(), routeHoldTimeoutMs);
    onAbort = () => fail(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timeout);
    if (onAbort !== undefined) {
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

function errorMessage(error: unknown): unknown {
  assert.ok(typeof error === "object" && error !== null && "message" in error);
  return error.message;
}

async function holdRoute(
  t: TestContext,
  page: Page,
  pattern: string,
  continueRoute: (route: Route, response: APIResponse<unknown> | undefined) => Promise<void>,
  { fetchBeforeHold = true } = {},
) {
  const releaseGate = deferred();
  const captured = deferred();
  const completed = deferred();
  let released = false;
  let releaseWatchdog: ReturnType<typeof setTimeout> | undefined;
  let intercepted = 0;

  function release() {
    if (released) {
      return;
    }
    released = true;
    noteBrowserEvent(page, `held route ${pattern} released`);
    clearTimeout(releaseWatchdog);
    releaseGate.resolve();
  }

  function describeState() {
    try {
      return `intercepted ${intercepted}, released ${released}, page ${page.url()}, pending requests: ${describePendingBrowserRequests(page)}`;
    } catch (error) {
      return `state unavailable: ${errorMessage(error)}`;
    }
  }

  t.signal?.addEventListener("abort", release, { once: true });
  await page.route(pattern, async (route) => {
    intercepted += 1;
    let response: APIResponse<unknown> | undefined;
    if (fetchBeforeHold) {
      try {
        response = await route.fetch();
        noteBrowserEvent(page, `held route ${pattern} upstream status ${response.status()}`);
      } catch (error) {
        response = undefined;
        noteBrowserEvent(
          page,
          `held route ${pattern} upstream fetch failed: ${errorMessage(error)}`,
        );
      }
    }
    captured.resolve();
    if (!released && releaseWatchdog === undefined) {
      releaseWatchdog = setTimeout(release, routeHoldTimeoutMs);
      releaseWatchdog.unref?.();
    }
    await releaseGate.promise;
    try {
      await continueRoute(route, response);
      noteBrowserEvent(page, `held route ${pattern} continued`);
    } catch (error) {
      /* The page may already have aborted the obsolete read. */
      noteBrowserEvent(page, `held route ${pattern} continue failed: ${errorMessage(error)}`);
    } finally {
      completed.resolve();
    }
  });

  return {
    release,
    waitForRelease: () =>
      waitForRoutePhase(
        captured.promise,
        `route ${pattern} capture`,
        release,
        t.signal,
        describeState,
      ),
    waitForCompletion: () =>
      waitForRoutePhase(
        completed.promise,
        `route ${pattern} completion`,
        release,
        t.signal,
        describeState,
      ),
  };
}

test("console debug preference persists and follows Namespace navigation without leaking prior Agent reads", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const alpha = namedResource(await fixture.createNamespace("Debug Alpha", { ready: true }));
  const beta = namedResource(await fixture.createNamespace("Debug Beta", { ready: true }));
  await fixture.createAgent(alpha.id, "Alpha runtime");
  await fixture.createAgent(beta.id, "Beta runtime");
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, `/console/agents?namespace=${alpha.id}`);
  await page.getByRole("heading", { name: "Agents" }).waitFor();
  assert.equal(await page.locator(".runtime-debug").count(), 0);
  assert.ok(!requests.some(({ path }) => path.endsWith("/runtime-images")));

  await page.goto(`${fixture.origin}/console/settings?namespace=${alpha.id}&debug=true`);
  await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  const debug = page.getByRole("switch", { name: "Debug mode" });
  assert.equal(await debug.count(), 1, "Settings exposes the Debug mode preference");
  assert.equal(await debug.isChecked(), false, "the URL cannot enable diagnostics");
  assert.equal(await page.locator(".runtime-debug").count(), 0);
  await debug.check();
  await page.reload();
  await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  assert.equal(await debug.isChecked(), true, "the browser retains the preference after reload");
  assert.equal(await page.evaluate(() => localStorage.getItem("oce.console.debug")), "true");
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  const panel = page.getByRole("region", { name: "Build and runtime images" });
  await panel.getByText("No deployed runtime images observed.").waitFor({ state: "attached" });
  const initialPanelText = await panel.textContent();
  assert.ok(initialPanelText !== null);
  assert.match(initialPanelText, /OCE commit.*Unavailable/s);
  await chooseNamespace(page, "Debug Beta");
  await panel.getByText("Beta runtime", { exact: true }).waitFor();
  const changedPanelText = await panel.textContent();
  assert.ok(changedPanelText !== null);
  assert.doesNotMatch(changedPanelText, /Alpha runtime/);
  assert.equal(new URL(page.url()).searchParams.has("debug"), false);
  await panel.getByText("No deployed runtime images observed.").waitFor({ state: "attached" });
  const runtimeRow = await panel.locator(".runtime-debug-images details").elementHandle();
  assert.ok(runtimeRow);
  await runtimeRow.evaluate((node) => {
    if (!(node instanceof HTMLDetailsElement)) {
      throw new Error("Expected runtime details");
    }
    node.open = true;
  });
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByRole("heading", { name: "Namespaces" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.has("debug"), false);
  await page.goBack();
  await page.locator('.content [aria-live="polite"]:not([inert])').waitFor();
  assert.equal(
    await runtimeRow.evaluate((node) => {
      if (!(node instanceof HTMLDetailsElement)) {
        throw new Error("Expected runtime details");
      }
      return node.isConnected && node.open;
    }),
    true,
    "Returning preserves expanded runtime image diagnostics",
  );
  await page.goto(`${fixture.origin}/console/settings?namespace=${beta.id}`);
  await debug.uncheck();
  await page.reload();
  await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  assert.equal(await debug.isChecked(), false);
  const before = requests.filter(({ path }) => path.endsWith("/runtime-images")).length;
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await page.getByRole("heading", { name: "Agents" }).waitFor();
  assert.equal(await page.locator(".runtime-debug").count(), 0);
  await waitForIdleFetches(page);
  assert.equal(requests.filter(({ path }) => path.endsWith("/runtime-images")).length, before);
  assert.deepEqual(
    nonAuthWriteRequests(requests),
    [],
    "a browser preference needs no API mutation",
  );
});

test("console reports a refused debug preference save without enabling diagnostics", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const { page } = await newPage(t, fixture);
  // A browser can deny site storage; the actual Settings control must not claim it saved.
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new DOMException("Site storage is blocked", "SecurityError");
      },
    });
  });
  await login(page, fixture, "/console/settings");
  const debug = page.getByRole("switch", { name: "Debug mode" });
  await debug.click();
  await page
    .getByText(
      "Could not save this preference. Check your browser’s site storage settings and try again.",
    )
    .waitFor();
  assert.equal(await debug.isChecked(), false);
  assert.equal(await page.locator(".runtime-debug").count(), 0);
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
});

test("console browser flow keeps Namespace URL state across global pages and logout", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const alpha = namedResource(await fixture.createNamespace("Alpha", { ready: true }));
  const beta = namedResource(await fixture.createNamespace("Beta", { ready: true }));
  const alphaAgent = namedResource(
    await fixture.createAgent(alpha.id, "Alpha <script>alert(1)</script>"),
  );
  const betaAgent = namedResource(await fixture.createAgent(beta.id, "Beta agent"));
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const requests = apiRequests(page, fixture.origin);
  page.on("dialog", (dialog) => assert.fail(`Unexpected browser dialog: ${dialog.message()}`));

  // Through the sign-in form: a cold deep link keeps its Namespace across password sign-in.
  await loginThroughForm(page, fixture, `/console/?namespace=${beta.id}`);
  await page.getByRole("heading", { name: "Agents" }).waitFor();
  await page.getByText("Beta agent").waitFor();
  assert.equal(
    await page.getByRole("combobox", { name: "Namespace", exact: true }).isVisible(),
    true,
  );
  assert.match(page.url(), new RegExp(`/console/agents\\?namespace=${beta.id}$`));
  // Resource content must remain text; the shared shell includes the OCE mascot.
  assert.equal(await page.locator(".content img").count(), 0);
  assert.equal(await page.locator(".sidebar .brand").textContent(), "OpenClaw Enterprise");
  assert.equal(await page.locator(".occ-version").count(), 0);
  assert.equal(await page.locator(".runtime-debug").count(), 0);

  // The Namespace collection is Installation-wide and has no selectable scope.
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
  assert.equal(await page.getByRole("combobox", { name: "Namespace", exact: true }).count(), 0);
  assert.equal(new URL(page.url()).searchParams.get("namespace"), beta.id);

  assert.equal(await page.getByRole("link", { name: "Backends", exact: true }).count(), 0);
  await page.goto(`${fixture.origin}/console/backends?namespace=${beta.id}`);
  await page.getByRole("heading", { name: "Backends" }).waitFor();
  assert.match(page.url(), new RegExp(`/console/backends\\?namespace=${beta.id}$`));
  await page.getByText("openai-primary").waitFor();
  await expectNoText(page, /apiKeyPath|workspaceId|credentialTtlSeconds/, () =>
    waitForIdleFetches(page),
  );

  // Changing scope on an Installation-wide page preserves the page and browser history.
  await chooseNamespace(page, "Alpha");
  await page.getByText("openai-primary").waitFor();
  assert.match(page.url(), new RegExp(`/console/backends\\?namespace=${alpha.id}$`));
  await page.goBack();
  await page.getByText("openai-primary").waitFor();
  // Retained text appears before the selector has fresh session and Namespace admission.
  await page.locator("#namespace-selector:not(:disabled)").waitFor();
  assert.equal(
    await page.getByRole("combobox", { name: "Namespace", exact: true }).inputValue(),
    beta.id,
  );

  await openShellMenu(page);
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await page.getByRole("heading", { name: "Settings" }).waitFor();
  assert.match(page.url(), new RegExp(`/console/settings\\?namespace=${beta.id}$`));
  // A slow ceiling read must not turn Back into a refused in-flight write.
  const ceilingRead = await holdRequests(
    t,
    page,
    `${fixture.origin}/installation/sandbox-network-policy-ceiling`,
    { method: "GET", once: true },
  );
  await page.reload();
  await ceilingRead.requested;
  await page.locator("#main").getByText(fixture.credentials.email.toLowerCase()).waitFor();
  await page.goBack();
  await page.getByRole("heading", { name: "Backends" }).waitFor();
  ceilingRead.release();
  assert.match(page.url(), new RegExp(`/console/backends\\?namespace=${beta.id}$`));

  await page.getByRole("link", { name: "Agents" }).click();
  await chooseNamespace(page, "Alpha");
  await page.getByText("Alpha <script>alert(1)</script>").waitFor();
  assert.match(page.url(), new RegExp(`/console/agents\\?namespace=${alpha.id}$`));

  await openShellMenu(page);
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.waitForURL(/\/console\/login$/);
  await page.getByRole("button", { name: "Sign in" }).waitFor();
  await expectNoText(page, /Alpha|Beta|openai-primary/, () => waitForIdleFetches(page));
  assert.deepEqual(
    await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } })),
    { local: {}, session: {} },
  );

  assert.deepEqual(nonAuthWriteRequests(requests), []);
  // List rows read revision history for Latest deployment and advisory permissions for their
  // Stop and Delete icons. Browsing these draft Agents must not read their detail or invoke any
  // deployment operation. The request log also includes the shell's deployment modules.
  const agentRequests = requests.filter(({ path }) => /\/deploy|\/agents\/agt_/.test(path));
  assert.deepEqual(
    [...new Set(agentRequests.map(({ method, path }) => `${method} ${path}`))].sort(),
    [
      "GET /console/agents/deployment-diagnostics.mjs",
      "GET /console/agents/deployment-evidence.mjs",
      "GET /console/agents/deployment-recovery.mjs",
      "GET /console/deployment-failure-steps.mjs",
      `GET /namespaces/${alpha.id}/agents/${alphaAgent.id}/permissions`,
      `GET /namespaces/${alpha.id}/agents/${alphaAgent.id}/revisions`,
      `GET /namespaces/${beta.id}/agents/${betaAgent.id}/permissions`,
      `GET /namespaces/${beta.id}/agents/${betaAgent.id}/revisions`,
    ].sort(),
  );
});

test("console shows the external observability link only to Installation administrators", async (t) => {
  const url = "https://metrics.example.test/d/operations";
  const fixture = await createConsoleAppFixture(t, { observabilityUrl: url });
  await fixture.bootstrap();
  const namespace = namedResource(
    await fixture.createNamespace("Observability access", { ready: true }),
  );
  // The second account can open the console but has no Installation grant.
  const limited = await fixture.createAccountWithPolicy("observability-limited", (principal) => {
    fixture.policy.roles.push({
      id: "role-browser-observability-reader",
      namespaceId: namespace.id,
      permissions: [{ action: "read", resourceKind: "namespace" }],
    });
    fixture.policy.bindings.push({
      id: "binding-browser-observability-reader",
      namespaceId: namespace.id,
      subjectKind: "identity",
      subjectId: principal.id,
      roleId: "role-browser-observability-reader",
    });
  });
  const { page } = await newPage(t, fixture);
  let probes = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/observability") {
      probes += 1;
    }
  });
  await login(page, fixture, "/console/");
  // Exact: the Namespace row "Observability access" is a link too.
  const link = page.getByRole("link", { name: "Observability", exact: true });
  await link.waitFor();
  assert.equal(await link.getAttribute("href"), url);
  assert.equal(await link.getAttribute("target"), "_blank");
  assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
  assert.equal(await link.locator("svg.external-link-icon[aria-hidden='true']").count(), 1);
  // Navigation reuses the settled read and keeps the link.
  await page.getByRole("link", { name: "Namespaces" }).click();
  await page.getByRole("list", { name: "Namespaces" }).getByText("Observability access").waitFor();
  await link.waitFor();
  assert.equal(probes, 1);
  await page.reload();
  await link.waitFor();
  assert.equal(await link.getAttribute("href"), url);
  assert.equal(probes, 1);

  // An expired session leaves this tab's settled answer behind; logout clears it.
  const adminAnswer = await page.evaluate(() =>
    globalThis.sessionStorage.getItem("occ.console.installationAccess"),
  );
  assert.ok(adminAnswer);
  await openShellMenu(page);
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  // Navigating away before the sign-out request is answered aborts it, and the old session
  // then opens the Console again instead of the login form.
  await page.waitForURL(/\/console\/login$/);
  // Restore the administrator's answer as an expiry would leave it: it belongs to another
  // session owner, so the next sign-in must not reuse it (a reused answer shows the link below).
  await page.evaluate((answer) => {
    globalThis.sessionStorage.setItem("occ.console.installationAccess", answer);
  }, adminAnswer);
  await login(page, fixture, "/console/", limited.credentials);
  // The limited user reads no Agents. The empty list renders only after the page applied the
  // Installation-access answer, so the link checks below see the settled shell, not the loading
  // one. The Namespace permission answer says she does not administer the Installation, so she is
  // not probed: the API would audit the probe's 403 as a denial (finding D45).
  const emptyAgents = page.getByRole("heading", { name: /^No Agents/ });
  assert.equal(await emptyAgents.textContent(), "No Agents to show");
  assert.equal(await page.getByRole("link", { name: "Observability" }).count(), 0);
  assert.equal(probes, 1);
  // Navigation does not probe either.
  await page.getByRole("link", { name: "Namespaces" }).click();
  await page.getByRole("list", { name: "Namespaces" }).getByText("Observability access").waitFor();
  const namespacesRead = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/namespaces",
  );
  await page.getByRole("link", { name: "Agents" }).click();
  await namespacesRead;
  assert.equal(await emptyAgents.textContent(), "No Agents to show");
  assert.equal(await page.getByRole("link", { name: "Observability" }).count(), 0);
  assert.equal(probes, 1);
  // Nor does a reload in the same tab.
  await page.reload();
  assert.equal(await emptyAgents.textContent(), "No Agents to show");
  assert.equal(await page.getByRole("link", { name: "Observability" }).count(), 0);
  assert.equal(probes, 1);
});

// The API audits every denied probe, so the Console must not repeat one it already sent. A
// navigation's page load first asks the permission answer, then probes: the earlier probe can
// still be pending at that point, or settle while the permission answer is read.
async function navigateDuringInstallationAccessProbe(
  t: TestContext,
  { settleFirst }: { settleFirst: boolean },
) {
  let answered = 0;
  const fixture = await createConsoleAppFixture(t, {
    observabilityUrl: "https://metrics.example.test/d/operations",
    async onSend(request, _reply, payload) {
      if (request.url === "/observability") {
        answered += 1;
      }
      return payload;
    },
  });
  await fixture.bootstrap();
  const namespace = namedResource(await fixture.createNamespace("Probe access", { ready: true }));
  const limited = await fixture.createAccountWithPolicy("probe-limited", (principal) => {
    fixture.policy.roles.push({
      id: "role-browser-probe-reader",
      namespaceId: namespace.id,
      permissions: [{ action: "read", resourceKind: "namespace" }],
    });
    fixture.policy.bindings.push({
      id: "binding-browser-probe-reader",
      namespaceId: namespace.id,
      subjectKind: "identity",
      subjectId: principal.id,
      roleId: "role-browser-probe-reader",
    });
  });
  const { page } = await newPage(t, fixture);
  // The permission answer that would rule out administration fails, so the Console probes. With
  // settleFirst, the navigation's answer is held until the first probe has settled.
  let permissionReads = 0;
  const navigationAsked = deferred();
  const probeSettled = deferred();
  await page.route(`${fixture.origin}/namespaces/${namespace.id}/permissions`, async (route) => {
    permissionReads += 1;
    if (settleFirst && permissionReads === 2) {
      navigationAsked.resolve();
      await probeSettled.promise;
    }
    await route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again."));
  });
  // The API has answered (and audited) the probe; its response reaches the page only later.
  const probe = await holdRoute(t, page, "**/observability", (route, response) =>
    route.fulfill(response === undefined ? {} : { response }),
  );
  await login(page, fixture, "/console/agents", limited.credentials);
  await probe.waitForRelease();
  await page.getByRole("link", { name: "Namespaces" }).click();
  await page.waitForURL(/\/console\/namespaces/);
  if (settleFirst) {
    await within(navigationAsked.promise, "the held second permissions read");
    probe.release();
    // The Console keeps a settled answer for the tab in session storage.
    await page.waitForFunction(() => sessionStorage.getItem("occ.console.installationAccess"));
    probeSettled.resolve();
  } else {
    probe.release();
  }
  await page.getByRole("list", { name: "Namespaces" }).getByText("Probe access").waitFor();
  assert.equal(await page.getByRole("link", { name: "Observability" }).count(), 0);
  assert.equal(answered, 1);
}

test("a navigation while the Installation-access probe is answered does not ask again", (t) =>
  navigateDuringInstallationAccessProbe(t, { settleFirst: false }));

test("a probe that settles while the next page reads its permission answer is not sent again", (t) =>
  navigateDuringInstallationAccessProbe(t, { settleFirst: true }));

test("console ignores stale collection successes and errors while switching Namespaces", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const slow = namedResource(await fixture.createNamespace("Slow", { ready: true }));
  const current = namedResource(await fixture.createNamespace("Current", { ready: true }));
  await fixture.createAgent(slow.id, "Slow agent");
  await fixture.createAgent(current.id, "Current agent");
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const slowAgents = `**/namespaces/${slow.id}/agents`;
  const slowAgentsPath = `/namespaces/${slow.id}/agents`;
  await login(page, fixture, `/console/agents?namespace=${slow.id}`);
  await page.getByText("Slow agent").waitFor();
  await chooseNamespace(page, "Current");
  await page.getByText("Current agent").waitFor();
  const slowSuccess = await holdRoute(t, page, slowAgents, (route, response) =>
    response ? route.fulfill({ response }) : route.continue(),
  );
  t.after(() => slowSuccess.release());
  // Changed data makes the held read rebuild the view if the console still treats it as current.
  await fixture.createAgent(slow.id, "Slow new agent");

  await chooseNamespace(page, "Slow");
  await slowSuccess.waitForRelease();
  const slowSuccessCount: unknown = await settledFetches(page, slowAgentsPath);
  assert.ok(typeof slowSuccessCount === "number");
  const slowSuccessRead = slowSuccessCount + 1;
  await expectHeldPage(page, "Current agent", page.getByText("Slow agent", { exact: true }));
  // Namespace admission has finished, so switching away does not wait for the held read.
  await chooseNamespace(page, "Current");
  await page.getByText("Current agent").waitFor();
  slowSuccess.release();
  await slowSuccess.waitForCompletion();
  // The page has settled the stale read (aborted or answered) and run its handler.
  await expectNoText(page, /Slow (new )?agent|unavailable|failed|interrupted/i, () =>
    waitForSettledFetches(page, slowAgentsPath, slowSuccessRead),
  );
  assert.equal(await page.getByText("Current agent").isVisible(), true);
  assert.equal(new URL(page.url()).searchParams.get("namespace"), current.id);

  await page.unroute(slowAgents);
  const slowError = await holdRoute(t, page, slowAgents, (route) => route.abort("failed"));
  t.after(() => slowError.release());
  await chooseNamespace(page, "Slow");
  await slowError.waitForRelease();
  const slowErrorCount: unknown = await settledFetches(page, slowAgentsPath);
  assert.ok(typeof slowErrorCount === "number");
  const slowErrorRead = slowErrorCount + 1;
  await chooseNamespace(page, "Current");
  await page.getByText("Current agent").waitFor();
  slowError.release();
  await slowError.waitForCompletion();
  // A failed read the console still treated as current would show "Request interrupted".
  await expectNoText(page, /Slow (new )?agent|unavailable|failed|interrupted/i, () =>
    waitForSettledFetches(page, slowAgentsPath, slowErrorRead),
  );
  assert.equal(await page.getByText("Current agent").isVisible(), true);
});

// A caller with no readable Namespace saw "No readable Namespaces" in the selector and the panel,
// a Refresh in both the header and the panel, and "Namespaces remain available in navigation"
// (finding 2371). The panel now says it once and leaves Refresh to the header. A bookmarked link
// that names a Namespace (a member whose only grant was revoked) said "Choose another Namespace."
// beside a disabled selector; it now points at the same Refresh (finding 2393). This sign-in
// never listed the bookmarked Namespace, so the panel does not say access was lost (finding
// 2550).
test("Agents with no readable Namespace names it once and keeps one Refresh", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const granted = namedResource(await fixture.createNamespace("Granted later", { ready: true }));
  const agent = namedResource(await fixture.createAgent(granted.id, "Bookmarked Agent"));
  const denyAll: Restriction = {
    id: "deny-all-namespace-read",
    resourceKind: "namespace",
    action: "read",
    effect: "deny",
  };
  for (const [path, title, text, selected] of [
    [
      "/console/agents",
      NO_READABLE_NAMESPACES,
      "Ask an Installation administrator to create a Namespace or to give you access to one, then Refresh.",
      "None",
    ],
    [
      `/console/agents?namespace=${granted.id}`,
      "Namespace unavailable",
      `${NAMESPACE_UNAVAILABLE}, and you cannot read any other Namespace. Ask an Installation administrator to give you access to one, then Refresh.`,
      "Unavailable",
    ],
    // An Agent bookmark in that Namespace kept the Agent page's header above the panel: the
    // unreadable Agent's ID and copy button, a "← Agents" link to the same page and a cut-off
    // selector (finding 2400). It takes the Agents list's header instead.
    [
      `/console/agents/${agent.id}?namespace=${granted.id}`,
      "Namespace unavailable",
      `${NAMESPACE_UNAVAILABLE}, and you cannot read any other Namespace. Ask an Installation administrator to give you access to one, then Refresh.`,
      "Unavailable",
    ],
  ] satisfies [string, string, string, string][]) {
    fixture.policy.restrictions.push(denyAll);
    const { page } = await newPage(t, fixture);
    await trackSettledFetches(page);
    await login(page, fixture, path);
    const state = page.locator(".state-panel");
    await state.getByRole("heading", { name: title, exact: true }).waitFor();
    await state.getByText(text, { exact: true }).waitFor();
    assert.equal(await state.getByRole("button").count(), 0, `${path}: no second Refresh`);
    assert.equal(await page.getByRole("button", { name: "Refresh", exact: true }).count(), 1);
    if (title !== selected) {
      // Said once: the disabled selector reads only "None" or "Unavailable".
      assert.equal(await page.getByText(title).count(), 1);
    }
    const selector = page.getByRole("combobox", { name: "Namespace", exact: true });
    assert.equal(await selector.isDisabled(), true);
    // A screen reader hears the panel's sentence as the disabled selector's reason (finding D749).
    assert.equal(await accessibleDescription(selector), text, path);
    assert.equal(await selector.locator("option:checked").textContent(), selected);
    // The compact selector shows its whole selection, not "Namespace una…" (finding 2423).
    assert.ok(
      await selector.evaluate((select) => {
        if (!(select instanceof HTMLSelectElement)) {
          throw new Error("Expected Namespace selector");
        }
        const style = globalThis.getComputedStyle(select);
        const context = globalThis.document.createElement("canvas").getContext("2d");
        if (context === null) {
          throw new Error("Expected canvas context");
        }
        context.font = style.font;
        const selected = select.selectedOptions[0];
        if (selected === undefined || selected.textContent === null) {
          throw new Error("Expected selected option text");
        }
        const text = context.measureText(selected.textContent).width;
        const room =
          select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        return text <= room;
      }),
      `${path}: the selector's text fits`,
    );
    await page.getByRole("heading", { level: 1, name: "Agents", exact: true }).waitFor();
    assert.equal(await page.locator(".page-header--subpage").count(), 0, path);
    assert.equal(await page.getByRole("button", { name: "Copy Agent ID" }).count(), 0, path);
    assert.equal(await page.getByText(agent.id).count(), 0, path);

    // Granted access shows once the reader presses the header's Refresh.
    fixture.policy.restrictions.splice(fixture.policy.restrictions.indexOf(denyAll), 1);
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await page.locator("#namespace-selector:not(:disabled)").waitFor();
    await expectNoText(page, new RegExp(title), () => waitForIdleFetches(page));
  }
});

// Credentials are scoped to a Namespace as Agents are: a URL naming one the caller cannot read shows
// the unavailable panel and reads nothing for it.
test("Credentials for a Namespace the caller cannot read shows Namespace unavailable", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  await fixture.createNamespace("Readable", { ready: true });
  const unreadable = "ns_00000000-0000-4000-8000-000000000099";
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  await trackSettledFetches(page);
  await login(page, fixture, `/console/credentials?namespace=${unreadable}`);
  await page
    .locator(".state-panel")
    .getByRole("heading", { name: "Namespace unavailable", exact: true })
    .waitFor();
  await waitForIdleFetches(page);
  assert.deepEqual(
    requests.filter((request) => request.path.startsWith(`/namespaces/${unreadable}`)),
    [],
  );
});

test("an unchanged retained view without a Namespace selection selects the default once one is readable", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  await fixture.createNamespace("Granted later", { ready: true });
  const denyAll: Restriction = {
    id: "deny-all-namespace-read",
    resourceKind: "namespace",
    action: "read",
    effect: "deny",
  };
  fixture.policy.restrictions.push(denyAll);
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  await login(page, fixture, "/console/backends");
  await page.getByText("openai-primary", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("namespace"), null);
  // A settled view is retained reusable, so returning to it takes the unchanged fast path.
  await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();
  await openShellMenu(page);
  const scimRead = page.waitForResponse(fixture.origin + "/api/auth/scim");
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  await page
    .locator("#main")
    .getByText(fixture.credentials.email.toLowerCase(), { exact: true })
    .waitFor();
  // The fixture has no trusted Console origin and no readable Namespace to confirm access.
  assert.equal((await scimRead).status(), 503);
  await waitForSettledFetches(page, "/api/auth/scim", 1);
  fixture.policy.restrictions.splice(fixture.policy.restrictions.indexOf(denyAll), 1);
  // The retained Backends view revalidates unchanged, but its shell was built without a selection.
  await page.goBack();
  await page.waitForFunction(
    () =>
      globalThis.document.querySelector('.content [aria-live="polite"]:not([inert])') &&
      (() => {
        const selector = globalThis.document.querySelector("#namespace-selector");
        if (selector === null) {
          return false;
        }
        if (!(selector instanceof HTMLSelectElement)) {
          throw new Error("Expected Namespace selector");
        }
        return selector.disabled === false;
      })(),
  );
  await page.getByText("openai-primary", { exact: true }).waitFor();
  const selection = new URL(page.url()).searchParams.get("namespace");
  assert.notEqual(selection, null);
  assert.equal(
    await page.getByRole("combobox", { name: "Namespace", exact: true }).inputValue(),
    selection,
  );
  await expectNoText(page, /No readable Namespaces/, () => waitForIdleFetches(page));
});

async function releaseHeldRoute(
  page: Page,
  pattern: string,
  hold: Awaited<ReturnType<typeof holdRoute>>,
) {
  hold.release();
  await hold.waitForCompletion();
  await page.unroute(pattern);
}

// The console retains a view for Back and in-app returns only if it finished its reads before
// the reader left; otherwise the return rebuilds it. Wait for this before leaving a view whose
// DOM a test later expects to be reused. The page must run trackSettledFetches().
async function waitForSettledView(page: Page) {
  await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();
  await waitForIdleFetches(page);
}

// A return keeps the page already on screen, inert, while the retained destination revalidates.
// The destination's cached view is never painted before its reads pass (`hidden` stays absent).
async function expectHeldPage(page: Page, shownText: string, hidden?: Locator) {
  const held = page.locator('.content [aria-live="polite"][inert]');
  await held.getByText(shownText, { exact: true }).first().waitFor();
  assert.equal(await held.count(), 1);
  assert.equal(await page.locator(".shell[inert]").count(), 0);
  await expectNoText(page, /Checking session|Checking Namespace access/);
  if (hidden) {
    assert.equal(
      await hidden.count(),
      0,
      "the retained destination was painted before revalidating",
    );
  }
}

test("console keeps loaded route families visible while return reads refresh", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = namedResource(
    await fixture.createNamespace("Retained routes", { ready: true }),
  );
  await fixture.createNamespace("A second Namespace", { ready: true });
  const agent = namedResource(await fixture.createAgent(namespace.id, "Retained route Agent"));
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);

  await login(page, fixture, "/console/agents?namespace=" + namespace.id);
  await page.getByText("Retained route Agent", { exact: true }).waitFor();
  await waitForSettledView(page);
  const originalAgentRow = await page
    .getByRole("link", { name: "Retained route Agent", exact: true })
    .elementHandle();

  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
  await waitForSettledView(page);
  const originalNamespaceList = await page
    .getByRole("list", { name: "Namespaces", exact: true })
    .elementHandle();
  const agentsPattern = "**/namespaces/" + namespace.id + "/agents";
  const agentsHold = await holdRoute(t, page, agentsPattern, (route, response) =>
    response ? route.fulfill({ response }) : route.continue(),
  );
  t.after(() => agentsHold.release());
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await agentsHold.waitForRelease();
  await expectHeldPage(
    page,
    "Retained routes",
    page.getByText("Retained route Agent", { exact: true }),
  );
  await releaseHeldRoute(page, agentsPattern, agentsHold);
  await page.locator('.content [aria-live="polite"]:not([inert])').waitFor();
  assert.equal(
    await originalAgentRow.evaluate((node) => node.isConnected),
    true,
    "Unchanged Agent rows retain their DOM and handlers on return",
  );
  await page.getByRole("button", { name: "Create Agent", exact: true }).waitFor();

  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
  await waitForSettledView(page);
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await page.getByText("Retained route Agent", { exact: true }).waitFor();
  const namespacesPattern = "**/namespaces";
  const namespacesHold = await holdRoute(t, page, namespacesPattern, (route, response) =>
    response ? route.fulfill({ response }) : route.continue(),
  );
  t.after(() => namespacesHold.release());
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await namespacesHold.waitForRelease();
  await expectHeldPage(
    page,
    "Retained route Agent",
    page.getByText("A second Namespace", { exact: true }),
  );
  await releaseHeldRoute(page, namespacesPattern, namespacesHold);
  await page.locator('.content [aria-live="polite"]:not([inert])').waitFor();
  assert.equal(
    await originalNamespaceList.evaluate((node) => node.isConnected),
    true,
    "Namespace ordering does not force unchanged rows to rebuild",
  );
  await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();

  await page.goto(fixture.origin + "/console/backends?namespace=" + namespace.id);
  await page.getByText("openai-primary", { exact: true }).waitFor();
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await page.getByText("Retained route Agent", { exact: true }).waitFor();
  const backendsPattern = "**/backends";
  const backendsHold = await holdRoute(t, page, backendsPattern, (route, response) =>
    response ? route.fulfill({ response }) : route.continue(),
  );
  t.after(() => backendsHold.release());
  await page.goBack();
  await backendsHold.waitForRelease();
  await expectHeldPage(
    page,
    "Retained route Agent",
    page.getByText("openai-primary", { exact: true }),
  );
  await releaseHeldRoute(page, backendsPattern, backendsHold);
  await page.getByRole("heading", { name: "Backends", exact: true }).waitFor();

  await openShellMenu(page);
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  await page
    .locator("#main")
    .getByText(fixture.credentials.email.toLowerCase(), { exact: true })
    .waitFor();
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await page.getByText("Retained route Agent", { exact: true }).waitFor();
  const sessionPattern = "**/api/auth/session";
  const sessionHold = await holdRoute(t, page, sessionPattern, (route, response) =>
    response ? route.fulfill({ response }) : route.continue(),
  );
  t.after(() => sessionHold.release());
  await openShellMenu(page);
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  await sessionHold.waitForRelease();
  await expectHeldPage(page, "Retained route Agent", page.locator("dl.settings"));
  await releaseHeldRoute(page, sessionPattern, sessionHold);
  await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();

  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await page.getByRole("link", { name: "Retained route Agent", exact: true }).click();
  await page.getByRole("heading", { name: "Retained route Agent", exact: true }).waitFor();
  await page.getByRole("tab", { name: "Workspace files", exact: true }).click();
  const workspaceNotice = WORKSPACE_FILES_UNAVAILABLE;
  await page.getByText(workspaceNotice, { exact: true }).waitFor();
  await page.locator(".native-admin-access").waitFor({ state: "attached" });
  await waitForSettledView(page);
  const originalNativePanel = await page.locator(".native-admin-access").elementHandle();
  await page.getByRole("link", { name: "← Agents", exact: true }).click();
  // The detail stays shown, inert, until the retained list revalidates.
  await page
    .locator('.content [aria-live="polite"]:not([inert])')
    .getByRole("link", { name: "Retained route Agent", exact: true })
    .waitFor();
  const detailPattern = "**/namespaces/" + namespace.id + "/agents/" + agent.id;
  const detailHold = await holdRoute(t, page, detailPattern, (route, response) =>
    response ? route.fulfill({ response }) : route.continue(),
  );
  t.after(() => detailHold.release());
  await page.goBack();
  await detailHold.waitForRelease();
  await expectHeldPage(page, "Retained route Agent", page.getByText(workspaceNotice));
  assert.equal(new URL(page.url()).searchParams.get("tab"), "workspace");
  await releaseHeldRoute(page, detailPattern, detailHold);
  await page.locator('.content [aria-live="polite"]:not([inert])').waitFor();
  assert.equal(
    await originalNativePanel.evaluate((node) => node.isConnected),
    true,
    "Native admin access is not reconstructed after admission succeeds",
  );
  await page.getByRole("heading", { name: "Retained route Agent", exact: true }).waitFor();

  await page.getByRole("link", { name: "← Agents", exact: true }).click();
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await page.getByRole("heading", { name: "Create Agent", exact: true }).waitFor();
  await useDefaultPreset(page);
  await page.getByLabel("Agent name", { exact: true }).fill("Retained draft Agent");
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
  const createSessionHold = await holdRoute(t, page, sessionPattern, (route, response) =>
    response ? route.fulfill({ response }) : route.continue(),
  );
  t.after(() => createSessionHold.release());
  await page.goBack();
  await createSessionHold.waitForRelease();
  createSessionHold.release();
  await createSessionHold.waitForCompletion();
  await page.unroute(sessionPattern);
  // A default starter form is kept like any other draft and returns editable (finding 1902).
  await page.waitForFunction(() => {
    const name = globalThis.document.querySelector("#agent-name");
    if (name !== null && !(name instanceof HTMLInputElement)) {
      throw new Error("Expected Agent name input");
    }
    return name?.value === "Retained draft Agent" && !name.closest("[inert]");
  });
  // The restored form still names the Preset it started from.
  await page.getByText("From Preset · default-codex", { exact: true }).waitFor();
});

test("the account menu stays open and focused while the page under it finishes loading", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = namedResource(await fixture.createNamespace("Open menu", { ready: true }));
  await fixture.createAgent(namespace.id, "Open menu Agent");
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  await login(page, fixture, "/console/agents?namespace=" + namespace.id);
  await page.getByText("Open menu Agent", { exact: true }).waitFor();
  await waitForSettledView(page);

  // Hold the Namespaces read so the shell renders its Loading state first and re-renders
  // with the fresh view only after the reader has opened the account menu. A retained
  // preview followed by a fresh render takes the same path through the shell.
  const namespacesPattern = "**/namespaces";
  const namespacesHold = await holdRoute(t, page, namespacesPattern, (route, response) =>
    response ? route.fulfill({ response }) : route.continue(),
  );
  t.after(() => namespacesHold.release());
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await namespacesHold.waitForRelease();
  await openShellMenu(page);
  const settings = page.getByRole("menuitem", { name: "Settings", exact: true });
  await settings.waitFor();
  const openedItem = await settings.elementHandle();
  await releaseHeldRoute(page, namespacesPattern, namespacesHold);
  await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
  await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();

  assert.equal(
    await openedItem.evaluate(
      (node) => node.isConnected && node === globalThis.document.activeElement,
    ),
    true,
    "The re-rendered shell keeps the open menu and its focus",
  );
  await settings.click();
  await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  assert.equal(await settings.isVisible(), false, "Navigating closes the menu");
});

for (const focus of ["navigation link", "account menu"]) {
  test(`an open mobile drawer keeps its ${focus} focused while the page under it finishes loading`, async (t) => {
    const fixture = await createConsoleAppFixture(t);
    await fixture.bootstrap();
    const namespace = namedResource(await fixture.createNamespace("Open drawer", { ready: true }));
    await fixture.createAgent(namespace.id, "Open drawer Agent");
    const { page } = await newPage(t, fixture, mobile);
    await trackSettledFetches(page);
    await login(page, fixture, "/console/agents?namespace=" + namespace.id);
    await page.getByText("Open drawer Agent", { exact: true }).waitFor();
    await waitForSettledView(page);

    // Hold the Namespaces read so the shell renders its Loading state first and re-renders
    // with the fresh view only after the reader has reopened the drawer.
    const namespacesPattern = "**/namespaces";
    const namespacesHold = await holdRoute(t, page, namespacesPattern, (route, response) =>
      response ? route.fulfill({ response }) : route.continue(),
    );
    t.after(() => namespacesHold.release());
    const toggle = page.getByRole("button", { name: "Open navigation", exact: true });
    await toggle.click();
    await page.getByRole("link", { name: "Namespaces", exact: true }).click();
    await namespacesHold.waitForRelease();
    await toggle.click();
    const agents = page.getByRole("link", { name: "Agents", exact: true });
    let focused = agents;
    if (focus === "account menu") {
      await openShellMenu(page);
      focused = page.getByRole("menuitem", { name: "Settings", exact: true });
    }
    await focused.waitFor();
    const opened = await focusState(focused);
    if (!opened.held) {
      assert.fail(
        `The opened drawer focuses its ${focus} ${opened.target}; focus is on ${opened.active}` +
          ` (drawer ${await toggle.getAttribute("aria-expanded")})`,
      );
    }
    await releaseHeldRoute(page, namespacesPattern, namespacesHold);
    await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
    await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();

    assert.equal(await toggle.getAttribute("aria-expanded"), "true", "The drawer stays open");
    assert.equal(await mainIsInert(page), true);
    const kept = await focusState(focused);
    assert.equal(
      kept.held,
      true,
      `The re-rendered drawer keeps focus on its ${focus} ${kept.target}; focus is on ${kept.active}`,
    );
    await focused.click();
    const destination = focus === "account menu" ? "Settings" : "Agents";
    await page.getByRole("heading", { name: destination, exact: true }).waitFor();
    assert.equal(await toggle.getAttribute("aria-expanded"), "false", "Navigating closes it");
    assert.equal(await mainIsInert(page), false);
  });
}

test("an open mobile drawer keeps its navigation link focused when an address without a Namespace finishes loading", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = namedResource(await fixture.createNamespace("Cold drawer", { ready: true }));
  await fixture.createAgent(namespace.id, "Cold drawer Agent");
  const { page } = await newPage(t, fixture, mobile);
  await trackSettledFetches(page);
  await login(page, fixture, "/console/agents?namespace=" + namespace.id);
  await page.getByText("Cold drawer Agent", { exact: true }).waitFor();
  await waitForSettledView(page);

  // A bookmark, a typed address or the post-login return has no ?namespace=: the Loading
  // render's nav links have none, and the fresh render's links gain it.
  const namespacesPattern = "**/namespaces";
  const namespacesHold = await holdRoute(t, page, namespacesPattern, (route, response) =>
    response ? route.fulfill({ response }) : route.continue(),
  );
  t.after(() => namespacesHold.release());
  await page.goto(new URL("/console/agents", fixture.origin).href);
  await namespacesHold.waitForRelease();
  const toggle = page.getByRole("button", { name: "Open navigation", exact: true });
  await toggle.click();
  const agents = page.getByRole("link", { name: "Agents", exact: true });
  await agents.waitFor();
  assert.equal(await agents.getAttribute("href"), "/console/agents");
  const opened = await focusState(agents);
  assert.equal(
    opened.held,
    true,
    `The opened drawer focuses its navigation link ${opened.target}; focus is on ${opened.active}`,
  );
  await releaseHeldRoute(page, namespacesPattern, namespacesHold);
  await page.getByText("Cold drawer Agent", { exact: true }).waitFor();
  await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();

  assert.equal(await toggle.getAttribute("aria-expanded"), "true", "The drawer stays open");
  assert.equal(await mainIsInert(page), true);
  assert.equal(await agents.getAttribute("href"), `/console/agents?namespace=${namespace.id}`);
  const kept = await focusState(agents);
  assert.equal(
    kept.held,
    true,
    `The re-rendered drawer keeps focus on its navigation link ${kept.target}; focus is on ${kept.active}`,
  );
  await page.keyboard.press("Escape");
  assert.equal(await toggle.getAttribute("aria-expanded"), "false", "Escape closes it");
  assert.equal(await mainIsInert(page), false);
});

test("an Agent tab chosen while the detail is still loading is the one Back restores", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = namedResource(await fixture.createNamespace("Early tab", { ready: true }));
  const agent = jsonObject(await fixture.createAgent(namespace.id, "Early tab Agent"));
  assert.ok(typeof agent.id === "string");
  assert.ok(typeof agent.configurationId === "string");
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  await login(page, fixture, "/console/agents?namespace=" + namespace.id);
  await page.getByText("Early tab Agent", { exact: true }).waitFor();

  // Hold the detail's Configuration read so the first tab is still loading when the reader
  // switches tabs; the switch updates the URL in place.
  const configurationPattern =
    "**/namespaces/" + namespace.id + "/configurations/" + agent.configurationId;
  const configurationHold = await holdRoute(t, page, configurationPattern, (route, response) =>
    response ? route.fulfill({ response }) : route.continue(),
  );
  t.after(() => configurationHold.release());
  await page.getByRole("link", { name: "Early tab Agent", exact: true }).click();
  await configurationHold.waitForRelease();
  await page.getByRole("tab", { name: "Workspace files", exact: true }).click();
  const workspaceNotice = page.getByText(WORKSPACE_FILES_UNAVAILABLE, { exact: true });
  await workspaceNotice.waitFor();
  await releaseHeldRoute(page, configurationPattern, configurationHold);
  await waitForSettledView(page);
  assert.equal(new URL(page.url()).searchParams.get("tab"), "workspace");
  const notice = await workspaceNotice.elementHandle();

  // The view is retained under the URL it shows, so Back reuses it instead of rebuilding it.
  await page.getByRole("link", { name: "← Agents", exact: true }).click();
  await page.getByRole("button", { name: "Create Agent", exact: true }).waitFor();
  await page.goBack();
  await workspaceNotice.waitFor();
  await waitForSettledView(page);
  assert.equal(new URL(page.url()).searchParams.get("tab"), "workspace");
  assert.equal(
    await notice.evaluate((node) => node.isConnected),
    true,
    "Back restores the retained workspace tab",
  );
});

test("Refresh reloads and focus restoration retains rows until fresh data arrives", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = namedResource(
    await fixture.createNamespace("Background reads", { ready: true }),
  );
  await fixture.createAgent(namespace.id, "Existing background Agent");
  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  await page.getByText("Existing background Agent").waitFor();
  for (const trigger of ["Refresh", "focus", "visibilitychange"]) {
    const pending = await holdRoute(t, page, "**/api/auth/session", (route) => route.continue(), {
      fetchBeforeHold: false,
    });
    t.after(() => pending.release());
    await fixture.createAgent(namespace.id, `Added during ${trigger}`);
    if (trigger === "Refresh") {
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
    } else {
      // Invoke the production event handlers without relying on window-manager focus timing.
      await page.evaluate((name) => {
        const target = name === "focus" ? globalThis : globalThis.document;
        target.dispatchEvent(new Event(name));
      }, trigger);
    }
    await pending.waitForRelease();
    if (trigger === "Refresh") {
      // Refresh rebuilds the page, so a slow one shows loading after 250 ms (finding 1442).
      await page.getByText("Checking Namespace access.", { exact: true }).waitFor();
    } else {
      await expectHeldPage(page, "Existing background Agent");
    }
    await releaseHeldRoute(page, "**/api/auth/session", pending);
    await page.getByText(`Added during ${trigger}`, { exact: true }).waitFor();
  }
});

test("console retained views clear after session expiry and exact Agent denial", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = namedResource(
    await fixture.createNamespace("Retained invalidation", { ready: true }),
  );
  const agent = namedResource(await fixture.createAgent(namespace.id, "Denied retained Agent"));
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);

  await login(page, fixture, "/console/agents?namespace=" + namespace.id);
  await page.getByText("Denied retained Agent", { exact: true }).waitFor();
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
  // Each row reads its Namespace delete permission after the list shows, so wait for the view
  // to settle before expiring: the held return, not a row read, must find the expiry.
  await waitForSettledView(page);
  await expireSessionsWhenSettled(page, fixture);
  const sessionPattern = "**/api/auth/session";
  const expiredSession = await holdRoute(t, page, sessionPattern, (route, response) =>
    response ? route.fulfill({ response }) : route.continue(),
  );
  t.after(() => expiredSession.release());
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await expiredSession.waitForRelease();
  await expectHeldPage(
    page,
    "Retained invalidation",
    page.getByText("Denied retained Agent", { exact: true }),
  );
  await releaseHeldRoute(page, sessionPattern, expiredSession);
  await page.getByText("Your session has expired").waitFor();
  await expectNoText(page, /Denied retained Agent/, () => waitForIdleFetches(page));

  fixture.memoryDatabase.session.length = 0;
  await login(page, fixture, "/console/agents/" + agent.id + "?namespace=" + namespace.id);
  await page.getByRole("heading", { name: "Denied retained Agent", exact: true }).waitFor();
  // The heading shows before the detail finishes loading; leaving earlier keeps no preview.
  await waitForSettledView(page);
  await page.getByRole("link", { name: "← Agents", exact: true }).click();
  // The detail stays on screen, inert, until the list replaces it.
  await page.getByRole("link", { name: "Denied retained Agent", exact: true }).waitFor();
  fixture.policy.restrictions.push({
    id: "deny-retained-agent-read",
    namespaceId: namespace.id,
    resourceKind: "agent",
    resourceId: agent.id,
    action: "read",
    effect: "deny",
  });
  const detailPattern = "**/namespaces/" + namespace.id + "/agents/" + agent.id;
  const deniedAgent = await holdRoute(t, page, detailPattern, (route, response) =>
    response ? route.fulfill({ response }) : route.continue(),
  );
  t.after(() => deniedAgent.release());
  await page.goBack();
  await deniedAgent.waitForRelease();
  // The list stays while the denied Agent's read runs; its cached detail never appears.
  await expectHeldPage(
    page,
    "Denied retained Agent",
    page.getByRole("heading", { name: "Denied retained Agent", exact: true }),
  );
  assert.equal(await page.locator(".agent-current-summary").count(), 0);
  await releaseHeldRoute(page, detailPattern, deniedAgent);
  await page.getByRole("heading", { name: "Access denied", exact: true }).waitFor();
  // Someone else's Agent link says what the reader can do, not that a collection is unreadable.
  await page
    .getByText(
      "You do not have access to this Agent or its settings, or it was deleted. Ask an Installation administrator for Agent read on it.",
    )
    .waitFor();
  // Retry would repeat the refusal; the header's Refresh checks access again (finding 2549).
  assert.equal(await page.locator(".state-panel").getByRole("button").count(), 0);
  // The request ID is kept for whoever traces the denial, behind a disclosure, so it is not read
  // as part of the reason (finding D770).
  const deniedPanel = page.locator(".state-panel");
  assert.doesNotMatch(await deniedPanel.innerText(), /Request ID/);
  await deniedPanel.getByText("Request details", { exact: true }).click();
  assert.match(await deniedPanel.locator("details .request-id").innerText(), /^Request ID: \S+$/);
  await expectNoText(page, /Configuration draft|Selected revision/, () => waitForIdleFetches(page));
});

// Both shared admission reads must revoke every preview when their outcome is unknown. Here the
// API answers 503; a read that never reaches it is covered in console-shell.test.ts.
for (const gate of ["/api/auth/session", "/namespaces"]) {
  test(`console clears all retained pages after ${gate} fails`, async (t) => {
    const fixture = await createConsoleAppFixture(t);
    await fixture.bootstrap();
    const namespace = namedResource(
      await fixture.createNamespace("Admission failure", { ready: true }),
    );
    await fixture.createAgent(namespace.id, "Private cached Agent");
    const { page } = await newPage(t, fixture);
    await trackSettledFetches(page);
    await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
    await page.getByText("Private cached Agent").waitFor();
    await page.getByRole("link", { name: "Namespaces", exact: true }).click();
    await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();

    await page.route(`**${gate}`, (route) => route.fulfill({ status: 503 }));
    await page.getByRole("link", { name: "Agents", exact: true }).click();
    await page
      .getByRole("heading", {
        name: gate === "/api/auth/session" ? "Session unavailable" : "Namespace access unavailable",
        exact: true,
      })
      .waitFor();
    await expectNoText(page, /Private cached Agent|Admission failure/, () =>
      waitForIdleFetches(page),
    );
    await page.unroute(`**${gate}`);

    // Returning to the other cached route cannot resurrect it while admission is pending.
    const pending = await holdRoute(t, page, "**/api/auth/session", (route, response) =>
      response ? route.fulfill({ response }) : route.continue(),
    );
    t.after(() => pending.release());
    await page.goBack();
    await pending.waitForRelease();
    assert.equal(await page.locator(".content [inert]").count(), 0);
    await expectNoText(page, /Private cached Agent|Admission failure/);
    await releaseHeldRoute(page, "**/api/auth/session", pending);
    await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
  });
}

// An account can stay signed in after its IAM identity is removed, so /namespaces refuses it on
// every load. Both checks that read it must offer a way out (finding 1894): a page load, and the
// in-place recheck an open Agent page runs on refocus. Signing out then leaves a tab whose next
// deep link is a first visit (finding 1893).
for (const check of ["a page load", "an Agent page refocus"]) {
  test(`an account refused Namespace access can sign out after ${check}`, async (t) => {
    const fixture = await createConsoleAppFixture(t);
    await fixture.bootstrap();
    const namespace = namedResource(
      await fixture.createNamespace("Removed identity", { ready: true }),
    );
    const agent = namedResource(await fixture.createAgent(namespace.id, "Removed identity Agent"));
    const { page } = await newPage(t, fixture);
    await trackSettledFetches(page);
    if (check === "a page load") {
      await login(page, fixture, "/console/namespaces");
      await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
    } else {
      await login(page, fixture, `/console/agents/${agent.id}?namespace=${namespace.id}`);
      await page.getByRole("heading", { name: "Removed identity Agent", exact: true }).waitFor();
      await waitForSettledView(page);
    }

    fixture.policy.identities.length = 0;
    const refused = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/namespaces",
    );
    if (check === "a page load") {
      await page.reload();
    } else {
      await page.evaluate(() => globalThis.dispatchEvent(new Event("focus")));
    }
    assert.equal((await refused).status(), 403);
    await page.getByRole("heading", { name: "No access", exact: true }).waitFor();
    await page
      .getByText("Your account has no access to this Installation. Try again or sign out.")
      .waitFor();
    await expectNoText(page, /Removed identity/, () => waitForIdleFetches(page));
    await page.getByRole("button", { name: "Retry", exact: true }).waitFor();
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.waitForURL(/\/console\/login$/);
    const session = await page.request.get(`${fixture.origin}/api/auth/session`);
    const body: unknown = await session.json();
    const data = jsonObject(body).data;
    assert.notEqual(data == null ? undefined : jsonObject(data).authenticated, true);

    await page.goto(`${fixture.origin}/console/namespaces`);
    await page.getByLabel("Email", { exact: true }).waitFor();
    await expectNoText(page, /Your session has expired/, () => waitForIdleFetches(page));
  });
}

test("a session replaced by another tab signs this tab out instead of being adopted", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = namedResource(
    await fixture.createNamespace("Session replacement", { ready: true }),
  );
  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await useDefaultPreset(page);
  await page.getByLabel("Agent name", { exact: true }).fill("Old session draft");
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();

  // APIRequestContext shares the browser cookie jar: this models a login in another tab.
  const response = await page.context().request.post(`${fixture.origin}/api/auth/sign-in/email`, {
    headers: { origin: fixture.origin },
    data: { email: fixture.credentials.email, password: fixture.credentials.password },
  });
  assert.equal(response.status(), 200);
  // A failed check clears the loaded session. Retry must still honor its pinned key.
  await page.route("**/api/auth/session", (route) => route.fulfill({ status: 503 }), { times: 1 });
  await page.goBack();
  await page.getByText("Session unavailable", { exact: true }).waitFor();
  const refused = page.waitForResponse(
    (candidate) => new URL(candidate.url()).pathname === "/api/auth/session",
  );
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  // This tab pinned the key of its own session. The controller refuses the
  // replaced cookie for it, so the tab signs out rather than acting as another session.
  const refusedSession = await refused;
  assert.equal(refusedSession.status(), 401);
  assert.ok(refusedSession.request().headers()["x-occ-session-key"]);
  await page.getByText("Your session has expired").waitFor();
  assert.equal(await page.locator("#agent-name").count(), 0);
  assert.equal(await page.locator(".content [inert]").count(), 0);

  // A fresh sign-in restores the validated route, never the old session's draft.
  await page.getByLabel("Email", { exact: true }).fill(fixture.credentials.email);
  await page.getByLabel("Password").fill(fixture.credentials.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.locator("#create-agent-form").waitFor();
  assert.equal(new URL(page.url()).pathname, "/console/agents/new");
  assert.equal(new URL(page.url()).searchParams.get("namespace"), namespace.id);
  await useDefaultPreset(page);
  assert.equal(await page.getByLabel("Agent name", { exact: true }).inputValue(), "");
});

function signInReply(data: unknown) {
  return { json: { data, meta: { requestId: "req_00000000-0000-4000-8000-000000000001" } } };
}

test("an abandoned Google attempt does not turn password sign-in into a Google failure", async (t) => {
  const fixture = await signInApp(t);
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const requests: string[] = [];
  page.on("request", (request) => requests.push(new URL(request.url()).pathname));
  await page.goto(`${fixture.origin}/console/login`);
  await page.getByLabel("Email", { exact: true }).waitFor();
  // A password can supersede a pending provider attempt without exchanging it.
  await page.evaluate(() => {
    sessionStorage.setItem("occ.console.signedIn", "provider");
    sessionStorage.setItem(
      "occ.console.providerAttempt",
      JSON.stringify({ route: "google", label: "Google", attemptId: "a".repeat(43) }),
    );
  });
  await page.getByLabel("Email", { exact: true }).fill(fixture.credentials.email);
  await page.getByLabel("Password").fill(fixture.credentials.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/console\/agents/);
  assert.equal(requests.includes("/api/auth/providers/google/result"), false);
  await expectNoText(page, /Could not (?:finish signing|sign) in with Google/, async () => {
    await page.locator(settledView).waitFor();
    await waitForIdleFetches(page);
  });
});

test("Google sign-in accepts only a Google authorization URL and confirms through its own result", async (t) => {
  const fixture = await signInApp(t);
  const { page } = await newPage(t, fixture);
  const requests: string[] = [];
  page.on("request", (request) => requests.push(new URL(request.url()).pathname));
  const attemptId = "b".repeat(43);
  await offerGoogle(page, attemptId);
  await page.route(
    "**/api/auth/providers/google/start",
    (route) =>
      route.fulfill(
        signInReply({
          url: "https://accounts.google.com.example.test/o/oauth2/v2/auth",
          attemptId,
        }),
      ),
    { times: 1 },
  );
  await redirectGoogle(page, fixture);
  await page.goto(`${fixture.origin}/console/login`);
  const google = page.getByRole("button", { name: "Continue with Google" });
  await google.click();
  await page.getByText("Google sign-in is unavailable. Try again or use your password.").waitFor();
  assert.equal(await page.getByRole("button", { name: "Continue with GitHub" }).count(), 0);

  const result = page.waitForResponse(
    (candidate) => new URL(candidate.url()).pathname === "/api/auth/providers/google/result",
  );
  await google.click();
  const refused = await result;
  const submitted: unknown = refused.request().postDataJSON();
  assert.equal(jsonObject(submitted).attemptId, attemptId);
  // The unconfigured controller refuses the result, so this tab adopts no session. The
  // callback already settled the identity, so the refusal does not read as an identity failure.
  // It is the answer for a provider removed after the start: starting again cannot help, so
  // the text does not offer it (finding 2555).
  assert.equal(refused.status(), 403);
  await page.getByText(GOOGLE_PROVIDER_GONE, { exact: true }).waitFor();
  assert.equal(requests.includes("/api/auth/providers/oidc/result"), false);
});

const googleAuthorizationUrl = "https://accounts.google.com/o/oauth2/v2/auth?client_id=fixture";

async function offerGoogle(page: Page, attemptId: string) {
  await page.route("**/api/auth/providers", (route) =>
    route.fulfill(signInReply({ google: true, sessionBinding: true })),
  );
  await page.route("**/api/auth/providers/google/start", (route) =>
    route.fulfill(signInReply({ url: googleAuthorizationUrl, attemptId })),
  );
}

function redirectGoogle(page: Page, fixture: BrowserFixture) {
  return page.route("https://accounts.google.com/**", (route) =>
    route.fulfill({ status: 302, headers: { location: `${fixture.origin}/console/` } }),
  );
}

const GOOGLE_EXCHANGE_REFUSED =
  "Could not finish signing in with Google. The sign-in in this tab did not complete in time, or another sign-in replaced it. Select Continue with Google to start again.";
const GOOGLE_PROVIDER_GONE =
  "Could not finish signing in with Google. Google sign-in is no longer available on this Installation. Use another sign-in method, or ask an Installation administrator.";
const UNTRUSTED_ORIGIN_SIGN_IN =
  "Sign-in was refused because this page was not opened from the console's configured address. Open the console from its configured URL and sign in there. If you did, ask an operator to check the console address setting (OCC_AUTH_BASE_URL) and any proxy in front of it.";

const UNCONFIRMED_PASSWORD_SIGN_IN =
  "Could not confirm whether sign-in completed. Reload the page to check your session before trying your password again.";

for (const [lossPoint, afterHeaders, restart] of [
  ["before response headers", false, false],
  ["after response headers", true, false],
  ["after response headers during provider recovery", true, true],
] satisfies [string, boolean, boolean][]) {
  const advice = restart ? "asks to start again" : "asks to check the session";
  test(`an accepted password sign-in interrupted ${lossPoint} ${advice}`, async (t) => {
    const signInPath = "/api/auth/sign-in/email";
    let observing = false;
    let submissions = 0;
    let acceptedStatus: number | undefined;
    let cookieIssued = false;
    let interruptedReply: ServerResponse | undefined;
    const fixture = await createConsoleAppFixture(t, {
      async onSend(request, reply, payload) {
        if (!observing || request.method !== "POST" || request.url !== signInPath) {
          // Give the before-headers case a fresh connection for its password submission.
          if (!afterHeaders) {
            reply.header("connection", "close");
          }
          return payload;
        }
        submissions += 1;
        if (submissions !== 1) {
          return payload;
        }
        acceptedStatus = reply.statusCode;
        if (acceptedStatus !== 200) {
          return payload;
        }
        const headers: Record<string, string | number | string[] | undefined> = reply.getHeaders();
        cookieIssued = headers["set-cookie"] !== undefined;
        reply.hijack();
        if (afterHeaders) {
          // The Controller accepted the request. Deliver its real headers and a body
          // prefix, then keep the socket open until the browser observes the 200.
          assert.ok(typeof payload === "string", "Expected a serialized Controller response body");
          reply.raw.writeHead(reply.statusCode, {
            ...headers,
            "content-length": Buffer.byteLength(payload),
          });
          reply.raw.write(payload.slice(0, 1));
          interruptedReply = reply.raw;
        } else {
          reply.raw.destroy();
        }
        return payload;
      },
    });
    t.after(() => interruptedReply?.destroy());
    await fixture.bootstrap();
    const { page } = await newPage(t, fixture);
    let browserSubmissions = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === signInPath) {
        browserSubmissions += 1;
      }
    });
    await page.goto(fixture.origin + (restart ? "/console/?authError=google" : "/console/login"));
    await page.getByLabel("Email", { exact: true }).fill(fixture.credentials.email);
    await page.getByLabel("Password").fill(fixture.credentials.password);
    const sessionsBefore = fixture.memoryDatabase.session.length;
    const isSignIn = (event: Request | Response) => new URL(event.url()).pathname === signInPath;
    const observed = afterHeaders
      ? page.waitForResponse(isSignIn)
      : page.waitForEvent("requestfailed", isSignIn);
    observing = true;
    await page.getByRole("button", { name: "Sign in" }).click();
    const result = await observed;
    assert.equal(acceptedStatus, 200, "the real Controller must accept the password");
    assert.equal(cookieIssued, true, "the accepted sign-in must issue a cookie");
    assert.equal(fixture.memoryDatabase.session.length, sessionsBefore + 1);
    const createdSession: unknown = fixture.memoryDatabase.session.at(-1);
    const acceptedUserId = jsonObject(createdSession).userId;
    assert.ok(
      typeof acceptedUserId === "string" && acceptedUserId.length > 0,
      "accepted fixture session must have a nonempty user ID",
    );
    if (afterHeaders) {
      assert.ok("status" in result);
      assert.equal(result.status(), 200);
      assert.ok(Number((await result.allHeaders())["content-length"]) > 1);
      assert.ok(interruptedReply);
      interruptedReply.destroy();
    } else {
      assert.ok("response" in result);
      assert.equal(await result.response(), null);
    }
    const feedback = page.locator('form [role="alert"]');
    await feedback.filter({ hasText: /\S/ }).waitFor();
    assert.equal(browserSubmissions, 1);
    assert.equal(submissions, 1);
    if (restart) {
      assert.equal(
        await feedback.textContent(),
        "Could not confirm whether sign-in completed. Start sign-in again in this tab.",
      );
      // The real cookie arrived, but this tab still cannot inspect it on reload.
      await sessionFor(
        await page.request.get(fixture.origin + "/api/auth/session"),
        fixture.credentials.email,
      );
      const calls = browserCalls(page);
      await page.reload();
      await page.getByText(restartSignIn, { exact: true }).waitFor();
      await page.getByLabel("Email", { exact: true }).waitFor();
      assert.deepEqual(calls, ["GET /api/auth/providers"]);
      assert.equal(submissions, 1);
      await confirmPassword(page, fixture);
      assert.equal(submissions, 2);
      return;
    }
    assert.equal(await feedback.textContent(), UNCONFIRMED_PASSWORD_SIGN_IN);

    const checkingSession = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/auth/session",
    );
    await page.reload();
    const sessionResponse = await checkingSession;
    assert.equal(sessionResponse.status(), 200);
    const body: unknown = await sessionResponse.json();
    const session = jsonObject(body).data;
    if (afterHeaders) {
      const sessionData = session == null ? undefined : jsonObject(session);
      assert.equal(sessionData?.authenticated, true);
      assert.ok(sessionData);
      assert.equal(
        jsonObject(sessionData.user).id,
        acceptedUserId,
        "reload must find the accepted session",
      );
      await page.waitForURL(/\/console\/agents(?:[/?#]|$)/);
    } else {
      assert.equal(session, null, "the browser received no session cookie");
      await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
    }
    assert.equal(browserSubmissions, 1, "checking the session must not resubmit the password");
    assert.equal(submissions, 1, "the Controller must receive only one password submission");
  });
}

// Each failure says what happened and what to do; a rate limit, an outage or the origin
// check never reads as a wrong password or a refused identity (finding 2535).
test("sign-in failures name a rate limit, an outage and the origin check", async (t) => {
  const fixture = await signInApp(t);
  const { page } = await newPage(t, fixture);
  const failure = (
    status: number,
    code: string,
    message: string,
    headers: Record<string, string> = {},
  ) => ({
    status,
    headers,
    contentType: "application/json",
    body: JSON.stringify({ error: { code, message }, meta: { requestId: "browser-sign-in" } }),
  });
  const limited = (seconds: number) =>
    failure(429, "RATE_LIMITED", "Too many attempts.", { "retry-after": String(seconds) });
  const outage = failure(503, "DEPENDENCY_UNAVAILABLE", SIGN_IN_UNAVAILABLE);
  const signIn = async (expected: string) => {
    await page.getByLabel("Email", { exact: true }).fill(fixture.credentials.email);
    // A wrong password: no step may sign in, whatever the API answers.
    await page.getByLabel("Password").fill("not-the-password");
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByText(expected, { exact: true }).waitFor();
  };
  await page.goto(`${fixture.origin}/console/login`);

  const wrongPassword = page.waitForResponse((response) =>
    response.url().endsWith("/api/auth/sign-in/email"),
  );
  const refusedPassword = signIn("Could not sign in. Check your email and password.");
  assert.equal((await wrongPassword).status(), 401);
  await refusedPassword;

  // The real API refuses a sign-in sent from another Origin before it reads the password.
  // The browser keeps its own Origin, so the request is resent from the test with another.
  await page.route("**/api/auth/sign-in/email", async (route) =>
    route.fulfill({
      response: await route.fetch({
        headers: { ...route.request().headers(), origin: "https://elsewhere.example.test" },
      }),
    }),
  );
  const refused = page.waitForResponse((response) =>
    response.url().endsWith("/api/auth/sign-in/email"),
  );
  const signingIn = signIn(UNTRUSTED_ORIGIN_SIGN_IN);
  const answer = await refused;
  assert.equal(answer.status(), 403, await answer.text());
  await signingIn;
  await page.unroute("**/api/auth/sign-in/email");

  for (const [response, expected] of [
    [limited(37), "Too many sign-in attempts. Wait 37 seconds, then try again."],
    [
      failure(429, "RATE_LIMITED", "Too many attempts."),
      "Too many sign-in attempts. Wait a minute, then try again.",
    ],
    [
      outage,
      "Sign-in is temporarily unavailable because a service it depends on did not answer. Try again shortly. If it continues, ask an operator.",
    ],
    [null, UNCONFIRMED_PASSWORD_SIGN_IN],
  ] satisfies [ReturnType<typeof failure> | null, string][]) {
    await page.route("**/api/auth/sign-in/email", (route) =>
      response === null ? route.abort("connectionrefused") : route.fulfill(response),
    );
    await signIn(expected);
    await page.unroute("**/api/auth/sign-in/email");
  }

  // Provider start: a limit waits, and the origin check is not a provider outage.
  await offerGoogle(page, "c".repeat(43));
  const starts = [limited(1), failure(403, "FORBIDDEN", UNTRUSTED_ORIGIN_MESSAGE)];
  await page.route(
    "**/api/auth/providers/google/start",
    (route) => {
      const next = starts.shift();
      assert.ok(next);
      return route.fulfill(next);
    },
    { times: starts.length },
  );
  await redirectGoogle(page, fixture);
  await page.goto(`${fixture.origin}/console/login`);
  const google = page.getByRole("button", { name: "Continue with Google" });
  await google.click();
  await page.getByText("Too many sign-in attempts. Wait 1 second, then try again.").waitFor();
  await google.click();
  await page.getByText(UNTRUSTED_ORIGIN_SIGN_IN, { exact: true }).waitFor();

  // The exchange after the provider's callback: the identity is already settled.
  for (const [response, expected] of [
    [limited(12), "Too many sign-in attempts. Wait 12 seconds, then try again."],
    [
      outage,
      "Could not finish signing in with Google. Sign-in is unavailable right now; try again later.",
    ],
    [failure(403, "FORBIDDEN", UNTRUSTED_ORIGIN_MESSAGE), UNTRUSTED_ORIGIN_SIGN_IN],
  ] satisfies [ReturnType<typeof failure> | null, string][]) {
    await page.route("**/api/auth/providers/google/result", (route) => route.fulfill(response));
    await google.click();
    await page.getByText(expected, { exact: true }).waitFor();
    await page.unroute("**/api/auth/providers/google/result");
  }
});

test("OIDC sign-in uses the discovered label and accepts only the discovered endpoint", async (t) => {
  const fixture = await signInApp(t);
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const requests: string[] = [];
  page.on("request", (request) => requests.push(new URL(request.url()).pathname));
  const endpoint = "https://sso.example.test/realms/acme/protocol/openid-connect/auth";
  let discovery = {
    password: true,
    google: false,
    oidc: true,
    oidcSignIn: { label: "Acme SSO", authorizationUrl: endpoint },
    sessionBinding: true,
  };
  // This controller has no OIDC configuration; discovery and start are modelled here.
  await page.route("**/api/auth/providers", (route) => route.fulfill(signInReply(discovery)));
  const attemptId = "c".repeat(43);
  const starts = [
    "https://sso.example.test/realms/other/protocol/openid-connect/auth",
    `${endpoint}?client_id=fixture&state=s`,
  ];
  await page.route("**/api/auth/providers/oidc/start", (route) =>
    route.fulfill(signInReply({ url: starts.shift(), attemptId })),
  );
  // Models the IdP redirecting back to Console after the callback set its cookies.
  await page.route("https://sso.example.test/**", (route) =>
    route.fulfill({ status: 302, headers: { location: `${fixture.origin}/console/` } }),
  );
  await page.goto(`${fixture.origin}/console/login`);
  const oidc = page.getByRole("button", { name: "Continue with Acme SSO" });
  await oidc.click();
  await page
    .getByText("Acme SSO sign-in is unavailable. Try again or use your password.")
    .waitFor();
  assert.equal(await page.getByRole("button", { name: "Continue with Google" }).count(), 0);

  const result = page.waitForResponse(
    (candidate) => new URL(candidate.url()).pathname === "/api/auth/providers/oidc/result",
  );
  await oidc.click();
  const refused = await result;
  const submitted: unknown = refused.request().postDataJSON();
  assert.equal(jsonObject(submitted).attemptId, attemptId);
  assert.equal(refused.status(), 403);
  await page
    .getByText(
      "Could not finish signing in with Acme SSO. Acme SSO sign-in is no longer available on this Installation. Use another sign-in method, or ask an Installation administrator.",
      { exact: true },
    )
    .waitFor();
  assert.equal(requests.includes("/api/auth/providers/google/result"), false);

  // Discard an insecure endpoint without overriding the server's password policy.
  discovery = {
    ...discovery,
    password: false,
    oidcSignIn: { label: "Acme SSO", authorizationUrl: "http://sso.example.test/auth" },
  };
  const discovered = responseTo(page, "GET", `${fixture.origin}/api/auth/providers`);
  await page.goto(`${fixture.origin}/console/login`);
  assert.equal((await discovered).status(), 200);
  await waitForIdleFetches(page);
  assert.equal(await page.getByRole("button", { name: "Continue with Acme SSO" }).count(), 0);
  assert.equal(await page.getByLabel("Password").isVisible(), false);
  await page
    .getByText("External sign-in is unavailable. Ask an Installation administrator for help.")
    .waitFor();
  await page.getByRole("button", { name: "Recovery sign-in" }).click();
  await page.getByText("Use the recovery account's email.", { exact: true }).waitFor();
  await confirmPassword(page, fixture);
});

type BrowserFixture = Pick<
  Awaited<ReturnType<typeof createConsoleAppFixture>>,
  "origin" | "credentials"
>;

function browserCalls(page: Page) {
  const calls: string[] = [];
  page.on("request", (request) => {
    if (request.resourceType() === "fetch") {
      calls.push(request.method() + " " + new URL(request.url()).pathname);
    }
  });
  return calls;
}

function nextAdmission(page: Page) {
  return page.waitForResponse((response) =>
    ["/api/auth/providers", "/api/auth/session"].includes(new URL(response.url()).pathname),
  );
}

async function expectDiscovery(page: Page, response: Response, siblingEmail: string) {
  if (new URL(response.url()).pathname === "/api/auth/session") {
    await sessionFor(response, siblingEmail);
    await page.locator(".account-toggle").filter({ hasText: siblingEmail }).waitFor();
    assert.fail("The refused tab opened the sibling account.");
  }
  assert.equal(new URL(response.url()).pathname, "/api/auth/providers");
  assert.equal(response.status(), 200);
  assert.equal(await page.locator(".account-toggle").count(), 0);
}

function denyTabReads(query: string | null) {
  if (query && !location.search.includes(query)) {
    return;
  }
  const read = Storage.prototype.getItem;
  Storage.prototype.getItem = function (this: Storage, key: string) {
    if (this === sessionStorage) {
      throw new DOMException("Storage blocked", "SecurityError");
    }
    return read.call(this, key);
  };
}

function blockTabReads(page: Page) {
  return page.addInitScript(denyTabReads, null);
}

// Only the callback document loses writes. Removal still works and Back can
// still read the tab state. Reloading first would let a repaired store hide a bug.
function blockCallbackWrites(page: Page) {
  return page.addInitScript(() => {
    if (!location.search.includes("block-writes")) {
      return;
    }
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
      if (this === sessionStorage) {
        throw new DOMException("Storage full", "QuotaExceededError");
      }
      save.call(this, key, value);
    };
  });
}

async function sessionFor(response: Response | APIResponse, email: string) {
  assert.equal(response.status(), 200);
  const body: unknown = await response.json();
  const session = jsonObject(jsonObject(body).data);
  assert.equal(session.authenticated, true);
  assert.equal(jsonObject(session.user).email, email);
  const key = session.sessionKey;
  assert.ok(typeof key === "string" && key.length > 0);
  return key;
}

async function submitPassword(page: Page, fixture: BrowserFixture) {
  await page.getByLabel("Email", { exact: true }).fill(fixture.credentials.email.toUpperCase());
  await page.getByLabel("Password").fill(fixture.credentials.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

async function confirmPassword(page: Page, fixture: BrowserFixture) {
  const session = responseTo(page, "GET", fixture.origin + "/api/auth/session");
  await submitPassword(page, fixture);
  const key = await sessionFor(await session, fixture.credentials.email);
  await page.locator(settledView).waitFor();
  await page.locator(".account-toggle").filter({ hasText: fixture.credentials.email }).waitFor();
  return key;
}

const partnerProvider = {
  key: "partner",
  route: "oidc/partner",
  label: "Partner SSO",
  authorizationUrl: "https://partner.example.test/oauth2/authorize",
};

// The provider redirect and result are simulated. Let the real Controller issue
// the cookie and key so session and destination reads check the actual binding.
async function issueBrowserSession(
  page: Page,
  fixture: BrowserFixture,
  credentials = fixture.credentials,
) {
  const signedIn = await page.request.post(fixture.origin + "/api/auth/sign-in/email", {
    headers: { origin: fixture.origin },
    data: { email: credentials.email, password: credentials.password },
  });
  assert.equal(signedIn.status(), 200);
  return sessionFor(
    await page.request.get(fixture.origin + "/api/auth/session"),
    credentials.email,
  );
}

async function modelProviderReturn(
  page: Page,
  fixture: BrowserFixture,
  authorizationUrl: string,
  resultPath: string,
  attemptId: string,
) {
  let sessionKey: string | undefined;
  await page.route(`${new URL(authorizationUrl).origin}/**`, async (route) => {
    assert.equal(route.request().url(), authorizationUrl);
    sessionKey = await issueBrowserSession(page, fixture);
    await route.fulfill({ status: 302, headers: { location: `${fixture.origin}/console/` } });
  });
  await page.route(
    `${fixture.origin}${resultPath}`,
    async (route) => {
      assert.equal(route.request().method(), "POST");
      assert.deepEqual(route.request().postDataJSON(), { attemptId });
      assert.ok(sessionKey);
      await route.fulfill(signInReply({ sessionKey }));
    },
    { times: 1 },
  );
}

test("multi-provider OIDC preserves discovery order, checks the redirect and confirms the named destination", async (t) => {
  const { fixture, namespace } = await signInNamespace(t, "Partner workflow");
  const agent = namedResource(await fixture.createAgent(namespace.id, "Partner Agent"));
  const { page } = await newPage(t, fixture, {
    context: { viewport: { width: 390, height: 844 } },
  });
  const requests = apiRequests(page, fixture.origin);
  const corp = {
    key: "corp",
    route: "oidc",
    label: "W".repeat(40),
    authorizationUrl: "https://corp.example.test/oauth2/authorize",
  };
  await page.route("**/api/auth/providers", (route) =>
    route.fulfill(
      signInReply({
        google: false,
        oidc: true,
        oidcSignIn: { label: corp.label, authorizationUrl: corp.authorizationUrl },
        oidcProviders: [
          { ...partnerProvider, authorizationUrl: "http://insecure.example.test/authorize" },
          { ...partnerProvider, label: " " },
          { ...partnerProvider, label: "Invalid\nlabel" },
          partnerProvider,
          { ...partnerProvider, label: "Duplicate" },
          { ...corp, key: "wrong", route: "oidc/other" },
          corp,
        ],
        password: true,
        sessionBinding: true,
      }),
    ),
  );
  const attemptId = "p".repeat(43);
  const authorizationUrl = `${partnerProvider.authorizationUrl}?client_id=partner&state=s`;
  const starts = [
    `${corp.authorizationUrl}?client_id=wrong-provider`,
    authorizationUrl,
    authorizationUrl,
  ];
  await page.route("**/api/auth/providers/oidc/partner/start", (route) =>
    route.fulfill(signInReply({ url: starts.shift(), attemptId })),
  );
  const wrongProvider: string[] = [];
  await page.route("https://corp.example.test/**", (route) => {
    wrongProvider.push(route.request().url());
    return route.abort();
  });
  await modelProviderReturn(
    page,
    fixture,
    authorizationUrl,
    "/api/auth/providers/oidc/partner/result",
    attemptId,
  );

  const destination = `${fixture.origin}/console/agents/${agent.id}?namespace=${namespace.id}&tab=credentials`;
  await page.goto(destination);
  const partner = page.getByRole("button", { name: "Continue with Partner SSO", exact: true });
  await partner.waitFor();
  assert.deepEqual(await page.locator(".auth-providers button").allTextContents(), [
    "Continue with Partner SSO",
    `Continue with ${corp.label}`,
  ]);
  const longest = page.getByRole("button", { name: `Continue with ${corp.label}`, exact: true });
  assert.ok(
    await longest.evaluate((button) => button.scrollWidth <= button.clientWidth),
    "the full provider label fits on a phone",
  );
  await partner.click();
  await page
    .getByText("Partner SSO sign-in is unavailable. Try again or use your password.", {
      exact: true,
    })
    .waitFor();
  assert.deepEqual(wrongProvider, []);

  // If tab storage fills up, leaving would lose the only proof of which attempt to confirm.
  await page.evaluate(() => {
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
      if (this === sessionStorage && key === "occ.console.providerAttempt") {
        Storage.prototype.setItem = save;
        throw new DOMException("Storage full", "QuotaExceededError");
      }
      save.call(this, key, value);
    };
  });
  await partner.click();
  await page
    .getByText(
      "This tab could not save the sign-in attempt. Check your browser's site storage and try again.",
    )
    .waitFor();

  const confirmedSession = responseTo(page, "GET", `${fixture.origin}/api/auth/session`);
  await partner.click();
  const session = await confirmedSession;
  const key = await sessionFor(session, fixture.credentials.email);
  assert.ok(
    session.request().headers()["x-occ-session-key"] === key,
    "pin the result before reading the shared session",
  );
  await page.waitForURL(destination);
  await page.getByRole("heading", { name: "Partner Agent", exact: true }).waitFor();
  assert.equal(
    await page.getByRole("tab", { name: "Credentials", exact: true }).getAttribute("aria-selected"),
    "true",
  );
  assert.deepEqual(
    writeRequests(requests)
      .filter(({ path }) => path.startsWith("/api/auth/providers/"))
      .map(({ path }) => path),
    [
      "/api/auth/providers/oidc/partner/start",
      "/api/auth/providers/oidc/partner/start",
      "/api/auth/providers/oidc/partner/start",
      "/api/auth/providers/oidc/partner/result",
    ],
  );
});

async function sharedBrowser(t: TestContext) {
  const { fixture, namespace } = await signInNamespace(t, "Shared browser");
  const agent = namedResource(await fixture.createAgent(namespace.id, "Sibling Agent"));
  const member = await fixture.createNamespaceMember("sibling", namespace.id, AGENT_READ);
  const { page } = await newPage(t, fixture);
  const sibling = await page.context().newPage();
  return { fixture, namespace, agent, member, page, sibling };
}

function offerPartner(page: Page, password = true, label = () => partnerProvider.label) {
  return page.route("**/api/auth/providers", (route) =>
    route.fulfill(
      signInReply({
        google: false,
        oidc: false,
        oidcProviders: [{ ...partnerProvider, label: label() }],
        password,
        sessionBinding: true,
      }),
    ),
  );
}

test("a recognized callback without a record refuses the shared session before any private read", async (t) => {
  const { fixture, namespace, agent, member, page, sibling } = await sharedBrowser(t);
  await offerPartner(page);
  // An invalid route is an ordinary visit. Prime only the display label.
  await page.goto(fixture.origin + "/console/?authError=oidc/../bad&authReason=account-disabled");
  await page.getByRole("button", { name: "Continue with Partner SSO" }).waitFor();
  assert.equal(await page.getByText(/Could not sign in|disabled|single sign-on/).count(), 0);
  await loginThroughForm(sibling, fixture, "/console/agents", member.credentials);
  const privateAgent = sibling.getByRole("link", { name: agent.name, exact: true });
  await privateAgent.waitFor();
  const calls = browserCalls(page);
  const first = nextAdmission(page);
  await page.goto(
    fixture.origin + "/console/?authError=oidc/partner#native-agent=" + "a".repeat(32),
  );
  await expectDiscovery(page, await first, member.credentials.email);
  await page
    .getByText("Could not sign in with Partner SSO. Try again or use your password.", {
      exact: true,
    })
    .waitFor();
  assert.equal(page.url(), fixture.origin + "/console/login");
  await page.reload();
  await page.getByText(restartSignIn, { exact: true }).waitFor();
  await page.getByLabel("Email", { exact: true }).waitFor();
  assert.deepEqual(calls, ["GET /api/auth/providers", "GET /api/auth/providers"]);

  await offerPartner(page, false);
  await page.goto(
    fixture.origin + "/console/?authError=oidc/partner#native-agent=" + "a".repeat(32),
  );
  await page
    .getByText(
      "Could not sign in with Partner SSO. Try again, or ask an Installation administrator to attach your Partner SSO identity to your account.",
      { exact: true },
    )
    .waitFor();
  assert.equal(await page.getByLabel("Password").isVisible(), false);
  await offerPartner(page);

  // An unrelated invalid query in a different tab still allows ordinary admission.
  const ordinary = responseTo(sibling, "GET", fixture.origin + "/api/auth/session");
  await sibling.goto(
    fixture.origin + "/console/?authError=oidc/../bad&authReason=account-disabled",
  );
  await sessionFor(await ordinary, member.credentials.email);
  await privateAgent.waitFor();

  // Recover immediately. A reload would hide a fragment kept in the form closure.
  await page.getByRole("button", { name: "Recovery sign-in" }).click();
  await confirmPassword(page, fixture);
  assert.equal(
    calls.some((call) => call.includes("/native-admin/return/")),
    false,
  );

  // Retry must remember a fresh link even after the Console scrubs the key.
  const key = "b".repeat(32);
  const lookup = fixture.origin + "/native-admin/return/" + key;
  let lookupKey: string | undefined;
  await page.route(lookup, (route) => {
    lookupKey = route.request().headers()["x-occ-session-key"];
    return route.fulfill(signInReply({ namespaceId: namespace.id, agentId: agent.id }));
  });
  const sessionUrl = fixture.origin + "/api/auth/session";
  await page.route(sessionUrl, (route) => route.fulfill({ status: 503 }), { times: 1 });
  const failed = responseTo(page, "GET", sessionUrl);
  await page.goto(fixture.origin + "/console/#native-agent=" + key);
  assert.equal((await failed).status(), 503);
  await page.getByText("Session unavailable", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, "");
  calls.length = 0;
  await page.evaluate(denyTabReads, null);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await page.getByLabel("Email", { exact: true }).waitFor();
  assert.equal(page.url(), fixture.origin + "/console/login");
  assert.deepEqual(calls, ["GET /api/auth/providers"]);
  const sessionKey = await confirmPassword(page, fixture);
  assert.deepEqual(
    calls.filter((call) => call.includes("/native-admin/return/")),
    ["GET /native-admin/return/" + key],
  );
  assert.ok(lookupKey === sessionKey, "resolve the new link with the confirmed session");
  assert.equal(
    page.url(),
    `${fixture.origin}/console/agents/${agent.id}?namespace=${namespace.id}`,
  );
  await page.getByRole("heading", { name: agent.name, exact: true }).waitFor();
});

const restartSignIn = "Could not confirm sign-in in this tab. Start sign-in again.";

for (const outcome of [
  "matching refusal",
  "unrelated refusal",
  "replaced session",
  "reload during exchange",
  "reload after session failure",
] as const) {
  test(`a named sign-in never adopts another tab's cookie (${outcome})`, async (t) => {
    const { fixture, namespace, agent, member, page, sibling } = await sharedBrowser(t);
    const calls = browserCalls(page);
    const attemptId = "p".repeat(43);
    let label = partnerProvider.label;
    await offerPartner(page, false, () => label);
    await page.route("**/api/auth/providers/oidc/partner/start", (route) =>
      route.fulfill(signInReply({ url: partnerProvider.authorizationUrl, attemptId })),
    );
    // Model the provider and callback redirect. The error carries a route but no
    // attempt identifier. Another provider's reason must not describe this account.
    const callback = new URL("/console/", fixture.origin);
    const exchanging = outcome !== "matching refusal" && outcome !== "unrelated refusal";
    if (!exchanging) {
      const route = outcome === "matching refusal" ? "oidc/partner" : "oidc/other";
      callback.search = `?authError=${route}&authReason=account-disabled`;
      if (outcome === "unrelated refusal") {
        callback.searchParams.set("block-writes", "1");
        await blockCallbackWrites(page);
      }
    }
    await page.route(partnerProvider.authorizationUrl, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<a href="${callback.href}">Return to Console</a>`,
      }),
    );
    // Losing the optional label cache must not change the selected attempt's label.
    await page.addInitScript(() => {
      if (location.search.includes("authError=")) {
        sessionStorage.removeItem("occ.console.oidcLabels");
      }
    });
    await page.goto(`${fixture.origin}/console/#native-agent=${"a".repeat(32)}`);
    const recovery = page.getByRole("button", { name: "Recovery sign-in", exact: true });
    const start = page.getByRole("button", { name: "Continue with Partner SSO" });
    await start.waitFor();
    assert.equal(await recovery.isVisible(), true);
    assert.equal(await page.locator("#username-hint").isVisible(), false);
    assert.equal(await page.getByLabel("Password").isVisible(), false);
    await start.click();
    const back = page.getByRole("link", { name: "Return to Console" });
    await back.waitFor();

    // Keep the sibling's form open. In the success race, replace the cookie
    // after the result request starts but before the tab gets its original key.
    await sibling.goto(`${fixture.origin}/console/agents?namespace=${namespace.id}`);
    await sibling.getByLabel("Email", { exact: true }).fill(member.credentials.email);
    await sibling.getByLabel("Password").fill(member.credentials.password);
    const replacedKey = exchanging ? await issueBrowserSession(page, fixture) : null;
    const result = replacedKey
      ? await holdRequests(t, page, "**/api/auth/providers/oidc/partner/result", {
          method: "POST",
          once: true,
          fulfill: signInReply({ sessionKey: replacedKey }),
        })
      : null;
    label = "Renamed SSO";
    calls.length = 0;
    const admission = nextAdmission(page);
    if (result) {
      const exchange = page.waitForRequest(
        fixture.origin + "/api/auth/providers/oidc/partner/result",
      );
      await back.click();
      await result.requested;
      assert.deepEqual((await exchange).postDataJSON(), { attemptId });
    }
    await sibling.getByRole("button", { name: "Sign in", exact: true }).click();
    const siblingAgent = sibling.getByRole("link", { name: agent.name, exact: true });
    await siblingAgent.waitFor();
    if (result) {
      // Reload before a result can reach the tab. A guard set only on refusal is too late.
      if (outcome === "reload during exchange") {
        await page.reload();
      } else if (outcome === "reload after session failure") {
        await page.route("**/api/auth/session", (route) => route.fulfill({ status: 503 }), {
          times: 1,
        });
      }
      result.release();
    } else {
      await back.click();
    }
    const first = await admission;
    const checkedSession =
      outcome === "replaced session" || outcome === "reload after session failure";
    if (checkedSession) {
      assert.equal(new URL(first.url()).pathname, "/api/auth/session");
      assert.ok(
        first.request().headers()["x-occ-session-key"] === replacedKey,
        "use the original session key",
      );
      if (outcome === "reload after session failure") {
        assert.equal(first.status(), 503);
        await page.getByText("Session unavailable", { exact: true }).waitFor();
        await page.reload();
      } else {
        assert.equal(first.status(), 401);
      }
    } else {
      await expectDiscovery(page, first, member.credentials.email);
    }
    await page.getByRole("button", { name: "Continue with Renamed SSO" }).waitFor();
    const expected =
      outcome === "matching refusal"
        ? "Your account is disabled, so you cannot sign in with Partner SSO. Ask an Installation administrator to enable it."
        : restartSignIn;
    await page.getByText(expected, { exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, "/console/login");
    assert.equal(new URL(page.url()).search, "");
    if (outcome === "unrelated refusal") {
      // The callback entry alone can remember a refusal in its fragment. Go
      // through the provider to the originating login before reloading either.
      assert.equal(new URL(page.url()).hash, "#restart-sign-in");
      await page.goBack();
      await back.waitFor();
      const original = nextAdmission(page);
      await page.goBack();
      await expectDiscovery(page, await original, member.credentials.email);
      await page.getByText(restartSignIn, { exact: true }).waitFor();
    }
    await page.reload();
    await page.getByText(restartSignIn, { exact: true }).waitFor();
    await page.getByRole("button", { name: "Continue with Renamed SSO" }).waitFor();
    assert.deepEqual(calls, [
      ...(exchanging ? ["POST /api/auth/providers/oidc/partner/result"] : []),
      ...(checkedSession ? ["GET /api/auth/session"] : []),
      "GET /api/auth/providers",
      ...(outcome === "unrelated refusal" ? ["GET /api/auth/providers"] : []),
      "GET /api/auth/providers",
    ]);
    // A refusal must leave the sibling's real session usable.
    await sessionFor(
      await sibling.request.get(fixture.origin + "/api/auth/session"),
      member.credentials.email,
    );
    if (outcome === "unrelated refusal") {
      await sibling.reload();
      await siblingAgent.waitFor();
      await recovery.click();
      await confirmPassword(page, fixture);
      await page.getByRole("link", { name: agent.name, exact: true }).waitFor();
      assert.equal(
        calls.some((call) => call.includes("/native-admin/return/")),
        false,
      );
    }
  });
}

test("obsolete, conflicting or malformed returns cannot open the shared session", async (t) => {
  const fixture = await signInApp(t);
  const { page } = await newPage(t, fixture);
  await page.goto(fixture.origin + "/api/auth/providers");
  await issueBrowserSession(page, fixture);
  const attemptId = "a".repeat(43);
  const attempt = { route: "google", label: "Google", attemptId };
  const pending = { signedIn: "provider", providerAttempt: JSON.stringify(attempt) };
  const cases: [Record<string, string>, string][] = [
    [{ googleAttempt: attemptId }, ""],
    [{ oidcAttempt: attemptId }, ""],
    [{ ...pending, googleAttempt: attemptId }, "?authError=google"],
    [{ ...pending, providerAttempt: "{broken" }, ""],
    [
      {
        ...pending,
        providerAttempt: JSON.stringify({ ...attempt, route: "oidc/partner", label: " " }),
      },
      "",
    ],
    [{ ...pending, providerAttempt: JSON.stringify({ provider: "google", attemptId }) }, ""],
    [{ providerAttempt: pending.providerAttempt }, ""],
    [{ loginIntent: JSON.stringify({ attemptId }) }, ""],
    [{ ...pending, loginIntent: JSON.stringify({ attemptId: "b".repeat(43) }) }, ""],
    [pending, "?unexpected=discard-me"],
    [pending, "?authError=google&authError=oidc"],
    [{}, "?authError=invalid&authError=google"],
    [{}, "?authError=google&authReason=account-disabled&authReason=unavailable"],
  ];
  const calls = browserCalls(page);
  for (const [records, query] of cases) {
    await page.evaluate((entries) => {
      sessionStorage.removeItem("occ.console.signedIn");
      for (const [key, value] of entries) {
        sessionStorage.setItem("occ.console." + key, value);
      }
    }, Object.entries(records));
    calls.length = 0;
    await page.goto(fixture.origin + "/console/" + query);
    await page.getByText(restartSignIn, { exact: true }).waitFor();
    await page.getByLabel("Email", { exact: true }).waitFor();
    assert.equal(page.url(), fixture.origin + "/console/login");
    assert.deepEqual(calls, ["GET /api/auth/providers"]);
    assert.equal(
      await page.evaluate(() =>
        ["providerAttempt", "externalAttempt", "googleAttempt", "oidcAttempt", "loginIntent"].every(
          (key) => sessionStorage.getItem("occ.console." + key) === null,
        ),
      ),
      true,
    );
  }

  // An old tab has no separate guard. Even when removal works, losing the
  // only record during the callback would let Back accept the shared cookie.
  await page.evaluate(() => {
    sessionStorage.removeItem("occ.console.signedIn");
    sessionStorage.setItem("occ.console.externalAttempt", "old-attempt");
  });
  await blockCallbackWrites(page);
  await page.addInitScript(denyTabReads, "block-reads");
  await offerPartner(page);
  await page.route("**/api/auth/providers/oidc/partner/start", (route) =>
    route.fulfill(signInReply({ url: partnerProvider.authorizationUrl, attemptId })),
  );
  calls.length = 0;
  await page.goto(fixture.origin + "/console/?authError=google&block-writes=1&block-reads=1");
  await page.getByLabel("Email", { exact: true }).waitFor();
  // A second failed start must not erase the old record either.
  await page.getByRole("button", { name: "Continue with Partner SSO" }).click();
  await page.getByText(/This tab could not save the sign-in attempt/).waitFor();
  const back = nextAdmission(page);
  await page.goBack();
  await expectDiscovery(page, await back, fixture.credentials.email);
  await page.getByText(restartSignIn, { exact: true }).waitFor();
  assert.deepEqual(calls, [
    "GET /api/auth/providers",
    "POST /api/auth/providers/oidc/partner/start",
    "GET /api/auth/providers",
  ]);

  // The current proof is one-use even if the callback cannot read the tab.
  // Visiting the bare root after storage recovers must not exchange it.
  await page.evaluate((record) => {
    sessionStorage.setItem("occ.console.signedIn", "provider");
    sessionStorage.setItem("occ.console.providerAttempt", record);
  }, JSON.stringify(attempt));
  calls.length = 0;
  await page.goto(fixture.origin + "/console/?authError=google&block-writes=1&block-reads=1");
  await page.getByLabel("Email", { exact: true }).waitFor();
  await page.goto(fixture.origin + "/console/");
  await page.getByLabel("Email", { exact: true }).waitFor();
  assert.deepEqual(calls, ["GET /api/auth/providers", "GET /api/auth/providers"]);

  // No pre-existing proof protects an unsolicited callback when writes fail.
  // Its scrubbed login entry must still refuse the shared cookie on reload.
  await page.evaluate(() => sessionStorage.removeItem("occ.console.signedIn"));
  calls.length = 0;
  await page.goto(fixture.origin + "/console/?authError=google&block-writes=1");
  await page.getByLabel("Email", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).search, "");
  await page.reload();
  await page.getByText(restartSignIn, { exact: true }).waitFor();
  await page.getByLabel("Email", { exact: true }).waitFor();
  assert.deepEqual(calls, ["GET /api/auth/providers", "GET /api/auth/providers"]);
  await confirmPassword(page, fixture);
});

test("blocked tab reads keep a new Agent through password Retry and discard a callback fragment", async (t) => {
  const { fixture, namespace } = await signInNamespace(t, "Storage recovery");
  const agent = namedResource(await fixture.createAgent(namespace.id, "Requested Agent"));
  const other = namedResource(await fixture.createNamespace("Zulu workspace", { ready: true }));
  const next = namedResource(await fixture.createAgent(other.id, "Other Agent"));
  const { page } = await newPage(t, fixture);
  await offerPartner(page);
  await page.route("**/api/auth/providers/oidc/partner/start", (route) =>
    route.fulfill(
      signInReply({ url: partnerProvider.authorizationUrl, attemptId: "p".repeat(43) }),
    ),
  );
  await page.route(partnerProvider.authorizationUrl, (route) => route.abort());
  await blockTabReads(page);
  const calls = browserCalls(page);
  const destination = `${fixture.origin}/console/agents/${agent.id}?namespace=${namespace.id}&tab=credentials`;
  await page.goto(destination + "&discard=unused");
  await page.getByLabel("Email", { exact: true }).waitFor();
  assert.deepEqual(calls, ["GET /api/auth/providers"]);
  const sessionUrl = fixture.origin + "/api/auth/session";
  await page.route(sessionUrl, (route) => route.fulfill({ status: 503 }), { times: 1 });
  const failed = responseTo(page, "GET", sessionUrl);
  await submitPassword(page, fixture);
  assert.equal((await failed).status(), 503);
  await page.getByText("Session unavailable", { exact: true }).waitFor();
  const retry = responseTo(page, "GET", sessionUrl);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await sessionFor(await retry, fixture.credentials.email);
  await page.locator(settledView).waitFor();
  assert.equal(page.url(), destination);
  await page.getByRole("heading", { name: agent.name, exact: true }).waitFor();
  assert.equal(calls.filter((call) => call === "POST /api/auth/sign-in/email").length, 1);

  calls.length = 0;
  await page.goto(fixture.origin + "/console/?authError=google#native-agent=" + "a".repeat(32));
  await page.getByLabel("Email", { exact: true }).waitFor();
  assert.deepEqual(calls, ["GET /api/auth/providers"]);
  // A write can succeed while reads remain blocked. Do not leave for a
  // provider when this tab cannot consume the record on its return.
  await page.getByRole("button", { name: "Continue with Partner SSO" }).click();
  await page.getByText(/could not save the sign-in attempt/).waitFor();
  await confirmPassword(page, fixture);
  await page.getByRole("link", { name: agent.name, exact: true }).waitFor();
  assert.equal(new URL(page.url()).pathname, "/console/agents");
  assert.equal(
    calls.some((call) => call.includes("/native-admin/return/")),
    false,
  );

  // A new root link can select a different Namespace even while tab reads fail.
  await page.goto(fixture.origin + "/console/?namespace=" + other.id);
  await confirmPassword(page, fixture);
  assert.equal(
    page.url(),
    fixture.origin + "/console/agents?namespace=" + other.id,
    "keep the Namespace from the new root link",
  );
  await page.getByRole("link", { name: next.name, exact: true }).waitFor();
});

test("keyless password recovery refuses a different account and rejects malformed supplied keys", async (t) => {
  const { fixture, namespace } = await signInNamespace(t, "Password recovery");
  const member = await fixture.createNamespaceMember("other", namespace.id, AGENT_READ);
  const { page } = await newPage(t, fixture);
  await page.goto(fixture.origin + "/console/?authError=google");
  await page.getByLabel("Email", { exact: true }).waitFor();
  const calls = browserCalls(page);
  const passwordPath = fixture.origin + "/api/auth/sign-in/email";
  const sessionUrl = fixture.origin + "/api/auth/session";
  await page.route(
    passwordPath,
    async (route) => {
      const actual = await route.fetch();
      assert.equal(actual.status(), 200);
      const body: unknown = await actual.json();
      assert.deepEqual(jsonObject(body).data, { authenticated: true });
      // Model a replacement after the real cookie arrived but before the body
      // reaches the Console. Do not replay Set-Cookie with the delayed body.
      await issueBrowserSession(page, fixture, member.credentials);
      await route.fulfill({ json: body });
    },
    { times: 1 },
  );
  const replaced = responseTo(page, "GET", sessionUrl);
  await submitPassword(page, fixture);
  await sessionFor(await replaced, member.credentials.email);
  await page.getByText(restartSignIn, { exact: true }).waitFor();
  await page.getByLabel("Email", { exact: true }).waitFor();
  assert.deepEqual(calls, [
    "POST /api/auth/sign-in/email",
    "GET /api/auth/session",
    "GET /api/auth/providers",
  ]);

  for (const sessionKey of [null, " ", "malformed"]) {
    calls.length = 0;
    await page.route(
      passwordPath,
      (route) => route.fulfill(signInReply({ authenticated: true, sessionKey })),
      { times: 1 },
    );
    const login = responseTo(page, "GET", fixture.origin + "/api/auth/providers");
    await submitPassword(page, fixture);
    assert.equal((await login).status(), 200);
    await page.getByText(restartSignIn, { exact: true }).waitFor();
    await page.getByLabel("Email", { exact: true }).waitFor();
    assert.deepEqual(calls, ["POST /api/auth/sign-in/email", "GET /api/auth/providers"]);
  }
  // Model the guarded reply using the key from the real password session.
  await page.route(
    passwordPath,
    async (route) => {
      const actual = await route.fetch();
      assert.equal(actual.status(), 200);
      const sessionKey = await sessionFor(
        await page.request.get(sessionUrl),
        fixture.credentials.email,
      );
      await route.fulfill(signInReply({ authenticated: true, sessionKey }));
    },
    { times: 1 },
  );
  const pinned = responseTo(page, "GET", sessionUrl);
  const confirmed = await confirmPassword(page, fixture);
  assert.ok((await pinned).request().headers()["x-occ-session-key"] === confirmed);
});

test("a fresh provider sign-in restores a new link only after a pinned Retry", async (t) => {
  const { fixture, namespace } = await signInNamespace(t, "New destination");
  const agent = namedResource(await fixture.createAgent(namespace.id, "New destination Agent"));
  const { page } = await newPage(t, fixture);
  const attemptId = "n".repeat(43);
  const resultPath = "/api/auth/providers/oidc/partner/result";
  await offerPartner(page);
  const attempts = ["a".repeat(43), attemptId];
  await page.route("**/api/auth/providers/oidc/partner/start", (route) =>
    route.fulfill(
      signInReply({ url: partnerProvider.authorizationUrl, attemptId: attempts.shift() }),
    ),
  );
  const destination = fixture.origin + "/console/agents/" + agent.id + "?namespace=" + namespace.id;
  const button = page.getByRole("button", { name: "Continue with Partner SSO" });
  // Leave an unfinished attempt behind, then open an independent protected link.
  await page.route(
    partnerProvider.authorizationUrl,
    (route) => route.fulfill({ contentType: "text/html", body: "Waiting for sign-in" }),
    { times: 1 },
  );
  await page.goto(fixture.origin + "/console/?authError=google");
  await button.click();
  await page.getByText("Waiting for sign-in").waitFor();
  await modelProviderReturn(page, fixture, partnerProvider.authorizationUrl, resultPath, attemptId);
  const calls = browserCalls(page);
  await page.goto(destination);
  await button.waitFor();
  assert.deepEqual(calls, ["GET /api/auth/providers"]);
  const sessionUrl = fixture.origin + "/api/auth/session";
  await page.route(sessionUrl, (route) => route.fulfill({ status: 503 }), { times: 1 });
  const result = responseTo(page, "POST", fixture.origin + resultPath);
  const first = responseTo(page, "GET", sessionUrl);
  await button.click();
  const exchanged = await result;
  assert.equal(exchanged.status(), 200);
  const body: unknown = await exchanged.json();
  const key = jsonObject(jsonObject(body).data).sessionKey;
  assert.ok(typeof key === "string" && key.length > 0);
  const failed = await first;
  assert.equal(failed.status(), 503);
  assert.ok(failed.request().headers()["x-occ-session-key"] === key);
  await page.getByText("Session unavailable", { exact: true }).waitFor();
  const retry = responseTo(page, "GET", sessionUrl);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  const confirmed = await retry;
  assert.ok(confirmed.request().headers()["x-occ-session-key"] === key);
  assert.ok((await sessionFor(confirmed, fixture.credentials.email)) === key);
  const heading = page.getByRole("heading", { name: agent.name, exact: true });
  await page.locator(settledView).waitFor();
  assert.equal(page.url(), destination);
  await heading.waitFor();
  assert.equal(calls.filter((call) => call === "POST " + resultPath).length, 1);
  // Only a confirmed fresh sign-in releases the tab for ordinary visits.
  const reopened = responseTo(page, "GET", sessionUrl);
  await page.reload();
  await sessionFor(await reopened, fixture.credentials.email);
  await heading.waitFor();
});

test("unknown provider callback reasons keep the generic refusal", async (t) => {
  const fixture = await signInApp(t);
  const { page } = await newPage(t, fixture);
  let password = true;
  await page.route("**/api/auth/providers", (route) =>
    route.fulfill({ json: { data: { google: true, password, sessionBinding: true }, meta: {} } }),
  );
  // Obsolete or attacker-supplied reasons must not invent a provider-specific diagnosis.
  for (const reason of ["membership", "membership-unavailable", "toString"]) {
    for (const available of [true, false]) {
      password = available;
      await page.goto(`${fixture.origin}/console/?authError=google&authReason=${reason}`);
      await page
        .getByText(
          available
            ? "Could not sign in with Google. Try again or use your password."
            : "Could not sign in with Google. Try again, or ask an Installation administrator to attach your Google identity to your account.",
          { exact: true },
        )
        .waitFor();
    }
  }
});

test("a disabled account's provider sign-in says the account is disabled", async (t) => {
  const fixture = await signInApp(t);
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  let password = true;
  await page.route("**/api/auth/providers", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: { google: true, password, sessionBinding: true },
        meta: { requestId: "browser-account-disabled" },
      }),
    }),
  );
  // Any provider's callback may carry it; neither a retry, a password nor an attach can help,
  // so the advice names only an administrator, with or without password sign-in.
  for (const [provider, label] of [["google", "Google"]]) {
    for (const available of [true, false]) {
      password = available;
      await page.goto(
        `${fixture.origin}/console/?authError=${provider}&authReason=account-disabled`,
      );
      await page
        .getByText(
          `Your account is disabled, so you cannot sign in with ${label}. Ask an Installation administrator to enable it.`,
          { exact: true },
        )
        .waitFor();
      await expectNoText(page, /attach your|use your password/, () => waitForIdleFetches(page));
    }
  }
  // Without a provider error the reason means nothing.
  password = true;
  await page.goto(`${fixture.origin}/console/?authReason=account-disabled`);
  await page.getByRole("button", { name: "Sign in" }).waitFor();
  await expectNoText(page, /disabled/, () => waitForIdleFetches(page));
});

test("a provider outage says sign-in is unavailable, not to get attached", async (t) => {
  const fixture = await signInApp(t);
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  let password = true;
  await page.route("**/api/auth/providers", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          google: true,
          oidc: true,
          oidcSignIn: {
            label: "Acme SSO",
            authorizationUrl: "https://sso.example.test/realms/acme/protocol/openid-connect/auth",
          },
          password,
          sessionBinding: true,
        },
        meta: { requestId: "browser-provider-unavailable" },
      }),
    }),
  );
  // Discovery remembers the OIDC label for the message after the callback redirect.
  await page.goto(`${fixture.origin}/console/login`);
  await page.getByRole("button", { name: "Continue with Acme SSO" }).waitFor();
  for (const [provider, label] of [
    ["google", "Google"],
    ["oidc", "Acme SSO"],
  ]) {
    for (const [available, outage] of [
      [true, `${label} sign-in is unavailable right now. Try again later or use your password.`],
      [
        false,
        `${label} sign-in is unavailable right now. Try again later. If you are an Installation administrator, use Recovery sign-in.`,
      ],
    ] satisfies [boolean, string][]) {
      password = available;
      // The provider could not answer, or refused this Installation's client.
      await page.goto(
        `${fixture.origin}/console/?authError=${provider}&authReason=provider-unavailable`,
      );
      await page.getByText(outage, { exact: true }).waitFor();
      await expectNoText(page, /attach your/, () => waitForIdleFetches(page));
      // The callback failed inside OCE: no fallback finishes a sign-in either.
      await page.goto(`${fixture.origin}/console/?authError=${provider}&authReason=unavailable`);
      await page
        .getByText(
          `Could not finish signing in with ${label}. Sign-in is unavailable right now; try again later.`,
          { exact: true },
        )
        .waitFor();
      await expectNoText(page, /attach your|use your password/, () => waitForIdleFetches(page));
    }
  }
  // Without a provider error the reason means nothing.
  password = true;
  await page.goto(`${fixture.origin}/console/?authReason=provider-unavailable`);
  await page.getByRole("button", { name: "Sign in" }).waitFor();
  await expectNoText(page, /unavailable/, () => waitForIdleFetches(page));
});

test("recovery-only password sign-in keeps the form behind Recovery sign-in", async (t) => {
  const fixture = await signInApp(t);
  const { page } = await newPage(t, fixture);
  // This controller admits every password; discovery models OCC_AUTH_PASSWORD_SIGN_IN.
  await page.route("**/api/auth/providers", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: { google: true, password: false, sessionBinding: true },
        meta: { requestId: "browser-recovery-only" },
      }),
    }),
  );
  await page.route("**/api/auth/providers/google/start", (route) =>
    route.fulfill({ status: 503, contentType: "application/json", body: "{}" }),
  );
  await page.goto(`${fixture.origin}/console/?authError=google`);
  const recovery = page.getByRole("button", { name: "Recovery sign-in" });
  await recovery.waitFor();
  // Recovery is also offered before discovery has answered.
  await page.getByRole("button", { name: "Continue with Google" }).waitFor();
  // Without the form, the line that describes its email field is hidden too.
  assert.equal(await page.locator("#username-hint").isVisible(), false);
  // Without a password to fall back on, the provider error points to an administrator.
  await page
    .getByText(
      "Could not sign in with Google. Try again, or ask an Installation administrator to attach your Google identity to your account.",
    )
    .waitFor();
  assert.equal(await page.getByLabel("Password").isVisible(), false);
  await page.getByRole("button", { name: "Continue with Google" }).click();
  await page.getByText("Google sign-in is unavailable. Try again later.").waitFor();

  await recovery.click();
  assert.equal(await recovery.isVisible(), false);
  await page.getByText("Use the recovery account's email").waitFor();
  await page.getByLabel("Email", { exact: true }).fill(fixture.credentials.email);
  await page.getByLabel("Password").fill("not-the-recovery-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page
    .getByText(
      "Could not sign in. Only the recovery account can use a password; other accounts continue with their external sign-in.",
    )
    .waitFor();
  await page.getByLabel("Password").fill(fixture.credentials.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/console\/agents/);
});

test("password sign-in stays visible unless discovery reports it recovery-only", async (t) => {
  const fixture = await signInApp(t);
  const { page } = await newPage(t, fixture);
  await page.route("**/api/auth/providers", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: { google: true, sessionBinding: true },
        meta: { requestId: "browser-password-default" },
      }),
    }),
  );
  await page.goto(`${fixture.origin}/console/login`);
  await page.getByRole("button", { name: "Continue with Google" }).waitFor();
  assert.equal(await page.getByLabel("Password").isVisible(), true);
  assert.equal(await page.getByRole("button", { name: "Recovery sign-in" }).isVisible(), false);
});

test("known Namespace revocation invalidates a cached global collection with another selection", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const allowed = namedResource(await fixture.createNamespace("Still readable", { ready: true }));
  const revoked = namedResource(
    await fixture.createNamespace("Removed from access", { ready: true }),
  );
  await fixture.createAgent(allowed.id, "Allowed Agent");
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  await login(page, fixture, `/console/namespaces?namespace=${allowed.id}`);
  await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await page.getByText("Allowed Agent", { exact: true }).waitFor();
  fixture.policy.restrictions.push({
    id: "deny-cached-namespace",
    namespaceId: revoked.id,
    resourceKind: "namespace",
    action: "read",
    effect: "deny",
  });
  // Refresh learns the revocation while the selected Namespace remains readable.
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();
  const pending = await holdRoute(t, page, "**/api/auth/session", (route, response) =>
    response ? route.fulfill({ response }) : route.continue(),
  );
  t.after(() => pending.release());
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await pending.waitForRelease();
  await expectNoText(page, /Removed from access/);
  await releaseHeldRoute(page, "**/api/auth/session", pending);
  await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
  await expectNoText(page, /Removed from access/, () => waitForIdleFetches(page));
});

// Namespace rows were inert and their status badges showed raw lowercase enum values in one grey
// (finding 1897). Each row now opens its Namespace's Agents, and statuses read as words with a tone.
test("Namespaces rows open their Agents and status badges use words with a tone", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const ready = namedResource(await fixture.createNamespace("Linked ready", { ready: true }));
  const provisioning = namedResource(await fixture.createNamespace("Linked provisioning"));
  const retiring = namedResource(await fixture.createNamespace("Linked retiring", { ready: true }));
  assert.equal((await fixture.request("DELETE", `/namespaces/${retiring.id}`)).status, 202);
  await fixture.createAgent(ready.id, "Linked Agent");
  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/namespaces?namespace=${provisioning.id}`);
  const list = page.getByRole("list", { name: "Namespaces", exact: true });
  await list.waitFor();
  for (const [namespace, label, tone] of [
    [ready, "Ready", "success"],
    [provisioning, "Provisioning", "warning"],
    [retiring, "Deleting…", "warning"],
  ] satisfies [Pick<Namespace, "id" | "name">, string, string][]) {
    const row = list.getByRole("listitem").filter({ hasText: namespace.id });
    const link = row.getByRole("link", { name: namespace.name, exact: true });
    assert.equal(
      await link.getAttribute("href"),
      `/console/agents?namespace=${encodeURIComponent(namespace.id)}`,
    );
    const badge = row.locator(".badge");
    assert.equal(await badge.textContent(), label);
    assert.equal(await badge.getAttribute("data-tone"), tone);
  }
  // The ID stays selectable above the row's link area, so clicking it stays on Namespaces.
  const row = list.getByRole("listitem").filter({ hasText: ready.id });
  await row.locator(".resource-id").click();
  assert.equal(new URL(page.url()).pathname, "/console/namespaces");
  // Selecting anywhere else on the row opens that Namespace's Agents in place.
  const box = await row.boundingBox();
  assert.ok(box);
  await row.click({ position: { x: box.width / 2, y: box.height - 6 } });
  await page.waitForURL(`**/console/agents?namespace=${ready.id}`);
  await page.getByText("Linked Agent", { exact: true }).waitFor();
  assert.equal(await page.locator("#namespace-selector").inputValue(), ready.id);
  // From the keyboard, Back returns focus to the row that was opened.
  await page.goBack();
  const provisioningLink = list.getByRole("link", { name: provisioning.name, exact: true });
  await provisioningLink.focus();
  await page.keyboard.press("Enter");
  await page.waitForURL(`**/console/agents?namespace=${provisioning.id}`);
  await page.goBack();
  await page.waitForURL(`**/console/namespaces?namespace=${provisioning.id}`);
  await page.waitForFunction(
    (name) => globalThis.document.activeElement?.textContent === name,
    provisioning.name,
  );

  // Backend types are names, not states: human-cased and neutral.
  await page.goto(`${fixture.origin}/console/backends?namespace=${ready.id}`);
  const backend = page.getByRole("list", { name: "Backends", exact: true }).getByRole("listitem");
  await backend.getByText("openai-primary", { exact: true }).waitFor();
  assert.equal(await backend.locator(".badge").textContent(), "ChatGPT");
  assert.equal(await backend.locator(".badge").getAttribute("data-tone"), null);
});

test("known Backend denial invalidates previews across Namespace selections", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const alpha = namedResource(await fixture.createNamespace("Backend Alpha", { ready: true }));
  await fixture.createNamespace("Backend Beta", { ready: true });
  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/backends?namespace=${alpha.id}`);
  await page.getByText("openai-primary", { exact: true }).waitFor();
  await chooseNamespace(page, "Backend Beta");
  await page.getByText("openai-primary", { exact: true }).waitFor();
  fixture.policy.restrictions.push({
    id: "deny-backend-administration",
    resourceKind: "installation",
    action: "administer",
    effect: "deny",
  });
  // Backend authorization is global even though the two cached URLs select different Namespaces.
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByRole("heading", { name: "Access denied", exact: true }).waitFor();
  const pending = await holdRoute(t, page, "**/api/auth/session", (route, response) =>
    response ? route.fulfill({ response }) : route.continue(),
  );
  t.after(() => pending.release());
  await page.goBack();
  await pending.waitForRelease();
  assert.equal(new URL(page.url()).searchParams.get("namespace"), alpha.id);
  await expectNoText(page, /openai-primary/);
  await releaseHeldRoute(page, "**/api/auth/session", pending);
  await page.getByRole("heading", { name: "Access denied", exact: true }).waitFor();
});

// A member opening Backends was told "…access to this page in this Namespace… or choose
// another Namespace", with the Namespace selector shown, on an Installation-wide page (finding
// 1491). The denial now names Backends, and the selector, which cannot change it, is hidden.
test("a Backends denial names the Installation-wide page and hides the Namespace selector", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = namedResource(await fixture.createNamespace("Backend member", { ready: true }));
  fixture.policy.restrictions.push({
    id: "deny-backend-administration",
    resourceKind: "installation",
    action: "administer",
    effect: "deny",
  });
  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/backends?namespace=${namespace.id}`);
  const denial = page.locator(".state-panel");
  await denial.getByRole("heading", { name: "Access denied", exact: true }).waitFor();
  await denial
    .getByText(
      "Your account does not have access to Backends. Backends apply to the whole Installation, so choosing another Namespace would not change this. Ask an Installation administrator for access.",
      { exact: true },
    )
    .waitFor();
  assert.equal(await page.getByRole("combobox", { name: "Namespace", exact: true }).count(), 0);
  // A permission refusal offers no Retry that would repeat it (finding 2549); the header's
  // Refresh rebuilds the page with the selector still hidden.
  assert.equal(await denial.getByRole("button").count(), 0);
  const oldPanel = await denial.elementHandle();
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.waitForFunction((panel) => !panel.isConnected, oldPanel);
  await page.locator(".state-panel").getByRole("heading", { name: "Access denied" }).waitFor();
  assert.equal(await page.getByRole("combobox", { name: "Namespace", exact: true }).count(), 0);
  // Agents keep the Namespace wording and selector.
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await page.getByRole("combobox", { name: "Namespace", exact: true }).waitFor();
});

test("pagehide clears private content before persisted pageshow revalidates", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = namedResource(await fixture.createNamespace("Page lifecycle", { ready: true }));
  await fixture.createAgent(namespace.id, "Before pagehide Agent");
  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  await page.getByText("Before pagehide Agent").waitFor();
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
  // Exercise the actual registered lifecycle handlers; this does not prove browser BFCache eligibility.
  await page.evaluate(() =>
    globalThis.dispatchEvent(new globalThis.PageTransitionEvent("pagehide", { persisted: true })),
  );
  assert.equal(await page.locator("#app").textContent(), "");
  const pending = await holdRoute(t, page, "**/api/auth/session", (route, response) =>
    response ? route.fulfill({ response }) : route.continue(),
  );
  t.after(() => pending.release());
  await page.evaluate(() =>
    globalThis.dispatchEvent(new globalThis.PageTransitionEvent("pageshow", { persisted: true })),
  );
  await pending.waitForRelease();
  await expectNoText(page, /Before pagehide Agent|Page lifecycle/);
  await releaseHeldRoute(page, "**/api/auth/session", pending);
  await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
  await page.goBack();
  await page.getByText("Before pagehide Agent").waitFor();
});

test("mobile header switches Namespace without opening the navigation drawer", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const alpha = namedResource(await fixture.createNamespace("Alpha", { ready: true }));
  const beta = namedResource(await fixture.createNamespace("Beta", { ready: true }));
  await fixture.createAgent(alpha.id, "Alpha mobile agent");
  await fixture.createAgent(beta.id, "Beta mobile agent");
  const { page } = await newPage(t, fixture, mobile);
  await trackSettledFetches(page);

  await login(page, fixture, `/console/agents?namespace=${alpha.id}`);
  await page.getByText("Alpha mobile agent").waitFor();

  await chooseNamespace(page, "Beta");

  await page.getByText("Beta mobile agent").waitFor();
  assert.match(page.url(), new RegExp(`/console/agents\\?namespace=${beta.id}$`));
  await expectNoText(
    page,
    /Use your account email|Your session has expired|Could not confirm logout/,
    () => waitForIdleFetches(page),
  );
});

test("header Namespace selection leaves Agent detail and creation for the selected collection", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const alpha = namedResource(await fixture.createNamespace("Alpha", { ready: true }));
  const beta = namedResource(await fixture.createNamespace("Beta", { ready: true }));
  const agent = namedResource(await fixture.createAgent(alpha.id, "Alpha agent"));
  await fixture.createAgent(beta.id, "Beta agent");
  const { page } = await newPage(t, fixture);

  await login(page, fixture, `/console/agents/${agent.id}?namespace=${alpha.id}`);
  await page.getByRole("heading", { name: "Alpha agent", exact: true }).waitFor();
  await chooseNamespace(page, "Beta");
  await page.getByText("Beta agent").waitFor();
  assert.equal(new URL(page.url()).pathname, "/console/agents");
  assert.equal(new URL(page.url()).searchParams.get("namespace"), beta.id);

  // A draft form belongs to its original Namespace; switching opens a fresh collection.
  await page.getByRole("button", { name: "Create Agent", exact: true }).click();
  await page.getByRole("heading", { name: "Create Agent", exact: true }).waitFor();
  await chooseNamespace(page, "Alpha");
  await page.getByText("Alpha agent").waitFor();
  assert.equal(new URL(page.url()).pathname, "/console/agents");
  await page.reload();
  await page.getByText("Alpha agent").waitFor();
  assert.equal(
    await page.getByRole("combobox", { name: "Namespace", exact: true }).inputValue(),
    alpha.id,
  );
});

// A stale option can dispatch a change even on a disabled select. Check that it starts no
// admission or navigation, including a reload of the same Namespace already in the URL.
async function rejectStaleNamespaceOption(
  page: Page,
  selector: Locator,
  staleId: string,
  requests: ReturnType<typeof apiRequests>,
) {
  const url = page.url();
  // Count after a settle, so requests the page started earlier are already logged.
  await settlePageRequests(page);
  const count = requests.length;
  await selector.evaluate((select, id) => {
    if (!(select instanceof HTMLSelectElement)) {
      throw new Error("Expected Namespace selector");
    }
    const option = new globalThis.Option("Stale selection", id);
    select.add(option);
    select.value = id;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    option.remove();
  }, staleId);
  await settlePageRequests(page);
  assert.equal(page.url(), url);
  assert.deepEqual(
    requests.slice(count).map(({ path }) => path.split("?")[0]),
    ["/console/favicon-16.png"],
  );
}

for (const trigger of ["Refresh", "Back with a replacement session"]) {
  for (const [feature, placement] of Object.entries({ namespaces: "inline", agents: "header" })) {
    test(`${placement} Namespace selection waits for current admission during ${trigger}`, async (t) => {
      const fixture = await createConsoleAppFixture(t);
      await fixture.bootstrap();
      const alpha = namedResource(
        await fixture.createNamespace("Previously readable", { ready: true }),
      );
      const beta = namedResource(await fixture.createNamespace("Still readable", { ready: true }));
      const back = trigger !== "Refresh";
      const requested = back ? alpha.id : "ns_00000000-0000-4000-8000-000000000099";
      const target = `/console/${feature}?namespace=${requested}`;
      const { page } = await newPage(t, fixture, mobile);
      await trackSettledFetches(page);
      await login(page, fixture, target);
      await page
        .getByText("Previously readable", { exact: true })
        .first()
        .waitFor({ state: "attached" });

      if (back) {
        // Leave the readable Namespace in history. Back will request that same destination.
        await page.getByRole("button", { name: "Open navigation", exact: true }).click();
        const away = feature === "agents" ? "Namespaces" : "Agents";
        await page.getByRole("link", { name: away, exact: true }).click();
        await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();
      }
      fixture.policy.restrictions.push({
        id: "deny-previously-readable-namespace",
        namespaceId: alpha.id,
        resourceKind: "namespace",
        action: "read",
        effect: "deny",
      });
      const signIn = "/api/auth/sign-in/email";
      if (back) {
        // Sign in from a second tab in the same cookie jar, without navigating this tab.
        const other = await page.context().newPage();
        await other.goto(`${fixture.origin}/console/favicon-16.png`);
        const status = await other.evaluate(
          async ({ path, email, password }) => {
            const response = await fetch(path, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ email, password }),
            });
            return response.status;
          },
          {
            path: signIn,
            email: fixture.credentials.email,
            password: fixture.credentials.password,
          },
        );
        assert.equal(status, 200);
      }

      const requests = apiRequests(page, fixture.origin);
      const reply = (route: Route, response: APIResponse<unknown> | undefined) =>
        route.fulfill(response === undefined ? {} : { response });
      const session = "**/api/auth/session";
      const namespaces = "**/namespaces";
      const check = await holdRoute(t, page, session, reply);
      const admission = await holdRoute(t, page, namespaces, reply);
      t.after(() => {
        check.release();
        admission.release();
      });
      if (back) {
        await page.goBack();
      } else {
        await page.getByRole("button", { name: "Refresh", exact: true }).click();
      }

      const selector = page.locator("#namespace-selector");
      await check.waitForRelease();
      assert.equal(await page.locator("#namespace-selector:not(:disabled)").count(), 0);
      assert.equal(await selector.locator('option:not([value=""])').count(), 0);
      const sessionResponse = page.waitForResponse(session);
      await releaseHeldRoute(page, session, check);
      assert.equal((await sessionResponse).status(), back ? 401 : 200);
      if (back) {
        await page.getByText("Your session has expired").waitFor();
        assert.equal(await selector.count(), 0);
        await expectNoText(page, /Previously readable/, () => waitForIdleFetches(page));
        await page.getByLabel("Email", { exact: true }).fill(fixture.credentials.email);
        await page.getByLabel("Password").fill(fixture.credentials.password);
        await page.getByRole("button", { name: "Sign in" }).click();
      }

      // The URL can name the old Namespace. Neither surface may offer it while admission is pending.
      await admission.waitForRelease();
      const pendingShell = page.getByText("Checking Namespace access.", { exact: true });
      await pendingShell.waitFor();
      assert.equal(page.url(), fixture.origin + target);
      // The pending shell is the held load's last render (its loading timer has fired) until
      // admission answers, so the check after it is final.
      await expectNoText(page, /Previously readable/, () => pendingShell.waitFor());
      if (placement === "inline" && back) {
        // Sign-in cleared the previous list. Inline recovery appears only once this read returns.
        assert.equal(await selector.count(), 0);
      } else {
        assert.equal(await selector.isDisabled(), true);
        assert.equal(await selector.locator('option:not([value=""])').count(), 0);
        await rejectStaleNamespaceOption(page, selector, alpha.id, requests);
      }

      const listed = page.waitForResponse(namespaces);
      await releaseHeldRoute(page, namespaces, admission);
      const response = await listed;
      assert.equal(response.status(), 200);
      const body: unknown = await response.json();
      const data = jsonObject(body).data;
      const isArray = (value: unknown): value is unknown[] => Array.isArray(value);
      assert.ok(isArray(data));
      const readable = data.map((item: unknown) => jsonObject(item).id);
      assert.equal(
        readable.includes(alpha.id),
        false,
        "fresh admission excludes revoked Namespace",
      );
      assert.equal(readable.includes(beta.id), true, "fresh admission includes readable Namespace");
      await page.getByRole("heading", { name: "Namespace unavailable", exact: true }).waitFor();
      // The inline heading already shows while admission is pending. Wait for the admitted
      // render, whose list reads each row's permission answer, before the stale-option check.
      await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();
      assert.equal(await selector.locator(`option[value="${alpha.id}"]`).count(), 0);
      await rejectStaleNamespaceOption(page, selector, alpha.id, requests);
      await selector.selectOption(beta.id);
      await page.waitForURL(`**/console/${feature}?namespace=${beta.id}`);
      await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();
      assert.equal(await selector.locator(`option[value="${alpha.id}"]`).count(), 0);

      assert.deepEqual(
        requests.filter(({ path }) => path.includes(alpha.id)).map(({ path }) => path),
        [],
      );
      assert.deepEqual(
        writeRequests(requests).map(({ path }) => path),
        back ? [signIn] : [],
      );
    });
  }
}

test("Namespaces recovers stale selection inline and handles losing all readable scopes", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const alpha = namedResource(await fixture.createNamespace("Alpha", { ready: true }));
  const beta = namedResource(await fixture.createNamespace("Beta", { ready: true }));
  const missingId = "ns_00000000-0000-4000-8000-000000000099";
  const { page } = await newPage(t, fixture, mobile);
  await login(page, fixture, `/console/namespaces?namespace=${missingId}`);
  // A navigation keeps the previous list on screen, inert and busy, until the next one replaces it.
  const shownList = page
    .locator('.content [aria-live="polite"][aria-busy="false"]')
    .getByRole("list", { name: "Namespaces", exact: true });
  await shownList.waitFor();

  // A stale bookmark must offer recovery on this page without opening the drawer.
  const selector = page.getByRole("combobox", { name: "Choose a valid Namespace", exact: true });
  assert.equal(await selector.isVisible(), true);
  assert.equal(await page.locator(".page-header select").count(), 0);
  // The panel gives the reason Agents and Credentials give for the same ID, not a bare heading
  // (finding 2956).
  const reason = page
    .getByRole("status")
    .filter({ has: page.getByRole("heading", { name: "Namespace unavailable", exact: true }) })
    .getByText(`${NAMESPACE_UNAVAILABLE}. Choose another Namespace.`, { exact: true });
  await reason.waitFor();
  await selector.selectOption({ label: "Alpha" });
  await shownList.waitFor();
  assert.equal(new URL(page.url()).pathname, "/console/namespaces");
  assert.equal(new URL(page.url()).searchParams.get("namespace"), alpha.id);
  assert.equal(
    await page.getByRole("heading", { name: "Namespace unavailable", exact: true }).count(),
    0,
  );
  assert.equal(await page.getByText(NAMESPACE_UNAVAILABLE, { exact: false }).count(), 0);
  assert.equal(await page.getByRole("combobox").count(), 0);

  await page.goBack();
  await selector.waitFor();
  assert.equal(new URL(page.url()).searchParams.get("namespace"), missingId);
  await selector.selectOption({ label: "Alpha" });
  await shownList.waitFor();

  // Revocation comes from the real IAM Driver; the recovery must never offer that scope.
  fixture.policy.restrictions.push({
    id: "deny-alpha-read",
    namespaceId: alpha.id,
    resourceKind: "namespace",
    action: "read",
    effect: "deny",
  });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await shownList.waitFor();
  await selector.waitFor();
  // A Namespace that still exists but is no longer readable gets the same reason.
  await reason.waitFor();
  assert.equal(await page.getByRole("option", { name: "Alpha", exact: true }).count(), 0);
  await selector.selectOption({ label: "Beta" });
  await shownList.waitFor();
  assert.equal(new URL(page.url()).pathname, "/console/namespaces");
  assert.equal(new URL(page.url()).searchParams.get("namespace"), beta.id);

  // Include the bootstrapped default Namespace when revoking every remaining scope.
  // Losing read access must still offer creation and explain how to regain existing scopes.
  fixture.policy.restrictions.push({
    id: "deny-all-namespace-read",
    resourceKind: "namespace",
    action: "read",
    effect: "deny",
  });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByRole("heading", { name: NO_READABLE_NAMESPACES, exact: true }).waitFor();
  await page.getByText("Create a Namespace to get started.", { exact: true }).waitFor();
  await waitForEnabled(page.getByRole("button", { name: "Create Namespace", exact: true }));
  assert.equal(await page.getByRole("combobox").count(), 0);
  assert.equal(
    await page.getByRole("button", { name: "Switch Namespace", exact: true }).count(),
    0,
  );
});

test("console clears private content after session expiry, access revocation, and failed logout", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = namedResource(await fixture.createNamespace("Revoked", { ready: true }));
  await fixture.createAgent(namespace.id, "Revoked agent");
  const { page, artifacts } = await newPage(t, fixture);
  await trackSettledFetches(page);
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  await page.getByText("Revoked agent").waitFor();

  await page.route("**/api/auth/sign-out", async (route) => {
    await route.abort("failed");
  });
  await openShellMenu(page);
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.getByText("Could not confirm logout").waitFor();
  await expectNoText(page, /Revoked agent/, () => waitForIdleFetches(page));
  await page.unroute("**/api/auth/sign-out");
  await page.getByRole("button", { name: "Retry" }).click();
  await page.waitForURL(/\/console\/login$/);

  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  await page.getByText("Revoked agent").waitFor();
  fixture.policy.restrictions.push({
    id: "deny-console-namespace-read",
    namespaceId: namespace.id,
    resourceKind: "namespace",
    action: "read",
    effect: "deny",
  });
  await page.getByRole("button", { name: "Refresh" }).click();
  await page.getByRole("heading", { name: "Namespace unavailable", exact: true }).waitFor();
  assert.equal(
    await page.getByRole("combobox", { name: "Namespace", exact: true }).inputValue(),
    "",
  );
  assert.equal(await page.getByRole("option", { name: "Revoked", exact: true }).count(), 0);
  await expectNoText(page, /Revoked agent/, () => waitForIdleFetches(page));
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByRole("heading", { name: "Namespaces", exact: true }).waitFor();
  const revokedReturn = await holdRoute(t, page, "**/api/auth/session", (route, response) =>
    response ? route.fulfill({ response }) : route.continue(),
  );
  t.after(() => revokedReturn.release());
  await page.goBack();
  await revokedReturn.waitForRelease();
  await expectNoText(page, /Revoked agent/);
  await releaseHeldRoute(page, "**/api/auth/session", revokedReturn);
  await page.getByRole("heading", { name: "Namespace unavailable", exact: true }).waitFor();
  fixture.policy.restrictions.length = 0;

  await page.reload();
  await page.getByText("Revoked agent").waitFor();
  expireSessions(fixture);
  // The list may still be reading its Agent rows. A row read refused after expiry shows the
  // expired sign-in itself and moves to /console/login, where a reload is an ordinary sign-in.
  // Load the private page again, so either way the console must find the expired session.
  await page.goto(`${fixture.origin}/console/agents?namespace=${namespace.id}`);
  await page.getByText("Your session has expired").waitFor();
  await page.getByRole("button", { name: "Sign in" }).waitFor();
  await expectNoText(page, /Revoked agent/, () => waitForIdleFetches(page));

  await page.screenshot({ path: join(artifacts, "session-isolation.png"), fullPage: true });
});

test("compact navigation preserves the page position while its drawer can still scroll", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = namedResource(
    await fixture.createNamespace("Drawer scrolling", { ready: true }),
  );
  // The Agent rows make the page scroll. Debug image rows later make the drawer scroll.
  for (let index = 1; index <= 6; index += 1) {
    await fixture.createAgent(namespace.id, `Scroll Agent ${index}`);
  }
  const { page } = await newPage(t, fixture, {
    context: { viewport: { width: 390, height: 480 } },
  });
  const agentsPath = `/console/agents?namespace=${namespace.id}`;
  await login(page, fixture, agentsPath);
  await page.locator(settledView).waitFor();
  assert.ok(
    await page.evaluate(
      () => globalThis.document.documentElement.scrollHeight > globalThis.innerHeight,
    ),
    "exercise a page that can scroll behind the drawer",
  );

  const toggle = page.getByRole("button", { name: "Open navigation", exact: true });
  await toggle.click();
  await page.keyboard.press("PageDown");
  await nextFrames(page);
  assert.equal(await page.evaluate(() => globalThis.scrollY), 0, "Page Down stays in the drawer");
  await page.mouse.move(380, 300);
  await page.mouse.wheel(0, 350);
  await nextFrames(page);
  assert.equal(
    await page.evaluate(() => globalThis.scrollY),
    0,
    "the scrim cannot scroll the page",
  );

  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
  await toggle.click();
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await page.locator(settledView).waitFor();
  const returned = await page.evaluate(() => {
    const heading = globalThis.document.querySelector("h1");
    const search = globalThis.document.querySelector('input[aria-label="Search Agents"]');
    if (heading === null || search === null) {
      throw new Error("Expected Agents heading and search");
    }
    return {
      scrollY: globalThis.scrollY,
      headingTop: heading.getBoundingClientRect().top,
      searchTop: search.getBoundingClientRect().top,
      focused: globalThis.document.activeElement === heading,
    };
  });
  assert.equal(
    returned.scrollY,
    0,
    "returning retains the position from before opening the drawer",
  );
  assert.ok(
    returned.focused && returned.headingTop >= 0 && returned.searchTop >= 0,
    JSON.stringify(returned),
  );

  await page.goto(`${fixture.origin}/console/settings?namespace=${namespace.id}`);
  await page.getByRole("switch", { name: "Debug mode" }).check();
  await page.goto(`${fixture.origin}${agentsPath}`);
  await page.locator(settledView).waitFor();
  await toggle.click();
  const diagnostics = page.getByRole("region", { name: "Build and runtime images" });
  await diagnostics.locator("summary").first().waitFor({ state: "attached" });
  assert.ok(await diagnostics.evaluate((node) => node.scrollHeight > node.clientHeight));
  const bounds = await diagnostics.boundingBox();
  assert.ok(bounds);
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.wheel(0, 350);
  await page.waitForFunction(() => {
    const panel = globalThis.document.querySelector(".runtime-debug");
    if (panel === null) {
      throw new Error("Expected runtime diagnostics");
    }
    return panel.scrollTop > 0;
  });
  assert.equal(
    await page.evaluate(() => globalThis.scrollY),
    0,
    "the drawer scrolls independently",
  );

  // Closing the drawer restores document input, not just a different computed overflow value.
  await page.keyboard.press("Escape");
  await page.mouse.move(380, 300);
  await page.mouse.wheel(0, 350);
  await page.waitForFunction(() => globalThis.scrollY > 0);
  await page.evaluate(() => globalThis.scrollTo(0, 0));
  await toggle.click();
  await page.setViewportSize({ width: 1440, height: 480 });
  await page.waitForFunction(() => {
    const main = globalThis.document.querySelector("main");
    if (main === null) {
      throw new Error("Expected main content");
    }
    return !main.inert;
  });
  await page.mouse.move(1000, 300);
  await page.mouse.wheel(0, 350);
  await page.waitForFunction(() => globalThis.scrollY > 0);
});

test("widening an open mobile drawer restores usable desktop content", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = namedResource(await fixture.createNamespace("Drawer resize", { ready: true }));
  await fixture.createAgent(namespace.id, "Resizable Agent");
  const { page } = await newPage(t, fixture, {
    context: { viewport: { width: 390, height: 844 } },
  });
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  await page.getByText("Resizable Agent", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Open navigation", exact: true }).click();
  assert.equal(await mainIsInert(page), true);

  // Desktop hides drawer controls, so content must become usable without Escape.
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.waitForFunction(() => {
    const main = globalThis.document.querySelector("main");
    if (main === null) {
      throw new Error("Expected main content");
    }
    return !main.inert;
  });
  await page.getByRole("searchbox", { name: "Search Agents", exact: true }).fill("Resizable");
  await page.getByRole("link", { name: "Resizable Agent", exact: true }).waitFor();
  assert.equal(await page.locator(".drawer-open").count(), 0);

  await page.setViewportSize({ width: 390, height: 844 });
  const toggle = page.getByRole("button", { name: "Open navigation", exact: true });
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  await toggle.click();
  await page.keyboard.press("Escape");
  assert.equal(await toggle.evaluate((node) => node === globalThis.document.activeElement), true);
  assert.equal(await mainIsInert(page), false);
});

test("keyboard page navigation focuses the destination before its controls", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = namedResource(
    await fixture.createNamespace("Keyboard navigation", { ready: true }),
  );
  await fixture.createAgent(namespace.id, "Keyboard Agent");
  const { page } = await newPage(t, fixture);
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  await page.getByText("Keyboard Agent", { exact: true }).waitFor();
  await page.getByRole("link", { name: "Namespaces", exact: true }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
  await page.locator('.content [aria-busy="false"]').waitFor();
  const heading = page.getByRole("heading", { name: "Namespaces", exact: true });
  assert.equal(await heading.evaluate((node) => node === globalThis.document.activeElement), true);
  await page.keyboard.press("Tab");
  assert.equal(
    await page
      .getByRole("button", { name: "Refresh", exact: true })
      .evaluate((node) => node === globalThis.document.activeElement),
    true,
  );

  // Back reuses the admitted collection while giving the destination a focus target.
  await page.goBack();
  await page.locator('.content [aria-busy="false"]:not([inert])').waitFor();
  assert.equal(
    await page
      .getByRole("heading", { name: "Agents", exact: true })
      .evaluate((node) => node === globalThis.document.activeElement),
    true,
  );
  await page.keyboard.press("Tab");
  assert.equal(
    await page
      .getByRole("combobox", { name: "Namespace", exact: true })
      .evaluate((node) => node === globalThis.document.activeElement),
    true,
  );
});

test("login restores a scrubbed Agent destination only after the tab confirms its provider session", async (t) => {
  const { fixture, namespace } = await signInNamespace(t, "Login destination");
  const agent = namedResource(await fixture.createAgent(namespace.id, "Destination Agent"));
  const { page } = await newPage(t, fixture);
  const attemptId = "d".repeat(43);
  const authorizationUrl = googleAuthorizationUrl;
  await offerGoogle(page, attemptId);
  await modelProviderReturn(
    page,
    fixture,
    authorizationUrl,
    "/api/auth/providers/google/result",
    attemptId,
  );
  await page.goto(
    `${fixture.origin}/console/agents/${agent.id}?namespace=${namespace.id}&revision=draft&tab=credentials&token=discard-me`,
  );
  await page.getByRole("button", { name: "Continue with Google" }).click();
  await page.waitForURL(
    `**/console/agents/${agent.id}?namespace=${namespace.id}&revision=draft&tab=credentials`,
  );
  await page.getByRole("heading", { name: "Destination Agent", exact: true }).waitFor();
  assert.equal(
    await page.getByRole("tab", { name: "Credentials", exact: true }).getAttribute("aria-selected"),
    "true",
  );
  assert.equal(new URL(page.url()).searchParams.has("token"), false);
  const intent = {
    kind: "console",
    feature: "agents/" + agent.id,
    namespaceId: namespace.id,
    revision: null,
    tab: null,
  };
  for (const [index, invalid] of [
    { time: Date.now() - 11 * 60_000 },
    { time: Date.now() + 60 * 60_000 },
    { time: String(Date.now()) },
    { time: [Date.now()] },
    { time: { toString: null } },
    { intent: { ...intent, feature: "//evil.example" } },
  ].entries()) {
    // Each callback has a fresh one-use result and a real session. An unpinned
    // visit could reach the same list without ever checking the bad destination.
    const nextId = String(index).repeat(43);
    const sessionKey = await issueBrowserSession(page, fixture);
    const resultUrl = fixture.origin + "/api/auth/providers/google/result";
    await page.route(resultUrl, (route) => route.fulfill(signInReply({ sessionKey })), {
      times: 1,
    });
    await page.evaluate(
      (stored) => {
        sessionStorage.setItem("occ.console.signedIn", "provider");
        sessionStorage.setItem("occ.console.providerAttempt", JSON.stringify(stored));
      },
      { route: "google", label: "Google", attemptId: nextId, time: Date.now(), intent, ...invalid },
    );
    const result = responseTo(page, "POST", resultUrl);
    const session = responseTo(page, "GET", fixture.origin + "/api/auth/session");
    await page.goto(fixture.origin + "/console/");
    const exchanged = await result;
    assert.equal(exchanged.status(), 200);
    assert.deepEqual(exchanged.request().postDataJSON(), { attemptId: nextId });
    const admitted = await session;
    assert.ok(admitted.request().headers()["x-occ-session-key"] === sessionKey);
    assert.ok((await sessionFor(admitted, fixture.credentials.email)) === sessionKey);
    await page.getByRole("link", { name: agent.name, exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, "/console/agents");
    assert.equal(
      await page.evaluate(() => sessionStorage.getItem("occ.console.providerAttempt")),
      null,
    );
  }
});

test("a late startup observer offers Reload after a native entry failure without retrying modules", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const { page } = await newPage(t, fixture);
  const url = `${fixture.origin}/console/login`;
  const entryUrl = `${fixture.origin}/console/console.mjs`;
  const dependencyUrl = `${fixture.origin}/console/view-lifetime.mjs`;
  const observerUrl = `${fixture.origin}/console/startup-recovery.mjs`;
  const requests = { entry: 0, dependency: 0 };
  page.on("request", (request) => {
    if (request.method() !== "GET") {
      return;
    }
    if (request.url() === entryUrl) {
      requests.entry += 1;
    }
    if (request.url() === dependencyUrl) {
      requests.dependency += 1;
    }
  });
  // Capture the browser's actual parser-entry error before the observer can arrive.
  await page.addInitScript(() => {
    document.addEventListener(
      "error",
      (event) => {
        const entry = event.target;
        if (
          event.isTrusted &&
          entry instanceof HTMLScriptElement &&
          entry.id === "console-entry" &&
          entry.src === `${location.origin}/console/console.mjs`
        ) {
          entry.dataset.nativeStartupErrors = String(
            Number(entry.dataset.nativeStartupErrors ?? "0") + 1,
          );
        }
      },
      true,
    );
  });
  const observer = await holdRequests(t, page, observerUrl, {
    once: true,
    method: "GET",
    afterServer: true,
  });
  let aborted = false;
  await page.route(dependencyUrl, async (route) => {
    if (route.request().method() === "GET" && !aborted) {
      aborted = true;
      await route.abort("failed");
    } else {
      await route.fallback();
    }
  });
  const entryResponse = responseTo(page, "GET", entryUrl);
  const documentResponse = await page.goto(url, { waitUntil: "commit" });
  assert.equal(documentResponse?.status(), 200);
  assert.equal((await entryResponse).status(), 200);
  assert.equal((await observer.requested)?.status(), 200);
  await page
    .locator('#console-entry[data-native-startup-errors="1"]')
    .waitFor({ state: "attached" });
  assert.equal(aborted, true);
  assert.deepEqual(requests, { entry: 1, dependency: 1 });

  const observerResponse = responseTo(page, "GET", observerUrl);
  observer.release();
  assert.equal((await observerResponse).status(), 200);
  await page.waitForLoadState("load");
  const reload = page.getByRole("button", { name: "Reload page", exact: true });
  await reload.waitFor();
  assert.equal(await reload.isEnabled(), true);
  assert.equal(
    await page.locator("#app > p.startup[role='status']").textContent(),
    "OpenClaw Enterprise could not load. Reload the page to try again.",
  );
  assert.deepEqual(requests, { entry: 1, dependency: 1 }, "recovery must not retry either module");
  assert.equal(
    await page.locator("#console-entry").getAttribute("data-native-startup-errors"),
    "1",
  );

  // Only the explicit user action may start another document and module graph.
  const reloadedDocument = responseTo(page, "GET", url);
  const reloadedEntry = responseTo(page, "GET", entryUrl);
  const reloadedDependency = responseTo(page, "GET", dependencyUrl);
  await reload.click();
  assert.equal((await reloadedDocument).status(), 200);
  assert.equal((await reloadedEntry).status(), 200);
  assert.equal((await reloadedDependency).status(), 200);
  await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
  assert.equal(await page.getByLabel("Email", { exact: true }).isEnabled(), true);
  assert.equal(page.url(), url);
  assert.deepEqual(requests, { entry: 2, dependency: 2 });
  assert.equal(await page.locator("#app > .startup-recovery").count(), 0);
});

test("a late startup observer does not report failure while the real session response is held", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const { page } = await newPage(t, fixture);
  const url = `${fixture.origin}/console/login`;
  const observerUrl = `${fixture.origin}/console/startup-recovery.mjs`;
  const sessionUrl = `${fixture.origin}/api/auth/session`;
  // Keep both routes registered: one-shot route removal can release the other held response.
  const observer = await holdRequests(t, page, observerUrl, {
    once: true,
    method: "GET",
    afterServer: true,
  });
  const session = await holdRequests(t, page, sessionUrl, {
    once: true,
    method: "GET",
    afterServer: true,
  });
  let sessionDelivered = false;
  page.on("response", (response) => {
    if (response.request().method() === "GET" && response.url() === sessionUrl) {
      sessionDelivered = true;
    }
  });
  const documentResponse = await page.goto(url, { waitUntil: "commit" });
  assert.equal(documentResponse?.status(), 200);
  assert.equal((await observer.requested)?.status(), 200);
  assert.equal((await session.requested)?.status(), 200);
  assert.equal(await page.locator("#app > .startup-recovery").count(), 0);

  const observerResponse = responseTo(page, "GET", observerUrl);
  observer.release();
  assert.equal((await observerResponse).status(), 200);
  await page.waitForLoadState("load");
  await page
    .locator("#app > p.startup[role='status']")
    .getByText("Checking session…", { exact: true })
    .waitFor();
  assert.equal(sessionDelivered, false, "the real session response must still be held");
  assert.equal(await page.getByRole("button", { name: "Reload page", exact: true }).count(), 0);
  assert.equal(await page.getByRole("heading", { name: "Sign in", exact: true }).count(), 0);

  const sessionResponse = responseTo(page, "GET", sessionUrl);
  session.release();
  assert.equal((await sessionResponse).status(), 200);
  await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
  assert.equal(await page.getByLabel("Email", { exact: true }).isEnabled(), true);
  assert.equal(page.url(), url);
  assert.equal(await page.locator("#app > .startup-recovery").count(), 0);
});

test("a cold console visit shows neither navigation nor sign-in until its session is known", async (t) => {
  const fixture = await signInApp(t);
  const { page } = await newPage(t, fixture);
  const pattern = "**/api/auth/session";
  const navigation = page.getByRole("navigation", { name: "Main navigation" });
  const username = page.getByLabel("Email", { exact: true });

  async function visitWithSessionPending() {
    const held = await holdRoute(t, page, pattern, (route, response) =>
      route.fulfill(response === undefined ? {} : { response }),
    );
    t.after(() => held.release());
    await page.goto(`${fixture.origin}/console/`);
    await held.waitForRelease();
    await page.getByRole("status").filter({ hasText: "Checking session…" }).waitFor();
    assert.equal(await navigation.count(), 0);
    assert.equal(await username.count(), 0);
    await releaseHeldRoute(page, pattern, held);
  }

  await visitWithSessionPending();
  await username.waitFor();
  const signedIn = await page.context().request.post(`${fixture.origin}/api/auth/sign-in/email`, {
    headers: { origin: fixture.origin },
    data: { email: fixture.credentials.email, password: fixture.credentials.password },
  });
  assert.equal(signedIn.status(), 200);
  await visitWithSessionPending();
  await navigation.waitFor();
});

test("a first visit to a deep link asks to sign in; a tab whose session expired says so", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  for (const path of ["/console/agents", "/console/namespaces"]) {
    await page.goto(`${fixture.origin}${path}`);
    await page.getByLabel("Email", { exact: true }).waitFor();
    await expectNoText(page, /Your session has expired/, () => waitForIdleFetches(page));
  }

  await loginThroughForm(page, fixture, "/console/namespaces");
  await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
  expireSessions(fixture);
  // A reload starts with no session in memory; the tab still knows it had one.
  await page.goto(`${fixture.origin}/console/agents`);
  await page.getByText("Your session has expired").waitFor();
  await page.getByLabel("Email", { exact: true }).waitFor();
});

// A page address with a trailing slash names the same page, through sign-in and when
// signed in, and the address bar shows it without the slash (finding 1906).
test("a page address with a trailing slash opens that page", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = namedResource(await fixture.createNamespace("Trailing slash", { ready: true }));
  const { page } = await newPage(t, fixture);
  await loginThroughForm(page, fixture, "/console/namespaces/");
  await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
  assert.equal(new URL(page.url()).pathname, "/console/namespaces");
  await page.goto(`${fixture.origin}/console/agents/new/?namespace=${namespace.id}`);
  await page.locator("#create-agent-form").waitFor();
  const url = new URL(page.url());
  assert.equal(url.pathname + url.search, `/console/agents/new?namespace=${namespace.id}`);
  // Every trailing slash goes, not only the last; the query and tab stay.
  const agent = namedResource(await fixture.createAgent(namespace.id, "Trailing assistant"));
  await page.goto(`${fixture.origin}/console/agents//?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Agents" }).waitFor();
  const listUrl = new URL(page.url());
  assert.equal(listUrl.pathname + listUrl.search, `/console/agents?namespace=${namespace.id}`);
  const detail = `/console/agents/${agent.id}`;
  await page.goto(`${fixture.origin}${detail}///?namespace=${namespace.id}&tab=configuration`);
  await page.getByRole("heading", { name: "Trailing assistant" }).waitFor();
  const detailUrl = new URL(page.url());
  assert.equal(detailUrl.pathname, detail);
  assert.equal(detailUrl.searchParams.get("tab"), "configuration");
});

test("login ignores untrusted returns and resolves an opaque Agent key only after authentication", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = namedResource(await fixture.createNamespace("Shared Agent", { ready: true }));
  const agent = namedResource(await fixture.createAgent(namespace.id, "Shared Agent"));
  const { page } = await newPage(t, fixture);
  const key = "a".repeat(32);
  let lookups = 0;
  let allow = true;
  await page.route(`**/native-admin/return/${key}`, async (route) => {
    lookups += 1;
    if (!allow) {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "NOT_FOUND" } }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: { namespaceId: namespace.id, agentId: agent.id },
        meta: { requestId: "browser-return" },
      }),
    });
  });
  await page.goto(`${fixture.origin}/console/#native-agent=${key}`);
  await page.getByLabel("Email", { exact: true }).waitFor();
  assert.equal(lookups, 0);
  assert.equal(new URL(page.url()).hash, "");
  await page.getByLabel("Email", { exact: true }).fill(fixture.credentials.email);
  await page.getByLabel("Password").fill(fixture.credentials.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`**/console/agents/${agent.id}?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Shared Agent", exact: true }).waitFor();
  assert.equal(await page.getByRole("heading", { name: "Native admin UI" }).count(), 0);
  assert.equal(lookups, 1);
  expireSessions(fixture);
  await page.evaluate(() => globalThis.dispatchEvent(new Event("focus")));
  await page.getByText("Your session has expired.", { exact: true }).waitFor();
  allow = false;
  await page.getByLabel("Email", { exact: true }).fill(fixture.credentials.email);
  await page.getByLabel("Password").fill(fixture.credentials.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("heading", { name: "Shared Agent", exact: true }).waitFor();
  assert.equal(lookups, 1, "a readable Agent return must not replay its opaque native key");
  await page.goto(`${fixture.origin}/console/`);
  await page.waitForURL(/\/console\/agents(?:\?|$)/);
  assert.equal(lookups, 1);
  await page.goto(`${fixture.origin}/console/#native-agent=${key}`);
  await page.waitForURL(/\/console\/agents(?:\?|$)/);
  assert.equal(lookups, 2);
  assert.equal(new URL(page.url()).pathname, "/console/agents");
  for (const value of [
    "//evil.example",
    "https://evil.example",
    "/console/\\\\evil.example",
    "/console/%252f%252fevil.example",
    "/console/login",
    "/console/agents/not-an-agent",
  ]) {
    await page.goto(`${fixture.origin}/console/login?return=${encodeURIComponent(value)}`);
    await page.waitForURL(/\/console\/agents(?:\?|$)/);
    assert.equal(new URL(page.url()).origin, fixture.origin);
    assert.equal(new URL(page.url()).pathname, "/console/agents");
  }
  await page.goto(`${fixture.origin}/console/#native-agent=${key.toUpperCase()}`);
  await page.waitForURL(/\/console\/agents(?:\?|$)/);
  assert.equal(lookups, 2);
});

test("native recovery remains usable with exact Agent administer and no Namespace read", async (t) => {
  const cookieDomain = "oce.example.test";
  const consoleHost = `console.${cookieDomain}`;
  const nativeDomain = `agents.${cookieDomain}`;
  const fixture = await createBaseConsoleAppFixture(t, {
    defaultPresets: [defaultCodexPreset],
    originHost: consoleHost,
    publicOrigin: true,
    authCookieDomain: cookieDomain,
    development: { enabled: false },
    agentGatewayManagedMode: false,
    https: true,
    authSecureCookies: true,
    nativeAdmin: { enabled: true, domain: nativeDomain, sharedCookieDomain: cookieDomain },
    nativeAdminGatewayApiKey: async () => "native-admin-gateway-api-key",
    computeDriver: nativeAdminComputeDriver(
      "wss://private-gateway.example.invalid/native-recovery",
    ),
  });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Native recovery", { ready: true });
  const agent = await fixture.createAgent(
    namespace.id,
    "Native recovery Agent",
    nativeValues("native-recovery"),
  );
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const unsupported = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/agents/${agent.id}/native-admin`,
  );
  assert.equal(unsupported.data.status, "unsupported");
  await fixture.updateConfiguration(
    namespace.id,
    agent.configurationId,
    nativeAdminValues("native-recovery", unsupported.data.origin),
  );
  await fixture.seedActiveAgentRevision(
    namespace.id,
    agent.id,
    (await fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`)).data
      .activeRevisionId,
  );
  const native = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/agents/${agent.id}/native-admin`,
  );
  assert.equal(native.data.status, "available");
  const key = native.data.host.match(/^agent-([a-f0-9]{32})\./)?.[1];
  assert.ok(key);

  const recoveryAccount = (label: string, readNamespace: boolean, readAgent = false) =>
    fixture.createAccountWithPolicy(label, (principal) => {
      const administerRoleId = `role-${label}-administer`;
      fixture.policy.roles.push({
        id: administerRoleId,
        namespaceId: namespace.id,
        permissions: [
          { action: "administer", resourceKind: "agent" },
          ...(readAgent ? [{ action: "read" as const, resourceKind: "agent" as const }] : []),
        ],
      });
      fixture.policy.bindings.push({
        id: `binding-${label}-administer`,
        namespaceId: namespace.id,
        subjectKind: "identity",
        subjectId: principal.id,
        roleId: administerRoleId,
        resourceKind: "agent",
        resourceId: agent.id,
      });
      if (!readNamespace) {
        return;
      }
      const namespaceRoleId = `role-${label}-namespace-read`;
      fixture.policy.roles.push({
        id: namespaceRoleId,
        namespaceId: namespace.id,
        permissions: [{ action: "read", resourceKind: "namespace" }],
      });
      fixture.policy.bindings.push({
        id: `binding-${label}-namespace-read`,
        namespaceId: namespace.id,
        subjectKind: "identity",
        subjectId: principal.id,
        roleId: namespaceRoleId,
        resourceKind: "namespace",
        resourceId: namespace.id,
      });
    });
  const limited = await recoveryAccount("native-recovery-admin", false);
  const namespaceReader = await recoveryAccount("native-recovery-namespace-reader", true);
  const readableAgent = await recoveryAccount("native-recovery-readable-agent", true, true);

  for (const [account, agentReadAttempted] of [
    [limited, false],
    [namespaceReader, true],
  ] as const) {
    const { page } = await newPage(t, fixture, {
      args: [
        ...fixture.browserArgs,
        `--host-resolver-rules=MAP ${consoleHost} 127.0.0.1,MAP *.${nativeDomain} 127.0.0.1`,
      ],
    });
    const requests = apiRequests(page, fixture.origin);
    const namespaceAdmission = account === limited ? deferred() : null;
    if (namespaceAdmission !== null) {
      await page.route(
        "**/namespaces",
        async (route) => {
          await namespaceAdmission.promise;
          await route.continue();
        },
        { times: 1 },
      );
    }

    await page.goto(`${fixture.origin}/console/#native-agent=${key}`);
    await page.getByLabel("Email", { exact: true }).fill(account.credentials.email);
    await page.getByLabel("Password").fill(account.credentials.password);
    await page.getByRole("button", { name: "Sign in" }).click();

    if (namespaceAdmission !== null) {
      await page.waitForURL(`**/console/agents/${agent.id}?namespace=${namespace.id}`);
      await page.getByText("Checking Namespace access.", { exact: true }).waitFor();
      assert.equal(await page.getByRole("button", { name: "Copy Agent ID" }).count(), 0);
      assert.equal(await page.getByText(agent.id, { exact: true }).count(), 0);
      namespaceAdmission.resolve();
    }

    await page.getByRole("heading", { name: "Native admin UI" }).waitFor();
    const launch = page.getByRole("link", { name: "Open Agent UI", exact: true });
    await launch.waitFor();
    assert.equal(await launch.getAttribute("href"), native.data.url);
    assert.equal(await page.getByText("Namespace unavailable", { exact: true }).count(), 0);
    assert.equal(
      requests.some(
        ({ method, path }) =>
          method === "GET" && path === `/namespaces/${namespace.id}/agents/${agent.id}`,
      ),
      agentReadAttempted,
    );
    assert.equal(
      requests.some(
        ({ method, path }) =>
          method === "GET" &&
          path === `/namespaces/${namespace.id}/agents/${agent.id}/native-admin`,
      ),
      true,
    );
    if (account === limited) {
      for (const gate of ["/api/auth/session", "/namespaces"]) {
        const failures = gate === "/api/auth/session" ? 2 : 1;
        await page.route(`**${gate}`, (route) => route.fulfill({ status: 503 }), {
          times: failures,
        });
        await page.evaluate(() => globalThis.dispatchEvent(new Event("focus")));
        const unavailable = page.getByRole("heading", {
          name:
            gate === "/api/auth/session" ? "Session unavailable" : "Namespace access unavailable",
          exact: true,
        });
        for (let attempt = 0; attempt < failures; attempt += 1) {
          await unavailable.waitFor();
          await page.getByRole("button", { name: "Retry", exact: true }).click();
        }
        await launch.waitFor();
      }
      const statusPath = `/namespaces/${namespace.id}/agents/${agent.id}/native-admin`;
      const owner = await page.evaluate(() => {
        const stored = JSON.parse(
          globalThis.sessionStorage.getItem("occ.console.installationAccess") ?? "null",
        );
        return stored?.owner;
      });
      assert.equal(typeof owner, "string");
      await page.evaluate(
        ({ deniedOwner, deniedPath }) => {
          globalThis.sessionStorage.setItem(
            "occ.console.deniedReads",
            JSON.stringify({ owner: deniedOwner, paths: [deniedPath] }),
          );
        },
        { deniedOwner: owner, deniedPath: statusPath },
      );
      await page.goto(`${fixture.origin}/console/#native-agent=${key}`);
      await page.waitForURL(`**/console/agents/${agent.id}?namespace=${namespace.id}`);
      await launch.waitFor();

      const bindingIndex = fixture.policy.bindings.findIndex(
        (binding) => binding.id === "binding-native-recovery-admin-administer",
      );
      assert.notEqual(bindingIndex, -1);
      const [administerBinding] = fixture.policy.bindings.splice(bindingIndex, 1);
      assert.ok(administerBinding);
      await page.getByRole("button", { name: "Refresh access", exact: true }).click();
      await page
        .getByText(
          "Your account no longer has native access to this Agent. Ask an administrator to restore access, then refresh.",
          { exact: true },
        )
        .waitFor();
      assert.equal(await launch.isVisible(), false);
      fixture.policy.bindings.push(administerBinding);
      await page.getByRole("button", { name: "Refresh access", exact: true }).click();
      await launch.waitFor();

      expireSessions(fixture);
      await page.evaluate(() => globalThis.dispatchEvent(new Event("focus")));
      await page.getByText("Your session has expired.", { exact: true }).waitFor();
      await page.getByLabel("Email", { exact: true }).fill(account.credentials.email);
      await page.getByLabel("Password").fill(account.credentials.password);
      await page.getByRole("button", { name: "Sign in" }).click();
      await launch.waitFor();
      assert.equal(
        requests.filter(
          ({ method, path }) => method === "GET" && path === `/native-admin/return/${key}`,
        ).length,
        3,
      );

      // Even an account with its own native access must not inherit another user's return.
      expireSessions(fixture);
      await page.evaluate(() => globalThis.dispatchEvent(new Event("focus")));
      await page.getByText("Your session has expired.", { exact: true }).waitFor();
      await page.getByLabel("Email", { exact: true }).fill(namespaceReader.credentials.email);
      await page.getByLabel("Password").fill(namespaceReader.credentials.password);
      await page.getByRole("button", { name: "Sign in" }).click();
      await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
      assert.equal(requests.filter(({ path }) => path === `/native-admin/return/${key}`).length, 3);
    }
  }

  {
    const { page: expiryRevocationPage } = await newPage(t, fixture, {
      args: [
        ...fixture.browserArgs,
        `--host-resolver-rules=MAP ${consoleHost} 127.0.0.1,MAP *.${nativeDomain} 127.0.0.1`,
      ],
    });
    const expiryRequests = apiRequests(expiryRevocationPage, fixture.origin);
    const envelope = (data: unknown) => ({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data, meta: { requestId: "native-recovery-provider" } }),
    });
    await expiryRevocationPage.route("**/api/auth/providers", (route) =>
      route.fulfill(envelope({ google: true, sessionBinding: true })),
    );
    await expiryRevocationPage.goto(`${fixture.origin}/console/#native-agent=${key}`);
    await expiryRevocationPage
      .getByLabel("Email", { exact: true })
      .fill(readableAgent.credentials.email);
    await expiryRevocationPage.getByLabel("Password").fill(readableAgent.credentials.password);
    await expiryRevocationPage.getByRole("button", { name: "Sign in" }).click();
    await expiryRevocationPage
      .getByRole("heading", { name: "Native recovery Agent", exact: true })
      .waitFor();
    const expiryRestriction: Restriction = {
      id: "deny-native-return-agent-read-during-expiry",
      namespaceId: namespace.id,
      resourceKind: "agent",
      resourceId: agent.id,
      action: "read",
      effect: "deny",
    };
    fixture.policy.restrictions.push(expiryRestriction);
    expireSessions(fixture);
    await expiryRevocationPage.evaluate(() => globalThis.dispatchEvent(new Event("focus")));
    await expiryRevocationPage.getByText("Your session has expired.", { exact: true }).waitFor();
    await expiryRevocationPage
      .getByLabel("Email", { exact: true })
      .fill(readableAgent.credentials.email);
    await expiryRevocationPage.getByLabel("Password").fill(readableAgent.credentials.password);
    await expiryRevocationPage.route(
      "**/api/auth/session",
      (route) => route.fulfill({ status: 503 }),
      { times: 1 },
    );
    await expiryRevocationPage.getByRole("button", { name: "Sign in" }).click();
    await expiryRevocationPage
      .getByRole("heading", { name: "Session unavailable", exact: true })
      .waitFor();
    await expiryRevocationPage.getByRole("button", { name: "Retry", exact: true }).click();
    await expiryRevocationPage.getByRole("link", { name: "Open Agent UI", exact: true }).waitFor();
    assert.equal(
      expiryRequests.filter(
        ({ method, path }) => method === "GET" && path === `/native-admin/return/${key}`,
      ).length,
      1,
    );

    fixture.policy.restrictions.splice(fixture.policy.restrictions.indexOf(expiryRestriction), 1);
    await expiryRevocationPage.getByRole("button", { name: "Refresh", exact: true }).click();
    await expiryRevocationPage
      .getByRole("heading", { name: "Native recovery Agent", exact: true })
      .waitFor();
    fixture.policy.restrictions.push(expiryRestriction);
    expireSessions(fixture);
    await expiryRevocationPage.getByRole("button", { name: "Refresh", exact: true }).click();
    await expiryRevocationPage.getByText("Your session has expired.", { exact: true }).waitFor();
    await expiryRevocationPage
      .getByLabel("Email", { exact: true })
      .fill(readableAgent.credentials.email);
    await expiryRevocationPage.getByLabel("Password").fill(readableAgent.credentials.password);
    await expiryRevocationPage.getByRole("button", { name: "Sign in" }).click();
    await expiryRevocationPage.getByRole("link", { name: "Open Agent UI", exact: true }).waitFor();
    assert.equal(
      expiryRequests.filter(
        ({ method, path }) => method === "GET" && path === `/native-admin/return/${key}`,
      ).length,
      1,
    );

    fixture.policy.restrictions.splice(fixture.policy.restrictions.indexOf(expiryRestriction), 1);
    await expiryRevocationPage.getByRole("button", { name: "Refresh", exact: true }).click();
    await expiryRevocationPage
      .getByRole("heading", { name: "Native recovery Agent", exact: true })
      .waitFor();
    const providerAttemptId = "r".repeat(43);
    let providerSessionKey: string | undefined;
    await expiryRevocationPage.route("**/api/auth/providers/google/start", async (route) => {
      providerSessionKey = await expiryRevocationPage.evaluate(
        async ({ email, password }) => {
          const signedIn = await fetch("/api/auth/sign-in/email", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ email, password }),
          });
          if (!signedIn.ok) {
            throw new Error(`Provider sign-in failed: ${signedIn.status}`);
          }
          const session = await fetch("/api/auth/session");
          const body = (await session.json()) as { data?: { sessionKey?: unknown } };
          if (typeof body.data?.sessionKey !== "string") {
            throw new Error("Provider session binding is missing");
          }
          return body.data.sessionKey;
        },
        {
          email: readableAgent.credentials.email,
          password: readableAgent.credentials.password,
        },
      );
      await route.fulfill(
        envelope({
          url: "https://accounts.google.com/o/oauth2/v2/auth?client_id=native-recovery",
          attemptId: providerAttemptId,
        }),
      );
    });
    await expiryRevocationPage.route("https://accounts.google.com/**", async (route) => {
      await route.fulfill({ status: 302, headers: { location: `${fixture.origin}/console/` } });
    });
    await expiryRevocationPage.route("**/api/auth/providers/google/result", (route) => {
      assert.equal(typeof providerSessionKey, "string");
      return route.fulfill(envelope({ sessionKey: providerSessionKey }));
    });
    fixture.policy.restrictions.push(expiryRestriction);
    expireSessions(fixture);
    await expiryRevocationPage.evaluate(() => globalThis.dispatchEvent(new Event("focus")));
    await expiryRevocationPage.getByText("Your session has expired.", { exact: true }).waitFor();
    await expiryRevocationPage.getByRole("button", { name: "Continue with Google" }).click();
    await expiryRevocationPage.getByRole("link", { name: "Open Agent UI", exact: true }).waitFor();
    assert.equal(
      expiryRequests.filter(
        ({ method, path }) => method === "GET" && path === `/native-admin/return/${key}`,
      ).length,
      1,
    );
    fixture.policy.restrictions.splice(fixture.policy.restrictions.indexOf(expiryRestriction), 1);
    await expiryRevocationPage.getByRole("button", { name: "Refresh", exact: true }).click();
    await expiryRevocationPage
      .getByRole("heading", { name: "Native recovery Agent", exact: true })
      .waitFor();
    fixture.policy.restrictions.push(expiryRestriction);
    expireSessions(fixture);
    await expiryRevocationPage.evaluate(() => globalThis.dispatchEvent(new Event("focus")));
    await expiryRevocationPage.getByText("Your session has expired.", { exact: true }).waitFor();
    await expiryRevocationPage.getByLabel("Email", { exact: true }).fill(limited.credentials.email);
    await expiryRevocationPage.getByLabel("Password").fill(limited.credentials.password);
    await expiryRevocationPage.getByRole("button", { name: "Sign in" }).click();
    await expiryRevocationPage.waitForURL(/\/console\/agents$/);
    await expiryRevocationPage.getByRole("heading", { name: "Agents", exact: true }).waitFor();
    assert.equal(await expiryRevocationPage.getByText(agent.id, { exact: true }).count(), 0);
    assert.equal(
      await expiryRevocationPage.getByRole("button", { name: "Copy Agent ID" }).count(),
      0,
    );
    assert.equal(
      await expiryRevocationPage.getByRole("link", { name: "Open Agent UI", exact: true }).count(),
      0,
    );
    assert.equal(
      expiryRequests.filter(
        ({ method, path }) => method === "GET" && path === `/native-admin/return/${key}`,
      ).length,
      1,
    );
    fixture.policy.restrictions.splice(fixture.policy.restrictions.indexOf(expiryRestriction), 1);
  }

  for (const [resourceKind, transientGate] of [
    ["agent", "/api/auth/session"],
    ["namespace", "/namespaces"],
  ] as const) {
    const { page: revokedPage } = await newPage(t, fixture, {
      args: [
        ...fixture.browserArgs,
        `--host-resolver-rules=MAP ${consoleHost} 127.0.0.1,MAP *.${nativeDomain} 127.0.0.1`,
      ],
    });
    await revokedPage.goto(`${fixture.origin}/console/#native-agent=${key}`);
    await revokedPage.getByLabel("Email", { exact: true }).fill(fixture.credentials.email);
    await revokedPage.getByLabel("Password").fill(fixture.credentials.password);
    await revokedPage.getByRole("button", { name: "Sign in" }).click();
    await revokedPage
      .getByRole("heading", { name: "Native recovery Agent", exact: true })
      .waitFor();
    await revokedPage.route(`**${transientGate}`, (route) => route.fulfill({ status: 503 }), {
      times: 1,
    });
    await revokedPage.evaluate(() => globalThis.dispatchEvent(new Event("focus")));
    await revokedPage
      .getByRole("heading", {
        name:
          transientGate === "/api/auth/session"
            ? "Session unavailable"
            : "Namespace access unavailable",
        exact: true,
      })
      .waitFor();
    await revokedPage.getByRole("button", { name: "Retry", exact: true }).click();
    await revokedPage
      .getByRole("heading", { name: "Native recovery Agent", exact: true })
      .waitFor();
    const edit = revokedPage.getByRole("button", { name: "Edit Configuration", exact: true });
    const editor = revokedPage.getByLabel("Configuration JSON", { exact: true });
    if (resourceKind === "agent") {
      await revokedPage.getByRole("button", { name: "Open draft", exact: true }).first().click();
      await revokedPage.getByRole("tab", { name: "Configuration", exact: true }).click();
      await edit.click();
      await editor.fill(JSON.stringify(nativeValues("discard-on-revocation")));
    }
    const restriction: Restriction = {
      id: `deny-native-return-${resourceKind}-read`,
      namespaceId: namespace.id,
      resourceKind,
      resourceId: resourceKind === "agent" ? agent.id : namespace.id,
      action: "read",
      effect: "deny",
    };
    fixture.policy.restrictions.push(restriction);
    await revokedPage.evaluate(() => globalThis.dispatchEvent(new Event("focus")));
    await revokedPage.getByRole("heading", { name: "Native admin UI", exact: true }).waitFor();
    await revokedPage.getByRole("link", { name: "Open Agent UI", exact: true }).waitFor();
    assert.equal(await revokedPage.getByRole("heading", { name: "Access denied" }).count(), 0);
    fixture.policy.restrictions.splice(fixture.policy.restrictions.indexOf(restriction), 1);
    if (resourceKind === "agent") {
      await revokedPage.getByRole("button", { name: "Refresh", exact: true }).click();
      await edit.or(editor).first().waitFor();
      if (!(await editor.isVisible())) {
        await edit.click();
      }
      assert.equal((await editor.inputValue()).includes("discard-on-revocation"), false);

      // A Configuration refusal is not a loss of Agent read. Never retry it as native recovery.
      const configurationPath = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
      const deniedConfiguration: Restriction = {
        ...restriction,
        resourceKind: "configuration",
        resourceId: agent.configurationId,
      };
      fixture.policy.restrictions.push(deniedConfiguration);
      const reads = apiRequests(revokedPage, fixture.origin);
      const refused = responseTo(revokedPage, "GET", fixture.origin + configurationPath);
      await revokedPage.evaluate(() => globalThis.dispatchEvent(new Event("focus")));
      assert.equal((await refused).status(), 403);
      await revokedPage.getByRole("heading", { name: "Access denied", exact: true }).waitFor();
      assert.equal(reads.filter(({ path }) => path === configurationPath).length, 1);
      fixture.policy.restrictions.splice(
        fixture.policy.restrictions.indexOf(deniedConfiguration),
        1,
      );
    }
  }

  for (const resourceKind of ["agent", "namespace"] as const) {
    const { page: refreshedPage } = await newPage(t, fixture, {
      args: [
        ...fixture.browserArgs,
        `--host-resolver-rules=MAP ${consoleHost} 127.0.0.1,MAP *.${nativeDomain} 127.0.0.1`,
      ],
    });
    const refreshedRequests = apiRequests(refreshedPage, fixture.origin);
    await refreshedPage.goto(`${fixture.origin}/console/#native-agent=${key}`);
    await refreshedPage.getByLabel("Email", { exact: true }).fill(fixture.credentials.email);
    await refreshedPage.getByLabel("Password").fill(fixture.credentials.password);
    await refreshedPage.getByRole("button", { name: "Sign in" }).click();
    await refreshedPage
      .getByRole("heading", { name: "Native recovery Agent", exact: true })
      .waitFor();
    const fullLoadRestriction: Restriction = {
      id: `deny-native-return-${resourceKind}-read-on-refresh`,
      namespaceId: namespace.id,
      resourceKind,
      resourceId: resourceKind === "agent" ? agent.id : namespace.id,
      action: "read",
      effect: "deny",
    };
    fixture.policy.restrictions.push(fullLoadRestriction);
    await refreshedPage.getByRole("button", { name: "Refresh", exact: true }).click();
    await refreshedPage.getByRole("heading", { name: "Native admin UI", exact: true }).waitFor();
    await refreshedPage.getByRole("link", { name: "Open Agent UI", exact: true }).waitFor();
    expireSessions(fixture);
    await refreshedPage.evaluate(() => globalThis.dispatchEvent(new Event("focus")));
    await refreshedPage.getByText("Your session has expired.", { exact: true }).waitFor();
    await refreshedPage.getByLabel("Email", { exact: true }).fill(fixture.credentials.email);
    await refreshedPage.getByLabel("Password").fill(fixture.credentials.password);
    await refreshedPage.getByRole("button", { name: "Sign in" }).click();
    await refreshedPage.getByRole("link", { name: "Open Agent UI", exact: true }).waitFor();
    assert.equal(
      refreshedRequests.filter(
        ({ method, path }) => method === "GET" && path === `/native-admin/return/${key}`,
      ).length,
      2,
    );
    fixture.policy.restrictions.splice(fixture.policy.restrictions.indexOf(fullLoadRestriction), 1);
  }
});

test("a refused provider exchange discards its pending login destination", async (t) => {
  const { fixture, namespace } = await signInNamespace(t, "Refused login");
  const agent = namedResource(await fixture.createAgent(namespace.id, "Old destination"));
  const { page } = await newPage(t, fixture);
  await offerGoogle(page, "e".repeat(43));
  await redirectGoogle(page, fixture);
  await page.route("**/api/auth/providers/google/result", (route) =>
    route.fulfill(
      apiErrorResponse(401, "UNAUTHENTICATED", "Google sign-in could not be confirmed."),
    ),
  );
  await page.goto(`${fixture.origin}/console/agents/${agent.id}?namespace=${namespace.id}`);
  const refused = responseTo(page, "POST", fixture.origin + "/api/auth/providers/google/result");
  await page.getByRole("button", { name: "Continue with Google" }).click();
  assert.equal((await refused).status(), 401);
  await page.getByText(GOOGLE_EXCHANGE_REFUSED, { exact: true }).waitFor();
  assert.equal(
    await page.evaluate(() => sessionStorage.getItem("occ.console.providerAttempt")),
    null,
  );
  await confirmPassword(page, fixture);
  await page.getByRole("link", { name: agent.name, exact: true }).waitFor();
  assert.equal(new URL(page.url()).pathname, "/console/agents");
});

test("Agent recovery survives a transient session check and tab refocus", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = namedResource(await fixture.createNamespace("Recovery retry", { ready: true }));
  const agent = namedResource(await fixture.createAgent(namespace.id, "Recovery retry Agent"));
  const { page } = await newPage(t, fixture);
  await login(page, fixture);
  await page.getByRole("button", { name: "Create Agent", exact: true }).waitFor();
  const key = "a".repeat(32);
  const pattern = `**/native-admin/return/${key}`;
  const held = await holdRoute(
    t,
    page,
    pattern,
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          data: { namespaceId: namespace.id, agentId: agent.id },
          meta: { requestId: "browser-retry" },
        }),
      }),
    { fetchBeforeHold: false },
  );
  t.after(() => held.release());
  await page.route(
    "**/api/auth/session",
    (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "UNAVAILABLE" } }),
      }),
    { times: 1 },
  );
  await page.goto(`${fixture.origin}/console/#native-agent=${key}`);
  await page.getByText("Session unavailable", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Retry" }).click();
  await held.waitForRelease();
  await page.evaluate(() => globalThis.dispatchEvent(new Event("focus")));
  held.release();
  await page.waitForURL(`**/console/agents/${agent.id}?namespace=${namespace.id}`);
});

test("a naturally expired session returns to the requested page after sign-in", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = namedResource(
    await fixture.createNamespace("Expired session", { ready: true }),
  );
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.locator("#create-agent-form").waitFor();
  // The button shows before the Namespace's Preset read returns, and that read must not find
  // the expiry. Expire the actual session: the controller must reject it before returning to
  // login.
  await expireSessionsWhenSettled(page, fixture);
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByLabel("Email", { exact: true }).waitFor();
  await page.getByLabel("Email", { exact: true }).fill(fixture.credentials.email);
  await page.getByLabel("Password").fill(fixture.credentials.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
  assert.equal(new URL(page.url()).pathname, "/console/namespaces");
});

test("session expiry after a failed check returns to the requested page", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = namedResource(
    await fixture.createNamespace("Interrupted expiry", { ready: true }),
  );
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  await login(page, fixture, `/console/agents/new?namespace=${namespace.id}`);
  await page.locator("#create-agent-form").waitFor();
  await page.route(
    "**/api/auth/session",
    (route) =>
      route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "UNAVAILABLE" } }),
      }),
    { times: 1 },
  );
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByText("Session unavailable", { exact: true }).waitFor();
  // The Preset read may still be out (see the test above); Retry must find the expiry.
  await expireSessionsWhenSettled(page, fixture);
  await page.getByRole("button", { name: "Retry" }).click();
  await page.getByLabel("Email", { exact: true }).fill(fixture.credentials.email);
  await page.getByLabel("Password").fill(fixture.credentials.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
  assert.equal(new URL(page.url()).pathname, "/console/namespaces");
});

test("expiry on an active Agent page returns safely and rechecks denied access", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = namedResource(await fixture.createNamespace("Active expiry", { ready: true }));
  const agent = namedResource(await fixture.createAgent(namespace.id, "Expired page Agent"));
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const target = `/console/agents/${agent.id}?namespace=${namespace.id}&tab=configuration`;
  await login(page, fixture, target);
  await page.getByRole("heading", { name: "Expired page Agent", exact: true }).waitFor();
  await waitForSettledView(page);
  const requests = apiRequests(page, fixture.origin);

  // A foreground recheck discovers real expiry without navigating away from this Agent.
  await expireSessionsWhenSettled(page, fixture);
  await page.evaluate(() => globalThis.dispatchEvent(new Event("focus")));
  await page.getByText("Your session has expired").waitFor();
  await expectNoText(page, /Expired page Agent/, () => waitForIdleFetches(page));
  fixture.policy.restrictions.push({
    id: "deny-expired-agent-read",
    namespaceId: namespace.id,
    resourceKind: "agent",
    resourceId: agent.id,
    action: "read",
    effect: "deny",
  });

  await page.getByLabel("Email", { exact: true }).fill(fixture.credentials.email);
  await page.getByLabel("Password").fill(fixture.credentials.password);
  const deniedAgent = page.waitForResponse(
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`,
  );
  await page.getByRole("button", { name: "Sign in" }).click();
  assert.equal((await deniedAgent).status(), 403);
  await page.getByRole("heading", { name: "Access denied", exact: true }).waitFor();
  assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, target);
  await settlePageRequests(page);
  assert.deepEqual(
    writeRequests(requests).map(({ method, path }) => ({ method, path })),
    [{ method: "POST", path: "/api/auth/sign-in/email" }],
  );
  assert.equal(await page.getByLabel("Password").count(), 0, "403 must not restart login");
});
