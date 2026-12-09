import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { asRecord } from "../../packages/utils/src/index.ts";

type InjectTurn = (
  method: "POST",
  path: string,
  body: unknown,
) => Promise<{
  statusCode: number;
  json(): unknown;
}>;

export async function performImportedTurn(
  prompt: string,
  agentId: string,
  inject: InjectTurn,
): Promise<string> {
  const response = await inject("POST", `/agents/${agentId}/chat`, {
    messages: [{ role: "user", content: prompt }],
    stream: false,
  });
  // Classify failures using only known public labels. Raw replies can carry credentials or prompts.
  if (response.statusCode !== 200) {
    let stage = "unclassified upstream response";
    try {
      const error = asRecord(asRecord(response.json())?.error);
      if (error?.code === "BAD_GATEWAY") {
        stage = "OCC Gateway relay interrupted";
      } else if (error?.code === "GATEWAY_TIMEOUT") {
        stage = "OCC Gateway relay deadline";
      } else if (error?.code === "DEPENDENCY_UNAVAILABLE") {
        stage = "OCC Gateway endpoint unavailable";
      } else if (error?.type === "api_error") {
        stage = "native OpenClaw turn failed";
      } else if (error?.type === "invalid_request_error") {
        stage = "native OpenClaw request rejected";
      }
    } catch {
      stage = "non-JSON Gateway response";
    }
    assert.fail(`Imported plugin chat returned HTTP ${response.statusCode} (${stage}).`);
  }
  const choices = asRecord(response.json())?.choices;
  assert.ok(Array.isArray(choices) && choices.length > 0, "Expected a completion choice.");
  const text = asRecord(asRecord(choices[0])?.message)?.content;
  assert.equal(typeof text, "string", "Expected a text reply from the selected Agent.");
  return String(text);
}

type ImportedMcpReceipt = {
  id: unknown;
  name: string;
  authenticated: boolean;
  marker: string | undefined;
};

// The receiver Pod runs this function as source. Keep it self-contained.
export function recordImportedMcpCall(
  receipts: ImportedMcpReceipt[],
  rpc: { id?: unknown; params: { name: string } },
  authenticated: boolean,
) {
  // Record refusals and notifications too, but only a successful call returns a result.
  const marker =
    authenticated && rpc.id !== undefined
      ? "PROVIDER_RESULT_" + globalThis.crypto.randomUUID()
      : undefined;
  receipts.push({ id: rpc.id, name: rpc.params.name, authenticated, marker });
  return marker === undefined ? undefined : { content: [{ type: "text", text: marker }] };
}

export async function verifyNativeMcpTurn(
  receipts: () => Promise<ImportedMcpReceipt[]>,
  agentId: string,
  submit: InjectTurn,
): Promise<void> {
  async function readReceipts() {
    const rows = await receipts().catch(() => undefined);
    if (!Array.isArray(rows)) {
      throw new Error("Could not read the controlled MCP receipts");
    }
    return rows;
  }
  // An old reply must still fail when the Agent also makes a new call.
  const start = (await readReceipts()).length;
  const reply = await performImportedTurn(
    "Invoke the configured MCP tool get_allowed with {}. If needed use tool_search for get_allowed, then dispatch_action with its returned action id. Return the tool result verbatim.",
    agentId,
    submit,
  );
  const fresh = (await readReceipts()).slice(start);
  assert.ok(
    fresh.some(
      (row) =>
        row?.name === "get_allowed" &&
        row.authenticated === true &&
        typeof row.marker === "string" &&
        row.marker.length > 0 &&
        reply.includes(row.marker),
    ),
    "the Agent did not return the result of a fresh authenticated get_allowed call",
  );
}

interface ImportedSkillFixture {
  kubectl(...args: string[]): Promise<string>;
  waitForManagedHarnessPod(
    namespace: string,
    revision: { id: string; agentId: string },
  ): Promise<unknown>;
}

export async function verifyImportedSkill({
  fixture,
  harnessNamespace,
  gatewayNamespace,
  revision,
  agentId,
  skillMarker,
  inject,
}: {
  fixture: ImportedSkillFixture;
  harnessNamespace: string;
  gatewayNamespace: string;
  revision: { id: string; agentId: string };
  agentId: string;
  skillMarker: string;
  inject: InjectTurn;
}): Promise<void> {
  assert.equal(revision.agentId, agentId);
  const worker = await fixture.waitForManagedHarnessPod(harnessNamespace, revision);
  const workerName = asRecord(asRecord(worker)?.metadata)?.name;
  assert.ok(
    typeof workerName === "string" && workerName.length > 0,
    "Expected a dedicated worker Pod.",
  );
  const gateway = (
    await fixture.kubectl(
      "get",
      "pods",
      "-n",
      gatewayNamespace,
      "-l",
      `openclaw.dev/agent=${agentId},openclaw.dev/revision=${revision.id},openclaw.dev/workload-role=gateway`,
      "-o",
      "jsonpath={.items[0].metadata.name}",
    )
  ).trim();
  assert.ok(gateway, "Expected the selected revision's Gateway Pod.");
  // Check the actual read-only volume, and the marker published with this release.
  const mountedMarker = await fixture.kubectl(
    "exec",
    gateway,
    "-n",
    gatewayNamespace,
    "-c",
    "gateway",
    "--",
    "node",
    "-e",
    `const fs = require('node:fs');
      const path = '/run/oce/imported-plugins/skills/import-probe';
      const mounted = fs.readFileSync('/proc/self/mountinfo','utf8').split('\\n')
        .find(line => line.split(' ')[4] === '/run/oce/imported-plugins');
      if (!mounted?.split(' ')[5]?.split(',').includes('ro')) throw new Error('Imported skill mount must be read-only');
      process.stdout.write(fs.readFileSync(path+'/references/marker.txt','utf8'));`,
  );
  assert.equal(mountedMarker.trim(), skillMarker, "The deployed release must supply the marker.");
  // The Gateway and the dedicated worker have different workspace paths. Direct
  // the executable's output to the same worker directory the check reads below.
  const workspace = (
    await fixture.kubectl(
      "exec",
      workerName,
      "-n",
      harnessNamespace,
      "-c",
      "agent",
      "--",
      "node",
      "-e",
      "process.stdout.write(process.env.OPENCLAW_WORKSPACE_DIR)",
    )
  ).trim();
  assert.match(workspace, /^\/[a-zA-Z0-9_./-]+$/u);
  const proof = `import-proof-${randomUUID()}.txt`;
  const observed = await performImportedTurn(
    `Use the import-probe skill from your available skills. Read its SKILL.md. Use the exec tool on the worker to run the skill's scripts/read-marker executable and pipe its output through tee ${workspace}/${proof} in the same command. Return exactly the single line printed by the executable, including the IMPORT_SCRIPT_RESULT= prefix and the entire value after it. Copy it verbatim as plain text, without Markdown, quotes, or commentary.`,
    agentId,
    inject,
  );
  // The marker is absent from the prompt. Check the result in the worker's real workspace
  // as well as in the answer, so a model-only response cannot count as a delivered skill.
  const expected = `IMPORT_SCRIPT_RESULT=${skillMarker}`;
  const observedFile = await fixture.kubectl(
    "exec",
    workerName,
    "-n",
    harnessNamespace,
    "-c",
    "agent",
    "--",
    "node",
    "-e",
    `const fs = require('node:fs');const path = require('node:path');
      const root = process.env.OPENCLAW_WORKSPACE_DIR;
      if (!root || fs.realpathSync(root) !== '/sandbox/oce/workspace') throw new Error('Expected the managed workspace');
      const file = path.join(root,process.argv[1]);
      if (!fs.lstatSync(file).isFile()) throw new Error('Expected a regular workspace proof file');
      const content = fs.readFileSync(file,'utf8');
      fs.unlinkSync(file);
      process.stdout.write(content);`,
    proof,
  );
  assert.equal(
    observedFile.trim() === expected,
    true,
    "Dedicated worker did not produce the expected skill marker.",
  );
  assert.equal(
    observed.trim() === expected,
    true,
    observed.includes(expected)
      ? "The model added text around the skill result."
      : "The model reply did not contain the complete skill result.",
  );
}
