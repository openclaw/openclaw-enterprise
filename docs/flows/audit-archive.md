---
created: "2026-12-08"
updated: "2026-12-08"
last_updated_session: "authoring-run/8fc0643f-8dc2-4562-bd2c-f86f5e412746"
---

# Audit archive publication and retrieval flow

## Overview

The opt-in State worker copies committed audit metadata to private Parquet files and unchanged sealed content to separate protected files. It publishes a verified disk catalog through one PostgreSQL pointer and keeps the source rows. The API and ordinary Agent worker do not mount the archive volume. Publication separates the database-connected writer from the read-only archive reader; their Jobs share the claim on one node. Authorized Agent reads merge catalog evidence with PostgreSQL through a private reader service.

## Entry Points

- Trigger: the isolated archive writer Job starts with publication enabled and owns the writer lock.
- Source: `apps/controller/src/archive-storage.mjs`
- Source: `packages/occ/src/state/postgres-audit-archive.ts:PostgresAuditArchiveWorker`
- Source: `packages/occ/src/state/postgres-unified-audit.ts:postgresUnifiedAudit`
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
  Read["Exact authorized Agent read"] --> Snapshot["Select scope, hot candidates and generation"]
  Snapshot --> Private["Authenticated bounded reader call"]
  Private --> Fence{"Session, grants, source and generation current?"}
  Fence -->|No| Withhold["Withhold evidence"]
  Fence -->|Yes| Merge["Merge, deduplicate, project and confirm disclosure"]
```

## Execution Trace

### 1. State selects one recoverable job

`packages/occ/src/state/postgres-audit-archive.ts:PostgresAuditArchiveWorker.runOnce` takes a session advisory lease, checks capacity and reserves 16 MiB of working space. It resumes the single durable job or selects at most 128 committed rows by age or combined audit-event and descriptor relation pressure. Lifecycle-ineligible rows are filtered before the limit. Each `(occurred_at,id)` sweep has a fixed upper watermark, so sustained new arrivals cannot prevent a later sweep from revisiting backdated commits. Reservation leaves the committed scan cursor unchanged; publication or a verified no-op advances it. Selection and cleanup share the pass deadline. The worker sizes sealed payloads before loading them, bounds ciphertext per job, and never replays Agent work. Oversized inherited jobs split; orphaned live descriptors are reported and deferred. Near capacity, interrupted staging is cleaned only after State proves the job unpublished.

### 2. The writer verifies immutable files

`packages/occ/src/state/audit-archive-catalog.ts:writeArchiveBatch` writes ZSTD Parquet, an adjacent index with scoped IDs, ordinals, record digests, ordered membership and nonplaintext content references, then copy-on-write catalog trees including global event identities. SHA-256 covers each file. The writer syncs an inode before atomically linking it, syncs the directory on publication and on an existing-key retry, then reads back the same bytes, validates the Parquet schema and bounded decompression, and verifies exact membership. A pass checks a 15-second elapsed budget between I/O operations. Newly created and reused ancestor entries are flushed before publication. `audit-archive-protected.ts:writeProtectedManifest` copies sealed bytes unchanged and binds exact scope, event, descriptor position, reference, policy, deadline, key ID and original cipher binding in a digest-checked manifest. No content key or plaintext enters the archive. New files remain invisible until publication.

### 3. State commits the catalog generation

`packages/occ/src/state/postgres-audit-archive.ts:PostgresAuditArchiveWorker.runOnce` locks the singleton pointer and source events, checks the job ID, generation, exact metadata and sealed source, retention deadline and deleted-Agent disposition, then atomically publishes the catalog, advances the scan and clears the job. A lost reply is reconciled by the batch ID. A timeout, or two retryable I/O failures, durably marks the job for bounded cleanup and reduces its row limit. Restart resumes cleanup before selecting smaller work at the exact pre-reservation cursor. Returned retryable catalog-read failures also reduce selection size. A repeatedly failing single row is reported as deferred, never counted as archived, and revisited on a later sweep while its SQL original remains available. Public errors conceal storage diagnostics. Disk-full failures leave the job retryable. Damaged unpublished files are removed only after State proves the job unpublished.

### 4. Lifecycle invalidates before removal

`migrations/0135_audit_archive.sql:invalidate_audit_archive` clears the pointer in the same transaction as accepted purge or an actual metadata deletion. The original SQL rows remain under the existing lifecycle and provide the read fallback for unaffected evidence. Invalidation retains the exact committed sweep and scan position, including timestamp ties. The retired epoch is not readable and is removed in bounded passes. Before SQL originals can be reclaimed, lifecycle handling must selectively replace affected segments and preserve all unrelated archive-only evidence. The writer verifies the volume identity recorded in PostgreSQL against the immutable on-volume marker before accepting cleanup, including an absent epoch, and removes the unreferenced epoch in batches; purge cannot report completion while cleanup is pending. A missing disk delays cleanup and purge completion, while accepted deletion still blocks access.

### 5. The API reads one authorized scope

`packages/occ/src/agent-audit-reader.ts:withEvidenceRead` holds the session, exact grants and Agent disposition, then asks State for a plan. `postgresUnifiedAudit` captures the catalog pointer and at most 128 hot candidates. It releases the transaction before calling the private reader. The reader accepts only authenticated encrypted requests from OCE, bounds metadata and exact protected responses separately, limits concurrency, rejects replay, and resolves catalog keys internally. The API never receives a user file key or mounts the volume. `deploy/helm/openclaw-enterprise/templates/_helpers.tpl:openclaw.validate` reserves the chart-owned read Secret name and rejects database CA mounts that overlap the API credential directory or the publishing writer’s archive directory. The profile preflight checks the install-time credential boundary before emitting files.

### 6. State merges and confirms disclosure

`packages/occ/src/state/audit-archive-evidence.ts:readArchiveEvidence` scans the digest-checked scoped timeline and follows indexed approval and chat-turn relations, including support outside the page window. For a legacy catalog, it searches the original revision correlation within the chat interval and verifies each candidate segment before matching the completion digest. It verifies the volume marker before and after I/O, the exact index and Parquet membership. State reauthorizes and rechecks generation, hot candidates, retention and exact retry fields after I/O. It merges archived and SQL events before applying the existing v5/v6 projection, order and extra-row pagination. Busy windows advance in bounded segments until the lookahead is known. The v6 projection reads manifests without ciphertext; the existing protected-content endpoint requests one sealed item and opens it with the content key ring after both grants and the session are rechecked. Legacy entries use exact retained SQL content until rebuilt; damaged new-format manifests never fall back. Archive-only protected reads require a matching global identity. Content expires independently. Exact message endpoints use the same selection; Gateway reads also recheck the storage identity. A missing or corrupt required archive returns unavailable without SQL fallback. Catalogs published before the global identity index retain scoped lookup compatibility; reclamation must require complete identity coverage. A required disclosure receipt still commits in the final authorized transaction.

`migrations/0136_audit_review_withholding.sql` retains a scoped digest when contradictory automatic review evidence makes a reason unsafe to disclose. Expiry of one contradictory event cannot make that reason visible again. A single grouped scan backfills historical identities, and a partial expression index bounds insertion and lifecycle lookups. The marker contains no reason text and is released when authorized lifecycle deletion removes the review evidence or completes the Agent purge.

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

- 2026-12-08 13:33: Reconcile sealed content archival with independent credential ownership and mount validation. (authoring-run/8fc0643f-8dc2-4562-bd2c-f86f5e412746 - 5706a1656311b4ddfd23b1d68f0643f0233ec14b)

- 2026-12-08 13:28: Trace independent archive credential ownership and database CA mount validation. (authoring-run/5c1d962f-98d1-49ec-8181-3fba67a6ffb3 - 160655e1c0ab57c58892e24dcafb70f62c455b80)

- 2026-12-08 13:06: Integrate versioned sealed content publication, upgrade recovery and exact protected reads. (authoring-run/8fc0643f-8dc2-4562-bd2c-f86f5e412746 - 160655e1c0ab57c58892e24dcafb70f62c455b80)

- 2026-12-08 13:02: Reconcile private retrieval with guarded archive diagnostics and the API audit settings. (authoring-run/79e9591d-ffc1-4cbc-988c-24d49eb0e1f0 - c218480730f589ff6393fc6e703329dfa69ff8d8)

- 2026-12-08 12:52: Integrate the corrected worker, legacy turn correlations, volume identity and progressing pages. (authoring-run/43901a92-d47f-4110-b71f-c5a81ad0eb17 - 1fa86cf3fa32bc24a333ee3309b9825fe43266e8)

- 2026-12-08 12:51: Trace guarded archive health logging and Collector source classification. (authoring-run/3087b089-bdb6-4223-b25f-acdc284f4d55 - 1fa86cf3fa32bc24a333ee3309b9825fe43266e8)

- 2026-12-08 12:40: Trace exact reservation cursors and retryable catalog reads. (authoring-run/e41a1dae-5ced-41de-85dd-ea97e5c78bdd - ec14638560761000c968fa903cb6fd22c3f90da3)

- 2026-12-08 12:27: Trace expiry progress, bounded retry fallback and ancestor durability. (authoring-run/8ca35036-5dc9-4a6c-bdad-8f5f139c48b0 - 51ea9fc9821b46d5f88313abd0c636abea9c2674)

- 2026-12-08 11:59: Trace publication, lifecycle cleanup and reader handoff. (authoring-run/4d55e813-5887-4a6b-89bd-e3260de27af1 - 32c7228690c0ee93246bcf02aab8f3dcca819fd9)
