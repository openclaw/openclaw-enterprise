// Run inside the trusted launcher container. Keep the private OTLP journal there.
// The caller takes a cursor before each chat and checks only subsequent decisions.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

type Attribute = { key: string; value: { stringValue?: string } };
type RecordGroup = {
  resource: { attributes: Attribute[] };
  scopeLogs: {
    scope: { name: string };
    logRecords: {
      eventName: string;
      timeUnixNano: string;
      attributes: Attribute[];
    }[];
  }[];
};

function attributes(entries: Attribute[]) {
  const values = new Map(entries.map(({ key, value }) => [key, value.stringValue]));
  assert.equal(values.size, entries.length);
  return values;
}

function* decisions(line: string, target: string, since: bigint, expected: string) {
  const batch: { resourceLogs?: RecordGroup[] } = JSON.parse(line);
  for (const group of batch.resourceLogs ?? []) {
    const source = attributes(group.resource.attributes);
    // Box stamps workload-relayed telemetry as "agent", even in this private file.
    if (
      source.get("strands.box.source") !== "box" ||
      source.get("service.name") !== "strands-box"
    ) {
      continue;
    }
    for (const scope of group.scopeLogs) {
      if (scope.scope.name !== "strands-box.policy") {
        continue;
      }
      for (const row of scope.logRecords) {
        if (row.eventName !== "strands.box.policy.decision" || BigInt(row.timeUnixNano) < since) {
          continue;
        }
        const fields = attributes(row.attributes);
        if (
          fields.get("strands.box.policy.category") !== "http" ||
          fields.get("strands.box.policy.action") !== "http:request" ||
          fields.get("http.request.method") !== "GET" ||
          fields.get("strands.box.policy.resource") !== target
        ) {
          continue;
        }
        // A log-only denial also says "deny", but marks enforced=false.
        assert.ok(!fields.has("strands.box.policy.enforced"));
        assert.equal(fields.get("strands.box.policy.verdict"), expected);
        if (expected === "deny") {
          assert.equal(fields.get("strands.box.policy.cause"), "no_match");
        }
        const run = source.get("strands.box.run.id");
        assert.ok(run);
        yield createHash("sha256").update(run).digest("hex");
      }
    }
  }
}

async function observe() {
  const [uid, skillDigest, cursor, target, expected] = process.argv.slice(2);
  if (!uid || process.env.OCE_STRANDS_POD_UID !== uid) {
    return "wrong Pod";
  }
  const skill = await readFile("/usr/local/lib/oce/skills/github-repository-rest/SKILL.md");
  if (createHash("sha256").update(skill).digest("hex") !== skillDigest) {
    return "wrong installed skill";
  }
  const file = await open(
    "/run/strands-box/state/private/telemetry/records.jsonl",
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    const stat = await file.stat({ bigint: true });
    assert.ok(stat.isFile());
    const identity = `${stat.dev}:${stat.ino}`;
    if (!cursor) {
      // Start on a record boundary even if the exporter was writing at the mark.
      const last = Buffer.alloc(1);
      if (stat.size > 0n) {
        await file.read(last, 0, 1, Number(stat.size - 1n));
        assert.equal(last[0], 10);
      }
      return `${identity}:${stat.size}:${Date.now()}`;
    }
    const [device, inode, offset, since] = cursor.split(":");
    assert.ok(identity === `${device}:${inode}` && offset && since && target && expected);
    const cutoff = BigInt(since) * 1_000_000n;
    // The exporter batches writes. An unrelated partial line can still be in flight.
    const deadline = Date.now() + 15_000;
    do {
      const size = (await file.stat()).size - Number(offset);
      assert.ok(size >= 0 && size <= 8 * 1024 * 1024);
      const bytes = Buffer.alloc(size);
      const read = await file.read(bytes, 0, size, Number(offset));
      assert.equal(read.bytesRead, size);
      const lines = bytes.toString("utf8").split("\n").slice(0, -1);
      const runs = lines.flatMap((line) => [...decisions(line, target, cutoff, expected)]);
      if (runs.length) {
        assert.equal(runs.length, 1);
        return runs[0];
      }
      await delay(250);
    } while (Date.now() < deadline);
    return "no matching decision";
  } finally {
    await file.close();
  }
}

try {
  console.log(await observe());
} catch {
  // Parser errors and assertion details can include sensitive fields.
  console.log("unreadable input or invalid Box decision");
}
