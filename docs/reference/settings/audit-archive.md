# Audit archive storage

On a new single-node Helm installation, `auditArchive.enabled: auto` requests a private
`ReadWriteOnce` claim and runs a separate archive Job. Publication is independently opt-in; audit collection remains off by default and source SQL rows are retained.

| Helm value                                   | Default   | Behavior                                                                                                                                                                                                           |
| -------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `auditArchive.enabled`                       | `auto`    | New installs enable storage. On upgrade, Helm preserves the archive identity ConfigMap found by live lookup; a legacy installation remains disabled until explicitly set to `true`. `false` disables the workload. |
| `auditArchive.size`                          | `10Gi`    | Positive claim request; this packaging default is not a measured retention budget.                                                                                                                                 |
| `auditArchive.storageClass`                  | empty     | Use the cluster default. Select a class by name, or use `-` for no class.                                                                                                                                          |
| `auditArchive.existingClaim`                 | empty     | Use an operator-owned claim instead of creating one. Preserve its identity on upgrades.                                                                                                                            |
| `auditArchive.publication.enabled`           | `false`   | Enable the State publisher in a separate writer Job with application database access.                                                                                                                              |
| `auditArchive.publication.minimumAgeSeconds` | `604800`  | Copy committed metadata at least seven days old absent pressure.                                                                                                                                                   |
| `auditArchive.publication.pressurePercent`   | `85`      | Copy younger committed metadata when audit-event and descriptor relations reach this percentage of the metadata quota.                                                                                             |
| `auditArchive.locationId`                    | `primary` | Stable internal ID for the private directory. Keep it unchanged while files refer to it.                                                                                                                           |

The claim is a retained provisioning hook: after mandatory install readiness, or
ahead of an explicitly opted-in upgrade. Helm 3.19.2 does not wait for a PVC hook
to bind. The archive Job is an ordinary release resource, so Helm's normal
`--wait` continues to check mandatory services without waiting for archive readiness.
Do not use `--wait-for-jobs`: archive Jobs are intentionally long-running. When publication is enabled, the writer and read-only reader run in separate Jobs, colocated on one node for the `ReadWriteOnce` claim. Only the writer has database credentials and database egress; the reader can reach only DNS and the writer status service. The writer retains the exclusive lock and retry wrapper.

Disabling or uninstalling the release removes the Job and its writer; the claim
and data remain. A rollback selects the target revision's Job (or no Job) and keeps
the claim. Kubernetes garbage collection can finish pod termination after Helm returns.
The writer holds a filesystem lock, so replacement Jobs cannot write concurrently.
It retries lock creation with capped backoff after temporary volume faults; status
remains unavailable until the lock is held.
A failed provisioning API request is still a Helm failure; reconcile its receipt
rather than repeating an uncertain install. Pending, missing, full or read-only
storage affects archive status only.

Helm needs read access to the archive identity ConfigMap on upgrades and the retained
claim on reinstall or re-enablement. Managed claims record their location ID in
`openclaw.dev/archive-location-id`; Helm verifies release ownership, restores that ID,
size and class, and rejects conflicts. The no-class value `-` matches an empty Kubernetes
StorageClass name. For an operator-owned claim, preserve its original location ID.
The managed claim name is reserved on install; omit `existingClaim` to restore it.
The coordinated upgrader freezes the
resolved identity and provisioning choice in its candidate values before both renders.
Legacy `--reuse-values` releases without an archive map remain disabled. The API
and ordinary worker have no archive mount or startup check. Helm supplies
`OCC_CHART_AUDIT_ARCHIVE` to the API for on-demand status; it is not an operator input.

Back up the claim separately from PostgreSQL; a volume alone is not a recovery plan.

## Check availability

When Control Plane audit is enabled, an authorized administrator can call
`GET /installation/audit-storage-status`. Its `archive` field reports
`available`, `missing`, `read_only`, `full`, `unavailable`, or `disabled`,
plus the location ID and observed filesystem capacity. A pending claim or
unreachable service reports `unavailable`. These are point-in-time observations,
not a promise that the next write will succeed. With audit off, inspect the claim
and archive Pod directly; the private service exposes status at `/internal/audit-archive/status`. Its separate evidence endpoint requires an OCE-owned credential and authenticated encrypted requests. An independent scheduled Job initializes the chart-owned Secret. The API and reader mount it optionally and reload the credential for each read, so provisioning failure does not block startup and later recovery needs no reinstall. Offline and live manifests contain no credential value. The dedicated Secret name cannot be shared with another credential setting. When a database CA is configured, its mount must not equal, contain, or sit inside the active archive credential directory (`/etc/openclaw/audit-archive`) or the publishing writer’s archive directory (`/var/lib/openclaw/audit-archive`).

During an upgrade, an older archive service can omit newer status fields. OCE
reports those fields as unknown and preserves the validated state and capacity.
An explicitly malformed field makes the reply unavailable.

`usedBytes` measures allocated blocks on the **whole containing filesystem**.
`availableBytes` measures blocks available to the writer; reserved blocks can
make `usedBytes + availableBytes` smaller than `totalBytes`. These values do
not measure archive files alone, a PVC quota, snapshots, or backup storage.
OCE does not scan archive directories to answer a status request.

`estimatedDaysLeft` is unknown (`null`) until the same API process has two
successful samples at least 60 seconds apart for the same location and total
capacity, with a decrease in available bytes. `sampleWindowSeconds` identifies
the measured interval. The estimate assumes that the observed filesystem
consumption rate continues. Other filesystem users can change it. A restart,
capacity change, outage, or nonpositive consumption leaves the estimate unknown.

When publication is enabled, `progress` is a bounded measurement for the archive writer process. Completed counts reset on restart; this is not an Installation-wide backlog. Without publication, progress is unknown.

If storage is unavailable, inspect the claim binding, StorageClass, Pod events,
filesystem permissions, and free space. The API and worker still start without
the claim. Publication copies committed audit metadata into private immutable Parquet files and existing sealed content into separate protected files. It retains PostgreSQL originals and stores no content keys or plaintext. The Agent audit API merges verified archive metadata with PostgreSQL without mounting the claim. If required archived evidence is missing or corrupt, affected reads return `503`; retained SQL copies are not used as a fallback. The existing protected endpoint checks both direct grants; content expires independently. Legacy entries use exact retained SQL content until rebuilt; damaged new-format files never fall back. Expiry or an accepted purge invalidates the catalog; cleanup must finish before purge reports completion. If the writer is unavailable, purge remains pending and access stays blocked. Back up PostgreSQL and the archive together. See the [publication flow](../../flows/audit-archive.md) for the State and reader handoff. Retryable slow or failed jobs reduce their batch size durably, with failures reported through progress.
