---
created: "2026-12-09"
updated: "2026-12-09"
last_updated_session: "authoring-run/4c414e66-bc17-402e-a0d3-557e500f9117"
---

# Agent audit export flow

## Overview

When an operator approves export for an exact Agent, PostgreSQL queues
references to newly written metadata. The worker delivers eligible records to
a separate OpenTelemetry (OTel) Collector. Export ends at Collector acceptance
or a terminal outcome. The audit ledger remains authoritative.

## Entry Points

- `migrations/0138_audit_otlp_outbox.sql:occ.enqueue_audit_otlp` runs for single and bulk ledger inserts.
- `apps/controller/src/worker-startup.ts:startWorker` loads the approved Collector connection settings.
- `apps/controller/src/worker/audit-otlp.ts:runAuditOtlp` claims and settles export references.

## Flow

```mermaid
graph TD
  Append["Append audit events"] --> Approved{"Exact Agent scope approved?"}
  Approved -->|Yes| Capacity{"Outbox capacity available?"}
  Approved -->|No| Ledger["Commit ledger rows"]
  Capacity -->|Yes| Queue["Commit references with ledger rows"]
  Capacity -->|No| Ledger
  Queue --> Claim["Worker leases a bounded batch"]
  Claim --> Current{"Current authority and evidence?"}
  Current -->|No| Cancel["Cancel pending export"]
  Current -->|Yes| TLS["Verify Collector TLS identity"]
  TLS -->|Verified| Send{"Final checks and send intent committed?"}
  TLS -->|Peer refused| Health["Settle and report outcome"]
  TLS -->|Transient failure| Queue
  Send -->|Yes| Receiver["Send allowlisted metadata"]
  Send -->|No| Cancel
  Receiver -->|Retryable response or timeout| Queue
  Receiver -->|Acceptance or rejection| Health
  Claim -->|Interrupted send intent| Health
```

## Execution Trace

### 1. State queues references with the ledger write

`migrations/0138_audit_otlp_outbox.sql:occ.enqueue_audit_otlp` runs for the
inserted rows in a statement, including bulk appends. It reserves available
slots without waiting for other writers' slot reservations. If capacity is
unavailable, the ledger still commits and the statement records an overload
signal. Approval revocation and evidence deletion cascade to their pending
references.

### 2. The worker rechecks authorization and evidence

`packages/occ/src/state/postgres-audit-otlp.ts:createPostgresAuditOtlp` leases
up to 32 records for one approval using PostgreSQL row locks that skip other
replicas' locked rows. The worker cancels expired, revoked, or purged work
before connecting.

`apps/controller/src/worker/audit-otlp-collector.ts:loadAuditOtlpCollector`
verifies the exact receiver certificate and hostname.
`apps/controller/src/worker.ts:prepareAuditExport` uses the existing Native
IAM authority transaction to check exact Agent metadata access again. State
rechecks the approval and destination, evidence ownership, current metadata
retention, and accepted purge. It commits send intent. The worker sends
allowlisted metadata after the transaction closes.

### 3. The worker settles the Collector outcome

`apps/controller/src/worker/audit-otlp.ts:runAuditOtlp` records full Collector
acceptance. A partial response settles the batch with its rejection count and
prohibits retry. Transient failures and response timeouts can retry with the
same event ID and a bounded backoff. An expired lease can recover work that
stopped before send intent. The worker settles interrupted send intent as
unconfirmed because the receiver may have returned partial success before the
interruption.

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

- 2026-12-09 22:40: Trace opt-in Agent audit export from ledger append through Collector acceptance. (authoring-run/4c414e66-bc17-402e-a0d3-557e500f9117 - f2afc07ae4a3cbd04fcfd72519f0e02e991e4585)
