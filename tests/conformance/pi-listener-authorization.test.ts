import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PI_LISTENER_SOURCE } from "../../apps/controller/src/drivers/compute/kubernetes/pi-bridge.ts";

const token = "a".repeat(43);

function listenerFixture() {
  const root = mkdtempSync(join(tmpdir(), "pi-listener-"));
  const bin = join(root, "bin");
  const runtime = join(root, "runtime");
  const agent = join(root, "agent");
  const log = join(root, "spawn.log");
  const npmEnvLog = join(root, "npm-env.json");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "npm"),
    `#!/usr/bin/env node
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
const command = join(prefix, "node_modules", ".bin", "pi-acp");
mkdirSync(join(prefix, "node_modules", ".bin"), { recursive: true });
writeFileSync(process.env.PI_NPM_ENV_LOG, JSON.stringify({
  token: Object.hasOwn(process.env, "APP_SERVER_TOKEN"),
  key: Object.hasOwn(process.env, "OPENAI_API_KEY"),
}));
writeFileSync(command, [
  "#!/bin/sh",
  'if [ -n "$OPENAI_API_KEY" ]; then echo key-present >> "$PI_SPAWN_LOG"; fi',
  'if [ -n "$APP_SERVER_TOKEN" ]; then echo token-present >> "$PI_SPAWN_LOG"; fi',
  'echo started >> "$PI_SPAWN_LOG"',
  "cat >/dev/null",
  "",
].join("\\n"));
chmodSync(command, 0o755);
`,
  );
  chmodSync(join(bin, "npm"), 0o755);
  writeFileSync(join(root, "listener.mjs"), PI_LISTENER_SOURCE);
  return { root, bin, runtime, agent, log, npmEnvLog };
}

async function startListener(fixture: ReturnType<typeof listenerFixture>, transportPort: number) {
  const child = spawn(process.execPath, [join(fixture.root, "listener.mjs")], {
    env: {
      ...process.env,
      PATH: `${fixture.bin}:${process.env.PATH ?? ""}`,
      APP_SERVER_TOKEN: token,
      PI_RUNTIME_HOME: fixture.root,
      PI_RUNTIME_PREFIX: fixture.runtime,
      PI_CODING_AGENT_DIR: fixture.agent,
      PI_MODEL_ID: "example-model",
      PI_MODEL_IDS: JSON.stringify(["example-model", "example-fallback"]),
      PI_PROVIDER_BASE_URL: "https://models.example.test/v1",
      PI_PROVIDER_API: "openai-completions",
      PI_SPAWN_LOG: fixture.log,
      PI_NPM_ENV_LOG: fixture.npmEnvLog,
      OPENAI_API_KEY: "test-model-key",
      APP_SERVER_PORT: String(transportPort),
      OPENCLAW_RUNTIME_STATUS_PORT: String(transportPort + 1),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(stderr || "listener did not become ready")),
      5000,
    );
    child.stderr?.on("data", () => {
      if (stderr.includes("Pi listener is ready")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`listener exited ${code}: ${stderr}`));
    });
  });
  await ready;
  return {
    child,
    async stop() {
      child.kill();
      await once(child, "exit").catch(() => undefined);
    },
  };
}

test("the Pi listener rejects a caller before it starts Pi", async () => {
  const fixture = listenerFixture();
  const listener = await startListener(fixture, 39111);
  try {
    const denied = connect({ host: "127.0.0.1", port: 39111 });
    denied.write(`${"b".repeat(43)}\n`);
    await once(denied, "close");
    const spawned = () => {
      try {
        return readFileSync(fixture.log, "utf8");
      } catch {
        return "";
      }
    };
    assert.equal(spawned().includes("started"), false);

    const allowed = connect({ host: "127.0.0.1", port: 39111 });
    allowed.write(`${token}\n`);
    await new Promise((resolve) => setTimeout(resolve, 200));
    allowed.end();
    assert.match(spawned(), /started/);
    assert.match(spawned(), /key-present/);
    assert.equal(spawned().includes("token-present"), false);
    assert.deepEqual(JSON.parse(readFileSync(fixture.npmEnvLog, "utf8")), {
      token: false,
      key: false,
    });
    const catalog = JSON.parse(readFileSync(join(fixture.agent, "models.json"), "utf8"));
    assert.deepEqual(catalog.providers.compatible.models, [
      { id: "example-model" },
      { id: "example-fallback" },
    ]);
  } finally {
    await listener.stop();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
