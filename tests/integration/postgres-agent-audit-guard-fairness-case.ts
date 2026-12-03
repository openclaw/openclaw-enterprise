import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";

import {
  runtimeAuditReplayVerifier,
  verifyRuntimeAuditReplay,
} from "../../packages/audit/src/index.ts";
import { privateBootstrapDirectory } from "../helpers/bootstrap-installation.mjs";
import { waitUntil } from "../helpers/wait-for.ts";
import type { checkToolAudit } from "./postgres-agent-audit-tools-case.ts";

const runtime = new URL("../../deploy/runtime/managed-runtime-audit/", import.meta.url);
const linked = "openclaw.runtime.tool_content.linked";

export async function checkGuardFairness(
  t: TestContext,
  input: Parameters<typeof checkToolAudit>[1],
) {
  await t.test("a full revision cannot delay revocations for another revision", async (child) => {
    const { createAuditDelivery } = await import(new URL("sink.mjs", runtime).href);
    const { createToolAudit } = await import("../../deploy/runtime/managed-runtime-audit/tools.ts");
    const directory = await privateBootstrapDirectory(child, "review-guard-fairness-");
    const { revisionId, token, agentId } = input.codex;
    // Keep the synthetic writer local. Its ID sorts before the live revision
    // so one entire guard batch can consist of its blocked revocations.
    const retiredId = "00000000-0000-4000-8000-000000000001";
    assert.ok(retiredId < revisionId);
    const open = (id: string, credential: string) =>
      createAuditDelivery(
        { url: input.endpoint, source: "codex", revisionId: id },
        input.ca,
        credential,
        directory,
      );
    const retired = open(retiredId, randomBytes(32).toString("base64url"));
    let current = open(revisionId, token);
    const queue = new DatabaseSync(join(directory, "observations.sqlite"));
    try {
      queue.exec(`CREATE TRIGGER reject_old BEFORE INSERT ON observations
        WHEN NEW.revision_id='${retiredId}' BEGIN SELECT RAISE(IGNORE); END`);
      const sessionId = randomUUID();
      const runId = randomUUID();
      const seed = (tools: ReturnType<typeof createToolAudit>) => {
        const toolCallId = randomUUID();
        const approvalId = randomUUID();
        tools.observeAgentEvent({
          sessionId,
          runId,
          stream: "tool",
          data: { phase: "start", name: "bash", toolCallId },
        });
        tools.recordApproval({
          sessionId,
          runId,
          toolCallId,
          approvalId,
          reviewerType: "auto",
          decision: "deny",
          reviewTrigger: "unavailable",
          occurredAt: new Date().toISOString(),
        });
        const report = () =>
          tools.observeTranscript({
            target: { sessionId },
            messageId: randomUUID(),
            message: {
              role: "toolResult",
              __openclaw: { runId },
              toolCallId,
              toolName: "bash",
              details: {
                approvalReviews: [
                  {
                    id: approvalId,
                    label: "Guardian",
                    status: "denied",
                    rationale: "Review required.",
                  },
                ],
              },
            },
          });
        report();
        return { approvalId, report };
      };
      const oldTools = createToolAudit(retired);
      const blocked = Array.from({ length: 16 }, () => seed(oldTools));
      const tools = createToolAudit(current);
      const live = seed(tools);
      const acrossRestart = seed(tools);
      const visible = async (approvalId: string) =>
        (await input.readPage(agentId)).events.some(
          (entry) =>
            entry.event === "runtime_activity" &&
            entry.action === linked &&
            "approvalId" in entry.details &&
            entry.details.approvalId === approvalId,
        );
      const revoked = async (approvalId: string) =>
        (
          await input.pool.query(
            `SELECT id FROM occ.audit_events WHERE resource_id=$1 AND action=$2
            AND details->>'approvalId'=$3 AND details->>'reviewStatus'='conflict'`,
            [agentId, linked, approvalId],
          )
        ).rowCount === 1;
      await waitUntil(
        "both current reason links to become readable",
        async () => (await visible(live.approvalId)) && (await visible(acrossRestart.approvalId)),
      );

      // A second saved message makes each reason ambiguous. Refuse the normal
      // metadata write, forcing the guard to use its pre-signed revocation.
      using ledger = new DatabaseSync(join(directory, "review-links.sqlite"));
      using guard = new DatabaseSync(join(directory, "review-guard.sqlite"));
      ledger.exec(`CREATE TRIGGER fail_metadata BEFORE INSERT ON review_links
        BEGIN SELECT RAISE(ABORT,'simulated ledger failure'); END`);
      for (const review of blocked) {
        review.report();
      }
      const pendingOld = () =>
        guard
          .prepare(
            "SELECT count(*) n FROM review_guard WHERE revision_id=? AND blocked=1 AND sent=0",
          )
          .get(retiredId)?.n;
      assert.equal(pendingOld(), 16);
      live.report();
      await waitUntil("the current revocation while the old queue stays blocked", () =>
        revoked(live.approvalId),
      );
      assert.equal(await visible(live.approvalId), false);
      assert.equal(pendingOld(), 16);

      // Leave the second revocation on disk. Startup must give it a chance
      // even when the first 16 records in index order still cannot move.
      queue.exec(`CREATE TRIGGER hold_current BEFORE INSERT ON observations
        WHEN json_extract(NEW.body,'$.approvalId')='${acrossRestart.approvalId}'
          AND json_extract(NEW.body,'$.reviewStatus')='conflict'
        BEGIN SELECT RAISE(IGNORE); END`);
      acrossRestart.report();
      ledger.exec("DROP TRIGGER fail_metadata");
      retired.close();
      current.close();
      assert.equal(await visible(acrossRestart.approvalId), true);
      queue.exec("DROP TRIGGER hold_current");
      current = open(revisionId, token);
      await waitUntil("the restarted Gateway to revoke the second link", () =>
        revoked(acrossRestart.approvalId),
      );
      assert.equal(await visible(acrossRestart.approvalId), false);
      assert.equal(pendingOld(), 16);

      // Both accepted revocations retain the issuing revision's signature.
      const closures = guard
        .prepare("SELECT revocation FROM review_guard WHERE revision_id=? AND blocked=1 AND sent=1")
        .all(revisionId);
      assert.equal(closures.length, 2);
      for (const row of closures) {
        const receipt = JSON.parse(String(row.revocation));
        assert.equal(receipt.verifier, runtimeAuditReplayVerifier(token));
        assert.ok(
          verifyRuntimeAuditReplay(
            { revisionId, source: "codex", endpoint: receipt.endpoint, body: receipt.body },
            receipt.verifier,
            receipt.signature,
          ),
        );
      }
      const healthy = seed(createToolAudit(current));
      await waitUntil("a separate review to remain readable", () => visible(healthy.approvalId));
      assert.equal(pendingOld(), 16);
    } finally {
      current.close();
      retired.close();
      queue.close();
    }
  });
}
