import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import type { AgentAuditPage } from "@openclaw-enterprise/contracts";
import type pg from "pg";

import { privateBootstrapDirectory } from "../helpers/bootstrap-installation.mjs";
import { waitUntil } from "../helpers/wait-for.ts";

const runtime = new URL("../../deploy/runtime/managed-runtime-audit/", import.meta.url);

export async function checkReviewDelivery(
  t: TestContext,
  input: {
    endpoint: string;
    ca: Buffer;
    pool: pg.Pool;
    openclaw: { agentId: string; revisionId: string; token: string };
    readPage: (agentId: string) => Promise<AgentAuditPage>;
  },
) {
  await t.test(
    "a live Gateway drains pending reviews and retries an idle conflict",
    async (child) => {
      const { createAuditDelivery } = await import(new URL("sink.mjs", runtime).href);
      const { createToolAudit } = await import(new URL("tools.mjs", runtime).href);
      const directory = await privateBootstrapDirectory(child, "audit-review-live-");
      const { agentId, revisionId, token } = input.openclaw;
      // Advance the real poll callback without waiting 15 seconds. SQLite, TLS
      // and PostgreSQL use the regular delivery path and real time.
      child.mock.timers.enable({ apis: ["setInterval"] });
      const sink = createAuditDelivery(
        { url: input.endpoint, source: "openclaw", revisionId },
        input.ca,
        token,
        directory,
      );
      const queue = new DatabaseSync(join(directory, "observations.sqlite"));
      try {
        const tools = createToolAudit(sink);
        const sessionId = randomUUID();
        const runId = randomUUID();
        const toolCallId = randomUUID();
        const approvalId = randomUUID();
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
        const stored = async () =>
          (
            await input.pool.query<{ action: string; status: string | null }>(
              `SELECT action, details->>'reviewStatus' AS status FROM occ.audit_events
         WHERE resource_id=$1 AND details->>'approvalId'=$2 AND kind='runtime_activity'`,
              [agentId, approvalId],
            )
          ).rows;
        const queued = () => queue.prepare("SELECT count(*) AS n FROM observations").get()?.n;
        const visible = async () =>
          (await input.readPage(agentId)).events.some(
            (entry) =>
              entry.event === "runtime_activity" &&
              entry.action === "openclaw.runtime.tool_content.linked" &&
              "approvalId" in entry.details &&
              entry.details.approvalId === approvalId,
          );

        // Refuse just the review writes while the call request is in flight.
        // The 204 for that request must free both records without a poll or restart.
        queue.exec(`CREATE TRIGGER wait_for_request BEFORE INSERT ON observations
        WHEN json_extract(NEW.body, '$.approvalId') IS NOT NULL
          AND EXISTS (SELECT 1 FROM observations WHERE json_extract(body,'$.action')='openclaw.runtime.tool_call.requested')
        BEGIN SELECT RAISE(IGNORE); END`);
        notify(messageId);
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
      } finally {
        queue.close();
        sink.close();
        child.mock.timers.reset();
      }
    },
  );
}
