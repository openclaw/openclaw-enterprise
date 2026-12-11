import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

test("runtime source arguments reject missing, malformed, and conflicting identity", async (t) => {
  const directory = await temporaryDirectory(t, "openclaw-source-");
  const manifest = join(directory, "source.json");
  const source = {
    commit: "a".repeat(40),
    sourceArchiveSha256: "b".repeat(64),
    buildTimestamp: "2026-01-02T03:04:05Z",
  };
  const values = {
    OPENCLAW_COMMIT: source.commit,
    OPENCLAW_SOURCE_SHA256: source.sourceArchiveSha256,
    OPENCLAW_BUILD_TIMESTAMP: source.buildTimestamp,
  };
  const run = (command: string, env: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, ["scripts/lib/openclaw-source.ts", command, manifest], {
      encoding: "utf8",
      env: { ...process.env, ...values, ...env },
    });

  // The same executable supplies host build arguments and guards the Docker download.
  const missing = run("build-args");
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /ENOENT/);
  await writeFile(manifest, JSON.stringify(source));
  const argumentsResult = run("build-args");
  assert.equal(argumentsResult.status, 0, argumentsResult.stderr);
  assert.equal(
    argumentsResult.stdout,
    `OPENCLAW_COMMIT=${source.commit}\nOPENCLAW_SOURCE_SHA256=${source.sourceArchiveSha256}\nOPENCLAW_BUILD_TIMESTAMP=${source.buildTimestamp}\n`,
  );
  const accepted = run("verify");
  assert.equal(accepted.status, 0, accepted.stderr);
  for (const key of Object.keys(values)) {
    for (const value of [undefined, "conflicting-value"]) {
      const refused = run("verify", { [key]: value });
      assert.notEqual(refused.status, 0);
      assert.ok(refused.stderr.includes(`${key} must match`), refused.stderr);
    }
  }

  // Corrupt input must not emit partial arguments that a caller could accidentally use.
  for (const bytes of [
    "{",
    JSON.stringify({ ...source, commit: "main" }),
    JSON.stringify({ ...source, sourceArchiveSha256: "" }),
    JSON.stringify({ ...source, buildTimestamp: "2026-02-30T03:04:05Z" }),
    JSON.stringify({ commit: source.commit }),
    JSON.stringify({ ...source, override: true }),
  ]) {
    await writeFile(manifest, bytes);
    const refused = run("build-args");
    assert.notEqual(refused.status, 0);
    assert.equal(refused.stdout, "");
  }
});

test("managed MCP source identity is complete and rejects stale or partial pins", async (t) => {
  const { readOpenclawSource } = await import("../../scripts/lib/openclaw-source.ts");
  const directory = await temporaryDirectory(t, "managed-mcp-source-");
  const manifest = join(directory, "source.json");
  const source = await readOpenclawSource();
  assert.ok(source.requiredMcpPolicy);
  const pin = source.requiredMcpPolicy;
  const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const patch = await readFile("deploy/runtime/openclaw-required-mcp-policy.patch");
  const commit = await readFile("deploy/runtime/openclaw-required-mcp-policy.commit");
  assert.equal(sha(patch), pin.patchSha256);
  assert.equal(sha(commit), pin.commitSha256);
  assert.equal(
    createHash("sha1").update(`commit ${commit.length}\0`).update(commit).digest("hex"),
    pin.commit,
  );
  assert.ok(commit.toString().startsWith(`tree ${pin.tree}\nparent ${source.commit}\n`));
  for (const key of Object.keys(pin)) {
    const changed: Record<string, unknown> = { ...pin };
    delete changed[key];
    await writeFile(manifest, JSON.stringify({ ...source, requiredMcpPolicy: changed }));
    await assert.rejects(readOpenclawSource(manifest), /Invalid OpenClaw source/);
    changed[key] = "stale";
    await writeFile(manifest, JSON.stringify({ ...source, requiredMcpPolicy: changed }));
    await assert.rejects(readOpenclawSource(manifest), /Invalid OpenClaw source/);
  }
});

test("the development launcher reads complete managed source pins without emitting partial arguments", async (t) => {
  const { readOpenclawSource } = await import("../../scripts/lib/openclaw-source.ts");
  const directory = await temporaryDirectory(t, "development-runtime-source-");
  const manifest = join(directory, "source.json");
  const selected = await readOpenclawSource();
  assert.ok(selected.requiredMcpPolicy);
  const legacy = {
    commit: selected.commit,
    sourceArchiveSha256: selected.sourceArchiveSha256,
    buildTimestamp: selected.buildTimestamp,
  };
  const run = () =>
    spawnSync("python3", ["scripts/lib/read-openclaw-source.py", manifest], {
      encoding: "utf8",
    });
  const missing = run();
  assert.notEqual(missing.status, 0);
  assert.equal(missing.stdout, "");
  for (const source of [
    legacy,
    selected,
    {
      ...legacy,
      requiredMcpPolicy: {
        commit: "a".repeat(40),
        tree: "b".repeat(40),
        patchSha256: "c".repeat(64),
        commitSha256: "d".repeat(64),
        lockfileSha256: "e".repeat(64),
      },
    },
  ]) {
    await writeFile(manifest, JSON.stringify(source));
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout,
      `${legacy.commit} ${legacy.sourceArchiveSha256} ${legacy.buildTimestamp}\n`,
    );
  }
  const invalid: unknown[] = [null, [], "policy", { ...selected.requiredMcpPolicy, extra: true }];
  for (const key of ["commit", "tree", "patchSha256", "commitSha256", "lockfileSha256"]) {
    const partial: Record<string, unknown> = { ...selected.requiredMcpPolicy };
    delete partial[key];
    invalid.push(
      partial,
      { ...selected.requiredMcpPolicy, [key]: "stale" },
      { ...selected.requiredMcpPolicy, [key]: 1 },
    );
  }
  for (const bytes of [
    "{",
    JSON.stringify({ ...legacy, buildTimestamp: "2026-02-30T00:00:00Z" }),
    JSON.stringify({ ...selected, override: true }),
    ...invalid.map((requiredMcpPolicy) => JSON.stringify({ ...legacy, requiredMcpPolicy })),
  ]) {
    await writeFile(manifest, bytes);
    const result = run();
    assert.notEqual(result.status, 0, bytes);
    assert.equal(result.stdout, "", bytes);
  }
});

test("normal native proof refuses incomplete resources and stale success receipts", async (t) => {
  const {
    evaluateNativeSourceProof: evaluate,
    nativeSourceProofPolicy: policy,
    verifyNativeSourceProofReceipt: verify,
  } = await import("../../scripts/ci/openclaw-native-proof.ts");
  const { readOpenclawSource } = await import("../../scripts/lib/openclaw-source.ts");
  const actual = {
    availableBytes: policy.bytes + policy.protectedBytes + policy.marginBytes,
    availableInodes: policy.inodes + policy.protectedInodes + policy.marginInodes,
    memoryAvailable: policy.memoryBytes,
    cpusAvailable: policy.cpus,
    pidsAvailable: policy.pids,
    remainingMs: policy.cleanupMs,
  };
  evaluate(actual);
  for (const key of Object.keys(actual) as Array<keyof typeof actual>) {
    assert.throws(() => evaluate({ ...actual, [key]: actual[key] - 1 }), {
      name: "AssertionError",
    });
  }
  const withoutPids: Omit<typeof actual, "pidsAvailable"> = { ...actual };
  Reflect.deleteProperty(withoutPids, "pidsAvailable");
  assert.throws(() => evaluate(withoutPids), {
    name: "AssertionError",
  });
  assert.throws(() => evaluate({ ...actual, availableBytes: NaN }), { name: "AssertionError" });
  const directory = await temporaryDirectory(t, "normal-native-receipt-");
  const path = join(directory, "RESULT.json");
  const plan = JSON.parse(await readFile("deploy/runtime/openclaw-native-proof.json", "utf8"));
  const { nativeProofWindow } = await import("../../scripts/ci/openclaw-native-proof-deadline.ts");
  const deadlines = nativeProofWindow(1000, 0n);
  const at = (elapsedMs: number) => ({ atMs: deadlines.startedAtMs + elapsedMs, elapsedMs });
  const env = {
    GITHUB_SHA: "a".repeat(40),
    GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "1",
    NATIVE_SOURCE_PROOF_JOB_RESULT: "success",
    NATIVE_SOURCE_RECEIPT_COMPLETED_AT_MS: "2003",
    NATIVE_SOURCE_RECEIPT_ELAPSED_MS: "1003",
  };
  const receipt = {
    kind: "openclaw-normal-native-proof",
    version: 2,
    deadlines,
    workCompleted: at(1000),
    status: "passed",
    enterprise: env.GITHUB_SHA,
    run: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT,
    source: await readOpenclawSource(),
    commands: plan.commands.map((command: object, index: number) => ({
      ...command,
      unit: `openclaw-native-proof-${index}.service`,
      code: 0,
      state: "collected",
      remainingNativeScopes: "",
      completed: at(index + 1),
    })),
    cacheCreditBytes: 0,
    cleanup: {
      started: at(1001),
      completed: at(1002),
      privateInputsRemoved: true,
      cacheCreditBytes: 0,
      units: plan.commands.map((_: unknown, index: number) => ({
        unit: `openclaw-native-proof-${index}.service`,
        state: "collected",
      })),
    },
  };
  const check = async (value: unknown, expected = true) => {
    const body = JSON.stringify(value);
    await writeFile(path, body);
    const digest = createHash("sha256").update(body).digest("hex");
    if (expected) {
      await verify(path, digest, env);
    } else {
      await assert.rejects(verify(path, digest, env), { name: "AssertionError" });
    }
  };
  await check(receipt);
  await check({ ...receipt, version: 1 }, false);
  await check({ ...receipt, deadlines: undefined }, false);
  await check(
    { ...receipt, deadlines: { ...deadlines, cleanupDeadlineMs: deadlines.cleanupDeadlineMs + 1 } },
    false,
  );
  await check(
    { ...receipt, workCompleted: at(deadlines.workDeadlineMs - deadlines.startedAtMs) },
    false,
  );
  await check({ ...receipt, cleanup: { ...receipt.cleanup, completed: at(1004) } }, false);
  await check(
    {
      ...receipt,
      commands: receipt.commands.map((command: object, index: number) => ({
        ...command,
        completed: at(index === 1 ? 0 : index + 1),
      })),
    },
    false,
  );
  const goodBody = JSON.stringify(receipt);
  await writeFile(path, goodBody);
  const goodHash = createHash("sha256").update(goodBody).digest("hex");
  for (const changes of [
    { NATIVE_SOURCE_PROOF_JOB_RESULT: "failure" },
    { NATIVE_SOURCE_RECEIPT_COMPLETED_AT_MS: undefined },
    {
      NATIVE_SOURCE_RECEIPT_ELAPSED_MS: String(deadlines.cleanupDeadlineMs - deadlines.startedAtMs),
    },
    { NATIVE_SOURCE_RECEIPT_COMPLETED_AT_MS: String(deadlines.cleanupDeadlineMs) },
  ]) {
    await assert.rejects(verify(path, goodHash, { ...env, ...changes }), {
      name: "AssertionError",
    });
  }
  await check({ ...receipt, enterprise: "b".repeat(40) }, false);
  await check({ ...receipt, attempt: "2" }, false);
  await check({ ...receipt, commands: receipt.commands.slice(1) }, false);
  await check(
    {
      ...receipt,
      commands: receipt.commands.map((c: object, i: number) => ({ ...c, code: i === 0 ? 1 : 0 })),
    },
    false,
  );
  await check(
    {
      ...receipt,
      commands: receipt.commands.map((c: object, i: number) => ({
        ...c,
        remainingNativeScopes: i === 0 ? "active.scope" : "",
      })),
    },
    false,
  );
  await check({ ...receipt, cleanup: { ...receipt.cleanup, privateInputsRemoved: false } }, false);
  await check({ ...receipt, cleanup: { ...receipt.cleanup, units: [] } }, false);
  await assert.rejects(verify(path, "0".repeat(64), env), /Changed native proof/);
});

test("normal native settlement shares a nonextending cleanup deadline", async (t) => {
  const {
    NativeProofDeadline,
    nativeProofWindow,
    settleNativeProofUnit,
    cleanupNativeProofUnits,
    readNativeProofScopes,
    removeNativeProofPath,
  } = await import("../../scripts/ci/openclaw-native-proof-deadline.ts");
  const window = nativeProofWindow(1000, 0n);
  const duration = window.cleanupDeadlineMs - window.startedAtMs;
  let elapsed = duration - 10;
  const clock = {
    wall: () => window.startedAtMs + elapsed,
    monotonic: () => BigInt(elapsed) * 1_000_000n,
  };
  const deadline = () => new NativeProofDeadline(window, "cleanup", clock);
  const inactive = "LoadState=loaded\nActiveState=inactive\nControlGroup=/owned\n";
  const unit = "openclaw-native-proof-abcd.service";
  const directory = await temporaryDirectory(t, "native-settlement-");
  const events = join(directory, "cgroup.events");
  await writeFile(events, "populated 0\n");
  const read = async () => readFile(events, "utf8");
  elapsed = 0;
  assert.equal(
    await settleNativeProofUnit(unit, deadline(), { systemctl: () => inactive, read }),
    "inactive",
  );
  await writeFile(events, "populated 1\n");
  await assert.rejects(
    settleNativeProofUnit(unit, deadline(), { systemctl: () => inactive, read }),
    /Native descendants remain/,
  );
  await writeFile(events, "populated 0\n");
  await assert.rejects(
    settleNativeProofUnit(unit, deadline(), {
      systemctl: () => inactive.replace("inactive", "active"),
      read,
    }),
    /remains active/,
  );
  elapsed = window.workDeadlineMs - window.startedAtMs;
  assert.throws(
    () => new NativeProofDeadline(window, "work", clock).checkpoint(),
    /Late native proof/,
  );
  assert.equal(deadline().remaining(), 300_000, "The original cleanup reserve remains distinct");
  elapsed = duration - 10;
  await assert.rejects(
    deadline().wait(() => new Promise<never>(() => {})),
    /deadline exhausted/,
  );
  await assert.rejects(
    settleNativeProofUnit(unit, deadline(), {
      systemctl: () => {
        elapsed += 11;
        return inactive;
      },
      read,
    }),
    { name: "AssertionError" },
  );
  elapsed = duration - 10;
  await assert.rejects(
    settleNativeProofUnit(unit, deadline(), {
      systemctl: () => inactive,
      read: async () => {
        const body = await read();
        elapsed += 11;
        return body;
      },
    }),
    { name: "AssertionError" },
  );
  elapsed = duration - 10;
  assert.throws(
    () =>
      readNativeProofScopes(deadline(), {
        systemctl: () => {
          elapsed += 11;
          return "";
        },
      }),
    { name: "AssertionError" },
  );
  elapsed = duration - 10;
  const calls: { command: string; timeout: number }[] = [];
  await assert.rejects(
    cleanupNativeProofUnits(
      [unit, "openclaw-native-proof-abce.service", "openclaw-native-proof-abcf.service"],
      deadline(),
      {
        systemctl: (args, timeout) => {
          calls.push({ command: args[0]!, timeout });
          elapsed += 3;
          return args[0] === "show" ? inactive.replace("/owned", "") : "";
        },
        read,
      },
    ),
    { name: "AssertionError" },
  );
  assert.deepEqual(
    calls.map(({ timeout }) => timeout),
    [10, 7, 4, 1],
  );
  assert.equal(calls.length, 4, "A late second settlement must not start the third unit");
  elapsed = 0;
  const live = new NativeProofDeadline(nativeProofWindow(), "cleanup");
  const removal = join(directory, "owned-input");
  await mkdir(removal);
  await writeFile(join(removal, "body"), "owned");
  removeNativeProofPath(removal, live);
  await assert.rejects(stat(removal), { code: "ENOENT" });
  elapsed = duration;
  assert.throws(() => removeNativeProofPath(directory, deadline()), { name: "AssertionError" });
  assert.ok((await stat(directory)).isDirectory(), "Expired cleanup preserves the remaining root");
});

test("normal native receipt publication refuses late serialization, rename and output", async (t) => {
  const { NativeProofDeadline, nativeProofWindow } =
    await import("../../scripts/ci/openclaw-native-proof-deadline.ts");
  const { publishNativeProofReceipt } = await import("../../scripts/ci/openclaw-native-proof.ts");
  const window = nativeProofWindow(1000, 0n);
  const duration = window.cleanupDeadlineMs - window.startedAtMs;
  let elapsed = duration - 10;
  const deadline = () =>
    new NativeProofDeadline(window, "cleanup", {
      wall: () => window.startedAtMs + elapsed,
      monotonic: () => BigInt(elapsed) * 1_000_000n,
    });
  const root = await temporaryDirectory(t, "native-publication-");
  const output = join(root, "output");
  const make = async (name: string) => {
    const path = join(root, name);
    await mkdir(path);
    return path;
  };
  const serialization = await make("serialization");
  await assert.rejects(
    publishNativeProofReceipt(
      serialization,
      {
        toJSON() {
          elapsed += 11;
          return {};
        },
      },
      deadline(),
      output,
    ),
    { name: "AssertionError" },
  );
  await assert.rejects(stat(join(serialization, "RESULT.pending.json")), { code: "ENOENT" });
  elapsed = duration - 10;
  const lateRename = await make("rename");
  await assert.rejects(
    publishNativeProofReceipt(lateRename, { status: "passed" }, deadline(), output, {
      write: writeFile,
      read: readFile,
      append: appendFile,
      rename: async (from, to) => {
        await rename(from, to);
        elapsed += 11;
      },
    }),
    { name: "AssertionError" },
  );
  assert.ok(
    (await stat(join(lateRename, "RESULT.json"))).isFile(),
    "Late bytes remain indeterminate custody",
  );
  await assert.rejects(stat(output), { code: "ENOENT" });
  elapsed = duration - 10;
  const lateOutput = await make("late-output");
  await assert.rejects(
    publishNativeProofReceipt(lateOutput, { status: "passed" }, deadline(), output, {
      write: writeFile,
      read: readFile,
      rename,
      append: async (...args) => {
        await appendFile(...args);
        elapsed += 11;
      },
    }),
    { name: "AssertionError" },
  );
  assert.match(await readFile(output, "utf8"), /receipt-sha256=/);
  // The producing step now fails; the real consumer independently requires its successful job.
});
