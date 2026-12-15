import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { join } from "node:path";
import { chromium, type Locator, type Page } from "playwright";
import { Check } from "typebox/value";

import {
  AgentListResponse,
  AgentReadResponse,
  type NamespaceWire,
} from "../../packages/contracts/src/api/resources.ts";
import type { InMemoryPlatformState } from "../../packages/occ/src/index.ts";

import {
  AGENT_READ,
  apiRequests,
  createSlackSourceConsoleFixture,
  denyRevisionRead,
  detailUrl,
  expireSessions,
  fileBrowser,
  grantMember,
  hasFocus,
  holdRequests,
  login,
  nativeValues,
  newPage,
  nonAuthWriteRequests,
  recordFocusTrail,
  settledView,
  stopFocusTrail,
  waitForEnabled,
  waitForInputValue,
} from "./console-agents-browser-helpers.ts";
import { trackSettledFetches, waitForIdleFetches } from "./console-fetch-accounting.ts";
import { openAdvancedSettings } from "./console-agents-ui-test-support.ts";
import { confirmAgentAction, responseTo } from "./console-action-helpers.ts";
import {
  focusedLabel,
  fulfillMethod,
  heldView,
  refocus,
  refocusHeld,
  tagView,
  viewTag,
  waitForFocusedLabel,
} from "./console-refocus-helpers.ts";
import { slackAgentValues } from "./console-slack-agent.ts";
import { createConsoleAppFixture } from "../helpers/console-app.mjs";
import { createReadyConsoleNamespace } from "../helpers/console-ready-namespace.ts";
import { waitForResult, within } from "../helpers/wait-for.ts";
import { apiErrorResponse, proxyErrorResponse } from "../helpers/api-error-response.ts";
import { deleteRefused, VERSION_READ_DENIED_HEADING } from "../helpers/refusal-text.mjs";
import { grantRole, liftRestriction, restrict } from "../helpers/iam-grants.ts";

// Every test opens its own context in one Chromium per file.
const browser = fileBrowser();

const namedProvider = {
  key: "partner",
  route: "oidc/partner",
  label: "Partner SSO",
  authorizationUrl: "https://partner.example.test/authorize",
};

test("a pending sign-in keeps keyboard focus without taking it back after a refusal", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  for (const attempt of ["password", "provider", "named", "move", "late OIDC"] as const) {
    const named = attempt === "named";
    const provider = attempt === "provider" || named;
    const lateDiscovery = attempt === "late OIDC";
    const { page } = await newPage(t, fixture, {
      browser,
      context: { viewport: provider ? { width: 390, height: 844 } : { width: 1440, height: 900 } },
    });
    const outsideOrigins: string[] = [];
    await page.route("**/*", (route) => {
      const origin = new URL(route.request().url()).origin;
      if (origin === fixture.origin) {
        return route.fallback();
      }
      outsideOrigins.push(origin);
      return route.abort();
    });
    // Model named discovery and its start refusal. The Controller still handles
    // the unconfigured Google route and wrong passwords.
    await page.route("**/api/auth/providers", (route) =>
      route.fulfill({
        json: {
          data: {
            password: true,
            google: true,
            oidc: false,
            oidcProviders: [namedProvider],
            sessionBinding: true,
          },
          meta: {},
        },
      }),
    );
    const discovery = lateDiscovery
      ? await holdRequests(t, page, `${fixture.origin}/api/auth/providers`, {
          once: true,
          method: "GET",
          fulfill: {
            json: {
              data: {
                password: true,
                google: true,
                oidc: true,
                oidcSignIn: {
                  label: "Example SSO",
                  authorizationUrl: "https://sso.example.invalid/authorize",
                },
              },
              meta: {},
            },
          },
        })
      : null;
    await page.goto(`${fixture.origin}/console/login`);
    const submit = page.getByRole("button", { name: "Sign in", exact: true });
    const google = page.getByRole("button", { name: "Continue with Google", exact: true });
    const password = page.getByLabel("Password", { exact: true });
    if (discovery) {
      await discovery.requested;
      await page.getByRole("button", { name: "Recovery sign-in", exact: true }).click();
    } else {
      await google.waitFor();
    }
    await page.getByLabel("Email", { exact: true }).fill("synthetic@example.invalid");
    await password.fill("not-the-password");
    await page.keyboard.press("Tab");
    if (provider) {
      await page.keyboard.press("Tab");
    }
    const partner = page.getByRole("button", { name: "Continue with Partner SSO", exact: true });
    if (named) {
      await page.keyboard.press("Tab");
    }
    const providerButton = named ? partner : google;
    const trigger = provider ? providerButton : submit;
    const sibling = provider ? submit : google;
    assert.equal(await hasFocus(trigger), true, `${attempt}: keyboard reaches the control`);

    const providerRoute = named ? "oidc/partner" : "google";
    const path = provider
      ? `/api/auth/providers/${providerRoute}/start`
      : "/api/auth/sign-in/email";
    const url = `${fixture.origin}${path}`;
    const requests = apiRequests(page, fixture.origin);
    const held = await holdRequests(t, page, url, {
      once: true,
      method: "POST",
      ...(named
        ? { fulfill: apiErrorResponse(403, "FORBIDDEN", "Partner SSO sign-in is unavailable.") }
        : { afterServer: true }),
    });
    const answered = responseTo(page, "POST", url);
    await page.keyboard.press("Enter");
    const upstream = await held.requested;
    const expectedStatus = provider ? 403 : 401;
    if (!named) {
      assert.ok(upstream, "the real Controller must answer before the hold");
      assert.equal(upstream.status(), expectedStatus);
    }
    assert.equal(await hasFocus(trigger), true, `${attempt}: focus stays during the request`);
    const oidc = page.getByRole("button", { name: "Continue with Example SSO", exact: true });
    if (discovery) {
      // Discovery can add a provider while a password request is already pending.
      discovery.release();
      await oidc.waitFor();
      assert.notEqual(await oidc.getAttribute("disabled"), null);
      assert.equal(await hasFocus(trigger), true);
    }
    assert.equal(await trigger.getAttribute("aria-disabled"), "true");
    assert.notEqual(await sibling.getAttribute("disabled"), null);
    if (named) {
      assert.notEqual(await google.getAttribute("disabled"), null);
    }
    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    if (attempt === "move") {
      await page.keyboard.press("Shift+Tab");
      assert.equal(await hasFocus(password), true);
    }

    held.release();
    assert.equal((await answered).status(), expectedStatus);
    const refusal = provider
      ? `${named ? "Partner SSO" : "Google"} sign-in is unavailable. Try again or use your password.`
      : "Could not sign in. Check your email and password.";
    await page.getByText(refusal, { exact: true }).waitFor();
    assert.equal(await hasFocus(attempt === "move" ? password : trigger), true);
    assert.equal(await trigger.isEnabled(), true);
    assert.equal(await sibling.isEnabled(), true);
    if (named) {
      assert.equal(await google.isEnabled(), true);
    }
    if (discovery) {
      assert.equal(await oidc.isEnabled(), true);
    }
    assert.equal(
      requests.filter((request) => request.method === "POST" && request.path === path).length,
      1,
    );
    assert.deepEqual(outsideOrigins, []);
    await page.close();
  }
});

// A navigation that holds the shown page keeps focus on its heading (findings 1626, 1636), but a
// refocus recheck does not: the list stays inert while we check access, then the reader can
// continue from the same link. Moving to the navigation during the check is a new focus choice.
test("refocusing the Agents list restores its focused link unless the reader moved on", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Refocus focus");
  await fixture.createAgent(namespace.id, "Refocus Agent", nativeValues("v1"));
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  const link = page.locator(settledView).getByRole("link", { name: "Refocus Agent" });
  await link.waitFor();
  const onHeading = () =>
    page.evaluate(
      () => globalThis.document.activeElement === globalThis.document.querySelector(".content h1"),
    );
  const navigation = page.getByRole("link", { name: "Namespaces", exact: true });
  for (const expectedFocus of [link, navigation]) {
    // Let the row reads finish so the held check is the session's, not a deployment's.
    await page.getByText("Reading deployment…").first().waitFor({ state: "detached" });
    await link.focus();
    assert.equal(await hasFocus(link), true);
    const read = await holdRequests(t, page, "**/api/auth/session", { once: true });
    await refocus(page);
    await read.requested;
    await page.locator(heldView).waitFor();
    assert.equal(await onHeading(), false, "the held list leaves focus off its heading");
    if (expectedFocus === navigation) {
      await navigation.focus();
    }
    read.release();
    await link.waitFor();
    assert.equal(await hasFocus(expectedFocus), true, "keep the reader's place after the check");
  }
});

test("Agents Retry restores the interrupted search selection unless the reader moved on", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Search recovery");
  await fixture.createAgent(namespace.id, "Fleet Report", nativeValues("fleet-report"));
  const { credentials } = await fixture.createNamespaceMember("reader", namespace.id, AGENT_READ);
  const { page } = await newPage(t, fixture, { browser });
  await trackSettledFetches(page);
  const path = `/console/agents?namespace=${namespace.id}`;
  const api = `${fixture.origin}/namespaces/${namespace.id}/agents`;
  await login(page, fixture, path, credentials);
  const view = page.locator(settledView);
  const search = view.getByRole("searchbox", { name: "Search Agents", exact: true });
  const retry = view.getByRole("button", { name: "Retry", exact: true });
  const row = view.getByRole("link", { name: "Fleet Report", exact: true });
  const loading = page.getByRole("heading", { name: "Loading…", exact: true });
  const statuses: number[] = [];
  await search.waitFor();
  await waitForIdleFetches(page);
  page.on("response", (response) => {
    if (response.url() === api && response.request().method() === "GET") {
      statuses.push(response.status());
    }
  });

  const holdFailure = (status: number, retryAfter = false) =>
    holdRequests(t, page, api, {
      once: true,
      method: "GET",
      fulfill: {
        ...(status === 503
          ? apiErrorResponse(status, "DEPENDENCY_UNAVAILABLE", "Try again.")
          : proxyErrorResponse(status)),
        ...(retryAfter ? { headers: { "retry-after": "60" } } : {}),
      },
    });
  const expectRetry = async (expected: number[], focused = true) => {
    await retry.waitFor();
    await waitForIdleFetches(page);
    assert.deepEqual(statuses, expected, "recovery waits for explicit Retry");
    assert.equal(await search.count(), 0);
    assert.equal(await row.count(), 0, "an unavailable list withholds Agent rows");
    assert.equal(await hasFocus(retry), focused);
  };

  for (const attempt of ["restore", "move", "retry-after"] as const) {
    statuses.length = 0;
    await search.fill("Fleet Rep");
    await search.evaluate((input: HTMLInputElement) => input.setSelectionRange(6, 9, "backward"));
    assert.equal(await hasFocus(search), true);
    const status = attempt === "move" ? 502 : 503;
    const failure = await holdFailure(status, attempt === "retry-after");
    await refocus(page);
    await failure.requested;
    failure.release();
    await expectRetry([status], attempt !== "retry-after");
    if (attempt === "retry-after") {
      break;
    }

    const expected = [status];
    if (attempt === "restore") {
      // A second temporary failure keeps the same selection and returns focus to the new Retry.
      const again = await holdFailure(503);
      try {
        await page.keyboard.press("Enter");
        await again.requested;
        await loading.waitFor();
      } finally {
        again.release();
      }
      expected.push(503);
      await expectRetry(expected);
    }

    const pending = await holdRequests(t, page, api, {
      once: true,
      method: "GET",
      afterServer: true,
    });
    try {
      await page.keyboard.press("Enter");
      const response = await pending.requested;
      assert.equal(response?.status(), 200, "the real Controller readmits the list");
      if (attempt === "move") {
        // Let the slow load transfer focus to its replacement heading before the reader moves.
        const heading = page.locator(".content h1");
        await loading.waitFor();
        assert.equal(await hasFocus(heading), true);
        const account = page.locator(".account-toggle");
        await account.focus();
        assert.equal(await hasFocus(account), true);
        await heading.focus();
        assert.equal(await hasFocus(heading), true);
      }
    } finally {
      pending.release();
    }
    await search.waitFor();
    await row.waitFor();
    assert.equal(page.url(), `${fixture.origin}${path}`);
    assert.deepEqual(statuses, [...expected, 200]);
    assert.equal(await search.inputValue(), "Fleet Rep");
    assert.equal(await hasFocus(search), attempt === "restore");
    if (attempt === "restore") {
      const direction = await search.evaluate(
        (input: HTMLInputElement) => input.selectionDirection,
      );
      assert.equal(direction, "backward");
      await page.keyboard.press("r");
      assert.equal(await search.inputValue(), "Fleet r", "typing replaces the original selection");
    }
  }
});

test("Back keeps the keyboard-focused Agent in view when the filtered list changes", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Report workspace");
  const query = "Fleet Report";
  await fixture.createAgent(namespace.id, "Fleet Report 02", nativeValues("report-02"));
  const target = await fixture.createAgent(
    namespace.id,
    "Fleet Report 03",
    nativeValues("report-03"),
  );
  await fixture.createAgent(namespace.id, "Fleet Report 04", nativeValues("report-04"));
  const unrelated = await fixture.createAgent(namespace.id, "Inventory", nativeValues("inventory"));
  const { credentials } = await fixture.createNamespaceMember(
    "report-reader",
    namespace.id,
    AGENT_READ,
  );
  const viewport = { width: 390, height: 844 };
  const { page } = await newPage(t, fixture, { browser, context: { viewport } });
  await trackSettledFetches(page);
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`, credentials);

  const view = page.locator(settledView);
  const search = view.getByRole("searchbox", { name: "Search Agents", exact: true });
  const list = view.getByRole("table", { name: "Agents", exact: true });
  const link = (name: string) => list.getByRole("link", { name, exact: true });
  const opened = link(target.name);
  const detailHeading = page.getByRole("heading", { level: 1, name: target.name, exact: true });
  await opened.waitFor();
  const requests = apiRequests(page, fixture.origin);
  const listUrl = page.url();

  await search.focus();
  await page.keyboard.insertText(query);
  await waitForIdleFetches(page);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  assert.equal(await hasFocus(opened), true, "Down Arrow reaches the second match");
  await page.keyboard.press("Enter");
  await detailHeading.waitFor();
  await view.waitFor();
  await waitForIdleFetches(page);

  // Another caller inserts an earlier match, moving the opened Agent below the fold on return.
  const added = await fixture.createAgent(
    namespace.id,
    "Fleet Report 01",
    nativeValues("report-01"),
  );
  const agentsUrl = `${fixture.origin}/namespaces/${namespace.id}/agents`;
  const returned = responseTo(page, "GET", agentsUrl);
  await page.goBack();
  const response = await returned;
  assert.equal(response.status(), 200);
  const body: unknown = await response.json();
  assert.ok(Check(AgentListResponse, body), "the Controller returned an Agents list");
  assert.ok(
    body.data.some(({ id }) => id === target.id),
    "the first list includes the target",
  );
  await page.waitForURL(listUrl);
  await link(added.name).waitFor();
  await waitForIdleFetches(page);

  assert.equal(await search.inputValue(), query);
  assert.equal(await link(unrelated.name).count(), 0, "the saved filter excludes unrelated Agents");
  assert.equal(await hasFocus(opened), true, "Back restores focus to the opened Agent");
  const fullyInView = async (control: Locator) => {
    const box = await control.boundingBox();
    return Boolean(
      box &&
      box.width > 0 &&
      box.height > 0 &&
      box.x >= 0 &&
      box.x + box.width <= viewport.width &&
      box.y >= 0 &&
      box.y + box.height <= viewport.height,
    );
  };
  assert.equal(await fullyInView(opened), true, "the focused Agent link is within the viewport");

  // A late keyboard choice should stay in view when Back reuses the unchanged list.
  const selector = page.getByRole("combobox", { name: "Namespace", exact: true });
  await tagView(page);
  await page.mouse.move(viewport.width / 2, viewport.height / 2);
  await page.mouse.wheel(0, viewport.height);
  await page.waitForFunction(() => {
    const selector = document.querySelector("#namespace-selector");
    return selector && selector.getBoundingClientRect().bottom <= 0;
  });
  await page.keyboard.press("Enter");
  await detailHeading.waitFor();
  await view.waitFor();
  await waitForIdleFetches(page);
  const detailScrollY = await page.evaluate(() => window.scrollY);
  assert.equal(await fullyInView(detailHeading), true, "the Agent heading starts fully in view");
  const detailHeadingTop = await detailHeading.evaluate((node) => node.getBoundingClientRect().top);
  const status = page.getByRole("status").filter({ hasText: /^Still checking…$/u });

  const read = await holdRequests(t, page, agentsUrl, {
    once: true,
    method: "GET",
    afterServer: true,
  });
  const delivered = responseTo(page, "GET", agentsUrl);
  try {
    await page.goBack();
    assert.equal(
      (await read.requested)?.status(),
      200,
      "the Controller admitted the unchanged list",
    );
    await page.locator(heldView).waitFor();
    // Sample after native history restoration and before the reader moves focus.
    const heldScrollY = await page.evaluate(
      () => new Promise<number>((resolve) => requestAnimationFrame(() => resolve(window.scrollY))),
    );
    assert.equal(
      heldScrollY,
      detailScrollY,
      "Back keeps the outgoing Agent at its previous scroll position",
    );
    assert.equal(
      await fullyInView(detailHeading),
      true,
      "the held Agent heading stays fully in view",
    );
    await status.waitFor();
    assert.equal(await fullyInView(status), true, "the delayed status is fully in view");
    assert.equal(
      await detailHeading.evaluate((node) => node.getBoundingClientRect().top),
      detailHeadingTop,
      "the delayed status leaves the held Agent heading in place",
    );
    await waitForEnabled(selector);
    assert.equal(await hasFocus(selector), false, "focus starts outside the Namespace selector");
    for (let step = 0; step < 6 && !(await hasFocus(selector)); step += 1) {
      await page.keyboard.press("Tab");
    }
    assert.equal(await hasFocus(selector), true, "Tab reached the Namespace selector");
    assert.equal(await fullyInView(selector), true, "the chosen selector is fully in the viewport");
  } finally {
    read.release();
  }
  assert.equal((await delivered).status(), 200);
  await page.waitForURL(listUrl);
  await opened.waitFor();
  await waitForIdleFetches(page);
  assert.equal(await status.count(), 0, "the status leaves with the held Agent");
  assert.equal(await viewTag(page), "kept", "Back reused the unchanged list");
  assert.equal(await hasFocus(selector), true, "Back keeps focus on the Namespace selector");
  assert.equal(
    await fullyInView(selector),
    true,
    "the focused Namespace selector stays fully in view",
  );

  // Reopen the Agent. On this return the list no longer contains its focus target.
  await opened.focus();
  await page.keyboard.press("Enter");
  await detailHeading.waitFor();
  await view.waitFor();
  await waitForIdleFetches(page);
  await fulfillMethod(page, agentsUrl, "GET", {
    status: 200,
    json: { ...body, data: body.data.filter(({ id }) => id !== target.id) },
  });
  const reread = responseTo(page, "GET", agentsUrl);
  await page.goBack();
  assert.equal((await reread).status(), 200);
  await page.waitForURL(listUrl);
  await link(added.name).waitFor();
  await waitForIdleFetches(page);

  assert.equal(await search.inputValue(), query);
  assert.equal(await opened.count(), 0, "the stale Agent link is gone");
  const heading = page.getByRole("heading", { level: 1, name: "Agents", exact: true });
  assert.equal(await hasFocus(heading), true, "Back falls back to the Agents heading");
  assert.equal(
    await fullyInView(heading),
    true,
    "the focused heading is fully within the viewport",
  );
  assert.deepEqual(nonAuthWriteRequests(requests), [], "opening and returning send no writes");
});

// The admitted selector becomes usable before the Agent list read settles. A reader who
// tabs to it during the wait should keep that place when the shell redraws.
test("The Namespace selector keeps keyboard focus acquired during Agents list revalidation", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Selected workspace");
  const other = await fixture.createNamespace("Other workspace", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Visible Agent", nativeValues("visible"));
  await fixture.createAgent(other.id, "Other Agent", nativeValues("other"));
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: { width: 1440, height: 900 } },
  });
  await trackSettledFetches(page);
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  const row = page.locator(settledView).getByRole("link", { name: "Visible Agent", exact: true });
  await row.waitFor();
  await waitForIdleFetches(page);

  const requests = apiRequests(page, fixture.origin);
  const selector = page.getByRole("combobox", { name: "Namespace", exact: true });
  const navigation = page.getByRole("link", { name: "Namespaces", exact: true });
  const listUrl = page.url();
  const agentsUrl = `${fixture.origin}/namespaces/${namespace.id}/agents`;

  for (const focus of ["navigation", "selector"] as const) {
    await row.focus();
    assert.equal(await hasFocus(row), true);
    const read = await holdRequests(t, page, agentsUrl, {
      once: true,
      method: "GET",
      afterServer: true,
    });
    await refocus(page);
    const response = await read.requested;
    assert.ok(response, "the hold received a real Controller response");
    assert.equal(response.status(), 200, "the Controller admitted the selected list read");
    const body: unknown = await response.json();
    assert.ok(Check(AgentListResponse, body), "the Controller answered with the Agents list");
    assert.deepEqual(
      body.data.map(({ id }) => id),
      [agent.id],
    );

    await page.locator(heldView).waitFor();
    await waitForEnabled(selector);
    await navigation.focus();
    for (let step = 0; step < 6 && !(await hasFocus(selector)); step += 1) {
      await page.keyboard.press("Tab");
    }
    const previous = await selector.elementHandle();
    assert.equal(await hasFocus(previous), true, "Tab reached the admitted Namespace selector");
    assert.equal(await selector.inputValue(), namespace.id);
    if (focus === "navigation") {
      await navigation.focus();
      assert.equal(await hasFocus(navigation), true, "the reader moved away from the selector");
    }

    await recordFocusTrail(page);
    const delivered = page.waitForResponse(
      (answer) => answer.url() === agentsUrl && answer.request().method() === "GET",
    );
    read.release();
    assert.equal((await delivered).status(), 200);
    await row.waitFor();
    assert.equal(
      await previous.evaluate((node) => node.isConnected),
      false,
      "the shell replaced its selector",
    );
    assert.equal(await selector.isVisible(), true);
    assert.equal(await selector.isEnabled(), true);
    assert.equal(await selector.inputValue(), namespace.id);
    assert.equal(page.url(), listUrl, "keyboard focus does not switch Namespace");
    assert.equal(await page.getByRole("link", { name: "Other Agent", exact: true }).count(), 0);
    assert.deepEqual(nonAuthWriteRequests(requests), [], "moving focus sends no writes");
    assert.equal(
      requests.some(({ path }) => path.startsWith(`/namespaces/${other.id}/`)),
      false,
    );

    const { trail } = await stopFocusTrail(page);
    const active = await page.evaluate(() => globalThis.document.activeElement?.tagName);
    t.diagnostic(
      `${focus} focus after the Controller read: ${trail.join(" → ")} (active ${active})`,
    );
    assert.equal(
      trail.some((entry) => entry.endsWith(": Visible Agent")),
      false,
      "the old Agent link did not take focus back",
    );
    assert.equal(
      await hasFocus(focus === "selector" ? selector : navigation),
      true,
      focus === "selector"
        ? "focus remains on the current usable Namespace selector"
        : "the Namespace selector does not take focus from navigation",
    );
  }
});

test("Namespaces refocus keeps the active row control in view after the list changes", async (t) => {
  const { fixture } = await createReadyConsoleNamespace(t, "Workshop");
  for (let index = 0; index < 20; index += 1) {
    await fixture.createNamespace(`Team ${String(index).padStart(2, "0")}`);
  }

  for (const width of [1440, 390]) {
    const target = await fixture.createNamespace(`Team 20 at ${width}`, { ready: true });
    const { page } = await newPage(t, fixture, {
      context: { viewport: { width, height: 844 }, ignoreHTTPSErrors: false },
    });
    await trackSettledFetches(page);
    await login(page, fixture, "/console/namespaces");
    const view = page.locator(settledView);
    const row = view.getByRole("link", { name: target.name, exact: true });
    const remove = view.getByRole("button", { name: `Delete ${target.name}`, exact: true });
    await row.waitFor();
    await waitForIdleFetches(page);
    for (const [index, control] of [row, remove].entries()) {
      await control.focus();
      const name = `Added ${width} ${index}`;
      await fixture.createNamespace(name);
      await refocusHeld(t, page);
      await view.getByRole("link", { name, exact: true }).waitFor();
      assert.equal(await hasFocus(control), true, `same control at ${width}px`);
      const box = await control.boundingBox();
      assert.ok(box && box.y >= 0 && box.y + box.height <= 844, `visible at ${width}px`);
    }

    await remove.focus();
    assert.equal((await fixture.request("DELETE", `/namespaces/${target.id}`)).status, 202);
    await refocusHeld(t, page);
    await row.locator("xpath=ancestor::li").getByText("Deleting…", { exact: true }).waitFor();
    await remove.waitFor({ state: "hidden" });
    assert.equal(
      await hasFocus(row),
      true,
      `the row link replaces the missing Delete at ${width}px`,
    );
    const box = await row.boundingBox();
    assert.ok(box && box.y >= 0 && box.y + box.height <= 844, `row link visible at ${width}px`);

    const tabTarget =
      width === 1440
        ? page.getByRole("link", { name: "Agents", exact: true })
        : page.getByRole("button", { name: "Open navigation", exact: true });
    for (const changed of [false, true]) {
      await waitForIdleFetches(page);
      await tagView(page);
      await row.focus();
      if (changed) {
        await fixture.createNamespace(`Changed ${width}`);
      }
      await refocusHeld(t, page, async () => {
        await page.keyboard.press("Tab");
        assert.equal(
          await hasFocus(tabTarget),
          true,
          `Tab reaches the shell control at ${width}px`,
        );
      });
      assert.equal(await viewTag(page), changed ? null : "kept");
      assert.equal(await hasFocus(tabTarget), true, `the shell control keeps focus at ${width}px`);
    }
  }
});

test("Namespaces search uses current readable names and IDs without selecting a Namespace", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Support Operations");
  const incoming = await fixture.createNamespace("Support Research");
  const privateNamespace = await fixture.createNamespace("Private Finance");
  const { credentials, principal } = await fixture.createNamespaceMember(
    "namespace-search-reader",
    namespace.id,
    [["read", "namespace"]],
  );
  const { page } = await newPage(t, fixture, { context: { ignoreHTTPSErrors: false } });
  await trackSettledFetches(page);
  await login(page, fixture, "/console/namespaces", credentials);

  const view = page.locator(settledView);
  const search = view.getByRole("searchbox", { name: "Search Namespaces" });
  const clear = view.getByRole("button", { name: "Clear search", exact: true });
  const row = (name: string) => view.getByRole("link", { name, exact: true });
  const rows = view.getByRole("list", { name: "Namespaces" }).getByRole("listitem");
  const noMatch = view.getByRole("heading", { name: "No matching Namespaces" });
  await row(namespace.name).waitFor();
  await waitForIdleFetches(page);
  const url = page.url();
  const requests = apiRequests(page, fixture.origin);

  await search.fill(`  ${namespace.id.toUpperCase()}  `);
  assert.equal(await rows.count(), 1, "the admitted ID matches case-insensitively");
  for (const query of [privateNamespace.name, privateNamespace.id]) {
    await search.fill(query);
    await noMatch.waitFor();
    assert.equal(await row(privateNamespace.name).count(), 0);
    assert.equal(await view.getByText(privateNamespace.id, { exact: true }).count(), 0);
  }
  await clear.click();
  assert.equal(await search.inputValue(), "");
  assert.equal(await hasFocus(search), true, "clearing returns focus to search");

  await search.fill("sUpPoRt");
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  assert.equal(await rows.count(), 1, "only one authorized name matches before the grant");
  assert.equal(page.url(), url, "Enter in search does not open the only match");
  assert.deepEqual(requests, [], "typing and clearing search send no API requests");

  grantRole(fixture.policy, principal.id, {
    id: "read-incoming-namespace",
    namespaceId: incoming.id,
    permissions: { namespace: ["read"] },
  });
  await refocusHeld(t, page);
  await row(incoming.name).waitFor();
  assert.equal(await hasFocus(search), true);
  assert.equal(await search.inputValue(), "sUpPoRt");
  assert.equal(await search.evaluate((input: HTMLInputElement) => input.selectionStart), 1);
  assert.equal(await rows.count(), 2, "the new grant is reflected under the existing query");
  assert.equal(
    await row(incoming.name).locator("xpath=ancestor::li").getByText("Provisioning").count(),
    1,
  );

  await row(incoming.name).focus();
  restrict(fixture.policy, "read", "namespace", { namespaceId: incoming.id });
  await refocusHeld(t, page);
  assert.equal(await row(incoming.name).count(), 0);
  assert.equal(
    await hasFocus(page.getByRole("heading", { name: "Namespaces", exact: true })),
    true,
  );
  assert.equal(await search.inputValue(), "sUpPoRt");

  await fulfillMethod(
    page,
    `${fixture.origin}/namespaces`,
    "GET",
    apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again."),
  );
  await refocus(page);
  const retry = page.getByRole("button", { name: "Retry", exact: true });
  await retry.waitFor();
  assert.equal(await page.getByRole("searchbox", { name: "Search Namespaces" }).count(), 0);
  await page.unroute(`${fixture.origin}/namespaces`);
  await retry.click();
  await search.waitFor();
  assert.equal(await search.inputValue(), "", "retry cannot recover query from a discarded view");

  restrict(fixture.policy, "read", "namespace", { namespaceId: namespace.id });
  await refocusHeld(t, page);
  await view.getByRole("heading", { name: "No readable Namespaces" }).waitFor();
  assert.equal(await search.count(), 0);
  assert.equal(await noMatch.count(), 0);
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

const deploymentsRead = (namespace: NamespaceWire) =>
  `**/namespaces/${namespace.id}/agents/*/deployments/*`;
const deploymentRecord = (namespace: NamespaceWire) => ({
  json: {
    data: {
      namespaceId: namespace.id,
      status: "succeeded",
      error: null,
      warnings: [],
      progress: null,
    },
    meta: { requestId: "req_test_refocus_focus" },
  },
});
const holdDeploymentRead = (t: TestContext, page: Page, namespace: NamespaceWire) =>
  holdRequests(t, page, deploymentsRead(namespace), {
    once: true,
    fulfill: deploymentRecord(namespace),
  });
async function openDeployedList(t: TestContext, name: string) {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, name);
  const agent = await fixture.createAgent(namespace.id, "Refocus Agent", nativeValues("v1"));
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, { browser });
  await page.route(deploymentsRead(namespace), (route) =>
    route.fulfill(deploymentRecord(namespace)),
  );
  return { fixture, namespace, page };
}

// A row's deployment read is reread whenever the list resumes, so one still running, or one the
// recheck aborted, doesn't make a refocus rebuild the list, which dropped focus to the body
// (finding 1663).
test("refocusing the Agents list while a row reads its deployment keeps the reader's place", async (t) => {
  const { fixture, namespace, page } = await openDeployedList(t, "Refocus row read");
  const row = await holdDeploymentRead(t, page, namespace);
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  const link = page.locator(settledView).getByRole("link", { name: "Refocus Agent" });
  await link.waitFor();
  await row.requested;
  await link.focus();
  await tagView(page);
  const cell = page.locator(".content .agent-deployment");
  await refocusHeld(t, page, async () => {
    // The recheck aborted the row's read; the held list doesn't show that as its answer.
    assert.equal(await cell.textContent(), "Reading deployment…");
  });
  assert.equal(await hasFocus(link), true, "keep focus on the Agent link");
  assert.equal(await viewTag(page), "kept", "reuse the list");
  // The resumed list's reread fills the row; the held answer goes to the aborted request.
  row.release();
  const deployment = page.locator(settledView).locator(".agent-deployment a");
  await deployment.waitFor();
  assert.match(await deployment.innerText(), /^v1 · Completed/);
  assert.equal(await hasFocus(link), true);
  // The aborted read did not make the list one a later refocus rebuilds.
  await refocusHeld(t, page);
  assert.equal(await hasFocus(link), true, "keep focus on a later refocus");
  assert.equal(await viewTag(page), "kept", "reuse the list on a later refocus");
});

// Refocusing again while a refocus's reread runs keeps focus on the pending deployment, which
// carries the deployment's address until a reread settles.
test("refocusing during a deployment reread keeps focus on that deployment", async (t) => {
  const { fixture, namespace, page } = await openDeployedList(t, "Refocus reread");
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  const cell = page.locator(settledView).locator(".agent-deployment");
  const deployment = cell.getByRole("link", { name: "v1 · Completed", exact: true });
  await deployment.waitFor();
  await deployment.focus();
  await tagView(page);
  const pending = cell.locator("[data-return-focus-href]");
  let reread;
  for (const refocusing of ["first", "second", "third"]) {
    reread = await holdDeploymentRead(t, page, namespace);
    await refocusHeld(t, page);
    await reread.requested;
    assert.equal(
      await hasFocus(pending),
      true,
      `the ${refocusing} refocus focuses the pending cell`,
    );
    assert.equal(await viewTag(page), "kept", `the ${refocusing} refocus reuses the list`);
  }
  assert.ok(reread, "Deployment reread was held");
  reread.release();
  await deployment.waitFor();
  assert.equal(await hasFocus(deployment), true, "the fresh link takes focus");
});

async function assertFocusRingInViewport(link: Locator, label: string) {
  const ring = await link.evaluate((node) => {
    const { top, right, bottom, left } = node.getBoundingClientRect();
    const clip = node.closest(".table-scroll")?.getBoundingClientRect();
    const style = globalThis.getComputedStyle(node);
    const width = Number.parseFloat(style.outlineWidth);
    const reach = Math.max(0, width + Number.parseFloat(style.outlineOffset));
    return {
      outlined: width > 0 && style.outlineStyle !== "none",
      top: top - Math.max(0, clip?.top ?? 0) - reach,
      right: Math.min(globalThis.innerWidth, clip?.right ?? Infinity) - right - reach,
      bottom: Math.min(globalThis.innerHeight, clip?.bottom ?? Infinity) - bottom - reach,
      left: left - Math.max(0, clip?.left ?? 0) - reach,
    };
  });
  assert.ok(ring.outlined, `${label} draws a focus ring`);
  assert.ok(
    Math.min(ring.top, ring.right, ring.bottom, ring.left) >= 0,
    `${label} keeps its full focus ring in the viewport: ${JSON.stringify(ring)}`,
  );
}

for (const { column, change, width } of [
  { column: "Current version", change: "another Agent is added", width: 390 },
  { column: "Latest deployment", change: "another Agent is added", width: 1440 },
  { column: "Latest deployment", change: "the reader moves focus", width: 390 },
  { column: "Current version", change: "another revision becomes current", width: 1440 },
] as const) {
  test(`Agents list refocus keeps the reader's place on ${column} when ${change}`, async (t) => {
    const { fixture, namespace } = await createReadyConsoleNamespace(t, "Revision link refocus", {
      recordOperations: true,
    });
    const agent = await fixture.createAgent(namespace.id, "Zebra Agent", nativeValues("zebra"));
    const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
    const { credentials } = await fixture.createNamespaceMember(
      "revision-reader",
      namespace.id,
      AGENT_READ,
    );
    const deployment = column === "Latest deployment";
    const viewport = { width, height: width === 390 ? 844 : 900 };
    const { page } = await newPage(t, fixture, { browser, context: { viewport } });
    await trackSettledFetches(page);
    const writes = apiRequests(page, fixture.origin);
    const listPath = `/console/agents?namespace=${namespace.id}`;
    await login(page, fixture, listPath, credentials);
    const view = page.locator(settledView);
    const name = page.getByRole("link", { name: "Zebra Agent", exact: true });
    const row = view.getByRole("row").filter({ has: name });
    const cell = row.locator(`td[data-label="${column}"]`);
    const link = cell.getByRole("link");
    const search = view.getByRole("searchbox", { name: "Search Agents", exact: true });
    const href = () => link.evaluate((anchor: HTMLAnchorElement) => anchor.href);
    const versionUrl = (revisionId: string) =>
      detailUrl(fixture, namespace.id, agent.id, revisionId);
    const sortedHref = (url: URL) => {
      url.searchParams.sort();
      return url.href;
    };
    await link.waitFor();
    await waitForIdleFetches(page);
    const listUrl = page.url();
    const originalHref = await href();
    assert.equal(sortedHref(new URL(originalHref)), sortedHref(versionUrl(revision.id)));
    await search.press("ArrowDown");
    assert.equal(await hasFocus(name), true, "keyboard browsing reaches Zebra Agent from search");
    await page.keyboard.press("Tab");
    if (deployment) {
      await page.keyboard.press("Tab");
    }
    assert.equal(await hasFocus(link), true, `Tab reaches ${column}`);
    if (change === "another Agent is added") {
      await assertFocusRingInViewport(link, `Initial ${column}`);
    }
    await tagView(page);

    // A different session inserts a row ahead of the focused Agent. The reader's rebuilt
    // list must confirm the selected revision again before it can expose a link.
    await fixture.createAgent(namespace.id, "Apricot Agent", nativeValues("apricot"));
    const next =
      change === "another revision becomes current"
        ? (await fixture.seedActiveAgentRevision(namespace.id, agent.id, revision.id)).revision
        : revision;
    const listApi = `${fixture.origin}/namespaces/${namespace.id}/agents`;
    const agentApi = `${listApi}/${agent.id}`;
    const rowApi = deployment ? `${agentApi}/deployments/${next.id}` : `${agentApi}/revisions`;
    const read = await holdRequests(t, page, rowApi, {
      once: true,
      method: "GET",
      afterServer: true,
    });
    const listResponse = responseTo(page, "GET", listApi);
    try {
      await refocusHeld(t, page);
      assert.equal((await listResponse).status(), 200);
      await view.getByRole("link", { name: "Apricot Agent", exact: true }).waitFor();
      assert.deepEqual(await view.locator("tbody tr td:first-child a").allTextContents(), [
        "Apricot Agent",
        "Zebra Agent",
      ]);
      assert.equal(await viewTag(page), null, "the new row rebuilds the list");
      assert.equal((await read.requested)?.status(), 200);
      assert.equal(await link.count(), 0, "the pending read exposes no revision link");
      assert.equal(
        await cell.evaluate((node) => node.contains(globalThis.document.activeElement)),
        true,
        `focus stays in Zebra Agent's ${column} cell while its read is pending`,
      );
      await page.keyboard.press("Enter");
      assert.equal(page.url(), listUrl, "Enter cannot open a revision while its read is pending");
      if (change === "the reader moves focus") {
        await search.focus();
        assert.equal(await hasFocus(search), true);
      }
    } finally {
      read.release();
    }
    await link.waitFor();
    assert.equal(sortedHref(new URL(await href())), sortedHref(versionUrl(next.id)));

    if (change === "the reader moves focus") {
      assert.equal(await hasFocus(search), true, "the late read leaves the reader on search");
    } else if (next.id !== revision.id) {
      assert.equal(
        await hasFocus(name),
        true,
        "the Agent name takes focus instead of the replacement revision",
      );
    } else {
      await assertFocusRingInViewport(link, `Restored ${column}`);
      assert.equal(await href(), originalHref);
      assert.equal(await hasFocus(link), true, `focus returns to the same ${column} link`);
      await page.keyboard.press("Enter");
      await page.waitForURL(originalHref);
    }
    assert.deepEqual(nonAuthWriteRequests(writes), []);
  });
}

// On a phone the Agent name is above its deployment. Removing an earlier row moves
// both, so revealing the pending deployment alone can leave the final focus offscreen.
// In a narrow desktop table the same name can be out of view to the left.
for (const movement of [
  "stays put",
  "refocuses again",
  "scrolls slightly",
  "scrolls away",
  "tabs away",
  "stays put on a narrow desktop",
  "pans the table",
] as const) {
  test(`Agents list refocus after a replacement deployment when the reader ${movement}`, async (t) => {
    const kept: { state?: InMemoryPlatformState } = {};
    const { fixture, namespace } = await createReadyConsoleNamespace(t, "Replacement deployment", {
      recordOperations: true,
      wrapState: (base: InMemoryPlatformState) => (kept.state = base),
    });
    const before = await fixture.createAgent(
      namespace.id,
      "Apricot Agent",
      nativeValues("apricot"),
    );
    const desktop = movement === "pans the table" || movement === "stays put on a narrow desktop";
    const reveal =
      movement === "refocuses again" ||
      movement === "stays put" ||
      movement === "stays put on a narrow desktop";
    // A wider name column puts the pending deployment at the right edge of the scroller.
    const agentName = desktop ? "JuniperProvisioning" : "Juniper Agent";
    const agent = await fixture.createAgent(namespace.id, agentName, nativeValues("juniper"));
    const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
    // Keep enough rows after the target to scroll past it even after the deletion.
    if (!desktop) {
      for (let index = 0; index < 4; index += 1) {
        await fixture.createAgent(namespace.id, `Zebra ${index}`, nativeValues(`zebra-${index}`));
      }
    }
    const { credentials } = await fixture.createNamespaceMember(
      "replacement-reader",
      namespace.id,
      AGENT_READ,
    );
    const viewport = { width: desktop ? 800 : 390, height: 844 };
    const { page } = await newPage(t, fixture, { browser, context: { viewport } });
    await trackSettledFetches(page);
    const writes = apiRequests(page, fixture.origin);
    await login(page, fixture, `/console/agents?namespace=${namespace.id}`, credentials);
    const listUrl = page.url();
    const view = page.locator(settledView);
    const name = page.getByRole("link", { name: agentName, exact: true });
    const row = view.getByRole("row").filter({ has: name });
    const cell = row.locator('td[data-label="Latest deployment"]');
    const link = cell.getByRole("link");
    const pending = cell.locator("[data-return-focus-href]");
    const above = view.getByRole("link", { name: "Apricot Agent", exact: true });
    const stop = row.getByRole("button", { name: `Stop ${agentName}`, exact: true });
    const table = view.locator(".table-scroll");
    const position = () =>
      table.evaluate((node) => ({ x: window.scrollX, y: window.scrollY, left: node.scrollLeft }));
    const nameIsClipped = () =>
      name.evaluate((node) => {
        const rect = node.getBoundingClientRect();
        return (
          rect.bottom < 0 || rect.left < node.closest(".table-scroll")!.getBoundingClientRect().left
        );
      });
    await above.waitFor();
    await link.waitFor();
    await waitForIdleFetches(page);
    await name.focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    assert.equal(await hasFocus(link), true);
    if (desktop) {
      await link.evaluate((node) => node.scrollIntoView({ inline: "center" }));
    } else {
      await link.evaluate((node) => window.scrollBy(0, node.getBoundingClientRect().top - 24));
    }
    await assertFocusRingInViewport(link, "Original Latest deployment");
    assert.equal(await nameIsClipped(), true, "the Agent name starts outside the visible area");
    await tagView(page);

    const listPath = `/namespaces/${namespace.id}/agents`;
    assert.ok(kept.state);
    assert.equal((await fixture.request("DELETE", `${listPath}/${before.id}`)).status, 202);
    assert.equal(await kept.state.completeAgentDeletion(namespace.id, before.id), true);
    const { revision: next } = await fixture.seedActiveAgentRevision(
      namespace.id,
      agent.id,
      revision.id,
    );
    const hold = () =>
      holdRequests(t, page, `${fixture.origin}${listPath}/${agent.id}/deployments/${next.id}`, {
        once: true,
        method: "GET",
        afterServer: true,
      });
    const read = await hold();
    let second: Awaited<ReturnType<typeof hold>> | undefined;
    const listResponse = responseTo(page, "GET", `${fixture.origin}${listPath}`);
    let beforeRelease: Awaited<ReturnType<typeof position>>;
    try {
      await refocusHeld(t, page);
      assert.equal((await listResponse).status(), 200);
      assert.equal((await read.requested)?.status(), 200);
      assert.equal(await viewTag(page), null, "removing the preceding Agent rebuilds the list");
      assert.equal(await above.count(), 0);
      assert.equal(await link.count(), 0);
      assert.equal(await hasFocus(pending), true);
      await assertFocusRingInViewport(pending, "Pending Latest deployment");
      await page.keyboard.press("Enter");
      assert.equal(page.url(), listUrl, "the pending deployment is inactive");
      assert.equal(
        await nameIsClipped(),
        true,
        "the fallback is offscreen before the read settles",
      );
      const restored = await position();
      if (movement === "tabs away") {
        await page.keyboard.press("Tab");
        assert.equal(await hasFocus(stop), true);
      } else if (movement === "pans the table") {
        assert.equal(await table.evaluate((node) => node.scrollWidth > node.clientWidth), true);
        await table.evaluate((node) => {
          node.scrollLeft = node.scrollWidth;
        });
        const panned = await position();
        assert.ok(panned.left > restored.left, "the table pans toward Actions");
        assert.equal(panned.x, restored.x);
        assert.equal(panned.y, restored.y);
        assert.equal(await hasFocus(pending), true);
        assert.equal(await nameIsClipped(), true);
      } else if (movement === "scrolls slightly" || movement === "scrolls away") {
        await page.evaluate(
          (delta) => window.scrollBy(0, delta),
          movement === "scrolls slightly" ? -12 : 400,
        );
        assert.notEqual((await position()).y, restored.y);
        assert.equal(await hasFocus(pending), true);
        if (movement === "scrolls slightly") {
          await assertFocusRingInViewport(pending, "Still visible after a small scroll");
          assert.equal(await nameIsClipped(), true);
        } else {
          assert.equal(
            await pending.evaluate((node) => node.getBoundingClientRect().bottom < 0),
            true,
          );
        }
      }
      // The first read is still pending. A trailing row forces a second rebuild
      // without moving the focused row. An unchanged list replaces only the holder.
      if (movement === "refocuses again" || movement === "scrolls slightly") {
        const beforeRefocus = await position();
        const firstHolder = await pending.elementHandle();
        await tagView(page);
        const rebuild = movement === "scrolls slightly";
        if (rebuild) {
          await fixture.createAgent(namespace.id, "Zebra 9", nativeValues("zebra-9"));
        }
        second = await hold();
        await refocusHeld(t, page);
        assert.equal((await second.requested)?.status(), 200);
        assert.equal(await viewTag(page), rebuild ? null : "kept");
        assert.equal(await firstHolder.evaluate((node) => node.isConnected), false);
        assert.equal(await hasFocus(pending), true);
        await assertFocusRingInViewport(pending, "Second pending Latest deployment");
        assert.equal(await nameIsClipped(), true);
        assert.deepEqual(await position(), beforeRefocus);
      }
      beforeRelease = await position();
    } finally {
      read.release();
      second?.release();
    }
    await link.waitFor();
    const replacement = new URL(await link.evaluate((node: HTMLAnchorElement) => node.href));
    const expected = detailUrl(fixture, namespace.id, agent.id, next.id);
    replacement.searchParams.sort();
    expected.searchParams.sort();
    assert.equal(replacement.href, expected.href);
    if (!reveal) {
      assert.deepEqual(
        await position(),
        beforeRelease,
        "the late read respects the reader's scroll position",
      );
    }
    assert.equal(await hasFocus(movement === "tabs away" ? stop : name), true);
    if (reveal) {
      await assertFocusRingInViewport(name, "Fallback Agent name");
      await page.keyboard.press("Enter");
      await page.waitForURL(detailUrl(fixture, namespace.id, agent.id).href);
    }
    assert.deepEqual(nonAuthWriteRequests(writes), []);
  });
}

// A row read that failed is reread on resume too, so it doesn't make a refocus rebuild the list.
test("refocusing the Agents list after a row read failed keeps the reader's place", async (t) => {
  const { fixture, namespace, page } = await openDeployedList(t, "Refocus failed row");
  const failed = await holdRequests(t, page, deploymentsRead(namespace), {
    once: true,
    fulfill: apiErrorResponse(500, "INTERNAL_ERROR", "Unavailable."),
  });
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  await failed.requested;
  failed.release();
  const cell = page.locator(settledView).locator(".agent-deployment");
  await cell.getByText("Deployment unavailable").waitFor();
  const link = page.locator(settledView).getByRole("link", { name: "Refocus Agent" });
  await link.focus();
  await tagView(page);
  await refocusHeld(t, page);
  assert.equal(await hasFocus(link), true, "keep focus on the Agent link");
  assert.equal(await viewTag(page), "kept", "reuse the list");
  await cell.getByRole("link", { name: "v1 · Completed", exact: true }).waitFor();
});

// A row write makes the list one a refocus never reuses, so the refocus after a refused Delete
// rebuilds it, and keyboard focus on the row's icon fell to the body, though the re-grant the
// recheck picked up made the icon usable again (finding D814). Focus now returns to the same
// icon in the rebuilt row.
test("refocusing an Agents list that rebuilds keeps focus on the row's icon", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Refocus rebuilt row");
  const agent = await fixture.createAgent(namespace.id, "Regranted Row", nativeValues("row"));
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const member = "refocus-row-reader";
  const { credentials } = await fixture.createNamespaceMember(member, namespace.id, AGENT_READ);
  const { page } = await newPage(t, fixture, { browser });
  // The row's first permission answer is held, so Delete stays available and the API refuses it.
  await holdRequests(
    t,
    page,
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/permissions`,
    { once: true, method: "GET" },
  );
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`, credentials);
  const remove = page
    .locator(settledView)
    .getByRole("button", { name: "Delete Regranted Row", exact: true });
  await waitForEnabled(remove);
  await remove.click();
  await confirmAgentAction(page, "Delete Regranted Row?", "Delete");
  const alert = page.getByRole("alert").filter({ hasText: deleteRefused("Regranted Row") });
  await alert.waitFor();
  // Focus returns to Delete in the confirmation's close event, a task after the alert renders
  // (finding 3112).
  await waitForFocusedLabel(page, "Delete Regranted Row");
  assert.equal(await remove.getAttribute("aria-disabled"), "true");
  await tagView(page);
  grantMember(fixture, member, [["delete", "agent"]]);
  await refocusHeld(t, page);
  assert.equal(await viewTag(page), null, "the refocus rebuilds the list");
  // The rebuilt row's permission answer can replace its icons at any moment, keeping focus on the
  // new Delete. A locator resolved before that replacement names the old, detached icon, so the
  // check reads the focused control in one step (finding 2970: 2 of 50 runs failed that way).
  assert.equal(
    await focusedLabel(page),
    "Delete Regranted Row",
    "focus returns to the row's Delete",
  );
  // That answer, read after the grant, keeps Delete usable and focused. The reader still lacks
  // operate, so the row's note names it once the answer applies.
  const row = page.locator(settledView).getByRole("row").filter({ hasText: "Regranted Row" });
  await row.getByText("Needs Agent operate", { exact: true }).waitFor();
  await waitForEnabled(remove);
  assert.equal(await alert.count(), 0);
  assert.equal(await hasFocus(remove), true);
});

// A rebuilt row whose focused control is gone dropped focus to the body (finding 2967). Here
// another session stops an Agent whose first deployment had not started a version: with no
// selected version, the rebuilt row has no Stop. Focus now goes to the same row's name.
test("refocusing a rebuilt Agents list whose focused Stop is gone focuses the row's name", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Refocus stopped row");
  const agent = await fixture.createAgent(namespace.id, "Stopped Row", nativeValues("stopped"));
  // Requested to run, with no version selected yet: the row offers Stop.
  await fixture.deployAgent(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, { browser });
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  const view = page.locator(settledView);
  const stop = view.getByRole("button", { name: "Stop Stopped Row", exact: true });
  await waitForEnabled(stop);
  await stop.focus();
  await tagView(page);
  // Another session stops the Agent, so the recheck's list read changes and the list rebuilds.
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  assert.equal((await fixture.request("POST", `${agentPath}/stop`)).status, 202);
  await refocusHeld(t, page);
  assert.equal(await viewTag(page), null, "the refocus rebuilds the list");
  assert.equal(await stop.count(), 0, "a stopped Agent with no version has no Stop");
  const name = view.getByRole("link", { name: "Stopped Row", exact: true });
  assert.equal(await hasFocus(name), true, "focus goes to the row's name");
});

// A refusal that is not about grants is kept through a refocus that rebuilds the list (finding
// D812), but only for an Agent the rebuilt list still shows. When another session's deletion
// removed the row, the refocus drops the refusal, and focus on its icon goes to the page heading,
// not to the body (findings 2967, 2968).
test("refocusing after a refused row's Agent was deleted elsewhere drops the refusal", async (t) => {
  // The fixture's own State completes the deletion work the controller records, as the
  // worker's finalizer does.
  const kept: { state?: InMemoryPlatformState } = {};
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Refocus removed row", {
    recordOperations: true,
    wrapState: (base: InMemoryPlatformState) => (kept.state = base),
  });
  await fixture.createAgent(namespace.id, "Listed Row", nativeValues("listed"));
  const additionalRows = 3;
  for (let index = 1; index <= additionalRows; index += 1) {
    await fixture.createAgent(namespace.id, `Listed Row ${index}`, nativeValues(`listed-${index}`));
  }
  const removed = await fixture.createAgent(namespace.id, "Removed Row", nativeValues("removed"));
  await fixture.seedActiveAgentRevision(namespace.id, removed.id);
  const viewport = { width: 390, height: 844 };
  const { page } = await newPage(t, fixture, { browser, context: { viewport } });
  const agentPath = `/namespaces/${namespace.id}/agents/${removed.id}`;
  // A caller-state denial any authorized request can get; the in-memory app has no disabled
  // identity, so the API's answer is fulfilled.
  const message = "The acting identity is unavailable.";
  await fulfillMethod(
    page,
    `${fixture.origin}${agentPath}/stop`,
    "POST",
    apiErrorResponse(403, "FORBIDDEN", message),
  );
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  const view = page.locator(settledView);
  const heading = page.locator(".content h1");
  const name = view.getByRole("link", { name: "Removed Row", exact: true });
  const stop = view.getByRole("button", { name: "Stop Removed Row", exact: true });
  await waitForEnabled(stop);
  const startingRow = await name.boundingBox();
  assert.ok(
    startingRow && startingRow.y >= viewport.height,
    "the last Agent starts below the fold",
  );
  // Browse to the last Agent with the list's keyboard controls.
  await view.getByRole("searchbox", { name: "Search Agents" }).press("ArrowDown");
  for (let index = 0; index <= additionalRows; index += 1) {
    await page.keyboard.press("ArrowDown");
  }
  assert.equal(await hasFocus(name), true, "keyboard browsing reaches the Agent to be removed");
  await stop.click();
  await confirmAgentAction(page, "Stop Removed Row?", "Stop");
  const alert = page.getByRole("alert").filter({ hasText: message });
  await alert.waitFor();
  await waitForFocusedLabel(page, "Stop Removed Row");
  const focusedControl = await stop.boundingBox();
  assert.ok(
    focusedControl &&
      focusedControl.y >= 0 &&
      focusedControl.y + focusedControl.height <= viewport.height,
    "the focused Stop is in view before revalidation",
  );
  const offscreenHeading = await heading.boundingBox();
  assert.ok(
    offscreenHeading && offscreenHeading.y + offscreenHeading.height <= 0,
    "the heading is above the viewport before revalidation",
  );
  // Another session deletes the Agent, and its deletion completes.
  const { state } = kept;
  assert.ok(state, "the fixture's State");
  assert.equal((await fixture.request("DELETE", agentPath)).status, 202);
  assert.equal(await state.completeAgentDeletion(namespace.id, removed.id), true);
  await tagView(page);
  await refocusHeld(t, page);
  assert.equal(await viewTag(page), null, "the refocus rebuilds the list");
  await view.getByRole("link", { name: "Listed Row", exact: true }).waitFor();
  assert.equal(await name.count(), 0);
  assert.equal(await alert.count(), 0, "no refusal for an Agent the list no longer shows");
  assert.equal(await hasFocus(heading), true, "focus goes to the heading");
  const revealedHeading = await heading.boundingBox();
  assert.ok(
    revealedHeading &&
      revealedHeading.y >= 0 &&
      revealedHeading.y + revealedHeading.height <= viewport.height,
    "the focused heading is fully in view",
  );
});

// Shell controls outside the page are replaced by the recheck's shells; focus returns to the
// same control once the list is reused (finding 1662). An account menu item, whose new menu
// starts closed, gives it to the menu's toggle.
test("refocusing the Agents list restores focus on sidebar and header controls", async (t) => {
  const { fixture, namespace, page } = await openDeployedList(t, "Refocus shell");
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  await page.locator(settledView).locator(".agent-deployment a").waitFor();
  const toggle = page.locator(".account-toggle");
  for (const [control, restored = control] of [
    [page.locator(".sidebar").getByRole("link", { name: "Namespaces", exact: true })],
    [toggle],
    [page.getByRole("menuitem", { name: "Settings" }), toggle],
    [page.locator("#namespace-selector")],
    [page.getByRole("button", { name: "Refresh", exact: true })],
  ] satisfies [Locator, Locator?][]) {
    if (restored !== control) {
      await toggle.click();
    }
    await control.focus();
    assert.equal(await hasFocus(control), true);
    await refocusHeld(t, page);
    assert.equal(await hasFocus(restored), true, "focus returns to the same control");
  }
  // At phone width the navigation toggle sits outside the sidebar and header.
  await page.setViewportSize({ width: 390, height: 844 });
  const navigation = page.getByRole("button", { name: "Open navigation" });
  await navigation.focus();
  assert.equal(await hasFocus(navigation), true);
  await refocusHeld(t, page);
  assert.equal(await hasFocus(navigation), true, "focus returns to the navigation toggle");
});

// At phone width the recheck's new shell starts with its navigation drawer closed, so a control
// that was focused in the open drawer is hidden. Focus goes to the drawer's toggle, as an account
// menu item gives it to the account toggle, instead of falling to the body (finding 1680).
test("refocusing at phone width with the navigation drawer open focuses the drawer toggle", async (t) => {
  const { fixture, namespace, page } = await openDeployedList(t, "Refocus drawer");
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  await page.locator(settledView).locator(".agent-deployment a").waitFor();
  const navigation = page.getByRole("button", { name: "Open navigation" });
  const drawer = page.locator("#navigation-drawer");
  const toggle = drawer.locator(".account-toggle");
  for (const [name, control, openMenu] of [
    ["a navigation link", drawer.getByRole("link", { name: "Namespaces", exact: true })],
    ["the account toggle", toggle],
    ["an account menu item", drawer.getByRole("menuitem", { name: "Settings" }), true],
    ["the drawer's close button", drawer.getByRole("button", { name: "Close navigation" })],
  ] satisfies [string, Locator, boolean?][]) {
    await navigation.click();
    await drawer.waitFor({ state: "visible" });
    if (openMenu) {
      await toggle.click();
    }
    await control.focus();
    assert.equal(await hasFocus(control), true, `focus ${name}`);
    await refocusHeld(t, page);
    assert.equal(await hasFocus(navigation), true, `${name} gives focus to the drawer toggle`);
    assert.equal(await navigation.getAttribute("aria-expanded"), "false");
    assert.equal(await drawer.isVisible(), false, "the drawer is closed");
  }
});

// Tab past a page's last control moves focus to the browser's own controls, and the next Tab
// brings it back to the page's first. That lap is not the reader coming back: the refocus recheck
// it started held the page inert, so the next lap went from the header straight back to the
// sidebar (finding 2879). Each recheck's session read is held here, so a held page stays held
// while the lap runs. A refocus from elsewhere still rechecks the Agent page. Create Agent is a
// form from the start, and a refocus never reloads a form, which would discard it.
for (const view of ["Agent page", "Create Agent"] as const) {
  test(`a Tab lap past the end of ${view} reaches its content again, and a refocus ${view === "Agent page" ? "still rechecks" : "keeps its form"}`, async (t) => {
    const { fixture, namespace } = await createReadyConsoleNamespace(t, `Tab lap ${view}`);
    const agent = await fixture.createAgent(namespace.id, "Tab lap Agent", nativeValues("v1"));
    const { page } = await newPage(t, fixture, { browser });
    await login(
      page,
      fixture,
      view === "Agent page"
        ? detailUrl(fixture, namespace.id, agent.id)
        : `/console/agents/new?namespace=${namespace.id}`,
    );
    await page.locator(settledView).waitFor();
    await page
      .getByRole("heading", { name: view === "Agent page" ? "Tab lap Agent" : view })
      .waitFor();
    let releaseSession = () => {};
    let sessionHeld = Promise.resolve();
    const holdSession = () => {
      sessionHeld = new Promise<void>((resolve) => {
        releaseSession = resolve;
      });
    };
    holdSession();
    t.after(() => releaseSession());
    let sessionReads = 0;
    const readWaiters = new Map<number, () => void>();
    await page.route("**/api/auth/session", async (route) => {
      sessionReads += 1;
      readWaiters.get(sessionReads)?.();
      await sessionHeld;
      await route.fallback();
    });
    // The page holds its view inert as the recheck starts, before the recheck's session read
    // leaves the browser and reaches the route above. So the held view does not prove the read
    // was counted yet (finding 3119): wait for the read itself, then check it was the only one.
    const sessionReadsReach = async (count: number, message: string) => {
      if (sessionReads < count) {
        await within(
          new Promise<void>((resolve) => readWaiters.set(count, resolve)),
          () => `${message} (session reads so far: ${sessionReads})`,
        );
      }
      assert.equal(sessionReads, count, message);
    };
    const focusIn = () =>
      page.evaluate(() => {
        const active = globalThis.document.activeElement;
        if (!active || active === globalThis.document.body) {
          return "outside";
        }
        return globalThis.document.querySelector('.content [aria-live="polite"]')?.contains(active)
          ? "content"
          : "shell";
      });
    // Tab until focus is in `where`, at most 150 presses.
    const tabUntil = async (where: "content" | "outside") => {
      for (let presses = 0; presses < 150; presses += 1) {
        await page.keyboard.press("Tab");
        if ((await focusIn()) === where) {
          return true;
        }
      }
      return false;
    };
    // Two laps: Tab until focus leaves the page, then on until it reaches the page's content.
    // Each lap stops at a bound, so a page whose content Tab skips fails here.
    for (const lap of [1, 2]) {
      assert.equal(await tabUntil("content"), true, `lap ${lap} reaches the page content`);
      assert.equal(await tabUntil("outside"), true, `lap ${lap} leaves the page`);
    }
    // One more Tab brings focus back, which ends the lap.
    await page.keyboard.press("Tab");
    assert.equal(await focusIn(), "shell");
    assert.equal(sessionReads, 0, "a Tab lap starts no recheck");
    assert.equal(await page.locator(heldView).count(), 0);

    if (view === "Create Agent") {
      // No refocus holds or reloads the form, so the lap is the only way focus returns to it.
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      await page.evaluate(() => globalThis.dispatchEvent(new Event("blur")));
      await refocus(page);
      assert.equal(await page.locator(heldView).count(), 0);
      assert.equal(sessionReads, 0, "a refocus does not reload the form");
      assert.equal(await page.locator("#create-agent-form").count(), 1);
      return;
    }
    // A refocus that no Tab started is the reader coming back: it rechecks and holds the page.
    await refocus(page);
    await page.locator(heldView).waitFor();
    await sessionReadsReach(1, "a refocus no Tab started rechecks");
    releaseSession();
    await page.locator(settledView).waitFor();

    // Focus that leaves the window with no Tab just before it, such as a click on another
    // window, is not a lap either: its return rechecks. The wait puts that blur over 1 s past the
    // last Tab press.
    holdSession();
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await page.evaluate(() => globalThis.dispatchEvent(new Event("blur")));
    await refocus(page);
    await page.locator(heldView).waitFor();
    await sessionReadsReach(2, "a return from a blur no Tab started rechecks");
    releaseSession();
    await page.locator(settledView).waitFor();

    // Nor is a Tab out that comes back after the lap window (10 s): the reader may have been
    // elsewhere meanwhile, so the return rechecks.
    holdSession();
    assert.equal(await tabUntil("outside"), true, "Tab leaves the page");
    await new Promise((resolve) => setTimeout(resolve, 10_500));
    await page.keyboard.press("Tab");
    await page.locator(heldView).waitFor();
    await sessionReadsReach(3, "a return after the lap window rechecks");
    releaseSession();
    await page.locator(settledView).waitFor();
    // Each stage's exact count can absorb a late duplicate read from the stage before it, and
    // the last stage has no stage after it: once the last recheck has settled, no further
    // session read has been sent (finding 3120).
    assert.equal(sessionReads, 3, "the last recheck sends no duplicate session read");
  });
}

test("a session reply missing its binding blocks private reads until Retry", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Session binding");
  const agentName = "Session binding Agent";
  await fixture.createAgent(namespace.id, agentName, nativeValues("v1"));
  const { page } = await newPage(t, fixture, { browser });
  const agentLink = page.getByRole("link", { name: agentName, exact: true });
  const account = page.locator(".account-toggle");
  const sessionPath = "/api/auth/session";
  const agentsPath = `/namespaces/${namespace.id}/agents`;
  const requests = apiRequests(page, fixture.origin);
  let genuineBinding: string | undefined;
  await page.route(
    `**${sessionPath}`,
    async (route) => {
      const actual = await route.fetch();
      assert.equal(actual.status(), 200);
      const payload: unknown = await actual.json();
      assert.ok(payload !== null && typeof payload === "object" && "data" in payload);
      const data = payload.data;
      assert.ok(data !== null && typeof data === "object" && "sessionKey" in data);
      const { sessionKey, ...withoutBinding } = data;
      assert.ok(typeof sessionKey === "string" && sessionKey.length > 0);
      genuineBinding = sessionKey;
      await route.fulfill({
        response: actual,
        json: { ...payload, data: withoutBinding },
      });
    },
    { times: 1 },
  );

  // Sign in through the fixture on a fresh tab. Only the first Console session read is malformed.
  const firstSession = page.waitForResponse(
    (result) => new URL(result.url()).pathname === sessionPath,
  );
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  assert.equal((await firstSession).status(), 200);
  await page.getByRole("heading", { name: "Session unavailable", exact: true }).waitFor();
  assert.equal(await account.count(), 0);
  assert.equal(await agentLink.count(), 0);
  assert.equal(
    requests.some(({ path }) => path.startsWith("/namespaces") || path === "/observability"),
    false,
    "malformed admission sends no private reads",
  );

  const recoveredSession = page.waitForResponse(
    (result) => new URL(result.url()).pathname === sessionPath,
  );
  const namespaceRead = page.waitForResponse(
    (result) => new URL(result.url()).pathname === "/namespaces",
  );
  const agentRead = page.waitForResponse((result) => new URL(result.url()).pathname === agentsPath);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  assert.equal((await recoveredSession).status(), 200);
  for (const read of [await namespaceRead, await agentRead]) {
    assert.equal(read.status(), 200);
    assert.ok(
      genuineBinding && read.request().headers()["x-occ-session-key"] === genuineBinding,
      "Retry pins the genuine session binding before requesting private data",
    );
  }
  await agentLink.waitFor();
  assert.ok((await account.innerText()).includes(fixture.credentials.email));
});

for (const status of [200, 503]) {
  test(`discovery ${status} preserves keyboard focus when revealing passwords`, async (t) => {
    const fixture = await createConsoleAppFixture(t);
    await fixture.bootstrap();
    const { page } = await newPage(t, fixture, { browser });
    const discovery = await holdRequests(t, page, "**/api/auth/providers", {
      method: "GET",
      once: true,
      fulfill:
        status === 503
          ? apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Sign-in discovery is unavailable.")
          : {
              status,
              json: {
                data: { google: true, oidc: false, password: true, sessionBinding: true },
                meta: { requestId: "req_00000000-0000-4000-8000-000000000001" },
              },
            },
    });
    await page.goto(`${fixture.origin}/console/login`);
    await discovery.requested;
    const recovery = page.getByRole("button", { name: "Recovery sign-in", exact: true });
    await page.keyboard.press("Tab");
    assert.equal(await hasFocus(recovery), true);

    // Both ordinary password discovery and its failure fallback replace the
    // focused recovery action with the form. Keyboard entry must remain usable.
    discovery.release();
    const email = page.getByLabel("Email", { exact: true });
    await email.waitFor();
    assert.equal(await hasFocus(email), true);
    await page.keyboard.type("recovery@example.com");
    assert.equal(await email.inputValue(), "recovery@example.com");
  });
}

test("recovery-only discovery preserves explicitly opened recovery sign-in", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const { page } = await newPage(t, fixture, { browser });
  const requests = apiRequests(page, fixture.origin);
  const providersPath = "/api/auth/providers";
  const discovery = await holdRequests(t, page, `**${providersPath}`, {
    method: "GET",
    once: true,
    fulfill: {
      status: 200,
      json: {
        data: {
          google: false,
          oidc: false,
          oidcProviders: [namedProvider],
          password: false,
          sessionBinding: true,
        },
        meta: { requestId: "req_00000000-0000-4000-8000-000000000001" },
      },
    },
  });
  const response = responseTo(page, "GET", `${fixture.origin}${providersPath}`);
  await page.goto(`${fixture.origin}/console/login`);
  await discovery.requested;
  const email = page.getByLabel("Email", { exact: true });
  // Do not expose ordinary password sign-in before its policy is known. The
  // recovery path remains available even if discovery never answers.
  assert.equal(await email.isVisible(), false);
  await page.getByRole("button", { name: "Recovery sign-in", exact: true }).click();
  assert.equal(await hasFocus(email), true);
  await page.keyboard.type("recovery@example.com");

  discovery.release();
  assert.equal((await response).status(), 200);
  await page.getByRole("button", { name: "Continue with Partner SSO", exact: true }).waitFor();
  assert.equal(await hasFocus(email), true);
  await page.getByText("Use the recovery account's email.", { exact: true }).waitFor();
  assert.equal(await email.inputValue(), "recovery@example.com");
  assert.equal(
    requests.some(({ method, path }) => method === "POST" && path === "/api/auth/sign-in/email"),
    false,
  );
});

// Initial admission allows Agent metadata without Configuration read. Refocus must preserve
// that same partial view instead of replacing the accessible Agent with a page-wide denial.
test("mounted Agent refocus preserves a stable Configuration denial", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Partial Agent refocus");
  const agent = await fixture.createAgent(
    namespace.id,
    "Partial Agent",
    nativeValues("private-model"),
  );
  const { page } = await newPage(t, fixture, { browser });
  const configurationPath = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  restrict(fixture.policy, "read", "configuration", {
    namespaceId: namespace.id,
    resourceId: agent.configurationId,
  });
  await login(
    page,
    fixture,
    `/console/agents/${agent.id}?namespace=${namespace.id}&revision=draft&tab=configuration`,
  );
  const unavailable = page.getByRole("heading", { name: "Configuration unavailable", exact: true });
  await unavailable.waitFor();
  await page.locator(settledView).waitFor();
  // Reload admits the partial view from the same owner's remembered exact-path refusal.
  // Refocus must still ask the server again when this new view has no read signature.
  await page.reload();
  await unavailable.waitFor();
  await page.locator(settledView).waitFor();
  await page
    .locator(settledView)
    .evaluate((node) => node.setAttribute("data-partial-agent", "true"));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const checked = page.waitForResponse((response) => response.url().endsWith(configurationPath));
    await refocus(page);
    assert.equal((await checked).status(), 403);
    await page.locator(settledView).waitFor();
    assert.equal(await unavailable.isVisible(), true);
    assert.equal(await page.locator('[data-partial-agent="true"]').count(), 1);
    assert.equal(
      await page.getByRole("heading", { name: "Partial Agent", exact: true }).isVisible(),
      true,
    );
  }
});

test("mounted Agent refocus cannot infer revision omission from a malformed page", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Revision refocus");
  const agent = await fixture.createAgent(namespace.id, "Revision Agent", nativeValues("v1"));
  const first = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id, first.revision.id);
  denyRevisionRead(fixture, namespace, active.revision);

  const { page } = await newPage(t, fixture, { browser });
  await trackSettledFetches(page);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id).href);
  await page.getByRole("heading", { name: VERSION_READ_DENIED_HEADING, exact: true }).waitFor();
  const tabs = page.locator(".agent-tabs");
  await tabs.waitFor();
  await page.locator(settledView).waitFor();
  await waitForIdleFetches(page);

  // The real view has already admitted the Agent with a restricted active revision. A malformed
  // terminal list during refocus cannot prove that this version is still omitted.
  const revisionsPath = `/namespaces/${namespace.id}/agents/${agent.id}/revisions`;
  const requests = apiRequests(page, fixture.origin);
  const list = await holdRequests(t, page, `**${revisionsPath}`, {
    once: true,
    method: "GET",
    fulfill: {
      status: 200,
      json: { data: [null], meta: { requestId: "req_test_revision_refocus", nextCursor: null } },
    },
  });
  const response = page.waitForResponse(
    (result) => new URL(result.url()).pathname === revisionsPath,
  );
  await refocus(page);
  await list.requested;
  list.release();
  assert.equal((await response).status(), 200);

  await page.getByRole("heading", { name: "Request unavailable", exact: true }).waitFor();
  assert.equal(await tabs.count(), 0);
  const snapshotPath = `${revisionsPath}/${active.revision.id}`;
  assert.equal(
    requests.some((request) => request.path.split("?")[0] === snapshotPath),
    false,
    "the malformed page never triggers a read of the restricted revision",
  );
});

async function openRefocusDraft(
  t: TestContext,
  openPage = (context: TestContext, fixture: Parameters<typeof newPage>[1]) =>
    newPage(context, fixture, { browser }),
) {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Refocus recovery");
  const agent = await fixture.createAgent(namespace.id, "Example Agent", nativeValues("v1"));
  const { page, artifacts } = await openPage(t, fixture);
  await trackSettledFetches(page);
  const url = detailUrl(fixture, namespace.id, agent.id, "draft", "configuration");
  await login(page, fixture, url);
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  await openAdvancedSettings(page);
  const editor = page.getByLabel("Configuration JSON", { exact: true });
  const draft = JSON.stringify({ ...JSON.parse(await editor.inputValue()), exampleDraft: true });
  await editor.fill(draft);
  await editor.evaluate((node) => (node as HTMLTextAreaElement).setSelectionRange(3, 7));
  await waitForIdleFetches(page);
  const requests = apiRequests(page, fixture.origin);
  const readCount = (path: string) =>
    requests.filter((request) => request.method === "GET" && request.path === path).length;
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const configurationPath = `/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  return {
    fixture,
    namespace,
    agent,
    page,
    artifacts,
    url,
    editor,
    draft,
    requests,
    readCount,
    agentPath,
    configurationPath,
  };
}

test("a slow Agent refocus shows the pending status beside the scrolled draft", async (t) => {
  const {
    fixture,
    page,
    artifacts,
    url,
    editor,
    draft,
    requests,
    readCount,
    agentPath,
    configurationPath,
  } = await openRefocusDraft(t);
  await tagView(page);
  const scrollY = await editor.evaluate((node) => {
    node.scrollIntoView({ block: "center" });
    return window.scrollY;
  });
  assert.ok(scrollY > 0, "the editor is below the fold");
  assert.ok(
    await page
      .locator(".content .page-actions")
      .evaluate((node) => node.getBoundingClientRect().bottom < 0),
    "the page actions have scrolled out of the viewport",
  );
  const capture = process.env.OCC_TEST_CONSOLE_ARTIFACT_DIR;
  if (capture) {
    await page.screenshot({ path: `${artifacts}/slow-refocus-editor.png` });
  }
  const revisionsPath = `${agentPath}/revisions`;
  const revisionsUrl = fixture.origin + revisionsPath;
  // Hold the retry across the delayed cue deadline.
  const retryRead = await holdRequests(t, page, revisionsUrl, { once: true, method: "GET" });
  const firstRead = await holdRequests(t, page, revisionsUrl, {
    once: true,
    method: "GET",
    fulfill: apiErrorResponse(500, "INTERNAL_ERROR", "The request could not be completed."),
  });
  const configurationRead = await holdRequests(t, page, fixture.origin + configurationPath, {
    once: true,
    method: "GET",
  });
  const now = Date.now();
  await page.clock.install({ time: now - 60_000 });
  await page.clock.pauseAt(now);
  const status = page.getByRole("status").filter({ hasText: /^Still checking…$/u });
  const first = responseTo(page, "GET", revisionsUrl);
  await refocus(page);
  await Promise.all([firstRead.requested, configurationRead.requested]);
  assert.equal(await status.count(), 0, "an ordinary read does not immediately show a cue");
  firstRead.release();
  assert.equal((await first).status(), 500);
  await page
    .locator('.content [inert][style*="opacity: 0"]')
    .filter({ has: editor })
    .waitFor({ state: "attached" });
  assert.equal(readCount(revisionsPath), 1, "the retry waits for the Configuration response");
  assert.equal(
    await status.count(),
    1,
    "concealing the draft shows the cue while Configuration is pending",
  );
  const cue = await status.evaluateHandle((node) => node);
  configurationRead.release();
  await retryRead.requested;
  assert.equal(await status.count(), 1, "the cue stays visible while the retry is pending");
  await page.clock.fastForward(1_001);
  assert.equal(await status.count(), 1, "the timer does not add a second cue");
  assert.equal(await cue.evaluate((node) => node.isConnected), true, "the original cue remains");
  await page.clock.resume();
  const pending = await status.evaluate((node) => {
    const { top, right, bottom, left } = node.getBoundingClientRect();
    return {
      scrollY: window.scrollY,
      inViewport: top >= 0 && left >= 0 && bottom <= innerHeight && right <= innerWidth,
      painted: node.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
    };
  });
  if (capture) {
    await page.screenshot({ path: `${artifacts}/slow-refocus-held.png` });
  }
  assert.ok(
    pending.painted && pending.inViewport,
    `pending status must be visible in the viewport: ${JSON.stringify(pending)}`,
  );
  assert.equal(pending.scrollY, scrollY);
  assert.deepEqual(
    await editor.evaluate((node) => ({
      concealed: !node.checkVisibility({ opacityProperty: true }),
      inert: Boolean(node.closest("[inert]")),
    })),
    { concealed: true, inert: true },
  );
  assert.equal(await hasFocus(status), false);
  const recovered = responseTo(page, "GET", revisionsUrl);
  retryRead.release();
  assert.equal((await recovered).status(), 200);
  await waitForIdleFetches(page);
  assert.equal(await status.count(), 0);
  assert.equal(await viewTag(page), "kept");
  assert.equal(page.url(), url.href);
  assert.equal(await editor.inputValue(), draft);
  assert.equal(await hasFocus(editor), true);
  assert.deepEqual(
    await editor.evaluate((node) => {
      const input = node as HTMLTextAreaElement;
      return [input.selectionStart, input.selectionEnd, window.scrollY];
    }),
    [3, 7, scrollY],
  );
  assert.equal(readCount("/api/auth/session"), 1);
  assert.equal(readCount(revisionsPath), 2);
  assert.deepEqual(nonAuthWriteRequests(requests), []);
  if (capture) {
    await page.screenshot({ path: `${artifacts}/slow-refocus-recovered.png` });
  }
});

test("a transient refocus failure recovers the same focused Agent draft automatically", async (t) => {
  const {
    fixture,
    page,
    artifacts,
    url,
    editor,
    draft,
    requests,
    readCount,
    agentPath,
    configurationPath,
  } = await openRefocusDraft(t);
  await tagView(page);
  if (process.env.OCC_TEST_CONSOLE_ARTIFACT_DIR) {
    await page.screenshot({ path: `${artifacts}/refocus-draft-before.png` });
  }
  const revisionsPath = `${agentPath}/revisions`;
  const revisionsUrl = fixture.origin + revisionsPath;
  const sessionPath = "/api/auth/session";
  const failedRead = await holdRequests(t, page, revisionsUrl, {
    once: true,
    method: "GET",
    fulfill: apiErrorResponse(500, "INTERNAL_ERROR", "The request could not be completed."),
  });
  const statuses: number[] = [];
  page.on("response", (response) => {
    if (response.url() === revisionsUrl && response.request().method() === "GET") {
      statuses.push(response.status());
    }
  });

  await page.evaluate(() => {
    const view = document.querySelector(".content")!;
    new MutationObserver(() => {
      if (view.textContent?.includes("Could not check Agent details") || !view.isConnected) {
        document.documentElement.dataset.refocusInterruption = "true";
      }
    }).observe(document.getElementById("app")!, { subtree: true, childList: true });
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
  });
  await failedRead.requested;
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  failedRead.release();
  await waitForIdleFetches(page);
  if (process.env.OCC_TEST_CONSOLE_ARTIFACT_DIR) {
    await page.screenshot({ path: `${artifacts}/refocus-draft-after.png` });
  }
  assert.deepEqual(
    statuses,
    [500, 200],
    "refocus retries the failed read exactly once without a click",
  );
  assert.equal(readCount(sessionPath), 1, "duplicate focus and visibility events share admission");
  assert.equal(readCount(revisionsPath), 2);
  assert.equal(readCount(configurationPath), 2);
  assert.equal(await viewTag(page), "kept", "the Agent view was never replaced");
  assert.equal(
    await page.locator("html").getAttribute("data-refocus-interruption"),
    null,
    "the original layout stayed mounted without a retry warning",
  );
  assert.equal(page.url(), url.href);
  assert.equal(await editor.inputValue(), draft);
  assert.equal(await hasFocus(editor), true);
  assert.deepEqual(
    await editor.evaluate((node) => {
      const input = node as HTMLTextAreaElement;
      return [input.selectionStart, input.selectionEnd];
    }),
    [3, 7],
  );
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

test("keyboard Retry restores the Agent name and reading position on a phone after an exact read reset", async (t) => {
  const { fixture, page, editor, draft, requests, readCount, agentPath } = await openRefocusDraft(
    t,
    (context, fixture) =>
      newPage(context, fixture, { browser, context: { viewport: { width: 390, height: 844 } } }),
  );
  const agentUrl = fixture.origin + agentPath;
  const heading = page.getByRole("heading", { name: "Example Agent", exact: true });
  const maskedHeading = page.getByRole("heading", { name: "Agent details", exact: true });
  const warning = page.getByRole("status").filter({ hasText: "Could not check Agent details" });
  const retry = warning.getByRole("button", { name: "Retry", exact: true });
  const configuration = page.getByRole("tabpanel", { name: "Configuration", exact: true });
  await heading.waitFor();
  await tagView(page);
  const scrollY = await editor.evaluate((node) => {
    node.scrollIntoView({ block: "center" });
    return window.scrollY;
  });
  assert.ok(scrollY > 0, "the editor is below the fold");
  const panelTop = await configuration.evaluate((node) => node.getBoundingClientRect().top);

  // Reset the first exact Agent GET before the recheck can admit the Agent's identity.
  const retryRead = await holdRequests(t, page, agentUrl, {
    once: true,
    method: "GET",
    afterServer: true,
  });
  await page.route(agentUrl, (route) => route.abort("connectionreset"), { times: 1 });
  const failed = page.waitForEvent("requestfailed", {
    predicate: (request) => request.method() === "GET" && request.url() === agentUrl,
  });
  await refocus(page);
  assert.equal((await failed).failure()?.errorText, "net::ERR_CONNECTION_RESET");
  await warning.waitFor();
  assert.equal(readCount(agentPath), 1);
  assert.equal(await hasFocus(retry), true);
  assert.equal(await maskedHeading.count(), 1);
  assert.equal(await heading.count(), 0);
  assert.equal(await editor.count(), 0);

  // The server still serves the same Agent. Hold its genuine answer so the browser cannot
  // reveal the title or editor before the Retry read completes.
  const recovered = responseTo(page, "GET", agentUrl);
  await page.keyboard.press("Enter");
  try {
    assert.equal((await retryRead.requested)?.status(), 200);
    assert.equal(await maskedHeading.count(), 1);
    assert.equal(await heading.count(), 0);
    assert.equal(await editor.count(), 0);
  } finally {
    retryRead.release();
  }
  assert.equal((await recovered).status(), 200);
  await editor.waitFor();
  await waitForIdleFetches(page);
  assert.equal(await viewTag(page), "kept", "Retry reused the original Agent view");
  assert.equal(await editor.inputValue(), draft);
  assert.equal(await heading.count(), 1, "the readmitted Agent name is the heading");
  assert.equal(await maskedHeading.count(), 0);
  assert.equal(
    await configuration.evaluate((node) => node.getBoundingClientRect().top),
    panelTop,
    "the retained Configuration panel returns to its original position in the viewport",
  );
  assert.equal(readCount(agentPath), 2);
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

test("Agent Retry rejects a mismatch already refused by the mounted editor", async (t) => {
  const { fixture, agent, page, editor, draft, requests, readCount, agentPath } =
    await openRefocusDraft(t);
  const agentUrl = fixture.origin + agentPath;
  const wrongId = agent.id.slice(0, -1) + (agent.id.endsWith("0") ? "1" : "0");
  const wrongName = "Synthetic mismatched Agent";
  const wrongHeading = page.getByRole("heading", { name: wrongName, exact: true });
  const warning = page.getByRole("status").filter({ hasText: "Could not check Agent details" });

  // Save's exact read returns a valid Agent reply for the wrong identity.
  const genuine = fixture.fixtureResponse(
    await fixture.request("GET", agentPath),
    200,
    AgentReadResponse,
    "Read the original Agent",
  );
  const mismatch = { ...genuine, data: { ...genuine.data, id: wrongId, name: wrongName } };
  await fulfillMethod(page, agentUrl, "GET", { status: 200, json: mismatch });
  const preflight = responseTo(page, "GET", agentUrl);
  await page.getByRole("button", { name: "Save Configuration", exact: true }).click();
  const first = await preflight;
  assert.equal(first.status(), 200);
  assert.deepEqual(await first.json(), mismatch);
  await page.locator('#configuration-editor-feedback[role="alert"]').waitFor();
  assert.equal(await editor.inputValue(), draft);

  // Refocus resets the exact read. Retry must reject the same mismatched reply.
  await page.route(agentUrl, (route) => route.abort("connectionreset"), { times: 1 });
  const failed = page.waitForEvent("requestfailed", {
    predicate: (request) => request.method() === "GET" && request.url() === agentUrl,
  });
  await refocus(page);
  assert.equal((await failed).failure()?.errorText, "net::ERR_CONNECTION_RESET");
  await warning.waitFor();
  const retryRead = responseTo(page, "GET", agentUrl);
  await warning.getByRole("button", { name: "Retry", exact: true }).click();
  assert.equal((await retryRead).status(), 200);
  const unavailable = page.getByRole("heading", { name: "Request unavailable", exact: true });
  await unavailable.or(wrongHeading).first().waitFor();
  await waitForIdleFetches(page);
  assert.equal(await unavailable.count(), 1);
  assert.equal(await wrongHeading.count(), 0);
  assert.equal(await editor.count(), 0);
  assert.equal(readCount(agentPath), 3);
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

test("persistent refocus failure leaves a local warning and Retry checks fresh access", async (t) => {
  const {
    fixture,
    agent,
    namespace,
    page,
    artifacts,
    url,
    editor,
    draft,
    requests,
    readCount,
    agentPath,
    configurationPath,
  } = await openRefocusDraft(t);
  const configurationUrl = fixture.origin + configurationPath;
  const heading = page.getByRole("heading", { name: "Example Agent", exact: true });
  const warning = page.getByRole("status").filter({ hasText: "Could not check Agent details" });
  const retry = warning.getByRole("button", { name: "Retry", exact: true });
  await heading.evaluate((node) => node.setAttribute("data-refocus-header", "original"));

  await fixture.withIamOutage(
    ({ action, resource }) =>
      action === "read" &&
      resource.kind === "configuration" &&
      resource.id === agent.configurationId,
    async () => {
      const statuses: number[] = [];
      page.on("response", (response) => {
        if (response.url() === configurationUrl && response.request().method() === "GET") {
          statuses.push(response.status());
        }
      });
      await refocus(page);
      await warning.waitFor();
      await waitForIdleFetches(page);
      assert.deepEqual(statuses, [503, 503], "a real Controller outage exhausts the one retry");
      assert.equal(await heading.getAttribute("data-refocus-header"), "original");
      assert.equal(
        await editor.count(),
        0,
        "the private draft is detached while its access is unknown",
      );
      assert.equal(
        await page.getByRole("button", { name: "Edit Configuration", exact: true }).count(),
        0,
      );
      assert.equal(
        await page.getByRole("combobox", { name: "Namespace", exact: true }).inputValue(),
        namespace.id,
      );
      assert.equal(await hasFocus(retry), true);
      await refocus(page);
      await waitForIdleFetches(page);
      assert.equal(
        readCount(configurationPath),
        2,
        "warning does not retry on another focus event",
      );
      if (process.env.OCC_TEST_CONSOLE_ARTIFACT_DIR) {
        await page.screenshot({ path: `${artifacts}/persistent-refocus-warning.png` });
      }
    },
  );

  const recovered = responseTo(page, "GET", configurationUrl);
  await retry.click();
  assert.equal((await recovered).status(), 200);
  await editor.waitFor();
  await waitForIdleFetches(page);
  assert.equal(await editor.inputValue(), draft);
  assert.equal(page.url(), url.href);

  restrict(fixture.policy, "read", "configuration", {
    namespaceId: namespace.id,
    resourceId: agent.configurationId,
  });
  const revisions = await holdRequests(t, page, `${fixture.origin}${agentPath}/revisions`, {
    once: true,
    method: "GET",
  });
  const beforeRefusal = readCount(configurationPath);
  const refused = responseTo(page, "GET", configurationUrl);
  await refocus(page);
  try {
    await revisions.requested;
    assert.equal((await refused).status(), 403);
    await page
      .getByRole("heading", { name: "Access denied", exact: true })
      .waitFor({ timeout: 5_000 });
  } finally {
    revisions.release();
  }
  await waitForIdleFetches(page);
  assert.equal(await editor.count(), 0);
  assert.equal(await retry.count(), 0);
  assert.equal(readCount(configurationPath) - beforeRefusal, 1, "access refusal is never retried");

  assert.equal(await heading.count(), 0);
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

for (const recover of [false, true]) {
  test(`Agent refocus keeps Delete gated ${recover ? "after a recovered 5xx" : "after healthy reads"}`, async (t) => {
    const { fixture, namespace, agent, page, editor, draft, requests, agentPath } =
      await openRefocusDraft(t);
    const remove = page.getByRole("button", { name: "Delete Agent", exact: true });
    const save = page.getByRole("button", { name: "Save Configuration", exact: true });
    const actionable = (control: Locator) =>
      control.click({ trial: true, timeout: 600 }).then(
        () => true,
        () => false,
      );
    await remove.click({ trial: true });
    await save.click({ trial: true });

    const permissionsUrl = `${fixture.origin}${agentPath}/permissions`;
    const revisionsUrl = `${fixture.origin}${agentPath}/revisions`;
    const revisionStatuses: number[] = [];
    page.on("response", (response) => {
      if (response.url() === revisionsUrl && response.request().method() === "GET") {
        revisionStatuses.push(response.status());
      }
    });
    const transient = recover
      ? await holdRequests(t, page, revisionsUrl, {
          once: true,
          method: "GET",
          fulfill: apiErrorResponse(500, "INTERNAL_ERROR", "The request could not be completed."),
        })
      : null;
    const allowed = await holdRequests(t, page, permissionsUrl, {
      once: true,
      method: "GET",
      afterServer: true,
    });
    const allowedInBrowser = responseTo(page, "GET", permissionsUrl);
    await refocus(page);
    if (transient) {
      await transient.requested;
      transient.release();
    }
    const allowedByServer = await allowed.requested;
    assert.ok(allowedByServer);
    assert.equal(allowedByServer.status(), 200);
    assert.equal((await allowedByServer.json()).data.delete, true);
    const pendingActionable = {
      delete: await actionable(remove),
      save: await actionable(save),
    };
    allowed.release();
    assert.equal((await allowedInBrowser).status(), 200);
    await waitForIdleFetches(page);
    assert.deepEqual(revisionStatuses, recover ? [500, 200] : [200]);
    await remove.click({ trial: true });

    const failure = await holdRequests(t, page, permissionsUrl, {
      once: true,
      method: "GET",
      fulfill: proxyErrorResponse(503),
    });
    const failed = responseTo(page, "GET", permissionsUrl);
    await refocus(page);
    await failure.requested;
    failure.release();
    assert.equal((await failed).status(), 503);
    await waitForIdleFetches(page);
    const failedActionable = {
      delete: await actionable(remove),
      save: await actionable(save),
    };
    assert.equal(await editor.inputValue(), draft);
    assert.equal(await hasFocus(editor), true);
    assert.deepEqual(
      await editor.evaluate((node: HTMLTextAreaElement) => [
        node.selectionStart,
        node.selectionEnd,
      ]),
      [3, 7],
    );

    const granted = responseTo(page, "GET", permissionsUrl);
    await refocus(page);
    assert.equal((await granted).status(), 200);
    await remove.click({ trial: true });
    restrict(fixture.policy, "delete", "agent", {
      namespaceId: namespace.id,
      resourceId: agent.id,
    });
    const denied = responseTo(page, "GET", permissionsUrl);
    await refocus(page);
    const revoked = await denied;
    assert.equal(revoked.status(), 200);
    assert.equal((await revoked.json()).data.delete, false);
    await waitForIdleFetches(page);
    const revokedActionable = {
      delete: await actionable(remove),
      save: await actionable(save),
    };

    assert.deepEqual(nonAuthWriteRequests(requests), []);
    assert.deepEqual(
      { pendingActionable, failedActionable, revokedActionable },
      {
        pendingActionable: { delete: false, save: false },
        failedActionable: { delete: false, save: false },
        revokedActionable: { delete: false, save: true },
      },
    );
  });
}

test("a failed sharing refresh retains permissions confirmed on Agent refocus", async (t) => {
  const { fixture, agent, page, editor, draft, requests, readCount, agentPath } =
    await openRefocusDraft(t);
  const save = page.getByRole("button", { name: "Save Configuration", exact: true });
  const permissionsPath = `${agentPath}/permissions`;
  const permissionsUrl = fixture.origin + permissionsPath;

  await tagView(page);
  const confirmed = responseTo(page, "GET", permissionsUrl);
  await refocus(page);
  const answer = await confirmed;
  assert.equal(answer.status(), 200);
  const { configurationUpdate, configurationSecretsOperate } = (await answer.json()).data;
  assert.equal(configurationUpdate, true);
  assert.equal(configurationSecretsOperate, true);
  await page.locator(settledView).waitFor();
  await waitForIdleFetches(page);
  assert.equal(await viewTag(page), "kept");
  await save.click({ trial: true });

  await page.route("**/iam/access-bindings?*", (route) => route.fulfill({ status: 503 }), {
    times: 1,
  });
  await page.getByRole("tab", { name: "Access", exact: true }).click();
  const sharing = page.getByRole("region", { name: "Share Agent", exact: true });
  const retry = sharing.getByRole("button", { name: "Retry", exact: true });
  await retry.waitFor();
  await waitForIdleFetches(page);
  assert.equal(readCount(permissionsPath), 1);

  // Only the Agent permission summary probes Delete. The Controller reports that decision's
  // outage while Retry runs as an ordinary reread after foreground admission.
  await fixture.withIamOutage(
    ({ action, resource }) =>
      action === "delete" && resource.kind === "agent" && resource.id === agent.id,
    async () => {
      const reread = responseTo(page, "GET", permissionsUrl);
      await retry.click();
      assert.equal((await reread).status(), 503);
      await sharing.getByText("Current policy loaded.", { exact: true }).waitFor();
      await waitForIdleFetches(page);
    },
  );

  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await waitForIdleFetches(page);
  const actionable = await save.click({ trial: true, timeout: 600 }).then(
    () => true,
    () => false,
  );
  assert.equal(readCount(permissionsPath), 2);
  assert.deepEqual(nonAuthWriteRequests(requests), []);
  assert.equal(actionable, true, "a failed ordinary reread must retain the confirmed Save grant");
  assert.equal(await editor.inputValue(), draft);
});

test("Agent refocus keeps Save gated on a replacement view after a permission outage", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Replacement Agent refocus");
  const agent = await fixture.createAgent(namespace.id, "Example Agent", nativeValues("v1"));
  const first = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id, first.revision.id);
  const { page, artifacts } = await newPage(t, fixture, { browser });
  await trackSettledFetches(page);
  const url = detailUrl(fixture, namespace.id, agent.id, "draft", "configuration");
  const agentUrl = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`;
  const revisionsUrl = `${agentUrl}/revisions`;
  const permissionsUrl = `${agentUrl}/permissions`;
  const initialVersions = responseTo(page, "GET", revisionsUrl);
  await login(page, fixture, url);
  const initial = await initialVersions;
  assert.equal(initial.status(), 200);
  assert.deepEqual(
    (await initial.json()).data.map(({ id }: { id: string }) => id),
    [active.revision.id, first.revision.id],
  );
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  await openAdvancedSettings(page);
  const editor = page.getByLabel("Configuration JSON", { exact: true });
  const draft = JSON.stringify({ ...JSON.parse(await editor.inputValue()), exampleDraft: true });
  await editor.fill(draft);
  const save = page.getByRole("button", { name: "Save Configuration", exact: true });
  await save.click({ trial: true });
  await page.locator(settledView).waitFor();
  await waitForIdleFetches(page);
  await tagView(page);

  // The Controller's real version list shrinks, so the shell must rebuild. Only its exact
  // Agent permission summary probes Delete, whose IAM decision now fails.
  denyRevisionRead(fixture, namespace, first.revision);
  const blocked = restrict(fixture.policy, "update", "configuration", {
    namespaceId: namespace.id,
    resourceId: agent.configurationId,
  });
  const requests = apiRequests(page, fixture.origin);
  const reads: { url: string; status: number }[] = [];
  page.on("response", (response) => {
    const url = response.url();
    if (response.request().method() === "GET" && [revisionsUrl, permissionsUrl].includes(url)) {
      reads.push({ url, status: response.status() });
    }
  });
  await fixture.withIamOutage(
    ({ action, resource }) =>
      action === "delete" && resource.kind === "agent" && resource.id === agent.id,
    async () => {
      const narrowed = responseTo(page, "GET", revisionsUrl);
      const failed = responseTo(page, "GET", permissionsUrl);
      await refocus(page);
      const versions = await narrowed;
      assert.equal(versions.status(), 200);
      assert.deepEqual(
        (await versions.json()).data.map(({ id }: { id: string }) => id),
        [active.revision.id],
      );
      assert.equal((await failed).status(), 503);
      await editor.waitFor();
      await page.locator(settledView).waitFor();
      await waitForIdleFetches(page);
    },
  );
  assert.equal(page.url(), url.href);
  assert.equal(await viewTag(page), null);
  assert.equal(await page.locator('[data-nav-tag="kept"]').count(), 0, "the old view was retired");
  assert.deepEqual(reads[0], { url: revisionsUrl, status: 200 });
  assert.deepEqual(
    reads.filter(({ url }) => url === revisionsUrl).map(({ status }) => status),
    [200, 200],
  );
  assert.deepEqual(
    reads.filter(({ url }) => url === permissionsUrl).map(({ status }) => status),
    [503],
  );
  assert.equal(await editor.inputValue(), draft);
  await save.waitFor();
  const actionableAfterFailure = await save.click({ trial: true, timeout: 600 }).then(
    () => true,
    () => false,
  );
  assert.deepEqual(nonAuthWriteRequests(requests), []);

  if (process.env.OCC_TEST_CONSOLE_ARTIFACT_DIR) {
    await save.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${artifacts}/replacement-save-unavailable.png` });
  }

  liftRestriction(fixture.policy, blocked);
  const granted = responseTo(page, "GET", permissionsUrl);
  await refocus(page);
  const answer = await granted;
  assert.equal(answer.status(), 200);
  const { configurationUpdate, configurationSecretsOperate } = (await answer.json()).data;
  assert.equal(configurationUpdate, true);
  assert.equal(configurationSecretsOperate, true);
  await save.click({ trial: true });
  assert.equal(await editor.inputValue(), draft);
  assert.deepEqual(
    reads.filter(({ url }) => url === permissionsUrl).map(({ status }) => status),
    [503, 200],
  );
  assert.deepEqual(nonAuthWriteRequests(requests), []);
  assert.equal(
    actionableAfterFailure,
    false,
    "a failed replacement permission read must gate Save",
  );
});

test("a rate-limited Agent refocus respects the longest delay and waits for explicit Retry", async (t) => {
  const { fixture, page, editor, requests, readCount, agentPath, configurationPath } =
    await openRefocusDraft(t);
  const path = `${agentPath}/revisions`;
  const url = fixture.origin + path;
  const configurationUrl = fixture.origin + configurationPath;
  await page.clock.install();
  const unavailable = await holdRequests(t, page, url, {
    once: true,
    method: "GET",
    fulfill: { ...proxyErrorResponse(503), headers: { "retry-after": "1" } },
  });
  const throttle = await holdRequests(t, page, configurationUrl, {
    once: true,
    method: "GET",
    fulfill: { ...proxyErrorResponse(429), headers: { "retry-after": "60" } },
  });
  const unavailableResponse = responseTo(page, "GET", url);
  const limited = responseTo(page, "GET", configurationUrl);
  await refocus(page);
  await Promise.all([unavailable.requested, throttle.requested]);
  unavailable.release();
  throttle.release();
  assert.equal((await unavailableResponse).status(), 503);
  assert.equal((await limited).status(), 429);
  const warning = page.getByRole("status").filter({ hasText: "Could not check Agent details" });
  const retry = warning.getByRole("button", { name: "Retry", exact: true });
  await warning.waitFor();
  assert.equal(await retry.isEnabled(), false);
  assert.equal(await editor.count(), 0);
  await page.clock.fastForward(2_000);
  assert.deepEqual(nonAuthWriteRequests(requests), []);
  assert.equal(await retry.isEnabled(), false, "the longer Configuration delay still applies");
  await page.clock.fastForward(57_000);
  assert.equal(await retry.isEnabled(), false, "Retry stays disabled just before the deadline");
  await page.clock.fastForward(1_000);
  assert.equal(await retry.isEnabled(), true);
  assert.equal(readCount(path), 1, "the server delay does not schedule another revision read");
  assert.equal(
    readCount(configurationPath),
    1,
    "the server delay does not schedule another Configuration read",
  );
  const admitted = responseTo(page, "GET", url);
  await retry.click();
  assert.equal((await admitted).status(), 200);
  await editor.waitFor();
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

test("session expiry during a refocus retry removes the private Agent", async (t) => {
  const { fixture, page, editor, requests, readCount, agentPath, configurationPath } =
    await openRefocusDraft(t);
  const path = `${agentPath}/revisions`;
  const url = fixture.origin + path;
  const held = await holdRequests(t, page, url, {
    once: true,
    method: "GET",
    fulfill: apiErrorResponse(500, "INTERNAL_ERROR", "The request could not be completed."),
  });
  const failed = responseTo(page, "GET", url);
  const configuration = responseTo(page, "GET", fixture.origin + configurationPath);
  await refocus(page);
  await held.requested;
  assert.equal((await configuration).status(), 200);
  expireSessions(fixture);
  const unauthorized = responseTo(page, "GET", fixture.origin + agentPath);
  held.release();
  assert.equal((await failed).status(), 500);
  assert.equal((await unauthorized).status(), 401);
  await page.getByText("Your session has expired.", { exact: true }).waitFor();
  assert.equal(await editor.count(), 0);
  assert.equal(await page.getByRole("heading", { name: "Example Agent", exact: true }).count(), 0);
  assert.equal(readCount(path), 1, "the expired retry never reads revision history");
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

test("switching Namespace during the refocus retry drops the stale Agent result", async (t) => {
  const { fixture, page, editor, requests, readCount, agentPath } = await openRefocusDraft(t);
  const other = await fixture.createNamespace("Other workspace", { ready: true });
  await fixture.createAgent(other.id, "Other Agent", nativeValues("v1"));
  const revisionsPath = `${agentPath}/revisions`;
  const revisionsUrl = fixture.origin + revisionsPath;
  // Install the later handler first. The first read is fulfilled by the one-shot 500.
  const retryRead = await holdRequests(t, page, revisionsUrl, { once: true, method: "GET" });
  const failure = await holdRequests(t, page, revisionsUrl, {
    once: true,
    method: "GET",
    fulfill: apiErrorResponse(500, "INTERNAL_ERROR", "The request could not be completed."),
  });
  const first = responseTo(page, "GET", revisionsUrl);
  await refocus(page);
  await failure.requested;
  failure.release();
  assert.equal((await first).status(), 500);
  await retryRead.requested;
  assert.equal(
    await editor.evaluate((node) => node.checkVisibility({ opacityProperty: true })),
    false,
    "a pending retry cannot paint the private draft",
  );
  await page.getByRole("combobox", { name: "Namespace", exact: true }).selectOption(other.id);
  await page.waitForURL(`**/console/agents?namespace=${other.id}`);
  await page.getByRole("link", { name: "Other Agent", exact: true }).waitFor();
  retryRead.release();
  await waitForIdleFetches(page);
  assert.equal(readCount(revisionsPath), 2);
  assert.equal(await editor.count(), 0);
  assert.equal(await page.getByRole("heading", { name: "Example Agent", exact: true }).count(), 0);
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});

for (const revoked of ["configuration", "agent"] as const) {
  test(`Credentials preflight scrubs bindings when ${revoked} read is revoked`, async (t) => {
    const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
      t,
      `Revoked ${revoked} preflight`,
    );
    const appSource = (await enroll("Original app binding", "xapp")).source;
    const botSource = (await enroll("Original bot binding")).source;
    const replacement = (await enroll("Replacement app binding", "xapp")).source;
    const agent = await fixture.createAgent(
      namespace.id,
      "Credential refocus Agent",
      slackAgentValues("binding-review"),
      {
        executionMode: "dedicated",
        secretBindings: {
          SLACK_APP_TOKEN: { source: appSource.ref, delivery: { type: "env" } },
          SLACK_BOT_TOKEN: { source: botSource.ref, delivery: { type: "env" } },
        },
      },
    );
    const { page } = await newPage(t, fixture, { browser });
    const requests = apiRequests(page, fixture.origin);
    await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"));
    await waitForInputValue(page.getByLabel("Slack bot token"), botSource.id);
    await page.locator(settledView).waitFor();

    // A granted administrator keeps the readable form on refocus. Only the later exact
    // read restriction changes admission; Configuration update and Source operate stay granted.
    await refocusHeld(t, page);
    await waitForInputValue(page.getByLabel("Slack bot token"), botSource.id);
    await page.getByLabel("Slack app token", { exact: true }).selectOption(replacement.id);
    restrict(fixture.policy, "read", revoked, {
      namespaceId: namespace.id,
      resourceId: revoked === "agent" ? agent.id : agent.configurationId,
    });
    await page.getByRole("button", { name: "Save channel credentials", exact: true }).click();
    await page.getByRole("heading", { name: "Access denied", exact: true }).waitFor();
    const assertScrubbed = async () => {
      assert.equal(await page.getByLabel("Slack bot token").count(), 0);
      const html = await page.content();
      for (const source of [appSource, botSource, replacement]) {
        assert.equal(html.includes(source.name), false, "no cached binding name remains");
        assert.equal(html.includes(source.id), false, "no cached binding reference remains");
      }
      assert.deepEqual(nonAuthWriteRequests(requests), [], "denied preflight sends no write");
    };
    await assertScrubbed();

    // Re-admission and history must not recover the now-revoked form from a retained view.
    const sessionRead = page.waitForResponse("**/api/auth/session");
    await refocus(page);
    await sessionRead;
    const heading = revoked === "agent" ? "Access denied" : "Configuration unavailable";
    await page.getByRole("heading", { name: heading, exact: true }).waitFor();
    await assertScrubbed();
    await page.reload();
    await page.getByRole("heading", { name: heading, exact: true }).waitFor();
    const deniedPath = `/namespaces/${namespace.id}/${revoked === "agent" ? "agents" : "configurations"}/${revoked === "agent" ? agent.id : agent.configurationId}`;
    const deniedRead = page.waitForResponse((response) => response.url().endsWith(deniedPath));
    await refocus(page);
    assert.equal((await deniedRead).status(), 403);
    await page.getByRole("heading", { name: heading, exact: true }).waitFor();
    await assertScrubbed();
    await page.getByRole("link", { name: "Namespaces", exact: true }).click();
    await page.getByRole("list", { name: "Namespaces", exact: true }).waitFor();
    await page.goBack();
    await page.getByRole("heading", { name: heading, exact: true }).waitFor();
    await assertScrubbed();
  });
}

async function openNativeTabBrowser(t: TestContext, fixture: Parameters<typeof newPage>[1]) {
  // Prefer full Chromium for tabs in one window. CI installs the headless shell,
  // which assigns each page its own window.
  const fullBrowser = chromium.executablePath();
  const executablePath =
    process.env.OCC_TEST_BROWSER_EXECUTABLE || (existsSync(fullBrowser) ? fullBrowser : undefined);
  const server = await chromium.launchServer({
    host: "127.0.0.1",
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: [
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=0",
      ...(fixture.browserArgs ?? []),
    ],
    env: { PATH: process.env.PATH },
  });
  t.after(() => server.close());
  const prefix = "--user-data-dir=";
  const profile = server
    .process()
    .spawnargs.find((arg) => arg.startsWith(prefix))
    ?.slice(prefix.length);
  assert.ok(profile, "Playwright launched Chromium with a disposable profile");
  const port = await waitForResult("Chromium's loopback debugging port", async () => {
    const address = await readFile(join(profile, "DevToolsActivePort"), "utf8").catch((error) => {
      if (error.code !== "ENOENT") {
        throw error;
      }
      return "";
    });
    return address.split("\n")[0] || false;
  });

  // Use the browser's own focus and visibility instead of Playwright's default focus emulation.
  const connection = await chromium.connectOverCDP({
    endpointURL: `http://127.0.0.1:${port}`,
    noDefaults: true,
    timeout: 10_000,
  });
  const context = connection.contexts()[0];
  assert.ok(context);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  return { page, artifacts: process.env.OCC_TEST_CONSOLE_ARTIFACT_DIR || profile };
}

async function windowFor(page: Page) {
  const session = await page.context().newCDPSession(page);
  const { windowId } = await session.send("Browser.getWindowForTarget");
  return {
    page,
    windowId,
    setState: (windowState: "minimized" | "normal") =>
      session.send("Browser.setWindowBounds", { windowId, bounds: { windowState } }),
  };
}

type BrowserWindow = Awaited<ReturnType<typeof windowFor>>;

async function activate(foreground: BrowserWindow, background: BrowserWindow) {
  if (foreground.windowId !== background.windowId) {
    // Minimize the outgoing shell window so Chromium itself hides and blurs the page.
    await background.setState("minimized");
    await foreground.setState("normal");
  }
  await foreground.page.bringToFront();
  // Chromium stops animation frames in a hidden tab. Poll the browser state in timer tasks.
  await Promise.all([
    foreground.page.waitForFunction(() => !document.hidden && document.hasFocus(), null, {
      polling: 25,
    }),
    background.page.waitForFunction(() => document.hidden && !document.hasFocus(), null, {
      polling: 25,
    }),
  ]);
}

test("Agents list restores search after a recheck unless focus moved", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Returning to search");
  await fixture.createAgent(namespace.id, "Fleet Report", nativeValues("fleet-report"));
  const { credentials } = await fixture.createNamespaceMember("reader", namespace.id, AGENT_READ);
  const { page } = await openNativeTabBrowser(t, fixture);
  await trackSettledFetches(page);
  const listWindow = await windowFor(page);
  const popup = page.waitForEvent("popup");
  await page.evaluate(() => {
    window.open("about:blank", "_blank", "popup,width=360,height=280");
  });
  const other = await windowFor(await popup);
  assert.notEqual(listWindow.windowId, other.windowId, "use two native browser windows");
  await activate(listWindow, other);

  const path = `/console/agents?namespace=${namespace.id}`;
  const apiPath = `/namespaces/${namespace.id}/agents`;
  const api = fixture.origin + apiPath;
  await login(page, fixture, path, credentials);
  const view = page.locator(settledView);
  const search = page.getByRole("searchbox", { name: "Search Agents", exact: true });
  await view.getByRole("link", { name: "Fleet Report", exact: true }).waitFor();
  await waitForIdleFetches(page);
  const requests = apiRequests(page, fixture.origin);

  const state = () =>
    search.evaluate((node: HTMLInputElement) => ({
      focused: document.activeElement === node,
      value: node.value,
      range: [node.selectionStart, node.selectionEnd],
      direction: node.selectionDirection,
    }));
  const selection = { focused: true, value: "Fleet Rep", range: [6, 9], direction: "backward" };
  const reads = () => requests.filter(({ method, path }) => method === "GET" && path === apiPath);
  const returnToList = async () => {
    const held = await holdRequests(t, page, api, { once: true, method: "GET", afterServer: true });
    const response = responseTo(page, "GET", api);
    await activate(listWindow, other);
    assert.equal((await held.requested)?.status(), 200);
    await page.locator(heldView).waitFor();
    return async () => {
      held.release();
      assert.equal((await response).status(), 200);
    };
  };

  const selectSearchSuffix = async () => {
    // Replace the previous pass's edit before selecting the suffix again.
    await search.press("ControlOrMeta+A");
    await page.keyboard.insertText("Fleet Rep");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    assert.equal(await hasFocus(search), true);
    await page.keyboard.press("End");
    for (let press = 0; press < 3; press++) {
      await page.keyboard.press("Shift+ArrowLeft");
    }
    assert.deepEqual(await state(), selection);
  };

  for (const moveFocus of [false, true]) {
    const before = reads().length;
    await selectSearchSuffix();

    await activate(other, listWindow);
    const finishFirst = await returnToList();

    // Leave before the first genuine read reaches the Console. Its hidden completion may
    // retain the selection, but the input must remain unfocused until a new admission.
    await activate(other, listWindow);
    await finishFirst();
    await page.waitForFunction(
      (selector) =>
        document.hidden &&
        !document.hasFocus() &&
        globalThis.inFlightFetchCount?.() === 0 &&
        !document.querySelector(selector),
      heldView,
      { polling: 25 },
    );
    assert.deepEqual(await state(), { ...selection, focused: false });

    const finishSecond = await returnToList();
    assert.equal(await hasFocus(search), false, "wait for the second list read");
    if (moveFocus) {
      // A newer focus choice still wins when the control later loses focus to the body.
      const account = page.locator(".account-toggle");
      await account.click();
      await page.keyboard.press("Escape");
      assert.equal(await hasFocus(account), true);
      await account.evaluate((node: HTMLElement) => node.blur());
      assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
    }
    await finishSecond();
    await view.waitFor();
    await waitForIdleFetches(page);

    assert.deepEqual(await state(), { ...selection, focused: !moveFocus });
    if (!moveFocus) {
      await page.keyboard.press("r");
      assert.equal(await search.inputValue(), "Fleet r", "typing replaces the original selection");
    }
    assert.equal(page.url(), fixture.origin + path);
    assert.equal(reads().length - before, 2);
    assert.deepEqual(nonAuthWriteRequests(requests), []);
  }

  for (const rebuild of [false, true]) {
    await t.test(`foreground recheck ${rebuild ? "rebuilds" : "retains"} the list`, async () => {
      const before = reads().length;
      await selectSearchSuffix();
      await tagView(page);
      if (rebuild) {
        await fixture.createAgent(namespace.id, "Fleet Report 02", nativeValues("fleet-report-02"));
      }
      await activate(other, listWindow);
      const finish = await returnToList();
      const namespaceSelector = page.getByRole("combobox", { name: "Namespace", exact: true });
      const bodyHasFocus = () => page.evaluate(() => document.activeElement === document.body);
      try {
        for (let press = 0; press < 35 && !(await hasFocus(namespaceSelector)); press++) {
          await page.keyboard.press("Tab");
        }
        assert.equal(await hasFocus(namespaceSelector), true, "Tab reaches the Namespace selector");
        assert.equal(await namespaceSelector.inputValue(), namespace.id);
        // The non-interactive scope line leaves focus on the body after the reader moved away.
        await page.locator("main .page-header .page-title .scope").click();
        assert.equal(await bodyHasFocus(), true);
      } finally {
        await finish();
      }

      await view.waitFor();
      await waitForIdleFetches(page);
      assert.equal(await viewTag(page), rebuild ? null : "kept");
      const bodyFocusedBeforeTyping = await bodyHasFocus();
      await page.keyboard.press("r");
      assert.deepEqual(
        { bodyFocusedBeforeTyping, query: await search.inputValue() },
        { bodyFocusedBeforeTyping: true, query: selection.value },
        "the completed read leaves focus on the body and typing leaves the filter intact",
      );
      await view.getByRole("link", { name: "Fleet Report", exact: true }).waitFor();
      if (rebuild) {
        await view.getByRole("link", { name: "Fleet Report 02", exact: true }).waitFor();
      }
      assert.equal(page.url(), fixture.origin + path);
      assert.equal(reads().length - before, 1);
      assert.deepEqual(nonAuthWriteRequests(requests), []);
    });
  }
});

async function selectedAgentId(page: Page) {
  return page.locator(".page-meta-id .resource-id").evaluate((id) => {
    const selection = document.getSelection();
    return selection && id.contains(selection.anchorNode) && id.contains(selection.focusNode)
      ? selection.toString()
      : "";
  });
}

for (const scenario of [
  "foreground completion",
  "second return",
  "moved focus",
  "selected Agent ID",
  "revoked access",
  "expired session",
  "navigation",
] as const) {
  test(`Configuration draft focus on browser activation (${scenario})`, async (t) => {
    const { fixture, namespace, agent, page, editor, draft, requests, readCount, agentPath, url } =
      await openRefocusDraft(t, openNativeTabBrowser);
    let selectedId = "";
    const backward = scenario === "foreground completion" || scenario === "second return";
    const original = await editor.evaluateHandle((node, backward) => {
      if (!(node instanceof HTMLTextAreaElement)) {
        throw new Error("Expected the Advanced Configuration textarea");
      }
      if (backward) {
        node.setSelectionRange(3, 7, "backward");
      }
      return { node, view: node.closest('.content [aria-live="polite"]') };
    }, backward);
    const editorState = () =>
      original.evaluate(({ node, view }) => ({
        connected: node.isConnected,
        sameEditor: document.getElementById(node.id) === node,
        sameView: document.querySelector('.content [aria-live="polite"]') === view,
        focused: document.activeElement === node,
        value: node.value,
        range: [node.selectionStart, node.selectionEnd],
        direction: node.selectionDirection,
      }));
    const selected = {
      connected: true,
      sameEditor: true,
      sameView: true,
      focused: true,
      value: draft,
      range: [3, 7],
      direction: backward ? "backward" : (await editorState()).direction,
    };
    assert.deepEqual(await editorState(), selected);

    const agentUrl = fixture.origin + agentPath;
    const firstCheck = await holdRequests(t, page, agentUrl, {
      once: true,
      method: "GET",
      afterServer: true,
    });
    const popup = page.waitForEvent("popup");
    await page.evaluate(() => {
      window.open("about:blank", "_blank");
    });
    const other = await windowFor(await popup);
    const draftTab = await windowFor(page);
    t.diagnostic(
      draftTab.windowId === other.windowId ? "two tabs in one window" : "two browser windows",
    );
    await activate(other, draftTab);

    const firstResponse = responseTo(page, "GET", agentUrl);
    await activate(draftTab, other);
    assert.equal((await firstCheck.requested)?.status(), 200);
    await page.locator(heldView).waitFor();
    const repeat = scenario !== "foreground completion";
    if (repeat) {
      // Leave again before access is confirmed. Let the genuine reply settle in the hidden tab.
      await activate(other, draftTab);
    }
    firstCheck.release();
    assert.equal((await firstResponse).status(), 200);
    await page.waitForFunction(
      (selector) => globalThis.inFlightFetchCount?.() === 0 && !document.querySelector(selector),
      heldView,
      { polling: 25 },
    );
    if (repeat) {
      assert.deepEqual(await page.evaluate(() => [document.visibilityState, document.hasFocus()]), [
        "hidden",
        false,
      ]);
      assert.deepEqual(await editorState(), { ...selected, focused: false });

      const secondCheck = await holdRequests(t, page, agentUrl, {
        once: true,
        method: "GET",
        afterServer: scenario !== "expired session",
      });
      if (scenario === "revoked access") {
        restrict(fixture.policy, "read", "agent", {
          namespaceId: namespace.id,
          resourceId: agent.id,
        });
      }
      const otherNamespace =
        scenario === "navigation"
          ? await fixture.createNamespace("Other workspace", { ready: true })
          : null;
      const secondResponse = otherNamespace ? null : responseTo(page, "GET", agentUrl);
      await activate(draftTab, other);
      const upstream = await secondCheck.requested;
      await page.locator(heldView).waitFor();
      if (otherNamespace) {
        // Navigation must invalidate the target even though the old Agent read succeeded.
        assert.equal(upstream?.status(), 200);
        await page
          .getByRole("combobox", { name: "Namespace", exact: true })
          .selectOption(otherNamespace.id);
        await page.waitForURL(`**/console/agents?namespace=${otherNamespace.id}`);
        secondCheck.release();
        await page.locator(settledView).waitFor();
        await waitForIdleFetches(page);
        assert.equal(await editor.count(), 0);
        const afterNavigation = await editorState();
        assert.equal(afterNavigation.connected, false);
        assert.equal(afterNavigation.sameView, false);
        assert.deepEqual(nonAuthWriteRequests(requests), []);
        return;
      }

      if (scenario === "expired session") {
        // Expire the actual session after its read passed, before the pending Agent GET reaches the Controller.
        expireSessions(fixture);
      } else {
        assert.equal(upstream?.status(), scenario === "revoked access" ? 403 : 200);
      }
      if (scenario === "moved focus") {
        // Once the reader uses the keyboard elsewhere, returning to BODY must not reclaim focus.
        const account = page.locator(".account-toggle");
        await account.click();
        await page.keyboard.press("Escape");
        assert.equal(await hasFocus(account), true);
        await account.evaluate((node: HTMLElement) => node.blur());
        assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
      }
      if (scenario === "selected Agent ID") {
        // Selecting an ID to copy keeps keyboard focus on the body throughout the recheck.
        await page.locator(".page-meta-id .resource-id").dblclick();
        selectedId = await selectedAgentId(page);
        assert.ok(selectedId);
        assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
      }
      secondCheck.release();
      assert.equal(
        (await secondResponse)?.status(),
        scenario === "expired session" ? 401 : scenario === "revoked access" ? 403 : 200,
      );
      if (scenario === "expired session" || scenario === "revoked access") {
        if (scenario === "expired session") {
          await page.getByText("Your session has expired.", { exact: true }).waitFor();
        } else {
          await page.getByRole("heading", { name: "Access denied", exact: true }).waitFor();
        }
        assert.equal(await editor.count(), 0);
        const refused = await editorState();
        assert.equal(refused.connected, false);
        assert.equal(refused.focused, false);
        assert.deepEqual(nonAuthWriteRequests(requests), []);
        return;
      }
    }

    await page.locator(settledView).waitFor();
    await waitForIdleFetches(page);
    assert.equal(page.url(), url.href);
    assert.equal(readCount(agentPath), repeat ? 2 : 1);
    assert.deepEqual(nonAuthWriteRequests(requests), []);
    const restored = await editorState();
    if (scenario === "selected Agent ID") {
      assert.equal(
        await selectedAgentId(page),
        selectedId,
        "the selected ID is still ready to copy",
      );
    }
    assert.equal(
      restored.focused,
      scenario !== "moved focus" && scenario !== "selected Agent ID",
      "keyboard focus after admission",
    );
    if (scenario === "foreground completion") {
      await page.keyboard.press("Shift+ArrowLeft");
      assert.deepEqual((await editorState()).range, [2, 7], "extend from the original anchor");
    }
    assert.deepEqual(restored, { ...selected, focused: restored.focused });
  });
}
