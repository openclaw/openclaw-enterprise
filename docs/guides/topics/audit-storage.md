# Manage audit storage

Sign in with a human session that has `administer` on the Installation.
Use [audit storage status](../../reference/api.md#get-installationauditstoragestatus)
to check the PostgreSQL allocation and writer thresholds. The default metadata
budget is 1 GiB for `occ.audit_events` and `occ.audit_content_descriptors`,
including indexes and TOAST. Each metadata event has an 8 KiB JSON limit.
PostgreSQL checks allocation before admitting a row. Page and index growth
can take allocation past a threshold, especially with a small budget. Monitor
free disk space separately.

| Writer                                  | Advance warning | Refuses new writes |
| --------------------------------------- | --------------: | -----------------: |
| OpenShell                               |             65% |                75% |
| Gateway runtime and content descriptors |             80% |                90% |
| Other events                            |          80–89% |             90–99% |
| Retention change receipts               |             90% |               100% |

The default budget reserves 1% for retention receipts. On small budgets,
PostgreSQL targets at least 32 KiB, rounded up to a whole percent and
capped at 10%. Check `writerThresholdPercent.ordinaryEvents` for the exact
cutoff for other events. `occ.control_plane_audit_capacity_available()` is
lock-free; PostgreSQL serializes event admission only within 128 KiB of the
ordinary cutoff, for retention receipts using the reserve, or below a
3,276,800-byte budget (where events and descriptors share an admission lock
from the first write).

At `approaching`, review retention and plan capacity. At `reached`, check
[delivery health](../../reference/api.md#get-installationauditdeliveryhealth)
for queue size, oldest queued event and loss counts. Encrypted content
has a separate capture budget.

Check expiry and purge on each controller. A restart clears process-local
health and the in-memory queue. The controller reloads the saved policy and
resumes cleanup.

| Cleanup state | What happened on the last check                                                          |
| ------------- | ---------------------------------------------------------------------------------------- |
| `unknown`     | This controller has no result yet.                                                       |
| `idle`        | The check succeeded with no work due.                                                    |
| `progressing` | The batch committed removals.                                                            |
| `waiting`     | Work remains but the batch made no progress. Check locks and protected content.          |
| `failed`      | The controller could not confirm a successful batch. Check database health and timeouts. |

Only `idle` and `progressing` advance `lastSuccessAt`. A waiting batch
preserves the previous failure count.

## Change metadata retention

If a database operator previously set retention through SQL, check
`occ.audit_metadata_retention_policy.retention_days` before upgrading.
A value above 36,500 days stops the migration and preserves the existing policy.
Resolve it with the owner of the retention policy before retrying.

Upgrade every API replica before setting a finite period. If a finite policy
already exists, suspend audit reads until every replica enforces withholding.
An older reader can expose a tool review explanation after contradictory
evidence expires, even if you return to indefinite retention. Avoid rolling
back to that reader.

1. Read [audit retention policy](../../reference/api.md#get-installationauditretentionpolicy).
   Metadata defaults to indefinite retention. Read the current
   `metadata.version` and confirm your Installation's evidence requirements
   before shortening the period.
2. [Update the policy](../../reference/api.md#put-installationauditretentionpolicy)
   with `retentionDays` (an integer from `1` to `36500`, or `null` for
   indefinite retention) and `expectedVersion`. Use the version you read,
   including `null` for a policy that has never been set. Use
   `confirmHistoryExpiry: true` when setting the first finite period or
   shortening a finite period. History already older than the new period
   becomes eligible for immediate deletion. Use `retentionDays: null` to
   retain remaining metadata indefinitely. The version remains available for
   subsequent updates.
3. If the request returns `409`, read the current policy before retrying.
   If the outcome is unknown, read the current version before deciding whether
   to send another update. OCC commits a policy change together with its audit
   receipt. Only these receipts can use the reserve. At the
   full limit, a change returns `503 AUDIT_CAPACITY_EXCEEDED` and the previous
   policy stays in effect. Restore capacity before retrying.

OCC expires metadata in batches of up to 100 events. An event with unexpired
protected content stays until that content expires. Use the separate capture
policy for new encrypted content. Accepted Agent purges follow their own
permission and lifecycle.

OCC keeps the Namespace and Agent IDs and a digest identifying each conflicting
automatic review until an authorized Agent audit purge. This prevents replay
from restoring the explanation. These records contain no explanation and sit
outside the metadata budget. OCC cannot recover conflicts erased before upgrade.

## Recover capacity after expiry or purge

PostgreSQL can reuse space below the write threshold after ordinary vacuum.
Physical allocation can stay at the threshold even after every eligible row is
deleted. A database administrator can check the effective budget and allocation
without blocking audit writers:

```sql
SELECT occ.audit_metadata_used_bytes() AS used_bytes,
       occ.control_plane_audit_max_bytes() AS max_bytes,
       occ.control_plane_audit_capacity_available() AS accepts_ordinary_events;
```

If allocation stays high, check for transactions that hold old snapshots and
check vacuum progress. If the database has enough disk space, raise
`occ.control_plane_audit_max_bytes` to a positive integer of up to 16 digits
in bytes. Restart the API and worker to refresh their connections, then check
the affected threshold again.
For persistent allocated space, plan database compaction with the database
administrator. A table rewrite such as `VACUUM FULL` needs an exclusive lock
and temporary disk space. Check that current evidence stays readable and that new writes succeed after
maintenance. Ordinary writes, including bootstrap and required disclosure
receipts, stop at the `ordinaryEvents` 90–99% cutoff, while retention policy
changes stop at 100%. Background delivery can recover held events within its
queue and retry limits.

An older database backup can contain evidence that a later expiry or purge
removed. Audit recovery from an older snapshot is unverified. Keep a restored
database isolated from readers and review its retention policy, purge state, and
access against the current Installation before admitting traffic.
