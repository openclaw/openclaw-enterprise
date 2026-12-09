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
| `auditArchive.existingClaim`                  | empty                        | Mount an existing private claim without creating one.                                                                   |
| `auditArchive.locationId`                     | `primary`                    | Stable internal directory identifier. Keep it with the disk.                                                            |
| `auditArchive.publication.enabled`            | `false`                      | Enable the State publisher with a separate, limited database credential.                                                |
| `auditArchive.publication.paused`             | `false`                      | Stop new publication; the writer keeps removing deleted events from the volume. Requires publication to remain enabled. |
| `auditArchive.publication.databaseSecretName` | `occ-audit-archive-database` | Operator-owned Secret containing the dedicated writer database URL.                                                     |
| `auditArchive.publication.databaseUrlKey`     | `writer-url`                 | Key for the writer URL in that Secret.                                                                                  |
| `auditArchive.publication.minimumAgeSeconds`  | `604800`                     | Copy committed metadata at least seven days old absent pressure.                                                        |
| `auditArchive.publication.pressurePercent`    | `85`                         | Copy younger committed metadata when audit-event and descriptor relations reach this percentage of the metadata quota.  |

## Choose and keep a disk

By default Kubernetes creates `archive-openclaw-enterprise-audit-archive-0` from
the StatefulSet's `ReadWriteOnce` claim template. For storage-only installations, disabling storage, uninstalling,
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

With storage enabled, Helm `--wait` waits for the archive Pods and the reader's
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

## Enable and pause publication

Keep `auditArchive.enabled: true` and set `auditArchive.publication.enabled: true`
after provisioning the writer role. The StatefulSet keeps the same claim and runs
the writer under its exclusive lock. The read-only status and evidence service moves to a
separate Deployment on the writer's node. Only the writer receives database
credentials and database network access. The reader can reach DNS and the
writer's status port. Argo CD supports storage alone because offline renders
cannot check the previous publication state.

To pause new writes, set `auditArchive.publication.paused: true` and keep
publication enabled. The writer continues removing expired and purged events.
Resume by setting `paused: false`. A coordinated upgrade can change publication
settings while preserving the storage settings. Helm refuses to remove an
active or unconfirmed cleanup worker. If the identity is missing but the writer
Service survives, preserve the original claim and enable publication in paused
mode while reconciling the installation.

There is no supported drain to disable publication. Do not uninstall or roll
back to a revision without cleanup while archive data remains. Older charts
and Helm rollback cannot enforce this guard. A disk containing segments without
the release identity requires operator investigation. The writer will not adopt it.

### Provision the writer

Before opting into publication, a database administrator creates a separate
`occ_archive_writer` LOGIN role without superuser, database creation, role creation,
replication or bypass-RLS attributes. The role must not be a member of any other role,
must not own the OCE database, and must not have effective database `CREATE` permission.
A role created by a `CREATEROLE` administrator is accepted: PostgreSQL 16 and later grant
such a role to its creator, which gives the writer nothing. Set its password with the
existing operator credential workflow, without putting it in values or logs.

After migration, the migrator runs `SELECT occ.provision_audit_archive_writer();`. It checks
the role and grants only what the writer uses: the three archive tables, the segment
sequence, read access to audit metadata and retention settings, and the functions that
resolve an event's Agent and hold an event during publication. It never grants read access
to encrypted content payloads. Place the role's database URL in the dedicated Secret
above. The writer refuses the shared application credential and any role that fails these
checks with `AUDIT_ARCHIVE_WRITER_ROLE`. Migration preflight accepts exactly this grant set.

A PostgreSQL logical dump does not create roles: recreate the writer role on the restore
target before restoring its ownership and ACLs, then run migration preflight before starting
the writer. A storage-only install needs neither role nor Secret.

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

`estimatedDaysLeft` is unknown (`null`) until the same API process has two
successful samples at least 60 seconds apart for the same location and total
capacity, with a decrease in available bytes. `sampleWindowSeconds` identifies
the measured interval. The estimate assumes that the observed filesystem
consumption rate continues. Other filesystem users can change it. A restart,
capacity change, outage, or nonpositive consumption leaves the estimate unknown.

When publication is enabled, `progress` is a bounded measurement for the archive writer process. Completed counts reset on restart; this is not an Installation-wide backlog. Without publication, progress is unknown.

If storage is unavailable, inspect the claim binding, StorageClass, Pod events,
filesystem permissions, and free space. The API and worker still start without
the claim.

## Read archived evidence

Use the [Agent audit endpoints](../../guides/topics/audit-log.md) for recent and archived events.
OCE selects published events from the PostgreSQL index and verifies the corresponding
Parquet rows. If a required segment is missing, corrupt or changing during a read,
the request returns `503`. Restore access to the original volume before retrying.
The API never substitutes an indexed event's PostgreSQL copy.

With archive storage enabled, Helm reserves `openclaw-enterprise-audit-archive-read`
for the private reader. A CronJob provisions the key and retries if provisioning fails.
Only the API and reader mount the optional key file. Keep database CA mounts separate
from `/etc/openclaw/audit-archive` and, during publication, the writer's
`/var/lib/openclaw/audit-archive` mount. The API starts without the key and picks it up
when Kubernetes projects it. Reads that need archived evidence fail until then.
Argo CD supports storage checks only and omits the read credential.

## Publication limits

Publication writes audit metadata, never protected content, to Parquet segment files and
keeps the PostgreSQL originals. A segment holds at most
1,024 events and 2 MiB of source rows. A writer pass runs every 30 seconds and publishes
several segments until no work remains or 15 seconds have passed. Each pass also re-examines
up to 50,000 events behind its cursor for events that were committed late.

When expiry or a purge deletes an archived event, the writer rewrites its segment without
that event and removes the old file. A purge completes only after that removal, so it waits
for a running writer; with publication enabled and the writer stopped or its volume missing,
purges stay pending. The volume records the Installation it belongs to; restoring from it or
moving to a replaced volume is not supported in this release. See the
[publication flow](../../flows/audit-archive.md).

## Reason codes

The writer reports one code in `archive.progress.reasonCode` and in `audit.archive_health` logs.

| Code                             | Meaning and action                                                                                       |
| -------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `AUDIT_ARCHIVE_FULL`             | The volume is below its reserve. Removal continues; new publication waits. Add space.                    |
| `AUDIT_ARCHIVE_UNAVAILABLE`      | The volume is missing, read-only or unreachable. Check the claim, Pod events and permissions.            |
| `AUDIT_ARCHIVE_WRITER_ROLE`      | The database credential is not the isolated writer role. Fix the role as described above.                |
| `AUDIT_ARCHIVE_VOLUME_MISMATCH`  | The volume is empty or names another Installation or volume. Mount the volume this Installation created. |
| `AUDIT_ARCHIVE_LOCATION_CHANGED` | `auditArchive.locationId` differs from the recorded location. Restore the original value.                |
| `AUDIT_ARCHIVE_SEGMENT_CORRUPT`  | A written segment did not read back equal to its source rows. Check the volume; the writer retries.      |
| `AUDIT_ARCHIVE_FAILED`           | Any other failure. The writer retries on its next pass; check the writer Pod logs and PostgreSQL access. |
