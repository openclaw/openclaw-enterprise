import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
  symlinkSync,
  linkSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import {
  ADMITTED_WORKSPACE_SETUP_RUNTIME,
  WORKSPACE_SETUP_REFUSED_EXIT_STATUS,
  WORKSPACE_SETUP_RUNTIME,
  workspaceSetupVerifier,
} from "../../apps/controller/src/drivers/compute/workspace-setup-runtime.ts";
import {
  WORKSPACE_DEFAULTS,
  WORKSPACE_DEFAULTS_ID,
  WORKSPACE_DEFAULTS_VERSION,
} from "../../packages/contracts/src/index.ts";
import { temporaryDirectorySync } from "../helpers/temporary-directory.ts";

const executable = process.env.OCC_TEST_WORKSPACE_OPENCLAW_PATH;
const image = executable === undefined ? process.env.OCC_TEST_RUNTIME_IMAGE : undefined;
const identity = { id: "setup-one", namespaceId: "namespace-one", agentId: "agent-one" };
type Environment = Record<string, string | undefined>;
type Fixture = {
  root: string;
  workspace: string;
  execute: (script: string, input: string, extraEnv?: Environment) => SpawnSyncReturns<string>;
  run: (payload: unknown, extraEnv?: Environment) => SpawnSyncReturns<string>;
};

function fixture(t: TestContext): Fixture {
  const root = temporaryDirectorySync(t, "oce-workspace-test-");
  mkdirSync(join(root, "home"));
  const workspace = join(root, "workspace");
  const env = {
    HOME: join(root, "home"),
    OPENCLAW_STATE_DIR: join(root, "state"),
    OPENCLAW_WORKSPACE_DIR: workspace,
    OPENCLAW_EXECUTABLE:
      executable ?? (image === undefined ? join(root, "absent-runtime.mjs") : "/app/openclaw.mjs"),
    OPENCLAW_WORKSPACE_SETUP_PATH: undefined,
  };
  const execute: Fixture["execute"] = (script, input, extraEnv = {}) => {
    const runtimeEnv = { ...env, ...extraEnv };
    const options: SpawnSyncOptionsWithStringEncoding = {
      input,
      encoding: "utf8",
      timeout: 300000,
    };
    if (image === undefined) {
      return spawnSync(process.execPath, ["-e", script], {
        ...options,
        env: { ...process.env, ...runtimeEnv },
      });
    }
    assert.ok(process.getuid);
    assert.ok(process.getgid);
    return spawnSync(
      "docker",
      [
        "run",
        "--rm",
        "--interactive",
        "--network",
        "none",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--user",
        String(process.getuid()) + ":" + String(process.getgid()),
        "--volume",
        root + ":" + root,
        ...Object.entries(runtimeEnv).flatMap(([key, value]) =>
          value === undefined ? [] : ["--env", key + "=" + value],
        ),
        "--entrypoint",
        "node",
        image,
        "-e",
        script,
      ],
      options,
    );
  };
  return {
    root,
    workspace,
    execute,
    run: (payload, extraEnv = {}) => {
      const input = JSON.stringify(payload);
      assert.equal(typeof input, "string");
      return execute(WORKSPACE_SETUP_RUNTIME, input, extraEnv);
    },
  };
}
// A refusal exits WORKSPACE_SETUP_REFUSED_EXIT_STATUS, which Kubernetes Compute fails at once;
// a failure a restart may clear, and the completion verifier, exit 1 (finding 1677).
function failed(
  result: SpawnSyncReturns<string>,
  status = WORKSPACE_SETUP_REFUSED_EXIT_STATUS,
  code?: string,
) {
  assert.equal(result.status, status);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, `WORKSPACE_SETUP_FAILED${code ? ` (${code})` : ""}\n`);
}
function passed(result: SpawnSyncReturns<string>) {
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { completed: true, id: identity.id });
}

test("the admitted completion variant stays byte-identical to its frozen admission bytes", () => {
  // Kubernetes embeds these bytes in repository-scoped runtime comparisons, so saved
  // planned-runtime:v2/v3 records must keep matching them across upgrades; existing
  // setup-bearing managed Sandboxes also run this completion command as-is. The digest
  // pins the upstream variant byte for byte. Only the initialization variants accept the
  // live-write verification fields, which never reach a completion verifier.
  assert.equal(
    createHash("sha256").update(ADMITTED_WORKSPACE_SETUP_RUNTIME).digest("hex"),
    "1422ce1c295d169d59dd827bc05b6553ef57663924b0e8e66dbbdc96f4d12252",
  );
  assert.equal(ADMITTED_WORKSPACE_SETUP_RUNTIME.includes("liveWrites"), false);
  assert.equal(WORKSPACE_SETUP_RUNTIME.includes("liveWrites"), true);
});

test("workspace setup fails closed for invalid delivery, lost completed workspace, and symlink escape", (t) => {
  const f = fixture(t);
  for (const files of [
    { "USER.md": "secret\0value" },
    { "USER.md": "\ud800" },
    { "../USER.md": "secret" },
  ]) {
    failed(f.run({ ...identity, completed: false, files }));
  }
  // An oversized or unexpected delivery, and a workspace path that is not absolute and
  // normalized, are refused alike: every restart reads the same input.
  const setup = { ...identity, completed: false, files: { "USER.md": "secret" } };
  failed(f.execute(WORKSPACE_SETUP_RUNTIME, JSON.stringify(setup) + " ".repeat(400_000)));
  failed(f.run({ ...setup, extra: true }));
  failed(f.run(setup, { OPENCLAW_WORKSPACE_DIR: "workspace" }));
  failed(f.run({ ...identity, completed: true }));
  assert.equal(existsSync(f.workspace), false);
  mkdirSync(join(f.root, "outside"));
  symlinkSync(join(f.root, "outside"), f.workspace);
  failed(f.run(setup));
  assert.equal(existsSync(join(f.root, "outside", "USER.md")), false);
});

test("workspace setup distinguishes refusal, retryable failure, and native setup diagnostics", (t) => {
  const f = fixture(t);
  const setup = { ...identity, completed: false, files: { "USER.md": "profile" } };
  assert.equal(WORKSPACE_SETUP_REFUSED_EXIT_STATUS, 2);
  // The runtime it sets up with is missing: not a refusal of this workspace, so it keeps the
  // retrying wait.
  failed(f.run(setup, { OPENCLAW_EXECUTABLE: join(f.root, "absent-runtime.mjs") }), 1, "ENOENT");
  assert.equal(existsSync(f.workspace), false);
  // Native setup itself failed, here in a stand-in OpenClaw with the pinned release and
  // templates: a restart may pass.
  const runtime = join(f.root, "stand-in-runtime");
  const templates = join(runtime, "docs", "reference", "templates");
  mkdirSync(templates, { recursive: true });
  writeFileSync(
    join(runtime, "package.json"),
    JSON.stringify({ name: "openclaw", version: WORKSPACE_DEFAULTS_VERSION }),
  );
  for (const [name, content] of Object.entries(WORKSPACE_DEFAULTS)) {
    writeFileSync(join(templates, name), content);
  }
  writeFileSync(
    join(runtime, "openclaw.mjs"),
    'import { writeFileSync } from "node:fs"; writeFileSync(new URL("ran", import.meta.url), ""); process.stderr.write("private native output"); process.exit(7);',
  );
  const standIn = { OPENCLAW_EXECUTABLE: join(runtime, "openclaw.mjs") };
  // The real initializer must retain a filesystem cause without exposing the temporary
  // path or file contents. An invalid TMPDIR fails before the native child can start.
  const temporaryFile = join(f.root, "private-temporary-path");
  writeFileSync(temporaryFile, "private temporary contents");
  failed(f.run(setup, { ...standIn, TMPDIR: temporaryFile }), 1, "ENOTDIR");
  assert.equal(existsSync(join(runtime, "ran")), false, "native setup must not start");
  assert.equal(existsSync(join(f.workspace, ".oce-workspace-setup.json")), false);
  failed(f.run(setup, standIn), 3);
  assert.equal(existsSync(join(runtime, "ran")), true, "native setup ran");
  // A cleanup failure must not replace the first native failure. These faults are simulated;
  // the filesystem admission failure above uses the real initializer and filesystem.
  const timeout = `require("node:child_process").spawnSync = () => ({
    error: Object.assign(new Error("private native output"), { code: "ETIMEDOUT" }),
    status: null, stdout: "private native output", stderr: "private native output",
  });
  require("node:fs").rmSync = () => {
    throw Object.assign(new Error("private cleanup output"), { code: "EACCES" });
  };\n`;
  failed(
    f.execute(timeout + WORKSPACE_SETUP_RUNTIME, JSON.stringify(setup), {
      ...standIn,
      TMPDIR: f.root,
    }),
    4,
    "ETIMEDOUT",
  );
  assert.equal(existsSync(join(f.workspace, ".oce-workspace-setup.json")), false);
  // Templates that differ from the Console's defaults fail every restart the same way.
  writeFileSync(join(templates, "USER.md"), "changed");
  failed(f.run(setup, standIn));
  // A completed setup whose workspace lost its record fails the same way on every restart.
  failed(f.run({ ...identity, completed: true }));
  // So does a setup record the workspace has since overwritten with something other than JSON.
  mkdirSync(f.workspace, { recursive: true });
  writeFileSync(join(f.workspace, ".oce-workspace-setup.json"), "not a setup record");
  failed(f.run({ ...identity, completed: true }));
});

test("workspace completion verification uses the Sandbox runtime path and retains edited files", (t) => {
  const f = fixture(t);
  const sandboxWorkspace = join(f.root, "sandbox-workspace");
  mkdirSync(sandboxWorkspace);
  // A prior successful initializer left this exact identity marker. Its workspace is
  // now mounted at the Sandbox path rather than Compute's native path.
  writeFileSync(join(sandboxWorkspace, ".oce-workspace-setup.json"), JSON.stringify(identity));
  writeFileSync(join(sandboxWorkspace, "USER.md"), "edited after initialization");
  const verify = workspaceSetupVerifier(identity, { environment: "OPENCLAW_WORKSPACE_DIR" });
  const verified = f.execute(verify, "", { OPENCLAW_WORKSPACE_DIR: sandboxWorkspace });
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(
    readFileSync(join(sandboxWorkspace, "USER.md"), "utf8"),
    "edited after initialization",
  );
  assert.equal(
    existsSync(f.workspace),
    false,
    "verification must not initialize the old mount path",
  );
  failed(f.execute(verify, ""), 1);
  writeFileSync(
    join(sandboxWorkspace, ".oce-workspace-setup.json"),
    JSON.stringify({ ...identity, agentId: "another-agent" }),
  );
  failed(f.execute(verify, "", { OPENCLAW_WORKSPACE_DIR: sandboxWorkspace }), 1);
  rmSync(join(sandboxWorkspace, ".oce-workspace-setup.json"));
  failed(f.execute(verify, "", { OPENCLAW_WORKSPACE_DIR: sandboxWorkspace }), 1);
});

test("workspace setup refuses replaced storage missing a recorded live write", (t) => {
  const f = fixture(t);
  // A verification delivery carries only recorded names: never submitted files, completion,
  // unknown names, an empty list, or duplicates.
  for (const setup of [
    { ...identity, completed: false, files: { "USER.md": "profile" }, liveWrites: ["USER.md"] },
    { ...identity, completed: true, liveWrites: ["USER.md"] },
    { ...identity, completed: false, liveWrites: ["NOTES.md"] },
    { ...identity, completed: false, liveWrites: [] },
    { ...identity, completed: false, liveWrites: ["USER.md", "USER.md"] },
  ]) {
    failed(f.run(setup));
  }
  // A workspace without its marker and without the file OCC watched being written there is
  // replaced storage. Refuse before seeding, so nothing recreates stock files over the loss.
  failed(f.run({ ...identity, completed: false, liveWrites: ["USER.md"] }));
  assert.equal(existsSync(f.workspace), false);
  // A matching marker means intact storage: an in-place deletion of the recorded file does
  // not refuse, and no seeding replays while the marker survives.
  mkdirSync(f.workspace, { mode: 0o700 });
  writeFileSync(join(f.workspace, ".oce-workspace-setup.json"), JSON.stringify(identity), {
    mode: 0o600,
  });
  passed(f.run({ ...identity, completed: false, liveWrites: ["USER.md"] }));
  assert.equal(existsSync(join(f.workspace, "USER.md")), false);
});

test("workspace setup preserves edits when retrying a marked workspace with older defaults", (t) => {
  const f = fixture(t);
  mkdirSync(f.workspace, { mode: 0o700 });

  const oldIdentity = { ...identity, defaultsId: "0".repeat(64) };
  const marker = join(f.workspace, ".oce-workspace-setup.json");
  const user = join(f.workspace, "USER.md");
  const markerBytes = Buffer.from(JSON.stringify(oldIdentity));
  const editedBytes = Buffer.from("later gateway edit\r\n");
  writeFileSync(marker, markerBytes, { mode: 0o600 });
  writeFileSync(user, editedBytes, { mode: 0o600 });

  const delivery = join(f.root, "pending-setup.json");
  const missingExecutable = join(f.root, "absent-upgraded-runtime.mjs");
  assert.equal(existsSync(missingExecutable), false);
  const env = {
    OPENCLAW_WORKSPACE_SETUP_PATH: delivery,
    OPENCLAW_EXECUTABLE: missingExecutable,
  };
  const pending = {
    ...oldIdentity,
    completed: false,
    files: { "USER.md": "original delivery text\n" },
  };

  writeFileSync(delivery, JSON.stringify(pending), { mode: 0o600 });
  passed(f.run(null, env));
  assert.deepEqual(readFileSync(marker), markerBytes);
  assert.deepEqual(readFileSync(user), editedBytes);

  const mismatchedBytes = Buffer.from(
    JSON.stringify({ ...pending, defaultsId: WORKSPACE_DEFAULTS_ID }),
  );
  // Exclusive creation also verifies that the matching retry removed the first delivery.
  writeFileSync(delivery, mismatchedBytes, { flag: "wx", mode: 0o600 });
  failed(f.run(null, env));
  assert.deepEqual(readFileSync(delivery), mismatchedBytes);
  assert.deepEqual(readFileSync(marker), markerBytes);
  assert.deepEqual(readFileSync(user), editedBytes);
});

const native = {
  skip:
    executable === undefined && image === undefined
      ? "Set OCC_TEST_WORKSPACE_OPENCLAW_PATH or OCC_TEST_RUNTIME_IMAGE to the pinned native runtime."
      : false,
};
test(
  "native workspace setup preserves stock provisioning, template parity, and later edits across restart",
  native,
  (t) => {
    const f = fixture(t);
    const setup = {
      ...identity,
      defaultsId: WORKSPACE_DEFAULTS_ID,
      completed: false,
      files: WORKSPACE_DEFAULTS,
    };
    const delivery = join(f.root, "delivery.json");
    writeFileSync(delivery, JSON.stringify(setup), { mode: 0o600 });
    passed(f.run(setup, { OPENCLAW_WORKSPACE_SETUP_PATH: delivery }));
    assert.equal(existsSync(delivery), false);
    for (const [name, content] of Object.entries(WORKSPACE_DEFAULTS)) {
      assert.equal(readFileSync(join(f.workspace, name), "utf8"), content);
    }
    assert.equal(existsSync(join(f.workspace, ".git")), true);
    assert.equal(existsSync(join(f.workspace, "BOOTSTRAP.md")), true);
    writeFileSync(join(f.workspace, "USER.md"), "later gateway edit\r\n");
    // A lost completion acknowledgement may resend the original payload; it must not replay.
    passed(f.run(setup));
    const completed = { ...identity, defaultsId: WORKSPACE_DEFAULTS_ID, completed: true };
    writeFileSync(delivery, JSON.stringify(completed), { mode: 0o600 });
    passed(
      f.run(completed, {
        OPENCLAW_WORKSPACE_SETUP_PATH: delivery,
        OPENCLAW_EXECUTABLE: "/missing-upgraded-runtime",
      }),
    );
    assert.equal(existsSync(delivery), true);
    assert.equal(readFileSync(join(f.workspace, "USER.md"), "utf8"), "later gateway edit\r\n");
    const verified = f.execute(workspaceSetupVerifier(completed, f.workspace), "");
    assert.equal(verified.status, 0, verified.stderr);
    failed(f.run({ ...completed, agentId: "another-agent" }));
    rmSync(join(f.workspace, ".oce-workspace-setup.json"));
    failed(f.run(completed));
  },
);

test(
  "native workspace setup preserves empty/exact API content and resumes partial writes without clobbering divergence",
  native,
  (t) => {
    const f = fixture(t);
    // A fresh, explicit identity must survive native setup, including an empty file.
    const explicitFiles = { ...WORKSPACE_DEFAULTS, "IDENTITY.md": "" };
    passed(f.run({ ...identity, completed: false, files: explicitFiles }));
    assert.equal(readFileSync(join(f.workspace, "IDENTITY.md"), "utf8"), "");
    rmSync(join(f.workspace, ".oce-workspace-setup.json"));
    const files = { "SOUL.md": "", "USER.md": "profile\r\nwith exact newlines\r" };
    // An atomic file replacement survived but its setup completion marker did not.
    writeFileSync(join(f.workspace, "SOUL.md"), "");
    writeFileSync(join(f.workspace, ".oce-workspace-setup.tmp"), "interrupted private content");
    passed(f.run({ ...identity, completed: false, files }));
    assert.equal(readFileSync(join(f.workspace, "SOUL.md"), "utf8"), "");
    assert.equal(existsSync(join(f.workspace, ".oce-workspace-setup.tmp")), false);
    assert.equal(readFileSync(join(f.workspace, "USER.md"), "utf8"), files["USER.md"]);
    assert.equal(existsSync(join(f.workspace, "BOOTSTRAP.md")), false);
    rmSync(join(f.workspace, ".oce-workspace-setup.json"));
    writeFileSync(join(f.workspace, "USER.md"), "independent user change");
    failed(f.run({ ...identity, completed: false, files }));
    assert.equal(readFileSync(join(f.workspace, "USER.md"), "utf8"), "independent user change");

    // A damaged byte and a literal replacement character decode to the same text.
    const profile = join(f.workspace, "USER.md");
    const damaged = Buffer.from([0xff]);
    writeFileSync(profile, damaged);
    failed(f.run({ ...identity, completed: false, files: { "USER.md": "\uFFFD" } }));
    assert.deepEqual(readFileSync(profile), damaged);
    assert.equal(existsSync(join(f.workspace, ".oce-workspace-setup.json")), false);
  },
);

test(
  "native workspace setup keeps a recorded live write and refuses the storage that lost it",
  native,
  (t) => {
    const f = fixture(t);
    const setup = { ...identity, completed: false, liveWrites: ["USER.md"] };
    mkdirSync(f.workspace, { mode: 0o700 });
    writeFileSync(join(f.workspace, "USER.md"), "live API edit", { mode: 0o600 });
    // Intact storage: initialization seeds stock files, keeps the recorded live write, and
    // records the marker that later starts verify.
    passed(f.run(setup));
    assert.equal(readFileSync(join(f.workspace, "USER.md"), "utf8"), "live API edit");
    assert.equal(existsSync(join(f.workspace, ".oce-workspace-setup.json")), true);
    // Replaced storage loses the marker and the recorded file together: the next
    // initialization refuses instead of recreating stock files over the loss.
    rmSync(f.workspace, { recursive: true, force: true });
    failed(f.run(setup));
    assert.equal(existsSync(f.workspace), false);
  },
);

test(
  "native live-write verification leaves oversized unrelated native files alone",
  native,
  (t) => {
    const f = fixture(t);
    const setup = { ...identity, completed: false, liveWrites: ["USER.md"] };
    mkdirSync(f.workspace, { mode: 0o700 });
    // The pinned runtime permits native files up to 2 MiB. A verification delivery writes
    // no submitted files, so it must not impose the initial-submission size limit on an
    // unrelated file the running Agent legitimately grew.
    const oversized = "s".repeat(40_960);
    writeFileSync(join(f.workspace, "SOUL.md"), oversized, { mode: 0o600 });
    writeFileSync(join(f.workspace, "USER.md"), "recorded live write", { mode: 0o600 });
    passed(f.run(setup));
    assert.equal(readFileSync(join(f.workspace, "SOUL.md"), "utf8"), oversized);
    assert.equal(readFileSync(join(f.workspace, "USER.md"), "utf8"), "recorded live write");
    assert.equal(existsSync(join(f.workspace, ".oce-workspace-setup.json")), true);
  },
);

test(
  "native workspace setup rejects stale defaults and hard-linked files without modifying external data",
  native,
  (t) => {
    const f = fixture(t);
    failed(
      f.run({
        ...identity,
        defaultsId: "0".repeat(64),
        completed: false,
        files: { "USER.md": "private" },
      }),
    );
    assert.equal(existsSync(f.workspace), false);
    // Reject a changed runtime before even raw API setup can create workspace files.
    const changedRuntime = join(f.root, "changed-runtime");
    const copied = f.execute(
      `const fs = require("node:fs");
       const path = require("node:path");
       let directory = path.dirname(fs.realpathSync(process.env.OPENCLAW_EXECUTABLE));
       let root;
       for (let depth = 0; depth < 4; depth++) {
         const manifest = path.join(directory, "package.json");
         if (fs.existsSync(manifest) && JSON.parse(fs.readFileSync(manifest, "utf8")).name === "openclaw") {
           root = directory;
           break;
         }
         const parent = path.dirname(directory);
         if (parent === directory) {
           break;
         }
         directory = parent;
       }
       if (root === undefined) {
         throw new Error("Could not locate the openclaw package from the runtime executable");
       }
       const target = ${JSON.stringify(changedRuntime)};
       fs.mkdirSync(target);
       fs.copyFileSync(path.join(root, "package.json"), path.join(target, "package.json"));
       fs.cpSync(path.join(root, "docs"), path.join(target, "docs"), { recursive: true });
       fs.writeFileSync(path.join(target, "openclaw.mjs"), "throw new Error('must not execute');");`,
      "",
    );
    assert.equal(copied.status, 0, copied.stderr);
    const manifestPath = join(changedRuntime, "package.json");
    const manifest = readFileSync(manifestPath, "utf8");
    const parsedManifest: unknown = JSON.parse(manifest);
    assert.ok(
      typeof parsedManifest === "object" &&
        parsedManifest !== null &&
        !Array.isArray(parsedManifest),
    );
    writeFileSync(
      manifestPath,
      JSON.stringify({ ...parsedManifest, version: "unsupported-runtime" }),
    );
    const changedEnv = { OPENCLAW_EXECUTABLE: join(changedRuntime, "openclaw.mjs") };
    const rawSetup = { ...identity, completed: false, files: { "USER.md": "private" } };
    failed(f.run(rawSetup, changedEnv));
    assert.equal(existsSync(f.workspace), false);
    writeFileSync(manifestPath, manifest);
    writeFileSync(join(changedRuntime, "docs", "reference", "templates", "USER.md"), "changed");
    failed(f.run(rawSetup, changedEnv));
    assert.equal(existsSync(f.workspace), false);
    mkdirSync(f.workspace);
    const external = join(f.root, "outside.txt");
    writeFileSync(external, WORKSPACE_DEFAULTS["USER.md"]);
    linkSync(external, join(f.workspace, "USER.md"));
    failed(f.run({ ...identity, completed: false, files: { "USER.md": "private" } }));
    assert.equal(readFileSync(external, "utf8"), WORKSPACE_DEFAULTS["USER.md"]);
  },
);
