import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";

import type { InstallationDeploymentInventoryResponse } from "../../packages/contracts/src/index.ts";
import { appendRevisionHistory, seedInventoryAgent } from "../helpers/postgres-inventory-agent.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { waitUntil } from "../helpers/wait-for.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";

test(
  "deployment inventory bounds PostgreSQL queries across retained revision history",
  requiresPostgres,
  async (t) => {
    const { agent, appendHistory, inject, namespace, pool, revision, state } =
      await seedInventoryAgent(t, "inventory-history");

    // Count real pg calls around each request, including both inventory snapshots.
    const sql = t.mock.method(pg.Client.prototype, "query");
    const inventoryPath = "/installation/deployment-inventory";
    const read = async () => {
      await waitUntil(
        "prior audit writes to settle before counting queries",
        () => state.auditDelivery.health().queuedEvents === 0,
      );
      const before = sql.mock.callCount();
      const reply = await inject("GET", inventoryPath);
      const calls = sql.mock.calls.slice(before);
      const queries = calls.length;
      let rows = 0;
      for (const call of calls) {
        const result = (await call.result) as { rows?: unknown[] } | undefined;
        rows += result?.rows?.length ?? 0;
      }
      assert.equal(reply.statusCode, 200, reply.body);
      const inventory = reply.json<InstallationDeploymentInventoryResponse>().data;
      const selected = inventory.namespaces
        .find(({ id }) => id === namespace.id)
        ?.agents.find(({ id }) => id === agent.id);
      assert.ok(selected);
      assert.equal(selected.activeRevisionId, revision.id);
      return { inventory, selected, queries, rows };
    };
    const small = await read();
    assert.equal(small.selected.deploymentInProgress, false);
    assert.equal(small.selected.repositoryWorkerRestart, "unknown");

    // Failed replacements leave the original revision active, while still adding durable work.
    const historicalRevisions = 1024;
    await appendHistory(1, historicalRevisions, "failed_permanent");
    const populated = await read();
    assert.deepEqual(populated.inventory, small.inventory);
    // Settled history stays in PostgreSQL: the rows read do not grow with it.
    assert.equal(populated.rows, small.rows, "settled history must not add rows read");

    // A year PostgreSQL accepts but a JavaScript Date rejects is malformed history, not skippable.
    const setDate = async (value: string | null) => {
      const result = await pool.query(
        `UPDATE occ.controller_work AS work
         SET available_at = coalesce($3::timestamptz, work.updated_at)
         FROM occ.agent_revisions AS revision
         WHERE work.revision_id = revision.id AND revision.agent_id = $1
           AND revision.revision_number = $2`,
        [agent.id, revision.revision + 1, value],
      );
      assert.equal(result.rowCount, 1);
    };
    await setDate("290000-01-01 00:00:00+00");
    const outOfRange = await inject("GET", inventoryPath);
    await setDate(null);
    assert.deepEqual((await read()).inventory, small.inventory);
    assert.equal(outOfRange.statusCode, 404, outOfRange.body);
    assert.equal(outOfRange.json().error.code, "NOT_FOUND");

    await appendHistory(historicalRevisions + 1, 1, "queued");
    const pending = await read();
    assert.equal(pending.selected.deploymentInProgress, true);
    assert.equal(pending.selected.repositoryWorkerRestart, undefined);

    // A retained lifecycle row with no exact reconcile key makes the inventory incomplete.
    await appendHistory(historicalRevisions + 2, 1, "failed_permanent", "invalid-key");
    const incomplete = await inject("GET", inventoryPath);
    assert.equal(incomplete.statusCode, 503, incomplete.body);
    assert.equal(incomplete.json().error.code, "DEPENDENCY_UNAVAILABLE");
    assert.deepEqual(Object.keys(incomplete.json()).sort(), ["error", "meta"]);

    // A later malformed work row must not mask the earlier incomplete operation.
    const malformedRevision = historicalRevisions + 3;
    await appendHistory(malformedRevision, 1, "failed_permanent");
    const malformed = await pool.query(
      `UPDATE occ.controller_work AS work SET available_at = 'infinity'
       FROM occ.agent_revisions AS revision
       WHERE work.revision_id = revision.id AND revision.agent_id = $1
         AND revision.revision_number = $2`,
      [agent.id, revision.revision + malformedRevision],
    );
    assert.equal(malformed.rowCount, 1);
    const firstRefusal = await inject("GET", inventoryPath);
    assert.equal(firstRefusal.statusCode, 503, firstRefusal.body);
    assert.deepEqual(firstRefusal.json().error, incomplete.json().error);

    t.diagnostic(
      `Inventory queries and rows with 0 and ${historicalRevisions} historical revisions: ${small.queries}/${small.rows} and ${populated.queries}/${populated.rows}`,
    );
    assert.ok(small.queries > 0, "inventory must read PostgreSQL");
    assert.ok(
      populated.queries <= small.queries + 2,
      `terminal history must not add per-revision database queries (${small.queries} → ${populated.queries})`,
    );
  },
);

test(
  "revision listing bounds PostgreSQL queries across a page of settled revisions",
  requiresPostgres,
  async (t) => {
    const { deployAgent, inject, pool, principal, state } = await createPostgresAgentApp(t, {
      label: "revision-list-work",
      authSecret: "synthetic-revision-list-auth-secret",
      controllerOptions: { recordOperations: true },
    });
    const { namespace, agent, revision } = await deployAgent("Revision List Agent");
    const path = `/namespaces/${namespace.id}/agents/${agent.id}/revisions`;

    // Count real pg calls around each default-sized page read.
    const sql = t.mock.method(pg.Client.prototype, "query");
    const read = async () => {
      await waitUntil(
        "prior audit writes to settle before counting queries",
        () => state.auditDelivery.health().queuedEvents === 0,
      );
      const before = sql.mock.callCount();
      const reply = await inject("GET", path);
      const queries = sql.mock.callCount() - before;
      assert.equal(reply.statusCode, 200, reply.body);
      return {
        revisions: reply.json().data as {
          deploymentStatus: string | null;
          deploymentErrorCode: string | null;
        }[],
        queries,
      };
    };
    const small = await read();
    assert.equal(small.revisions.length, 1);

    // Each settled revision keeps its own work row. The page must still read them together.
    const settled = 40;
    await appendRevisionHistory(pool, revision.id, principal.id, 1, settled, "failed_permanent");
    const populated = await read();
    assert.equal(populated.revisions.length, settled + 1);
    assert.equal(
      populated.revisions.filter(({ deploymentStatus }) => deploymentStatus === "failed").length,
      settled,
    );

    t.diagnostic(
      `Revision list queries with 1 and ${settled + 1} revisions: ${small.queries} and ${populated.queries}`,
    );
    assert.ok(
      populated.queries <= small.queries + 2,
      `a page of settled revisions must not add per-revision queries (${small.queries} to ${populated.queries})`,
    );

    // An unclaimed queued revision keeps its own attempt read, so it still reports queued, not running.
    const queuedBefore = populated.revisions.filter(
      ({ deploymentStatus }) => deploymentStatus === "queued",
    ).length;
    await appendRevisionHistory(pool, revision.id, principal.id, settled + 1, 1, "queued");
    const waiting = await read();
    const queued = waiting.revisions.filter(
      ({ deploymentStatus }) => deploymentStatus === "queued",
    );
    assert.equal(queued.length, queuedBefore + 1);
    assert.ok(queued.every(({ deploymentErrorCode }) => deploymentErrorCode === null));
  },
);
