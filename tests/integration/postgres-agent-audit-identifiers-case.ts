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
import { waitUntil } from "../helpers/wait-for.ts";
import type { checkToolAudit } from "./postgres-agent-audit-tools-case.ts";

const runtime = new URL("../../deploy/runtime/managed-runtime-audit/", import.meta.url);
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
      const { createAuditDelivery } = await import(new URL("sink.mjs", runtime).href);
      const { createToolAudit } =
        await import("../../deploy/runtime/managed-runtime-audit/tools.ts");
      const { registerCodexGuardianSubscription } =
        await import("../../deploy/runtime/managed-runtime-audit/guardian.ts");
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
        // Deleted SQLite rows can still be found in the database or its log.
        // Inspect the files while the writer is open, before a checkpoint.
        const files = readdirSync(directory).filter((file) =>
          /\.sqlite(?:-wal|-shm)?$/u.test(file),
        );
        assert.ok(files.includes("review-links.sqlite"));
        assert.ok(files.includes("observations.sqlite"));
        for (const file of files) {
          noRaw(readFileSync(join(directory, file)), file);
        }
      };
      const writer = () => {
        const sink = createAuditDelivery(
          { url: input.endpoint, source: "codex", revisionId },
          input.ca,
          token,
          directory,
        );
        child.after(() => sink.close());
        const tools = createToolAudit(sink, (session: string, run: string) =>
          session === sessionId
            ? cases.find((sample) => sample.runId === run)?.messageId
            : undefined,
        );
        let receive!: (event: Record<string, unknown>) => void;
        registerCodexGuardianSubscription(
          {
            agent: {
              events: {
                registerAgentEventSubscription(sub: { handle: typeof receive }) {
                  receive = sub.handle;
                },
              },
            },
          },
          () => tools,
        );
        return { sink, tools, receive };
      };
      let producer = writer();
      const start = (s: Sample) =>
        producer.tools.observeAgentEvent({
          sessionId,
          runId: s.runId,
          stream: "tool",
          ts: Date.now(),
          data: { phase: "start", name: "exec", toolCallId: s.toolCallId },
        });
      const verdict = (s: Sample) =>
        producer.receive({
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

      // Before any tool starts, neither the durable pending index nor a saved
      // transcript candidate may contain plaintext credentials. A safe pending
      // verdict proves that this stage actually reached the on-disk store.
      const early = cases.filter((sample) => sample.order === "before");
      for (const sample of early) {
        verdict(sample);
        transcript(sample);
      }
      using history = new DatabaseSync(join(directory, "review-links.sqlite"), { readOnly: true });
      const pending = () => history.prepare("SELECT approval_id FROM unbound_reviews").all();
      const metadata = () => history.prepare("SELECT metadata FROM review_links").all();
      const control = early.find((sample) => sample.kind === "control")!;
      assert.ok(pending().some((row) => row.approval_id === control.approvalId));
      noRaw(JSON.stringify(pending()), "the unbound review index");
      noRaw(JSON.stringify(metadata()), "unbound review metadata");
      scanDisk();

      // Restart without resending any early verdict. Hold the review rows in
      // their signed outbox so neither transfer nor cleanup can mask a leak.
      producer.sink.close();
      producer = writer();
      using queue = new DatabaseSync(join(directory, "observations.sqlite"));
      queue.exec(`CREATE TRIGGER wait_for_identifiers BEFORE INSERT ON observations
       WHEN json_extract(NEW.body, '$.approvalId') IS NOT NULL
       BEGIN SELECT RAISE(IGNORE); END`);
      for (const sample of cases) {
        start(sample);
        if (sample.order === "after") {
          verdict(sample);
          transcript(sample);
        }
      }
      assert.equal(pending().length, 0);
      noRaw(JSON.stringify(metadata()), "bound review metadata");
      scanDisk();
      const signed = (db: DatabaseSync, table: "observations" | "review_outbox") =>
        db.prepare("SELECT body, verifier, signature FROM " + table).all() as Signed[];
      const local = [...signed(queue, "observations"), ...signed(history, "review_outbox")];
      const verifier = runtimeAuditReplayVerifier(token);
      const snapshot = local.map((row) => {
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
      // A clean restart drains the exact bytes we inspected. Verify both
      // persisted rows and the actual public API projection independently.
      producer.sink.close();
      queue.exec("DROP TRIGGER wait_for_identifiers");
      producer = writer();
      await waitUntil(
        "the identifier fixture's signed queue to drain",
        () => !signed(queue, "observations").length && !signed(history, "review_outbox").length,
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
      const page = await input.readPage(agentId);
      noRaw(JSON.stringify(page), "the public audit page");
      const listed = page.events.flatMap((row) =>
        row.event === "runtime_activity" &&
        "sessionId" in row.details &&
        row.details.sessionId === sessionId
          ? [{ action: row.action, details: { ...row.details } }]
          : [],
      );
      check(listed);
      scanDisk();
      producer.sink.close();
    },
  );
}
