import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { runtimeAuditReplayVerifier } from "../../packages/audit/src/index.ts";
import type { AgentAuditPage } from "../../packages/contracts/src/index.ts";
import { detailUrl, loginThroughForm, newPage } from "../browser/console-agents-browser-helpers.ts";
import { restrictAgent } from "../helpers/agent-audit-restriction.ts";
import { reservePort } from "../helpers/available-port.ts";
import { chromiumTrustArg, startHttpsIngress } from "../helpers/console-app.mjs";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { disposableMigrationUrl } from "../helpers/postgres-database.mjs";
import { createRuntimeAuditHarness } from "../helpers/runtime-audit-harness.ts";
import { waitUntil } from "../helpers/wait-for.ts";
import { grantAgentPermission } from "./postgres-agent-audit-disclosure-case.ts";
import { credential, startListener } from "./postgres-agent-audit-gateway-case.ts";

// This runs Chromium against Fastify, Native IAM and PostgreSQL. Only the observations
// and the Agent's Compute, Configuration and Secret Drivers are test inputs.
const migration = process.env.OCC_TEST_AGENT_AUDIT_CONSOLE_MIGRATION_DATABASE_URL;
test(
  "Agent readers need a separate grant for protected content on PostgreSQL audit pages",
  {
    skip: migration ? false : "Prepare the dedicated postgres-auth file fixture.",
    timeout: 90_000,
  },
  async (t) => {
    const migrationUrl = disposableMigrationUrl(
      migration,
      /^\/openclaw_ci_postgres_agent_audit_console_[a-f0-9]{12}$/,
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

    // A content grant cannot defeat a Restriction on the same action.
    const allowContent = await restrict("read_audit_content");
    await grantAgentPermission(
      fixture,
      `/namespaces/${namespace.id}/iam`,
      agent.id,
      "read_audit_content",
    );
    const contentPath = contentReads[0]!;
    assert.equal((await inject("GET", path)).statusCode, 200);
    assert.equal((await inject("GET", contentPath)).statusCode, 403);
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
          "SELECT 1 FROM occ.audit_events WHERE action='audit.content.read' AND resource_id=$1 AND actor_id=$2 AND details->>'auditEventId'=$3 AND details->'__occAuditMetadata'->'authorization'->>'action'='read_audit_content'",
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
    // A valid content grant and a known reference cannot bypass a metadata Restriction.
    assert.equal((await inject("GET", contentPath)).statusCode, 403);
    assert.equal(contentReads.length, 3);
  },
);
