import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import {
  API_REQUEST_AUDIT_ACTIONS,
  type AuditEvent,
  type Installation,
} from "@openclaw-enterprise/contracts";
import {
  AuditAppendUnavailableError,
  ResourceConflictError,
  ScopeViolationError,
} from "../errors.ts";
import {
  openQueue,
  productionDirectory,
  type QueueReply,
  type QueueRequest,
  type QueueWorkerData,
} from "./http-chat-audit-queue-worker.ts";

const retryMs = 15_000;
const capacity = 4096;
// An unauthenticated client must not use the last slots needed by authorized chats.
const unresolvedLimit = capacity - 1024;

function isChatEvidence(event: AuditEvent) {
  if (event.kind === "api_request") {
    return (
      (event.action === API_REQUEST_AUDIT_ACTIONS.received ||
        event.action === API_REQUEST_AUDIT_ACTIONS.admitted ||
        event.action === API_REQUEST_AUDIT_ACTIONS.result) &&
      event.details?.operationId === "chatWithAgent"
    );
  }
  return (
    event.kind === "mutation" &&
    [
      "openclaw.agents.chat.admitted",
      "openclaw.agents.chat.completed",
      "openclaw.agents.chat.interrupted",
      "openclaw.agents.chat.failed",
    ].includes(event.action)
  );
}

function isValidScope(event: AuditEvent, installationId: string) {
  const validResource =
    event.kind === "api_request"
      ? event.resource.kind === "installation" && event.resource.id === installationId
      : event.resource.kind === "agent" && !!event.namespaceId;
  return (
    validResource &&
    event.namespaceId === event.resource.namespaceId &&
    event.installationId === installationId &&
    isChatEvidence(event)
  );
}

function checkScope(event: AuditEvent, installationId: string) {
  if (!isValidScope(event, installationId)) {
    throw new AuditAppendUnavailableError();
  }
}

/** Only the API's HTTP chat evidence uses this queue. State mutations stay transactional. */
export function startHttpChatAuditQueue(
  installation: Installation,
  mode: "production" | "development",
  commit: (event: AuditEvent) => Promise<void>,
  queueDirectory?: string,
) {
  const scope = [installation.id, installation.createdAt] as const;
  const directory =
    queueDirectory ??
    (mode === "production"
      ? productionDirectory
      : join(
          ".development/http-chat-audit",
          createHash("sha256").update(JSON.stringify(scope)).digest("hex"),
        ));
  let worker: Worker | undefined;
  let nextRequest = 0;
  const waiting = new Map<number, (reply: QueueReply) => void>();
  let delivery: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let closed = false;
  let warned = false;
  let wakeRequested = false;
  let resumeAt = 0;

  function warn() {
    if (!warned) {
      process.emitWarning("HTTP chat audit delivery is delayed. Queued events will be retried.");
      warned = true;
    }
  }

  function startWorker() {
    const data: QueueWorkerData = { httpChatAuditQueue: { directory, scope } };
    const current = new Worker(new URL("./http-chat-audit-queue-worker.ts", import.meta.url), {
      workerData: data,
    });
    // An idle worker never keeps the process alive; a pending request does.
    current.unref();
    current.on("message", (reply: QueueReply) => {
      const resolve = waiting.get(reply.id);
      waiting.delete(reply.id);
      if (waiting.size === 0) {
        current.unref();
      }
      resolve?.(reply);
    });
    current.on("error", () => {
      process.emitWarning(
        "The HTTP chat audit queue worker stopped. It restarts on the next write.",
      );
    });
    current.on("exit", () => {
      // A crashed worker fails every outstanding request instead of leaving it to hang.
      if (worker === current) {
        worker = undefined;
      }
      for (const [id, resolve] of waiting) {
        resolve({ id, ok: false });
      }
      waiting.clear();
    });
    return current;
  }

  async function request(message: DistributiveOmit<QueueRequest, "id">, current = worker) {
    current ??= worker = startWorker();
    const id = ++nextRequest;
    const reply = new Promise<QueueReply>((resolve) => waiting.set(id, resolve));
    current.ref();
    current.postMessage({ ...message, id });
    const result = await reply;
    if (!result.ok) {
      throw new AuditAppendUnavailableError(
        result.capacity ? "AUDIT_CAPACITY_EXCEEDED" : undefined,
      );
    }
    return result.rows ?? [];
  }

  async function drain() {
    // Start no worker until there is a queue to drain or a first write.
    if (
      worker === undefined &&
      !(await lstat(join(directory, "events.sqlite")).catch(() => null))
    ) {
      return;
    }
    let failures = 0;
    while (!closed) {
      const rows = await request({ op: "due", now: Date.now(), limit: 64 });
      if (rows.length === 0) {
        return;
      }
      const delivered: [string, string][] = [];
      try {
        for (const { id, payload } of rows) {
          if (closed) {
            return;
          }
          try {
            const event: AuditEvent = JSON.parse(payload);
            if (!isValidScope(event, installation.id) || event.id !== id) {
              throw new ScopeViolationError("The queued audit event does not match its scope.");
            }
            // Never hold a local write lock during a PostgreSQL outage. If we crash after
            // commit, the ledger checks the original ID and fields when we retry.
            await commit(event);
            delivered.push([id, payload]);
            failures = 0;
            warned = false;
          } catch (error) {
            warn();
            // Hold permanently rejected rows for operator inspection without blocking retries.
            const permanent =
              error instanceof ResourceConflictError ||
              error instanceof ScopeViolationError ||
              error instanceof SyntaxError;
            await request({
              op: "defer",
              eventId: id,
              retryAt: permanent ? Number.MAX_SAFE_INTEGER : Date.now() + retryMs,
            });
            if (!permanent && ++failures >= 3) {
              resumeAt = Date.now() + retryMs;
              return;
            }
          }
        }
      } finally {
        if (delivered.length > 0) {
          await request({ op: "delete", rows: delivered });
        }
      }
    }
  }

  function wake() {
    if (closed || Date.now() < resumeAt) {
      return;
    }
    if (delivery !== undefined) {
      wakeRequested = true;
      return;
    }
    wakeRequested = false;
    delivery = drain()
      .catch(warn)
      .finally(() => {
        delivery = undefined;
        if (wakeRequested) {
          wake();
        }
      });
  }

  const poll = setInterval(wake, retryMs);
  poll.unref();
  wake();
  return {
    /** Resolves after the event is committed to the local queue. */
    async enqueue(event: AuditEvent): Promise<boolean> {
      if (!isChatEvidence(event)) {
        return false;
      }
      checkScope(event, installation.id);
      if (closed) {
        throw new AuditAppendUnavailableError();
      }
      try {
        await request({
          op: "insert",
          eventId: event.id,
          payload: JSON.stringify(event),
          limit: event.actorId === "unresolved" ? unresolvedLimit : capacity,
        });
      } catch (error) {
        throw error instanceof AuditAppendUnavailableError
          ? error
          : new AuditAppendUnavailableError();
      }
      wake();
      return true;
    },
    async close() {
      if (closing !== undefined) {
        return closing;
      }
      closed = true;
      clearInterval(poll);
      closing = (async () => {
        await delivery;
        const current = worker;
        if (current !== undefined) {
          // Queued writes ahead of this request commit before the database closes.
          await request({ op: "close" }, current).catch(() => undefined);
          await current.terminate();
        }
      })();
      return closing;
    },
  };
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

// Operators can inspect delivery metadata or retry a saved event. No payload edits or chat replay.
if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  if (
    (command !== "status" && command !== "retry") ||
    (command === "status" && args.length > 1) ||
    (command === "retry" && (!args[0] || args.length > 2))
  ) {
    throw new Error("Use status [directory] or retry <id> [directory].");
  }
  const dir = args[command === "status" ? 0 : 1] ?? productionDirectory;
  const db = openQueue(dir, command);
  try {
    if (command === "status") {
      const rows = db
        .prepare(
          `SELECT id, installation_id, json_extract(payload, '$.action') AS action, retry_at
           FROM events ORDER BY rowid`,
        )
        .all();
      process.stdout.write(JSON.stringify(rows) + "\n");
    } else if (db.prepare("UPDATE events SET retry_at=0 WHERE id=?").run(args[0]!).changes !== 1) {
      throw new Error("No queued event has this ID.");
    }
  } finally {
    db.close();
  }
}
