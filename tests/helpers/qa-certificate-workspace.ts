import assert from "node:assert/strict";
import { normalizeInitialWorkspaceFiles } from "../../packages/contracts/src/index.ts";
import { asRecord } from "../../packages/utils/src/objects.ts";

// The public live-file API can create or replace a file, but cannot delete it.
// Seed the disposable Agent at creation instead of changing an absent live file.
export const certificateWorkspaceDefaults = Object.freeze({
  "AGENTS.md": "# Certificate continuity\nPreserve this workspace during certificate changes.\n",
});

export async function captureQaCertificateWorkspace(
  fixture: { api(method: "GET", path: string): Promise<unknown> },
  agent: { id: string; namespaceId: string },
) {
  const path = `/namespaces/${agent.namespaceId}/agents/${agent.id}/workspace/files/AGENTS.md`;
  const read = async () => {
    // In particular, a missing Agent/file is not an empty file. The ordinary
    // authenticated API caller must propagate every non-success response.
    const value = asRecord(await fixture.api("GET", path));
    assert.ok(
      value?.name === "AGENTS.md" &&
        typeof value.content === "string" &&
        Object.keys(value).length === 2,
      "Expected the actual AGENTS.md workspace file",
    );
    normalizeInitialWorkspaceFiles({ "AGENTS.md": value.content });
    return value.content;
  };
  const before = await read();
  return async () => {
    assert.ok((await read()) === before, "Original workspace file was not preserved");
  };
}
