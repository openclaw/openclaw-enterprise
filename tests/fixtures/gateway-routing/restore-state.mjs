// Runs only in the disposable gateway-routing Pods. No database is opened by the fixture.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

process.umask(0o077);
const [action, variant] = process.argv.slice(2);
const cli = "/app/openclaw.mjs";
const root = "/scratch";
const archive = "/archive/source.tar.gz";
const source = "/scratch/source";
const repo = "/scratch/backup-repo";
const claim = "/claim";
const marker = join(claim, "restore-started");
const completion = join(claim, "restore-complete");
const home = "/scratch/home";
const env = {
  PATH: process.env.PATH,
  HOME: home,
  OPENCLAW_HOME: home,
  TMPDIR: "/scratch/tmp",
  OPENCLAW_NO_RESPAWN: "1",
  NODE_DISABLE_COMPILE_CACHE: "1",
  GIT_AUTHOR_NAME: "Restore Test",
  GIT_AUTHOR_EMAIL: "fixture@example.test",
  GIT_COMMITTER_NAME: "Restore Test",
  GIT_COMMITTER_EMAIL: "fixture@example.test",
};
function mkdir(p) {
  mkdirSync(p, { recursive: true, mode: 0o700 });
}
function profile(state) {
  env.OPENCLAW_STATE_DIR = state;
  env.OPENCLAW_CONFIG_PATH = join(state, "openclaw.json");
}
function digest(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}
function command(args, input) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    env,
    cwd: root,
    input,
    encoding: "utf8",
    timeout: 90000,
    maxBuffer: 8 * 1024 * 1024,
  });
  // A CLI error can contain provider details. Keep only the operation and exit status.
  if (result.status !== 0) {
    const category = [
      "Local credentials do not match",
      "Local credentials are missing",
      "incomplete or stale",
      "EACCES",
      "ENOENT",
      "EROFS",
      "not writable",
      "shared database identity",
      "permission denied",
    ].find((text) => (result.stderr + result.stdout).includes(text));
    throw new Error(
      args.slice(0, 2).join(" ") +
        " exited " +
        (result.status ?? result.signal) +
        (category ? ": " + category : ""),
    );
  }
  return result.stdout;
}
function json(...args) {
  return JSON.parse(command([...args, "--json"]));
}
function rpc(method, params) {
  return json("gateway", "call", method, "--params", JSON.stringify(params), "--timeout", "15000");
}
async function seedSessions() {
  // The fixture has no egress. Refuse outbound traffic locally too, without affecting loopback RPC.
  const proxy = createServer((_, res) => {
    res.writeHead(403);
    res.end();
  });
  proxy.on("connect", (_, socket) => socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"));
  await new Promise((done) => proxy.listen(0, "127.0.0.1", done));
  env.OPENCLAW_PROXY_URL = "http://127.0.0.1:" + proxy.address().port;
  env.OPENCLAW_GATEWAY_TOKEN = randomUUID();
  const gateway = spawn(process.execPath, [cli, "gateway", "run", "--bind", "loopback"], {
    cwd: root,
    env,
    stdio: "ignore",
  });
  const ended = new Promise((done) => gateway.once("exit", done));
  try {
    const deadline = Date.now() + 90000;
    for (;;) {
      assert.ok(Date.now() < deadline && gateway.exitCode === null, "test Gateway failed to start");
      try {
        if (rpc("health", {}).ok) {
          break;
        }
      } catch {
        /* The loopback listener is still starting. */
      }
      await delay(1500);
    }
    const sessions = [];
    for (const label of ["Restored conversation", "Another conversation"]) {
      const { key } = rpc("sessions.create", { agentId: "main", label });
      assert.match(key, /^agent:main:dashboard:[0-9a-f-]{36}$/u);
      const message = "Earlier message " + randomUUID();
      assert.equal(rpc("chat.inject", { sessionKey: key, message }).ok, true);
      assert.ok(
        JSON.stringify(rpc("chat.history", { sessionKey: key, limit: 10 })).includes(message),
      );
      sessions.push({ key, message });
    }
    return sessions;
  } finally {
    gateway.kill("SIGTERM");
    await ended;
    proxy.close();
    delete env.OPENCLAW_GATEWAY_TOKEN;
    delete env.OPENCLAW_PROXY_URL;
  }
}
async function capture() {
  profile(source);
  mkdir(source);
  const workspace = join(source, "workspace");
  json("setup", "--baseline", "--workspace", workspace, "--skip-bootstrap");
  mkdir(workspace);
  const selected = join(workspace, "USER.md");
  writeFileSync(selected, "Synthetic workspace note " + randomUUID() + "\n");
  writeFileSync(join(workspace, "not-selected.txt"), "Not selected\n");
  const dummy = ["sk", "test", "notarealcredential", randomUUID().replaceAll("-", "")].join("-");
  command(
    ["models", "auth", "paste-api-key", "--provider", "openai", "--profile-id", "openai:manual"],
    dummy + "\n",
  );
  const sessions = variant === "approval" || variant === "plugin" ? [] : await seedSessions();
  if (variant === "approval") {
    command(["approvals", "allowlist", "add", "/usr/bin/true"]);
  }
  if (variant === "plugin") {
    const extension = join(source, "extensions", "fixture-note");
    mkdir(extension);
    writeFileSync(
      join(extension, "openclaw.plugin.json"),
      JSON.stringify({
        id: "fixture-note",
        name: "Fixture note",
        configSchema: { type: "object", additionalProperties: false, properties: {} },
      }),
    );
    writeFileSync(join(extension, "index.js"), 'export default {id:"fixture-note",register(){}};');
    command(["config", "set", "plugins.entries.fixture-note.enabled", "true", "--strict-json"]);
  }
  json("backup", "create", "--verify", "--output", archive);
  const expected = { archive: digest(archive), selected: digest(selected), sessions };
  writeFileSync("/archive/expected.json", JSON.stringify(expected));
  console.log(JSON.stringify(expected));
}
function extract(input, dir) {
  profile("/scratch/reader");
  mkdir(env.OPENCLAW_STATE_DIR);
  json("backup", "restore", input, "--target", dir);
  const entries = readdirSync(dir);
  assert.equal(entries.length, 1);
  const manifest = JSON.parse(readFileSync(join(dir, entries[0], "manifest.json"), "utf8"));
  const state = resolve(dir, manifest.assets.find((asset) => asset.kind === "state").archivePath);
  assert.ok(state.startsWith(dir + "/"));
  return { state, manifest };
}
function checkClean() {
  assert.equal(json("models", "auth", "list").profiles.length, 0);
  assert.equal(json("models", "auth", "list", "--agent", "main").profiles.length, 0);
  assert.equal(json("models", "status", "--agent", "main").auth.providers.length, 0);
  assert.equal(Object.keys(json("channels", "list").chat).length, 0);
  assert.equal(json("secrets", "store", "list").length, 0);
  assert.equal(json("secrets", "audit").status, "clean");
}
function buildCandidate(asset, expected) {
  // Preserve the manifest's original agent root for backup git create, then put only the
  // clean stores and the matching client directory at the restored asset path for Doctor.
  renameSync(asset, source);
  profile(source);
  assert.ok(json("models", "auth", "list", "--provider", "openai").profiles.length > 0);
  const approvals = json("approvals", "get");
  const policy = approvals.file ?? approvals.approvals ?? approvals;
  if (Object.values(policy.agents ?? {}).some((a) => a.allowlist?.length)) {
    throw new Error("stored approval");
  }
  const plugins = json("plugins", "list", "--enabled");
  assert.ok(Array.isArray(plugins.plugins), "missing upstream plugin inventory");
  if (plugins.plugins.some((plugin) => plugin.origin !== "bundled")) {
    throw new Error("unbundled plugin");
  }
  const workspace = join(source, "workspace");
  assert.equal(digest(join(workspace, "USER.md")), expected.selected);
  assert.ok(existsSync(join(workspace, "not-selected.txt")));
  command(["backup", "git", "init", "--repository", repo]);
  command([
    "backup",
    "git",
    "create",
    "--repository",
    repo,
    "--global",
    "--agent",
    "main",
    "--exclude-secrets",
  ]);
  for (const [scope, file] of [
    [["--global"], "state/openclaw.sqlite"],
    [["--agent", "main"], "agents/main/agent/openclaw-agent.sqlite"],
  ]) {
    const verified = json("backup", "git", "verify", "--repository", repo, ...scope);
    if (scope[0] === "--global") {
      assert.ok(verified.excludedConfigStateKeyPrefixes.includes("authProfiles."));
      assert.ok(verified.excludedTables.includes("secret_store_entries"));
    } else {
      assert.ok(verified.excludedTables.includes("auth_profile_store"));
    }
    mkdir(join(asset, file, ".."));
    command([
      "backup",
      "git",
      "restore",
      "--repository",
      repo,
      ...scope,
      "--target",
      join(asset, file),
    ]);
  }
  const client = join(source, "client");
  assert.ok(existsSync(join(client, "credentials.sqlite")));
  assert.ok(
    readdirSync(client).every((file) => /^credentials\.sqlite(?:-shm|-wal|-journal)?$/u.test(file)),
  );
  renameSync(client, join(asset, "client"));
  mkdir(join(asset, "workspace"));
  renameSync(join(workspace, "USER.md"), join(asset, "workspace", "USER.md"));
  renameSync(source, "/scratch/inactive");
  profile(asset);
  checkClean();
  assert.equal(json("sessions", "--agent", "main").count, expected.sessions.length);
  assert.equal(json("doctor", "--client-credentials", "--repair", "--non-interactive").ok, true);
}
async function restore() {
  const expected = JSON.parse(readFileSync("/archive/expected.json", "utf8"));
  assert.equal(digest(archive), expected.archive);
  // The exclusive marker write below is the only test of whether this claim was started.
  assert.ok(!existsSync(join(claim, "state")), "claim must be fresh");
  const { state, manifest } = extract(archive, "/scratch/full");
  const version = command(["--version"]).trim();
  assert.ok(version.includes(manifest.runtimeVersion));
  assert.equal(manifest.assets.find((a) => a.kind === "state").sourcePath, source);
  buildCandidate(state, expected);
  // Transport the verified set with the official full restore, not SQLite copies. The
  // second archive contains only the candidate, never the source configuration or sign-in.
  const clean = "/scratch/clean.tar.gz";
  json("backup", "create", "--verify", "--output", clean);
  const started = await open(marker, "wx", 0o600);
  try {
    assert.ok((await started.stat()).isFile());
    await started.writeFile(expected.archive);
  } finally {
    await started.close();
  }
  if (variant === "interrupt") {
    console.log("restore-marker-written");
    await delay(300000);
    throw new Error("fixture did not interrupt the Pod");
  }
  const staging = join(claim, "publish");
  const { state: restored } = extract(clean, staging);
  for (const [dir, subPath] of [
    ["state", "state"],
    ["client", "client"],
    ["agents/main/agent", "agent"],
    ["workspace", "workspace"],
  ]) {
    renameSync(join(restored, dir), join(claim, subPath));
  }
  rmSync(staging, { recursive: true });
  assert.equal(digest(join(claim, "workspace/USER.md")), expected.selected);
  assert.ok(!existsSync(join(claim, "workspace/not-selected.txt")));
  assert.equal(digest(archive), expected.archive);
  console.log(JSON.stringify({ version, archive: expected.archive, credentialCheck: "clean" }));
}
function inspect() {
  if (variant === "empty") {
    assert.ok(!existsSync(marker) && !existsSync(completion) && !existsSync(join(claim, "state")));
    console.log(JSON.stringify({ empty: true }));
    return;
  }
  if (existsSync(marker) && !existsSync(completion)) {
    throw new Error("interrupted restore");
  }
  assert.ok(existsSync(marker) && existsSync(completion), "incomplete restore");
  const id = readFileSync(marker, "utf8");
  assert.match(id, /^[0-9a-f]{64}$/u);
  assert.equal(readFileSync(completion, "utf8"), id);
  console.log(JSON.stringify({ archive: id }));
}
try {
  assert.ok(
    !process.env.OPENAI_API_KEY &&
      !existsSync("/var/run/secrets/kubernetes.io/serviceaccount/token"),
  );
  mkdir(home);
  mkdir(env.TMPDIR);
  if (action === "capture") {
    await capture();
  } else if (action === "remove-completion") {
    rmSync(completion);
    console.log(JSON.stringify({ action }));
  } else if (action === "block-start" || action === "unblock-start") {
    const media = join(claim, "media");
    const id = readFileSync(completion, "utf8");
    assert.equal(id, readFileSync(marker, "utf8"));
    if (action === "block-start") {
      writeFileSync(media, id, { flag: "wx" });
    } else {
      assert.equal(readFileSync(media, "utf8"), id);
      rmSync(media);
    }
    console.log(JSON.stringify({ action }));
  } else if (action === "mounted") {
    env.HOME = "/home/node";
    env.OPENCLAW_HOME = env.HOME;
    profile("/home/node/.openclaw");
    // Volume ownership setup can change the mode of the client directory. Let the pinned
    // runtime repair it and verify the matching companion at the Gateway mount paths.
    command(["doctor", "--fix", "--yes", "--non-interactive"]);
    assert.equal(json("doctor", "--client-credentials", "--repair", "--non-interactive").ok, true);
    checkClean();
    const listed = json("sessions", "--agent", "main");
    assert.equal(listed.count, 2);
    assert.ok(existsSync(join(env.OPENCLAW_STATE_DIR, "client", "credentials.sqlite")));
    const started = readFileSync(marker, "utf8");
    assert.match(started, /^[0-9a-f]{64}$/u);
    writeFileSync(completion, started, { flag: "wx" });
    console.log(JSON.stringify({ count: listed.count, clean: true }));
  } else if (action === "restore") {
    await restore();
  } else {
    assert.equal(action, "inspect");
    inspect();
  }
} catch (error) {
  // Report categories, never CLI output, config, archive contents or credentials.
  console.error(
    error instanceof assert.AssertionError
      ? "restore assertion at " +
          error.stack.split("\n").find((line) => line.includes("restore-state.mjs"))
      : error.message,
  );
  process.exitCode = 1;
}
