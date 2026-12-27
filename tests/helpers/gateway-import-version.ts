import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
interface VersionProof {
  readonly occ: string;
  readonly root: string;
  readonly archive: string;
  readonly namespaceId: string;
  readonly url: string;
  readonly keyPath: string;
  readonly verifierPath: string;
  readonly sourceVersion: string;
  readonly targetVersion: string;
  readonly inventory: () => Promise<unknown>;
  readonly assertCleanup: () => Promise<void>;
}

/** Exercise the shipping CLI and routes, never an emulated comparison or worker. */
export async function verifyGatewayTargetVersion(options: VersionProof): Promise<void> {
  const {
    occ,
    root,
    archive,
    namespaceId,
    url,
    keyPath,
    verifierPath,
    sourceVersion,
    targetVersion,
    inventory,
    assertCleanup,
  } = options;
  assert.equal(new URL(url).hostname, "127.0.0.1");
  assert.equal(new URL(url).origin, url);
  const env = { PATH: verifierPath, OCC_SERVICE_KEY_FILE: keyPath };
  const flags = [
    "--namespace",
    namespaceId,
    "--url",
    url,
    "--timeout-seconds",
    "240",
    "-o",
    "json",
  ];
  const run = (...args: string[]) =>
    execute(occ, [...flags, ...args], { env, maxBuffer: 1024 * 1024, timeout: 260_000 });
  const json = async (...args: string[]) => JSON.parse((await run(...args)).stdout);
  const before = await inventory();
  const requestId = "req_" + randomUUID();
  const command = [
    "agent",
    "import",
    "--check-target-version",
    "--archive",
    archive,
    "--version-request-id",
    requestId,
  ];
  if (sourceVersion === targetVersion) {
    const report = await json(...command);
    assert.equal(report.backupRuntimeVersion, sourceVersion);
    assert.equal(report.targetRuntimeVersion, targetVersion);
    assert.equal(report.versionMatch, true);
    assert.equal(report.archiveVerified, true);
    assert.equal(report.imported, false);
    assert.equal(report.requestId, requestId);
    assert.match(report.checkId, /^ivc_[0-9a-f]{64}$/u);
    // A fresh CLI process with the same request must retrieve, not rerun, the check.
    assert.deepEqual(await json(...command), report);
  } else {
    await assert.rejects(run(...command), (error: unknown) => {
      const result = error as { stdout: string; stderr: string };
      assert.equal(result.stdout, "");
      assert.ok(
        result.stderr.includes(
          "backup " + sourceVersion + " requires a matching runtime; target is " + targetVersion,
        ),
      );
      assert.match(result.stderr, /Select a matching image or upgrade a separate source copy/u);
      assert.equal(result.stderr.includes(archive), false);
      return true;
    });
  }
  await assertCleanup();
  assert.deepEqual(await inventory(), before);

  const key = JSON.parse(await readFile(keyPath, "utf8"));
  // The fixture owns the key; it remains in memory and is never printed.
  const token = key.data?.key;
  assert.equal(typeof token, "string");
  const api = async (path: string, method: string, body?: unknown, credential = token) => {
    const reply = await fetch(url + "/" + path, {
      method,
      headers: { "content-type": "application/json", "x-api-key": credential },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    return { status: reply.status, body: (await reply.json()) as { data?: { checkId?: string } } };
  };
  const path = "namespaces/" + namespaceId + "/agents/import-version-checks";
  const replay = await api(path, "POST", { requestId, backupVersion: sourceVersion });
  assert.equal(replay.status, 202);
  const checkId = replay.body.data?.checkId;
  assert.equal(typeof checkId, "string");
  const changed = await api(path, "POST", {
    requestId,
    backupVersion: sourceVersion === targetVersion ? "2026.1.1" : targetVersion,
  });
  assert.equal(changed.status, 409);
  const extra = await api(path, "POST", {
    requestId: "req_" + randomUUID(),
    backupVersion: sourceVersion,
    archive: "not-an-upload",
  });
  assert.equal(extra.status, 400);
  const principal = await json("iam", "service-principal", "create");
  const deniedFile = join(root, "version-denied-" + randomUUID() + ".json");
  try {
    const issued = await json(
      "service-key",
      "create",
      "--service-principal",
      principal.id,
      "--name",
      "version-denied",
      "--out",
      deniedFile,
    );
    try {
      const denied = JSON.parse(await readFile(deniedFile, "utf8")).data.key;
      assert.equal(
        (
          await api(
            path,
            "POST",
            { requestId: "req_" + randomUUID(), backupVersion: sourceVersion },
            denied,
          )
        ).status,
        403,
      );
      assert.equal((await api(path + "/" + checkId, "GET", undefined, denied)).status, 403);
    } finally {
      await json("service-key", "revoke", issued.id);
    }
    const revoked = JSON.parse(await readFile(deniedFile, "utf8")).data.key;
    assert.equal((await api(path + "/" + checkId, "GET", undefined, revoked)).status, 401);
  } finally {
    await rm(deniedFile, { force: true });
  }
  await assertCleanup();
  assert.deepEqual(await inventory(), before);
}
