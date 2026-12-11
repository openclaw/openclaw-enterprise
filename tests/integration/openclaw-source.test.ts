import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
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
  assert.throws(() => evaluate({ ...actual, pidsAvailable: undefined }), {
    name: "AssertionError",
  });
  assert.throws(() => evaluate({ ...actual, availableBytes: NaN }), { name: "AssertionError" });
  const directory = await temporaryDirectory(t, "normal-native-receipt-");
  const path = join(directory, "RESULT.json");
  const plan = JSON.parse(await readFile("deploy/runtime/openclaw-native-proof.json", "utf8"));
  const env = { GITHUB_SHA: "a".repeat(40), GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1" };
  const receipt = {
    kind: "openclaw-normal-native-proof",
    version: 1,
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
    })),
    cacheCreditBytes: 0,
    cleanup: {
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
