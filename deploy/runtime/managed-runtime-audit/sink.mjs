import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { request } from "node:https";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { runtimeAuditReference } from "./runtime-reference.ts";
import { createRuntimeAuditReplaySigner, runtimeAuditReplayVerifier } from "./runtime-replay.ts";

const auditPath = "/internal/runtime-audit";
const defaultPaths = {
  destinationFile: "/etc/openclaw-runtime-audit/destination.json",
  caFile: "/etc/openclaw-runtime-audit/ca.pem",
  tokenFile: "/var/run/openclaw-runtime-audit/token",
  // "state" is on the Agent's private Gateway volume and survives Pod replacement.
  queueDirectory: "/home/node/.openclaw/state/pending-runtime-audit",
};
const scopeCapacity = 256;
// Keep room for a new revision when its predecessor has a full backlog.
const totalCapacity = 2 * scopeCapacity;
const maxHeld = 64;
const retryMs = 15_000;
const closeFlushMs = 1500;

function encode(event) {
  const sessionId = event.sessionId && runtimeAuditReference(event.sessionId);
  // Message lookup needs both the original physical session ID and the original message ID.
  const canLink =
    sessionId === event.sessionId &&
    event.messageId &&
    runtimeAuditReference(event.messageId) === event.messageId;
  const isTurn =
    event.action === "openclaw.runtime.turn.started" ||
    event.action === "openclaw.runtime.turn.completed";
  return JSON.stringify({
    ...event,
    sessionId,
    turnId: event.turnId && runtimeAuditReference(event.turnId),
    modelCallId: event.modelCallId && runtimeAuditReference(event.modelCallId),
    messageId: canLink ? event.messageId : undefined,
    ...(isTurn && event.messageLink === "linked" && !canLink
      ? { messageLink: "invalid_reference" }
      : {}),
    eventId: event.eventId ?? randomUUID(),
    occurredAt: event.occurredAt ?? new Date().toISOString(),
  });
}

function post(url, headers, ca, body, signal) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "POST", ca, headers, signal }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.end(body);
  });
}

function openQueue(command, directory = defaultPaths.queueDirectory) {
  if (!command) {
    mkdirSync(directory, { mode: 0o700, recursive: true });
  }
  let dir = lstatSync(directory);
  if (!command && dir.isDirectory() && dir.uid === process.getuid() && (dir.mode & 0o077) !== 0) {
    chmodSync(directory, 0o700);
    dir = lstatSync(directory);
  }
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) !== 0) {
    throw new Error("Invalid runtime audit queue directory.");
  }
  const path = join(directory, "observations.sqlite");
  const stat = lstatSync(path, { throwIfNoEntry: !!command });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.uid !== dir.uid)) {
    throw new Error("Invalid runtime audit queue file.");
  }
  const db = new DatabaseSync(path, {
    readOnly: command === "status",
    // A manual retry briefly takes the same SQLite write lock as a new event.
    timeout: command ? 1000 : 25,
  });
  try {
    const version = db.prepare("PRAGMA user_version").get().user_version;
    const hasTable = !!db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'observations'")
      .get();
    if ((hasTable && version !== 1) || (!hasTable && (command || version !== 0))) {
      throw new Error("Unsupported runtime audit queue format. Signed observations are required.");
    }
    if (command) {
      return db;
    }
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA max_page_count = 1024;
      CREATE TABLE IF NOT EXISTS observations (
        scope TEXT NOT NULL,
        revision_id TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('openclaw', 'codex')),
        endpoint TEXT NOT NULL,
        body TEXT NOT NULL CHECK(length(CAST(body AS BLOB)) <= 4096),
        verifier TEXT NOT NULL CHECK(length(verifier) = 43),
        signature TEXT NOT NULL CHECK(length(signature) = 86),
        held_status INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS by_scope ON observations(scope, held_status);
      PRAGMA user_version = 1;
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function readDestination(file = defaultPaths.destinationFile) {
  const destination = JSON.parse(readFileSync(file, "utf8"));
  const url = new URL(destination.url);
  const source = destination.source;
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== auditPath ||
    typeof destination.revisionId !== "string" ||
    !destination.revisionId ||
    (source !== "openclaw" && source !== "codex")
  ) {
    throw new Error("Invalid runtime audit destination.");
  }
  // The original revision and destination remain part of each signed observation.
  const scope = createHash("sha256")
    .update(JSON.stringify([source, url.href, destination.revisionId]))
    .digest("hex");
  return {
    endpoint: new URL(auditPath, url.origin),
    source,
    scope,
    revisionId: destination.revisionId,
  };
}

export function createAuditSink(paths = defaultPaths) {
  if (!existsSync(paths.destinationFile)) {
    return undefined;
  }
  const { endpoint, source, scope, revisionId } = readDestination(paths.destinationFile);
  const ca = readFileSync(paths.caFile);
  const token = readFileSync(paths.tokenFile, "utf8").trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error("Invalid runtime audit credential.");
  }
  const signReplay = createRuntimeAuditReplaySigner(token);
  const currentVerifier = runtimeAuditReplayVerifier(token);
  const headers = {
    Authorization: "Bearer " + token,
    "Content-Type": "application/json",
    "X-OpenClaw-Runtime-Audit-Source": source,
  };
  const db = openQueue(undefined, paths.queueDirectory);
  const enqueue = db.prepare(`
    INSERT INTO observations(scope, revision_id, source, endpoint, body, verifier, signature)
    SELECT ?, ?, ?, ?, ?, ?, ?
    WHERE (SELECT count(*) FROM observations WHERE held_status IS NULL) < ?
      AND (SELECT count(*) FROM observations WHERE scope = ? AND held_status IS NULL) < ?
  `);
  const next = db.prepare(
    `SELECT rowid, scope, revision_id, source, endpoint, body, verifier, signature
     FROM observations WHERE endpoint = ? AND held_status IS NULL
       AND (scope || ':' || verifier) NOT IN (SELECT value FROM json_each(?))
     ORDER BY rowid LIMIT 1`,
  );
  const remove = db.prepare("DELETE FROM observations WHERE scope = ? AND rowid = ? AND body = ?");
  const hold = db.prepare(
    "UPDATE observations SET held_status = ? WHERE scope = ? AND rowid = ? AND body = ?",
  );
  const pruneHeld = db.prepare(`
    DELETE FROM observations
    WHERE rowid IN (
      SELECT rowid FROM observations
      WHERE held_status IS NOT NULL
      ORDER BY rowid DESC
      LIMIT -1 OFFSET ?
    )
  `);
  if (db.prepare("SELECT 1 FROM observations WHERE endpoint <> ? LIMIT 1").get(endpoint.href)) {
    process.emitWarning(
      "The runtime audit queue retains events for a different destination. They were not sent.",
    );
  }
  let sending = false;
  let closing = false;
  let closed = false;
  let deliveryDelayed = false;
  let retryTimer;
  let globalRetryAt = 0;
  let activeDrain;
  let closePromise;
  const deferredScopes = new Map();
  const shutdown = new AbortController();

  function holdRow(status, row) {
    db.exec("BEGIN IMMEDIATE");
    try {
      hold.run(status, row.scope, row.rowid, row.body);
      pruneHeld.run(maxHeld);
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) {
        db.exec("ROLLBACK");
      }
      throw error;
    }
  }

  function warnDelay() {
    if (!deliveryDelayed) {
      process.emitWarning("Runtime audit delivery is delayed. The Gateway will retry.");
      deliveryDelayed = true;
    }
  }

  function scheduleRetry() {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    const times = globalRetryAt > Date.now() ? [globalRetryAt] : [...deferredScopes.values()];
    if (!closing && times.length) {
      retryTimer = setTimeout(
        () => {
          retryTimer = undefined;
          startDrain();
        },
        Math.max(0, Math.min(...times) - Date.now()),
      );
      retryTimer.unref();
    }
  }

  function prepareDelivery(row) {
    if (row.scope === scope && row.verifier === currentVerifier) {
      if (
        row.revision_id !== revisionId ||
        row.source !== source ||
        row.endpoint !== endpoint.href
      ) {
        return { invalid: true };
      }
      return { url: endpoint, body: row.body };
    }
    const body = JSON.stringify({
      version: 1,
      revisionId: row.revision_id,
      source: row.source,
      endpoint: row.endpoint,
      body: row.body,
      verifier: row.verifier,
      signature: row.signature,
    });
    if (Buffer.byteLength(body) > 16_384) {
      return { invalid: true };
    }
    return { url: new URL(endpoint.href + "/replay"), body };
  }

  async function drain() {
    const now = Date.now();
    globalRetryAt = 0;
    for (const [deferred, until] of deferredScopes) {
      if (until <= now) {
        deferredScopes.delete(deferred);
      }
    }
    sending = true;
    try {
      for (
        let row = next.get(endpoint.href, JSON.stringify([...deferredScopes.keys()]));
        row && !closed;
        row = next.get(endpoint.href, JSON.stringify([...deferredScopes.keys()]))
      ) {
        const delivery = prepareDelivery(row);
        if (delivery.invalid) {
          holdRow(400, row);
          process.emitWarning("Runtime audit event held for manual retry (HTTP 400).");
          continue;
        }
        const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(2000)]);
        const status = await post(delivery.url, headers, ca, delivery.body, signal);
        if (closed) {
          return;
        }
        if (status !== 204) {
          if (status === 401 || status === 408 || status === 429 || status >= 500) {
            // A refusal for one old revision or credential must not stop delivery for another.
            // Defer 401 so a lost-Secret Pod rollout or grant recovery can still deliver or replay.
            deferredScopes.set(`${row.scope}:${row.verifier}`, Date.now() + retryMs);
            warnDelay();
            continue;
          }
          holdRow(status, row);
          process.emitWarning("Runtime audit event held for manual retry (HTTP " + status + ").");
          continue;
        }
        // Only a 204 confirms the original observation was committed.
        remove.run(row.scope, row.rowid, row.body);
        if (deferredScopes.size === 0) {
          deliveryDelayed = false;
        }
      }
    } catch {
      if (!closed) {
        globalRetryAt = Date.now() + retryMs;
        warnDelay();
      }
    } finally {
      sending = false;
      activeDrain = undefined;
      scheduleRetry();
    }
  }

  function startDrain() {
    if (sending || closing) {
      return;
    }
    if (globalRetryAt > Date.now()) {
      scheduleRetry();
      return;
    }
    const run = drain();
    if (sending) {
      activeDrain = run;
    }
  }

  // A separate operator process can release a held row while chat is idle.
  const poll = setInterval(() => startDrain(), retryMs);
  poll.unref();
  startDrain();
  return {
    source,
    emit(event) {
      if (closing) {
        return;
      }
      try {
        const body = encode(event);
        if (Buffer.byteLength(body) > 4096) {
          throw new Error("Runtime audit observation exceeds the queue limit.");
        }
        const { verifier, signature } = signReplay({
          revisionId,
          source,
          endpoint: endpoint.href,
          body,
        });
        if (
          enqueue.run(
            scope,
            revisionId,
            source,
            endpoint.href,
            body,
            verifier,
            signature,
            totalCapacity,
            scope,
            scopeCapacity,
          ).changes === 1
        ) {
          startDrain();
          return;
        }
      } catch {
        // A storage error must not interrupt the turn that produced the observation.
      }
      process.emitWarning(
        "The Gateway could not queue a runtime audit event. The record is missing.",
      );
    },
    close() {
      if (closePromise) {
        return closePromise;
      }
      closing = true;
      clearInterval(poll);
      clearTimeout(retryTimer);
      retryTimer = undefined;
      const pending = activeDrain;
      if (!pending) {
        closed = true;
        shutdown.abort();
        db.close();
        closePromise = Promise.resolve();
        return closePromise;
      }
      closePromise = (async () => {
        const timeout = setTimeout(() => {
          closed = true;
          shutdown.abort();
        }, closeFlushMs);
        timeout.unref();
        try {
          await pending;
        } finally {
          clearTimeout(timeout);
          closed = true;
          shutdown.abort();
          db.close();
        }
      })();
      return closePromise;
    },
  };
}

// Pod operators may release an existing record. They cannot supply a body, token or destination.
function manageQueue([command, eventId, ...extra]) {
  if (
    extra.length ||
    !((command === "status" && eventId === undefined) || (command === "retry" && eventId))
  ) {
    throw new Error("Use status or retry <eventId>.");
  }
  const { endpoint, scope } = readDestination();
  using db = openQueue(command);
  if (command === "retry") {
    db.exec("BEGIN IMMEDIATE");
    try {
      const rows = db
        .prepare(
          "SELECT rowid FROM observations WHERE endpoint = ? AND held_status IS NOT NULL AND json_extract(body, '$.eventId') = ?",
        )
        .all(endpoint.href, eventId);
      if (rows.length !== 1) {
        throw new Error("No unique held record for this Gateway.");
      }
      db.prepare("UPDATE observations SET held_status = NULL WHERE rowid = ?").run(rows[0].rowid);
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) {
        db.exec("ROLLBACK");
      }
      throw error;
    }
    return;
  }
  db.exec("BEGIN");
  let counts;
  let held;
  try {
    counts = db
      .prepare(
        `
      SELECT count(*) FILTER (WHERE scope = ? AND held_status IS NULL) AS pending,
             count(*) FILTER (WHERE scope <> ?) AS otherScope FROM observations
    `,
      )
      .get(scope, scope);
    held = db
      .prepare(
        `
      SELECT json_extract(body, '$.eventId') AS eventId, held_status AS status
      FROM observations WHERE held_status IS NOT NULL ORDER BY rowid
    `,
      )
      .all();
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) {
      db.exec("ROLLBACK");
    }
    throw error;
  }
  process.stdout.write(JSON.stringify({ ...counts, held }) + "\n");
}

if (import.meta.main) {
  manageQueue(process.argv.slice(2));
}
