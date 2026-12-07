import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { promisify } from "node:util";

import { PostgresPlatformState, publishRuntimeEvidence } from "../../packages/occ/src/index.ts";
import type { startAuditTranscriptPeer } from "../helpers/audit-transcript-peer.ts";
import { cookieHeaderFromSetCookie } from "../helpers/auth-session.ts";
import type { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { withPool } from "../helpers/postgres-database.mjs";

type Fixture = Awaited<ReturnType<typeof createPostgresAgentApp>>;
type Transcript = Awaited<ReturnType<typeof startAuditTranscriptPeer>>;
type ReadResponse = Awaited<ReturnType<Fixture["inject"]>>;
export interface ParquetTestOptions {
  directory: string;
  migrationUrl: string;
  adminAccount: Fixture["adminAccount"];
  revokeContent(): Promise<void>;
  restoreContent(): Promise<void>;
}

export async function publishForRead(
  { directory, migrationUrl }: Pick<ParquetTestOptions, "directory" | "migrationUrl">,
  scope: { installationId: string; namespaceId: string; agentId: string },
  ids: string[],
) {
  const batch = randomUUID();
  return withPool(migrationUrl, async (db) => {
    await publishRuntimeEvidence(db, directory, batch, scope, ids);
    const { rows } = await db.query<{ digest: string }>(
      "SELECT segment_sha256 AS digest FROM occ.runtime_evidence_batches WHERE id=$1",
      [batch],
    );
    return { batch, segment: join(directory, rows[0]!.digest + ".parquet") };
  });
}

export async function withoutSegment(segment: string, read: () => Promise<void>) {
  await fs.rename(segment, segment + ".away");
  try {
    await read();
  } finally {
    await fs.rename(segment + ".away", segment);
  }
}

async function disclosures(pool: Fixture["pool"], requestId: string) {
  assert.ok(requestId);
  const result = await pool.query(
    `SELECT id FROM occ.audit_events WHERE kind='access'
       AND action IN ('openclaw.audit.agent.read','openclaw.audit.agent.message.read')
       AND details->'__occAuditMetadata'->>'requestId'=$1`,
    [requestId],
  );
  return result.rowCount;
}

export async function assertWithheld(pool: Fixture["pool"], response: ReadResponse, status = 503) {
  assert.equal(response.statusCode, status, response.body);
  assert.equal(response.json().data, undefined);
  assert.equal(await disclosures(pool, response.json().meta.requestId), 0);
}

export async function retire(migrationUrl: string, batch: string) {
  await withPool(migrationUrl, async (db) => {
    const changed = await db.query(
      "UPDATE occ.runtime_evidence_batches SET retired=true WHERE id=$1",
      [batch],
    );
    assert.equal(changed.rowCount, 1);
  });
}

export async function retireDuringReply(
  transcript: Transcript,
  migrationUrl: string,
  batch: string,
  read: () => Promise<ReadResponse>,
) {
  const before = transcript.paths.length;
  transcript.setMessageHandler(async ({ messageId }) => {
    assert.ok(messageId && transcript.messages.has(messageId));
    await retire(migrationUrl, batch);
    return { ok: true, message: transcript.messages.get(messageId) };
  });
  try {
    const response = await read();
    assert.equal(transcript.paths.length, before + 1);
    return response;
  } finally {
    transcript.setMessageHandler(({ messageId }) => {
      assert.ok(messageId);
      return { ok: true, message: transcript.messages.get(messageId) };
    });
  }
}

export async function checkParquetReads(
  t: TestContext,
  fixture: Pick<Fixture, "app" | "pool" | "inject" | "controller">,
  transcript: Transcript,
  options: ParquetTestOptions,
  namespaceId: string,
  agentId: string,
  bound: string,
  unbound: string,
) {
  const { app, pool, inject, controller } = fixture;
  const { directory, migrationUrl, adminAccount } = options;
  const batch = randomUUID();
  const path = `/namespaces/${namespaceId}/agents/${agentId}/audit-events`;
  const pagePath = `${path}?end=2020-01-02T00:00:00.001Z&limit=1`;
  const messagePath = `${path}/${bound}/message`;
  const page = () => inject("GET", pagePath);
  const message = () => inject("GET", messagePath);
  const command = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["scripts/publish-runtime-evidence.ts", ...args],
      {
        env: {
          ...process.env,
          OCC_MIGRATION_DATABASE_URL: migrationUrl,
          OCC_LOCAL_RUNTIME_EVIDENCE_DIRECTORY: directory,
        },
      },
    );
    return JSON.parse(stdout) as unknown;
  };
  const baseline = await page();
  const earlier = await message();
  assert.equal(baseline.statusCode, 200, baseline.body);
  assert.equal(earlier.statusCode, 200, earlier.body);
  const scope = [controller.installation.id, namespaceId, agentId];
  assert.deepEqual(await command("status", batch), { batchId: batch, publication: null });
  const publicationFailure = {
    code: 1,
    stderr:
      /^Runtime evidence command failed\. Check the batch with status before retrying publication\.\n$/u,
  };
  await assert.rejects(
    command("publish", batch, ...scope, bound, unbound, bound),
    publicationFailure,
  );
  await assert.rejects(
    command("publish", batch, scope[0]!, namespaceId, "wrong-agent", bound),
    publicationFailure,
  );
  const published = { batchId: batch, publication: { retired: false, eventIds: [bound] } };
  assert.deepEqual(await command("publish", batch, ...scope, bound), published);
  assert.deepEqual(await command("status", batch), published);
  // A known overlap must not leave an unreferenced segment on the shared volume.
  const filesBeforeOverlap = (await fs.readdir(directory)).sort();
  const failedBatch = randomUUID();
  await assert.rejects(
    command("publish", failedBatch, ...scope, bound, unbound),
    publicationFailure,
  );
  assert.deepEqual(await command("status", failedBatch), {
    batchId: failedBatch,
    publication: null,
  });
  assert.deepEqual((await fs.readdir(directory)).sort(), filesBeforeOverlap);
  const {
    rows: [binding],
  } = await pool.query<{ segment: string }>(
    "SELECT segment_sha256 AS segment FROM occ.runtime_evidence_batches WHERE id = $1",
    [batch],
  );
  assert.ok(binding);
  const segment = join(directory, binding.segment + ".parquet");
  const bytes = await fs.readFile(segment);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), binding.segment);
  const positive = async () => {
    const current = await page();
    assert.equal(current.statusCode, 200, current.body);
    assert.deepEqual(current.json().data.events, baseline.json().data.events);
    assert.ok(current.json().data.nextCursor);
    const linked = await message();
    assert.equal(linked.statusCode, 200, linked.body);
    assert.deepEqual(linked.json().data, earlier.json().data);
    for (const response of [current, linked]) {
      assert.equal(await disclosures(pool, response.json().meta.requestId), 1);
    }
  };
  const refused = async (response: Awaited<ReturnType<typeof message>>, status = 503) => {
    await assertWithheld(pool, response, status);
    assert.ok(!response.body.includes(directory) && !response.body.includes(binding.segment));
  };
  await positive();
  // A reader with the mount disabled still sees the binding and must refuse.
  const disabled = new PostgresPlatformState(pool);
  await assert.rejects(
    disabled.transact((unit) =>
      disabled.findAgentAuditMessageLink(unit, namespaceId, agentId, bound),
    ),
    { name: "DependencyUnavailableError" },
  );
  for (const damage of ["corrupt", "missing"] as const) {
    const before = transcript.paths.length;
    if (damage === "corrupt") {
      const changed = Buffer.from(bytes);
      changed[4] = changed[4]! ^ 1;
      await fs.writeFile(segment, changed);
    } else {
      await fs.unlink(segment);
    }
    try {
      await refused(await page());
      await refused(await message());
      assert.equal(transcript.paths.length, before, "No Gateway connection for invalid evidence");
      const control = await inject("GET", `${path}/${unbound}/message`);
      assert.equal(control.statusCode, 200, control.body);
    } finally {
      await fs.writeFile(segment, bytes, { mode: 0o600 });
    }
    await positive();
  }

  // Pause after the real file is open and before reading its bytes. The other
  // operation must commit before I/O continues, including same-session logout.
  const duringRead = async (
    request: typeof message,
    change: () => Promise<void>,
    status: number,
    pausedFile = segment,
  ) => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const original = fs.open;
    const spy = t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
      const handle = await original(...args);
      if (args[0] === pausedFile) {
        entered.resolve();
        await resume.promise;
      }
      return handle;
    });
    const before = transcript.paths.length;
    const pending = request();
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        entered.promise.then(change),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("The concurrent operation did not commit during file I/O.")),
            10000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
      resume.resolve();
      spy.mock.restore();
    }
    await refused(await pending, status);
    assert.equal(transcript.paths.length, before);
  };
  await duringRead(message, options.revokeContent, 403);
  await options.restoreContent();
  await positive();

  const login = await app.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    headers: { host: "127.0.0.1" },
    payload: adminAccount,
  });
  assert.equal(login.statusCode, 200, login.body);
  const cookies = login.headers["set-cookie"];
  assert.ok(cookies);
  const headers = {
    host: "127.0.0.1",
    origin: "https://console.oce.localhost",
    cookie: cookieHeaderFromSetCookie(Array.isArray(cookies) ? cookies : [cookies]),
  };
  await duringRead(
    () => app.inject({ method: "GET", url: pagePath, headers }),
    async () => {
      const logout = await app.inject({
        method: "POST",
        url: "/api/auth/sign-out",
        headers,
        payload: {},
      });
      assert.equal(logout.statusCode, 200, logout.body);
    },
    403,
  );
  // The in-flight request lost authority at its second fence. A new request
  // with the signed-out cookie fails initial authentication instead.
  assert.equal((await app.inject({ method: "GET", url: pagePath, headers })).statusCode, 401);
  // Change only the lookahead, leaving the first event and requested window intact.
  await duringRead(
    page,
    async () => {
      const inserted = await pool.query(
        `INSERT INTO occ.audit_events (id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details)
      SELECT $1,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details FROM occ.audit_events WHERE id=$2`,
        ["aud_ffffffff-ffff-4fff-8fff-ffffffffffff", unbound],
      );
      assert.equal(inserted.rowCount, 1);
    },
    503,
  );
  await positive();

  const lookaheadBatch = randomUUID();
  // Publishing the same lookahead changes only its storage binding. The page
  // selected before that publication cannot disclose the old selection.
  await duringRead(
    page,
    async () => {
      await command(
        "publish",
        lookaheadBatch,
        ...scope,
        "aud_ffffffff-ffff-4fff-8fff-ffffffffffff",
      );
    },
    503,
  );
  await positive();

  // Retire the file while the Gateway already has the request. Its successful
  // response must still be withheld and no disclosure may commit.
  const before = transcript.paths.length;
  await refused(await retireDuringReply(transcript, migrationUrl, batch, message));
  await refused(await page());
  await refused(await message());
  assert.equal(transcript.paths.length, before + 1);

  // A committed retirement while the link file is open blocks even the first
  // Gateway connection. The same link succeeded before retirement.
  const lookaheadPath = `${path}/aud_ffffffff-ffff-4fff-8fff-ffffffffffff/message`;
  assert.equal((await inject("GET", lookaheadPath)).statusCode, 200);
  const lookahead = await pool.query<{ segment: string }>(
    "SELECT segment_sha256 AS segment FROM occ.runtime_evidence_batches WHERE id=$1",
    [lookaheadBatch],
  );
  await duringRead(
    () => inject("GET", lookaheadPath),
    () => retire(migrationUrl, lookaheadBatch),
    503,
    join(directory, lookahead.rows[0]!.segment + ".parquet"),
  );
}
