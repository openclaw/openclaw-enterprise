import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import type { Locator } from "playwright";
import { Check } from "typebox/value";

import {
  AgentCallerPermissionsResponse,
  AgentListResponse,
  AgentReadResponse,
  IAMAccessBindingListResponse,
  IAMAccessBindingResponse,
  IAMRoleResponse,
  NamespaceListResponse,
} from "../../packages/contracts/src/api/resources.ts";
import { OpenClawController } from "../../packages/occ/src/index.ts";
import { createFixtureResponse } from "../helpers/console-fixture-response.ts";

import { fileConsoleApp } from "../helpers/console-app.mjs";
import { createNativeConsoleFixture, nativeBrowserSupported } from "./console-native-ingress.ts";

import {
  apiRequests,
  detailUrl,
  deploymentStatusResponse,
  hasFocus,
  holdRequests,
  login,
  nativeValues,
  newPage,
  nextFrames,
  nonAuthWriteRequests,
  pathRequests,
  settlePageRequests,
  waitForCondition,
  waitForEnabled,
} from "./console-agents-browser-helpers.ts";
import {
  deploymentDetailsOpen,
  deploymentRecordUrl,
  expectDeploymentOutcome,
} from "./console-deployment-activity-helpers.ts";

import {
  expectNativeAdminHidden,
  expectNativeAdminUnavailable,
  assertRevisionUrl,
  nativeAdminComputeDriver,
  nativeAdminValues,
  omitNativeAdminStatusFields,
} from "./console-agents-test-support.ts";
import { STOP_REQUESTED } from "../helpers/refusal-text.mjs";
import { liftRestriction, restrict } from "../helpers/iam-grants.ts";
import {
  registerDeletionAndNavigationCases,
  registerSettingsRefocusAndTabsCases,
  registerSharingCredentialsAndChannelsCases,
} from "./console-agent-detail-cases.mts";
import { importConsoleModule } from "../helpers/console-browser-module.ts";

function assertRecord(
  value: unknown,
  description: string,
): asserts value is Record<string, unknown> {
  assert.ok(
    typeof value === "object" && value !== null && !Array.isArray(value),
    `${description} must be an object`,
  );
}

// The native admin panel's text for an Agent whose Configuration never turned on browser chat.
const BROWSER_CHAT_OFF_EDITOR =
  "Browser chat is off for this Agent. Save the browser chat settings in its draft Configuration. If the current version uses staged managed credentials or the draft adds a staged managed model credential, an operator must stop the Agent and wait for shutdown. Then someone with deploy permission can deploy the draft.";
const BROWSER_CHAT_OFF_READER =
  "Browser chat is off for this Agent. Ask someone who can edit its Configuration to turn on browser chat. If the current version uses staged managed credentials or the draft adds a staged managed model credential, an operator must stop the Agent and wait for shutdown. Then someone with deploy permission can deploy the draft.";
// The editor's text when the API gives no cause for `unsupported`.
const BROWSER_ACCESS_UNSUPPORTED_EDITOR =
  "Browser access is not supported by this Agent’s current version. Check the browser chat settings in its Configuration and its Compute support, then deploy a supported version.";

// The Console Browser lane runs the two Agent detail test files in parallel.

// Tests that need no app of their own share one (fileConsoleApp); each makes its own Namespace.
// Tests that open an Agent link without a Namespace (which reads every Namespace), expire every
// session, register a Driver, use the bootstrap result, or pass fixture options keep an app of
// their own.
const detailApp = fileConsoleApp();

// Keep registration order around the native admin cases.
registerDeletionAndNavigationCases(detailApp);

test("Agent detail opens native admin UI only after real API access checks pass", async (t) => {
  if (!nativeBrowserSupported(t)) {
    return;
  }
  const disabledFixture = await detailApp(t);
  const disabledNamespace = await disabledFixture.createNamespace("Native admin disabled", {
    ready: true,
  });
  const disabledAgent = await disabledFixture.createAgent(
    disabledNamespace.id,
    "Disabled native admin Agent",
    nativeValues("disabled-ui"),
  );
  const disabledRevision = await disabledFixture.seedActiveAgentRevision(
    disabledNamespace.id,
    disabledAgent.id,
  );
  const disabledPage = (await newPage(t, disabledFixture)).page;
  const disabledDetail = detailUrl(
    disabledFixture,
    disabledNamespace.id,
    disabledAgent.id,
    disabledRevision.revision.id,
    "configuration",
  );

  await login(disabledPage, disabledFixture, disabledDetail);
  await disabledPage.getByRole("heading", { name: "Disabled native admin Agent" }).waitFor();
  await expectNativeAdminHidden(disabledPage);

  const gatewayEndpoint =
    "wss://private-gateway.example.invalid/namespaces/native-admin/agents/agent";
  const {
    fixture,
    nativePage,
    browserOptions,
    nativeDomain,
    cookieDomain,
    untrustedBrowserOptions,
  } = await createNativeConsoleFixture(
    t,
    {
      nativeAdminGatewayApiKey: async () => "native-admin-gateway-api-key",
      agentGatewayManagedMode: false,
      computeDriver: nativeAdminComputeDriver(gatewayEndpoint),
    },
    { serveAgentPage: true },
  );
  assert.ok(nativePage);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Native admin access", { ready: true });
  const agent = await fixture.createAgent(
    namespace.id,
    "Native admin Agent",
    nativeValues("unsupported-ui"),
  );
  const nativeProbe = `https://probe.${nativeDomain}/`;
  const untrusted = await newPage(t, fixture, untrustedBrowserOptions);
  await assert.rejects(untrusted.page.goto(nativeProbe), /ERR_CERT_AUTHORITY_INVALID/);
  await untrusted.page.close();
  let { page } = await newPage(t, fixture, browserOptions);
  const wrongHost = await page.context().newPage();
  await assert.rejects(
    wrongHost.goto(`https://wrong.${cookieDomain}/`),
    /ERR_CERT_COMMON_NAME_INVALID/,
  );
  await wrongHost.close();
  assert.equal(nativePage.requests.length, 0, "TLS rejections must precede the Agent HTTP handler");
  const response = await page.goto(nativeProbe);
  assert.equal(response?.status(), 200);
  assert.ok(
    await response?.securityDetails(),
    "the Agent wildcard must complete a real TLS handshake",
  );
  assert.deepEqual(nativePage.requests, [{ host: `probe.${nativeDomain}`, cookie: "" }]);
  let requests = apiRequests(page, fixture.origin);
  const draftDetail = detailUrl(fixture, namespace.id, agent.id, "draft", "configuration");

  await login(page, fixture, draftDetail);

  // New Agents are stopped; missing an active revision must not suggest a routing problem.
  const initiallyStopped = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/agents/${agent.id}/native-admin`,
  );
  assert.equal(initiallyStopped.status, 200);
  assert.deepEqual(initiallyStopped.data, { status: "stopped" });
  await page.getByText("Start this Agent before opening its browser UI.").waitFor();
  await expectNativeAdminUnavailable(page, "Start this Agent before opening its browser UI.");

  // A real deployment requests running before reconciliation selects the admitted revision.
  const pending = await fixture.deployAgent(namespace.id, agent.id);
  const unavailable = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/agents/${agent.id}/native-admin`,
  );
  assert.equal(unavailable.status, 200);
  assert.deepEqual(unavailable.data, { status: "unavailable" });
  await page.getByRole("button", { name: "Refresh access" }).click();
  await page
    .getByText(
      "Browser access is unavailable because no version of this Agent is serving: a deployment is in progress or has failed. Check Deployment activity, then refresh access.",
    )
    .waitFor({ timeout: 5_000 });
  await expectNativeAdminUnavailable(
    page,
    "Browser access is unavailable because no version of this Agent is serving: a deployment is in progress or has failed. Check Deployment activity, then refresh access.",
  );

  let active = { revision: pending };
  await fixture.activateRevision(namespace.id, agent.id, pending.id);
  const historicalRevisionId = active.revision.id;
  const initialNativeAccess = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/agents/${agent.id}/native-admin`,
  );
  assert.equal(initialNativeAccess.status, 200);
  const initialAccess: unknown = initialNativeAccess.data;
  assertRecord(initialAccess, "Initial native admin access");
  assert.equal(initialAccess.status, "unsupported");
  // The Configuration never turned on the browser UI (Create Agent's browser chat opt-in).
  assert.equal(initialAccess.reason, "not-enabled");
  assert.ok(typeof initialAccess.origin === "string", "Native admin origin must be a string");
  assert.equal(new URL(initialAccess.origin).protocol, "https:");
  const detail = () =>
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration");
  await page.goto(detail().href);
  await page.getByRole("heading", { name: "Native admin Agent" }).waitFor();
  await page.locator(".native-admin-access").waitFor();
  // Finding 3168: the administrator who can edit this Agent is told that browser chat is off
  // and where its settings are, not to ask someone else.
  await page.getByText(BROWSER_CHAT_OFF_EDITOR).waitFor();
  const accessCard = page.locator(".native-admin-access");
  assert.equal(
    await accessCard.getByRole("link", { name: "Browser chat settings" }).getAttribute("href"),
    "https://github.com/openclaw/openclaw-enterprise/blob/main/docs/guides/deploy/native-admin.md#configure-each-agent",
  );
  await accessCard.getByRole("link", { name: "Open draft" }).waitFor();
  assert.equal(
    await page.getByRole("link", { name: "Open Agent UI", exact: true }).isVisible(),
    false,
  );
  // An older API sends `unsupported` without `reason`: the editor gets the general check-and-
  // deploy text and the draft link, never a guess that browser chat is off.
  const withoutReason = await omitNativeAdminStatusFields(page, fixture, namespace.id, agent.id, [
    "reason",
  ]);
  await page.reload();
  await page.getByText(BROWSER_ACCESS_UNSUPPORTED_EDITOR).waitFor();
  await accessCard.getByRole("link", { name: "Open draft" }).waitFor();
  assert.equal(await accessCard.getByRole("link", { name: "Browser chat settings" }).count(), 0);
  await page.unroute(withoutReason);
  // A caller who may not save the Configuration is told to ask someone who can.
  const configurationLocked = restrict(fixture.policy, "update", "configuration", {
    namespaceId: namespace.id,
    resourceId: agent.configurationId,
  });
  await page.reload();
  await page.getByText(BROWSER_CHAT_OFF_READER).waitFor();
  assert.equal(await accessCard.getByRole("link", { name: "Browser chat settings" }).count(), 0);
  liftRestriction(fixture.policy, configurationLocked);

  restrict(fixture.policy, "administer", "agent", {
    namespaceId: namespace.id,
    resourceId: agent.id,
  });
  restrict(fixture.policy, "interact", "agent", {
    namespaceId: namespace.id,
    resourceId: agent.id,
  });
  await page.reload();
  await page.getByRole("heading", { name: "Native admin Agent" }).waitFor();
  await expectNativeAdminHidden(page);
  fixture.policy.restrictions.length = 0;
  // The audited denial is settled for this tab; a new tab in the same session asks afresh.
  const deniedTabWrites = nonAuthWriteRequests(requests);
  const browserContext = page.context();
  await page.close();
  page = await browserContext.newPage();
  requests = apiRequests(page, fixture.origin);
  await page.goto(`${fixture.origin}${detail().pathname}${detail().search}`);
  await page.locator(".native-admin-access").waitFor();

  const stopped = await fixture.request(
    "POST",
    `/namespaces/${namespace.id}/agents/${agent.id}/stop`,
  );
  assert.equal(stopped.status, 202);
  // Reproduce the state after the worker clears the revision, while this historical URL remains open.
  const controller: unknown = fixture.controller;
  assert.ok(
    controller instanceof OpenClawController,
    "Bootstrap must create an OpenClawController",
  );
  const cleared = await controller.transact((state) =>
    state.agents.compareAndClearActiveRevision(namespace.id, agent.id, active.revision.id),
  );
  assert.ok(cleared, "The stopped Agent must have its active revision cleared");
  assert.equal(cleared.activeRevisionId, undefined);
  await page.reload();
  await page.getByRole("heading", { name: "Native admin Agent" }).waitFor();
  await page.locator(".native-admin-access").waitFor();
  await page.getByText("Start this Agent before opening its browser UI.").waitFor();
  assert.equal(
    await page.getByRole("link", { name: "Open Agent UI", exact: true }).isVisible(),
    false,
  );

  const supportedValues: unknown = nativeAdminValues("supported-ui", initialAccess.origin);
  assertRecord(supportedValues, "Native admin Configuration values");
  await fixture.updateConfiguration(namespace.id, agent.configurationId, supportedValues);
  active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  await page.goto(detail().href);
  await page.getByRole("heading", { name: "Native admin Agent" }).waitFor();
  await page.getByRole("link", { name: "Open Agent UI" }).waitFor();
  const expectedAccess = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/agents/${agent.id}/native-admin`,
  );
  assert.equal(expectedAccess.status, 200);
  const access: unknown = expectedAccess.data;
  assertRecord(access, "Available native admin access");
  assert.equal(access.status, "available");
  assert.ok(typeof access.origin === "string", "Native admin origin must be a string");
  assert.ok(typeof access.url === "string", "Native admin URL must be a string");
  assert.equal(access.activeRevisionId, active.revision.id);
  assert.equal(access.bootstrapUrl, undefined);
  assert.equal(new URL(access.url).origin, access.origin);
  assert.match(new URL(access.url).hostname, new RegExp(`\\.${nativeDomain}$`));

  // Removing administration leaves an existing operator with chat, including on a fresh page.
  restrict(fixture.policy, "administer", "agent", {
    namespaceId: namespace.id,
    resourceId: agent.id,
  });
  await page.reload();
  await page.getByRole("link", { name: "Open chat", exact: true }).waitFor();
  assert.equal(await page.locator("#native-admin-warning").isVisible(), false);
  assert.equal(await page.getByRole("link", { name: "Open Agent UI", exact: true }).count(), 0);
  const operatorAccess = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/agents/${agent.id}/native-admin`,
  );
  assert.equal(operatorAccess.data.mode, "chat");
  fixture.policy.restrictions.length = 0;
  await page.reload();
  await page.getByRole("link", { name: "Open Agent UI", exact: true }).waitFor();

  // Viewing an older configuration snapshot must still open the current active gateway.
  await page.getByLabel("Viewing version").selectOption(historicalRevisionId);
  await page.getByRole("link", { name: "Open Agent UI" }).waitFor();
  assertRevisionUrl(page, historicalRevisionId);
  assert.equal(
    await page.getByRole("link", { name: "Open Agent UI" }).getAttribute("href"),
    access.url,
  );
  const sharedCookies = await page.context().cookies(access.origin);
  const sessionCookies = sharedCookies.filter((cookie) =>
    cookie.name.endsWith("openclaw_occ_shared.session_token"),
  );
  assert.equal(sessionCookies.length, 1);
  const sessionCookie = sessionCookies[0];
  assert.ok(sessionCookie, "The Agent origin must receive the shared session cookie");
  assert.equal(sessionCookie.domain, `.${cookieDomain}`);
  assert.equal(sessionCookie.httpOnly, true);
  assert.equal(sessionCookie.secure, true);
  assert.equal(sessionCookie.sameSite, "Lax");

  const popupPromise = page.waitForEvent("popup");
  await page.getByRole("link", { name: "Open Agent UI" }).click();
  const popup = await popupPromise;
  await popup.waitForLoadState("domcontentloaded");
  assert.equal(popup.url(), access.url);
  assert.equal(await popup.evaluate(() => globalThis.opener === null), true);
  assert.equal(await popup.title(), "Native admin UI");
  assert.equal(nativePage.requests.length, 2);
  const nativeRequest = nativePage.requests[1];
  assert.ok(nativeRequest, "The Agent HTTPS handler must receive the popup request");
  assert.equal(nativeRequest.host, new URL(access.url).host);
  const names = nativeRequest.cookie.split("; ").map((pair) => pair.split("=", 1)[0]);
  assert.ok(
    names.includes(sessionCookie.name),
    "the Agent HTTPS handler receives the shared session cookie",
  );

  assert.deepEqual([...deniedTabWrites, ...nonAuthWriteRequests(requests)], []);
});

test("a compact Agent view rechecks chat when administer is revoked", async (t) => {
  if (!nativeBrowserSupported(t)) {
    return;
  }
  const { fixture, browserOptions } = await createNativeConsoleFixture(t, {
    nativeAdminGatewayApiKey: async () => "native-admin-gateway-api-key",
    agentGatewayManagedMode: false,
    computeDriver: nativeAdminComputeDriver(
      "wss://private-gateway.example.invalid/namespaces/native-admin/agents/agent",
    ),
  });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Browser access changes", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Mode change Agent", nativeValues("mode"));
  const previous = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const statusPath = `/namespaces/${namespace.id}/agents/${agent.id}/native-admin`;
  const initial = await fixture.request("GET", statusPath);
  const initialAccess: unknown = initial.data;
  assertRecord(initialAccess, "Initial browser access");
  assert.ok(typeof initialAccess.origin === "string");
  await fixture.updateConfiguration(
    namespace.id,
    agent.configurationId,
    nativeAdminValues("mode", initialAccess.origin),
  );
  const active = await fixture.seedActiveAgentRevision(
    namespace.id,
    agent.id,
    previous.revision.id,
  );
  const member = await fixture.createNamespaceMember("native-mode-change", namespace.id, [
    ["read", "namespace"],
    ["read", "agent"],
    ["read", "agent_revision"],
    ["interact", "agent"],
    ["administer", "agent"],
  ]);
  const { page } = await newPage(t, fixture, browserOptions);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
    member.credentials,
  );
  await page.getByText("Operator access", { exact: true }).waitFor();
  const admin = page.getByRole("link", { name: "Open Agent UI", exact: true });
  await admin.waitFor();

  // The same version is still serving. Revoking administer leaves browser chat permission.
  restrict(fixture.policy, "administer", "agent", {
    namespaceId: namespace.id,
    resourceId: agent.id,
  });
  const response = page.waitForResponse((reply) => reply.url() === fixture.origin + statusPath);
  await page.evaluate(() => globalThis.dispatchEvent(new Event("focus")));
  const availability = await response;
  assert.equal(availability.status(), 200);
  assert.equal((await availability.json()).data.mode, "chat");
  await page.getByRole("link", { name: "Open chat", exact: true }).waitFor();
  assert.equal(await admin.count(), 0);
});

test("Agent browser access keeps the Open chat label while refreshing", async (t) => {
  if (!nativeBrowserSupported(t)) {
    return;
  }
  const { fixture, browserOptions } = await createNativeConsoleFixture(t, {
    nativeAdminGatewayApiKey: async () => "native-admin-gateway-api-key",
    agentGatewayManagedMode: false,
    computeDriver: nativeAdminComputeDriver(
      "wss://private-gateway.example.invalid/namespaces/native-admin/agents/agent",
    ),
  });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Browser access", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Workshop Agent", nativeValues("chat-ui"));
  const previous = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const statusPath = `/namespaces/${namespace.id}/agents/${agent.id}/native-admin`;
  const initial = await fixture.request("GET", statusPath);
  assert.equal(initial.status, 200);
  const initialAccess: unknown = initial.data;
  assertRecord(initialAccess, "Initial browser access");
  assert.equal(initialAccess.status, "unsupported");
  assert.ok(typeof initialAccess.origin === "string");
  await fixture.updateConfiguration(
    namespace.id,
    agent.configurationId,
    nativeAdminValues("chat-ui", initialAccess.origin),
  );
  const active = await fixture.seedActiveAgentRevision(
    namespace.id,
    agent.id,
    previous.revision.id,
  );

  // The operator has chat access and the refresh goes to the real Controller route.
  restrict(fixture.policy, "administer", "agent", {
    namespaceId: namespace.id,
    resourceId: agent.id,
  });
  const { page } = await newPage(t, fixture, browserOptions);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
  );
  const chatLink = page.getByRole("link", { name: "Open chat", exact: true });
  await chatLink.waitFor();
  const destination = await chatLink.getAttribute("href");
  assert.ok(destination);

  const statusUrl = `${fixture.origin}${statusPath}`;
  const held = await holdRequests(t, page, statusUrl, { once: true, method: "GET" });
  const refreshed = page.waitForResponse(
    (response) => response.url() === statusUrl && response.request().method() === "GET",
  );
  const refresh = page.getByRole("button", { name: "Refresh access", exact: true });
  const isRefreshFocused = () =>
    refresh.evaluate((node) => node === node.ownerDocument.activeElement);
  await refresh.focus();
  await page.keyboard.press("Enter");
  await held.requested;
  const pending = page.locator(".agent-ui-unavailable");
  assert.equal(await pending.isVisible(), true);
  assert.equal(await pending.getAttribute("aria-disabled"), "true");
  assert.equal(await page.getByText("Checking access…", { exact: true }).isVisible(), true);
  assert.equal(await chatLink.isVisible(), false);
  assert.equal(await page.locator(".agent-ui-launch").getAttribute("href"), null);
  assert.equal(await refresh.getAttribute("aria-disabled"), "true");
  assert.equal(await isRefreshFocused(), true);
  const chatLabelWasVisible = await page
    .getByRole("button", { name: "Open chat", exact: true })
    .isVisible();
  const pendingLabel = await pending.innerText();

  held.release();
  assert.equal((await refreshed).status(), 200);
  await chatLink.waitFor();
  await waitForEnabled(refresh);
  assert.equal(await chatLink.getAttribute("href"), destination);
  assert.equal(await pending.isVisible(), false);
  assert.equal(await isRefreshFocused(), true);

  // Restoring administration re-enables the administrative launch control on the same Agent.
  fixture.policy.restrictions.length = 0;
  await page.reload();
  const adminLink = page.getByRole("link", { name: "Open Agent UI", exact: true });
  await adminLink.waitFor();
  assert.ok(await adminLink.getAttribute("href"));
  assert.equal(chatLabelWasVisible, true, `Pending chat launch displayed "${pendingLabel}"`);
});

test("Agent detail rereads native admin access once when a pending deployment activates, and Refresh access keeps keyboard focus", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  if (!nativeBrowserSupported(t)) {
    return;
  }
  const { fixture, browserOptions } = await createNativeConsoleFixture(t, {
    nativeAdminGatewayApiKey: async () => "native-admin-gateway-api-key",
    agentGatewayManagedMode: false,
    computeDriver: nativeAdminComputeDriver(
      "wss://private-gateway.example.invalid/namespaces/native-admin/agents/agent",
    ),
  });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Native admin follow", { ready: true });
  const agent = await fixture.createAgent(
    namespace.id,
    "Native admin follow Agent",
    nativeValues("follow-ui"),
  );
  // The first deployment requests running before any version is selected for service.
  const pending = await fixture.deployAgent(namespace.id, agent.id);
  const nativeAdminPath = `/namespaces/${namespace.id}/agents/${agent.id}/native-admin`;
  const { page } = await newPage(t, fixture, browserOptions);
  const requests = apiRequests(page, fixture.origin);
  // Deployment activity reads a recorded status the worker would write; the native admin
  // reads stay on the real API so the card reflects the Agent's actual active revision.
  let deploymentStatus = "running";
  await page.route(deploymentRecordUrl(fixture, namespace.id, agent.id, pending.id), (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          deploymentId: pending.id,
          namespaceId: namespace.id,
          agentId: agent.id,
          status: deploymentStatus,
          error: null,
          warnings: [],
          progress: null,
        },
        meta: { requestId: "req_test_native_admin_follow" },
      }),
    }),
  );
  await page.clock.install({ time: new Date("2026-10-03T12:00:00Z") });
  const url = detailUrl(fixture, namespace.id, agent.id, pending.id, "configuration");
  await login(page, fixture, url);
  await page.getByRole("heading", { name: "Native admin follow Agent" }).waitFor();
  const activity = await expectDeploymentOutcome(page, "In progress");
  const card = page.locator(".native-admin-access");
  await card
    .getByText(
      "Browser access is unavailable because no version of this Agent is serving: a deployment is in progress or has failed. Check Deployment activity, then refresh access.",
    )
    .waitFor();
  assert.equal(pathRequests(requests, "GET", nativeAdminPath).length, 1);

  // The worker records success and selects the version for service while the page stays open.
  await fixture.activateRevision(namespace.id, agent.id, pending.id);
  deploymentStatus = "succeeded";
  await page.clock.runFor(DEPLOYMENT_POLL_MS);
  await expectDeploymentOutcome(page, "Completed", { folded: false });
  await card.getByText(BROWSER_CHAT_OFF_EDITOR).waitFor();
  assert.equal(pathRequests(requests, "GET", nativeAdminPath).length, 2);

  // Access is reread only when the serving version changes: Refresh deployment rereads the
  // unchanged Agent through the same path without asking for native admin access again.
  const agentReads = pathRequests(
    requests,
    "GET",
    `/namespaces/${namespace.id}/agents/${agent.id}`,
  ).length;
  await page.getByRole("tab", { name: "Deployment", exact: true }).click();
  await activity.getByRole("button", { name: "Refresh deployment" }).click();
  await waitForCondition(
    () =>
      pathRequests(requests, "GET", `/namespaces/${namespace.id}/agents/${agent.id}`).length >
      agentReads,
    "Refresh deployment did not reread the Agent",
  );
  // The button returns from "Refreshing…" only after the reread Agent was applied.
  await activity.getByRole("button", { name: "Refresh deployment", disabled: false }).waitFor();
  assert.equal(pathRequests(requests, "GET", nativeAdminPath).length, 2);

  // A keyboard reader who refreshes access keeps focus on the button through the read: a second
  // Enter while it reads sends nothing, and the next Tab continues from the card (issue 3311).
  const reload = card.getByRole("button", { name: "Refresh access" });
  const isFocused = (locator: Locator) =>
    locator.evaluate((node) => node === node.ownerDocument.activeElement);
  const readSettled = async () => {
    await waitForEnabled(reload);
    // Chromium moves focus off a disabled control when it next renders.
    await page.evaluate(() => new Promise(globalThis.requestAnimationFrame));
  };
  let held = await holdRequests(t, page, `${fixture.origin}${nativeAdminPath}`, { once: true });
  await reload.focus();
  await page.keyboard.press("Enter");
  await held.requested;
  await page.keyboard.press("Enter");
  held.release();
  await readSettled();
  assert.equal(pathRequests(requests, "GET", nativeAdminPath).length, 3);
  assert.equal(await isFocused(reload), true);

  // Focus the reader moves during a read stays where they put it.
  held = await holdRequests(t, page, `${fixture.origin}${nativeAdminPath}`, { once: true });
  await page.keyboard.press("Enter");
  await held.requested;
  await page.keyboard.press("Tab");
  const next = card.getByRole("link", { name: "Open draft", exact: true });
  assert.equal(await isFocused(next), true);
  held.release();
  await readSettled();
  assert.equal(await isFocused(next), true);
});

registerSettingsRefocusAndTabsCases(detailApp);

test("Agent sharing grants existing people exact discovery and native access, then removes only the selected binding", async (t) => {
  if (!nativeBrowserSupported(t)) {
    return;
  }
  const { fixture, browserOptions } = await createNativeConsoleFixture(t, {
    provisionedPeople: ["shared-person"],
    nativeAdminGatewayApiKey: async () => "native-admin-gateway-api-key",
    agentGatewayManagedMode: false,
    computeDriver: nativeAdminComputeDriver("wss://private-gateway.example.invalid/shared"),
  });
  await fixture.bootstrap();
  const fixtureResponse = createFixtureResponse(fixture.app.getSchemas());
  const namespace = await fixture.createNamespace("Shared workspace", { ready: true });
  const agent = await fixture.createAgent(
    namespace.id,
    "Shared research Agent",
    nativeValues("shared"),
  );
  const sibling = await fixture.createAgent(
    namespace.id,
    "Private sibling",
    nativeValues("private"),
  );
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const native = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/agents/${agent.id}/native-admin`,
  );
  const nativeAccess: unknown = native.data;
  assertRecord(nativeAccess, "Shared Agent native admin access");
  assert.ok(typeof nativeAccess.origin === "string", "Native admin origin must be a string");
  const sharedValues: unknown = nativeAdminValues("shared", nativeAccess.origin);
  assertRecord(sharedValues, "Shared Agent native admin Configuration values");
  await fixture.updateConfiguration(namespace.id, agent.configurationId, sharedValues);
  const currentAgent = fixtureResponse(
    await fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`),
    200,
    AgentReadResponse,
    "Read shared Agent before revision activation",
  ).data;
  assert.ok(currentAgent.activeRevisionId, "The shared Agent must have an active revision");
  const active = await fixture.seedActiveAgentRevision(
    namespace.id,
    agent.id,
    currentAgent.activeRevisionId,
  );
  const person = fixture.provisionedAccounts[0];
  assert.ok(person, "The shared person must be provisioned");
  const session = await fixture.signIn(person.credentials);
  assert.deepEqual((await fixture.request("GET", "/namespaces", { session })).data, []);
  const policyPath = `/namespaces/${namespace.id}/iam`;
  // A familiar display name must never substitute for the required exact permission set.
  const misleadingRole = await fixture.request("POST", `${policyPath}/roles`, {
    body: {
      name: "Agent chat",
      permissions: [{ action: "administer", resourceKind: "agent" }],
    },
  });
  const misleadingRoleData = fixtureResponse(
    misleadingRole,
    201,
    IAMRoleResponse,
    "Create misleading chat Role",
  ).data;
  const { page, artifacts } = await newPage(t, fixture, browserOptions);
  const detail = detailUrl(fixture, namespace.id, agent.id, active.revision.id, "access");
  await login(page, fixture, detail);
  const panel = page.getByRole("region", { name: "Share Agent", exact: true });
  const principal = panel.getByLabel("Existing person’s Principal ID");
  const level = panel.getByRole("combobox", { name: "Access level" });
  const share = panel.getByRole("button", { name: "Share Agent", exact: true });
  const shared = panel.getByText("Agent access is shared.", { exact: false });
  const bindingPath = `${policyPath}/access-bindings`;
  const bindingUrl = `${fixture.origin}${bindingPath}`;
  const requests = apiRequests(page, fixture.origin);
  const policyRequestCount = () =>
    requests.filter((request) => request.path.startsWith(`${policyPath}/`)).length;
  const nextBindingResponse = () =>
    page.waitForResponse(
      (response) => response.url() === bindingUrl && response.request().method() === "POST",
    );
  async function submitShare() {
    await level.focus();
    await page.keyboard.press("Tab");
    assert.equal(await hasFocus(share), true, "Tab from the access level reaches Share Agent");
    await page.keyboard.press("Enter");
  }

  await principal.fill(person.principal.id);
  assert.equal(await level.inputValue(), "interact");
  assert.equal(await panel.getByRole("checkbox").count(), 0);
  // Hold the binding before send so Chromium uses its own hostname resolution and CA trust.
  const heldBinding = await holdRequests(t, page, bindingUrl, { once: true, method: "POST" });
  await submitShare();
  await heldBinding.requested;
  await nextFrames(page);
  const focusedWhileSharing = await hasFocus(share);
  assert.equal(await share.isDisabled(), true);
  const pendingRequests = policyRequestCount();
  await page.keyboard.press("Enter");
  await settlePageRequests(page);
  const focusedAfterRepeat = await hasFocus(share);
  assert.equal(
    policyRequestCount(),
    pendingRequests,
    "Repeat Enter sends no sharing policy requests",
  );
  const created = nextBindingResponse();
  heldBinding.release();
  assert.equal((await created).status(), 201);
  await shared.waitFor();
  await waitForEnabled(share);
  const focusedAfterSuccess = await hasFocus(share);
  assert.equal(pathRequests(requests, "POST", bindingPath).length, 2);
  await panel.screenshot({ path: join(artifacts, "agent-sharing-granted.png") });
  const bindings: unknown = await fixture.addedAccessBindings(namespace.id);
  assert.ok(
    Check(IAMAccessBindingListResponse.properties.data, bindings),
    "Shared access bindings must match the Controller contract",
  );
  assert.equal(bindings.length, 2);
  assert.equal(
    bindings.some((binding) => binding.roleId === misleadingRoleData.id),
    false,
  );
  assert.deepEqual(
    bindings
      .map((binding) => {
        assert.ok("resourceKind" in binding, "Shared access bindings must target exact resources");
        return [binding.resourceKind, binding.resourceId];
      })
      .sort(),
    [
      ["agent", agent.id],
      ["namespace", namespace.id],
    ],
  );
  assert.equal(focusedAfterSuccess, true, "Share Agent keeps keyboard focus after success");
  assert.equal(focusedWhileSharing, true, "Share Agent keeps keyboard focus while sharing");
  assert.equal(focusedAfterRepeat, true, "Share Agent keeps keyboard focus after repeat Enter");

  // Sharing again reuses the grants and leaves focus where the user moved it.
  const heldRoles = await holdRequests(t, page, `${fixture.origin}${policyPath}/roles`, {
    once: true,
    method: "GET",
  });
  await submitShare();
  await heldRoles.requested;
  const accessTab = page.getByRole("tab", { name: "Access", selected: true });
  await accessTab.focus();
  assert.equal(await hasFocus(accessTab), true);
  heldRoles.release();
  await shared.waitFor();
  assert.equal(await hasFocus(accessTab), true, "Sharing does not take back focus the user moved");
  assert.equal(pathRequests(requests, "POST", bindingPath).length, 2);

  assert.deepEqual(
    fixtureResponse(
      await fixture.request("GET", "/namespaces", { session }),
      200,
      NamespaceListResponse,
      "List Namespaces visible to the recipient",
    ).data.map((item) => item.id),
    [namespace.id],
  );
  assert.deepEqual(
    fixtureResponse(
      await fixture.request("GET", `/namespaces/${namespace.id}/agents`, { session }),
      200,
      AgentListResponse,
      "List Agents visible to the recipient",
    ).data.map((item) => item.id),
    [agent.id],
  );
  assert.equal(
    (await fixture.request("GET", `/namespaces/${namespace.id}/agents/${sibling.id}`, { session }))
      .status,
    403,
  );
  assert.equal(
    (
      await fixture.request(
        "GET",
        `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
        { session },
      )
    ).status,
    403,
  );
  assert.equal((await fixture.request("GET", `${policyPath}/roles`, { session })).status, 403);
  const recipientAccess: unknown = (
    await fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}/native-admin`, {
      session,
    })
  ).data;
  assertRecord(recipientAccess, "Recipient browser access");
  assert.equal(recipientAccess.status, "available");
  assert.equal(recipientAccess.mode, "chat");

  const recipient = (await newPage(t, fixture, browserOptions)).page;
  const recipientRequests = apiRequests(recipient, fixture.origin);
  await login(recipient, fixture, detail, person.credentials);
  // Agent sharing grants native access independently of version read.
  await recipient.getByText("Chat access", { exact: true }).waitFor();
  await recipient.getByRole("tab", { name: "Workspace files", selected: true }).waitFor();
  assert.equal(await recipient.getByRole("tab", { name: "Configuration", exact: true }).count(), 0);
  // The policy reads are denied, so the sharing card is hidden instead of showing an error.
  await recipient.locator(".agent-access").waitFor({ state: "hidden" });
  assert.equal(
    await recipient
      .getByText("Sharing policy requires Installation administration.", { exact: false })
      .count(),
    0,
  );
  await recipient.getByRole("link", { name: "Open chat" }).waitFor();
  // A non-administrator never reads sharing policy: each denial would be audited.
  assert.equal(
    await recipient.getByRole("region", { name: "Share Agent", exact: true }).count(),
    0,
  );
  assert.equal(await recipient.getByRole("tab", { name: "Access" }).count(), 0);
  assert.deepEqual(
    recipientRequests.filter((request) => request.path.includes("/iam/")),
    [],
  );
  await recipient.screenshot({
    path: join(artifacts, "agent-sharing-recipient.png"),
    fullPage: true,
  });
  // Stop has its own permission. Grant it separately through the real policy API.
  assert.equal(
    (
      await fixture.request("POST", `/namespaces/${namespace.id}/agents/${agent.id}/stop`, {
        session,
      })
    ).status,
    403,
  );
  const operateRole = await fixture.request("POST", `${policyPath}/roles`, {
    body: { permissions: [{ action: "operate", resourceKind: "agent" }] },
  });
  const operateRoleData = fixtureResponse(
    operateRole,
    201,
    IAMRoleResponse,
    "Create Agent operate Role",
  ).data;
  const operateBinding = await fixture.request("POST", `${policyPath}/access-bindings`, {
    body: {
      subjectKind: "identity",
      subjectId: person.principal.id,
      roleId: operateRoleData.id,
      resourceKind: "agent",
      resourceId: agent.id,
    },
  });
  const operateBindingData = fixtureResponse(
    operateBinding,
    201,
    IAMAccessBindingResponse,
    "Grant Agent operate permission",
  ).data;
  // Stop was granted independently; reloading obtains the new advice without granting version read.
  const refreshedAdvice = recipient.waitForResponse((response) =>
    response.url().endsWith(`/namespaces/${namespace.id}/agents/${agent.id}/permissions`),
  );
  await recipient.reload();
  const advice = await refreshedAdvice;
  assert.equal(advice.status(), 200);
  const adviceBody: unknown = await advice.json();
  assert.ok(
    Check(AgentCallerPermissionsResponse, adviceBody),
    "Refreshed Agent permissions must match the Controller contract",
  );
  assert.equal(adviceBody.data.operate, true);
  assert.equal(adviceBody.data.interact, true);
  assert.equal(adviceBody.data.administer, false);
  await recipient.getByRole("tab", { name: "Workspace files", selected: true }).waitFor();
  assert.equal(await recipient.getByRole("tab", { name: "Configuration", exact: true }).count(), 0);
  await recipient.getByRole("button", { name: "Stop Agent", exact: true }).click();
  await recipient
    .getByRole("dialog")
    .getByRole("button", { name: "Stop Agent", exact: true })
    .click();
  await recipient.getByText(STOP_REQUESTED, { exact: true }).waitFor();

  // The stale administrator list holds the specific sharing binding, not the new operate grant.
  await panel
    .getByRole("list", { name: "Principal grants" })
    .locator(":scope > li > details > summary")
    .click();
  await panel.getByRole("button", { name: /^Actions for / }).click();
  await panel.getByRole("button", { name: "Remove binding", exact: true }).click();
  await panel
    .getByRole("dialog", { name: "Remove binding?" })
    .getByRole("button", { name: "Remove binding", exact: true })
    .click();
  await panel.getByText("Binding removed.", { exact: false }).waitFor();
  await panel.screenshot({ path: join(artifacts, "agent-sharing-removed.png") });
  const after: unknown = await fixture.addedAccessBindings(namespace.id);
  assert.ok(
    Check(IAMAccessBindingListResponse.properties.data, after),
    "Remaining access bindings must match the Controller contract",
  );
  const namespaceBinding = bindings.find(
    (binding) => "resourceKind" in binding && binding.resourceKind === "namespace",
  );
  assert.ok(namespaceBinding, "Sharing must retain the Namespace discovery binding");
  assert.deepEqual(
    after.map((binding) => binding.id).sort(),
    [namespaceBinding.id, operateBindingData.id].sort(),
  );
  assert.deepEqual(
    fixtureResponse(
      await fixture.request("GET", "/namespaces", { session }),
      200,
      NamespaceListResponse,
      "List Namespaces visible to the recipient",
    ).data.map((item) => item.id),
    [namespace.id],
  );
  assert.deepEqual(
    (await fixture.request("GET", `/namespaces/${namespace.id}/agents`, { session })).data,
    [],
  );
  // The independent operate grant cannot expose browser status after chat removal.
  const deniedChat = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/agents/${agent.id}/native-admin`,
    { session },
  );
  assert.equal(deniedChat.status, 403);

  // A Controller refusal still takes focus and blocks further sharing until policy is refreshed.
  await principal.fill("prn_00000000-0000-4000-8000-000000000000");
  const [rejected] = await Promise.all([nextBindingResponse(), submitShare()]);
  assert.equal(rejected.status(), 400);
  const refusal = panel.getByRole("alert").filter({
    hasText: "No existing person with that Principal ID can be granted access here",
  });
  await refusal.waitFor();
  assert.equal(await hasFocus(refusal), true, "The sharing refusal takes focus");
  assert.equal(await share.isDisabled(), true);
  assert.deepEqual(await fixture.addedAccessBindings(namespace.id), after);
});

registerSharingCredentialsAndChannelsCases(detailApp);

test("Deployment activity keeps keyboard focus when refresh discovers a newer version", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const fixture = await detailApp(t);
  const namespace = await fixture.createNamespace("Deployment refresh focus", { ready: true });
  const agent = await fixture.createAgent(
    namespace.id,
    "Deployment refresh Agent",
    nativeValues("v1"),
  );
  const first = await fixture.deployAgent(namespace.id, agent.id);
  const firstUrl = deploymentRecordUrl(fixture, namespace.id, agent.id, first.id);
  const { page } = await newPage(t, fixture, {
    context: { viewport: { width: 1440, height: 1000 } },
  });
  // This fixture admits revisions without recording deployment operations. Supply
  // the queued record only for v1; later record reads and overview calls use the real API.
  const queued = deploymentStatusResponse(first, { status: "queued" });
  await page.route(firstUrl, (route) => route.fulfill(queued));
  await page.clock.install();
  const initial = page.waitForResponse((response) => response.url() === firstUrl);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, first.id, "deployment"));
  const initialResponse = await initial;
  assert.equal(initialResponse.status(), 200);
  assert.deepEqual(await initialResponse.json(), queued.json);
  const activity = await expectDeploymentOutcome(page, "Queued");
  await activity.getByText("Most recent visible deployment · v1", { exact: true }).waitFor();
  // A quiet update should leave a reader's folded evidence and control in place.
  if ((await activity.locator("details[open]").count()) !== 0) {
    await activity.getByText("Deployment details", { exact: true }).click();
  }
  const refresh = activity.getByRole("button", { name: "Refresh deployment", exact: true });
  await refresh.focus();
  const original = await refresh.elementHandle();
  assert.ok(original);
  const geometry = await refresh.boundingBox();
  assert.ok(geometry);
  const retainsOriginalFocus = () =>
    refresh.evaluate(
      (node, previous) => node === previous && node === document.activeElement,
      original,
    );
  const hasRefreshFocus = () => refresh.evaluate((node) => node === document.activeElement);
  const poll = await holdRequests(t, page, firstUrl, {
    once: true,
    method: "GET",
    fulfill: queued,
  });
  await page.clock.runFor(DEPLOYMENT_POLL_MS);
  await poll.requested;
  assert.equal(await refresh.isEnabled(), true);
  assert.equal(await retainsOriginalFocus(), true);
  assert.deepEqual(await refresh.boundingBox(), geometry);
  await page.keyboard.press("Enter");
  assert.equal(await refresh.getAttribute("aria-disabled"), "true");
  assert.equal(await retainsOriginalFocus(), true);
  assert.deepEqual(await refresh.boundingBox(), geometry);

  // Admit a later revision while the original poll is held. The queued manual refresh
  // rereads the real version list after the poll settles, then reads that exact new record.
  await fixture.updateConfiguration(namespace.id, agent.configurationId, nativeValues("v2"));
  const second = await fixture.deployAgent(namespace.id, agent.id);
  const secondUrl = deploymentRecordUrl(fixture, namespace.id, agent.id, second.id);
  const next = await holdRequests(t, page, secondUrl, {
    once: true,
    method: "GET",
    afterServer: true,
  });
  const pollResponse = page.waitForResponse((response) => response.url() === firstUrl);
  poll.release();
  const completedPoll = await pollResponse;
  assert.equal(completedPoll.status(), 200);
  assert.deepEqual(await completedPoll.json(), queued.json);
  const nextResponse = await next.requested;
  assert.ok(nextResponse);
  assert.equal(nextResponse.status(), 503);
  const failure: unknown = await nextResponse.json();
  assertRecord(failure, "the controller's deployment read response");
  assertRecord(failure.error, "the controller's deployment read error");
  assert.equal(failure.error.code, "DEPENDENCY_UNAVAILABLE");
  await refresh.waitFor({ state: "visible" });
  assert.equal(await refresh.getAttribute("aria-disabled"), "true");
  const focusDuringReplacement = await hasRefreshFocus();
  assert.deepEqual(await refresh.boundingBox(), geometry);
  next.release();
  await activity
    .getByText("Most recent visible deployment · v2", { exact: true })
    .waitFor({ state: "attached" });
  await activity
    .getByRole("alert")
    .getByText("Service unavailable. The read could not be completed. Try again.", { exact: true })
    .waitFor();
  await waitForEnabled(refresh);
  await refresh.click({ trial: true });
  assert.deepEqual(await refresh.boundingBox(), geometry);
  const focusAfterReplacement = await hasRefreshFocus();
  assert.equal(
    focusDuringReplacement,
    true,
    "the focused Refresh deployment control survives panel replacement",
  );
  assert.equal(
    focusAfterReplacement,
    true,
    "Refresh deployment keeps focus after the newer record appears",
  );

  // A keyboard reader can move to the disclosure while a refresh is in flight.
  const summary = activity.locator(":scope > details > summary");
  const summaryHasFocus = () => summary.evaluate((node) => node === document.activeElement);
  await fixture.updateConfiguration(namespace.id, agent.configurationId, nativeValues("v3"));
  const third = await fixture.deployAgent(namespace.id, agent.id);
  const thirdUrl = deploymentRecordUrl(fixture, namespace.id, agent.id, third.id);
  const heldRefresh = await holdRequests(t, page, secondUrl, {
    once: true,
    method: "GET",
    afterServer: true,
  });
  await page.keyboard.press("Enter");
  const heldRefreshResponse = await heldRefresh.requested;
  assert.ok(heldRefreshResponse);
  assert.equal(heldRefreshResponse.status(), 503);
  await page.keyboard.press("Shift+Tab");
  assert.equal(await summaryHasFocus(), true);
  if (await deploymentDetailsOpen(page)) {
    await page.keyboard.press("Enter");
  }
  assert.equal(await deploymentDetailsOpen(page), false);
  const oldSummary = await summary.elementHandle();
  assert.ok(oldSummary);

  const thirdRecord = page.waitForResponse(
    (response) => response.url() === thirdUrl && response.request().method() === "GET",
  );
  heldRefresh.release();
  assert.equal((await thirdRecord).status(), 503);
  await activity
    .getByText("Most recent visible deployment · v3", { exact: true })
    .waitFor({ state: "attached" });
  assert.equal(await oldSummary.evaluate((node) => node.isConnected), false);
  assert.equal(await summaryHasFocus(), true, "the newer disclosure keeps keyboard focus");
  assert.equal(await deploymentDetailsOpen(page), true);
  await page.keyboard.press("Enter");
  assert.equal(await deploymentDetailsOpen(page), false);
  await page.keyboard.press("Space");
  assert.equal(await deploymentDetailsOpen(page), true);
});
