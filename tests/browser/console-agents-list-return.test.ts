import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Locator, Page, Request, Route } from "playwright";
import { Check } from "typebox/value";

import {
  AgentListResponse,
  AgentRevisionListResponse,
} from "../../packages/contracts/src/api/resources.ts";

import type { DeploymentStatus } from "../../packages/occ/src/controller-work.ts";

import {
  asksBeforeUnload,
  persistedDeploymentError,
  fileBrowser,
  hasFocus,
  holdRequests,
  login,
  nativeValues,
  newPage,
  settledView,
  waitForCondition,
} from "./console-agents-browser-helpers.ts";

import { confirmAgentAction } from "./console-action-helpers.ts";
import { trackSettledFetches, waitForIdleFetches } from "./console-fetch-accounting.ts";
import { fulfillPatchedJson } from "./console-patched-response.ts";
import { refocus, refocusHeld, tagView, viewTag } from "./console-refocus-helpers.ts";
import { createReadyConsoleNamespace } from "../helpers/console-ready-namespace.ts";
import { apiErrorResponse } from "../helpers/api-error-response.ts";
import { GENERIC_DENIAL } from "../helpers/refusal-text.mjs";

type ReadyNamespace = Awaited<ReturnType<typeof createReadyConsoleNamespace>>;
type Namespace = ReadyNamespace["namespace"];
type Agent = Awaited<ReturnType<ReadyNamespace["fixture"]["createAgent"]>>;
type Revealed = { deployments: number; agents: Set<string> };
type ReadingVisibility = { labels: number; firstFrame: number; at249: number; at250: number };
declare global {
  var __revealed: Revealed | undefined;
  var __revealedObserver: MutationObserver | undefined;
  var __readingVisibility: ReadingVisibility | undefined;
  var __readingShown: number | undefined;
}

function required<T>(value: T | undefined): T {
  assert.ok(value !== undefined, "Expected an existing fixture entry");
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value), "Expected a JSON object in the fixture response");
  return value;
}

// One Chromium for the file; each test still gets its own context.
const browser = fileBrowser();

// Returning to the Agents list held the Agent page, inert, until the retained list had read
// every row's /revisions and /deployments again: two reads per Agent, so the hold grew with the
// Namespace (283-517 ms for 12 Agents on oce-dogfood-b, finding 1644). The list now reveals once
// its own reads revalidate, and the rows read their deployments again in place.
const AGENTS = 12;
const READING = "Reading deployment…";
const activeView = '.content [aria-live="polite"]:not([inert])';
const revisionsRead = (namespace: Namespace) => `**/namespaces/${namespace.id}/agents/*/revisions`;
const deploymentsRead = (namespace: Namespace) =>
  `**/namespaces/${namespace.id}/agents/*/deployments/*`;

// A deployment record read; the list shows its status and, for a failure, its error. As the API's
// does, the record names its Agent and version: the Agent page uses only a record of the version
// it asked about, and one without them left that page on its 2 s fallback before it showed.
function deploymentRecord(
  namespace: Namespace,
  status: DeploymentStatus,
  { agentId, deploymentId }: { agentId: string; deploymentId: string },
) {
  return {
    json: {
      data: {
        deploymentId,
        namespaceId: namespace.id,
        agentId,
        status,
        error: status === "failed" ? persistedDeploymentError("RUNTIME_MODEL_PROBE_FAILED") : null,
        warnings: [],
        progress: null,
      },
      meta: { requestId: "req_test_list_return" },
    },
  };
}

// Answers each deployment read with the record of the Agent and version in its path.
function answerDeployments(namespace: Namespace, status: DeploymentStatus) {
  return (route: Route) => {
    const match = new URL(route.request().url()).pathname.match(
      /\/agents\/([^/]+)\/deployments\/([^/]+)$/,
    );
    assert.ok(match);
    const [, agentId, deploymentId] = match;
    assert.ok(agentId && deploymentId);
    return route.fulfill(
      deploymentRecord(namespace, status, {
        agentId: decodeURIComponent(agentId),
        deploymentId: decodeURIComponent(deploymentId),
      }),
    );
  };
}

// `newer` names the Agents (by index) with a second version deployed after the active one, so their
// Latest deployment link differs from their Current version link.
async function openTeamList(
  t: TestContext,
  name: string,
  { newer = [] }: { newer?: number[] } = {},
) {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, name);
  const agents = [];
  for (let index = 1; index <= AGENTS; index += 1) {
    const label = `Team Agent ${String(index).padStart(2, "0")}`;
    const agent = await fixture.createAgent(namespace.id, label, nativeValues(label));
    let { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
    if (newer.includes(index - 1)) {
      revision = await fixture.deployAgent(namespace.id, agent.id);
    }
    agents.push({ ...agent, name: label, revisionId: revision.id });
  }
  const { page } = await newPage(t, fixture, { browser });
  // The fixture runs no worker, so each deployment record is served as it would read once its
  // deployment succeeded.
  await page.route(deploymentsRead(namespace), answerDeployments(namespace, "succeeded"));
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  await page
    .locator(settledView)
    .getByRole("link", { name: required(agents[0]).name })
    .waitFor();
  // Every row's deployment has landed, so the list is reusable when the reader leaves.
  await page.getByText(READING).first().waitFor({ state: "detached" });
  // Two visits can have the same URL. Wait for the destination's own read.
  const listRead = `**/namespaces/${namespace.id}/agents`;
  const jumpToList = async (delta: number) => {
    await Promise.all([
      page.waitForRequest(listRead),
      page.evaluate((by) => globalThis.history.go(by), delta),
    ]);
  };
  return { fixture, namespace, agents, page, listRead, jumpToList };
}

// The text of each row's Latest deployment cell, by Agent name.
const deploymentCells = (page: Page) =>
  page.locator(activeView).evaluate((view) =>
    Object.fromEntries(
      [...view.querySelectorAll(".agent-table tbody tr")].map((row) => {
        const name = row.querySelector("td a");
        const deployment = row.querySelector(".agent-deployment");
        if (!name || !deployment) {
          throw new Error("Agent row is missing its name or deployment cell");
        }
        return [name.textContent, deployment.textContent];
      }),
    ),
  );

async function assertCompletedDeployments(page: Page, agents: readonly { name: string }[]) {
  const cells = await deploymentCells(page);
  const names = agents.map((agent) => agent.name);
  assert.deepEqual(Object.keys(cells).sort(), [...names].sort(), "expected Agent rows after reads");
  for (const [name, text] of Object.entries(cells)) {
    assert.match(text, /^v1 · Completed/, name);
  }
}

// Records, after every DOM change, how many rows of the active (revealed) view show a deployment
// other than "Reading deployment…", and every Agent it shows, so a stale value painted for even
// one frame before a row's fresh read is caught.
function recordRevealed(reading: string) {
  const document = globalThis.document;
  const seen: Revealed = { deployments: 0, agents: new Set() };
  globalThis.__revealed = seen;
  const record = () => {
    const view = document.querySelector('.content [aria-live="polite"]:not([inert])');
    const table = view?.querySelector(".agent-table");
    if (!table) {
      return;
    }
    seen.deployments = Math.max(
      seen.deployments,
      [...table.querySelectorAll(".agent-deployment")].filter(
        (cell) => cell.textContent !== reading,
      ).length,
    );
    for (const link of table.querySelectorAll("tbody tr td:first-child a")) {
      seen.agents.add(link.textContent);
    }
  };
  globalThis.__revealedObserver?.disconnect();
  globalThis.__revealedObserver = new globalThis.MutationObserver(record);
  globalThis.__revealedObserver.observe(document, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  });
}
const startRecording = (page: Page) => page.evaluate(recordRevealed, READING);
const revealed = (page: Page) =>
  page.evaluate(() => {
    const seen = globalThis.__revealed;
    if (!seen) {
      throw new Error("Revealed-view recording has not started");
    }
    return { deployments: seen.deployments, agents: [...seen.agents].sort() };
  });

async function openAgent(page: Page, agent: Agent) {
  await page.locator(settledView).getByRole("link", { name: agent.name, exact: true }).click();
  await page
    .locator(settledView)
    .getByRole("region", { name: "Agent state at a glance" })
    .waitFor();
}

async function goBackToList(page: Page, how: "Browser Back" | "Agents navigation") {
  if (how === "Browser Back") {
    await page.goBack();
  } else {
    await page.getByRole("link", { name: "Agents", exact: true }).click();
  }
}

// Holds every row's deployment reads; only the Agents list's own reads may decide the reveal.
// Released, each deployment read gets its own Agent's record, so an Agent page opened while the
// hold is in place reads the record of the version it asked about.
async function holdRowReads(t: TestContext, page: Page, namespace: Namespace) {
  const revisions = await holdRequests(t, page, revisionsRead(namespace));
  const { promise: deployments, resolve: releaseDeployments } = Promise.withResolvers<void>();
  const answer = answerDeployments(namespace, "succeeded");
  await page.route(deploymentsRead(namespace), async (route) => {
    await deployments;
    await answer(route).catch(() => {});
  });
  t.after(() => releaseDeployments());
  return {
    revisions,
    release() {
      revisions.release();
      releaseDeployments();
    },
  };
}

for (const how of ["Browser Back", "Agents navigation"] as const) {
  void test(`${how} to a list of ${AGENTS} Agents reveals without waiting on row reads, then fills each row`, async (t) => {
    const { namespace, agents, page } = await openTeamList(t, `Team return ${how}`);
    const before = await deploymentCells(page);
    assert.equal(Object.keys(before).length, AGENTS);
    for (const text of Object.values(before)) {
      assert.match(text, /^v1 · /);
    }
    await tagView(page);
    const [opened, changed] = agents;
    assert.ok(opened && changed);
    await openAgent(page, opened);

    // Every row read is held, and one Agent's deployment failed while the reader was away.
    const rows = await holdRowReads(t, page, namespace);
    const failed = await holdRequests(
      t,
      page,
      `**/namespaces/${namespace.id}/agents/${changed.id}/deployments/${changed.revisionId}`,
      {
        fulfill: deploymentRecord(namespace, "failed", {
          agentId: changed.id,
          deploymentId: changed.revisionId,
        }),
      },
    );
    await startRecording(page);
    await goBackToList(page, how);

    // The retained list is back and usable while every row read is still outstanding.
    await page.locator(settledView).getByRole("table", { name: "Agents" }).waitFor();
    await rows.revisions.requested;
    assert.equal(await viewTag(page), "kept", "the retained list was reused, not rebuilt");
    assert.equal(
      await page.locator(activeView).getByRole("link", { name: opened.name, exact: true }).count(),
      1,
    );
    // No row presents the deployment it showed before leaving as current.
    assert.deepEqual(
      await deploymentCells(page),
      Object.fromEntries(Object.keys(before).map((name) => [name, READING])),
    );
    assert.equal((await revealed(page)).deployments, 0, "no stale deployment was revealed");

    // The rows fill in place from their fresh reads.
    rows.release();
    failed.release();
    await page.getByText(READING).first().waitFor({ state: "detached" });
    const after = await deploymentCells(page);
    const changedCell = after[changed.name];
    assert.ok(changedCell !== undefined);
    assert.match(changedCell, /^v1 · Failed/);
    assert.deepEqual(
      Object.fromEntries(Object.entries(after).filter(([name]) => name !== changed.name)),
      Object.fromEntries(Object.entries(before).filter(([name]) => name !== changed.name)),
    );
    assert.equal(await viewTag(page), "kept");
  });
}

void test("A return whose list read dropped an Agent never reveals that Agent, with row reads held", async (t) => {
  const { namespace, agents, page } = await openTeamList(t, "Team return removed");
  await tagView(page);
  const [opened, removed] = agents;
  assert.ok(opened && removed);
  await openAgent(page, opened);

  const rows = await holdRowReads(t, page, namespace);
  // The Agent was deleted while the reader was away: the fresh list read no longer has it.
  await page.route(`**/namespaces/${namespace.id}/agents`, async (route) => {
    if (route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    await fulfillPatchedJson(route, AgentListResponse, (body) => ({
      ...body,
      data: body.data.filter((item) => item.id !== removed.id),
    }));
  });
  await startRecording(page);
  await page.goBack();

  await page.locator(settledView).getByRole("table", { name: "Agents" }).waitFor();
  await rows.revisions.requested;
  assert.equal(await viewTag(page), null, "the list was rebuilt from the fresh read");
  assert.equal(await page.getByRole("link", { name: removed.name, exact: true }).count(), 0);
  const shown = await revealed(page);
  assert.equal(shown.agents.includes(removed.name), false, "the removed Agent was never revealed");
  assert.equal(shown.agents.length, AGENTS - 1);
  rows.release();
  await page.getByText(READING).first().waitFor({ state: "detached" });
});

void test("A return rereads only the rows the search shows", async (t) => {
  const { fixture, namespace, agents, page } = await openTeamList(t, "Team return search");
  const [first, second, target] = agents;
  assert.ok(first && second && target);
  const search = page.getByRole("searchbox", { name: "Search Agents" });
  const name = (agent: Agent) => page.getByRole("link", { name: agent.name, exact: true });

  // An ambiguous search must not open an arbitrary Agent. Arrows visit names,
  // skipping version links and lifecycle controls without changing their Tab order.
  await search.fill("Team Agent 0");
  await page.keyboard.press("Enter");
  assert.ok(await hasFocus(search));
  await page.keyboard.press("ArrowDown");
  assert.ok(await hasFocus(name(first)));
  await page.keyboard.press("ArrowDown");
  assert.ok(await hasFocus(name(second)));
  await page.keyboard.press("ArrowUp");
  assert.ok(await hasFocus(name(first)));
  await page.keyboard.press("Escape");
  assert.ok(await hasFocus(search));
  assert.equal(await search.inputValue(), "Team Agent 0");
  await search.fill("no match");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  assert.equal(await search.inputValue(), "");

  // The list changed while away. Resume editing the selected text in the rebuilt search.
  await search.fill(target.name);
  await search.evaluate((input: HTMLInputElement) => input.setSelectionRange(1, 4, "backward"));
  await tagView(page);
  await fixture.createAgent(namespace.id, "Another", nativeValues("Another"));
  await refocusHeld(t, page);
  assert.equal(await viewTag(page), null);
  assert.ok(await hasFocus(search));
  assert.deepEqual(
    await search.evaluate((input: HTMLInputElement) => [
      input.selectionStart,
      input.selectionEnd,
      input.selectionDirection,
    ]),
    [1, 4, "backward"],
  );
  await page.keyboard.insertText("EAM");
  assert.equal(await search.inputValue(), "TEAM Agent 03");

  // Open the single match only on an Enter that does not confirm IME composition.
  await search.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await page.locator(settledView).getByRole("row").nth(1).waitFor();
  assert.equal(await page.locator(activeView).locator(".agent-table tbody tr").count(), 1);
  await page.getByText(READING).first().waitFor({ state: "detached" });
  await tagView(page);
  await page.keyboard.press("Enter");
  await page
    .locator(settledView)
    .getByRole("region", { name: "Agent state at a glance" })
    .waitFor();

  const revisions: string[] = [];
  page.on("request", (request) => {
    if (/\/agents\/[^/]+\/revisions(\?|$)/.test(new URL(request.url()).pathname)) {
      revisions.push(new URL(request.url()).pathname);
    }
  });
  await goBackToList(page, "Browser Back");
  await page.locator(settledView).getByRole("table", { name: "Agents" }).waitFor();
  assert.equal(await viewTag(page), "kept");
  await page.getByText(READING).first().waitFor({ state: "detached" });
  assert.ok(await hasFocus(name(target)));
  // The Agent page may still read its own history as it closes; no other row is read.
  assert.deepEqual(
    [...new Set(revisions)],
    [`/namespaces/${namespace.id}/agents/${target.id}/revisions`],
  );

  // The restored query is still clearable after Back. Keyboard activation keeps typing in search.
  const clear = page.getByRole("button", { name: "Clear search", exact: true });
  await search.focus();
  await page.keyboard.press("Tab");
  assert.ok(await hasFocus(clear));
  await page.keyboard.press("Enter");
  assert.equal(await search.inputValue(), "");
  assert.ok(await hasFocus(search));
  assert.equal(await clear.count(), 0);
  await name(first).waitFor();
});

// Open two searches at the same URL, separated by the first Agent's details.
// The sidebar starts a new visit even though it reuses the first list.
async function openSecondSearch(t: TestContext) {
  const team = await openTeamList(t, "Team list visits");
  const { agents, page } = team;
  const first = required(agents[2]);
  const second = required(agents[8]);
  const listUrl = page.url();
  const view = page.locator(settledView);
  const search = view.getByRole("searchbox", { name: "Search Agents" });
  const overview = view.getByRole("region", { name: "Agent state at a glance" });
  const detailShown = async (agent: Agent) => {
    await page.getByRole("heading", { name: agent.name, level: 1, exact: true }).waitFor();
    await overview.waitFor();
    assert.equal(new URL(page.url()).pathname, `/console/agents/${agent.id}`);
  };
  const listShown = async (agent: Agent, focused?: Locator) => {
    const link = view.getByRole("link", { name: agent.name, exact: true });
    await link.waitFor();
    assert.equal(page.url(), listUrl);
    assert.equal(await search.inputValue(), agent.name);
    assert.equal(await view.locator(".agent-table tbody tr").count(), 1);
    assert.ok(await hasFocus(focused ?? link), agent.name);
  };
  const filter = async (agent: Agent) => {
    await search.fill(agent.name);
    assert.equal(await view.locator(".agent-table tbody tr").count(), 1);
  };
  // Even after readmission, an invalidated table must not appear before fresh rows arrive.
  const rebuildList = async (start: () => Promise<unknown>) => {
    const fresh = await holdRequests(t, page, team.listRead, {
      once: true,
      method: "GET",
      afterServer: true,
    });
    try {
      await Promise.all([page.waitForRequest("**/namespaces"), start()]);
      assert.equal((await fresh.requested)?.status(), 200);
      assert.equal(await page.locator(".agent-table").count(), 0);
    } finally {
      fresh.release();
    }
    await search.waitFor();
    assert.equal(await viewTag(page), null, "the old list was not remounted");
  };
  await tagView(page);
  await filter(first);
  await page.keyboard.press("Enter");
  await detailShown(first);
  await goBackToList(page, "Agents navigation");
  await listShown(first);
  assert.equal(await viewTag(page), "kept");
  await filter(second);
  return { ...team, first, second, listUrl, search, overview, detailShown, listShown, rebuildList };
}

async function openFilteredVisits(t: TestContext) {
  const visits = await openSecondSearch(t);
  await visits.page.keyboard.press("Enter");
  await visits.detailShown(visits.second);
  return visits;
}

function failVisitReads(page: Page, path: string, times = 1) {
  return page.route(
    path,
    (route) =>
      route.request().method() === "GET"
        ? route.fulfill(apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again."))
        : route.fallback(),
    { times },
  );
}

for (const { name, start, failures } of [
  { name: "a failed recheck", start: refocus, failures: 1 },
  { name: "a failed recheck and two failed retries", start: refocus, failures: 3 },
  {
    name: "a failed Refresh",
    start: (page: Page) => page.getByRole("button", { name: "Refresh", exact: true }).click(),
    failures: 1,
  },
]) {
  void test(`A fresh Agents visit keeps the latest search after ${name}`, async (t) => {
    const { page, search, first, second, listRead, jumpToList, listShown } =
      await openSecondSearch(t);
    const view = page.locator(settledView);
    const retry = view.getByRole("button", { name: "Retry", exact: true });
    await failVisitReads(page, listRead, failures);
    for (let attempt = 0; attempt < failures; attempt++) {
      // Each Retry replaces the previous error. Wait for the new read, not just the button.
      const [response] = await Promise.all([
        page.waitForResponse(listRead),
        attempt === 0 ? start(page) : retry.click(),
      ]);
      assert.equal(response.status(), 503);
      await retry.waitFor();
      assert.equal(await page.locator(".agent-table").count(), 0);
    }

    // Leave the last error without discarding a Forward branch.
    await page.getByRole("link", { name: "Plugins", exact: true }).click();
    await view.getByRole("searchbox", { name: "Search plugins" }).waitFor();
    await goBackToList(page, "Agents navigation");
    await search.waitFor();
    assert.equal(await viewTag(page), null, "the failed view was not reused");
    assert.equal(await search.inputValue(), second.name);
    const names = view.locator(".agent-table tbody tr td:first-child a");
    assert.deepEqual(await names.allTextContents(), [second.name]);

    await jumpToList(-4);
    await listShown(first);
    await jumpToList(2);
    await search.waitFor();
    assert.equal(await search.inputValue(), second.name);
  });
}

void test("Enter after a Back menu jump opens the Agent from the earlier search", async (t) => {
  const { page, first, search, overview, detailShown } = await openFilteredVisits(t);
  await page.evaluate(() => globalThis.history.go(-2));
  await detailShown(first);
  await page.goBack();
  await search.waitFor();

  // Observe without focusing a locator: the regression actually opened the later Agent.
  const query = await search.inputValue();
  const focused = await page.locator(".agent-table a:focus").allTextContents();
  await page.keyboard.press("Enter");
  await overview.waitFor();
  assert.equal(new URL(page.url()).pathname, `/console/agents/${first.id}`);
  assert.equal(query, first.name);
  assert.deepEqual(focused, [first.name]);
});

// A failed Namespace check clears every preview. A list error keeps the toolbar
// available, so either control can recover the earlier or replacement visit.
for (const [read, destination, controls] of [
  ["Namespace access", -1, ["Retry"]],
  ["Namespace access", -3, ["Retry"]],
  ["the Agents list", -1, ["Retry"]],
  ["the Agents list", -3, ["Retry", "Refresh"]],
  ["the Agents list", "Agents navigation", ["Retry", "Refresh"]],
] as const) {
  const via = typeof destination === "number" ? `history.go(${destination})` : destination;
  for (const control of controls) {
    const title = `${control} restores the Agents visit after ${read} fails on ${via}`;
    void test(title, async (t) => {
      const { page, listRead, first, second, listShown, detailShown, rebuildList } =
        await openFilteredVisits(t);
      const agent = destination === -1 ? second : first;
      if (destination === "Agents navigation") {
        // Replace Forward from the first detail. Fail only the new list, not the jump.
        await page.evaluate(() => globalThis.history.go(-2));
        await detailShown(first);
      }
      const path = read === "Namespace access" ? "**/namespaces" : listRead;
      await failVisitReads(page, path);
      const [failure] = await Promise.all([
        page.waitForResponse(path),
        destination === "Agents navigation"
          ? goBackToList(page, destination)
          : page.evaluate((by) => globalThis.history.go(by), destination),
      ]);
      assert.equal(failure.status(), 503);
      await page.getByRole("button", { name: "Retry", exact: true }).waitFor();
      assert.equal(await page.locator(".agent-table").count(), 0);

      const recover = page.getByRole("button", { name: control, exact: true });
      await rebuildList(() => recover.click());
      await listShown(agent, control === "Refresh" ? recover : undefined);
      if (control === "Retry") {
        await page.keyboard.press("Enter");
        await detailShown(agent);
      }
    });
  }
}

for (const path of ["**/auth/session", "**/namespaces"]) {
  void test(`Retry after a failed ${path} keeps the earlier Agents visit too`, async (t) => {
    const { page, first, second, listRead, listShown, rebuildList } = await openFilteredVisits(t);
    await failVisitReads(page, path);
    const [failure] = await Promise.all([
      page.waitForResponse(path),
      page.evaluate(() => globalThis.history.go(-1)),
    ]);
    assert.equal(failure.status(), 503);
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    await retry.waitFor();
    assert.equal(await page.locator(".agent-table").count(), 0);
    await rebuildList(() => retry.click());
    await listShown(second);
    // The newly admitted second list can stay visible while the first one loads.
    const earlier = await holdRequests(t, page, listRead, {
      once: true,
      method: "GET",
      afterServer: true,
    });
    try {
      await page.evaluate(() => globalThis.history.go(-2));
      assert.equal((await earlier.requested)?.status(), 200);
      assert.equal(await page.getByRole("link", { name: first.name, exact: true }).count(), 0);
    } finally {
      earlier.release();
    }
    await listShown(first);
  });
}

for (const stepwise of [false, true]) {
  const path = stepwise ? "through both searches" : "directly";
  void test(`Forward ${path} restores the original offline Agents link`, async (t) => {
    const { page, first, second, listShown, detailShown } = await openFilteredVisits(t);
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    await page.context().setOffline(true);
    try {
      await page.getByRole("link", { name: "Plugins", exact: true }).click();
      await retry.waitFor();
      await Promise.all([
        page.waitForEvent("requestfailed", (request) => request.url().endsWith("/auth/session")),
        goBackToList(page, "Agents navigation"),
      ]);
      await retry.waitFor();
    } finally {
      await page.context().setOffline(false);
    }
    await page.evaluate(() => globalThis.history.go(-5));
    await listShown(first);
    if (stepwise) {
      await page.goForward();
      await detailShown(first);
      await page.goForward();
      await listShown(second);
      await page.goForward();
      await detailShown(second);
      await page.goForward();
      await page.getByRole("heading", { name: "Plugins", level: 1, exact: true }).waitFor();
      await page.goForward();
    } else {
      await page.evaluate(() => globalThis.history.go(5));
    }
    await listShown(second);
  });
}

void test("Forward restores an Agents link interrupted before its first read settles", async (t) => {
  const { page, second, listRead, listShown, detailShown, search } = await openFilteredVisits(t);
  const pending = await holdRequests(t, page, listRead, {
    once: true,
    method: "GET",
    afterServer: true,
  });
  try {
    await goBackToList(page, "Agents navigation");
    assert.equal((await pending.requested)?.status(), 200);
    await page.goBack();
    await detailShown(second);
  } finally {
    pending.release();
  }
  await page.goForward();
  await search.waitFor();
  await listShown(second);
  await page.keyboard.press("Enter");
  await detailShown(second);
});

for (const disconnected of [false, true]) {
  const source = disconnected ? "offline" : "unavailable";
  void test(`Forward restores an ${source} Agents link left before Retry`, async (t) => {
    const { page, first, listShown, detailShown, rebuildList } = await openFilteredVisits(t);
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    if (disconnected) {
      await page.context().setOffline(true);
    }
    try {
      await page.evaluate(() => globalThis.history.go(-2));
      if (disconnected) {
        await retry.waitFor();
        await Promise.all([
          page.waitForEvent("requestfailed", (request) => request.url().endsWith("/auth/session")),
          goBackToList(page, "Agents navigation"),
        ]);
      } else {
        await detailShown(first);
        await failVisitReads(page, "**/namespaces");
        await goBackToList(page, "Agents navigation");
      }
      await retry.waitFor();
      assert.equal(await page.locator(".agent-table").count(), 0);
    } finally {
      await page.context().setOffline(false);
    }
    await page.goBack();
    await detailShown(first);
    await rebuildList(() => page.goForward());
    await listShown(first);
  });
}

void test("Back from a failed admission restores scroll unless the reader moved", async (t) => {
  const { page, listRead } = await openTeamList(t, "Agents admission scroll");
  await page.setViewportSize({ width: 1280, height: 480 });
  const list = page.locator(settledView).getByRole("table", { name: "Agents" });
  const position = () => page.evaluate(() => globalThis.scrollY);
  for (const move of [false, true]) {
    await page.evaluate(() => globalThis.scrollTo(0, 385));
    const top = await position();
    assert.ok(top > 65);
    await failVisitReads(page, "**/namespaces");
    await page.getByRole("link", { name: "Plugins", exact: true }).click();
    await page.getByRole("button", { name: "Retry", exact: true }).waitFor();
    const read = await holdRequests(t, page, listRead, { once: true, method: "GET" });
    try {
      await page.goBack();
      await read.requested;
      assert.equal(await page.locator(".agent-table").count(), 0);
      if (move) {
        await page.keyboard.press("Home");
      }
    } finally {
      read.release();
    }
    await list.waitFor();
    assert.equal(await position(), move ? 0 : top);
  }
});

for (const removed of [true, false]) {
  const result = removed ? "without the row" : "with the row restored";
  void test(`Back after an Agent refusal keeps the list search ${result}`, async (t) => {
    const { page, namespace, first, second, listRead, listShown, search, rebuildList } =
      await openFilteredVisits(t);
    const detail = `**/namespaces/${namespace.id}/agents/${second.id}`;
    await page.route(
      detail,
      (route) => route.fulfill(apiErrorResponse(403, "FORBIDDEN", GENERIC_DENIAL)),
      { times: 1 },
    );
    const [refusal] = await Promise.all([
      page.waitForResponse(detail),
      page.getByRole("button", { name: "Refresh", exact: true }).click(),
    ]);
    assert.equal(refusal.status(), 403);
    await page.getByText("Access denied", { exact: true }).waitFor();
    if (removed) {
      await page.route(
        listRead,
        (route) =>
          fulfillPatchedJson(route, AgentListResponse, (body) => ({
            ...body,
            data: body.data.filter((agent) => agent.id !== second.id),
          })),
        { times: 1 },
      );
      await Promise.all([page.waitForResponse(listRead), page.goBack()]);
      await search.waitFor();
    } else {
      await rebuildList(() => page.goBack());
    }
    assert.equal(await search.inputValue(), second.name);
    if (removed) {
      assert.equal(await page.getByRole("link", { name: second.name, exact: true }).count(), 0);
      assert.ok(await hasFocus(page.locator(".content h1")));
    } else {
      await listShown(second);
    }
    await page.evaluate(() => globalThis.history.go(-2));
    await listShown(first);
  });
}

void test("Forward from a refused Backends page keeps both Agents searches", async (t) => {
  const { page, namespace, agents, fixture, listRead } = await openTeamList(t, "Backends return");
  const first = required(agents[2]);
  const second = required(agents[8]);
  const view = page.locator(settledView);
  const search = view.getByRole("searchbox", { name: "Search Agents" });
  await page.goto(`${fixture.origin}/console/backends?namespace=${namespace.id}`);
  await view.getByText("openai-primary", { exact: true }).waitFor();
  await goBackToList(page, "Agents navigation");
  await search.fill(first.name);
  await page.keyboard.press("Enter");
  await view.getByRole("region", { name: "Agent state at a glance" }).waitFor();
  await goBackToList(page, "Agents navigation");
  await search.fill(second.name);
  const path = "**/backends";
  await page.route(
    path,
    (route) => route.fulfill(apiErrorResponse(403, "FORBIDDEN", GENERIC_DENIAL)),
    { times: 1 },
  );
  const [response] = await Promise.all([
    page.waitForResponse(path),
    page.evaluate(() => globalThis.history.go(-3)),
  ]);
  assert.equal(response.status(), 403);
  await page.getByText("Access denied", { exact: true }).waitFor();
  const read = await holdRequests(t, page, listRead, { once: true, method: "GET" });
  try {
    await page.goForward();
    await read.requested;
    assert.equal(await page.locator(".agent-table").count(), 0);
  } finally {
    read.release();
  }
  await search.waitFor();
  assert.equal(await search.inputValue(), first.name);
  assert.ok(await hasFocus(view.getByRole("link", { name: first.name, exact: true })));
  await Promise.all([
    page.waitForResponse(listRead),
    page.evaluate(() => globalThis.history.go(2)),
  ]);
  await view.getByRole("link", { name: second.name, exact: true }).waitFor();
  assert.equal(await search.inputValue(), second.name);
});

void test("Back from a refused Credentials page keeps both Agents searches", async (t) => {
  const { page, first, second, search, listShown, rebuildList } = await openSecondSearch(t);
  const path = "**/credential-sources";
  await page.route(
    path,
    (route) => route.fulfill(apiErrorResponse(403, "FORBIDDEN", GENERIC_DENIAL)),
    { times: 1 },
  );
  const [response] = await Promise.all([
    page.waitForResponse(path),
    page.getByRole("link", { name: "Credentials", exact: true }).click(),
  ]);
  assert.equal(response.status(), 403);
  await page.getByText("Access denied", { exact: true }).waitFor();
  await rebuildList(() => page.goBack());
  assert.equal(await search.inputValue(), second.name);
  assert.deepEqual(await page.locator(".agent-table tbody tr td:first-child a").allTextContents(), [
    second.name,
  ]);
  await page.evaluate(() => globalThis.history.go(-2));
  await listShown(first);
});

void test("A fresh Agents link remembers a search cleared after Retry", async (t) => {
  const { page, first, second, search, listShown, detailShown, rebuildList, agents } =
    await openFilteredVisits(t);
  await failVisitReads(page, "**/namespaces");
  await page.evaluate(() => globalThis.history.go(-3));
  const retry = page.getByRole("button", { name: "Retry", exact: true });
  await retry.waitFor();
  await rebuildList(() => retry.click());
  await listShown(first);
  await search.fill("");
  await page.evaluate(() => globalThis.history.go(3));
  await detailShown(second);
  await goBackToList(page, "Agents navigation");
  await search.waitFor();
  assert.equal(await search.inputValue(), "");
  assert.equal(await page.locator(".agent-table tbody tr").count(), agents.length);
});

void test("A fresh Agents link after Stop respects Home during the list read", async (t) => {
  const { page, overview, second, listRead, search } = await openFilteredVisits(t);
  await page.getByRole("button", { name: "Stop Agent", exact: true }).first().click();
  await confirmAgentAction(page, "Stop this Agent?", "Stop");
  await overview.getByText("Stop requested", { exact: true }).waitFor();
  const pending = await holdRequests(t, page, listRead, { once: true, method: "GET" });
  try {
    await goBackToList(page, "Agents navigation");
    await pending.requested;
    await page.keyboard.press("Home");
  } finally {
    pending.release();
  }
  const row = page.locator(settledView).getByRole("link", { name: second.name, exact: true });
  await row.waitFor();
  assert.equal(await search.inputValue(), second.name);
  assert.equal(await hasFocus(row), false);
  assert.equal(await page.evaluate(() => globalThis.scrollY), 0);
});

void test("Back after Stop rebuilds the Agents list at the selected visit", async (t) => {
  const { page, overview, first, second, rebuildList, listShown, jumpToList } =
    await openFilteredVisits(t);
  await page.getByRole("button", { name: "Stop Agent", exact: true }).first().click();
  await confirmAgentAction(page, "Stop this Agent?", "Stop");
  await overview.getByText("Stop requested", { exact: true }).waitFor();

  // The search and focus return, but the previously enabled Stop control must not.
  await rebuildList(() => page.goBack());
  await listShown(second);
  const table = page.locator(settledView).getByRole("table", { name: "Agents" });
  await table.getByText("Stop requested", { exact: true }).waitFor();
  const stop = table.getByRole("button", { name: `Stop ${second.name}`, exact: true });
  assert.ok(await stop.isDisabled());
  await jumpToList(-2);
  await listShown(first);
});

void test("Back after changing Debug mode rebuilds the filtered Agents list", async (t) => {
  const { page, second, search, rebuildList } = await openSecondSearch(t);
  await page.locator(".account-toggle").click();
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  await page.getByRole("switch", { name: "Debug mode" }).check();
  // Settings reads the same list for diagnostics. Wait for that read before holding Back.
  const panel = page.getByRole("region", { name: "Build and runtime images" });
  await panel.getByText(second.name, { exact: true }).waitFor({ state: "attached" });
  await rebuildList(() => page.goBack());
  assert.equal(await search.inputValue(), second.name);
  const names = page.locator(settledView).locator(".agent-table tbody tr td:first-child a");
  assert.deepEqual(await names.allTextContents(), [second.name]);
  await panel.getByText(second.name, { exact: true }).waitFor({ state: "attached" });
});

void test("Back and Forward keep each Agents search and focused row through rechecks", async (t) => {
  const {
    fixture,
    namespace,
    agents,
    page,
    first,
    second,
    search,
    detailShown,
    listShown,
    jumpToList,
  } = await openFilteredVisits(t);
  await page.goBack();
  await listShown(second);
  await page.goBack();
  await detailShown(first);
  await page.goBack();
  await listShown(first);
  await page.goForward();
  await detailShown(first);

  // Another Agent forces a rebuild. The latest search saved by the list we left
  // is now the first query, not the one Forward should restore.
  await fixture.createAgent(namespace.id, "Another", nativeValues("Another"));
  await page.goForward();
  await listShown(second);
  assert.equal(await viewTag(page), null, "Forward rebuilt the changed list");
  await tagView(page);
  await refocusHeld(t, page);
  await listShown(second);
  assert.equal(await viewTag(page), "kept");

  // Jump directly between the identical list URLs, without visiting the detail in between.
  await page.evaluate(() => globalThis.history.go(-2));
  await listShown(first);
  // A second jump supersedes a pending foreground check. Its late result cannot take focus.
  await refocusHeld(t, page, async () => {
    await page.evaluate(() => globalThis.history.go(2));
    await listShown(second);
  });
  await page.keyboard.press("Enter");
  await detailShown(second);
  // The interrupted visit must still have its own return target.
  await page.evaluate(() => globalThis.history.go(-3));
  await listShown(first);

  // Exceed the 16-entry cache in this Namespace. An evicted visit must not
  // inherit the last query, while a recent visit and fresh navigation still do.
  for (let index = 0; index < 18; index += 1) {
    const agent = required(agents[index % agents.length]);
    await search.fill(agent.name);
    await page.keyboard.press("Enter");
    await detailShown(agent);
    if (index < 17) {
      await goBackToList(page, "Agents navigation");
      await search.waitFor();
      assert.equal(await search.inputValue(), agent.name);
    }
  }
  const unfiltered = async () => {
    await search.waitFor();
    assert.equal(await search.inputValue(), "");
    assert.equal(
      await page.locator(settledView).locator(".agent-table tbody tr").count(),
      AGENTS + 1,
    );
    assert.ok(await hasFocus(page.getByRole("heading", { name: "Agents", level: 1, exact: true })));
    const url = page.url();
    await page.keyboard.press("Enter");
    assert.equal(page.url(), url, "Enter must not open another visit's Agent");
  };
  await jumpToList(-35);
  await unfiltered();
  await jumpToList(2);
  await unfiltered();
  await jumpToList(32);
  const last = required(agents[5]);
  await listShown(last);
  await page.keyboard.press("Enter");
  await detailShown(last);
  await goBackToList(page, "Agents navigation");
  await listShown(last);
});

void test("A new Agents visit replaces the discarded Forward search", async (t) => {
  const { page, first, detailShown, listShown } = await openFilteredVisits(t);
  await page.evaluate(() => globalThis.history.go(-2));
  await detailShown(first);
  await goBackToList(page, "Agents navigation");
  await listShown(first);
  await page.keyboard.press("Enter");
  await detailShown(first);
});

for (const control of ["Retry", "Refresh"]) {
  void test(`${control} remembers an Agents link followed before reconnecting`, async (t) => {
    const { page, first, listShown, detailShown, rebuildList } = await openFilteredVisits(t);
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    await page.context().setOffline(true);
    try {
      await page.evaluate(() => globalThis.history.go(-2));
      await page.getByRole("heading", { name: "Could not reach OpenClaw Enterprise" }).waitFor();
      await Promise.all([
        page.waitForEvent("requestfailed", (request) => request.url().endsWith("/auth/session")),
        goBackToList(page, "Agents navigation"),
      ]);
      await retry.waitFor();
      assert.equal(await page.locator(".agent-table").count(), 0);
    } finally {
      await page.context().setOffline(false);
    }
    const recover = page.getByRole("button", { name: control, exact: true });
    await rebuildList(() => recover.click());
    await listShown(first, control === "Refresh" ? recover : undefined);
    if (control === "Retry") {
      await page.keyboard.press("Enter");
      await detailShown(first);
    }
  });
}

void test("A new Agents visit replaces the Forward search after an offline jump", async (t) => {
  const { page, first, listShown, detailShown, rebuildList } = await openFilteredVisits(t);
  await page.context().setOffline(true);
  try {
    await page.evaluate(() => globalThis.history.go(-2));
    await page.getByRole("heading", { name: "Could not reach OpenClaw Enterprise" }).waitFor();
    assert.doesNotMatch(await page.locator("body").innerText(), /Team Agent/);
  } finally {
    await page.context().setOffline(false);
  }
  // Replace Forward from the account-only shell, without retrying the detail first.
  await rebuildList(() => goBackToList(page, "Agents navigation"));
  await listShown(first);
  await page.keyboard.press("Enter");
  await detailShown(first);
});

// Eviction alone must not erase a Namespace's search. Replacing its Forward
// branch must erase it both before and after eviction.
for (const { cycles, fresh } of [
  { cycles: 1, fresh: false },
  { cycles: 18, fresh: false },
  { cycles: 18, fresh: true },
]) {
  const title = fresh
    ? "A fresh Namespace switch recalls the Agents search after the visit expires"
    : `Agents drops a discarded Namespace search (list returns: ${cycles})`;
  void test(title, async (t) => {
    const { fixture, namespace } = await createReadyConsoleNamespace(t, "First team");
    const other = await fixture.createNamespace("Other team", { ready: true });
    const first = await fixture.createAgent(namespace.id, "First Agent", nativeValues("first"));
    const discarded = await fixture.createAgent(namespace.id, "Discard me", nativeValues("later"));
    const agent = await fixture.createAgent(other.id, "Other Agent", nativeValues("other"));
    const { page } = await newPage(t, fixture, { browser });
    await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
    const view = page.locator(settledView);
    const search = view.getByRole("searchbox", { name: "Search Agents" });
    const names = view.locator(".agent-table tbody tr td:first-child a");
    await openAgent(page, first);
    await goBackToList(page, "Agents navigation");
    await search.fill(discarded.name);
    assert.deepEqual(await names.allTextContents(), [discarded.name]);
    const selector = page.getByRole("combobox", { name: "Namespace", exact: true });
    await selector.selectOption(other.id);
    const otherLink = view.getByRole("link", { name: agent.name, exact: true });
    await otherLink.waitFor();
    await search.fill("Other");
    for (let i = 0; i < cycles; i++) {
      await openAgent(page, agent);
      await goBackToList(page, "Agents navigation");
    }
    await otherLink.waitFor();
    assert.equal(await search.inputValue(), "Other", "the current search survives reuse");
    assert.equal(await asksBeforeUnload(page), false, "a search is not an unsaved edit");

    if (fresh) {
      await selector.selectOption(namespace.id);
      await view.getByRole("link", { name: discarded.name, exact: true }).waitFor();
      assert.equal(await search.inputValue(), discarded.name);
      assert.deepEqual(await names.allTextContents(), [discarded.name]);
      return;
    }

    // Skip both list visits and each detail/list pair. A new link now replaces
    // the Forward branch starting at the original search's position.
    await page.evaluate((delta) => globalThis.history.go(delta), -(2 + 2 * cycles));
    await page.getByRole("heading", { name: first.name, level: 1, exact: true }).waitFor();
    await view.getByRole("region", { name: "Agent state at a glance" }).waitFor();
    await goBackToList(page, "Agents navigation");
    await search.waitFor();
    assert.equal(await search.inputValue(), "");
    assert.deepEqual(await names.allTextContents(), [discarded.name, first.name]);
  });
}

void test("Enter cannot open a different match when the earlier Agent is gone", async (t) => {
  const { fixture, namespace, page, first, listUrl, search, detailShown } =
    await openFilteredVisits(t);
  await page.evaluate(() => globalThis.history.go(-2));
  await detailShown(first);

  // The rechecked list now has a different sole match for the original query.
  const replacement = `${first.name} replacement`;
  await fixture.createAgent(namespace.id, replacement, nativeValues(replacement));
  await page.route(`**/namespaces/${namespace.id}/agents`, async (route) => {
    if (route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    await fulfillPatchedJson(route, AgentListResponse, (body) => ({
      ...body,
      data: body.data.filter((item) => item.id !== first.id),
    }));
  });
  await page.goBack();
  await page.locator(settledView).getByRole("link", { name: replacement, exact: true }).waitFor();
  assert.equal(await page.locator(settledView).locator(".agent-table tbody tr").count(), 1);
  assert.equal(await search.inputValue(), first.name);
  assert.ok(await hasFocus(page.getByRole("heading", { name: "Agents", level: 1, exact: true })));
  await page.keyboard.press("Enter");
  assert.equal(page.url(), listUrl);
});

// A row read in the page, by kind and Agent; null for any other request.
function rowReadOf(request: Request) {
  const match = new URL(request.url()).pathname.match(
    /\/agents\/([^/]+)\/(permissions|revisions|deployments)(?:\/|$)/,
  );
  return match ? { agent: match[1], kind: match[2] } : null;
}

// A long list queues most of its row reads in the browser. A search that hides a row must retire
// its unfinished reads, not send them after the matching row's, and a row shown again reads once.
void test("A search retires the unfinished reads of the rows it hides, and clearing it reads each once", async (t) => {
  const { namespace, agents, page } = await openTeamList(t, "Team search retire");
  const [, , target] = agents;
  assert.ok(target);
  const rows = await holdRowReads(t, page, namespace);
  const permissions = await holdRequests(
    t,
    page,
    `**/namespaces/${namespace.id}/agents/*/permissions`,
  );
  const issued = new Set<string>();
  const cancelled = new Set<string>();
  const finished: string[] = [];
  page.on("request", (request) => {
    if (rowReadOf(request)) {
      issued.add(request.url());
    }
  });
  page.on("requestfailed", (request) => {
    if (rowReadOf(request)) {
      cancelled.add(request.url());
    }
  });
  page.on("requestfinished", (request) => {
    const read = rowReadOf(request);
    if (read) {
      finished.push(`${read.kind} ${read.agent}`);
    }
  });
  const reads = (selected: Agent[]) =>
    selected
      .flatMap((agent) =>
        ["deployments", "permissions", "revisions"].map((k) => `${k} ${agent.id}`),
      )
      .sort();
  const search = page.getByRole("searchbox", { name: "Search Agents" });

  // A reload reads every row again, and the holds keep those reads unfinished.
  await page.reload();
  await page
    .locator(settledView)
    .getByRole("link", { name: required(agents[0]).name })
    .waitFor();
  await waitForCondition(
    () => issued.size === AGENTS * 2,
    "every row's permissions and revisions reads were issued",
  );

  // The page cancels the held reads of the 11 rows the search hides before any is answered.
  await search.fill(target.name);
  assert.equal(await page.locator(activeView).locator(".agent-table tbody tr").count(), 1);
  await waitForCondition(
    () => cancelled.size === (AGENTS - 1) * 2,
    "the page cancelled the hidden rows' unfinished reads",
  );
  rows.release();
  permissions.release();
  const row = page.locator(activeView).getByRole("row").filter({ hasText: target.name });
  await row.locator(".agent-deployment a").waitFor();
  await waitForCondition(() => finished.length >= 3, "the shown row's reads finished");
  assert.deepEqual(
    [...finished].sort(),
    reads([target]),
    "only the row the search shows finished its reads",
  );

  // Showing the other rows again reads each once; the row that finished does not read again.
  finished.length = 0;
  await search.fill("");
  await page.getByText(READING).first().waitFor({ state: "detached" });
  const others = agents.filter((agent) => agent.id !== target.id);
  await waitForCondition(() => finished.length >= others.length * 3, "the other rows' reads");
  assert.deepEqual([...finished].sort(), reads(others), "each retired row read once");
});

// Back from a deployment link restores focus in that cell, not a link to the old revision.
// Enter does nothing while the reread is pending. A changed version or refusal focuses the Agent.
for (const outcome of ["fills", "is refused", "finds a newer version"]) {
  void test(`Back from a row's deployment link keeps focus on that row while its reread ${outcome}`, async (t) => {
    const { fixture, namespace, agents, page } = await openTeamList(
      t,
      `Team return focus ${outcome}`,
      { newer: outcome === "fills" ? [] : [1] },
    );
    const [, target] = agents;
    assert.ok(target);
    const newerDeployment = outcome === "finds a newer version";
    if (newerDeployment) {
      await page.setViewportSize({ width: 390, height: 844 });
    }
    await tagView(page);
    const row = page.locator(activeView).getByRole("row").filter({ hasText: target.name });
    const agentLink = row.getByRole("link", { name: target.name, exact: true });
    const deploymentCell = row.locator(".agent-deployment");
    const deploymentLink = deploymentCell.locator("a");
    const detail = page
      .locator(settledView)
      .getByRole("region", { name: "Agent state at a glance" });
    const agentAboveViewport = () =>
      agentLink.evaluate((node) => node.getBoundingClientRect().bottom <= 0);
    const inViewport = (control: Locator) =>
      control.evaluate((node) => {
        const { left, top, width, height } = node.getBoundingClientRect();
        const x = left + width / 2;
        const y = top + height / 2;
        return width > 0 && height > 0 && node.contains(node.ownerDocument.elementFromPoint(x, y));
      });
    const currentLink = row.locator('[data-label="Current version"] a');
    if (outcome === "fills") {
      // Both columns open v1. The URL alone cannot identify which one should regain focus.
      assert.equal(await currentLink.textContent(), "v1");
      assert.equal(
        await currentLink.getAttribute("href"),
        await deploymentLink.getAttribute("href"),
      );
    }
    await page.getByRole("searchbox", { name: "Search Agents" }).press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    assert.ok(await hasFocus(agentLink));
    await page.keyboard.press("Tab");
    assert.ok(await hasFocus(currentLink));
    await page.keyboard.press("Tab");
    assert.ok(await hasFocus(deploymentLink));
    if (newerDeployment) {
      assert.match((await deploymentLink.textContent()) ?? "", /^v2 · Completed/);
      // Wheel the card up until the deployment is visible and its Agent name is above the viewport.
      const initialTop = await deploymentLink.evaluate((node) => node.getBoundingClientRect().top);
      await page.mouse.move(350, 700);
      await page.mouse.wheel(0, Math.round(initialTop - 45));
      await page.waitForFunction(
        () => {
          const link = globalThis.document.activeElement;
          const name = link?.closest("tr")?.querySelector("td:first-child a");
          return name !== null && name !== undefined && name.getBoundingClientRect().bottom <= 0;
        },
        undefined,
        { timeout: 5_000 },
      );
      assert.ok(
        await hasFocus(deploymentLink),
        "the v2 deployment link kept focus while scrolling",
      );
      assert.ok(await inViewport(deploymentLink), "the v2 deployment link is on screen");
      assert.ok(await agentAboveViewport(), "the Agent name is above the viewport before leaving");
    }
    await page.keyboard.press("Enter");
    await page.waitForURL(`**/console/agents/${target.id}?**revision=${target.revisionId}**`);
    await detail.waitFor();
    const detailUrl = page.url();

    const newRevision = newerDeployment
      ? await fixture.deployAgent(namespace.id, target.id)
      : undefined;
    const latestId = newRevision?.id ?? target.revisionId;
    const rows = await holdRowReads(t, page, namespace);
    const refused = outcome === "is refused";
    const own = await holdRequests(
      t,
      page,
      `**/namespaces/${namespace.id}/agents/${target.id}/deployments/${latestId}`,
      {
        fulfill: refused
          ? apiErrorResponse(403, "FORBIDDEN", "Access denied.")
          : deploymentRecord(namespace, "succeeded", {
              agentId: target.id,
              deploymentId: latestId,
            }),
      },
    );
    await page.goBack();
    await page.locator(settledView).getByRole("table", { name: "Agents" }).waitFor();
    await rows.revisions.requested;
    assert.equal(await viewTag(page), "kept");
    // The pending cell's text is blank for its first 250 ms (finding 1656); its holder has focus.
    const loading = deploymentCell.locator("[data-return-focus-href]");
    assert.equal(await loading.textContent(), READING);
    assert.equal(await hasFocus(loading), true, "Back focused the pending deployment");
    // Blank on screen, the focused holder's text still reaches a screen reader.
    assert.match(await loading.ariaSnapshot(), /Reading deployment…/);
    const listUrl = page.url();
    await page.keyboard.press("Enter");
    assert.equal(page.url(), listUrl, "Enter must not open the previous deployment");
    assert.equal(await deploymentLink.count(), 0, "the old deployment is not a link");
    if (newerDeployment) {
      assert.ok(await inViewport(deploymentCell), "Back shows the pending deployment cell");
      assert.ok(await agentAboveViewport(), "the pending read keeps the Agent name off screen");
    }

    rows.release();
    await own.requested;
    if (outcome === "fills") {
      assert.equal(await currentLink.textContent(), "v1");
      assert.ok(
        await hasFocus(loading),
        "Current version cannot claim the pending deployment's focus",
      );
    }
    own.release();
    await page.getByText(READING).first().waitFor({ state: "detached" });
    if (refused) {
      assert.equal(await deploymentCell.textContent(), "Deployment access denied");
    } else {
      const text = await deploymentLink.textContent();
      assert.ok(text !== null);
      assert.match(text, newRevision ? /^v3 · Completed/ : /^v1 · Completed/);
      if (!newRevision) {
        assert.ok(await hasFocus(deploymentLink), "the fresh link kept focus");
      }
    }
    if (refused || newRevision) {
      assert.equal(await hasFocus(agentLink), true, "focus moved to the row's Agent link");
    }
    assert.equal(await viewTag(page), "kept");
    if (outcome === "fills") {
      await page.keyboard.press("Enter");
      await page.waitForURL(detailUrl);
      await detail.waitFor();
    } else if (newRevision) {
      assert.ok(await inViewport(agentLink), "the focused Agent name is back on screen");
      const completeOutline = await agentLink.evaluate((node) => {
        const { outlineStyle, outlineWidth, outlineOffset } = globalThis.getComputedStyle(node);
        const width = Number.parseFloat(outlineWidth);
        const outset = Math.max(0, width + Number.parseFloat(outlineOffset));
        const { top, right, bottom, left } = node.getBoundingClientRect();
        return (
          outlineStyle !== "none" &&
          width > 0 &&
          top - outset >= 0 &&
          right + outset <= globalThis.innerWidth &&
          bottom + outset <= globalThis.innerHeight &&
          left - outset >= 0
        );
      });
      assert.equal(completeOutline, true, "the Agent name's full focus outline is on screen");
      const agentUrl = new URL(`/console/agents/${encodeURIComponent(target.id)}`, listUrl);
      agentUrl.searchParams.set("namespace", namespace.id);
      const deploymentHref = await deploymentLink.getAttribute("href");
      assert.ok(deploymentHref);
      const deploymentUrl = new URL(deploymentHref, listUrl);
      assert.equal(deploymentUrl.searchParams.get("revision"), newRevision.id);
      deploymentUrl.searchParams.delete("revision");
      assert.equal(deploymentUrl.href, agentUrl.href, "v3 still links to this Agent");
      await page.keyboard.press("Enter");
      await page.waitForURL(agentUrl.href);
      await detail.waitFor();
    }
  });
}

for (const { list, column, readable } of [
  { list: "rebuilt", column: "Current version", readable: true },
  { list: "rebuilt", column: "Latest deployment", readable: true },
  { list: "rebuilt", column: "Current version", readable: false },
  { list: "retained", column: "Current version", readable: false },
] as const) {
  void test(`Back to a ${list} Agents list from ${column} when v1 ${readable ? "stays readable" : "is hidden"}`, async (t) => {
    const { fixture, namespace, agents, page } = await openTeamList(t, "Current version return");
    const target = required(agents[0]);
    const view = page.locator(settledView);
    const row = view.getByRole("row").filter({ hasText: target.name });
    const name = row.getByRole("link", { name: target.name, exact: true });
    const current = row.locator('[data-label="Current version"]');
    const link = current.getByRole("link", { name: "v1", exact: true });
    const latest = row.getByRole("link", { name: "v1 · Completed", exact: true });
    const selected = row.locator(`[data-label="${column}"]`);
    const selectedLink = column === "Current version" ? link : latest;
    const detail = view.getByRole("region", { name: "Agent state at a glance" });
    const listUrl = page.url();
    const agentUrl = await name.evaluate((node: HTMLAnchorElement) => node.href);
    assert.equal(await link.getAttribute("href"), await latest.getAttribute("href"));
    await tagView(page);
    await view.getByRole("searchbox", { name: "Search Agents" }).press("ArrowDown");
    assert.ok(await hasFocus(name));
    await page.keyboard.press("Tab");
    if (column === "Latest deployment") {
      await page.keyboard.press("Tab");
    }
    assert.ok(await hasFocus(selectedLink));
    await page.keyboard.press("Enter");
    await page.waitForURL(`**/console/agents/${target.id}?**revision=${target.revisionId}**`);
    await detail.waitFor();
    const versionUrl = page.url();

    if (list === "rebuilt") {
      await fixture.createAgent(namespace.id, "Another", nativeValues("Another"));
    } else {
      // Forward leaves the same list without activating the link a second time.
      await page.goBack();
      await link.waitFor();
      await latest.waitFor();
      assert.equal(await viewTag(page), "kept");
      assert.ok(await hasFocus(selectedLink), "the first Back restored Current version");
      await page.goForward();
      await page.waitForURL(versionUrl);
      await detail.waitFor();
    }
    // Hold the row's version read until the focused cell has ignored Enter.
    const gate = Promise.withResolvers<void>();
    const revisions = `**/namespaces/${namespace.id}/agents/${target.id}/revisions`;
    await page.route(revisions, async (route) => {
      await gate.promise;
      if (readable) {
        await route.continue();
      } else {
        await fulfillPatchedJson(route, AgentRevisionListResponse, (body) => ({
          ...body,
          data: body.data.filter((revision) => revision.id !== target.revisionId),
        }));
      }
    });
    try {
      await Promise.all([page.waitForRequest(revisions), page.goBack()]);
      await name.waitFor();
      if (list === "rebuilt") {
        await view.getByRole("link", { name: "Another", exact: true }).waitFor();
      }
      assert.equal(await viewTag(page), list === "rebuilt" ? null : "kept");
      assert.equal(await current.getByRole("link").count(), 0);
      assert.equal(await latest.count(), 0);
      assert.ok(
        await selected.evaluate((node) => node.contains(node.ownerDocument.activeElement)),
        `Back kept focus in ${column} while its read was pending`,
      );
      await page.keyboard.press("Enter");
      assert.equal(page.url(), listUrl, "Enter cannot open the pending version");
    } finally {
      gate.resolve();
    }
    if (readable) {
      await link.waitFor();
      await latest.waitFor();
      assert.ok(await hasFocus(selectedLink), `the fresh ${column} link regained focus`);
    } else {
      await current.getByText("A version you cannot read", { exact: true }).waitFor();
      assert.equal(await current.getByRole("link").count(), 0);
      assert.ok(await hasFocus(name), "the hidden version returns focus to the Agent name");
    }
    await page.keyboard.press("Enter");
    await page.waitForURL(readable ? versionUrl : agentUrl);
    await detail.waitFor();
  });
}

// Sample the first frame, then seek the actual CSS animations. A busy browser may deliver
// its first animation frame late; elapsed time between two callbacks is not the loading delay.
function measureReadingDelay(reading: string) {
  const sample = () => {
    const table = globalThis.document.querySelector(
      '.content [aria-live="polite"]:not([inert]) .agent-table',
    );
    const labels = [...(table?.querySelectorAll(".agent-deployment span") ?? [])].filter(
      (node) => node.textContent === reading && node.childElementCount === 0,
    );
    if (!labels.length) {
      globalThis.requestAnimationFrame(sample);
      return;
    }
    const visible = () =>
      labels.filter((node) => {
        const { visibility, opacity } = globalThis.getComputedStyle(node);
        return visibility === "visible" && opacity !== "0";
      }).length;
    const firstFrame = visible();
    const animations = labels.flatMap((label) => label.getAnimations());
    const visibleAt = (ms: number) => {
      for (const animation of animations) {
        animation.pause();
        animation.currentTime = ms;
      }
      return visible();
    };
    globalThis.__readingVisibility = {
      labels: labels.length,
      firstFrame,
      at249: visibleAt(249),
      at250: visibleAt(250),
    };
  };
  globalThis.requestAnimationFrame(sample);
}

// After #2717 a return to a retained list painted "Reading deployment…" in every row for a frame
// or more (60-142 ms) before the rereads filled them (finding 1656). The text now follows the
// 250 ms rule: blank at first, shown only if the read is still pending, and the old value is
// never shown either way. A first visit's rows follow the same rule.
for (const visit of ["a first visit", "a return"]) {
  void test(`Rows read on ${visit} paint no "Reading deployment…" until the read is slow`, async (t) => {
    const { fixture, namespace } = await createReadyConsoleNamespace(t, `Quiet rows ${visit}`);
    const agents = [];
    for (const label of ["Quiet Agent 1", "Quiet Agent 2", "Quiet Agent 3"]) {
      const agent = await fixture.createAgent(namespace.id, label, nativeValues(label));
      await fixture.seedActiveAgentRevision(namespace.id, agent.id);
      agents.push({ ...agent, name: label });
    }
    const { page } = await newPage(t, fixture, { browser });
    await page.route(deploymentsRead(namespace), answerDeployments(namespace, "succeeded"));
    const first = visit === "a first visit";
    if (!first) {
      // A row whose read failed has no link to keep: its reread on return is delayed too.
      await page.route(
        `**/namespaces/${namespace.id}/agents/${required(agents[2]).id}/deployments/*`,
        (route) => route.fulfill(apiErrorResponse(500, "INTERNAL_ERROR", "Unavailable.")),
        { times: 1 },
      );
    }
    let rows = first ? await holdRowReads(t, page, namespace) : null;
    if (first) {
      await page.addInitScript(measureReadingDelay, READING);
    }
    await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
    await page.locator(settledView).getByRole("table", { name: "Agents" }).waitFor();
    if (!first) {
      await page.getByText(READING).first().waitFor({ state: "detached" });
      await page.getByText("Deployment unavailable").waitFor();
      await tagView(page);
      await openAgent(page, required(agents[0]));
      rows = await holdRowReads(t, page, namespace);
      await page.evaluate(measureReadingDelay, READING);
      await page.goBack();
      await page.locator(settledView).getByRole("table", { name: "Agents" }).waitFor();
      assert.equal(await viewTag(page), "kept", "the retained list was reused");
    }
    assert.ok(rows);
    await rows.revisions.requested;
    const observation = await page.waitForFunction(() => globalThis.__readingVisibility);
    assert.deepEqual(await observation.jsonValue(), {
      labels: 3,
      firstFrame: 0,
      at249: 0,
      at250: 3,
    });
    rows.release();
    await page.getByText(READING).first().waitFor({ state: "detached" });
    await assertCompletedDeployments(page, agents);
  });
}

// Opens a list of three Agents, leaves it for an Agent, and goes Back with every row's reread
// held, the page clock paused and the rows' 250 ms delay animations paused, so the test decides
// when the rereads land and when the reading label shows.
async function returnWithHeldRows(t: TestContext, name: string, from: "name" | "current" = "name") {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, name);
  const agents = [];
  for (const label of ["Steady Agent 1", "Steady Agent 2", "Steady Agent 3"]) {
    const agent = await fixture.createAgent(namespace.id, label, nativeValues(label));
    await fixture.seedActiveAgentRevision(namespace.id, agent.id);
    agents.push({ ...agent, name: label });
  }
  const { page } = await newPage(t, fixture, { browser });
  await page.route(deploymentsRead(namespace), answerDeployments(namespace, "succeeded"));
  await trackSettledFetches(page);
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  await page.locator(settledView).getByRole("table", { name: "Agents" }).waitFor();
  await page.getByText(READING).first().waitFor({ state: "detached" });
  await tagView(page);
  const target = required(agents[0]);
  if (from === "current") {
    const view = page.locator(settledView);
    const row = view.getByRole("row").filter({ hasText: target.name });
    await row.getByRole("link", { name: "v1", exact: true }).press("Enter");
    await view.getByRole("region", { name: "Agent state at a glance" }).waitFor();
  } else {
    await openAgent(page, target);
  }
  const rows = await holdRowReads(t, page, namespace);
  let landed = 0;
  page.on("response", (response) => {
    if (/\/agents\/[^/]+\/deployments\/[^/]+$/u.test(new URL(response.url()).pathname)) {
      landed += 1;
    }
  });
  // The page clock does not drive CSS animations: hold the delay until the test ends it. The
  // console's CSP refuses an inline style, not a constructed sheet.
  const cell = from === "current" ? ".agent-current-version" : ".agent-deployment";
  await page.evaluate((cell) => {
    const sheet = new globalThis.CSSStyleSheet();
    sheet.replaceSync(
      `${cell} :is(.delayed-status, .delayed-text) { animation-play-state: paused; }`,
    );
    globalThis.document.adoptedStyleSheets = [...globalThis.document.adoptedStyleSheets, sheet];
  }, cell);
  const start = Date.now();
  await page.clock.install({ time: start });
  await page.clock.pauseAt(start + 1_000);
  await page.goBack();
  await page.locator(settledView).getByRole("table", { name: "Agents" }).waitFor();
  assert.equal(await viewTag(page), "kept", "the retained list was reused");
  await rows.revisions.requested;
  const readingCells = async () =>
    Object.values(await deploymentCells(page)).filter((text) => text === READING).length;
  assert.equal(await readingCells(), agents.length);
  return {
    namespace,
    page,
    agents,
    readingCells,
    // Ends every row's delay animation `ms` after the last step, so its label shows,
    // and waits until the page has handled the animations' end.
    async reveal(this: void, ms: number) {
      await page.clock.runFor(ms);
      const ended = await page.evaluate((cell) => {
        const document = globalThis.document;
        globalThis.__readingShown = 0;
        document.addEventListener("animationend", (event) => {
          if (!(event.target instanceof Element)) {
            throw new Error("Animation target is not an element");
          }
          if (event.target.closest(cell)) {
            if (globalThis.__readingShown === undefined) {
              throw new Error("Reading-animation recording has not started");
            }
            globalThis.__readingShown += 1;
          }
        });
        const animations = [
          ...document.querySelectorAll(
            `.content [aria-live="polite"]:not([inert]) ${cell} :is(.delayed-status, .delayed-text)`,
          ),
        ].flatMap((label) => label.getAnimations());
        for (const animation of animations) {
          animation.finish();
        }
        return animations.length;
      }, cell);
      assert.equal(ended, from === "current" ? 1 : agents.length);
      await page.waitForFunction(
        (count) => {
          const shown = globalThis.__readingShown;
          return shown !== undefined && shown >= count;
        },
        ended,
        {
          timeout: 5_000,
        },
      );
    },
    // Lets the held rereads land `ms` after the last step and waits until the page has handled
    // them.
    async land(this: void, ms: number) {
      await page.clock.runFor(ms);
      const before = landed;
      rows.release();
      await waitForCondition(
        () => landed === before + agents.length,
        "every row's deployment read lands",
      );
      await waitForIdleFetches(page);
    },
  };
}

// With a dozen rows, rereads that landed just past the 250 ms delay replaced "Reading
// deployment…" a frame or a few after it showed (16-133 ms on oce-dogfood-b, finding 1683). Once
// shown, it now stays 150 ms; reads that land before it shows, or after that, fill the rows at
// once. The 150 ms count from the frame the text shows in, which can be a frame or two either
// side of render time plus 250 ms: counted from that estimate, a reread landing between the two
// filled a row one frame after its text painted, or after 117-133 ms (finding 1716). The page
// clock decides when each read lands and when the rows fill; the test ends the delay animations.
for (const [shownAt, landsAt, fillsAt] of [
  [undefined, 100, 100],
  [250, 300, 400],
  [250, 450, 450],
  [230, 240, 380],
  [280, 300, 430],
] as const) {
  void test(`Rows shown at ${shownAt ?? "no"} ms whose reread lands at ${landsAt} ms fill at ${fillsAt} ms`, async (t) => {
    const { page, agents, readingCells, reveal, land } = await returnWithHeldRows(
      t,
      `Steady rows ${shownAt ?? "hidden"} ${landsAt}`,
    );
    if (shownAt === undefined) {
      await land(landsAt);
    } else {
      await reveal(shownAt);
      await land(landsAt - shownAt);
    }
    if (fillsAt > landsAt) {
      assert.equal(await readingCells(), 3, "the shown text stays");
      await page.clock.runFor(fillsAt - landsAt - 1);
      assert.equal(await readingCells(), 3, "the shown text stays 150 ms");
      await page.clock.runFor(1);
    }
    await assertCompletedDeployments(page, agents);
    assert.equal(await viewTag(page), "kept");
  });
}

// A refocus that resumes the list while a landed reread waits out those 150 ms starts the rows
// reading again; the earlier answer never fills a row that reads again.
void test("A list resumed while its rows wait to fill shows only the new rereads", async (t) => {
  const { namespace, page, readingCells, reveal, land } = await returnWithHeldRows(
    t,
    "Steady resume",
  );
  await reveal(250);
  await land(50);
  assert.equal(await readingCells(), 3);
  const rereads = await holdRowReads(t, page, namespace);
  await refocus(page);
  await rereads.revisions.requested;
  await page.locator(settledView).getByRole("table", { name: "Agents" }).waitFor();
  await page.clock.runFor(200);
  assert.equal(await readingCells(), 3, "the earlier answers stay unpainted");
  rereads.release();
  await page.getByText(READING).first().waitFor({ state: "detached" });
  assert.equal(await viewTag(page), "kept");
});

void test("Refocus keeps a delayed Current version answer from reclaiming focus after Back", async (t) => {
  const { namespace, page, agents, reveal, land } = await returnWithHeldRows(
    t,
    "Steady Current return",
    "current",
  );
  const target = required(agents[0]);
  const view = page.locator(settledView);
  const row = view.getByRole("row").filter({ hasText: target.name });
  const current = row.locator('[data-label="Current version"]');
  const name = row.getByRole("link", { name: target.name, exact: true });
  const agentUrl = await name.evaluate((node: HTMLAnchorElement) => node.href);
  const listUrl = page.url();
  const revisions = `**/namespaces/${namespace.id}/agents/${target.id}/revisions`;
  const focused = () => current.evaluate((node) => node.contains(node.ownerDocument.activeElement));
  await reveal(250);
  const [allowed] = await Promise.all([page.waitForResponse(revisions), land(50)]);
  assert.equal(allowed.status(), 200);
  const body: unknown = await allowed.json();
  assert.ok(Check(AgentRevisionListResponse, body));
  assert.equal(body.data[0]?.revision, 1);
  assert.equal(await current.getByRole("link").count(), 0, "v1 is waiting for its label to finish");
  assert.ok(await focused());

  const gate = Promise.withResolvers<void>();
  await page.route(revisions, async (route) => {
    await gate.promise;
    await fulfillPatchedJson(route, AgentRevisionListResponse, (body) => ({ ...body, data: [] }));
  });
  try {
    await Promise.all([page.waitForRequest(revisions), refocus(page)]);
    await name.waitFor();
    assert.equal(await viewTag(page), "kept");
    await page.clock.runFor(200);
    assert.equal(await current.getByRole("link").count(), 0, "the earlier v1 stays unpainted");
    assert.ok(await focused(), "Current version keeps focus while the newer read is pending");
    await page.keyboard.press("Enter");
    assert.equal(page.url(), listUrl, "Enter cannot open the pending version");
  } finally {
    gate.resolve();
  }
  await current.getByText("A version you cannot read", { exact: true }).waitFor();
  assert.ok(await hasFocus(name), "the newer answer moves focus to the Agent name");
  await page.clock.resume();
  await page.keyboard.press("Enter");
  await page.waitForURL(agentUrl);
  await view.getByRole("region", { name: "Agent state at a glance" }).waitFor();
});

// Until the resume's list read revalidates, the refocus holds the same list on screen, inert,
// with its rows' text still connected but the view no longer current: a landed reread waiting
// out those 150 ms must not fill a row of the held page either (finding 1877).
void test("A list held by a refocus while its rows wait to fill paints no earlier answer", async (t) => {
  const { namespace, page, reveal, land } = await returnWithHeldRows(t, "Steady held resume");
  await reveal(250);
  await land(50);
  const listRead = `/namespaces/${namespace.id}/agents`;
  const list = await holdRequests(t, page, (url) => url.pathname.endsWith(listRead), {
    once: true,
  });
  const rereads = await holdRowReads(t, page, namespace);
  await refocus(page);
  await list.requested;
  await page.clock.runFor(200);
  // The held view is inert, so read it directly: deploymentCells reads only the active view.
  const held = await page.evaluate((reading) => {
    const view = globalThis.document.querySelector('.content [aria-live="polite"]');
    if (!(view instanceof HTMLElement)) {
      throw new Error("Held view is missing");
    }
    const cells = [...view.querySelectorAll(".agent-deployment")];
    return {
      inert: view.inert,
      reading: cells.filter((cell) => cell.textContent === reading).length,
    };
  }, READING);
  assert.deepEqual(held, { inert: true, reading: 3 }, "the held rows stay unfilled");
  list.release();
  await rereads.revisions.requested;
  await page.locator(settledView).getByRole("table", { name: "Agents" }).waitFor();
  assert.equal(await viewTag(page), "kept");
  rereads.release();
  await page.getByText(READING).first().waitFor({ state: "detached" });
});

void test("Back restores each scrolled Agents visit without a focused row", async (t) => {
  const { page, namespace } = await openTeamList(t, "Team scroll without a row");
  await page.setViewportSize({ width: 1280, height: 480 });
  const view = page.locator(settledView);
  const list = view.getByRole("table", { name: "Agents" });
  const plugins = page.getByRole("link", { name: "Plugins", exact: true });
  const directory = view.getByRole("searchbox", { name: "Search plugins" });
  const position = () => page.evaluate(() => globalThis.scrollY);
  await page.evaluate(() => globalThis.scrollTo(0, 385));
  const first = await position();
  assert.ok(first > 65);
  await tagView(page);
  await plugins.click();
  await directory.waitFor();
  await page.goBack();
  await list.waitFor();
  assert.equal(await position(), first, "direct Back reuses the list");

  // The next visit takes the original list node, so the earlier visit must
  // rebuild. Focusing its heading must not scroll the reader to the top.
  await plugins.click();
  await directory.waitFor();
  await goBackToList(page, "Agents navigation");
  await list.waitFor();
  assert.equal(await viewTag(page), "kept");
  await page.evaluate(() => globalThis.scrollTo(0, 65));
  assert.equal(await position(), 65);
  await page.goBack();
  await directory.waitFor();
  await page.goBack();
  await list.waitFor();
  assert.equal(await viewTag(page), null);
  assert.ok(await hasFocus(page.getByRole("heading", { name: "Agents", level: 1, exact: true })));
  assert.equal(await position(), first);
  await page.goForward();
  await directory.waitFor();
  await page.goForward();
  await list.waitFor();
  assert.equal(await position(), 65);

  // A reader who scrolls to the top while Back checks the list has moved on.
  const read = await holdRequests(t, page, `**/namespaces/${namespace.id}/agents`, { once: true });
  await page.evaluate(() => globalThis.history.go(-2));
  await read.requested;
  await page.keyboard.press("Home");
  await page.waitForFunction(() => globalThis.scrollY === 0);
  read.release();
  await list.waitFor();
  assert.equal(await position(), 0);
});

// A retained view keeps the reader's place: from a list scrolled down, Back from the Agent it
// opened lands where it was, not at the top. The last Agent is in view at full scroll, so opening
// it scrolls nothing and the retained position is exactly the one measured.
async function openScrolledAgent(t: TestContext) {
  const team = await openTeamList(t, "Team scroll return");
  const { agents, page } = team;
  const list = page.locator(settledView).getByRole("table", { name: "Agents" });
  const target = list.getByRole("link", { name: required(agents.at(-1)).name, exact: true });
  const detail = page.locator(settledView).getByRole("region", { name: "Agent state at a glance" });
  await page.setViewportSize({ width: 1280, height: 480 });
  await tagView(page);
  await page.evaluate(() =>
    globalThis.scrollTo({ top: globalThis.document.body.scrollHeight, left: 0 }),
  );
  const scrolled = await page.evaluate(() => globalThis.scrollY);
  assert.ok(scrolled > 0, "the list scrolls at this height");
  await target.press("Enter");
  await detail.waitFor();
  return { ...team, list, target, detail, scrolled };
}

for (const cached of [true, false]) {
  const direction = cached ? "Back to a cached list" : "Forward to a fresh link";
  void test(`${direction} after interruption distinguishes native scroll from Home`, async (t) => {
    const { page, listRead, detail, list, target, scrolled } = await openScrolledAgent(t);
    const position = () => page.evaluate(() => globalThis.scrollY);
    const showList = () => (cached ? page.goBack() : page.goForward());
    const showDetail = async () => {
      await (cached ? page.goForward() : page.goBack());
      await detail.waitFor();
    };
    await page.evaluate(() => globalThis.scrollTo(0, 160));
    const pending = await holdRequests(t, page, listRead, {
      once: true,
      method: "GET",
      afterServer: true,
    });
    try {
      await (cached ? showList() : goBackToList(page, "Agents navigation"));
      assert.equal((await pending.requested)?.status(), 200);
      await page.waitForFunction(() => globalThis.scrollY === 160);
      await showDetail();
    } finally {
      pending.release();
    }
    for (const move of [false, true]) {
      await page.evaluate(() => globalThis.scrollTo(0, 200));
      assert.equal(await position(), 200);
      const read = await holdRequests(t, page, listRead, { once: true, method: "GET" });
      try {
        await showList();
        await read.requested;
        if (move) {
          await page.keyboard.press("Home");
          await page.waitForFunction(() => globalThis.scrollY === 0);
        }
      } finally {
        read.release();
      }
      await list.waitFor();
      assert.equal(await hasFocus(target), !move);
      assert.equal(await position(), move ? 0 : scrolled);
      if (!move) {
        await showDetail();
      }
    }
  });
}

void test("Slow Back restores the Agent row after the loading heading takes focus", async (t) => {
  const { page, listRead, list, target, detail, scrolled } = await openScrolledAgent(t);
  const heading = page.getByRole("heading", { name: "Agents", level: 1, exact: true });
  for (const move of [false, true]) {
    await page.locator(".content h1").focus();
    const read = await holdRequests(t, page, listRead, { once: true, method: "GET" });
    await refocusHeld(t, page, async () => {
      try {
        await page.goBack();
        await read.requested;
        await page.getByRole("heading", { name: "Loading…", exact: true }).waitFor();
        assert.ok(await hasFocus(heading));
        if (move) {
          // Going away and back is a reader choice, even with the same final heading.
          const account = page.locator(".account-toggle");
          await account.focus();
          assert.ok(await hasFocus(account));
          await heading.focus();
          assert.ok(await hasFocus(heading));
        }
      } finally {
        read.release();
      }
      await list.waitFor();
    });
    assert.equal(await page.evaluate(() => globalThis.scrollY), move ? 0 : scrolled);
    assert.equal(await hasFocus(target), !move);
    if (!move) {
      await page.keyboard.press("Enter");
      await detail.waitFor();
    }
  }
});

void test("Back to a scrolled Agents list restores its position and row focus after Forward", async (t) => {
  const { namespace, agents, page, list, target, detail, scrolled, listRead, jumpToList } =
    await openScrolledAgent(t);
  const detailUrl = page.url();
  await page.goBack();
  await list.waitFor();
  assert.equal(await viewTag(page), "kept", "the retained list was reused");
  assert.equal(await page.evaluate(() => globalThis.scrollY), scrolled);
  assert.ok(await hasFocus(target), "First Back restored the Agent name link");

  await page.goForward();
  await page.waitForURL(detailUrl);
  await detail.waitFor();
  await page.goBack();
  await list.waitFor();
  assert.equal(await page.evaluate(() => globalThis.scrollY), scrolled);
  assert.ok(await hasFocus(target), "Second Back restored the same Agent name link");

  await page.keyboard.press("Enter");
  await page.waitForURL(detailUrl);
  await detail.waitFor();

  // Two visits share the same list node until the earlier visit rebuilds.
  const second = list.getByRole("link", { name: required(agents.at(-2)).name, exact: true });
  await goBackToList(page, "Agents navigation");
  await list.waitFor();
  await second.press("Enter");
  await detail.waitFor();
  await page.goBack();
  await list.waitFor();
  assert.ok(await hasFocus(second));
  assert.equal(await page.evaluate(() => globalThis.scrollY), scrolled);
  const jumpBack = async () => {
    await jumpToList(-2);
    await list.waitFor();
    assert.ok(await hasFocus(target));
    assert.equal(await page.evaluate(() => globalThis.scrollY), scrolled);
    await list.getByText(READING).first().waitFor({ state: "detached" });
  };
  await jumpBack();

  // Hold and answer the same GET. A separate hold that continues the request
  // would bypass the changed response. Keep the name stable across rechecks.
  const first = required(agents[0]);
  let reply = { name: first.name, ready: Promise.resolve(), rows: Promise.resolve() };
  // A deployment follows its revision read. Hold that first step with a single
  // route across all returns, leaving the team's deployment handler in place.
  const revisions = revisionsRead(namespace);
  await page.route(revisions, async (route) => {
    await reply.rows;
    await route.fallback();
  });
  await page.route(listRead, async (route) => {
    if (route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    const { name, ready } = reply;
    await ready;
    if (name === first.name) {
      await route.fallback();
      return;
    }
    await fulfillPatchedJson(route, AgentListResponse, (body) => ({
      ...body,
      data: body.data.map((item) => (item.id === first.id ? { ...item, name } : item)),
    }));
  });
  const assertPlace = async (move: boolean) => {
    assert.equal(await page.evaluate(() => globalThis.scrollY), move ? 0 : scrolled);
    if (move) {
      assert.equal(await list.locator(":focus").count(), 0, "no off-screen row takes focus");
    } else {
      assert.ok(await hasFocus(second), "an undisturbed return restores its link");
    }
  };

  // A jump during a foreground check already rebuilds an unchanged list.
  // Separately, change a non-target row on each ordinary return to force a rebuild.
  for (const path of ["reuse", "refocus", "changed"] as const) {
    for (const move of [false, true]) {
      const suffix = move ? "B" : "A";
      const name = path === "changed" ? `${first.name} ${suffix}` : first.name;
      const expected = [{ name }, ...agents.slice(1)];
      const pending = Object.fromEntries(expected.map((agent) => [agent.name, READING]));
      const rows = Promise.withResolvers<void>();
      const forward = async () => {
        const gate = Promise.withResolvers<void>();
        reply = { name, ready: gate.promise, rows: rows.promise };
        try {
          await jumpToList(2);
          if (move) {
            await page.keyboard.press("Home");
            await page.waitForFunction(() => globalThis.scrollY === 0);
          }
        } finally {
          gate.resolve();
        }
        await list.waitFor();
      };
      try {
        await Promise.all([
          page.waitForRequest(revisions),
          path === "refocus" ? refocusHeld(t, page, forward) : forward(),
        ]);
        assert.equal(await viewTag(page), path === "reuse" ? "kept" : null);
        assert.deepEqual(await deploymentCells(page), pending);
        await assertPlace(move);

        // Refocus starts a new set of row reads before the first set settles.
        await Promise.all([page.waitForRequest(revisions), refocusHeld(t, page)]);
        assert.deepEqual(await deploymentCells(page), pending);
      } finally {
        rows.resolve();
      }
      await list.getByText(READING).first().waitFor({ state: "detached" });
      await assertCompletedDeployments(page, expected);
      await assertPlace(move);
      if (move) {
        const url = page.url();
        await page.keyboard.press("Enter");
        assert.equal(page.url(), url);
        // Set up the next independent return only after checking the untouched focus.
        await page.evaluate((y) => globalThis.scrollTo(0, y), scrolled);
        await second.focus();
      }
      await tagView(page);
      await jumpBack();
    }
  }
});

// A list left again before its rows' rereads land is reused on the next return too: rows read
// again whenever the list resumes, so unfinished ones don't count against it (finding 1663).
// No row shows the answer it had, or an aborted read's failure, as current.
void test("A list left again during its rows' rereads is reused on the next return and rereads them", async (t) => {
  const { namespace, agents, page } = await openTeamList(t, "Team return again");
  const [opened] = agents;
  assert.ok(opened);
  await tagView(page);
  await openAgent(page, opened);

  const rows = await holdRowReads(t, page, namespace);
  await page.goBack();
  await page.locator(settledView).getByRole("table", { name: "Agents" }).waitFor();
  await rows.revisions.requested;
  assert.equal(await viewTag(page), "kept");
  await page.locator(settledView).getByRole("link", { name: opened.name, exact: true }).click();
  await page.waitForURL(`**/console/agents/${opened.id}**`);
  rows.release();
  await page
    .locator(settledView)
    .getByRole("region", { name: "Agent state at a glance" })
    .waitFor();

  const rereads = await holdRowReads(t, page, namespace);
  await startRecording(page);
  await page.goBack();
  await page.locator(settledView).getByRole("table", { name: "Agents" }).waitFor();
  await rereads.revisions.requested;
  assert.equal(await viewTag(page), "kept", "the list was reused");
  const cells = await deploymentCells(page);
  assert.equal(Object.keys(cells).length, AGENTS);
  assert.deepEqual(new Set(Object.values(cells)), new Set([READING]));
  assert.equal((await revealed(page)).deployments, 0, "no stale deployment was revealed");
  rereads.release();
  await page.getByText(READING).first().waitFor({ state: "detached" });
  await assertCompletedDeployments(page, agents);
});

// On a phone the Agents table scrolled sideways: 5 columns, the deployment one a fixed 14 rem, so
// 2.5 columns showed and IDs broke after every character (UX plan C5). Under 760 px each Agent is
// a stacked row: name and ID, then each cell beside its column's name. A dozen Agents with
// 60-character names fit down to 320 px, every column name shows, IDs break only after a hyphen
// or underscore, and the row still opens its Agent. At 1440 the table is unchanged.
// Two names are the longest allowed with no break in them (200 characters, one joined by no-break
// spaces): each wraps inside its row at every width, and above 760 px within its ID's 310 px, so
// it does not widen the table. The other names wrap as before, only between words (findings 1955,
// 1956).
void test("On a phone the Agents list stacks each row, fits the screen and still opens the Agent", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Phone Agents list");
  const agents = [];
  for (let index = 1; index <= AGENTS; index += 1) {
    // Two names are the longest allowed with no break in them: one in a single run, one joined
    // by no-break spaces, which do not let a line wrap either.
    const unbroken = index >= AGENTS - 1;
    const name = unbroken
      ? index === AGENTS
        ? "W".repeat(200)
        : `W${"WWWW\u00a0".repeat(39)}WWWW`
      : `Phone Agent ${String(index).padStart(2, "0")} documentation for the quarterly release review and sign-off`.slice(
          0,
          60,
        );
    // The fixture truncates the default Source name independently from this full Agent name.
    const agent = await fixture.createAgent(namespace.id, name, nativeValues(name));
    // Half the Agents have a current version, so both forms of that cell are shown.
    if (index % 2 === 0) {
      await fixture.seedActiveAgentRevision(namespace.id, agent.id);
    }
    agents.push({ ...agent, name });
  }
  assert.equal(required(agents[0]).name.length, 60);
  const columns = [
    "Agent",
    "Execution mode",
    "Current version",
    "Latest deployment",
    "Created",
    "Actions",
  ];
  for (const width of [390, 360, 320, 600, 760, 761, 1024, 1440]) {
    const desktop = width > 760;
    const { page } = await newPage(t, fixture, {
      browser,
      context: { viewport: { width, height: desktop ? 900 : 844 } },
    });
    // Each row keeps its height when its deployment read lands (finding 1488).
    const rows = await holdRowReads(t, page, namespace);
    await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
    const table = page.locator(settledView).getByRole("table", { name: "Agents" });
    await table.getByRole("link", { name: required(agents[0]).name }).waitFor();
    await rows.revisions.requested;
    const heights = () =>
      table.evaluate((node) =>
        [...node.querySelectorAll("tbody tr")].map((row) => row.getBoundingClientRect().height),
      );
    const reading = await heights();
    assert.equal(await table.getByText(READING).count(), AGENTS);
    rows.release();
    await page.getByText(READING).first().waitFor({ state: "detached" });
    assert.deepEqual(await heights(), reading, `${width}: a row grew when its read landed`);
    // Every row is still a table row with its cells, for screen readers.
    assert.equal(await table.getByRole("row").count(), AGENTS + 1, `${width}: rows`);
    assert.equal(await table.getByRole("columnheader").count(), columns.length, `${width}`);
    const layout = await table.evaluate((node) => {
      if (!(node instanceof HTMLTableElement)) {
        throw new Error("Expected the Agents table");
      }
      const document = globalThis.document;
      const view = document.documentElement;
      const scroll = node.closest(".table-scroll");
      if (!scroll) {
        throw new Error("Table scroll container is missing");
      }
      const tableBox = node.getBoundingClientRect();
      // Where each line of a text starts: the character before it ends the previous line.
      const lineBreaks = (text: ChildNode | null) => {
        if (!(text instanceof Text)) {
          throw new Error("Expected a text node for line measurement");
        }
        const breaks: string[] = [];
        let top: number | null = null;
        for (let index = 0; index < text.length; index += 1) {
          const range = document.createRange();
          range.setStart(text, index);
          range.setEnd(text, index + 1);
          const rect = range.getBoundingClientRect();
          if (top !== null && rect.top > top + 1) {
            breaks.push(text.data.charAt(index - 1));
          }
          top = rect.top;
        }
        return breaks;
      };
      const rows = [...node.querySelectorAll("tbody tr")].map((row) => {
        if (!(row instanceof HTMLTableRowElement)) {
          throw new Error("Expected an Agent table row");
        }
        const cells = [...row.cells];
        const firstCell = cells[0];
        const revisionCell = cells[2];
        if (!firstCell || !revisionCell) {
          throw new Error("Agent row cells are missing");
        }
        const id = firstCell.querySelector(".resource-id");
        if (!id) {
          throw new Error("Agent ID is missing");
        }
        const breaks = lineBreaks(id.firstChild);
        const link = firstCell.querySelector("a");
        if (!link) {
          throw new Error("Agent link is missing");
        }
        const name = link.getBoundingClientRect();
        const first = firstCell.getBoundingClientRect();
        return {
          // A name with no line-breaking space (a no-break space does not count).
          unbroken: !/[ ]/.test(link.textContent),
          name: {
            width: name.width,
            inside: name.left >= first.left - 0.5 && name.right <= first.right + 0.5,
            breaks: lineBreaks(link.firstChild),
            wrap: (({ display, overflowWrap }) => `${display} ${overflowWrap}`)(
              globalThis.getComputedStyle(link),
            ),
          },
          overflows: cells.some((cell) => {
            const box = cell.getBoundingClientRect();
            return box.left < tableBox.left - 0.5 || box.right > tableBox.right + 0.5;
          }),
          labels: cells.slice(1).map((cell) => {
            const before = globalThis.getComputedStyle(cell, "::before");
            const range = document.createRange();
            range.selectNodeContents(cell);
            const content = range.getBoundingClientRect();
            const box = cell.getBoundingClientRect();
            return {
              label: cell.dataset.label,
              shown:
                before.display !== "none" &&
                before.visibility === "visible" &&
                before.content.startsWith(JSON.stringify(cell.dataset.label)),
              // The value starts beside its label (760 px and under) or below it (520 and under).
              beside: content.left - box.left > 40,
              below: content.top - box.top >= 12,
            };
          }),
          breaks,
          display: globalThis.getComputedStyle(row).display,
          revision: {
            text: revisionCell.querySelector("a")?.textContent,
            ...(({ fontFamily, color }) => ({ fontFamily, color }))(
              globalThis.getComputedStyle(revisionCell.querySelector("a") ?? revisionCell),
            ),
          },
        };
      });
      // The table's width without the unbroken names' rows, which must not widen it.
      const body = node.tBodies[0];
      if (!body) {
        throw new Error("Agents table body is missing");
      }
      const unbroken = [...body.rows].filter((_, index) => {
        const row = rows[index];
        if (!row) {
          throw new Error("Measured Agent row is missing");
        }
        return row.unbroken;
      });
      const width = scroll.scrollWidth;
      unbroken.forEach((row) => row.style.setProperty("display", "none"));
      const ordinaryWidth = scroll.scrollWidth;
      unbroken.forEach((row) => row.style.removeProperty("display"));
      // An ID drawn on one line in a row's ID style: "ff" must take two characters' width. A
      // monospace font with ligatures (Nimbus Mono PS) drew it as one glyph, so an ID with two
      // "ff" pairs was 14.4 px narrower and fit one line at 360 px (finding 2114).
      const idWidth = (text: string) => {
        const probe = document.createElement("span");
        probe.className = "resource-id";
        probe.style.setProperty("display", "inline");
        probe.style.setProperty("white-space", "nowrap");
        probe.textContent = text;
        const cell = body.rows[0]?.cells[0];
        if (!cell) {
          throw new Error("First Agent cell is missing");
        }
        cell.append(probe);
        const box = probe.getBoundingClientRect();
        probe.remove();
        return box.width;
      };
      const head = node.tHead;
      const firstLink = node.querySelector("tbody a");
      if (!head || !firstLink) {
        throw new Error("Agents table header or link is missing");
      }
      return {
        width,
        ordinaryWidth,
        idWidths: [
          idWidth("agt_ffffffff-ffff-4fff-bfff-ffffffffffff"),
          idWidth("agt_00000000-0000-4000-8000-000000000000"),
        ] as const,
        pageFits: view.scrollWidth <= view.clientWidth,
        tableFits: scroll.scrollWidth <= scroll.clientWidth,
        headerShown: head.getBoundingClientRect().height > 1,
        linkColor: globalThis.getComputedStyle(firstLink).color,
        rows,
      };
    });
    assert.equal(layout.pageFits, true, `${width}: the page scrolls sideways`);
    // At 761 and 1024 px these rows' six columns still scroll inside their card (finding 1907),
    // but the unbroken name makes the table no wider than its other rows do.
    if (width !== 761 && width !== 1024) {
      assert.equal(layout.tableFits, true, `${width}: the table scrolls sideways`);
    }
    assert.ok(
      layout.width <= layout.ordinaryWidth + 2,
      `${width}: the unbroken name widens the table from ${layout.ordinaryWidth} to ${layout.width} px`,
    );
    assert.ok(
      Math.abs(layout.idWidths[0] - layout.idWidths[1]) < 0.5,
      `${width}: an ID with "ff" is ${layout.idWidths[0]} px, one without ${layout.idWidths[1]} px`,
    );
    assert.equal(layout.rows.length, AGENTS);
    assert.equal(layout.rows.filter((row) => row.unbroken).length, 2, `${width}: unbroken rows`);
    for (const [index, row] of layout.rows.entries()) {
      assert.equal(row.overflows, false, `${width}: row ${index} overflows the table`);
      assert.equal(row.name.inside, true, `${width}: row ${index} name overflows its cell`);
      if (desktop && row.unbroken) {
        assert.ok(row.name.width <= 310.5, `${width}: the unbroken name is ${row.name.width} px`);
      }
      // A stacked row gives every name its full width.
      if (width >= 600 && !desktop && row.unbroken) {
        assert.ok(row.name.width > 400, `${width}: the unbroken name is ${row.name.width} px`);
      }
      // Ordinary names wrap as they did before, only between words.
      if (!row.unbroken) {
        assert.equal(
          row.name.wrap,
          desktop ? "inline normal" : "inline anywhere",
          `${width}: row ${index} name wrap`,
        );
        for (const character of row.name.breaks) {
          assert.equal(character, " ", `${width}: row ${index} name breaks inside a word`);
        }
      }
      assert.deepEqual(
        row.labels.map(({ label }) => label),
        columns.slice(1),
        `${width}: row ${index} labels`,
      );
      for (const { label, shown, beside, below } of row.labels) {
        if (desktop) {
          // The desktop table names its columns in the header row instead.
          assert.equal(shown, false, `${width}: ${label} labelled in the cell`);
        } else {
          assert.equal(shown, true, `${width}: row ${index} hides ${label}`);
          assert.deepEqual(
            { beside, below },
            width > 520 ? { beside: true, below: false } : { beside: false, below: true },
            `${width}: row ${index} ${label} value overlaps its label`,
          );
        }
      }
      for (const character of row.breaks) {
        assert.match(character, /[-_]/, `${width}: row ${index} ID breaks inside a segment`);
      }
      // A whole ID can fit at 360 px. At 320 px it must wrap, exercising the break check above.
      if (width === 320) {
        assert.ok(row.breaks.length > 0, `${width}: row ${index} ID fits one line`);
      }
      // The current version is a link like the Agent name, labelled by version rather than revision ID.
      if (index % 2 === 1) {
        assert.equal(row.revision.text, "v1", `${width}: row ${index} revision`);
        assert.doesNotMatch(row.revision.fontFamily, /monospace/, `${width}: row ${index} font`);
        assert.equal(
          row.revision.color,
          layout.linkColor,
          `${width}: row ${index} revision colour`,
        );
      }
      assert.equal(row.display, desktop ? "table-row" : "grid", `${width}: row display`);
    }
    assert.equal(layout.headerShown, desktop, `${width}: header row`);
    // The row's name still opens its Agent.
    const target = required(agents[1]);
    await table.getByRole("link", { name: target.name, exact: true }).click();
    await page.waitForURL(`**/console/agents/${target.id}**`);
    await page
      .locator(settledView)
      .getByRole("region", { name: "Agent state at a glance" })
      .waitFor();
  }
});

// A name the browser cannot wrap sets the desktop table's width unless it is marked to break
// anywhere (finding 1955). Each row is a break point Chromium was measured to use (finding 1982),
// and the test measures it again: each name is marked exactly when the longest run the browser
// keeps on one line (spaces aside) has 21 or more characters. A hyphen-minus between ASCII digits is
// a break ("1000-1001"); a hyphen, dash, soft hyphen or wide space before closing punctuation is
// not, nor is a hyphen-minus before most other digits or a dash that starts a word. A run of em dashes breaks only at its
// ends (finding 1971).
const groups = (part: string, separator: string, count = 6) =>
  Array.from({ length: count }, () => part).join(separator);
const unbrokenNameCases = [
  {
    name: Array.from({ length: 40 }, (_, index) => String(1000 + index))
      .join("-")
      .slice(0, 200),
    unbroken: false,
  },
  { name: "\u2014".repeat(200), unbroken: true },
  { name: `Release ${"\u2013".repeat(40)}`, unbroken: true },
  // The threshold: 21 characters with no break are marked, 20 are not (finding 1974), and a
  // mid-length run (about 600 px unmarked) stays within the column too.
  { name: `Run ${"W".repeat(21)}`, unbroken: true },
  { name: `Run ${"W".repeat(20)}`, unbroken: false },
  { name: `Run ${"W".repeat(40)}`, unbroken: true },
  { name: "nightly-build-2026-10-19-release-candidate", unbroken: false },
  // Closing punctuation after a break character holds the run together.
  { name: groups("abc", "-.5", 30), unbroken: true },
  { name: groups("abcdefgh", "-)"), unbroken: true },
  { name: groups("abcdefgh", "\u2013,"), unbroken: true },
  { name: groups("abcdefgh", "\u2010\u2019"), unbroken: true },
  { name: groups("abcdefgh", "\u2009!"), unbroken: true },
  { name: groups("abcdefgh", "\u3000/"), unbroken: true },
  { name: groups("abcdefgh", "-("), unbroken: false },
  { name: groups("abcdefgh", "-\u201d"), unbroken: true },
  // A hyphen-minus that starts a word holds a digit, not a letter; a hyphen or dash holds a letter.
  { name: `x ${groups(`-${"1".repeat(20)}`, " ", 3)}`, unbroken: true },
  { name: `x ${groups(`-${"a".repeat(20)}`, " ", 3)}`, unbroken: false },
  { name: `x ${groups(`\u2010${"a".repeat(20)}`, " ", 3)}`, unbroken: true },
  { name: `x ${groups(`\u2010${"a".repeat(19)}`, " ", 3)}`, unbroken: false },
  // The hyphen a line breaks after stays on it; hyphen-minus pairs break between them.
  { name: `${"a".repeat(20)}-b`, unbroken: true },
  { name: `${"a".repeat(19)}-b`, unbroken: false },
  { name: `Run ${"-".repeat(40)}`, unbroken: false },
  { name: groups("ab", "-\u0661", 10), unbroken: true },
  { name: groups("ab", "-\uff11", 10), unbroken: false },
  // Combining marks share their letter's place; ideographs, kana, Hangul and emoji each break.
  { name: "e\u0301".repeat(15), unbroken: false },
  { name: "\u4e2d\u6587\u540d\u5b57".repeat(8), unbroken: false },
  { name: "\u30ab\u30bf\u30ab\u30ca".repeat(8), unbroken: false },
  { name: "\ud55c\uad6d\uc5b4".repeat(10), unbroken: false },
  { name: "\u{1F680}".repeat(25), unbroken: false },
  { name: `${"a".repeat(15)}\u4e2d${"b".repeat(15)}`, unbroken: false },
  // A word joiner or zero-width joiner holds the ideograph or emoji before it.
  { name: "\u4e2d\u2060".repeat(100), unbroken: true },
  { name: "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}".repeat(8), unbroken: false },
  // A combining mark before a joiner shares its letter's place too (finding 1999).
  { name: "e\u0301\u2060".repeat(10), unbroken: false },
  { name: `${"e\u0301\u2060".repeat(10)}a`, unbroken: true },
  // Emoji whose line-break class is AL hold like letters (finding 2001); others still break.
  {
    name: "\u23e9\u23ec\u25fd\u25fe\u2648\u2653\u2693\u26a1\u26aa\u26ab\u26ce\u2705\u2728\u274c\u274e\u2753\u2755\u2757\u2795\u2797\u27b0",
    unbroken: true,
  },
  {
    name: "\u27bf\u2b1b\u2b1c\u2b50\u2b55\u{1f18e}\u{1f191}\u{1f19a}\u{1f3b5}\u{1f3b6}\u{1f3bc}\u{1f4a0}\u{1f4a2}\u{1f4a4}\u{1f4af}\u{1f4b1}\u{1f4b2}\u{1f500}\u{1f506}\u{1f517}\u{1f524}",
    unbroken: true,
  },
  { name: `${"a".repeat(18)}\u{1f532}\u{1f53d}b`, unbroken: true },
  { name: "build\u26a1deploy\u26a1monitor\u26a1agent", unbroken: true },
  // Opening quotes, separators and closing punctuation stay after a hyphen, soft hyphen, dash or
  // wide space (finding 2001).
  { name: "a-\u00aba-\u037ea-\u0589a-\u060ca-\u2018a-\u201ca-\u2039", unbroken: true },
  { name: "a-\u203aa-\u2044a-\ufeffa-$aaaaaaaaa", unbroken: true },
  { name: `${"a".repeat(19)}-\u2012`, unbroken: true },
  { name: `${"a".repeat(19)}-\u2013`, unbroken: true },
  { name: `${"a".repeat(19)}-\u2010`, unbroken: true },
  {
    name: "a\u00ad\u00aba\u00ad\u037ea\u00ad\u0589a\u00ad\u060ca\u00ad\u2018a\u00ad\u201ca\u00ad\u2039",
    unbroken: true,
  },
  {
    name: "a\u2009\u203aa\u2009\u2044a\u2009\ufeffa\u2009\u00aba\u2009\u2018a\u2009\u201ca\u2009\u2039",
    unbroken: true,
  },
  {
    name: "a-\u0301\u00aba-\u0301\u037ea-\u0301\u0589a-\u0301\u060ca-\u0301\u2018a-\u0301\u201ca-\u0301\u2039",
    unbroken: true,
  },
  {
    name: "a\u00ad\u0301]a\u00ad\u0301}a\u00ad\u0301\u00bba\u00ad\u0301\u2019a\u00ad\u0301\u201da\u00ad\u0301\u2060a\u00ad\u0301\u200d",
    unbroken: true,
  },
  { name: "aaaaa\u00ad\"aaaaa\u00ad'aaaaa\u00ad|", unbroken: true },
  { name: "a-!a-)a-,a-.a-/a-:a-;", unbroken: true },
  { name: "a-]a-}a-\u00bba-\u2019a-\u201da-\u2060a-\u200d", unbroken: true },
  // A hyphen-minus before a digit breaks only between an ASCII letter or digit and an ASCII digit,
  // or before a fullwidth digit. After Cyrillic letters, and before Devanagari or Arabic-Indic
  // digits, it holds, and so does one with a mark on it (finding 2000).
  {
    name: "\u0435\u0436\u0435\u043a\u0432\u0430\u0440\u0442\u0430\u043b\u044c\u043d\u044b\u0439\u043e\u0442\u0447\u0451\u0442-2026",
    unbroken: true,
  },
  {
    name: "\u0930\u093f\u0932\u0940\u091c\u093c\u0915\u093e\u092e\u0938\u094c\u0926\u093e-\u0968\u0966\u0968\u096c-\u0967\u0966-\u0967\u096f-\u0966\u096f-\u0969\u0966",
    unbroken: true,
  },
  { name: `${"x".repeat(18)}A-1`, unbroken: false },
  { name: `${"x".repeat(18)}a-1`, unbroken: false },
  { name: `${"x".repeat(18)}A-\u0663`, unbroken: true },
  { name: `${"x".repeat(18)}a-\u0663`, unbroken: true },
  { name: `${"x".repeat(18)}0-\u0967`, unbroken: true },
  { name: `${"x".repeat(18)}\u00e9-\u0301\u0663`, unbroken: true },
  { name: `${"x".repeat(18)}a-\u03011`, unbroken: true },
  { name: `${"x".repeat(18)}\u00e9-\u0301\uff11`, unbroken: false },
  { name: `${"x".repeat(18)}a-\u0301\uff11`, unbroken: false },
  { name: `x -\uff11y${"a".repeat(18)}`, unbroken: false },
  // Dashes held before other dashes, and a dash that starts a word after a no-break space.
  { name: `${"a".repeat(19)}\u2010-`, unbroken: true },
  { name: `${"a".repeat(19)}\u2010\u2010`, unbroken: true },
  { name: `${"a".repeat(19)}\u2010\u2012`, unbroken: true },
  { name: `x\u00a0\u2012${"a".repeat(20)}`, unbroken: true },
  { name: `x\u2007\u2010${"b".repeat(20)}`, unbroken: true },
  { name: `x\u2011\u2010${"a".repeat(20)}`, unbroken: true },
  { name: `x\u202f\u2010${"c".repeat(20)}`, unbroken: true },
  { name: `x\u200b\u2013${"a".repeat(20)}`, unbroken: true },
  { name: `x \u2010(${"a".repeat(19)}`, unbroken: false },
  // Each of these ends a run: ten letters either side of it are not marked.
  {
    name: Array.from(
      "\u1680\u2000\u2008\u205f\u3000\u200b\u00ad\u2010\u2012\u2013\u2014\u3041\u30a1\uac00\u4e2d\u{1f680}",
      (separator) => `aaaaaaaaaa${separator}`,
    )
      .join("")
      .concat("aaaaaaaaaa"),
    unbroken: false,
  },
  // A wide space, dash or hyphen a line breaks after stays on it.
  { name: `${"a".repeat(20)}\u1680b`, unbroken: true },
  { name: `${"a".repeat(20)}\u00adb`, unbroken: true },
  // Thresholds: an em-dash run of 21 is marked, 20 is not; marks share their letter's place.
  { name: "\u2014".repeat(21), unbroken: true },
  { name: "\u2014".repeat(20), unbroken: false },
  { name: "e\u0301".repeat(21), unbroken: true },
  { name: `${"\u30a2\u0301\u200d".repeat(10)}a`, unbroken: true },
  // No-break characters and underscores keep a run (finding 2002).
  { name: groups("abcdefgh", "_"), unbroken: true },
  { name: groups("abcdefgh", "\u2011"), unbroken: true },
  { name: groups("abcdefgh", "\u202f"), unbroken: true },
  { name: groups("ijklmnop", "\u2007"), unbroken: true },
  { name: groups("qrstuvwx", "\ufeff"), unbroken: true },
];

void test("Agents list marks names with no break opportunity, hyphen and dash runs included", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Unbroken Agent names");
  const cases = unbrokenNameCases;
  for (const [index, entry] of cases.entries()) {
    await fixture.createAgent(namespace.id, entry.name, nativeValues(`unbroken-${index}`));
  }
  for (const width of [1024, 1440]) {
    const { page } = await newPage(t, fixture, {
      browser,
      context: { viewport: { width, height: 900 } },
    });
    await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
    const table = page.locator(settledView).getByRole("table", { name: "Agents" });
    const lastCase = cases.at(-1);
    assert.ok(lastCase);
    await table.getByRole("link", { name: lastCase.name, exact: true }).waitFor();
    // Every listed name, measured in one pass: whether it is marked, its width, and the longest
    // run the browser keeps on one line, set in the link's font in a box too narrow for any word.
    // Combining marks share their letter's place, and a space hangs at the end of its line, so
    // neither counts.
    const measured = await table.getByRole("link").evaluateAll((links) =>
      links.map((link) => {
        const box = globalThis.document.createElement("div");
        const style = globalThis.getComputedStyle(link);
        box.style.cssText = `position:absolute;width:1px;font:${style.font}`;
        box.textContent = link.textContent;
        const table = link.closest("table");
        if (!table) {
          throw new Error("Agent link has no table");
        }
        table.after(box);
        const range = globalThis.document.createRange();
        let longest = 0;
        let run = 0;
        let top: number | null = null;
        let offset = 0;
        for (const character of Array.from(link.textContent)) {
          const text = box.firstChild;
          if (!text) {
            throw new Error("Agent name text is missing");
          }
          range.setStart(text, offset);
          range.setEnd(text, offset + character.length);
          offset += character.length;
          const rect = range.getClientRects()[0];
          if (!rect || /[\p{M} ]/u.test(character)) {
            continue;
          }
          run = Math.round(rect.top) === top ? run + 1 : 1;
          top = Math.round(rect.top);
          longest = Math.max(longest, run);
        }
        box.remove();
        return {
          name: link.textContent,
          marked: link.classList.contains("agent-name-unbroken"),
          width: link.getBoundingClientRect().width,
          longest,
        };
      }),
    );
    for (const entry of cases) {
      const label = `${width}: ${JSON.stringify(entry.name.slice(0, 24))}…`;
      const matches = measured.filter((link) => link.name === entry.name);
      assert.equal(matches.length, 1, `${label} is listed once as a link`);
      const [shown] = matches;
      assert.ok(shown);
      assert.equal(shown.marked, entry.unbroken, `${label} marked`);
      assert.equal(shown.longest >= 21, entry.unbroken, `${label} longest run ${shown.longest}`);
      if (entry.unbroken) {
        assert.ok(shown.width <= 310.5, `${label} the unbroken name is ${shown.width} px`);
      }
    }
    if (width === 1440) {
      const fits = await table.evaluate((node) => {
        const scroll = node.closest(".table-scroll");
        if (!scroll) {
          throw new Error("Table scroll container is missing");
        }
        return scroll.scrollWidth <= scroll.clientWidth;
      });
      assert.equal(fits, true, `${width}: the table scrolls sideways`);
    }
  }
});

// A name of word-joiner or zero-width-joiner runs made the long-name check backtrack
// exponentially: seconds per name, so the list froze on load and on each search keystroke that
// kept such an Agent listed (finding 1999). Each name here is several runs of 20 that just fail
// to be marked, the worst case. A keystroke re-renders the rows it keeps synchronously, so the
// page times that work itself.
void test("Agents list search stays responsive with joiner-run names", async (t) => {
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Joiner Agent names");
  const names = [
    `Joiners ${`${"\u2060".repeat(20)} `.repeat(9)}`.trimEnd(),
    `Joiners ${`a${"\u200d".repeat(19)} `.repeat(9)}`.trimEnd(),
  ];
  for (const [index, name] of names.entries()) {
    await fixture.createAgent(namespace.id, name, nativeValues(`joiners-${index}`));
  }
  const { page } = await newPage(t, fixture, {
    browser,
    context: { viewport: { width: 1440, height: 900 } },
  });
  await login(page, fixture, `/console/agents?namespace=${namespace.id}`);
  const table = page.locator(settledView).getByRole("table", { name: "Agents" });
  const secondName = names[1];
  assert.ok(secondName !== undefined);
  await table.getByRole("link", { name: secondName, exact: true }).waitFor();
  const search = page.getByRole("searchbox", { name: "Search Agents" });
  for (const text of ["J", "Jo", "Joi", "Joiners"]) {
    const elapsed = await search.evaluate((node, value) => {
      if (!(node instanceof HTMLInputElement)) {
        throw new Error("Expected the Agent search input");
      }
      const started = globalThis.performance.now();
      node.value = value;
      node.dispatchEvent(new globalThis.Event("input", { bubbles: true }));
      return globalThis.performance.now() - started;
    }, text);
    assert.ok(elapsed < 250, `typing ${JSON.stringify(text)} blocked the page for ${elapsed} ms`);
  }
  for (const name of names) {
    const link = table.getByRole("link", { name, exact: true });
    await link.waitFor();
    assert.equal(
      await link.evaluate((node) => node.classList.contains("agent-name-unbroken")),
      false,
    );
  }
});

// The Agents list showed the current version as a raw revision ID beside "v122 · succeeded", and
// the Agent page called the same outcome "Completed" (finding 2093). The list now names the
// current version by number, read with the row's versions, and shares the page's outcome words.
// One the reader cannot read is named in words (finding D789).
void test("Agents list names the current version by number in the page's outcome words", async (t) => {
  const { fixture, namespace, agents, page } = await openTeamList(t, "Version numbers", {
    newer: [0],
  });
  const row = (agent: Agent) =>
    page.locator(activeView).getByRole("row").filter({ hasText: agent.name });
  const cells = (agent: Agent) =>
    row(agent).evaluate((node) => {
      const current = node.querySelector('[data-label="Current version"]');
      const link = node.querySelector('[data-label="Current version"] a');
      const deployment = node.querySelector(".agent-deployment a");
      if (!current || !(link instanceof HTMLAnchorElement) || !deployment) {
        throw new Error("Current version or deployment link is missing");
      }
      return {
        current: current.textContent,
        href: new URL(link.href).searchParams.get("revision"),
        deployment: deployment.textContent,
      };
    });
  const active = (agent: Agent) =>
    fixture.request("GET", `/namespaces/${namespace.id}/agents/${agent.id}`).then((result) => {
      assert.equal(result.status, 200, "Reading the Agent must succeed");
      const rawData: unknown = result.data;
      const data = record(rawData);
      assert.ok(
        typeof data.activeRevisionId === "string",
        "The Agent must have an active revision ID",
      );
      return data.activeRevisionId;
    });
  const [newer, plain] = [required(agents[0]), required(agents[1])];
  // A second version deployed after the current one: v1 is current, v2 is the latest.
  assert.deepEqual(await cells(newer), {
    current: "v1",
    href: await active(newer),
    deployment: "v2 · Completed",
  });
  assert.deepEqual(await cells(plain), {
    current: "v1",
    href: await active(plain),
    deployment: "v1 · Completed",
  });
  assert.equal(await page.locator(".agent-table").getByText(/rev_/).count(), 0);

  // The reader's first page of versions leaves out v1, the current version: one she cannot read,
  // or, when an older page follows, one that may be on it. `status` is v2's deployment outcome.
  const activeId = await active(newer);
  const openWithout = async ({
    olderPage,
    status,
    current,
  }: {
    olderPage: boolean;
    status: DeploymentStatus;
    current: boolean;
  }) => {
    const { page: opened } = await newPage(t, fixture, { browser });
    await opened.route(`**/namespaces/${namespace.id}/agents/${newer.id}/revisions`, (route) =>
      fulfillPatchedJson(route, AgentRevisionListResponse, (body) => {
        body.data = body.data.filter((revision) => revision.revision !== 1);
        body.meta.nextCursor = olderPage ? "older-page" : null;
        return body;
      }),
    );
    const reads = { count: 0 };
    await opened.route(`**/agents/${newer.id}/revisions/${activeId}`, (route) => {
      reads.count += 1;
      return current
        ? route.continue()
        : route.fulfill(apiErrorResponse(403, "FORBIDDEN", GENERIC_DENIAL));
    });
    await opened.route(deploymentsRead(namespace), answerDeployments(namespace, status));
    await login(opened, fixture, `/console/agents?namespace=${namespace.id}`);
    const row = () => opened.locator(settledView).getByRole("row").filter({ hasText: newer.name });
    const currentCell = () => row().locator('[data-label="Current version"]');
    return { page: opened, row, currentCell, reads };
  };

  // A current version older than the first page of versions is read on its own.
  const paged = await openWithout({ olderPage: true, status: "succeeded", current: true });
  await paged.row().getByRole("link", { name: "v2 · Completed", exact: true }).waitFor();
  await paged.row().getByRole("link", { name: "v1", exact: true }).waitFor();
  assert.equal(paged.reads.count, 1);

  // When the first page lists every version she can read, the current version is one she cannot,
  // and the list says so without reading it, as the Agent page does. Reading it was an audited
  // 403 on every list load, and the cell showed its raw ID (finding D789). Beside v2's succeeded
  // deployment it is newer than v2.
  const NEWER_UNREADABLE = "A newer version you cannot read";
  const complete = await openWithout({ olderPage: false, status: "succeeded", current: false });
  await complete.currentCell().getByText(NEWER_UNREADABLE, { exact: true }).waitFor();
  await complete.page.reload();
  await complete.row().getByRole("link", { name: "v2 · Completed", exact: true }).waitFor();
  await complete.currentCell().getByText(NEWER_UNREADABLE, { exact: true }).waitFor();
  assert.equal(await complete.currentCell().getByRole("link").count(), 0);
  assert.equal(await complete.page.locator(".agent-table").getByText(/rev_/).count(), 0);
  assert.equal(complete.reads.count, 0);

  // Beside a deployment still in progress, the current version may be older or newer.
  const running = await openWithout({ olderPage: false, status: "running", current: false });
  await running.row().getByRole("link", { name: "v2 · In progress", exact: true }).waitFor();
  await running.currentCell().getByText("A version you cannot read", { exact: true }).waitFor();
  assert.equal(running.reads.count, 0);

  // With an older page, the read's 403 says the same, and is asked once per tab, not on every
  // list view.
  const denied = await openWithout({ olderPage: true, status: "succeeded", current: false });
  await denied.currentCell().getByText(NEWER_UNREADABLE, { exact: true }).waitFor();
  await denied.page.reload();
  await denied.row().getByRole("link", { name: "v2 · Completed", exact: true }).waitFor();
  await denied.currentCell().getByText(NEWER_UNREADABLE, { exact: true }).waitFor();
  assert.equal(denied.reads.count, 1);
});
