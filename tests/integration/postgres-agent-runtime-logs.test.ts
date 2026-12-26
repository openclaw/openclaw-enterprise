import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import type {
  AgentRevision,
  AgentRuntimeLogsResponse,
  AgentWire,
  AuditEvent,
  NamespaceWire,
} from "../../packages/contracts/src/index.ts";
import type { PlatformAuditSink, RuntimeLogViewAdmission } from "../../packages/occ/src/index.ts";
import { waitUntil } from "../helpers/wait-for.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { requiresPostgres } from "../helpers/postgres-database.mjs";

interface RuntimeLogAuditRow {
  kind: AuditEvent["kind"];
  actor_id: AuditEvent["actorId"];
  outcome: AuditEvent["outcome"];
  details: { runtimeLogs?: RuntimeLogViewAdmission } | null;
}

const authSecret = "runtime-logs-postgres-auth-secret-minimum-32-bytes";

test(
  "permitted runtime log reads and downloads survive writer failure without repeating the read",
  requiresPostgres,
  async (t) => {
    let failAuditAction = "";
    const failures = new Set<string>();
    const { pool, state, computeDriver, principal, inject, deployAgent } =
      await createPostgresAgentApp(t, {
        label: "runtime-logs",
        authSecret,
        // Reject matching writes until the permitted response arrives.
        createAuditSink: (persisted: PlatformAuditSink): PlatformAuditSink => ({
          async append(event) {
            if (event.action === failAuditAction) {
              failures.add(event.action);
              throw new Error("audit store unavailable");
            }
            await persisted.append(event);
          },
        }),
        appOptions: { agentRuntimeLogs: { enabled: true, cursorSecret: authSecret } },
      });
    const {
      namespace,
      agent,
      revision,
    }: {
      namespace: Pick<NamespaceWire, "id">;
      agent: Pick<AgentWire, "id">;
      revision: Pick<AgentRevision, "id">;
    } = await deployAgent("Runtime logs");
    computeDriver.state.lines = [{ time: "2026-09-30T12:00:01.000000001Z", raw: "first line" }];
    const logs = `/namespaces/${namespace.id}/agents/${agent.id}/deployments/${revision.id}/runtime/logs?source=gateway`;
    const viewRows = () =>
      pool.query<RuntimeLogAuditRow & { action: AuditEvent["action"] }>(
        `SELECT kind, actor_id, action, outcome, details
         FROM occ.audit_events
         WHERE action = 'openclaw.agents.runtime_logs.view' AND resource_id = $1
         ORDER BY occurred_at`,
        [agent.id],
      );

    failAuditAction = "openclaw.agents.runtime_logs.view";
    const first = await inject("GET", logs);
    assert.equal(first.statusCode, 200, first.body);
    assert.match(first.body, /first line/);
    await waitUntil("failed view audit", () => failures.has(failAuditAction));
    assert.equal((await viewRows()).rowCount, 0);
    failAuditAction = "";
    await waitUntil("retried view record", async () => (await viewRows()).rows.length > 0);
    assert.equal(computeDriver.calls.filter(({ operation }) => operation === "read").length, 1);
    const rows = await viewRows();
    assert.equal(rows.rowCount, 1);
    const [view] = rows.rows;
    assert.ok(view);
    assert.equal(view.kind, "access");
    assert.equal(view.actor_id, principal.id);
    assert.equal(view.outcome, "success");
    const details = view.details?.runtimeLogs;
    assert.ok(details);
    assert.equal(details.revisionId, revision.id);
    assert.equal(details.source, "gateway");
    assert.equal(details.container, "gateway");
    assert.equal(JSON.stringify(view.details).includes("first line"), false);

    // Cursor polls within the view add no rows.
    computeDriver.state.lines.push({ time: "2026-09-30T12:00:02.000000001Z", raw: "second" });
    const { cursor } = first.json<AgentRuntimeLogsResponse>().data;
    assert.ok(cursor);
    const poll = await inject("GET", `${logs}&cursor=${encodeURIComponent(cursor)}`);
    assert.equal(poll.statusCode, 200, poll.body);
    assert.deepEqual(
      poll
        .json<AgentRuntimeLogsResponse>()
        .data.records.map((record) => (record.type === "line" ? record.message : undefined)),
      ["second"],
    );
    assert.equal((await viewRows()).rowCount, 1);

    // Make the original line fall outside the caller's ten-line tail.
    computeDriver.state.lines.push(
      ...Array.from({ length: 10 }, (_, index) => ({
        time: `2026-09-30T12:00:${String(index + 3).padStart(2, "0")}.000000001Z`,
        raw: `download line ${index + 3}`,
      })),
    );

    // Every download is its own durable row with the forced tail, never the text.
    const downloadRows = () =>
      pool.query<RuntimeLogAuditRow>(
        `SELECT kind, actor_id, outcome, details
         FROM occ.audit_events
         WHERE action = 'openclaw.agents.runtime_logs.download' AND resource_id = $1
         ORDER BY occurred_at`,
        [agent.id],
      );
    failAuditAction = "openclaw.agents.runtime_logs.download";
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const callsBeforeDownload = computeDriver.calls.length;
      const download = await inject("GET", `${logs}&tailLines=10&download=true`);
      assert.equal(download.statusCode, 200, download.body);
      const contentType = download.headers["content-type"];
      assert.ok(typeof contentType === "string");
      assert.match(contentType, /^text\/plain/);
      assert.match(download.body, /first line/);
      if (attempt === 1) {
        await waitUntil("failed download audit", () => failures.has(failAuditAction));
        assert.equal((await downloadRows()).rowCount, 0);
        failAuditAction = "";
      }
      await waitUntil("download record", async () => (await downloadRows()).rows.length >= attempt);
      assert.deepEqual(
        computeDriver.calls
          .slice(callsBeforeDownload)
          .filter((call) => call.operation === "read")
          .map(({ tailLines }) => tailLines),
        [1000],
      );
      assert.equal((await downloadRows()).rowCount, attempt);
    }
    const downloaded = (await downloadRows()).rows;
    assert.deepEqual(
      downloaded.map(({ kind, actor_id: actorId, outcome }) => ({ kind, actorId, outcome })),
      [
        { kind: "access", actorId: principal.id, outcome: "success" },
        { kind: "access", actorId: principal.id, outcome: "success" },
      ],
    );
    const [firstDownload, secondDownload] = downloaded.map(({ details }) => details?.runtimeLogs);
    assert.ok(firstDownload && secondDownload);
    assert.equal(firstDownload.tailLines, 1000);
    assert.notEqual(firstDownload.viewId, secondDownload.viewId);
    assert.equal(JSON.stringify(downloaded).includes("first line"), false);
    assert.equal((await viewRows()).rowCount, 1, "downloads are not views");

    // The access kind reads back through the State audit reader, naming the grant that
    // admitted the administrator (administer: the fresh bootstrap Role has no read_logs).
    const persisted = (await state.transact((unit) => unit.audit.list())).filter(
      (event) =>
        event.resource.id === agent.id && event.action.startsWith("openclaw.agents.runtime_logs."),
    );
    assert.deepEqual(
      persisted.map((event) => [event.kind, event.action, event.authorization?.action]),
      [
        ["access", "openclaw.agents.runtime_logs.view", "administer"],
        ["access", "openclaw.agents.runtime_logs.download", "administer"],
        ["access", "openclaw.agents.runtime_logs.download", "administer"],
      ],
    );

    // A persisted read_logs Restriction denies log text outright; administer cannot bypass it.
    await pool.query(
      `INSERT INTO occ.iam_restrictions
         (id, namespace_id, action, resource_kind, resource_id, effect)
       VALUES ($1, $2, 'read_logs', 'agent', $3, 'deny')`,
      [`restriction-${randomUUID()}`, namespace.id, agent.id],
    );
    const reads = computeDriver.calls.filter(({ operation }) => operation === "read").length;
    const restricted = await inject("GET", logs);
    assert.equal(restricted.statusCode, 403, restricted.body);
    assert.equal(restricted.body.includes("first line"), false);
    assert.equal(computeDriver.calls.filter(({ operation }) => operation === "read").length, reads);
    await waitUntil("denied runtime log read", async () => (await viewRows()).rows.length >= 2);
    assert.deepEqual(
      (await viewRows()).rows.map(({ kind, outcome }) => [kind, outcome]),
      [
        ["access", "success"],
        ["authorization_denial", "denied"],
      ],
    );
  },
);
