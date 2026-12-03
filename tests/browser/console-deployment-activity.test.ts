import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { repositoryRetirementWorkKey } from "../../packages/occ/src/repository-withdrawal.ts";
import type { PlatformReadView } from "../../packages/occ/src/ports/platform-read-view.ts";
import type { PlatformStateStore } from "../../packages/occ/src/ports/platform-state-store.ts";
import { createReadyConsoleNamespace } from "../helpers/console-ready-namespace.ts";
import { callbackGate } from "../helpers/wait-for.ts";
import { callerDenied } from "../helpers/refusal-text.mjs";
import {
  AGENT_READ,
  detailUrl,
  denyRevisionRead,
  expireSessions,
  hasFocus,
  revokeMemberGrant,
  login,
  loginThroughForm,
  nativeValues,
  newPage,
  waitForCondition,
} from "./console-agents-browser-helpers.ts";
import { waitForIdleFetches, trackSettledFetches } from "./console-fetch-accounting.ts";
import { responseTo } from "./console-action-helpers.ts";
import { importConsoleModule } from "../helpers/console-browser-module.ts";

// The real controller admits and authorizes the deployment. The fixture has no
// worker: change only its exact work lookup/lease, then its revision lookup.
// No route interception supplies a status or conceals a missing controller route.
async function deploymentFixture(t: TestContext) {
  let workKey = "";
  let cleanupKey = "";
  let revisionId = "";
  const control = {
    // The work record stays unreadable to every read until cleared (see unavailableDuring).
    unavailable: false,
    claimed: false,
    succeeded: false,
    repositoryRedeployRequired: false,
    // A permanent failure whose failed preparation queued the version's retire cleanup.
    failed: false,
    cleanup: null as "queued" | "claimed" | "succeeded" | null,
    missingRevision: false,
    refusedLookups: 0,
  };
  const wrapState = (base: PlatformStateStore): PlatformStateStore => ({
    transact: base.transact.bind(base),
    read: <T>(work: (view: PlatformReadView) => Promise<T>) =>
      base.read((view) =>
        work({
          ...view,
          operations: {
            ...view.operations,
            async hasRepositoryExecutionRedeployRequired(owner) {
              return owner.revisionId === revisionId && control.repositoryRedeployRequired;
            },
            async findWorkByKeys(keys) {
              const works = await view.operations.findWorkByKeys(keys);
              const state = control.cleanup;
              if (state === null || !keys.includes(cleanupKey)) {
                return works;
              }
              // Use the admitted deployment's ownership for the worker's retirement row.
              const deployment = await view.operations.findWork(workKey);
              assert.ok(deployment);
              const retirement = {
                ...deployment,
                idempotencyKey: cleanupKey,
                state,
                ...(state === "claimed" ? { attemptCount: 1, leaseActive: true } : {}),
              };
              return {
                get(key) {
                  return key === retirement.idempotencyKey ? retirement : works.get(key);
                },
              };
            },
            async findWork(key: string) {
              const record = await view.operations.findWork(key);
              if (key !== workKey) {
                return record;
              }
              assert.equal(record?.state, "queued");
              if (control.unavailable) {
                return undefined;
              }
              if (control.failed) {
                return {
                  ...record!,
                  state: "failed_permanent" as const,
                  reasonCode: "CONVERGENCE_DEADLINE_EXCEEDED",
                };
              }
              if (control.succeeded) {
                return {
                  ...record!,
                  state: "succeeded" as const,
                  reasonCode: "REVISION_ALREADY_ACTIVE",
                };
              }
              return control.claimed
                ? { ...record!, state: "claimed" as const, attemptCount: 1, leaseActive: true }
                : record;
            },
          },
          revisions: {
            ...view.revisions,
            async findRevision(namespaceId: string, agentId: string, id: string) {
              const record = await view.revisions.findRevision(namespaceId, agentId, id);
              if (id === revisionId && control.missingRevision) {
                assert.equal(
                  record?.id,
                  revisionId,
                  "the admitted revision exists behind the controlled lookup",
                );
                control.refusedLookups++;
                return undefined;
              }
              return record;
            },
          },
        }),
      ),
  });
  const { fixture, namespace } = await createReadyConsoleNamespace(t, "Keyboard activity", {
    recordOperations: true,
    wrapState,
  });
  const agent = await fixture.createAgent(namespace.id, "Keyboard reader", nativeValues("reader"));
  const revision = await fixture.deployAgent(namespace.id, agent.id);
  revisionId = revision.id;
  workKey = `agent_revision:${revisionId}:reconcile`;
  cleanupKey = repositoryRetirementWorkKey(revisionId);
  const url = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/deployments/${revisionId}`;
  // An outage lasts for the whole read under test. A Refresh also lists the versions, and that
  // list reads the same work record concurrently, so a one-shot failure could reach the list
  // first and leave the deployment read a 200 (finding 2794).
  async function unavailableDuring(read: () => Promise<void>) {
    control.unavailable = true;
    try {
      await read();
    } finally {
      control.unavailable = false;
    }
  }
  return { fixture, namespace, agent, revisionId, url, control, unavailableDuring };
}

for (const source of ["selected", "automatic", "overlapping refresh", "regrant"] as const) {
  test(
    `terminal ${source} record refreshes current version once`,
    { timeout: 30_000 },
    async (t) => {
      const { fixture, namespace, agent, revisionId, url, control } = await deploymentFixture(t);
      const member = await fixture.createNamespaceMember(
        "terminal-reader",
        namespace.id,
        AGENT_READ,
      );
      const { page } = await newPage(t, fixture);
      await trackSettledFetches(page);
      const agentUrl = url.split("/deployments/")[0]!;
      const counts = { record: 0, agent: 0, revisions: 0 };
      page.on("request", (request) => {
        if (request.method() !== "GET") {
          return;
        }
        if (request.url() === url) {
          counts.record++;
        } else if (request.url() === agentUrl) {
          counts.agent++;
        } else if (request.url().split("?")[0] === `${agentUrl}/revisions`) {
          counts.revisions++;
        }
      });
      await login(
        page,
        fixture,
        detailUrl(fixture, namespace.id, agent.id, revisionId, "deployment"),
        member.credentials,
      );
      const card = page.locator(".version-deployment-record");
      const activity = page.getByRole("region", { name: "Deployment activity" });
      await card.getByText("Recorded outcome: Queued", { exact: true }).waitFor();
      await waitForIdleFetches(page);
      assert.match(await page.locator("main").innerText(), /Selected for service\nNone/);
      counts.record = counts.agent = counts.revisions = 0;
      const route = page.url();
      const refresh = card.getByRole("button", { name: "Refresh record", exact: true });
      const release = Promise.withResolvers<void>();
      if (source === "overlapping refresh") {
        const ready = callbackGate("the overlapping refresh's held Agent read");
        let held = false;
        await page.route(agentUrl, async (request) => {
          if (held) {
            await request.continue();
            return;
          }
          held = true;
          await ready.run(async () => {
            const response = await request.fetch();
            assert.equal(response.status(), 200);
            assert.equal((await response.json()).data.activeRevisionId, undefined);
            ready.resolve();
            await release.promise;
            await request.fulfill({ response });
          });
        });
        // The full refresh already owns an overview read. Its captured old Agent response
        // must be discarded, then one fresh pair must establish the new current version.
        await activity.getByRole("button", { name: "Refresh deployment" }).click();
        await ready.reached();
      }
      let restore: (() => void) | undefined;
      if (source === "regrant") {
        restore = revokeMemberGrant(fixture, "terminal-reader", ["read", "agent_revision"]);
        const refusal = page.waitForResponse(url);
        await refresh.press("Enter");
        const response = await refusal;
        assert.equal(response.status(), 403);
        const message = (await response.json()).error.message;
        await card.getByText(message, { exact: true }).waitFor();
        await activity.getByText(message, { exact: true }).waitFor();
        assert.doesNotMatch(await activity.innerText(), /Recorded status:/);
        counts.record = counts.agent = counts.revisions = 0;
      }
      // Use the real state transaction for current-version selection. Only worker
      // progress is projected: this fixture does not execute a Compute Driver.
      await fixture.activateRevision(namespace.id, agent.id, revisionId, undefined);
      control.succeeded = true;
      restore?.();
      if (source !== "automatic") {
        await refresh.press("Enter");
      }
      await card.getByText("Recorded outcome: Completed", { exact: true }).waitFor();
      release.resolve();
      await page
        .getByText("v1 remains selected for service. Browsing does not deploy or roll back.", {
          exact: true,
        })
        .waitFor();
      await waitForIdleFetches(page);
      assert.match(await page.locator("main").innerText(), /Selected for service\nv1/);
      assert.match(await activity.innerText(), /Recorded status: Completed/);
      assert.equal(page.url(), route);
      if (source !== "automatic") {
        assert.equal(await hasFocus(refresh), true);
      }
      assert.deepEqual(counts, {
        record: source === "overlapping refresh" ? 2 : 1,
        agent: source === "overlapping refresh" ? 2 : 1,
        revisions: source === "overlapping refresh" ? 2 : 1,
      });
      // A second verified terminal record must not repeat an already successful overview.
      counts.record = counts.agent = counts.revisions = 0;
      const repeated = page.waitForResponse(url);
      await refresh.press("Enter");
      assert.equal((await repeated).status(), 200);
      await waitForIdleFetches(page);
      assert.deepEqual(counts, { record: 1, agent: 0, revisions: 0 });
      if (source === "selected") {
        // A later repository renewal condition does not rewrite the successful deployment.
        // Exercise the real controller projection through the existing refresh control.
        const mutations: string[] = [];
        page.on("request", (request) => {
          if (request.method() !== "GET") {
            mutations.push(`${request.method()} ${new URL(request.url()).pathname}`);
          }
        });
        control.repositoryRedeployRequired = true;
        const refreshed = page.waitForResponse(url);
        await refresh.press("Enter");
        const repositoryAccess = (await (await refreshed).json()).data.repositoryAccess;
        assert.equal(repositoryAccess.code, "REPOSITORY_EXECUTION_REDEPLOY_REQUIRED");
        await waitForIdleFetches(page);
        assert.match(await card.innerText(), /Recorded outcome: Completed/);
        assert.match(await activity.innerText(), /Recorded status: Completed/);
        assert.equal(
          await card.getByText(repositoryAccess.message, { exact: true }).isVisible(),
          true,
        );
        assert.equal(
          await activity.getByText(repositoryAccess.message, { exact: true }).isVisible(),
          true,
        );

        // Another admitted version has no condition. Browsing it cannot inherit the old
        // version's notice or request a deployment.
        const next = await fixture.deployAgent(namespace.id, agent.id);
        await activity.getByRole("button", { name: "Refresh deployment" }).click();
        await page.getByLabel("Viewing version").selectOption(next.id);
        await page.getByRole("tab", { name: "Deployment", exact: true }).click();
        await card.getByText("Recorded outcome: Queued", { exact: true }).waitFor();
        assert.equal(await card.getByText(repositoryAccess.message, { exact: true }).count(), 0);
        assert.deepEqual(mutations, []);
      }
    },
  );
}

test(
  "terminal overview retries explicitly and shares its in-flight read",
  { timeout: 30_000 },
  async (t) => {
    const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
    const { fixture, namespace, agent, revisionId, url, control } = await deploymentFixture(t);
    const { page } = await newPage(t, fixture);
    await trackSettledFetches(page);
    await page.clock.install();
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, revisionId, "deployment"),
    );
    const card = page.locator(".version-deployment-record");
    const refresh = card.getByRole("button", { name: "Refresh record", exact: true });
    const summary = page.getByRole("region", { name: "Agent state at a glance" });
    const liveServing = summary.locator(".stat").filter({ hasText: "Live serving" });
    const latestDeployment = summary
      .locator(".stat")
      .filter({ hasText: "Latest visible deployment" });
    const warning = latestDeployment.getByText("Current version and history may be out of date.", {
      exact: true,
    });
    const completed = latestDeployment.getByText("Completed", { exact: true });
    const summarySuccess = latestDeployment.getByText("Latest update received.", { exact: true });
    const activity = page.getByRole("region", { name: "Deployment activity" });
    const failure = activity.getByText(
      /Current version and version history could not be refreshed/,
    );
    const detailsSuccess = activity.getByText("Latest update received", { exact: true });
    await card.getByText("Recorded outcome: Queued", { exact: true }).waitFor();
    await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 100));
    await waitForIdleFetches(page);
    const agentUrl = url.split("/deployments/")[0]!;
    let overviewReads = 0;
    let revisionReads = 0;
    let recordReads = 0;
    page.on("request", (request) => {
      if (request.url() === url) {
        recordReads++;
      } else if (request.url().split("?")[0] === `${agentUrl}/revisions`) {
        revisionReads++;
      }
    });
    const held = callbackGate("the retried overview's held Agent read");
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    await page.route(agentUrl, async (route) => {
      overviewReads++;
      if (overviewReads === 1) {
        await route.abort("connectionfailed");
        return;
      }
      await held.run(async () => {
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        assert.equal((await response.json()).data.activeRevisionId, revisionId);
        held.resolve();
        await release.promise;
        await route.fulfill({ response });
      });
    });
    await fixture.activateRevision(namespace.id, agent.id, revisionId, undefined);
    control.succeeded = true;
    // Pending cleanup keeps genuine automatic record reads running after completion.
    control.cleanup = "queued";
    await refresh.press("Enter");
    await failure.waitFor();
    assert.equal(await warning.isVisible(), true);
    assert.equal(
      await latestDeployment.getByRole("link", { name: "v1", exact: true }).isVisible(),
      true,
    );
    assert.equal(await completed.isVisible(), true);
    assert.equal(await summarySuccess.count(), 0);
    assert.equal(await detailsSuccess.count(), 0);
    assert.match(await summary.innerText(), /Last known selection\s+None/);
    assert.equal(
      await summary.getByText("No version is currently selected for service.").count(),
      0,
    );
    assert.equal(await liveServing.getByText("Not verified", { exact: true }).isVisible(), true);
    assert.equal(
      await page
        .getByText(
          "No version was selected at the last check. Browsing does not deploy or roll back.",
          {
            exact: true,
          },
        )
        .isVisible(),
      true,
    );
    await waitForIdleFetches(page);
    await page.clock.runFor(DEPLOYMENT_POLL_MS);
    await waitForIdleFetches(page);
    assert.deepEqual([recordReads, overviewReads, revisionReads], [2, 1, 1]);
    await failure.waitFor();
    assert.equal(await warning.isVisible(), true);

    // Only an explicit fresh record retries the failed overview. Another successful
    // record while that pair is held shares it instead of discarding or duplicating it.
    await refresh.press("Enter");
    await held.reached();
    // The new cleanup outcome proves the overlapping record has already reached the UI.
    control.cleanup = "succeeded";
    const repeated = responseTo(page, "GET", url);
    await refresh.press("Enter");
    assert.equal((await repeated).status(), 200);
    await activity
      .getByText("Revision cleanup completed for this version.", { exact: true })
      .waitFor();
    assert.deepEqual([recordReads, overviewReads, revisionReads], [4, 2, 2]);
    assert.equal(await warning.isVisible(), true);
    assert.equal(await failure.isVisible(), true);
    assert.equal(await completed.isVisible(), true);
    assert.equal(await summarySuccess.count(), 0);
    assert.equal(await detailsSuccess.count(), 0);
    assert.match(await summary.innerText(), /Last known selection\s+None/);
    assert.equal(await liveServing.getByText("Not verified", { exact: true }).isVisible(), true);
    release.resolve();
    await waitForIdleFetches(page);
    await failure.waitFor({ state: "detached" });
    assert.equal(await warning.count(), 0);
    assert.equal(await summarySuccess.isVisible(), true);
    assert.equal(await detailsSuccess.isVisible(), true);
    assert.match(await summary.innerText(), /Selected for service\s+v1/);
    await refresh.press("Enter");
    await waitForIdleFetches(page);
    assert.deepEqual([recordReads, overviewReads, revisionReads], [5, 2, 2]);
  },
);

for (const [name, earlierOverview] of [
  ["cleanup polling preserves selection freshness after Stop", "failed before Stop"],
  [
    "an earlier failed overview preserves the Stop selection and warns about history",
    "failed after Stop",
  ],
  ["an earlier successful overview preserves the Stop state", "succeeded after Stop"],
] as const) {
  test(name, { timeout: 30_000 }, (t) => checkSelectionFreshnessAfterStop(t, earlierOverview));
}

async function checkSelectionFreshnessAfterStop(
  t: TestContext,
  earlierOverview: "failed before Stop" | "failed after Stop" | "succeeded after Stop",
) {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { fixture, namespace, agent, revisionId, url, control } = await deploymentFixture(t);
  await fixture.activateRevision(namespace.id, agent.id, revisionId, undefined);
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  await page.clock.install();
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, revisionId, "deployment"));
  const summary = page.getByRole("region", { name: "Agent state at a glance" });
  const activity = page.getByRole("region", { name: "Deployment activity" });
  const refresh = activity.getByRole("button", { name: "Refresh deployment", exact: true });
  const warning = activity.getByText(/Current version and version history could not be refreshed/);
  const card = page.locator(".version-deployment-record");
  await card.getByText("Recorded outcome: Queued", { exact: true }).waitFor();
  await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 100));
  await waitForIdleFetches(page);
  const selection = summary.getByText(/^(Selected for service|Last known selection)$/);
  assert.match(await summary.innerText(), /Selected for service\s+v1/);

  const agentUrl = url.split("/deployments/")[0]!;
  const heldHistory = callbackGate("the earlier overview's history read");
  const heldAgent = callbackGate("the earlier overview's Agent read");
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  if (earlierOverview === "succeeded after Stop") {
    await page.route(
      agentUrl,
      async (route) => {
        await heldAgent.run(async () => {
          const response = await route.fetch();
          assert.equal(response.status(), 200);
          const { data } = await response.json();
          assert.equal(data.id, agent.id);
          assert.equal(data.activeRevisionId, revisionId);
          assert.equal(data.desiredRuntimeState, "running");
          heldAgent.resolve();
          await release.promise;
          await route.fulfill({ response });
        });
      },
      { times: 1 },
    );
  }
  let historyReads = 0;
  await page.route(`${agentUrl}/revisions`, async (route) => {
    historyReads++;
    if (historyReads !== 1 || earlierOverview === "failed before Stop") {
      await route.abort("connectionfailed");
      return;
    }
    await heldHistory.run(async () => {
      if (earlierOverview === "succeeded after Stop") {
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        heldHistory.resolve();
        await release.promise;
        await route.fulfill({ response });
      } else {
        heldHistory.resolve();
        await release.promise;
        await route.abort("connectionfailed");
      }
    });
  });
  control.succeeded = true;
  control.cleanup = "queued";
  if (earlierOverview === "succeeded after Stop") {
    // Only the held history response can tell this page about v2.
    await fixture.deployAgent(namespace.id, agent.id);
  }
  await refresh.click();
  if (earlierOverview === "failed before Stop") {
    await warning.waitFor();
    assert.equal(await selection.innerText(), "Last known selection");
  } else {
    await heldHistory.reached();
    if (earlierOverview === "succeeded after Stop") {
      await heldAgent.reached();
    }
    assert.equal(await refresh.getAttribute("aria-disabled"), "true");
    assert.equal(await warning.isVisible(), false);
  }
  assert.equal(historyReads, 1);

  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page
    .getByRole("region", { name: "Stop Agent", exact: true })
    .getByRole("button", { name: "Stop Agent", exact: true })
    .click();
  const stopped = responseTo(page, "POST", `${agentUrl}/stop`);
  await page
    .getByRole("dialog", { name: "Stop this Agent?" })
    .getByRole("button", { name: "Stop Agent", exact: true })
    .click();
  const response = await stopped;
  assert.equal(response.status(), 202);
  const { data } = await response.json();
  assert.equal(data.id, agent.id);
  assert.equal(data.desiredRuntimeState, "stopped");
  assert.equal(data.activeRevisionId, revisionId);
  const stopRequested = summary.getByText("Stop requested", { exact: true });
  await stopRequested.waitFor();
  assert.match(await summary.innerText(), /Selected for service\s+v1/);

  await page.getByRole("tab", { name: "Deployment", exact: true }).click();
  release.resolve();
  if (earlierOverview !== "succeeded after Stop") {
    await card.getByText("Recorded outcome: Completed", { exact: true }).waitFor();
  }
  await refresh.and(page.locator('[aria-disabled="false"]')).waitFor();
  await waitForIdleFetches(page);
  if (earlierOverview === "succeeded after Stop") {
    assert.equal(await warning.isVisible(), false);
  } else {
    await warning.waitFor();
  }
  assert.match(await summary.innerText(), /Selected for service\s+v1/);
  assert.equal(await stopRequested.isVisible(), true);

  if (earlierOverview === "succeeded after Stop") {
    const latest = summary.locator(".stat").filter({ hasText: "Latest visible deployment" });
    assert.equal(await latest.getByRole("link", { name: "v2", exact: true }).isVisible(), true);
    return;
  }

  // A changed cleanup outcome makes the record-only poll observable in the UI.
  control.cleanup = "claimed";
  const polled = responseTo(page, "GET", url);
  await page.clock.runFor(DEPLOYMENT_POLL_MS);
  assert.equal((await polled).status(), 200);
  await activity.getByText(/Revision cleanup is running/).waitFor();
  await waitForIdleFetches(page);
  assert.equal(historyReads, 1, "cleanup polls do not reread version history");
  assert.equal(await selection.innerText(), "Selected for service");
  assert.equal(await warning.isVisible(), true);

  // A new failed pair makes selection stale even after Stop confirmed it.
  await refresh.click();
  await summary.getByText("Last known selection", { exact: true }).waitFor();
  await waitForIdleFetches(page);
  assert.equal(historyReads, 2);
  assert.equal(await warning.isVisible(), true);
  assert.match(await summary.innerText(), /Last known selection\s+v1/);
}

for (const viewport of [
  { width: 1440, height: 1000 },
  { width: 390, height: 844 },
]) {
  test(
    `deployment activity preserves reading position and reveals final refusal at ${viewport.width}`,
    { timeout: 60_000 },
    async (t) => {
      const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
      const { fixture, namespace, agent, revisionId, url, control, unavailableDuring } =
        await deploymentFixture(t);
      const { page } = await newPage(t, fixture, { context: { viewport } });
      await trackSettledFetches(page);
      const region = page.getByRole("region", { name: "Deployment activity" });
      const details = region.locator("details");
      const run = page.getByRole("button", { name: "Run diagnostics for this version" });
      const refresh = region.getByRole("button", { name: "Refresh deployment" });
      const responses: number[] = [];
      page.on("response", (response) => {
        if (response.url() === url) {
          responses.push(response.status());
        }
      });
      const next = () => responseTo(page, "GET", url);
      let recordedLabel = "Queued";
      type Outcome = "queued" | "running" | "succeeded" | 503 | 404;
      async function received(
        pending: ReturnType<typeof next>,
        expected: Outcome,
        retained = false,
      ) {
        const response = await pending;
        assert.equal(response.status(), typeof expected === "number" ? expected : 200);
        const body = await response.json();
        if (typeof expected === "number") {
          assert.equal(body.data, undefined, "failed reads do not return a private record");
          assert.equal(body.error.code, expected === 503 ? "DEPENDENCY_UNAVAILABLE" : "NOT_FOUND");
          const card = page.locator(".version-deployment-record");
          if (retained) {
            await region
              .getByText("Update delayed · last known status", { exact: true })
              .waitFor({ state: "attached" });
            await card
              .getByText(`Recorded outcome: ${recordedLabel} · update delayed`, { exact: true })
              .waitFor();
            assert.equal(await region.locator(".deployment-outcome").count(), 1);
            assert.equal(await page.getByRole("alert").count(), 0);
            await page
              .getByRole("region", { name: "Agent state at a glance" })
              .getByText("Update delayed.", { exact: true })
              .waitFor();
          } else {
            const message =
              expected === 503
                ? "Service unavailable. The read could not be completed. Try again."
                : "Resource unavailable in this Namespace. Check the ID and your access.";
            await region.getByText(message, { exact: true }).waitFor({ state: "attached" });
            assert.equal(await region.locator(".deployment-outcome").count(), 0);
            await card.getByText(message, { exact: true }).waitFor();
            assert.doesNotMatch(
              await card.innerText(),
              /Recorded outcome:|No persisted startup failure/,
            );
            assert.equal(await page.getByRole("alert").count(), 1);
            await page
              .getByRole("region", { name: "Agent state at a glance" })
              .getByText("Recorded deployment status could not be read.", { exact: true })
              .waitFor();
          }
        } else {
          assert.equal(body.data.deploymentId, revisionId);
          assert.equal(body.data.namespaceId, namespace.id);
          assert.equal(body.data.agentId, agent.id);
          assert.equal(body.data.status, expected);
          recordedLabel = { queued: "Queued", running: "In progress", succeeded: "Completed" }[
            expected
          ];
          await region
            .getByText(
              `Recorded status: ${{ queued: "Queued", running: "In progress", succeeded: "Completed" }[expected]}`,
              {
                exact: true,
              },
            )
            .waitFor({ state: "attached" });
        }
      }
      const first = next();
      await login(
        page,
        fixture,
        detailUrl(fixture, namespace.id, agent.id, revisionId, "deployment").href,
      );
      await received(first, "queued");
      await page.evaluate(() => document.fonts.ready);
      // Advance only the application's existing poll timer; no arbitrary wall-clock sleeps.
      const now = await page.evaluate(() => Date.now());
      await page.clock.pauseAt(new Date(now + 1000));
      async function poll(expected: Outcome) {
        // The page arms its next poll only once it has handled the last read: an unchanged
        // answer shows nothing new to wait for, so wait for the read itself (finding 3269).
        await waitForIdleFetches(page);
        const response = next();
        await page.clock.runFor(DEPLOYMENT_POLL_MS);
        await received(response, expected, expected === 503);
      }
      const isOpen = () => details.evaluate((node: HTMLDetailsElement) => node.open);
      async function focusDiagnostics(folded: boolean) {
        await details.locator("summary").focus();
        if ((await isOpen()) === folded) {
          await page.keyboard.press("Enter");
        }
        for (let i = 0; i < 40 && !(await hasFocus(run)); i++) {
          await page.keyboard.press("Tab");
        }
        const focused = await run.elementHandle();
        assert.ok(focused);
        assert.equal(await hasFocus(focused), true);
        return focused;
      }
      // An idle reader has no focused control: layout itself must remain stable.
      await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
      const idleTop = await details
        .locator("summary")
        .evaluate((node) => node.getBoundingClientRect().top);
      await unavailableDuring(() => poll(503));
      assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
      assert.equal(
        await details.locator("summary").evaluate((node) => node.getBoundingClientRect().top),
        idleTop,
      );
      await poll("queued");
      assert.equal(
        await details.locator("summary").evaluate((node) => node.getBoundingClientRect().top),
        idleTop,
      );
      // Distinguishes the old collision: both 503 and 404 used to stamp "///false".
      // Start with the first folded reader position, before later phases can scroll.
      const original = await focusDiagnostics(true);
      async function readerPosition(control = original) {
        return control.evaluate((node) => {
          const box = node.getBoundingClientRect();
          return {
            focused: node.isConnected && node === document.activeElement,
            top: box.top,
            bottom: box.bottom,
            viewport: window.innerHeight,
            hit: node.contains(
              document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
            ),
          };
        });
      }
      const foldedPosition = await readerPosition();
      assert.equal(foldedPosition.focused && foldedPosition.hit, true);
      assert.ok(foldedPosition.top >= 0 && foldedPosition.bottom <= foldedPosition.viewport);
      await unavailableDuring(() => poll(503));
      assert.equal(await isOpen(), false);
      const transientPosition = await readerPosition();
      assert.equal(transientPosition.focused && transientPosition.hit, true);
      assert.ok(Math.abs(transientPosition.top - foldedPosition.top) <= 1);
      control.missingRevision = true;
      await poll(404);
      assert.ok(control.refusedLookups > 0, "404 came from the selected real revision lookup");
      assert.equal(await isOpen(), true, "a final refusal after 503 reveals its generic notice");
      assert.equal(await region.getByRole("alert").isVisible(), true);
      const finalPosition = await readerPosition();
      assert.equal(finalPosition.focused, true, "the original diagnostics button retains focus");
      assert.equal(finalPosition.hit, true, "the refusal leaves diagnostics hit-testable");
      assert.ok(
        finalPosition.top >= 0 && finalPosition.bottom <= finalPosition.viewport,
        "the required new refusal leaves the focused diagnostics button inside the viewport",
      );
      assert.deepEqual(responses, [200, 503, 200, 503, 404]);
      await page.clock.runFor(2 * DEPLOYMENT_POLL_MS);
      assert.equal(responses.length, 5, "final refusal stops automatic polling");
      // Explicit refresh reveals even the same repeated error after a reader folds it.
      await details.locator("summary").click();
      const retried = next();
      await refresh.click();
      await received(retried, 404);
      await page.waitForFunction(
        () => document.querySelector<HTMLDetailsElement>(".deployment-status > details")?.open,
      );
      assert.equal(await isOpen(), true);
      control.missingRevision = false;
      const recovered = next();
      await refresh.click();
      await received(recovered, "queued");
      assert.equal(await isOpen(), true);

      for (const folded of [false, true]) {
        const focused = await focusDiagnostics(folded);
        const before = await run.boundingBox();
        assert.ok(before);
        async function readerStays(stage: string) {
          assert.equal(await isOpen(), !folded, `${stage}: preserve disclosure`);
          assert.equal(
            await focused!.evaluate((node) => node.isConnected && node === document.activeElement),
            true,
            `${stage}: original control stays focused`,
          );
          const after = await run.boundingBox();
          assert.ok(after);
          assert.ok(Math.abs(after.y - before!.y) <= 1, `${stage}: moved ${after.y - before!.y}px`);
          assert.ok(
            after.y >= 0 && after.y + after.height <= viewport.height,
            `${stage}: focus stays in viewport`,
          );
        }
        const pending = control.claimed ? "running" : "queued";
        await poll(pending);
        await readerStays("unchanged/queued poll");
        await unavailableDuring(() => poll(503));
        await readerStays("transient failure");
        await poll(pending);
        await readerStays("recovery");
        control.claimed = true;
        await poll("running");
        await readerStays("routine progress");
      }

      // An explicit refresh is not an instruction to expand unchanged healthy evidence.
      // Reuse the same controller and page, including a completed terminal record.
      for (const outcome of ["running", "succeeded"] as const) {
        if (outcome === "succeeded") {
          // Before an explicit Refresh, let the existing running poll discover completion.
          const focused = await focusDiagnostics(true);
          assert.equal(await isOpen(), false);
          // A reader can scroll back toward the summary without moving keyboard focus.
          const wheel = await focused.evaluate((node) => {
            const delta = Math.min(
              0,
              Math.round(node.getBoundingClientRect().bottom - innerHeight + 10),
            );
            return { delta, target: Math.max(0, scrollY + delta) };
          });
          if (wheel.delta < 0) {
            await page.mouse.wheel(0, wheel.delta);
            await waitForCondition(
              () => page.evaluate((target) => Math.abs(scrollY - target) <= 1, wheel.target),
              "Diagnostics wheel scroll reaches its target before the deployment poll",
            );
          }
          const before = await readerPosition(focused);
          assert.ok(
            before.focused && before.hit && before.top >= 0 && before.bottom <= before.viewport,
          );
          control.succeeded = true;
          await poll("succeeded");
          assert.equal(await isOpen(), true, "terminal evidence still opens automatically");
          const after = await readerPosition(focused);
          assert.equal(after.focused, true, "the original diagnostics button retains focus");
          assert.ok(
            after.hit && after.top >= 0 && after.bottom <= after.viewport,
            "the original diagnostics button stays visible when terminal evidence opens",
          );
        }
        await t.test(`unchanged ${outcome} refresh respects a manual fold`, async () => {
          control.succeeded = outcome === "succeeded";
          const established = next();
          await refresh.click();
          await received(established, outcome);
          await region.locator('button[aria-disabled="false"]').waitFor();
          if (await isOpen()) {
            await details.locator("summary").click();
          }
          assert.equal(await isOpen(), false);
          const unchanged = next();
          await refresh.click();
          await received(unchanged, outcome);
          // The text may be identical before the response: wait for the owning read to finish.
          await region.locator('button[aria-disabled="false"]').waitFor();
          assert.equal(
            await isOpen(),
            false,
            "an unchanged successful refresh must preserve the manual fold",
          );
        });
      }
      // Hold a verified real response: an explicit refresh must retain hover feedback
      // while aria-disabled communicates busy and repeated Enter remains guarded.
      await t.test("explicit refresh keeps its hovered fill while busy", async () => {
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        let verified!: () => void;
        const upstreamReady = new Promise<void>((resolve) => {
          verified = resolve;
        });
        let requests = 0;
        await page.route(url, async (route) => {
          requests++;
          const response = await route.fetch();
          assert.equal(response.status(), 200);
          const body = await response.json();
          assert.equal(body.data.deploymentId, revisionId);
          assert.equal(body.data.status, "succeeded");
          verified();
          await held;
          await route.fulfill({ response });
        });
        await refresh.hover();
        await refresh.focus();
        const fill = () => refresh.evaluate((node) => getComputedStyle(node).backgroundColor);
        const before = await fill();
        const receivedRefresh = next();
        try {
          await page.keyboard.press("Enter");
          await upstreamReady;
          assert.equal(await refresh.getAttribute("aria-disabled"), "true");
          assert.equal(await fill(), before, "busy must preserve the hovered fill");
          assert.equal(await hasFocus(refresh), true);
          await page.keyboard.press("Enter");
          assert.equal(requests, 1);
        } finally {
          release();
          await received(receivedRefresh, "succeeded");
          await page.unroute(url);
        }
        await region.locator('button[aria-disabled="false"]').waitFor();
        assert.equal(await fill(), before);
      });
      // A human-triggered repeated transient error still needs a visible result.
      for (let attempt = 0; attempt < 2; attempt++) {
        if (await isOpen()) {
          await details.locator("summary").click();
        }
        await unavailableDuring(async () => {
          const failed = next();
          await refresh.click();
          await received(failed, 503);
        });
        await page.waitForFunction(
          () => document.querySelector<HTMLDetailsElement>(".deployment-status > details")?.open,
        );
        assert.equal(await region.getByRole("alert").isVisible(), true);
      }
    },
  );
}

const pendingDeploymentNotice = "A deployment is queued or in progress.";
const cleanupDeploymentNotice = "Deployment resource cleanup needs attention.";

async function openDeploymentNotice(t: TestContext) {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { fixture, namespace, agent, revisionId, url, control } = await deploymentFixture(t);
  const member = await fixture.createNamespaceMember("notice-reader", namespace.id, AGENT_READ);
  const { page } = await newPage(t, fixture);
  await page.clock.install();
  await trackSettledFetches(page);
  const configuration = detailUrl(fixture, namespace.id, agent.id, revisionId, "configuration");
  const banner = page.locator(".agent-deployment-attention");
  const link = banner.getByRole("link", { name: "View deployment", exact: true });
  const latestDeployment = page
    .getByRole("region", { name: "Agent state at a glance" })
    .locator(".stat")
    .filter({ hasText: "Latest visible deployment" });
  const configurationTab = page.getByRole("tab", { name: "Configuration", selected: true });

  async function readRecord(
    pending: ReturnType<typeof responseTo>,
    deploymentId: string,
    status: "queued" | "running" | "failed",
    cleanup: "queued" | null = null,
  ) {
    const response = await pending;
    assert.equal(response.status(), 200);
    const { data } = await response.json();
    assert.equal(data.namespaceId, namespace.id);
    assert.equal(data.agentId, agent.id);
    assert.equal(data.deploymentId, deploymentId);
    assert.equal(data.status, status);
    assert.equal(data.cleanup?.status ?? null, cleanup);
  }

  const initial = responseTo(page, "GET", url);
  await login(page, fixture, configuration, member.credentials);
  await readRecord(initial, revisionId, "queued");
  await configurationTab.waitFor();
  await latestDeployment.getByRole("link", { name: "Deployment v1", exact: true }).waitFor();
  assert.equal(await banner.isVisible(), false);
  await waitForIdleFetches(page);
  await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 100));

  async function focusLink(destination = link) {
    const mounted = await destination.elementHandle();
    assert.ok(mounted);
    // Traverse the native Tab order so Enter uses the browser's current focus.
    for (let step = 0; step < 60 && !(await hasFocus(mounted)); step++) {
      await page.keyboard.press("Tab");
    }
    assert.equal(await hasFocus(mounted), true, "Tab reaches the deployment link");
    return mounted;
  }

  async function assertDeploymentOpened(expectedRevisionId: string) {
    await page.getByRole("tab", { name: "Deployment", selected: true }).waitFor();
    const location = new URL(page.url());
    assert.equal(location.pathname, configuration.pathname);
    assert.equal(location.searchParams.get("namespace"), namespace.id);
    assert.equal(location.searchParams.get("revision"), expectedRevisionId);
    assert.equal(location.searchParams.get("tab"), "deployment");
  }

  return {
    page,
    fixture,
    namespace,
    agent,
    revisionId,
    url,
    control,
    banner,
    link,
    latestDeployment,
    configurationTab,
    focusLink,
    readRecord,
    assertDeploymentOpened,
    pollMs: DEPLOYMENT_POLL_MS,
  };
}

test("Latest visible deployment keeps keyboard focus during status updates", async (t) => {
  const {
    page,
    revisionId,
    url,
    control,
    latestDeployment,
    focusLink,
    readRecord,
    assertDeploymentOpened,
    pollMs,
  } = await openDeploymentNotice(t);
  const link = latestDeployment.getByRole("link", { name: "Deployment v1", exact: true });
  const original = await focusLink(link);
  const queued = latestDeployment.getByText("Queued", { exact: true });
  await queued.waitFor();
  assert.equal(await queued.getAttribute("data-tone"), "info");

  // Worker progress changes the summary badge while the reader is on the version link.
  control.claimed = true;
  const running = responseTo(page, "GET", url);
  await page.clock.runFor(pollMs);
  await readRecord(running, revisionId, "running");
  const inProgress = latestDeployment.getByText("In progress", { exact: true });
  await inProgress.waitFor();
  assert.equal(await inProgress.getAttribute("data-tone"), "info");
  assert.equal(
    await hasFocus(original),
    true,
    "the original version link keeps focus after progress",
  );

  await waitForIdleFetches(page);
  control.failed = true;
  const failed = responseTo(page, "GET", url);
  await page.clock.runFor(pollMs);
  await readRecord(failed, revisionId, "failed");
  const failedBadge = latestDeployment.getByText("Failed", { exact: true });
  await failedBadge.waitFor();
  assert.equal(await failedBadge.getAttribute("data-tone"), "danger");
  assert.equal(
    await hasFocus(original),
    true,
    "the original version link keeps focus after failure",
  );
  await page.keyboard.press("Enter");
  await assertDeploymentOpened(revisionId);
});

test("View deployment keeps keyboard focus when the same deployment starts cleanup", async (t) => {
  const {
    page,
    revisionId,
    url,
    control,
    banner,
    link,
    focusLink,
    readRecord,
    assertDeploymentOpened,
    pollMs,
  } = await openDeploymentNotice(t);
  // Plugins keeps the separate notice. Exercise a change to that notice while its own
  // shortcut has focus, independently of the summary link's in-place updates.
  await page.getByRole("tab", { name: "Plugins", exact: true }).click();
  await banner.getByText(pendingDeploymentNotice, { exact: true }).waitFor();
  const original = await focusLink();
  const route = page.url();
  const href = await original.getAttribute("href");

  // Change the fixture's worker records and let the browser's existing poll read the Controller.
  control.failed = true;
  control.cleanup = "queued";
  const polled = responseTo(page, "GET", url);
  await page.clock.runFor(pollMs);
  await readRecord(polled, revisionId, "failed", "queued");
  await banner.getByText(cleanupDeploymentNotice, { exact: true }).waitFor();
  assert.equal(page.url(), route);
  assert.equal(await link.getAttribute("href"), href);
  const keptFocus = await hasFocus(original);
  await page.keyboard.press("Enter");
  assert.equal(keptFocus, true, "the original View deployment link keeps focus");
  await assertDeploymentOpened(revisionId);
  await page
    .locator(".version-deployment-record")
    .getByText("Recorded outcome: Failed", { exact: true })
    .waitFor();
});

test("View deployment opens the new latest revision without taking focus", async (t) => {
  const {
    page,
    fixture,
    namespace,
    agent,
    revisionId,
    url,
    control,
    banner,
    link,
    latestDeployment,
    configurationTab,
    focusLink,
    readRecord,
    assertDeploymentOpened,
    pollMs,
  } = await openDeploymentNotice(t);
  const route = page.url();
  const original = await latestDeployment
    .getByRole("link", { name: "Deployment v1", exact: true })
    .elementHandle();
  assert.ok(original);
  await configurationTab.focus();
  assert.equal(await hasFocus(configurationTab), true);

  // Admit a separate revision so the terminal poll refreshes the overview and targets its record.
  const next = await fixture.deployAgent(namespace.id, agent.id);
  const nextUrl = `${url.slice(0, -revisionId.length)}${next.id}`;
  control.failed = true;
  const terminal = responseTo(page, "GET", url);
  const latest = responseTo(page, "GET", nextUrl);
  await page.clock.runFor(pollMs);
  await readRecord(terminal, revisionId, "failed");
  await readRecord(latest, next.id, "queued");
  await banner.getByText(pendingDeploymentNotice, { exact: true }).waitFor();
  const summaryLink = latestDeployment.getByRole("link", { name: "v2", exact: true });
  await summaryLink.waitFor();
  assert.equal(page.url(), route);
  assert.equal(await hasFocus(configurationTab), true, "the reader's focus stays on Configuration");
  assert.equal(await original.evaluate((node) => node.isConnected), false);
  const href = await link.getAttribute("href");
  assert.ok(href);
  assert.equal(new URL(href, page.url()).searchParams.get("revision"), next.id);
  assert.equal(await summaryLink.getAttribute("href"), href);
  await focusLink();
  await page.keyboard.press("Enter");
  await assertDeploymentOpened(next.id);
});

for (const { name, foldWhileLoading } of [
  {
    name: "Refresh record stays under the pointer when a newer deployment appears",
    foldWhileLoading: false,
  },
  {
    name: "Deployment activity stays folded when the replacement arrives queued",
    foldWhileLoading: true,
  },
]) {
  test(name, (t) => replaceOpenDeployment(t, foldWhileLoading));
}

async function replaceOpenDeployment(t: TestContext, foldWhileLoading: boolean) {
  const { fixture, namespace, agent, revisionId, url, control } = await deploymentFixture(t);
  await fixture.activateRevision(namespace.id, agent.id, revisionId, undefined);
  control.succeeded = true;
  const { page } = await newPage(t, fixture, {
    context: { viewport: { width: 1440, height: 900 } },
  });
  await trackSettledFetches(page);

  // Let the first history read show v1, then hold the automatic terminal reread
  // until another operator has queued v2. Both reads go to the real Controller.
  const agentUrl = url.slice(0, url.lastIndexOf("/deployments/"));
  const historyRequested = callbackGate("automatic history read started");
  const releaseHistory = callbackGate("release automatic history read");
  const nextCaptured = callbackGate("new deployment record received");
  const releaseNext = callbackGate("release new deployment record");
  let historyReads = 0;
  await page.route(`${agentUrl}/revisions`, async (route) => {
    if (++historyReads === 2) {
      historyRequested.resolve();
      await releaseHistory.reached();
    }
    await route.continue();
  });

  try {
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, revisionId, "deployment"),
    );
    const selectedUrl = page.url();
    await historyRequested.reached();
    const activity = page.getByRole("region", { name: "Deployment activity" });
    const details = activity.locator("details");
    const isOpen = () => details.evaluate((element: HTMLDetailsElement) => element.open);
    if (!(await isOpen())) {
      await details.locator("summary").click();
    }
    const record = page.locator(".version-deployment-record");
    const outcome = record.getByText("Recorded outcome: Completed", { exact: true });
    const refresh = record.getByRole("button", { name: "Refresh record", exact: true });
    // Read partway down the page, with the outcome just below the middle.
    // Centering the button automatically can put a different element at the
    // top of the viewport, which changes the browser's scroll anchor.
    await outcome.waitFor();
    await page.evaluate(() => document.fonts.ready);
    const scroll = await outcome.evaluate((line) => {
      const delta = Math.round(line.getBoundingClientRect().top - innerHeight * 0.6);
      return { delta, target: scrollY + delta };
    });
    await page.mouse.move(720, 450);
    await page.mouse.wheel(0, scroll.delta);
    await waitForCondition(
      () => page.evaluate((target) => Math.abs(scrollY - target) <= 2, scroll.target),
      "the reader reaches the selected record",
    );
    const line = await outcome.boundingBox();
    assert.ok(line);
    await page.mouse.click(line.x + line.width / 2, line.y + line.height / 2);

    // Aim once. A locator click after the update would follow a displaced button.
    const box = await refresh.boundingBox();
    assert.ok(box);
    const point = { x: Math.floor(box.x + box.width / 2), y: Math.floor(box.y + box.height / 2) };
    const hitsRefresh = () =>
      refresh.evaluate(
        (button, { x, y }) => button.contains(document.elementFromPoint(x, y)),
        point,
      );
    await page.mouse.move(point.x, point.y);
    assert.equal(await hitsRefresh(), true, "the reader aims at Refresh record");
    const originalHeight = await activity.evaluate((panel) => panel.getBoundingClientRect().height);

    let recordReads = 0;
    let writes = 0;
    page.on("request", (request) => {
      if (request.method() === "GET" && request.url() === url) {
        recordReads++;
      }
      if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) {
        writes++;
      }
    });
    const next = await fixture.deployAgent(namespace.id, agent.id);
    const nextUrl = `${agentUrl}/deployments/${next.id}`;
    await page.route(
      nextUrl,
      (route) =>
        nextCaptured.run(async () => {
          const response = await route.fetch();
          assert.equal(response.status(), 200);
          const { data } = await response.json();
          assert.equal(data.deploymentId, next.id);
          assert.equal(data.status, "queued");
          nextCaptured.resolve();
          await releaseNext.reached();
          await route.fulfill({ response });
        }),
      { times: 1 },
    );
    releaseHistory.resolve();
    await nextCaptured.reached();
    const latest = page
      .getByRole("region", { name: "Agent state at a glance" })
      .locator(".stat")
      .filter({ hasText: "Latest visible deployment" });
    // The summary names the new version before its record is available.
    // Measure now, then let the request finish even on the failing implementation.
    await latest.locator(".stat-value").filter({ hasText: /^v2 ·/ }).waitFor();
    const hitWhileLoading = await hitsRefresh();
    const loadingHeight = await activity.evaluate((panel) => panel.getBoundingClientRect().height);
    const namesNewVersion = await activity
      .getByText("Reading deployment details for v2…")
      .isVisible();
    if (foldWhileLoading) {
      // Fold the replacement itself before the Controller's first queued response arrives.
      await details.locator("summary").press("Enter");
      assert.equal(await isOpen(), false, "the reader folded the loading row");
    }
    releaseNext.resolve();
    await latest.getByRole("link", { name: "v2", exact: true }).waitFor();
    await activity
      .getByText("Recorded status: Queued", { exact: true })
      .waitFor({ state: foldWhileLoading ? "attached" : "visible" });
    await waitForIdleFetches(page);
    assert.equal(hitWhileLoading, true, "the aimed click still reaches Refresh while v2 loads");
    assert.ok(Math.abs(loadingHeight - originalHeight) <= 1, "the open panel did not collapse");
    assert.equal(namesNewVersion, true, "the loading row identifies the new version");
    assert.equal(recordReads, 0, "the background update did not refresh the selected record");
    if (foldWhileLoading) {
      assert.equal(await isOpen(), false, "the queued response preserves the reader's fold");
    } else {
      assert.equal(await hitsRefresh(), true, "Refresh still stays at that point after v2 arrives");
      const refreshed = responseTo(page, "GET", url);
      await page.mouse.click(point.x, point.y);
      const response = await refreshed;
      assert.equal(response.status(), 200);
      assert.equal((await response.json()).data.deploymentId, revisionId);
      await waitForIdleFetches(page);
      assert.equal(recordReads, 1);
    }
    assert.equal(writes, 0);
    assert.equal(page.url(), selectedUrl);
    assert.equal(await page.getByLabel("Viewing version").inputValue(), revisionId);
    await outcome.waitFor();
  } finally {
    releaseHistory.resolve();
    releaseNext.resolve();
  }
}

// A failed deploy keeps polling while its retire cleanup is pending. Its cleanup's progress and a
// recovered read are routine: the reader's fold and focus stay; the cleanup's result reveals.
test("a pending cleanup after a final outcome keeps the reader's fold until it ends", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { fixture, namespace, agent, revisionId, url, control, unavailableDuring } =
    await deploymentFixture(t);
  control.failed = true;
  control.cleanup = "queued";
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const region = page.getByRole("region", { name: "Deployment activity" });
  const details = region.locator("details");
  // A failed version that is not current offers no diagnostics: the reader moves on to its record.
  const run = page
    .locator(".version-deployment-record")
    .getByRole("button", { name: "Refresh record", exact: true });
  const next = () => responseTo(page, "GET", url);
  async function received(pending: ReturnType<typeof next>, cleanup: string | null) {
    const response = await pending;
    if (cleanup === null) {
      assert.equal(response.status(), 503);
      await region
        .getByText("Update delayed · last known status", { exact: true })
        .waitFor({ state: "attached" });
      return;
    }
    assert.equal(response.status(), 200);
    const body = await response.json();
    assert.equal(body.data.status, "failed");
    assert.equal(body.data.cleanup?.status, cleanup);
    await region
      .locator(".deployment-cleanup")
      .getByText(
        { queued: /cleanup pending/, running: /cleanup is running/, succeeded: /completed/ }[
          cleanup
        ]!,
      )
      .waitFor({ state: "attached" });
  }
  const first = next();
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, revisionId, "deployment").href,
  );
  await received(first, "queued");
  const isOpen = () => details.evaluate((node: HTMLDetailsElement) => node.open);
  assert.equal(await isOpen(), true, "the failure and its pending cleanup open the details");
  await page.evaluate(() => document.fonts.ready);
  await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 1000));
  async function poll(cleanup: string | null) {
    // The page arms its next poll only once it has handled the last read.
    await waitForIdleFetches(page);
    const response = next();
    await page.clock.runFor(DEPLOYMENT_POLL_MS);
    await received(response, cleanup);
  }
  // The reader has read the failure, folds it and moves on to the version's record below.
  await details.locator("summary").click();
  await run.focus();
  const before = await run.boundingBox();
  assert.ok(before);
  async function readerStays(stage: string) {
    assert.equal(await isOpen(), false, `${stage}: preserve the fold`);
    assert.equal(await hasFocus(run), true, `${stage}: the record's Refresh keeps focus`);
    const after = await run.boundingBox();
    assert.ok(after);
    assert.ok(Math.abs(after.y - before!.y) <= 1, `${stage}: moved ${after.y - before!.y}px`);
  }
  await poll("queued");
  await readerStays("unchanged poll");
  await unavailableDuring(() => poll(null));
  await readerStays("transient failure");
  await poll("queued");
  await readerStays("recovery");
  control.cleanup = "claimed";
  await poll("running");
  await readerStays("cleanup progress");
  // The cleanup's result is final: it reveals, as a deploy's result does, and polling stops.
  control.cleanup = "succeeded";
  await poll("succeeded");
  assert.equal(await isOpen(), true, "the cleanup result reveals the details");
});

// Hold only delivery of a genuine Controller response. A later shared refusal must
// invalidate that response, not let it restore evidence the reader can no longer read.
for (const refusal of [403, 404] as const) {
  test(`selected record discards an older success after a real ${refusal}`, async (t) => {
    const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
    const { fixture, namespace, agent, revisionId, url, control } = await deploymentFixture(t);
    const { page } = await newPage(t, fixture);
    await trackSettledFetches(page);
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, revisionId, "deployment").href,
    );
    const card = page.locator(".version-deployment-record");
    const activity = page.getByRole("region", { name: "Deployment activity" });
    await card.getByText("Recorded outcome: Queued", { exact: true }).waitFor();
    await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 1000));
    const captured = callbackGate("the held record read");
    const delivery = Promise.withResolvers<void>();
    t.after(() => delivery.resolve());
    let holdNext = true;
    await page.route(url, async (route) => {
      if (!holdNext) {
        await route.continue();
        return;
      }
      holdNext = false;
      await captured.run(async () => {
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        assert.equal((await response.json()).data.deploymentId, revisionId);
        captured.resolve();
        await delivery.promise;
        await route.fulfill({ response });
      });
    });
    await card.getByRole("button", { name: "Refresh record", exact: true }).click();
    await captured.reached();
    if (refusal === 403) {
      fixture.policy.restrictions.push({
        id: `deny-record-${revisionId}`,
        namespaceId: namespace.id,
        resourceKind: "agent_revision",
        resourceId: revisionId,
        action: "read",
        effect: "deny",
      });
    } else {
      control.missingRevision = true;
    }
    const refused = page.waitForResponse(url);
    await page.clock.runFor(DEPLOYMENT_POLL_MS);
    const response = await refused;
    assert.equal(response.status(), refusal);
    const refusedBody = await response.json();
    assert.equal(refusedBody.data, undefined);
    assert.equal(refusedBody.error.code, refusal === 403 ? "FORBIDDEN" : "NOT_FOUND");
    if (refusal === 403) {
      // The denial names the read the Restriction blocks and the version ID the URL carried.
      assert.equal(
        refusedBody.error.message,
        callerDenied("AgentRevision read", `AgentRevision ${revisionId}`),
      );
    }
    // Named denials are shown verbatim; do not restore the old generic refusal copy.
    const notice =
      refusal === 403
        ? refusedBody.error.message
        : "Resource unavailable in this Namespace. Check the ID and your access.";
    await activity.getByRole("alert").getByText(notice, { exact: true }).waitFor();
    await card.getByText(notice, { exact: true }).waitFor();
    const older = page.waitForResponse(url);
    delivery.resolve();
    assert.equal((await older).status(), 200);
    await waitForIdleFetches(page);
    assert.doesNotMatch(await card.innerText(), /Recorded outcome:|No persisted startup failure/);
    assert.equal(
      await card
        .getByRole("button", { name: "Refresh record", exact: true })
        .getAttribute("aria-disabled"),
      null,
    );
    assert.equal(await page.getByRole("alert").count(), 1);
    assert.equal(await card.getByRole("alert").count(), 0);
    // Folding transfers announcement ownership to the visible selected record.
    await activity.locator("summary").click();
    await card.getByRole("alert").waitFor();
    assert.equal(await page.getByRole("alert").count(), 1);
    await activity.locator("summary").click();
    await card.getByRole("alert").waitFor({ state: "detached" });
    assert.equal(await page.getByRole("alert").count(), 1);
    // Both panels remain mounted across tabs; returning must not duplicate alerts.
    await page
      .locator(".agent-tabs")
      .getByRole("tab", { name: "Configuration", exact: true })
      .click();
    await page.locator(".agent-tabs").getByRole("tab", { name: "Deployment", exact: true }).click();
    assert.equal(await page.getByRole("alert").count(), 1);
    const requests: string[] = [];
    page.on("request", (request) => {
      if (request.url() === url) {
        requests.push(request.url());
      }
    });
    await page.clock.runFor(DEPLOYMENT_POLL_MS * 2);
    assert.equal(requests.length, 0, "a definitive refusal stops automatic reads");
  });
}

// The selected record can refuse a read while the activity's older request is in flight.
// Capture real controller responses and require their order: no successful read may
// refresh the cache between the refusal and the stale delivery under test.
for (const refusal of [403, 404] as const) {
  for (const delayed of [200, 503] as const) {
    test(
      `selected ${refusal} invalidates activity before late ${delayed}`,
      { timeout: 60_000 },
      async (t) => {
        const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
        const { fixture, namespace, agent, revisionId, url, control } = await deploymentFixture(t);
        const member = await fixture.createNamespaceMember(
          "record-reader",
          namespace.id,
          AGENT_READ,
        );
        const { page } = await newPage(t, fixture);
        await trackSettledFetches(page);
        await page.clock.install();
        await login(
          page,
          fixture,
          detailUrl(fixture, namespace.id, agent.id, revisionId, "deployment").href,
          member.credentials,
        );
        const card = page.locator(".version-deployment-record");
        const activity = page.getByRole("region", { name: "Deployment activity" });
        const refresh = card.getByRole("button", { name: "Refresh record", exact: true });
        await card.getByText("Recorded outcome: Queued", { exact: true }).waitFor();
        await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 100));
        const held = callbackGate("the held polled record read");
        const release = Promise.withResolvers<void>();
        t.after(() => release.resolve());
        const responses: number[] = [];
        page.on("response", (response) => {
          if (response.url() === url) {
            responses.push(response.status());
          }
        });
        let first = true;
        await page.route(url, async (route) => {
          if (!first) {
            await route.continue();
            return;
          }
          first = false;
          await held.run(async () => {
            // A late success was fetched before revocation. A transient response is
            // fetched after revocation is lifted, without any successful record read.
            const response = delayed === 200 ? await route.fetch() : null;
            if (response) {
              assert.equal(response.status(), 200);
              assert.equal((await response.json()).data.deploymentId, revisionId);
            }
            held.resolve();
            await release.promise;
            if (response) {
              await route.fulfill({ response });
            } else {
              await route.continue();
            }
          });
        });
        await page.clock.runFor(DEPLOYMENT_POLL_MS + 1);
        await held.reached();
        if (refusal === 403) {
          denyRevisionRead(fixture, namespace, { id: revisionId });
        } else {
          control.missingRevision = true;
        }
        const denied = page.waitForResponse(url);
        await refresh.focus();
        await refresh.hover();
        await refresh.press("Enter");
        const response = await denied;
        assert.equal(response.status(), refusal);
        const body = await response.json();
        assert.equal(body.data, undefined);
        assert.equal(body.error.code, refusal === 403 ? "FORBIDDEN" : "NOT_FOUND");
        const notice =
          refusal === 403
            ? body.error.message
            : "Resource unavailable in this Namespace. Check the ID and your access.";
        await card.getByText(notice, { exact: true }).waitFor();
        await activity.getByText(notice, { exact: true }).waitFor();
        assert.doesNotMatch(
          await activity.innerText(),
          /Recorded status:|Waiting for a worker claim/,
        );
        assert.deepEqual(responses, [refusal]);
        assert.equal(await hasFocus(refresh), true);
        if (refusal === 403) {
          fixture.policy.restrictions.pop();
        }
        control.missingRevision = false;
        control.unavailable = delayed === 503;
        const older = page.waitForResponse(url);
        release.resolve();
        assert.equal((await older).status(), delayed);
        await waitForIdleFetches(page);
        assert.deepEqual(responses, [refusal, delayed]);
        await card.getByText(notice, { exact: true }).waitFor();
        await activity.getByText(notice, { exact: true }).waitFor();
        assert.doesNotMatch(
          await card.innerText(),
          /Recorded outcome:|No persisted startup failure/,
        );
        // Timer-only idle proof uses the clock; private role dogfood uses real time.
        await page.clock.runFor(DEPLOYMENT_POLL_MS * 2 + 100);
        assert.deepEqual(responses, [refusal, delayed]);
        control.unavailable = false;
        control.claimed = true;
        await refresh.press("Enter");
        await card.getByText("Recorded outcome: In progress", { exact: true }).waitFor();
        await activity.getByText("Recorded status: In progress", { exact: true }).waitFor();
        await waitForIdleFetches(page);
        assert.deepEqual(
          responses,
          [refusal, delayed, 200],
          "one fresh selected read restores both panels",
        );
        control.succeeded = true;
        await page.clock.runFor(DEPLOYMENT_POLL_MS + 1);
        await card.getByText("Recorded outcome: Completed", { exact: true }).waitFor();
        await activity.getByText("Recorded status: Completed", { exact: true }).waitFor();
      },
    );
  }
}

test("a selected historical refusal leaves the latest deployment readable", async (t) => {
  const { fixture, namespace, agent, revisionId, url, control } = await deploymentFixture(t);
  const newest = await fixture.deployAgent(namespace.id, agent.id);
  assert.notEqual(newest.id, revisionId);
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const target = detailUrl(fixture, namespace.id, agent.id, revisionId, "deployment");
  const incoming = new URL(target);
  incoming.searchParams.set("unrelated", "discard");
  await loginThroughForm(page, fixture, incoming);
  const agentHeading = page.getByRole("heading", { name: "Keyboard reader", exact: true });
  const listHeading = page.getByRole("heading", { name: "Agents", exact: true });
  await agentHeading.or(listHeading).first().waitFor();
  const landed = new URL(page.url());
  assert.equal(landed.origin, target.origin);
  assert.equal(landed.pathname, target.pathname);
  assert.deepEqual(
    Object.fromEntries(landed.searchParams),
    Object.fromEntries(target.searchParams),
  );
  await page.getByRole("tab", { name: "Deployment", exact: true, selected: true }).waitFor();
  const card = page.locator(".version-deployment-record");
  const recordHeading = card.getByRole("heading", { level: 3 });
  const activity = page.getByRole("region", { name: "Deployment activity" });
  await card.getByText("Recorded outcome: Queued", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("Viewing version").inputValue(), revisionId);
  await activity.getByText("Recorded status: Queued", { exact: true }).waitFor();
  await activity.getByText("Most recent visible deployment · v2", { exact: true }).waitFor();
  assert.equal(await recordHeading.innerText(), "v1 deployment record");
  denyRevisionRead(fixture, namespace, { id: revisionId });
  const denied = page.waitForResponse(url);
  await card.getByRole("button", { name: "Refresh record", exact: true }).click();
  assert.equal((await denied).status(), 403);
  await card.getByRole("alert").waitFor();
  const newestUrl = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/deployments/${newest.id}`;
  const latest = page.waitForResponse(newestUrl);
  await activity.getByRole("button", { name: "Refresh deployment", exact: true }).click();
  const response = await latest;
  assert.equal(response.status(), 200);
  assert.equal((await response.json()).data.deploymentId, newest.id);
  await waitForIdleFetches(page);
  await activity.getByText("Recorded status: Queued", { exact: true }).waitFor();
  await card.getByRole("alert").waitFor();
  assert.doesNotMatch(await card.innerText(), /Recorded outcome:/);
  assert.equal(await recordHeading.innerText(), "Deployment record");
  fixture.policy.restrictions.pop();
  control.claimed = true;
  await card.getByRole("button", { name: "Refresh record", exact: true }).click();
  await card.getByText("Recorded outcome: In progress", { exact: true }).waitFor();
  assert.equal(await recordHeading.innerText(), "v1 deployment record");
  await activity.getByText("Recorded status: Queued", { exact: true }).waitFor();
});

// An earlier activity success may settle while a selected-record refusal is pending.
// Its render generation must not erase the subsequently delivered authorization decision.
for (const refusal of [403, 404] as const) {
  test(`selected ${refusal} survives an earlier activity success`, async (t) => {
    const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
    const { fixture, namespace, agent, revisionId, url, control } = await deploymentFixture(t);
    const { page } = await newPage(t, fixture);
    await trackSettledFetches(page);
    await page.clock.install();
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, revisionId, "deployment").href,
    );
    const card = page.locator(".version-deployment-record");
    const activity = page.getByRole("region", { name: "Deployment activity" });
    const refresh = card.getByRole("button", { name: "Refresh record", exact: true });
    await card.getByText("Recorded outcome: Queued", { exact: true }).waitFor();
    await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 100));
    await waitForIdleFetches(page);
    const captured = [
      callbackGate("the first held record read"),
      callbackGate("the second held record read"),
    ] as const;
    const release = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
    t.after(() => release.forEach((gate) => gate.resolve()));
    let requests = 0;
    const replies: number[] = [];
    page.on("response", (response) => {
      if (response.url() === url) {
        replies.push(response.status());
      }
    });
    await page.route(url, async (route) => {
      const index = requests++;
      if (index !== 0 && index !== 1) {
        await route.continue();
        return;
      }
      await captured[index].run(async () => {
        const response = await route.fetch();
        assert.equal(response.status(), index === 0 ? 200 : refusal);
        const body = await response.json();
        if (index === 0) {
          assert.equal(body.data.deploymentId, revisionId);
        } else {
          assert.equal(body.data, undefined);
          assert.equal(body.error.code, refusal === 403 ? "FORBIDDEN" : "NOT_FOUND");
        }
        captured[index].resolve();
        await release[index].promise;
        await route.fulfill({ response });
      });
    });
    await page.clock.runFor(DEPLOYMENT_POLL_MS + 1);
    await captured[0].reached();
    if (refusal === 403) {
      denyRevisionRead(fixture, namespace, { id: revisionId });
    } else {
      control.missingRevision = true;
    }
    await refresh.press("Enter");
    await captured[1].reached();
    assert.equal(await card.locator("button").first().getAttribute("aria-disabled"), "true");
    const accepted = page.waitForResponse(url);
    release[0].resolve();
    assert.equal((await accepted).status(), 200);
    // The shared success has actually rendered, not merely reached the network listener.
    await page.waitForFunction(
      () =>
        document
          .querySelector(".version-deployment-record button")
          ?.getAttribute("aria-disabled") !== "true",
    );
    const denied = page.waitForResponse(url);
    release[1].resolve();
    assert.equal((await denied).status(), refusal);
    await waitForIdleFetches(page);
    assert.deepEqual(replies, [200, refusal]);
    assert.doesNotMatch(await card.innerText(), /Recorded outcome:/);
    assert.doesNotMatch(await activity.innerText(), /Recorded status:/);
    assert.equal(await hasFocus(refresh), true);
    if (refusal === 403) {
      fixture.policy.restrictions.pop();
    }
    control.missingRevision = false;
    const fresh = page.waitForResponse(url);
    await activity.getByRole("button", { name: "Refresh deployment", exact: true }).click();
    assert.equal((await fresh).status(), 200);
    await card.getByText("Recorded outcome: Queued", { exact: true }).waitFor();
    await activity.getByText("Recorded status: Queued", { exact: true }).waitFor();
  });
}

// A selected success replaces older activity work without turning a late refusal
// into a success. Both responses come from the real controller before delivery is held.
for (const delayed of [200, 403] as const) {
  test(`selected success supersedes activity work but honors late ${delayed}`, async (t) => {
    const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
    const { fixture, namespace, agent, revisionId, url, control } = await deploymentFixture(t);
    const member = await fixture.createNamespaceMember("recovery-reader", namespace.id, AGENT_READ);
    const { page } = await newPage(t, fixture);
    await trackSettledFetches(page);
    await page.clock.install();
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, revisionId, "deployment").href,
      member.credentials,
    );
    const card = page.locator(".version-deployment-record");
    const activity = page.getByRole("region", { name: "Deployment activity" });
    const refresh = card.getByRole("button", { name: "Refresh record", exact: true });
    await card.getByText("Recorded outcome: Queued", { exact: true }).waitFor();
    await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 100));
    const held = callbackGate("the held polled record read");
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    if (delayed === 403) {
      denyRevisionRead(fixture, namespace, { id: revisionId });
    }
    let first = true;
    await page.route(url, async (route) => {
      if (!first) {
        await route.continue();
        return;
      }
      first = false;
      await held.run(async () => {
        const response = await route.fetch();
        assert.equal(response.status(), delayed);
        const body = await response.json();
        if (delayed === 200) {
          assert.equal(body.data.deploymentId, revisionId);
          assert.equal(body.data.status, "queued");
        } else {
          assert.equal(body.error.code, "FORBIDDEN");
        }
        held.resolve();
        await release.promise;
        await route.fulfill({ response });
      });
    });
    const replies: number[] = [];
    page.on("response", (response) => {
      if (response.url() === url) {
        replies.push(response.status());
      }
    });
    await page.clock.runFor(DEPLOYMENT_POLL_MS + 1);
    await held.reached();
    if (delayed === 403) {
      fixture.policy.restrictions.pop();
    }
    control.claimed = true;
    await refresh.press("Enter");
    await card.getByText("Recorded outcome: In progress", { exact: true }).waitFor();
    await activity.getByText("Recorded status: In progress", { exact: true }).waitFor();
    assert.deepEqual(replies, [200], "sharing a fresh read sends no second request");
    const late = page.waitForResponse(url);
    release.resolve();
    assert.equal((await late).status(), delayed);
    await waitForIdleFetches(page);
    assert.deepEqual(replies, [200, delayed]);
    if (delayed === 403) {
      assert.doesNotMatch(await card.innerText(), /Recorded outcome:/);
      assert.doesNotMatch(await activity.innerText(), /Recorded status:/);
      // An unchanged denial must stay denied; recovery needs a genuinely authorized read.
      denyRevisionRead(fixture, namespace, { id: revisionId });
      const denied = page.waitForResponse(url);
      await refresh.press("Enter");
      assert.equal((await denied).status(), 403);
      await waitForIdleFetches(page);
      assert.doesNotMatch(await activity.innerText(), /Recorded status:/);
      fixture.policy.restrictions.pop();
      await refresh.press("Enter");
    }
    await card.getByText("Recorded outcome: In progress", { exact: true }).waitFor();
    await activity.getByText("Recorded status: In progress", { exact: true }).waitFor();
    assert.equal(await hasFocus(refresh), true);
  });
}

// This non-browser check proves the fixture's failure injection reaches the real
// status route and IAM evaluator. It does not prove DOM behavior or runtime work.
test("deployment activity fixture returns real scoped Controller responses", async (t) => {
  const { fixture, namespace, agent, revisionId, url, control } = await deploymentFixture(t);
  for (const state of [
    "queued",
    "unavailable",
    "queued",
    "running",
    "denied",
    "missing",
  ] as const) {
    control.unavailable = state === "unavailable";
    control.claimed = state === "running";
    control.missingRevision = state === "missing";
    if (state === "denied") {
      fixture.policy.restrictions.push({
        id: `deny-wire-${revisionId}`,
        namespaceId: namespace.id,
        resourceKind: "agent_revision",
        resourceId: revisionId,
        action: "read",
        effect: "deny",
      });
    } else if (state === "missing") {
      fixture.policy.restrictions.pop();
    }
    const result = await fixture.request("GET", new URL(url).pathname);
    const expected =
      state === "unavailable" ? 503 : state === "denied" ? 403 : state === "missing" ? 404 : 200;
    assert.equal(result.status, expected);
    if (expected === 200) {
      assert.equal(result.data.deploymentId, revisionId);
      assert.equal(result.data.namespaceId, namespace.id);
      assert.equal(result.data.agentId, agent.id);
      assert.equal(result.data.status, state);
    } else {
      assert.equal(result.data, undefined);
      assert.equal(
        result.body.error.code,
        state === "unavailable"
          ? "DEPENDENCY_UNAVAILABLE"
          : state === "denied"
            ? "FORBIDDEN"
            : "NOT_FOUND",
      );
    }
  }
});

// An already reconciled record must not cancel a separate user-requested overview read.
for (const scenario of ["selected first", "overview first", "newer cleanup"] as const) {
  test(`settled terminal overlap preserves ${scenario}`, async (t) => {
    const { fixture, namespace, agent, revisionId, url, control } = await deploymentFixture(t);
    await fixture.activateRevision(namespace.id, agent.id, revisionId, undefined);
    control.succeeded = true;
    control.cleanup = "queued";
    const { page } = await newPage(t, fixture);
    await trackSettledFetches(page);
    await page.clock.install();
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, revisionId, "deployment"),
    );
    const card = page.locator(".version-deployment-record");
    const activity = page.getByRole("region", { name: "Deployment activity" });
    const refresh = activity.getByRole("button", { name: "Refresh deployment" });
    const selectedRefresh = card.getByRole("button", { name: "Refresh record" });
    await card.getByText("Recorded outcome: Completed", { exact: true }).waitFor();
    await waitForIdleFetches(page);
    await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 100));
    const location = page.url();
    // A real admission changes the overview; the same-version control isolates cleanup
    // freshness without replacing the activity panel under test.
    const next =
      scenario === "newer cleanup" ? null : await fixture.deployAgent(namespace.id, agent.id);
    const agentUrl = url.split("/deployments/")[0]!;
    const release = Promise.withResolvers<void>();
    const selectedRelease = Promise.withResolvers<void>();
    const selectedCaptured = callbackGate("the selected version's held record read");
    t.after(() => {
      release.resolve();
      selectedRelease.resolve();
    });
    const captured = [
      callbackGate("the held record read"),
      callbackGate("the held Agent read"),
      callbackGate("the held revisions read"),
    ];
    const counts = { record: 0, agent: 0, revisions: 0, next: 0 };
    page.on("request", (request) => {
      if (request.url() === url) {
        counts.record++;
      }
      if (request.url() === agentUrl) {
        counts.agent++;
      }
      if (request.url().split("?")[0] === `${agentUrl}/revisions`) {
        counts.revisions++;
      }
      if (next && request.url() === `${agentUrl}/deployments/${next.id}`) {
        counts.next++;
      }
    });
    for (const [index, target] of [url, agentUrl, `${agentUrl}/revisions*`].entries()) {
      let first = true;
      await page.route(target, (route) =>
        (first ? captured[index]! : selectedCaptured).run(async () => {
          const response = await route.fetch();
          assert.equal(response.status(), 200);
          const body = (await response.json()).data;
          if (!first) {
            assert.equal(index, 0, "overview must not be reread to resolve an overlap");
            assert.equal(body.cleanup.status, "succeeded");
            selectedCaptured.resolve();
            if (scenario === "overview first") {
              await selectedRelease.promise;
            }
            await route.fulfill({ response });
            return;
          }
          first = false;
          if (index === 0) {
            assert.equal(body.cleanup.status, "queued");
          }
          if (index === 1) {
            assert.equal(body.activeRevisionId, revisionId);
          }
          if (index === 2 && next) {
            assert.ok(body.some((item: { id: string }) => item.id === next.id));
          }
          captured[index]!.resolve();
          await release.promise;
          await route.fulfill({ response });
        }),
      );
    }
    await refresh.click();
    await Promise.all(captured.map((item) => item.reached()));
    assert.equal(await refresh.getAttribute("aria-disabled"), "true");
    // This later genuine GET has the same terminal status but newer cleanup evidence.
    control.cleanup = "succeeded";
    const selected = page.waitForResponse(url);
    await selectedRefresh.press("Enter");
    await selectedCaptured.reached();
    if (scenario === "overview first") {
      release.resolve();
      await page
        .getByLabel("Viewing version")
        .locator(`option[value="${next!.id}"]`)
        .waitFor({ state: "attached" });
      selectedRelease.resolve();
    }
    assert.equal((await selected).status(), 200);
    if (scenario !== "overview first") {
      await selectedRefresh.waitFor();
      if (scenario === "newer cleanup") {
        assert.match(await activity.innerText(), /Revision cleanup completed for this version\./);
        assert.doesNotMatch(await activity.innerText(), /Revision cleanup pending/);
        assert.equal(await refresh.getAttribute("aria-disabled"), "true");
        assert.equal(await hasFocus(selectedRefresh), true);
      }
      release.resolve();
    }
    await waitForIdleFetches(page);
    assert.equal(page.url(), location);
    assert.equal(await hasFocus(selectedRefresh), true);
    assert.equal(await refresh.getAttribute("aria-disabled"), "false");
    if (next) {
      assert.match(await page.locator("main").innerText(), /v2/);
      assert.equal(await page.getByLabel("Viewing version").inputValue(), revisionId);
    } else {
      await activity
        .getByText("Revision cleanup completed for this version.", { exact: true })
        .waitFor();
      assert.doesNotMatch(await activity.innerText(), /Revision cleanup pending/);
    }
    await card.getByText("Recorded outcome: Completed", { exact: true }).waitFor();
    assert.deepEqual(counts, { record: 2, agent: 1, revisions: 1, next: next ? 1 : 0 });
    t.diagnostic(
      JSON.stringify({
        scenario,
        counts,
        selected: await page.getByLabel("Viewing version").inputValue(),
      }),
    );
  });
}

// These settled overlaps exercise the overview path, including its ability to
// replace the activity panel. A refusal must win before that replacement occurs.
for (const scenario of [
  "old 403",
  "old 404",
  "new 403",
  "new 404",
  "mixed 401",
  "navigation",
] as const) {
  test(`settled terminal overlap honors ${scenario}`, async (t) => {
    const { fixture, namespace, agent, revisionId, url, control } = await deploymentFixture(t);
    await fixture.activateRevision(namespace.id, agent.id, revisionId, undefined);
    control.succeeded = true;
    const { page } = await newPage(t, fixture);
    await trackSettledFetches(page);
    await page.clock.install();
    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, revisionId, "deployment"),
    );
    const card = page.locator(".version-deployment-record");
    const activity = page.getByRole("region", { name: "Deployment activity" });
    await card.getByText("Recorded outcome: Completed", { exact: true }).waitFor();
    await waitForIdleFetches(page);
    await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 100));
    await fixture.deployAgent(namespace.id, agent.id);
    const agentUrl = url.split("/deployments/")[0]!;
    const release = Promise.withResolvers<void>();
    const captured = [
      callbackGate("the held record read"),
      callbackGate("the held Agent read"),
      callbackGate("the held revisions read"),
    ];
    t.after(() => release.resolve());
    const oldRefusal = scenario.startsWith("old") || scenario === "mixed 401";
    const refusalStatus = scenario.endsWith("404") ? 404 : 403;
    const deny = () => {
      if (scenario.endsWith("404")) {
        control.missingRevision = true;
      } else {
        denyRevisionRead(fixture, namespace, { id: revisionId });
      }
    };
    if (oldRefusal) {
      deny();
    }
    const delivered: number[] = [];
    page.on("response", (response) => {
      if (response.url() === url) {
        delivered.push(response.status());
      }
    });
    for (const [index, target] of [url, agentUrl, `${agentUrl}/revisions*`].entries()) {
      let first = true;
      await page.route(target, async (route) => {
        if (!first) {
          await route.continue();
          return;
        }
        first = false;
        await captured[index]!.run(async () => {
          // Obtain the real denial before expiring sessions. The same read batch
          // then contains both 403 and 401; authentication must take precedence.
          if (scenario === "mixed 401" && index !== 0) {
            await captured[0]!.reached();
            expireSessions(fixture);
          }
          const response = await route.fetch();
          let expected = 200;
          if (index === 0 && oldRefusal) {
            expected = refusalStatus;
          } else if (scenario === "mixed 401" && index !== 0) {
            expected = 401;
          }
          assert.equal(response.status(), expected);
          const body = await response.json();
          if (expected !== 200) {
            assert.ok(body.error.code);
          } else if (index === 0) {
            assert.equal(body.data.status, "succeeded");
          }
          captured[index]!.resolve();
          await release.promise;
          await route.fulfill({ response });
        });
      });
    }
    await activity.getByRole("button", { name: "Refresh deployment" }).click();
    await Promise.all(captured.map((item) => item.reached()));
    if (scenario === "navigation") {
      await page.getByRole("link", { name: "Agents", exact: true }).click();
    } else if (scenario !== "mixed 401") {
      if (oldRefusal) {
        control.missingRevision = false;
        if (scenario.endsWith("403")) {
          fixture.policy.restrictions.pop();
        }
      } else {
        deny();
      }
      const response = page.waitForResponse(url);
      await card.getByRole("button", { name: "Refresh record" }).press("Enter");
      assert.equal((await response).status(), oldRefusal ? 200 : refusalStatus);
      // Wait for the selected response handler before delivering the older batch.
      await card.getByRole("button", { name: "Refresh record", exact: true }).waitFor();
    }
    release.resolve();
    await waitForIdleFetches(page);
    if (scenario === "mixed 401") {
      await page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
    } else if (scenario === "navigation") {
      assert.equal(new URL(page.url()).pathname, "/console/agents");
      assert.equal(await activity.count(), 0);
    } else {
      assert.doesNotMatch(await card.innerText(), /Recorded outcome:/);
      assert.doesNotMatch(await activity.innerText(), /Recorded status:/);
      assert.deepEqual(delivered, oldRefusal ? [200, refusalStatus] : [refusalStatus, 200]);
    }
    t.diagnostic(JSON.stringify({ scenario, delivered }));
  });
}
