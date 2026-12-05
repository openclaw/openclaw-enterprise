#!/usr/local/bin/node
const { spawnSync } = require("node:child_process");

// OpenClaw gives a tool the worker's tool data, not the worker environment. Run one
// command with each direct Credential Source placeholder set under its binding's name.
// Nothing is printed: a placeholder in tool output would reach the model request body.
function parseObject(text) {
  const value = JSON.parse(text);
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error();
  }
  return value;
}

function placeholders(toolData) {
  if (toolData === undefined) {
    return [];
  }
  const record = parseObject(toolData).directCredentialPlaceholders;
  if (record === undefined) {
    return [];
  }
  if (typeof record !== "string") {
    throw new Error();
  }
  const entries = Object.entries(parseObject(record));
  for (const [name, value] of entries) {
    if (
      !/^[A-Z][A-Z0-9_]{0,127}$/.test(name) ||
      typeof value !== "string" ||
      !/^openshell:resolve:env:(?:v[0-9]+|s[0-9a-f]{64})_[A-Z][A-Z0-9_]*$/.test(value)
    ) {
      throw new Error();
    }
  }
  return entries;
}

if (process.argv.length < 3) {
  process.stderr.write("Usage: openshell-direct-credentials.cjs COMMAND [ARGUMENT]...\n");
  process.exit(2);
}
let entries;
try {
  entries = placeholders(process.env.OPENCLAW_WORKER_TOOL_DATA);
} catch {
  // Parser messages can quote the input. Keep all tool data out of the output.
  process.stderr.write("Direct credential placeholders are malformed.\n");
  process.exit(2);
}
const result = spawnSync(process.argv[2], process.argv.slice(3), {
  env: { ...process.env, ...Object.fromEntries(entries) },
  stdio: "inherit",
});
if (result.error) {
  // Shell convention: 127 when the command is not found, 126 when it cannot be executed.
  if (result.error.code === "ENOENT") {
    process.stderr.write("Command not found. Check that it is installed and on PATH.\n");
    process.exit(127);
  }
  process.stderr.write(`Cannot execute the command (${result.error.code}). Check its permissions.\n`);
  process.exit(126);
}
if (result.signal) {
  process.kill(process.pid, result.signal);
}
process.exit(result.status ?? 1);
