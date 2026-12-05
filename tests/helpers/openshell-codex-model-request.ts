import assert from "node:assert/strict";
import type { AgentRuntimeLogPageWire } from "../../packages/contracts/src/api/resources.ts";
import { waitUntil } from "./wait-for.ts";

/** Start at the current Supervisor log cursor so an earlier turn cannot satisfy the check. */
export async function watchCodexModelRequest(
  agentPath: string,
  revisionId: string,
  readPage: (path: string) => Promise<AgentRuntimeLogPageWire>,
) {
  const logsPath = `${agentPath}/deployments/${revisionId}/runtime/logs?source=sandbox&tailLines=1000`;
  let cursor: string | undefined;
  async function nextLogPage(): Promise<AgentRuntimeLogPageWire> {
    const query = cursor === undefined ? "sinceSeconds=1" : `cursor=${encodeURIComponent(cursor)}`;
    const page = await readPage(`${logsPath}&${query}`);
    assert.equal(page.revisionId, revisionId);
    assert.ok(page.cursor, "The Supervisor log must support cursor-based follow.");
    if (cursor !== undefined) {
      assert.ok(
        page.records.every((record) => record.type !== "gap" || record.reason === "truncated"),
        "The Supervisor log must remain continuous across the turn.",
      );
    }
    cursor = page.cursor;
    return page;
  }
  // Drain the entire initial window before chat, including any wire-size continuation pages.
  await waitUntil(
    "the pre-turn Supervisor log boundary",
    async () => !(await nextLogPage()).truncated,
  );
  return () =>
    waitUntil(
      "a new allowed HTTPS model request on the Codex revision",
      async () => {
        const page = await nextLogPage();
        return page.records.some(
          (record) =>
            record.type === "line" &&
            record.kind === "sandbox" &&
            record.decision?.decision === "allowed" &&
            record.fields?.method === "POST" &&
            typeof record.fields.url === "string" &&
            URL.parse(record.fields.url)?.href ===
              "https://chatgpt.com/backend-api/codex/responses",
        );
      },
      { timeoutMs: 30_000, intervalMs: 1000 },
    );
}
