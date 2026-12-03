import assert from "node:assert/strict";
import type { AgentAuditEntry, AgentAuditPage } from "@openclaw-enterprise/contracts";
import { registerQaSecret } from "./qa-secrets.ts";

export async function assertLinkedAgentAudit({
  auditPath,
  readRequestId,
  deployRequestId,
  readPage,
}: {
  auditPath: string;
  readRequestId: string | undefined;
  deployRequestId: string | undefined;
  readPage: (path: string) => Promise<AgentAuditPage>;
}): Promise<void> {
  assert.ok(
    typeof readRequestId === "string" && readRequestId.trim().length > 0,
    "the Agent read must return its request ID",
  );
  assert.ok(
    typeof deployRequestId === "string" && deployRequestId.trim().length > 0,
    "the deployment must return its request ID",
  );
  // Each page discloses audit data. Reuse events already read before requesting more.
  const first = await readPage(auditPath);
  const events = [...first.events];
  const maxPages = 10;
  const usedCursors = new Set<string>();
  let cursor = first.nextCursor;
  async function findEvent(matches: (entry: AgentAuditEntry) => boolean) {
    let entry = events.find(matches);
    while (!entry && cursor !== null) {
      assert.ok(
        1 + usedCursors.size < maxPages,
        `Agent audit search stopped after ${maxPages} pages`,
      );
      assert.ok(
        typeof cursor === "string" && cursor.length > 0 && !usedCursors.has(cursor),
        "the audit cursor must advance",
      );
      usedCursors.add(cursor);
      registerQaSecret(cursor);
      const page = await readPage(`${auditPath}&cursor=${encodeURIComponent(cursor)}`);
      events.push(...page.events);
      entry = page.events.find(matches);
      cursor = page.nextCursor;
    }
    return entry;
  }

  assert.ok(
    await findEvent(
      (entry) =>
        entry.event === "api_request" &&
        entry.operationId === "getAgent" &&
        entry.outcome === "success" &&
        entry.requestId === readRequestId,
    ),
    "the successful Agent read must have an audit record",
  );
  // Use the request ID returned by the original deployment and match the successful attempt.
  const queued = await findEvent(
    (entry) => entry.event === "work_queued" && entry.requestId === deployRequestId,
  );
  assert.ok(
    queued?.event === "work_queued" && queued.workId,
    "the deployment must have a queue record",
  );
  const result = await findEvent(
    (entry) =>
      entry.event === "work_result" &&
      entry.workId === queued.workId &&
      entry.workState === "succeeded",
  );
  assert.ok(
    result?.event === "work_result" && result.attemptId,
    "the deployment must have a successful worker result",
  );
  assert.ok(
    await findEvent(
      (entry) =>
        entry.event === "work_claimed" &&
        entry.workId === queued.workId &&
        entry.attemptId === result.attemptId,
    ),
    "the result must refer to the claim for this deployment",
  );
}
