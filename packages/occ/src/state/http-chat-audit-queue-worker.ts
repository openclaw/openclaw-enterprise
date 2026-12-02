import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isMainThread, type MessagePort, parentPort, workerData } from "node:worker_threads";
import { AuditAppendUnavailableError } from "../errors.ts";

export const productionDirectory = "/var/lib/occ/http-chat-audit/pending";

export type QueueRequest =
  | { id: number; op: "insert"; eventId: string; payload: string; limit: number }
  | { id: number; op: "due"; now: number; limit: number }
  | { id: number; op: "delete"; rows: readonly (readonly [string, string])[] }
  | { id: number; op: "defer"; eventId: string; retryAt: number }
  | { id: number; op: "close" };

export type QueueReply =
  | { id: number; ok: true; rows?: { id: string; payload: string }[] }
  | { id: number; ok: false; capacity?: true };

export interface QueueWorkerData {
  readonly httpChatAuditQueue: {
    readonly directory: string;
    readonly scope: readonly [string, string];
  };
}

export function openQueue(directory: string, command?: "status" | "retry") {
  if (command === undefined && !lstatSync(directory, { throwIfNoEntry: false })) {
    // In production the parent must already exist on the API volume.
    mkdirSync(directory, { recursive: directory !== productionDirectory, mode: 0o700 });
  }
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0) {
    throw new AuditAppendUnavailableError();
  }
  const path = join(directory, "events.sqlite");
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (
    (!file && command) ||
    (file && (!file.isFile() || file.nlink !== 1 || file.uid !== dir.uid))
  ) {
    throw new AuditAppendUnavailableError();
  }
  const db = new DatabaseSync(path, {
    readOnly: command === "status",
    timeout: command ? 1000 : 250,
  });
  if (command) {
    return db;
  }
  try {
    db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA max_page_count=32768;
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY NOT NULL,
        installation_id TEXT NOT NULL,
        installation_created_at TEXT NOT NULL,
        payload TEXT NOT NULL CHECK (length(CAST(payload AS BLOB)) <= 8192),
        retry_at INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX IF NOT EXISTS due ON events(installation_id, installation_created_at, retry_at);
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// The worker owns the queue database, so SQLite I/O and fsync never run on the API thread.
// Writes that arrive together share one transaction; each caller hears back after COMMIT.
function serve(port: MessagePort, { directory, scope }: QueueWorkerData["httpChatAuditQueue"]) {
  let db: DatabaseSync | undefined;
  let pending: QueueRequest[] = [];
  let open = false;
  let lost = false;
  let replies: QueueReply[] = [];

  function write(request: Exclude<QueueRequest, { op: "due" | "close" }>): QueueReply {
    if (lost) {
      return { id: request.id, ok: false };
    }
    let queue: DatabaseSync | undefined;
    try {
      queue = db ??= openQueue(directory);
      if (!open) {
        queue.exec("BEGIN IMMEDIATE");
        open = true;
      }
      if (request.op === "insert") {
        const result = queue
          .prepare(
            `INSERT INTO events (id, installation_id, installation_created_at, payload, retry_at)
             SELECT ?, ?, ?, ?, ?
             WHERE (SELECT count(*) FROM events WHERE installation_id=? AND installation_created_at=?) < ?`,
          )
          .run(request.eventId, ...scope, request.payload, 0, ...scope, request.limit);
        return result.changes === 1
          ? { id: request.id, ok: true }
          : { id: request.id, ok: false, capacity: true };
      }
      if (request.op === "delete") {
        const remove = queue.prepare("DELETE FROM events WHERE id=? AND payload=?");
        for (const [id, payload] of request.rows) {
          remove.run(id, payload);
        }
      } else {
        queue
          .prepare("UPDATE events SET retry_at=? WHERE id=?")
          .run(request.retryAt, request.eventId);
      }
      return { id: request.id, ok: true };
    } catch {
      // A failed statement normally rolls back alone. If SQLite dropped the whole
      // transaction, nothing in this group may report success.
      if (open && queue !== undefined && !queue.isTransaction) {
        lost = true;
      }
      return { id: request.id, ok: false };
    }
  }

  function commit() {
    if (open) {
      open = false;
      try {
        db!.exec("COMMIT");
      } catch {
        replies = replies.map((reply) => ({ id: reply.id, ok: false }));
        try {
          if (db!.isTransaction) {
            db!.exec("ROLLBACK");
          }
        } catch {
          // The next group starts a new transaction or reopens nothing; callers already failed.
        }
      }
    }
    lost = false;
    for (const reply of replies) {
      port.postMessage(reply);
    }
    replies = [];
  }

  function due(request: Extract<QueueRequest, { op: "due" }>): QueueReply {
    try {
      if (!db && !lstatSync(join(directory, "events.sqlite"), { throwIfNoEntry: false })) {
        return { id: request.id, ok: true, rows: [] };
      }
      const rows = (db ??= openQueue(directory))
        .prepare(
          `SELECT id, payload FROM events
           WHERE installation_id=? AND installation_created_at=? AND retry_at<=?
           ORDER BY retry_at, rowid LIMIT ?`,
        )
        .all(...scope, request.now, request.limit)
        .map((row) => ({ id: String(row.id), payload: String(row.payload) }));
      return { id: request.id, ok: true, rows };
    } catch {
      return { id: request.id, ok: false };
    }
  }

  function flush() {
    const batch = pending;
    pending = [];
    for (const request of batch) {
      if (request.op === "due") {
        commit();
        port.postMessage(due(request));
      } else if (request.op === "close") {
        commit();
        const current = db;
        db = undefined;
        current?.close();
        port.postMessage({ id: request.id, ok: true });
      } else {
        replies.push(write(request));
      }
    }
    commit();
  }

  port.on("message", (request: QueueRequest) => {
    if (pending.length === 0) {
      setImmediate(flush);
    }
    pending.push(request);
  });
}

const data = workerData as Partial<QueueWorkerData> | undefined;
if (!isMainThread && parentPort && data?.httpChatAuditQueue) {
  serve(parentPort, data.httpChatAuditQueue);
}
