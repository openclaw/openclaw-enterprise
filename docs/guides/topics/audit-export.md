# Export Agent audit metadata

Audit export is off by default. The worker uses PostgreSQL State and Native IAM.
Give the export principal a direct `read_audit` grant on the exact Agent. A
database operator must also approve that Agent for the specific Collector.
The approval binds the Installation, Namespace, Agent, and principal IDs to
the destination ID. The application database role cannot add or revoke
approvals. Ledger appends queue new eligible events after approval.

<a id="helm-boundary"></a>

## Configure export with Helm

First enable [Control Plane audit](../../reference/settings/production.md#control-plane-audit).
Confirm that the Worker can reach the approved HTTPS logs receiver. The export
settings do not configure that Collector, change network access, grant
`read_audit` or manage database approvals. The logging Collector is separate.

In the release namespace, store the raw token (without `Bearer `) in a dedicated
Secret. For a private certificate authority (CA), select a public PEM bundle
from a separate Secret. Never put token or certificate contents in Helm values.

For `controlPlaneAudit.otlpExport.endpoint`, use a lowercase, multi-label ASCII
DNS hostname. The chart cannot validate internationalized domain names for
this option. It rejects any label that starts with `xn--`, including valid
A-labels such as `xn--bcher-kva`.

Add this block to your [production values](../../../deploy/examples/production/values.yaml).
Replace the example URL, leaf certificate fingerprint and Secret references:

```yaml
controlPlaneAudit:
  enabled: true
  otlpExport:
    enabled: true
    endpoint: https://collector.example.invalid:4318/v1/logs
    certSha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    tokenSecretName: audit-export-token
    tokenSecretKey: collector.token
    # Omit both CA fields for Node.js default trust.
    caSecretName: audit-export-roots
    caSecretKey: roots.pem
```

For an existing release, make this change separately from an
[image upgrade](../deploy/production-upgrade.md#include-reviewed-settings).
The image upgrade helper does not accept export changes in `--candidate-values`.
Use the installed release’s chart with export support. Keep the images and
Installation unchanged. Render the complete values for your release and namespace:

```sh
helm template oce deploy/helm/openclaw-enterprise --namespace openclaw-system \
  --is-upgrade -f site-values.yaml
```

Only the Worker should have the settings below and the read-only
`/etc/openclaw/audit-otlp` mount. Helm validates the references, not the
Secret contents. A missing Secret or key can prevent the Pod from starting.
Apply the reviewed values with `helm upgrade` on the intended cluster.
After Kubernetes projects a token update, the Worker reads it before the next
send. Restart the Worker after changing the CA bundle in place.

To stop delivery, remove `otlpExport` from the complete values or replace it
with `otlpExport: {enabled: false}`. Do not reuse old Collector fields.
Apply the upgrade and wait for the previous Worker to stop. This does not
revoke approvals: eligible writes can still fill the outbox.

## Configure the worker

Without Helm, set the required Worker variables together and mount the files.
Setting any `OCC_AUDIT_OTLP_*` variable without a valid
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
