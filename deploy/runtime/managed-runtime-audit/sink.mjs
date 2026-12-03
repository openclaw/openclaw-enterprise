import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
// Held events wait for an operator. They have their own limit so that refused
// events cannot use the capacity of new events. The oldest held event goes first.
const heldCapacity = 64;
const retryMs = 15_000;
const closeFlushMs = 1500;
const maxEventBytes = 4096;
const queuedReviewStatus =
  "CASE WHEN json_valid(body) THEN json_extract(body, '$.reviewStatus') END";
const maxUnboundReviewsPerCall = 8;
// An attempt or review ID belongs to one OpenClaw run. The longest run timer
// (the "no timeout" setting) ends after 24.8 days, so no run can reuse an ID
// after this time. Remove older tool audit rows at first use and every hour.
const toolStoreRetentionSeconds = 30 * 86_400;
const toolStorePruneMs = 3_600_000;
// A full attempt file removes this many of its oldest rows and tries again.
const nativeAttemptEvictionRows = 8192;
const sqliteFull = 13;

// The scope expression is always SQL owned here (a bound parameter or the row being retried).
function hasQueueSpace(scope) {
  return `(SELECT count(*) FROM observations WHERE held_status IS NULL) < ${totalCapacity}
    AND (SELECT count(*) FROM observations WHERE scope = ${scope} AND held_status IS NULL) < ${scopeCapacity}`;
}

function unixNow() {
  return Math.floor(Date.now() / 1000);
}

// Run fn at most once per toolStorePruneMs, starting with the first call.
function pruneSchedule(fn) {
  let next = 0;
  return () => {
    if (Date.now() >= next) {
      next = Date.now() + toolStorePruneMs;
      fn(unixNow() - toolStoreRetentionSeconds);
    }
  };
}

function encode(event, projectedReview = false) {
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
    toolCallId: event.toolCallId && runtimeAuditReference(event.toolCallId),
    attemptId: event.attemptId && runtimeAuditReference(event.attemptId),
    approvalId:
      projectedReview && /^sha256:[a-f0-9]{64}$/u.test(event.approvalId)
        ? event.approvalId
        : event.approvalId && runtimeAuditReference(event.approvalId),
    reviewerId: event.reviewerId && runtimeAuditReference(event.reviewerId),
    nativeApprovalId: event.nativeApprovalId && runtimeAuditReference(event.nativeApprovalId),
    transcriptMessageId:
      event.transcriptMessageId && runtimeAuditReference(event.transcriptMessageId),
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
function protectRetries(db) {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS retry_needs_pending_slot
    BEFORE UPDATE OF held_status ON observations
    WHEN OLD.held_status IS NOT NULL AND NEW.held_status IS NULL AND NOT (${hasQueueSpace("NEW.scope")})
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
      CREATE INDEX IF NOT EXISTS delivery_priority
        ON observations(endpoint, held_status, ((${queuedReviewStatus}) IS 'conflict') DESC);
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

function openToolStore(directory, filename, pages) {
  const db = new DatabaseSync(checkedPath(directory ?? defaultPaths.queueDirectory, filename), {
    timeout: 250,
  });
  try {
    db.exec(`
      PRAGMA page_size = 4096;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA max_page_count = ${pages};
    `);
    if (
      db.prepare("PRAGMA page_size").get().page_size !== 4096 ||
      db.prepare("PRAGMA max_page_count").get().max_page_count !== pages
    ) {
      throw new Error("Invalid tool audit storage size.");
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Keep admission decisions separate from the observation queue. Successful
// delivery removes a queue entry, but must never allow reuse of its attempt ID.
function openNativeAttempts(directory) {
  const db = openToolStore(directory, "native-attempts.sqlite", 16384);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS native_attempts (
        revision_id TEXT NOT NULL,
        attempt_hash BLOB NOT NULL,
        tool_name TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('pending', 'admitted', 'refused', 'started', 'completed')),
        at INTEGER NOT NULL DEFAULT (unixepoch()),
        PRIMARY KEY (revision_id, attempt_hash)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS native_attempts_by_age ON native_attempts(at);
    `);
    // A dedicated worker can report an attempt without calling the Gateway hook.
    // Never treat a known refused or pending attempt as a new worker observation.
    const claim = db.prepare(`
      INSERT INTO native_attempts (revision_id, attempt_hash, tool_name, phase, at)
        VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (revision_id, attempt_hash) DO UPDATE SET phase = excluded.phase, at = excluded.at
      WHERE native_attempts.tool_name = excluded.tool_name
        AND ((native_attempts.phase = 'admitted' AND excluded.phase IN ('started', 'completed'))
          OR (native_attempts.phase = 'started' AND excluded.phase = 'completed'))
    `);
    const finish = db.prepare(`
      UPDATE native_attempts SET phase = ?, at = ?
      WHERE revision_id = ? AND attempt_hash = ? AND tool_name = ? AND phase = 'pending'
    `);
    const expire = db.prepare("DELETE FROM native_attempts WHERE at < ?");
    const prune = pruneSchedule((before) => expire.run(before));
    // Remove the oldest rows of one phase group. A pending row is an admission
    // in progress; only the age limit removes it.
    const evict = (phases) =>
      db.prepare(`
        DELETE FROM native_attempts WHERE (revision_id, attempt_hash) IN (
          SELECT revision_id, attempt_hash FROM native_attempts
          WHERE phase IN (${phases}) ORDER BY at LIMIT ${nativeAttemptEvictionRows})
      `);
    const evictFinished = evict("'completed', 'refused'");
    const evictUnfinished = evict("'admitted', 'started'");
    return {
      transition(revisionId, key, name, phase) {
        prune();
        const hash = createHash("sha256").update(key).digest();
        const write = () =>
          phase === "admitted" || phase === "refused"
            ? finish.run(phase, unixNow(), revisionId, hash, name)
            : claim.run(revisionId, hash, name, phase, unixNow());
        let result;
        try {
          result = write();
        } catch (error) {
          // A full file keeps the newest attempts and continues. This
          // shortens the replay window instead of refusing every tool call.
          if (
            error?.errcode !== sqliteFull ||
            (!evictFinished.run().changes && !evictUnfinished.run().changes)
          ) {
            throw error;
          }
          process.emitWarning(
            "Native tool audit storage is full. The Gateway removed the oldest attempt IDs.",
          );
          result = write();
        }
        return result.changes === 1;
      },
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

// The main review database can run out of pages while processing an event.
// Reserve a signed, metadata-only revocation before a link can leave the
// Gateway. A failed decision with no earlier link needs only a tombstone.
function disabledReviewPath(directory, revisionId) {
  return join(
    directory ?? defaultPaths.queueDirectory,
    "review-disabled-" + createHash("sha256").update(revisionId).digest("hex"),
  );
}

function openReviewGuard(directory) {
  const db = openToolStore(directory, "review-guard.sqlite", 4096);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS review_guard (
        revision_id TEXT NOT NULL,
        review_hash BLOB NOT NULL,
        endpoint TEXT,
        revocation TEXT,
        blocked INTEGER NOT NULL DEFAULT 0,
        sent INTEGER NOT NULL DEFAULT 0,
        at INTEGER NOT NULL DEFAULT (unixepoch()),
        PRIMARY KEY (revision_id, review_hash)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS pending_guard_revocations
        ON review_guard(endpoint, revision_id, review_hash)
        WHERE blocked=1 AND sent=0 AND revocation IS NOT NULL;
      CREATE TABLE IF NOT EXISTS review_guard_revisions (
        revision_id TEXT PRIMARY KEY,
        disabled INTEGER NOT NULL DEFAULT 0
      ) STRICT, WITHOUT ROWID;
    `);
    const register = db.prepare(
      "INSERT OR IGNORE INTO review_guard_revisions(revision_id) VALUES (?)",
    );
    const disable = db.prepare("UPDATE review_guard_revisions SET disabled=1 WHERE revision_id=?");
    const activeRevisions = db.prepare(
      "SELECT revision_id FROM review_guard_revisions WHERE disabled=0",
    );
    const check = db.prepare(`
      SELECT r.disabled, g.blocked, g.revocation IS NOT NULL AS reserved
      FROM review_guard_revisions r
      LEFT JOIN review_guard g ON g.revision_id=r.revision_id AND g.review_hash=?
      WHERE r.revision_id=?
    `);
    const snapshot = db.prepare(
      "SELECT revocation,blocked FROM review_guard WHERE revision_id=? AND review_hash=?",
    );
    const registered = db.prepare(
      "SELECT disabled FROM review_guard_revisions WHERE revision_id=?",
    );
    const claim = db.prepare(`
      INSERT INTO review_guard (revision_id,review_hash,endpoint,revocation)
      VALUES (?,?,?,?) ON CONFLICT (revision_id,review_hash) DO NOTHING
    `);
    const poison = db.prepare(`
      INSERT INTO review_guard (revision_id,review_hash,blocked) VALUES (?,?,1)
      ON CONFLICT (revision_id,review_hash) DO UPDATE SET blocked=1,
        revocation=CASE WHEN review_guard.blocked=0 AND ? IS NOT NULL THEN ? ELSE review_guard.revocation END
    `);
    const pendingFrom = (inclusive) =>
      db.prepare(`
      SELECT revision_id,review_hash,revocation FROM review_guard
        WHERE blocked=1 AND sent=0 AND revocation IS NOT NULL AND endpoint=$endpoint
          AND revision_id ${inclusive ? ">=" : ">"} $after
          AND revision_id NOT IN (SELECT value FROM json_each($blocked))
      UNION ALL
      SELECT g.revision_id, g.review_hash, g.revocation FROM review_guard_revisions AS r
        CROSS JOIN review_guard AS g ON g.revision_id=r.revision_id
        WHERE r.disabled=1 AND g.blocked=0 AND g.sent=0 AND g.revocation IS NOT NULL
          AND g.endpoint=$endpoint AND r.revision_id ${inclusive ? ">=" : ">"} $after
          AND r.revision_id NOT IN (SELECT value FROM json_each($blocked))
      ORDER BY revision_id,review_hash LIMIT 1
    `);
    const startup = pendingFrom(true);
    const pending = pendingFrom(false);
    let firstBatch = true;
    let lastRevision = "";
    const sent = db.prepare("UPDATE review_guard SET sent=1 WHERE revision_id=? AND review_hash=?");
    // Keep every revocation that still has to reach OCC.
    const expire = db.prepare(`
      DELETE FROM review_guard WHERE at < ? AND NOT (sent=0 AND revocation IS NOT NULL
        AND (blocked=1 OR revision_id IN
          (SELECT revision_id FROM review_guard_revisions WHERE disabled=1)))
    `);
    const prune = pruneSchedule((before) => expire.run(before));
    return {
      register(revisionId) {
        prune();
        register.run(revisionId);
        if (!registered.get(revisionId)) {
          throw new Error("Review guard registration failed.");
        }
        lastRevision = revisionId;
      },
      refreshDisabled() {
        // A writer may have placed only the filesystem marker when this
        // file was unavailable. A successor also honors markers for old revisions.
        for (const { revision_id } of activeRevisions.all()) {
          if (lstatSync(disabledReviewPath(directory, revision_id), { throwIfNoEntry: false })) {
            disable.run(revision_id);
          }
        }
      },
      isDisabled(revisionId) {
        return registered.get(revisionId)?.disabled === 1;
      },
      disable(revisionId) {
        if (!disable.run(revisionId).changes) {
          throw new Error("Missing revision guard.");
        }
      },
      blocked(revisionId, hash) {
        const row = check.get(hash, revisionId);
        return !row || !!(row.disabled || row.blocked);
      },
      canLink(revisionId, hash) {
        const row = check.get(hash, revisionId);
        return !!row?.reserved && !row.disabled && !row.blocked;
      },
      reserve(revisionId, hash, row) {
        prune();
        claim.run(revisionId, hash, row.endpoint, JSON.stringify(row));
        if (!this.canLink(revisionId, hash)) {
          throw new Error("A failed review must remain unavailable.");
        }
      },
      poison(revisionId, hash, refresh) {
        const saved = snapshot.get(revisionId, hash);
        const updated = saved?.revocation && !saved.blocked ? refresh(saved.revocation) : null;
        if (!poison.run(revisionId, hash, updated, updated).changes) {
          throw new Error("Cannot retain the failed review.");
        }
      },
      transfer(endpoint, enqueue) {
        // Try each revision before returning to the same backlog. A full
        // revision gets one refusal per batch, even immediately after restart.
        // Start with the current revision after a restart. Carry the cursor
        // across polls so more than 16 revisions can make progress.
        const blocked = [];
        for (let i = 0; i < 16; ++i) {
          const params = { endpoint, after: lastRevision, blocked: JSON.stringify(blocked) };
          const statement = firstBatch ? startup : pending;
          firstBatch = false;
          const item =
            statement.get(params) ??
            (lastRevision ? pending.get({ ...params, after: "" }) : undefined);
          if (!item) {
            return { blocked: blocked.length > 0, remaining: blocked.length > 0 };
          }
          lastRevision = item.revision_id;
          if (enqueue(JSON.parse(item.revocation))) {
            sent.run(item.revision_id, item.review_hash);
          } else {
            blocked.push(item.revision_id);
          }
        }
        return { blocked: blocked.length > 0, remaining: true };
      },
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

// Transcript candidates can outnumber verified reviews. A separate budget
// prevents unconfirmed candidates from filling the native admission store.
function openReviewLinks(directory, currentScope = "") {
  const db = openToolStore(directory, "review-links.sqlite", 4096);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS review_links (
        revision_id TEXT NOT NULL,
        review_hash BLOB NOT NULL,
        metadata TEXT NOT NULL CHECK (json_valid(metadata)),
        at INTEGER NOT NULL DEFAULT (unixepoch()),
        PRIMARY KEY (revision_id, review_hash)
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS review_outbox (
        scope TEXT NOT NULL,
        revision_id TEXT NOT NULL,
        review_hash BLOB NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('openclaw', 'codex')),
        endpoint TEXT NOT NULL,
        body TEXT NOT NULL CHECK (length(CAST(body AS BLOB)) <= 4096),
        verifier TEXT NOT NULL CHECK (length(verifier) = 43),
        signature TEXT NOT NULL CHECK (length(signature) = 86)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS pending_review_endpoint ON review_outbox(endpoint);
      CREATE INDEX IF NOT EXISTS pending_review_endpoint_scope ON review_outbox(endpoint, scope);
      CREATE INDEX IF NOT EXISTS pending_review_identity ON review_outbox(revision_id, review_hash);
      CREATE TABLE IF NOT EXISTS unbound_reviews (
        revision_id TEXT NOT NULL,
        review_hash BLOB NOT NULL,
        call_hash BLOB NOT NULL,
        approval_id TEXT NOT NULL,
        at INTEGER NOT NULL DEFAULT (unixepoch()),
        PRIMARY KEY (revision_id, review_hash)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS pending_review_call ON unbound_reviews(revision_id, call_hash);
    `);
    const get = db.prepare(
      "SELECT metadata FROM review_links WHERE revision_id=? AND review_hash=?",
    );
    const upsert = db.prepare(`
      INSERT INTO review_links (revision_id, review_hash, metadata, at) VALUES (?, ?, ?, ?)
      ON CONFLICT (revision_id, review_hash) DO UPDATE SET metadata=excluded.metadata, at=excluded.at
    `);
    // Signed updates that have not left this file and decisions waiting for
    // a tool start keep their review state.
    const expireUnbound = db.prepare("DELETE FROM unbound_reviews WHERE at < ?");
    const expireLinks = db.prepare(`
      DELETE FROM review_links AS l WHERE at < ?
        AND NOT EXISTS (SELECT 1 FROM review_outbox AS o
          WHERE o.revision_id = l.revision_id AND o.review_hash = l.review_hash)
        AND NOT EXISTS (SELECT 1 FROM unbound_reviews AS u
          WHERE u.revision_id = l.revision_id AND u.review_hash = l.review_hash)
    `);
    const prune = pruneSchedule((before) => {
      expireUnbound.run(before);
      expireLinks.run(before);
    });
    const add = db.prepare(`
      INSERT INTO review_outbox
        (scope, revision_id, review_hash, source, endpoint, body, verifier, signature)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const retract = db.prepare(`
      DELETE FROM review_outbox WHERE revision_id = ? AND review_hash = ?
        AND json_extract(body, '$.action') = 'openclaw.runtime.tool_content.linked'
        AND json_extract(body, '$.reviewStatus') <> 'conflict'
    `);
    const nextFrom = (inclusive) =>
      db.prepare(`
      SELECT rowid, scope, revision_id, review_hash, source, endpoint, body, verifier, signature
      FROM review_outbox
      WHERE endpoint = $endpoint
        AND scope ${inclusive ? ">=" : ">"} $after
        AND scope NOT IN (SELECT value FROM json_each($blocked))
      ORDER BY scope, rowid LIMIT 1
    `);
    const startup = nextFrom(true);
    const pending = nextFrom(false);
    const hasPending = db.prepare("SELECT 1 FROM review_outbox WHERE endpoint = ? LIMIT 1");
    let firstBatch = true;
    let lastScope = currentScope;
    const remove = db.prepare("DELETE FROM review_outbox WHERE rowid=?");
    const unbound = db.prepare(
      "SELECT approval_id FROM unbound_reviews WHERE revision_id=? AND call_hash=?",
    );
    const storeUnbound = db.prepare(`
      INSERT INTO unbound_reviews (revision_id, review_hash, call_hash, approval_id)
      VALUES (?, ?, ?, ?)
    `);
    const forgetUnbound = db.prepare(
      "DELETE FROM unbound_reviews WHERE revision_id=? AND review_hash=?",
    );
    function transaction(work) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = work();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        if (db.isTransaction) {
          db.exec("ROLLBACK");
        }
        throw error;
      }
    }
    return {
      isCurrentLink(revisionId, hash, eventId) {
        const saved = get.get(revisionId, hash)?.metadata;
        const state = saved ? JSON.parse(saved) : undefined;
        return !state?.ambiguous && state?.delivery?.eventId === eventId;
      },
      pendingReviewIds(revisionId, callKey) {
        const callHash = createHash("sha256").update(callKey).digest();
        return unbound.all(revisionId, callHash).map((row) => row.approval_id);
      },
      update(revisionId, hash, fold, eventsFor, signed, trusted, guard, disabled) {
        // A verified decision and its pending link must survive or fail
        // together. Candidate metadata alone never enters the outbox.
        return transaction(() => {
          prune();
          const saved = get.get(revisionId, hash)?.metadata;
          const state = saved ? JSON.parse(saved) : {};
          const unavailable = disabled || guard.blocked(revisionId, hash);
          if (unavailable) {
            state.ambiguous = true;
          }
          if (fold(state) === false) {
            return false;
          }
          // Only a trusted verdict can name a pending review. A transcript
          // cannot create an approval ID for a later tool start to publish.
          if (state.toolName) {
            forgetUnbound.run(revisionId, hash);
          } else if (trusted) {
            const callHash = createHash("sha256").update(trusted.callKey).digest();
            const rows = unbound.all(revisionId, callHash);
            if (!rows.some((row) => row.approval_id === trusted.approvalId)) {
              if (rows.length >= maxUnboundReviewsPerCall) {
                state.ambiguous = true;
              } else {
                storeUnbound.run(revisionId, hash, callHash, trusted.approvalId);
              }
            }
          }
          const seen = new Set(state.stagedIds);
          let added = false;
          for (const event of eventsFor(state)) {
            if (!event.eventId || !event.occurredAt) {
              throw new Error("A review delivery needs a stable ID and timestamp.");
            }
            if (seen.has(event.eventId)) {
              continue;
            }
            if (
              event.action === "openclaw.runtime.tool_content.linked" &&
              unavailable &&
              (event.reviewStatus !== "conflict" || guard)
            ) {
              // When the guard is available it supplies the revocation independently.
              // Never send a new link or a second conflict event for this lost history.
              retract.run(revisionId, hash);
              continue;
            }
            if (event.reviewStatus && event.reviewStatus !== "conflict") {
              guard.reserve(
                revisionId,
                hash,
                signed({
                  ...event,
                  reviewStatus: "conflict",
                  eventId: randomUUID(),
                  occurredAt: new Date().toISOString(),
                }),
              );
            }
            if (event.reviewStatus === "conflict") {
              // If the old link has not left this file, do not publish it
              // while waiting for the conflict marker behind it.
              retract.run(revisionId, hash);
            }
            const row = signed(event);
            add.run(
              row.scope,
              revisionId,
              hash,
              row.source,
              row.endpoint,
              row.body,
              row.verifier,
              row.signature,
            );
            seen.add(event.eventId);
            added = true;
          }
          if (added) {
            state.stagedIds = [...seen];
          }
          const encoded = JSON.stringify(state);
          if (saved !== encoded) {
            upsert.run(revisionId, hash, encoded, unixNow());
          }
          return added;
        });
      },
      transfer(endpoint, enqueue) {
        // One batch bounds synchronous work. Rotate scopes across polls so
        // more than 16 blocked predecessors cannot starve the live revision.
        // Never hold a lock across HTTP.
        return transaction(() => {
          const blocked = [];
          for (let i = 0; i < 16; ++i) {
            const params = { endpoint, after: lastScope, blocked: JSON.stringify(blocked) };
            const statement = firstBatch ? startup : pending;
            firstBatch = false;
            const row =
              statement.get(params) ??
              (lastScope ? pending.get({ ...params, after: "" }) : undefined);
            if (!row) {
              return { blocked: blocked.length > 0, remaining: blocked.length > 0 };
            }
            lastScope = row.scope;
            if (!enqueue(row)) {
              blocked.push(row.scope);
              continue;
            }
            remove.run(row.rowid);
          }
          return { blocked: blocked.length > 0, remaining: !!hasPending.get(endpoint) };
        });
      },
      close: () => db.close(),
    };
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

export function createAuditSink(paths = defaultPaths) {
  const destination = readAuditDestination(paths.destinationFile);
  if (!destination) {
    return undefined;
  }
  const ca = readFileSync(paths.caFile);
  const token = readFileSync(paths.tokenFile, "utf8").trim();
  return createAuditDelivery(destination, ca, token, paths.queueDirectory);
}

export function createAuditDelivery(destination, ca, token, directory) {
  const { endpoint, source, scope, revisionId } = validateDestination(destination);
  const signReplay = createRuntimeAuditReplaySigner(token);
  const currentVerifier = runtimeAuditReplayVerifier(token);
  const headers = {
    Authorization: "Bearer " + token,
    "Content-Type": "application/json",
    "X-OpenClaw-Runtime-Audit-Source": source,
  };
  const db = openQueue(undefined, directory);
  const enqueue = db.prepare(`
    INSERT INTO observations(scope, revision_id, source, endpoint, body, verifier, signature)
    SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${hasQueueSpace("?")}
  `);
  const alreadyQueued = db.prepare(`
    SELECT 1 FROM observations
    WHERE scope = ? AND body = ? AND verifier = ? AND signature = ? LIMIT 1
  `);
  const next = db.prepare(
    `SELECT rowid, scope, revision_id, source, endpoint, body, verifier, signature,
       ${queuedReviewStatus} AS review_status
     FROM observations WHERE endpoint = ? AND held_status IS NULL
       AND (scope || ':' || verifier) NOT IN (SELECT value FROM json_each(?))
       AND rowid NOT IN (SELECT value FROM json_each(?))
     ORDER BY (review_status IS 'conflict') DESC, rowid LIMIT 1`,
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
  let nativeAttempts;
  let nativeStorageFailed = false;
  let reviewLinks;
  let reviewGuard;
  let disableReviewLinks = false;
  const recoveryDirectory = directory ?? defaultPaths.queueDirectory;
  const disabledPath = disabledReviewPath(recoveryDirectory, revisionId);
  let reviewStorageWarned = false;
  let reviewBacklogWarned = false;
  let pendingReviews = false;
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

  function warnReviewStorage() {
    if (!reviewStorageWarned) {
      reviewStorageWarned = true;
      process.emitWarning(
        "Review link storage unavailable. New decisions, links and conflict records can be missing.",
      );
    }
  }

  function getReviewGuard() {
    if (!reviewGuard) {
      const opened = openReviewGuard(directory);
      try {
        opened.register(revisionId);
        reviewGuard = opened;
      } catch (error) {
        opened.close();
        throw error;
      }
    }
    return reviewGuard;
  }

  function failReview(hash) {
    warnReviewStorage();
    try {
      getReviewGuard().poison(revisionId, hash, (raw) => {
        const row = JSON.parse(raw);
        // The fallback is already signed. With its original credential,
        // timestamp the marker at the time of the actual failure.
        if (row.scope !== scope) {
          return null;
        }
        const fields = { revisionId, source, endpoint: endpoint.href, body: row.body };
        const original = signReplay(fields);
        if (row.signature !== original.signature || row.verifier !== original.verifier) {
          throw new Error("Invalid stored review revocation.");
        }
        const body = JSON.stringify({
          ...JSON.parse(row.body),
          occurredAt: new Date().toISOString(),
        });
        return JSON.stringify({ ...row, body, ...signReplay({ ...fields, body }) });
      });
    } catch {
      // A full or unreadable guard cannot retain another key. A permanent
      // marker protects this revision even if the guard file is later repaired.
      disableReviewLinks = true;
      try {
        writeFileSync(disabledPath, "", { mode: 0o600, flag: "wx", flush: true });
      } catch {
        // The guard row below was reserved before the first successful link.
      }
      try {
        getReviewGuard().disable(revisionId);
      } catch {
        // Without writable storage only this process can enforce the hold.
      }
    }
    pendingReviews = true;
    transferReviews();
    startDrain();
  }

  function signedObservation(event, projectedReview = false) {
    const body = encode(event, projectedReview);
    if (Buffer.byteLength(body) > maxEventBytes) {
      throw new Error("Runtime audit observation exceeds the queue limit.");
    }
    const { verifier, signature } = signReplay({
      revisionId,
      source,
      endpoint: endpoint.href,
      body,
    });
    return {
      scope,
      revision_id: revisionId,
      source,
      endpoint: endpoint.href,
      body,
      verifier,
      signature,
    };
  }

  function enqueueSigned(row) {
    return (
      enqueue.run(
        row.scope,
        row.revision_id,
        row.source,
        row.endpoint,
        row.body,
        row.verifier,
        row.signature,
        row.scope,
      ).changes === 1
    );
  }

  function queueReview(row) {
    try {
      // The files commit separately. A crash between commits can leave an
      // identical signed copy. Reuse the queued copy and its event ID.
      return (
        !!alreadyQueued.get(row.scope, row.body, row.verifier, row.signature) || enqueueSigned(row)
      );
    } catch {
      return false;
    }
  }

  function transferReviews(checkDisk = false) {
    if (closed || (!pendingReviews && !checkDisk)) {
      return;
    }
    let remaining = false;
    let blocked = false;
    let guard;
    // Revocations must not depend on opening the ordinary review database.
    try {
      if (
        reviewGuard ||
        lstatSync(join(recoveryDirectory, "review-guard.sqlite"), { throwIfNoEntry: false })
      ) {
        const opened = getReviewGuard();
        if (checkDisk) {
          opened.refreshDisabled();
        }
        if (!disableReviewLinks && lstatSync(disabledPath, { throwIfNoEntry: false })) {
          disableReviewLinks = true;
        }
        if (disableReviewLinks && !opened.isDisabled(revisionId)) {
          opened.disable(revisionId);
        }
        guard = opened;
        const urgent = guard.transfer(endpoint.href, queueReview);
        remaining = urgent.remaining;
        blocked = urgent.blocked;
      }
    } catch {
      remaining = true;
      warnReviewStorage();
    }
    try {
      if (
        reviewLinks ||
        lstatSync(join(recoveryDirectory, "review-links.sqlite"), { throwIfNoEntry: false })
      ) {
        reviewLinks ??= openReviewLinks(directory, scope);
        const ordinary = reviewLinks.transfer(endpoint.href, (row) => {
          const status = JSON.parse(row.body).reviewStatus;
          if (status && status !== "conflict") {
            if (!guard) {
              return row.revision_id === revisionId && disableReviewLinks;
            }
            if (
              (row.revision_id === revisionId && disableReviewLinks) ||
              !guard.canLink(row.revision_id, row.review_hash)
            ) {
              // The revocation already represents this invalidated link.
              return true;
            }
          }
          return queueReview(row);
        });
        remaining ||= ordinary.remaining;
        blocked ||= ordinary.blocked;
      }
    } catch {
      remaining = true;
      warnReviewStorage();
    }
    pendingReviews = remaining;
    if (blocked && !reviewBacklogWarned) {
      reviewBacklogWarned = true;
      process.emitWarning("The Gateway could not queue some review records. It will retry.");
    } else if (!blocked) {
      reviewBacklogWarned = false;
    }
  }

  function checkQueuedReason(row) {
    if (!row.review_status || row.review_status === "conflict") {
      return true;
    }
    const event = JSON.parse(row.body);
    if (
      event.action !== "openclaw.runtime.tool_content.linked" ||
      event.contentKind !== "classifierReason"
    ) {
      return true;
    }
    // Transfer and HTTP delivery commit separately. Check the durable
    // decision again even if its conflict marker cannot enter this queue.
    const hash = createHash("sha256")
      .update(JSON.stringify([event.sessionId, event.turnId, event.toolCallId, event.approvalId]))
      .digest();
    try {
      if (
        (row.revision_id === revisionId && disableReviewLinks) ||
        lstatSync(disabledReviewPath(recoveryDirectory, row.revision_id), {
          throwIfNoEntry: false,
        }) ||
        reviewGuard?.canLink(row.revision_id, hash) === false ||
        reviewLinks?.isCurrentLink(row.revision_id, hash, event.eventId) === false
      ) {
        return false;
      }
      if (reviewLinks && reviewGuard) {
        return true;
      }
    } catch {
      warnReviewStorage();
    }
    // An unreadable store cannot authorize disclosure. Let verdicts and
    // revocations continue and check again during the next drain.
    return undefined;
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
    const withheldLinks = [];
    try {
      while (!closed) {
        const row = next.get(
          endpoint.href,
          JSON.stringify([...deferredScopes.keys()]),
          JSON.stringify(withheldLinks),
        );
        if (!row) {
          break;
        }
        const canSend = checkQueuedReason(row);
        if (canSend === undefined) {
          withheldLinks.push(row.rowid);
          continue;
        }
        if (!canSend) {
          remove.run(row.scope, row.rowid, row.body);
          transferReviews();
          continue;
        }
        const delivery = prepareDelivery(row);
        const status = delivery.invalid
          ? 400
          : await post(
              delivery.url,
              headers,
              ca,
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
            deferredScopes.set(`${row.scope}:${row.verifier}`, Date.now() + retryMs);
            warnDelay();
            continue;
          }
          holdRow(status, row);
          continue;
        }
        // Only a 204 confirms the original observation was committed.
        remove.run(row.scope, row.rowid, row.body);
        transferReviews();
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

  function enqueueObservation(event) {
    if (closing) {
      return;
    }
    try {
      if (enqueueSigned(signedObservation(event))) {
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
    using stores = new DisposableStack();
    stores.defer(() => db.close());
    stores.defer(() => reviewGuard?.close());
    stores.defer(() => reviewLinks?.close());
    stores.defer(() => nativeAttempts?.close());
  }

  // A separate operator process can release a held row while chat is idle.
  const checkPending = () => {
    transferReviews(true);
    startDrain();
  };
  const poll = setInterval(checkPending, retryMs);
  poll.unref();
  checkPending();
  return {
    source,
    pendingReviewIds(callKey) {
      if (closing) {
        return [];
      }
      try {
        if (
          !reviewLinks &&
          !lstatSync(join(recoveryDirectory, "review-links.sqlite"), { throwIfNoEntry: false })
        ) {
          return [];
        }
        reviewLinks ??= openReviewLinks(directory, scope);
        return reviewLinks.pendingReviewIds(revisionId, callKey);
      } catch {
        warnReviewStorage();
        return [];
      }
    },
    updateReview(key, fold, eventsFor, trusted) {
      if (closing) {
        return;
      }
      const hash = createHash("sha256").update(key).digest();
      try {
        let guard;
        try {
          const opened = getReviewGuard();
          if (!disableReviewLinks && lstatSync(disabledPath, { throwIfNoEntry: false })) {
            disableReviewLinks = true;
          }
          if (disableReviewLinks && !opened.isDisabled(revisionId)) {
            opened.disable(revisionId);
          }
          guard = opened;
        } catch {
          // An unavailable guard cannot authorize a reason link. A trusted
          // verdict can still reach its own durable outbox.
          failReview(hash);
        }
        reviewLinks ??= openReviewLinks(directory, scope);
        const added = reviewLinks.update(
          revisionId,
          hash,
          fold,
          eventsFor,
          (event) => signedObservation(event, true),
          trusted,
          guard,
          !guard || disableReviewLinks,
        );
        if (added || pendingReviews) {
          pendingReviews = true;
          transferReviews();
          startDrain();
        }
      } catch {
        failReview(hash);
      }
    },
    recordNativeAttempt(key, name, phase) {
      if (source !== "openclaw" || closing || nativeStorageFailed) {
        return false;
      }
      try {
        nativeAttempts ??= openNativeAttempts(directory);
        return nativeAttempts.transition(revisionId, key, name, phase);
      } catch {
        // A missing reservation cannot safely become a new worker observation
        // after intermittent storage failure. Require recovery before resuming.
        nativeStorageFailed = true;
        process.emitWarning(
          "Native tool audit storage unavailable. Restore storage and restart the Gateway. Native tool admissions are blocked.",
        );
        return false;
      }
    },
    emit(event) {
      enqueueObservation(event);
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
      const status = await post(endpoint, headers, ca, body, delivery);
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
      // Stop waiting admissions immediately while queued observations get a bounded flush.
      admissionShutdown.abort();
      clearInterval(poll);
      clearTimeout(retryTimer);
      retryTimer = undefined;
      const pending = activeDrain;
      if (!pending) {
        finishClose();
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
