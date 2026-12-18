import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import test from "node:test";
import { PostgresPlatformState } from "../../packages/occ/src/index.ts";
import { standingExecutionFixture } from "../helpers/postgres-standing-execution.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { withNamespaceChildInsert } from "../helpers/postgres-locks.ts";
import { within } from "../helpers/wait-for.ts";

// Durable execution fence only. No claim of a restored OpenShell process or model turn.
test(
  "standing execution survives a State restart but stop cannot be undone by run intent",
  requiresPostgres,
  async (t) => {
    const { f, key, owner, revision, revisionOptions, credentials, binding } =
      await standingExecutionFixture(t, import.meta.url);
    const execution = {
      executionId: randomUUID(),
      fingerprint: createHash("sha256").update(randomUUID()).digest("hex"),
    };
    await f.state.transact((u) => u.repositorySessions.recordStandingExecution(key, execution));
    const cold = new PostgresPlatformState(f.observerPool);
    assert.deepEqual(await cold.read((v) => v.repositorySessions.findStandingExecution(key)), {
      ...execution,
      closed: false,
    });
    await cold.transact((u) => u.repositorySessions.recordStandingExecution(key, execution));
    await assert.rejects(
      cold.transact((u) =>
        u.repositorySessions.recordStandingExecution(key, {
          ...execution,
          executionId: randomUUID(),
        }),
      ),
      { name: "ScopeViolationError" },
    );
    await f.controller.stopAgent(f.actor.id, key.namespaceId, key.agentId);
    assert.equal(
      (await cold.read((v) => v.repositorySessions.findStandingExecution(key)))?.closed,
      true,
    );
    assert.ok(
      await cold.read((v) =>
        v.repositorySessions.findStandingApproval(key.namespaceId, key.agentId, "source"),
      ),
      "stop closes execution, not the standing approval",
    );
    // A low-level run-intent transition is deliberately insufficient. A new admission is needed.
    await cold.transact((u) =>
      u.agents.transitionAgentDesiredRuntimeState(
        key.namespaceId,
        key.agentId,
        "stopped",
        "running",
      ),
    );
    await assert.rejects(
      cold.transact((u) => u.repositorySessions.recordStandingExecution(key, execution)),
      { name: "ScopeViolationError" },
    );
    const next = await f.revision(owner, 2, revisionOptions);
    await cold.transact((u) =>
      u.agents.compareAndSetActiveRevision(key.namespaceId, key.agentId, revision.id, next.id),
    );
    const replacement = { ...key, revisionId: next.id };
    await cold.transact((u) =>
      u.repositorySessions.recordStandingExecution(replacement, {
        ...execution,
        executionId: randomUUID(),
      }),
    );
    await assert.rejects(
      cold.transact((u) => u.repositorySessions.recordStandingExecution(key, execution)),
      { name: "ScopeViolationError" },
    );
    const finiteOwner = await f.agent("finite-execution-fence");
    const finiteOptions = {
      actorId: f.actor.id,
      repositoryCredentials: {
        driver: credentials.driver,
        bindings: [binding],
        deadlineWallMs: credentials.deadlineWallMs,
      },
    };
    const finite = await f.revision(finiteOwner, 1, finiteOptions);
    await cold.transact((u) =>
      u.agents.compareAndSetActiveRevision(key.namespaceId, finiteOwner.id, undefined, finite.id),
    );
    await assert.rejects(
      cold.transact((u) =>
        u.repositorySessions.recordStandingExecution(
          { ...key, agentId: finiteOwner.id, revisionId: finite.id },
          execution,
        ),
      ),
      { name: "ScopeViolationError" },
    );
  },
);

test(
  "standing execution record under lockNamespace() neither waits for nor blocks a concurrent Namespace child insert",
  requiresPostgres,
  async (t) => {
    const { f, key } = await standingExecutionFixture(t, import.meta.url);
    const execution = {
      executionId: randomUUID(),
      fingerprint: createHash("sha256").update(randomUUID()).digest("hex"),
    };
    const owner = { namespaceId: key.namespaceId, agentId: key.agentId, actorId: f.actor.id };
    // The worker records a standing execution after lockNamespace() and lockAgent() in the same
    // transaction. occ.record_repository_standing_execution locks the Namespace row again. A
    // FOR UPDATE there would upgrade the transaction's lock: the record would wait for a
    // concurrent child insert's FOR KEY SHARE, and later child inserts would wait until it commits.
    let recording: Promise<void> | undefined;
    try {
      await withNamespaceChildInsert(t, f.state, owner, async () => {
        const recorded = Promise.withResolvers<void>();
        const releaseRecord = Promise.withResolvers<void>();
        recording = f.state.transact(async (unit) => {
          await unit.namespaces.lockNamespace(key.namespaceId);
          await unit.agents.lockAgent(key.namespaceId, key.agentId);
          await unit.repositorySessions.recordStandingExecution(key, execution);
          recorded.resolve();
          await releaseRecord.promise;
        });
        try {
          await within(
            Promise.race([recorded.promise, recording]),
            "standing execution record while a concurrent child insert holds FOR KEY SHARE",
            5_000,
          );
          await withNamespaceChildInsert(t, f.state, owner, async () => {});
        } finally {
          releaseRecord.resolve();
        }
        await within(recording, "standing execution record commit", 5_000);
      });
    } finally {
      await recording?.catch(() => {});
    }
    assert.deepEqual(
      await f.state.read((view) => view.repositorySessions.findStandingExecution(key)),
      { ...execution, closed: false },
    );
  },
);
