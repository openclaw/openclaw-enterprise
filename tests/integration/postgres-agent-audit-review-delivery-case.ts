import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import type { AgentAuditPage } from "@openclaw-enterprise/contracts";
import type pg from "pg";

import { privateBootstrapDirectory } from "../helpers/bootstrap-installation.mjs";
import { withPool } from "../helpers/postgres-database.mjs";
import { waitUntil } from "../helpers/wait-for.ts";

const runtime = new URL("../../deploy/runtime/managed-runtime-audit/", import.meta.url);

export async function checkReviewDelivery(
  t: TestContext,
  input: {
    endpoint: string;
    ca: Buffer;
    pool: pg.Pool;
    migrationUrl: string;
    openclaw: { agentId: string; revisionId: string; token: string };
    readPage: (agentId: string) => Promise<AgentAuditPage>;
    post: (payload: unknown, token: string, source: string) => Promise<number | undefined>;
  },
) {
  await t.test(
    "Gateway delivery recovers pending reviews and withholds ambiguous links",
    async (child) => {
      const { createAuditDelivery } = await import(new URL("sink.mjs", runtime).href);
      const { createToolAudit } =
        await import("../../deploy/runtime/managed-runtime-audit/tools.ts");
      const directory = await privateBootstrapDirectory(child, "audit-review-live-");
      const { agentId, revisionId, token } = input.openclaw;
      // Advance the real poll callback without waiting 15 seconds. SQLite, TLS
      // and PostgreSQL use the regular delivery path and real time.
      child.mock.timers.enable({ apis: ["setInterval"] });
      const open = () =>
        createAuditDelivery(
          { url: input.endpoint, source: "openclaw", revisionId },
          input.ca,
          token,
          directory,
        );
      let sink = open();
      const queue = new DatabaseSync(join(directory, "observations.sqlite"));
      try {
        const tools = createToolAudit(sink);
        const sessionId = randomUUID();
        const runId = randomUUID();
        let toolCallId = randomUUID();
        let approvalId = randomUUID();
        const messageId = randomUUID();
        const notify = (id: string) =>
          tools.observeTranscript({
            target: { sessionId },
            messageId: id,
            message: {
              role: "toolResult",
              __openclaw: { runId },
              toolCallId,
              toolName: "exec",
              details: {
                approvalReviews: [
                  {
                    id: approvalId,
                    label: "Guardian",
                    status: "denied",
                    rationale: "Read denied.",
                  },
                ],
              },
            },
          });
        const deny = () =>
          tools.observeNativeTool({
            sessionId,
            runId,
            ts: Date.now(),
            data: {
              phase: "review",
              name: "exec",
              toolCallId,
              reviewId: approvalId,
              decision: "deny",
              reviewTrigger: "allowlist-miss",
            },
          });
        const stored = async (id = approvalId) =>
          (
            await input.pool.query<{ action: string; status: string | null }>(
              `SELECT action, details->>'reviewStatus' AS status FROM occ.audit_events
         WHERE resource_id=$1 AND details->>'approvalId'=$2 AND kind='runtime_activity'`,
              [agentId, id],
            )
          ).rows;
        const queued = () => queue.prepare("SELECT count(*) AS n FROM observations").get()?.n;
        const visible = async (id = approvalId) =>
          (await input.readPage(agentId)).events.some(
            (entry) =>
              entry.event === "runtime_activity" &&
              entry.action === "openclaw.runtime.tool_content.linked" &&
              "approvalId" in entry.details &&
              entry.details.approvalId === id,
          );

        // Refuse just the review writes while the call request is in flight.
        // The 204 for that request must free both records without a poll or restart.
        queue.exec(`CREATE TRIGGER wait_for_request BEFORE INSERT ON observations
        WHEN json_extract(NEW.body, '$.approvalId') IS NOT NULL
          AND EXISTS (SELECT 1 FROM observations WHERE json_extract(body,'$.action')='openclaw.runtime.tool_call.requested')
        BEGIN SELECT RAISE(IGNORE); END`);
        notify(messageId);
        deny();
        using outbox = new DatabaseSync(join(directory, "review-links.sqlite"), { readOnly: true });
        const remaining = () => outbox.prepare("SELECT count(*) AS n FROM review_outbox").get()?.n;
        assert.equal(queued(), 1);
        assert.equal(remaining(), 2);
        await waitUntil(
          "a committed request to release a verdict and its reason",
          async () => !queued() && !remaining() && (await stored()).length === 2,
        );
        assert.equal(await visible(), true);

        // The original link is readable. Reject its conflict marker and leave
        // the Gateway idle. The interval must recover without another signal.
        queue.exec(`DROP TRIGGER wait_for_request;
        CREATE TRIGGER reject_conflict BEFORE INSERT ON observations
        WHEN json_extract(NEW.body, '$.reviewStatus')='conflict'
        BEGIN SELECT RAISE(IGNORE); END`);
        notify(randomUUID());
        assert.equal(remaining(), 1);
        assert.equal(queued(), 0);
        queue.exec("DROP TRIGGER reject_conflict");
        child.mock.timers.tick(14_999);
        assert.equal(remaining(), 1);
        child.mock.timers.tick(1);
        await waitUntil(
          "the idle poll to deliver the conflict",
          async () => !queued() && !remaining() && (await stored()).length === 3,
        );
        assert.deepEqual((await stored()).map((row) => row.status ?? "verdict").sort(), [
          "conflict",
          "denied",
          "verdict",
        ]);
        assert.equal(await visible(), false, "The API must withhold the once-visible link.");

        toolCallId = randomUUID();
        approvalId = randomUUID();
        const ambiguousCall = { toolCallId, approvalId };
        const unreservedReviewId = randomUUID();
        // Reject writes for this call at the real receiver. Keep the revocation
        // out of the delivery queue so it cannot hide an already-committed link.
        queue.exec(`CREATE TRIGGER reject_conflict BEFORE INSERT ON observations
        WHEN json_extract(NEW.body, '$.reviewStatus')='conflict'
        BEGIN SELECT RAISE(IGNORE); END`);
        await withPool(input.migrationUrl, async (migrator: pg.Pool) => {
          await migrator.query(`ALTER TABLE occ.audit_events ADD CONSTRAINT reject_review_call
            CHECK (kind <> 'runtime_activity' OR details->>'toolCallId' <> '${toolCallId}') NOT VALID`);
          try {
            notify(randomUUID());
            deny();
            const retained = queue
              .prepare("SELECT body FROM observations ORDER BY rowid")
              .all()
              .map(({ body }) => JSON.parse(String(body)));
            assert.deepEqual(
              retained.map((event) => event.action),
              [
                "openclaw.runtime.tool_call.requested",
                "openclaw.runtime.approval.resolved",
                "openclaw.runtime.tool_content.linked",
              ],
            );
            assert.equal(retained[2].reviewStatus, "denied");
            assert.equal(await input.post(retained[0], token, "openclaw"), 503);
            // The rejected request also delays the next review on this revision.
            toolCallId = randomUUID();
            approvalId = unreservedReviewId;
            notify(randomUUID());
            deny();
            assert.ok(
              queue
                .prepare(
                  `SELECT 1 FROM observations WHERE json_extract(body,'$.approvalId')=?
                   AND json_extract(body,'$.reviewStatus')='denied'`,
                )
                .get(unreservedReviewId),
              "A reason approved by the original guard must be queued before it is lost.",
            );
            toolCallId = ambiguousCall.toolCallId;
            approvalId = ambiguousCall.approvalId;
            notify(randomUUID());
            assert.equal(remaining(), 1, "The conflict must be durable during the outage.");
            await sink.close();
            assert.deepEqual(await stored(), []);
            assert.deepEqual(await stored(unreservedReviewId), []);
          } finally {
            await migrator.query("ALTER TABLE occ.audit_events DROP CONSTRAINT reject_review_call");
          }
        });

        // A replacement guard can register this revision, but cannot prove
        // the queued reason has a durable revocation reserved.
        const guardPath = join(directory, "review-guard.sqlite");
        await rm(guardPath);
        new DatabaseSync(guardPath).close();
        sink = open();
        await waitUntil(
          "the restored receiver to commit the verdict while the conflict is still blocked",
          async () =>
            !queued() &&
            (await stored()).length > 0 &&
            (await stored(unreservedReviewId)).length > 0,
        );
        assert.deepEqual(await stored(), [
          { action: "openclaw.runtime.approval.resolved", status: null },
        ]);
        assert.equal(await visible(), false);
        assert.deepEqual(await stored(unreservedReviewId), [
          { action: "openclaw.runtime.approval.resolved", status: null },
        ]);
        assert.equal(await visible(unreservedReviewId), false);

        queue.exec("DROP TRIGGER reject_conflict");
        child.mock.timers.tick(15_000);
        await waitUntil(
          "the delayed conflict to reach the receiver",
          async () => !queued() && !remaining() && (await stored()).length === 2,
        );
        assert.deepEqual((await stored()).map((row) => row.status ?? "verdict").sort(), [
          "conflict",
          "verdict",
        ]);
      } finally {
        await sink.close();
        queue.close();
        child.mock.timers.reset();
      }
    },
  );
}
