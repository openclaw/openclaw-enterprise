---
created: "2026-12-08"
updated: "2026-12-09"
last_updated_session: "authoring-run/9401be9c-50d0-4a53-b2ea-52a3cb996f27"
---

# Audit archive publication flow

## Overview

The opt-in archive writer copies committed audit metadata from PostgreSQL to Parquet segment files on the private archive volume. PostgreSQL records which segment holds which event and keeps every original row. The API and the Agent worker still read PostgreSQL and do not mount the volume. The writer and the read-only status reader are two containers of the one archive StatefulSet Pod; only the writer container gets the database URL.

When expiry or an Agent audit purge deletes an event from PostgreSQL, the writer removes that event's bytes from the volume. A purge completes only after that removal.

## Entry Points

- Trigger: the archive StatefulSet starts with publication enabled.
- Source: `apps/controller/src/archive-storage.mjs`
- Source: `packages/occ/src/state/postgres-audit-archive.ts:PostgresAuditArchiveWorker`
- Source: `packages/occ/src/state/audit-archive-segment.ts:encodeArchiveSegment`
- Source: `migrations/0138_audit_archive.sql`
- Assumptions: the operator has provisioned the `occ_archive_writer` role and its Secret, and a database administrator has run `occ.provision_audit_archive_writer()` as the migration role on this database. See [archive settings](../reference/settings/audit-archive.md).

## Flow

```mermaid
graph TD
  Start["Writer timer"] --> Role{"Isolated writer role?"}
  Role -->|No| Refused["AUDIT_ARCHIVE_WRITER_ROLE"]
  Role -->|Yes| Lease{"Writer lease held?"}
  Lease -->|No| Wait["Wait for next pass"]
  Lease -->|Yes| Volume{"Volume names this Installation and location?"}
  Volume -->|No| Mismatch["AUDIT_ARCHIVE_VOLUME_MISMATCH"]
  Volume -->|Yes| Retired["Remove retired segment files"]
  Retired --> Dirty{"Segment holds a deleted event?"}
  Dirty -->|Yes| Replace["Write replacement, retire old segment"]
  Replace --> Retired
  Dirty -->|No| Room{"Paused or full?"}
  Room -->|Yes| Wait
  Room -->|No| Publish["Publish the next segment of eligible events"]
  Publish -->|More work and time left| Retired
  Publish -->|Done or 15 s spent| Wait
```

## Execution Trace

### 1. A pass checks the writer and the volume

Before the worker starts, `apps/controller/src/audit-archive/volume.ts:removeArchiveScratch` removes temporary files left by an interrupted write. The writer takes no file lock: the PostgreSQL advisory lease below keeps a single writer, and `volume-identity.json` is the only identity on the volume.

`PostgresAuditArchiveWorker.runOnce` runs every 30 seconds, or at once when the previous pass ran out of time. It refuses a database role other than an isolated `occ_archive_writer` with `AUDIT_ARCHIVE_WRITER_ROLE`. It then takes a PostgreSQL advisory lease, so only one writer works at a time, and loads the single row of `occ.audit_archive_state`.

A configured location ID that differs from the recorded one is refused with `AUDIT_ARCHIVE_LOCATION_CHANGED`. A missing, read-only or unreachable volume reports `AUDIT_ARCHIVE_UNAVAILABLE` and the pass ends. On first use the writer writes `volume-identity.json`, which names the Installation, location and volume. Every later pass reads it back. A volume without that file, or one that names another Installation or volume, is refused with `AUDIT_ARCHIVE_VOLUME_MISMATCH`. First use is refused in the same way when the volume already holds segments.

### 2. Removal comes first

`packages/occ/src/state/postgres-audit-archive.ts:removeRetired` starts each cleanup cycle, even during a pause or when the volume is full.

1. Remove the file of every `retired` segment, then delete its row.
2. If `job_id` names a file from an interrupted pass, keep it when its segment row exists and remove it otherwise.
3. Replace a `dirty` segment: read the events it still holds from PostgreSQL, write them to a new segment file, and in one transaction move the members to the new segment and mark the old one `retired`. A segment with no events left is retired without a replacement. The next step removes the old file.

A replacement write may use the capacity reserve that refuses new publication, so the writer can remove expired data even at the reserve threshold. On a filesystem with no free block at all, a replacement can still fail with `AUDIT_ARCHIVE_FULL`; removal of retired files continues.

### 3. Publication writes verified segments

Unless publication is paused or the volume is below its reserve, `packages/occ/src/state/postgres-audit-archive.ts:publish` selects events after its scan cursor, oldest first. An event is eligible once it is older than `minimumAgeSeconds`, or at any age while the audit tables are above `pressurePercent` of their quota. Events that retention expiry or a requested purge is about to delete are skipped. A segment holds at most 1,024 events and 2 MiB of source rows.

The writer reserves a segment ID in `job_id` and commits that reservation before it reads any row. It writes the ZSTD Parquet file under `segments/<two hex digits>/<segment id>.parquet`, syncs it, reads it back, and compares the decoded rows with the source rows. In one short transaction it then checks that every source event still exists. If one was deleted meanwhile, the file is never published: the writer rolls back and removes it. Otherwise it records the segment and one member row per event, advances the cursor and clears `job_id`.

A pass publishes several segments until no work remains or its 15-second budget ends. After the scan cursor reaches the newest eligible event, the writer re-examines up to 50,000 events behind the cursor for events that were committed late, then continues the sweep on the next pass.

### 4. Deletion follows PostgreSQL

Each archived event has a row in `occ.audit_archive_members` that references the event with `ON DELETE CASCADE`. Retention expiry and an Agent audit purge delete events as before. The same transaction deletes their member rows, and the trigger in `migrations/0138_audit_archive.sql:42` marks each affected segment `dirty`. The writer's next pass replaces it as described in step 2.

`occ.purge_agent_audit_batch` completes a deletion job only when `occ.audit_archive_settled()` is true: no segment is `dirty` or `retired` and no file is being written. Until then it returns `-1` and retries, as it does for a busy job. A purge therefore waits for a running writer, and its deletion status shows `blockedReason: AUDIT_ARCHIVE_NOT_SETTLED` meanwhile. If publication is enabled but the writer cannot run, for example because its volume is missing, purges stay pending until it can. Expiry is not held back.

### 5. Recovery after a crash

On restart, `packages/occ/src/state/postgres-audit-archive.ts:discard` removes an interrupted job's file only if no segment owns it. The removal pass retries retired files. On start, the writer also removes leftover temporary names without unlinking published segment names. Restoring from the volume and recovering after a lost or replaced volume are not supported in this release.

## Debugging and Verification

- Inspect `archive.progress` on the authorized storage status response, and `audit.archive_health` WARN logs. The Collector exports only the worker scope and the [reason code](../reference/settings/audit-archive.md#reason-codes).
- `occ.audit_archive_segments` shows each segment's state. Rows that stay `dirty` or `retired` mean the writer is not running or cannot write; purges wait for them.
- Run `tests/integration/postgres-agent-audit-read.test.ts` with its PostgreSQL fixture for publication, deletion and crash recovery against real files.
- Run `tests/integration/audit-archive-storage.test.ts` for Helm rendering, file writes and removal, the capacity reserve and the segment format. These checks do not prove a deployed volume.

## Related docs

- [Audit ledger flow](audit-ledger.md)
- [Audit archive settings](../reference/settings/audit-archive.md)
- [PostgreSQL testing](../testing/postgresql.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-09 20:27: Keep the writer and the reader in the one archive Pod with publication enabled; provisioning the writer is a manual step.

- 2026-12-08 20:35: Trace the writer lock and isolated reader on the retained claim. (authoring-run/9401be9c-50d0-4a53-b2ea-52a3cb996f27 - c05a8f4479ee69af722f805d021c0239050afc31)

- 2026-12-09 02:58: Trace segment files with a PostgreSQL index, removal before publication, and purge completion after removal.

- 2026-12-08 16:38: Trace catalog node splits for wide scope values. (authoring-run/9f68e591-a1b5-4933-bdba-3c8c59268008 - 6296013b1008989e7b38bdbc1ae494b1d19fa255)

- 2026-12-08 16:36: Trace immutable retries when only the remaining metadata fits. (authoring-run/dd6df78d-bbc3-40cd-8999-220d6a741da3 - 6f7dd1de2f0584c35620a20259680bfb235bcf4c)

- 2026-12-08 16:31: Trace serialized batch sizing and restart recovery for oversized reservations. (authoring-run/95f7eb1e-4be4-4277-b5fe-d4785355f11d - 00a9d6eb88852dc51c9a9c709649dc161c90e973)

- 2026-12-08 16:28: Trace per-file capacity checks and cleanup under storage pressure. (authoring-run/3fd59587-be82-40ba-85f3-29e0b9c02d08 - 5ed576a94f0d3dfc42c82716468f08be401331a5)

- 2026-12-08 15:22: Trace purge replay lock order and archive writer database privilege checks. (authoring-run/1d3d6005-6598-4132-82d4-c8cd0d1bdbdf - 39f6943bc6d4ad7c2427be856992b53b67fcd8a6)

- 2026-12-08 15:13: Trace purge completion fencing and exact optional writer privileges across migration and restore. (authoring-run/53e3c582-e936-46bc-a0c2-f36fb367ddee - 4beead72f3651a85c2dee2ee6b8f6b496a4a0ca1)

- 2026-12-08 14:50: Trace isolated writer privileges, cleanup-only pause, lifecycle ordering, balanced catalogs, exact windows and retry recovery. (authoring-run/d35a22cb-241f-49ee-92cf-2276793a84ea - d7c37d65fce2f69e04126b2b1424c56a33f5eb96)

- 2026-12-08 12:51: Trace guarded archive health logging and Collector source classification. (authoring-run/3087b089-bdb6-4223-b25f-acdc284f4d55 - 1fa86cf3fa32bc24a333ee3309b9825fe43266e8)

- 2026-12-08 12:40: Trace exact reservation cursors and retryable catalog reads. (authoring-run/e41a1dae-5ced-41de-85dd-ea97e5c78bdd - ec14638560761000c968fa903cb6fd22c3f90da3)

- 2026-12-08 12:27: Trace expiry progress, bounded retry fallback and ancestor durability. (authoring-run/8ca35036-5dc9-4a6c-bdad-8f5f139c48b0 - 51ea9fc9821b46d5f88313abd0c636abea9c2674)

- 2026-12-08 11:59: Trace publication, lifecycle cleanup and reader handoff. (authoring-run/4d55e813-5887-4a6b-89bd-e3260de27af1 - 32c7228690c0ee93246bcf02aab8f3dcca819fd9)
