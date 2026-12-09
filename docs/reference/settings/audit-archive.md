# Audit archive storage

Archive storage is off by default on installs and upgrades. Set
`auditArchive.enabled: true` to run one archive StatefulSet replica. The API and
worker have no archive mount or startup probe. This setting leaves audit
collection unchanged. Publication is a second opt-in and retains PostgreSQL originals.

| Helm value                                    | Default                      | Behavior                                                                                                                |
| --------------------------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `auditArchive.enabled`                        | `false`                      | Start the archive service and report its availability to administrators.                                                |
| `auditArchive.size`                           | `10Gi`                       | Initial storage request. Choose a size before provisioning. The chart cannot resize the claim.                          |
| `auditArchive.storageClass`                   | empty                        | Use the cluster default, a named class, or `-` for no class.                                                            |
| `auditArchive.locationId`                     | `primary`                    | Stable internal directory identifier. Keep it with the disk.                                                            |
| `auditArchive.publication.enabled`            | `false`                      | Enable the State publisher with a separate, limited database credential.                                                |
| `auditArchive.publication.paused`             | `false`                      | Stop new publication; the writer keeps removing deleted events from the volume. Requires publication to remain enabled. |
| `auditArchive.publication.databaseSecretName` | `occ-audit-archive-database` | Operator-owned Secret containing the dedicated writer database URL.                                                     |
| `auditArchive.publication.databaseUrlKey`     | `writer-url`                 | Key for the writer URL in that Secret.                                                                                  |
| `auditArchive.publication.minimumAgeSeconds`  | `604800`                     | Copy committed metadata at least seven days old absent pressure.                                                        |
| `auditArchive.publication.pressurePercent`    | `85`                         | Copy younger committed metadata when audit-event and descriptor relations reach this percentage of the metadata quota.  |

## Choose and keep a disk

Kubernetes creates `archive-openclaw-enterprise-audit-archive-0` from the
StatefulSet's `ReadWriteOnce` claim template. For storage-only installations,
disabling storage, uninstalling, or rolling back to a revision without the
StatefulSet retires the writer and retains this claim. Re-enabling in the same release and namespace reattaches it.
To bring your own volume, create a claim with that name in the release
namespace before you enable the archive. Use a dedicated filesystem that
supports hard links, directory sync and writes by UID and GID 1000.

Apart from the publication guard below, the chart reads no cluster state, so
`helm template` and Argo CD render the same objects as Helm. Under Argo CD, the AppProject must permit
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

## Enable and pause publication

Keep `auditArchive.enabled: true` and set `auditArchive.publication.enabled: true`
after provisioning the writer role. The archive Pod keeps the same claim and both
containers. Only the writer container receives the publication settings, the
database URL and the database CA mount. Its PostgreSQL advisory lock keeps a
single writer, and it serves its status to the reader on `127.0.0.1:8081`. A NetworkPolicy lets the
archive Pod reach DNS and the database; the reader shares that network but holds
no database credential.

To pause new writes, set `auditArchive.publication.paused: true` and keep
publication enabled. The writer continues removing expired and purged events.
Resume by setting `paused: false`. Change publication settings with
`helm upgrade`; the coordinated upgrader refuses them. The StatefulSet annotation
`openclaw.dev/archive-publication: "true"` records that publication was enabled.
While it is set, a Helm upgrade refuses to disable publication or archive storage.

There is no supported drain to disable publication. Do not uninstall or roll
back to a revision without cleanup while archive data remains. Older charts
and Helm rollback cannot enforce this guard. An offline render (`helm template`,
Argo CD) cannot read the previous state either, so nothing stops it from dropping
publication. The events of a purge are then deleted in PostgreSQL, but the purge
does not complete until a writer runs again. A disk containing segments without
a matching `volume-identity.json` requires operator investigation. The writer will not adopt it:
an identity file of another Installation or volume, or segments without an identity file, stop
the writer with `AUDIT_ARCHIVE_VOLUME_MISMATCH`.

### Provision the writer

Before opting into publication, a database administrator creates a separate
`occ_archive_writer` LOGIN role without superuser, database creation, role creation,
replication or bypass-RLS attributes. The role must not be a member of any other role,
must not own the OCE database, and must not have effective database `CREATE` permission.
A role created by a `CREATEROLE` administrator is accepted: PostgreSQL 16 and later grant
such a role to its creator, which gives the writer nothing. Set its password with the
existing operator credential workflow, without putting it in values or logs.

After migration, run `SELECT occ.provision_audit_archive_writer();` as the migration role.
OCE never runs it: do this once on every new database. It checks
the role and grants only what the writer uses: the three archive tables, the segment
sequence, read access to audit metadata and retention settings, and the functions that
resolve an event's Agent and hold an event during publication. It never grants read access
to encrypted content payloads. Place the role's database URL in the dedicated Secret
above, in the shape `postgresql://occ_archive_writer:<url-encoded-password>@<postgres-host>:5432/<database>`
with the same TLS options as the application URL. The writer refuses the shared application credential and any role that fails these
checks with `AUDIT_ARCHIVE_WRITER_ROLE`. Migration preflight accepts exactly this grant set.

A PostgreSQL logical dump does not create roles: recreate the writer role on the restore
target before restoring its ownership and ACLs, then run migration preflight before starting
the writer. A storage-only install needs neither role nor Secret.

## Check availability

Kubernetes replaces deleted Pods and restarts exited containers. The reader and
writer close their listeners on termination. On start, the writer removes
scratch files left by an interrupted write or probe. A ready reader can report
unavailable storage. Helm supplies `OCC_CHART_AUDIT_ARCHIVE` to the API for
on-demand checks.

When Control Plane audit is enabled, an authorized administrator can call
`GET /installation/audit-storage-status` for database size, archive capacity and usage,
and progress. `GET /installation/audit-delivery-health` reports delivery metrics.

With archive storage off, `archive.state` is `disabled`. The API skips the archive
probe and still reports database usage and delivery health. The archive location,
capacity and progress are unknown.

With storage enabled, `archive.state` is `available`, `missing`, `read_only`, `full`
or `unavailable`. A pending claim or unreachable service reports `unavailable`.
`state` describes only the volume. A writer that refuses to publish, for example with
`AUDIT_ARCHIVE_VOLUME_MISMATCH`, shows its reason code in `progress.reasonCode` while
`state` can still read `available`. Monitoring must read both fields.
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

Before each immutable write, the writer checks free blocks and inodes on that
filesystem. It budgets for the file and its path, aiming to leave at least 5%
of each resource free, with minimums of 16 MiB and 256 inodes. This includes
space consumed by interrupted writes and unrelated files.
The check cannot guarantee space against concurrent use or hidden quotas.
A filesystem without an inode table, such as btrfs, is checked for blocks only.

`full` can therefore appear with free bytes remaining. A larger write may
report `AUDIT_ARCHIVE_FULL` even when a small probe succeeds. A full volume
stops new publication but not removal: the writer still replaces segments that
hold deleted events. A replacement can use the reserve but still needs space
for the new file before removing the old one. Pausing frees no space. Expand the same filesystem
or free unrelated space, keeping the volume identity intact. The writer
rechecks capacity on its next pass. Do not manually remove archive files.

When publication is enabled, `progress` is a bounded measurement for the archive writer process. Completed counts reset on restart; this is not an Installation-wide backlog. Without publication, progress is unknown.

If storage is unavailable, inspect the claim binding, StorageClass, Pod events,
filesystem permissions, and free space. The API and worker still start without
the claim.

## Publication limits

Publication writes audit metadata, never protected content, to Parquet segment files and
keeps the PostgreSQL originals. The API still reads PostgreSQL. A segment holds at most
1,024 events and 2 MiB of source rows. A writer pass runs every 30 seconds and publishes
several segments until no work remains or 15 seconds have passed. Each pass also re-examines
up to 50,000 events behind its cursor for events that were committed late.

When expiry or a purge deletes an archived event, the writer rewrites its segment without
that event and removes the old file. A purge completes only once the writer has replaced
every segment in the Installation that held a deleted event. The check is not per Agent: while
any segment waits, every purge waits, including one for an Agent with nothing archived. With
publication enabled and the writer stopped or its volume missing, purges therefore stay pending.
A waiting purge shows `blockedReason: AUDIT_ARCHIVE_NOT_SETTLED` in its deletion status, which
means a writer must be running to finish it.
The volume records the Installation it belongs to; restoring from it or
moving to a replaced volume is not supported in this release. See the
[publication flow](../../flows/audit-archive.md).

## Reason codes

The writer reports one code in `archive.progress.reasonCode` and in `audit.archive_health` logs.

| Code                             | Meaning and action                                                                                       |
| -------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `AUDIT_ARCHIVE_FULL`             | The volume is below its reserve. Removal continues; new publication waits. Add space.                    |
| `AUDIT_ARCHIVE_UNAVAILABLE`      | The volume is missing, read-only or unreachable. Check the claim, Pod events and permissions.            |
| `AUDIT_ARCHIVE_WRITER_ROLE`      | The database credential is not the isolated writer role. Fix the role as described above.                |
| `AUDIT_ARCHIVE_VOLUME_MISMATCH`  | The volume has no identity file, or another archive's. Mount the volume this Installation created.       |
| `AUDIT_ARCHIVE_LOCATION_CHANGED` | `auditArchive.locationId` differs from the recorded location. Restore the original value.                |
| `AUDIT_ARCHIVE_SEGMENT_CORRUPT`  | A written segment did not read back equal to its source rows. Check the volume; the writer retries.      |
| `AUDIT_ARCHIVE_FAILED`           | Any other failure. The writer retries on its next pass; check the writer's logs and PostgreSQL access.   |
