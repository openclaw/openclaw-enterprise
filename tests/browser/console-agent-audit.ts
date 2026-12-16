import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Check } from "typebox/value";
import { AgentAuditResponse } from "../../packages/contracts/src/api/agent-audit.ts";
import type { AgentAuditPage } from "../../packages/contracts/src/index.ts";
import { runtimeAuditReplayVerifier } from "../../packages/audit/src/index.ts";
import { restrictAgent } from "../helpers/agent-audit-restriction.ts";
import { reservePort } from "../helpers/available-port.ts";
import { apiErrorResponse } from "../helpers/api-error-response.ts";
import {
  chromiumTrustArg,
  createConsoleAppFixture,
  startHttpsIngress,
} from "../helpers/console-app.mjs";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { disposableMigrationUrl } from "../helpers/postgres-database.mjs";
import { createRuntimeAuditHarness } from "../helpers/runtime-audit-harness.ts";
import { waitUntil } from "../helpers/wait-for.ts";
import { credential, startListener } from "../integration/postgres-agent-audit-gateway-case.ts";
import {
  detailUrl,
  login,
  loginThroughForm,
  nativeValues,
  newPage,
} from "./console-agents-browser-helpers.ts";
import { trackSettledFetches, waitForIdleFetches } from "./console-fetch-accounting.ts";

test("Agent audit deep links survive sign-in and distinguish disabled audit from an empty history", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Audit disabled", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Audit draft", nativeValues("audit"));
  const { page } = await newPage(t, fixture);
  const response = page.waitForResponse((r) =>
    new URL(r.url()).pathname.endsWith(`/agents/${agent.id}/audit-events`),
  );
  await loginThroughForm(
    page,
    fixture,
    detailUrl(fixture, namespace.id, agent.id, "draft", "audit"),
  );
  assert.equal((await response).status(), 501);
  await page.getByRole("tab", { name: "Audit log", selected: true }).waitFor();
  await page.getByText("Audit log unavailable", { exact: true }).waitFor();
  assert.equal(await page.getByRole("table", { name: /Audit events/ }).count(), 0);
});

// Hold the older response to exercise both orders even without a PostgreSQL fixture.
test("Agent audit keeps a later-page filter and rejects pages outstanding at content denial", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Audit pages", { ready: true });
  const agent = await fixture.createAgent(namespace.id, "Audit pages", nativeValues("pages"));
  const { page } = await newPage(t, fixture);
  await trackSettledFetches(page);
  const path = `/namespaces/${namespace.id}/agents/${agent.id}/audit-events`;
  const turn = { agentRevisionId: `rev_${randomUUID()}`, sessionId: "helpdesk", turnId: "IT-1042" };
  const ref = randomUUID();
  const requested = {
    id: `aud_${randomUUID()}`,
    event: "agent_activity",
    schemaVersion: 2,
    source: "openclaw",
    outcome: "success",
    occurredAt: "2026-11-20T18:48:14.000000Z",
    actorId: `prn_${randomUUID()}`,
    action: "agent.tool_call.requested",
    details: {
      ...turn,
      requestedByActorId: `spn_${randomUUID()}`,
      observedBy: "gateway_hook",
      toolCallId: "bulk",
      toolName: "devices.install_app",
    },
    content: [{ kind: "tool_arguments", status: "captured", capturePolicyVersion: "1", ref }],
  };
  const older = {
    id: `aud_${randomUUID()}`,
    actorId: `spn_${randomUUID()}`,
    event: "runtime_activity",
    outcome: "success",
    occurredAt: "2026-11-20T18:48:10.000000Z",
    action: "openclaw.runtime.turn.started",
    details: { ...turn, runtimeSource: "openclaw", messageLink: "internal_input" },
  };
  function response(continued: boolean) {
    const json = {
      data: {
        projectionVersion: 6,
        window: { start: "2026-11-19T19:00:00.000Z", end: "2026-11-20T19:00:00.000Z" },
        events: [continued ? older : requested],
        nextCursor: continued ? null : "older",
      },
      meta: { requestId: `req_${randomUUID()}` },
    };
    assert.ok(Check(AgentAuditResponse, json));
    return { json };
  }
  const first = response(false);
  const second = response(true);
  let olderResponse = Promise.resolve();
  let refusePage = false;
  await page.route(`${fixture.origin}${path}**`, async (route) => {
    const url = new URL(route.request().url());
    const continued = url.searchParams.has("cursor");
    if (url.pathname === `${path}/${requested.id}/content/${ref}` || (continued && refusePage)) {
      return route.fulfill(apiErrorResponse(403, "FORBIDDEN", "Access denied"));
    }
    if (continued) {
      await olderResponse;
    }
    return route.fulfill(continued ? second : first);
  });
  const configuration = page.getByRole("tab", { name: "Configuration" });
  const audit = page.getByRole("tab", { name: "Audit log" });
  await login(page, fixture, detailUrl(fixture, namespace.id, agent.id, "draft", "configuration"));
  await waitForIdleFetches(page);
  await audit.click();
  const more = page.getByRole("button", { name: "Load older events" });
  const action = page.getByRole("combobox", { name: "Action", exact: true });
  const rows = page.getByRole("table", { name: /Audit events/ });
  await rows.waitFor();
  assert.deepEqual(await rows.getByRole("columnheader").allTextContents(), [
    "Time (UTC)",
    "Action",
    "Principal",
    "Agent",
    "Outcome",
  ]);
  assert.equal(await rows.getByRole("cell").count(), 5);
  const principal = rows.getByRole("cell", { name: requested.actorId });
  assert.equal(
    await principal.innerText(),
    `${requested.actorId.slice(0, 12)}…${requested.actorId.slice(-4)}`,
  );
  assert.equal(await page.getByRole("combobox", { name: "Actor" }).count(), 0);
  const search = page.getByRole("searchbox", { name: "Search loaded metadata" });
  await search.fill(requested.details.requestedByActorId);
  await page.getByText("No matching events", { exact: true }).waitFor();
  await search.fill(requested.actorId);
  await principal.waitFor();
  await search.fill("IT-1042");
  await rows.waitFor();
  await search.clear();
  await more.click();
  await action.selectOption("Turn started");
  await rows.getByRole("button", { name: /Turn started,/ }).waitFor();
  assert.equal(
    await rows.getByRole("cell", { name: "No human Principal recorded" }).innerText(),
    "—",
  );
  assert.ok(!(await rows.innerText()).includes(older.actorId));
  assert.doesNotMatch(await rows.innerText(), /Unattributed/);
  await page.evaluate(() => globalThis.dispatchEvent(new Event("focus")));
  await page.getByText("No matching events", { exact: true }).waitFor();
  assert.equal(await action.inputValue(), "Turn started");
  await page.getByRole("button", { name: "Clear filters" }).click();

  const request = page.getByRole("button", { name: /Tool call requested,/ });
  async function openWhilePaging() {
    const { promise, resolve } = Promise.withResolvers<void>();
    t.after(() => resolve());
    olderResponse = promise;
    const started = page.waitForRequest((r) => new URL(r.url()).searchParams.has("cursor"));
    await more.click();
    await started;
    await request.click();
    return resolve;
  }
  const finish = await openWhilePaging();
  const view = page.getByRole("button", { name: /View tool arguments/ });
  await view.focus();
  const detail = await page.locator(".audit-event").textContent();
  assert.ok(detail && detail.includes(requested.id));
  assert.doesNotMatch(detail, /actor/i);
  assert.equal(await page.locator(".audit-facts dt", { hasText: "Principal" }).count(), 1);
  assert.ok(detail.includes(requested.actorId));
  assert.ok(!detail.includes(requested.details.requestedByActorId));
  finish();
  const earlier = page.getByRole("button", { name: "Turn started", exact: true });
  await earlier.waitFor();
  assert.ok(await view.evaluate((control) => control === document.activeElement));
  await earlier.click();
  await page
    .locator('li[aria-current="true"]')
    .getByText("Turn started", { exact: true })
    .waitFor();
  await page.getByRole("button", { name: /Back to events/ }).click();
  assert.ok(await request.evaluate((control) => control === document.activeElement));

  // A refusal is still authoritative if its body breaks after receiving the headers.
  await page.evaluate(() => {
    const read: (this: Response) => Promise<unknown> = Response.prototype.json;
    Response.prototype.json = function (this: Response) {
      return this.status === 403
        ? Promise.reject(new TypeError("Interrupted response"))
        : read.call(this);
    };
  });
  await page.getByRole("button", { name: "Refresh events" }).click();
  refusePage = true;
  await more.click();
  await page.getByText("Audit access denied", { exact: true }).waitFor();
  assert.equal(await rows.count(), 0);
  // A binding that granted both reads might have been revoked. Do not reuse
  // the parked Configuration without reading the Agent again.
  const admitted = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/namespaces/${namespace.id}/agents/${agent.id}`,
  );
  await configuration.click();
  assert.equal((await admitted).status(), 200);
  await waitForIdleFetches(page);
  refusePage = false;
  await audit.click();
  const release = await openWhilePaging();
  await view.click();
  const denied = page.getByText("Protected content access denied", { exact: true });
  await denied.waitFor();
  release();
  await waitForIdleFetches(page);
  assert.ok(await denied.isVisible());
  assert.equal(await rows.count(), 0);
});

// Opt in with the same owned, migrated database pair as postgres-agent-audit-read.
// This runs Chromium against Fastify, Native IAM and PostgreSQL. Only the observations
// and the Agent's Compute, Configuration and Secret Drivers are test inputs.
const migration = process.env.OCC_TEST_AGENT_AUDIT_READ_MIGRATION_DATABASE_URL;
test(
  "Agent readers see PostgreSQL audit pages and content unless the action is restricted",
  {
    skip: migration
      ? false
      : "Supply the disposable Agent audit read database pair for browser verification.",
    timeout: 90_000,
  },
  async (t) => {
    const migrationUrl = disposableMigrationUrl(
      migration,
      /^\/openclaw_ci_postgres_agent_audit_read_[a-f0-9]{12}$/,
    );
    const port = await reservePort();
    t.after(port.release);
    const originHost = "console.oce.localhost";
    const origin = `https://${originHost}:${port.port}`;
    const secret = randomUUID();
    const fixture = await createPostgresAgentApp(t, {
      label: "agent-audit",
      authSecret: secret,
      authBaseURL: origin,
      requestAudit: true,
      requireDisclosureReceipt: true,
      appOptions: { agentAuditCursorSecret: secret },
    });
    const { app, state, principal, pool, inject } = fixture;
    t.after(() => state.auditDelivery.close());
    const { namespace, agent, revision } = await fixture.deployAgent("IT Helpdesk");
    const path = `/namespaces/${namespace.id}/agents/${agent.id}/audit-events`;
    const restrict = (action: "read_audit" | "read_audit_content") =>
      restrictAgent(migrationUrl, namespace.id, agent.id, action);

    const policy = {
      enabled: true,
      contentRetentionDays: 1,
      maxItemBytes: 4096,
      capacityBytes: 1048576,
    };
    const saved = await inject("PUT", "/installation/audit-capture-policy", {
      ...policy,
      allowNamespaceOverride: false,
      allowAuditDeletion: false,
    });
    assert.equal(saved.statusCode, 200, saved.body);
    const { post, ca, endpoint } = await startListener(t, app);
    const { token, grant: runtimeGrant } = credential(revision);
    await state.registerGatewayRuntimeGrant(runtimeGrant, {
      endpoint,
      replayVerifier: runtimeAuditReplayVerifier(token),
    });
    const runtime = await createRuntimeAuditHarness(t, {
      endpoint,
      ca,
      source: "openclaw",
      revisionId: revision.id,
      token,
    });
    await waitUntil(
      "runtime capture policy",
      async () => runtime.sink.captureStatus()?.enabled === true,
    );
    const turn = { sessionId: "helpdesk", turnId: "IT-1042" };
    const scope = { sessionId: turn.sessionId, runId: turn.turnId };
    // Invoke the packaged observer with synthetic hook inputs. No tool or model runs.
    const args = { application: "Zoom", group: "Finance", deviceCount: 84 };
    const bulk = { toolName: "devices.install_app", toolCallId: "bulk" };
    const single = { ...bulk, toolCallId: "single" };
    const result = { installedOn: ["LT-918"] };
    const { tools } = runtime;
    await tools.beforeToolCall({ ...bulk, params: args }, scope);
    tools.observeDiagnostic(
      {
        ...scope,
        ...bulk,
        type: "tool.execution.blocked",
        deniedReason: "plugin-before-tool-call",
      },
      { trusted: true },
    );
    await tools.beforeToolCall(
      { ...single, params: { application: "Zoom", device: "LT-918" } },
      scope,
    );
    tools.afterToolCall({ ...single, result }, scope);
    tools.observeDiagnostic(
      { ...scope, ...single, type: "tool.execution.completed" },
      { trusted: true },
    );
    const now = Date.now() - 60_000;
    const observation = (action: string, offset: number) => ({
      action: `openclaw.runtime.${action}`,
      eventId: randomUUID(),
      occurredAt: new Date(now - offset).toISOString(),
    });
    async function send(event: object) {
      assert.equal(await post(event, token), 204);
    }

    // A different session reusing the turn ID must not join the investigation.
    await send({
      ...observation("turn.started", 3000),
      ...turn,
      sessionId: "unrelated",
      messageLink: "unknown",
    });
    await send({ ...observation("session.ended", 90_000), sessionId: "older-page" });
    for (let index = 0; index < 50; index++) {
      await send({ ...observation("session.started", 4000 + index), sessionId: `other-${index}` });
    }
    await waitUntil(
      "runtime observations in PostgreSQL",
      async () =>
        (
          await pool.query(
            "SELECT 1 FROM occ.audit_events WHERE resource_id=$1 AND kind='runtime_activity'",
            [agent.id],
          )
        ).rowCount === 58,
    );

    await waitUntil(
      "captured arguments and tool result",
      async () =>
        (
          await pool.query(
            "SELECT 1 FROM occ.audit_content_descriptors d JOIN occ.audit_events e ON e.id=d.event_id WHERE e.resource_id=$1 AND e.kind='runtime_activity' AND d.original_status='captured'",
            [agent.id],
          )
        ).rowCount === 3,
    );
    await runtime.close();
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    assert.ok(address && typeof address !== "string");
    const ingress = await startHttpsIngress({
      originHost,
      port: port.port,
      reusePort: port.reusePort,
      upstreamPort: address.port,
      tls: undefined,
    });
    t.after(ingress.close);
    await port.release();
    const site = {
      origin,
      credentials: { ...fixture.adminAccount, name: "Audit reader" },
      browserArgs: [chromiumTrustArg([ingress.cert])],
      sharedByFile: true as const,
    };
    const { page } = await newPage(t, site);
    const contentReads: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith(`${path}/`)) {
        contentReads.push(url.pathname);
      }
    });
    const nextPage = () => page.waitForResponse((r) => new URL(r.url()).pathname === path);
    const allowMetadata = await restrict("read_audit");
    const allowContent = await restrict("read_audit_content");
    const first = nextPage();
    await loginThroughForm(
      page,
      site,
      detailUrl(site, namespace.id, agent.id, revision.id, "audit"),
    );
    assert.equal((await first).status(), 403);
    await page.getByText("Audit access denied", { exact: true }).waitFor();
    await allowMetadata();
    const granted = nextPage();
    await page.getByRole("button", { name: "Check access again" }).click();
    const metadata = await granted;
    assert.equal(metadata.status(), 200);
    assert.equal(new URL(metadata.url()).searchParams.get("projectionVersion"), "6");
    assert.equal(metadata.headers()["cache-control"], "no-store");
    assert.ok(!(await metadata.text()).includes("Finance"));
    const { data }: { data: AgentAuditPage } = await metadata.json();
    const requested = data.events.find(
      (row) =>
        row.event === "agent_activity" &&
        row.action === "agent.tool_call.requested" &&
        row.details.toolCallId === bulk.toolCallId,
    );
    assert.ok(requested);
    const denied = data.events.find(
      (row) => "action" in row && row.action === "openclaw.runtime.policy.decided",
    );
    assert.equal(denied?.outcome, "denied");
    assert.equal(denied?.actorId, undefined);
    assert.equal(requested.actorId, undefined);
    const rows = page.getByRole("table", { name: /Audit events/ });
    const search = page.getByRole("searchbox", { name: "Search loaded metadata" });
    await search.fill("older-page");
    await page.getByText("No matching events", { exact: true }).waitFor();
    const continued = nextPage();
    await page.getByRole("button", { name: "Load older events" }).click();
    const query = new URL((await continued).url()).searchParams;
    assert.ok(query.has("cursor") && !query.has("end"));
    await rows.getByText("Session ended", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Clear filters" }).click();

    async function selectDecision() {
      await page.getByRole("combobox", { name: "Outcome", exact: true }).selectOption("Denied");
      const decision = rows.getByRole("button", { name: /Policy decision, Denied/ });
      await decision.press("Enter");
      await page.getByText("tool_policy", { exact: true }).waitFor();
      assert.equal(await page.getByText("Actor", { exact: true }).count(), 0);
      await page.getByText("No human Principal recorded", { exact: true }).waitFor();
      assert.equal(await page.getByRole("button", { name: /View tool arguments/ }).count(), 0);
      const related = page.getByRole("list").filter({ hasText: "Same turn" });
      assert.equal(await related.getByRole("listitem").count(), 6);
      await related
        .getByRole("listitem")
        .filter({ hasText: "Same tool call" })
        .getByRole("button", { name: "Tool call requested" })
        .click();
    }
    await selectDecision();
    assert.deepEqual(contentReads, []);
    const view = page.getByRole("button", { name: /View tool arguments/ });
    await view.click();
    await page.getByText("Protected content access denied", { exact: true }).waitFor();
    assert.equal(await page.getByText(requested.id, { exact: true }).count(), 0);
    assert.equal(contentReads.length, 1);

    await allowContent();
    await page.getByRole("button", { name: "Reload events" }).click();
    await selectDecision();
    const disclosed = page.waitForResponse((r) =>
      new URL(r.url()).pathname.startsWith(`${path}/${requested.id}/content/`),
    );
    await view.click();
    const content = page.getByLabel("Tool arguments", { exact: true });
    await content.waitFor();
    assert.deepEqual(JSON.parse(await content.innerText()), args);
    const receipt = (await disclosed).headers()["cache-control"];
    assert.equal(receipt, "no-store");
    assert.equal(
      (
        await pool.query(
          "SELECT 1 FROM occ.audit_events WHERE action='audit.content.read' AND resource_id=$1 AND actor_id=$2 AND details->>'auditEventId'=$3",
          [agent.id, principal.id, requested.id],
        )
      ).rowCount,
      1,
    );
    await page.getByRole("button", { name: "Tool call result observed", exact: true }).click();
    assert.equal(await content.count(), 0);
    await page.getByRole("button", { name: /View tool result/ }).click();
    assert.deepEqual(
      JSON.parse(await page.getByLabel("Tool result", { exact: true }).innerText()),
      result,
    );
    await page.getByRole("button", { name: /Back to events/ }).click();
    assert.equal(
      await page.getByRole("combobox", { name: "Outcome", exact: true }).inputValue(),
      "Denied",
    );

    const earlier = nextPage();
    await page.getByRole("button", { name: "Previous 24 hours" }).click();
    const past = new URL((await earlier).url()).searchParams;
    assert.ok(past.has("end") && !past.has("cursor"));
    await page.getByText("No events returned for these 24 hours", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Latest 24 hours" }).click();
    await rows.waitFor();
    // Revoke metadata access while the browser still has a valid sealed cursor.
    t.after(await restrict("read_audit"));
    const revoked = nextPage();
    await page.getByRole("button", { name: "Load older events" }).click();
    assert.equal((await revoked).status(), 403);
    await page.getByText("Audit access denied", { exact: true }).waitFor();
    assert.equal(await rows.count(), 0);
    assert.equal(contentReads.length, 3);
  },
);
