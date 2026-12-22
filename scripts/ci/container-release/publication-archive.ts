import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

const maxReceiptBytes = 64 * 1024;

export function decodePublication(bytes: Buffer, digest: string): unknown {
  assert.equal(
    `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    digest,
    "Publication archive digest mismatch.",
  );
  // Give the decoder the authenticated snapshot and no pathname to reopen.
  const decoded = spawnSync(
    "python3",
    [
      "-I",
      "-S",
      "-c",
      `
import io
import stat
import sys
import zipfile

limit = ${maxReceiptBytes}
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:
    entries = archive.infolist()
    if len(entries) != 1:
        sys.exit(1)
    entry = entries[0]
    if (entry.orig_filename != "publication.json"
        or entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
        or stat.S_IFMT(entry.external_attr >> 16) not in (0, stat.S_IFREG)):
        sys.exit(1)
    size = entry.file_size
    if size > limit:
        sys.exit(1)
    # ZipFile otherwise stops at the size claimed in the central directory.
    entry.file_size = limit + 1
    with archive.open(entry) as member:
        data = member.read(limit + 1)
    if len(data) != size:
        sys.exit(1)
    sys.stdout.buffer.write(data)
`,
    ],
    {
      env: { PATH: process.env.PATH },
      input: bytes,
      encoding: "utf8",
      maxBuffer: maxReceiptBytes,
      timeout: 10_000,
    },
  );
  assert.ok(
    !decoded.error && decoded.status === 0,
    "Publication archive must contain only publication.json, at most 64 KiB when decoded.",
  );
  try {
    return JSON.parse(decoded.stdout);
  } catch {
    throw new Error("Publication receipt must be valid JSON.");
  }
}
