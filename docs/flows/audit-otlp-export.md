---
created: "2026-12-09"
updated: "2026-12-16"
last_updated_session: "authoring-run/c8f06c08-556f-4198-838a-d5a08f082e12"
---

# Agent audit export flow

## Overview

After an operator approves export for one Agent, PostgreSQL commits each
queued reference with its ledger row. The worker delivers eligible metadata to
a separate OpenTelemetry (OTel) Collector. Export ends at Collector acceptance
or a terminal outcome. The audit ledger remains authoritative.

## Entry Points

- `migrations/0145_audit_otlp_outbox.sql:occ.enqueue_audit_otlp` runs for single and bulk ledger inserts.
- `apps/controller/src/worker-startup.ts:startWorker` loads the approved Collector connection settings.
- `apps/controller/src/worker/audit-otlp.ts:runAuditOtlp` claims and settles export references.

## Flow

```mermaid
graph TD
  Append["Append audit events"] --> Approved{"Eligible kind and<br/>approved Agent?"}
  Approved -->|Yes| Capacity{"Outbox capacity available?"}
  Approved -->|No| Ledger["Commit ledger rows"]
  Capacity -->|Yes| Queue[("PostgreSQL outbox")]
  Capacity -->|No| Ledger
  Queue --> Configured{"Worker has a Collector<br/>and Native IAM?"}
  Configured -->|No| Pending["Leave references queued"]
  Configured -->|Yes| Claim["Lease up to 32 when<br/>the receiver is ready"]
  Claim --> Current{"Current authority and evidence?"}
  Current -->|No| Cancel["Cancel pending export"]
  Current -->|Yes| TLS["Verify Collector TLS identity"]
  TLS -->|Verified| Send{"Final checks and<br/>renewed lease?"}
  Send -->|Paused, contended, or pre-write abort| Queue
  TLS -->|Peer refused| Health["Settle and report outcome"]
  TLS -->|Transient failure| Retry{"Attempts left?"}
  Send -->|Yes| Receiver["Send allowlisted metadata"]
  Send -->|No| Cancel
  Receiver -->|Retryable response or timeout| Retry
  Retry -->|Yes, after backoff and Retry-After| Claim
  Retry -->|No| Health
  Receiver -->|Acceptance or rejection| Health
  Claim -->|Interrupted send intent| Health
  classDef storage fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef operation fill:#EBF3F0,stroke:#7F9D93,color:#25364A,stroke-width:1px
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  class Queue,Ledger,Pending storage
  class Append,Claim,TLS,Receiver,Health,Cancel operation
  class Approved,Capacity,Configured,Current,Send,Retry gate
```

## Execution Trace

### 1. State queues references with the ledger write

`migrations/0145_audit_otlp_outbox.sql:occ.enqueue_audit_otlp` runs for the
inserted rows in a statement, including bulk appends. It exits before touching
slot or outbox tables when no approvals exist, when no row is an Agent or
Agent-revision non-`api_request` event, or when no row matches an approval.
PostgreSQL rechecks slot occupancy when it locks each row using
`audit_otlp_slots_free` and skips slots another writer holds. If too few slots
are available, the ledger still commits and the statement records an overload
signal. Evidence deletion removes its references.

Writers use the approval ID visible to their statement without waiting for a
concurrent revocation. If the operator rolls back, delivery can proceed.
`occ.revoke_audit_otlp` removes visible references and counts any outstanding
send intents as unconfirmed in the same transaction. The worker
discards any later commit under the old ID when it checks the queue.

### 2. The worker rechecks authorization, retention, and evidence

For stock Helm releases, `deploy/helm/openclaw-enterprise/templates/_helpers.tpl:openclaw.validateAuditOtlpExport`
checks the opt-in settings. It stops the render if any Collector hostname label
starts with `xn--`. With audit and export enabled,
`deploy/helm/openclaw-enterprise/templates/deployments.yaml:320` projects only
the selected Secret keys. The Worker alone mounts the directory and receives
the endpoint, certificate pin and file paths. The directory mount lets
Kubernetes replace the token. The Worker reads the optional CA at startup.

`apps/controller/src/worker-startup.ts:startWorker` reports invalid settings as
`AUDIT_OTLP_CONFIGURATION_INVALID`. Without a Collector, or when
`apps/controller/src/worker.ts:1697` rejects the IAM Driver, the Worker does
not start the export loop. Neither condition disables the database trigger.

`packages/occ/src/state/postgres-audit-otlp.ts:createPostgresAuditOtlp` leases
up to 32 records for one approval using PostgreSQL row locks that skip other
replicas' locked rows, returning `e.action` so non-allowlisted actions settle
without opening TLS. Workers skip paused destinations and loop immediately
while draining revoked rows.

`apps/controller/src/worker/audit-otlp-collector.ts:loadAuditOtlpCollector`
rejects partial configuration, bounds TLS connect (`5s`) and post-write send
(`10s`) separately, verifies the exact receiver certificate and hostname, and
hot-reloads the bearer token file (up to 8 KiB) on disk change before writing
headers.

`packages/occ/src/state/postgres-state.ts:auditOtlpOutbox` runs inside
`transactWithNativeIAMAuthority("read")` with bounded timeouts:

1. `holdPrincipalAccount` locks the human account `FOR SHARE` and cancels if
   disabled or SCIM-deprovisioned.
2. `holdAgentAuditResource` locks the Namespace, Agent (or deleted tombstone),
   and IAM policy. Transient lock contention (`55P03`/`57014`) or an Agent in
   `deleting` status defers cleanly without dropping events or reporting worker
   unavailability.
3. Exact `read_audit` IAM and `legacy_incomplete` history coverage are verified.
4. `pg_advisory_xact_lock_shared('occ-audit-metadata-retention:<installationId>')`
   serializes with concurrent retention policy updates (matching the retention
   writer's lock order) before reading
   `occ.audit_metadata_retention_policy` or updating the outbox.
5. `prepareAuditOtlp` checks destination pauses and `occ.hold_audit_otlp_approval`.
   If paused or locked by a pending operator revocation, it releases still-owned
   unsent rows with `FOR UPDATE SKIP LOCKED` and returns `deferred`. Otherwise
   it selects eligible events, runs allowlisted payload projection before
   setting `sending = true`, and marks only projected IDs as `sending = true`.

Before writing, the worker defers if 20 seconds have elapsed since preparation
began. It reserves 10 seconds for the send within the renewed 30-second lease.
If shutdown or peer disconnect occurs after `prepare` commits `sending = true`
and before writing request bytes, `collector.send` returns `deferred` with the
prepared IDs. The worker calls `outbox.release` to release unlocked rows first.
It clears `lease_id` and `sending` without spending an attempt or changing health
counters. For prepared rows it still owns, the worker waits up to two seconds
per lock so a pending revocation can roll back. If that release fails, the
worker uses `SKIP LOCKED` once more before propagating the error. This lets it
recover rows that became available during the wait even if expiry still locks
another row. After a successful release, the worker settles any remaining
interrupted or ineligible rows from the same claim.

### 3. The worker settles the Collector outcome

`apps/controller/src/worker/audit-otlp.ts:runAuditOtlp` records full Collector
acceptance and immediately checks for more work. A warning with zero rejections
or `partialSuccess: null` counts as acceptance. A completed HTTP 200 with
malformed or oversized JSON settles as `unconfirmed` without replay; a partial
rejection or unexpected protocol upgrade also settles without replay. Transient TLS errors (including handshake
timeout), retryable HTTP statuses, and post-write stream failures retry with
the same event ID, capped backoff, and shared `Retry-After` pauses. Workers
mark expired `sending = true` leases as unconfirmed because the receiver may
have accepted part of the batch before interruption.

## Debugging and Verification

- Run `node --test --test-name-pattern="Agent audit export" tests/integration/production-kubernetes-packaging.test.mjs`
  with Helm and yq to check the rendered Worker and its configuration loader.
  This does not test a live Secret projection or Collector delivery.
- Read `audit.otlp_health` in the worker logs for queue age, overload, failed
  requests, rejected records, unconfirmed attempts, and latest full acceptance.
- Verify persistence at the downstream consumer. A Collector acknowledgment
  confirms the receiver outcome.
- Run `tests/conformance/audit-otlp.test.ts` and `postgres-audit-otlp.test.ts`
  in the disposable `postgres-platform` fixture.

## Related docs

- [Export Agent audit metadata](../guides/topics/audit-export.md)
- [Audit ledger flow](audit-ledger.md)
- [PostgreSQL tests](../testing/postgresql.md)

## Manual Notes

## Changelog

- 2026-12-16 22:46: Document the Helm restriction on Collector hostname labels. (authoring-run/c8f06c08-556f-4198-838a-d5a08f082e12 - f33afb6d0a587c72cc936ffe61310dbf234b303a)
- 2026-12-16 15:02: Trace the stock Helm configuration and Worker-only Secret projection. (authoring-run/0b10ea49-790f-4212-bc7b-434d42ba0be1 - 296f1f205ee5c80c00051b1b868a912289da9974)
- 2026-12-11 21:04: Move export to 0145 and account for revoked send intents. (authoring-run/8eb9b52a-083a-4855-8e3e-51fbb017f0a6 - 78883406355e2e091a55b39964c1b7c3d11255d0)

- 2026-12-11 07:28: Move export to 0143 after retention. (authoring-run/fc086f45-37d7-4a6b-85c8-2eddc5992b4d - 0e66b76552e4da81b5e560065ba5742cae7775e1)

- 2026-12-10 15:19: Trace release of unsent rows when expiry overlaps approval revocation. (authoring-run/e9877a03-4230-4b8d-8fa0-e14a21edc1db - 5e3a108fbf4bebdbeb6bf64e95e97587f782eac4)
- 2026-12-10 23:00: Trace release of unsent records during revocation and handling of unexpected HTTP upgrades. (authoring-run/ef4056d6-8c0f-4fcc-82ea-d55eb7fb0ea7 - 95aa3333097eaff0e1d9d1c7b48b82665e2c7d88)

- 2026-12-10: Renumber outbox migration to 0142; add principal account lock, shared retention advisory lock ordering, pre-write deferred lease release, SKIP LOCKED revocation handling, and bearer token hot-reload.
- 2026-12-10 17:42: Move export after retention in migration 0141 and verify queue recovery. (authoring-run/9704ca80-51bd-4152-b947-13c5e9c2097a - 2ce02d79a259cc7451b7a2a88b63d2a0495bb6ee)
- 2026-12-10 00:47: Trace approval changes, lease renewal and shared Collector pauses. (authoring-run/c88df656-fed9-4c35-a150-7eb337a3968f - bd281b8f2e452f6e5355239df5f76c42506f0d06)
- 2026-12-09 23:37: Trace concurrent slot reservations, locked disclosure checks and Collector warnings. (authoring-run/7dd576a9-0c99-4361-a201-596bf5bf0ec4 - 3c42b6b08212608a7c179504bef344b9ecd37f1f)
- 2026-12-09 22:40: Trace opt-in Agent audit export from ledger append through Collector acceptance. (authoring-run/4c414e66-bc17-402e-a0d3-557e500f9117 - f2afc07ae4a3cbd04fcfd72519f0e02e991e4585)
