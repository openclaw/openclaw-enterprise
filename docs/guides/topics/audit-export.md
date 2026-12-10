# Export Agent audit metadata

Audit export is off by default. The worker uses PostgreSQL State and Native IAM.
Give the export principal a direct `read_audit` grant on the exact Agent. A
database operator must also approve that Agent for the specific Collector.
The approval binds the Installation, Namespace, Agent, and principal IDs to
the destination ID. The application database role cannot add or revoke
approvals. Ledger appends queue new eligible events after approval.

## Configure the worker

Set these worker environment variables and mount the configured files.

| Variable                     | Value                                                                                                                                                                                            |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `OCC_AUDIT_OTLP_ENDPOINT`    | Canonical HTTPS URL of the audit Collector's `/v1/logs` receiver, with a DNS host and no query, fragment, or user information. An unset URL stops delivery. Remove approvals to stop enqueueing. |
| `OCC_AUDIT_OTLP_CERT_SHA256` | SHA-256 fingerprint of the approved receiver leaf certificate, in lowercase hexadecimal without separators.                                                                                      |
| `OCC_AUDIT_OTLP_TOKEN_FILE`  | Absolute path to a dedicated bearer token file.                                                                                                                                                  |
| `OCC_AUDIT_OTLP_CA_FILE`     | Optional absolute path to the public Certificate Authority bundle. The worker otherwise uses the worker's default Node.js trust store.                                                           |

Compute the destination ID by hashing the exact endpoint, one newline, and
the configured fingerprint with SHA-256. A database operator can bind the result
with a parameterized statement.

```sql
INSERT INTO occ.audit_otlp_approvals
  (installation_id, namespace_id, agent_id, principal_id, destination_id)
VALUES ($1, $2, $3, $4, $5);
```

Remove the approval by its ID to revoke export and discard pending references.
For endpoint or leaf certificate rotation, remove the old approval and add one
for the new destination ID. Mount Collector credentials only on the worker.
Configure a dedicated authenticated logs receiver and audit pipeline. The
[local Collector example](https://github.com/openclaw/openclaw-enterprise/blob/main/deploy/logging/audit-otlp.local.yaml)
uses a diagnostic exporter for disposable verification.

Invalid worker connection settings or an unsupported IAM Driver disable delivery
and produce an `audit.otlp_health` diagnostic. Ordinary worker reconciliation
continues.

## Verify delivery

Read `audit.otlp_health` in the worker logs. The operational Collector filters
out this event. The worker reports backlog (up to 4,096 references),
oldest pending age in seconds, failed deliveries, rejected records, unconfirmed
attempts, and latest full Collector acceptance across the Installation.
`overloadedWrites` counts statements that could not reserve enough slots,
including slots held by concurrent writers. Export can miss records in this
case. The ledger keeps the evidence. A rolled-back statement can increment this counter.

When the Collector returns a retryable status with `Retry-After`, all workers
pause new sends to that destination for the requested time, up to five minutes.
Requests already in flight can finish. New references share the same queue.
Monitor the backlog during a pause. Once the queue fills, missed exports
have no automatic backfill.

The worker reports permanent rejection, partial rejection, and unconfirmed
responses separately. A warning with zero rejections counts as acceptance.
The worker tries each record up to eight times. Waiting for the Collector
or for authorization uses no additional attempts. Generic API request records
stay in the ledger. The worker exports allowlisted
identifiers, scope, action, kind, outcome, and timestamp from new Agent and
Agent revision events. The Collector receives no ledger credentials. Full Collector
acceptance only acknowledges the receiver. A downstream system must verify
persistence and can deduplicate retries by `audit.event.id`. A request already
in flight can reach the approved receiver while authority or retention changes.
Revocation, expiry and accepted purge apply to pending sends.

See the [audit export flow](../../flows/audit-otlp-export.md) for lease and delivery outcomes.
