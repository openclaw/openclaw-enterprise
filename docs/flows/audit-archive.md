---
created: "2026-12-08"
updated: "2026-12-08"
last_updated_session: "authoring-run/3087b089-bdb6-4223-b25f-acdc284f4d55"
---

# Audit archive publication flow

## Overview

The opt-in State worker copies committed audit metadata to private Parquet files. It publishes a verified disk catalog through one PostgreSQL pointer and keeps the source rows. The API and ordinary Agent worker do not mount the archive volume. Publication separates the database-connected writer from the read-only archive reader; their Jobs share the claim on one node.

## Entry Points

- Trigger: the isolated archive writer Job starts with publication enabled and owns the writer lock.
- Source: `apps/controller/src/archive-storage.mjs`
- Source: `packages/occ/src/state/postgres-audit-archive.ts:PostgresAuditArchiveWorker`
- Source: `packages/occ/src/state/audit-archive-catalog.ts:writeArchiveBatch`
- Assumptions: the application database role can reach the migrated singleton Installation, and the writer owns the configured private location.

## Flow

```mermaid
graph TD
  Start["Writer timer"] --> Lease{"Acquire single-writer lease?"}
  Lease -->|No| Wait["Wait for next pass"]
  Lease -->|Yes| Cleanup{"Unreferenced epoch pending?"}
  Cleanup -->|Yes| Remove["Remove at most 100 files"]
  Remove --> Wait
  Cleanup -->|No| Capacity{"Storage and working space available?"}
  Capacity -->|No| Failure["Report independent failure"]
  Capacity -->|Yes| Select["Resume or select one job by age or pressure"]
  Select --> Files["Write, flush and read back Parquet and indexes"]
  Files --> Verify{"Exact source and lifecycle still current?"}
  Verify -->|No| Retry["Retry or clean unpublished job"]
  Verify -->|Yes| Publish["Commit generation and catalog pointer"]
  Publish --> Lifecycle{"Expiry or accepted purge?"}
  Lifecycle -->|Yes| Invalidate["Invalidate pointer and queue epoch cleanup"]
  Invalidate --> Remove
  Failure --> Wait
  Retry --> Wait
```

## Execution Trace

### 1. State selects one recoverable job

`packages/occ/src/state/postgres-audit-archive.ts:PostgresAuditArchiveWorker.runOnce` takes a session advisory lease, checks capacity and reserves 16 MiB of working space. It resumes the single durable job or selects at most 128 committed rows by age or combined audit-event and descriptor relation pressure. Lifecycle-ineligible rows are filtered before the limit. Each `(occurred_at,id)` sweep has a fixed upper watermark, so sustained new arrivals cannot prevent a later sweep from revisiting backdated commits. Reservation leaves the committed scan cursor unchanged; publication or a verified no-op advances it. Selection and cleanup share the pass deadline. The worker does not read protected payload tables or replay Agent work.

### 2. The writer verifies immutable files

`packages/occ/src/state/audit-archive-catalog.ts:writeArchiveBatch` writes ZSTD Parquet, an adjacent index with scoped IDs, ordinals, record digests and ordered membership, then copy-on-write catalog trees. SHA-256 covers each file. The writer syncs an inode before atomically linking it, syncs the directory on publication and on an existing-key retry, then reads back the same bytes, validates the Parquet schema and bounded decompression, and verifies exact membership. A pass checks a 15-second elapsed budget between I/O operations. Newly created and reused ancestor entries are flushed before publication. New files remain invisible until publication.

### 3. State commits the catalog generation

`packages/occ/src/state/postgres-audit-archive.ts:PostgresAuditArchiveWorker.runOnce` locks the singleton pointer and source events, checks the job ID, generation, exact source, retention deadline and deleted-Agent disposition, then atomically publishes the catalog, advances the scan and clears the job. A lost reply is reconciled by the batch ID. A timeout, or two retryable I/O failures, durably marks the job for bounded cleanup and reduces its row limit. Restart resumes cleanup before selecting smaller work at the exact pre-reservation cursor. Returned retryable catalog-read failures also reduce selection size. A repeatedly failing single row is reported as deferred, never counted as archived, and revisited on a later sweep while its SQL original remains available. Public errors conceal storage diagnostics. Disk-full failures leave the job retryable. Damaged unpublished files are removed only after State proves the job unpublished.

### 4. Lifecycle invalidates before removal

`migrations/0135_audit_archive.sql:invalidate_audit_archive` clears the pointer in the same transaction as accepted purge or an actual metadata deletion. The original SQL rows remain under the existing lifecycle and provide the read fallback for unaffected evidence. Invalidation retains the exact committed sweep and scan position, including timestamp ties. The retired epoch is not readable and is removed in bounded passes. Before SQL originals can be reclaimed, lifecycle handling must selectively replace affected segments and preserve all unrelated archive-only evidence. The writer verifies the volume identity recorded in PostgreSQL against the immutable on-volume marker before accepting cleanup, including an absent epoch, and removes the unreferenced epoch in batches; purge cannot report completion while cleanup is pending. A missing disk delays cleanup and purge completion, while accepted deletion still blocks access.

### 5. The next reader receives a fenced snapshot

`packages/occ/src/state/postgres-audit-archive.ts:loadArchivePointer` supplies the durable location, epoch, generation, batch and catalog digest. `createArchiveCatalogReader` provides exact scoped `find`, descending `list`, indexed `correlate` lookups for retries, approvals, turns and message links, and verified Parquet `read`. Missing or corrupt required files fail as unavailable. The reader must use `archivePointerCurrent` in its final transaction and recheck session, grants, retention, deletion and links after disk or Gateway I/O. It must merge and deduplicate before v5/v6 pagination and preserve the lookahead row. The current API still selects SQL; archive-aware API reads are a separate integration.

## Debugging and Verification

- Inspect `archive.progress` on the authorized storage status response and independent `audit.archive_health` WARN logs. The Collector classifies the archive writer from Kubernetes Pod labels as `occ-audit-archive` and exports only the fixed worker scope and archive reason code. Counts and timestamps remain on the authorized status response; paths, event contents and identifiers are never exported.
- Run `tests/integration/postgres-agent-audit-read.test.ts` with its prepared PostgreSQL fixture for real Parquet, lost commit, corruption and lifecycle fencing. `tests/fixtures/audit-archive-disk.ts:publishedAuditArchiveDisk` opens the worker-published generation and real files for reader integration tests.
- Run `tests/integration/audit-archive-storage.test.ts` for local Helm rendering and storage boundaries. These checks do not prove a deployed volume or restore.

## Related docs

- [Audit ledger flow](audit-ledger.md)
- [Audit archive settings](../reference/settings/audit-archive.md)
- [PostgreSQL testing](../testing/postgresql.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-08 12:51: Trace guarded archive health logging and Collector source classification. (authoring-run/3087b089-bdb6-4223-b25f-acdc284f4d55 - 1fa86cf3fa32bc24a333ee3309b9825fe43266e8)

- 2026-12-08 12:40: Trace exact reservation cursors and retryable catalog reads. (authoring-run/e41a1dae-5ced-41de-85dd-ea97e5c78bdd - ec14638560761000c968fa903cb6fd22c3f90da3)

- 2026-12-08 12:27: Trace expiry progress, bounded retry fallback and ancestor durability. (authoring-run/8ca35036-5dc9-4a6c-bdad-8f5f139c48b0 - 51ea9fc9821b46d5f88313abd0c636abea9c2674)

- 2026-12-08 11:59: Trace publication, lifecycle cleanup and reader handoff. (authoring-run/4d55e813-5887-4a6b-89bd-e3260de27af1 - 32c7228690c0ee93246bcf02aab8f3dcca819fd9)
