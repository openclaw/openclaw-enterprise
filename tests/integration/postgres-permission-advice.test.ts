import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import type { Static } from "typebox";

import type { AgentCallerPermissionsResponse } from "../../packages/contracts/src/index.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { requiresPostgres } from "../helpers/postgres-database.mjs";

test(
  "Agent permission advice loads the IAM policy once for all its probes",
  { ...requiresPostgres, timeout: 60_000 },
  async (t) => {
    const { deployAgent, inject, pool } = await createPostgresAgentApp(t, {
      label: "permission-advice",
      authSecret: "synthetic-permission-advice-auth-secret",
    });
    const { namespace, agent } = await deployAgent("Permission advice Agent");

    // Leave one connection free (OCC_DATABASE_POOL_MAX=1): a nested read that opens its own
    // connection would wait forever for the one the snapshot holds.
    const held = await Promise.all(
      Array.from({ length: (pool.options.max ?? 1) - 1 }, () => pool.connect()),
    );

    // Count real policy snapshots: one statement reads every IAM table.
    const sql = t.mock.method(pg.Client.prototype, "query");
    const before = sql.mock.callCount();
    let hung: NodeJS.Timeout | undefined;
    const reply = await Promise.race([
      inject("GET", `/namespaces/${namespace.id}/agents/${agent.id}/permissions`),
      new Promise<never>((_, reject) => {
        hung = setTimeout(
          () => reject(new Error("permission advice waited for a connection")),
          15_000,
        );
      }),
    ]).finally(() => {
      clearTimeout(hung);
      held.forEach((client) => client.release());
    });
    const policyLoads = sql.mock.calls
      .slice(before)
      .filter(({ arguments: [statement] }) =>
        String(statement).includes("occ.iam_identities"),
      ).length;

    assert.equal(reply.statusCode, 200, reply.body);
    assert.equal(reply.json<Static<typeof AgentCallerPermissionsResponse>>().data.update, true);
    // Nine probes ran before the fix, each with its own policy load.
    t.diagnostic(`IAM policy loads for one permissions request: ${policyLoads}`);
    assert.ok(policyLoads <= 3, `expected at most 3 policy loads, saw ${policyLoads}`);
  },
);
