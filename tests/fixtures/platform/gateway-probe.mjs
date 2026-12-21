// Run in the Gateway container. Query the running process with its loopback
// read credential. Never print the password, configuration, code or payloads.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callGatewayFromCli } from "openclaw/plugin-sdk/gateway-runtime";

const { OPENCLAW_GATEWAY_PORT: port, OPENCLAW_GATEWAY_PASSWORD: password } = process.env;
const rpc = (method) =>
  callGatewayFromCli(
    method,
    { port, password, json: true, timeout: "15000" },
    {},
    {
      clientName: "gateway-client",
      mode: "backend",
      deviceIdentity: null,
      scopes: ["operator.read"],
      progress: false,
      sharedStateMode: "read-only",
    },
  );
const { plugins } = await rpc("plugins.list");
for (const { id, sha256 } of JSON.parse(process.argv[1])) {
  assert.equal(plugins.find((plugin) => plugin.id === id)?.runtime?.state, "active", id);
  const bytes = readFileSync(join("/runtime-state/extensions", id, "index.mjs"));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256);
}
const revisionId = process.env.OPENCLAW_AGENT_REVISION_ID;
let nodeId = process.env.OPENCLAW_WORKSPACE_NODE_ID;
if (process.env.OPENCLAW_WORKSPACE_NODE_PATH) {
  const binding = JSON.parse(readFileSync(process.env.OPENCLAW_WORKSPACE_NODE_PATH, "utf8"));
  assert.equal(binding.revisionId, revisionId);
  nodeId = binding.deviceId;
}
const config = JSON.parse(
  readFileSync(join(process.env.OPENCLAW_STATE_DIR, "openclaw.json"), "utf8"),
);
const main = config.plugins.entries["file-transfer"].config.workspaces.main;
assert.equal(main.nodeId, nodeId);
const { nodes } = await rpc("node.list");
const node = nodes.find((entry) => entry.nodeId === nodeId && entry.connected);
assert.ok(node, "the revision-bound workspace node must be connected");
const files = readdirSync(tmpdir()).filter((name) => /^sample-file-[a-f0-9-]+\.bin$/u.test(name));
assert.equal(files.length, 1);
process.stdout.write(
  JSON.stringify({
    revisionId,
    nodeId,
    connectedAtMs: node.connectedAtMs,
    remoteRoot: main.remoteRoot,
    source: join(tmpdir(), files[0]),
  }),
);
