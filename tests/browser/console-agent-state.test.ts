import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import test, { type TestContext } from "node:test";
import type { Page, Locator, Route } from "playwright";
import {
  serializeStartupConfiguration,
  type AuditEvent,
  type Permission,
  type ResourceKind,
} from "../../packages/contracts/src/index.ts";

import type { createFastifyApp } from "../../apps/controller/src/index.ts";
import { NativeIAMDriver } from "../../packages/iam/src/index.ts";
import { installationDriverConfigurations } from "../../apps/controller/src/composition/installation-config.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import { KubernetesConfigurationDriver } from "../../apps/controller/src/drivers/configuration/kubernetes/index.ts";
import { KubernetesSecretDriver } from "../../apps/controller/src/drivers/secret/kubernetes/index.ts";
import { apiErrorResponse } from "../helpers/api-error-response.ts";
import { createConsoleAppFixture, memberRole } from "../helpers/console-app.mjs";
import {
  createCredentialProxyInstallationConfiguration,
  createStrandsCredentialProxyInstallationConfiguration,
} from "../helpers/installation-driver-configuration.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import {
  persistedDeploymentError,
  AGENT_READ,
  accessibleDescription,
  apiRequests,
  asksBeforeUnload,
  authorizationDenials,
  denyRevisionRead,
  detailUrl,
  expectReachableReason,
  expireSessions,
  grantInstallationAdministration,
  hasFocus,
  holdRequests,
  inViewport,
  login,
  nativeValues,
  newPage,
  nonAuthWriteRequests,
  recordLayoutShifts,
  revokeMemberGrant,
  shortId,
  stopAgentButton,
  takeLayoutShifts,
  waitForChosenVersion,
  waitForEnabled,
} from "./console-agents-browser-helpers.ts";

import {
  settledFetches,
  trackSettledFetches,
  waitForIdleFetches,
  waitForSettledFetches,
} from "./console-fetch-accounting.ts";
import {
  deploymentRecordUrl,
  expectDeploymentOutcome,
  expectVersionRecord,
  openFailureDetails,
  showDeploymentTab,
} from "./console-deployment-activity-helpers.ts";
import { agentDeleteRequests, agentStopRequests } from "./console-agents-test-support.ts";
import { createReadyConsoleNamespace } from "../helpers/console-ready-namespace.ts";
import {
  AGENT_CREATE_ACCESS_CHECK,
  ACCESS_TAB_UNAVAILABLE,
  AGENT_DELETE_DENIED,
  AGENT_STOP_AND_DELETE_DENIED,
  AGENT_STOP_DENIED,
  askForGrant,
  GENERIC_DENIAL,
  MALFORMED_REQUEST,
  RESOURCE_CONFLICT,
  requestedVersionUnavailable,
  stopRefused,
  STOP_UNKNOWN_DEPLOYMENT_CONFIRMATION,
  VERSION_UNAVAILABLE,
  VERSION_READ_DENIED_HEADING,
} from "../helpers/refusal-text.mjs";
import {
  DIAGNOSTICS_RUNTIME_UNAVAILABLE,
  diagnosticsRecordedFailure,
  NO_PERSISTED_STARTUP_FAILURE,
} from "../helpers/refusal-configuration-runtime.ts";
import {
  BACKENDS_DENIED,
  NAMESPACE_UNAVAILABLE,
  NEW_VERSIONS_READ,
  PLUGINS_READ_ONLY,
} from "../helpers/refusal-access.ts";
import { liftRestriction, restrict } from "../helpers/iam-grants.ts";
import { responseTo } from "./console-action-helpers.ts";
import { createProxyModelFixture } from "./console-proxy-model-fixture.ts";
import { importConsoleModule } from "../helpers/console-browser-module.ts";

type ConsoleFixture = Awaited<ReturnType<typeof createConsoleAppFixture>>;
type NamespaceFixture = Awaited<ReturnType<ConsoleFixture["createNamespace"]>>;
type AgentFixture = Awaited<ReturnType<ConsoleFixture["createAgent"]>>;
type RevisionFixture = Awaited<ReturnType<ConsoleFixture["deployAgent"]>>;
type Requests = ReturnType<typeof apiRequests>;
type DeploymentError = NonNullable<ReturnType<typeof persistedDeploymentError>>;

declare global {
  var summaryRewrites: string[];
  var diagnosticsSeen: string[];
}

async function createModelSourceAgent(
  fixture: ConsoleFixture,
  namespaceId: string,
  name: string,
  sourceName: string,
  modelPreset?: "openai" | "codex-pat",
) {
  const source = await fixture.createStaticSource(
    namespaceId,
    sourceName,
    "synthetic-model-key",
    modelPreset,
  );
  const agent = await fixture.createAgent(
    namespaceId,
    name,
    nativeValues(name, { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: source.id },
      credentialSources: [{ sourceId: source.id }],
    },
  );
  return { source, agent };
}

function deniedActionsSince(fixture: ConsoleFixture, audited: number): AuditEvent["action"][] {
  return authorizationDenials(fixture.auditSink)
    .slice(audited)
    .map(({ action }: AuditEvent) => action);
}

function requiredText(value: string | null): string {
  assert.ok(typeof value === "string");
  return value;
}

async function expectConfirmationAgentId(dialog: Locator, agentId: string) {
  const label = `Agent ID: ${agentId}`;
  await dialog.getByText(label, { exact: true }).waitFor();
  assert.equal(
    (await accessibleDescription(dialog)).split(label).length - 1,
    1,
    `expected one "${label}" in the dialog description`,
  );
}

function identifiedResource(value: unknown) {
  const hasId = (resource: unknown): resource is { readonly id: string } =>
    typeof resource === "object" &&
    resource !== null &&
    "id" in resource &&
    typeof resource.id === "string";
  assert.ok(hasId(value));
  return value;
}

function agentState(value: unknown) {
  const isAgentState = (
    candidate: unknown,
  ): candidate is Readonly<
    Pick<AgentFixture, "status" | "desiredRuntimeState" | "activeRevisionId">
  > =>
    typeof candidate === "object" &&
    candidate !== null &&
    "status" in candidate &&
    (candidate.status === "active" || candidate.status === "deleting") &&
    "desiredRuntimeState" in candidate &&
    (candidate.desiredRuntimeState === "running" || candidate.desiredRuntimeState === "stopped") &&
    (!("activeRevisionId" in candidate) || typeof candidate.activeRevisionId === "string");
  assert.ok(isAgentState(value));
  return value;
}

function deploymentBody(
  namespaceId: string,
  agentId: string,
  deploymentId: string,
  status: string,
  error: DeploymentError | null = null,
  cleanup: { status: string; nextAttemptAt: string | null } | undefined = undefined,
) {
  return JSON.stringify({
    data: {
      deploymentId,
      namespaceId,
      agentId,
      status,
      error,
      warnings: [],
      progress: null,
      ...(cleanup === undefined ? {} : { cleanup }),
    },
    meta: { requestId: "req_test_agent_state" },
  });
}

const authenticationFailure = persistedDeploymentError("RUNTIME_AUTHENTICATION_FAILED");
assert.ok(authenticationFailure);

test("Refresh deployment also refreshes the viewed version's deployment record", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Record refresh");
  const agent = await fixture.createAgent(namespace.id, "Record Agent", nativeValues("v1"));
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  let status = "running";
  await page.route(deploymentRecordUrl(fixture, namespace.id, agent.id, revision.id), (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: deploymentBody(
        namespace.id,
        agent.id,
        revision.id,
        status,
        status === "failed" ? authenticationFailure : null,
      ),
    }),
  );
  const url = detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration");
  await login(page, fixture, url);
  await waitForChosenVersion(page, 1);
  const activity = await expectDeploymentOutcome(page, "In progress");
  const record = await expectVersionRecord(page, "In progress");
  await record.getByText(NO_PERSISTED_STARTUP_FAILURE, { exact: true }).waitFor();
  // A new failure must become visible even if the reader folded the pending progress: its card
  // leads the page, and the details stay folded under it.
  await activity.getByText("Deployment details", { exact: true }).press("Enter");
  await activity.getByText("Recorded status: In progress").waitFor({ state: "hidden" });

  status = "failed";
  await activity.getByRole("button", { name: "Refresh deployment" }).click();
  await page
    .getByRole("region", { name: "Deployment needs attention" })
    .getByText("v1 did not deploy successfully (RUNTIME_AUTHENTICATION_FAILED).", { exact: false })
    .waitFor();
  await openFailureDetails(page);
  await expectDeploymentOutcome(page, "Failed", { folded: false });
  await expectVersionRecord(page, "Failed");
  // The card above leads with this version's error, so the record points at it rather than
  // repeating it (finding 2368).
  await record
    .getByText("The error and its next step are at the top of this page.", { exact: true })
    .waitFor();
  assert.equal(await record.getByText(authenticationFailure.message, { exact: false }).count(), 0);
  assert.equal(await record.getByText(NO_PERSISTED_STARTUP_FAILURE, { exact: true }).count(), 0);
});

test("Deployment activity follows pending work until it records a result", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Activity follow");
  const agent = await fixture.createAgent(namespace.id, "Follow Agent", nativeValues("v1"));
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  let status = "running";
  let statusReads = 0;
  await page.route(deploymentRecordUrl(fixture, namespace.id, agent.id, revision.id), (route) => {
    statusReads += 1;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: deploymentBody(
        namespace.id,
        agent.id,
        revision.id,
        status,
        status === "failed" ? authenticationFailure : null,
      ),
    });
  });
  await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  const url = detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration");
  await login(page, fixture, url);
  await waitForChosenVersion(page, 1);
  await expectDeploymentOutcome(page, "In progress");
  await expectVersionRecord(page, "In progress");

  // Pending work is reread on its own; the reader does not have to press Refresh deployment.
  status = "failed";
  await page.clock.runFor(DEPLOYMENT_POLL_MS);
  await openFailureDetails(page);
  await expectDeploymentOutcome(page, "Failed", { folded: false });
  await expectVersionRecord(page, "Failed");
  await page
    .getByRole("region", { name: "Agent state at a glance" })
    .getByText("v1 · Failed", { exact: true })
    .waitFor();

  // A recorded result ends the follow-up reads.
  const readsAtResult = statusReads;
  await page.clock.runFor(DEPLOYMENT_POLL_MS * 3);
  assert.equal(statusReads, readsAtResult);
});

test("Deployment activity names retire cleanup as revision cleanup and follows it", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Cleanup follow");
  const agent = await fixture.createAgent(namespace.id, "Cleanup Agent", nativeValues("v1"));
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  await page.setViewportSize({ width: 1440, height: 900 });
  let cleanup: { status: string; nextAttemptAt: string | null } = {
    status: "queued",
    nextAttemptAt: "2026-09-30T12:00:00.000Z",
  };
  await page.route(deploymentRecordUrl(fixture, namespace.id, agent.id, revision.id), (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: deploymentBody(
        namespace.id,
        agent.id,
        revision.id,
        "failed",
        authenticationFailure,
        cleanup,
      ),
    }),
  );
  await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  const url = detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration");
  await login(page, fixture, url);
  await waitForChosenVersion(page, 1);
  // The failure's card says nothing of the cleanup, so the details it would fold stay open and
  // show it without the reader opening them, even when the record lands after the page showed.
  await page.getByRole("region", { name: "Deployment needs attention" }).waitFor();
  const notice = page.getByText("Deployment resource cleanup needs attention.", { exact: true });
  await notice.waitFor();

  // Opening Deployment hides the cleanup notice above the tabs.
  const tab = page.getByRole("tab", { name: "Deployment", exact: true });
  await tab.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
  assert.ok(await page.evaluate(() => globalThis.window.scrollY > 0));
  const tabTop = () => tab.evaluate((node) => node.getBoundingClientRect().top);
  const before = await tabTop();
  const activity = await expectDeploymentOutcome(page, "Failed", { folded: false });
  await notice.waitFor({ state: "hidden" });
  assert.equal(await tab.getAttribute("aria-selected"), "true");
  assert.equal(await hasFocus(tab), true);
  assert.ok(
    Math.abs((await tabTop()) - before) <= 1,
    "Deployment tab stays in place when the cleanup shortcut is hidden",
  );

  // The same retire cleanup also covers repository credential resources, so the
  // status names the version's cleanup rather than bootstrap resources.
  const status = activity.locator(".deployment-cleanup");
  assert.equal(await status.isVisible(), true);
  assert.equal(await status.getAttribute("role"), "status");
  assert.equal(
    await status.innerText(),
    "Revision cleanup pending. This version's resources have not been confirmed removed.",
  );
  // A failed attempt queues the cleanup for a retry; the API keeps reporting it running, with
  // the time of the next attempt, so the status line says it started (finding 2466).
  cleanup = { status: "running", nextAttemptAt: "2026-09-30T12:01:00.000Z" };
  await page.clock.runFor(DEPLOYMENT_POLL_MS);
  await status
    .getByText(
      "Revision cleanup started. This version's resources have not been confirmed removed; the controller will retry.",
    )
    .waitFor();
  // A reader focused on the warning can still open that deployment after cleanup completes.
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await notice.waitFor();
  const shortcut = page
    .locator(".agent-deployment-attention")
    .getByRole("link", { name: "View deployment", exact: true });
  const summaryLink = page
    .getByRole("region", { name: "Agent state at a glance" })
    .getByRole("link", { name: "v1", exact: true });
  await shortcut.focus();
  assert.equal(await hasFocus(shortcut), true);
  const destination = await shortcut.getAttribute("href");
  assert.ok(destination);
  assert.equal(await summaryLink.getAttribute("href"), destination);

  cleanup = { status: "succeeded", nextAttemptAt: null };
  await page.clock.runFor(DEPLOYMENT_POLL_MS);
  await shortcut.waitFor({ state: "hidden" });
  assert.equal(
    await hasFocus(summaryLink),
    true,
    "Focus follows the same deployment when the cleanup shortcut disappears",
  );

  await page.keyboard.press("Enter");
  await page.getByRole("tabpanel", { name: "Deployment", exact: true }).waitFor();
  await page.waitForURL(new URL(destination, page.url()).href);
  assert.equal(new URL(page.url()).searchParams.get("revision"), revision.id);
  await status.getByText("Revision cleanup completed for this version.").waitFor();
  await expectDeploymentOutcome(page, "Failed", { folded: false, reveal: false });
});

// A pending deployment is reread every few seconds and its summary usually stays the same.
// Rewriting the summary cards and status line with the same text repainted them on every
// poll (finding 1424). Attempt timing belongs in Deployment activity; only a changed
// wait message updates the deployment summary.
test("Deployment polls leave an unchanged summary and status line untouched", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Quiet polls");
  const agent = await fixture.createAgent(namespace.id, "Quiet Agent", nativeValues("v1"));
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  let attemptAt = "2026-09-30T12:00:01.000Z";
  let wait = "Waiting for the runtime to become ready.";
  await page.route(deploymentRecordUrl(fixture, namespace.id, agent.id, revision.id), (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          deploymentId: revision.id,
          namespaceId: namespace.id,
          agentId: agent.id,
          status: "running",
          error: null,
          warnings: [],
          progress: {
            lastAttempt: {
              at: attemptAt,
              code: "REVISION_INCOMPLETE",
              message: wait,
            },
            nextAttemptAt: null,
          },
        },
        meta: { requestId: "req_test_quiet_polls" },
      }),
    }),
  );
  await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration"),
  );
  await waitForChosenVersion(page, 1);
  const activity = await expectDeploymentOutcome(page, "In progress");
  await activity.getByText(wait, { exact: true }).waitFor();
  const summary = page.getByRole("region", { name: "Agent state at a glance" });
  await summary.getByText("v1 · In progress", { exact: true }).waitFor();
  const summaryNote = summary
    .getByText("Latest visible deployment", { exact: true })
    .locator("..")
    .locator("p");
  assert.equal(await summaryNote.textContent(), wait);
  await summaryNote.evaluate((note) => {
    globalThis.summaryRewrites = [];
    const observer = new globalThis.MutationObserver((records) => {
      for (const record of records) {
        globalThis.summaryRewrites.push(
          record.target === note && record.type === "childList"
            ? "deployment summary note"
            : `unexpected ${record.type} mutation: ${record.target.textContent}`,
        );
      }
    });
    for (const selector of [".agent-current-summary", ".agent-status-line"]) {
      const target = globalThis.document.querySelector(selector);
      if (!target) {
        throw new Error(`Missing observed element: ${selector}`);
      }
      observer.observe(target, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }
  });

  // A newer attempt with the same wording changes the recorded time without rewriting the summary.
  attemptAt = "2026-09-30T12:00:02.000Z";
  const recordedAt = await page.evaluate((time) => new Date(time).toLocaleString(), attemptAt);
  await page.clock.runFor(DEPLOYMENT_POLL_MS);
  await activity.getByText(recordedAt, { exact: true }).waitFor();
  assert.equal(await summaryNote.textContent(), wait);
  assert.deepEqual(await page.evaluate(() => globalThis.summaryRewrites), []);

  // A changed wait updates the summary note once and leaves the rest of the summary alone.
  wait = "Waiting for the runtime to become ready after a retry.";
  await page.clock.runFor(DEPLOYMENT_POLL_MS);
  await activity.getByText(wait, { exact: true }).waitFor();
  await summary.getByText(wait, { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => globalThis.summaryRewrites), [
    "deployment summary note",
  ]);
});

test("Deployment activity keeps following after Back restores the cached Agent view", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Activity restore");
  const agent = await fixture.createAgent(namespace.id, "Restore Agent", nativeValues("v1"));
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  let status = "running";
  let statusReads = 0;
  await page.route(deploymentRecordUrl(fixture, namespace.id, agent.id, revision.id), (route) => {
    statusReads += 1;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: deploymentBody(namespace.id, agent.id, revision.id, status),
    });
  });
  await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  await trackSettledFetches(page);
  const url = detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration");
  await login(page, fixture, url.pathname + url.search);
  await waitForChosenVersion(page, 1);
  const activity: Locator = await expectDeploymentOutcome(page, "In progress");
  const panel = await activity.elementHandle();
  assert.ok(panel);
  // The Console caches the Agent view for Back only if its reads finished before it was left.
  await waitForIdleFetches(page);

  // While the Agent view is cached, its poll timer fires without a current view.
  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByRole("heading", { name: "Namespaces" }).waitFor();
  await page.clock.runFor(DEPLOYMENT_POLL_MS * 2);
  await page.goBack();
  await page.locator('.content [aria-live="polite"]:not([inert])').waitFor();
  assert.equal(
    await panel.evaluate((node) => node.isConnected),
    true,
    "Back reuses the cached Agent view",
  );
  await expectDeploymentOutcome(page, "In progress", { folded: false });

  // The restored view resumes following without a manual Refresh deployment.
  status = "succeeded";
  const readsBeforeResult = statusReads;
  await page.clock.runFor(DEPLOYMENT_POLL_MS);
  await expectDeploymentOutcome(page, "Completed", { folded: false });
  assert.ok(statusReads > readsBeforeResult);
});

test("Diagnostics explain UNAVAILABLE checks and point at the recorded failure", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Diagnostics explain");
  const agent = await fixture.createAgent(namespace.id, "Diagnostics Agent", nativeValues("v1"));
  // Diagnostics are offered for the current version: an Embedded version is selected before its
  // gateway is ready, so a failed record can belong to it (finding 2403).
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const deploymentPath = `/namespaces/${namespace.id}/agents/${agent.id}/deployments/${revision.id}`;
  const { page } = await newPage(t, fixture);
  await page.route(`${fixture.origin}${deploymentPath}`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: deploymentBody(namespace.id, agent.id, revision.id, "failed", authenticationFailure),
    }),
  );
  await page.route(`${fixture.origin}${deploymentPath}/diagnostics`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          revisionId: revision.id,
          observedAt: "2026-09-30T09:06:47.000Z",
          checks: ["configuration", "authentication", "connectivity"].map((check) => ({
            component: "gateway",
            check,
            state: "unknown",
            checkedAt: "2026-09-30T09:06:46.000Z",
            code: "UNAVAILABLE",
          })),
        },
        meta: { requestId: "req_test_diagnostics_unavailable" },
      }),
    }),
  );
  const url = detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration");
  await login(page, fixture, url);
  await waitForChosenVersion(page, 1);
  await showDeploymentTab(page);
  const observations = page.locator(".version-diagnostics");
  await observations.getByRole("button", { name: "Run diagnostics for this version" }).click();
  await observations.getByText("gateway / authentication").waitFor();
  await observations.getByText(DIAGNOSTICS_RUNTIME_UNAVAILABLE).waitFor();
  await observations
    .getByText(diagnosticsRecordedFailure("RUNTIME_AUTHENTICATION_FAILED"))
    .waitFor();
  // The failed record does not make the selected version a "Failed version": it is current.
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  assert.equal(
    await page.locator(".version-selection-notice").textContent(),
    "Current version · read-only admitted snapshot.",
  );
});

// A fast answer painted "Waiting for diagnostic results…" for a frame and moved focus to it and
// back (finding 1714). The waiting line, the disabled button and the focus move now wait 250 ms.
test("A fast diagnostics answer neither shows the waiting line nor moves focus", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Diagnostics fast");
  const agent = await fixture.createAgent(namespace.id, "Fast Agent", nativeValues("v1"));
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  const deploymentPath = `/namespaces/${namespace.id}/agents/${agent.id}/deployments/${revision.id}`;
  const { page } = await newPage(t, fixture);
  await page.route(`${fixture.origin}${deploymentPath}`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: deploymentBody(namespace.id, agent.id, revision.id, "succeeded"),
    }),
  );
  const answer = (observedAt: string) => ({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      data: {
        revisionId: revision.id,
        observedAt,
        checks: [
          {
            component: "slack",
            check: "authentication",
            state: "succeeded",
            checkedAt: observedAt,
          },
        ],
      },
      meta: { requestId: "req_test_diagnostics_fast" },
    }),
  });
  const holdRun = (observedAt: string) =>
    holdRequests(t, page, `${fixture.origin}${deploymentPath}/diagnostics`, {
      method: "POST",
      once: true,
      fulfill: answer(observedAt),
    });
  await page.clock.install({ time: new Date("2026-09-30T12:00:00Z") });
  await page.clock.pauseAt(new Date("2026-09-30T12:00:01Z"));
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration"),
  );
  await showDeploymentTab(page);
  const observations = page.locator(".version-diagnostics");
  const run = observations.getByRole("button", { name: "Run diagnostics for this version" });
  const waiting = observations.getByText("Waiting for diagnostic results…");
  await run.waitFor();
  // Every waiting line added and every element focused inside the panel, painted or not.
  await page.evaluate(() => {
    const panel = globalThis.document.querySelector(".version-diagnostics");
    if (!panel) {
      throw new Error("Missing diagnostics panel");
    }
    globalThis.diagnosticsSeen = [];
    new globalThis.MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node.textContent === null) {
            throw new Error("Missing observed text");
          }
          if (node.textContent.includes("Waiting for diagnostic results")) {
            globalThis.diagnosticsSeen.push("waiting line");
          } else if (node.textContent.startsWith("Observed ")) {
            globalThis.diagnosticsSeen.push("result");
          }
        }
      }
    }).observe(panel, { childList: true, subtree: true });
    panel.addEventListener("focusin", (event) => {
      if (!(event.target instanceof Element)) {
        throw new Error("Missing focused element");
      }
      globalThis.diagnosticsSeen.push(`focus ${event.target.localName}`);
    });
  });
  const seen = () => page.evaluate(() => globalThis.diagnosticsSeen.splice(0));
  const description = () =>
    run.evaluate((node) => {
      const id = node.getAttribute("aria-describedby");
      if (id === null) {
        throw new Error("Missing description ID");
      }
      return globalThis.document.getElementById(id)?.textContent;
    });

  await run.focus();
  assert.deepEqual(await seen(), ["focus button"]);
  // The last run repeats the result shown: it is added anew, so it is announced again.
  for (const [observedAt, slow] of [
    ["2026-09-30T12:00:02.000Z", false],
    ["2026-09-30T12:00:04.000Z", false],
    ["2026-09-30T12:00:06.000Z", true],
    ["2026-09-30T12:00:06.000Z", false],
  ] as const) {
    const held = await holdRun(observedAt);
    await page.keyboard.press("Enter");
    try {
      await held.requested;
      await page.clock.runFor(249);
      assert.equal(await waiting.count(), 0);
      assert.equal(await run.isEnabled(), true);
      assert.equal(await hasFocus(run), true);
      if (slow) {
        // Past the delay the run behaves as before: the line shows and takes focus from the
        // disabled button.
        await page.clock.runFor(1);
        await waiting.waitFor();
        assert.equal(await hasFocus(waiting), true);
        assert.equal(await run.isDisabled(), true);
        // Focus events land at once, mutation records a microtask later.
        assert.deepEqual((await seen()).sort(), ["focus p", "waiting line"]);
      }
    } finally {
      held.release();
    }
    const shown = await page.evaluate((value) => new Date(value).toLocaleString(), observedAt);
    const observed = observations.getByText(`Observed ${shown}`);
    await observed.waitFor();
    assert.equal(await hasFocus(run), true);
    assert.equal(await description(), await observed.textContent());
    assert.deepEqual((await seen()).sort(), slow ? ["focus button", "result"] : ["result"]);
  }

  // A reader who leaves the button before the line shows stays where they went, even on the page
  // itself after clicking text outside the panel (maintainer review).
  const onPage = () =>
    page.evaluate(() => globalThis.document.activeElement === globalThis.document.body);
  const held = await holdRun("2026-09-30T12:00:08.000Z");
  await run.focus();
  await page.keyboard.press("Enter");
  try {
    await held.requested;
    await page
      .getByRole("region", { name: "Agent state at a glance" })
      .getByText("Selected for service", { exact: true })
      .click();
    assert.equal(await onPage(), true);
    await page.clock.runFor(250);
    await waiting.waitFor();
    assert.equal(await onPage(), true);
  } finally {
    held.release();
  }
  const shown = await page.evaluate(
    (value) => new Date(value).toLocaleString(),
    "2026-09-30T12:00:08.000Z",
  );
  await observations.getByText(`Observed ${shown}`).waitFor();
  assert.equal(await onPage(), true);
});

test("Diagnostics explain a missing Slack channel and keep the recorded failure in view", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Diagnostics scope", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Embedded Agent", nativeValues("v1"));
  // Diagnostics are offered for the current version: an Embedded version is selected before its
  // gateway is ready, so a failed record can belong to it (finding 2403).
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const deploymentPath = `/namespaces/${namespace.id}/agents/${agent.id}/deployments/${revision.id}`;
  const { page } = await newPage(t, fixture);
  await page.route(`${fixture.origin}${deploymentPath}`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: deploymentBody(namespace.id, agent.id, revision.id, "failed", authenticationFailure),
    }),
  );
  // The shape the Kubernetes gateway returns when the version has no Slack channel.
  await page.route(`${fixture.origin}${deploymentPath}/diagnostics`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          revisionId: revision.id,
          observedAt: "2026-09-30T09:06:47.000Z",
          checks: [
            {
              component: "gateway",
              check: "configuration",
              state: "failed",
              checkedAt: "2026-09-30T09:06:46.000Z",
              code: "NOT_CONFIGURED",
            },
            {
              component: "gateway",
              check: "authentication",
              state: "unknown",
              checkedAt: "2026-09-30T09:06:46.000Z",
            },
            {
              component: "gateway",
              check: "connectivity",
              state: "unknown",
              checkedAt: "2026-09-30T09:06:46.000Z",
            },
          ],
        },
        meta: { requestId: "req_test_diagnostics_no_slack" },
      }),
    }),
  );
  const url = detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration");
  await login(page, fixture, url);
  await waitForChosenVersion(page, 1);
  await showDeploymentTab(page);
  const observations = page.locator(".version-diagnostics");
  await observations.getByText(/gateway checks cover only the Slack channel/).waitFor();
  await observations.getByRole("button", { name: "Run diagnostics for this version" }).click();
  await observations.getByText("gateway / authentication").waitFor();
  // A version without Slack has nothing to check: the rows say so in words, not as a failed code.
  await observations
    .getByText(/^Slack is not set up for this version, so there is nothing to check\./)
    .waitFor();
  const results = await observations.locator(".credential-status-list dd").allTextContents();
  assert.deepEqual(
    results.map((text) => text.split(" · ")[0]),
    ["not set up", "not checked", "not checked"],
  );
  assert.equal(await observations.getByText(/NOT_CONFIGURED/).count(), 0);
  await observations
    .getByText(diagnosticsRecordedFailure("RUNTIME_AUTHENTICATION_FAILED"))
    .waitFor();
  assert.equal(await observations.getByText(DIAGNOSTICS_RUNTIME_UNAVAILABLE).count(), 0);
});

test("A missing deletion status returns to the Agents list with a notice and drops a queued repeat", async (t) => {
  const { DELETION_POLL_MS } = await importConsoleModule("agents/deletion.mjs");
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Deletion status", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Retiring Agent", nativeValues("go"));
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const agentUrl = fixture.origin + agentPath;
  const { page } = await newPage(t, fixture);
  await page.clock.install();
  const requests = apiRequests(page, fixture.origin);
  const url = detailUrl(fixture, namespace.id, agent.id, "draft", "configuration");
  await login(page, fixture, url);
  await page.getByRole("heading", { name: "Retiring Agent" }).waitFor();

  await page.getByRole("button", { name: "Delete Agent" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete Retiring Agent?" });
  await expectConfirmationAgentId(dialog, agent.id);
  const accepted = responseTo(page, "DELETE", agentUrl);
  await dialog.getByRole("button", { name: "Permanently delete Agent" }).click();
  assert.equal((await accepted).status(), 202);
  await page.getByRole("status").getByText("Deletion was requested").waitFor();
  // A missing status response may arrive while a repeat waits for the quiet poll to finish.
  const missingStatus = await holdRequests(t, page, agentUrl, {
    method: "GET",
    once: true,
    fulfill: apiErrorResponse(404, "NOT_FOUND", "Agent not found."),
  });
  await Promise.all([missingStatus.requested, page.clock.runFor(DELETION_POLL_MS)]);
  await page.getByRole("button", { name: "Request deletion again", exact: true }).click();
  const repeat = page.getByRole("dialog", { name: "Request deletion again for Retiring Agent?" });
  await repeat.getByRole("button", { name: "Request deletion again", exact: true }).click();
  assert.equal(await repeat.getByRole("button", { name: "Deleting…" }).isDisabled(), true);
  const statusResponse = responseTo(page, "GET", agentUrl);
  missingStatus.release();
  assert.equal((await statusResponse).status(), 404);

  await page.waitForURL(
    (current) =>
      current.pathname === "/console/agents" &&
      current.searchParams.get("namespace") === namespace.id,
  );
  const text =
    "Deletion requested. The Agent’s status is no longer available, so cleanup is unconfirmed.";
  const notice = page.getByRole("status").and(page.getByText(text, { exact: true }));
  await notice.waitFor();
  assert.equal(await notice.getAttribute("data-tone"), "info");
  // The list still has the Agent because only the browser's status read reported it missing.
  const row = page.getByRole("row").filter({ hasText: "Retiring Agent" });
  await row.getByText("Deleting", { exact: true }).waitFor();
  assert.equal(await repeat.isVisible(), false);
  const statusReads = () =>
    requests.filter(({ method, path }) => method === "GET" && path === agentPath).length;
  const readsAtLanding = statusReads();
  await page.clock.runFor(DELETION_POLL_MS * 2);
  assert.equal(statusReads(), readsAtLanding, "the detail poll stopped");
  assert.equal(agentDeleteRequests(requests, namespace.id, agent.id).length, 1);

  await page.getByRole("link", { name: "Namespaces", exact: true }).click();
  await page.getByRole("heading", { name: "Namespaces", exact: true }).waitFor();
  assert.equal(await page.getByText(text, { exact: true }).count(), 0);
  await page.goBack();
  await row.getByText("Deleting", { exact: true }).waitFor();
  assert.equal(await page.getByText(text, { exact: true }).count(), 0);
});

test("A missing deletion status brings the notice into view on return to a scrolled phone list", async (t) => {
  const { DELETION_POLL_MS } = await importConsoleModule("agents/deletion.mjs");
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Deletion status", { ready: true });
  for (let number = 1; number <= 6; number++) {
    await fixture.createAgent(
      namespace.id,
      `Draft Agent ${number}`,
      nativeValues(`draft-${number}`),
    );
  }
  const agent = await fixture.createAgent(namespace.id, "Retiring Agent", nativeValues("retire"));
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const agentUrl = fixture.origin + agentPath;
  // A deletion accepted outside this browser leaves the previously opened list reusable.
  assert.equal((await fixture.request("DELETE", agentPath)).status, 202);
  const { page } = await newPage(t, fixture, {
    context: { viewport: { width: 390, height: 664 } },
  });
  await page.clock.install();
  const requests = apiRequests(page, fixture.origin);
  await login(page, fixture, listUrl(namespace.id));
  const listHeading = page.getByRole("heading", { name: "Agents", exact: true });
  const row = page.getByRole("row").filter({ hasText: agent.name });
  const link = row.getByRole("link", { name: agent.name, exact: true });
  await row.getByText("Deleting", { exact: true }).waitFor();
  assert.equal(await inViewport(link), false, "the Agent starts below the fold");
  await link.scrollIntoViewIfNeeded();
  assert.equal(await inViewport(listHeading), false, "the list is scrolled past its heading");
  await link.click();
  await page.getByRole("heading", { name: agent.name, exact: true }).waitFor();
  await page.getByRole("status").getByText("Deletion was requested").waitFor();

  // Only the detail poll misses. The revalidated list still includes the deleting Agent.
  const missingStatus = await holdRequests(t, page, agentUrl, {
    method: "GET",
    once: true,
    fulfill: apiErrorResponse(404, "NOT_FOUND", "Agent not found."),
  });
  await Promise.all([missingStatus.requested, page.clock.runFor(DELETION_POLL_MS)]);
  const statusResponse = responseTo(page, "GET", agentUrl);
  missingStatus.release();
  assert.equal((await statusResponse).status(), 404);
  await page.waitForURL(
    (current) =>
      current.pathname === "/console/agents" &&
      current.searchParams.get("namespace") === namespace.id,
  );
  const notice = page.getByRole("status").filter({ hasText: "cleanup is unconfirmed" });
  await notice.waitFor();
  await row.getByText("Deleting", { exact: true }).waitFor();
  assert.equal(
    await inViewport(notice),
    true,
    "the returned list shows the notice without scrolling",
  );
  assert.equal(await inViewport(listHeading), true);
  assert.equal(await hasFocus(listHeading), true);
  assert.equal(agentDeleteRequests(requests, namespace.id, agent.id).length, 0);
});

test("Agent detail hides sharing instead of showing an error to non-administrators", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Sharing denied", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Shared Agent", nativeValues("x"));
  const { page } = await newPage(t, fixture);
  await page.route(`${fixture.origin}/namespaces/${namespace.id}/iam/**`, (route) =>
    route.fulfill({
      status: 403,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "FORBIDDEN", message: "Access denied." },
        meta: { requestId: "req_00000000-0000-4000-8000-000000000403" },
      }),
    }),
  );
  // A link to the Access tab, where sharing is (UX spec 3.8).
  const url = detailUrl(fixture, namespace.id, agent.id, "draft", "access");
  await login(page, fixture, url);
  await page.getByRole("heading", { name: "Shared Agent" }).waitFor();
  const panel = page.locator(".agent-access");
  await panel.waitFor({ state: "hidden" });
  assert.equal(
    await page.getByText(/Sharing policy requires Installation administration/).count(),
    0,
  );
  // The refused read hides the tab too, and Configuration opens in its place.
  await page.waitForURL((current) => current.searchParams.get("tab") === "configuration");
  const configuration = page.getByRole("tab", { name: "Configuration", selected: true });
  await configuration.waitFor();
  assert.equal(await page.getByRole("tab", { name: "Access" }).count(), 0);
  // The arrow keys skip the hidden Access tab: End and wrapping stop at Deployment.
  const focused = () => page.evaluate(() => globalThis.document.activeElement?.textContent);
  await configuration.focus();
  await page.keyboard.press("End");
  assert.equal(await focused(), "Deployment");
  await page.keyboard.press("ArrowRight");
  assert.equal(await focused(), "Configuration");
  await page.keyboard.press("ArrowLeft");
  assert.equal(await focused(), "Deployment");
});

// The API audits each refused read as an authorization denial, one nobody attempted. A member's
// page loads therefore send no Installation-administration probe, and her Agent detail reads no
// sharing policy; an administrator's session still asks both (finding D45).
test("Only an administrator's session probes Installation administration and reads sharing policy", async (t) => {
  const url = "https://metrics.example.test/d/operations";
  const fixture = await createConsoleAppFixture(t, { observabilityUrl: url });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Audited access", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Audited Agent", nativeValues("x"));
  const reader = await fixture.createNamespaceMember("audited-reader", namespace.id, AGENT_READ);
  // A link to the Access tab, where sharing policy is read.
  const access = detailUrl(fixture, namespace.id, agent.id, "draft", "access");
  const adminReads = (requests: Requests) =>
    requests
      .filter(({ path }) => path === "/observability" || path.includes("/iam/"))
      .map(({ method, path }) => `${method} ${path}`);
  const adminDenials = () =>
    authorizationDenials(fixture.auditSink, /^openclaw\.(observability|iam)\./);

  const { page: member } = await newPage(t, fixture);
  await trackSettledFetches(member);
  const memberRequests = apiRequests(member, fixture.origin);
  await login(member, fixture, access, reader.credentials);
  await member.getByRole("heading", { name: "Audited Agent" }).waitFor();
  await member.getByRole("tab", { name: "Configuration", selected: true }).waitFor();
  assert.equal(await member.getByRole("tab", { name: "Access" }).count(), 0);
  // The Namespace permission answer's refusal is not kept across reloads, so a reload and another
  // page ask it again; none of them probes.
  await member.reload();
  await member.getByRole("tab", { name: "Configuration", selected: true }).waitFor();
  await member.goto(`${fixture.origin}/console/namespaces`);
  await member.getByRole("list", { name: "Namespaces" }).getByText("Audited access").waitFor();
  await waitForIdleFetches(member);
  assert.equal(await member.getByRole("link", { name: "Observability", exact: true }).count(), 0);
  assert.deepEqual(adminReads(memberRequests), []);
  assert.deepEqual(adminDenials(), []);

  const { page: admin } = await newPage(t, fixture);
  const adminRequests = apiRequests(admin, fixture.origin);
  await login(admin, fixture, access);
  await admin
    .getByRole("region", { name: "Share Agent", exact: true })
    .getByText("Current policy loaded.", { exact: true })
    .waitFor();
  assert.equal(
    await admin.getByRole("link", { name: "Observability", exact: true }).getAttribute("href"),
    url,
  );
  assert.deepEqual([...new Set(adminReads(adminRequests))].sort(), [
    `GET /namespaces/${namespace.id}/iam/access-bindings`,
    `GET /namespaces/${namespace.id}/iam/roles`,
    "GET /observability",
  ]);
  assert.deepEqual(adminDenials(), []);
});

// A known model Source does not grant discovery read. Readers can see the canonical binding
// without probing an exact Source they cannot read; deploy-capable operators check metadata.
test("Agent detail preserves a model Source without sending an unauthorized metadata read", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Bound Sources", {
    dedicatedModelDelivery: () => "direct" as const,
  });
  const source = await fixture.createStaticSource(
    namespace.id,
    "Bound model key",
    "synthetic-hidden-model",
  );
  const agent = await fixture.createAgent(
    namespace.id,
    "Bound Agent",
    nativeValues("x", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: source.id },
      credentialSources: [{ sourceId: source.id }],
    },
  );
  const reader = await fixture.createNamespaceMember("bound-reader", namespace.id, AGENT_READ);
  const url = detailUrl(fixture, namespace.id, agent.id, "draft", "configuration");
  const sourcePath = `/namespaces/${namespace.id}/credential-sources/${source.id}`;
  const { page: member } = await newPage(t, fixture);
  await trackSettledFetches(member);
  const memberRequests = apiRequests(member, fixture.origin);
  await login(member, fixture, url, reader.credentials);
  await member.getByText(`Credential Source · ${source.id}`, { exact: true }).waitFor();
  await waitForIdleFetches(member);
  assert.equal(memberRequests.filter(({ path }) => path === sourcePath).length, 0);
  assert.deepEqual(authorizationDenials(fixture.auditSink, /^openclaw\.credential_sources\./), []);

  const { page: admin } = await newPage(t, fixture);
  const adminRequests = apiRequests(admin, fixture.origin);
  await trackSettledFetches(admin);
  await login(admin, fixture, url);
  await waitForIdleFetches(admin);
  // Direct startup delivery already determines the destination; even an administrator needs no metadata read.
  assert.equal(adminRequests.filter(({ path }) => path === sourcePath).length, 0);
});

// Finding 2619. Backends need Installation administration. A member's Backends page shows the
// refusal without reading Backends, which the API audits as a denial nobody attempted, on each
// page load; an administrator still reads them.
test("Only an administrator's Backends page reads Backends", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Backends access");
  const reader = await fixture.createNamespaceMember("backends-reader", namespace.id, AGENT_READ);
  const backendsPage = `/console/backends?namespace=${namespace.id}`;
  const backendsReads = (requests: Requests) => requests.filter(({ path }) => path === "/backends");
  const backendsDenials = () => authorizationDenials(fixture.auditSink, /^openclaw\.backends\./);

  const { page: member } = await newPage(t, fixture);
  await trackSettledFetches(member);
  const memberRequests = apiRequests(member, fixture.origin);
  await login(member, fixture, backendsPage, reader.credentials);
  const denial = member.locator(".state-panel");
  await denial.getByText(BACKENDS_DENIED, { exact: true }).waitFor();
  // The header's Refresh asks the permission answer again; it still reads no Backends.
  const oldPanel = await denial.elementHandle();
  await member.getByRole("button", { name: "Refresh", exact: true }).click();
  await member.waitForFunction((panel) => !panel.isConnected, oldPanel);
  await member.locator(".state-panel").getByText(BACKENDS_DENIED, { exact: true }).waitFor();
  await waitForIdleFetches(member);
  assert.equal(await member.getByRole("combobox", { name: "Namespace", exact: true }).count(), 0);
  assert.deepEqual(backendsReads(memberRequests), []);
  assert.deepEqual(backendsDenials(), []);

  const { page: admin } = await newPage(t, fixture);
  await trackSettledFetches(admin);
  const adminRequests = apiRequests(admin, fixture.origin);
  const adminRead = responseTo(admin, "GET", `${fixture.origin}/backends`);
  await login(admin, fixture, backendsPage);
  assert.equal((await adminRead).status(), 200);
  await waitForIdleFetches(admin);
  assert.equal(backendsReads(adminRequests).length, 1);
  assert.equal(await admin.getByText(BACKENDS_DENIED, { exact: true }).count(), 0);
  assert.deepEqual(backendsDenials(), []);
});

// Findings 2620 and 2621. A Restriction that denies an administrator Agent create in a Namespace
// says nothing about Installation administration. In that Namespace, the only one, so no other
// Namespace's answer can settle it, the administrator still reads Backends and gets the
// Observability link, Settings' Installation Driver configuration and an Agent's Access tab, on
// the first page load and after a reload.
test("A Restriction on Agent create leaves an administrator's Installation pages", async (t) => {
  const url = "https://metrics.example.test/d/operations";
  const fixture = await createConsoleAppFixture(t, { observabilityUrl: url });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Create restricted", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Restricted Agent", nativeValues("x"));
  restrict(fixture.policy, "create", "agent", { namespaceId: namespace.id });
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const backendsRead = () => responseTo(page, "GET", `${fixture.origin}/backends`);
  const observability = page.getByRole("link", { name: "Observability", exact: true });

  let read = backendsRead();
  await login(page, fixture, `/console/backends?namespace=${namespace.id}`);
  assert.equal((await read).status(), 200);
  await waitForIdleFetches(page);
  assert.equal(await page.getByText(BACKENDS_DENIED, { exact: true }).count(), 0);
  assert.equal(await observability.getAttribute("href"), url);
  read = backendsRead();
  await page.reload();
  assert.equal((await read).status(), 200);
  await waitForIdleFetches(page);
  assert.equal(await page.getByText(BACKENDS_DENIED, { exact: true }).count(), 0);
  assert.equal(await observability.getAttribute("href"), url);

  await page.goto(`${fixture.origin}/console/settings?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Installation Driver configuration" }).waitFor();
  await page.goto(String(detailUrl(fixture, namespace.id, agent.id, "draft", "configuration")));
  await page.getByRole("heading", { name: "Restricted Agent" }).waitFor();
  await page.getByRole("tab", { name: "Access", exact: true }).waitFor();
  // The advisory permission result tells the administrator which access to check.
  await page.goto(`${fixture.origin}/console/agents?namespace=${namespace.id}`);
  const create = page.getByRole("button", {
    name: "Create Agent",
    exact: true,
    description: AGENT_CREATE_ACCESS_CHECK,
  });
  await create.waitFor();
  assert.equal(await create.isDisabled(), true);
  await page.goto(`${fixture.origin}/console/agents/new?namespace=${namespace.id}`);
  await page.getByRole("heading", { name: "Creating Agents is not available" }).waitFor();
  await page.getByRole("status").getByText(AGENT_CREATE_ACCESS_CHECK, { exact: true }).waitFor();
  assert.deepEqual(
    authorizationDenials(fixture.auditSink, /^openclaw\.(observability|backends|iam)\./),
    [],
  );
});

// Finding 2622. Refresh on the Backends refusal, and a reload, check Installation administration
// again, so an account made administrator while signed in reads Backends. A member's refusal
// reads no Backends and sends no probe (finding 2619). An account with no readable Namespace has
// no permission answer to ask, so its one probe is refused and kept for the tab; Refresh probes
// once more.
test("Refresh and reload on the Backends refusal check Installation administration again", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Administered later");
  const memberGrants = [
    ["read", "namespace"],
    ["create", "agent"],
  ] as const;
  const personas = [
    { label: "refreshed-member", grants: memberGrants, recheck: "refresh", probes: 0 },
    { label: "reloaded-member", grants: memberGrants, recheck: "reload", probes: 0 },
    { label: "refreshed-outsider", grants: [], recheck: "refresh", probes: 1 },
  ];
  for (const { label, grants, recheck, probes } of personas) {
    const account =
      grants.length > 0
        ? await fixture.createNamespaceMember(label, namespace.id, grants)
        : await fixture.createAccountWithPolicy(label, () => {});
    const { page } = await newPage(t, fixture);
    await trackSettledFetches(page);
    const requests = apiRequests(page, fixture.origin);
    const reads = (path: string) => requests.filter((request) => request.path === path).length;
    const path =
      grants.length > 0 ? `/console/backends?namespace=${namespace.id}` : "/console/backends";
    await login(page, fixture, path, account.credentials);
    await page.locator(".state-panel").getByText(BACKENDS_DENIED, { exact: true }).waitFor();
    await waitForIdleFetches(page);
    assert.equal(reads("/backends"), 0, label);
    assert.equal(reads("/observability"), probes, label);

    grantInstallationAdministration(fixture, account.principal);
    const read = responseTo(page, "GET", `${fixture.origin}/backends`);
    if (recheck === "refresh") {
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
    } else {
      await page.reload();
    }
    assert.equal((await read).status(), 200);
    await waitForIdleFetches(page);
    assert.equal(await page.getByText(BACKENDS_DENIED, { exact: true }).count(), 0, label);
  }
  // Only the outsider's first probe was refused; no Backends read was.
  assert.deepEqual(
    authorizationDenials(fixture.auditSink, /^openclaw\.(observability|backends)\./).map(
      (event: AuditEvent) => event.action,
    ),
    ["openclaw.observability.read"],
  );
});

// Finding 2627. An administrator whose administration is revoked while signed in reads Backends
// once more, and the API audits that one refusal. The refusal settles the console's answer, so the
// Observability link goes away, and the next reload or Refresh asks the permission answer, which
// audits nothing, instead of reading Backends again. Each recheck runs right after a refusal: a
// reload depends on the tab's stored answer, a Refresh on the in-memory one. A grant in between
// reaches the console at Refresh, as before.
test("A Backends refusal after administration is revoked is read and audited once", async (t) => {
  const url = "https://metrics.example.test/d/operations";
  const fixture = await createConsoleAppFixture(t, { observabilityUrl: url });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Revoked later", { ready: true });
  const account = await fixture.createNamespaceMember("revoked-administrator", namespace.id, [
    ["read", "namespace"],
  ]);
  let revoke = grantInstallationAdministration(fixture, account.principal);
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const requests = apiRequests(page, fixture.origin);
  const reads = (path: string) => requests.filter((request) => request.path === path).length;
  const permissionsPath = `/namespaces/${namespace.id}/permissions`;
  const observability = page.getByRole("link", { name: "Observability", exact: true });
  const refresh = () => page.getByRole("button", { name: "Refresh", exact: true }).click();
  const backendsAnswer = () => responseTo(page, "GET", `${fixture.origin}/backends`);

  let read = backendsAnswer();
  await login(page, fixture, `/console/backends?namespace=${namespace.id}`, account.credentials);
  assert.equal((await read).status(), 200);
  for (const [index, recheck] of ["reload", "refresh"].entries()) {
    if (index > 0) {
      revoke = grantInstallationAdministration(fixture, account.principal);
      read = backendsAnswer();
      await refresh();
      assert.equal((await read).status(), 200);
    }
    await waitForIdleFetches(page);
    assert.equal(await observability.getAttribute("href"), url, recheck);

    revoke();
    // The first Refresh after the revoke cannot know it: it reads Backends, which the API refuses.
    read = backendsAnswer();
    await refresh();
    assert.equal((await read).status(), 403);
    await page.locator(".state-panel").getByText(BACKENDS_DENIED, { exact: true }).waitFor();
    await waitForIdleFetches(page);
    assert.equal(await observability.count(), 0, recheck);
    const refused = reads("/backends");

    const asked = reads(permissionsPath);
    // The settled refusal asks the permission answer; a stale one would read Backends.
    const answered = page.waitForResponse(
      (response) =>
        response.request().method() === "GET" &&
        [permissionsPath, "/backends"].some(
          (path) => response.url() === `${fixture.origin}${path}`,
        ),
    );
    if (recheck === "refresh") {
      await refresh();
    } else {
      await page.reload();
    }
    await answered;
    await page.locator(".state-panel").getByText(BACKENDS_DENIED, { exact: true }).waitFor();
    await waitForIdleFetches(page);
    assert.ok(reads(permissionsPath) > asked, `${recheck} asks the permission answer`);
    assert.equal(reads("/backends"), refused, recheck);
    assert.equal(await observability.count(), 0, recheck);
  }
  // One audited refusal per revocation.
  assert.deepEqual(
    authorizationDenials(fixture.auditSink, /^openclaw\.(observability|backends)\./).map(
      (event: AuditEvent) => event.action,
    ),
    ["openclaw.backends.list", "openclaw.backends.list"],
  );
});

test("Settings inspects nested Driver fields and the same JSON without changing configuration", async (t) => {
  // Exercise the production startup projection before registering the selected Driver.
  const writeOnlySentinel = "synthetic-operator-resource-that-must-stay-hidden";
  const accepted = {
    authentication: {
      mode: "kubeconfig",
      kubeconfigPath: "/etc/occ/cluster.yaml",
      context: "control",
    },
    operatorResources: "[redacted]",
    optionalValues: {
      enabled: false,
      capacity: 0,
      fallback: null,
      emptyText: "",
      list: [],
      record: {},
      ["customfield".repeat(8)]: "configurationvalue".repeat(20),
      nested: Array.from({ length: 12 }).reduce(
        (value, _, index) => ({ [`level${index + 1}`]: [value] }),
        "Nested leaf",
      ),
    },
    workerGroups: Array.from({ length: 8 }, (_, index) => ({
      name: `Group ${index + 1}`,
      routes: ["/workspace/read", "/workspace/write"],
      description: index === 0 ? "<img src=x onerror=alert(1)>" : "Configured worker group",
    })),
  };
  const startupConfiguration = serializeStartupConfiguration(
    { type: "object", properties: { operatorResources: { writeOnly: true } } },
    { ...accepted, operatorResources: writeOnlySentinel },
  );
  assert.ok(startupConfiguration);
  // Use the accepted startup descriptors and selected runtime Drivers for these two rows.
  const installation = createCredentialProxyInstallationConfiguration();
  installation.drivers.credential_proxy.id = "openshell-proxy";
  const drivers = await loadInstallationFile(t, installation);
  assert.ok(drivers);
  const fixture = await createConsoleAppFixture(t, {
    namespaceLifecycleBindings: drivers.namespaceLifecycleBindings,
    driverConfigurations: [
      ...installationDriverConfigurations(drivers.installation).filter(
        ({ capability }) => capability === "sandbox" || capability === "credential_proxy",
      ),
      {
        capability: "configuration",
        driverId: "console-configuration",
        implementation: "kubernetes",
        definition: KubernetesConfigurationDriver,
        startupConfiguration,
      },
      {
        capability: "iam",
        driverId: "console-native-iam",
        implementation: "native",
        definition: NativeIAMDriver,
        startupConfiguration: {},
      },
      {
        capability: "secret",
        driverId: "console-secret",
        implementation: "kubernetes",
        definition: KubernetesSecretDriver,
      },
    ],
  });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Driver inspection", { ready: true });
  const controller = fixture.controller;
  assert.ok(controller);
  installSelectedSandboxDrivers(controller, drivers);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const discovery = responseTo(page, "GET", `${fixture.origin}/installation/driver-configurations`);
  await login(page, fixture, `/console/settings?namespace=${namespace.id}`);
  const response = await discovery;
  assert.equal(response.status(), 200, "Driver configuration discovery succeeds");
  assert.equal((await response.text()).includes(writeOnlySentinel), false);
  const proxy = page
    .locator("details.driver-configuration")
    .filter({ has: page.locator("summary", { hasText: "openshell-proxy" }) });
  const proxySummary = proxy.locator("summary");
  await proxySummary.getByText("Credential proxy", { exact: true }).waitFor();
  await proxySummary.getByText("openshell-proxy · startup", { exact: true }).waitFor();
  await proxySummary.getByText("Implementation: openshell", { exact: true }).waitFor();
  const sandbox = page
    .locator("details.driver-configuration")
    .filter({ has: page.locator("summary", { hasText: "openshell-sandbox" }) });
  await sandbox
    .locator("summary")
    .getByText("openshell-sandbox · startup", { exact: true })
    .waitFor();
  const configuration = page
    .locator("details.driver-configuration")
    .filter({ has: page.locator("summary", { hasText: "console-configuration" }) });
  const summary = configuration.locator("summary");
  await summary.getByText("console-configuration · startup", { exact: true }).waitFor();
  assert.equal(await configuration.getAttribute("open"), null);
  const implementation = summary.getByText("Implementation: kubernetes", { exact: true });
  assert.equal(await implementation.isVisible(), true, "collapsed card shows the implementation");
  const fieldsButton = page.getByRole("button", { name: "Fields", exact: true });
  const jsonButton = page.getByRole("button", { name: "JSON", exact: true });
  assert.equal(await fieldsButton.getAttribute("aria-pressed"), "true");
  await configuration.locator("summary").focus();
  await page.keyboard.press("Enter");
  const fields = configuration.locator(".driver-configuration-fields").first();
  for (const value of [
    "Kubeconfig path",
    "kubeconfigPath",
    "/etc/occ/cluster.yaml",
    "Hidden for security",
    "false",
    "0",
    "null",
    '""',
    "[]",
    "{}",
    "Group 8",
    "<img src=x onerror=alert(1)>",
    "customfield".repeat(8),
    "configurationvalue".repeat(20),
    "Nested leaf",
  ]) {
    await fields.getByText(value, { exact: true }).waitFor();
  }
  assert.equal(await fields.locator("img").count(), 0, "configuration text is never HTML");
  assert.equal(await configuration.locator("pre").isVisible(), false);
  await configuration.locator("summary").getByText("4 fields", { exact: true }).waitFor();
  await jsonButton.click();
  assert.equal(await jsonButton.getAttribute("aria-pressed"), "true");
  assert.deepEqual(
    JSON.parse(requiredText(await configuration.locator("pre").textContent())),
    accepted,
  );
  assert.equal(await fields.isVisible(), false);
  assert.equal(await implementation.isVisible(), true);
  await fieldsButton.click();
  assert.equal(await fields.isVisible(), true);
  assert.equal(await implementation.isVisible(), true);
  assert.equal((await configuration.textContent())?.includes(writeOnlySentinel), false);
  assert.equal(
    await configuration.getAttribute("open"),
    "",
    "changing view retains disclosure state",
  );
  const iam = page
    .locator("details.driver-configuration")
    .filter({ has: page.locator("summary", { hasText: "console-native-iam" }) });
  await iam.locator("summary").click();
  await iam.getByText("No startup values to display.", { exact: true }).waitFor();
  await jsonButton.click();
  assert.equal(await iam.locator("pre").textContent(), "{}");
  await fieldsButton.click();
  // A missing projection cannot become schema output or an empty object.
  const secret = page
    .locator("details.driver-configuration")
    .filter({ has: page.locator("summary", { hasText: "console-secret" }) });
  await secret.locator("summary").click();
  await secret
    .getByText("Accepted startup values are unavailable for this Driver.", { exact: true })
    .waitFor();
  assert.equal(await secret.locator("pre").count(), 0);
  // Long Settings content scrolls while the account control stays within the viewport.
  const desktop = await page.evaluate(() => {
    const shellElement = globalThis.document.querySelector(".shell");
    const sidebarElement = globalThis.document.querySelector(".sidebar");
    const profileElement = globalThis.document.querySelector(".sidebar .account-toggle");
    if (!shellElement || !sidebarElement || !profileElement) {
      throw new Error("Missing layout elements");
    }
    const shell = shellElement.getBoundingClientRect();
    const sidebar = sidebarElement.getBoundingClientRect();
    const profile = profileElement.getBoundingClientRect();
    return {
      shellHeight: shell.height,
      sidebarHeight: sidebar.height,
      bottomGap: sidebar.bottom - profile.bottom,
      viewport: globalThis.innerHeight,
      fits: globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth,
    };
  });
  assert.ok(desktop.shellHeight > desktop.viewport * 1.5, "exercise a genuinely long page");
  assert.ok(Math.abs(desktop.sidebarHeight - desktop.viewport) <= 1, JSON.stringify(desktop));
  assert.ok(desktop.bottomGap >= 0 && desktop.bottomGap <= 32, JSON.stringify(desktop));
  assert.equal(desktop.fits, true);
  await page.evaluate(() => globalThis.window.scrollTo(0, document.body.scrollHeight));
  const account = await page.locator(".sidebar .account-toggle").boundingBox();
  assert.ok(account);
  assert.ok(account.y >= 0 && account.y + account.height <= desktop.viewport);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(
    await page.evaluate(
      () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth,
    ),
    true,
  );
  await page.evaluate(() => globalThis.window.scrollTo(0, 0));
  await page.getByRole("button", { name: "Open navigation", exact: true }).click();
  await page.locator(".sidebar nav").waitFor({ state: "visible" });
  const drawer = await page.locator(".sidebar").boundingBox();
  assert.ok(drawer);
  assert.ok(drawer.height <= 844 && drawer.y === 0, JSON.stringify(drawer));
  await page.keyboard.press("Escape");
  await page.locator(".sidebar").waitFor({ state: "hidden" });
  await configuration.locator("summary").focus();
  await page.keyboard.press("Space");
  assert.equal(await configuration.getAttribute("open"), null);
  assert.deepEqual(
    nonAuthWriteRequests(requests),
    [],
    "inspection does not change startup configuration",
  );
});

test("Settings distinguishes the configured Strands Box Proxy from its revision ID", async (t) => {
  const drivers = await loadInstallationFile(
    t,
    createStrandsCredentialProxyInstallationConfiguration(),
  );
  assert.ok(drivers);
  const revisionId = "strands-box-sandbox-stock-model-source-v1";
  assert.equal(drivers.credentialDeliveryRegistration?.ref.id, revisionId);
  assert.equal(drivers.sandboxRegistration, drivers.credentialDeliveryRegistration);
  const fixture = await createConsoleAppFixture(t, {
    driverConfigurations: installationDriverConfigurations(drivers.installation).filter(
      ({ capability }) => capability === "sandbox" || capability === "credential_proxy",
    ),
  });
  await fixture.bootstrap();
  assert.ok(fixture.controller);
  installSelectedSandboxDrivers(fixture.controller, drivers);
  const { page } = await newPage(t, fixture);
  const discovery = responseTo(page, "GET", `${fixture.origin}/installation/driver-configurations`);
  await login(page, fixture, "/console/settings");
  const response = await discovery;
  assert.equal(response.status(), 200);
  const { data } = await response.json();
  const proxy = data.configurations.find(
    ({ capability }: { capability: string }) => capability === "credential_proxy",
  );
  assert.equal(proxy.configuredDriverId, "strands-box-sandbox");
  assert.equal(proxy.driverId, revisionId);
  const summary = page.locator("summary").filter({
    has: page.getByText("Credential proxy", { exact: true }),
  });
  await summary.getByText("strands-box-sandbox · startup", { exact: true }).waitFor();
  await summary.getByText(`Revision Driver ID: ${revisionId}`, { exact: true }).waitFor();
  await summary.getByText("Implementation: strands-box", { exact: true }).waitFor();
  await summary.click();
  await page.getByText("No startup values to display.", { exact: true }).waitFor();
});

// Settle all the Installation reads on Settings before revoking the administrator. A pending
// template, OAuth client, SCIM, ceiling, or Driver configuration read would exercise a different race.
async function waitForDriverConfigurations(page: Page) {
  await page.getByText(/^Inspect startup values accepted by the selected Drivers\./).waitFor();
  await waitForIdleFetches(page);
}

// A read-only draft needs no administrative lookup. After the first actual
// refusal on Access or Settings, other pages must stop making admin-only reads.
test("Installation-administration reads after a revoke are refused and audited once", async (t) => {
  const url = "https://metrics.example.test/d/operations";
  const fixture = await createConsoleAppFixture(t, {
    observabilityUrl: url,
    publicOrigin: true,
    dedicatedModelDelivery: () => "direct" as const,
  });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Revoked mid-session", { ready: true });
  const { agent, source } = await createModelSourceAgent(
    fixture,
    namespace.id,
    "Revoked Agent",
    "Revoked model key",
  );
  // Agent and Configuration read, no Source discovery permission after administration goes.
  const account = await fixture.createNamespaceMember("revoked-walker", namespace.id, AGENT_READ);
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const requests = apiRequests(page, fixture.origin);
  const reads = (path: string) => requests.filter((request) => request.path === path).length;
  const observability = page.getByRole("link", { name: "Observability", exact: true });
  const driverSchemas = page.getByRole("heading", { name: "Installation Driver configuration" });
  const known = page.getByText(`Credential Source · ${source.id}`, {
    exact: true,
  });
  const adminDenials = () =>
    authorizationDenials(
      fixture.auditSink,
      /^openclaw\.(observability|backends|iam|installation|auth\.scim|connection_templates|oauth_clients)\./,
    );
  const settingsUrl = `${fixture.origin}/console/settings?namespace=${namespace.id}`;
  const agentUrl = String(detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const pages = {
    access: async () => {
      await page.goto(String(detailUrl(fixture, namespace.id, agent.id, "draft", "access")));
      await page.getByRole("tab", { name: "Configuration", selected: true }).waitFor();
      await page.getByText(ACCESS_TAB_UNAVAILABLE, { exact: true }).waitFor();
      await known.waitFor();
      await waitForIdleFetches(page);
      assert.equal(await page.getByRole("tab", { name: "Access" }).count(), 0);
    },
    agent: async () => {
      await page.goto(agentUrl);
      await known.waitFor();
      await waitForIdleFetches(page);
    },
    settings: async () => {
      await page.goto(settingsUrl);
      await page.getByRole("heading", { name: "Signed-in account" }).waitFor();
      await waitForIdleFetches(page);
      assert.equal(
        await page.getByRole("heading", { name: "Directory provisioning (SCIM)" }).count(),
        0,
      );
      assert.equal(await driverSchemas.count(), 0);
      assert.equal(await page.locator(".network-policy-ceiling").count(), 0);
      assert.equal(await page.getByRole("alert").count(), 0);
    },
    templates: async () => {
      const before = reads("/connection-templates") + reads("/credential-clients");
      await page.goto(`${fixture.origin}/console/credentials/connection-templates`);
      await page
        .getByRole("heading", { name: "Installation administrator access required" })
        .waitFor();
      assert.equal(await page.getByRole("link", { name: "Connection templates" }).count(), 0);
      assert.equal(reads("/connection-templates") + reads("/credential-clients"), before);
    },
    backends: async () => {
      const refused = reads("/backends");
      await page.goto(`${fixture.origin}/console/backends?namespace=${namespace.id}`);
      await page.locator(".state-panel").getByText(BACKENDS_DENIED, { exact: true }).waitFor();
      await waitForIdleFetches(page);
      assert.equal(reads("/backends"), refused);
    },
  };

  let revoke = grantInstallationAdministration(fixture, account.principal);
  await login(page, fixture, settingsUrl, account.credentials);
  for (const [round, first] of (["access", "settings"] as const).entries()) {
    if (round > 0) {
      // Administration again: a page load asks the permission answer, then the probe.
      revoke = grantInstallationAdministration(fixture, account.principal);
      await page.goto(settingsUrl);
    }
    await waitForDriverConfigurations(page);
    assert.equal(await observability.getAttribute("href"), url, first);
    revoke();
    await pages.agent();
    assert.equal(adminDenials().length, round, first);
    await pages[first]();
    assert.equal(await observability.count(), 0, first);
    assert.equal(adminDenials().length, round + 1, first);
    if (first === "settings") {
      assert.equal(
        adminDenials().at(-1)?.action,
        "openclaw.installation.sandbox_network_policy_ceiling.get",
      );
    }
    const ceilingReads = reads("/installation/sandbox-network-policy-ceiling");
    for (const other of ["access", "agent", "settings", "backends", "templates"] as const) {
      await pages[other]();
    }
    assert.equal(adminDenials().length, round + 1, first);
    assert.equal(
      reads("/installation/sandbox-network-policy-ceiling"),
      ceilingReads,
      "known nonadministrators send no more ceiling reads",
    );
  }
});

// Finding 2636. A page kept for Back replays its reads to check it is unchanged. The reads only
// Installation administration may make keep that gate on replay. First the Access tab is opened
// as an administrator: after a revoke, the first Back to it sends one of them, the API refuses and
// audits it, and that refusal settles "not an administrator" for the tab. The other replays, and
// every later Back, are refused unsent. Then the Access tab is opened after a revoke: its
// first administration read is audited and the rest are refused unsent, and Back sends none of
// them again.
test("Back to a kept Agent page after a revoke sends no more audited administration reads", async (t) => {
  const url = "https://metrics.example.test/d/operations";
  const fixture = await createConsoleAppFixture(t, {
    observabilityUrl: url,
    dedicatedModelDelivery: () => "direct" as const,
  });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Revoked before Back", { ready: true });
  const { agent } = await createModelSourceAgent(
    fixture,
    namespace.id,
    "Kept Agent",
    "Kept model key",
  );
  const account = await fixture.createNamespaceMember("revoked-reader", namespace.id, AGENT_READ);
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const observability = page.getByRole("link", { name: "Observability", exact: true });
  const adminDenials = () =>
    authorizationDenials(
      fixture.auditSink,
      /^openclaw\.(observability|backends|iam|installation)\./,
    );
  const accessUrl = String(detailUrl(fixture, namespace.id, agent.id, "draft", "access"));
  const settingsUrl = `/console/settings?namespace=${namespace.id}`;
  // In-app navigation keeps the Agent page for Back.
  const leaveForAgents = async () => {
    await page.locator("nav").getByRole("link", { name: "Agents", exact: true }).first().click();
    await page.waitForURL(/\/console\/agents\?/);
    await waitForIdleFetches(page);
  };
  const backThreeTimes = async (denials: number) => {
    for (let step = 0; step < 3; step += 1) {
      await page.goBack();
      await page.waitForURL(new RegExp(`/console/agents/${agent.id}\\?`));
      await waitForIdleFetches(page);
      assert.equal(await observability.count(), 0, `Back ${step}`);
      assert.equal(adminDenials().length, denials, `Back ${step}`);
      await page.goForward();
      await page.waitForURL(/\/console\/agents\?/);
      await waitForIdleFetches(page);
    }
  };

  let revoke = grantInstallationAdministration(fixture, account.principal);
  await login(page, fixture, accessUrl.replace(fixture.origin, ""), account.credentials);
  await page.getByRole("tab", { name: "Access", selected: true }).waitFor();
  await waitForIdleFetches(page);
  await leaveForAgents();
  assert.equal(adminDenials().length, 0);
  revoke();
  await backThreeTimes(1);

  // Administration again: a page load asks the permission answer, then the probe.
  revoke = grantInstallationAdministration(fixture, account.principal);
  await page.goto(`${fixture.origin}${settingsUrl}`);
  await waitForDriverConfigurations(page);
  revoke();
  await page.goto(accessUrl);
  await page.getByText(ACCESS_TAB_UNAVAILABLE, { exact: true }).waitFor();
  await waitForIdleFetches(page);
  assert.equal(adminDenials().length, 2);
  await leaveForAgents();
  await backThreeTimes(2);
});

// The IAM policy reads among `requests`, without their Namespace prefix.
function iamReads(requests: Requests) {
  return requests
    .filter(({ path }) => path.includes("/iam/"))
    .map(({ method, path }) => `${method} ${path.replace(/^\/namespaces\/[^/]+/, "")}`);
}

// Finding 2919. An Installation administrator's Credentials tab reads whether the Agent may use
// its Proxy model Source, from the Namespace's roles and access bindings. The page
// confirms her administration when it loads, and she opens Credentials later. Revoked in between,
// her first open was refused, and audited, twice: the grant read sent both lists at once. It reads
// one list at a time, so the revoke costs one audited refusal and the bindings are never sent,
// also when the permission answer that would settle the refusal fails.
test("A first Credentials open after a revoke reads the grant policy once, audited once", async (t) => {
  const { fixture, namespace } = await createProxyModelFixture(t, "Revoked credentials");
  const source = await fixture.request("POST", `/namespaces/${namespace.id}/credential-sources`, {
    body: {
      name: "Revoked model key",
      type: "static",
      secret: "synthetic-proxy-key",
      config: { provider_preset: "openai" },
    },
  });
  assert.equal(source.status, 201);
  const agent = await fixture.createAgent(
    namespace.id,
    "Credentials Agent",
    nativeValues("x", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: source.data.id },
      credentialSources: [{ sourceId: source.data.id }],
    },
  );
  await fixture.grantAgentSourceOperate(agent, source.data.id, { modelGrant: true });
  const account = await fixture.createNamespaceMember("revoked-creds", namespace.id, AGENT_READ);
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const requests = apiRequests(page, fixture.origin);
  const configuration = String(
    detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
  );
  const revoke = grantInstallationAdministration(fixture, account.principal);
  await login(page, fixture, configuration, account.credentials);
  await waitForEnabled(page.getByRole("button", { name: "Deploy new version", exact: true }));
  await waitForIdleFetches(page);
  // The page load's probe confirmed administration, so the console sends the grant read.
  assert.equal(requests.filter(({ path }) => path === "/observability").length, 1);

  const openCredentialsAfterRevoke = async (end: () => void) => {
    end();
    const audited = authorizationDenials(fixture.auditSink).length;
    const sent = requests.length;
    await page.getByRole("tab", { name: "Credentials", exact: true }).click();
    await page.getByRole("tab", { name: "Credentials", selected: true }).waitFor();
    await page.locator("#harness-auth-method").waitFor();
    await waitForIdleFetches(page);
    assert.deepEqual(deniedActionsSince(fixture, audited), ["openclaw.iam.roles.list"]);
    assert.deepEqual(iamReads(requests.slice(sent)), ["GET /iam/roles"]);
  };
  await openCredentialsAfterRevoke(revoke);

  // A refused roles read ends the grant read. Here the permission answer asked after that refusal
  // fails, which settles nothing: the console still takes her for an administrator and would send
  // a bindings read, refused and audited again.
  const again = grantInstallationAdministration(fixture, account.principal);
  await page.goto(configuration);
  await waitForEnabled(page.getByRole("button", { name: "Deploy new version", exact: true }));
  await waitForIdleFetches(page);
  let rolesSent = false;
  page.on("request", (request) => {
    rolesSent ||= new URL(request.url()).pathname.endsWith("/iam/roles");
  });
  const permissionsPath = `/namespaces/${namespace.id}/permissions`;
  await page.route(
    (address: string | URL) => new URL(address).pathname === permissionsPath,
    (route) =>
      rolesSent
        ? route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again."))
        : route.fallback(),
  );
  await openCredentialsAfterRevoke(again);
});

// Finding 2637. A failed permission answer cannot settle Installation administration after a
// real administrator-only refusal. The managed Source grant read is refused by IAM; the failed
// confirmation leaves the cached Observability link and the Access tab available.
test("A failed permission answer after a Restriction refusal keeps an administrator's answer", async (t) => {
  const url = "https://metrics.example.test/d/operations";
  const { fixture, namespace, installation } = await createProxyModelFixture(
    t,
    "Permission outage",
    {
      observabilityUrl: url,
    },
  );
  const { agent } = await createModelSourceAgent(
    fixture,
    namespace.id,
    "Restricted Agent",
    "Restricted model key",
    "openai",
  );
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const observability = page.getByRole("link", { name: "Observability", exact: true });
  await login(
    page,
    fixture,
    String(detailUrl(fixture, namespace.id, agent.id, "draft", "configuration")),
  );
  await page.getByRole("heading", { name: "Restricted Agent" }).waitFor();
  await waitForIdleFetches(page);
  assert.equal(await observability.getAttribute("href"), url);

  const denied = restrict(fixture.policy, "administer", "installation", {
    resourceId: installation.id,
  });
  const permissionsPath = `/namespaces/${namespace.id}/permissions`;
  const isPermissions = (address: string | URL) => new URL(address).pathname === permissionsPath;
  await page.route(isPermissions, (route) =>
    route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again.")),
  );
  const refusal = responseTo(page, "GET", `${fixture.origin}/namespaces/${namespace.id}/iam/roles`);
  const failedAnswer = responseTo(page, "GET", `${fixture.origin}${permissionsPath}`);
  await page.getByRole("tab", { name: "Credentials", exact: true }).click();
  assert.equal((await refusal).status(), 403);
  assert.equal((await failedAnswer).status(), 503);
  await waitForIdleFetches(page);
  assert.equal(await observability.getAttribute("href"), url);
  assert.equal(await page.getByRole("tab", { name: "Access", exact: true }).count(), 1);
  assert.deepEqual(
    authorizationDenials(fixture.auditSink, /^openclaw\.(observability|iam|installation)\./).map(
      (event: AuditEvent) => event.action,
    ),
    ["openclaw.iam.roles.list"],
  );

  liftRestriction(fixture.policy, denied);
  await page.unroute(isPermissions);
  await page.getByRole("tab", { name: "Access", exact: true }).click();
  await page.getByText("Current policy loaded.", { exact: true }).waitFor();
});

// Finding 2643. The reads that wait behind the first administration read belong to its page.
// A revoked administrator opens the Access tab; its first read reaches the API, which refuses and
// audits it, and she leaves before the answer reaches the page. Leaving aborts that read, so
// nothing settles, and the reads waiting behind it are dropped with their page instead of being
// sent from the next one: one audited refusal, as when she stays. Signing out at the same point
// sends nothing either.
test("Reads waiting behind a pending administration read end with their page", async (t) => {
  const fixture = await createConsoleAppFixture(t, {
    observabilityUrl: "https://metrics.example.test/d/operations",
    dedicatedModelDelivery: () => "direct" as const,
  });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Left mid-check", { ready: true });
  const { agent } = await createModelSourceAgent(
    fixture,
    namespace.id,
    "Mid-check Agent",
    "Mid-check key",
  );
  const account = await fixture.createNamespaceMember("mid-check", namespace.id, AGENT_READ);
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const requests = apiRequests(page, fixture.origin);
  // Sharing policy reads require Installation administration.
  const administrationPath = (path: string) => /\/iam\//.test(path);
  const adminDenials = () =>
    authorizationDenials(fixture.auditSink, /^openclaw\.(observability|backends|iam)\./);
  const accessUrl = String(detailUrl(fixture, namespace.id, agent.id, "draft", "access"));
  const sidebarLink = (name: string) =>
    page.locator("nav").getByRole("link", { name, exact: true });

  const revoke = grantInstallationAdministration(fixture, account.principal);
  await login(page, fixture, `/console/settings?namespace=${namespace.id}`, account.credentials);
  await page.getByRole("heading", { name: "Installation Driver configuration" }).waitFor();
  await waitForIdleFetches(page);
  revoke();

  for (const [round, leave] of [
    async () => {
      await sidebarLink("Agents").first().click();
      await page.getByRole("link", { name: "Mid-check Agent", exact: true }).first().waitFor();
    },
    async () => {
      await page.locator(".account-toggle").click();
      await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
      await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
    },
  ].entries()) {
    // The tab still takes her for an administrator, so the Access tab sends its reads.
    const first = await holdRequests(
      t,
      page,
      (address) => administrationPath(new URL(address).pathname),
      { once: true, afterServer: true },
    );
    await page.goto(accessUrl);
    const firstResponse = await first.requested;
    assert.ok(firstResponse);
    assert.equal(firstResponse.status(), 403);
    assert.equal(adminDenials().length, round + 1);
    const sent = requests.length;
    await leave();
    first.release();
    await waitForIdleFetches(page);
    assert.deepEqual(
      requests.slice(sent).filter(({ path }) => administrationPath(path)),
      [],
      `round ${round}`,
    );
    assert.equal(adminDenials().length, round + 1);
  }
});

test("Access groups exact Agent grants and removes only the selected binding", async (t) => {
  const fixture = await createConsoleAppFixture(t, {
    provisionedPeople: ["roster-user", "roster-reader"],
  });
  await fixture.bootstrap();
  const [person, reader] = fixture.provisionedAccounts;
  assert.ok(person && reader);
  const namespace = await fixture.createNamespace("Grant roster", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Roster Agent", nativeValues("roster"));
  const sibling = await fixture.createAgent(namespace.id, "Other Agent", nativeValues("sibling"));
  const policyPath = `/namespaces/${namespace.id}/iam`;
  async function grant(
    subjectId: string,
    name: string,
    permissions: readonly [Permission, ...Permission[]],
    resourceId: string,
  ) {
    const role = await fixture.request("POST", `${policyPath}/roles`, {
      body: { name, permissions },
    });
    assert.equal(role.status, 201);
    const { id: roleId } = identifiedResource(role.data);
    const binding = await fixture.request("POST", `${policyPath}/access-bindings`, {
      body: {
        subjectKind: "identity",
        subjectId,
        roleId,
        resourceKind: permissions[0].resourceKind,
        resourceId,
      },
    });
    assert.equal(binding.status, 201);
    return { roleId, bindingId: identifiedResource(binding.data).id };
  }
  const admin = await grant(
    person.principal.id,
    "Runtime administration",
    [{ action: "administer", resourceKind: "agent" }],
    agent.id,
  );
  const chat = await grant(
    person.principal.id,
    "Research chat",
    [{ action: "operate", resourceKind: "agent" }],
    agent.id,
  );
  // A familiar role name and an operate grant on another Agent do not authorize native chat here.
  await grant(
    reader.principal.id,
    "Open chat",
    [
      { action: "read", resourceKind: "agent" },
      { action: "update", resourceKind: "agent" },
    ],
    agent.id,
  );
  await grant(
    reader.principal.id,
    "Other Agent chat",
    [{ action: "operate", resourceKind: "agent" }],
    sibling.id,
  );
  await grant(
    person.principal.id,
    "Discovery",
    [{ action: "read", resourceKind: "namespace" }],
    namespace.id,
  );
  const service = await fixture.request("POST", `${policyPath}/service-principals`, { body: {} });
  assert.equal(service.status, 201);
  const serviceId = identifiedResource(service.data).id;
  await grant(serviceId, "Automation", [{ action: "operate", resourceKind: "agent" }], agent.id);

  const { page } = await newPage(t, fixture);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "access"));
  const panel = page.getByRole("region", { name: "Share Agent", exact: true });
  await panel.getByText("Current policy loaded.", { exact: true }).waitFor();
  const principals = panel.getByRole("list", { name: "Principal grants", exact: true });
  assert.equal(await principals.locator(":scope > li").count(), 2, "one row per Principal");
  const summary = principals.locator("summary").filter({ hasText: "Open Agent UI · administer" });
  assert.equal(await summary.count(), 1);
  const readerSummary = principals.locator(":scope > li > details > summary").filter({
    hasText: reader.principal.id,
  });
  await readerSummary.getByText("View Agent in OCC", { exact: true }).waitFor();
  assert.deepEqual(
    await principals
      .locator(":scope > li > details > summary [data-principal-label]")
      .allTextContents(),
    [person.principal.id, reader.principal.id].sort((left, right) => left.localeCompare(right)),
  );
  await readerSummary.click();
  const readerRow = principals.locator(":scope > li > details[open]");
  await readerRow.getByText("agent:update", { exact: true }).waitFor();
  await readerRow.getByText(/Edit Agent/).waitFor();
  assert.equal(await readerRow.locator(".agent-access-subject-id").isVisible(), false);
  await readerSummary.click();
  const otherSubjects = panel.getByRole("list", { name: "Other binding subjects", exact: true });
  const serviceRow = otherSubjects.locator("summary").filter({ hasText: "Service Principal" });
  await serviceRow.waitFor();
  assert.doesNotMatch(await serviceRow.innerText(), /Open chat|Open Agent UI/);
  await serviceRow.click();
  await otherSubjects.getByText("Operate Agent", { exact: true }).waitFor();

  await summary.focus();
  await page.keyboard.press("Enter");
  const row = principals.locator(":scope > li > details[open]");
  await summary.getByText(person.principal.id, { exact: true }).waitFor();
  const bindingRows = row.getByRole("list", { name: "Direct bindings", exact: true });
  assert.equal(
    await bindingRows.getByRole("listitem").count(),
    2,
    "Namespace discovery is not an Agent binding",
  );
  const administration = bindingRows
    .getByRole("listitem")
    .filter({ hasText: "Runtime administration" });
  const researchChat = bindingRows.getByRole("listitem").filter({ hasText: "Research chat" });
  await administration.getByText("Administer Agent", { exact: true }).waitFor();
  await researchChat.getByText("Chat access · Stop Agent", { exact: true }).waitFor();
  assert.equal(await bindingRows.getByText("View Agent in OCC", { exact: true }).count(), 0);
  // Exact permissions are readable before opening the IDs disclosure.
  await administration.getByText("agent:administer", { exact: true }).waitFor();
  await researchChat.getByText("agent:operate", { exact: true }).waitFor();
  await administration.getByText("Role and binding IDs", { exact: true }).click();
  await researchChat.getByText("Role and binding IDs", { exact: true }).click();
  await administration.getByText(admin.roleId, { exact: true }).waitFor();
  await administration.getByText(admin.bindingId, { exact: true }).waitFor();
  const actions = administration.getByRole("button", {
    name: "Actions for Runtime administration",
  });
  await actions.click();
  await administration.getByRole("button", { name: "Remove binding", exact: true }).click();
  const confirmation = panel.getByRole("dialog", { name: "Remove binding?" });
  await confirmation.getByText(/Runtime administration/).waitFor();
  await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.equal(await actions.evaluate((button) => button === document.activeElement), true);
  await administration.getByText(admin.bindingId, { exact: true }).waitFor();

  await actions.click();
  await administration.getByRole("button", { name: "Remove binding", exact: true }).click();
  const deleted = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `${policyPath}/access-bindings/${admin.bindingId}` &&
      response.request().method() === "DELETE",
  );
  await confirmation.getByRole("button", { name: "Remove binding", exact: true }).click();
  assert.equal((await deleted).status(), 204);
  await panel.getByText("Binding removed.", { exact: false }).waitFor();
  const summaryLabel = row.locator(":scope > summary");
  await summaryLabel.getByText("Chat access · operate", { exact: true }).waitFor();
  assert.equal(await summaryLabel.getByRole("link").count(), 0);
  await researchChat.getByText(chat.bindingId, { exact: true }).waitFor();
  assert.equal(await administration.count(), 0);
});

// Finding D790. The Access tab's panel is built once per page. An administrator who opened it,
// lost administration with the page open and came back to the tab found the panel read before:
// "Current policy loaded." and an enabled Remove binding, while nothing said the policy reads were
// now refused. A return reads the policy again, one list at a time, so the refusal is audited once
// and takes the member path a reload takes: the tab gives way to Configuration and says why.
test("A return to the Access tab after a revoke shows the member notice, audited once", async (t) => {
  const fixture = await createConsoleAppFixture(t, { provisionedPeople: ["access-recipient"] });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Revoked sharing", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Revoked sharing Agent", nativeValues("x"));
  const account = await fixture.createNamespaceMember("revoked-sharer", namespace.id, AGENT_READ);
  // A direct grant gives the panel a Remove binding to show.
  const policyPath = `/namespaces/${namespace.id}/iam`;
  const role = await fixture.request("POST", `${policyPath}/roles`, {
    body: { permissions: [{ action: "operate", resourceKind: "agent" }] },
  });
  const binding = await fixture.request("POST", `${policyPath}/access-bindings`, {
    body: {
      subjectKind: "identity",
      subjectId: account.principal.id,
      roleId: identifiedResource(role.data).id,
      resourceKind: "agent",
      resourceId: agent.id,
    },
  });
  assert.equal(binding.status, 201);
  const { page, requests, revoke } = await loginAsRevocableAdministrator(t, fixture, account, {
    namespaceId: namespace.id,
    agentId: agent.id,
    version: "draft",
  });
  const policyReads = (from: number) =>
    requests.slice(from).filter(({ path }) => path.includes("/iam/"));
  const iamDenials = () => authorizationDenials(fixture.auditSink, /^openclaw\.iam\./);
  const accessTab = page.getByRole("tab", { name: "Access", exact: true });
  const configurationTab = page.getByRole("tab", { name: "Configuration", exact: true });
  const loaded = page.getByText("Current policy loaded.", { exact: true });
  const bindingActions = page.getByRole("button", { name: /^Actions for / });
  await accessTab.click();
  await loaded.waitFor();
  await page
    .getByRole("list", { name: "Principal grants" })
    .locator(":scope > li > details > summary")
    .click();
  await waitForEnabled(bindingActions.first());
  await configurationTab.click();
  await waitForIdleFetches(page);
  // An administrator's return reads the policy again and shows it as before.
  let sent = requests.length;
  await accessTab.click();
  await waitForEnabled(bindingActions.first());
  await waitForIdleFetches(page);
  assert.equal(await loaded.isVisible(), true);
  assert.equal(policyReads(sent).length, 2);
  // A share's outcome stays through the next return: the recheck rereads the policy but keeps
  // what the panel said.
  const panel = page.getByRole("region", { name: "Share Agent", exact: true });
  const shared = panel.getByText("Agent access is shared.", { exact: false });
  const recipient = fixture.provisionedAccounts[0];
  assert.ok(recipient);
  await panel.getByLabel("Existing person’s Principal ID").fill(recipient.principal.id);
  await panel.getByRole("checkbox").check();
  await panel.getByRole("button", { name: "Share Agent", exact: true }).click();
  await shared.waitFor();
  await configurationTab.click();
  await waitForIdleFetches(page);
  sent = requests.length;
  await accessTab.click();
  await waitForEnabled(bindingActions.first());
  await waitForIdleFetches(page);
  assert.equal(policyReads(sent).length, 2);
  assert.equal(await shared.isVisible(), true);
  assert.equal(await loaded.count(), 0);
  await configurationTab.click();
  await waitForIdleFetches(page);
  assert.deepEqual(iamDenials(), []);

  revoke();
  sent = requests.length;
  await accessTab.click();
  await page.getByText(ACCESS_TAB_UNAVAILABLE, { exact: true }).waitFor();
  await page.getByRole("tab", { name: "Configuration", selected: true }).waitFor();
  await waitForIdleFetches(page);
  assert.equal(await accessTab.count(), 0);
  assert.equal(await loaded.count(), 0);
  assert.equal(await bindingActions.count(), 0);
  assert.equal(policyReads(sent).length, 1);
  assert.equal(iamDenials().length, 1);

  // Finding D792. Credentials then read the IAM policy for the model credential's grant, as an
  // administrator's Credentials tab does: two more refusals, audited, with nothing shown. The
  // refusal above settled that this reader no longer administers the Installation, so the tab
  // sends no read that needs it.
  sent = requests.length;
  const credentialsTab = page.getByRole("tab", { name: "Credentials", exact: true });
  await credentialsTab.click();
  await page.getByRole("tab", { name: "Credentials", selected: true }).waitFor();
  await page.locator("#harness-auth-method").waitFor();
  await waitForIdleFetches(page);
  assert.equal(policyReads(sent).length, 0);
  assert.equal(iamDenials().length, 1);

  // Access that returns is used again: Refresh asks again, and the Access tab is back.
  grantInstallationAdministration(fixture, account.principal);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await accessTab.click();
  await loaded.waitFor();
  await panel
    .getByRole("list", { name: "Principal grants" })
    .locator(":scope > li > details > summary")
    .first()
    .click();
  await waitForEnabled(bindingActions.first());
  assert.equal(iamDenials().length, 1);
});

// Finding D804. The page load confirmed her administration, so the Access tab's first open sent
// both policy reads at once. An administrator revoked before that first open was refused, and
// audited, twice. The tab reads one list at a time, so the revoke costs one audited refusal, as a
// return to the tab does (D790), and the tab gives way to Configuration.
test("A first Access open after a revoke shows the member notice, audited once", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Revoked first open");
  const agent = await fixture.createAgent(namespace.id, "First open Agent", nativeValues("x"));
  const account = await fixture.createNamespaceMember("revoked-opener", namespace.id, AGENT_READ);
  const { page, requests, revoke } = await loginAsRevocableAdministrator(t, fixture, account, {
    namespaceId: namespace.id,
    agentId: agent.id,
    version: "draft",
  });
  const accessTab = page.getByRole("tab", { name: "Access", exact: true });
  await waitForEnabled(page.getByRole("button", { name: "Deploy new version", exact: true }));
  await waitForIdleFetches(page);
  // The page load asked whether she administers the Installation, and the answer was yes.
  assert.equal(requests.filter(({ path }) => path === "/observability").length, 1);

  revoke();
  const audited = authorizationDenials(fixture.auditSink).length;
  const sent = requests.length;
  await accessTab.click();
  await page.getByText(ACCESS_TAB_UNAVAILABLE, { exact: true }).waitFor();
  await page.getByRole("tab", { name: "Configuration", selected: true }).waitFor();
  await waitForIdleFetches(page);
  assert.equal(await accessTab.count(), 0);
  assert.deepEqual(deniedActionsSince(fixture, audited), ["openclaw.iam.roles.list"]);
  assert.deepEqual(
    requests
      .slice(sent)
      .filter(({ path }) => path.includes("/iam/"))
      .map(({ path }) => path),
    [`/namespaces/${namespace.id}/iam/roles`],
  );
});

// Finding D804, the reread before a write. A share or removal reads the policy again before it
// writes. An administrator revoked with the Access tab open was refused, and audited, twice when
// she shared: that reread sent both lists at once. It reads one list at a time, so the revoke
// costs one audited refusal, no write is sent, and the panel asks for Refresh sharing.
test("A share after a revoke rereads the policy one list at a time, audited once", async (t) => {
  // No write is sent, so the Principal ID only has to pass the console's format check.
  const { fixture, page, requests, panel, audited, sent } = await shareRefusedAfterRevoke(
    t,
    "Revoked share",
    "prn_revoked-share-target",
  );
  assert.deepEqual(
    authorizationDenials(fixture.auditSink)
      .slice(audited)
      .map(({ action }: AuditEvent) => action),
    ["openclaw.iam.roles.list"],
  );
  assert.deepEqual(iamReads(requests.slice(sent)), ["GET /iam/roles"]);
  // The form waits for Refresh sharing. Its controls stay in the Tab order, described by the
  // refusal that says so, and send nothing (class of finding 2899).
  const refusal = (await panel.getByRole("alert").textContent())?.trim();
  // The Principal ID keeps its own help first.
  const help = (await page.locator("#share-principal-help").textContent())?.trim();
  await expectReachableReason(
    page,
    panel.getByLabel("Existing person’s Principal ID"),
    `${help} ${refusal}`,
  );
  for (const control of [
    panel.getByRole("checkbox"),
    panel.getByRole("button", { name: "Share Agent", exact: true }),
  ]) {
    await expectReachableReason(page, control, refusal);
  }
  assert.deepEqual(iamReads(requests.slice(sent)), ["GET /iam/roles"]);
});

// Finding 2943. A share after a revoke is refused once, settles "not an administrator" and the
// page follows the member's answer (D795). Administration granted again, Refresh sharing sent
// nothing: the tab knew she was no administrator, so it hid the Access tab and the page stayed
// read-only until the page's Refresh. Refresh sharing now rereads the Agent's permission answer
// and the Namespace's, neither audited, and then the policy, one list at a time. Still revoked,
// it sends no policy read and adds no audited refusal.
async function shareRefusedAfterRevoke(
  t: TestContext,
  name: string,
  principalId = "prn_regrant-share-target",
) {
  const opened = await openAsRevocableAdministrator(t, name, "draft");
  const { fixture, page, requests, revoke } = opened;
  const panel = page.getByRole("region", { name: "Share Agent", exact: true });
  await waitForEnabled(panel.getByRole("button", { name: "Share Agent", exact: true }));
  revoke();
  const audited = authorizationDenials(fixture.auditSink).length;
  const sent = requests.length;
  await panel.getByLabel("Existing person’s Principal ID").fill(principalId);
  await panel.getByRole("checkbox").check();
  await panel.getByRole("button", { name: "Share Agent", exact: true }).click();
  await panel
    .getByText("Sharing policy requires Installation administration.", { exact: false })
    .waitFor();
  await waitForIdleFetches(page);
  return { ...opened, panel, audited, sent };
}

function permissionReads(requests: Requests, namespaceId: string, permissionsPath: string) {
  return requests
    .map(({ path }) => path)
    .filter((path: string) =>
      [permissionsPath, `/namespaces/${namespaceId}/permissions`].includes(path),
    )
    .sort();
}

test("Refresh sharing after administration is granted again rereads access, then the policy", async (t) => {
  const { fixture, page, requests, regrant, stop, remove, panel, audited, ...opened } =
    await shareRefusedAfterRevoke(t, "Regranted share");
  const accessTab = page.getByRole("tab", { name: "Access", exact: true });

  regrant();
  const sent = requests.length;
  await panel.getByRole("button", { name: "Refresh sharing", exact: true }).click();
  await panel.getByText("Current policy loaded.", { exact: true }).waitFor();
  await waitForIdleFetches(page);
  assert.equal(await accessTab.getAttribute("aria-selected"), "true");
  for (const control of [
    panel.getByLabel("Existing person’s Principal ID"),
    panel.getByRole("checkbox"),
    panel.getByRole("button", { name: "Share Agent", exact: true }),
  ]) {
    await waitForEnabled(control);
    assert.equal(await control.getAttribute("aria-disabled"), null);
  }
  const after = requests.slice(sent);
  assert.deepEqual(
    permissionReads(after, opened.namespaceId, opened.permissionsPath),
    [opened.permissionsPath, `/namespaces/${opened.namespaceId}/permissions`].sort(),
  );
  // Both permission answers come before the policy, which is read one list at a time.
  const firstPolicyRead = after.findIndex(({ path }) => path.includes("/iam/"));
  assert.equal(
    after.slice(0, firstPolicyRead).filter(({ path }) => path.endsWith("/permissions")).length,
    2,
  );
  assert.deepEqual(iamReads(after), ["GET /iam/roles", "GET /iam/access-bindings"]);
  // The share's refusal is the only audited one.
  assert.deepEqual(deniedActionsSince(fixture, audited), ["openclaw.iam.roles.list"]);
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await waitForEnabled(stop);
  await waitForEnabled(remove);
});

// Hold the real lists after authorization. The older answer must never populate
// the selector or cancel a newer read, even when the newer answer has settled.
const inventoryOrders = {
  pending: "ignores a foreground list while the revoked list is pending",
  settled: "ignores a foreground list after the revoked list settles",
  foreground: "lets a later foreground list replace the revoked list",
  regrant: "restores current Namespaces on Refresh sharing after regrant",
};

for (const [order, title] of Object.entries(inventoryOrders)) {
  test(`Access revoke ${title}`, { timeout: 60_000 }, async (t) => {
    const name = "Member team";
    const { fixture, page, requests, revoke, regrant, namespaceId } =
      await openAsRevocableAdministrator(t, name, "draft");
    const panel = page.getByRole("region", { name: "Share Agent", exact: true });
    const selector = page.locator("#namespace-selector");
    const choices = () => selector.locator("option").allTextContents();
    // Include the fixture's bootstrap inventory before adding the administrator-only team.
    const baseline = await fixture.request("GET", "/namespaces");
    assert.equal(baseline.status, 200);
    assert.ok(Array.isArray(baseline.data));
    const initial: string[] = baseline.data.map((row: NamespaceFixture) => row.name);
    assert.ok(initial.includes(name));
    assert.deepEqual(
      await choices(),
      initial.sort((a, b) => a.localeCompare(b)),
    );
    const other = await fixture.createNamespace("Administered team", { ready: true });
    const url = fixture.origin + "/namespaces";
    const holdList = () =>
      holdRequests(t, page, url, { once: true, method: "GET", afterServer: true });
    const refocus = () => page.evaluate(() => globalThis.window.dispatchEvent(new Event("focus")));
    const roles = `${url}/${namespaceId}/iam/roles`;
    const policy = await holdRequests(t, page, roles, { once: true, method: "GET" });
    const audited = authorizationDenials(fixture.auditSink).length;
    const sent = requests.length;
    await waitForEnabled(panel.getByRole("button", { name: "Share Agent", exact: true }));
    await panel.getByLabel("Existing person’s Principal ID").fill("prn_regrant-share-target");
    await panel.getByRole("checkbox").check();
    await panel.getByRole("button", { name: "Share Agent", exact: true }).click();
    await policy.requested;

    const older = order === "pending" || order === "settled" ? await holdList() : null;
    const foreground = older ? page.waitForRequest(url) : null;
    if (older) {
      await refocus();
      const allowed = await older.requested;
      assert.ok(allowed);
      assert.equal(allowed.status(), 200);
      assert.ok((await allowed.json()).data.some((row: NamespaceFixture) => row.id === other.id));
    }
    revoke();
    const correction = await holdList();
    const correcting = page.waitForRequest(url);
    const refused = responseTo(page, "GET", roles);
    policy.release();
    assert.equal((await refused).status(), 403);
    const member = await correction.requested;
    const request = await correcting;
    assert.ok(member);
    assert.equal(member.status(), 200);
    assert.deepEqual(
      (await member.json()).data.map((row: NamespaceFixture) => row.id),
      [namespaceId],
    );
    await panel
      .getByText("Sharing policy requires Installation administration.", { exact: false })
      .waitFor();
    assert.deepEqual(await choices(), ["Unavailable"]);

    if (older && foreground) {
      if (order === "pending") {
        older.release();
        assert.equal(await (await foreground).response(), null);
        assert.deepEqual(await choices(), ["Unavailable"]);
      }
      correction.release();
      assert.equal((await request.response())?.status(), 200);
      await selector.locator(`option[value="${namespaceId}"]`).waitFor({ state: "attached" });
      if (order === "settled") {
        older.release();
        assert.equal(await (await foreground).response(), null);
      }
    } else {
      const current = responseTo(page, "GET", url);
      if (order === "regrant") {
        regrant();
        await panel.getByRole("button", { name: "Refresh sharing", exact: true }).click();
        await panel.getByText("Current policy loaded.", { exact: true }).waitFor();
      } else {
        await refocus();
      }
      assert.equal((await current).status(), 200);
      await selector.locator(`option[value="${namespaceId}"]`).waitFor({ state: "attached" });
      correction.release();
      assert.equal(await request.response(), null, "the newer read supersedes the old");
    }
    await waitForIdleFetches(page);
    assert.equal(await selector.inputValue(), namespaceId);
    const expected = order === "regrant" ? [...initial, other.name] : [name];
    assert.deepEqual(
      await choices(),
      expected.sort((a, b) => a.localeCompare(b)),
    );
    const configuration = page.getByRole("tab", { name: "Configuration", exact: true });
    await configuration.click();
    assert.equal(await configuration.getAttribute("aria-selected"), "true");
    assert.deepEqual(deniedActionsSince(fixture, audited), ["openclaw.iam.roles.list"]);
    const after = requests.slice(sent);
    assert.deepEqual(nonAuthWriteRequests(after), []);
    assert.equal(after.filter(({ path }) => path === "/namespaces").length, 2);
  });
}

test("Refresh sharing while still revoked sends no policy read and adds no audited refusal", async (t) => {
  const { fixture, page, requests, panel, audited, ...opened } = await shareRefusedAfterRevoke(
    t,
    "Still revoked share",
  );
  const accessTab = page.getByRole("tab", { name: "Access", exact: true });
  const sent = requests.length;
  await panel.getByRole("button", { name: "Refresh sharing", exact: true }).click();
  await page.getByText(ACCESS_TAB_UNAVAILABLE, { exact: true }).waitFor();
  await page.getByRole("tab", { name: "Configuration", selected: true }).waitFor();
  await waitForIdleFetches(page);
  assert.equal(await accessTab.count(), 0);
  assert.equal(await opened.stop.isVisible(), false);
  assert.equal(await opened.remove.isVisible(), false);
  const after = requests.slice(sent);
  assert.deepEqual(
    permissionReads(after, opened.namespaceId, opened.permissionsPath),
    [opened.permissionsPath, `/namespaces/${opened.namespaceId}/permissions`].sort(),
  );
  assert.deepEqual(iamReads(after), []);
  assert.deepEqual(deniedActionsSince(fixture, audited), ["openclaw.iam.roles.list"]);
});

// Finding D795. Once the Access tab's recheck settled that a revoked administrator no longer
// administers the Installation, her open page kept the administrator's controls until Refresh:
// Deploy new version, Stop and Delete stayed enabled, and Plugins sent a capabilities read the
// API refused and audited. The page now reads her permission answer again, which audits
// nothing, and shows the member's controls as Refresh would, without a reload. Plugins opened
// while that answer is in flight waits for it instead of reading.
test("A revoke the Access tab settles takes away administrator controls without Refresh", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Revoked controls", { ready: true });
  const agent = await fixture.createAgent(
    namespace.id,
    "Revoked controls Agent",
    nativeValues("x"),
  );
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const account = await fixture.createNamespaceMember("revoked-controls", namespace.id, AGENT_READ);
  const { page, requests, revoke } = await loginAsRevocableAdministrator(t, fixture, account, {
    namespaceId: namespace.id,
    agentId: agent.id,
    version: "draft",
  });
  const accessTab = page.getByRole("tab", { name: "Access", exact: true });
  const deploy = page.getByRole("button", { name: "Deploy new version", exact: true });
  const remove = page.getByRole("button", { name: "Delete Agent", exact: true });
  const stop = stopAgentButton(page);
  await waitForEnabled(deploy);
  await waitForEnabled(stop);
  await waitForEnabled(remove);
  await accessTab.click();
  await page.getByText("Current policy loaded.", { exact: true }).waitFor();
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await waitForIdleFetches(page);

  revoke();
  const audited = authorizationDenials(fixture.auditSink).length;
  const sent = requests.length;
  const reread = await holdRequests(
    t,
    page,
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/permissions`,
    { once: true },
  );
  await accessTab.click();
  await page.getByText(ACCESS_TAB_UNAVAILABLE, { exact: true }).waitFor();
  await reread.requested;
  await page.getByRole("tab", { name: "Plugins", exact: true }).click();
  await page.getByRole("tab", { name: "Plugins", selected: true }).waitFor();
  reread.release();
  await page.getByText(PLUGINS_READ_ONLY, { exact: true }).waitFor();
  // She holds Agent read only: no deploy, operate or delete.
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await stop.waitFor({ state: "hidden" });
  await remove.waitFor({ state: "hidden" });
  assert.equal(await deploy.isDisabled(), true);
  await waitForIdleFetches(page);
  assert.equal(
    requests.slice(sent).filter(({ path }) => path.endsWith("/plugins/capabilities")).length,
    0,
  );
  // The Access tab's refused policy read is the only audited refusal.
  assert.deepEqual(
    authorizationDenials(fixture.auditSink)
      .slice(audited)
      .map(({ action }: AuditEvent) => action),
    ["openclaw.iam.roles.list"],
  );
});

test("Access revoke keeps a refocused Agent usable", { timeout: 60_000 }, async (t) => {
  const { fixture, page, requests, revoke, agentUrl, namespaceId } =
    await openAsRevocableAdministrator(t, "Member team", "draft");
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await waitForIdleFetches(page);

  // Hold the real policy refusal until refocus has started checking this same Agent on Access.
  const listUrl = fixture.origin + "/namespaces";
  const roles = `${listUrl}/${namespaceId}/iam/roles`;
  const hold = (url: string) =>
    holdRequests(t, page, url, { once: true, method: "GET", afterServer: true });
  const policy = await hold(roles);
  const foreground = await hold(listUrl);
  const audited = authorizationDenials(fixture.auditSink).length;
  const sent = requests.length;
  revoke();
  await page.getByRole("tab", { name: "Access", exact: true }).click();
  assert.equal((await policy.requested)?.status(), 403);
  const started = page.waitForRequest(listUrl);
  await page.evaluate(() => globalThis.window.dispatchEvent(new Event("focus")));
  const [request, member] = await Promise.all([started, foreground.requested]);
  assert.ok(member);
  assert.equal(member.status(), 200);
  assert.deepEqual(
    (await member.json()).data.map((row: NamespaceFixture) => row.id),
    [namespaceId],
  );

  const refused = responseTo(page, "GET", roles);
  policy.release();
  assert.equal((await refused).status(), 403);
  await page.waitForURL((url) => url.searchParams.get("tab") === "configuration");
  foreground.release();
  assert.equal(await request.response(), null, "ending administration supersedes the list");
  await waitForIdleFetches(page);
  await page.getByText(ACCESS_TAB_UNAVAILABLE, { exact: true }).waitFor();
  const selector = page.locator("#namespace-selector");
  assert.equal(await selector.inputValue(), namespaceId);
  assert.equal(await selector.isEnabled(), true);

  const rechecked = requests.slice(sent).some(({ method, path }) => {
    return method === "GET" && fixture.origin + path === agentUrl;
  });

  // The shell can recover while its child tabs stay inert. Exercise a member's actual control.
  const plugins = page.getByRole("tab", { name: "Plugins", exact: true, includeHidden: true });
  const inert = await plugins.evaluate((tab) => tab.closest("[inert]") !== null);
  assert.ok(!inert, "refocused Agent tabs must leave inert state");
  await plugins.click({ timeout: 5_000 });
  await page.getByText(PLUGINS_READ_ONLY, { exact: true }).waitFor();
  await waitForIdleFetches(page);
  const after = requests.slice(sent);
  assert.ok(rechecked, "the surviving Agent must pass foreground admission");
  assert.deepEqual(deniedActionsSince(fixture, audited), ["openclaw.iam.roles.list"]);
  assert.deepEqual(nonAuthWriteRequests(after), []);
});

// Finding 2917. An administrator reads every Namespace, so the selector of a page loaded under
// administration lists them all. Once the Access tab's recheck settled that a revoked
// administrator no longer administers the Installation, the selector kept the Namespaces only
// administration could read until Refresh. Administration ending now reads the list once more,
// which a member may do without an audited refusal: her own Namespace stays selected, with its
// page, and the others go. If her own Namespace is gone too, the page says so, as a refocus does.
test("A revoke the Access tab settles drops the Namespaces only administration could read", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Member team");
  await fixture.createNamespace("Administered team", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Member team Agent", nativeValues("x"));
  const account = await fixture.createNamespaceMember("revoked-lister", namespace.id, AGENT_READ);
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const requests = apiRequests(page, fixture.origin);
  const listReads = (from: number) =>
    requests.slice(from).filter(({ method, path }) => method === "GET" && path === "/namespaces");
  let revoke = grantInstallationAdministration(fixture, account.principal);
  await login(
    page,
    fixture,
    String(detailUrl(fixture, namespace.id, agent.id, "draft", "configuration")),
    account.credentials,
  );
  const selector = page.locator("#namespace-selector");
  const choices = () => selector.locator("option").allTextContents();
  const accessTab = page.getByRole("tab", { name: "Access", exact: true });
  const configurationTab = page.getByRole("tab", { name: "Configuration", exact: true });
  const heading = page.getByRole("heading", { name: "Member team Agent", exact: true });
  // Opens the Access tab as an administrator, then leaves it, so the next visit rechecks it.
  const confirmAdministration = async () => {
    await accessTab.click();
    await page.getByText("Current policy loaded.", { exact: true }).waitFor();
    await configurationTab.click();
    await waitForIdleFetches(page);
    assert.ok((await choices()).includes("Administered team"));
  };
  await confirmAdministration();

  revoke();
  const audited = authorizationDenials(fixture.auditSink).length;
  let sent = requests.length;
  await accessTab.click();
  await page.getByText(ACCESS_TAB_UNAVAILABLE, { exact: true }).waitFor();
  await waitForIdleFetches(page);
  assert.deepEqual(await choices(), ["Member team"]);
  assert.equal(await selector.inputValue(), namespace.id);
  assert.equal(await heading.isVisible(), true);
  assert.equal(listReads(sent).length, 1);
  // The Access tab's refused policy read is the only audited refusal; the list read adds none.
  assert.deepEqual(deniedActionsSince(fixture, audited), ["openclaw.iam.roles.list"]);

  // Administration returns at Refresh, and then ends together with her own Namespace read
  // while the list read is in flight: the page gives way to the Namespace unavailable panel.
  revoke = grantInstallationAdministration(fixture, account.principal);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await heading.waitFor();
  await confirmAdministration();
  revoke();
  const agentPermissions = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      response.url() ===
        `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/permissions`,
  );
  const list = await holdRequests(t, page, `${fixture.origin}/namespaces`, {
    once: true,
    method: "GET",
  });
  sent = requests.length;
  await accessTab.click();
  await list.requested;
  await agentPermissions;
  memberRole(fixture, "revoked-lister").permissions = [];
  list.release();
  await page.getByText("Namespace unavailable", { exact: true }).waitFor();
  await page
    .getByText(`${NAMESPACE_UNAVAILABLE}, and you cannot read any other Namespace.`, {
      exact: false,
    })
    .waitFor();
  await waitForIdleFetches(page);
  assert.equal(await heading.count(), 0);
  assert.equal(listReads(sent).length, 1);
});

// Let the server authorize the permissions answer before withdrawing the member
// grants. The draft then really fails, whichever reply the browser receives first.
const revokeCases = {
  draft: "retires the Agent when the draft answers first",
  list: "retires the Agent when the list answers first",
  retained: "keeps the denial receipt when the Namespace remains readable",
  refocus: "keeps the member selector when a draft denial retires the refocused Agent",
  malformed: "keeps an unrelated draft when a Namespace row is malformed",
  expired: "expires the session even when the late 401 body breaks",
  refresh: "ignores an older list after regrant and Refresh",
  navigation: "cancels the old list even after returning to the same Agent",
  replacement: "does not expire a new sign-in by the same account",
  interrupted: "hides old choices when the list fails before the denial",
};

type ListHandler = Parameters<ReturnType<typeof createFastifyApp>["get"]>[1]["handler"];

for (const [scenario, title] of Object.entries(revokeCases)) {
  test(`Access revoke ${title}`, { timeout: 60_000 }, async (t) => {
    let interruptedBody: ServerResponse | undefined;
    t.after(() => {
      interruptedBody?.destroy();
    });
    const { fixture, namespace } = await createReadyConsoleNamespace(t, "Member team", {
      async onSend(
        request: Parameters<ListHandler>[0],
        reply: Parameters<ListHandler>[1],
        payload: unknown,
      ) {
        if (scenario !== "expired" || request.url !== "/namespaces" || reply.statusCode !== 401) {
          return payload;
        }
        // Deliver real expiry headers, then interrupt the body only after Chromium sees them.
        assert.ok(typeof payload === "string" && payload.length > 10);
        reply.hijack();
        interruptedBody = reply.raw;
        for (const [key, value] of Object.entries(reply.getHeaders())) {
          if (value !== undefined) {
            reply.raw.setHeader(key, value);
          }
        }
        reply.raw.setHeader("content-length", Buffer.byteLength(payload));
        reply.raw.writeHead(401);
        reply.raw.write(payload.slice(0, 10));
        return new Promise<void>((resolve) => {
          reply.raw.once("close", resolve);
        });
      },
    });
    const other = await fixture.createNamespace("Administered team", { ready: true });
    const agent = await fixture.createAgent(namespace.id, "Member team Agent", nativeValues("x"));
    const account = await fixture.createNamespaceMember("revoked-order", namespace.id, AGENT_READ);
    const { page, requests, revoke } = await loginAsRevocableAdministrator(t, fixture, account, {
      namespaceId: namespace.id,
      agentId: agent.id,
      version: "draft",
    });
    const access = page.getByRole("tab", { name: "Access", exact: true });
    const heading = page.getByRole("heading", { name: agent.name, exact: true });
    const selector = page.locator("#namespace-selector");
    const choices = () => selector.locator("option").allTextContents();
    const editor = page.getByLabel("Configuration JSON", { exact: true });
    const otherAgent = page.getByRole("link", { name: "Other Agent", exact: true });
    if (scenario === "malformed") {
      // Keep an independent unsaved draft. No draft in the denied Agent should survive.
      await fixture.createAgent(other.id, "Other Agent", nativeValues("saved"));
      await selector.selectOption(other.id);
      await otherAgent.click();
      await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
      await editor.fill(JSON.stringify(nativeValues("edited")));
      await selector.selectOption(namespace.id);
      await page.getByRole("link", { name: agent.name, exact: true }).click();
      await heading.waitFor();
      assert.equal(await asksBeforeUnload(page), true);
    }
    await access.click();
    await page.getByText("Current policy loaded.", { exact: true }).waitFor();
    await page.getByRole("tab", { name: "Configuration", exact: true }).click();
    await waitForIdleFetches(page);
    assert.ok((await choices()).includes("Administered team"));
    assert.equal(await heading.isVisible(), true);

    const listUrl = fixture.origin + "/namespaces";
    const root = `${listUrl}/${namespace.id}`;
    const permissionsUrl = `${root}/agents/${agent.id}/permissions`;
    const draftUrl = `${root}/configurations/${agent.configurationId}`;
    const holdAnswer = (url: string) =>
      holdRequests(t, page, url, { once: true, method: "GET", afterServer: true });
    const permissions = await holdAnswer(permissionsUrl);
    const list = await holdRequests(t, page, listUrl, {
      once: true,
      method: "GET",
      afterServer: scenario === "interrupted",
      loseResponse: scenario === "interrupted",
      fulfill: scenario === "malformed" ? { status: 200, json: { data: [{}] } } : null,
    });
    const draft = await holdAnswer(draftUrl);
    const listRequest = page.waitForRequest(
      (request) => request.url() === listUrl && request.method() === "GET",
    );
    const sent = requests.length;
    revoke();
    await access.click();
    const [answer, request, capturedList] = await Promise.all([
      permissions.requested,
      listRequest,
      list.requested,
    ]);
    assert.ok(answer);
    assert.equal(answer.status(), 200);
    assert.equal((await answer.json()).data.configurationRead, true);
    const retained = scenario === "retained" || scenario === "refocus";
    if (retained) {
      revokeMemberGrant(fixture, "revoked-order", ["read", "configuration"]);
    } else {
      memberRole(fixture, "revoked-order").permissions = [];
    }
    const allowed = responseTo(page, "GET", permissionsUrl);
    permissions.release();
    const permissionReply = await allowed;
    assert.equal(permissionReply.status(), 200);
    assert.equal((await permissionReply.json()).data.configurationRead, true);
    const denial = await draft.requested;
    assert.ok(denial);
    assert.equal(denial.status(), 403);
    assert.equal((await denial.json()).error.code, "FORBIDDEN");

    const receipt = page.getByText("You no longer have access to this Configuration.", {
      exact: true,
    });
    const unavailable = page.getByText("Namespace unavailable", { exact: true });
    const refresh = page.getByRole("button", { name: "Refresh", exact: true });
    if (scenario === "interrupted") {
      assert.equal(capturedList?.status(), 200);
      list.release();
      assert.equal(await request.response(), null);
      await waitForIdleFetches(page, { except: new URL(draftUrl).pathname });
    }
    // Keep both lists and the real draft refusal pending. Capture the exact request
    // so cancellation fails the assertion instead of waiting for a response event.
    let inventory = { release: list.release, request };
    if (scenario === "refocus") {
      const next = await holdAnswer(listUrl);
      const started = page.waitForRequest(listUrl);
      await page.evaluate(() => globalThis.window.dispatchEvent(new Event("focus")));
      const [foreground, memberList] = await Promise.all([started, next.requested]);
      assert.equal(memberList?.status(), 200);
      inventory = { release: next.release, request: foreground };
    }
    if (scenario !== "list") {
      const denied = responseTo(page, "GET", draftUrl);
      draft.release();
      assert.equal((await denied).status(), 403);
      await receipt.waitFor();
      assert.equal(await heading.count(), 0);
      assert.deepEqual(await choices(), ["Unavailable"]);
      assert.equal(await refresh.isEnabled(), true);
      assert.deepEqual(nonAuthWriteRequests(requests.slice(sent)), []);
    }

    if (scenario === "expired") {
      expireSessions(fixture);
      list.release();
      const expired = await request.response();
      assert.ok(expired);
      assert.equal(expired.status(), 401);
      assert.ok(interruptedBody);
      interruptedBody.destroy();
      await assert.rejects(
        expired.body(),
        (error: unknown) => error instanceof Error && expired.request().failure() !== null,
        "the 401 body must be interrupted",
      );
      await page.getByText("Your session has expired.", { exact: true }).waitFor();
      assert.equal(await receipt.count(), 0);
      return;
    }
    if (scenario === "replacement") {
      await page.locator(".sidebar .account-toggle").click();
      await page.getByRole("menuitem", { name: "Sign out", exact: true }).first().click();
      await page.getByLabel("Email", { exact: true }).fill(account.credentials.email);
      await page.getByLabel("Password").fill(account.credentials.password);
      grantInstallationAdministration(fixture, account.principal);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
      list.release();
      await waitForIdleFetches(page);
      assert.equal(await request.response(), null, "sign-out must cancel the old session's GET");
      assert.ok((await choices()).includes("Administered team"));
      return;
    }
    if (scenario === "refresh" || scenario === "navigation") {
      grantInstallationAdministration(fixture, account.principal);
      if (scenario === "refresh") {
        await refresh.click();
      } else {
        const before = page.url();
        await page
          .locator("nav")
          .getByRole("link", { name: "Agents", exact: true })
          .first()
          .click();
        await page.getByRole("link", { name: agent.name, exact: true }).waitFor();
        await page.goBack();
        await page.waitForURL(before);
      }
      await heading.waitFor();
      list.release();
      await waitForIdleFetches(page);
      assert.equal(await request.response(), null, "the replacement must cancel the old read");
      assert.equal(await heading.isVisible(), true);
      assert.ok((await choices()).includes("Administered team"));
      return;
    }
    if (scenario === "refocus") {
      list.release();
      assert.equal(await request.response(), null, "refocus supersedes the correction");
      assert.deepEqual(await choices(), ["Unavailable"]);
    }
    if (scenario !== "interrupted") {
      inventory.release();
      const reply = await inventory.request.response();
      assert.ok(reply, "The Namespace list was cancelled when the draft was denied");
      assert.equal(reply.status(), 200);
      const { data } = await reply.json();
      if (retained) {
        assert.deepEqual(data, [namespace]);
      } else if (scenario === "malformed") {
        assert.deepEqual(data, [{}]);
      } else {
        assert.deepEqual(data, []);
        await unavailable.waitFor();
      }
    }
    if (scenario === "list") {
      // Page retirement can cancel delivery of the already verified server refusal.
      draft.release();
    }
    await waitForIdleFetches(page);
    const removed = scenario === "draft" || scenario === "list";
    assert.equal(await unavailable.isVisible(), removed);
    assert.equal(await receipt.isVisible(), !removed);
    const view = page
      .locator(".content [aria-busy]")
      .filter({ has: removed ? unavailable : receipt });
    assert.equal(await view.getAttribute("aria-busy"), "false");
    assert.equal(await heading.count(), 0);
    assert.deepEqual(await choices(), [retained ? "Member team" : "Unavailable"]);
    if (retained) {
      assert.equal(await selector.inputValue(), namespace.id);
      assert.equal(await selector.isEnabled(), true);
      assert.equal(await refresh.isEnabled(), true);
    }
    assert.deepEqual(nonAuthWriteRequests(requests.slice(sent)), []);
    for (const url of [permissionsUrl, draftUrl, listUrl]) {
      const reads = requests
        .slice(sent)
        .filter(({ method, path }) => method === "GET" && fixture.origin + path === url);
      assert.equal(reads.length, scenario === "refocus" && url === listUrl ? 2 : 1);
    }
    if (scenario === "malformed") {
      assert.equal(await asksBeforeUnload(page), true, "the other Agent's edits survive");
    }
    grantInstallationAdministration(fixture, account.principal);
    await refresh.click();
    await heading.waitFor();
    assert.ok((await choices()).includes("Administered team"));
    if (scenario === "malformed") {
      await selector.selectOption(other.id);
      await otherAgent.click();
      await editor.waitFor();
      assert.equal(await editor.inputValue(), JSON.stringify(nativeValues("edited")));
      assert.deepEqual(nonAuthWriteRequests(requests.slice(sent)), []);
    }
  });
}

// Finding 2917, review cases. She reads two Namespaces, and her own sorts after the other, so a
// reread that kept only the first readable Namespace would lose her page. A Backends refusal
// after the revoke settled is no new end of administration and reads the list only as its page
// load does. A reread still in flight when she leaves the page belongs to that page: the next
// page load reads the list itself, and a grant that arrives before the old reread's answer
// reaches only a later load.
test("After a revoke the selector keeps its Namespace, and a reread the page left writes nothing", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Member team");
  const other = await fixture.createNamespace("Alpha team", { ready: true });
  const administered = await fixture.createNamespace("Administered team", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Member team Agent", nativeValues("x"));
  const account = await fixture.createNamespaceMember("kept-lister", namespace.id, AGENT_READ);
  // Another Namespace binding for the same account: the Native IAM Driver reads the policy live.
  const bindReader = (target: NamespaceFixture, label: string) => {
    fixture.policy.roles.push({
      id: `role-${label}`,
      namespaceId: target.id,
      permissions: AGENT_READ.map(([action, resourceKind]) => ({ action, resourceKind })),
    });
    fixture.policy.bindings.push({
      id: `binding-${label}`,
      namespaceId: target.id,
      subjectKind: "identity",
      subjectId: account.principal.id,
      roleId: `role-${label}`,
    });
  };
  bindReader(other, "kept-lister-alpha");
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const requests = apiRequests(page, fixture.origin);
  const listReads = (from: number) =>
    requests.slice(from).filter(({ method, path }) => method === "GET" && path === "/namespaces");
  let revoke = grantInstallationAdministration(fixture, account.principal);
  await login(
    page,
    fixture,
    String(detailUrl(fixture, namespace.id, agent.id, "draft", "configuration")),
    account.credentials,
  );
  const selector = page.locator("#namespace-selector");
  const choices = () => selector.locator("option").allTextContents();
  const accessTab = page.getByRole("tab", { name: "Access", exact: true });
  const heading = page.getByRole("heading", { name: "Member team Agent", exact: true });
  const nav = (name: string) =>
    page.locator("nav").getByRole("link", { name, exact: true }).first();
  const confirmAdministration = async () => {
    await accessTab.click();
    await page.getByText("Current policy loaded.", { exact: true }).waitFor();
    await page.getByRole("tab", { name: "Configuration", exact: true }).click();
    await waitForIdleFetches(page);
    assert.ok((await choices()).includes("Administered team"));
  };
  await confirmAdministration();

  // Her Namespace stays selected, with its page, although Alpha team now sorts first.
  revoke();
  let sent = requests.length;
  await accessTab.click();
  await page.getByText(ACCESS_TAB_UNAVAILABLE, { exact: true }).waitFor();
  await waitForIdleFetches(page);
  assert.deepEqual(await choices(), ["Alpha team", "Member team"]);
  assert.equal(await selector.inputValue(), namespace.id);
  assert.equal(await heading.isVisible(), true);
  assert.equal(listReads(sent).length, 1);

  // The Backends refusal is no new end of administration: only its page load reads the list.
  sent = requests.length;
  await page.goto(`${fixture.origin}/console/backends?namespace=${namespace.id}`);
  await page.locator(".state-panel").getByText(BACKENDS_DENIED, { exact: true }).waitFor();
  await waitForIdleFetches(page);
  assert.equal(listReads(sent).length, 1);

  // Administration returns, then ends again while she leaves for the Agents list with the
  // reread held. Read access to Administered team arrives before the held reread answers.
  await nav("Agents").click();
  await page.getByRole("link", { name: "Member team Agent", exact: true }).click();
  await heading.waitFor();
  revoke = grantInstallationAdministration(fixture, account.principal);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await heading.waitFor();
  await confirmAdministration();
  revoke();
  const list = await holdRequests(t, page, `${fixture.origin}/namespaces`, {
    once: true,
    method: "GET",
  });
  await accessTab.click();
  await list.requested;
  await nav("Agents").click();
  await page.getByRole("link", { name: "Member team Agent", exact: true }).waitFor();
  await waitForIdleFetches(page);
  assert.deepEqual(await choices(), ["Alpha team", "Member team"]);
  bindReader(administered, "kept-lister-late");
  list.release();
  await waitForIdleFetches(page);
  // The left page's reread wrote nothing: the Agents list and its selector are as it loaded them.
  assert.deepEqual(await choices(), ["Alpha team", "Member team"]);
  assert.equal(await selector.inputValue(), namespace.id);
  assert.equal(await page.getByText("Namespace unavailable", { exact: true }).count(), 0);
});

// Finding 2917, review case. The refusal that ends administration is checked by a permission
// read that outlives its page, so the answer can settle after she left for another page. That
// page's load reads the Namespace list itself; the settle adds no second read beside it.
test("A revoke that settles during a page load leaves the Namespace list to that load", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Member team");
  await fixture.createNamespace("Administered team", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Member team Agent", nativeValues("x"));
  const account = await fixture.createNamespaceMember("moving-lister", namespace.id, AGENT_READ);
  const { page, requests, revoke } = await loginAsRevocableAdministrator(t, fixture, account, {
    namespaceId: namespace.id,
    agentId: agent.id,
    version: "draft",
  });
  const listReads = (from: number) =>
    requests.slice(from).filter(({ method, path }) => method === "GET" && path === "/namespaces");
  const accessTab = page.getByRole("tab", { name: "Access", exact: true });
  await accessTab.click();
  await page.getByText("Current policy loaded.", { exact: true }).waitFor();
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await waitForIdleFetches(page);

  revoke();
  // The Access tab's refused policy read asks her permission answer; hold it.
  const permissionsPath = `/namespaces/${namespace.id}/permissions`;
  const answer = await holdRequests(t, page, `${fixture.origin}${permissionsPath}`, {
    once: true,
    method: "GET",
  });
  await accessTab.click();
  await answer.requested;
  // She leaves for the Agents list; its load's Namespace list read is held too.
  const list = await holdRequests(t, page, `${fixture.origin}/namespaces`, {
    once: true,
    method: "GET",
  });
  const sent = requests.length;
  await page.locator("nav").getByRole("link", { name: "Agents", exact: true }).first().click();
  await list.requested;
  const answered = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      response.url() === `${fixture.origin}${permissionsPath}`,
  );
  answer.release();
  await answered;
  list.release();
  await page.getByRole("link", { name: "Member team Agent", exact: true }).waitFor();
  await waitForIdleFetches(page);
  assert.deepEqual(await page.locator("#namespace-selector option").allTextContents(), [
    "Member team",
  ]);
  assert.equal(listReads(sent).length, 1);
});

// A namespace member who administers the Installation opens an Agent page on its Access tab
// (`version`: the active version, or "draft"), which confirms her administration. `revoke` ends
// it; the page learns of that only from a later read. Her own grant is Agent read, so her
// permission answer changes from an administrator's to a reader's: no Stop, no Delete and a
// read-only draft.
async function loginAsRevocableAdministrator(
  t: TestContext,
  fixture: ConsoleFixture,
  account: Pick<
    Awaited<ReturnType<ConsoleFixture["createNamespaceMember"]>>,
    "principal" | "credentials"
  >,
  target: {
    namespaceId: NamespaceFixture["id"];
    agentId: AgentFixture["id"];
    version: Parameters<typeof detailUrl>[3];
  },
) {
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const requests = apiRequests(page, fixture.origin);
  const revoke = grantInstallationAdministration(fixture, account.principal);
  await login(
    page,
    fixture,
    String(detailUrl(fixture, target.namespaceId, target.agentId, target.version, "configuration")),
    account.credentials,
  );
  return { page, requests, revoke };
}

async function openAsRevocableAdministrator(
  t: TestContext,
  name: string,
  version = "active",
  options: { denyPolicyRead?: boolean } = {},
) {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace(name, { ready: true });
  const agent = await fixture.createAgent(namespace.id, `${name} Agent`, nativeValues("x"));
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  if (options.denyPolicyRead) {
    restrict(fixture.policy, "read", "sandbox_policy", { namespaceId: namespace.id });
  }
  const account = await fixture.createNamespaceMember("reread", namespace.id, AGENT_READ);
  const { page, requests, revoke } = await loginAsRevocableAdministrator(t, fixture, account, {
    namespaceId: namespace.id,
    agentId: agent.id,
    version: version === "draft" ? "draft" : revision.id,
  });
  const remove = page.getByRole("button", { name: "Delete Agent", exact: true });
  const stop = stopAgentButton(page);
  await waitForEnabled(stop);
  await waitForEnabled(remove);
  await page.getByRole("tab", { name: "Access", exact: true }).click();
  await page.getByText("Current policy loaded.", { exact: true }).waitFor();
  await waitForIdleFetches(page);
  const permissionsPath = `/namespaces/${namespace.id}/agents/${agent.id}/permissions`;
  return {
    fixture,
    page,
    requests,
    revoke,
    stop,
    remove,
    agentUrl: `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`,
    permissionsPath,
    permissionsUrl: `${fixture.origin}${permissionsPath}`,
    revision,
    // The draft's entry in the version chooser follows the permission summary (finding 2421).
    draftEntry: page.locator('#revision-selector option[value="draft"]'),
    namespaceId: namespace.id,
    regrant: () => grantInstallationAdministration(fixture, account.principal),
  };
}

// Runtime status is refused, as it is without Agent operate. Logs then compares that refusal
// with a fresh permission answer: a permission reread the test can hold.
async function refuseRuntimeStatus(page: Page, agentUrl: string, revisionId: string) {
  await page.route(`${agentUrl}/deployments/${revisionId}/runtime`, (route) =>
    route.fulfill(apiErrorResponse(403, "FORBIDDEN", GENERIC_DENIAL)),
  );
}

const DRAFT_EDITABLE = "Draft · Editable Configuration";
const DRAFT_READ_ONLY = "Draft · Read-only Configuration";

// Finding 2329. Two permission rereads overlap and the newer one fails: a failed reread resolves to
// the answer before it, here the older reread, which then answers. That older answer is the
// newest the page has, so the permission summary (Delete, the failed-version recovery, the
// draft's access) takes it together with the operate controls (Stop). Before, only Stop took it
// and Delete kept the administrator's answer until Refresh.
test("An older permission reread that answers after a newer one failed applies to every control", async (t) => {
  const { page, revoke, stop, remove, agentUrl, permissionsUrl, revision, draftEntry } =
    await openAsRevocableAdministrator(t, "Overlapping rereads");
  assert.equal(await draftEntry.textContent(), DRAFT_EDITABLE);

  revoke();
  await refuseRuntimeStatus(page, agentUrl, revision.id);
  // The older reread, from Logs. The server answers it (Agent read only); the page receives
  // that answer last.
  const older = await holdRequests(t, page, permissionsUrl, { once: true, afterServer: true });
  await page.getByRole("tab", { name: "Logs", exact: true }).click();
  await older.requested;
  // The newer reread: the Access tab's refused recheck ends administration, and the permission
  // read that follows fails.
  await page.route(
    permissionsUrl,
    (route) => route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again.")),
    { times: 1 },
  );
  const failed = responseTo(page, "GET", permissionsUrl);
  await page.getByRole("tab", { name: "Access", exact: true }).click();
  assert.equal((await failed).status(), 503);
  await page.getByText(ACCESS_TAB_UNAVAILABLE, { exact: true }).waitFor();
  older.release();
  // She holds Agent read only: Stop, Delete and the draft's access all follow the older answer.
  await stop.waitFor({ state: "hidden" });
  await waitForIdleFetches(page);
  assert.equal(await remove.isVisible(), false);
  assert.equal(await draftEntry.textContent(), DRAFT_READ_ONLY);
});

// Finding 2901. Two permission rereads overlap and the newer one answers first. The older
// reread's answer, which the page receives last, is out of date: the server gave it while she
// still administered the Installation. The page keeps the newer answer, so Stop, Delete and the
// draft's access do not come back with the late administrator's answer.
test("An older permission reread that answers after a newer one leaves the newer answer", async (t) => {
  const {
    page,
    revoke,
    stop,
    remove,
    agentUrl,
    permissionsUrl,
    permissionsPath,
    revision,
    draftEntry,
  } = await openAsRevocableAdministrator(t, "Late older reread");
  assert.equal(await draftEntry.textContent(), DRAFT_EDITABLE);

  await refuseRuntimeStatus(page, agentUrl, revision.id);
  // The older reread, from Logs: the server answers it before the revoke.
  const older = await holdRequests(t, page, permissionsUrl, { once: true, afterServer: true });
  await page.getByRole("tab", { name: "Logs", exact: true }).click();
  await older.requested;
  revoke();
  // The newer reread: the Access tab's refused recheck ends administration, and the page reads
  // her reader's answer, which it receives first.
  await page.getByRole("tab", { name: "Access", exact: true }).click();
  await page.getByText(ACCESS_TAB_UNAVAILABLE, { exact: true }).waitFor();
  await stop.waitFor({ state: "hidden" });
  assert.equal(await remove.isVisible(), false);
  assert.equal(await draftEntry.textContent(), DRAFT_READ_ONLY);

  const answered = await settledFetches(page, permissionsPath);
  older.release();
  await waitForSettledFetches(page, permissionsPath, answered + 1);
  await waitForIdleFetches(page);
  // The administrator's late answer changes nothing.
  assert.equal(await stop.isVisible(), false);
  assert.equal(await remove.isVisible(), false);
  assert.equal(await draftEntry.textContent(), DRAFT_READ_ONLY);
});

// Finding 2902 (the D795 rule with overlapping rereads). An older permission reread answers,
// out of date, while the Access tab's newer reread after a revoke is still in flight. Its
// answer is the newest the page has, so the shown controls take it, but a view built meanwhile
// waits for the newer answer: Plugins opened in that window sends no capabilities read the
// API refuses and audits.
test("Plugins opened while a newer permission reread is in flight waits for it", async (t) => {
  const { fixture, page, requests, revoke, stop, remove, permissionsUrl, permissionsPath } =
    await openAsRevocableAdministrator(t, "Pending newer reread", "draft", {
      denyPolicyRead: true,
    });
  const older = await holdRequests(t, page, permissionsUrl, { once: true, afterServer: true });
  // A remembered policy-read denial asks for a newer permission answer when Policy opens.
  // Unlike reloading authentication, opening this read-only tab does not lock navigation.
  await page.getByRole("tab", { name: "Policy denials", exact: true }).click();
  await older.requested;
  await waitForIdleFetches(page, { except: permissionsPath });
  revoke();
  const audited = authorizationDenials(fixture.auditSink).length;
  // The newer reread, from the Access tab's refused recheck; the server answers it after the
  // revoke, and the page receives it last.
  const newer = await holdRequests(t, page, permissionsUrl, { once: true, afterServer: true });
  await page.getByRole("tab", { name: "Access", exact: true }).click();
  await page.getByText(ACCESS_TAB_UNAVAILABLE, { exact: true }).waitFor();
  await newer.requested;
  const answered = await settledFetches(page, permissionsPath);
  older.release();
  await waitForSettledFetches(page, permissionsPath, answered + 1);

  const sent = requests.length;
  await page.getByRole("tab", { name: "Plugins", exact: true }).click();
  await page.getByRole("tab", { name: "Plugins", selected: true }).waitFor();
  await waitForIdleFetches(page, { except: permissionsPath });
  newer.release();
  await page.getByText(PLUGINS_READ_ONLY, { exact: true }).waitFor();
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await stop.waitFor({ state: "hidden" });
  await waitForIdleFetches(page);
  assert.equal(await remove.isVisible(), false);
  assert.equal(
    requests.slice(sent).filter(({ path }) => path.endsWith("/plugins/capabilities")).length,
    0,
  );
  // The Access tab's refused policy read is the only audited refusal.
  assert.deepEqual(deniedActionsSince(fixture, audited), ["openclaw.iam.roles.list"]);
});

// Finding D792. A refusal after the page confirmed administration settles nothing until the
// permission answer, which audits nothing, says so: a Restriction can refuse one read to an
// administrator. Opened on the Access tab, the sharing reads confirm her administration; the
// Source metadata read is held until those sharing reads confirm administration. She is still an
// administrator, so she keeps the Observability link and the Access tab, and that refusal is the
// only audited one.
test("A Restriction refusal after confirmed administration keeps an administrator's answer", async (t) => {
  const url = "https://metrics.example.test/d/operations";
  const { fixture, namespace } = await createProxyModelFixture(t, "Confirmed then restricted", {
    observabilityUrl: url,
  });
  const { source, agent } = await createModelSourceAgent(
    fixture,
    namespace.id,
    "Confirmed Agent",
    "Confirmed model key",
    "openai",
  );
  restrict(fixture.policy, "read", "credential_source", { namespaceId: namespace.id });
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const observability = page.getByRole("link", { name: "Observability", exact: true });
  const sourceUrl = `${fixture.origin}/namespaces/${namespace.id}/credential-sources/${source.id}`;
  // Detail starts its exact Source metadata read while the Access tab loads. Hold the real
  // refused response until policy loading first confirms Installation administration.
  const held = await holdRequests(t, page, sourceUrl, { once: true, afterServer: true });
  await login(page, fixture, String(detailUrl(fixture, namespace.id, agent.id, "draft", "access")));
  await held.requested;
  await page.getByText("Current policy loaded.", { exact: true }).waitFor();
  const refusal = responseTo(page, "GET", sourceUrl);
  held.release();
  assert.equal((await refusal).status(), 403);
  await waitForIdleFetches(page);
  assert.equal(await observability.getAttribute("href"), url);
  assert.equal(await page.getByRole("tab", { name: "Access", exact: true }).count(), 1);
  assert.deepEqual(
    authorizationDenials(
      fixture.auditSink,
      /^openclaw\.(observability|backends|iam|credential_sources|installation)\./,
    ).map((event: AuditEvent) => event.action),
    ["openclaw.credential_sources.read"],
  );
});

// Only a Backends refusal settles Installation administration as false (finding 2627). A read that
// fails for another reason, here an unavailable dependency, says nothing about it: the
// administrator keeps the Observability link.
test("A Backends failure other than a refusal keeps an administrator's answer", async (t) => {
  const url = "https://metrics.example.test/d/operations";
  const fixture = await createConsoleAppFixture(t, { observabilityUrl: url });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Backends outage", { ready: true });
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const observability = page.getByRole("link", { name: "Observability", exact: true });
  const isBackends = (address: string | URL) => new URL(address).pathname === "/backends";
  await page.route(isBackends, (route) =>
    route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again.")),
  );

  const read = responseTo(page, "GET", `${fixture.origin}/backends`);
  await login(page, fixture, `/console/backends?namespace=${namespace.id}`);
  assert.equal((await read).status(), 503);
  await waitForIdleFetches(page);
  assert.equal(await page.getByText(BACKENDS_DENIED, { exact: true }).count(), 0);
  assert.equal(await observability.getAttribute("href"), url);
});

const FORBIDDEN = {
  status: 403,
  contentType: "application/json",
  body: JSON.stringify({
    error: { code: "FORBIDDEN", message: "Access denied." },
    meta: { requestId: "req_00000000-0000-4000-8000-000000000403" },
  }),
};

// The session probe could not tell (/observability failed): only a known denial leaves the
// Access tab out, so an administrator keeps it. The tab is about the whole Agent, so the viewed
// version's evidence steps aside while it is open.
test("An unknown Installation access answer keeps the Access tab", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Access unknown");
  const agent = await fixture.createAgent(namespace.id, "Unknown Agent", nativeValues("v1"));
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  await page.route(`${fixture.origin}/observability`, (route) =>
    route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Unavailable.")),
  );
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration"),
  );
  await waitForChosenVersion(page, 1);
  await showDeploymentTab(page);
  const evidence = page.locator(".version-evidence");
  await evidence.waitFor();
  await page.getByRole("tab", { name: "Access", exact: true }).click();
  await page
    .getByRole("region", { name: "Share Agent", exact: true })
    .getByText("Current policy loaded.", { exact: true })
    .waitFor();
  assert.equal(await evidence.isHidden(), true);
});

// A refused policy read with focus on the Access tab hides the tab, moves focus to
// Configuration's and replaces the Access entry in history, so Back does not return to it.
test("A refused sharing read moves focus off the hidden Access tab", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Sharing refused");
  const agent = await fixture.createAgent(namespace.id, "Refused Agent", nativeValues("x"));
  const { page } = await newPage(t, fixture);
  const read = await holdRequests(
    t,
    page,
    `${fixture.origin}/namespaces/${namespace.id}/iam/roles`,
    { method: "GET", once: true, fulfill: FORBIDDEN },
  );
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByRole("heading", { name: "Refused Agent" }).waitFor();
  const entries = await page.evaluate(() => globalThis.history.length);
  const access = page.getByRole("tab", { name: "Access", exact: true });
  await access.focus();
  await access.press("Enter");
  await read.requested;
  assert.equal(await page.evaluate(() => globalThis.document.activeElement?.textContent), "Access");
  read.release();
  await page.waitForURL((current) => current.searchParams.get("tab") === "configuration");
  const configuration = page.getByRole("tab", { name: "Configuration", selected: true });
  await configuration.waitFor();
  await page.waitForFunction(
    () => globalThis.document.activeElement?.textContent === "Configuration",
  );
  assert.equal(await page.evaluate(() => globalThis.history.length), entries + 1);
});

// The read is refused after the reader left the tab: Back to it opens Configuration in its
// place, never the hidden panel.
test("Back to a refused Access tab opens Configuration", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Sharing left", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Left Agent", nativeValues("x"));
  const { page } = await newPage(t, fixture);
  const read = await holdRequests(
    t,
    page,
    `${fixture.origin}/namespaces/${namespace.id}/iam/roles`,
    { method: "GET", once: true, fulfill: FORBIDDEN },
  );
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByRole("heading", { name: "Left Agent" }).waitFor();
  await page.getByRole("tab", { name: "Access", exact: true }).click();
  await read.requested;
  await page.getByRole("tab", { name: "Plugins", exact: true }).click();
  await page.waitForURL((current) => current.searchParams.get("tab") === "plugins");
  read.release();
  await page.getByRole("tab", { name: "Access" }).waitFor({ state: "detached" });
  await page.goBack();
  await page.waitForURL((current) => current.searchParams.get("tab") === "configuration");
  await page.getByRole("tab", { name: "Configuration", selected: true }).waitFor();
  assert.equal(await page.locator(".agent-access").count(), 0);
});

function routeDeploymentStatus(
  page: Page,
  fixture: ConsoleFixture,
  namespace: NamespaceFixture,
  agent: AgentFixture,
  revision: RevisionFixture,
  status: string,
  error: DeploymentError | null = null,
) {
  return page.route(deploymentRecordUrl(fixture, namespace.id, agent.id, revision.id), (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: deploymentBody(namespace.id, agent.id, revision.id, status, error),
    }),
  );
}

test("Agent detail says when the current or requested version cannot be read", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Hidden versions");
  const agent = await fixture.createAgent(namespace.id, "Hidden Agent", nativeValues("v1"));
  const first = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  await routeDeploymentStatus(page, fixture, namespace, agent, first.revision, "succeeded");

  const url = detailUrl(fixture, namespace.id, agent.id, first.revision.id, "configuration");
  await login(page, fixture, url);
  await page.getByRole("heading", { name: "Hidden Agent" }).waitFor();
  const summary = page.locator(".agent-current-summary");
  // A readable completed deployment starts folded; its evidence is reachable by keyboard.
  await summary.getByText(`v${first.revision.revision} · Completed`).waitFor();
  await summary.getByText("Not verified", { exact: true }).waitFor();
  const activity = await expectDeploymentOutcome(page, "Completed", { folded: true });
  await activity.getByText("Deployment details", { exact: true }).press("Enter");
  await expectDeploymentOutcome(page, "Completed", { folded: false });

  // Revision read is granted per version: v2 is current, but this reader cannot read it.
  const second = await fixture.seedActiveAgentRevision(namespace.id, agent.id, first.revision.id);
  denyRevisionRead(fixture, namespace, second.revision);
  const requests = apiRequests(page, fixture.origin);
  const versionReads = () =>
    requests.filter(({ path }) => path.endsWith(`/revisions/${second.revision.id}`)).length;
  const versionDenials = () =>
    authorizationDenials(fixture.auditSink, "openclaw.agent_revisions.read").length;
  await page.goto(
    detailUrl(fixture, namespace.id, agent.id, second.revision.id, "configuration").href,
  );
  // The page named that version by its raw ID in four places and read it once per tab, an
  // audited refusal. The newest page of versions lists every version this reader can read and
  // leaves v2 out, so, as on the Agents list, the page names it in words and does not read it.
  // Beside v1's completed deployment it is newer (finding D791).
  const NEWER_UNREADABLE = "A newer version you cannot read";
  await summary.getByText("Newer version hidden", { exact: true }).waitFor();
  await summary.getByText(NEWER_UNREADABLE, { exact: true }).waitFor();
  assert.equal(await summary.getByText("v1 · Completed").count(), 0);
  await page
    .locator(".agent-status-line")
    .getByText(/^The current version is one you cannot read; v1 is an older version\./)
    .waitFor();
  await page
    .getByText(
      `${NEWER_UNREADABLE} remains selected for service. Browsing does not deploy or roll back.`,
      { exact: true },
    )
    .waitFor();
  // Members have no chat or native admin surface, so the hint names only paths that work.
  await page
    .locator(".agent-status-line")
    .getByText(
      new RegExp(
        `${RegExp.escape(NEW_VERSIONS_READ)} If this Agent is set up for a channel such as Slack, you can message it there when that channel allows you\\.$`,
      ),
    )
    .waitFor();
  await page.getByRole("heading", { name: VERSION_READ_DENIED_HEADING, exact: true }).waitFor();
  assert.equal(await page.getByText("Configuration unavailable").count(), 0);
  // The settled denial panel shows once the page decided whether to read the version.
  assert.equal(await page.locator("main").getByText(/rev_/).count(), 0);
  assert.equal(versionReads(), 0);
  assert.equal(versionDenials(), 0);

  // After a deploy the console opens the requested version; its outcome stays hidden too.
  const requested = await fixture.deployAgent(namespace.id, agent.id);
  denyRevisionRead(fixture, namespace, requested);
  const requestedUrl = detailUrl(fixture, namespace.id, agent.id, requested.id, "configuration");
  await page.goto(requestedUrl.href);
  await page.getByRole("heading", { name: "Hidden Agent" }).waitFor();
  // The page cannot tell a version it may not read from one that does not exist, so it says
  // either may be true, and does not ask for read "after each deployment" (finding D750).
  const statusLine = page.locator(".agent-status-line");
  await statusLine.getByText(requestedVersionUnavailable(shortId(requested.id))).waitFor();
  await page.getByRole("heading", { name: "Version not found or not shared" }).waitFor();
  await page.getByText(VERSION_UNAVAILABLE, { exact: true }).waitFor();
});

// After a stop request the Stop row names the current version. One the reader cannot read is
// named in the page's words there too, not by its raw ID (finding D791).
test("A requested stop names an unreadable current version in words", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Stopped hidden");
  const agent = await fixture.createAgent(namespace.id, "Stopped hidden Agent", nativeValues("v1"));
  const first = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const second = await fixture.seedActiveAgentRevision(namespace.id, agent.id, first.revision.id);
  denyRevisionRead(fixture, namespace, second.revision);
  const stopped = await fixture.request(
    "POST",
    `/namespaces/${namespace.id}/agents/${agent.id}/stop`,
  );
  assert.equal(stopped.status, 202);
  const stoppedData = agentState(stopped.data);
  assert.equal(stoppedData.activeRevisionId, second.revision.id);
  const { page } = await newPage(t, fixture);
  await routeDeploymentStatus(page, fixture, namespace, agent, first.revision, "succeeded");

  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const stopRegion = page.getByRole("region", { name: "Stop Agent", exact: true });
  await stopRegion.getByText("Requested runtime state", { exact: true }).waitFor();
  await stopRegion.getByText("A newer version you cannot read", { exact: true }).waitFor();
  assert.equal(await stopRegion.getByText(/rev_/).count(), 0);
});

test("Agent detail says an Agent's versions are hidden, not missing, when none is readable", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Unreadable versions");
  const agent = await fixture.createAgent(namespace.id, "Hidden history", nativeValues("v1"));
  const first = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  denyRevisionRead(fixture, namespace, first.revision);
  const { page } = await newPage(t, fixture);

  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByRole("heading", { name: "Hidden history" }).waitFor();
  await page
    .getByText(
      `No readable versions. This Agent has versions your access does not include. ${askForGrant("AgentRevision read on them")}`,
    )
    .waitFor();
  assert.equal(
    await page.getByText(/Creating an Agent alone does not create a version/).count(),
    0,
  );

  // A first deploy still in flight has no active version, but the Agent is running.
  const pending = await fixture.createAgent(namespace.id, "Pending history", nativeValues("v1"));
  denyRevisionRead(fixture, namespace, await fixture.deployAgent(namespace.id, pending.id));
  await page.goto(detailUrl(fixture, namespace.id, pending.id, "draft", "configuration").href);
  await page.getByRole("heading", { name: "Pending history" }).waitFor();
  await page.getByText(/^No readable versions\. This Agent has versions your access/).waitFor();
  // Agent operate and AgentRevision read are separate grants. This reader may stop the Agent but
  // cannot read the deploying version, so Stop stays on the page and the Agents list: the API
  // answers if nothing runs. Its dialog cannot say which, so it names both outcomes instead of
  // describing a gateway that may not exist (finding D691).
  const stop = stopAgentButton(page);
  await waitForEnabled(stop);
  await stop.click();
  let dialog = page.getByRole("dialog", { name: "Stop this Agent?" });
  await dialog.getByText("Agent: Pending history", { exact: true }).waitFor();
  await expectConfirmationAgentId(dialog, pending.id);
  await dialog.getByText(STOP_UNKNOWN_DEPLOYMENT_CONFIRMATION, { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.goto(new URL(`/console/agents?namespace=${namespace.id}`, page.url()).href);
  const row = page.getByRole("row").filter({ hasText: "Pending history" });
  await row.getByText("No visible deployments", { exact: true }).waitFor();
  const rowStop = row.getByRole("button", { name: "Stop Pending history", exact: true });
  await waitForEnabled(rowStop);
  await rowStop.click();
  dialog = page.getByRole("dialog", { name: "Stop Pending history?" });
  await dialog.getByText(STOP_UNKNOWN_DEPLOYMENT_CONFIRMATION, { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "hidden" });

  // A never-deployed Agent keeps the creation hint.
  const fresh = await fixture.createAgent(namespace.id, "No history", nativeValues("v1"));
  await page.goto(detailUrl(fixture, namespace.id, fresh.id, "draft", "configuration").href);
  await page.getByRole("heading", { name: "No history" }).waitFor();
  await page
    .getByText(
      "No readable versions. Creating an Agent alone does not create a version; if this Agent was deployed before, your access does not include its versions.",
    )
    .waitFor();
});

test("Agent detail reports a failed dedicated replacement as probably not serving", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Failed replacement");
  const agent = await fixture.createAgent(
    namespace.id,
    "Dedicated Agent",
    nativeValues("v1", { harnessId: "codex" }),
    { executionMode: "dedicated" },
  );
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const replacement = await fixture.deployAgent(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  await routeDeploymentStatus(
    page,
    fixture,
    namespace,
    agent,
    replacement,
    "failed",
    authenticationFailure,
  );

  const url = detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration");
  await login(page, fixture, url);
  await waitForChosenVersion(page, 1);
  const summary = page.locator(".agent-current-summary");
  await summary.getByText("May be offline", { exact: true }).waitFor();
  await page
    .getByText(
      /v2 did not deploy successfully \(RUNTIME_AUTHENTICATION_FAILED\)\. v1 is still selected, but its runtime was probably stopped/,
    )
    .waitFor();
});

// Embedded activation selects the new version before its gateway is ready, so a failed
// embedded redeploy leaves the failed version selected and nothing else serving (D225).
test("Agent detail reports a failed selected version as probably not serving", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Failed selection");
  const agent = await fixture.createAgent(namespace.id, "Embedded Agent", nativeValues("v1"));
  const first = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const selected = await fixture.seedActiveAgentRevision(namespace.id, agent.id, first.revision.id);
  const { page } = await newPage(t, fixture);
  await routeDeploymentStatus(
    page,
    fixture,
    namespace,
    agent,
    selected.revision,
    "failed",
    persistedDeploymentError("RUNTIME_MODEL_PROBE_TIMEOUT"),
  );

  const url = detailUrl(fixture, namespace.id, agent.id, selected.revision.id, "configuration");
  await login(page, fixture, url);
  await waitForChosenVersion(page, 2);
  const summary = page.locator(".agent-current-summary");
  await summary.getByText("May be offline", { exact: true }).waitFor();
  await page
    .getByText(
      /v2 is still selected, but its runtime replaced the previous version before deployment finished/,
    )
    .waitFor();
  // The warning is the whole answer: no note says that nothing checked serving (finding 2367).
  const liveServingNote = summary
    .locator(".stat")
    .filter({ hasText: "Live serving" })
    .locator(".stat-help");
  assert.equal(await liveServingNote.textContent(), "");
});

// A startup model check that failed or timed out, or a Gateway that refused its own
// CLI, is not a rejected credential, so its next step points at the Configuration and the failed version's Logs, not at Credentials.
// OpenClaw reports an unreachable provider (refused connection, DNS failure) as a timeout and
// Codex as a failure, so each text names the harness it applies to.
// The API's message carries the next step, so occ and HTTP clients get it too (finding 1393);
// the console shows that message once and adds only the link to the page that holds the fix.
test("Deployment activity guides a failed model check or an unauthorized gateway cli", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Model check");
  const { page } = await newPage(t, fixture);
  const probeNextStep =
    /^The startup model check failed\. No credential rejection was reported\..*rate limits and account\. With Codex, check that the provider is reachable\. After the fix, someone with deploy access can deploy a new version\.$/;
  const cases: {
    error: DeploymentError | null;
    nextStep: RegExp;
    cause?: string;
    recoveryMessage?: string;
  }[] = [
    {
      error: persistedDeploymentError("RUNTIME_MODEL_PROBE_FAILED", {
        runtimeFailure: {
          component: "gateway",
          check: "model-probe",
          checkedAt: "2026-10-03T08:00:00.000Z",
          code: "MODEL_PROBE_FAILED",
          cause: { kind: "PROBE_STATUS", detail: "rate_limit" },
        },
      }),
      nextStep: probeNextStep,
      // The runtime's classified cause names why this check failed.
      cause:
        "The model provider rejected the request: rate or usage limit reached (rate_limit). Wait for the provider's limit to reset or use an account with remaining quota.",
    },
    {
      error: persistedDeploymentError("RUNTIME_MODEL_PROBE_FAILED", {
        runtimeFailure: {
          component: "agent",
          check: "model-probe",
          checkedAt: "2026-10-03T08:00:00.000Z",
          code: "MODEL_PROBE_FAILED",
          cause: { kind: "PROBE_STATUS", detail: "model_not_found" },
        },
      }),
      nextStep: probeNextStep,
      cause: "The model provider check reported a failure (model_not_found)",
      // The banner reads the failed version, even when the operator is viewing the draft.
      recoveryMessage:
        "Model openai/gpt-4.1 is unavailable with this credential (model_not_found). Choose a model this account can use in Configuration, then redeploy this Agent.",
    },
    {
      // A cause without its own text keeps the kind label and the detail token.
      error: persistedDeploymentError("RUNTIME_MODEL_PROBE_FAILED", {
        runtimeFailure: {
          component: "agent",
          check: "model-probe",
          checkedAt: "2026-10-03T08:00:00.000Z",
          code: "MODEL_PROBE_FAILED",
          cause: { kind: "PROBE_STATUS", detail: "error-event" },
        },
      }),
      nextStep: probeNextStep,
      cause: "The model provider check reported a failure (error-event)",
    },
    {
      // A billing refusal has its own provider text, as a rate limit does.
      error: persistedDeploymentError("RUNTIME_MODEL_PROBE_FAILED", {
        runtimeFailure: {
          component: "agent",
          check: "model-probe",
          checkedAt: "2026-10-03T08:00:00.000Z",
          code: "MODEL_PROBE_FAILED",
          cause: { kind: "PROBE_STATUS", detail: "billing" },
        },
      }),
      nextStep: probeNextStep,
      cause:
        "The model provider rejected the request: billing or credit problem (billing). Check the provider account's plan and credits.",
    },
    // Finding 1600: a Codex check retried once ends its detail -attempt2. The advice
    // follows the token without the suffix, and the text says the retry also failed.
    ...(
      [
        [
          "rate_limit-attempt2",
          "The model provider rejected the request: rate or usage limit reached (rate_limit). Wait for the provider's limit to reset or use an account with remaining quota. The check was retried once and failed again.",
        ],
        [
          "turn-failed-attempt2",
          "The model provider check reported a failure (turn-failed). The check was retried once and failed again.",
        ],
      ] as const
    ).map(([detail, cause]) => ({
      error: persistedDeploymentError("RUNTIME_MODEL_PROBE_FAILED", {
        runtimeFailure: {
          component: "agent",
          check: "model-probe",
          checkedAt: "2026-10-03T08:00:00.000Z",
          code: "MODEL_PROBE_FAILED",
          cause: { kind: "PROBE_STATUS", detail },
        },
      }),
      nextStep: probeNextStep,
      cause,
    })),
    {
      error: persistedDeploymentError("RUNTIME_MODEL_PROBE_TIMEOUT"),
      nextStep:
        /^The startup model check got no reply from the provider in time\. With OpenClaw this includes an unreachable provider \(refused connection or unknown host\)\..* then deploy a new version\.$/,
    },
    {
      // The Configuration holds the fix (Enable gateway password access), not Credentials.
      error: persistedDeploymentError("AGENT_GATEWAY_UNAUTHORIZED"),
      nextStep: /\(Enable gateway password access\), then deploy again\.$/,
    },
  ];
  for (const [index, { error, nextStep, cause, recoveryMessage }] of cases.entries()) {
    const agent = await fixture.createAgent(namespace.id, `Agent ${index}`, nativeValues("v1"));
    const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
    await routeDeploymentStatus(page, fixture, namespace, agent, revision, "failed", error);

    const url = detailUrl(fixture, namespace.id, agent.id, "draft", "configuration");
    if (index === 0) {
      await login(page, fixture, url);
    } else {
      await page.goto(url.href);
    }
    assert.ok(error);
    assert.match(error.message, nextStep);
    const activity = await openFailureDetails(page);
    await activity.getByText(`${error.code}: ${error.message}`, { exact: true }).waitFor();
    const recovery = page.getByRole("region", { name: "Deployment needs attention" });
    if (recoveryMessage) {
      await recovery.getByText(recoveryMessage, { exact: false }).waitFor();
      assert.equal(
        await recovery.getByRole("link").first().textContent(),
        "Open Configuration draft",
      );
    } else if (error.code === "RUNTIME_MODEL_PROBE_FAILED") {
      await recovery.getByText(error.message, { exact: false }).waitFor();
    }
    // A failed or timed-out model check leads as one; a refused gateway CLI does not.
    const lead = error.code.startsWith("RUNTIME_MODEL_PROBE_")
      ? "v1 failed its startup model check"
      : "v1 did not deploy successfully";
    assert.ok(
      requiredText(await recovery.locator(".status-body").textContent()).startsWith(
        `${lead} (${error.code}). `,
      ),
      error.code,
    );
    assert.equal(
      await activity.getByText("Cause", { exact: true }).count(),
      cause === undefined ? 0 : 1,
    );
    if (cause !== undefined) {
      await activity.getByText(cause, { exact: true }).waitFor();
    }
    assert.match(
      requiredText(
        await recovery
          .getByRole("link", { name: "Open Configuration draft", exact: true })
          .getAttribute("href"),
      ),
      new RegExp(`agents/${agent.id}\\?revision=draft&tab=configuration`),
    );
    assert.match(
      requiredText(await recovery.getByRole("link", { name: "Open v1 Logs" }).getAttribute("href")),
      new RegExp(`revision=${revision.id}&tab=logs`),
    );
    assert.equal(await recovery.getByRole("link", { name: "Open Credentials" }).count(), 0);
  }
});

test("Agent detail keeps an embedded Agent's failed redeploy separate from serving", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Embedded redeploy");
  const agent = await fixture.createAgent(namespace.id, "Embedded Agent", nativeValues("v1"));
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const replacement = await fixture.deployAgent(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  await routeDeploymentStatus(
    page,
    fixture,
    namespace,
    agent,
    replacement,
    "failed",
    authenticationFailure,
  );

  const url = detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration");
  await login(page, fixture, url);
  const summary = page.getByRole("region", { name: "Agent state at a glance" });
  await summary.getByText("v2 · Failed").waitFor();
  await summary.getByText("Not verified", { exact: true }).waitFor();
  assert.equal(await page.getByText("May be offline", { exact: true }).count(), 0);
});

// The API records a deployment ended by REVISION_SUPERSEDED (a newer version took over first,
// finding 1353) or REVISION_STOPPED (its owner stopped the Agent, finding 1375) as failed, but the
// version did not fail, so the console shows a neutral outcome. A reader who cannot read the newer
// version learns nothing about it. A real failure on the same record still renders red, and so does
// REPOSITORY_REVISION_STOPPED: the repository credential worker also records it when the Namespace
// is not ready. Its REPOSITORY_REVISION_SUPERSEDED is neutral.
const neutralDeployments = [
  {
    agent: "Superseded Agent",
    outcome: "superseded",
    error: {
      code: "REVISION_SUPERSEDED",
      message: "Deployment was superseded by a newer revision.",
    },
    note: "Superseded by a newer version.",
    summaryNote: "Superseded by a newer version.",
    explanation: (code: string) =>
      `Superseded by a newer version before this one became current (${code}). This version did not fail; no action is needed.`,
    stages: [
      "Deployment work stopped because a newer version superseded this one.",
      "Not needed: this version did not become current.",
    ],
    failure: authenticationFailure,
    alsoNeutral: "REPOSITORY_REVISION_SUPERSEDED",
    newerHidden: true,
  },
  {
    agent: "Stopped Agent",
    outcome: "stopped",
    error: {
      code: "REVISION_STOPPED",
      message: "Deployment ended because the Agent was stopped.",
    },
    note: "Stopped before it finished.",
    summaryNote: "Stopped before it finished. Deploy a new version when you want it running.",
    explanation: (code: string) =>
      `The Agent was stopped before this deployment finished (${code}). This version did not fail; deploy a new version when you want it running.`,
    stages: [
      "Deployment work ended because the Agent was stopped.",
      "Not recorded: the Agent was stopped first. Deploy a new version when you want it running.",
    ],
    failure: {
      code: "REPOSITORY_REVISION_STOPPED",
      message:
        "Deployment ended because the Agent was stopped or its Namespace is no longer ready. To run the Agent, deploy again once its Namespace is ready.",
    },
  },
];

test("Agent detail and list show superseded and stopped deployments as neutral, not failed", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Neutral deploys");
  const { page } = await newPage(t, fixture);
  // Each Agent's recorded deployment error and detail page, by Agent name.
  const errors = new Map<string, DeploymentError>();
  const urls = new Map<string, URL>();
  for (const c of neutralDeployments) {
    const agent = await fixture.createAgent(namespace.id, c.agent, nativeValues("v1"));
    const first = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
    if (c.newerHidden) {
      const newer = await fixture.seedActiveAgentRevision(
        namespace.id,
        agent.id,
        first.revision.id,
      );
      denyRevisionRead(fixture, namespace, newer.revision);
    }
    errors.set(c.agent, c.error);
    urls.set(
      c.agent,
      detailUrl(fixture, namespace.id, agent.id, first.revision.id, "configuration"),
    );
    const deployment = deploymentRecordUrl(fixture, namespace.id, agent.id, first.revision.id);
    await page.route(deployment, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: deploymentBody(
          namespace.id,
          agent.id,
          first.revision.id,
          "failed",
          errors.get(c.agent),
        ),
      }),
    );
    await page.route(`${deployment}/diagnostics`, (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          data: {
            revisionId: first.revision.id,
            observedAt: "2026-10-14T16:00:01.000Z",
            checks: [
              {
                component: "gateway",
                check: "connectivity",
                state: "unknown",
                checkedAt: "2026-10-14T16:00:00.000Z",
                code: "UNAVAILABLE",
              },
            ],
          },
          meta: { requestId: "req_test_neutral_diagnostics" },
        }),
      }),
    );
  }

  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  for (const c of neutralDeployments) {
    const row = page.getByRole("row").filter({ hasText: c.agent });
    await row
      .getByRole("link", { name: `v1 · ${c.outcome.charAt(0).toUpperCase()}${c.outcome.slice(1)}` })
      .waitFor();
    await row.getByText(c.note, { exact: true }).waitFor();
    assert.equal(await row.getByText(/failed|Deployment (was|ended)/).count(), 0);
  }

  const summary = page.locator(".agent-current-summary");
  const activity = page.locator(".deployment-status");
  const record = page.locator(".version-deployment-record");
  const statusLine = page.locator(".agent-status-line");
  const outcome = page.locator(
    ".agent-current-summary, .deployment-status, .version-deployment-record",
  );
  const absent = /\bv2\b|failed|Live serving is unverified|check the recorded error/i;
  // After a refresh from a failure, the hidden status line keeps its old text, so its text is
  // checked only when the page first renders the neutral record.
  const expectNeutral = async (
    c: (typeof neutralDeployments)[number],
    code: string,
    checkStatusLineText = true,
  ) => {
    const label = `${c.outcome.charAt(0).toUpperCase()}${c.outcome.slice(1)}`;
    await summary.getByText(`v1 · ${label}`, { exact: true }).waitFor();
    await summary.getByText(c.summaryNote, { exact: true }).waitFor();
    await summary.getByText("Not verified", { exact: true }).waitFor();
    await expectDeploymentOutcome(page, label);
    await activity.getByText(c.explanation(code)).waitFor();
    for (const stage of c.stages) {
      await activity.getByText(stage, { exact: true }).waitFor();
    }
    assert.equal(await activity.locator(`.deployment-step-${c.outcome}`).count(), 2);
    assert.equal(await activity.locator(".deployment-step-failed").count(), 0);
    assert.equal(await activity.getByRole("alert").count(), 0);
    await expectVersionRecord(page, label);
    await record.getByText(c.explanation(code), { exact: true }).waitFor();
    // No failure banner, no suspected outage, and nothing names the newer version, which this
    // reader cannot read.
    assert.equal(await statusLine.isVisible(), false);
    assert.equal(
      await page.getByRole("region", { name: "Deployment needs attention" }).isVisible(),
      false,
    );
    assert.equal(await page.getByText("May be offline", { exact: true }).count(), 0);
    assert.equal(await outcome.getByText(absent).count(), 0);
    if (checkStatusLineText) {
      assert.equal(await statusLine.getByText(absent).count(), 0);
    }
  };
  for (const c of neutralDeployments) {
    const url = urls.get(c.agent);
    assert.ok(url);
    await page.goto(url.href);
    await waitForChosenVersion(page, 1);
    await expectNeutral(c, c.error.code);
    // A neutral record is not a failure, so the version's notice does not call it failed. The
    // superseded v1 is not current (the hidden v2 is), so its notice names how it ended.
    await page.getByRole("tab", { name: "Configuration", exact: true }).click();
    assert.equal(
      requiredText(await page.locator(".version-selection-notice").textContent()).split(" ·")[0],
      c.newerHidden ? "Superseded version" : "Current version",
    );
    // Diagnostics do not ask the reader to resolve a neutral record first.
    await showDeploymentTab(page);
    const observations = page.locator(".version-diagnostics");
    await observations.getByRole("button", { name: "Run diagnostics for this version" }).click();
    await observations
      .getByText(/Check this version's recorded outcome and its Logs tab/)
      .waitFor();
    assert.equal(await observations.getByText(diagnosticsRecordedFailure(c.error.code)).count(), 0);

    errors.set(c.agent, c.failure);
    await activity.getByRole("button", { name: "Refresh deployment" }).click();
    await summary.getByText("v1 · Failed", { exact: true }).waitFor();
    if (!c.newerHidden) {
      await openFailureDetails(page);
    }
    await expectDeploymentOutcome(page, "Failed", { folded: false });
    await activity.getByText(`${c.failure.code}: ${c.failure.message}`).waitFor();
    assert.equal(await activity.locator(".deployment-step-failed").count(), 1);
    assert.equal(await activity.locator(`.deployment-step-${c.outcome}`).count(), 0);
    if (c.newerHidden) {
      // The current version is hidden and may be newer, so the failure raises no recovery
      // (finding 1458).
      await statusLine
        .getByText(/cannot tell whether the failed v1 deployment affects it\./)
        .waitFor();
      assert.equal(
        await page.getByRole("region", { name: "Deployment needs attention" }).isVisible(),
        false,
      );
    } else {
      await page.getByRole("link", { name: "Open v1 Logs" }).waitFor();
    }

    if (c.alsoNeutral) {
      errors.set(c.agent, { ...c.error, code: c.alsoNeutral });
      await activity.getByRole("button", { name: "Refresh deployment" }).click();
      await expectNeutral(c, c.alsoNeutral, false);
    }
  }
});

test("Agent detail reads the selected version's deployment record once on load", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Single record read");
  const agent = await fixture.createAgent(namespace.id, "Single read Agent", nativeValues("v1"));
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  let recordReads = 0;
  let failFirst = false;
  const recovery = Promise.withResolvers<void>();
  t.after(() => recovery.resolve());
  await page.route(
    deploymentRecordUrl(fixture, namespace.id, agent.id, revision.id),
    async (route) => {
      recordReads += 1;
      if (failFirst && recordReads === 1) {
        return route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again."));
      }
      if (failFirst) {
        await recovery.promise;
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: deploymentBody(namespace.id, agent.id, revision.id, "succeeded"),
      });
    },
  );
  await trackSettledFetches(page);
  const url = detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration");
  await login(page, fixture, url);
  await page.getByText("v1 · Completed", { exact: true }).waitFor();
  await expectVersionRecord(page, "Completed");
  await waitForIdleFetches(page);
  // Deployment activity and the version's record panel show the same record.
  assert.equal(recordReads, 1);

  // When the shared read fails, the selected panel recovers the same record for both panels.
  recordReads = 0;
  failFirst = true;
  await page.reload();
  await expectDeploymentOutcome(page, "Unavailable");
  recovery.resolve();
  await expectVersionRecord(page, "Completed");
  await expectDeploymentOutcome(page, "Completed");
  await waitForIdleFetches(page);
  assert.equal(recordReads, 2);
});

test("Agent detail does not move shown sections when Deployment activity first settles", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Steady detail", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Steady detail Agent", nativeValues("v1"));
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  const { page } = await newPage(t, fixture);
  const record = await holdRequests(
    t,
    page,
    deploymentRecordUrl(fixture, namespace.id, agent.id, revision.id),
    {
      fulfill: {
        status: 200,
        contentType: "application/json",
        body: deploymentBody(namespace.id, agent.id, revision.id, "succeeded"),
      },
    },
  );
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  await page.getByRole("link", { name: "Steady detail Agent" }).waitFor();
  // A paused clock keeps the reveal waiting for the read instead of FIRST_ACTIVITY_WAIT_MS.
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
  await page.addInitScript(recordLayoutShifts);
  // A full load, so no recent input excuses a shift.
  await page.goto(detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration").href);
  // The Agent page renders hidden behind the startup status until its overview reveals
  // (finding 1537). Its header (← Agents among it) comes with the reveal, so wait on the page.
  await page.locator(".agent-detail-pending").waitFor({ state: "attached" });
  // The version's own reads finish while Deployment activity's first read is still held.
  await page
    .locator(".agent-version-heading", { hasText: "Version v1" })
    .waitFor({ state: "attached" });
  assert.equal(await page.locator(".agent-detail-pending").count(), 1);
  assert.equal(await page.locator(".agent-version-layout").isVisible(), false);
  // Paint what is shown, with its fonts. The load up to here (startup status, shell, Agent heading)
  // must not shift either; then measure the first read settling on its own.
  await page.evaluate(() => globalThis.document.fonts.ready);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const { shift: loadShift, shifts: loadShifts } = await takeLayoutShifts(page);
  assert.ok(loadShift < 0.01, `load shift ${loadShift}: ${JSON.stringify(loadShifts)}`);

  record.release();
  await page.getByText("v1 · Completed", { exact: true }).waitFor();
  await page.locator(".agent-version-layout").waitFor();
  await new Promise((resolve) => setTimeout(resolve, 300));
  const { shift, shifts } = await takeLayoutShifts(page);
  assert.ok(shift < 0.01, `layout shift ${shift}: ${JSON.stringify(shifts)}`);
});

const listUrl = (namespaceId: string) => `/console/agents?namespace=${namespaceId}`;

for (const width of [1440, 390]) {
  test(`Agent row content opens its detail at ${width}px and Back restores the list`, async (t) => {
    const { fixture, namespace } = await createReadyConsoleNamespace(t, `Row navigation ${width}`);
    const agent = await fixture.createAgent(namespace.id, "Clickable Agent", nativeValues("row"));
    const { page } = await newPage(t, fixture);
    await page.setViewportSize({ width, height: 900 });
    await login(page, fixture, listUrl(namespace.id));
    const row = page.getByRole("row").filter({ hasText: agent.name });
    const name = row.getByRole("link", { name: agent.name, exact: true });
    await name.waitFor();
    const destination = await name.getAttribute("href");

    // Non-link cells, nested text and padding all follow the same route as the name.
    // Returning after each click also detects an accidental second navigation entry.
    for (const target of [
      row.locator('[data-label="Execution mode"]'),
      row.locator(".resource-id"),
      row.locator('[data-label="Created"]'),
    ]) {
      await target.click({ position: { x: 8, y: 8 } });
      await page.waitForURL((url) => `${url.pathname}${url.search}` === destination);
      await page.getByRole("heading", { name: agent.name, exact: true }).waitFor();
      await page.goBack();
      await name.waitFor();
      assert.equal(new URL(page.url()).pathname, "/console/agents");
    }
  });
}

test("Agents list row actions stop and delete an Agent through the real API", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Row actions", { ready: true });
  const running = await fixture.createAgent(namespace.id, "Running Agent", nativeValues("run"));
  const active = await fixture.seedActiveAgentRevision(namespace.id, running.id);
  const draft = await fixture.createAgent(namespace.id, "Draft Agent", nativeValues("draft"));
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);

  await login(page, fixture, listUrl(namespace.id));
  const runningRow = page.getByRole("row").filter({ hasText: "Running Agent" });
  const draftRow = page.getByRole("row").filter({ hasText: "Draft Agent" });
  const stop = runningRow.getByRole("button", { name: "Stop Running Agent" });
  const remove = runningRow.getByRole("button", { name: "Delete Running Agent" });
  await stop.waitFor();
  // A new Agent is created with a stopped requested state and no version, so like Agent detail
  // its row offers no Stop until a first deploy; Delete stays available.
  await draftRow.getByRole("button", { name: "Delete Draft Agent" }).waitFor();
  assert.equal(await draftRow.getByRole("button", { name: "Stop Draft Agent" }).count(), 0);
  await waitForEnabled(stop);
  // Only a stop with a selected version is labelled; a never-deployed draft reads "No current version".
  assert.equal(await draftRow.getByText("Stop requested", { exact: true }).count(), 0);
  assert.equal(await runningRow.getByText("Stop requested", { exact: true }).count(), 0);
  requests.length = 0;

  // Cancelling the confirmation sends nothing and returns focus to the row's icon.
  await stop.click();
  let dialog = page.getByRole("dialog", { name: "Stop Running Agent?" });
  await expectConfirmationAgentId(dialog, running.id);
  assert.equal(await dialog.getByText(draft.id, { exact: true }).count(), 0);
  await dialog
    .getByText(/Configuration, versions, Credentials, and workspace data are retained/)
    .waitFor();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await stop.evaluate((node) => node.ownerDocument.activeElement === node), true);
  assert.deepEqual(nonAuthWriteRequests(requests), []);

  // In a narrow window above the phone layout (where rows stack), the table scrolls sideways to
  // reach Actions. Accepting a row action redraws the table, which must keep that position
  // instead of jumping back to the names.
  await page.setViewportSize({ width: 800, height: 844 });
  const scrolledLeft = await page.evaluate(() => {
    const scroller = globalThis.document.querySelector(".table-scroll");
    if (!scroller) {
      throw new Error("Missing table scroller");
    }
    scroller.scrollLeft = scroller.scrollWidth;
    return scroller.scrollLeft;
  });
  assert.ok(scrolledLeft > 0, "the narrow table should scroll horizontally");
  await stop.click();
  dialog = page.getByRole("dialog", { name: "Stop Running Agent?" });
  const stopResponse = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents/${running.id}/stop` &&
      response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "Stop Agent" }).click();
  assert.equal((await stopResponse).status(), 202);
  await page.getByRole("status").getByText("Stop requested for Running Agent.").waitFor();
  await runningRow.getByText("Stop requested", { exact: true }).waitFor();
  assert.equal(await stop.isDisabled(), true);
  // Stop is unavailable now, with the badge as its reason, so it stays focusable and focus stays
  // on it (finding 2926); keeping focus there must not scroll the table either.
  await page.waitForFunction(() => {
    const focused = globalThis.document.activeElement;
    return (
      focused?.getAttribute("aria-label") === "Stop Running Agent" &&
      focused.getAttribute("aria-disabled") === "true"
    );
  });
  assert.equal(await accessibleDescription(stop), "Stop requested");
  assert.equal(
    await page.evaluate(() => {
      const scroller = globalThis.document.querySelector(".table-scroll");
      if (!scroller) {
        throw new Error("Missing table scroller");
      }
      return scroller.scrollLeft;
    }),
    scrolledLeft,
  );
  // The list stays in place: stopping from a row does not open the Agent.
  assert.equal(new URL(page.url()).pathname, "/console/agents");
  assert.equal(agentStopRequests(requests, namespace.id, running.id).length, 1);
  // Stop records only the requested state; the selected version is kept for the worker.
  const stopped = await fixture.request("GET", `/namespaces/${namespace.id}/agents/${running.id}`);
  const stoppedData = agentState(stopped.data);
  assert.equal(stoppedData.desiredRuntimeState, "stopped");
  assert.equal(stoppedData.activeRevisionId, active.revision.id);

  // Deletion names the kept Configuration and model Credential Source, then queues cleanup.
  await remove.click();
  dialog = page.getByRole("dialog", { name: "Delete Running Agent?" });
  await expectConfirmationAgentId(dialog, running.id);
  assert.equal(await dialog.getByText(draft.id, { exact: true }).count(), 0);
  await dialog
    .getByText("The Configuration and model Credential Source stay in this Namespace.")
    .waitFor();
  const cli = `occ --namespace ${namespace.id}`;
  const configuration = dialog.getByText(`${cli} configuration delete ${running.configurationId}`);
  assert.equal(await configuration.isVisible(), false);
  await dialog.getByText("View separate cleanup commands").click();
  await configuration.waitFor();
  assert.ok(running.harnessAuth?.method === "credential_source");
  await dialog
    .getByText(`${cli} credential-source delete ${running.harnessAuth.sourceId}`)
    .waitFor();
  const deleteResponse = page.waitForResponse(
    (response) =>
      response.url() === `${fixture.origin}/namespaces/${namespace.id}/agents/${running.id}` &&
      response.request().method() === "DELETE",
  );
  await dialog.getByRole("button", { name: "Permanently delete Agent" }).click();
  assert.equal((await deleteResponse).status(), 202);
  await page.getByRole("status").getByText("Deletion requested for Running Agent.").waitFor();
  await runningRow.getByText("Deleting", { exact: true }).waitFor();
  assert.equal(await remove.isDisabled(), true);
  assert.equal(await stop.isDisabled(), true);
  assert.equal(agentDeleteRequests(requests, namespace.id, running.id).length, 1);
  const deleting = await fixture.request("GET", `/namespaces/${namespace.id}/agents/${running.id}`);
  assert.equal(agentState(deleting.data).status, "deleting");

  // Each row acts on its own Agent: the other one stays active and deletable.
  const untouched = await fixture.request("GET", `/namespaces/${namespace.id}/agents/${draft.id}`);
  assert.equal(agentState(untouched.data).status, "active");
  assert.equal(
    await draftRow.getByRole("button", { name: "Delete Draft Agent" }).isDisabled(),
    false,
  );
});

for (const action of ["Stop", "Delete"]) {
  test(`Agents list cannot confirm ${action} from a response naming a different Agent`, async (t) => {
    const { fixture, namespace } = await createReadyConsoleNamespace(t, `Uncertain ${action}`);
    const target = await fixture.createAgent(
      namespace.id,
      "Selected Agent",
      nativeValues("target"),
    );
    await fixture.seedActiveAgentRevision(namespace.id, target.id);
    const other = await fixture.createAgent(namespace.id, "Other Agent", nativeValues("other"));
    const { page } = await newPage(t, fixture);
    await login(page, fixture, listUrl(namespace.id));
    const requests = apiRequests(page, fixture.origin);

    const stopping = action === "Stop";
    const agentPath = `/namespaces/${namespace.id}/agents/${target.id}`;
    const path = agentPath + (stopping ? "/stop" : "");
    const method = stopping ? "POST" : "DELETE";
    await page.route(
      `${fixture.origin}${path}`,
      async (route) => {
        // Let the real controller accept this write. Change only which Agent the reply identifies.
        const response = await route.fetch();
        assert.equal(response.status(), 202);
        const json: unknown = await response.json();
        assert.ok(typeof json === "object" && json !== null && "data" in json);
        const data = json.data;
        assert.ok(typeof data === "object" && data !== null);
        assert.ok("id" in data && "desiredRuntimeState" in data && "status" in data);
        assert.equal(data.id, target.id);
        assert.equal(
          stopping ? data.desiredRuntimeState : data.status,
          stopping ? "stopped" : "deleting",
        );
        const patched = { ...json, data: { ...data, id: other.id, name: other.name } };
        await route.fulfill({ response, json: patched });
      },
      { times: 1 },
    );

    const targetRow = page.getByRole("row").filter({ hasText: target.name });
    const invoke = targetRow.getByRole("button", { name: `${action} ${target.name}` });
    // A narrow window above the phone layout: the table scrolls sideways to reach Actions.
    await page.setViewportSize({ width: 800, height: 844 });
    await invoke.waitFor();
    const scrolledLeft = await page.evaluate(() => {
      const scroller = globalThis.document.querySelector(".table-scroll");
      if (!scroller) {
        throw new Error("Missing table scroller");
      }
      scroller.scrollLeft = scroller.scrollWidth;
      return scroller.scrollLeft;
    });
    assert.ok(scrolledLeft > 0, "the narrow table should scroll horizontally");
    await invoke.click();
    const dialog = page.getByRole("dialog", { name: `${action} ${target.name}?` });
    await dialog
      .getByRole("button", { name: stopping ? "Stop Agent" : "Permanently delete Agent" })
      .click();
    await dialog.waitFor({ state: "hidden" });

    const badge = stopping ? "Stop requested" : "Deleting";
    const otherRow = page.getByRole("row").filter({ hasText: other.name });
    assert.equal(
      await otherRow.getByText(badge, { exact: true }).count(),
      0,
      `the response for ${other.name} must not change that row`,
    );
    assert.equal(await invoke.isDisabled(), true);
    // The unknown outcome disables the icon natively (its reason is the alert above the table),
    // so focus falls back to the Agent's name, off-screen to the left, without scrolling the table.
    assert.equal(
      await invoke.evaluate((node) => {
        if (!(node instanceof HTMLButtonElement)) {
          throw new Error("Expected action button");
        }
        return node.disabled;
      }),
      true,
    );
    await page.waitForFunction(
      (name) => globalThis.document.activeElement?.textContent === name,
      target.name,
    );
    assert.equal(
      await page.evaluate(() => {
        const scroller = globalThis.document.querySelector(".table-scroll");
        if (!scroller) {
          throw new Error("Missing table scroller");
        }
        return scroller.scrollLeft;
      }),
      scrolledLeft,
    );
    await page
      .getByRole("alert")
      .getByText(
        `Outcome unknown. ${stopping ? "Stop" : "Deletion"} may have been accepted for ${target.name}. Select Refresh before trying again.`,
        { exact: true },
      )
      .waitFor();

    // Refresh recovers the actual outcome with a read, never another Stop or Delete.
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await targetRow.getByText(badge, { exact: true }).waitFor();
    assert.equal(await otherRow.getByText(badge, { exact: true }).count(), 0);
    assert.deepEqual(
      nonAuthWriteRequests(requests).map((r) => [r.method, r.path]),
      [[method, path]],
    );
  });
}

// A row's Stop and Delete have no form: a schema refusal does not ask to check entered values, a
// typed 409 shows the API's sentence, and a conflict the API does not explain keeps the list's own
// sentence (findings 2538, 2561).
test("Agents list row Stop and Delete show the API's 400 and 409 reasons", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Row refusals");
  const agent = await fixture.createAgent(namespace.id, "Refused Row", nativeValues("row"));
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const { page } = await newPage(t, fixture);
  let answer: Parameters<Route["fulfill"]>[0];
  await page.route(`${fixture.origin}${agentPath}/stop`, (route) => route.fulfill(answer));
  await page.route(`${fixture.origin}${agentPath}`, (route) =>
    route.request().method() === "DELETE" ? route.fulfill(answer) : route.fallback(),
  );
  await login(page, fixture, listUrl(namespace.id));
  const row = page.getByRole("row").filter({ hasText: "Refused Row" });
  const refresh = page.getByRole("button", { name: "Refresh", exact: true });
  for (const [kind, status, serverMessage, reason] of [
    ["stop", 400, "The request does not match the operation contract.", MALFORMED_REQUEST],
    [
      "stop",
      409,
      "The Agent lifecycle changed during stop.",
      "The Agent lifecycle changed during stop. Select Refresh before trying again.",
    ],
    [
      "delete",
      409,
      RESOURCE_CONFLICT,
      "Refused Row changed while the request was sent. Select Refresh before trying again.",
    ],
    ["delete", 400, "The request does not match the operation contract.", MALFORMED_REQUEST],
  ] as const) {
    answer = apiErrorResponse(
      status,
      status === 400 ? "INVALID_REQUEST" : "RESOURCE_CONFLICT",
      serverMessage,
    );
    const stopping = kind === "stop";
    await waitForEnabled(
      row.getByRole("button", { name: `${stopping ? "Stop" : "Delete"} Refused Row`, exact: true }),
    );
    await row
      .getByRole("button", { name: `${stopping ? "Stop" : "Delete"} Refused Row`, exact: true })
      .click();
    await page
      .getByRole("dialog", { name: `${stopping ? "Stop" : "Delete"} Refused Row?` })
      .getByRole("button", {
        name: stopping ? "Stop Agent" : "Permanently delete Agent",
        exact: true,
      })
      .click();
    await page
      .getByText(`Could not ${kind} Refused Row. ${reason}`, { exact: false })
      .first()
      .waitFor();
    assert.equal(await page.getByText(/entered values/).count(), 0);
    if (status === 409) {
      await refresh.click();
    }
  }
});

test("Agents list row actions explain missing access and still report a refused or uncertain write", async (t) => {
  const fixture = await createConsoleAppFixture(t, { provisionedPeople: ["row-reader"] });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Row denial", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Guarded Agent", nativeValues("guard"));
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const person = fixture.provisionedAccounts[0];
  assert.ok(person);
  const policyPath = `/namespaces/${namespace.id}/iam`;
  const bind = async (
    permissions: readonly Permission[],
    resourceKind: ResourceKind,
    resourceId: string,
  ) => {
    const role = await fixture.request("POST", `${policyPath}/roles`, { body: { permissions } });
    assert.equal(role.status, 201);
    const binding = await fixture.request("POST", `${policyPath}/access-bindings`, {
      body: {
        subjectKind: "identity",
        subjectId: person.principal.id,
        roleId: identifiedResource(role.data).id,
        resourceKind,
        resourceId,
      },
    });
    assert.equal(binding.status, 201);
    return identifiedResource(binding.data);
  };
  // A reader who can list and open the Agent but holds neither operate nor delete on it.
  await bind([{ action: "read", resourceKind: "namespace" }], "namespace", namespace.id);
  await bind([{ action: "read", resourceKind: "agent" }], "agent", agent.id);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const refresh = page.getByRole("button", { name: "Refresh", exact: true });
  // Neither natively disabled nor unavailable with its reason (aria-disabled, finding 2899).
  const stopEnabled = () =>
    page.waitForFunction(() => {
      const stop = globalThis.document.querySelector('[aria-label="Stop Guarded Agent"]');
      return (
        stop instanceof HTMLButtonElement &&
        stop.disabled === false &&
        stop.getAttribute("aria-disabled") !== "true"
      );
    });

  // Hold the first permission read so the reader can open Stop before the real answer arrives.
  const advice = await holdRequests(t, page, `${fixture.origin}${agentPath}/permissions`, {
    once: true,
  });

  await login(page, fixture, listUrl(namespace.id), person.credentials);
  const row = page.getByRole("row").filter({ hasText: "Guarded Agent" });
  const stop = row.getByRole("button", { name: "Stop Guarded Agent" });
  const remove = row.getByRole("button", { name: "Delete Guarded Agent" });

  // A refusal that arrives while the dialog is open disables confirmation and moves focus to
  // Cancel. The redraw replaced the icon that opened the dialog, so closing it must land focus
  // on the row's new Stop rather than dropping it to the page: Stop is unavailable with its
  // reason, so it stays focusable and says why (finding 2926).
  await stop.click();
  const dialog = page.getByRole("dialog", { name: "Stop Guarded Agent?" });
  await dialog.waitFor();
  advice.release();
  await dialog.getByText(AGENT_STOP_DENIED).waitFor();
  await expectConfirmationAgentId(dialog, agent.id);
  const confirm = dialog.getByRole("button", { name: "Stop Agent" });
  assert.equal(await confirm.isDisabled(), true);
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  assert.equal(await cancel.evaluate((node) => node.ownerDocument.activeElement === node), true);
  // The confirmation stays in the Tab order, described by the refusal, and sends nothing
  // (finding 2935).
  await expectReachableReason(page, confirm, AGENT_STOP_DENIED);
  await cancel.click();
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() => {
    const focused = globalThis.document.activeElement;
    return (
      focused?.getAttribute("aria-label") === "Stop Guarded Agent" &&
      focused.getAttribute("aria-disabled") === "true"
    );
  });

  // The Agent's real permission read reports neither action, so both icons are disabled with a
  // visible reason before any confirmation, and nothing is sent. The row's one line names the
  // grants; the whole reason, with who gives them, is its tooltip and the icons' description.
  const bothDenied = AGENT_STOP_AND_DELETE_DENIED;
  await row.getByText(bothDenied, { exact: true }).waitFor();
  const note = row.locator(".row-action-note");
  const line = note.locator("[aria-hidden=true]");
  assert.equal(await line.textContent(), "Needs operate and delete");
  // The reserved line fits the grant: it is not cut short with an ellipsis.
  assert.equal(
    await note.evaluate((node) => node.scrollWidth <= node.clientWidth),
    true,
    "the row's note line fits",
  );
  assert.equal(await note.getAttribute("title"), bothDenied);

  // On a narrow desktop the table scrolls to the icons. Their full descriptions
  // must stay inside the table even when the actions column is off screen.
  await page.setViewportSize({ width: 800, height: 844 });
  await row.getByRole("link", { name: "Guarded Agent", exact: true }).focus();
  assert.ok(
    await page.evaluate(
      () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth,
    ),
    "unavailable actions do not widen the page",
  );
  for (const action of [stop, remove]) {
    await expectReachableReason(page, action, bothDenied);
    assert.equal(await page.getByRole("dialog").count(), 0);
  }
  assert.ok(await page.locator(".table-scroll").evaluate((node) => node.scrollLeft > 0));
  assert.equal(await page.evaluate(() => globalThis.scrollX), 0);
  assert.deepEqual(nonAuthWriteRequests(requests), []);

  // An operate grant shows after Refresh: Stop becomes available while Delete stays explained.
  const operate = await bind([{ action: "operate", resourceKind: "agent" }], "agent", agent.id);
  await refresh.click();
  await row.getByText(AGENT_DELETE_DENIED, { exact: true }).waitFor();
  await stopEnabled();
  assert.equal(await remove.isDisabled(), true);

  // The read is advice, not authorization: once the grant is removed, the controller refuses the
  // confirmed write and the row reports that refusal without changing the Agent.
  const removed = await fixture.request("DELETE", `${policyPath}/access-bindings/${operate.id}`);
  assert.ok([200, 204].includes(removed.status), `binding removal answered ${removed.status}`);
  await stop.click();
  await page
    .getByRole("dialog", { name: "Stop Guarded Agent?" })
    .getByRole("button", { name: "Stop Agent" })
    .click();
  await page.getByRole("alert").getByText(stopRefused("Guarded Agent")).waitFor();
  assert.equal(agentStopRequests(requests, namespace.id, agent.id).length, 1);
  assert.equal(
    agentState((await fixture.request("GET", agentPath)).data).desiredRuntimeState,
    "running",
  );

  // A dropped connection leaves the outcome unknown, so the row refuses another write until
  // Refresh rereads the Agent; the console never resends the stop by itself.
  await bind([{ action: "operate", resourceKind: "agent" }], "agent", agent.id);
  await refresh.click();
  await stopEnabled();
  await page.route(`${fixture.origin}${agentPath}/stop`, (route) => route.abort("failed"), {
    times: 1,
  });
  await stop.click();
  await page
    .getByRole("dialog", { name: "Stop Guarded Agent?" })
    .getByRole("button", { name: "Stop Agent" })
    .click();
  await page
    .getByRole("alert")
    .getByText(
      "Outcome unknown. Stop may have been accepted for Guarded Agent. Select Refresh before trying again.",
    )
    .waitFor();
  assert.equal(await stop.isDisabled(), true);
  assert.equal(agentStopRequests(requests, namespace.id, agent.id).length, 2);
  await refresh.click();
  await page.getByRole("alert").waitFor({ state: "detached" });
  await stopEnabled();
  assert.equal(
    agentState((await fixture.request("GET", agentPath)).data).desiredRuntimeState,
    "running",
  );

  await stop.click();
  await page
    .getByRole("dialog", { name: "Stop Guarded Agent?" })
    .getByRole("button", { name: "Stop Agent" })
    .click();
  await row.getByText("Stop requested", { exact: true }).waitFor();
  assert.equal(
    agentState((await fixture.request("GET", agentPath)).data).desiredRuntimeState,
    "stopped",
  );
});

test("Agents list permission advice updates its own row without moving focus elsewhere", async (t) => {
  const fixture = await createConsoleAppFixture(t, { provisionedPeople: ["row-browser"] });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Row focus", { ready: true });
  const guarded = await fixture.createAgent(namespace.id, "Guarded Agent", nativeValues("guard"));
  await fixture.seedActiveAgentRevision(namespace.id, guarded.id);
  const other = await fixture.createAgent(namespace.id, "Other Agent", nativeValues("other"));
  await fixture.seedActiveAgentRevision(namespace.id, other.id);
  const person = fixture.provisionedAccounts[0];
  assert.ok(person);
  const policyPath = `/namespaces/${namespace.id}/iam`;
  const bind = async (
    permissions: readonly Permission[],
    resourceKind: ResourceKind,
    resourceId: string,
  ) => {
    const role = await fixture.request("POST", `${policyPath}/roles`, { body: { permissions } });
    assert.equal(role.status, 201);
    const binding = await fixture.request("POST", `${policyPath}/access-bindings`, {
      body: {
        subjectKind: "identity",
        subjectId: person.principal.id,
        roleId: identifiedResource(role.data).id,
        resourceKind,
        resourceId,
      },
    });
    assert.equal(binding.status, 201);
  };
  // A reader of both Agents with neither operate nor delete, so each permission read refuses.
  await bind([{ action: "read", resourceKind: "namespace" }], "namespace", namespace.id);
  await bind([{ action: "read", resourceKind: "agent" }], "agent", guarded.id);
  await bind([{ action: "read", resourceKind: "agent" }], "agent", other.id);
  const { page } = await newPage(t, fixture);
  const requests = apiRequests(page, fixture.origin);
  // Hold only Guarded Agent's permission read; its real answer is released on cue.
  const holdGuardedAdvice = async () =>
    (
      await holdRequests(
        t,
        page,
        `${fixture.origin}/namespaces/${namespace.id}/agents/${guarded.id}/permissions`,
        { once: true },
      )
    ).release;
  const guardedRow = page.getByRole("row").filter({ hasText: "Guarded Agent" });
  const otherRow = page.getByRole("row").filter({ hasText: "Other Agent" });

  // Someone browsing by keyboard sits on Other Agent's link when Guarded Agent's refusal
  // arrives. Guarded Agent's icons must update, and focus must stay where it was.
  let release = await holdGuardedAdvice();
  await login(page, fixture, listUrl(namespace.id), person.credentials);
  await otherRow.getByText(AGENT_STOP_AND_DELETE_DENIED, { exact: true }).waitFor();
  const otherLink = otherRow.getByRole("link", { name: "Other Agent" });
  await otherLink.focus();
  release();
  await guardedRow.getByText(AGENT_STOP_AND_DELETE_DENIED, { exact: true }).waitFor();
  assert.equal(
    await guardedRow.getByRole("button", { name: "Stop Guarded Agent" }).isDisabled(),
    true,
  );
  assert.equal(await otherLink.evaluate((node) => node.ownerDocument.activeElement === node), true);

  // When the focused icon is the one the refusal disables, focus stays on it: the refused icon is
  // still focusable, and its description says why (finding 2899).
  release = await holdGuardedAdvice();
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  const guardedStop = guardedRow.getByRole("button", { name: "Stop Guarded Agent" });
  // The rebuilt row's Stop, live until the held answer: the refused one before Refresh is
  // aria-disabled, not natively disabled (finding 2899).
  await page.waitForFunction(() => {
    const stop = globalThis.document.querySelector('[aria-label="Stop Guarded Agent"]');
    return (
      stop instanceof HTMLButtonElement &&
      stop.disabled === false &&
      stop.getAttribute("aria-disabled") !== "true"
    );
  });
  await guardedStop.focus();
  release();
  await guardedRow.getByText(AGENT_STOP_AND_DELETE_DENIED, { exact: true }).waitFor();
  await page.waitForFunction(() => {
    const focused = globalThis.document.activeElement;
    return (
      focused?.getAttribute("aria-label") === "Stop Guarded Agent" &&
      focused.getAttribute("aria-disabled") === "true"
    );
  });
  assert.equal(
    await guardedStop.evaluate((node) => node === globalThis.document.activeElement),
    true,
  );
  assert.ok((await accessibleDescription(guardedStop)).includes(AGENT_STOP_AND_DELETE_DENIED));
  assert.deepEqual(nonAuthWriteRequests(requests), []);
});
