import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";

import {
  runtimeAuditReference,
  runtimeAuditReplayVerifier,
  verifyRuntimeAuditReplay,
} from "../../packages/audit/src/index.ts";
import { privateBootstrapDirectory } from "../helpers/bootstrap-installation.mjs";
import { createRuntimeAuditHarness, readAllAuditEvents } from "../helpers/runtime-audit-harness.ts";
import { waitUntil } from "../helpers/wait-for.ts";
import type { checkToolAudit } from "./postgres-agent-audit-tools-case.ts";

const requested = "openclaw.runtime.tool_call.requested";
const resolved = "openclaw.runtime.approval.resolved";
const linked = "openclaw.runtime.tool_content.linked";

type Evidence = { action: string; details: Record<string, unknown> };
type Signed = { body: string; verifier: string; signature: string };

export async function checkAuditIdentifiers(
  t: TestContext,
  input: Parameters<typeof checkToolAudit>[1],
) {
  await t.test(
    "the Gateway protects sensitive IDs before binding and on delivery",
    async (child) => {
      const directory = await privateBootstrapDirectory(child, "audit-review-identifiers-");
      const { agentId, revisionId, token } = input.codex;
      const sessionId = randomUUID();
      const secrets: string[] = [];
      const credentialId = () => {
        const id = "sk-" + randomUUID().replaceAll("-", "");
        secrets.push(id);
        return id;
      };
      const cases = (["before", "after"] as const).flatMap((order) =>
        (["control", "approval", "message", "transcript"] as const).map((kind) => ({
          order,
          kind,
          toolCallId: randomUUID(),
          runId: randomUUID(),
          approvalId: kind === "approval" ? credentialId() : randomUUID(),
          messageId: kind === "message" ? credentialId() : randomUUID(),
          transcriptId: kind === "transcript" ? credentialId() : randomUUID(),
        })),
      );
      type Sample = (typeof cases)[number];
      const noRaw = (value: string | Buffer, location: string) => {
        for (const secret of secrets) {
          assert.ok(!value.includes(secret), "A credential-shaped ID reached " + location);
        }
      };
      const scanDisk = () => {
        // Only observations.sqlite exists (plus optional WAL/SHM files). Deleted rows can linger
        // before a checkpoint, so inspect every SQLite file while the writer is open.
        const files = readdirSync(directory).filter((file) =>
          /\.sqlite(?:-wal|-shm)?$/u.test(file),
        );
        assert.ok(files.includes("observations.sqlite"));
        assert.ok(
          files.every((file) => /^observations\.sqlite(?:-wal|-shm)?$/u.test(file)),
          `Unexpected extra SQLite files: ${files.join(", ")}`,
        );
        for (const file of files) {
          noRaw(readFileSync(join(directory, file)), file);
        }
      };
      const producer = await createRuntimeAuditHarness(child, {
        endpoint: input.endpoint,
        ca: input.ca,
        source: "codex",
        revisionId,
        token,
        directory,
        readMessageId: (session, run) =>
          session === sessionId
            ? cases.find((sample) => sample.runId === run)?.messageId
            : undefined,
      });
      const start = (s: Sample) =>
        producer.tools.observeAgentEvent({
          sessionId,
          runId: s.runId,
          stream: "tool",
          ts: Date.now(),
          data: { phase: "start", name: "exec", toolCallId: s.toolCallId },
        });
      const verdict = (s: Sample) =>
        producer.receiveGuardian({
          sessionId,
          runId: s.runId,
          ts: Date.now(),
          data: {
            method: "item/autoApprovalReview/completed",
            phase: "completed",
            status: "denied",
            actionType: "command",
            targetItemId: s.toolCallId,
            reviewId: s.approvalId,
          },
        });
      const saved = (s: Sample) =>
        producer.tools.observeTranscript({
          target: { sessionId },
          messageId: s.transcriptId,
          message: {
            role: "toolResult",
            toolName: "exec",
            toolCallId: s.toolCallId,
            __openclaw: { runId: s.runId },
            details: {
              approvalReviews: [
                {
                  id: s.approvalId,
                  label: "Guardian",
                  status: "denied",
                  rationale: "A restricted file was requested.",
                },
              ],
            },
          },
        });
      const transcript = (sample: Sample) => {
        saved(sample);
        // A transcript cannot turn a digest into an address by presenting
        // the public correlation ID as the original review or message ID.
        if (sample.kind === "approval") {
          saved({ ...sample, approvalId: runtimeAuditReference(sample.approvalId) });
        } else if (sample.kind === "transcript") {
          saved({ ...sample, transcriptId: runtimeAuditReference(sample.transcriptId) });
        }
      };

      // Hold every newly queued row in observations.sqlite so neither transfer nor cleanup can
      // mask a plaintext credential before we verify every signed payload on disk.
      using queue = new DatabaseSync(join(directory, "observations.sqlite"));
      queue.exec(`CREATE TRIGGER hold_for_inspection AFTER INSERT ON observations
        WHEN NEW.held_status IS NULL
        BEGIN UPDATE observations SET held_status = 503 WHERE rowid = NEW.rowid; END`);

      const early = cases.filter((sample) => sample.order === "before");
      for (const sample of early) {
        verdict(sample);
        transcript(sample);
      }
      scanDisk();

      for (const sample of cases) {
        start(sample);
        if (sample.order === "after") {
          verdict(sample);
          transcript(sample);
        }
      }
      scanDisk();

      const signed = () =>
        queue.prepare("SELECT body, verifier, signature FROM observations").all() as Signed[];
      const verifier = runtimeAuditReplayVerifier(token);
      const snapshot = signed().map((row) => {
        noRaw(row.body, "a signed payload");
        assert.equal(row.verifier, verifier);
        assert.ok(
          verifyRuntimeAuditReplay(
            { revisionId, source: "codex", endpoint: input.endpoint, body: row.body },
            verifier,
            row.signature,
          ),
        );
        const { action, ...details } = JSON.parse(row.body) as { action: string } & Record<
          string,
          unknown
        >;
        return { action, details };
      });
      const check = (records: Evidence[]) => {
        for (const sample of cases) {
          const group = records.filter(({ details }) => details.toolCallId === sample.toolCallId);
          const requests = group.filter(({ action }) => action === requested);
          const decisions = group.filter(({ action }) => action === resolved);
          const links = group.filter(({ action }) => action === linked);
          assert.equal(requests.length, 1);
          assert.equal(decisions.length, 1);
          const expectedMessage = sample.kind === "message" ? undefined : sample.messageId;
          assert.equal(requests[0]!.details.messageId, expectedMessage);
          assert.equal(decisions[0]!.details.messageId, expectedMessage);
          assert.equal(decisions[0]!.details.approvalId, runtimeAuditReference(sample.approvalId));
          // A digest is a correlation key only. It cannot identify a saved
          // transcript. A sensitive input ID does not taint a separate safe
          // review link with its own verified transcript and approval IDs.
          const usable = sample.kind === "control" || sample.kind === "message";
          assert.equal(links.length, usable ? 1 : 0);
          if (usable) {
            assert.equal(links[0]!.details.transcriptMessageId, sample.transcriptId);
            assert.equal(links[0]!.details.approvalId, sample.approvalId);
          }
        }
      };
      check(snapshot);

      // Release the exact signed bytes we inspected and drain them cleanly on restart.
      await producer.close();
      queue.exec("DROP TRIGGER hold_for_inspection; UPDATE observations SET held_status = NULL;");
      await producer.restart();
      await waitUntil(
        "the identifier fixture's signed queue to drain",
        () => signed().length === 0,
      );

      const persisted = (
        await input.pool.query<Evidence>(
          `SELECT action, details FROM occ.audit_events
           WHERE resource_id = $1 AND kind = 'runtime_activity'
             AND details->>'sessionId' = $2`,
          [agentId, sessionId],
        )
      ).rows;
      noRaw(JSON.stringify(persisted), "PostgreSQL");
      check(persisted);

      const pageEvents = await readAllAuditEvents((cursor) => input.readPage(agentId, cursor));
      noRaw(JSON.stringify(pageEvents), "the public audit page");
      const listed = pageEvents.flatMap((row) =>
        row.event === "runtime_activity" &&
        "sessionId" in row.details &&
        row.details.sessionId === sessionId
          ? [{ action: row.action, details: { ...row.details } }]
          : [],
      );
      check(listed);
      scanDisk();
      await producer.close();
    },
  );
}
