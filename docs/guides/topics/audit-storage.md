# Manage audit storage

Sign in with a human session that has `administer` on the Installation.
Use [audit storage status](../../reference/api.md#get-installationauditstoragestatus)
to check the PostgreSQL allocation and writer thresholds. The default metadata
budget is 1 GiB for `occ.audit_events` and `occ.audit_content_descriptors`,
including indexes and TOAST. Each metadata event has an 8 KiB JSON limit.
Concurrent writes can push allocation past a threshold.

| Writer                                  | Advance warning | Refuses new writes |
| --------------------------------------- | --------------: | -----------------: |
| OpenShell                               |             65% |                75% |
| Gateway runtime and content descriptors |             80% |                90% |
| All event sources                       |             90% |               100% |

At `approaching`, check the available disk space in the database host or service,
review retention, and plan capacity before the affected writer reaches its
limit. At `reached`, check [delivery health](../../reference/api.md#get-installationauditdeliveryhealth)
for queued events, oldest queue age, recent acknowledged events per second,
and expiry and purge success or failure. These figures cover the controller
that served the request. Acknowledgements count ordinary background deliveries
over up to 60 completed seconds. A controller restart clears its queue,
delivery measurements, and cleanup health. It reloads the policy and resumes
due PostgreSQL cleanup.

Live and dead event counts are PostgreSQL estimates. Time to each threshold
uses positive relation growth over comparable samples 60 to 300 seconds apart
from the same controller. A changed budget, observed decrease, PostgreSQL restart
or relation rewrite resets the comparison. `null` means the API has no usable
estimate within one year. Check the current byte headroom when this happens.
Encrypted content reports its logical usage and remaining bytes against the
capture policy. Monitor the database host's free disk space separately.

## Change metadata retention

1. Read [audit retention policy](../../reference/api.md#get-installationauditretentionpolicy).
   Metadata defaults to indefinite retention. Read the current
   `metadata.version` and confirm your Installation's evidence requirements
   before shortening the period.
2. [Update the policy](../../reference/api.md#put-installationauditretentionpolicy)
   with `retentionDays` and `expectedVersion`. Use the version you read,
   including `null` for a policy that has never been set. Use
   `confirmHistoryExpiry: true` when setting the first finite period or
   shortening a finite period. History already older than the new period
   becomes eligible for immediate deletion. Use `retentionDays: null` to
   retain remaining metadata indefinitely. The version remains available for
   subsequent updates.
3. If the request returns `409`, read the current policy before retrying.
   If the outcome is unknown, read the current version before deciding whether
   to send another update. OCC commits a policy change together with its audit
   receipt, so the ledger needs write headroom.

OCC expires metadata in batches of 100 events. An event with unexpired
protected content stays until that content expires. Use the separate capture
policy for new encrypted content. Accepted Agent purges follow their own
permission and lifecycle.

## Recover capacity after expiry or purge

PostgreSQL can reuse space below the write threshold after ordinary vacuum.
Physical allocation can stay at the threshold even after every eligible row is
deleted. A database administrator can check the effective budget and allocation:

```sql
SELECT occ.audit_metadata_used_bytes() AS used_bytes,
       occ.control_plane_audit_max_bytes() AS max_bytes,
       occ.control_plane_audit_capacity_available() AS accepts_new_events;
```

If allocation stays high, check for transactions that hold old snapshots and
check vacuum progress. If the database has enough disk space, raise
`occ.control_plane_audit_max_bytes` in bytes, restart the API and worker to
refresh their connections, and check the affected threshold again.
For persistent allocated space, plan database compaction with the database
administrator. A table rewrite such as `VACUUM FULL` needs an exclusive lock
and temporary disk space. Check that current evidence stays readable and that
new writes succeed after maintenance. A full ledger can block bootstrap and
operations that require an audit receipt. Background delivery can recover held
events within its queue and retry limits.

An older database backup can contain evidence that a later expiry or purge
removed. Audit recovery from an older snapshot is unverified. Keep a restored
database isolated from readers and review its retention policy, purge state, and
access against the current Installation before admitting traffic.
