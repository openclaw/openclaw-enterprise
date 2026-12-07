import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { Agent, request } from "node:https";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { runtimeAuditReference } from "./runtime-reference.ts";
import { createRuntimeAuditReplaySigner, runtimeAuditReplayVerifier } from "./runtime-replay.ts";
import { createRuntimeCaptureDelivery } from "./capture-delivery.mjs";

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
// Held events wait for an operator. They have their own limit so that refused
// events cannot use the capacity of new events. The oldest held event goes first.
const heldCapacity = 64;
const retryMs = 15_000;
const minRetryAfterMs = 1_000;
const closeFlushMs = 1500;
const maxEventBytes = 4096;

function encodeReference(value) {
  return typeof value === "string" ? runtimeAuditReference(value) : value;
}
function genericReference(value) {
  if (typeof value !== "string") return value;
  const safe = runtimeAuditReference(value);
  return /^[A-Za-z0-9._:@/-]{1,256}$/u.test(safe)
    ? safe
    : `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
}

function encode(event) {
  const generic =
    event.action?.startsWith("agent.") && event.action !== "agent.tool_attempt.authorized";
  const sessionId = encodeReference(event.sessionId);
  // Message lookup needs both the original physical session ID and the original message ID.
  const canLink =
    typeof event.sessionId === "string" &&
    sessionId === event.sessionId &&
    typeof event.messageId === "string" &&
    runtimeAuditReference(event.messageId) === event.messageId;
  const isTurn =
    event.action === "openclaw.runtime.turn.started" ||
    event.action === "openclaw.runtime.turn.completed";
  return JSON.stringify({
    ...event,
    sessionId,
    nativeSessionId: encodeReference(event.nativeSessionId),
    turnId: encodeReference(event.turnId),
    modelCallId: encodeReference(event.modelCallId),
    toolCallId: encodeReference(event.toolCallId),
    attemptId: encodeReference(event.attemptId),
    approvalId: encodeReference(event.approvalId),
    reviewerId: encodeReference(event.reviewerId),
    nativeApprovalId: encodeReference(event.nativeApprovalId),
    transcriptMessageId: encodeReference(event.transcriptMessageId),
    messageId: generic ? encodeReference(event.messageId) : canLink ? event.messageId : undefined,
    ...(generic
      ? {
          sessionId: encodeReference(event.sessionId),
          turnId: encodeReference(event.turnId),
          sessionKey: encodeReference(event.sessionKey),
          channelId: genericReference(event.channelId),
          providerUpdateKind: genericReference(event.providerUpdateKind),
          provider: genericReference(event.provider),
          model: genericReference(event.model),
        }
      : {}),
    ...(isTurn && event.messageLink === "linked" && !canLink
      ? { messageLink: "invalid_reference" }
      : {}),
    eventId: event.eventId ?? randomUUID(),
    occurredAt: event.occurredAt ?? new Date().toISOString(),
  });
}

function post(url, headers, agent, body, signal) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "POST", agent, headers, signal }, (res) => {
      res.on("error", () => {});
      res.resume();
      resolve({
        status: res.statusCode,
        retryAfter: res.headers["retry-after"],
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

function retryDelayMs(status, retryAfter) {
  const header = Array.isArray(retryAfter) ? retryAfter[0] : retryAfter;
  if (status === 429 && typeof header === "string") {
    const trimmed = header.trim();
    if (/^\d+$/u.test(trimmed)) {
      const seconds = Number.parseInt(trimmed, 10);
      return Math.min(retryMs, Math.max(minRetryAfterMs, seconds * 1_000));
    }
  }
  return retryMs;
}

function checkedPath(directory, filename, existingOnly = false) {
  if (!existingOnly) {
    mkdirSync(directory, { mode: 0o700, recursive: true });
  }
  let dir = lstatSync(directory);
  if (
    !existingOnly &&
    dir.isDirectory() &&
    dir.uid === process.getuid() &&
    (dir.mode & 0o077) !== 0
  ) {
    chmodSync(directory, 0o700);
    dir = lstatSync(directory);
  }
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) !== 0) {
    throw new Error("Invalid runtime audit queue directory.");
  }
  const path = join(directory, filename);
  const stat = lstatSync(path, { throwIfNoEntry: existingOnly });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.uid !== dir.uid)) {
    throw new Error("Invalid runtime audit queue file.");
  }
  return path;
}

// A retained queue may be opened by the retry CLI before its first new Gateway.
// SQLite trigger DDL does not accept bound parameters; capacities are module constants.
function protectRetries(db) {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS retry_needs_pending_slot
    BEFORE UPDATE OF held_status ON observations
    WHEN OLD.held_status IS NOT NULL AND NEW.held_status IS NULL AND NOT (
      (SELECT count(*) FROM observations WHERE held_status IS NULL) < ${totalCapacity}
      AND (SELECT count(*) FROM observations WHERE scope = NEW.scope AND held_status IS NULL) < ${scopeCapacity}
    )
    BEGIN
      SELECT RAISE(ABORT, 'The queue is full. The event is still held. Retry when a slot is free.');
    END;
  `);
}

function openQueue(command, directory = defaultPaths.queueDirectory) {
  const path = checkedPath(directory, "observations.sqlite", !!command);
  const db = new DatabaseSync(path, {
    readOnly: command === "status",
    // A manual retry briefly takes the same SQLite write lock as a new event.
    timeout: command ? 1000 : 250,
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
      if (command === "retry") {
        protectRetries(db);
      }
      return db;
    }
    db.exec(`
      PRAGMA journal_mode = WAL;
      -- A commit must not wait for the disk on the Gateway's event loop. The
      -- log keeps commits across a Gateway crash; a node crash can lose the last ones.
      PRAGMA synchronous = NORMAL;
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
      CREATE TABLE IF NOT EXISTS dropped_held (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        count INTEGER NOT NULL
      ) STRICT;
      PRAGMA user_version = 1;
    `);
    protectRetries(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function hasAuditDestination(file = defaultPaths.destinationFile) {
  return existsSync(file);
}

export function readAuditDestination(file = defaultPaths.destinationFile) {
  return hasAuditDestination(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
}

function validateDestination(destination) {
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

export function createAuditSink(paths = defaultPaths, delivery) {
  const destination = readAuditDestination(paths.destinationFile);
  if (!destination) {
    return undefined;
  }
  const ca = readFileSync(paths.caFile);
  const token = readFileSync(paths.tokenFile, "utf8").trim();
  return createAuditDelivery(destination, ca, token, paths.queueDirectory, delivery);
}

export function createAuditDelivery(destination, ca, token, directory, delivery) {
  const { endpoint, source, scope, revisionId } = validateDestination(destination);
  const signReplay = createRuntimeAuditReplaySigner(token);
  const currentVerifier = runtimeAuditReplayVerifier(token);
  const headers = {
    Authorization: "Bearer " + token,
    "Content-Type": "application/json",
    "X-OpenClaw-Runtime-Audit-Source": source,
  };
  const db = openQueue(undefined, directory);
  const agent = new Agent({ ca, keepAlive: true });
  const capture = createRuntimeCaptureDelivery(endpoint, headers, agent, delivery);
  let captureTasks = 0;
  function deferCapture(work) {
    if (closing || captureTasks >= 64) {
      return false;
    }
    captureTasks++;
    setImmediate(() => {
      try {
        if (!closing) work();
      } catch {
        process.emitWarning("Protected runtime audit content could not be observed.");
      } finally {
        captureTasks--;
      }
    }).unref();
    return true;
  }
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
  const dropOldestHeld = db.prepare(`
    DELETE FROM observations WHERE rowid IN (
      SELECT rowid FROM observations WHERE held_status IS NOT NULL ORDER BY rowid
      LIMIT max(0, (SELECT count(*) FROM observations WHERE held_status IS NOT NULL) - ?))
  `);
  const countDropped = db.prepare(`
    INSERT INTO dropped_held (id, count) VALUES (1, ?)
    ON CONFLICT (id) DO UPDATE SET count = count + excluded.count
  `);

  function holdRow(status, row) {
    db.exec("BEGIN IMMEDIATE");
    let dropped;
    try {
      hold.run(status, row.scope, row.rowid, row.body);
      dropped = dropOldestHeld.run(heldCapacity).changes;
      if (dropped) {
        countDropped.run(dropped);
      }
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) {
        db.exec("ROLLBACK");
      }
      throw error;
    }
    process.emitWarning("Runtime audit event held for manual retry (HTTP " + status + ").");
    if (dropped) {
      process.emitWarning(
        "Runtime audit held events exceeded " +
          heldCapacity +
          ". The Gateway dropped the oldest held event. The record is missing.",
      );
    }
  }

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
  const admissionShutdown = new AbortController();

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
      while (!closed) {
        const row = next.get(endpoint.href, JSON.stringify([...deferredScopes.keys()]));
        if (!row) {
          break;
        }
        const delivery = prepareDelivery(row);
        const { status, retryAfter } = delivery.invalid
          ? { status: 400, retryAfter: undefined }
          : await post(
              delivery.url,
              headers,
              agent,
              delivery.body,
              AbortSignal.any([shutdown.signal, AbortSignal.timeout(2000)]),
            );
        if (closed) {
          return;
        }
        if (status !== 204) {
          if (status === 401 || status === 408 || status === 429 || status >= 500) {
            // A refusal for one old revision or credential must not stop delivery for another.
            // Defer 401 so a lost-Secret Pod rollout or grant recovery can still deliver or replay.
            deferredScopes.set(
              `${row.scope}:${row.verifier}`,
              Date.now() + retryDelayMs(status, retryAfter),
            );
            warnDelay();
            continue;
          }
          holdRow(status, row);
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

  function finishClose() {
    closed = true;
    shutdown.abort();
    try {
      agent.destroy();
    } finally {
      db.close();
    }
  }

  // A separate operator process can release a held row while chat is idle.
  const poll = setInterval(() => startDrain(), retryMs);
  poll.unref();
  startDrain();
  function queueEncoded(body) {
    if (closing) {
      process.emitWarning("Runtime audit is closing. The record is missing.");
      return;
    }
    try {
      if (Buffer.byteLength(body) > maxEventBytes) {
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
  }
  return {
    source,
    revisionId,
    captureStatus() {
      return capture.status();
    },
    reportCaptureDrop(count = 1) {
      capture.reportDrop(count);
    },
    emit(event) {
      try {
        queueEncoded(encode(event));
      } catch {
        process.emitWarning(
          "The Gateway could not queue a runtime audit event. The record is missing.",
        );
      }
    },
    capture(event, items) {
      try {
        const body = encode(event);
        const held = capture.prepareHeld(items, false, JSON.parse(body).eventId);
        if (held && !deferCapture(() => capture.submitHeld(JSON.parse(body), held)))
          capture.discardHeld(held);
      } catch {
        capture.reportDrop();
      }
    },
    deferCapture,
    prepareCapture(items, owned = false) {
      return capture.prepareHeld(items, owned);
    },
    discardCapture(prepared) {
      capture.abandonHeld(prepared);
    },
    submitCapture(event, prepared) {
      try {
        capture.submitHeld(JSON.parse(encode(event)), prepared);
      } catch {
        process.emitWarning("Protected runtime audit content could not be observed.");
      }
    },
    emitPrepared(event, prepared) {
      try {
        const body = encode(event);
        queueEncoded(body);
        if (!deferCapture(() => capture.submitHeld(JSON.parse(body), prepared)))
          capture.discardHeld(prepared);
      } catch {
        capture.discardHeld(prepared);
      }
    },
    emitWithContent(event, items) {
      try {
        const body = encode(event);
        queueEncoded(body);
        const held = capture.prepareHeld(items, false, JSON.parse(body).eventId);
        if (held && !deferCapture(() => capture.submitHeld(JSON.parse(body), held)))
          capture.discardHeld(held);
      } catch {
        capture.reportDrop();
      }
    },
    async requireRecord(event, signal) {
      // An admission belongs to this waiting operation. Replaying it from the
      // observation queue cannot release work after the original caller ends.
      if (closing) {
        throw new Error("Runtime audit delivery is closed.");
      }
      const body = encode(event);
      if (Buffer.byteLength(body) > maxEventBytes) {
        throw new Error("Runtime audit event is too large.");
      }
      const signals = [admissionShutdown.signal, AbortSignal.timeout(2000)];
      if (signal) {
        signals.push(signal);
      }
      const delivery = AbortSignal.any(signals);
      delivery.throwIfAborted();
      const { status } = await post(endpoint, headers, agent, body, delivery);
      delivery.throwIfAborted();
      if (status !== 204) {
        throw new Error("The control plane did not acknowledge the runtime audit event.");
      }
    },
    close() {
      if (closePromise) {
        return closePromise;
      }
      closing = true;
      admissionShutdown.abort();
      // Stop waiting admissions immediately while queued observations get a bounded flush.
      clearInterval(poll);
      clearTimeout(retryTimer);
      retryTimer = undefined;
      const pending = activeDrain;
      closePromise = (async () => {
        const timeout = setTimeout(() => {
          closed = true;
          shutdown.abort();
        }, closeFlushMs);
        timeout.unref();
        try {
          await Promise.allSettled([pending ?? Promise.resolve(), capture.close(closeFlushMs)]);
        } finally {
          clearTimeout(timeout);
          finishClose();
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
  const { endpoint, scope } = validateDestination(
    JSON.parse(readFileSync(defaultPaths.destinationFile, "utf8")),
  );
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
  let droppedHeld = 0;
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
    if (
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dropped_held'").get()
    ) {
      droppedHeld = db.prepare("SELECT count FROM dropped_held WHERE id = 1").get()?.count ?? 0;
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) {
      db.exec("ROLLBACK");
    }
    throw error;
  }
  process.stdout.write(JSON.stringify({ ...counts, held, droppedHeld }) + "\n");
}

if (import.meta.main) {
  manageQueue(process.argv.slice(2));
}
