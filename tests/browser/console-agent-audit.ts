import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Check } from "typebox/value";
import { AgentAuditResponse } from "../../packages/contracts/src/api/agent-audit.ts";
import { apiErrorResponse } from "../helpers/api-error-response.ts";
import { createConsoleAppFixture } from "../helpers/console-app.mjs";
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
  // Place the fixture's creation event on the older page. Gateway observations have no actor.
  const creation = fixture.auditSink.events.find(
    (entry) => entry.action === "openclaw.agents.create" && entry.resource.id === agent.id,
  );
  assert.ok(creation);
  assert.equal(creation.actorId, fixture.principal.id);
  const created = {
    id: creation.id,
    event: "agent_lifecycle",
    action: creation.action,
    actorId: creation.actorId,
    requestId: creation.requestId,
    outcome: creation.outcome,
    occurredAt: "2026-11-20T18:48:04.000000Z",
  };
  const serviceRead = {
    id: `aud_${randomUUID()}`,
    event: "api_request",
    operationId: "getAgent",
    actorId: `spn_${randomUUID()}`,
    requestId: `req_${randomUUID()}`,
    outcome: "success",
    occurredAt: "2026-11-20T18:48:16.000000Z",
  };
  const turn = { agentRevisionId: `rev_${randomUUID()}`, sessionId: "helpdesk", turnId: "IT-1042" };
  const ref = randomUUID();
  const requested = {
    id: `aud_${randomUUID()}`,
    event: "agent_activity",
    schemaVersion: 2,
    source: "openclaw",
    outcome: "success",
    occurredAt: "2026-11-20T18:48:14.000000Z",
    action: "agent.tool_call.requested",
    details: {
      ...turn,
      observedBy: "gateway_hook",
      toolCallId: "bulk",
      toolName: "devices.install_app",
    },
    content: [{ kind: "tool_arguments", status: "captured", capturePolicyVersion: "1", ref }],
  };
  const older = {
    id: `aud_${randomUUID()}`,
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
        events: continued ? [older, created] : [serviceRead, requested],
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
  let pageRefusal: ReturnType<typeof apiErrorResponse> | undefined;
  await page.route(`${fixture.origin}${path}**`, async (route) => {
    const url = new URL(route.request().url());
    const continued = url.searchParams.has("cursor");
    if (url.pathname === `${path}/${requested.id}/content/${ref}`) {
      return route.fulfill(apiErrorResponse(403, "FORBIDDEN", "Access denied"));
    }
    if (continued) {
      if (pageRefusal) {
        return route.fulfill(pageRefusal);
      }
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
  assert.deepEqual(
    await rows.getByRole("cell", { name: "No human Principal recorded" }).allTextContents(),
    ["—", "—"],
  );
  assert.ok(!(await rows.innerText()).includes(serviceRead.actorId));
  assert.equal(await page.getByRole("combobox", { name: "Actor" }).count(), 0);
  const event = page.locator(".audit-event");
  const facts = event.locator(".audit-facts");
  await rows.getByRole("button", { name: /Agent read,/ }).click();
  await facts.getByText("No human Principal recorded", { exact: true }).waitFor();
  const readDetail = await event.textContent();
  assert.ok(readDetail && !readDetail.includes(serviceRead.actorId));
  await page.getByRole("button", { name: /Back to events/ }).click();
  const search = page.getByRole("searchbox", { name: "Search loaded metadata" });
  await search.fill(serviceRead.actorId);
  await page.getByText("No matching events", { exact: true }).waitFor();
  await search.fill("IT-1042");
  const request = rows.getByRole("button", { name: /Tool call requested,/ });
  await request.waitFor();
  await search.clear();
  await more.click();
  const principal = rows.getByRole("cell", { name: created.actorId, exact: true });
  assert.equal(
    await principal.innerText(),
    `${created.actorId.slice(0, 12)}…${created.actorId.slice(-4)}`,
  );
  await search.fill(created.actorId);
  assert.equal(await rows.getByRole("cell").count(), 5);
  await rows.getByRole("button", { name: /Agent created,/ }).click();
  assert.equal(await facts.getByText("Principal", { exact: true }).count(), 1);
  await facts.getByText(created.actorId, { exact: true }).waitFor();
  await page.getByRole("button", { name: /Back to events/ }).click();
  await search.clear();
  await action.selectOption("Turn started");
  await rows.getByRole("button", { name: /Turn started,/ }).waitFor();
  assert.equal(
    await rows.getByRole("cell", { name: "No human Principal recorded" }).innerText(),
    "—",
  );
  assert.doesNotMatch(await rows.innerText(), /Unattributed/);
  await page.evaluate(() => globalThis.dispatchEvent(new Event("focus")));
  await page.getByText("No matching events", { exact: true }).waitFor();
  assert.equal(await action.inputValue(), "Turn started");
  await page.getByRole("button", { name: "Clear filters" }).click();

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
  const detail = await event.textContent();
  assert.ok(detail && detail.includes(requested.id));
  assert.doesNotMatch(detail, /actor/i);
  await facts.getByText("No human Principal recorded", { exact: true }).waitFor();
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

  // If OCC can no longer establish the prior restrictions, even previously loaded rows go away.
  await page.getByRole("button", { name: "Refresh events" }).click();
  pageRefusal = apiErrorResponse(
    404,
    "NOT_FOUND",
    "The requested platform resource was not found.",
  );
  await more.click();
  await page.getByText("Audit history unavailable", { exact: true }).waitFor();
  assert.equal(await rows.count(), 0);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await rows.waitFor();

  // A refusal is still authoritative if its body breaks after receiving the headers.
  await page.evaluate(() => {
    const read: (this: Response) => Promise<unknown> = Response.prototype.json;
    Response.prototype.json = function (this: Response) {
      return this.status === 403
        ? Promise.reject(new TypeError("Interrupted response"))
        : read.call(this);
    };
  });
  pageRefusal = apiErrorResponse(403, "FORBIDDEN", "Access denied");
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
  pageRefusal = undefined;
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
