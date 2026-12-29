import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";

const execute = promisify(execFile);

// Preserve the stock manifest, names and other payloads. The replacement is
// itself a verified SQLite database; only its role is wrong for this slot.
const replaceGlobalSnapshot = `
import copy, json, os, sys, tarfile
os.umask(0o077)
with tarfile.open(sys.argv[1], "r:gz") as source:
    manifest, = (m for m in source if m.name.count("/") == 1 and m.name.endswith("/manifest.json"))
    header = json.load(source.extractfile(manifest))
    def snapshot(role):
        row, = (s for s in header["sqliteSnapshots"] if s["role"] == role
                and (role == "global" or s["agentId"] == "main"))
        member = source.getmember(header["archiveRoot"] + "/payload/posix" + row["sourcePath"])
        if not member.isfile():
            raise ValueError("expected a regular snapshot")
        return member
    original, replacement = snapshot("global"), snapshot("agent")
    with tarfile.open(sys.argv[2], "x:gz") as target:
        for member in source.getmembers():
            if member.name == original.name:
                entry = copy.copy(member)
                entry.size = replacement.size
                entry.pax_headers = {k: v for k, v in member.pax_headers.items() if k != "size"}
                target.addfile(entry, source.extractfile(replacement))
            else:
                target.addfile(member, source.extractfile(member) if member.isfile() else None)
`;

// Drop only the observer from PATH. Run the selected stock binary with OCC's
// argv, private cwd and environment. Forward its stdout and status to OCC;
// retain a fixed classification, never the staged path or stock diagnostics.
const observer = `#!/bin/sh
PATH=\${PATH#*:}
export PATH
exec 3>&1
status=0
diagnostic=$(openclaw "$@" 2>&1 >&3) || status=$?
outcome=unexpected
if [ "$#" = 4 ] && [ "$1" = backup ] && [ "$2" = verify ] && [ "$4" = --json ]; then
  case "$status:$diagnostic" in
    0:*) outcome=verified ;;
    1:*"has role agent; expected global."*) outcome=stock-role-mismatch ;;
  esac
fi
printf '%s\\n' "$outcome" >> "$0.outcomes"
exit "$status"
`;

export async function verifyGatewayStockIntegrity({
  root,
  verifierPath,
  archive,
  truncated,
  check,
  scratch,
  inventory,
}) {
  const directory = await mkdtemp(join(root, "stock-integrity-"));
  let stage = "prepare";
  try {
    const bin = join(directory, "openclaw");
    const log = bin + ".outcomes";
    await writeFile(bin, observer, { mode: 0o700, flag: "wx" });
    await writeFile(log, "", { mode: 0o600, flag: "wx" });
    const path = directory + delimiter + verifierPath;
    const before = await inventory();
    const verifyAfter = async (expected) => {
      assert.equal(await readFile(log, "utf8"), expected);
      assert.ok((await readdir(scratch)).length === 0);
      assert.ok(isDeepStrictEqual(await inventory(), before));
    };

    stage = "verified full backup";
    const positive = await check(archive, path);
    const report = JSON.parse(positive.stdout);
    assert.ok(
      report.archiveVerified === true && report.imported === false && positive.stderr === "",
    );
    await verifyAfter("verified\n");

    // The shared error prefix alone cannot distinguish this local-envelope refusal.
    stage = "truncated envelope";
    await assert.rejects(
      check(truncated, path),
      (error) =>
        error.code === 1 &&
        error.stdout === "" &&
        error.stderr.startsWith(
          "Error: OpenClaw could not verify the backup: local archive check failed: ",
        ),
    );
    await verifyAfter("verified\n");

    stage = "replace stock snapshot";
    const mismatch = join(directory, "mismatch.tar.gz");
    await execute("python3", ["-I", "-c", replaceGlobalSnapshot, archive, mismatch]);
    stage = "stock SQLite role mismatch";
    await assert.rejects(
      check(mismatch, path),
      (error) =>
        error.code === 1 &&
        error.stdout === "" &&
        error.stderr ===
          "Error: OpenClaw could not verify the backup; inspect it locally with openclaw backup verify\n",
    );
    await verifyAfter("verified\nstock-role-mismatch\n");
  } catch {
    // execFile errors carry argv and raw output. Only the failed stage is public.
    throw new Error("Gateway stock integrity fixture failed: " + stage);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
