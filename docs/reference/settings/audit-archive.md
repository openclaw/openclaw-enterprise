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
| `auditArchive.locationId`    | `primary` | Stable internal directory identifier. Keep it with the disk.                                   |

## Choose and keep a disk

Kubernetes creates `archive-openclaw-enterprise-audit-archive-0` from the
StatefulSet's `ReadWriteOnce` claim template. Disabling storage, uninstalling,
or rolling back to a revision without the StatefulSet retires the writer and
retains this claim. Re-enabling in the same release and namespace reattaches it.
To bring your own volume, create a claim with that name in the release
namespace before you enable the archive. Use a dedicated filesystem that
supports hard links, directory sync and writes by UID and GID 1000.

The chart reads no cluster state, so `helm template` and Argo CD render the
same objects as Helm. Under Argo CD, the AppProject must permit
`apps/StatefulSet`. Preserve any claim that has ever held data: if it is
removed, Kubernetes provisions a new, empty disk. Back up the claim separately
from PostgreSQL. The coordinated upgrader treats `auditArchive` as a protected
setting, so turn the archive on or off with `helm upgrade` and keep its values
unchanged in coordinated upgrades.

## Expand a bound claim

Back up the disk and check that its StorageClass allows expansion and the driver
supports it. Increase the storage request on the bound PVC directly, for example
`kubectl patch pvc archive-openclaw-enterprise-audit-archive-0 --namespace <namespace> --patch '{"spec":{"resources":{"requests":{"storage":"20Gi"}}}}'`.
Keep `auditArchive.size` and `auditArchive.storageClass` unchanged: the
StatefulSet claim template is immutable, and Kubernetes refuses an upgrade that
changes it. Check that both the PVC capacity and the filesystem have grown.

## Recover a pending claim

With storage enabled, Helm `--wait` waits for the archive Pod and the reader's
TCP listener. A claim that cannot bind times out the rollout even when the API
and worker are healthy. Helm reports only the timeout; the events from
`kubectl describe pvc archive-openclaw-enterprise-audit-archive-0` and
`kubectl describe pod openclaw-enterprise-audit-archive-0` in the release
namespace name the cause. For an [interrupted installation](../../guides/deploy/production-handoff.md#resume-an-installation-in-progress)
or [coordinated upgrade](../../guides/deploy/production-upgrade-recovery.md),
reconcile the original attempt first.

Correcting `size` or `storageClass` alone does not help: Kubernetes refuses the
changed claim template, and every later upgrade of the release fails until the
StatefulSet is gone. Either make the requested class or capacity available and
upgrade again with unchanged values, or delete and recreate a claim that has
**never bound**:

1. Check the claim: `kubectl get pvc archive-openclaw-enterprise-audit-archive-0 --namespace <namespace> --output jsonpath='{.status.phase} {.spec.volumeName}'`
   must print `Pending` and no volume name. Otherwise stop: a bound claim holds
   the archive.
2. Run `kubectl delete statefulset openclaw-enterprise-audit-archive --namespace <namespace>`,
   then `kubectl delete pvc archive-openclaw-enterprise-audit-archive-0 --namespace <namespace>`.
3. Upgrade the same release with the corrected values and `--wait`, and check
   that the new claim is bound and the reader is ready.

## Check availability

Kubernetes replaces deleted Pods and restarts exited containers. The reader and
writer close their listeners on termination. On start, the writer removes
scratch files left by an interrupted write or probe. A ready reader can report
unavailable storage. Helm supplies `OCC_CHART_AUDIT_ARCHIVE` to the API for
on-demand checks.

When Control Plane audit is enabled, an authorized administrator can call
`GET /installation/audit-storage-status`. Its `archive` field reports
`available`, `missing`, `read_only`, `full`, `unavailable`, or `disabled`,
plus the location ID and observed filesystem capacity. A host-path provisioner
may expose the whole node filesystem instead of the claim quota. A pending claim or
unreachable service reports `unavailable`. These are point-in-time observations,
not a promise that the next write will succeed. With audit off, inspect the claim
and archive Pod directly; the private service exposes a status-only endpoint at
`/internal/audit-archive/status`.

If storage is unavailable, inspect the claim binding, StorageClass, Pod events,
filesystem permissions, and free space. The API and worker still start without
the claim.
