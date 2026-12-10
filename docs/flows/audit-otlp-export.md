---
created: "2026-12-09"
updated: "2026-12-10"
last_updated_session: "authoring-run/9704ca80-51bd-4152-b947-13c5e9c2097a"
---

# Agent audit export flow

## Overview

After an operator approves export for one Agent, PostgreSQL commits each
queued reference with its ledger row. The worker delivers eligible metadata to
a separate OpenTelemetry (OTel) Collector. Export ends at Collector acceptance
or a terminal outcome. The audit ledger remains authoritative.

## Entry Points

- `migrations/0141_audit_otlp_outbox.sql:occ.enqueue_audit_otlp` runs for single and bulk ledger inserts.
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
  Queue --> Claim["Lease up to 32 when<br/>the receiver is ready"]
  Claim --> Current{"Current authority and evidence?"}
  Current -->|No| Cancel["Cancel pending export"]
  Current -->|Yes| TLS["Verify Collector TLS identity"]
  TLS -->|Verified| Send{"Final checks and<br/>renewed lease?"}
  Send -->|Paused or approval locked| Queue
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
  class Queue,Ledger storage
  class Append,Claim,TLS,Receiver,Health,Cancel operation
  class Approved,Capacity,Current,Send,Retry gate
```

## Execution Trace

### 1. State queues references with the ledger write

`migrations/0141_audit_otlp_outbox.sql:occ.enqueue_audit_otlp` runs for the
inserted rows in a statement, including bulk appends. It leaves API request
records in the ledger and queues no references for them. PostgreSQL rechecks slot
occupancy when it locks each row and skips slots another writer holds.
If too few slots are available, the ledger still commits and the statement
records an overload signal. Evidence deletion removes its references.

Writers use the approval ID visible to their statement without waiting for a
concurrent revocation. If the operator rolls back, delivery can proceed.
`occ.revoke_audit_otlp` removes visible references on revocation. The worker
discards any later commit under the old ID when it checks the queue.

### 2. The worker rechecks authorization and evidence

`packages/occ/src/state/postgres-audit-otlp.ts:createPostgresAuditOtlp` leases
up to 32 records for one approval using PostgreSQL row locks that skip other
replicas' locked rows. Workers skip paused destinations. The worker cancels
expired, revoked, or purged work before connecting.

`apps/controller/src/worker/audit-otlp-collector.ts:loadAuditOtlpCollector`
verifies the exact receiver certificate and hostname.
`packages/occ/src/state/postgres-state.ts:auditOtlpOutbox` uses the existing Native
IAM authority transaction to check exact Agent metadata access again. State
rechecks the destination, evidence ownership, current metadata retention,
and accepted purge. `occ.hold_audit_otlp_approval` holds the approval for
the final transaction. If the approval is locked or the receiver has paused,
State releases unsent work without charging an attempt. Otherwise it renews
the matching lease and commits send intent. A worker that lost the lease to
another replica cannot send or settle that work. The worker sends allowlisted
metadata after the transaction closes.

### 3. The worker settles the Collector outcome

`apps/controller/src/worker/audit-otlp.ts:runAuditOtlp` records full Collector
acceptance and immediately checks for more work. A warning with zero
rejections counts as acceptance. A partial rejection settles the batch
without replay. After a transient failure or response timeout, the worker
retries with the same event ID. State saves the retry time for each reference
and applies the Collector's `Retry-After` to all workers for that destination.
Workers can reclaim an expired lease before send intent without spending
a retry. They mark interrupted sends as unconfirmed because the receiver
may have returned partial success before the interruption.

## Debugging and Verification

- Read `audit.otlp_health` in the worker logs for queue age, overload, failed
  requests, rejected records, unconfirmed attempts, and latest full acceptance.
- Verify persistence at the downstream consumer. A Collector acknowledgment
  confirms the receiver outcome.
- Run `postgres-audit-otlp.test.ts` in the disposable `postgres-platform` fixture.

## Related docs

- [Export Agent audit metadata](../guides/topics/audit-export.md)
- [Audit ledger flow](audit-ledger.md)
- [PostgreSQL tests](../testing/postgresql.md)

## Manual Notes

## Changelog

- 2026-12-10 17:42: Move export after retention in migration 0141 and verify queue recovery. (authoring-run/9704ca80-51bd-4152-b947-13c5e9c2097a - 2ce02d79a259cc7451b7a2a88b63d2a0495bb6ee)

- 2026-12-10 00:47: Trace approval changes, lease renewal and shared Collector pauses. (authoring-run/c88df656-fed9-4c35-a150-7eb337a3968f - bd281b8f2e452f6e5355239df5f76c42506f0d06)
- 2026-12-09 23:37: Trace concurrent slot reservations, locked disclosure checks and Collector warnings. (authoring-run/7dd576a9-0c99-4361-a201-596bf5bf0ec4 - 3c42b6b08212608a7c179504bef344b9ecd37f1f)
- 2026-12-09 22:40: Trace opt-in Agent audit export from ledger append through Collector acceptance. (authoring-run/4c414e66-bc17-402e-a0d3-557e500f9117 - f2afc07ae4a3cbd04fcfd72519f0e02e991e4585)
