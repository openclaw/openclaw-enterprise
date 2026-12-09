# Audit archive storage

Archive storage is off by default on installs and upgrades. Set
`auditArchive.enabled: true` to run one archive StatefulSet replica. The API and
worker have no archive mount or startup probe. This setting leaves audit
collection unchanged. OCE does not move or remove PostgreSQL events in this release.

| Helm value                   | Default   | Behavior                                                                                       |
| ---------------------------- | --------- | ---------------------------------------------------------------------------------------------- |
| `auditArchive.enabled`       | `false`   | Start the archive service and report its availability to administrators.                       |
| `auditArchive.size`          | `10Gi`    | Initial storage request. Choose a size before provisioning. The chart cannot resize the claim. |
| `auditArchive.storageClass`  | empty     | Use the cluster default, a named class, or `-` for no class.                                   |
| `auditArchive.existingClaim` | empty     | Mount an existing private claim without creating one.                                          |
| `auditArchive.locationId`    | `primary` | Stable internal directory identifier. Keep it with the disk.                                   |

## Choose and keep a disk

By default Kubernetes creates `archive-openclaw-enterprise-audit-archive-0` from
the StatefulSet's `ReadWriteOnce` claim template. Disabling storage, uninstalling,
or rolling back to a revision without the StatefulSet retires the writer and
retains this claim. Re-enable with the same release, namespace, location ID,
size and class. Keep a defaulted class omitted, even if the claim now lists a
named class. For an operator-owned claim, supply the same `existingClaim`
every time. Use a dedicated filesystem that supports file locks, hard links,
directory sync and writes by UID and GID 1000.

Helm checks live ownership and refuses conflicting selections when it can query
the cluster. Offline templates and Argo CD cannot inspect
cluster state. Verify retained claim names, UIDs and backing volumes before syncing,
rolling back or reinstalling. Preserve any claim that has ever held data.
Kubernetes can provision a new, empty disk if a template claim is removed.

The writer takes an exclusive filesystem lock and records the release, namespace,
claim and location in `archive-identity.json` on first use. A different identity
or an unrecognized nonempty disk leaves the writer unavailable. Preserve the
disk and reconcile its provenance before retrying. The reader mounts it read-only.
The coordinated upgrader records the first observed claim UID and volume binding
and checks them across retries and rollback. It cannot detect a replacement that
predates the first observation. Back up the claim separately from PostgreSQL.

## Expand a bound claim

Back up the disk and check that its StorageClass allows expansion and the driver
supports it. Increase the storage request on the bound PVC directly. Keep
`auditArchive.size` and `auditArchive.storageClass` unchanged. The StatefulSet
claim template is immutable. For example, after growing a `10Gi` claim to
`20Gi`, keep `10Gi` in Helm on upgrade and re-enablement. The retained PVC
must request at least that much. Verify the claim UID and volume name stayed
the same and that both the PVC capacity and filesystem have grown.

## Recover a pending claim

With storage enabled, Helm `--wait` waits for the archive Pod and the reader's
TCP listener. A pending claim can time out the rollout even when the API and
worker are healthy. Check `helm status`, the installation receipt, and the
events from `kubectl describe pvc` and `kubectl describe pod` in the release
namespace. Prefer making the requested class or capacity available and
retrying with unchanged values.

For an [interrupted installation](../../guides/deploy/production-handoff.md#resume-an-installation-in-progress)
or [coordinated upgrade](../../guides/deploy/production-upgrade-recovery.md),
reconcile the original attempt first. [Same-candidate rollback](../../guides/deploy/production-helm-recovery.md)
requires the original bound claim. Never replace a claim recorded by recovery,
an operator-owned claim, or a previously bound disk. If its history is uncertain,
stop and verify it with the storage administrator.

For a direct Helm rollout with a wrong initial size or class, use these steps
only for a newly generated claim that has **never bound or held data**.

1. Pause competing reconciliation. Verify the release, namespace, claim UID
   and creation history. Rule out provisioning in progress, a matching volume
   or any prior use. A `Pending` phase alone is insufficient.
2. Delete only the archive StatefulSet and wait for its Pod to disappear.
   Recheck that the same PVC is still `Pending`, with no `spec.volumeName` or
   backing volume. Delete only that PVC with UID and resource-version
   preconditions. Stop if either changed.
3. Upgrade the same release with the corrected values and `--wait`. Confirm the
   new claim is bound and the reader is ready before resuming reconciliation.

## Check availability

Kubernetes replaces deleted Pods and restarts exited containers. The reader
closes its listener on termination. The writer retries lock failures with capped
backoff. A ready reader can report unavailable storage. Helm supplies
`OCC_CHART_AUDIT_ARCHIVE` to the API for on-demand checks.

When Control Plane audit is enabled, an authorized administrator can call
`GET /installation/audit-storage-status`. Its default response retains the legacy shape.
Send `Prefer: audit-monitoring=extended` for database size, archive usage,
forecast and progress. The same preference enables delivery metrics on
`GET /installation/audit-delivery-health`. An older controller ignores the header
and returns the legacy response; clients must accept both shapes and treat omitted
metrics as unknown. An upgraded controller confirms the preference with
`Preference-Applied: audit-monitoring=extended`.

With archive storage off, `archive.state` is `disabled`. The API skips the archive
probe and still reports database usage and delivery health. The archive location,
capacity, forecast and progress are unknown.

With storage enabled, `archive.state` is `available`, `missing`, `read_only`, `full`
or `unavailable`. A pending claim or unreachable service reports `unavailable`.
The response includes the location ID and any observed filesystem capacity.
A host-path provisioner may expose the whole node filesystem instead of the claim
quota. A successful probe cannot guarantee the next write will succeed.
With audit collection off, inspect the claim and archive Pod directly.
The private service exposes a status-only endpoint at
`/internal/audit-archive/status`.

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

`progress` is unknown until the archive worker supplies a measured, bounded
snapshot. Its scope is always `archive_worker_process`: one worker's view. Counts
must not be inferred from missing audit rows.

If storage is unavailable, inspect the claim binding, StorageClass, Pod events,
filesystem permissions, and free space. The API and worker still start without
the claim.
