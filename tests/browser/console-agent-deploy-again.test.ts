import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { TestContext } from "node:test";
import type { BrowserContextOptions, Page, Request } from "playwright";
import type {
  Agent,
  AgentRevision,
  Namespace,
  PluginDeploymentWarning,
} from "../../packages/contracts/src/index.ts";

import { InMemoryAuditSink } from "../../packages/audit/src/index.ts";
import { apiErrorResponse, proxyErrorResponse } from "../helpers/api-error-response.ts";
import { grantRole } from "../helpers/iam-grants.ts";
import { createRuntimeLogComputeDriver } from "../helpers/runtime-logs.ts";
import {
  persistedDeploymentError,
  routeFailedDeployment,
  apiRequests,
  authorizationDenials,
  denyRevisionRead,
  detailUrl,
  fileBrowser,
  holdRequests,
  login,
  nativeValues,
  newPage,
  nextFrames,
  pathRequests,
} from "./console-agents-browser-helpers.ts";

import {
  deploymentDetailsOpen,
  deploymentRecordUrl,
  showDeploymentTab,
} from "./console-deployment-activity-helpers.ts";
import { responseTo } from "./console-action-helpers.ts";
import { replyWithDifferentAgentId } from "./console-agents-test-support.ts";
import { createReadyConsoleNamespace } from "../helpers/console-ready-namespace.ts";
import { createConsoleRepositoryLaunchFixture } from "../helpers/console-repository-launch.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import {
  GENERIC_DENIAL,
  OVERVIEW_REFRESH_FAILED,
  READ_OUTAGE_REASON,
} from "../helpers/refusal-text.mjs";
import { importConsoleModule } from "../helpers/console-browser-module.ts";

type ConsoleFixture = Awaited<ReturnType<typeof createReadyConsoleNamespace>>["fixture"];

function resourceId(value: unknown): Pick<Namespace, "id"> {
  assert.ok(typeof value === "object" && value !== null && "id" in value);
  assert.ok(typeof value.id === "string");
  return { id: value.id };
}

function configuredAgent(value: unknown): Pick<Agent, "id" | "configurationId"> {
  const { id } = resourceId(value);
  assert.ok(typeof value === "object" && value !== null && "configurationId" in value);
  assert.ok(typeof value.configurationId === "string");
  return { id, configurationId: value.configurationId };
}

function numberedRevision(value: unknown): Pick<AgentRevision, "id" | "revision"> {
  const { id } = resourceId(value);
  assert.ok(typeof value === "object" && value !== null && "revision" in value);
  assert.ok(typeof value.revision === "number");
  return { id, revision: value.revision };
}

function permissionData(value: unknown) {
  assert.ok(typeof value === "object" && value !== null && "data" in value);
  const data = value.data;
  assert.ok(typeof data === "object" && data !== null);
  return data;
}

async function noticeLabels(page: Page) {
  const texts: unknown = await page.evaluate((): unknown => Reflect.get(globalThis, "noticeTexts"));
  assert.ok(Array.isArray(texts));
  return texts.map((text: unknown) => {
    assert.ok(typeof text === "string");
    return text.split(" ·")[0];
  });
}

// Failed-version recovery's Deploy again: the API's DEPENDENCY_UNAVAILABLE message says to deploy
// again, and the link opens the draft at its Deploy new version. That button is built only from a
// readable Configuration and only for a caller who may deploy, so the link is offered only once
// both are known (findings 1931, 1933).

// One Chromium for the file; each test still gets its own context.
const browser = fileBrowser();

// An Agent whose v1 keeps serving while its v2 redeploy failed with DEPENDENCY_UNAVAILABLE.
async function failedRedeploy(
  t: TestContext,
  name: string,
  {
    viewport,
    auditSink,
    code = "DEPENDENCY_UNAVAILABLE",
  }: {
    viewport?: BrowserContextOptions["viewport"];
    auditSink?: InMemoryAuditSink;
    code?: "DEPENDENCY_UNAVAILABLE" | "RUNTIME_MODEL_PROBE_FAILED";
  } = {},
) {
  const { fixture, namespace: namespaceValue }: { fixture: ConsoleFixture; namespace: unknown } =
    await createReadyConsoleNamespace(t, name, {
      computeDriver: createRuntimeLogComputeDriver(),
      agentRuntimeLogs: { enabled: true, cursorSecret: `console-logs-${randomUUID()}` },
      ...(auditSink ? { auditSink } : {}),
    });
  const namespace = resourceId(namespaceValue);
  const agent = configuredAgent(
    await fixture.createAgent(namespace.id, `${name} Agent`, nativeValues("v1")),
  );
  const active = {
    revision: resourceId((await fixture.seedActiveAgentRevision(namespace.id, agent.id)).revision),
  };
  const failed = resourceId(await fixture.deployAgent(namespace.id, agent.id));
  const { page } = await newPage(t, fixture, {
    browser,
    ...(viewport ? { context: { viewport } } : {}),
  });
  await routeFailedDeployment(page, fixture, {
    namespaceId: namespace.id,
    agentId: agent.id,
    deploymentId: failed.id,
    code,
  });
  const configurationUrl = `${fixture.origin}/namespaces/${namespace.id}/configurations/${agent.configurationId}`;
  return { fixture, namespace, agent, active, page, configurationUrl };
}

const recoveryOf = (page: Page) => page.getByRole("region", { name: "Deployment needs attention" });

// Records whether a Deploy again link was ever in the page, so a link shown and then withdrawn
// still fails. Install it before the page loads.
function watchDeployAgain() {
  const observed = Object.assign(globalThis, { deployAgainSeen: false });
  const check = () => {
    for (const node of globalThis.document.querySelectorAll(".deployment-recovery a")) {
      if (node.textContent === "Deploy again") {
        observed.deployAgainSeen = true;
      }
    }
  };
  new globalThis.MutationObserver(check).observe(globalThis.document, {
    childList: true,
    subtree: true,
    characterData: true,
  });
}

// The failed deployment's own message says to deploy again; the page's 503 answer for a read.
const unavailable = apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again later.");

// A Namespace member whose role grants Agent deploy and log reading but no Configuration read.
function deployerWithoutConfiguration(fixture: ConsoleFixture, namespace: Pick<Namespace, "id">) {
  return fixture.createAccountWithPolicy("deployer-without-configuration", (principal) => {
    grantRole(fixture.policy, principal.id, {
      id: "role-deployer-without-configuration",
      resource: undefined,
      namespaceId: namespace.id,
      permissions: {
        namespace: ["read"],
        agent: ["read", "deploy", "read_logs"],
        agent_revision: ["read"],
      },
    });
  });
}

// A deployer who cannot read the Configuration lands on the serving version's tabs, where the page
// has no other reason to read it. Recovery used to treat "not yet denied" as readable and offered
// Deploy again as its primary action; the draft it opened then had no Deploy new version (finding
// 1931). The page now reads the Configuration first; the API's 403 keeps Logs as the primary action,
// and the tab remembers the denial, so it is audited once.
for (const tab of ["configuration", "logs", "channels"]) {
  test(`A deployer who cannot read the Configuration gets no Deploy again on v1's ${tab} tab`, async (t) => {
    const auditSink = new InMemoryAuditSink();
    const { fixture, namespace, agent, active, page, configurationUrl } = await failedRedeploy(
      t,
      `Deploy again denied ${tab}`,
      { auditSink },
    );
    const deployer = await deployerWithoutConfiguration(fixture, namespace);
    await page.addInitScript(watchDeployAgain);
    const permissions = page.waitForResponse((response) =>
      response.url().endsWith(`/agents/${agent.id}/permissions`),
    );
    const configurationRead = responseTo(page, "GET", configurationUrl);

    await login(
      page,
      fixture,
      detailUrl(fixture, namespace.id, agent.id, active.revision.id, tab),
      deployer.credentials,
    );
    assert.equal((await configurationRead).status(), 403, "Configuration GET status");
    // The API's own answer: this caller may deploy.
    const answer = permissionData(await (await permissions).json());
    assert.ok("deploy" in answer);
    assert.equal(answer.deploy, true);
    const recovery = recoveryOf(page);
    const error = persistedDeploymentError("DEPENDENCY_UNAVAILABLE");
    assert.ok(error);
    await recovery.getByText(error.message, { exact: false }).waitFor();
    const logs = recovery.getByRole("link", { name: "Open v2 Logs" });
    await logs.waitFor();
    await nextFrames(page);
    assert.equal(await logs.getAttribute("class"), "button button--primary");
    assert.equal(await recovery.getByRole("link", { name: "Deploy again" }).count(), 0);
    assert.equal(
      await page.evaluate((): unknown => Reflect.get(globalThis, "deployAgainSeen")),
      false,
    );
    const denials: unknown = authorizationDenials(auditSink, "openclaw.configurations.read");
    assert.ok(Array.isArray(denials));
    assert.equal(denials.length, 1);
  });
}

// A read that fails for another reason proves nothing either. The page asks once: switching tabs
// renders recovery again in place without repeating the read.
test("A failed Configuration read leaves Deploy again hidden and is not repeated", async (t) => {
  const { fixture, namespace, agent, active, page, configurationUrl } = await failedRedeploy(
    t,
    "Deploy again unavailable",
  );
  await page.route(configurationUrl, (route) =>
    route.request().method() === "GET" ? route.fulfill(unavailable) : route.fallback(),
  );
  await page.addInitScript(watchDeployAgain);
  const requests = apiRequests(page, fixture.origin);
  const configurationRead = responseTo(page, "GET", configurationUrl);

  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
  );
  assert.equal((await configurationRead).status(), 503, "Configuration GET status");
  const recovery = recoveryOf(page);
  const logs = recovery.getByRole("link", { name: "Open v2 Logs" });
  await logs.waitFor();
  await nextFrames(page);
  assert.equal(await recovery.getByRole("link", { name: "Deploy again" }).count(), 0);

  // Role-agnostic: the tab strip's controls are buttons today and may become tabs.
  await page.locator(".agent-tabs").getByText("Channels", { exact: true }).click();
  await page.waitForURL((next) => next.searchParams.get("tab") === "channels");
  await nextFrames(page);
  await nextFrames(page);
  const configurationPath = new URL(configurationUrl).pathname;
  assert.equal(pathRequests(requests, "GET", configurationPath).length, 1);
  assert.equal(await logs.getAttribute("class"), "button button--primary");
  assert.equal(
    await page.evaluate((): unknown => Reflect.get(globalThis, "deployAgainSeen")),
    false,
  );
});

// On the draft, its own Configuration read decides: a read that fails for another reason than a
// denial leaves no Deploy again either.
test("The draft offers no Deploy again when its Configuration read fails", async (t) => {
  const { fixture, namespace, agent, page, configurationUrl } = await failedRedeploy(
    t,
    "Deploy again draft unavailable",
  );
  await page.route(configurationUrl, (route) =>
    route.request().method() === "GET" ? route.fulfill(unavailable) : route.fallback(),
  );
  await page.addInitScript(watchDeployAgain);
  const configurationRead = responseTo(page, "GET", configurationUrl);

  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  assert.equal((await configurationRead).status(), 503, "Configuration GET status");
  const recovery = recoveryOf(page);
  const logs = recovery.getByRole("link", { name: "Open v2 Logs" });
  await logs.waitFor();
  await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();
  await nextFrames(page);
  assert.equal(await logs.getAttribute("class"), "button button--primary");
  assert.equal(await recovery.getByRole("link", { name: "Deploy again" }).count(), 0);
  assert.equal(
    await page.evaluate((): unknown => Reflect.get(globalThis, "deployAgainSeen")),
    false,
  );
});

// Deploy again waits for that read: while it is held the banner offers Logs, and only its success
// adds Deploy again as the primary action.
test("Recovery on another version offers Deploy again only after the Configuration read succeeds", async (t) => {
  const { fixture, namespace, agent, active, page, configurationUrl } = await failedRedeploy(
    t,
    "Deploy again held",
  );
  const read = await holdRequests(t, page, configurationUrl, { method: "GET", once: true });

  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
  );
  const recovery = recoveryOf(page);
  const logs = recovery.getByRole("link", { name: "Open v2 Logs" });
  await logs.waitFor();
  await read.requested;
  await nextFrames(page);
  assert.equal(await recovery.getByRole("link", { name: "Deploy again" }).count(), 0);
  assert.equal(await logs.getAttribute("class"), "button button--primary");

  read.release();
  const again = recovery.getByRole("link", { name: "Deploy again" });
  await again.waitFor();
  assert.equal(await again.getAttribute("class"), "button button--primary");
});

// Opens Deploy again from v1's Configuration tab with the draft's own Configuration read held, and
// waits until the draft page shows while that read is still out: its Deploy new version card does
// not exist yet, so the link's focus waits for it.
async function deployAgainWithHeldDraft(t: TestContext, name: string) {
  const setup = await failedRedeploy(t, name, { viewport: { width: 390, height: 844 } });
  const { fixture, namespace, agent, active, page, configurationUrl } = setup;
  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
  );
  const again = recoveryOf(page).getByRole("link", { name: "Deploy again" });
  await again.waitFor();
  await page.locator('.content [aria-live="polite"][aria-busy="false"]').waitFor();
  // The v1 page's read has settled; hold the draft page's.
  const draftRead = await holdRequests(t, page, configurationUrl, { method: "GET", once: true });
  await again.click();
  await page.waitForURL((next) => next.searchParams.get("revision") === "draft");
  await draftRead.requested;
  await page.waitForFunction(
    () =>
      globalThis.document.querySelector(".agent-detail-pending") === null &&
      globalThis.document.activeElement?.closest(".agent-tabs") &&
      globalThis.document.activeElement.textContent === "Configuration",
  );
  assert.equal(await page.getByRole("button", { name: "Deploy new version" }).count(), 0);
  return { ...setup, draftRead };
}

// The draft page can show before its Configuration read lands (finding 1933). The link's focus
// then waits for that read and lands on Deploy new version, in view at phone width.
test("Deploy again focuses Deploy new version once a held draft read lands", async (t) => {
  const { page, draftRead } = await deployAgainWithHeldDraft(t, "Deploy again deferred");

  draftRead.release();
  await page.waitForFunction(() => {
    const active = globalThis.document.activeElement;
    const box = active?.getBoundingClientRect();
    return (
      active?.textContent === "Deploy new version" &&
      box !== undefined &&
      box.top >= 0 &&
      box.bottom <= globalThis.innerHeight
    );
  });
});

// A reader who moved focus elsewhere while the draft read was out is not pulled to Deploy new
// version when it lands.
test("Deploy again leaves focus the reader moved while the draft read was held", async (t) => {
  const { page, draftRead } = await deployAgainWithHeldDraft(t, "Deploy again moved on");
  const agents = page.getByRole("link", { name: "← Agents" });
  await agents.focus();

  draftRead.release();
  await page.getByRole("button", { name: "Deploy new version" }).waitFor();
  await nextFrames(page);
  assert.equal(
    await page.evaluate(() => globalThis.document.activeElement?.textContent),
    "← Agents",
  );
});

// Deploy again leads to Deploy new version, so it needs a positive deploy answer. A permission read
// that fails leaves that unknown, and the banner offers Logs only (finding 1933), even on the draft
// whose Configuration read succeeded.
test("Recovery offers no Deploy again when the caller's permission answer fails", async (t) => {
  const { fixture, namespace, agent, page } = await failedRedeploy(
    t,
    "Deploy again unknown permission",
  );
  await page.route(
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}/permissions`,
    (route) => route.fulfill(unavailable),
  );
  await page.addInitScript(watchDeployAgain);

  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  const recovery = recoveryOf(page);
  const logs = recovery.getByRole("link", { name: "Open v2 Logs" });
  await logs.waitFor();
  // The draft's Configuration read succeeded, so only the permission answer withholds the link.
  await page.getByRole("button", { name: "Deploy new version" }).waitFor();
  await nextFrames(page);
  assert.equal(await logs.getAttribute("class"), "button button--primary");
  assert.equal(await recovery.getByRole("link", { name: "Deploy again" }).count(), 0);
  assert.equal(
    await page.evaluate((): unknown => Reflect.get(globalThis, "deployAgainSeen")),
    false,
  );
});

// A startup model check failure sends the caller to the draft's Configuration. A deployer without
// update gets "Open draft", whose only step is Deploy new version, and that is built only
// from a readable Configuration. The link used to follow "not yet denied" and opened a draft without
// it (finding 1944); it now waits for the same read as Deploy again.
test("A deployer who cannot read the Configuration gets no Open draft", async (t) => {
  const auditSink = new InMemoryAuditSink();
  const { fixture, namespace, agent, active, page, configurationUrl } = await failedRedeploy(
    t,
    "Open draft denied",
    { auditSink, code: "RUNTIME_MODEL_PROBE_FAILED" },
  );
  const deployer = await deployerWithoutConfiguration(fixture, namespace);
  await page.addInitScript(() => {
    const observed = Object.assign(globalThis, { openDraftSeen: false });
    new globalThis.MutationObserver(() => {
      for (const node of globalThis.document.querySelectorAll(".deployment-recovery a")) {
        if (node.textContent === "Open draft") {
          observed.openDraftSeen = true;
        }
      }
    }).observe(globalThis.document, { childList: true, subtree: true, characterData: true });
  });
  const permissions = page.waitForResponse((response) =>
    response.url().endsWith(`/agents/${agent.id}/permissions`),
  );
  const configurationRead = responseTo(page, "GET", configurationUrl);

  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "configuration"),
    deployer.credentials,
  );
  assert.equal((await configurationRead).status(), 403, "Configuration GET status");
  const answer = permissionData(await (await permissions).json());
  assert.ok("deploy" in answer && "update" in answer);
  assert.equal(answer.deploy, true);
  assert.equal(answer.update, false);
  const recovery = recoveryOf(page);
  await recovery
    .getByText("v2 failed its startup model check (RUNTIME_MODEL_PROBE_FAILED).", { exact: false })
    .waitFor();
  const logs = recovery.getByRole("link", { name: "Open v2 Logs" });
  await logs.waitFor();
  // The link used to render with Logs, before any Configuration read.
  assert.equal(await page.evaluate((): unknown => Reflect.get(globalThis, "openDraftSeen")), false);
  await nextFrames(page);
  assert.equal(await logs.getAttribute("class"), "button button--primary");
  assert.equal(await recovery.getByRole("link", { name: "Open draft" }).count(), 0);
  assert.equal(await page.evaluate((): unknown => Reflect.get(globalThis, "openDraftSeen")), false);
  const denials: unknown = authorizationDenials(auditSink, "openclaw.configurations.read");
  assert.ok(Array.isArray(denials));
  assert.equal(denials.length, 1);
});

// A deployer who can read it gets the link once the read succeeds, not before.
test("Open draft waits for the Configuration read to succeed", async (t) => {
  const { fixture, namespace, agent, active, page, configurationUrl } = await failedRedeploy(
    t,
    "Open draft held",
    { code: "RUNTIME_MODEL_PROBE_FAILED" },
  );
  const deployer = await fixture.createAccountWithPolicy("deployer-reads-configuration", (p) => {
    grantRole(fixture.policy, p.id, {
      id: "role-deployer-reads-configuration",
      resource: undefined,
      namespaceId: namespace.id,
      permissions: {
        namespace: ["read"],
        agent: ["read", "deploy", "read_logs"],
        agent_revision: ["read"],
        configuration: ["read"],
      },
    });
  });
  const read = await holdRequests(t, page, configurationUrl, { method: "GET", once: true });

  await login(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, active.revision.id, "logs"),
    deployer.credentials,
  );
  const recovery = recoveryOf(page);
  const logs = recovery.getByRole("link", { name: "Open v2 Logs" });
  await logs.waitFor();
  const openDraft = recovery.getByRole("link", { name: "Open draft" });
  assert.equal(await openDraft.count(), 0);
  await read.requested;
  await nextFrames(page);
  assert.equal(await openDraft.count(), 0);
  assert.equal(await logs.getAttribute("class"), "button button--primary");

  read.release();
  await openDraft.waitFor();
});

// While v2 deploys, v1 is still the current version. Right after Deploy new version the page
// selected v2 and called it "Historical" beside "Selected version v1" until the deployment
// finished (finding 2065). Its notice says it is deploying until it becomes current. `record`
// drives the newest deployment's answer: its status, or an error while `fail` holds an HTTP
// status (503, 403, 429); `agentFail` answers the Agent read with a 503. `recordReads` counts the
// newest deployment's reads, and `warnings` are its startup warnings. With `older`, a version
// admitted before the deploying one is neither current nor deploying.
// The record route sends no 429: that one comes from a rate limit in front of the API.
const failure = (status: 429 | 403 | 503) =>
  status === 429
    ? proxyErrorResponse(429)
    : status === 403
      ? apiErrorResponse(403, "FORBIDDEN", GENERIC_DENIAL)
      : apiErrorResponse(503, "DEPENDENCY_UNAVAILABLE", "Try again.");
const UNAVAILABLE = failure(503);

async function createVersionFixture(
  t: TestContext,
  name: string,
  { older = false, recordOperations = false } = {},
) {
  const { fixture, namespace: namespaceValue }: { fixture: ConsoleFixture; namespace: unknown } =
    await createReadyConsoleNamespace(t, name, { recordOperations });
  const namespace = resourceId(namespaceValue);
  const agent = resourceId(
    await fixture.createAgent(namespace.id, `${name} Agent`, nativeValues("v1")),
  );
  const current = resourceId(
    (await fixture.seedActiveAgentRevision(namespace.id, agent.id)).revision,
  );
  const previous = older ? resourceId(await fixture.deployAgent(namespace.id, agent.id)) : null;
  const next = numberedRevision(await fixture.deployAgent(namespace.id, agent.id));
  const { page } = await newPage(t, fixture, { browser });
  return { fixture, namespace, agent, current, previous, next, page };
}

async function deployingVersion(
  t: TestContext,
  name: string,
  {
    status = "running",
    older = false,
    hideCurrent = false,
    beforeLogin,
  }: {
    status?: "queued" | "running" | "succeeded";
    older?: boolean;
    hideCurrent?: boolean;
    beforeLogin?: (
      page: Page,
      resources: {
        namespace: Pick<Namespace, "id">;
        agent: Pick<Agent, "id">;
        current: Pick<AgentRevision, "id">;
        next: Pick<AgentRevision, "id" | "revision">;
      },
    ) => ReturnType<Page["route"]>;
  } = {},
) {
  const { fixture, namespace, agent, current, previous, next, page } = await createVersionFixture(
    t,
    name,
    { older },
  );
  if (hideCurrent) {
    denyRevisionRead(fixture, namespace, current);
  }
  const record: {
    status: "queued" | "running" | "succeeded" | "failed";
    fail: false | 503 | 403 | 429;
    agentFail: boolean;
    recordReads: number;
    warnings: PluginDeploymentWarning[];
  } = { status, fail: false, agentFail: false, recordReads: 0, warnings: [] };
  await page.route(
    (url) => url.pathname === `/namespaces/${namespace.id}/agents/${agent.id}`,
    (route) =>
      record.agentFail && route.request().method() === "GET"
        ? route.fulfill(UNAVAILABLE)
        : route.fallback(),
  );
  await page.route(deploymentRecordUrl(fixture, namespace.id, agent.id, next.id), (route) => {
    record.recordReads += 1;
    return record.fail
      ? route.fulfill(failure(record.fail))
      : route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            data: {
              deploymentId: next.id,
              namespaceId: namespace.id,
              agentId: agent.id,
              status: record.status,
              error:
                record.status === "failed"
                  ? persistedDeploymentError("DEPENDENCY_UNAVAILABLE")
                  : null,
              warnings: record.warnings,
              progress: null,
            },
            meta: { requestId: "req_test_deploying_label" },
          }),
        });
  });
  await page.clock.install({ time: new Date("2026-10-20T12:00:00Z") });
  await beforeLogin?.(page, { namespace, agent, current, next });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, next.id, "configuration"));
  const summary = page.getByRole("region", { name: "Agent state at a glance" });
  const outcome = { queued: "Queued", running: "In progress", succeeded: "Completed" }[status];
  await summary.getByText(`v${next.revision} · ${outcome}`, { exact: true }).waitFor();
  if (status !== "succeeded") {
    await page.getByText(/^Deploying version · read-only admitted snapshot/).waitFor();
  }
  return { fixture, namespace, agent, current, previous, next, page, record, summary };
}

test("The latest snapshot stays read-only without a deployment label until its first successful read", async (t) => {
  const { fixture, namespace, agent, next, page } = await createVersionFixture(
    t,
    "First status read",
    { recordOperations: true },
  );
  const recordUrl = deploymentRecordUrl(fixture, namespace.id, agent.id, next.id);
  const firstRead = await holdRequests(t, page, recordUrl, {
    method: "GET",
    once: true,
    fulfill: UNAVAILABLE,
  });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, next.id, "configuration"));
  await firstRead.requested;
  const summary = page.getByRole("region", { name: "Agent state at a glance" });
  const notice = page.locator(".version-selection-notice");
  async function checkUnresolved(status: string) {
    await summary.getByText(`v2 · ${status}`, { exact: true }).waitFor();
    await notice.waitFor();
    const text = await notice.innerText();
    assert.match(text, /read-only/i);
    assert.doesNotMatch(text, /historical|deploying/i);
  }
  await checkUnresolved("Loading…");

  // Hold the automatic retry so recovery cannot hide a false label after the 503.
  const retry = await holdRequests(t, page, recordUrl, { method: "GET", once: true });
  const failed = page.waitForResponse(recordUrl);
  firstRead.release();
  assert.equal((await failed).status(), 503);
  await retry.requested;
  await checkUnresolved("Unavailable");

  const recovered = page.waitForResponse(recordUrl);
  retry.release();
  assert.equal((await recovered).status(), 200);
  await summary.getByText("v2 · Queued", { exact: true }).waitFor();
  await page
    .getByText("Deploying version · read-only admitted snapshot.", { exact: true })
    .waitFor();
});

// Every text the version notice shows, in order, from now on.
const watchNotice = (page: Page) =>
  page.evaluate(() => {
    const seen: string[] = [];
    Object.assign(globalThis, { noticeTexts: seen });
    const note = () => {
      const text = globalThis.document.querySelector(".version-selection-notice")?.textContent;
      if (text && seen.at(-1) !== text) {
        seen.push(text);
      }
    };
    new globalThis.MutationObserver(note).observe(globalThis.document.body, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  });

test("A completed deployment waits for the Agent read before labelling the version Current", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { fixture, namespace, agent, current, next, page, record, summary } =
    await deployingVersion(t, "Deploying label");
  // v1 is still the version selected for service.
  assert.equal(await summary.getByText("v1", { exact: true }).count(), 1);
  assert.equal(await page.getByText(/^Historical version/).count(), 0);

  // v1 itself is still the current version.
  await page.goto(detailUrl(fixture, namespace.id, agent.id, current.id, "configuration").href);
  await page.getByText(/^Current version · read-only admitted snapshot/).waitFor();
  await page.goBack();
  await page.getByText(/^Deploying version · read-only admitted snapshot/).waitFor();

  // The record completes before the Agent read tells us v2 is current.
  const selection = await holdRequests(
    t,
    page,
    `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`,
    { method: "GET", once: true },
  );
  await watchNotice(page);
  await fixture.activateRevision(namespace.id, agent.id, next.id, current.id);
  record.status = "succeeded";
  await page.clock.runFor(DEPLOYMENT_POLL_MS);
  await selection.requested;
  await summary.getByText("v2 · Completed", { exact: true }).waitFor();
  assert.equal(
    await page.locator(".version-selection-notice").innerText(),
    "Read-only admitted snapshot.",
  );
  selection.release();
  await page.getByText(/^Current version · read-only admitted snapshot/).waitFor();
  await summary.locator("strong").filter({ hasText: /^v2$/ }).waitFor();
  assert.equal(await page.getByText(/^Deploying version/).count(), 0);
  const labels = await noticeLabels(page);
  assert.equal(labels.at(-1), "Current version");
  assert.equal(labels.includes("Historical version"), false, labels.join(" → "));
});

// A finished deployment rereads native admin access, and Open Agent UI swaps between the live
// launch link and the unavailable button in the same place. Keyboard focus on the one replaced
// moves to its replacement instead of dropping to the page (finding 2880), both ways. This
// fixture runs no native admin domain, so the access read answers with the API's own status
// shapes: the deployment completing is what makes the page ask again.
for (const [from, to] of [
  ["unavailable", "available"],
  ["available", "stopped"],
]) {
  test(`Open Agent UI keeps keyboard focus when access goes from ${from} to ${to} after a deployment`, async (t) => {
    const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
    const access = { status: from };
    const { fixture, namespace, agent, current, next, page, record } = await deployingVersion(
      t,
      `Native focus ${from}`,
      {
        beforeLogin: (page, { namespace, agent, current }) =>
          page.route(`**/namespaces/${namespace.id}/agents/${agent.id}/native-admin`, (route) => {
            const host = `${agent.id}.agents.example.test`;
            return route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                data:
                  access.status === "available"
                    ? {
                        status: "available",
                        mode: "admin",
                        host,
                        origin: `https://${host}`,
                        activeRevisionId: current.id,
                        url: `https://${host}/`,
                      }
                    : { status: access.status },
                meta: { requestId: "req_test_native_focus" },
              }),
            });
          }),
      },
    );
    const link = page.getByRole("link", { name: "Open Agent UI", exact: true });
    const unavailable = page.getByRole("button", { name: "Open Agent UI", exact: true });
    const [before, after] = from === "available" ? [link, unavailable] : [unavailable, link];
    await before.waitFor();
    await before.focus();
    access.status = to;
    await fixture.activateRevision(namespace.id, agent.id, next.id, current.id);
    record.status = "succeeded";
    await page.clock.runFor(DEPLOYMENT_POLL_MS);
    await after.waitFor();
    await before.waitFor({ state: "hidden" });
    assert.equal(await after.evaluate((node) => node === globalThis.document.activeElement), true);
  });
}

test("Open Agent UI recovers when the selected version finishes activation", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const access = { routePublished: true, successorSelected: false };
  const { fixture, namespace, agent, current, next, page, record, summary } =
    await deployingVersion(t, "Browser route activation", {
      beforeLogin: (page, { namespace, agent, current, next }) =>
        page.route(`**/namespaces/${namespace.id}/agents/${agent.id}/native-admin`, (route) => {
          if (!access.routePublished) {
            return route.fulfill(UNAVAILABLE);
          }
          const host = `${agent.id}.agents.example.test`;
          return route.fulfill({
            json: {
              data: {
                status: "available",
                mode: "admin",
                host,
                origin: `https://${host}`,
                activeRevisionId: access.successorSelected ? next.id : current.id,
                url: `https://${host}/`,
              },
              meta: { requestId: "req_test_native_activation" },
            },
          });
        }),
    });
  const launch = page.getByRole("link", { name: "Open Agent UI", exact: true });
  await launch.waitFor();
  await showDeploymentTab(page);

  // The worker can select v2 while its browser route is unpublished and deployment is running.
  access.routePublished = false;
  access.successorSelected = true;
  await fixture.activateRevision(namespace.id, agent.id, next.id, current.id);
  await page.getByRole("button", { name: "Refresh deployment", exact: true }).click();
  await page
    .getByText("Service unavailable. The read could not be completed. Try again.")
    .waitFor();
  await summary.getByText("v2 · In progress", { exact: true }).waitFor();
  assert.match(await summary.innerText(), /Selected for service\s+v2/);
  assert.equal(await launch.count(), 0);
  assert.equal(
    await page
      .getByRole("button", { name: "Open Agent UI", exact: true })
      .getAttribute("aria-disabled"),
    "true",
  );

  // Completion changes the deployment outcome while the selected version stays v2.
  access.routePublished = true;
  record.status = "succeeded";
  await page.clock.runFor(DEPLOYMENT_POLL_MS);
  await summary.getByText("v2 · Completed", { exact: true }).waitFor();
  await launch.waitFor({ timeout: 3000 });
  assert.equal(await launch.getAttribute("href"), `https://${agent.id}.agents.example.test/`);
});

test("Open Agent UI recovers when canceling repository edits supersedes the deployment's Agent read", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { fixture, namespace, modelSource, grantModelAccess } =
    await createConsoleRepositoryLaunchFixture(t);
  const agent = await fixture.createAgent(
    namespace.id,
    "Browser route after Cancel",
    createHarnessConfiguration("codex", "gpt-5.1"),
    {
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
    },
  );
  await grantModelAccess(agent);
  const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const provisioned = await fixture.request("POST", `${agentPath}/runtime-credentials`, {
    headers: { origin: fixture.origin },
    body: {},
  });
  assert.equal(provisioned.status, 200, JSON.stringify(provisioned.body));
  // Selection is already saved. The deployment only finishes once Compute publishes the route.
  const { revision } = await fixture.seedActiveAgentRevision(namespace.id, agent.id);
  await fixture.updateAgent(namespace.id, agent.id, {
    configurationId: agent.configurationId,
    repositoryAccess: {
      defaultProfile: "git-full",
      repositories: [{ repositoryRef: "application" }],
    },
  });
  const { page } = await newPage(t, fixture, { browser });
  const agentUrl = new URL(agentPath, fixture.origin).href;
  const host = `${agent.id}.agents.example.test`;
  let complete = false;
  await page.route(deploymentRecordUrl(fixture, namespace.id, agent.id, revision.id), (route) =>
    route.fulfill({
      json: {
        data: {
          deploymentId: revision.id,
          namespaceId: namespace.id,
          agentId: agent.id,
          status: complete ? "succeeded" : "running",
          cleanup: null,
          error: null,
          warnings: [],
          progress: null,
        },
        meta: { requestId: "req_test_native_activation" },
      },
    }),
  );
  await page.route(`${agentUrl}/native-admin`, (route) =>
    complete
      ? route.fulfill({
          json: {
            data: {
              status: "available",
              mode: "admin",
              host,
              origin: `https://${host}`,
              activeRevisionId: revision.id,
              url: `https://${host}/`,
            },
            meta: { requestId: "req_test_native_activation" },
          },
        })
      : route.fulfill(UNAVAILABLE),
  );
  await page.clock.install({ time: new Date("2026-10-20T12:00:00Z") });
  const url = detailUrl(fixture, namespace.id, agent.id, "draft", "repositories");
  await login(page, fixture, url);
  const summary = page.getByRole("region", { name: "Agent state at a glance" });
  const unavailable = page.getByRole("button", { name: "Open Agent UI", exact: true });
  await unavailable.waitFor();
  await summary.getByText("v1 · In progress", { exact: true }).waitFor();
  const savedAccess = page.getByText("Contributor · Agent default", { exact: true });
  await savedAccess.waitFor();
  await page.locator("#repository-default-git-read").check();
  await page.getByText("Read-only · Agent default", { exact: true }).waitFor();

  // Let Cancel refresh the draft and apply the newer Agent response before the poll can
  // reconcile its older overview. Both Agent responses select v1.
  const overview = await holdRequests(t, page, agentUrl, {
    method: "GET",
    once: true,
    afterServer: true,
  });
  complete = true;
  await page.clock.runFor(DEPLOYMENT_POLL_MS);
  await overview.requested;
  await summary.getByText("v1 · Completed", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await savedAccess.waitFor();
  assert.equal(await unavailable.getAttribute("aria-disabled"), "true");

  overview.release();
  const launch = page.getByRole("link", { name: "Open Agent UI", exact: true });
  await launch.waitFor({ timeout: 3000 });
  assert.equal(await launch.getAttribute("href"), `https://${host}/`);
  assert.equal(page.url(), url.href);
});

// A Configuration tab parked while the deployment fails shows Failed when it comes back: a failed
// version that never became current is not history (finding 2403).
test("A deploying version's parked Configuration tab says Failed once the deployment fails", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { page, record } = await deployingVersion(t, "Deploying parked");
  await page.getByRole("tab", { name: "Plugins", exact: true }).click();
  await page.getByRole("tab", { name: "Plugins", exact: true, selected: true }).waitFor();
  record.status = "failed";
  await page.clock.runFor(DEPLOYMENT_POLL_MS);
  await page
    .getByRole("region", { name: "Agent state at a glance" })
    .getByText("v2 · Failed", { exact: true })
    .waitFor();
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByText(/^Failed version · read-only admitted snapshot/).waitFor();
  assert.equal(await page.getByText(/^Deploying version/).count(), 0);
  assert.equal(await page.getByText(/^Historical version/).count(), 0);
});

// A queued deployment is deploying too, and only the deploying version is: an older version
// browsed meanwhile is Historical (finding 2088).
test("A queued version is labelled Deploying, and an older version browsed meanwhile Historical", async (t) => {
  const { fixture, namespace, agent, previous, page } = await deployingVersion(t, "Queued label", {
    status: "queued",
    older: true,
  });
  assert.ok(previous);
  await page.goto(detailUrl(fixture, namespace.id, agent.id, previous.id, "configuration").href);
  await page.getByText(/^Historical version · read-only admitted snapshot/).waitFor();
  assert.equal(await page.getByText(/^Deploying version/).count(), 0);
  await page.goBack();
  await page.getByText(/^Deploying version · read-only admitted snapshot/).waitFor();
});

// A completed deployment whose Agent reread failed kept "Deploying" beside "v2 · Completed"
// (finding 2085). The record says the deployment completed, so the notice says so.
test("A completed deployment whose Agent reread fails is labelled Deployed, not Deploying", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { fixture, namespace, agent, current, next, page, record, summary } =
    await deployingVersion(t, "Deployed label");
  const chooser = page.getByRole("combobox", { name: "Viewing version" });
  const jump = page.getByRole("button", { name: "View current version", exact: true });
  const initialUrl = page.url();
  await jump.focus();
  await watchNotice(page);
  await fixture.activateRevision(namespace.id, agent.id, next.id, current.id);
  record.status = "succeeded";
  record.agentFail = true;
  await page.clock.runFor(DEPLOYMENT_POLL_MS);
  await page.locator(".agent-deployment-attention").getByText(OVERVIEW_REFRESH_FAILED).waitFor();
  await summary.getByText("v2 · Completed", { exact: true }).waitFor();
  await page
    .getByText(
      "Deployed version · read-only admitted snapshot. Its deployment completed, but the current version could not be refreshed.",
      { exact: true },
    )
    .waitFor();
  const labels = await noticeLabels(page);
  assert.equal(labels.includes("Historical version"), false, labels.join(" → "));
  assert.match(await summary.innerText(), /Last known selection\s+v1/);
  assert.equal(
    await chooser.getByRole("option", { name: "v1 · Last known selection", exact: true }).count(),
    1,
  );
  assert.equal(
    await page
      .getByText("The last known selection was v1. Browsing does not deploy or roll back.", {
        exact: true,
      })
      .isVisible(),
    true,
  );
  const lastKnown = page.getByRole("button", { name: "View last known selection", exact: true });
  assert.equal(
    await lastKnown.evaluate((node) => node === globalThis.document.activeElement),
    true,
  );
  assert.equal(await chooser.inputValue(), next.id);
  assert.equal(page.url(), initialUrl);

  record.agentFail = false;
  await showDeploymentTab(page);
  const deploymentUrl = page.url();
  await page.getByRole("button", { name: "Refresh deployment", exact: true }).click();
  await summary.getByText("Selected for service", { exact: true }).waitFor();
  assert.equal(page.url(), deploymentUrl);
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByText("Current version · read-only admitted snapshot.", { exact: true }).waitFor();
  assert.match(await summary.innerText(), /Selected for service\s+v2/);
  assert.equal(
    await chooser.getByRole("option", { name: "v2 · Selected for service", exact: true }).count(),
    1,
  );
  assert.equal(await lastKnown.count(), 0);
  assert.equal(await chooser.inputValue(), next.id);
  // Following the tabs builds the same URL with namespace after revision and tab.
  const returned = new URL(page.url());
  const initial = new URL(initialUrl);
  returned.searchParams.sort();
  initial.searchParams.sort();
  assert.equal(returned.href, initial.href);
});

for (const [status, label] of [
  ["succeeded", "Completed"],
  ["failed", "Failed"],
] satisfies ["succeeded" | "failed", string][]) {
  test(`A ${status} deployment stays visible when the overview returns another Agent`, async (t) => {
    const { fixture, namespace, agent, page, record, summary } = await deployingVersion(
      t,
      "Mismatched overview",
    );
    const agentUrl = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`;
    await page.route(agentUrl, (route) => replyWithDifferentAgentId(route, agent.id, 200));
    record.status = status;
    await showDeploymentTab(page);
    await page.getByRole("button", { name: "Refresh deployment" }).click();

    // Wait for either settled outcome: losing the valid record used to show "Unavailable".
    const result = summary.getByText(`v2 · ${label}`, { exact: true });
    await result.or(summary.getByText("v2 · Unavailable", { exact: true })).waitFor();
    assert.equal(await result.isVisible(), true);
    await page
      .getByText(
        "Current version and version history could not be refreshed. Use the page Refresh control to retry.",
        { exact: true },
      )
      .waitFor();
    assert.equal(await summary.getByText("v1", { exact: true }).isVisible(), true);
  });
}

// One failed status read while v2 still deployed flipped the notice to Historical (the finding
// 2065 mislabel) and stopped polling, so it stayed there after the API recovered (finding 2085).
// The notice keeps the last record's label, polling goes on, and a completion read right after
// the failure still rereads the Agent.
test("One failed status read keeps a deploying version Deploying and polling", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { fixture, namespace, agent, current, next, page, record, summary } =
    await deployingVersion(t, "Status blip");
  await watchNotice(page);
  record.fail = 503;
  await page.clock.runFor(DEPLOYMENT_POLL_MS);
  await summary.getByText("Update delayed.", { exact: true }).waitFor();
  assert.equal(await summary.getByText("v2 · In progress", { exact: true }).isVisible(), true);
  assert.equal(await page.getByText(/^Deploying version · /).count(), 1);
  // The next poll still comes, and it finds the deployment completed.
  record.fail = false;
  await fixture.activateRevision(namespace.id, agent.id, next.id, current.id);
  record.status = "succeeded";
  await page.clock.runFor(DEPLOYMENT_POLL_MS);
  await summary.getByText("v2 · Completed", { exact: true }).waitFor();
  await page.getByText(/^Current version · read-only admitted snapshot/).waitFor();
  const labels = await noticeLabels(page);
  assert.equal(labels.includes("Historical version"), false, labels.join(" → "));
});

// A rate limit is not an answer either: a 429 status read leaves the version Deploying and
// polling goes on, as after a 503.
test("A rate-limited status read keeps a deploying version polling", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { page, record, summary } = await deployingVersion(t, "Status rate limit");
  record.fail = 429;
  await page.clock.runFor(DEPLOYMENT_POLL_MS);
  await summary.getByText("Update delayed.", { exact: true }).waitFor();
  assert.equal(await summary.getByText("v2 · In progress", { exact: true }).isVisible(), true);
  assert.equal(await page.getByText(/^Deploying version · /).count(), 1);
  record.fail = false;
  await page.clock.runFor(DEPLOYMENT_POLL_MS);
  await summary.getByText("Latest update received.", { exact: true }).waitFor();
  await summary.getByText("v2 · In progress", { exact: true }).waitFor();
});

test("Configuration updates when a manual refresh completes after returning to the tab", async (t) => {
  const { fixture, namespace, agent, page, record, summary } = await deployingVersion(
    t,
    "Return during refresh",
  );
  await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 1000));
  await showDeploymentTab(page);
  const agentUrl = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`;
  const held = await holdRequests(t, page, agentUrl, { once: true, method: "GET" });
  record.status = "succeeded";
  await page.getByRole("button", { name: "Refresh deployment" }).click();
  await held.requested;
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByText(/^Deploying version ·/).waitFor();
  const reread = page.waitForResponse(agentUrl);
  held.release();
  const response = await reread;
  assert.equal(response.status(), 200);
  await summary.getByText("v2 · Completed", { exact: true }).waitFor();
  assert.equal(await summary.getByText("v1", { exact: true }).count(), 1);
  assert.match(await page.locator(".version-selection-notice").innerText(), /^Historical version/);
});

// A completed record is not by itself a failed reread: the newest version whose record reads
// completed while the Agent still names v1 current (activation not yet seen, or a stopped Agent
// with no current version) stays Historical, not "Deployed" (internal review of finding 2085).
test("A completed record with no failed Agent reread leaves the newest version Historical", async (t) => {
  const { page } = await deployingVersion(t, "Completed unseen", { status: "succeeded" });
  await page.getByText(/^Historical version · read-only admitted snapshot/).waitFor();
  // The tab is built again from what the page knows now.
  await page.getByRole("tab", { name: "Plugins", exact: true }).click();
  await page.getByRole("tab", { name: "Plugins", exact: true, selected: true }).waitFor();
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByText(/^Historical version · read-only admitted snapshot/).waitFor();
  assert.equal(await page.getByText(/^Deployed version/).count(), 0);
});

for (const refresh of ["manual refresh", "automatic poll"]) {
  test(`Completion during ${refresh} does not mistake a hidden predecessor for a newer version`, async (t) => {
    const { fixture, namespace, agent, current, next, page, record, summary } =
      await deployingVersion(t, "Hidden predecessor", { hideCurrent: true });
    await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 1000));
    await summary.getByText("A version you cannot read", { exact: true }).waitFor();
    const agentUrl = `${fixture.origin}/namespaces/${namespace.id}/agents/${agent.id}`;
    const complete = async () => {
      await fixture.activateRevision(namespace.id, agent.id, next.id, current.id);
      record.status = "succeeded";
    };
    const falseOrder = /newer version|is older/i;
    if (refresh === "manual refresh") {
      await showDeploymentTab(page);
      const recordUrl = deploymentRecordUrl(fixture, namespace.id, agent.id, next.id);
      const gate = Promise.withResolvers<void>();
      t.after(() => gate.resolve());
      await page.route(recordUrl, async (route) => {
        await gate.promise;
        await route.fallback();
      });
      // If Refresh reads the Agent concurrently, let it see v1 before v2 completes.
      const reads: Request[] = [];
      page.on("request", (request) => {
        if (request.url() === agentUrl) {
          reads.push(request);
        }
      });
      const pending = page.waitForRequest(recordUrl);
      await page.getByRole("button", { name: "Refresh deployment" }).click();
      await pending;
      await page.getByRole("tab", { name: "Configuration", exact: true }).click();
      for (const read of reads) {
        const response = await read.response();
        assert.ok(response);
        assert.equal(response.status(), 200);
        assert.equal((await response.json()).data.activeRevisionId, current.id);
      }
      await complete();
      gate.resolve();
      // Wait for either displayed outcome so stale selection fails here, not on a timeout.
      await summary.getByText(/^(v2 · Completed|Newer version hidden)$/).waitFor();
      assert.doesNotMatch(await summary.innerText(), falseOrder);
      assert.equal(reads.length, 1);
    } else {
      const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
      await complete();
      const selection = await holdRequests(t, page, agentUrl, { method: "GET", once: true });
      await page.clock.runFor(DEPLOYMENT_POLL_MS);
      await selection.requested;
      // Success alone cannot order v2 against the last known, unreadable selection.
      assert.doesNotMatch(await summary.innerText(), falseOrder);
      assert.equal(
        await page.locator(".version-selection-notice").innerText(),
        "Read-only admitted snapshot.",
      );
      selection.release();
    }
    await summary.locator("strong").filter({ hasText: /^v2$/ }).waitFor();
    assert.match(await page.locator(".version-selection-notice").innerText(), /^Current version/);
    await summary.getByText("v2 · Completed", { exact: true }).waitFor();
    assert.doesNotMatch(await summary.innerText(), falseOrder);
    assert.equal(record.recordReads, 2);
  });
}

// v3 is current but this reader cannot read it, so completed v2 is the newest version listed and
// already known to be older than the current one. A failed Agent reread on Refresh deployment
// changes nothing about that: v2 stays Historical, not Deployed (internal review of finding 2085).
test("A failed reread leaves the newest readable version Historical under a hidden current one", async (t) => {
  const { fixture, namespace: namespaceValue }: { fixture: ConsoleFixture; namespace: unknown } =
    await createReadyConsoleNamespace(t, "Hidden current");
  const namespace = resourceId(namespaceValue);
  const agent = resourceId(
    await fixture.createAgent(namespace.id, "Hidden current Agent", nativeValues("v1")),
  );
  const first = resourceId(
    (await fixture.seedActiveAgentRevision(namespace.id, agent.id)).revision,
  );
  const next = resourceId(await fixture.deployAgent(namespace.id, agent.id));
  const hidden = resourceId(await fixture.deployAgent(namespace.id, agent.id));
  await fixture.activateRevision(namespace.id, agent.id, hidden.id, first.id);
  denyRevisionRead(fixture, namespace, hidden);
  const { page } = await newPage(t, fixture, { browser });
  let agentFail = false;
  await page.route(
    (url) => url.pathname === `/namespaces/${namespace.id}/agents/${agent.id}`,
    (route) =>
      agentFail && route.request().method() === "GET"
        ? route.fulfill(UNAVAILABLE)
        : route.fallback(),
  );
  await page.route(deploymentRecordUrl(fixture, namespace.id, agent.id, next.id), (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          deploymentId: next.id,
          namespaceId: namespace.id,
          agentId: agent.id,
          status: "succeeded",
          error: null,
          warnings: [],
          progress: null,
        },
        meta: { requestId: "req_test_hidden_current" },
      }),
    }),
  );
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, next.id, "configuration"));
  const summary = page.getByRole("region", { name: "Agent state at a glance" });
  await summary.getByText("Newer version hidden", { exact: true }).waitFor();
  await page.getByText(/^Historical version · read-only admitted snapshot/).waitFor();
  agentFail = true;
  await showDeploymentTab(page);
  await page.getByRole("button", { name: "Refresh deployment" }).click();
  await page.getByText(`${OVERVIEW_REFRESH_FAILED} ${READ_OUTAGE_REASON}`).waitFor();
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
  await page.getByText(/^Historical version · read-only admitted snapshot/).waitFor();
  assert.equal(await page.getByText(/^Deployed version/).count(), 0);
});

// A failure's card folds Deployment details (finding 2094), but it says nothing of a refresh that
// could not reread the Agent: a Refresh deployment that reads the failure while its Agent read
// fails keeps the details open on that warning, without the reader opening them.
test("A failure read by a refresh that cannot reread the Agent keeps its warning in view", async (t) => {
  const { fixture, namespace, agent, next, current, page, record, summary } =
    await deployingVersion(t, "Failed refresh");
  // Activation can select v2 before its gateway fails to start.
  await fixture.activateRevision(namespace.id, agent.id, next.id, current.id);
  record.status = "failed";
  record.agentFail = true;
  await showDeploymentTab(page);
  const refresh = page.getByRole("button", { name: "Refresh deployment", exact: true });
  await refresh.click();
  const recovery = page.getByRole("region", { name: "Deployment needs attention" });
  await recovery.waitFor();
  const warning = page.getByText(`${OVERVIEW_REFRESH_FAILED} ${READ_OUTAGE_REASON}`);
  // The panel renders the warning and the card folds the details in one task, so once the
  // warning is in the page the details' state is settled.
  await warning.waitFor({ state: "attached" });
  const detailsOpen: unknown = await deploymentDetailsOpen(page);
  assert.equal(detailsOpen, true);
  assert.equal(await warning.evaluate((node) => node.checkVisibility()), true);

  // A successful retry reveals the selected v2 and the risk to its runtime.
  record.agentFail = false;
  await refresh.click();
  await warning.waitFor({ state: "detached" });
  assert.match(await summary.innerText(), /Selected for service\s+v2/);
  const currentImpact =
    /v2 is still selected, but its runtime replaced the previous version before deployment finished\./;
  assert.match(await recovery.innerText(), currentImpact);

  record.agentFail = true;
  await refresh.click();
  await warning.waitFor({ state: "attached" });
  const staleImpact =
    /v2 was the last known selection\. Its runtime replaced the previous version before deployment finished\./;
  assert.match(await recovery.innerText(), staleImpact);
  assert.doesNotMatch(await recovery.innerText(), /is still selected/);

  await page.getByRole("tab", { name: "Logs", exact: true }).click();
  const logsFailure = page.locator(".log-deployment-failure");
  await logsFailure.getByText(staleImpact).waitFor();
  assert.doesNotMatch(await logsFailure.innerText(), /is still selected/);
});

// Nor does the card carry a failure's startup warnings: a failure read with warnings keeps the
// details open on them.
test("A failure read with startup warnings keeps them in view", async (t) => {
  const { page, record } = await deployingVersion(t, "Failed warnings");
  record.status = "failed";
  record.warnings = [{ code: "PLUGIN_INSTALL_FAILED", pluginId: "remote-calendar" }];
  await showDeploymentTab(page);
  await page.getByRole("button", { name: "Refresh deployment" }).click();
  await page.getByRole("region", { name: "Deployment needs attention" }).waitFor();
  const warning = page
    .locator(".deployment-status")
    .getByText("remote-calendar was disabled for this startup", { exact: false });
  await warning.waitFor({ state: "attached" });
  const detailsOpen: unknown = await deploymentDetailsOpen(page);
  assert.equal(detailsOpen, true);
  assert.equal(await warning.evaluate((node) => node.checkVisibility()), true);
});

// A refused record read ends the wait: polling stops, and the version is no longer labelled
// Deploying from a record the page can no longer follow (internal review of finding 2085).
test("A refused status read ends the wait and the Deploying label", async (t) => {
  const { DEPLOYMENT_POLL_MS } = await importConsoleModule("agents/deployment-evidence.mjs");
  const { page, record, summary } = await deployingVersion(t, "Status refused");
  record.fail = 403;
  await page.clock.runFor(DEPLOYMENT_POLL_MS);
  await summary.getByText("v2 · Unavailable", { exact: true }).waitFor();
  assert.equal(await summary.getByText("Update delayed.", { exact: true }).count(), 0);
  assert.equal(await summary.getByText("v2 · In progress", { exact: true }).count(), 0);
  // Refusal ends polling and clears Deploying. It does not establish that the version is older.
  assert.equal(
    await page.locator(".version-selection-notice").innerText(),
    "Read-only admitted snapshot.",
  );
  assert.equal(await page.getByText(/^Deploying version ·/).count(), 0);
  const refused = record.recordReads;
  record.fail = false;
  await page.clock.runFor(DEPLOYMENT_POLL_MS * 3);
  assert.equal(record.recordReads, refused);
});
