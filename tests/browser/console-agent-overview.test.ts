import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { Check } from "typebox/value";
import { AgentDeploymentStatusSchema } from "../../packages/contracts/src/api/resources.ts";
import type { JSHandle, Locator, Page, Route } from "playwright";

import { OpenClawController } from "../../packages/occ/src/index.ts";
import {
  DEPLOYMENT_FAILURE_STEPS,
  deploymentFailureStep,
} from "../../packages/occ/src/deployment-failure-steps.ts";
import {
  AgentCallerPermissionsResponse,
  AgentProvisioningStatusSchema,
} from "../../packages/contracts/src/api/resources.ts";
import { apiErrorResponse } from "../helpers/api-error-response.ts";
import { createConsoleAppFixture, fileConsoleApp } from "../helpers/console-app.mjs";
import {
  createProviderSandboxDriver,
  createRuntimeLogComputeDriver,
} from "../helpers/runtime-logs.ts";
import {
  deploymentStatusResponse,
  persistedDeploymentError,
  routeFailedDeployment,
  AGENT_READ,
  apiRequests,
  writeRequests,
  asksBeforeUnload,
  consoleViewports,
  denyRevisionRead,
  detailUrl,
  fileBrowser,
  createSlackSourceConsoleFixture,
  holdRequests,
  inViewport,
  login,
  loginThroughForm,
  nativeValues,
  newPage,
  nextFrames,
  recordLayoutShifts,
  routeOneVersionPerPage,
  settledView,
  takeLayoutShifts,
  waitForChosenVersion,
  waitForCondition,
  waitForEnabled,
} from "./console-agents-browser-helpers.ts";

import {
  settledFetches,
  startedFetches,
  trackSettledFetches,
  waitForIdleFetches,
  waitForSettledFetches,
} from "./console-fetch-accounting.ts";
import {
  deploymentActivity,
  deploymentDetailsOpen,
  deploymentRecordUrl,
  expectDeploymentOutcome,
  expectVersionRecord,
  openDeploymentActivity,
  showDeploymentTab,
} from "./console-deployment-activity-helpers.ts";
import { responseTo } from "./console-action-helpers.ts";
import { createRuntimeAuthFixture } from "./console-agents-runtime-auth-fixture.ts";

import {
  CONFIGURATION_EDITS_PENDING,
  STOP_CANCELS_FIRST_DEPLOYMENT,
  STOP_CONFIRMATION,
  STOP_FIRST_DEPLOYMENT_CONFIRMATION,
  STOP_REQUESTED_FIRST_DEPLOYMENT,
  STOP_RUNNING_VERSION,
  STOP_UNKNOWN_DEPLOYMENT_CONFIRMATION,
  NO_TEST_REQUEST,
  VERSION_READ_DENIED_HEADING,
} from "../helpers/refusal-text.mjs";
import { LOG_TEXT_DENIED, NEW_VERSIONS_READ } from "../helpers/refusal-access.ts";
import { importConsoleModule } from "../helpers/console-browser-module.ts";
import { grantRole, liftRestriction, restrict } from "../helpers/iam-grants.ts";
import { openAdvancedSettings } from "./console-agents-ui-test-support.ts";

type DeploymentResponseOptions = Parameters<typeof deploymentStatusResponse>[1];

const versionChooser = (scope: Page | Locator) =>
  scope.getByLabel("Viewing version", { exact: true });
const versionOption = (scope: Page | Locator, n: number) =>
  versionChooser(scope).getByRole("option", { name: new RegExp(`^v${n}(?: ·|$)`) });

declare global {
  var deletionChanges: string[];
  var pollChanges: string[];
  var refreshDisabledChanges: (string | null)[];
}

async function requiredAnswer(answer: Promise<Parameters<Route["fulfill"]>[0]> | null) {
  assert.ok(answer);
  return answer;
}

// Narrow raw responses and domain-specific values at their usages.
function required<T>(value: T | null | undefined): T {
  assert.ok(value !== null && value !== undefined);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value));
  return value;
}

function records(value: unknown): Record<string, unknown>[] {
  assert.ok(Array.isArray(value));
  return value.map(record);
}

type Fixture = Awaited<ReturnType<typeof createConsoleAppFixture>>;
type Identified = { id: string };
type Revision = Awaited<ReturnType<Fixture["deployAgent"]>>;

// The Agent page's first screen while its reads settle and its polls run: loading cues, quiet
// polls, a steady layout, and failed-version recovery scoped to the caller.

// One Chromium for the file; each test still gets its own context.
const browser = fileBrowser();
// One app for the tests that pass no fixture options; each makes its own Namespace.
const overviewApp = fileConsoleApp();
async function readyNamespace(t: TestContext, name: string, options?: object) {
  const fixture =
    options === undefined ? await overviewApp(t) : await createConsoleAppFixture(t, options);
  if (options !== undefined) {
    await fixture.bootstrap();
  }
  const namespace = await fixture.createNamespace(name, { ready: true });
  return { fixture, namespace };
}

async function agentPage(
  t: TestContext,
  namespaceName: string,
  agentName: string,
  fixtureOptions?: object,
) {
  const { fixture, namespace } = await readyNamespace(t, namespaceName, fixtureOptions);
  const agent = await fixture.createAgent(namespace.id, agentName, nativeValues("v1"));
  const { page } = await newPage(t, fixture, { browser });
  return { fixture, namespace, agent, page };
}

test("an individual Agent keeps its fallback heading through a failed read and keyboard Retry", async (t) => {
  const { fixture, namespace, agent, page } = await agentPage(
    t,
    "Heading recovery",
    "Recovered Agent",
  );
  const agentUrl = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`;
  const waitForAgentRead = (): ReturnType<Page["waitForResponse"]> =>
    page.waitForResponse(
      (response) => response.url() === agentUrl && response.request().method() === "GET",
    );
  const requests = apiRequests(page, fixture.origin);
  // Hold only the exact Agent read; the Controller still handles session and Namespace access.
  const first = await holdRequests(t, page, agentUrl, {
    once: true,
    method: "GET",
    fulfill: apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Service unavailable."),
  });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await first.requested;
  const heading = page.getByRole("heading", { level: 1 });
  assert.equal(await heading.textContent(), "Agent details");
  assert.equal(await page.getByRole("heading", { name: agent.name, exact: true }).count(), 0);

  const failed = waitForAgentRead();
  first.release();
  assert.equal((await failed).status(), 503);
  await page.getByText("Request unavailable", { exact: true }).waitFor();
  assert.equal(await heading.textContent(), "Agent details");

  // Keyboard Retry must focus the neutral destination while waiting, then the real name.
  const retry = await holdRequests(t, page, agentUrl, { once: true, method: "GET" });
  await page.getByRole("button", { name: "Retry", exact: true }).focus();
  await page.keyboard.press("Enter");
  await retry.requested;
  await page.waitForFunction(() => globalThis.document.activeElement?.tagName === "H1");
  assert.equal(await heading.textContent(), "Agent details");
  const recovered = waitForAgentRead();
  retry.release();
  assert.equal((await recovered).status(), 200);
  await page.getByRole("heading", { level: 1, name: agent.name, exact: true }).waitFor();
  assert.equal(await heading.evaluate((node) => node.matches(":focus")), true);
  assert.deepEqual(
    writeRequests(requests).filter((request) => request.method !== "HEAD"),
    [],
  );
});

// A runtime log Compute Driver with the Agent runtime log API enabled.
function runtimeLogs(id?: string) {
  const computeDriver = createRuntimeLogComputeDriver(id === undefined ? {} : { id });
  assert.ok("state" in computeDriver);
  const state = record(computeDriver.state);
  assert.ok(Array.isArray(state.lines));
  return {
    computeDriver: Object.assign(computeDriver, { state }),
    agentRuntimeLogs: { enabled: true, cursorSecret: `console-logs-${randomUUID()}` },
  };
}

// The API's message for the model probe failure the recovery tests below record.
const PROBE_FAILED_MESSAGE = persistedDeploymentError("RUNTIME_MODEL_PROBE_FAILED").message;

function routeFailedRecord(
  page: Page,
  fixture: Fixture,
  namespace: Identified,
  agent: Identified,
  revision: Revision,
  code = "RUNTIME_MODEL_PROBE_FAILED",
) {
  return routeFailedDeployment(page, fixture, {
    namespaceId: namespace.id,
    agentId: agent.id,
    deploymentId: revision.id,
    code,
  });
}

// The in-memory fixture never runs deployment work, so its Versions list reports a deployment as
// queued at most. This lists `revision` as failed with `code`, as the API does once its record
// ended that way (finding 2422; postgres-agent-provisioning.test.ts and
// postgres-worker-agent-revision-lifecycle.test.ts list real stopped and superseded work).
async function routeFailedListing(
  page: Page,
  fixture: Fixture,
  namespace: Identified,
  agent: Identified,
  revision: Revision,
  code = "RUNTIME_MODEL_PROBE_FAILED",
) {
  const listPath = `/namespaces/${namespace.id}/agents/${agent.id}/revisions`;
  await page.route(
    (url) => url.origin === fixture.origin && url.pathname === listPath,
    async (route) => {
      const response = await route.fetch();
      const body = record(await response.json());
      for (const item of records(body.data ?? [])) {
        if (item.id === revision.id) {
          item.deploymentStatus = "failed";
          item.deploymentErrorCode = code;
        }
      }
      await route.fulfill({ response, json: body });
    },
  );
}

// The Agent summary showed "vN · Loading…" for a frame or more on every load while the newest
// version's deployment record was read (finding 1438). Its loading text now follows the 250 ms
// rule: it is hidden for the first 250 ms, so a read that settles sooner never shows it.
test("the Agent summary's loading text follows the 250 ms rule", async (t) => {
  const { FIRST_ACTIVITY_WAIT_MS } = await importConsoleModule("agents/detail.mjs");
  const { fixture, namespace, agent, page } = await agentPage(t, "Quiet summary", "Quiet Summary");
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  const record = await holdRequests(
    t,
    page,
    deploymentRecordUrl(fixture, namespace.id, agent.id, revision.id),
    {
      fulfill: deploymentStatusResponse(revision, { status: "succeeded" }),
    },
  );
  await page.clock.install();
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const summary = page.getByRole("region", { name: "Agent state at a glance" });
  const value = summary.locator(":scope > div:nth-child(2) > strong");
  await page.waitForFunction(() =>
    globalThis.document
      .querySelector('[aria-label="Agent state at a glance"] > div:nth-child(2) > strong')
      ?.textContent.startsWith("v1 · "),
  );
  // The held read keeps the page hidden until the overview's bounded wait runs out; run it out
  // rather than wait for it.
  await page.clock.fastForward(FIRST_ACTIVITY_WAIT_MS);
  // The version shows at once; only the loading word waits, hidden by a 250 ms animation.
  const delayed = (node: Element) =>
    [...node.querySelectorAll("*")].map((child) => {
      const style = globalThis.getComputedStyle(child);
      return {
        text: child.textContent,
        animation: `${style.animationName} ${style.animationDuration}`,
      };
    });
  assert.equal(await value.textContent(), "v1 · Loading…");
  assert.deepEqual(await value.evaluate(delayed), [
    { text: "Loading…", animation: "loading-delay 0.25s" },
  ]);
  const note = summary.locator(":scope > div:nth-child(2) > p");
  assert.deepEqual(await note.evaluate(delayed), [
    { text: "Reading recorded deployment status.", animation: "loading-delay 0.25s" },
  ]);

  record.release();
  await summary.getByText("v1 · Completed", { exact: true }).waitFor();
});

// While an Agent was deleting, every 3 s poll flipped "Refresh deletion status" to a disabled
// "Checking…", which dropped its focus, and rebuilt the role=status notice, which screen
// readers announced again (finding 1409). A poll now leaves both alone unless they change.
test("deletion status polls leave Refresh and the deletion notice untouched", async (t) => {
  const { DELETION_POLL_MS } = await importConsoleModule("agents/deletion.mjs");
  const { fixture, namespace, agent, page } = await agentPage(
    t,
    "Quiet deletion",
    "Quiet Deletion",
  );
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const agentUrl = `${fixture.origin}${agentPath}`;
  await trackSettledFetches(page);
  await page.clock.install({ time: new Date("2026-10-16T12:00:00Z") });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByRole("heading", { name: "Quiet Deletion" }).first().waitFor();
  await page.getByRole("button", { name: "Delete Agent" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete Quiet Deletion?" });
  await dialog.getByRole("button", { name: "Permanently delete Agent" }).click();
  await page.getByRole("status").getByText("Deletion was requested").waitFor();
  // Polls run only when the test advances the clock. Pause 1 s ahead of the page's own time,
  // short of the first poll: a fixed time fails once sign-in and delete outlast it.
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(new Date(now + 1000));
  // The confirmation removes itself on its close event, a task after the request settles.
  await page.locator(".deletion-note dialog").waitFor({ state: "detached" });
  const refresh = page.getByRole("button", { name: "Refresh deletion status" });
  await refresh.focus();
  await page.evaluate(() => {
    function html(value: unknown): HTMLElement {
      if (!(value instanceof HTMLElement)) {
        throw new Error("Expected an HTML element");
      }
      return value;
    }

    globalThis.deletionChanges = [];
    new globalThis.MutationObserver((records) => {
      for (const record of records) {
        if (record.target.textContent === null) {
          throw new Error("Expected mutation text");
        }
        globalThis.deletionChanges.push(
          record.type === "attributes"
            ? `${record.target.textContent}: ${record.attributeName}`
            : `${record.type}: ${record.target.textContent.slice(0, 40)}`,
        );
      }
    }).observe(html(globalThis.document.querySelector(".deletion-note")), {
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    });
  });

  for (let poll = 0; poll < 2; poll += 1) {
    const settled = await settledFetches(page, agentPath);
    const read = page.waitForResponse(
      (response) => response.url() === agentUrl && response.request().method() === "GET",
    );
    await page.clock.runFor(DELETION_POLL_MS);
    assert.equal((await read).status(), 200);
    // The poll's read has settled and the page has handled it.
    await waitForSettledFetches(page, agentPath, settled + 1);
  }
  assert.deepEqual(await page.evaluate(() => globalThis.deletionChanges), []);
  assert.equal(await refresh.evaluate((node) => node.matches(":focus")), true);

  // Refresh pressed while a quiet poll reads turns that poll into a shown check, and focus
  // comes back to Refresh when it ends.
  for (const during of ["poll", "idle"]) {
    const read = await holdRequests(t, page, agentUrl, { once: true });
    if (during === "poll") {
      await page.clock.runFor(DELETION_POLL_MS);
      await read.requested;
      assert.equal(await refresh.isEnabled(), true);
    }
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Checking…" }).waitFor();
    read.release();
    await refresh.waitFor();
    await page.waitForFunction(() => globalThis.document.activeElement?.tagName === "BUTTON");
    assert.equal(await refresh.evaluate((node) => node.matches(":focus")), true, during);
  }
});

// Share Agent hid its form until the sharing policy loaded, so the form popped in and pushed
// the grants list down on every Agent page load (finding 1410). It now shows, disabled, while
// the policy loads, under a placeholder line that the loaded result replaces.
test("the Share Agent form shows disabled while the sharing policy loads", async (t) => {
  const { fixture, namespace, agent, page } = await agentPage(
    t,
    "Steady sharing",
    "Steady Sharing",
  );
  const bindings = await holdRequests(
    t,
    page,
    `${fixture.origin}/namespaces/${namespace.id}/iam/access-bindings?resourceKind=agent&resourceId=${agent.id}`,
  );
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "access"));
  await bindings.requested;
  const sharing = page.getByRole("region", { name: "Share Agent", exact: true });
  const principal = sharing.getByLabel("Existing person’s Principal ID");
  await principal.waitFor();
  const share = sharing.getByRole("button", { name: "Share Agent" });
  assert.equal(await principal.isDisabled(), true);
  assert.equal(await share.isDisabled(), true);
  const grants = sharing.getByRole("heading", { name: "Direct Agent grants" });
  const before = await grants.boundingBox();

  bindings.release();
  await sharing.getByText("Current policy loaded.", { exact: false }).waitFor();
  await waitForEnabled(principal);
  // The read's placeholder held the line its result takes, so nothing below moved.
  const after = await grants.boundingBox();
  assert.ok(before && after);
  assert.ok(Math.abs(after.y - before.y) < 1, `the grants moved ${after.y - before.y}px`);
});

// The overview's "Deployment needs attention" recovery speaks for the version that is current
// for this caller, and offers only the links that caller may use (finding 1458).
test("A failed older version raises no recovery while the current version is hidden", async (t) => {
  const { fixture, namespace, agent, page } = await agentPage(
    t,
    "Hidden current",
    "Hidden current",
  );
  const first = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  // v2 is current and serving, but this reader cannot read it; v1, the newest it can read,
  // failed earlier.
  const second = await fixture.seedActiveAgentRevision(namespace.id, agent.id, first.revision.id);
  denyRevisionRead(fixture, namespace, second.revision);
  await routeFailedRecord(page, fixture, namespace, agent, first.revision);

  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByRole("heading", { name: "Hidden current" }).waitFor();
  const summary = page.locator(".agent-current-summary");
  await summary.getByText("v1 · Failed", { exact: true }).waitFor();
  // Beside a failed deployment the hidden current version may be older or newer, so the page
  // names it in the Agents list's words, without its raw ID (finding D791).
  await summary.getByText("A version you cannot read", { exact: true }).waitFor();
  await page
    .locator(".agent-status-line")
    .getByText(
      `The current version is one you cannot read, so this page cannot tell whether the failed v1 deployment affects it. ${NEW_VERSIONS_READ}`,
    )
    .waitFor();
  assert.equal(await page.locator(".deployment-recovery").isHidden(), true);
  assert.equal(await page.getByText("v1 deployment failed").count(), 0);
  assert.equal(await summary.getByText("May be offline").count(), 0);
});

// The Versions list reads only the latest version's deployment record. A failed version lost
// its mark once a newer version was deployed, so after a recovery every earlier failure looked
// like an ordinary version (finding 2383). A failed record is final, so the mark stays. After a
// reload only the latest record is read again, so the earlier failed version read "Historical"
// with no mark beside its own record's "Failed" (finding 2407); opening it reads that record.
// The list now carries each version's outcome, so the mark shows before v1 is opened (finding
// 2422).
test("The Versions list keeps an earlier failed version's mark after a newer deploy", async (t) => {
  const { fixture, namespace, agent, page } = await agentPage(t, "Failed then", "Failed then");
  const first = await fixture.deployAgent(namespace.id, agent.id);
  await routeFailedRecord(page, fixture, namespace, agent, first);
  await routeFailedListing(page, fixture, namespace, agent, first);

  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const rail = page.locator(".revision-selector");
  await versionOption(rail, 1).waitFor({ state: "attached" });
  // A second deploy makes v2 the latest version, whose record is the one the list reads.
  await fixture.deployAgent(namespace.id, agent.id);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await rail
    .locator("option")
    .filter({ hasText: /^v2(?: ·|$)/ })
    .waitFor({ state: "attached" });
  await versionOption(rail, 1).waitFor({ state: "attached" });
  assert.equal(await versionOption(rail, 1).textContent(), "v1 · Failed");

  await page.reload();
  await rail
    .locator("option")
    .filter({ hasText: /^v2(?: ·|$)/ })
    .waitFor({ state: "attached" });
  // The reloaded list marks v1 from its own outcome, before v1 or its record is opened.
  const v1RecordReads: string[] = [];
  page.on("request", (request) => {
    if (request.url() === deploymentRecordUrl(fixture, namespace.id, agent.id, first.id)) {
      v1RecordReads.push(request.url());
    }
  });
  await versionOption(rail, 1).waitFor({ state: "attached" });
  assert.deepEqual(v1RecordReads, []);
  // Hold v1's record until v1's page and its notice show. The record that lands then must
  // relabel the notice at once: no later poll rerenders it (finding 2407).
  const record = await holdRequests(
    t,
    page,
    deploymentRecordUrl(fixture, namespace.id, agent.id, first.id),
    {
      once: true,
      fulfill: deploymentStatusResponse(first, {
        status: "failed",
        error: persistedDeploymentError("RUNTIME_MODEL_PROBE_FAILED"),
      }),
    },
  );
  await versionChooser(page).selectOption(first.id);
  await record.requested;
  // The shell keeps the old draft inert until this version reveals. Check the new page,
  // rather than matching both notices during that handoff.
  await page.locator(settledView).locator(".version-selection-notice").waitFor();
  record.release();
  await expectVersionRecord(page, "Failed");
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  assert.equal(
    await page.locator(".version-selection-notice").textContent(),
    "Failed version · read-only admitted snapshot. Its deployment did not complete.",
  );
  await versionOption(rail, 1).waitFor({ state: "attached" });
});

// A deployment that a newer version or a Stop ended is listed as failed, the status its record
// reports, with the code that says it did not fail. A new page load marks earlier failed
// versions from the list, so it must not mark these Failed (finding 2422). Left unmarked, a
// superseded version read as an ordinary historical one in the Versions list and on its own page
// (dogfood r77 rows 21-22), so both now name the outcome, at desktop and phone widths. The record
// never names the newer version or says whether a runtime ran, so the notice claims neither.
for (const [code, outcome, notice] of [
  [
    "REVISION_SUPERSEDED",
    "Superseded",
    "Superseded version · read-only admitted snapshot. A newer version took over before its deployment finished.",
  ],
  [
    "REVISION_STOPPED",
    "Stopped",
    "Stopped version · read-only admitted snapshot. The Agent was stopped before its deployment finished.",
  ],
] satisfies [string, string, string][]) {
  test(`The Versions list and the version page name a version that ended with ${code}`, async (t) => {
    const { fixture, namespace, agent, page } = await agentPage(t, `Neutral ${outcome}`, "Neutral");
    const first = await fixture.deployAgent(namespace.id, agent.id);
    await routeFailedRecord(page, fixture, namespace, agent, first, code);
    await routeFailedListing(page, fixture, namespace, agent, first, code);
    await fixture.deployAgent(namespace.id, agent.id);

    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
    );
    const rail = page.locator(".revision-selector");
    await rail
      .locator("option")
      .filter({ hasText: /^v2(?: ·|$)/ })
      .waitFor({ state: "attached" });
    // The list's own outcome marks v1 before v1 or its record is opened.
    const v1 = rail.locator("option").filter({ hasText: /^v1(?: ·|$)/ });
    assert.equal(await v1.textContent(), `v1 · ${outcome}`);

    await versionChooser(page).selectOption(first.id);
    await waitForChosenVersion(page);
    await expectVersionRecord(page, outcome);
    await page.getByRole("tab", { name: "Configuration", exact: true }).click();
    const shown = page.locator(".version-selection-notice");
    for (const viewport of consoleViewports) {
      await page.setViewportSize(viewport);
      assert.equal(await shown.textContent(), notice);
      // The whole sentence shows at each width: the notice wraps inside the page.
      assert.equal(await shown.isVisible(), true);
      assert.equal(
        await shown.evaluate(
          (node) =>
            node.scrollWidth <= node.clientWidth &&
            node.getBoundingClientRect().right <= globalThis.innerWidth,
        ),
        true,
        `${viewport.width}px`,
      );
      assert.equal(await v1.textContent(), `v1 · ${outcome}`);
    }
  });
}

// A failed readable deployment does not rule out a newer deployment the viewer cannot read.
// Both surfaces keep Agent-level Stop after a readable deployment failed.
test("the Agents list keeps Stop available after a readable deployment failed", async (t) => {
  const { fixture, namespace, agent, page } = await agentPage(t, "Failed list", "Failed list");
  const failed = await fixture.deployAgent(namespace.id, agent.id);
  await routeFailedRecord(page, fixture, namespace, agent, failed);

  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  const row = page.getByRole("row").filter({ hasText: "Failed list" });
  await row.getByText("v1 · Failed", { exact: true }).waitFor();
  await waitForEnabled(row.getByRole("button", { name: "Delete Failed list", exact: true }));
  await waitForEnabled(row.getByRole("button", { name: "Stop Failed list", exact: true }));

  // Deploy again from the Agent page, then Back: the retained list rereads the row's deployment,
  // and a retried first deployment that is queued keeps Stop, as on Agent detail (finding 2580).
  await row.getByRole("link", { name: "Failed list", exact: true }).click();
  await page.getByRole("region", { name: "Agent state at a glance" }).waitFor();
  await page.locator(".agent-current-summary").getByText("v1 · Failed", { exact: true }).waitFor();
  await page.getByRole("region", { name: "Delete Agent", exact: true }).waitFor();
  await waitForEnabled(
    page
      .getByRole("region", { name: "Stop Agent", exact: true })
      .getByRole("button", { name: "Stop Agent", exact: true }),
  );
  const retried = await fixture.deployAgent(namespace.id, agent.id);
  await page.route(deploymentRecordUrl(fixture, namespace.id, agent.id, retried.id), (route) =>
    route.fulfill(deploymentStatusResponse(retried, { status: "queued" })),
  );
  await page.goBack();
  await row.getByText("v2 · Queued", { exact: true }).waitFor();
  await waitForEnabled(row.getByRole("button", { name: "Stop Failed list", exact: true }));
});

// The real Controller and Native IAM admit both deployments and authorize revision reads and
// Stop against in-memory state. There is no deployment worker: v2 is genuinely queued, while
// only v1's failed deployment response is supplied to the browser.
for (const surface of ["list", "detail"]) {
  test(`an Agent operator can stop from ${surface} when the newer queued revision is unreadable`, async (t) => {
    const { fixture, namespace, agent, page } = await agentPage(t, "Mixed history", "Mixed Agent", {
      recordOperations: true,
    });
    const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
    const first = await fixture.deployAgent(namespace.id, agent.id);
    const second = await fixture.deployAgent(namespace.id, agent.id);
    const queued = await fixture.request("GET", `${path}/deployments/${second.id}`);
    assert.equal(queued.status, 200);
    assert.equal(record(queued.data).status, "queued");

    const member = await fixture.createNamespaceMember("mixed-operator", namespace.id, [
      ["read", "namespace"],
      ["read", "agent"],
      ["operate", "agent"],
    ]);
    // Apply revision read only to v1. The real Native IAM Driver evaluates both bindings.
    const roleId = `role-read-${first.id}`;
    fixture.policy.roles.push({
      id: roleId,
      namespaceId: namespace.id,
      permissions: [{ action: "read", resourceKind: "agent_revision" }],
    });
    fixture.policy.bindings.push({
      id: `binding-${first.id}`,
      namespaceId: namespace.id,
      subjectKind: "identity",
      subjectId: member.principal.id,
      roleId,
      resourceKind: "agent_revision",
      resourceId: first.id,
    });
    const session = await fixture.signIn(member.credentials);
    const before = await fixture.request("GET", path, { session });
    assert.equal(before.status, 200);
    assert.equal(record(before.data).desiredRuntimeState, "running");
    assert.equal(record(before.data).activeRevisionId ?? null, null);
    // A reader sees the same failed v1 but cannot stop, even though hidden v2 is queued.
    const reader = await fixture.createNamespaceMember("mixed-reader", namespace.id, [
      ["read", "namespace"],
      ["read", "agent"],
    ]);
    fixture.policy.bindings.push({
      id: `binding-reader-${first.id}`,
      namespaceId: namespace.id,
      subjectKind: "identity",
      subjectId: reader.principal.id,
      roleId,
      resourceKind: "agent_revision",
      resourceId: first.id,
    });
    await routeFailedRecord(page, fixture, namespace, agent, first);
    const readerSession = await fixture.signIn(reader.credentials);
    const denied = await fixture.request("POST", `${path}/stop`, { session: readerSession });
    assert.equal(denied.status, 403);
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
      reader.credentials,
    );
    await page
      .locator(".agent-current-summary")
      .getByText("v1 · Failed", { exact: true })
      .waitFor();
    await page.getByRole("region", { name: "Agent state at a glance" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Stop Agent", exact: true }).count(), 0);
    assert.equal(record((await fixture.request("GET", path)).data).desiredRuntimeState, "running");
    await page.context().clearCookies();
    const requests = apiRequests(page, fixture.origin);
    const listing = page.waitForResponse((r) => new URL(r.url()).pathname === `${path}/revisions`);
    await login(
      page,
      fixture,
      surface === "list"
        ? `/console/agents?namespace=${namespace.id}`
        : detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
      member.credentials,
    );
    const response = await listing;
    assert.equal(response.status(), 200);
    const body = record(await response.json());
    assert.deepEqual(
      records(body.data).map((revision) => revision.id),
      [first.id],
    );
    assert.equal(record(body.meta).nextCursor, null);
    const row =
      surface === "list"
        ? page.getByRole("row").filter({ hasText: agent.name })
        : page.locator(".agent-current-summary");
    await row.getByText("v1 · Failed", { exact: true }).waitFor();
    if (surface === "list") {
      await row
        .getByRole("button", { name: `Delete ${agent.name}`, exact: true })
        .waitFor({ state: "detached" });
      assert.equal(await row.getByText("Needs Agent delete", { exact: true }).count(), 0);
    }
    assert.equal((await row.innerHTML()).includes(second.id), false);
    assert.equal(await row.getByText(/v2/).count(), 0);
    const stop =
      surface === "list"
        ? row.getByRole("button", { name: `Stop ${agent.name}`, exact: true })
        : page
            .getByRole("region", { name: "Stop Agent", exact: true })
            .getByRole("button", { name: "Stop Agent", exact: true });
    await waitForEnabled(stop);
    if (surface === "detail") {
      await page
        .getByRole("region", { name: "Stop Agent", exact: true })
        .getByText("Stops this Agent without deleting its data.", { exact: true })
        .waitFor();
    }
    assert.equal(
      requests.filter((r) => r.method === "POST" && r.path === `${path}/stop`).length,
      0,
    );
    await stop.click();
    const dialog = page.getByRole("dialog", {
      name: surface === "list" ? `Stop ${agent.name}?` : "Stop this Agent?",
    });
    await dialog.waitFor();
    assert.equal(
      requests.filter((r) => r.method === "POST" && r.path === `${path}/stop`).length,
      0,
    );
    const stopResponse = page.waitForResponse(
      (r) => r.url() === `${fixture.origin}${path}/stop` && r.request().method() === "POST",
    );
    await dialog.getByRole("button", { name: "Stop Agent", exact: true }).click();
    const stopped = await stopResponse;
    assert.equal(stopped.status(), 202);
    const stoppedBody = record(await stopped.json());
    assert.equal(record(stoppedBody.data).id, agent.id);
    assert.equal(record(stoppedBody.data).desiredRuntimeState, "stopped");
    await dialog.waitFor({ state: "hidden" });
    if (surface === "detail") {
      const region = page.getByRole("region", { name: "Stop Agent", exact: true });
      assert.equal(await region.locator(".danger-zone-text > p").isVisible(), false);
      await region
        .getByText("No version is selected. Deploy a new version to start this Agent.", {
          exact: true,
        })
        .waitFor();
    }
    assert.equal(
      requests.filter((r) => r.method === "POST" && r.path === `${path}/stop`).length,
      1,
    );
    assert.equal(
      requests.some((r) => r.path.includes(second.id)),
      false,
    );
    const after = await fixture.request("GET", path, { session });
    assert.equal(after.status, 200);
    assert.equal(record(after.data).desiredRuntimeState, "stopped");
    assert.equal(
      requests.filter((r) => r.method === "POST" && r.path === `${path}/stop`).length,
      1,
    );
    assert.equal(requests.filter((r) => r.method === "DELETE").length, 0);
  });
}

// Agent detail offers Stop for a first deployment in progress with no current version.
// While it is still queued, Stop stays enabled and says it cancels that deployment: no gateway
// runs yet to interrupt (finding D691).
test("Stop stays enabled and says it cancels a first deployment that is queued", async (t) => {
  const { fixture, namespace, agent, page } = await agentPage(t, "Queued first", "Queued first");
  const queued = await fixture.deployAgent(namespace.id, agent.id);
  await page.route(deploymentRecordUrl(fixture, namespace.id, agent.id, queued.id), (route) =>
    route.fulfill(deploymentStatusResponse(queued, { status: "queued" })),
  );

  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const summary = page.locator(".agent-current-summary");
  await summary.getByText("v1 · Queued", { exact: true }).waitFor();
  const stopRegion = page.getByRole("region", { name: "Stop Agent", exact: true });
  const stop = stopRegion.getByRole("button", { name: "Stop Agent", exact: true });
  await waitForEnabled(stop);
  assert.equal(await stopRegion.getByText(/nothing to stop/).count(), 0);
  await stopRegion.getByText(STOP_CANCELS_FIRST_DEPLOYMENT, { exact: true }).waitFor();
  await stop.click();
  const dialog = page.getByRole("dialog", { name: "Stop this Agent?" });
  await dialog.getByText(STOP_FIRST_DEPLOYMENT_CONFIRMATION, { exact: true }).waitFor();
  assert.equal(await dialog.getByText(/runtime gateway/).count(), 0);
  await dialog.getByRole("button", { name: "Stop Agent", exact: true }).click();
  await stopRegion.getByText(STOP_REQUESTED_FIRST_DEPLOYMENT, { exact: true }).waitFor();
});

for (const readback of ["stop status", "deployment"]) {
  test(`First-deployment Stop feedback expires after a later lifecycle read via ${readback}`, async (t) => {
    const { fixture, namespace, state } = await createRuntimeAuthFixture(t, `Stop ${readback}`);
    const agent = await fixture.createAgent(namespace.id, "Later lifecycle", nativeValues("v1"), {
      harnessAuth: { method: "runtime" },
    });
    const first = await fixture.deployAgent(namespace.id, agent.id);
    await state.transact((unit) =>
      unit.agents.transitionAgentDesiredRuntimeState(namespace.id, agent.id, "stopped", "running"),
    );
    const { page } = await newPage(t, fixture, { browser });
    await page.route(deploymentRecordUrl(fixture, namespace.id, agent.id, first.id), (route) =>
      route.fulfill(deploymentStatusResponse(first, { status: "queued" })),
    );
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
    );
    const stopRegion = page.getByRole("region", { name: "Stop Agent", exact: true });
    await stopRegion.getByText(STOP_CANCELS_FIRST_DEPLOYMENT, { exact: true }).waitFor();
    await stopRegion.getByRole("button", { name: "Stop Agent", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Stop Agent", exact: true }).click();
    await stopRegion.getByText(STOP_REQUESTED_FIRST_DEPLOYMENT, { exact: true }).waitFor();
    await stopRegion.getByRole("button", { name: "Refresh stop status" }).click();
    // The cancellation notice stays visible during the read; wait before another actor deploys.
    await waitForEnabled(stopRegion.getByRole("button", { name: "Refresh stop status" }));
    await stopRegion.getByText(STOP_REQUESTED_FIRST_DEPLOYMENT, { exact: true }).waitFor();

    // Another actor deploys. A lifecycle read must retire this viewer's earlier Stop result,
    // whether it comes from Stop's own readback or the detail page's deployment refresh.
    const later = await fixture.deployAgent(namespace.id, agent.id);
    await state.transact((unit) =>
      unit.agents.transitionAgentDesiredRuntimeState(namespace.id, agent.id, "stopped", "running"),
    );
    if (readback === "deployment") {
      await fixture.activateRevision(namespace.id, agent.id, later.id);
      await page.route(deploymentRecordUrl(fixture, namespace.id, agent.id, first.id), (route) =>
        route.fulfill(deploymentStatusResponse(first, { status: "succeeded" })),
      );
      const activity = await openDeploymentActivity(page);
      await activity.getByRole("button", { name: "Refresh deployment" }).click();
      // Stop lives in the Danger zone, which only the Configuration tab shows.
      await page.getByRole("tab", { name: "Configuration", exact: true }).click();
    } else {
      await stopRegion.getByRole("button", { name: "Refresh stop status" }).click();
    }
    await waitForEnabled(stopRegion.getByRole("button", { name: "Stop Agent", exact: true }));

    // The later deployment is stopped elsewhere and its selected revision is cleared by the
    // worker. No new Stop from this viewer occurred, so its old cancellation must not reappear.
    const stopped = await fixture.request(
      "POST",
      `/namespaces/${namespace.id}/agents/${agent.id}/stop`,
    );
    assert.equal(stopped.status, 202);
    if (readback === "deployment") {
      await state.transact((unit) =>
        unit.agents.compareAndClearActiveRevision(namespace.id, agent.id, later.id),
      );
    }
    // Readback is reachable once the detail page observes the other actor's stop.
    const activity = await openDeploymentActivity(page);
    await activity.getByRole("button", { name: "Refresh deployment" }).click();
    await page.getByRole("tab", { name: "Configuration", exact: true }).click();
    await stopRegion.getByRole("button", { name: "Refresh stop status" }).click();
    await stopRegion
      .getByText("No version is selected. Deploy a new version to start this Agent.", {
        exact: true,
      })
      .waitFor();
    assert.equal(
      await stopRegion.getByText(STOP_REQUESTED_FIRST_DEPLOYMENT, { exact: true }).count(),
      0,
    );
  });
}

// A first deployment that succeeded while the list still holds the Agent read from before it,
// or one whose outcome the page could not read, may have a version running: Stop stays, and its
// dialog never claims that no version is serving (finding D691). The API answers if nothing runs.
test("Stop stays when the Agents list's Agent read is older than a first deployment that succeeded", async (t) => {
  const { fixture, namespace, agent, page } = await agentPage(t, "Stale list", "Stale list");
  const first = await fixture.deployAgent(namespace.id, agent.id);
  // The deployment completes and selects its version after the list read the Agents but before
  // the row reads its deployment, so the row's Agent still has no version selected.
  let activated = false;
  await page.route(
    deploymentRecordUrl(fixture, namespace.id, agent.id, first.id),
    async (route) => {
      if (!activated) {
        activated = true;
        await fixture.activateRevision(namespace.id, agent.id, first.id);
      }
      await route.fulfill(deploymentStatusResponse(first, { status: "succeeded" }));
    },
  );

  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  const row = page.getByRole("row").filter({ hasText: "Stale list" });
  await row.getByText("v1 · Completed", { exact: true }).waitFor();
  const stop = row.getByRole("button", { name: "Stop Stale list", exact: true });
  await waitForEnabled(stop);
  await stop.click();
  const dialog = page.getByRole("dialog", { name: "Stop Stale list?" });
  await dialog.getByText(STOP_CONFIRMATION, { exact: true }).waitFor();
  assert.equal(await dialog.getByText(/No version is serving yet/).count(), 0);
});

test("Agent detail keeps Stop when its Agent reread fails after a first deployment succeeded", async (t) => {
  const { fixture, namespace, agent, page } = await agentPage(t, "Reread fails", "Reread fails");
  const first = await fixture.deployAgent(namespace.id, agent.id);
  const recordUrl = deploymentRecordUrl(fixture, namespace.id, agent.id, first.id);
  let status: DeploymentResponseOptions["status"] = "queued";
  await page.route(recordUrl, (route) =>
    route.fulfill(deploymentStatusResponse(first, { status })),
  );

  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const summary = page.locator(".agent-current-summary");
  await summary.getByText("v1 · Queued", { exact: true }).waitFor();
  const stopRegion = page.getByRole("region", { name: "Stop Agent", exact: true });
  await waitForEnabled(stopRegion.getByRole("button", { name: "Stop Agent", exact: true }));

  // The deployment completes and selects its version, but the Agent reread that Refresh
  // deployment makes fails: the page still holds the Agent read with no version selected.
  await fixture.activateRevision(namespace.id, agent.id, first.id);
  status = "succeeded";
  await page.route(
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`,
    (route, request) =>
      request.method() === "GET"
        ? route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Service unavailable."))
        : route.continue(),
  );
  const activity = await openDeploymentActivity(page);
  await activity.getByRole("button", { name: "Refresh deployment" }).click();
  await summary.getByText("v1 · Completed", { exact: true }).waitFor();
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  const stop = stopRegion.getByRole("button", { name: "Stop Agent", exact: true });
  await waitForEnabled(stop);
  await stopRegion.getByText(STOP_RUNNING_VERSION, { exact: true }).waitFor();
  await stop.click();
  const dialog = page.getByRole("dialog", { name: "Stop this Agent?" });
  await dialog.getByText(STOP_CONFIRMATION, { exact: true }).waitFor();
});

test("Stop stays when a first deployment's record cannot be read", async (t) => {
  const { fixture, namespace, agent, page } = await agentPage(t, "Unread first", "Unread first");
  const first = await fixture.deployAgent(namespace.id, agent.id);
  await page.route(deploymentRecordUrl(fixture, namespace.id, agent.id, first.id), (route) =>
    route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Service unavailable.")),
  );

  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  const row = page.getByRole("row").filter({ hasText: "Unread first" });
  await row.getByText("Deployment unavailable", { exact: true }).waitFor();
  const rowStop = row.getByRole("button", { name: "Stop Unread first", exact: true });
  await waitForEnabled(rowStop);
  await rowStop.click();
  let dialog = page.getByRole("dialog", { name: "Stop Unread first?" });
  // Without the outcome, the dialog names both things Stop may do.
  await dialog.getByText(STOP_UNKNOWN_DEPLOYMENT_CONFIRMATION, { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "hidden" });

  await row.getByRole("link", { name: "Unread first", exact: true }).click();
  await page.locator(".agent-current-summary").getByText("v1 · Unavailable").waitFor();
  const stopRegion = page.getByRole("region", { name: "Stop Agent", exact: true });
  const stop = stopRegion.getByRole("button", { name: "Stop Agent", exact: true });
  await waitForEnabled(stop);
  await stop.click();
  dialog = page.getByRole("dialog", { name: "Stop this Agent?" });
  await dialog.getByText(STOP_UNKNOWN_DEPLOYMENT_CONFIRMATION, { exact: true }).waitFor();
});

// The failed first version's own page (finding 2403) said "Not verified" for Live serving while
// nothing ran, called the only version "Historical" and offered diagnostics for a runtime that
// never started. "Open draft" also showed twice: in the header and in the Versions list.
test("A failed first version's page says nothing runs and offers one Open draft", async (t) => {
  const { fixture, namespace, agent, page } = await agentPage(t, "Failed only", "Failed only");
  const failed = await fixture.deployAgent(namespace.id, agent.id);
  await routeFailedRecord(page, fixture, namespace, agent, failed);

  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, failed.id, "configuration"),
  );
  await waitForChosenVersion(page);
  const summary = page.getByRole("region", { name: "Agent state at a glance" });
  await summary.getByText("v1 · Failed", { exact: true }).waitFor();
  const liveServing = summary.locator(".stat").filter({ hasText: "Live serving" });
  await liveServing.getByText("Not running", { exact: true }).waitFor();
  await page
    .getByText("Failed version · read-only admitted snapshot. Its deployment did not complete.", {
      exact: true,
    })
    .waitFor();
  assert.equal(await page.getByText(/^Historical version/).count(), 0);
  // The version's record stays; there is no runtime for diagnostics to check.
  await page.getByRole("tab", { name: "Deployment", exact: true }).click();
  await page.getByRole("heading", { name: "v1 deployment record", exact: true }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Run diagnostics for this version" }).count(),
    0,
  );
  // The header holds the action; the Versions list names the draft as one of its entries.
  assert.equal(await page.getByRole("button", { name: "Open draft", exact: true }).count(), 1);
  await versionChooser(page).selectOption("draft");
  await page.getByRole("heading", { name: "Configuration draft" }).waitFor();
  await liveServing.getByText("Not running", { exact: true }).waitFor();
});

// Nothing restarts a lost Sandbox (finding 2152): after a node restart the current version's
// Sandbox can stay stopped while the Agent still reads active and its gateway refuses requests.
async function sandboxOverviewFixture(t: TestContext) {
  // This contract fixture models Strands-style dedicated Codex startup delivery. Its
  // Sandbox observation transport is synthetic; OCC admission and Console HTTP are real.
  const sandbox = createProviderSandboxDriver({ profile: "startup" });
  const { fixture, namespace } = await readyNamespace(t, "Lost Sandbox", {
    computeDriver: createRuntimeLogComputeDriver({ sandboxNamespaceName: () => "tenant-console" }),
    sandboxDriver: sandbox.driver,
    dedicatedModelDelivery: (selected: unknown) =>
      selected === sandbox.driver ? "direct" : undefined,
  });
  const agent = await fixture.createAgent(
    namespace.id,
    "Lost Sandbox",
    nativeValues("v1", { harnessId: "codex" }),
    { executionMode: "dedicated" },
  );
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  return { fixture, namespace, agent, revision, sandbox };
}

const liveServing = (page: Page) =>
  page
    .getByRole("region", { name: "Agent state at a glance" })
    .locator(".stat")
    .filter({ hasText: "Live serving" });

async function refocusSandboxOverview(page: Page) {
  // Headless Chromium keeps its fixture tabs visible. Send the same two foreground signals
  // that can arrive together on window return, then observe the real Console's requests.
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

function nextOverviewRead(page: Page, url: string) {
  const response = page.waitForResponse(
    (response) => response.url() === url && response.request().method() === "GET",
    { timeout: 10_000 },
  );
  // A parked read can settle after another assertion has already failed.
  void response.catch(() => {});
  return response;
}

async function sandboxObservation(response: { status(): number; json(): Promise<unknown> }) {
  assert.equal(response.status(), 200);
  const observation = record(record(await response.json()).data);
  assert.equal(observation.status, "observed");
  return [observation.revisionId, record(observation.harness).state];
}

async function openSandboxDraft(
  page: Page,
  { fixture, namespace, agent, revision }: Awaited<ReturnType<typeof sandboxOverviewFixture>>,
) {
  // The fixture has no worker. Its persisted active revision represents a completed deployment.
  await page.route(deploymentRecordUrl(fixture, namespace.id, agent.id, revision.id), (route) =>
    route.fulfill(deploymentStatusResponse(revision, { status: "succeeded" })),
  );
  await trackSettledFetches(page);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await expectDeploymentOutcome(page, "Completed");
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
}

function waitForReadmittedSandbox(page: Page) {
  return page
    .getByRole("region", { name: "Agent state at a glance" })
    .and(page.locator(":not([inert] *)"))
    .waitFor({ timeout: 10_000 });
}

// Live serving says so with the next step. Its note line is reserved from the first paint, so a
// Sandbox read that lands after the page shows moves nothing. A healthy Sandbox carries no
// warning, and a Sandbox the Driver cannot read is unknown, never lost.
test("Live serving shows a lost Sandbox and its next step without moving the page", async (t) => {
  const { fixture, namespace, agent, revision, sandbox } = await sandboxOverviewFixture(t);
  const sandboxDriver: Omit<typeof sandbox.driver, "observeHarness"> & {
    observeHarness?: typeof sandbox.driver.observeHarness;
  } = sandbox.driver;
  const state: {
    harness: { state: string; code?: string } | undefined;
    harnessError: Error | undefined;
  } = sandbox.state;
  async function openOverview(
    viewport: { width: number; height: number },
    { statusFailure = false } = {},
  ) {
    const { page } = await newPage(t, fixture, { browser, context: { viewport } });
    const harnessReads: string[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/harness-status")) {
        harnessReads.push(request.url());
      }
    });
    // The fixture has no worker; the deployment that made v1 current succeeded.
    await page.route(deploymentRecordUrl(fixture, namespace.id, agent.id, revision.id), (route) =>
      route.fulfill(deploymentStatusResponse(revision, { status: "succeeded" })),
    );
    await trackSettledFetches(page);
    await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
    await page.getByRole("link", { name: "Lost Sandbox" }).waitFor();
    await waitForIdleFetches(page);
    // The Agents list reads no Sandbox: a list costs no Sandbox Driver call per Agent. A read it
    // started later would still count against the one read per page checked below.
    assert.deepEqual(harnessReads, []);
    // The Sandbox read lands after the page shows, as on a gateway that takes a moment: it is
    // held until the page shows Live serving's note waiting for it.
    const sandboxRead = await holdRequests(
      t,
      page,
      `${fixture.origin}/namespaces/**/harness-status`,
      {
        fulfill: statusFailure
          ? {
              status: 503,
              json: { error: { code: "DEPENDENCY_UNAVAILABLE", message: "Unavailable." } },
            }
          : null,
      },
    );
    await page.addInitScript(recordLayoutShifts);
    // A full load, so no recent input excuses a shift.
    await page.goto(detailUrl(fixture, namespace.id, agent.id, "draft", "configuration").href);
    await liveServing(page).locator(".stat-help", { hasText: "Checking Sandbox…" }).waitFor();
    await sandboxRead.requested;
    await nextFrames(page);
    sandboxRead.release();
    // The answer renders before any click below, which would excuse a shift it causes.
    await waitForSettledFetches(page, new URL(required<string>(harnessReads[0])).pathname, 1);
    await nextFrames(page);
    await expectDeploymentOutcome(page, "Completed");
    return { page, harnessReads };
  }

  // The node-restart case: OpenShell keeps the Sandbox record, stopped. Beside the sidebar
  // (900 wide) the Live serving column is narrowest; its note still fits the reserved line.
  state.harness = { state: "lost", code: "SANDBOX_STOPPED" };
  for (const viewport of [...consoleViewports, { width: 900, height: 900 }]) {
    const { page, harnessReads } = await openOverview(viewport);
    const badge = liveServing(page).locator(".badge");
    await liveServing(page).getByText("Deploy a new version.", { exact: true }).waitFor();
    assert.equal(await badge.textContent(), "Sandbox lost");
    assert.equal(await badge.getAttribute("data-tone"), "danger");
    await page.evaluate(() => globalThis.document.fonts.ready);
    await waitForIdleFetches(page);
    await nextFrames(page);
    const { shift, shifts } = await takeLayoutShifts(page);
    t.diagnostic(`${viewport.width}x${viewport.height} shift ${shift}: ${JSON.stringify(shifts)}`);
    assert.ok(shift < 0.01, `${viewport.width}x${viewport.height} shift ${shift}`);
    // Only the Live serving fact itself may change; nothing below it moves.
    const moved = shifts
      .flatMap((entry) => entry.sources)
      .filter((source) => !/stat-value|stat-help/.test(source.node));
    assert.deepEqual(moved, [], `${viewport.width}x${viewport.height}`);
    // One read for the page's serving state, not a poll.
    assert.equal(harnessReads.length, 1);
  }

  // A healthy Sandbox, one the Driver cannot read and a status read that fails leave Live
  // serving unverified, with no warning.
  for (const [harness, harnessError, statusFailure, note] of [
    [{ state: "running" }, undefined, false, "Sandbox running."],
    [
      undefined,
      new Error("gateway refused sandbox:read token-secret"),
      false,
      "Sandbox status unknown.",
    ],
    [{ state: "lost", code: "SANDBOX_STOPPED" }, undefined, true, "Sandbox status unknown."],
  ] satisfies [
    { state: string; code?: string } | undefined,
    Error | undefined,
    boolean,
    string,
  ][]) {
    state.harness = harness;
    state.harnessError = harnessError;
    const { page } = await openOverview(required(consoleViewports[0]), { statusFailure });
    await liveServing(page).getByText(note, { exact: true }).waitFor();
    const badge = liveServing(page).locator(".badge");
    assert.equal(await badge.textContent(), "Not verified");
    assert.equal(await badge.getAttribute("data-tone"), null);
    assert.equal(await page.getByText("Sandbox lost").count(), 0);
    assert.equal(await page.getByText("token-secret", { exact: false }).count(), 0);
  }

  // A Sandbox Driver that keeps no lifecycle record answers unobserved. With no record to show,
  // the note says why serving is not verified (finding 2367).
  {
    const { observeHarness } = sandboxDriver;
    assert.ok(observeHarness);
    delete sandboxDriver.observeHarness;
    try {
      const { page } = await openOverview(required(consoleViewports[0]));
      await liveServing(page).getByText(NO_TEST_REQUEST, { exact: true }).waitFor();
      assert.equal(await liveServing(page).locator(".badge").textContent(), "Not verified");
    } finally {
      sandboxDriver.observeHarness = observeHarness;
    }
  }

  // Stopping the Agent drops the answer for the old serving state: a stopped Agent's Sandbox
  // is removed by design, so Live serving no longer reports it lost, and nothing is read.
  {
    state.harness = { state: "lost", code: "SANDBOX_STOPPED" };
    state.harnessError = undefined;
    const { page, harnessReads } = await openOverview(required(consoleViewports[0]));
    await liveServing(page).getByText("Sandbox lost", { exact: true }).waitFor();
    await page.getByRole("tab", { name: "Configuration", exact: true }).click();
    await page.getByRole("button", { name: "Stop Agent" }).click();
    await page
      .getByRole("dialog", { name: "Stop this Agent?" })
      .getByRole("button", { name: "Stop Agent" })
      .click();
    const summary = page.getByRole("region", { name: "Agent state at a glance" });
    await summary.getByText("Stop requested", { exact: true }).waitFor();
    await waitForIdleFetches(page);
    assert.equal(await liveServing(page).locator(".badge").textContent(), "Not verified");
    assert.equal(await liveServing(page).locator(".stat-help").textContent(), "");
    assert.equal(harnessReads.length, 1);
  }
});

for (const state of ["lost", "running"] as const) {
  test(`A failed replacement rechecks the selected Sandbox once when it is ${state}`, async (t) => {
    const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
    const { fixture, namespace, agent, revision, sandbox } = await sandboxOverviewFixture(t);
    const pending = await fixture.deployAgent(namespace.id, agent.id);
    const { page } = await newPage(t, fixture, { browser });
    const agentUrl = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`;
    const statusUrl = `${agentUrl}/harness-status`;
    const statusPath = new URL(statusUrl).pathname;
    const recordUrl = deploymentRecordUrl(fixture, namespace.id, agent.id, pending.id);
    await page.route(recordUrl, (route) =>
      route.fulfill(deploymentStatusResponse(pending, { status: "queued" })),
    );
    await page.route(deploymentRecordUrl(fixture, namespace.id, agent.id, revision.id), (route) =>
      route.fulfill(deploymentStatusResponse(revision, { status: "succeeded" })),
    );
    await trackSettledFetches(page);
    await page.clock.install();
    sandbox.state.harness = { state: "running" };
    const initial = nextOverviewRead(page, statusUrl);
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, revision.id, "deployment"),
    );
    const activity = await expectDeploymentOutcome(page, "Queued");
    const serving = liveServing(page);
    const running = "Sandbox running.";
    assert.deepEqual(await sandboxObservation(await initial), [revision.id, "running"]);
    await serving.getByText(running, { exact: true }).waitFor();
    await waitForIdleFetches(page);
    await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 1000));

    const refresh = activity.getByRole("button", { name: "Refresh deployment" });
    async function readDeployment(via: "poll" | "refresh") {
      const response = nextOverviewRead(page, recordUrl);
      if (via === "refresh") {
        await refresh.click();
      } else {
        await page.clock.runFor(DEPLOYMENT_POLL_MS);
      }
      assert.equal((await response).status(), 200);
      await waitForIdleFetches(page);
    }
    await readDeployment("poll");
    assert.equal(await settledFetches(page, statusPath), 1, "unchanged poll");

    // A dedicated replacement can stop v1 before failing to start v2. Selection alone
    // cannot tell us whether v1 lost its Sandbox, and a running Sandbox cannot prove serving.
    if (state === "lost") {
      sandbox.state.harness = { state, code: "SANDBOX_STOPPED" };
    }
    await routeFailedListing(page, fixture, namespace, agent, pending);
    await routeFailedRecord(page, fixture, namespace, agent, pending);
    const reread = nextOverviewRead(page, agentUrl);
    const observation = nextOverviewRead(page, statusUrl);
    await readDeployment(state === "lost" ? "poll" : "refresh");
    const response = await reread;
    assert.equal(response.status(), 200);
    const fresh = record(record(await response.json()).data);
    assert.equal(fresh.activeRevisionId, revision.id);
    assert.equal(fresh.desiredRuntimeState, "running");
    await page.getByRole("region", { name: "Deployment needs attention" }).waitFor();
    assert.equal(await settledFetches(page, statusPath), 2, "recheck v1 after v2 fails");
    assert.deepEqual(await sandboxObservation(await observation), [revision.id, state]);
    const note = state === "lost" ? "Deploy a new version." : running;
    await serving.getByText(note, { exact: true }).waitFor();
    assert.equal(
      await serving.locator(".badge").textContent(),
      state === "lost" ? "Sandbox lost" : "May be offline",
    );

    await openDeploymentActivity(page);
    await readDeployment("refresh");
    assert.equal(await settledFetches(page, statusPath), 2, "the same failure needs no new read");
  });
}

test("A failed replacement on the first version list supersedes an earlier Sandbox read", async (t) => {
  const { fixture, namespace, agent, revision, sandbox } = await sandboxOverviewFixture(t);
  const replacement = await fixture.deployAgent(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, { browser });
  const agentUrl = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`;
  const statusUrl = `${agentUrl}/harness-status`;
  await routeFailedListing(page, fixture, namespace, agent, replacement);
  await routeFailedRecord(page, fixture, namespace, agent, replacement);
  sandbox.state.harness = { state: "running" };
  const initial = await holdRequests(t, page, statusUrl, { once: true, afterServer: true });
  // The replacement interrupts the Sandbox between the two entry reads.
  await page.route(
    (url) => url.origin + url.pathname === `${agentUrl}/revisions`,
    async (route) => {
      await initial.requested;
      sandbox.state.harness = { state: "lost", code: "SANDBOX_STOPPED" };
      await route.fallback();
    },
  );
  await trackSettledFetches(page);
  const fresh = nextOverviewRead(page, statusUrl);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  assert.deepEqual(await sandboxObservation(required(await initial.requested)), [
    revision.id,
    "running",
  ]);
  await page.getByRole("region", { name: "Deployment needs attention" }).waitFor();
  assert.deepEqual(await sandboxObservation(await fresh), [revision.id, "lost"]);
  const serving = liveServing(page);
  await serving.getByText("Sandbox lost", { exact: true }).waitFor();
  initial.release();
  await waitForIdleFetches(page);
  assert.equal(await serving.locator(".badge").textContent(), "Sandbox lost");
});

// A permanent maintenance failure can retire a successfully deployed version without creating
// a new one. The foreground list and the overview must agree even when the newest ID is unchanged.
test("Refocus retires Completed when the same version failed during maintenance", async (t) => {
  const setup = await retirementFixture(t, "Retired on refocus", "succeeded");
  const { fixture, namespace, agent, page, revision, agentUrl, listUrl, path, failed, summary } =
    setup;
  const cleanup: unknown = { status: "succeeded", nextAttemptAt: null };
  assert.ok(Check(AgentDeploymentStatusSchema.properties.cleanup, cleanup));
  failed.json.data.cleanup = cleanup;
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const completed = summary.getByText("v1 · Completed", { exact: true });
  await completed.waitFor();
  await waitForIdleFetches(page);
  assert.equal(await completed.locator(".badge").getAttribute("data-tone"), "success");
  assert.equal(await versionOption(page, 1).textContent(), "v1 · Selected for service");
  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  await openAdvancedSettings(page);
  const editor = page.locator("#configuration-json");
  const draft = `${await editor.inputValue()}\n`;
  await editor.fill(draft);
  await editor.evaluate((node) => {
    if (!(node instanceof HTMLTextAreaElement)) {
      throw new Error("Expected the Configuration editor");
    }
    node.setSelectionRange(2, 7, "forward");
  });
  async function assertDraft() {
    assert.equal(await editor.inputValue(), draft);
    const selection = await editor.evaluate((node) => {
      if (!(node instanceof HTMLTextAreaElement)) {
        throw new Error("Expected the Configuration editor");
      }
      return [document.activeElement === node, node.selectionStart, node.selectionEnd];
    });
    assert.deepEqual(selection, [true, 2, 7]);
  }
  await waitForIdleFetches(page);
  await assertDraft();
  const before = await startedFetches(page, path);
  assert.ok(before > 0);

  await setup.retire();
  const held = await setup.holdRecord(failed);
  const freshAgent = nextOverviewRead(page, agentUrl);
  const freshList = nextOverviewRead(page, listUrl);
  await refocusSandboxOverview(page);
  const agentResponse = await freshAgent;
  assert.equal(agentResponse.status(), 200);
  const data = record(record(await agentResponse.json()).data);
  assert.equal(data.id, agent.id);
  assert.equal(data.desiredRuntimeState, "running");
  assert.equal(data.activeRevisionId, undefined);
  const listResponse = await freshList;
  assert.equal(listResponse.status(), 200);
  const rows = records(record(await listResponse.json()).data);
  assert.deepEqual(
    rows.map((row) => [row.id, row.deploymentStatus, row.deploymentErrorCode]),
    [[revision.id, "failed", "CREDENTIAL_SOURCE_VERSION_CHANGED"]],
  );

  // Seeing the changed picker proves the page applied the retirement, beyond merely reading it.
  await waitForFailedV1(page);
  await waitForReadmittedSandbox(page);
  await waitForIdleFetches(page, { except: path });
  const automaticReads = (await startedFetches(page, path)) - before;
  const stillCompleted = await completed.isVisible();
  await assertDraft();
  t.diagnostic(
    JSON.stringify({
      automaticReads,
      stillCompleted,
      tone: stillCompleted ? await completed.locator(".badge").getAttribute("data-tone") : null,
      recovery: await page.getByRole("region", { name: "Deployment needs attention" }).isVisible(),
    }),
  );

  // If foreground never asked, use the ordinary button only as a positive control *after* the
  // observation. The saved read count below still fails. Both paths must consume the same reply.
  if (!automaticReads) {
    const activity = await openDeploymentActivity(page);
    await activity.getByRole("button", { name: "Refresh deployment" }).click();
  }
  await held.requested;
  await held.releaseAndCheck();
  await summary.getByText("v1 · Failed", { exact: true }).waitFor();
  await page.getByRole("region", { name: "Deployment needs attention" }).waitFor();
  if (automaticReads) {
    await assertDraft();
  }
  t.diagnostic(automaticReads ? "Foreground rendered failure" : "Manual refresh rendered failure");
  assert.ok(
    automaticReads > 0,
    "refocus must reread the same deployment after its list outcome changes",
  );
  assert.equal(stillCompleted, false, "do not show Completed while its failed record is pending");
});

test("Refocus refreshes the same Sandbox and preserves the open draft", async (t) => {
  const setup = await sandboxOverviewFixture(t);
  const { fixture, namespace, agent, revision, sandbox } = setup;
  const { page } = await newPage(t, fixture, { browser });
  const agentUrl = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`;
  const statusUrl = `${agentUrl}/harness-status`;
  const permissionsUrl = `${agentUrl}/permissions`;
  const reads: string[] = [];
  page.on("request", (request) => {
    if ([agentUrl, statusUrl, permissionsUrl].includes(request.url())) {
      reads.push(request.url());
    }
  });
  sandbox.state.harness = { state: "running" };
  const initial = nextOverviewRead(page, statusUrl);
  await openSandboxDraft(page, setup);
  assert.deepEqual(await sandboxObservation(await initial), [revision.id, "running"]);
  const serving = liveServing(page);
  await serving.getByText("Sandbox running.", { exact: true }).waitFor();

  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  await openAdvancedSettings(page);
  const editor = page.locator("#configuration-json");
  const draft = `${await editor.inputValue()}\n`;
  await editor.fill(draft);
  await editor.evaluate((node) => {
    if (!(node instanceof HTMLTextAreaElement)) {
      throw new Error("Expected the advanced Configuration textarea");
    }
    node.setSelectionRange(2, 7, "forward");
  });
  await waitForIdleFetches(page);
  reads.length = 0;

  const held = await holdRequests(t, page, statusUrl, { once: true, afterServer: true });
  const admittedAgent = nextOverviewRead(page, agentUrl);
  const admittedPermissions = nextOverviewRead(page, permissionsUrl);
  sandbox.state.harness = { state: "lost", code: "SANDBOX_STOPPED" };
  await refocusSandboxOverview(page);
  const admitted = await admittedAgent;
  assert.equal(admitted.status(), 200);
  const fresh = record(record(await admitted.json()).data);
  assert.equal(fresh.status, "active");
  assert.equal(fresh.activeRevisionId, revision.id);
  assert.equal(fresh.desiredRuntimeState, "running");
  assert.equal((await admittedPermissions).status(), 200);
  // On signed main the admission finishes but no Sandbox GET starts. Fail on that missing GET.
  await Promise.race([held.requested, waitForReadmittedSandbox(page)]);
  assert.equal(
    reads.filter((url) => url === statusUrl).length,
    1,
    "one Sandbox GET after admission",
  );

  assert.equal(await serving.getByText("Sandbox running.", { exact: true }).isVisible(), false);
  const lost = nextOverviewRead(page, statusUrl);
  await page.getByText("Still checking…", { exact: true }).waitFor();
  await refocusSandboxOverview(page);
  held.release();
  assert.deepEqual(await sandboxObservation(await lost), [revision.id, "lost"]);
  await serving.getByText("Deploy a new version.", { exact: true }).waitFor();
  assert.equal(await serving.locator(".badge").textContent(), "Sandbox lost");
  await page.waitForFunction(
    () =>
      document.activeElement?.id === "configuration-json" &&
      !document.activeElement.closest("[inert]"),
  );
  assert.equal(await editor.inputValue(), draft);
  assert.deepEqual(
    await editor.evaluate((node) =>
      node instanceof HTMLTextAreaElement
        ? [node.selectionStart, node.selectionEnd, node.selectionDirection]
        : null,
    ),
    [2, 7, "forward"],
  );
  assert.deepEqual(reads.slice().sort(), [agentUrl, permissionsUrl, statusUrl].sort());

  // Keep the warning and recovery step visible until the same version's next read settles.
  const repeated = await holdRequests(t, page, statusUrl, { once: true, afterServer: true });
  const stillLost = nextOverviewRead(page, statusUrl);
  await refocusSandboxOverview(page);
  await repeated.requested;
  assert.ok(await serving.getByText("Sandbox lost", { exact: true }).isVisible());
  assert.ok(await serving.getByText("Deploy a new version.", { exact: true }).isVisible());
  repeated.release();
  assert.deepEqual(await sandboxObservation(await stillLost), [revision.id, "lost"]);
  await waitForReadmittedSandbox(page);
  assert.equal(await serving.locator(".badge").textContent(), "Sandbox lost");

  const unavailable = await holdRequests(t, page, statusUrl, {
    once: true,
    fulfill: apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Sandbox status unavailable."),
  });
  const failed = nextOverviewRead(page, statusUrl);
  await refocusSandboxOverview(page);
  await unavailable.requested;
  unavailable.release();
  assert.equal((await failed).status(), 503);
  await serving.getByText("Sandbox status unknown.", { exact: true }).waitFor();
  await waitForReadmittedSandbox(page);
  assert.equal(await editor.inputValue(), draft);

  // A fresh running observation must also clear a confirmed loss directly.
  await refocusSandboxOverview(page);
  await serving.getByText("Sandbox lost", { exact: true }).waitFor();
  await waitForReadmittedSandbox(page);
  const recovered = nextOverviewRead(page, statusUrl);
  sandbox.state.harness = { state: "running" };
  await refocusSandboxOverview(page);
  assert.deepEqual(await sandboxObservation(await recovered), [revision.id, "running"]);
  await serving.getByText("Sandbox running.", { exact: true }).waitFor();
  await waitForReadmittedSandbox(page);
  assert.equal(await serving.locator(".badge").textContent(), "Not verified");

  // Revoke Agent read after successful foreground admission and before the status request
  // reaches the Controller. The refusal comes from Native IAM on the actual status route.
  const deniedStatus = await holdRequests(t, page, statusUrl, { once: true });
  const denied = nextOverviewRead(page, statusUrl);
  const permissions = nextOverviewRead(page, permissionsUrl);
  await refocusSandboxOverview(page);
  await deniedStatus.requested;
  assert.equal((await permissions).status(), 200);
  restrict(fixture.policy, "read", "agent", { namespaceId: namespace.id, resourceId: agent.id });
  deniedStatus.release();
  const refusal = await denied;
  assert.equal(refusal.status(), 403);
  assert.equal(record(record(await refusal.json()).error).code, "FORBIDDEN");
  await page.getByRole("heading", { name: "Access denied", exact: true }).waitFor();
  assert.equal(await editor.count(), 0);
  assert.equal(await serving.count(), 0);
});

test("Foreground Sandbox observations stay bound to the admitted revision", async (t) => {
  const setup = await sandboxOverviewFixture(t);
  const { fixture, namespace, agent, revision, sandbox } = setup;
  const agentUrl = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`;
  const statusUrl = `${agentUrl}/harness-status`;
  const { page } = await newPage(t, fixture, { browser });
  sandbox.state.harness = { state: "running" };
  await openSandboxDraft(page, setup);
  await liveServing(page).getByText("Sandbox running.", { exact: true }).waitFor();
  await waitForIdleFetches(page);

  // The foreground Agent still identifies A. Activate B before OCC reads the held status.
  const race = await holdRequests(t, page, statusUrl, { once: true });
  const raced = nextOverviewRead(page, statusUrl);
  const admitted = nextOverviewRead(page, agentUrl);
  await refocusSandboxOverview(page);
  const answer = await admitted;
  assert.equal(answer.status(), 200);
  assert.equal(record(record(await answer.json()).data).activeRevisionId, revision.id);
  await Promise.race([race.requested, waitForReadmittedSandbox(page)]);
  assert.equal(race.wasRequested(), true, "same-revision admission starts a new Sandbox GET");
  const replacement = await fixture.seedActiveAgentRevision(namespace.id, agent.id, revision.id);
  sandbox.state.harness = { state: "lost", code: "SANDBOX_STOPPED" };
  race.release();
  assert.deepEqual(await sandboxObservation(await raced), [replacement.revision.id, "lost"]);
  const serving = liveServing(page);
  await serving.getByText("Sandbox status unknown.", { exact: true }).waitFor();
  assert.equal(await serving.locator(".badge").textContent(), "Not verified");
  await waitForReadmittedSandbox(page);
});

for (const previous of ["settled success", "late success", "late 401"] as const) {
  test(`Admitting a replacement retires the old Sandbox during version lookup (${previous})`, async (t) => {
    const setup = await sandboxOverviewFixture(t);
    const { fixture, namespace, agent, revision, sandbox } = setup;
    const { page } = await newPage(t, fixture, { browser });
    const agentUrl = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`;
    const statusUrl = `${agentUrl}/harness-status`;
    const versionsUrl = `${agentUrl}/revisions`;
    let statusReads = 0;
    page.on("request", (request) => {
      if (request.url() === statusUrl && request.method() === "GET") {
        statusReads += 1;
      }
    });
    sandbox.state.harness = { state: "running" };
    const obsolete =
      previous === "settled success"
        ? null
        : await holdRequests(t, page, statusUrl, {
            once: true,
            afterServer: previous === "late success",
            fulfill:
              previous === "late 401"
                ? apiErrorResponse(401, "UNAUTHENTICATED", "Sign in again.")
                : null,
          });
    await openSandboxDraft(page, setup);
    const serving = liveServing(page);
    if (obsolete === null) {
      await serving.getByText("Sandbox running.", { exact: true }).waitFor();
    } else {
      const captured = await obsolete.requested;
      if (previous === "late success") {
        assert.deepEqual(await sandboxObservation(required(captured)), [revision.id, "running"]);
      }
    }
    await waitForIdleFetches(page, { except: new URL(statusUrl).pathname });
    const edit = page.getByRole("button", { name: "Edit Configuration", exact: true });
    await edit.click();
    await openAdvancedSettings(page);
    const editor = page.locator("#configuration-json");
    const original = await editor.inputValue();
    const draft = `${original}\n`;
    await editor.fill(draft);

    const replacement = await fixture.seedActiveAgentRevision(namespace.id, agent.id, revision.id);
    sandbox.state.harness = { state: "lost", code: "SANDBOX_STOPPED" };
    const { promise: extraListHeld, resolve: releaseExtraList } = Promise.withResolvers<void>();
    t.after(() => releaseExtraList());
    let lists = 0;
    const interceptList = async (route: Route) => {
      if (++lists === 2) {
        await extraListHeld;
        await route.fulfill(
          apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Versions unavailable."),
        );
      } else {
        await route.fallback();
      }
    };
    await page.route(versionsUrl, interceptList);
    const admitted = nextOverviewRead(page, agentUrl);
    const admittedList = nextOverviewRead(page, versionsUrl);
    const obsoleteOutcome = obsolete
      ? Promise.race([
          page
            .waitForEvent("requestfailed", {
              predicate: (request) => request.url() === statusUrl,
              timeout: 10_000,
            })
            .then((request) => request.failure()?.errorText),
          nextOverviewRead(page, statusUrl).then((response) => response.status()),
        ])
      : null;
    void obsoleteOutcome?.catch(() => {});
    await refocusSandboxOverview(page);
    const answer = await admitted;
    assert.equal(answer.status(), 200);
    assert.equal(
      record(record(await answer.json()).data).activeRevisionId,
      replacement.revision.id,
    );
    assert.equal((await admittedList).status(), 200);
    await waitForCondition(() => lists === 2, "the replacement starts its extra version list");
    await waitForReadmittedSandbox(page);

    // Let the superseded read answer while the replacement's version list is still parked.
    obsolete?.release();
    if (obsoleteOutcome) {
      assert.equal(await obsoleteOutcome, "net::ERR_ABORTED");
    }
    await waitForIdleFetches(page, { except: new URL(versionsUrl).pathname });
    assert.equal(await serving.locator(".stat-help").textContent(), NO_TEST_REQUEST);
    assert.equal(
      statusReads,
      1,
      "no further Sandbox GET while the replacement version is unresolved",
    );
    assert.equal(await editor.inputValue(), draft);

    const extraList = nextOverviewRead(page, versionsUrl);
    releaseExtraList();
    assert.equal((await extraList).status(), 503);
    await page.unroute(versionsUrl, interceptList);
    await waitForIdleFetches(page);
    assert.equal(await serving.locator(".stat-help").textContent(), NO_TEST_REQUEST);
    assert.equal(await editor.inputValue(), draft);

    const current = nextOverviewRead(page, statusUrl);
    await refocusSandboxOverview(page);
    assert.deepEqual(await sandboxObservation(await current), [replacement.revision.id, "lost"]);
    await serving.getByText("Deploy a new version.", { exact: true }).waitFor();
    await waitForReadmittedSandbox(page);
    assert.equal(await editor.inputValue(), draft);

    // Close the editor before leaving so Back can readmit the draft with the editor closed.
    await page
      .locator(".configuration-draft-editor")
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    await page.getByRole("link", { name: "← Agents", exact: true }).click();
    await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
    await page.goBack();
    await serving.getByText("Deploy a new version.", { exact: true }).waitFor();
    await edit.waitFor();
  });
}

// Recovery leads with the newest failed version; another failed version's record keeps its own
// error, which nothing above repeats (finding 2368).
test("An older failed version's record keeps its own error under a newer failure's recovery", async (t) => {
  const { fixture, namespace } = await readyNamespace(t, "Two failures", runtimeLogs());
  const agent = await fixture.createAgent(namespace.id, "Two Failures", nativeValues("v1"));
  // Never deployed: v1 and then v2 failed.
  const first = await fixture.deployAgent(namespace.id, agent.id);
  const second = await fixture.deployAgent(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, { browser });
  const firstError = await routeFailedRecord(
    page,
    fixture,
    namespace,
    agent,
    first,
    "CONVERGENCE_DEADLINE_EXCEEDED",
  );
  await routeFailedRecord(page, fixture, namespace, agent, second);

  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, first.id, "configuration"));
  const recovery = page.getByRole("region", { name: "Deployment needs attention" });
  await recovery.getByRole("heading", { name: "v2 deployment failed", exact: true }).waitFor();
  const record = await expectVersionRecord(page, "Failed");
  await record
    .getByText(`${required(firstError).code}: ${required(firstError).message}`, { exact: true })
    .waitFor();
  assert.equal(
    await record.getByText("The error and its next step are at the top of this page.").count(),
    0,
  );
});

// Operator-managed harness credentials have no Credentials tab step the reader can take, so a
// rejected credential's recovery offers no Open Credentials link, even with Agent update.
test("Recovery offers no Credentials link for operator-managed harness credentials", async (t) => {
  const { fixture, namespace } = await createRuntimeAuthFixture(t, "Runtime credentials");
  const agent = await fixture.createAgent(
    namespace.id,
    "Runtime Credentials",
    nativeValues("runtime-credentials"),
    { harnessAuth: { method: "runtime" } },
  );
  const failed = await fixture.deployAgent(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, { browser });
  await routeFailedRecord(page, fixture, namespace, agent, failed, "RUNTIME_AUTHENTICATION_FAILED");
  await trackSettledFetches(page);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const recovery = page.getByRole("region", { name: "Deployment needs attention" });
  await recovery
    .getByText("v1 did not deploy successfully (RUNTIME_AUTHENTICATION_FAILED).", {
      exact: false,
    })
    .waitFor();
  await recovery.getByRole("link", { name: "Open v1 Logs" }).waitFor();
  await waitForIdleFetches(page);
  assert.equal(await recovery.getByRole("link", { name: "Open Credentials" }).count(), 0);
});

// Open Credentials leads to the authentication source editor, an Agent update. Each Agent update
// also checks operate on the Harness authentication Source, so an Agent editor without it found
// every Credentials editor disabled (finding 2441). Recovery offers the link only when the
// permission answer allows the update and its source grants.
test("Recovery offers Open Credentials only when an Agent update would pass its source checks", async (t) => {
  const { fixture, namespace } = await readyNamespace(t, "Credentials recovery", runtimeLogs());
  const agent = await fixture.createAgent(namespace.id, "Credentials Recovery", nativeValues("v1"));
  assert.equal(record(agent.harnessAuth).method, "credential_source");
  const failed = await fixture.deployAgent(namespace.id, agent.id);
  const member = await fixture.createNamespaceMember("credentials-recovery", namespace.id, [
    ...AGENT_READ,
    ["update", "agent"],
  ]);
  const { page } = await newPage(t, fixture, { browser });
  await routeFailedRecord(page, fixture, namespace, agent, failed, "RUNTIME_AUTHENTICATION_FAILED");
  await trackSettledFetches(page);
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const permissions = page.waitForResponse((r) => r.url().endsWith(`${path}/permissions`));
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
    member.credentials,
  );
  const answer = record(record(await (await permissions).json()).data);
  assert.equal(answer.update, true);
  assert.equal(answer.agentSourcesOperate, false);
  const recovery = page.getByRole("region", { name: "Deployment needs attention" });
  await recovery
    .getByText("v1 did not deploy successfully (RUNTIME_AUTHENTICATION_FAILED).", {
      exact: false,
    })
    .waitFor();
  await waitForIdleFetches(page);
  assert.equal(await recovery.getByRole("link", { name: "Open Credentials" }).count(), 0);

  // With operate on the Harness authentication Source the same member gets the link.
  const role = fixture.policy.roles.find((role) => role.id === "role-credentials-recovery");
  assert.ok(role);
  role.permissions.push({ action: "operate", resourceKind: "credential_source" });
  await page.reload();
  await recovery.getByRole("link", { name: "Open Credentials", exact: true }).waitFor();
});

// Start listening before navigation. Read and validate the answer after the action.
function watchAgentPermissions(
  page: Page,
  fixture: Fixture,
  namespace: Identified,
  agent: Identified,
) {
  const pending = nextOverviewRead(
    page,
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/permissions`,
  );
  return async () => {
    const response = await pending;
    return fixture.fixtureResponse(
      { status: response.status(), body: await response.json() },
      200,
      AgentCallerPermissionsResponse,
      "read Agent permissions",
    ).data;
  };
}

// Recovery opens the Configuration draft. Saving it needs Configuration
// update and Source operate on each Source the Configuration binds, not an Agent update or the
// Harness authentication Source it checks, so recovery follows the Configuration's own answer
// (finding 2450). Its label says "Open draft" only when that editor is read-only.
test("Recovery offers Open Configuration draft when the caller may edit the Configuration", async (t) => {
  const { fixture, namespace, enroll } = await createSlackSourceConsoleFixture(
    t,
    "Configuration recovery",
    { ...runtimeLogs("console-compute"), filesystemConfiguration: true },
  );
  const bound = (await enroll("Configuration token")).source;
  const agent = await fixture.createAgent(
    namespace.id,
    "Configuration Recovery",
    nativeValues("v1"),
  );
  assert.equal(record(agent.harnessAuth).method, "credential_source");
  const failed = await fixture.deployAgent(namespace.id, agent.id);
  // The failed version predates the Source-bound draft. This fixture's selected IAM Driver does
  // not delegate Source access to Agent principals; recovery concerns the current draft's reader.
  const savedConfiguration = await fixture.request(
    "GET",
    `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
  );
  const changed = await fixture.request(
    "PATCH",
    `/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
    {
      body: {
        values: savedConfiguration.data.values,
        secretBindings: { EXTERNAL_API_TOKEN: { source: bound.ref, delivery: { type: "env" } } },
      },
    },
  );
  assert.equal(changed.status, 200);
  // Configuration read and update, and operate on the one Source the Configuration binds, so a
  // Configuration save would pass; an Agent update would fail on the Harness Credential Source.
  const member = await fixture.createNamespaceMember("configuration-recovery", namespace.id, [
    ...AGENT_READ,
    ["read_logs", "agent"],
    ["update", "agent"],
    ["update", "configuration"],
  ]);
  const role = fixture.policy.roles.find(({ id }) => id === "role-configuration-recovery");
  assert.ok(role);
  const { binding: sourceBinding } = grantRole(fixture.policy, member.principal.id, {
    id: `source-operate-${randomUUID()}`,
    namespaceId: namespace.id,
    permissions: { credential_source: ["operate"] },
    resource: { kind: "credential_source", id: bound.id },
  });
  const { page } = await newPage(t, fixture, { browser });
  const error = persistedDeploymentError("RUNTIME_MODEL_PROBE_FAILED", {
    runtimeFailure: {
      component: "agent",
      check: "model-probe",
      checkedAt: "2026-10-03T08:00:00.000Z",
      code: "MODEL_PROBE_FAILED",
      cause: { kind: "PROBE_STATUS", detail: "model_not_found" },
    },
  });
  await page.route(deploymentRecordUrl(fixture, namespace.id, agent.id, failed.id), (route) =>
    route.fulfill(deploymentStatusResponse(failed, { status: "failed", error })),
  );
  await trackSettledFetches(page);
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const recovery = page.getByRole("region", { name: "Deployment needs attention" });
  // Signs in the first time, then reloads, so each step reads the policy as changed.
  let signedIn = false;
  const shown = async () => {
    const permissions = watchAgentPermissions(page, fixture, namespace, agent);
    if (!signedIn) {
      signedIn = true;
      await login(
        page,
        fixture,
        detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
        member.credentials,
      );
    } else {
      await page.reload();
    }
    const answer = await permissions();
    await recovery
      .getByText("v1 failed its startup model check (RUNTIME_MODEL_PROBE_FAILED).", {
        exact: false,
      })
      .waitFor();
    await waitForIdleFetches(page);
    return answer;
  };
  const links = () => recovery.getByRole("link").allTextContents();
  const without = (action: string, resourceKind: string) =>
    role.permissions.filter(
      (grant) => grant.action !== action || grant.resourceKind !== resourceKind,
    );

  // Log text and runtime status share a tab. Either grant makes the shortcut useful.
  let answer = await shown();
  assert.equal(answer.readLogs, true);
  assert.equal(answer.operate, false);
  assert.equal(answer.configurationUpdate, true);
  assert.equal(answer.configurationSecretsOperate, true);
  assert.equal(answer.agentSourcesOperate, false);
  assert.equal(answer.deploy, false);
  assert.deepEqual(await links(), ["Open Configuration draft", "Open v1 Logs"]);
  await recovery
    .getByText("Ask someone with deploy access to redeploy this Agent.", { exact: false })
    .waitFor();
  // Deploy does not turn an editable Configuration into a draft to read.
  role.permissions.push({ action: "deploy", resourceKind: "agent" });
  answer = await shown();
  assert.equal(answer.deploy, true);
  assert.deepEqual(await links(), ["Open Configuration draft", "Open v1 Logs"]);
  await recovery.getByText("then redeploy this Agent.", { exact: false }).waitFor();

  // Without operate on the bound Source every Configuration save is refused, so the editor is
  // read-only: recovery offers the draft to read and deploy.
  fixture.policy.bindings.splice(fixture.policy.bindings.indexOf(sourceBinding), 1);
  answer = await shown();
  assert.equal(answer.configurationUpdate, true);
  assert.equal(answer.configurationSecretsOperate, false);
  await recovery
    .getByText(
      "Ask a Configuration editor to choose a model this account can use. After they save it, redeploy this Agent.",
      { exact: false },
    )
    .waitFor();
  await recovery.getByRole("link", { name: "Open draft", exact: true }).waitFor();
  assert.deepEqual(await links(), ["Open v1 Logs", "Open draft"]);

  // The inverse: an Agent editor whose Agent update would pass but who may not update the
  // Configuration reads it too, and without deploy recovery offers nothing there.
  role.permissions = [
    ...without("update", "configuration"),
    { action: "operate", resourceKind: "credential_source" },
  ];
  fixture.policy.bindings.push(sourceBinding);
  answer = await shown();
  assert.equal(answer.configurationUpdate, false);
  assert.equal(answer.agentSourcesOperate, true);
  await recovery.getByRole("link", { name: "Open draft", exact: true }).waitFor();
  assert.deepEqual(await links(), ["Open v1 Logs", "Open draft"]);
  role.permissions = without("read_logs", "agent");
  answer = await shown();
  assert.equal(answer.readLogs, false);
  assert.equal(answer.operate, false);
  const draft = recovery.getByRole("link", { name: "Open draft", exact: true });
  await draft.waitFor();
  assert.deepEqual(await links(), ["Open draft"]);
  assert.equal(await draft.getAttribute("class"), "button button--primary");
  const askForLogs = recovery.getByText(
    "Ask someone with log access to check the failed version’s logs.",
    { exact: false },
  );
  await askForLogs.waitFor();

  role.permissions = without("deploy", "agent");
  role.permissions.push({ action: "operate", resourceKind: "agent" });
  answer = await shown();
  assert.equal(answer.deploy, false);
  assert.equal(answer.operate, true);
  assert.equal(answer.readLogs, false);
  const shortcut = recovery
    .getByRole("link", { name: /\bv1\b/ })
    .and(page.locator('[href*="tab=logs"]'));
  assert.equal(await shortcut.isVisible(), true);
  assert.equal((await links()).length, 1);
  await recovery
    .getByText(
      "Ask a Configuration editor to choose a model this account can use. Someone with deploy access must then redeploy this Agent.",
      { exact: false },
    )
    .waitFor();
  // A local text skip must still let the operator return to the failed version's status.
  role.permissions.push({ action: "deploy", resourceKind: "agent" });
  await page.clock.install();
  await shown();
  await draft.waitFor();
  const requests = apiRequests(page, fixture.origin);
  const statusUrl = `${fixture.origin}${path}/deployments/${failed.id}/runtime`;
  const configuration = page.getByRole("tab", { name: "Configuration", exact: true });
  const visitStatus = async () => {
    assert.equal(await shortcut.isVisible(), true, "the operator can return to v1 status");
    assert.deepEqual((await links()).slice(1), ["Open draft"]);
    const status = page.waitForResponse(statusUrl);
    await shortcut.press("Enter");
    assert.equal((await status).status(), 200);
    await page.locator(".runtime-pod").first().waitFor();
    await page.getByText(LOG_TEXT_DENIED).waitFor();
    await waitForIdleFetches(page);
    assert.equal(await versionChooser(page).inputValue(), failed.id);
    for (const name of ["Follow", "Refresh logs", "Download"]) {
      assert.equal(await page.getByRole("button", { name, exact: true }).isDisabled(), true);
    }
  };
  await visitStatus();
  await configuration.press("Enter");
  await waitForIdleFetches(page);
  await visitStatus();
  assert.deepEqual(await links(), ["View v1 runtime status in Logs", "Open draft"]);
  assert.equal(await askForLogs.isVisible(), true);

  // A real refusal on the next poll withdraws only the status shortcut, even before
  // the permission summary can report the revocation.
  const poll = await holdRequests(t, page, statusUrl, { once: true });
  await page.clock.fastForward(10_000);
  await poll.requested;
  await shortcut.press("Tab");
  const focusedDraft = required(await draft.elementHandle());
  const draftHref = required(await draft.getAttribute("href"));
  assert.ok(await focusedDraft.evaluate((node) => node.matches(":focus-visible")));
  const permissions = await holdRequests(t, page, `${fixture.origin}${path}/permissions`);
  restrict(fixture.policy, "operate", "agent", { namespaceId: namespace.id, resourceId: agent.id });
  const refused = page.waitForResponse(statusUrl);
  poll.release();
  assert.equal((await refused).status(), 403);
  await page.getByText(/runtime status is no longer shown/).waitFor();
  assert.deepEqual(await links(), ["Open draft"]);
  assert.ok(
    await focusedDraft.evaluate((node) => node.matches(":focus-visible")),
    "withdrawing the status shortcut keeps keyboard focus on Open draft",
  );
  assert.equal(await draft.getAttribute("class"), "button button--primary");
  assert.equal(await draft.getAttribute("href"), draftHref);
  permissions.release();
  await waitForIdleFetches(page);
  assert.ok(await focusedDraft.evaluate((node) => node.matches(":focus-visible")));
  await configuration.press("Enter");
  await waitForIdleFetches(page);
  assert.deepEqual(await links(), ["Open draft"]);
  assert.ok(!requests.some(({ path }) => path.includes("/runtime/logs")));
});

test("A failed version raises no recovery while the current version is on no loaded page", async (t) => {
  const { fixture, namespace, agent, page } = await agentPage(t, "Paged history", "Paged history");
  const first = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const second = await fixture.seedActiveAgentRevision(namespace.id, agent.id, first.revision.id);
  // v3 is current and serving, but this reader cannot read it; v2, the newest it can read,
  // failed earlier, and v1 is on the next history page (finding 1477).
  const third = await fixture.seedActiveAgentRevision(namespace.id, agent.id, second.revision.id);
  denyRevisionRead(fixture, namespace, third.revision);
  await routeFailedRecord(page, fixture, namespace, agent, second.revision);
  // The older page is held until the test releases it.
  let olderRequests = 0;
  let olderRequested: (() => void) | undefined;
  const requested = new Promise<void>((resolve) => {
    olderRequested = resolve;
  });
  let releaseOlder: (() => void) | undefined;
  const olderGate = new Promise<void>((resolve) => {
    releaseOlder = resolve;
  });
  await routeOneVersionPerPage(page, fixture, namespace, agent, () => {
    olderRequests += 1;
    assert.ok(olderRequested);
    olderRequested();
    return olderGate;
  });
  await trackSettledFetches(page);

  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByRole("heading", { name: "Paged history" }).waitFor();
  const summary = page.locator(".agent-current-summary");
  await summary.getByText("v2 · Failed", { exact: true }).waitFor();
  const statusLine = page.locator(".agent-status-line");
  await statusLine
    .getByText(
      /^The current version, rev_.*, is not among the versions listed, so this page cannot tell whether the failed v2 deployment affects it\. Load older versions to check\.$/,
    )
    .waitFor();
  assert.equal(await page.locator(".deployment-recovery").isHidden(), true);
  assert.equal(await page.getByRole("link", { name: "Open v2 Logs" }).count(), 0);
  assert.equal(await page.getByRole("link", { name: "Open Configuration" }).count(), 0);

  const chooser = versionChooser(page);
  await chooser.focus();
  await page.keyboard.press("Tab");
  const older = page.getByRole("button", { name: "Load older versions", exact: true });
  assert.equal(await older.evaluate((node) => node === globalThis.document.activeElement), true);
  await page.keyboard.press("Enter");
  await requested;
  const loading = page.getByRole("button", { name: "Loading older versions…" });
  await loading.waitFor();
  assert.equal(await loading.evaluate((node) => node === globalThis.document.activeElement), true);
  assert.equal(await loading.getAttribute("aria-disabled"), "true");
  await page.keyboard.press("Enter");
  assert.ok(releaseOlder);
  releaseOlder();
  await chooser
    .locator("option")
    .filter({ hasText: /^v1(?: ·|$)/ })
    .waitFor({ state: "attached" });
  await waitForIdleFetches(page);
  assert.equal(olderRequests, 1);
  assert.equal(await chooser.evaluate((node) => node === globalThis.document.activeElement), true);
  assert.equal(await chooser.inputValue(), "draft");
  assert.equal(await older.count(), 0);
  await statusLine
    .getByText(
      `The current version is one you cannot read, so this page cannot tell whether the failed v2 deployment affects it. ${NEW_VERSIONS_READ}`,
    )
    .waitFor();
  assert.equal(await page.locator(".deployment-recovery").isHidden(), true);
  assert.equal(await page.getByText("v2 deployment failed").count(), 0);
});

for (const name of ["Version details", "View current version"]) {
  test(`Load older versions keeps keyboard focus on ${name}`, async (t) => {
    const details = name === "Version details";
    const { fixture, namespace, agent, page } = await agentPage(t, name, "Version focus");
    const first = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
    const second = await fixture.seedActiveAgentRevision(namespace.id, agent.id, first.revision.id);
    const third = await fixture.seedActiveAgentRevision(namespace.id, agent.id, second.revision.id);
    const reader = await fixture.createNamespaceMember(
      details ? "details-reader" : "current-reader",
      namespace.id,
      AGENT_READ,
    );
    const gate = Promise.withResolvers<void>();
    await routeOneVersionPerPage(page, fixture, namespace, agent, () => gate.promise);
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, first.revision.id, "configuration"),
      reader.credentials,
    );
    const metadata = page.locator(".agent-version-metadata");
    const id = metadata.getByText(first.revision.id, { exact: true });
    const control = details
      ? metadata.getByText(name, { exact: true })
      : page.getByRole("button", { name, exact: true });
    await metadata.waitFor();

    // Move on while history is pending. Only the original keyboard target should receive Enter.
    const url = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/revisions?cursor=older-page`;
    try {
      await Promise.all([
        page.waitForRequest(url),
        page.getByRole("button", { name: "Load older versions", exact: true }).press("Enter"),
      ]);
      await page.keyboard.press("Tab");
      if (details) {
        await page.keyboard.press("Enter");
        await id.waitFor();
      } else {
        await page.keyboard.press("Tab");
      }
      const original = required(await control.elementHandle());
      const focused = () =>
        original.evaluate(
          (node) => node === document.activeElement && node.matches(":focus-visible"),
        );
      assert.ok(await focused(), `${name} has focus while history is pending`);
      const loaded = responseTo(page, "GET", url);
      gate.resolve();
      assert.equal((await loaded).status(), 200);
      await versionOption(page, 2).waitFor({ state: "attached" });
      assert.equal(await versionChooser(page).inputValue(), first.revision.id);
      assert.equal(await id.isVisible(), details);
      assert.ok(await focused(), `${name} keeps focus after history arrives`);
    } finally {
      gate.resolve();
    }
    await page.keyboard.press("Enter");
    if (details) {
      await id.waitFor({ state: "hidden" });
      assert.ok(await control.isVisible());
    } else {
      await waitForChosenVersion(page, 3);
      assert.equal(new URL(page.url()).searchParams.get("revision"), third.revision.id);
      assert.equal(await control.count(), 0);
    }
  });
}

for (const key of ["Escape", "Enter"]) {
  test(`Load older versions leaves a highlighted choice pending until ${key}`, async (t) => {
    const { fixture, namespace, agent, page } = await agentPage(
      t,
      `Pending ${key}`,
      "Paged picker",
    );
    const first = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
    const second = await fixture.seedActiveAgentRevision(namespace.id, agent.id, first.revision.id);
    const third = await fixture.seedActiveAgentRevision(namespace.id, agent.id, second.revision.id);
    // Starting on v1 also exercises a viewed version outside the first page. Inserting
    // v2 above it while the menu is open would silently change which version Down reaches.
    const viewing = key === "Escape" ? first.revision.id : "draft";
    const gate = Promise.withResolvers<void>();
    if (key === "Escape") {
      await page.clock.install();
    }
    await routeOneVersionPerPage(page, fixture, namespace, agent, () => gate.promise);
    await trackSettledFetches(page);
    const start = detailUrl(fixture, namespace.id, agent.id, viewing, "configuration");
    await login(page, fixture, start);
    const chooser = versionChooser(page);
    await chooser.waitFor();
    await waitForIdleFetches(page);
    const url = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/revisions?cursor=older-page`;
    let order: () => Promise<string[]>;
    let events: JSHandle<string[]>;
    const requested = page.waitForRequest(url);
    const loaded = responseTo(page, "GET", url);
    const settled = Promise.allSettled([requested, loaded]);
    try {
      await page.getByRole("button", { name: "Load older versions", exact: true }).press("Enter");
      await requested;
      await page.keyboard.press("Shift+Tab");
      // Loading also redraws the toolbar. Observe the picker that actually receives the keys.
      const original = required(await chooser.elementHandle());
      order = () =>
        original.evaluate((node) =>
          Array.from(node.querySelectorAll("option"), (option) => option.value),
        );
      events = await original.evaluateHandle((node) => {
        const seen: string[] = [];
        for (const type of ["input", "change"]) {
          node.addEventListener(type, (event) => seen.push(event.type), { capture: true });
        }
        return seen;
      });
      // In an open native menu the arrow only highlights v3. Replacing the picker here
      // can make the browser commit v3 before the user gets to accept or cancel it.
      await page.keyboard.press("Alt+ArrowDown");
      await page.keyboard.press(key === "Escape" ? "ArrowUp" : "ArrowDown");
      assert.ok(await chooser.evaluate((node) => node.matches(":focus:open")));
      assert.equal(await chooser.inputValue(), viewing);
    } finally {
      gate.resolve();
      await settled;
    }
    assert.equal((await loaded).status(), 200);
    await waitForIdleFetches(page);
    await nextFrames(page);
    assert.deepEqual(await events.jsonValue(), [], "loading history must not commit a choice");
    assert.equal(page.url(), start.href);
    assert.equal(await chooser.inputValue(), viewing);
    assert.ok(await chooser.evaluate((node) => node.matches(":focus:open")));
    assert.equal(await chooser.locator(`option[value="${second.revision.id}"]`).count(), 1);

    // Chromium can commit the highlighted option even on Escape. Move back to v1
    // before dismissing the native menu to keep viewing it.
    if (key === "Escape") {
      assert.deepEqual(await order(), [
        "draft",
        third.revision.id,
        first.revision.id,
        second.revision.id,
      ]);
      await page.keyboard.press("ArrowDown");
      // Exercise the next closed key before any animation frame can restore the order.
      await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 1000));
      try {
        await page.keyboard.press("Escape");
        assert.deepEqual(await events.jsonValue(), []);
        assert.equal(page.url(), start.href);
        assert.equal(await chooser.inputValue(), viewing);
        assert.ok(await chooser.evaluate((node) => node.matches(":focus:not(:open)")));
        await page.keyboard.press("ArrowUp");
        assert.deepEqual(await order(), [
          "draft",
          third.revision.id,
          second.revision.id,
          first.revision.id,
        ]);
      } finally {
        await page.clock.resume();
      }
    } else {
      await page.keyboard.press("Enter");
    }
    const expected = key === "Escape" ? second.revision : third.revision;
    await waitForChosenVersion(page, expected.revision);
    assert.equal(await chooser.inputValue(), expected.id);
    assert.equal(new URL(page.url()).searchParams.get("revision"), expected.id);
    assert.deepEqual(await events.jsonValue(), ["input", "change"]);
  });
}

// A viewed version on no loaded page shows on its own below the list. When Load older versions
// loads the page that holds it, focus goes to the first newly listed version, not the viewed
// one that was already shown (finding 2115).
test("Load older versions preserves the viewed version and returns focus to its picker", async (t) => {
  const { fixture, namespace, agent, page } = await agentPage(t, "Paged viewed", "Paged viewed");
  const first = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const second = await fixture.seedActiveAgentRevision(namespace.id, agent.id, first.revision.id);
  await fixture.seedActiveAgentRevision(namespace.id, agent.id, second.revision.id);
  await routeOneVersionPerPage(page, fixture, namespace, agent);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, first.revision.id, "configuration"),
  );
  const chooser = versionChooser(page);
  await chooser.waitFor();
  assert.equal(await chooser.inputValue(), first.revision.id);
  const older = page.getByRole("button", { name: "Load older versions", exact: true });
  await older.click();
  await chooser
    .locator("option")
    .filter({ hasText: /^v2(?: ·|$)/ })
    .waitFor({ state: "attached" });
  assert.equal(await chooser.inputValue(), first.revision.id);
  await older.waitFor({ state: "detached" });
  assert.equal(await chooser.evaluate((node) => node === globalThis.document.activeElement), true);
  assert.equal(await chooser.inputValue(), first.revision.id);
});

// A succeeded deployment becomes current, so a different current version on no loaded page may
// be a newer one this reader cannot read; the summary still read "v2 · Completed" with no hint
// (finding 1485, a sibling of 1477).
test("A succeeded version says when the current version is on no loaded page", async (t) => {
  const { fixture, namespace, agent, page } = await agentPage(t, "Paged success", "Paged success");
  const first = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const second = await fixture.seedActiveAgentRevision(namespace.id, agent.id, first.revision.id);
  // v3 is current, but this reader cannot read it; v2, the newest it can read, succeeded
  // earlier, and v1 is on the next history page.
  const third = await fixture.seedActiveAgentRevision(namespace.id, agent.id, second.revision.id);
  denyRevisionRead(fixture, namespace, third.revision);
  await page.route(
    deploymentRecordUrl(fixture, namespace.id, agent.id, second.revision.id),
    (route) => route.fulfill(deploymentStatusResponse(second.revision, { status: "succeeded" })),
  );
  await routeOneVersionPerPage(page, fixture, namespace, agent);

  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await page.getByRole("heading", { name: "Paged success" }).waitFor();
  const summary = page.locator(".agent-current-summary");
  await summary.getByText("v2 · Completed", { exact: true }).waitFor();
  await page
    .locator(".agent-status-line")
    .getByText(
      /^The current version, rev_.*, is not among the versions listed, so this page cannot tell whether it is newer than v2\. Load older versions to check\.$/,
    )
    .waitFor();

  // With every page loaded, the current version is known to be hidden and newer.
  await page.getByRole("button", { name: "Load older versions" }).click();
  await page
    .locator("#revision-selector option")
    .filter({ hasText: /^v1(?: ·|$)/ })
    .waitFor({ state: "attached" });
  await summary.getByText("Newer version hidden", { exact: true }).waitFor();
});

// The page skips the current version's read only when the newest page lists every version the
// reader can read and leaves it out (finding D791). Here it is readable and on an older page: v2,
// a later failed deployment, is the only version on the first page. The page still reads v1.
test("A readable current version on an older page is still read", async (t) => {
  const { fixture, namespace, agent, page } = await agentPage(t, "Paged current", "Paged current");
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  await routeFailedRecord(page, fixture, namespace, agent, revision);
  await routeOneVersionPerPage(page, fixture, namespace, agent);
  await trackSettledFetches(page);
  const snapshotPath = `/namespaces/${namespace.id}/agents/${agent.id}/revisions/${active.revision.id}`;
  const snapshot = page.waitForResponse(
    (response) => new URL(response.url()).pathname === snapshotPath,
  );

  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, undefined, "configuration"),
  );
  await page.getByRole("heading", { name: "Paged current" }).waitFor();
  assert.equal((await snapshot).status(), 200);
  await waitForIdleFetches(page);
  assert.equal(await page.getByText(VERSION_READ_DENIED_HEADING, { exact: true }).count(), 0);
});

test("Recovery offers no draft link without Configuration update or Agent deploy permission", async (t) => {
  const { fixture, namespace, agent, page } = await agentPage(
    t,
    "Read-only recovery",
    "Read-only Agent",
  );
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  // v1 keeps serving; the v2 redeploy failed.
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  await routeFailedRecord(page, fixture, namespace, agent, revision);
  // Agent permissions do not describe this reader's Configuration permissions.
  // Keep the Agent grants fixed while changing only Configuration update.
  for (const action of ["update", "deploy", "operate", "delete"] as const) {
    restrict(fixture.policy, action, "agent", { namespaceId: namespace.id, resourceId: agent.id });
  }
  const noEdit = restrict(fixture.policy, "update", "configuration", {
    namespaceId: namespace.id,
    resourceId: agent.configurationId,
  });
  await trackSettledFetches(page);
  const permissions = watchAgentPermissions(page, fixture, namespace, agent);

  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
  );
  const recovery = page.getByRole("region", { name: "Deployment needs attention" });
  const denied = await permissions();
  assert.partialDeepStrictEqual(denied, {
    update: false,
    deploy: false,
    operate: false,
    delete: false,
    configurationRead: true,
    configurationUpdate: false,
    configurationSecretsOperate: false,
    readLogs: true,
  });
  await recovery.getByText("v2 deployment failed").waitFor();
  assert.equal(await page.getByRole("button", { name: "Open draft" }).count(), 0);
  await waitForIdleFetches(page);
  await assertOnlyRecoveryLogs(recovery);

  liftRestriction(fixture.policy, noEdit);
  const restored = watchAgentPermissions(page, fixture, namespace, agent);
  await page.reload();
  assert.deepEqual(await restored(), {
    ...denied,
    configurationUpdate: true,
    configurationSecretsOperate: true,
  });
  await recovery.getByRole("link", { name: "Open Configuration draft", exact: true }).waitFor();
  assert.deepEqual(await recovery.getByRole("link").allTextContents(), [
    "Open v2 Logs",
    "Open Configuration draft",
  ]);
});

test("Recovery stops offering a failed version's Logs once this page saw log text denied", async (t) => {
  const { fixture, namespace, agent, page } = await agentPage(
    t,
    "Denied logs",
    "Denied logs",
    runtimeLogs(),
  );
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  // v1 keeps serving; the v2 redeploy failed.
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  await routeFailedRecord(page, fixture, namespace, agent, revision);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const recovery = page.getByRole("region", { name: "Deployment needs attention" });
  await recovery
    .getByText(
      `v2 failed its startup model check (RUNTIME_MODEL_PROBE_FAILED). ${PROBE_FAILED_MESSAGE}`,
      { exact: true },
    )
    .waitFor();
  // Revoke log access after the permission check, before the Controller handles the read.
  const logPath = new RegExp(`/deployments/${revision.id}/runtime/logs(\\?|$)`);
  const held = await holdRequests(t, page, logPath, { once: true, method: "GET" });
  const refused = page.waitForResponse(logPath);
  await recovery.getByRole("link", { name: "Open v2 Logs" }).click();
  await held.requested;
  restrict(fixture.policy, "read_logs", "agent", {
    namespaceId: namespace.id,
    resourceId: agent.id,
  });
  held.release();
  const response = await refused;
  assert.equal(response.status(), 403);
  assert.equal(record(record(await response.json()).error).code, "FORBIDDEN");
  await page.getByText(LOG_TEXT_DENIED).waitFor();

  // The denial updates the recovery at once: it says who can check the logs instead of
  // steering the reader into another denied read.
  const askForLogs = recovery.getByText(
    `v2 failed its startup model check (RUNTIME_MODEL_PROBE_FAILED). ${PROBE_FAILED_MESSAGE} Ask someone with log access to check the failed version’s logs.`,
    { exact: true },
  );
  await askForLogs.waitFor();
  assert.deepEqual(await recovery.getByRole("link").allTextContents(), [
    "Open Configuration draft",
  ]);
  // Leaving Logs for another tab of the same version keeps that.
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await askForLogs.waitFor();
  assert.deepEqual(await recovery.getByRole("link").allTextContents(), [
    "Open Configuration draft",
  ]);
  const configuration = recovery.getByRole("link", {
    name: "Open Configuration draft",
    exact: true,
  });
  assert.equal(await configuration.getAttribute("class"), "button button--primary");

  // A later visit in this page session starts without the Logs link too.
  await page.getByRole("link", { name: "← Agents" }).click();
  await page.getByRole("link", { name: "Denied logs" }).click();
  await recovery.getByText("Ask someone with log access", { exact: false }).waitFor();
  await configuration.waitFor();
  assert.deepEqual(await recovery.getByRole("link").allTextContents(), [
    "Open Configuration draft",
  ]);
});

// When a failed newer version replaced the running one, the replacement sentence overrode the
// "ask someone with log access" line, so a reader without log access got no action and no hint
// (finding 1484).
test("A replaced current version still says who can check the logs once Logs is denied", async (t) => {
  const logs = runtimeLogs();
  const { fixture, namespace } = await readyNamespace(t, "Replaced denied", logs);
  // Dedicated deploys stop the previous version's workload before the new one starts.
  const agent = await fixture.createAgent(
    namespace.id,
    "Replaced denied",
    nativeValues("v1", { harnessId: "codex" }),
    {
      executionMode: "dedicated",
    },
  );
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, { browser });
  await routeFailedRecord(page, fixture, namespace, agent, revision);
  await page.route(new RegExp(`/deployments/${revision.id}/runtime/logs(\\?|$)`), (route) =>
    route.fulfill(apiErrorResponse(403, "FORBIDDEN", "Access denied.")),
  );

  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const recovery = page.getByRole("region", { name: "Deployment needs attention" });
  await recovery.getByRole("heading", { name: "This Agent may be offline" }).waitFor();
  // Over a line about serving, the label names the failed version.
  assert.equal(await recovery.locator(".status-label").textContent(), "Deployment failed · v2");
  assert.equal(await recovery.locator(".status-label").isVisible(), true);
  await recovery.getByRole("link", { name: "Open v2 Logs" }).click();
  await page.getByText(LOG_TEXT_DENIED).waitFor();
  await recovery
    .getByText(
      `v2 failed its startup model check (RUNTIME_MODEL_PROBE_FAILED). v1 is still selected, but its runtime was probably stopped for this deployment. ${PROBE_FAILED_MESSAGE} Ask someone with log access to check the failed version’s logs.`,
      { exact: true },
    )
    .waitFor();
  assert.equal(await recovery.getByRole("link", { name: "Open v2 Logs" }).count(), 0);
});

test("Recovery waits for the caller's permission answer before offering the draft link", async (t) => {
  const { FIRST_ACTIVITY_WAIT_MS } = await importConsoleModule("agents/detail.mjs");
  const { fixture, namespace, agent, page } = await agentPage(
    t,
    "Pending permissions",
    "Pending permissions",
  );
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  // v1 keeps serving; the v2 redeploy failed.
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  await routeFailedRecord(page, fixture, namespace, agent, revision);
  const permissions = await holdRequests(
    t,
    page,
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/permissions`,
    // The administrator's real answer, held until released.
    { afterServer: true },
  );

  await page.clock.install();
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const summary = page.locator(".agent-current-summary");
  const failed = summary.getByText("v2 · Failed", { exact: true });
  await failed.waitFor({ state: "attached" });
  await permissions.requested;
  // The pending answer keeps the page hidden until the overview's bounded wait runs out; run it
  // out rather than wait for it.
  await page.clock.fastForward(FIRST_ACTIVITY_WAIT_MS);
  await failed.waitFor();
  // While the answer is pending, the recovery is held rather than offering a draft link
  // the caller may not be allowed to use (finding 1478).
  const recovery = page.getByRole("region", { name: "Deployment needs attention" });
  assert.equal(await page.locator(".deployment-recovery").isHidden(), true);
  assert.equal(await page.getByRole("link", { name: "Open Configuration" }).count(), 0);

  permissions.release();
  await recovery
    .getByText("v2 failed its startup model check (RUNTIME_MODEL_PROBE_FAILED).", { exact: false })
    .waitFor();
  assert.equal(
    await recovery.getByRole("link", { name: "Open v2 Logs" }).getAttribute("class"),
    "button button--primary",
  );
  await recovery.getByRole("link", { name: "Open Configuration draft", exact: true }).waitFor();
});

async function assertOnlyRecoveryLogs(recovery: Locator) {
  const logs = recovery.getByRole("link", { name: "Open v2 Logs" });
  await logs.waitFor();
  assert.equal(await logs.getAttribute("class"), "button button--primary");
  assert.equal(await recovery.getByRole("link", { name: "Open Configuration" }).count(), 0);
  assert.equal(await recovery.getByRole("link").count(), 1);
}

test("Recovery offers no draft link when the caller's permission answer fails", async (t) => {
  const { fixture, namespace, agent, page } = await agentPage(
    t,
    "Failed permissions",
    "Failed permissions",
  );
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  // v1 keeps serving; the v2 redeploy failed.
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  await routeFailedRecord(page, fixture, namespace, agent, revision);
  await page.route(
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/permissions`,
    (route) => route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again later.")),
  );

  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const recovery = page.getByRole("region", { name: "Deployment needs attention" });
  await recovery.getByText("v2 deployment failed").waitFor();
  await assertOnlyRecoveryLogs(recovery);
});

function deployFocusedInView() {
  const active = globalThis.document.activeElement;
  const box = active?.getBoundingClientRect();
  return (
    active?.textContent === "Deploy new version" &&
    box !== undefined &&
    box.top >= 0 &&
    box.bottom <= globalThis.innerHeight
  );
}

// The banner gave every code the same "check the failed version's logs" advice; each code's own
// next step sat in Deployment details, below the fold at phone width (finding 1898). It now
// leads with the API's message and that step's link, in view at desktop and phone width.
for (const c of [
  {
    code: "RUNTIME_AUTHENTICATION_FAILED",
    step: "update or replace the Agent's model credential",
    action: "Open Credentials",
    primary: "Open v1 Logs",
  },
  {
    code: "DEPENDENCY_UNAVAILABLE",
    step: "Deploy again; if it keeps failing",
    action: "Deploy again",
    primary: "Deploy again",
  },
  {
    code: "CONVERGENCE_DEADLINE_EXCEEDED",
    step: "Check its logs and runtime diagnostics",
    action: "Open v1 Logs",
    primary: "Open v1 Logs",
  },
]) {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    const size = `${viewport.width}x${viewport.height}`;
    test(`A failed deployment's banner shows the ${c.code} next step in view at ${size}`, async (t) => {
      const { fixture, namespace } = await readyNamespace(t, `Next step ${c.code}`, runtimeLogs());
      const agent = await fixture.createAgent(namespace.id, "Next Step Agent", nativeValues("v1"));
      // Never deployed: v1 failed.
      const failed = await fixture.deployAgent(namespace.id, agent.id);
      const { page } = await newPage(t, fixture, { browser, context: { viewport } });
      await routeFailedRecord(page, fixture, namespace, agent, failed, c.code);

      await login(
        page,
        fixture,
        new URL(`/console/agents/${agent.id}?namespace=${namespace.id}`, fixture.origin),
      );
      const recovery = page.getByRole("region", { name: "Deployment needs attention" });
      const { message } = persistedDeploymentError(c.code);
      assert.ok(message.includes(c.step), `${c.code}: ${message}`);
      const text = recovery.getByText(`v1 did not deploy successfully (${c.code}). ${message}`, {
        exact: true,
      });
      await text.waitFor();
      const action = recovery.getByRole("link", { name: c.action, exact: true });
      await action.waitFor();
      await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();
      assert.equal(await page.evaluate(() => globalThis.scrollY), 0);
      // The step and its link are on the first screen.
      const inView = (node: Locator) =>
        node.evaluate((element) => {
          const box = element.getBoundingClientRect();
          return { top: box.top, bottom: box.bottom, innerHeight: globalThis.innerHeight };
        });
      const textBox = await inView(text);
      const actionBox = await inView(action);
      t.diagnostic(
        `${c.code} ${size}: text ${JSON.stringify(textBox)} action ${JSON.stringify(actionBox)}`,
      );
      assert.ok(textBox.top < textBox.innerHeight, `the message starts below the fold`);
      assert.ok(actionBox.top < actionBox.innerHeight, `${c.action} starts below the fold`);
      assert.ok(actionBox.bottom <= actionBox.innerHeight, `${c.action} ends below the fold`);
      assert.equal(
        await recovery.getByText("before deploying a new version", { exact: false }).count(),
        0,
      );
      // A danger status block (spec 3.4): the title names the failed version (with nothing else
      // selected, no label above it repeats that, finding 2368), the code ends the message's
      // first sentence, and the page's one primary is Deploy again where the message says to
      // deploy again, else the failed version's Logs; the other actions are secondary.
      assert.equal(await recovery.getAttribute("data-tone"), "danger");
      await recovery.getByRole("heading", { name: "v1 deployment failed", exact: true }).waitFor();
      assert.equal(await recovery.locator(".status-label").isVisible(), false);
      assert.equal(await recovery.locator(".status-body code").textContent(), c.code);
      const actions = await recovery.locator(".status-actions a").evaluateAll((links) =>
        links.map((link) => {
          if (!(link instanceof HTMLAnchorElement)) {
            throw new Error("Expected an action link");
          }
          const box = link.getBoundingClientRect();
          if (!link.parentElement) {
            throw new Error("Expected action row");
          }
          const row = link.parentElement.getBoundingClientRect();
          return {
            name: link.textContent,
            className: link.className,
            fullWidth: Math.abs(box.width - row.width) < 1,
          };
        }),
      );
      assert.deepEqual(
        actions.map((link) => [link.name, link.className]),
        actions.map((link) => [
          link.name,
          link.name === c.primary ? "button button--primary" : "button",
        ]),
      );
      assert.ok(
        actions.some((link) => link.name === c.primary),
        `${c.primary} offered`,
      );
      // The page's only accent-filled control is that primary: the draft's own Deploy new version
      // steps down while the block offers an action.
      assert.deepEqual(
        await page.evaluate(() => {
          const probe = globalThis.document.createElement("div");
          probe.style.backgroundColor = "var(--color-accent)";
          globalThis.document.body.append(probe);
          const accent = globalThis.getComputedStyle(probe).backgroundColor;
          probe.remove();
          return [...globalThis.document.querySelectorAll("a, button")]
            .filter(
              (node) =>
                node.checkVisibility() &&
                globalThis.getComputedStyle(node).backgroundColor === accent,
            )
            .map((node) => node.textContent);
        }),
        [c.primary],
      );
      // At phone width the actions stack, each the block's full width.
      assert.deepEqual(
        actions.map((link) => link.fullWidth),
        actions.map(() => viewport.width < 520),
        JSON.stringify(actions),
      );
      // Only a message that says to deploy again offers it, as the step's own link.
      assert.equal(
        await recovery.getByRole("link", { name: "Deploy again" }).count(),
        c.action === "Deploy again" ? 1 : 0,
      );
      if (c.action === "Deploy again") {
        assert.equal(await action.getAttribute("class"), "button button--primary");
        // It opens the draft with its Deploy new version in view.
        await action.click();
        // The link scrolls smoothly; wait for it to settle with Deploy new version focused.
        await page.waitForFunction(deployFocusedInView);
        const deploy = page.getByRole("button", { name: "Deploy new version" });
        const deployBox = await inView(deploy);
        assert.ok(
          deployBox.top >= 0 && deployBox.bottom <= deployBox.innerHeight,
          `Deploy new version in view: ${JSON.stringify(deployBox)}`,
        );
      }
    });
  }
}

// Codes the console shows as a neutral ending, not a failure (`agents/list.mts`), so they need no
// step.
const NEUTRAL_DEPLOYMENT_CODES = [
  "REPOSITORY_REVISION_SUPERSEDED",
  "REVISION_STOPPED",
  "REVISION_SUPERSEDED",
];

// Every failed deployment code names its cause and a next step, and the banner chooses its actions
// from OCC's step table, not from the message's words (findings 1898, 2537). The table lists each
// code once, and every code the message switch handles is in it unless the console shows it as
// neutral (finding 2572): a rewording that drops the step, or a new code missing from the table,
// fails here.
test("Every failed deployment code has its own message and next step", async () => {
  const steps = {
    "deploy-again": [
      "ACTOR_REVOKED",
      "AGENT_GATEWAY_UNAVAILABLE",
      "COMPUTE_DRIVER_MISMATCH",
      "DEPENDENCY_UNAVAILABLE",
      "EXECUTION_ADMISSION_UNAVAILABLE",
      "EXECUTION_ADMISSION_WITHDRAWN",
      "HARNESS_AUTH_SOURCE_CHANGED",
      "HARNESS_DESCRIPTOR_MISMATCH",
      "INVALID_SECRET_BINDINGS",
      "KUBERNETES_API_UNAVAILABLE",
      "LEASE_EXPIRED",
      "NAMESPACE_NOT_READY",
      "REPOSITORY_BINDING_CHANGED",
      "REPOSITORY_CREDENTIAL_DEADLINE_EXCEEDED",
      "REPOSITORY_DRIVER_MISMATCH",
      "REPOSITORY_EXECUTION_CHANGED",
      "REPOSITORY_EXECUTION_CLOSED",
      "REPOSITORY_EXECUTION_REDEPLOY_REQUIRED",
      "REPOSITORY_EXECUTION_REPLACED",
      "REPOSITORY_EXECUTION_UNVERIFIED",
      "REPOSITORY_GIT_ROUTE_BLOCKED",
      "REPOSITORY_GIT_TOKEN_PENDING",
      "REPOSITORY_GIT_TOKEN_QUARANTINED",
      "REPOSITORY_PROXY_ADMISSION_MISMATCH",
      "REPOSITORY_REVISION_STOPPED",
      "REPOSITORY_SESSION_NO_LONGER_CURRENT",
      "REPOSITORY_SESSION_RECOVERY_UNSAFE",
      "REVISION_SNAPSHOT_CONFLICT",
      "SANDBOX_ADMISSION_LIMIT_REACHED",
      "SANDBOX_GATEWAY_UNAVAILABLE",
    ],
    // The runtime ran: the banner keeps the Logs link, or says who can read the logs.
    logs: [
      "AGENT_GATEWAY_UNAUTHORIZED",
      "CONVERGENCE_DEADLINE_EXCEEDED",
      "HARNESS_CREDENTIAL_BOOTSTRAP_FAILED",
      "HARNESS_CREDENTIAL_BOOTSTRAP_TIMEOUT",
      "INVALID_DRIVER_OBSERVATION",
      "INVALID_REPOSITORY_DRIVER_OBSERVATION",
      "RUNTIME_AUTHENTICATION_FAILED",
      "RUNTIME_CPU_STARVED",
      "RUNTIME_LOGIN_FAILED",
      "RUNTIME_MODEL_PROBE_FAILED",
      "RUNTIME_MODEL_PROBE_TIMEOUT",
      "RUNTIME_STARTUP_FAILED",
      "RUNTIME_STATE_LOCK_UNVERIFIED",
      "UNKNOWN_FAILURE",
    ],
    // A setting, grant or stored record must change first.
    change: [
      "AUTHORIZATION_DENIED",
      "BACKEND_UNAVAILABLE",
      "CREDENTIAL_GATEWAY_MISMATCH",
      "CREDENTIAL_SOURCE_ENVIRONMENT_CONFLICT",
      "CREDENTIAL_SOURCE_UNAVAILABLE",
      "CREDENTIAL_WITHDRAWN",
      "DEVELOPMENT_MODE_REQUIRED",
      "EGRESS_PROVIDER_UNAVAILABLE",
      "GATEWAY_CREDENTIAL_DELIVERY_REFUSED",
      "GITHUB_APP_CONFIGURATION_REQUIRED",
      "HARNESS_AUTH_REQUIRED",
      "HARNESS_AUTH_SOURCE_UNAVAILABLE",
      "INVALID_ACTIVE_REVISION",
      "INVALID_ADMITTED_REVISION",
      "INVALID_AGENT_PRINCIPAL",
      "INVALID_GATEWAY_CONFIGURATION",
      "INVALID_HARNESS_AUTH",
      "INVALID_REPOSITORY_ATTEMPT_OWNER",
      "INVALID_REVISION_OWNER",
      "INVALID_TARGET",
      "KUBERNETES_SECRET_WRITE_FORBIDDEN",
      "OAUTH_RECONNECT_REQUIRED",
      "PLUGIN_DRIVER_MISMATCH",
      "REPOSITORY_BINDING_UNAVAILABLE",
      "REPOSITORY_GIT_PROFILE_UNSUPPORTED",
      "REPOSITORY_GIT_SENDER_UNQUALIFIED",
      "REPOSITORY_POLICY_PLACEMENT_UNSUPPORTED",
      "REPOSITORY_PREPARED_ADMISSION_UNAVAILABLE",
      "REPOSITORY_RUNTIME_UNSUPPORTED",
      "REPOSITORY_STANDING_APPROVAL_REMOVED",
      "REPOSITORY_STANDING_POLICY_CHANGED",
      "RUNTIME_CODEX_PERMISSION_POLICY_INCOMPATIBLE",
      "RUNTIME_CODEX_REQUIREMENTS_TOO_LARGE",
      "SANDBOX_GATEWAY_UNAUTHORIZED",
      "SANDBOX_HARNESS_UNSUPPORTED",
      "SANDBOX_POD_LABELS_NOT_PERMITTED",
      "SANDBOX_POLICY_REJECTED",
      "SANDBOX_RECREATION_REQUIRED",
      "SANDBOX_WORKLOAD_IMMUTABLE",
      "SANDBOX_REPOSITORY_RECIPIENT_UNVERIFIED",
      "SANDBOX_SECRET_ENVIRONMENT_UNSUPPORTED",
      "SECRET_BINDING_UNAVAILABLE",
      "SECRET_DRIVER_MISMATCH",
      "SERVICE_ACCOUNT_BACKEND_MISMATCH",
      "WORKSPACE_NODE_SETUP_EXPIRED",
      "WORKSPACE_SETUP_REFUSED",
      "WORKSPACE_SETUP_UNSUPPORTED",
    ],
  };
  assert.deepEqual(
    Object.keys(DEPLOYMENT_FAILURE_STEPS).sort(),
    Object.values(steps).flat().sort(),
  );
  // The codes OCC's message switch handles (`deploymentErrorMessage` in deployment-work-status.ts).
  const source = await readFile(
    new URL("../../packages/occ/src/deployment-work-status.ts", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("function deploymentErrorMessage(");
  const body = source.slice(start, source.indexOf("    default:", start));
  const handled = [...body.matchAll(/case "([A-Z0-9_]+)":/gu)].map((match) => required(match[1]));
  assert.ok(handled.length > NEUTRAL_DEPLOYMENT_CODES.length, "message switch found");
  assert.deepEqual(
    handled.filter((code) => !NEUTRAL_DEPLOYMENT_CODES.includes(code)).sort(),
    Object.keys(DEPLOYMENT_FAILURE_STEPS).sort(),
  );
  // A failed first deployment copies its message into the provisioning status, whose schema caps
  // error.message (finding 2571).
  const messageSchema = record(AgentProvisioningStatusSchema.properties.error.properties.message);
  const cap = messageSchema.maxLength;
  assert.ok(typeof cap === "number");
  const fallback = persistedDeploymentError("UNLISTED_FAILURE_CODE").message;
  for (const [step, codes] of Object.entries(steps)) {
    for (const code of codes) {
      assert.equal(deploymentFailureStep(code), step, code);
      const { message } = persistedDeploymentError(code);
      // Each code has its own text: the cause, then a step (at least two sentences).
      assert.notEqual(message, fallback, code);
      assert.ok(message.length <= cap, `${code}: ${message.length}`);
      assert.ok(message.split(/[.:;] /u).length >= 2, `${code}: ${message}`);
      assert.doesNotMatch(message, /reconciliation failed/u, code);
      // The banner offers Deploy again for these, so the text says to deploy again too.
      if (step === "deploy-again") {
        assert.match(message, /\b(?:deploy again|deploy a new version)\b/iu, `${code}: ${message}`);
      }
    }
  }
  // An unlisted code keeps the logs step its fallback text names.
  assert.equal(deploymentFailureStep("UNLISTED_FAILURE_CODE"), "logs");
  assert.match(fallback, /\blogs\b/u);
  assert.equal(deploymentFailureStep(undefined), "logs");
});

// Show the recovery step for each failure. Offer Deploy again only when it can help.
for (const c of [
  { code: "EXECUTION_ADMISSION_UNAVAILABLE", deployAgain: true },
  { code: "INVALID_REVISION_OWNER", deployAgain: false },
  { code: "OAUTH_RECONNECT_REQUIRED", deployAgain: false },
  { code: "GITHUB_APP_CONFIGURATION_REQUIRED", deployAgain: false },
]) {
  test(`A failed deployment's banner shows the ${c.code} step without logs advice`, async (t) => {
    const { fixture, namespace, agent, page } = await agentPage(t, `Step ${c.code}`, "Step Agent");
    const revision = await fixture.deployAgent(namespace.id, agent.id);
    await routeFailedRecord(page, fixture, namespace, agent, revision, c.code);

    await login(
      page,
      fixture,
      new URL(`/console/agents/${agent.id}?namespace=${namespace.id}`, fixture.origin),
    );
    const recovery = page.getByRole("region", { name: "Deployment needs attention" });
    const { message } = persistedDeploymentError(c.code);
    await recovery
      .getByText(`v1 did not deploy successfully (${c.code}). ${message}`, { exact: true })
      .waitFor();
    if (c.deployAgain) {
      const again = recovery.getByRole("link", { name: "Deploy again", exact: true });
      await again.waitFor();
      assert.equal(await again.getAttribute("class"), "button button--primary");
    } else {
      // The actions render together; with Logs shown, a Deploy again would be too.
      await recovery.getByRole("link", { name: "Open v1 Logs" }).waitFor();
      assert.equal(await recovery.getByRole("link", { name: "Deploy again" }).count(), 0);
    }
    assert.equal(
      await recovery.getByText("before deploying a new version", { exact: false }).count(),
      0,
    );
  });
}

// A draft whose Configuration this caller cannot read builds no Deploy new version, so Deploy
// again would lead nowhere and push the usable Logs link down.
test("A failed deployment's banner offers no Deploy again once the Configuration read is denied", async (t) => {
  const { fixture, namespace, agent, page } = await agentPage(
    t,
    "Deploy again unreadable",
    "Unreadable Configuration Agent",
  );
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  await routeFailedRecord(page, fixture, namespace, agent, revision, "DEPENDENCY_UNAVAILABLE");
  const configurationPath = `${fixture.origin}/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  await page.route(configurationPath, (route) =>
    route.request().method() === "GET"
      ? route.fulfill(apiErrorResponse(403, "FORBIDDEN", "Access denied."))
      : route.fallback(),
  );
  const denied = responseTo(page, "GET", configurationPath);

  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  assert.equal((await denied).status(), 403);
  const recovery = page.getByRole("region", { name: "Deployment needs attention" });
  await recovery
    .getByText(persistedDeploymentError("DEPENDENCY_UNAVAILABLE").message, { exact: false })
    .waitFor();
  const logs = recovery.getByRole("link", { name: "Open v1 Logs" });
  await logs.waitFor();
  await page.waitForFunction(
    () =>
      globalThis.document.querySelector(".deployment-recovery-actions .button--primary")
        ?.textContent === "Open v1 Logs",
  );
  assert.equal(await recovery.getByRole("link", { name: "Deploy again" }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Deploy new version" }).count(), 0);
});

// From the current version's page, Deploy again opens the draft at its deploy step too.
test("A failed deployment's Deploy again opens the draft's deploy step from another version", async (t) => {
  const { fixture, namespace } = await readyNamespace(t, "Deploy again elsewhere");
  const agent = await fixture.createAgent(namespace.id, "Elsewhere Agent", nativeValues("v1"));
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  // v1 keeps serving; the v2 redeploy failed.
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: { width: 390, height: 844 } },
  });
  await routeFailedRecord(page, fixture, namespace, agent, revision, "DEPENDENCY_UNAVAILABLE");

  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
  );
  const again = page
    .getByRole("region", { name: "Deployment needs attention" })
    .getByRole("link", { name: "Deploy again" });
  await again.waitFor();
  await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();
  await again.click();
  await page.waitForURL((next) => next.searchParams.get("revision") === "draft");
  await page.waitForFunction(deployFocusedInView);
});

// Deploy again leads to the draft's deploy, so a caller who cannot deploy is not offered it.
test("A failed deployment's banner offers Deploy again only with deploy permission", async (t) => {
  const { fixture, namespace, agent, page } = await agentPage(
    t,
    "Deploy again denied",
    "No Deploy Agent",
  );
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  // v1 keeps serving; the v2 redeploy failed.
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  await routeFailedRecord(page, fixture, namespace, agent, revision, "DEPENDENCY_UNAVAILABLE");
  const noDeploy = restrict(fixture.policy, "deploy", "agent", {
    namespaceId: namespace.id,
    resourceId: agent.id,
  });
  const permissions = watchAgentPermissions(page, fixture, namespace, agent);
  const configuration = nextOverviewRead(
    page,
    `${fixture.origin}/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
  );

  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const recovery = page.getByRole("region", { name: "Deployment needs attention" });
  const denied = await permissions();
  assert.partialDeepStrictEqual(denied, {
    update: true,
    deploy: false,
    operate: true,
    delete: true,
    configurationRead: true,
    configurationUpdate: true,
    configurationSecretsOperate: true,
    readLogs: true,
  });
  assert.equal((await configuration).status(), 200);
  await recovery
    .getByText(persistedDeploymentError("DEPENDENCY_UNAVAILABLE").message, { exact: false })
    .waitFor();
  const deploy = page.getByRole("button", { name: "Deploy new version", exact: true });
  await deploy.waitFor();
  assert.equal(await deploy.isDisabled(), true);
  const logs = recovery.getByRole("link", { name: "Open v2 Logs" });
  await logs.waitFor();
  assert.equal(await logs.getAttribute("class"), "button button--primary");
  assert.equal(await recovery.getByRole("link", { name: "Deploy again" }).count(), 0);

  liftRestriction(fixture.policy, noDeploy);
  const restored = watchAgentPermissions(page, fixture, namespace, agent);
  await page.reload();
  assert.deepEqual(await restored(), { ...denied, deploy: true });
  const again = recovery.getByRole("link", { name: "Deploy again" });
  await again.waitFor();
  assert.equal(await again.getAttribute("class"), "button button--primary");
});

function line(second: number, raw: string) {
  return { time: `2026-09-30T12:00:${String(second).padStart(2, "0")}.000000001Z`, raw };
}

// Opening the Logs tab by URL scrolled to the log view before the runtime status strip above
// it had filled. The strip's Pod cards then pushed the output down, out of a phone screen:
// CLS 0.11-0.17 at desktop and 0.555 at 390x844 (finding 1413). At phone width the menu
// button's margin also collapsed through body and moved the whole page on every load.
test("opening the Logs tab by URL does not move the page", async (t) => {
  const logs = runtimeLogs();
  const { fixture, namespace } = await readyNamespace(t, "Steady logs", logs);
  const agent = await fixture.createAgent(namespace.id, "Steady Logs Agent", nativeValues("v1"));
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  logs.computeDriver.state.lines = Array.from({ length: 30 }, (_, index) =>
    line(index, `startup line ${index}`),
  );
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 1280, height: 720 },
  ]) {
    const { page } = await newPage(t, fixture, { browser, context: { viewport } });
    // The runtime status read settles after the page has scrolled to the Logs tab, as on a
    // live cluster where it takes about a second.
    await page.route(
      `${deploymentRecordUrl(fixture, namespace.id, agent.id, active.revision.id)}/runtime`,
      async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 700));
        await route.continue().catch(() => {});
      },
    );
    await trackSettledFetches(page);
    await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
    await page.getByRole("link", { name: "Steady Logs Agent" }).waitFor();
    await page.addInitScript(recordLayoutShifts);
    // A full load, so no recent input excuses a shift.
    await page.goto(detailUrl(fixture, namespace.id, agent.id, active.revision.id, "logs").href);
    await page.getByText("startup line 29", { exact: false }).waitFor();
    await waitForChosenVersion(page);
    await page.evaluate(() => globalThis.document.fonts.ready);
    // The slow status read and every other read have landed and painted.
    await waitForIdleFetches(page);
    await nextFrames(page);
    const { shift, shifts } = await takeLayoutShifts(page);
    t.diagnostic(`${viewport.width}x${viewport.height} shift ${shift}: ${JSON.stringify(shifts)}`);
    assert.ok(shift < 0.01, `${viewport.width}x${viewport.height} shift ${shift}`);
    // The output held back for the first reads still opens at its newest line.
    assert.ok(
      await page
        .getByRole("log", { name: "Runtime log output" })
        .evaluate((pane) => pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 24),
    );
  }
});

// A slow runtime read must not shift the Logs output once the tab opens.
test("opening the Logs tab keeps its output steady", async (t) => {
  const logs = runtimeLogs();
  const { fixture, namespace } = await readyNamespace(t, "Steady logs tab", logs);
  const agent = await fixture.createAgent(namespace.id, "Steady Logs Tab", nativeValues("v1"));
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  logs.computeDriver.state.lines = Array.from({ length: 30 }, (_, index) =>
    line(index, `startup line ${index}`),
  );
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 1280, height: 720 },
  ]) {
    const { page } = await newPage(t, fixture, { browser, context: { viewport } });
    // The status read settles well after the click's 500 ms input window, as on a live cluster.
    await page.route(
      `${deploymentRecordUrl(fixture, namespace.id, agent.id, active.revision.id)}/runtime`,
      async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        await route.continue().catch(() => {});
      },
    );
    await trackSettledFetches(page);
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
    );
    await waitForChosenVersion(page);
    await page.getByRole("button", { name: "Stop Agent" }).waitFor();
    await page.evaluate(() => globalThis.document.fonts.ready);
    // A reader scrolls the tabs into view, then selects Logs once the page is still.
    const logsTab = page.getByRole("tab", { name: "Logs", exact: true });
    await logsTab.evaluate((tab) => tab.scrollIntoView({ block: "center" }));
    await waitForIdleFetches(page);
    await nextFrames(page);
    await page.evaluate(recordLayoutShifts);
    await logsTab.click();
    await page.getByText("startup line 29", { exact: false }).waitFor();
    // The slow status read and every other read have landed and painted.
    await waitForIdleFetches(page);
    await nextFrames(page);
    // Measure the Logs view. Headless Chromium also reports a body shift at
    // phone width after any tab click, on main as well, that a reader does not see.
    const { shifts } = await takeLayoutShifts(page);
    const shift = shifts
      .filter((entry) => entry.sources.some((source) => /agent-logs|log-/.test(source.node)))
      .reduce((sum, entry) => sum + entry.value, 0);
    t.diagnostic(`${viewport.width}x${viewport.height} shift ${shift}: ${JSON.stringify(shifts)}`);
    assert.ok(shift < 0.01, `${viewport.width}x${viewport.height} shift ${shift}`);
    assert.equal(await page.getByRole("region", { name: "Danger zone" }).count(), 0);
  }
});

// On a slow link the overview showed once its bounded wait ran out, and the failed version's
// banner landed above it about a second later, pushing Selected for service and Share Agent down:
// CLS 0.149 at 400 ms per request (finding 1489). The overview now waits for the latest
// deployment's outcome, and for a failure the caller's permission answer, within a longer bound.
test("a failed version's banner does not move the overview on a slow link", async (t) => {
  const { fixture, namespace } = await readyNamespace(t, "Slow banner");
  const agent = await fixture.createAgent(namespace.id, "Slow Banner", nativeValues("v1"));
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  // v1 keeps serving; the v2 redeploy failed.
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  // Every Namespace read takes 600 ms, so the latest deployment's outcome lands about 1.2 s
  // after the page renders, as on the live slow link where the shift was measured. The second
  // pass also answers the caller's permission read after that outcome.
  for (const permissionsDelay of [600, 1400]) {
    const { page } = await newPage(t, fixture, { browser });
    await routeFailedRecord(page, fixture, namespace, agent, revision);
    await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
    await page.getByRole("link", { name: "Slow Banner" }).waitFor();
    await page.route(`${fixture.origin}/namespaces/**`, async (route) => {
      const delay = route.request().url().endsWith("/permissions") ? permissionsDelay : 600;
      await new Promise((resolve) => setTimeout(resolve, delay));
      await route.fallback().catch(() => {});
    });
    await page.addInitScript(recordLayoutShifts);
    await trackSettledFetches(page);
    // A full load, so no recent input excuses a shift.
    await page.goto(detailUrl(fixture, namespace.id, agent.id, "draft", "configuration").href);
    const recovery = page.getByRole("region", { name: "Deployment needs attention" });
    await recovery
      .getByText("v2 failed its startup model check (RUNTIME_MODEL_PROBE_FAILED).", {
        exact: false,
      })
      .waitFor();
    await page
      .locator(".agent-current-summary")
      .getByText("v2 · Failed", { exact: true })
      .waitFor();
    await page.evaluate(() => globalThis.document.fonts.ready);
    // Every slow read has landed and painted.
    await waitForIdleFetches(page);
    await nextFrames(page);
    const { shift, shifts } = await takeLayoutShifts(page);
    t.diagnostic(`permissions ${permissionsDelay} ms: shift ${shift}: ${JSON.stringify(shifts)}`);
    assert.ok(shift < 0.01, `permissions ${permissionsDelay} ms: shift ${shift}`);
    // A failure known before the page shows leads it, above the overview (finding 1655 moves
    // only a card that lands later), and a later render of the shown card, as a tab change
    // makes, leaves it there.
    const leadsOverview = () =>
      recovery.evaluate((card) => {
        function html(value: unknown): HTMLElement {
          if (!(value instanceof HTMLElement)) {
            throw new Error("Expected an HTML element");
          }
          return value;
        }
        return Boolean(
          card.compareDocumentPosition(
            html(card.ownerDocument.querySelector(".agent-overview-status")),
          ) & globalThis.Node.DOCUMENT_POSITION_FOLLOWING,
        );
      });
    assert.equal(await leadsOverview(), true);
    const plugins = page.locator(".agent-tabs").getByRole("tab", { name: "Plugins", exact: true });
    await plugins.click();
    await page.locator('.agent-tabs [aria-selected="true"]', { hasText: "Plugins" }).waitFor();
    assert.equal(await leadsOverview(), true, "a tab change keeps the card above the overview");
  }
});

// When Deployment activity's first read outlasts FIRST_ACTIVITY_WAIT_MS the page shows without
// it, and the record landing later moved the version tabs: down 227 px for a running deploy, up
// 65 px for a completed one (finding 2163). The stand-in is now the folded panel's one row, and a
// late first record fills it without opening it, since the summary above shows the outcome. The
// summary's note and the viewed version's record keep their rows, so nothing above the tabs moves
// at desktop or phone width. Only a failure's card, which leads the page (finding 2094), and the
// viewed version's own failure or read error, which its record states in full, may move them.
test("a late first deployment read moves nothing above the version tabs", async (t) => {
  const { FIRST_ACTIVITY_WAIT_MS } = await importConsoleModule("agents/detail.mjs");
  const { fixture, namespace } = await readyNamespace(t, "Late activity");
  const agent = await fixture.createAgent(namespace.id, "Late Activity", nativeValues("v1"));
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: consoleViewports[0] },
  });
  // Each load's first read of the record waits for the case's answer.
  let answer: Promise<Parameters<Route["fulfill"]>[0]> | null = null;
  let requested: (() => void) | null = null;
  await page.route(
    deploymentRecordUrl(fixture, namespace.id, agent.id, revision.id),
    async (route) => {
      requested?.();
      // A poll from the page a later goto replaced is answered into nothing.
      await route.fulfill(await requiredAnswer(answer)).catch(() => {});
    },
  );
  await trackSettledFetches(page);
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  await page.clock.install();
  const summary = page.getByRole("region", { name: "Agent state at a glance" });
  const activity = deploymentActivity(page);
  const record = page.locator(".version-deployment-record");
  // Positions in the page at each width: the version tabs, the overview (the facts and
  // Deployment activity) and the viewed version's record.
  const measure = async () => {
    const sizes = [];
    for (const viewport of consoleViewports) {
      await page.setViewportSize(viewport);
      await nextFrames(page);
      sizes.push(
        await page.evaluate(() => {
          const box = (selector: string) => {
            const node = globalThis.document.querySelector(selector);
            const rect = node?.getBoundingClientRect();
            return rect ? { top: rect.top + globalThis.scrollY, height: rect.height } : null;
          };
          return {
            tabs: box(".agent-tabs")?.top,
            overview: box(".agent-overview-status"),
            record: box(".version-deployment-record")?.height ?? 0,
            diagnostics: box(".version-diagnostics")?.height ?? 0,
          };
        }),
      );
    }
    await page.setViewportSize(required(consoleViewports[0]));
    return sizes;
  };
  // Control: a pending record read before the page shows opens its details as before, and the
  // summary keeps a status note for both successful and delayed updates.
  answer = Promise.resolve(deploymentStatusResponse(revision, { status: "running" }));
  await page.goto(detailUrl(fixture, namespace.id, agent.id, "draft", "configuration").href);
  await page.locator(".agent-detail-pending").waitFor({ state: "detached" });
  await expectDeploymentOutcome(page, "In progress", { folded: false });
  const freshnessNote = summary.locator(":scope > div:nth-child(2) > p");
  assert.equal(await freshnessNote.textContent(), "Latest update received.");
  assert.equal(await freshnessNote.evaluate((node) => node.checkVisibility()), true);

  const unavailable = apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Service unavailable.");
  const outcomes: {
    status: DeploymentResponseOptions["status"] | "read error";
    label: string;
    stillOn: string[];
  }[] = [
    { status: "succeeded", label: "Completed", stillOn: ["draft", "version"] },
    { status: "running", label: "In progress", stillOn: ["draft", "version"] },
    { status: "failed", label: "Failed", stillOn: [] },
    { status: "read error", label: "Unavailable", stillOn: ["draft"] },
  ];
  for (const c of outcomes) {
    for (const view of ["draft", "version"]) {
      const name = `${c.status} on the ${view}`;
      let respond: ((value: Parameters<Route["fulfill"]>[0]) => void) | undefined;
      answer = new Promise<Parameters<Route["fulfill"]>[0]>((resolve) => {
        respond = resolve;
      });
      const read = new Promise<void>((resolve) => {
        requested = resolve;
      });
      const selected = view === "draft" ? "draft" : revision.id;
      await page.goto(detailUrl(fixture, namespace.id, agent.id, selected, "configuration").href);
      await read;
      // The held read keeps the page hidden until the overview's bounded wait runs out; run it
      // out rather than wait for it.
      await page.clock.fastForward(FIRST_ACTIVITY_WAIT_MS);
      await page.locator(".agent-detail-pending").waitFor({ state: "detached" });
      await page.locator(settledView).waitFor();
      await page.evaluate(() => globalThis.document.fonts.ready);
      // The stand-in is one panel without controls: no empty panel, Refreshing… or "has not
      // loaded" comes first.
      assert.equal(await activity.count(), 1);
      await activity
        .getByText("Loading the most recent visible deployment…")
        .waitFor({ state: "attached" });
      assert.equal(await activity.getByRole("button").count(), 0);
      const before = await measure();

      assert.ok(respond);
      respond(
        c.status === "read error"
          ? unavailable
          : deploymentStatusResponse(revision, {
              status: c.status,
              error:
                c.status === "failed"
                  ? persistedDeploymentError("RUNTIME_MODEL_PROBE_FAILED")
                  : null,
            }),
      );
      await summary.getByText(`v1 · ${c.label}`, { exact: true }).waitFor();
      await activity
        .getByRole("button", { name: "Refresh deployment", includeHidden: true })
        .waitFor({ state: "attached" });
      if (c.status === "read error") {
        // Folded, so hidden.
        await activity.getByRole("alert", { includeHidden: true }).waitFor({ state: "attached" });
      } else {
        await expectDeploymentOutcome(page, c.label, { folded: true });
      }
      if (c.status === "failed") {
        await page.getByRole("region", { name: "Deployment needs attention" }).waitFor();
      }
      if (view !== "draft") {
        await (c.status === "read error"
          ? record.getByRole("alert", { includeHidden: true }).waitFor({ state: "attached" })
          : expectVersionRecord(page, c.label));
      }
      await waitForIdleFetches(page);
      assert.equal(await deploymentDetailsOpen(page), false, `${name}: the details stay folded`);
      assert.equal(await activity.count(), 1);
      const after = await measure();
      t.diagnostic(`${name}: ${JSON.stringify({ before, after })}`);
      for (const [index, { width }] of consoleViewports.entries()) {
        const [was, is] = [before[index], after[index]];
        assert.ok(was && is && was.overview && is.overview);
        assert.ok(typeof was.tabs === "number" && typeof is.tabs === "number");
        // The overview keeps its height; the tabs move only as far as a card above it pushes it
        // and the viewed version's record grows.
        const near = (actual: number, expected: number, what: string) =>
          assert.ok(Math.abs(actual - expected) < 1, `${name} at ${width}: ${what}`);
        near(is.overview.height, was.overview.height, "the overview keeps its height");
        near(
          is.tabs - was.tabs,
          is.overview.top - was.overview.top,
          "deployment evidence below the tabs does not move them",
        );
        if (c.stillOn.includes(view)) {
          near(is.tabs, was.tabs, "the tabs stay");
        }
      }
    }
  }
});

// The version's detail is in view: its top edge at (or, where the page cannot scroll that far,
// below) the window's top, inside the upper half of the window.
function versionDetailInView() {
  function html(value: unknown): HTMLElement {
    if (!(value instanceof HTMLElement)) {
      throw new Error("Expected an HTML element");
    }
    return value;
  }

  const top = html(
    globalThis.document.querySelector(".agent-version-detail"),
  ).getBoundingClientRect().top;
  return globalThis.scrollY > 0 && top >= -1 && top < globalThis.innerHeight / 2;
}

const focusedTab = (page: Page) =>
  page.evaluate(() => {
    const active = globalThis.document.activeElement;
    return active?.closest(".agent-tabs") && active.getAttribute("aria-selected") === "true"
      ? active.textContent
      : null;
  });

// A failed deployment's "Open Configuration" (or "Open draft") changed only the URL: the
// window stayed at the top, under the banner, while the draft sat 1110-3168 px below the fold, so
// the link looked dead (finding 1586). Every way the link opens its tab now brings it into view and
// focuses it: the draft already open below, another tab of the draft, and another version.
const editorLabel = "Open Configuration draft";
for (const c of [
  { name: "the open draft", entry: "draft", tab: "configuration", label: editorLabel },
  { name: "another draft tab", entry: "draft", tab: "plugins", label: editorLabel },
  { name: "another version", entry: "active", tab: "configuration", label: editorLabel },
  {
    name: "another version without update",
    entry: "active",
    tab: "configuration",
    label: "Open draft",
    update: false,
  },
]) {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    const size = `${viewport.width}x${viewport.height}`;
    test(`A failed deployment's ${c.label} link brings ${c.name} into view at ${size}`, async (t) => {
      const { fixture, namespace } = await readyNamespace(t, `Recovery ${c.name} ${size}`);
      const agent = await fixture.createAgent(namespace.id, "Recovery Agent", nativeValues("v1"));
      // Never deployed: v1 failed its startup model check. "another version" first deploys v1.
      const active =
        c.entry === "active" ? await fixture.seedActiveAgentRevision(namespace.id, agent.id) : null;
      const failed = await fixture.deployAgent(namespace.id, agent.id);
      const { page } = await newPage(t, fixture, { browser, context: { viewport } });
      await routeFailedRecord(page, fixture, namespace, agent, failed);
      if (c.update === false) {
        restrict(fixture.policy, "update", "agent", {
          namespaceId: namespace.id,
          resourceId: agent.id,
        });
        restrict(fixture.policy, "update", "configuration", {
          namespaceId: namespace.id,
          resourceId: agent.configurationId,
        });
      }
      const permissions =
        c.update === false ? watchAgentPermissions(page, fixture, namespace, agent) : undefined;
      const url =
        c.entry === "active"
          ? detailUrl(fixture, namespace.id, agent.id, required(active).revision.id, c.tab)
          : c.tab === "configuration"
            ? // The Agent's own address: a never-deployed Agent opens its draft.
              new URL(`/console/agents/${agent.id}?namespace=${namespace.id}`, fixture.origin)
            : detailUrl(fixture, namespace.id, agent.id, "draft", c.tab);
      await login(page, fixture, url);
      const recovery = page.getByRole("region", { name: "Deployment needs attention" });
      if (permissions) {
        assert.partialDeepStrictEqual(await permissions(), {
          update: false,
          deploy: true,
          operate: true,
          delete: true,
          configurationRead: true,
          configurationUpdate: false,
          readLogs: true,
        });
      }
      const open = recovery.getByRole("link", { name: c.label, exact: true });
      await open.waitFor();
      await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();
      assert.equal(await page.evaluate(() => globalThis.scrollY), 0);
      // The detail starts low in the first screen or below it: with the Deployment details folded
      // under the card (finding 2094), it can start above the fold at 1440.
      const start = await page.evaluate(() => {
        function html(value: unknown): HTMLElement {
          if (!(value instanceof HTMLElement)) {
            throw new Error("Expected an HTML element");
          }
          return value;
        }
        return (
          html(globalThis.document.querySelector(".agent-version-detail")).getBoundingClientRect()
            .top / globalThis.innerHeight
        );
      });
      assert.ok(start >= 0.5, `the version's detail starts ${start} windows down`);

      await open.click();
      // The draft already open below keeps its address.
      if (c.entry !== "draft" || c.tab !== "configuration") {
        await page.waitForURL(
          (next) =>
            next.searchParams.get("revision") === "draft" &&
            next.searchParams.get("tab") === "configuration",
        );
      }
      await page.getByRole("heading", { name: "Configuration draft" }).waitFor();
      await page.waitForFunction(versionDetailInView);
      assert.equal(await focusedTab(page), "Configuration");

      if (c.entry === "active" && c.update !== false) {
        // Forward should resume the scrolled editor where Back left it. An offscreen
        // page heading would send the next keystroke back to the top of the page.
        const view = page.locator(settledView);
        await view.getByRole("button", { name: "Edit Configuration", exact: true }).click();
        const editor = view.getByLabel("Configuration JSON", { exact: true });
        const original = required(await editor.elementHandle());
        const draft = `${await editor.inputValue()} `;
        await page.keyboard.press("Control+End");
        await page.keyboard.insertText(" ");
        await page.keyboard.press("Shift+ArrowLeft");
        await nextFrames(page);
        const place = () =>
          original.evaluate((node) => {
            if (!(node instanceof HTMLTextAreaElement)) {
              throw new Error("Expected the Configuration textarea");
            }
            const { top, bottom, left, right } = node.getBoundingClientRect();
            return {
              focused: node.matches(":focus-visible"),
              inView:
                top < globalThis.innerHeight &&
                bottom > 0 &&
                left < globalThis.innerWidth &&
                right > 0,
              selection: [node.selectionStart, node.selectionEnd, node.selectionDirection],
              scrollTop: node.scrollTop,
            };
          });
        const before = await place();
        assert.ok(before.focused && before.inView && before.scrollTop > 0);
        assert.deepEqual(before.selection, [draft.length - 1, draft.length, "backward"]);
        assert.equal(await editor.inputValue(), draft);

        const sessionUrl = `${fixture.origin}/api/auth/session`;
        const sessionRead = { once: true, method: "GET", afterServer: true };
        const account = page.locator(":is(.account-toggle, .topbar-avatar):visible");
        for (const timing of ["ordinary", "tab return", "focus moved"]) {
          await page.goBack();
          await view.getByRole("heading", { name: "Configuration snapshot" }).waitFor();
          await nextFrames(page);
          assert.deepEqual(await page.locator("h1:focus").allTextContents(), ["Recovery Agent"]);

          if (timing === "ordinary") {
            await page.goForward();
          } else {
            // The first successful read is still held when returning to the tab starts its own.
            const forward = await holdRequests(t, page, sessionUrl, sessionRead);
            await page.goForward();
            assert.equal((await forward.requested)?.status(), 200);
            const resumed = await holdRequests(t, page, sessionUrl, sessionRead);
            // Chrome can report focus on the holding heading on either side of visibilitychange.
            // Exercise both event orders across the two existing viewport cases.
            await page.evaluate((focusFirst) => {
              const refocus = () =>
                document.activeElement?.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
              if (focusFirst) {
                refocus();
              }
              document.dispatchEvent(new Event("visibilitychange"));
              if (!focusFirst) {
                refocus();
              }
            }, viewport.width === 390);
            assert.equal((await resumed.requested)?.status(), 200);
            if (timing === "focus moved") {
              await account.focus();
              assert.equal(await account.evaluate((node) => node === document.activeElement), true);
            }
            const delivered = responseTo(page, "GET", sessionUrl);
            resumed.release();
            assert.equal((await delivered).status(), 200);
            forward.release();
          }

          await editor.waitFor();
          await nextFrames(page);
          assert.equal(await editor.inputValue(), draft);
          const returned = await place();
          if (timing === "focus moved") {
            assert.equal(await account.evaluate((node) => node === document.activeElement), true);
            assert.equal(await inViewport(account), true);
            assert.equal(returned.focused, false);
            assert.deepEqual(returned.selection, before.selection);
            assert.equal(
              returned.scrollTop,
              before.scrollTop,
              "Forward preserves the editor scroll when focus moves to Account",
            );
          } else {
            assert.equal(returned.focused, true, "Forward restores focus to the draft editor");
            assert.deepEqual(returned, before);
          }
        }
      }
    });
  }
}

// The link's own page scrolls at once for a reader who asked for reduced motion.
test("A failed deployment's recovery link scrolls without motion under reduced motion", async (t) => {
  const { fixture, namespace } = await readyNamespace(t, "Recovery reduced motion");
  const agent = await fixture.createAgent(namespace.id, "Still Agent", nativeValues("v1"));
  const failed = await fixture.deployAgent(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: { width: 390, height: 844 }, reducedMotion: "reduce" },
  });
  await routeFailedRecord(page, fixture, namespace, agent, failed);
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const open = page
    .getByRole("region", { name: "Deployment needs attention" })
    .getByRole("link", { name: "Open Configuration draft", exact: true });
  await open.waitFor();
  await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();
  // A modified or middle click (open in a new tab or window) is left to the browser.
  const taken = await open.evaluate((link) =>
    [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }].map(
      (modifier) => {
        let prevented;
        globalThis.addEventListener(
          "click",
          (event) => {
            prevented = event.defaultPrevented;
            event.preventDefault();
          },
          { once: true },
        );
        link.dispatchEvent(
          new globalThis.MouseEvent("click", { bubbles: true, cancelable: true, ...modifier }),
        );
        return prevented;
      },
    ),
  );
  assert.deepEqual(taken, [false, false, false, false, false]);
  // Click and read the position in one task: an instant scroll has already landed.
  const top = await open.evaluate((link) => {
    function html(value: unknown): HTMLElement {
      if (!(value instanceof HTMLElement)) {
        throw new Error("Expected an HTML element");
      }
      return value;
    }

    if (!(link instanceof HTMLElement)) {
      throw new Error("Expected an HTML link");
    }
    link.click();
    return html(globalThis.document.querySelector(".agent-version-detail")).getBoundingClientRect()
      .top;
  });
  assert.ok(Math.abs(top) <= 1, `the version's detail is at ${top} px right after the click`);
  assert.equal(await focusedTab(page), "Configuration");
});

// A version whose deploy is running, and a page at `viewport` for it. Once the test routes its
// record, open() signs in to its Access tab (where Share Agent is), or to `tab`, under a fake clock
// and waits for it to settle.
async function pendingDeploy(
  t: TestContext,
  viewport: { width: number; height: number },
  name: string,
  fixtureOptions?: object,
) {
  const size = `${viewport.width}x${viewport.height}`;
  const { fixture, namespace } = await readyNamespace(t, `${name} deploy ${size}`, fixtureOptions);
  const agent = await fixture.createAgent(namespace.id, `${name} Deploy`, nativeValues("v1"));
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const pending = await fixture.deployAgent(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, { browser, context: { viewport } });
  await trackSettledFetches(page);
  const recordUrl = deploymentRecordUrl(fixture, namespace.id, agent.id, pending.id);
  const open = async (outcome = "In progress", tab = "access", heldReadPath?: string) => {
    await page.clock.install({ time: new Date("2026-10-16T12:00:00Z") });
    await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, pending.id, tab));
    await expectDeploymentOutcome(page, outcome, { reveal: false });
    await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();
    if (tab === "access") {
      await page.getByRole("heading", { name: "Share Agent" }).waitFor();
    }
    await waitForIdleFetches(page, { except: heldReadPath });
  };
  return { page, recordUrl, agent, pending, open };
}

// Pause just ahead of the page's own time so only the test advances subsequent polls.
async function pauseDeploymentClock(page: Page) {
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(new Date(now + 1000));
}

async function pollDeployment(
  page: Page,
  recordUrl: string,
  intervalMs: number,
  expectedStatus = 200,
) {
  const [response] = await Promise.all([
    responseTo(page, "GET", recordUrl),
    page.clock.runFor(intervalMs),
  ]);
  assert.equal(response.status(), expectedStatus);
}

test("Unchanged deployment polls preserve selected Draft readiness text", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { page, recordUrl, pending, open } = await pendingDeploy(
    t,
    { width: 1440, height: 900 },
    "Draft readiness",
  );
  let record = deploymentStatusResponse(pending, { status: "queued" });
  const unavailable = apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Service unavailable.");
  let statusCode = 200;
  await page.route(recordUrl, async (route, request) => {
    if (request.method() !== "GET") {
      return route.fallback();
    }
    await route.fulfill(statusCode === 200 ? record : unavailable);
  });
  await open("Queued", "configuration");
  await page.locator(".agent-toolbar-actions").getByRole("button", { name: "Open draft" }).click();
  const actions = page.locator(".agent-draft-actions .card-actions");
  const status = actions.getByRole("status");
  const deploy = actions.getByRole("button", { name: "Deploy new version" });
  const queued = "v2 was queued at the last check.";
  const running = "v2 was in progress at the last check.";
  await page.locator(settledView).waitFor();
  await expectDeploymentOutcome(page, "Queued", { reveal: false });
  await waitForEnabled(deploy);
  await waitForIdleFetches(page);
  await pauseDeploymentClock(page);
  assert.equal(await status.textContent(), queued);
  assert.equal(await deploy.isEnabled(), true);
  assert.equal(await deploy.getAttribute("aria-description"), queued);

  const poll = async (expectedStatus: number) => {
    statusCode = expectedStatus;
    await pollDeployment(page, recordUrl, DEPLOYMENT_POLL_MS, expectedStatus);
    await waitForIdleFetches(page);
  };
  record = deploymentStatusResponse(pending, { status: "running" });
  await poll(200);
  assert.equal(await status.textContent(), running);
  assert.equal(await deploy.isEnabled(), true);
  assert.equal(await deploy.getAttribute("aria-description"), running);

  await status.selectText();
  const selection = () => page.evaluate(() => globalThis.getSelection()?.toString());
  assert.equal(await selection(), running);

  for (const expectedStatus of [200, 503]) {
    await poll(expectedStatus);
    assert.equal(await status.textContent(), running);
    assert.equal(await deploy.getAttribute("aria-description"), running);
    assert.equal(
      await selection(),
      running,
      `Draft readiness text remains selected after a ${expectedStatus} deployment read`,
    );
  }

  await page.getByRole("button", { name: "Edit Configuration", exact: true }).click();
  const editor = page.locator("#configuration-json");
  await editor.fill(`${await editor.inputValue()}\n`);
  await status.filter({ hasText: CONFIGURATION_EDITS_PENDING }).waitFor();
  assert.equal(await deploy.isEnabled(), false);
  assert.equal(await deploy.getAttribute("aria-description"), null);
});

test("Draft shows deployment in progress for the selected version until it completes", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { fixture, namespace } = await readyNamespace(t, "Selected deployment");
  const agent = await fixture.createAgent(namespace.id, "Selected Deployment", nativeValues("v1"));
  // The worker can select the version for service before activation finishes.
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, { browser });
  await trackSettledFetches(page);
  await page.clock.install();
  const recordUrl = deploymentRecordUrl(fixture, namespace.id, agent.id, revision.id);
  let deployment = deploymentStatusResponse(revision, { status: "running" });
  await page.route(recordUrl, (route) => route.fulfill(deployment));
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration"),
  );
  await expectDeploymentOutcome(page, "In progress", { reveal: false });
  await page.getByText("Current version · read-only admitted snapshot.", { exact: true }).waitFor();
  await page.locator(".agent-toolbar-actions").getByRole("button", { name: "Open draft" }).click();

  const actions = page.locator(".agent-draft-actions .card-actions");
  const status = actions.getByRole("status");
  const deploy = actions.getByRole("button", { name: "Deploy new version" });
  const running = "v1 was in progress at the last check.";
  await waitForEnabled(deploy);
  await waitForIdleFetches(page);
  await pauseDeploymentClock(page);
  assert.equal(await status.textContent(), running);
  assert.equal(await deploy.getAttribute("aria-description"), running);

  deployment = deploymentStatusResponse(revision, { status: "succeeded" });
  await pollDeployment(page, recordUrl, DEPLOYMENT_POLL_MS);
  await expectDeploymentOutcome(page, "Completed", { reveal: false });
  await status.filter({ hasText: /^Credentials ready\.$/ }).waitFor();
  assert.equal(await deploy.getAttribute("aria-description"), null);
});

// A deploy in progress rewrote the deployment record and diagnostics on every 5 s poll, about half
// of them unchanged, and moved Share Agent twice: down when the first attempt was recorded and
// up when the deploy settled, CLS 0.024 (finding 1598). An unchanged poll now touches no node, a
// changed one only what changed, and the details keep their space until the deploy is over. Kept
// after that, the space was an empty band under the outcome (finding 2369), so the settle gives
// it back.
for (const viewport of consoleViewports) {
  const size = `${viewport.width}x${viewport.height}`;
  test(`deployment polls touch only what changed and keep Share Agent in place at ${size}`, async (t) => {
    const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
    const { page, recordUrl, pending, open } = await pendingDeploy(t, viewport, "Quiet");
    // The fixture has no deployment worker: serve the record a deploy reports as it runs.
    let record: DeploymentResponseOptions = { status: "running" };
    // Set to hold the record's reads until the test releases them.
    let recordGate: Promise<void> | null = null;
    await page.route(recordUrl, async (route) => {
      await recordGate;
      await route.fulfill(deploymentStatusResponse(pending, record));
    });
    await open();
    await pauseDeploymentClock(page);
    await page.evaluate(() => globalThis.document.fonts.ready);
    const summaryNote = page
      .getByRole("region", { name: "Agent state at a glance" })
      .getByText("Latest visible deployment", { exact: true })
      .locator("..")
      .locator("p");
    await summaryNote.evaluate((note) => {
      globalThis.pollChanges = [];
      new globalThis.MutationObserver((records) => {
        for (const change of records) {
          const where =
            change.target instanceof Element ? change.target : change.target.parentElement;
          if (!where) {
            throw new Error("Expected a mutation element");
          }
          if (where === note && change.type === "childList") {
            globalThis.pollChanges.push("childList latest deployment summary note");
            continue;
          }
          const region = where.closest(
            ".version-diagnostics, .version-deployment-record, .deployment-evidence, .agent-overview-status",
          );
          globalThis.pollChanges.push(
            `${change.type} ${region?.className ?? "page"} > ${where.className || where.nodeName}: ${change.attributeName ?? ""}`,
          );
        }
      }).observe(globalThis.document, {
        attributes: true,
        characterData: true,
        childList: true,
        subtree: true,
      });
    });
    const shareTop = () =>
      page.evaluate(() => {
        function html(value: unknown): HTMLElement {
          if (!(value instanceof HTMLElement)) {
            throw new Error("Expected an HTML element");
          }
          return value;
        }
        return (
          html(globalThis.document.querySelector(".agent-access")).getBoundingClientRect().top +
          globalThis.scrollY
        );
      });
    const firstTop = await shareTop();
    const poll = async () => {
      await pollDeployment(page, recordUrl, DEPLOYMENT_POLL_MS);
      await waitForIdleFetches(page);
    };

    await poll();
    assert.deepEqual(await page.evaluate(() => globalThis.pollChanges.splice(0)), []);

    // The first attempt is recorded.
    record = {
      status: "running",
      attempt: { at: new Date("2026-10-16T12:00:20.000Z"), code: "REVISION_INCOMPLETE" },
    };
    await poll();
    const wait = "Waiting for the runtime to become ready.";
    const activityWait = deploymentActivity(page).getByText(wait, { exact: true });
    await activityWait.waitFor({ state: "attached" });
    assert.equal(await summaryNote.textContent(), wait);
    // A patched row drops the attributes the new one lacks: the result is no longer muted.
    assert.equal(await activityWait.getAttribute("class"), null);
    const changed = await page.evaluate(() => globalThis.pollChanges.splice(0));
    const summaryMutation = "childList latest deployment summary note";
    assert.equal(changed.filter((entry) => entry === summaryMutation).length, 1);
    assert.ok(changed.some((entry) => entry.includes("deployment-evidence")));
    // The attempt updates the summary note and activity details. The record and diagnostics
    // still read the same, and the rest of the overview stays in place.
    assert.ok(
      changed.every((entry) => entry === summaryMutation || entry.includes("deployment-evidence")),
      `only the summary note and activity were written: ${changed.join(" | ")}`,
    );
    const attemptTop = await shareTop();

    // Open the activity before using its manual refresh control.
    await showDeploymentTab(page);

    // Refresh pressed during a poll shows busy and reads once the poll lands.
    let releaseRecord: (() => void) | undefined;
    recordGate = new Promise<void>((resolve) => {
      releaseRecord = resolve;
    });
    const held = page.waitForRequest(recordUrl);
    await page.clock.runFor(DEPLOYMENT_POLL_MS);
    await held;
    const refresh = page.getByRole("button", { name: "Refresh deployment" });
    await refresh.click();
    assert.equal(await refresh.getAttribute("aria-disabled"), "true");
    const queued = page.waitForRequest(recordUrl);
    recordGate = null;
    assert.ok(releaseRecord);
    releaseRecord();
    await queued;
    await waitForIdleFetches(page);
    assert.equal(await refresh.getAttribute("aria-disabled"), "false");

    // The deploy settles.
    record = { status: "succeeded" };
    await poll();
    await expectDeploymentOutcome(page, "Completed", { folded: false });
    await waitForIdleFetches(page);
    assert.equal(await summaryNote.textContent(), "Latest update received.");
    // The settled details end just under the outcome, their last line: only the details' own
    // padding is left, not the reserved band of about 150 px.
    const band = await page.evaluate(() => {
      function html(value: unknown): HTMLElement {
        if (!(value instanceof HTMLElement)) {
          throw new Error("Expected an HTML element");
        }
        return value;
      }

      const content = html(globalThis.document.querySelector(".deployment-evidence-content"));
      const outcome = html(content.querySelector(".deployment-outcome"));
      return {
        minHeight: content.style.minHeight,
        below: content.getBoundingClientRect().bottom - outcome.getBoundingClientRect().bottom,
      };
    });
    assert.equal(band.minHeight, "");
    assert.ok(band.below < 40, `${band.below} px under the outcome`);
    await page.getByRole("tab", { name: "Access", exact: true }).click();
    await page.getByRole("heading", { name: "Share Agent", exact: true }).waitFor();
    const settledTop = await shareTop();
    t.diagnostic(`${size} Share Agent at ${firstTop}, ${attemptTop}, ${settledTop}`);
    assert.ok(Math.abs(attemptTop - firstTop) <= 1, `moved ${attemptTop - firstTop} px`);
    assert.ok(settledTop <= firstTop + 1, `moved down ${settledTop - firstTop} px`);
  });
}

// Exercise the real Controller page and reads; only the deployment response models a
// worker transition. A terminal poll must not make its automatic overview reread look manual.
for (const refreshDuring of ["terminal poll", "automatic overview reread"]) {
  test(
    `terminal deployment refresh stays quiet and coalesces a click during ${refreshDuring}`,
    { timeout: 30_000 },
    async (t) => {
      const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
      const { page, recordUrl, pending, open } = await pendingDeploy(
        t,
        { width: 1440, height: 900 },
        "Terminal refresh",
        { recordOperations: true },
      );
      const agentUrl = recordUrl.split("/deployments/")[0];
      assert.ok(agentUrl);
      const revisionsUrl = `${agentUrl}/revisions`;
      let terminal = false;
      let terminalReads = 0;
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      t.after(() => {
        assert.ok(release);
        release();
      });
      let held: (() => void) | undefined;
      const holding = new Promise<void>((resolve) => {
        held = resolve;
      });
      // Completion now reuses the verified record; hold the actual overview read.
      if (refreshDuring === "automatic overview reread") {
        await page.route(agentUrl, async (route) => {
          if (!terminal) {
            await route.continue();
            return;
          }
          const response = await route.fetch();
          assert.ok(held);
          held();
          await gate;
          await route.fulfill({ response });
        });
      }
      await page.route(recordUrl, async (route) => {
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        const body = record(await response.json());
        assert.equal(record(body.data).deploymentId, pending.id);
        assert.equal(record(body.data).status, "queued");
        record(body.data).status = terminal ? "succeeded" : "running";
        record(body.data).progress = null;
        if (terminal && ++terminalReads === 1 && refreshDuring === "terminal poll") {
          assert.ok(held);
          held();
          await gate;
        }
        await route.fulfill({ response, json: body });
      });
      await open();
      await pauseDeploymentClock(page);
      await showDeploymentTab(page);
      const refresh = page.getByRole("button", { name: "Refresh deployment", exact: true });
      await refresh.hover();
      await refresh.focus();
      await page.clock.runFor(400);
      const original = await refresh.elementHandle();
      const appearance = () =>
        original.evaluate((button) => ({
          connected: button.isConnected,
          focused: globalThis.document.activeElement === button,
          hovered: button.matches(":hover"),
          label: button.textContent,
          disabled: button.getAttribute("aria-disabled"),
          background: globalThis.getComputedStyle(button).backgroundColor,
        }));
      const before = await appearance();
      assert.equal(before.disabled, "false");
      assert.equal(before.hovered, true);
      assert.notEqual(before.background, "rgba(0, 0, 0, 0)");
      await original.evaluate((button) => {
        globalThis.refreshDisabledChanges = [];
        new globalThis.MutationObserver((changes) => {
          globalThis.refreshDisabledChanges.push(...changes.map((change) => change.oldValue));
        }).observe(button, {
          attributes: true,
          attributeFilter: ["aria-disabled"],
          attributeOldValue: true,
        });
      });
      const reads = { record: 0, agent: 0, revisions: 0 };
      page.on("request", (request) => {
        if (request.method() !== "GET") {
          return;
        }
        if (request.url() === recordUrl) {
          reads.record += 1;
        } else if (request.url() === agentUrl) {
          reads.agent += 1;
        } else if (request.url() === revisionsUrl) {
          reads.revisions += 1;
        }
      });

      terminal = true;
      await page.clock.runFor(DEPLOYMENT_POLL_MS);
      await holding;
      if (refreshDuring === "automatic overview reread") {
        await waitForCondition(
          () => reads.agent === 1 && reads.revisions === 1,
          "automatic full overview reads started",
        );
      }
      await page.clock.runFor(400);
      assert.deepEqual(
        await appearance(),
        before,
        "unattended reads retain the stationary hover and focus",
      );
      assert.deepEqual(await page.evaluate(() => globalThis.refreshDisabledChanges), []);
      assert.equal(await refresh.evaluate((button, prior) => button === prior, original), true);

      // An operator click acknowledges immediately, then waits for the quiet read. Repeated
      // activation cannot queue another full batch, even when the poll also found completion.
      await refresh.click();
      assert.equal(await refresh.getAttribute("aria-disabled"), "true");
      await original.evaluate((button) => {
        if (!(button instanceof HTMLElement)) {
          throw new Error("Expected an HTML button");
        }
        button.click();
      });
      const manual = await holdRequests(t, page, agentUrl, { once: true, afterServer: true });
      assert.ok(release);
      release();
      await manual.requested;
      assert.equal(await refresh.getAttribute("aria-disabled"), "true");
      assert.equal(await refresh.evaluate((button, prior) => button === prior, original), true);
      manual.release();
      await waitForIdleFetches(page);
      await page.clock.runFor(400);
      assert.deepEqual(await appearance(), before);
      await expectDeploymentOutcome(page, "Completed", { folded: false });
      // Terminal records stop polling. A second interval also exposes an accidentally queued batch.
      await page.clock.runFor(DEPLOYMENT_POLL_MS * 2);
      await waitForIdleFetches(page);
      const fullReads = refreshDuring === "terminal poll" ? 1 : 2;
      assert.deepEqual(reads, { record: 2, agent: fullReads, revisions: fullReads });
      assert.equal(await refresh.evaluate((button, prior) => button === prior, original), true);
    },
  );
}

// A queued deploy's details list when its next attempt is eligible; the first claim drops that
// line. The first load measured the details before the page placed them, so no height was kept
// and the open details shrank by a line, moving Share Agent up, when the deploy moved from Queued
// to In progress (finding 2456).
test("a deploy's details keep their queued height when its first claim starts", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { page, recordUrl, pending, open } = await pendingDeploy(
    t,
    { width: 1440, height: 900 },
    "Claimed",
  );
  let record: DeploymentResponseOptions = { status: "queued" };
  await page.route(recordUrl, (route) => route.fulfill(deploymentStatusResponse(pending, record)));
  await open("Queued");
  await pauseDeploymentClock(page);
  await page.evaluate(() => globalThis.document.fonts.ready);
  const measure = () =>
    page.evaluate(() => {
      function html(value: unknown): HTMLElement {
        if (!(value instanceof HTMLElement)) {
          throw new Error("Expected an HTML element");
        }
        return value;
      }
      return {
        details: html(
          globalThis.document.querySelector(".deployment-evidence-content"),
        ).getBoundingClientRect().height,
        tabs:
          html(globalThis.document.querySelector(".agent-tabs")).getBoundingClientRect().top +
          globalThis.scrollY,
      };
    });
  await page.getByRole("tab", { name: "Deployment", exact: true }).click();
  const queued = await measure();
  await page.getByText(/^Eligible for next attempt:/).waitFor();

  record = { status: "running" };
  await pollDeployment(page, recordUrl, DEPLOYMENT_POLL_MS);
  await waitForIdleFetches(page);
  await expectDeploymentOutcome(page, "In progress");
  assert.equal(await page.getByText(/^Eligible for next attempt:/).count(), 0);
  const claimed = await measure();
  t.diagnostic(`details ${queued.details} -> ${claimed.details} px`);
  assert.ok(queued.details > 0);
  assert.ok(
    Math.abs(claimed.details - queued.details) <= 1,
    `details ${queued.details} -> ${claimed.details} px`,
  );
  assert.ok(Math.abs(claimed.tabs - queued.tabs) <= 1, `moved ${claimed.tabs - queued.tabs} px`);
});

// Finding 3016 (dogfood r64, D826): on the Deployment tab of the version being deployed, a reader
// of its deployment record lost their place when the deploy settled. The details above the record
// give back the rows of the pending attempt then (finding 2369), and as the browser's scroll anchor
// they moved the record up by that height (94 px at 1440 and 118 px at 390 in dogfood) with the
// scroll position unchanged. The browser anchors on the first box crossing the top of the view:
// here the details at 390 and their "Latest visible deployment" label at 1440. Neither is an
// anchor any more, so the page scrolls by the change and the record stays where it is read.
for (const viewport of consoleViewports) {
  const size = `${viewport.width}x${viewport.height}`;
  test(`a settling deploy keeps the version's record in place on the Deployment tab at ${size}`, async (t) => {
    const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
    const { page, recordUrl, pending, open } = await pendingDeploy(t, viewport, "Anchored");
    // A started deploy waiting for its next attempt shows every pending row.
    let record: DeploymentResponseOptions = {
      status: "running",
      attempt: { at: new Date("2026-10-16T12:00:20.000Z"), code: "REVISION_INCOMPLETE" },
      nextAttemptAt: "2026-10-16T12:00:45.000Z",
    };
    await page.route(recordUrl, (route) =>
      route.fulfill(deploymentStatusResponse(pending, record)),
    );
    await open("In progress", "deployment");
    await expectVersionRecord(page, "In progress");
    await page.getByText(/^Eligible for next attempt:/).waitFor();
    await pauseDeploymentClock(page);
    await page.evaluate(() => globalThis.document.fonts.ready);
    // The reader scrolls the record's heading to 60% of the viewport, as the dogfood walk did.
    const heading = page.getByRole("heading", { name: "v2 deployment record", exact: true });
    const headingTop = () => heading.evaluate((node) => node.getBoundingClientRect().top);
    await page.evaluate(
      (top) => globalThis.scrollBy(0, top - globalThis.innerHeight * 0.6),
      await headingTop(),
    );
    const before = await headingTop();
    const scrolled = await page.evaluate(() => globalThis.scrollY);
    assert.ok(
      scrolled > 0 && before > 0 && before < viewport.height,
      `${before} px at ${scrolled}`,
    );

    record = { status: "succeeded" };
    await pollDeployment(page, recordUrl, DEPLOYMENT_POLL_MS);
    await waitForIdleFetches(page);
    await expectDeploymentOutcome(page, "Completed", { folded: false, reveal: false });
    await expectVersionRecord(page, "Completed");
    // The details gave their reserved space back (finding 2369)...
    assert.equal(await page.getByText(/^Eligible for next attempt:/).count(), 0);
    assert.equal(
      await page.locator(".deployment-evidence-content").evaluate((node) => {
        if (!(node instanceof HTMLElement)) {
          throw new Error("Expected HTML element");
        }
        return node.style.minHeight;
      }),
      "",
    );
    // ...and the page scrolled by it, so the record did not move.
    const after = await headingTop();
    const settledScroll = await page.evaluate(() => globalThis.scrollY);
    t.diagnostic(
      `${size} heading ${before} -> ${after} px, scrollY ${scrolled} -> ${settledScroll}`,
    );
    assert.ok(Math.abs(after - before) <= 1, `the record moved ${after - before} px`);
  });
}

test("Workspace preserves focus on Deployment when the first version activates", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { fixture, namespace, agent, page } = await agentPage(t, "First deployment", "Workspace");
  await page.setViewportSize({ width: 390, height: 844 });
  const pending = await fixture.deployAgent(namespace.id, agent.id);
  const recordUrl = deploymentRecordUrl(fixture, namespace.id, agent.id, pending.id);
  await trackSettledFetches(page);
  let outcome: DeploymentResponseOptions["status"] = "queued";
  await page.route(recordUrl, (route) =>
    route.fulfill(deploymentStatusResponse(pending, { status: outcome })),
  );

  await page.clock.install({ time: new Date("2026-10-16T12:00:00Z") });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, pending.id, "workspace"));
  await page.locator(settledView).waitFor();
  await expectDeploymentOutcome(page, "Queued", { reveal: false });
  const strip = page.getByRole("tablist", { name: "Agent configuration views" });
  const deployment = strip.getByRole("tab", { name: "Deployment", exact: true });
  const panel = page.getByRole("tabpanel", { name: "Workspace files" });
  const heading = panel.getByRole("heading", { name: "Workspace files", exact: true });
  const before = required(await heading.elementHandle());
  await waitForIdleFetches(page);
  const writes = apiRequests(page, fixture.origin);
  await page.evaluate(() => globalThis.document.fonts.ready);
  await strip.evaluate((node) => node.scrollIntoView({ block: "center", inline: "nearest" }));
  // Reach Deployment with the keyboard without selecting it or depending on its distance from Workspace files.
  await strip.getByRole("tab", { name: "Policy denials", exact: true }).press("ArrowRight");
  await nextFrames(page);

  const expectDeploymentFocus = async () => {
    assert.equal(await panel.isVisible(), true);
    assert.equal(await strip.getByRole("tab", { selected: true }).textContent(), "Workspace files");
    assert.equal(new URL(page.url()).searchParams.get("tab"), "workspace");
    assert.equal(
      await deployment.evaluate((node) => node.matches(":focus")),
      true,
      "Deployment keeps focus while Workspace files is selected",
    );
    assert.equal(await strip.locator('[role="tab"][tabindex="0"]').textContent(), "Deployment");
  };
  await expectDeploymentFocus();
  await pauseDeploymentClock(page);

  // Only the worker outcome is modeled. The Agent read sees the fixture's real selection.
  await fixture.activateRevision(namespace.id, agent.id, pending.id);
  outcome = "succeeded";
  await pollDeployment(page, recordUrl, DEPLOYMENT_POLL_MS);
  await page.clock.resume();
  await page.waitForFunction((node) => !node.isConnected, before);
  await before.dispose();
  await heading.waitFor();
  await waitForIdleFetches(page);
  await nextFrames(page);
  await expectDeploymentFocus();

  // Enter goes to the browser's current focus. Pressing it on a locator would move focus first.
  await page.keyboard.press("Enter");
  await page
    .getByRole("tabpanel", { name: "Deployment", exact: true })
    .getByText("Recorded outcome: Completed", { exact: true })
    .waitFor();
  assert.equal(await deployment.getAttribute("aria-selected"), "true");
  assert.equal(new URL(page.url()).searchParams.get("revision"), pending.id);
  assert.equal(new URL(page.url()).searchParams.get("tab"), "deployment");
  assert.deepEqual(writeRequests(writes), []);
});

for (const [action, target, viewport] of [
  ["click", "the pointer on Plugins", consoleViewports[0]],
  ["move", "the pointer on Refresh", consoleViewports[0]],
  ["tab", "keyboard focus on Refresh", consoleViewports[1]],
  // The tab fits before the notice and would fall below the window afterward.
  ["enter", "the focused Plugins tab in view", { width: 1440, height: 530 }],
  ["scroll", "the reader's position away from Plugins", { width: 390, height: 600 }],
] as const) {
  test(`A late queued deployment keeps ${target}`, async (t) => {
    const { fixture, namespace, agent, page } = await agentPage(t, "Late deployment", "Queued", {
      recordOperations: true,
    });
    await fixture.seedActiveAgentRevision(namespace.id, agent.id);
    const pending = await fixture.deployAgent(namespace.id, agent.id);
    const url = deploymentRecordUrl(fixture, namespace.id, agent.id, pending.id);
    const held = await holdRequests(t, page, url, { method: "GET", once: true, afterServer: true });
    await page.setViewportSize(viewport);
    await trackSettledFetches(page);
    const expected = detailUrl(fixture, namespace.id, agent.id, pending.id, "configuration");
    await login(page, fixture, expected);
    assert.equal(required(await held.requested).status(), 200);

    // The bounded wait exposes Configuration before the first record arrives.
    const configuration = page.getByRole("tab", { name: "Configuration", exact: true });
    const plugins = page.getByRole("tab", { name: "Plugins", exact: true });
    const refresh = page.getByRole("button", { name: "Refresh", exact: true });
    const notice = page.getByText("A deployment is queued or in progress.", { exact: true });
    await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
    await waitForIdleFetches(page, { except: new URL(url).pathname });
    await page.evaluate(() => globalThis.document.fonts.ready);
    const requests = apiRequests(page, fixture.origin);
    assert.equal(await notice.isVisible(), false);
    assert.ok(await plugins.isEnabled());
    if (action === "enter" || action === "scroll") {
      await page.mouse.move(0, 0);
    } else {
      await plugins.hover();
      assert.ok(await plugins.evaluate((node) => node.matches(":hover")));
    }
    let focused: Locator | undefined;
    if (action === "tab") {
      // Leave the pointer on Plugins while moving keyboard focus back to the header.
      await refresh.press("Tab");
      await page.keyboard.press("Shift+Tab");
      assert.ok(await plugins.evaluate((node) => node.matches(":hover")));
      focused = refresh;
    } else if (action !== "click") {
      await configuration.press("ArrowRight");
      focused = plugins;
      if (action === "move") {
        await refresh.hover();
      } else if (action === "scroll") {
        // Read the header without moving keyboard focus back from Plugins.
        assert.ok(await page.evaluate(() => globalThis.scrollY > 0));
        await page.mouse.wheel(0, -1000);
        await page.waitForFunction(() => globalThis.scrollY === 0);
        const below = await plugins.evaluate(
          (node) => node.getBoundingClientRect().top >= globalThis.innerHeight,
        );
        assert.ok(below);
      }
    }
    const checkReader = async () => {
      if (focused) {
        assert.ok(await focused.evaluate((node) => node.matches(":focus-visible")));
        assert.equal(await inViewport(focused), action !== "scroll");
      }
      if (action === "move") {
        assert.ok(await refresh.evaluate((node) => node.matches(":hover")));
      }
    };
    assert.equal(await page.evaluate(() => globalThis.scrollY), 0);
    await checkReader();
    const reply = responseTo(page, "GET", url);
    held.release();
    const response = await reply;
    assert.equal(response.status(), 200);
    const deployment = record(record(await response.json()).data);
    assert.equal(deployment.deploymentId, pending.id);
    assert.equal(deployment.status, "queued");
    await notice.waitFor();
    await waitForIdleFetches(page);
    await nextFrames(page);
    assert.equal(await configuration.getAttribute("aria-selected"), "true");
    await checkReader();
    if (action === "click" || action === "enter") {
      if (action === "click") {
        // A locator click would follow a moved tab. Use the pointer parked before the notice.
        const clicks = await plugins.evaluateHandle((node) => {
          const trusted: boolean[] = [];
          node.addEventListener("click", (event) => trusted.push(event.isTrusted));
          return trusted;
        });
        await page.mouse.down();
        await page.mouse.up();
        assert.deepEqual(await clicks.jsonValue(), [true], "the parked click reaches Plugins");
      } else {
        await page.keyboard.press("Enter");
      }
      assert.equal(await plugins.getAttribute("aria-selected"), "true");
      await page.getByRole("tabpanel", { name: "Plugins", exact: true }).waitFor();
      const actual = new URL(page.url());
      expected.searchParams.set("tab", "plugins");
      actual.searchParams.sort();
      expected.searchParams.sort();
      assert.equal(actual.href, expected.href);
      await waitForIdleFetches(page);
    } else {
      assert.equal(await page.evaluate(() => globalThis.scrollY), 0);
    }
    assert.deepEqual(writeRequests(requests), []);
  });
}

test("A failed deployment keeps focused Refresh in view with the pointer on Plugins", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { page, recordUrl, pending, open } = await pendingDeploy(t, consoleViewports[0], "Focus", {
    recordOperations: true,
  });
  await open("Queued", "configuration");
  await page.evaluate(() => globalThis.document.fonts.ready);
  const refresh = page.getByRole("button", { name: "Refresh", exact: true });
  const plugins = page.getByRole("tab", { name: "Plugins", exact: true });
  const checkRefresh = async () => {
    assert.ok(await refresh.evaluate((node) => node.matches(":focus-visible")));
    assert.ok(await inViewport(refresh), "the whole focused Refresh button stays in view");
  };

  // Move keyboard focus back to the header without moving the pointer off Plugins.
  await plugins.hover();
  await refresh.press("Tab");
  await page.keyboard.press("Shift+Tab");
  assert.ok(await plugins.evaluate((node) => node.matches(":hover")));
  await checkRefresh();

  await pauseDeploymentClock(page);
  const failure = deploymentStatusResponse(pending, {
    status: "failed",
    error: persistedDeploymentError("EXECUTION_ADMISSION_UNAVAILABLE"),
  });
  await page.route(recordUrl, (route, request) =>
    request.method() === "GET" ? route.fulfill(failure) : route.fallback(),
  );
  await pollDeployment(page, recordUrl, DEPLOYMENT_POLL_MS);
  await page.clock.resume();
  const recovery = page.getByRole("region", { name: "Deployment needs attention" });
  await recovery.getByRole("heading", { name: "v2 deployment failed", exact: true }).waitFor();
  await waitForIdleFetches(page);
  await nextFrames(page);
  await checkRefresh();
  assert.equal(await plugins.getAttribute("aria-selected"), "false");
});

test("A failed deployment keeps a parked click on its Deployment tab", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { page, recordUrl, pending, open } = await pendingDeploy(
    t,
    { width: 920, height: 900 },
    "Parked Deployment tab",
  );
  let record = deploymentStatusResponse(pending, { status: "queued" });
  await page.route(recordUrl, (route) => route.fulfill(record));
  const permissionsUrl = new URL("../permissions", recordUrl);
  const permissions = await holdRequests(t, page, permissionsUrl.href, {
    method: "GET",
    once: true,
    afterServer: true,
  });
  await open("Queued", "configuration", permissionsUrl.pathname);
  assert.equal(required(await permissions.requested).status(), 200);
  const tabs = page.getByRole("tablist", { name: "Agent configuration views", exact: true });
  const configuration = tabs.getByRole("tab", { name: "Configuration", exact: true });
  const deployment = tabs.getByRole("tab", { name: "Deployment", exact: true });
  const recovery = page.getByRole("region", { name: "Deployment needs attention" });
  const notice = page.locator(".agent-deployment-attention");
  const queuedNotice = notice.getByText("A deployment is queued or in progress.", { exact: true });
  await queuedNotice.waitFor();
  await page.evaluate(() => globalThis.document.fonts.ready);
  await deployment.hover();
  assert.equal(await page.evaluate(() => globalThis.scrollY), 0);
  await pauseDeploymentClock(page);
  assert.equal(await configuration.getAttribute("aria-selected"), "true");

  // The poll delivers the failure before the permissions response can show recovery.
  record = deploymentStatusResponse(pending, {
    status: "failed",
    error: persistedDeploymentError("EXECUTION_ADMISSION_UNAVAILABLE"),
  });
  await pollDeployment(page, recordUrl, DEPLOYMENT_POLL_MS);
  await page.clock.resume();
  await versionChooser(page)
    .locator("option:checked")
    .filter({ hasText: /^v2 · Failed$/ })
    .waitFor({ state: "attached" });
  await waitForIdleFetches(page, { except: permissionsUrl.pathname });
  assert.equal(await settledFetches(page, permissionsUrl.pathname), 0);
  assert.equal(await recovery.isVisible(), false);
  assert.equal(await queuedNotice.isVisible(), false);
  const interimFailure = notice.getByText("The latest visible deployment failed.", { exact: true });
  const showedInterimFailure = await interimFailure.isVisible();

  permissions.release();
  const failure = recovery.getByRole("heading", { name: "v2 deployment failed", exact: true });
  await failure.waitFor();
  await waitForIdleFetches(page);
  await nextFrames(page);
  assert.equal(await configuration.getAttribute("aria-selected"), "true");

  // A locator click would find and scroll to the moved tab, hiding a missed physical click.
  await page.mouse.down();
  await page.mouse.up();
  assert.equal(
    await deployment.getAttribute("aria-selected"),
    "true",
    "the original click still opens Deployment after the failure appears",
  );
  assert.equal(showedInterimFailure, true, "the notice shows the failure while permissions load");
  assert.equal(await focusedTab(page), "Deployment");
  const panel = page.getByRole("tabpanel", { name: "Deployment", exact: true });
  await panel.getByText("Recorded outcome: Failed", { exact: true }).waitFor();
  assert.equal(await versionChooser(page).inputValue(), pending.id);
  assert.equal(await failure.isVisible(), true);
});

async function queuedReplacement(
  t: TestContext,
  namespaceName: string,
  agentName: string,
  draftValues?: Parameters<Fixture["updateConfiguration"]>[2],
) {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { fixture, namespace, agent, page } = await agentPage(t, namespaceName, agentName);
  const { revision: current } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  if (draftValues) {
    await fixture.updateConfiguration(namespace.id, agent.configurationId, draftValues);
  }
  const pending = await fixture.deployAgent(namespace.id, agent.id);
  const recordUrl = deploymentRecordUrl(fixture, namespace.id, agent.id, pending.id);
  let record = deploymentStatusResponse(pending, { status: "queued" });
  await page.route(recordUrl, (route) => route.fulfill(record));
  await page.setViewportSize({ width: 1440, height: 900 });
  await trackSettledFetches(page);
  await page.clock.install({ time: new Date("2026-10-16T12:00:00Z") });
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, current.id, "configuration"),
  );
  await expectDeploymentOutcome(page, "Queued", { reveal: false });
  await page.locator(settledView).waitFor();
  await waitForIdleFetches(page);
  const writes = apiRequests(page, fixture.origin);

  const poll = () => pollDeployment(page, recordUrl, DEPLOYMENT_POLL_MS);
  const completeReplacement = async () => {
    // Let the worker outcome paint before the slower Agent read reports that v2 replaced v1.
    const agentUrl = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`;
    const reread = await holdRequests(t, page, agentUrl, {
      method: "GET",
      once: true,
      afterServer: true,
    });
    await fixture.activateRevision(namespace.id, agent.id, pending.id, current.id);
    record = deploymentStatusResponse(pending, { status: "succeeded" });
    await poll();
    assert.equal(required(await reread.requested).status(), 200);
    await expectDeploymentOutcome(page, "Completed", { reveal: false });

    return async function showHistoricalSnapshot() {
      reread.release();
      await page.clock.resume();
      await page.getByText(/^Historical version · read-only admitted snapshot\./).waitFor();
      await waitForIdleFetches(page);
      await nextFrames(page);
      assert.equal(await versionOption(page, 2).textContent(), "v2 · Selected for service");
    };
  };
  return { fixture, namespace, agent, page, current, writes, poll, completeReplacement };
}

test("A parked click opens Deployment after a replacement succeeds", async (t) => {
  const { page, current, writes, completeReplacement } = await queuedReplacement(
    t,
    "Replacement",
    "Parked tab",
  );

  // The reader scrolls, then rests the pointer just inside Deployment's top edge.
  const deployment = page.getByRole("tab", { name: "Deployment", exact: true });
  await page.evaluate(() => globalThis.document.fonts.ready);
  await page.mouse.move(720, 675);
  await page.mouse.wheel(0, 120);
  await page.waitForFunction(() => globalThis.scrollY === 120);
  const box = required(await deployment.boundingBox());
  const point = { x: Math.floor(box.x + box.width / 2), y: Math.ceil(box.y) + 6 };
  await page.mouse.move(point.x, point.y);
  await nextFrames(page);
  const hitsDeployment = () =>
    deployment.evaluate(
      (node, { x, y }) => node.contains(globalThis.document.elementFromPoint(x, y)),
      point,
    );
  assert.equal(await hitsDeployment(), true);
  await pauseDeploymentClock(page);
  const showHistoricalSnapshot = await completeReplacement();
  assert.equal(
    await hitsDeployment(),
    true,
    "the pointer still hits Deployment before the refresh",
  );
  await showHistoricalSnapshot();

  // A locator click would follow the tab if it moved out from under the pointer.
  await page.mouse.down();
  await page.mouse.up();
  assert.equal(
    await deployment.getAttribute("aria-selected"),
    "true",
    "the parked click opens Deployment",
  );
  await page.getByRole("tabpanel", { name: "Deployment", exact: true }).waitFor();
  assert.equal(await versionChooser(page).inputValue(), current.id);
  assert.equal(new URL(page.url()).searchParams.get("revision"), current.id);
  await waitForIdleFetches(page);
  assert.deepEqual(writeRequests(writes), []);
});

test("A parked click opens Draft credentials after a replacement succeeds", async (t) => {
  const draftValues = nativeValues("v2", { providerModel: "gpt-5.1" });
  const { fixture, namespace, agent, page, current, writes, poll, completeReplacement } =
    await queuedReplacement(t, "Reading v1", "Draft link", draftValues);
  const configuration = page.getByRole("tabpanel", { name: "Configuration", exact: true });
  const link = configuration.getByRole("link", { name: "Draft credentials", exact: true });
  const currentNotice = page.getByText("Current version · read-only admitted snapshot.", {
    exact: true,
  });
  await currentNotice.waitFor();
  await page.evaluate(() => globalThis.document.fonts.ready);

  // The reader scrolls to the snapshot and rests the pointer at the center of the link.
  await link.evaluate((node) =>
    node.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }),
  );
  assert.ok((await page.evaluate(() => globalThis.scrollY)) > 0);
  const box = required(await link.boundingBox());
  const point = { x: Math.floor(box.x + box.width / 2), y: Math.floor(box.y + box.height / 2) };
  await page.mouse.move(point.x, point.y);
  await nextFrames(page);
  const hitsCredentials = () =>
    link.evaluate(
      (node, { x, y }) => node.contains(node.ownerDocument.elementFromPoint(x, y)),
      point,
    );
  assert.equal(await hitsCredentials(), true);

  await pauseDeploymentClock(page);
  await poll();
  await page.clock.resume();
  await waitForIdleFetches(page);
  await nextFrames(page);
  assert.equal(await hitsCredentials(), true, "an unchanged poll keeps the link under the pointer");

  await pauseDeploymentClock(page);
  const showHistoricalSnapshot = await completeReplacement();
  assert.equal(await currentNotice.isVisible(), true);
  assert.equal(await hitsCredentials(), true, "completion keeps the link under the pointer");
  await showHistoricalSnapshot();
  assert.equal(await versionChooser(page).inputValue(), current.id);
  assert.equal(new URL(page.url()).searchParams.get("revision"), current.id);

  // A locator click would follow a moved link. Use the pointer parked before both polls.
  const parkedPointHitsLink = await hitsCredentials();
  await page.mouse.down();
  await page.mouse.up();
  assert.equal(
    parkedPointHitsLink,
    true,
    "the historical snapshot keeps Draft credentials under the pointer",
  );

  const draft = detailUrl(fixture, namespace.id, agent.id, "draft", "credentials");
  await page.waitForURL(
    (url) =>
      url.origin === draft.origin &&
      url.pathname === draft.pathname &&
      url.searchParams.get("namespace") === namespace.id &&
      url.searchParams.get("revision") === "draft" &&
      url.searchParams.get("tab") === "credentials",
  );
  // The address changes before the draft mounts. Wait for the draft-only Credentials control.
  const settled = page.locator(settledView);
  await settled
    .getByRole("tabpanel", { name: "Credentials", exact: true })
    .getByRole("button", { name: "Save authentication source", exact: true })
    .waitFor();
  assert.equal(await versionChooser(page).inputValue(), "draft");
  assert.equal(
    await page.getByRole("tab", { name: "Credentials", selected: true, exact: true }).count(),
    1,
  );
  await waitForIdleFetches(page);
  assert.deepEqual(writeRequests(writes), []);
});

test("A slow return to retained Draft credentials keeps the wait in view", async (t) => {
  const { fixture, namespace, agent, page } = await agentPage(t, "Draft return", "Retained draft");
  const { revision: historical } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  await fixture.seedActiveAgentRevision(namespace.id, agent.id, historical.id);
  const viewport = { width: 390, height: 844 };
  await page.setViewportSize(viewport);
  await trackSettledFetches(page);

  // Sign in from the draft link, then return to the same draft through the snapshot shortcut.
  await loginThroughForm(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "credentials"),
  );
  const settled = page.locator(settledView);
  const link = settled.getByRole("link", { name: "Draft credentials", exact: true });
  const save = settled.getByRole("button", { name: "Save authentication source", exact: true });
  await save.waitFor();
  await waitForIdleFetches(page);
  const requests = apiRequests(page, fixture.origin);
  await versionChooser(page).selectOption(historical.id);
  await link.waitFor();
  await waitForIdleFetches(page);
  await page.evaluate(() => globalThis.document.fonts.ready);
  await link.focus();
  await link.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
  const scrollY = await page.evaluate(() => globalThis.scrollY);
  assert.ok(scrollY > 0, "the reader has scrolled to the snapshot link");

  const agentUrl = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`;
  const checking = page.getByRole("status").filter({ hasText: /^Still checking…$/u });
  const original = required(await link.elementHandle());
  const linkTop = required(await original.boundingBox()).y;
  const slowRead = { method: "GET", once: true, afterServer: true };
  const hold = await holdRequests(t, page, agentUrl, slowRead);
  try {
    await page.keyboard.press("Enter");
    assert.equal(required(await hold.requested).status(), 200);
    await checking.or(page.getByText("Reading this Agent.", { exact: true })).waitFor();
    assert.equal(await checking.count(), 1, "returning to the draft keeps the snapshot in view");
    assert.ok(
      await original.evaluate((node) => node.isConnected && node.closest("[inert]") !== null),
    );
    assert.equal(await save.count(), 0);

    // A status above the viewport still matches Playwright's visible check. Measure its text.
    const bounds = await checking.evaluate((node) => {
      const text = node.ownerDocument.createRange();
      text.selectNodeContents(node);
      const { left, top, right, bottom } = text.getBoundingClientRect();
      return { left, top, right, bottom };
    });
    const { left, top, right, bottom } = bounds;
    assert.ok(
      left >= 0 &&
        right > left &&
        right <= viewport.width &&
        top >= 0 &&
        bottom > top &&
        bottom <= viewport.height,
      `the full waiting message must be in the viewport: ${JSON.stringify(bounds)}`,
    );
    assert.ok(
      Math.abs(required(await original.boundingBox()).y - linkTop) < 1,
      "the link stays in place",
    );
    assert.equal(await page.evaluate(() => globalThis.scrollY), scrollY);
  } finally {
    hold.release();
  }

  await save.waitFor();
  await waitForIdleFetches(page);
  await page.waitForFunction(versionDetailInView);
  assert.equal(await checking.count(), 0);
  assert.equal(await versionChooser(page).inputValue(), "draft");
  assert.equal(await focusedTab(page), "Credentials");
  assert.deepEqual(writeRequests(requests), []);
});

// Watching a deploy that failed, the "Deployment needs attention" card appeared above the
// overview and pushed it down (finding 1655), so it moved below the deployment activity. There it
// sat under the open Deployment details, below the fold at 1440, and the failure's error showed
// once more than after a reload, which put the card first (finding 2094). A watched failure now
// renders as a reload of the same page does: the card leads the page and the details fold.
for (const viewport of consoleViewports) {
  const size = `${viewport.width}x${viewport.height}`;
  test(`a watched deploy that fails shows its recovery as a reload does at ${size}`, async (t) => {
    const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
    const { page, recordUrl, agent, pending, open } = await pendingDeploy(t, viewport, "Failing");
    let record = deploymentStatusResponse(pending, { status: "running" });
    await page.route(recordUrl, (route) => route.fulfill(record));
    // Native administration is open, so its link is the primary action until the card shows.
    await page.route(`**/agents/${agent.id}/native-admin`, (route) =>
      route.fulfill({
        json: {
          data: { status: "available", mode: "admin", url: "https://admin.example.test/" },
          meta: { requestId: "req_test_failing_deploy" },
        },
      }),
    );
    await open();
    await page.evaluate(() => globalThis.document.fonts.ready);
    await nextFrames(page);
    await pauseDeploymentClock(page);
    const recovery = page.getByRole("region", { name: "Deployment needs attention" });
    assert.equal(await recovery.isVisible(), false);
    // open() left the running deploy's details open, as the reader sees them before it fails.
    assert.equal(await deploymentDetailsOpen(page), true);
    const background = (locator: Locator) =>
      locator.evaluate((node) => globalThis.getComputedStyle(node).backgroundColor);
    const admin = page.getByRole("link", { name: "Open Agent UI" });
    const adminBefore = await background(admin);

    // The deploy fails its startup model check; the next poll reads it.
    record = deploymentStatusResponse(pending, {
      status: "failed",
      error: persistedDeploymentError("RUNTIME_MODEL_PROBE_FAILED"),
    });
    await pollDeployment(page, recordUrl, DEPLOYMENT_POLL_MS);
    const failure = "v2 failed its startup model check (RUNTIME_MODEL_PROBE_FAILED).";
    await recovery.getByText(failure, { exact: false }).waitFor();
    await waitForIdleFetches(page);
    // Where the card sits, whether the details are open, and how often the error shows.
    const layout = () =>
      page.evaluate((message) => {
        function html(value: unknown): HTMLElement {
          if (!(value instanceof HTMLElement)) {
            throw new Error("Expected an HTML element");
          }
          return value;
        }

        const document = globalThis.document;
        const card = html(document.querySelector(".deployment-recovery"));
        const shown = [...document.querySelectorAll("p, li, dd")].filter(
          (node) => node.checkVisibility() && node.textContent.includes(message),
        );
        return {
          leadsOverview: Boolean(
            card.compareDocumentPosition(html(document.querySelector(".agent-overview-status"))) &
            globalThis.Node.DOCUMENT_POSITION_FOLLOWING,
          ),
          top: Math.round(card.getBoundingClientRect().top + globalThis.scrollY),
          detailsOpen: (() => {
            const details = document.querySelector(".deployment-status > details");
            if (!(details instanceof HTMLDetailsElement)) {
              throw new Error("Expected details");
            }
            return details.open;
          })(),
          errorShown: shown.length,
        };
      }, PROBE_FAILED_MESSAGE);
    const watched = await layout();
    t.diagnostic(`${size} watched: ${JSON.stringify(watched)}`);
    // The card's first action is the page's one primary: native administration's link steps back.
    const logs = recovery.getByRole("link", { name: "Open v2 Logs" });
    assert.equal(await admin.isVisible(), true);
    assert.equal(await background(admin), await background(logs));
    assert.equal(adminBefore, await background(admin), "Agent UI stays available in the header");

    // A failed record is not polled, so the clock may run again for the reload.
    await page.clock.resume();
    await page.reload();
    await recovery.getByText(failure, { exact: false }).waitFor();
    await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();
    await waitForIdleFetches(page);
    await page.evaluate(() => globalThis.document.fonts.ready);
    await nextFrames(page);
    const loaded = await layout();
    t.diagnostic(`${size} reloaded: ${JSON.stringify(loaded)}`);
    assert.deepEqual(watched, loaded, "the watched failure renders as a reload of the page does");
    // The card leads the page with its action in the first screen, and the folded details leave
    // the card as the one place the error shows.
    assert.equal(watched.leadsOverview, true);
    assert.equal(watched.detailsOpen, false);
    assert.equal(watched.errorShown, 1);
    assert.ok(
      required(await logs.boundingBox()).y + 40 < viewport.height,
      "the card's action is above the fold",
    );
    // The version's Configuration tab shows its deployment record too: it names the outcome and
    // points at the card rather than repeating the error (finding 2368).
    await page.getByRole("tab", { name: "Configuration", exact: true }).click();
    const versionRecord = await expectVersionRecord(page, "Failed");
    await versionRecord
      .getByText("The error and its next step are at the top of this page.", { exact: true })
      .waitFor();
    assert.equal((await layout()).errorShown, 1, "the error shows once with the record in view");
    // Folded once, the details stay open when the reader opens them.
    await openDeploymentActivity(page);
    assert.equal(await deploymentDetailsOpen(page), true);
  });
}

// The patch behind those quiet polls keeps what is unchanged, rewrites only changed text, drops
// children a shorter render no longer has, and replaces a node whose role (or role node kind)
// changes, since a live region or alert announces reliably only when it is inserted.
test("deployment poll patches rewrite only changed text and replace a node whose role changes", async (t) => {
  const fixture = await overviewApp(t);
  const { page } = await newPage(t, fixture, { browser });
  await page.goto(new URL("/console/", fixture.origin).href);
  const outcome = await page.evaluate(async () => {
    const modulePath = "/console/dom.mjs";
    const loaded: unknown = await import(modulePath);
    if (
      typeof loaded !== "object" ||
      loaded === null ||
      !("element" in loaded) ||
      !("patchChildren" in loaded)
    ) {
      throw new Error("Expected DOM exports");
    }
    function callable(value: unknown): value is (...args: unknown[]) => unknown {
      return typeof value === "function";
    }
    const makeElement = loaded.element;
    const patch = loaded.patchChildren;
    if (!callable(makeElement) || !callable(patch)) {
      throw new Error("Expected DOM functions");
    }
    const element = (...args: unknown[]) => {
      const node = makeElement(...args);
      if (!(node instanceof HTMLElement)) {
        throw new Error("Expected rendered HTML element");
      }
      return node;
    };
    const patchChildren = (parent: HTMLElement, children: HTMLElement[]) => {
      const changed = patch(parent, children);
      if (typeof changed !== "boolean") {
        throw new Error("Expected patch result");
      }
      return changed;
    };
    const parent = globalThis.document.createElement("div");
    globalThis.document.body.append(parent);
    const render = (state: string, role: string, className: string) => [
      element("p", {}, "Recorded status: ", element("b", {}, state)),
      element("p", { role, className }, "Deploying"),
      ...(state === "running" ? [element("p", {}, "Not recorded yet")] : []),
    ];
    patchChildren(parent, render("running", "status", "hint"));
    const [label, region] = parent.children;
    const records: string[] = [];
    new globalThis.MutationObserver((list) => {
      records.push(...list.map((record) => record.type));
    }).observe(parent, { attributes: true, characterData: true, childList: true, subtree: true });
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    const unchanged = patchChildren(parent, render("running", "status", "hint"));
    await flush();
    const quiet = records.splice(0);
    patchChildren(parent, render("succeeded", "status", "hint"));
    await flush();
    const settled = records.splice(0);
    const kept = parent.children[0] === label && parent.children[1] === region;
    patchChildren(parent, render("succeeded", "alert", "hint"));
    const roleReplaced = parent.children[1] !== region;
    const alert = parent.children[1];
    patchChildren(parent, render("succeeded", "alert", "error"));
    const kindReplaced = parent.children[1] !== alert;
    return {
      unchanged,
      quiet,
      settled,
      kept,
      shown: parent.textContent,
      roleReplaced,
      kindReplaced,
    };
  });
  assert.deepEqual(outcome, {
    unchanged: false,
    quiet: [],
    // Only the state's text and the dropped row; the unchanged label text is not rewritten.
    settled: ["characterData", "childList"],
    kept: true,
    shown: "Recorded status: succeededDeploying",
    roleReplaced: true,
    kindReplaced: true,
  });
});

// A recovery link that opened another version, abandoned (Back) before that page was built, left
// its request for a later visit to the same tab, which would scroll and steal focus unasked.
test("A recovery link left before its page opens does not scroll a later visit", async (t) => {
  const { fixture, namespace } = await readyNamespace(t, "Recovery left");
  const agent = await fixture.createAgent(namespace.id, "Left Agent", nativeValues("v1"));
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const failed = await fixture.deployAgent(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: { width: 1440, height: 900 } },
  });
  await routeFailedRecord(page, fixture, namespace, agent, failed);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
  );
  const settled = page.locator('.content [aria-live="polite"][aria-busy="false"]');
  const open = page
    .getByRole("region", { name: "Deployment needs attention" })
    .getByRole("link", { name: "Open Configuration draft", exact: true });
  await open.waitFor();
  await settled.waitFor();
  const agentRead = await holdRequests(
    t,
    page,
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`,
    { once: true },
  );
  await open.click();
  await agentRead.requested;
  await page.goBack();
  await page.waitForURL((url) => url.searchParams.get("revision") === active.revision.id);
  agentRead.release();
  await waitForChosenVersion(page);
  await settled.waitFor();

  await page.locator(".agent-toolbar-actions").getByRole("button", { name: "Open draft" }).click();
  await page.getByRole("heading", { name: "Configuration draft" }).waitFor();
  await settled.waitFor();
  // A page opened by the link scrolls as it shows.
  await page.locator(".agent-detail-pending").waitFor({ state: "detached" });
  await nextFrames(page);
  assert.equal(await page.evaluate(() => globalThis.scrollY), 0);
  assert.equal(await focusedTab(page), null);
});

// A recovery link whose draft page is restored for Back mounts it at its old scroll position,
// at the top: the restored page brings the tab into view too.
test("A recovery link to a draft retained from an earlier visit brings it into view", async (t) => {
  const { fixture, namespace } = await readyNamespace(t, "Recovery retained");
  const agent = await fixture.createAgent(namespace.id, "Retained Agent", nativeValues("v1"));
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const failed = await fixture.deployAgent(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: { width: 1440, height: 900 } },
  });
  await routeFailedRecord(page, fixture, namespace, agent, failed);
  await trackSettledFetches(page);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration"),
  );
  const settled = page.locator('.content [aria-live="polite"][aria-busy="false"]');
  await waitForChosenVersion(page);
  await settled.waitFor();
  // Visit the draft through the page's own control, so leaving it retains its view.
  await versionChooser(page).selectOption("draft");
  await page.getByRole("heading", { name: "Configuration draft" }).waitFor();
  await settled.waitFor();
  await waitForIdleFetches(page);
  await page.evaluate(() => {
    function html(value: unknown): HTMLElement {
      if (!(value instanceof HTMLElement)) {
        throw new Error("Expected an HTML element");
      }
      return value;
    }

    html(globalThis.document.querySelector('.content [aria-live="polite"]')).dataset.retainedTag =
      "draft";
  });
  await versionChooser(page).selectOption(revision.id);
  await waitForChosenVersion(page);
  await settled.waitFor();
  await page.evaluate(() => globalThis.scrollTo(0, 0));
  await page
    .getByRole("region", { name: "Deployment needs attention" })
    .getByRole("link", { name: "Open Configuration draft", exact: true })
    .click();
  await page.waitForURL((url) => url.searchParams.get("revision") === "draft");
  await page.getByRole("heading", { name: "Configuration draft" }).waitFor();
  await page.waitForFunction(versionDetailInView);
  assert.equal(await focusedTab(page), "Configuration");
  // The retained page, not a rebuilt one.
  assert.equal(
    await page.evaluate(() => {
      function html(value: unknown): HTMLElement {
        if (!(value instanceof HTMLElement)) {
          throw new Error("Expected an HTML element");
        }
        return value;
      }
      return html(globalThis.document.querySelector('.content [aria-live="polite"]')).dataset
        .retainedTag;
    }),
    "draft",
  );
});

// The Agent's facts are a stat row inside one card (UX spec 3.5): three columns at desktop
// width, one column at phone width with each label and value on one line. A recorded outcome
// and Live serving are badges. What the page cannot confirm is said once, in one closed
// disclosure under the facts (spec 3.6, plan D5), not under each fact or card.
const GUARANTEES = [
  "Selection does not confirm that this version is serving.",
  "Deployment records don’t verify live serving or model access.",
  "Listed bindings describe present configuration; they do not confirm a previous request’s outcome.",
];
for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  const size = `${viewport.width}x${viewport.height}`;
  test(`The Agent's facts are a stat row with one disclosure at ${size}`, async (t) => {
    const { fixture, namespace } = await readyNamespace(t, `Stat row ${size}`);
    const agent = await fixture.createAgent(
      namespace.id,
      "Stat Row Agent",
      nativeValues("v1", { harnessId: "codex" }),
      { executionMode: "dedicated" },
    );
    const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
    const replacement = await fixture.deployAgent(namespace.id, agent.id);
    const { page } = await newPage(t, fixture, { browser, context: { viewport } });
    await routeFailedRecord(page, fixture, namespace, agent, replacement);
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
    );
    await waitForChosenVersion(page);
    const summary = page.getByRole("region", { name: "Agent state at a glance" });
    await summary.getByText("May be offline", { exact: true }).waitFor();

    const facts = await summary.evaluate((node) =>
      [...node.children].map((stat) => {
        const [label, value] = stat.children;
        if (!label || !value || !node.parentElement) {
          throw new Error("Expected stat label, value and card");
        }
        const box = (element: Element) => {
          const rect = element.getBoundingClientRect();
          return { top: Math.round(rect.top), left: Math.round(rect.left), bottom: rect.bottom };
        };
        const badge = value.querySelector(".badge");
        return {
          className: stat.className,
          label: label.textContent,
          value: value.textContent,
          valueSize: globalThis.getComputedStyle(value).fontSize,
          badge: badge ? [badge.textContent, badge.getAttribute("data-tone") ?? null] : null,
          labelBox: box(label),
          valueBox: box(value),
          card: node.parentElement.classList.contains("card"),
        };
      }),
    );
    assert.deepEqual(
      facts.map((fact) => [fact.className, fact.label, fact.value, fact.valueSize, fact.badge]),
      [
        ["stat", "Selected for service", "v1", "16px", null],
        ["stat", "Latest visible deployment", "v2 · Failed", "16px", ["Failed", "danger"]],
        ["stat", "Live serving", "May be offline", "16px", ["May be offline", "warning"]],
      ],
    );
    assert.ok(
      facts.every((fact) => fact.card),
      "the facts sit inside a card",
    );
    assert.ok(facts[0] && facts[1] && facts[2]);
    if (viewport.width > 760) {
      // Three columns side by side.
      assert.equal(new Set(facts.map((fact) => fact.labelBox.top)).size, 1, JSON.stringify(facts));
      assert.ok(
        facts[0].labelBox.left < facts[1].labelBox.left &&
          facts[1].labelBox.left < facts[2].labelBox.left,
        JSON.stringify(facts),
      );
    } else {
      // One column; each label and its value share a line.
      for (const fact of facts) {
        assert.ok(
          fact.labelBox.bottom > fact.valueBox.top && fact.valueBox.bottom > fact.labelBox.top,
          JSON.stringify(fact),
        );
        assert.ok(fact.valueBox.left > fact.labelBox.left, JSON.stringify(fact));
      }
      assert.ok(
        facts[0].labelBox.top < facts[1].labelBox.top &&
          facts[1].labelBox.top < facts[2].labelBox.top,
        JSON.stringify(facts),
      );
    }

    // Each guarantee appears once on the page, inside the one closed disclosure.
    const disclosure = page.locator("details.disclosure");
    assert.equal(await disclosure.count(), 1);
    assert.equal(
      await disclosure.evaluate((node) => {
        if (!(node instanceof HTMLDetailsElement)) {
          throw new Error("Expected details");
        }
        return node.open;
      }),
      false,
    );
    const placement = () =>
      page.evaluate((sentences) => {
        function html(value: unknown): HTMLElement {
          if (!(value instanceof HTMLElement)) {
            throw new Error("Expected an HTML element");
          }
          return value;
        }

        const text = globalThis.document.body.textContent;
        const details = html(globalThis.document.querySelector("details.disclosure"));
        return sentences.map((sentence) => [
          text.split(sentence).length - 1,
          details.textContent.split(sentence).length - 1,
        ]);
      }, GUARANTEES);
    assert.deepEqual(await placement(), [
      [1, 1],
      [1, 1],
      [1, 1],
    ]);
    for (const sentence of GUARANTEES) {
      assert.equal(await page.getByText(sentence, { exact: true }).isVisible(), false);
    }
    await page.getByRole("tab", { name: "Deployment", exact: true }).click();
    const toggle = disclosure.getByText("What this page can tell you", { exact: true });
    await toggle.click();
    // The bindings sentence speaks for the Access tab's list, so the Configuration tab leaves it
    // out (finding 2091).
    for (const [index, sentence] of GUARANTEES.entries()) {
      assert.equal(
        await disclosure.getByText(sentence, { exact: true }).isVisible(),
        index < 2,
        sentence,
      );
    }
    await page.getByRole("tab", { name: "Configuration", exact: true }).click();
    // The version tab's notice no longer repeats the first one.
    await page
      .getByText("Current version · read-only admitted snapshot.", { exact: true })
      .waitFor();
    assert.deepEqual(await placement(), [
      [1, 1],
      [1, 1],
      [1, 1],
    ]);
    // On the Access tab, beside the sharing panel, the open disclosure shows all three.
    await page.getByRole("tab", { name: "Access", exact: true }).click();
    await page
      .getByRole("region", { name: "Share Agent", exact: true })
      .getByText("Current policy loaded.", { exact: true })
      .waitFor();
    for (const sentence of GUARANTEES) {
      assert.equal(await disclosure.getByText(sentence, { exact: true }).isVisible(), true);
    }
    assert.deepEqual(await placement(), [
      [1, 1],
      [1, 1],
      [1, 1],
    ]);
  });
}

// The bindings sentence speaks for the sharing panel's list: without that panel (sharing reads
// refused on the Access tab), the disclosure leaves it out.
test("The page's disclosure names listed bindings only beside the sharing panel", async (t) => {
  const { fixture, namespace } = await readyNamespace(t, "Disclosure sharing");
  const agent = await fixture.createAgent(namespace.id, "Disclosure Agent", nativeValues("v1"));
  const { page } = await newPage(t, fixture, { browser });
  const requests = apiRequests(page, fixture.origin);
  await page.route(
    `**/namespaces/${namespace.id}/iam/access-bindings?resourceKind=agent&resourceId=${agent.id}`,
    (route) =>
      route.fulfill({
        status: 403,
        contentType: "application/json",
        body: JSON.stringify({
          error: { code: "FORBIDDEN", message: "Forbidden." },
          meta: { requestId: "req_test_disclosure_sharing" },
        }),
      }),
  );
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "access"));
  // The refused read hides the tab and opens Configuration in its place.
  await page.waitForURL((current) => current.searchParams.get("tab") === "configuration");
  await page.getByRole("tab", { name: "Configuration", selected: true }).waitFor();
  const disclosure = page.locator("details.disclosure");
  await disclosure.getByText("What this page can tell you", { exact: true }).click();
  await disclosure.getByText(required(GUARANTEES[0]), { exact: true }).waitFor();
  await disclosure.getByText(required(GUARANTEES[1]), { exact: true }).waitFor();
  assert.equal(await page.getByRole("region", { name: "Share Agent", exact: true }).count(), 0);
  assert.equal(
    await disclosure.getByText(required(GUARANTEES[2]), { exact: true }).isVisible(),
    false,
  );
  // Each policy read was asked once: the denial is not retried on Configuration.
  assert.deepEqual(
    requests
      .filter((request) => request.path.includes("/iam/"))
      .map((request) => request.path)
      .sort(),
    [`/namespaces/${namespace.id}/iam/access-bindings?resourceKind=agent&resourceId=${agent.id}`],
  );
});

// Share Agent moved off the overview into an Access tab, last in the strip (UX spec 3.8, plan
// D1). The overview no longer reads sharing policy; the tab reads it when it opens, and a link to
// the tab survives sign-in.
test("Share Agent is on the Access tab, not the overview", async (t) => {
  const { fixture, namespace } = await readyNamespace(t, "Access tab");
  const agent = await fixture.createAgent(namespace.id, "Access Tab Agent", nativeValues("v1"));
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const { page } = await newPage(t, fixture, { browser });
  const requests = apiRequests(page, fixture.origin);
  const policyReads = () => requests.filter((request) => request.path.includes("/iam/"));
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, revision.id, "configuration"),
  );
  await waitForChosenVersion(page);
  await page.getByText("Current version · read-only admitted snapshot.", { exact: true }).waitFor();
  const tabNames = () => page.getByRole("tab").allTextContents();
  assert.deepEqual(await tabNames(), [
    "Configuration",
    "Plugins",
    "Channels",
    "Workspace files",
    "Automations",
    "Policy denials",
    "Deployment",
    "Logs",
    "Access",
  ]);
  assert.equal(await page.getByRole("heading", { name: "Share Agent" }).count(), 0);
  assert.deepEqual(policyReads(), []);

  await page.getByRole("tab", { name: "Access", exact: true }).click();
  await page.waitForURL((current) => current.searchParams.get("tab") === "access");
  await page.getByRole("tab", { name: "Access", selected: true }).waitFor();
  const panel = page
    .getByRole("tabpanel")
    .getByRole("region", { name: "Share Agent", exact: true });
  await panel.getByText("Current policy loaded.", { exact: true }).waitFor();
  await page.getByRole("heading", { name: "Agent-wide access" }).waitFor();
  assert.equal(await panel.getByRole("button", { name: "Share Agent", exact: true }).count(), 1);
  await panel.getByText("No direct Agent grants.").waitFor();
  assert.equal(await panel.getByRole("button", { name: /Retry|Refresh sharing/ }).count(), 0);
  assert.deepEqual(
    policyReads()
      .map((request) => request.path)
      .sort(),
    [`/namespaces/${namespace.id}/iam/access-bindings?resourceKind=agent&resourceId=${agent.id}`],
  );

  // A draft's strip has the tab too, last; a link to it opens there after sign-in.
  const second = (await newPage(t, fixture, { browser })).page;
  await login(second, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "access"));
  await second.getByRole("tab", { name: "Access", selected: true }).waitFor();
  await second
    .getByRole("tabpanel")
    .getByRole("region", { name: "Share Agent", exact: true })
    .getByText("Current policy loaded.", { exact: true })
    .waitFor();
  assert.equal((await second.getByRole("tab").allTextContents()).at(-1), "Access");
});

async function sharePage(
  t: TestContext,
  namespaceName: string,
  agentName: string,
  recipient: string,
) {
  const { fixture, namespace, agent, page } = await agentPage(t, namespaceName, agentName, {
    provisionedPeople: [recipient],
  });
  const subjectId = required(fixture.provisionedAccounts[0]).principal.id;
  const bindingsPath = `/namespaces/${namespace.id}/iam/access-bindings`;
  const requests = apiRequests(page, fixture.origin);
  const panel = page.getByRole("region", { name: "Share Agent", exact: true });
  const submit = panel.getByRole("button", { name: "Share Agent", exact: true });
  const holdFirstGrant = () =>
    holdRequests(t, page, `${fixture.origin}${bindingsPath}`, { method: "POST", once: true });
  const open = async (revision: string, tab: string) => {
    const url = detailUrl(fixture, namespace.id, agent.id, revision, tab);
    await login(page, fixture, url);
    return url;
  };
  const fillRecipient = async () => {
    await panel.getByLabel("Existing person’s Principal ID").fill(subjectId);
    await panel.getByRole("checkbox").check();
  };
  const expectGrants = async () => {
    const expected = [
      { subjectKind: "identity", subjectId, resourceKind: "namespace", resourceId: namespace.id },
      { subjectKind: "identity", subjectId, resourceKind: "agent", resourceId: agent.id },
    ];
    const writes = requests.filter(
      ({ method, path }) => method === "POST" && /\/iam\/access-bindings(?:\?|$)/u.test(path),
    );
    assert.equal(writes.length, expected.length);
    for (const [index, grant] of expected.entries()) {
      assert.partialDeepStrictEqual(writes[index], { path: bindingsPath, body: grant });
    }

    const response = await fixture.request("GET", bindingsPath);
    assert.equal(response.status, 200);
    const stored = records(response.data).filter((binding) => binding.subjectId === subjectId);
    assert.equal(stored.length, expected.length);
    for (const grant of expected) {
      const binding = stored.find((row) => row.resourceKind === grant.resourceKind);
      assert.partialDeepStrictEqual(binding, { namespaceId: namespace.id, ...grant });
    }
  };
  return {
    fixture,
    namespace,
    agent,
    page,
    panel,
    submit,
    holdFirstGrant,
    open,
    fillRecipient,
    expectGrants,
  };
}

// The sharing panel is built once per page with the page's own context, as it was on the
// overview: a share still running when the reader opens another tab finishes, and its outcome
// shows when they come back. Each grant is written once.
test("A share in flight finishes across a tab switch", async (t) => {
  const share = await sharePage(t, "Share in flight", "Flight Agent", "flight-recipient");
  const { page, panel } = share;
  const write = await share.holdFirstGrant();
  await share.open("draft", "access");
  await panel.getByText("Current policy loaded.", { exact: true }).waitFor();
  await share.fillRecipient();
  await share.submit.click();
  await write.requested;
  await page.getByRole("tab", { name: "Plugins", exact: true }).click();
  await page.waitForURL((current) => current.searchParams.get("tab") === "plugins");
  assert.equal(await panel.count(), 0);
  write.release();
  await page.getByRole("tab", { name: "Access", exact: true }).click();
  await panel.getByText("Agent access is shared.", { exact: false }).waitFor();
  await share.expectGrants();
});

// A share writes the Namespace discovery grant, then the Agent grant. Leaving the page between
// the two cut the share in half and said nothing (finding 2108), so another version, ← Agents and
// Refresh wait for it, as they do for a draft's writes; the tabs still switch. A reload or tab
// close asks first (finding 2125).
test("A share in flight holds version and page changes until it finishes", async (t) => {
  const share = await sharePage(t, "Share hold", "Hold Agent", "hold-recipient");
  const { fixture, namespace, agent, page, panel } = share;
  await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const write = await share.holdFirstGrant();
  const url = await share.open("draft", "access");
  await panel.getByText("Current policy loaded.", { exact: true }).waitFor();
  const versionOptions = { exact: true, includeHidden: true };
  const version = page.getByLabel("Viewing version", versionOptions);
  await waitForEnabled(version);
  await share.fillRecipient();
  assert.equal(await asksBeforeUnload(page), false);
  await share.submit.click();
  await write.requested;

  assert.equal(await version.isDisabled(), true);
  assert.equal(await asksBeforeUnload(page), true);
  const held = page
    .getByRole("tabpanel", { name: "Access", exact: true })
    .getByText("This page stays open until sharing finishes.");
  await page.getByRole("link", { name: "← Agents" }).click();
  await held.waitFor();
  // Refresh would make the shown page inert at once while it rebuilds; held, it stays live.
  const shown = await version.elementHandle();
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  assert.equal(page.url(), url.href);
  assert.equal(await shown.evaluate((node) => node.isConnected && !node.closest("[inert]")), true);
  // A tab switch keeps the page. Its active panel must still explain a refused leave,
  // including Deployment, which owns a separate panel.
  await page.getByRole("tab", { name: "Deployment", exact: true }).click();
  await page.waitForURL((current) => current.searchParams.get("tab") === "deployment");
  await page.getByRole("link", { name: "← Agents" }).click();
  await page
    .getByRole("tabpanel", { name: "Deployment", exact: true })
    .getByText("This page stays open until sharing finishes.")
    .waitFor();
  await page.getByRole("tab", { name: "Access", exact: true }).click();
  await page.getByRole("link", { name: "← Agents" }).click();
  await held.waitFor();

  write.release();
  await panel.getByText("Agent access is shared.", { exact: false }).waitFor();
  await held.waitFor({ state: "detached" });
  await waitForEnabled(version);
  assert.equal(await asksBeforeUnload(page), false);
  await share.expectGrants();
});

// The page's own reloads of its current address (here a failed read's Retry) rebuild it, so a
// share waits for them too (finding 2108; untested until finding 2125).
test("A share in flight holds a Retry that would rebuild the page", async (t) => {
  const share = await sharePage(t, "Share retry hold", "Retry Hold Agent", "retry-recipient");
  const { fixture, namespace, agent, page, panel } = share;
  // The draft's Configuration read fails, so its tab offers Retry.
  await page.route(
    `${fixture.origin}/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
    (route) =>
      route.request().method() === "GET"
        ? route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({
              error: { code: "DEPENDENCY_UNAVAILABLE", message: "Read unavailable" },
            }),
          })
        : route.fallback(),
  );
  const write = await share.holdFirstGrant();
  await share.open("draft", "configuration");
  const retry = page.getByRole("tabpanel").getByRole("button", { name: "Retry", exact: true });
  await retry.waitFor();
  await page.getByRole("tab", { name: "Access", exact: true }).click();
  await panel.getByText("Current policy loaded.", { exact: true }).waitFor();
  await share.fillRecipient();
  await share.submit.click();
  await write.requested;

  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.waitForURL((current) => current.searchParams.get("tab") === "configuration");
  const configurationUrl = page.url();
  const entries = await page.evaluate(() => globalThis.history.length);
  const shown = await retry.elementHandle();
  await retry.click();
  const held = page.getByRole("tabpanel").getByText("This page stays open until sharing finishes.");
  await held.waitFor();
  // The page was not rebuilt: the same Retry is still shown and live.
  assert.equal(page.url(), configurationUrl);
  assert.equal(await page.evaluate(() => globalThis.history.length), entries);
  assert.equal(await shown.evaluate((node) => node.isConnected && !node.closest("[inert]")), true);

  write.release();
  await held.waitFor({ state: "detached" });
  await share.expectGrants();
});

// Delete replaces the page with its deletion row. During a share that took the hold's note with
// it, so ← Agents was refused in silence until the share finished (finding 2125).
test("Delete during a share in flight keeps saying why the page stays open", async (t) => {
  const share = await sharePage(t, "Share delete hold", "Delete Hold Agent", "delete-recipient");
  const { page, panel } = share;
  const write = await share.holdFirstGrant();
  await share.open("draft", "access");
  await panel.getByText("Current policy loaded.", { exact: true }).waitFor();
  await share.fillRecipient();
  await share.submit.click();
  await write.requested;
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  const beforeDelete = page.url();
  await page.getByRole("button", { name: "Delete Agent" }).click();
  await page
    .getByRole("dialog", { name: "Delete Delete Hold Agent?" })
    .getByRole("button", { name: "Permanently delete Agent" })
    .click();
  await page.getByRole("status").getByText("Deletion was requested").waitFor();
  assert.equal(await panel.count(), 0);
  const held = page.getByText("This page stays open until sharing finishes.", { exact: true });
  await page.getByRole("link", { name: "← Agents" }).click();
  await held.waitFor();
  assert.equal(await held.isVisible(), true);
  assert.equal(page.url(), beforeDelete);

  write.release();
  await held.waitFor({ state: "detached" });
  await page.getByRole("link", { name: "← Agents" }).click();
  await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
});

// The Configuration editor says why it holds the page beside itself. Delete took the editor away
// as well, so its hold now says why above the deletion row (finding 2125).
test("Delete during a Configuration save keeps saying why the page stays open", async (t) => {
  const { fixture, namespace } = await readyNamespace(t, "Save delete hold");
  const agent = await fixture.createAgent(namespace.id, "Save Delete Agent", nativeValues("v1"));
  const { page } = await newPage(t, fixture, { browser });
  const url = detailUrl(fixture, namespace.id, agent.id, "draft", "configuration");
  await login(page, fixture, url);
  await page.getByRole("button", { name: "Edit Configuration" }).click();
  await page
    .getByLabel("Configuration JSON", { exact: true })
    .fill(JSON.stringify(nativeValues("v2"), null, 2));
  const write = await holdRequests(
    t,
    page,
    `${fixture.origin}/namespaces/${namespace.id}/configurations/${agent.configurationId}`,
    { method: "PATCH", once: true },
  );
  await page.getByRole("button", { name: "Save Configuration" }).click();
  await write.requested;

  await page.getByRole("button", { name: "Delete Agent" }).click();
  await page
    .getByRole("dialog", { name: "Delete Save Delete Agent?" })
    .getByRole("button", { name: "Permanently delete Agent" })
    .click();
  await page.getByRole("status").getByText("Deletion was requested").waitFor();
  const held = page.getByText("Wait for Configuration save to finish before leaving the editor.", {
    exact: true,
  });
  await page.getByRole("link", { name: "← Agents" }).click();
  await held.waitFor();
  assert.equal(await held.isVisible(), true);
  assert.equal(page.url(), url.href);

  write.release();
  // The settled save holds nothing more: there is no editor left to reread it into.
  await held.waitFor({ state: "detached" });
  assert.equal(await asksBeforeUnload(page), false);
  await page.getByRole("link", { name: "← Agents" }).click();
  await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
});

// A page that opens on a deleting Agent shows only its deletion row and returns before the rest
// of the page is set up. ← Agents and the reload check read that part, threw, and did nothing
// (finding 2125).
test("A page that opens on a deleting Agent can still be left", async (t) => {
  const { fixture, namespace } = await readyNamespace(t, "Opened deleting");
  const agent = await fixture.createAgent(
    namespace.id,
    "Opened Deleting Agent",
    nativeValues("v1"),
  );
  const deletion = await fixture.request(
    "DELETE",
    `/namespaces/${namespace.id}/agents/${agent.id}`,
  );
  assert.equal(deletion.status, 202, JSON.stringify(deletion.body));
  const { page } = await newPage(t, fixture, { browser });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "workspace"));
  await page.getByRole("button", { name: "Refresh deletion status" }).waitFor();
  assert.equal(await page.getByRole("tablist").count(), 0);
  await page.getByRole("button", { name: "Request deletion again" }).waitFor();
  assert.equal(await asksBeforeUnload(page), false);
  await page.getByRole("link", { name: "← Agents" }).click();
  await page.getByRole("heading", { name: "Agents", exact: true }).waitFor();
  assert.deepEqual(errors, []);
});

// The same hold from a version's Access tab: Open draft and Back to another version
// keep the page (and its history) while the share runs (finding 2108).
test("A share in flight on a version preserves Back to the draft and Forward to Access", async (t) => {
  const share = await sharePage(
    t,
    "Share hold version",
    "Hold Version Agent",
    "hold-version-recipient",
  );
  const { fixture, namespace, agent, page, panel } = share;
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const write = await share.holdFirstGrant();
  await share.open(revision.id, "configuration");
  await page.locator(".agent-toolbar-actions").getByRole("button", { name: "Open draft" }).click();
  const draft = page.getByRole("heading", { name: "Configuration draft" });
  await draft.waitFor();
  const draftUrl = page.url();
  await versionChooser(page).selectOption(
    await page
      .locator("#revision-selector option")
      .filter({ hasText: /^v1(?: ·|$)/ })
      .getAttribute("value"),
  );
  await waitForChosenVersion(page);
  await page.getByRole("tab", { name: "Access", exact: true }).click();
  await page.waitForURL((current) => current.searchParams.get("tab") === "access");
  await panel.getByText("Current policy loaded.", { exact: true }).waitFor();
  await share.fillRecipient();
  await share.submit.click();
  await write.requested;

  const held = page.getByRole("tabpanel").getByText("This page stays open until sharing finishes.");
  const entries = () => page.evaluate(() => globalThis.history.length);
  const before = await entries();
  const accessUrl = page.url();
  // The page header's button; the rail's own is disabled while the share runs.
  await page
    .locator(".agent-toolbar-actions")
    .getByRole("button", { name: "Open draft", exact: true })
    .click();
  await held.waitFor();
  assert.equal(page.url(), accessUrl);
  assert.equal(await entries(), before);

  // Back to the version's Configuration is a tab switch; Back again would leave the version.
  await page.goBack();
  await page.waitForURL((current) => current.searchParams.get("tab") === "configuration");
  const configurationUrl = page.url();
  assert.equal(new URL(configurationUrl).searchParams.get("revision"), revision.id);
  await page.goBack();
  await held.waitFor();
  await page.waitForURL(configurationUrl);
  assert.equal(await entries(), before);

  write.release();
  await held.waitFor({ state: "detached" });
  await share.expectGrants();

  // A held Back used to overwrite the draft entry. Visit the actual destinations in both
  // directions: replacing the draft or pushing a copy of Configuration loses one of them.
  await page.goBack();
  assert.equal(page.url(), draftUrl);
  await draft.waitFor();
  await page.goForward();
  await page.waitForURL(configurationUrl);
  await waitForChosenVersion(page);
  await page.goForward();
  await page.waitForURL(accessUrl);
  await page.getByRole("tab", { name: "Access", selected: true }).waitFor();
});

// A draft's next step (UX spec 3.7, plan D1): beside the Versions rail, a checklist whose steps
// say what is done, then Deploy on the first screen with its status beside it. The deploy
// explanation moved into the page's disclosure, and the empty Deployment activity card left.
for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  const size = `${viewport.width}x${viewport.height}`;
  test(`A draft's next-step card brings Deploy up at ${size}`, async (t) => {
    const { fixture, namespace } = await readyNamespace(t, `Next step ${size}`);
    const agent = await fixture.createAgent(namespace.id, "Next Step Agent", nativeValues("v1"));
    const { page } = await newPage(t, fixture, { browser, context: { viewport } });
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"),
    );
    const card = page.locator(".agent-draft-actions");
    await card.getByText("Credentials ready.", { exact: true }).waitFor();
    await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();
    assert.equal(await page.evaluate(() => globalThis.scrollY), 0);

    await card.getByRole("heading", { level: 2, name: "Prepare this version" }).waitFor();
    const steps = await card.getByRole("listitem").evaluateAll((items) =>
      items.map((item) => {
        function html(value: unknown): HTMLElement {
          if (!(value instanceof HTMLElement)) {
            throw new Error("Expected an HTML element");
          }
          return value;
        }
        return [
          item.dataset.state,
          html(item.querySelector(".visually-hidden")).textContent,
          html(item.querySelector(".checklist-detail")).textContent,
        ];
      }),
    );
    assert.deepEqual(steps, [
      ["done", "Done: ", `Saved · Configuration ${agent.configurationId} · generation 1`],
      [
        "done",
        "Done: ",
        `Saved · Credential Source · ${agent.harnessAuth?.method === "credential_source" ? agent.harnessAuth.sourceId : ""}`,
      ],
      ["pending", "Not done: ", "Use the Installation default at deployment."],
    ]);

    // Deploy is the page's one primary.
    const deploy = card.getByRole("button", { name: "Deploy new version" });
    await waitForEnabled(deploy);
    const layout = await page.evaluate(() => {
      function html(value: unknown): HTMLElement {
        if (!(value instanceof HTMLElement)) {
          throw new Error("Expected an HTML element");
        }
        return value;
      }

      const doc = globalThis.document;
      const box = (node: Element | null) => {
        if (!node) {
          throw new Error("Expected layout element");
        }
        return node.getBoundingClientRect();
      };
      const deployBox = box(html(doc.querySelector(".agent-draft-actions .primary")));
      const status = box(html(doc.querySelector('.agent-draft-actions [role="status"]')));
      return {
        deployTop: deployBox.top,
        deployBottom: deployBox.bottom,
        sameLine: status.top < deployBox.bottom && deployBox.top < status.bottom,
        cardTop: box(html(doc.querySelector(".agent-draft-actions"))).top,
        cardBottom: box(html(doc.querySelector(".agent-draft-actions"))).bottom,
        railTop: box(html(doc.querySelector(".revision-selector"))).top,
        tabsTop: box(html(doc.querySelector(".agent-tabs"))).top,
        tabsWidth: box(html(doc.querySelector(".agent-tabs"))).width,
        layoutWidth: box(html(doc.querySelector(".agent-version-layout"))).width,
        // An unavailable control (aria-disabled, such as Open Agent UI) is not a live primary.
        primaries: doc.querySelectorAll(
          '.content .button--primary:not(:disabled, [aria-disabled="true"])',
        ).length,
        activityShown: [...doc.querySelectorAll(".deployment-status")].some((node) =>
          node.checkVisibility(),
        ),
        innerHeight: globalThis.innerHeight,
      };
    });
    // On the first screen at 1440x900; on a phone, within 1,100 px of the top (spec P7).
    assert.ok(
      viewport.width > 1100 ? layout.deployBottom <= layout.innerHeight : layout.deployTop < 1100,
      JSON.stringify(layout),
    );
    assert.equal(layout.primaries, 2, JSON.stringify(layout));
    assert.equal(layout.activityShown, false, "no empty Deployment activity card");
    // The tabs run full width under the card, and the rail.
    assert.ok(layout.tabsTop > layout.cardBottom, JSON.stringify(layout));
    assert.equal(layout.tabsWidth, layout.layoutWidth);
    assert.ok(layout.cardTop > layout.railTop, JSON.stringify(layout));
    if (viewport.width > 1100) {
      assert.equal(layout.sameLine, true, JSON.stringify(layout));
    }
    // The draft's heading steps aside; the step names its Configuration instead.
    assert.equal(await page.getByRole("heading", { name: "Open draft" }).count(), 0);
    await page.getByText(/^Saved · Configuration .* · generation 1$/).waitFor();

    // What a deploy does is in the page's disclosure, once, and only beside the next step.
    const explanation =
      "Deployment creates an immutable version from the saved Configuration and plugin selections. Connection credentials are generated automatically on first deployment when needed. A successful request means work was admitted; readiness is tracked above.";
    assert.equal(await card.getByText(explanation).count(), 0);
    const disclosure = page.locator("details.disclosure");
    await page.getByRole("tab", { name: "Deployment", exact: true }).click();
    await disclosure.getByText("What this page can tell you", { exact: true }).click();
    await disclosure.getByText(explanation, { exact: true }).waitFor();
    assert.equal(await page.getByText(explanation).count(), 1);

    // An unsaved edit reopens the first step; Deploy waits for it.
    await page.getByRole("tab", { name: "Configuration", exact: true }).click();
    await page.getByRole("button", { name: "Edit Configuration" }).click();
    const editor = page.locator("#configuration-json");
    await editor.fill(`${await editor.inputValue()}\n`);
    await card.getByText(CONFIGURATION_EDITS_PENDING).waitFor();
    const first = card.getByRole("listitem").first();
    assert.equal(await first.getAttribute("data-state"), "pending");
    assert.equal(
      await first.locator(".checklist-detail").textContent(),
      `Unsaved changes · Configuration ${agent.configurationId} · generation 1`,
    );
    assert.equal(await deploy.isDisabled(), true);
  });
}

test("Viewing version matches the Configuration snapshot when revisiting a queued version", async (t) => {
  const { fixture, namespace, agent, page } = await agentPage(t, "Saved versions", "Picker Agent", {
    recordOperations: true,
  });
  const { revision: first } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  await fixture.updateConfiguration(
    namespace.id,
    agent.configurationId,
    nativeValues("v2", { providerModel: "gpt-5.1" }),
  );
  const second = await fixture.deployAgent(namespace.id, agent.id);
  const operator = await fixture.createNamespaceMember("version-operator", namespace.id, [
    ...AGENT_READ,
    ["operate", "agent"],
  ]);
  await trackSettledFetches(page);
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, first.id, "configuration"),
    operator.credentials,
  );

  const chooser = versionChooser(page);
  const snapshot = page.locator(settledView).getByRole("tabpanel", { name: "Configuration" });
  const checkVersion = async (id: string, model: string) => {
    await snapshot.getByText(model, { exact: true }).waitFor();
    // Leaving during a read rebuilds the page on return and hides a stale picker.
    await waitForIdleFetches(page);
    assert.equal(new URL(page.url()).searchParams.get("revision"), id);
    assert.equal(await chooser.inputValue(), id);
  };
  const heading = page.getByRole("heading", { name: "Picker Agent", exact: true });
  const back = page.getByRole("link", { name: "← Agents", exact: true });
  const copy = page.getByRole("button", { name: "Copy Agent ID", exact: true });
  const hasFocus = (control: Locator) => control.evaluate((node) => node.matches(":focus-visible"));
  const openQueuedVersion = async (control: Locator, ...keys: string[]) => {
    const url = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/revisions/${second.id}`;
    const read = await holdRequests(t, page, url, { method: "GET", once: true, afterServer: true });
    await chooser.press("ArrowUp");
    assert.equal((await read.requested)?.status(), 200);
    assert.ok(await hasFocus(heading));
    for (const key of keys) {
      await page.keyboard.press(key);
    }
    assert.ok(await hasFocus(control));
    read.release();
    await checkVersion(second.id, "openai/gpt-5.1");
    assert.deepEqual(
      await control.evaluate((node) => {
        const { top, bottom } = node.getBoundingClientRect();
        return {
          focused: node.matches(":focus-visible"),
          inView: top >= 0 && bottom <= innerHeight,
        };
      }),
      { focused: true, inView: true },
    );
  };

  await checkVersion(first.id, "openai/gpt-4.1");
  const destination = await back.getAttribute("href");
  await openQueuedVersion(back, "Shift+Tab");
  assert.equal(await back.getAttribute("href"), destination);
  const queuedPicker = required(await chooser.elementHandle());
  const namespaceSelect = page.getByRole("combobox", { name: "Namespace", exact: true });
  for (const [control, ...keys] of [
    [copy, "Tab"],
    [namespaceSelect, "Tab", "Tab"],
  ] as const) {
    // Leave the header above the viewport but keep the picker in view.
    await chooser.focus();
    await page.mouse.wheel(0, 240);
    await page.waitForFunction(
      (button) => button.getBoundingClientRect().bottom < 0,
      required(await copy.elementHandle()),
    );
    assert.ok(await chooser.evaluate((node) => node.getBoundingClientRect().top >= 0));
    await page.keyboard.press("ArrowDown");
    await checkVersion(first.id, "openai/gpt-4.1");
    assert.ok(await hasFocus(heading));
    await openQueuedVersion(control, ...keys);
    assert.equal(await chooser.evaluate((node, previous) => node === previous, queuedPicker), true);
  }
});

// The Versions list marked only the current version: a failed v2 looked like v1 (finding 2095),
// and each version was its own Tab stop, 51 on one Agent (finding 2101). The latest version now
// carries its deployment's outcome while it is in progress or failed, and the
// list is one Tab stop on the viewed version: Up/Down (wrapping) and Home/End move focus, Enter
// opens a version, and Tab leaves the list. A poll that lands the outcome rebuilds the list and
// keeps focus on the same version (finding 2115).
test("Version picker retains selection and focus while deployment outcomes change", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { fixture, namespace, agent, page } = await agentPage(t, "Version picker", "Picker Agent");
  const active = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  await fixture.deployAgent(namespace.id, agent.id);
  const latest = await fixture.deployAgent(namespace.id, agent.id);
  const recordUrl = deploymentRecordUrl(fixture, namespace.id, agent.id, latest.id);
  let record = deploymentStatusResponse(latest, { status: "queued" });
  await page.route(recordUrl, (route) => route.fulfill(record));
  await trackSettledFetches(page);
  await page.clock.install();
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
  );
  await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();
  await pauseDeploymentClock(page);
  const chooser = versionChooser(page);
  const latestOption = chooser.locator("option").filter({ hasText: /^v3(?: ·|$)/ });
  await latestOption.filter({ hasText: "Queued" }).waitFor({ state: "attached" });
  await chooser.focus();
  const pollAndCheckPicker = async (label: RegExp) => {
    await pollDeployment(page, recordUrl, DEPLOYMENT_POLL_MS);
    await waitForIdleFetches(page);
    assert.match(required(await latestOption.textContent()), label);
    assert.equal(await chooser.inputValue(), active.revision.id);
    assert.equal(
      await chooser.evaluate((node) => node === globalThis.document.activeElement),
      true,
    );
  };
  // Polling must update the newest version without browsing away from v1 or taking focus.
  record = deploymentStatusResponse(latest, { status: "running" });
  await pollAndCheckPicker(/In progress/);
  record = deploymentStatusResponse(latest, {
    status: "failed",
    error: persistedDeploymentError("RUNTIME_MODEL_PROBE_FAILED"),
  });
  await pollAndCheckPicker(/Failed/);
  await page.clock.resume();
  await chooser.selectOption(latest.id);
  await page.waitForURL("**revision=" + latest.id + "**");
});

// The in-memory Controller has no maintenance Worker. Keep the real Agent read, active
// pointer and revision identities, supplying only the list outcomes and deployment records.
async function retirementFixture(t: TestContext, name: string, initial: "succeeded" | "queued") {
  const { fixture, namespace, agent, page } = await agentPage(t, name, "Viewed deployment");
  const revision =
    initial === "queued"
      ? await fixture.deployAgent(namespace.id, agent.id)
      : (await fixture.seedActiveAgentRevision(namespace.id, agent.id)).revision;
  const agentUrl = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`;
  const listUrl = `${agentUrl}/revisions`;
  const url = deploymentRecordUrl(fixture, namespace.id, agent.id, revision.id);
  const path = new URL(url).pathname;
  const code = initial === "queued" ? "REVISION_SUPERSEDED" : "CREDENTIAL_SOURCE_VERSION_CHANGED";
  const healthy = deploymentStatusResponse(revision, { status: initial });
  const failed = deploymentStatusResponse(revision, {
    status: "failed",
    error: persistedDeploymentError(code),
  });
  let retired = false;
  await page.route(listUrl, async (route) => {
    const response = await route.fetch();
    const body = record(await response.json());
    for (const row of records(body.data)) {
      const lost = row.id === revision.id && retired;
      const prior = row.id === revision.id ? initial : "succeeded";
      row.deploymentStatus = lost ? "failed" : prior;
      row.deploymentErrorCode = lost ? code : null;
    }
    await route.fulfill({ response, json: body });
  });
  await page.route(url, (route) => route.fulfill(retired ? failed : healthy));
  await trackSettledFetches(page);
  const summary = page.getByRole("region", { name: "Agent state at a glance" });

  async function retire() {
    if (initial === "succeeded") {
      const controller: unknown = fixture.controller;
      assert.ok(controller instanceof OpenClawController);
      const cleared = await controller.transact((unit) =>
        unit.agents.compareAndClearActiveRevision(namespace.id, agent.id, revision.id),
      );
      assert.equal(cleared?.desiredRuntimeState, "running");
    }
    retired = true;
  }

  async function holdRecord(fulfill: ReturnType<typeof deploymentStatusResponse>) {
    const held = await holdRequests(t, page, url, { once: true, method: "GET", fulfill });
    return {
      get requested() {
        return held.requested;
      },
      async releaseAndCheck() {
        const response = nextOverviewRead(page, url);
        held.release();
        const answer = await response;
        assert.equal(answer.status(), 200);
        assert.deepEqual(await answer.json(), fulfill.json);
      },
    };
  }

  return {
    fixture,
    namespace,
    agent,
    page,
    revision,
    agentUrl,
    listUrl,
    url,
    path,
    healthy,
    failed,
    summary,
    retire,
    holdRecord,
  };
}

function waitForFailedV1(page: Page) {
  return versionOption(page, 1)
    .filter({ hasText: /^v1 · Failed$/ })
    .waitFor({ state: "attached" });
}

async function viewedRetirement(
  t: TestContext,
  name: string,
  initial: "succeeded" | "queued" = "succeeded",
) {
  const setup = await retirementFixture(t, name, initial);
  const { page, fixture, namespace, agent, revision, summary, path } = setup;
  await page.clock.install();
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revision.id, "deployment"));
  const label = initial === "queued" ? "Queued" : "Completed";
  await summary.getByText(`v1 · ${label}`, { exact: true }).waitFor();
  const selected = await expectVersionRecord(page, label);
  await waitForIdleFetches(page);
  const before = await settledFetches(page, path);
  assert.equal(await versionChooser(page).inputValue(), revision.id);
  return { ...setup, selected, before };
}

test("A new deployment releases the viewed version's pending retirement read", async (t) => {
  await replaceViewedDeployment(t, "succeeded");
});

test("A new deployment supersedes a viewed queued record before its next poll", async (t) => {
  await replaceViewedDeployment(t, "queued");
});

async function replaceViewedDeployment(t: TestContext, initial: "succeeded" | "queued") {
  const setup = await viewedRetirement(t, `Replacing ${initial}`, initial);
  const { fixture, namespace, agent, page, revision, path, summary, selected, before } = setup;
  // Freeze both the shared-read fallback and the original queued record's poll.
  await pauseDeploymentClock(page);
  const outcome = initial === "queued" ? "Superseded" : "Failed";
  const stale = initial === "succeeded" ? await setup.holdRecord(setup.healthy) : null;
  await setup.retire();
  if (stale) {
    await refocusSandboxOverview(page);
    await stale.requested;
    await waitForReadmittedSandbox(page);
    await selected.getByText("Recorded outcome: Loading…", { exact: true }).waitFor();
    await waitForFailedV1(page);
    await waitForIdleFetches(page, { except: path });
  }

  const owned = await setup.holdRecord(setup.failed);
  const { revision: replacement } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  const newUrl = deploymentRecordUrl(fixture, namespace.id, agent.id, replacement.id);
  await page.route(newUrl, (route) =>
    route.fulfill(deploymentStatusResponse(replacement, { status: "succeeded" })),
  );
  await refocusSandboxOverview(page);
  await summary.getByText("v2 · Completed", { exact: true }).waitFor();
  await waitForReadmittedSandbox(page);
  await waitForIdleFetches(page, { except: path });
  assert.equal(await versionOption(page, 1).textContent(), `v1 · ${outcome}`);
  assert.equal(
    await startedFetches(page, path),
    before + (stale ? 2 : 1),
    "one independent v1 read",
  );
  await owned.requested;
  assert.equal(await versionChooser(page).inputValue(), revision.id);
  await selected.getByText("Recorded outcome: Loading…", { exact: true }).waitFor();
  await owned.releaseAndCheck();
  await expectVersionRecord(page, outcome);
  assert.equal(await settledFetches(page, path), before + 1);

  if (stale) {
    // The old activity response arrives after the selected reader has learned the failure.
    await stale.releaseAndCheck();
  }
  await waitForIdleFetches(page);
  assert.equal(await settledFetches(page, path), before + (stale ? 2 : 1));
  assert.equal(await versionChooser(page).inputValue(), revision.id);
  await expectVersionRecord(page, outcome);
  assert.equal(await summary.getByText("v2 · Completed", { exact: true }).isVisible(), true);
  assert.equal(await page.getByRole("region", { name: "Deployment needs attention" }).count(), 0);
}

test("A refresh that sees a retired version discards its earlier successful record", async (t) => {
  const setup = await viewedRetirement(t, "Retiring during refresh");
  const { page, agentUrl, listUrl, path, summary, selected, before } = setup;
  const activity = await openDeploymentActivity(page);
  // Park the two overview requests before they reach the Controller. Release the original
  // successful record first, so its generation has to reconcile the newer overview.
  const gate = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  for (const address of [agentUrl, listUrl]) {
    await page.route(
      address,
      async (route) => {
        await gate.promise;
        await route.fallback();
      },
      { times: 1 },
    );
  }
  const agentRequest = page.waitForRequest(agentUrl);
  const listRequest = page.waitForRequest(listUrl);
  const stale = await setup.holdRecord(setup.healthy);
  await activity.getByRole("button", { name: "Refresh deployment" }).click();
  await Promise.all([agentRequest, listRequest, stale.requested]);
  await stale.releaseAndCheck();
  await waitForSettledFetches(page, path, before + 1);
  await setup.retire();
  const repeat = await setup.holdRecord(setup.failed);
  const freshAgent = nextOverviewRead(page, agentUrl);
  const freshList = nextOverviewRead(page, listUrl);
  gate.resolve();
  assert.equal(record(record(await (await freshAgent).json()).data).activeRevisionId, undefined);
  const rows = records(record(await (await freshList).json()).data);
  assert.equal(rows[0]?.deploymentStatus, "failed");
  await waitForFailedV1(page);
  await repeat.requested;
  await waitForIdleFetches(page, { except: path });
  assert.equal(await summary.getByText("v1 · Completed", { exact: true }).count(), 0);
  assert.equal(await selected.getByText("Recorded outcome: Completed", { exact: true }).count(), 0);

  await repeat.releaseAndCheck();
  await summary.getByText("v1 · Failed", { exact: true }).waitFor();
  await expectVersionRecord(page, "Failed");
  await waitForIdleFetches(page);
  assert.equal(await settledFetches(page, path), before + 2, "one bounded repair read");
});

// A new failure in the list can repair an earlier outage. It cannot undo a definitive refusal.
for (const [status, code] of [
  [503, "DEPENDENCY_UNAVAILABLE"],
  [403, "FORBIDDEN"],
  [404, "NOT_FOUND"],
] as const) {
  test(`Retirement after deployment refresh returned ${status}`, async (t) => {
    const { page, url, path, before, summary, selected, retire } = await viewedRetirement(
      t,
      `Retiring after ${status}`,
    );
    await pauseDeploymentClock(page);
    const activity = await openDeploymentActivity(page);
    const rejected = apiErrorResponse(status, code, "Read failed.");
    await page.route(url, (route) => route.fulfill(rejected), { times: 1 });
    const first = nextOverviewRead(page, url);
    await activity.getByRole("button", { name: "Refresh deployment" }).click();
    assert.equal((await first).status(), status);
    await summary.getByText("v1 · Unavailable", { exact: true }).waitFor();
    await waitForIdleFetches(page);
    assert.equal(await settledFetches(page, path), before + 1);
    const refusal = await selected.innerText();
    assert.doesNotMatch(refusal, /Recorded outcome:/);

    await retire();
    await refocusSandboxOverview(page);
    await waitForFailedV1(page);
    await waitForReadmittedSandbox(page);
    await waitForIdleFetches(page);
    const repairs = (await startedFetches(page, path)) - before - 1;
    assert.equal(repairs, status === 503 ? 1 : 0, "only a transient failure permits repair");
    if (status === 503) {
      await summary.getByText("v1 · Failed", { exact: true }).waitFor();
      await expectVersionRecord(page, "Failed");
      await page.getByRole("region", { name: "Deployment needs attention" }).waitFor();
    } else {
      assert.equal(await selected.innerText(), refusal);
      assert.equal(await summary.getByText("v1 · Unavailable", { exact: true }).isVisible(), true);
    }
  });
}

for (const phase of ["shared repair", "cleanup poll"] as const) {
  test(`Contradictory deployment during ${phase} waits for manual refresh`, async (t) => {
    const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
    const setup = await viewedRetirement(t, `Disagreement during ${phase}`);
    const { page, url, path, revision, before, healthy, failed, selected, summary, retire } = setup;
    await pauseDeploymentClock(page);
    await retire();
    const cleanup = phase === "cleanup poll";
    if (cleanup) {
      // A confirmed failure can still have cleanup pending, which normally arms a new poll.
      const pending = {
        ...failed.json,
        data: { ...failed.json.data, cleanup: { status: "queued", nextAttemptAt: null } },
      };
      await page.route(url, (route) => route.fulfill({ json: pending }), { times: 1 });
      await refocusSandboxOverview(page);
      await expectVersionRecord(page, "Failed");
      await waitForIdleFetches(page);
    }

    // Hold the reply so the list marks v1 failed first. A stale pending record also disagrees.
    const conflict = cleanup ? deploymentStatusResponse(revision, { status: "running" }) : healthy;
    const held = await setup.holdRecord(conflict);
    if (cleanup) {
      await page.clock.runFor(DEPLOYMENT_POLL_MS);
    } else {
      await refocusSandboxOverview(page);
    }
    await held.requested;
    await waitForFailedV1(page);
    await held.releaseAndCheck();
    await waitForIdleFetches(page);
    const seen = before + (cleanup ? 2 : 1);
    assert.equal(await startedFetches(page, path), seen, "no immediate fallback GET");
    await page.clock.runFor(2 * DEPLOYMENT_POLL_MS);
    await waitForIdleFetches(page);
    assert.equal(await startedFetches(page, path), seen, "no automatic poll after disagreement");
    assert.match(await selected.innerText(), /disagree|does not match|inconsistent|conflict/i);
    assert.equal(await summary.getByText("v1 · Completed", { exact: true }).count(), 0);

    // A fresh, authorized shared read must win even if an older selected GET disagrees later.
    const late = await setup.holdRecord(healthy);
    await selected.getByRole("button", { name: "Refresh record" }).click();
    await late.requested;
    const activity = await openDeploymentActivity(page);
    const current = nextOverviewRead(page, url);
    await activity.getByRole("button", { name: "Refresh deployment" }).click();
    const repaired = await current;
    assert.equal(repaired.status(), 200);
    assert.deepEqual(await repaired.json(), failed.json);
    await expectVersionRecord(page, "Failed");
    await waitForIdleFetches(page, { except: path });
    await late.releaseAndCheck();
    await waitForIdleFetches(page);
    assert.equal(await startedFetches(page, path), seen + 2);
    await expectVersionRecord(page, "Failed");
    assert.equal(await summary.getByText("v1 · Failed", { exact: true }).isVisible(), true);
    await page.getByRole("region", { name: "Deployment needs attention" }).waitFor();
  });
}
