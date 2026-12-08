# Audit archive storage

On a new single-node Helm installation, `auditArchive.enabled: auto` requests a private
`ReadWriteOnce` claim and runs a separate archive Pod. This prepares storage only:
audit collection remains off by default, and no events are archived or removed.

| Helm value                   | Default   | Behavior                                                                                                                                                                                                             |
| ---------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auditArchive.enabled`       | `auto`    | New installs enable storage. On upgrade, Helm preserves a chart-owned archive Deployment found by live lookup; a legacy installation remains disabled until explicitly set to `true`. `false` disables the workload. |
| `auditArchive.size`          | `10Gi`    | Positive claim request; this packaging default is not a measured retention budget.                                                                                                                                   |
| `auditArchive.storageClass`  | empty     | Use the cluster default. Select a class by name, or use `-` for no class.                                                                                                                                            |
| `auditArchive.existingClaim` | empty     | Use an operator-owned claim instead of creating one. Preserve its identity on upgrades.                                                                                                                              |
| `auditArchive.locationId`    | `primary` | Stable internal ID for the private directory. Keep it unchanged while files refer to it.                                                                                                                             |

The generated claim has Helm's `keep` policy. Disabling or uninstalling the
workload does not authorize deleting the claim or its data. Helm needs permission
to look up the archive Deployment during an ordinary upgrade. For offline
renderers or GitOps, set `enabled: true` explicitly for an existing archive setup.
The API and ordinary worker have no archive mount or startup check. Helm supplies
`OCC_CHART_AUDIT_ARCHIVE` to the API for on-demand status; it is not an operator input.

Back up the claim separately from PostgreSQL; a volume alone is not a recovery plan.

## Check availability

When Control Plane audit is enabled, an authorized administrator can call
`GET /installation/audit-storage-status`. Its `archive` field reports
`available`, `missing`, `read_only`, `full`, `unavailable`, or `disabled`,
plus the location ID and observed filesystem capacity. A pending claim or
unreachable service reports `unavailable`. These are point-in-time observations,
not a promise that the next write will succeed. With audit off, inspect the claim
and archive Pod directly; the private service exposes a status-only endpoint at
`/internal/audit-archive/status`.

If storage is unavailable, inspect the claim binding, StorageClass, Pod events,
filesystem permissions, and free space. The API and worker still start without
the claim. OCE does not move or remove PostgreSQL events in this release.
