# Export Agent audit metadata

Audit export is off by default. The worker uses PostgreSQL State and Native IAM.
Give the export principal a direct `read_audit` grant on the exact Agent. A
database operator must also approve that Agent for the specific Collector.
The approval binds the Installation, Namespace, Agent, and principal IDs to
the destination ID. The application database role cannot add or revoke
approvals. Ledger appends queue new eligible events after approval.

## Helm boundary

The stock Helm chart does not expose `OCC_AUDIT_OTLP_*` worker environment
variables, mount Collector token or CA Secrets on the worker, or manage
database approvals yet. Enabling audit export in Kubernetes currently requires
a custom worker deployment manifest (with dedicated Collector Secrets and
egress policy) and manual SQL approval management run as a database operator
(`occ_migrator` or the `occ.audit_otlp_approvals` table owner).

## Configure the worker

Set all required worker environment variables together and mount the configured
files. Setting any `OCC_AUDIT_OTLP_*` variable without a valid
`OCC_AUDIT_OTLP_ENDPOINT` disables export with an
`AUDIT_OTLP_CONFIGURATION_INVALID` diagnostic.

| Variable                     | Value                                                                                                                                                                                                                       |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OCC_AUDIT_OTLP_ENDPOINT`    | Canonical HTTPS URL of the audit Collector's `/v1/logs` receiver (`https://<host>[:<port>]/v1/logs`), with a lowercase multi-label DNS host, no explicit `:443`, and no query, fragment, or userinfo. Unset stops delivery. |
| `OCC_AUDIT_OTLP_CERT_SHA256` | SHA-256 fingerprint of the approved receiver leaf certificate, in lowercase hexadecimal without separators.                                                                                                                 |
| `OCC_AUDIT_OTLP_TOKEN_FILE`  | Absolute path to a dedicated bearer token file (up to 8 KiB). The worker hot-reloads the token when the file changes on disk.                                                                                               |
| `OCC_AUDIT_OTLP_CA_FILE`     | Optional absolute path to the public Certificate Authority bundle. The worker otherwise uses Node.js default trust. Rotating the CA bundle requires a worker restart.                                                       |

In production, DNS resolution rejects loopback, unspecified, link-local, and
multicast IPv4/IPv6 addresses, IP literals, and `.localhost` names. In
development mode, `localhost` resolves only to `127.0.0.1` or `::1`.

Compute the destination ID by hashing the exact endpoint, one newline, and the
configured fingerprint with SHA-256 (with no trailing newline):

```sh
printf '%s\n%s' "$OCC_AUDIT_OTLP_ENDPOINT" "$OCC_AUDIT_OTLP_CERT_SHA256" | sha256sum
```

A database operator (`occ_migrator` or table owner) binds the resulting hex
digest with a parameterized statement:

```sql
INSERT INTO occ.audit_otlp_approvals
  (installation_id, namespace_id, agent_id, principal_id, destination_id)
VALUES ($1, $2, $3, $4, $5);
```

Approvals are immutable: updating a row is rejected. Remove the approval by its
ID (`DELETE`) to revoke export and discard pending references. For endpoint,
principal, or leaf certificate rotation, `DELETE` the old approval and `INSERT`
one for the new binding. Mount Collector credentials only on the worker.
Use a dedicated authenticated logs receiver. Approval pins the endpoint and
certificate. If the receiver routes by bearer token, rotate the token only
within the approved tenant. The
[local Collector example](../../../deploy/logging/audit-otlp.local.yaml) uses a
diagnostic exporter for disposable verification.

Invalid worker connection settings or an unsupported IAM Driver disable delivery
and produce an `audit.otlp_health` diagnostic. Ordinary worker reconciliation
continues.

## Verify delivery

Read `audit.otlp_health` in the worker logs. The operational Collector filters
out this event. The worker reports backlog (up to 4,096 references), oldest
pending age in seconds, failed deliveries, rejected records, unconfirmed
attempts, and latest full Collector acceptance across the Installation.
`overloadedWrites` counts statements that could not reserve enough slots,
including slots held by concurrent writers. Export can miss records in this
case. The ledger keeps the evidence. A rolled-back statement can increment this
counter.

When the Collector returns a retryable status with `Retry-After`, all workers
pause new sends to that destination for the requested time, up to five minutes.
Requests already in flight can finish. New references share the same queue.
Monitor the backlog during a pause. Once the queue fills, missed exports have no
automatic backfill.

The worker reports permanent rejection, partial rejection, and unconfirmed
responses separately. A warning with zero rejections counts as acceptance.
The worker tries each record up to eight times. Waiting for the Collector,
lock contention, disconnect during final authorization, or authorization itself uses no
additional attempts. Connection and token read failures can cost an attempt.
If a worker cannot clear a committed send intent, lease recovery counts
the batch as unconfirmed. Generic API request records stay in the ledger. Disabled
or SCIM-deprovisioned human principals and deleted Agents with
`legacy_incomplete` audit history coverage cannot export metadata. The worker
exports allowlisted identifiers, scope, action, kind, outcome, and timestamp
from new Agent and Agent revision events. Actor, session, tool name and
content are omitted. The Collector receives no ledger
credentials. Full Collector acceptance only acknowledges the receiver. A
downstream system must verify persistence and can deduplicate retries by
`audit.event.id`. The final database transaction authorizes a batch before the
HTTP write. Revocation, expiry and accepted purge apply to pending work.
A batch authorized before the change can still reach the Collector. Deleting
an approval counts its outstanding send intents as unconfirmed. The worker
defers a send if preparation takes 20 seconds or longer.

See the [audit export flow](../../flows/audit-otlp-export.md) for lease and delivery outcomes.
