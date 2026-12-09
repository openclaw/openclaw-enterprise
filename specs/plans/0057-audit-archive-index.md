---
rfc: ../rfcs/0039-event-contract-ownership/index.md
---

# Implementation plan: audit archive segments with a PostgreSQL index

- **ID:** TASK-0057
- **Delivery status:** In progress
- **Owner:** OCE maintainers
- **Authority:** [RFC-0039 Milestone 5](../rfcs/0039-event-contract-ownership/index.md), archive and deletion rules
- **Source baseline:** `595a5551930`

## Outcome and scope

When archive publication is enabled, the archive writer copies eligible audit
events from PostgreSQL to the private archive volume. Events are stored in
Parquet segment files. PostgreSQL records which segment holds which event.
PostgreSQL keeps every original row in this part.

Required outcomes:

- Each eligible event has a verified second copy on the archive volume.
- When retention expiry or an Agent audit purge deletes an event from
  PostgreSQL, the writer removes the event's bytes from the volume. A purge
  completes only after that removal.
- The cost of one archived event does not grow with the archive.

| Measure at 1,000,000 archived events  | Target       | Measured           |
| ------------------------------------- | ------------ | ------------------ |
| Archive volume per event              | at most 1 KB | 96 bytes           |
| PostgreSQL index per event            | 0.3 KB       | 213 bytes          |
| Files on the volume                   | 2,000        | 978                |
| Time to publish one full segment      | 1 s          | 0.2 s              |
| Catch-up rate from an existing ledger | 1 M per hour | 1 M in 195 seconds |

The same run measured the cost of deletion, which grows with the number of
segments a deletion touches, because each touched segment is rewritten:

| Deletion at 1,000,000 archived events                    | Segments rewritten | Time to settle |
| -------------------------------------------------------- | ------------------ | -------------- |
| Expiry of the oldest 2,500 events                        | 3                  | 0.6 s          |
| Purge of one Agent whose events are spread over all time | 975                | 178 s          |

A pass with nothing to do takes 0.5 s, most of it the sweep window, and does
not grow with the archive.

Later parts own these non-goals, and each needs its own plan before code:

- removing archived rows from PostgreSQL;
- reading archived events through the Agent audit API;
- archiving protected content;
- restoring from the volume, and recovery after a lost or replaced volume;
- disabling publication.

## Contract and source touchpoints

The [archive flow](../../docs/flows/audit-archive.md) and the
[archive settings](../../docs/reference/settings/audit-archive.md) describe the
operator contract. This plan replaces the on-volume catalog with three tables.

**Volume.** `volume-identity.json` names the Installation, location and volume.
A segment is one file, `segments/<two hex digits>/<segment id>.parquet`. It
holds complete event rows in publication order, compressed with ZSTD. A segment
holds at most 1,024 rows and 2 MiB of source rows.

**PostgreSQL.**

- `occ.audit_archive_state` is one row: location, volume identity, the scan and
  sweep cursors, and `job_id`, the segment id of a file that is being written.
- `occ.audit_archive_segments` has one row per published file: id, SHA-256,
  bytes, row count and `state` (`live`, `dirty` or `retired`).
- `occ.audit_archive_members` has one row per archived event: `event_id`,
  `segment_id` and `ordinal`. `event_id` references `occ.audit_events` with
  `ON DELETE CASCADE`.

**Invariants.**

1. A segment row exists only for a file that was written, synced, read back and
   compared with its source rows.
2. A member row exists only while its source event exists. Expiry and purge
   delete events as they do today; the cascade removes the member rows in the
   same transaction.
3. A `live` segment's file holds exactly its members' rows. A trigger on member
   deletion marks the segment `dirty`.
4. The writer replaces a `dirty` segment with a new file built from the
   remaining source rows, marks the old segment `retired`, removes the old file,
   and then deletes the old segment row.
5. `occ.purge_agent_audit_batch` completes a deletion job only when no segment
   is `dirty` or `retired` and no file is being written. Until then it returns
   `-1`, as it does today for a busy job.
6. Every archived event is at or before the scan cursor: publication advances
   the cursor in the same transaction, and the sweep only looks behind it. The
   scan therefore selects new events without consulting the member table.

**Publication.** One writer holds the existing PostgreSQL writer lease for a
pass. A pass repeats these steps until no work remains or its 15 s budget ends:

1. Remove the files of `retired` segments and delete their rows.
2. Resolve a leftover `job_id`: if its segment row exists, the commit succeeded;
   otherwise remove the file. Clear `job_id`.
3. Pick work: a `dirty` segment first, then new events after the scan cursor,
   then one sweep window behind the cursor for events that arrived late.
4. Reserve `job_id` from the segment sequence. Read the rows, write the file,
   sync it, read it back and compare.
5. In one bounded transaction, lock the state row and the affected member or
   event rows, and check that the file's rows are exactly the rows that become
   its members. If they are not, roll back, remove the file and start again.
   Otherwise insert the segment and members, retire the replaced segment,
   advance the cursor and clear `job_id`.

A crash at any step leaves either a reserved file without a segment row, which
step 2 removes, or a `retired` segment, which step 1 removes.

**Removed from the earlier design:** the copy-on-write tree files, epochs and
generations, whole-archive invalidation, the lifecycle advisory lock, the
wrappers around expiry and deletion requests, adaptive batch sizes, durable job
splitting and the 16 KiB limit on archived details.

**Writer role.** The writer keeps its dedicated role. The isolation check
rejects a writer that is a member of another role. It no longer rejects a role
that was granted to its creator, which PostgreSQL 16 and later do for a
non-superuser creator.

## Implementation

1. `migrations/0138_audit_archive.sql`: the three tables, the segment sequence,
   the member-deletion trigger, `occ.audit_archive_settled()`, the purge
   function with the settled check, and writer grants limited to what the
   worker reads and writes. Regenerate the canonical history, journal, schema
   and preflight entries.
2. `packages/occ/src/state/audit-archive-segment.ts`: encode rows to Parquet and
   decode with the existing structural checks. Delete
   `audit-archive-catalog.ts`.
3. `packages/occ/src/state/audit-archive-storage.ts`: replace
   `removeUnreferencedBatch` with removal of one file.
4. `packages/occ/src/state/postgres-audit-archive.ts`: the pass above.
5. Tests: update the publication, lifecycle and recovery cases in
   `tests/integration/postgres-agent-audit-read.test.ts` and its case modules,
   the storage cases, and the migration compatibility cases. Remove cases that
   test only the removed tree format.
6. Update the archive flow, the settings page and the database entities
   cheatsheet.

## Verification

| Required outcome                                       | Real check and prerequisites                                                                  | Result or remaining proof                                                             |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Events are published and read back equal               | Worker against a real PostgreSQL and a real directory                                         | Passed: `postgres-agent-audit-read.test.ts`, 26 of 26, 2,433 events in three segments |
| Expiry removes expired rows from the volume            | Expire part of a segment; the old file is gone and the new file holds only the remaining rows | Passed in the same file; fails when the retired file is not removed                   |
| A purge completes only after removal                   | Purge returns `-1` while a segment is `dirty`; it completes after the writer's pass           | Passed, also paused and on a full volume; fails when the settled check is removed     |
| A source deleted during publication is never published | Delete between file write and commit; the job is cancelled and its file removed               | Passed; fails when the hold check is skipped                                          |
| A crash after file write or after commit recovers      | Stop the worker at each point; the next pass removes the orphan or the retired file           | Passed, including a lost commit reply                                                 |
| Events that arrive behind the cursor are archived      | Insert an older event after the cursor passed it; the sweep publishes it                      | Passed, in the first and in the last sweep window                                     |
| The cost targets hold                                  | Probe with the real writer on a real disk and PostgreSQL at 1,000,000 events                  | Passed: the tables under Outcome and scope                                            |
| A role created by a non-superuser is accepted          | Create the writer role as a `CREATEROLE` user on PostgreSQL 18, then provision                | Passed on PostgreSQL 18.6; membership in another role is refused                      |
| Upgrade, restore and rollback keep the history valid   | Migration compatibility cases on a real PostgreSQL                                            | Passed: 113 of 113 in the selected cases                                              |
| Publication works on a cluster                         | Development install with publication enabled; events appear in segments                       | Not run                                                                               |

## Open decisions

- **Purge completion.** This plan keeps the rule that a purge completes only
  after the archived bytes are removed. A purge therefore waits for a running
  writer. The owner of RFC-0039 can relax this; no work is blocked.
- **Reading archived events.** The index has no scope or time columns, because
  PostgreSQL still holds every event. The part that removes rows from
  PostgreSQL must add them before it deletes anything. A reader must also check
  each file against the SHA-256 in its segment row: the Parquet decoder alone
  accepted 122 of 1,511 single-bit corruptions of a small segment.
- **Purge cost.** A purge rewrites every segment that holds one of the purged
  events. Grouping events by Agent within a segment would bound this, at the
  cost of a second ordering. Not needed at the measured sizes.

## Delivery record

- Refactor pushed to [#8502](https://github.com/openclaw/openclaw-enterprise/pull/8502).
  Not merged. Hosted checks run on the pull request.
- Checks on a second machine, at the pushed head: typecheck, format, lint, test
  audit, workspace and module boundaries, docs and spec checks pass;
  `audit-archive-storage.test.ts` 36 pass, 1 skip (the opt-in full-volume case);
  `common-logging.test.ts` 24 pass; the PostgreSQL results are in the table
  above.
- Cost probe: 1,000,000 synthetic Agent events (about 1 KB each in
  PostgreSQL), the real writer, PostgreSQL 18.6 and a real disk.

## Manual Notes

## Changelog

- 2026-12-09 02:40 UTC: first version, written with the refactor of
  [#8502](https://github.com/openclaw/openclaw-enterprise/pull/8502).
- 2026-12-09 03:51 UTC: measured costs, verification results, invariant 6 and
  the delivery record.
- 2026-12-09 08:37 UTC: renumbered the archive migration to
  `0138_audit_archive.sql` after main gained migrations 0135 to 0137.
- 2026-12-09 20:28 UTC: with publication enabled the writer and the reader stay
  in the one archive Pod, and Argo CD installations may publish.
- 2026-12-09 20:30 UTC: the app role may run `occ.audit_archive_settled()`, so a purge
  status shows `AUDIT_ARCHIVE_NOT_SETTLED` while it waits for the archive.
- 2026-12-09 22:59 UTC: a database that has not verified a volume refuses one that
  holds segments without an identity file, with `AUDIT_ARCHIVE_VOLUME_MISMATCH`.
