import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import type { AuditEvent } from "@openclaw-enterprise/contracts";
import { createControllerTransactions } from "../../packages/occ/src/controller-transactions.ts";
import { PostgresCommitOutcomeUnknownError } from "../../packages/occ/src/errors.ts";
import { freezeGatewayImportPreview } from "../../packages/occ/src/gateway-import-freeze.ts";
import type { FrozenGatewayImportPreview } from "../../packages/occ/src/gateway-import.ts";
import { PostgresPlatformState } from "../../packages/occ/src/state/postgres-state.ts";
import { commitAckProxy } from "../fixtures/postgres-commit-ack-proxy.ts";
import { withBoundedTeardown } from "../helpers/bounded-teardown.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { databaseUrl, requiresPostgres } from "../helpers/postgres-database.mjs";
import { waitUntil } from "../helpers/wait-for.ts";
import { openShellDelivery } from "./postgres-agent-provisioning-dependency-cases.ts";
import {
  createFixture,
  createModelSource,
  importDestinationDigest,
  required,
} from "./postgres-agent-provisioning-setup.ts";

test(
  "Gateway import releases staging only when the final preview definitely did not commit",
  { ...requiresPostgres, timeout: 60_000 },
  async (context) => {
    assert.ok(databaseUrl);
    const t = withBoundedTeardown(context);
    const proxy = await commitAckProxy(databaseUrl);
    t.after(() => proxy.close());
    const fixture = await createFixture(t, { openShell: await openShellDelivery(t, true) });
    const { id: namespaceId } = await fixture.bootstrapNamespace();
    const sourceId = await createModelSource(fixture, namespaceId, "openai");
    const destinationBindingDigest = await importDestinationDigest(fixture, namespaceId, sourceId);
    const actorId = await fixture.administratorPrincipalId();
    const installation = required(await fixture.state.loadInstallation());
    const pool = new pg.Pool({ connectionString: proxy.url, max: 1 });
    const state = new PostgresPlatformState(pool);
    t.after(() => state.close());
    const transactions = createControllerTransactions({ platformState: state, installation });

    // Start at the verified-metadata handoff. Exercise the real freeze, transaction owner,
    // database and audit queue; observe discard requests without implementing a staging Driver.
    function attempt() {
      const expiry = new Date(Date.now() + 300_000).toISOString();
      const frozen: FrozenGatewayImportPreview = {
        installationId: installation.id,
        namespaceId,
        actorId,
        sourceId,
        destinationBindingDigest,
        previewId: randomUUID(),
        restoreId: randomUUID(),
        name: "Freeze check",
        compute: {
          id: fixture.computeDriver.id,
          implementation: fixture.computeDriver.implementation,
        },
        configuration: { kind: "agent", values: createHarnessConfiguration("openclaw", "gpt-5") },
        expiresAt: expiry,
        stagingRetainedUntil: expiry,
        archiveDigest: "a".repeat(64),
        imageDigest: "sha256:" + "b".repeat(64),
        inventoryDigest: "c".repeat(64),
      };
      const caller = new AbortController();
      const auditId = `aud_${randomUUID()}`;
      const audit = (previewId: string): AuditEvent => ({
        id: auditId,
        installationId: installation.id,
        namespaceId,
        actorId,
        occurredAt: new Date().toISOString(),
        kind: "mutation",
        action: "openclaw.agents.import_preview.create",
        resource: { kind: "agent", id: namespaceId, namespaceId },
        outcome: "success",
        details: { previewId },
      });
      const discard = t.mock.fn(async (error: unknown): Promise<never> => {
        throw error;
      });
      return {
        input: {
          transactions,
          signal: caller.signal,
          verifiedPreview: async () => frozen,
          audit,
          discardAfterFailure: discard,
        },
        frozen,
        discard,
        caller,
        read: () =>
          fixture.state.read((view) => view.provisioning.findGatewayImportPreview(frozen)),
        auditCount: async () =>
          (await fixture.pool.query("SELECT 1 FROM occ.audit_events WHERE id=$1", [auditId]))
            .rowCount,
      };
    }

    await t.test("a lost COMMIT reply retains staging and does not return success", async () => {
      const check = attempt();
      proxy.arm();
      await assert.rejects(
        freezeGatewayImportPreview(check.input),
        PostgresCommitOutcomeUnknownError,
      );
      assert.equal(proxy.observedCommit, true);
      assert.deepEqual(await check.read(), check.frozen);
      assert.equal(check.discard.mock.callCount(), 0);
      // An unacknowledged business commit does not deliver a confirmed mutation audit.
      assert.equal(state.auditDelivery.health().unconfirmedEvents, 1);
      assert.equal(await check.auditCount(), 0);
    });

    await t.test("cancellation after acknowledged COMMIT retains the frozen preview", async () => {
      const check = attempt();
      // pg releases this transaction's client after inspecting the server's COMMIT reply,
      // but before the awaiting producer can return a response to the disconnected caller.
      pool.once("release", () => check.caller.abort());
      await assert.rejects(freezeGatewayImportPreview(check.input), { name: "AbortError" });
      assert.deepEqual(await check.read(), check.frozen);
      assert.equal(check.discard.mock.callCount(), 0);
      await waitUntil(
        "the acknowledged preview success audit",
        async () => (await check.auditCount()) === 1,
      );
    });

    await t.test(
      "cancellation before COMMIT rolls back and requests immediate discard",
      async () => {
        const check = attempt();
        await assert.rejects(
          freezeGatewayImportPreview({
            ...check.input,
            audit(previewId) {
              // The INSERT has already run; cancellation here must roll back the row, not just
              // suppress its response or preserve staging as if the COMMIT had been sent.
              check.caller.abort();
              return check.input.audit(previewId);
            },
          }),
          { name: "AbortError" },
        );
        assert.equal(await check.read(), undefined);
        assert.equal(await check.auditCount(), 0);
        assert.equal(check.discard.mock.callCount(), 1);
      },
    );
  },
);
