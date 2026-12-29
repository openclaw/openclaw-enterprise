import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";

const execute = promisify(execFile);
const refusal =
  "Error: use a full SQLite-only backup with an explicit empty PostgreSQL snapshot inventory\n";

// Use the copied stock archive in every mode. Do not give offline review an OCC key or target.
export async function verifyGatewayMixedBackup({
  occ,
  root,
  archive,
  namespaceId,
  url,
  keyPath,
  verifierPath,
  inventory,
}) {
  assert.equal(new URL(url).hostname, "127.0.0.1");
  assert.equal(new URL(url).origin, url);
  const resources = async () => {
    try {
      return await inventory();
    } catch {
      throw new Error("Could not read mixed-backup Agent and Source inventory");
    }
  };
  const before = await resources();
  const tmp = await mkdtemp(join(root, "scratch-"));
  try {
    const files = async () => (await readdir(root)).sort();
    const beforeFiles = await files();
    const archiveDigest = () => readFile(archive).then((data) => hash("sha256", data));
    const beforeDigest = await archiveDigest();
    const baseEnv = { PATH: verifierPath, HOME: root, TMPDIR: tmp };
    const name = "mixed-" + randomUUID();
    let refused = 0;
    try {
      for (const mode of [
        ["--check"],
        ["--preview-settings", "--name", "mixed-backup", "--model", "openai/gpt-5.1"],
        ["--review-workspace"],
        ["--enroll-openai", name, "--enrollment-receipt", join(root, name)],
        ["--openai-source", "cs_" + randomUUID()],
      ]) {
        const offline = mode[0] === "--review-workspace";
        const target = offline ? [] : ["--url", url, "--namespace", namespaceId];
        let result;
        try {
          result = await execute(
            occ,
            [...target, "-o", "json", "agent", "import", "--archive", archive, ...mode],
            {
              cwd: root,
              env: offline ? baseEnv : { ...baseEnv, OCC_SERVICE_KEY_FILE: keyPath },
            },
          );
        } catch (error) {
          assert.ok(
            error.code === 1 && error.stdout === "" && error.stderr === refusal,
            "Expected a redacted SQLite-only backup refusal for " + mode[0],
          );
          assert.equal(
            (await readdir(tmp)).length,
            0,
            "Private mixed-backup staging was not empty",
          );
          refused++;
          continue;
        }
        if (mode[0] === "--check" && result.stderr === "") {
          let report;
          try {
            report = JSON.parse(result.stdout);
          } catch {
            // A malformed response is not the verified wrong success.
          }
          if (report?.archiveVerified === true && report.imported === false) {
            assert.fail("Verified mixed backup unexpectedly passed --check");
          }
        }
        assert.fail("Expected a mixed-backup refusal for " + mode[0]);
      }
      assert.equal(refused, 5, "Did not observe all five mixed-backup refusals");
    } finally {
      // The parent must also reach the same clean boundary before its wrong success counts.
      assert.equal((await readdir(tmp)).length, 0, "Private mixed-backup staging was not empty");
      assert.ok(isDeepStrictEqual(await files(), beforeFiles), "Mixed-backup work files changed");
      assert.ok((await archiveDigest()) === beforeDigest, "Copied mixed-backup archive changed");
      assert.ok(
        isDeepStrictEqual(await resources(), before),
        "Mixed-backup Agent or Source inventory changed",
      );
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
