# Deploy the database before replacing services

Follow the [production upgrade preparation](production-upgrade.md#prepare-the-release), including the backup and exclusive maintenance window.

The upgrade helper refuses the [preprovisioned Namespace](../../reference/drivers/kubernetes-compute/preprovisioned-namespace.md#what-the-chart-changes)
profile. It omits the initialization Job and requires a separately migrated
database and bootstrapped Installation.

By default Helm migrates, bootstraps and restores Deployments. To deploy the
database separately, set `database.upgradeMigration: separate` in the reviewed
candidate values. Use a controller image that supports `--check-for-installation`,
`--apply-for-installation`, `--require-current-for-installation`, and
`--require-current`. Grant the upgrade operator `get` on the exact migrator
Secret and any database CA Secret referenced by the chart. Before
`--check-for-installation`, the helper records those Secrets' UIDs and resource
versions. It rechecks them after cleanup and before stopping writers. Keep the
database endpoint and these Secrets unchanged from preflight through resume.
The Jobs reference Secrets by name. Each identity check observes a point in
time, so exclude concurrent Secret edits while any Job is running.

The helper exits **3** after stopping both writers and before submitting Helm.
Before maintenance, use the
[migration compatibility check](production-upgrade-command.md#check-database-migration-compatibility)
to check the selected image against the deployed release's migration history.
If guarded preflight reports `MIGRATION_HISTORY_UNSUPPORTED`, preserve the
database and choose an image verified against its current history. A previous
release may no longer support the database after a migration.

## Apply and verify the prepared migration

Confirm the helper reported the separate migration pause and both writers are
stopped. Exit **3** alone does not confirm the pause. If you missed the result,
[reconcile the original run](production-upgrade-recovery.md) before continuing.

Keep the maintenance window active. Set `UPGRADE_EVIDENCE` to the original
protected evidence directory. For the CLI, use the path printed after `Evidence:`.
Keep the original checkout and candidate options.

If a manual Job may have applied SQL, stop and
[reconcile the manual attempt](#deploy-the-database). Do not start a managed
apply. After a restore or suspected target change, skip SQL apply and
[verify the target and its history](#check-current-history). Use the same
check to verify a completed apply.

Review the original run before you proceed. Apply can commit irreversible SQL.
Use only the entry point that started the upgrade.

- For `scripts/upgrade-channel-egress run` or `scripts/upgrade-production-images`,
  repeat the original command with `--migration-apply-only`. Omit `--resume` and
  `--migration-history-checked`.
- For `scripts/upgrade-production`, use `migration-apply` with the original
  `--profile` and `--evidence-dir`. Pass the original candidate options after `--`.
- For the CLI, use the original profile as in this example. For either profiled
  command, type `yes` at a terminal or pass `--auto-approve` before `--`.

```sh
occ installation upgrade migration apply "${UPGRADE_EVIDENCE:?Select the original evidence directory}" \
  --profile /secure/occ/upgrade.json \
  -- --candidate-values /secure/occ/candidate-values.yaml
```

Keep other writers, autoscalers and Helm changes under exclusive maintenance
control until resume finishes. The helper checks the recorded Secret identities
before creating each Job and after verification. If a check finds a change,
preserve both evidence locations, keep writers stopped and reconcile the database
target before continuing.

The apply Job checks that the database has recognized history and belongs to
the recorded Installation before running SQL. A separate verification Job
checks the same Installation and requires completed history. Use a candidate
image that supports both guarded commands.

Wait for the managed apply command to succeed. Confirm its Jobs and Pods are gone.

### Check current history

Keep both writers stopped. After a restore or suspected target change, the
release and database owners must isolate the target from serving requests
and accepting writes, including through any running candidate. A restored
database can retain the Installation ID and completed migration history
but lose accepted writes such as permission revocations.

Both owners must use records outside the restore to confirm the intended
database and verify every accepted write through the maintenance freeze.
Reconcile missing writes and uncertain outcomes, including transactions
that settled after shutdown. Keep services isolated and do not resume until
both owners can account for every write. If Helm may have started,
[reconcile the original upgrade](production-upgrade-recovery.md) before proceeding.

Repeating a completed `migration apply` can return the earlier verification
without running a new Job. A success message alone cannot prove that a new
verification Job ran. Run a fresh check after any restore or target change,
if the result was reused, if resume found pending migrations, or if you
cannot identify a fresh verification Job for the current target.

This read-only check does not apply SQL or resolve a managed Job journal.
First reconcile uncertain Job outcomes and confirm cleanup. Check that the
migrator, API and Worker target the intended database. Extract the
[selected image's migration program](#run-a-selected-image-migration) and run
only the [guarded read-only check](#verify-the-original-installation) with the
original evidence directory. If history is pending, reconcile the target and
history before checking again. Do not replay SQL.

### Resume the original upgrade

After a restore or suspected target change,
[verify accepted writes and run a fresh check](#check-current-history) before
resuming. Once you confirm completed history and cleanup, resume once through
the original entry point with the original evidence directory and candidate options.
Use the following example only for a CLI upgrade with the original profile.

```sh
occ installation upgrade resume "${UPGRADE_EVIDENCE:?Select the original evidence directory}" \
  --profile /secure/occ/upgrade.json \
  -- --candidate-values /secure/occ/candidate-values.yaml --migration-history-checked
```

For `scripts/upgrade-production`, use `resume` with the original `--profile` and
`--evidence-dir`. Pass the original candidate options and `--migration-history-checked`
after `--`. For `scripts/upgrade-production-images` or `scripts/upgrade-channel-egress run`,
repeat the original upgrade command with `--resume --migration-history-checked`.

The command rechecks the recorded migrator and CA Secret identities before
Helm writes, including recovery.

Keep `<evidence-directory>.migration-state.json` beside the original evidence
in a directory that protects it from removal by other users. Keep the journal
outside backups that you restore over the evidence. After interruption, settle the
original local processes using [upgrade recovery](production-upgrade-recovery.md).
After a log-read failure or to confirm cleanup, repeat the managed apply command
with the same inputs to read the original Job and Pod. If a create is unknown, the apply
Job fails, or cleanup is unresolved, keep writers stopped and reconcile the
original Job, Pod, and database history. Preserve both evidence locations,
including the lock and any retained kubeconfig snapshot.

For pending migrations, `--apply-for-installation` takes PostgreSQL
`EXCLUSIVE` locks on existing tables in `occ` and `drizzle` and rechecks
the Installation ID. The migration transaction holds these locks through
commit or rollback. Read-only checks and unguarded apply are unchanged.

If the apply Job logs `MIGRATION_DATABASE_BUSY`, the migrator could not lock
the existing tables for the pending schema change. A transaction can still
commit after its API Pod exits. Keep writers stopped and ask the database
operator to identify the conflicting lock. Let the transaction settle, then
check the original write and migration history. Preserve the failed Job's
evidence. Do not replay the Job or retry a write based only on Pod removal.

If managed verification failed, confirm the Job ended and cleanup finished.
Address the failure, then repeat the managed apply command to retry verification only.

## Run a selected-image migration

Read the migration program from the reviewed chart. From the reviewed release checkout root:

```sh
unset MIGRATION_ARGS
MIGRATION_PROGRAM="$(
  program="$(cat deploy/helm/openclaw-enterprise/files/migrate-selected-image.cjs && printf .)" || exit
  test "$program" != . || exit 1
  printf '%s' "$program"
)" && MIGRATION_PROGRAM="${MIGRATION_PROGRAM%.}"
```

Without a checkout, set `CHART_ARCHIVE` to the reviewed packaged chart and read the same file:

```sh
unset MIGRATION_ARGS
MIGRATION_PROGRAM="$(
  program="$(tar -xOf "$CHART_ARCHIVE" openclaw-enterprise/files/migrate-selected-image.cjs && printf .)" || exit
  test "$program" != . || exit 1
  printf '%s' "$program"
)" && MIGRATION_PROGRAM="${MIGRATION_PROGRAM%.}"
```

Stop if extraction fails or the file is empty. These commands preserve the program's
trailing newline and clear any previously selected migration arguments. Set `CONTROLLER_IMAGE`
to the selected immutable controller image and export `OCC_MIGRATION_DATABASE_URL`
with its migrator credential. To check the image directly:

```sh
docker run --rm --env NODE_ENV=production --env OCC_MIGRATION_DATABASE_URL \
  "$CONTROLLER_IMAGE" -e "${MIGRATION_PROGRAM:?Extract the migration program first}" -- --check
```

Require exit zero and a `migration.checked` event. Stop if either is missing.
Supply the database CA and network access required by the selected connection. The program
reads the image's production migration entry from `package.json`, accepts the supported
JavaScript or TypeScript entry, and loads it in the same Node process.
Mode arguments require the production-prefixed `db:migrate:production` command.
If the loader refuses an older image before migration, select an image that
supports the required mode.

For a first Helm install with an initialization Job, leave the database history empty. The chart’s
initialization Job applies migrations with `--expect-empty`, even when
`database.upgradeMigration` is `separate`. Do not apply SQL manually before that Job.

For Kubernetes, select one mode and [set the arguments](#set-the-job-arguments)
before creating the [maintenance Job](auth-maintenance.md#run-the-command).
Use `--check` to inspect recognized history without applying SQL.

```sh
MIGRATION_ARGS="$(jq -nc \
  --arg program "${MIGRATION_PROGRAM:?Extract the migration program first}" \
  '["-e",$program,"--","--check"]')" || { unset MIGRATION_ARGS; false; }
```

Use `--require-current` for a read-only check that requires completed history
without checking the Installation ID.

```sh
MIGRATION_ARGS="$(jq -nc \
  --arg program "${MIGRATION_PROGRAM:?Extract the migration program first}" \
  '["-e",$program,"--","--require-current"]')" || { unset MIGRATION_ARGS; false; }
```

### Select guarded apply arguments

For an existing Installation, confirm [manual migration eligibility](#deploy-the-database)
before applying SQL. Both guarded modes check the saved Installation ID under the
migration lock. Set `UPGRADE_EVIDENCE` to the original protected upgrade evidence
directory. Stop if argument selection fails.

```sh
unset MIGRATION_ARGS
MIGRATION_ARGS="$(
  id="$(cat -- "${UPGRADE_EVIDENCE:?Select the original protected evidence directory}/installation-id")" || exit 1
  jq -nc --arg program "${MIGRATION_PROGRAM:?Extract the migration program first}" \
    --arg id "${id:?Missing saved Installation ID}" \
    '["-e",$program,"--","--apply-for-installation",$id]'
)" || { unset MIGRATION_ARGS; false; }
```

### Verify the original Installation

For a fresh read-only check, keep both writers stopped. Use the same selected
image, database, migrator Secret and any database CA Secret. Set `UPGRADE_EVIDENCE`
to the original protected upgrade evidence directory. Stop if argument selection
fails. [Set the arguments](#set-the-job-arguments) in a new [maintenance Job](auth-maintenance.md#run-the-command).

```sh
unset MIGRATION_ARGS
MIGRATION_ARGS="$(
  id="$(cat -- "${UPGRADE_EVIDENCE:?Select the original protected evidence directory}/installation-id")" || exit 1
  jq -nc --arg program "${MIGRATION_PROGRAM:?Extract the migration program first}" \
    --arg id "${id:?Missing saved Installation ID}" \
    '["-e",$program,"--","--require-current-for-installation",$id]'
)" || { unset MIGRATION_ARGS; false; }
```

### Set the Job arguments

In the Job's original unquoted `<<EOF` heredoc, replace its `args:` line with
this literal YAML line:

```yaml
args: ${MIGRATION_ARGS:?Select migration arguments first}
```

Keep the heredoc unquoted so `RELEASE`, `DATABASE_CA_SECRET`, `CONTROLLER_IMAGE`,
and `MIGRATION_ARGS` expand. Do not paste the generated JSON directly into the
heredoc: Bash would change the program's escapes. Keep `--` so the arguments
match the chart invocation, including for apply. For a check mode, a missing or
extra separator fails before migration.

For guarded verification, save the Job and Pod UIDs, image and logs with the
original evidence. Require exit zero and `migration.checked` with history
`completed`. Delete the check Job and confirm it and its Pods are gone.
If you cannot confirm the target, result or cleanup, keep both writers stopped.

## Deploy the database

After a restore or suspected target change, skip manual SQL apply and
[verify the target and its history](#check-current-history).

Use manual SQL apply only after the original upgrade reports the separate
migration pause (exit **3**) and you confirm both writers are stopped.
Require its intact protected evidence, including `database-migration-handoff.json` and
`installation-id`. Confirm that no managed migration attempt occurred and no manual
apply remains unresolved. Stop if evidence is missing. After managed verification,
[check current history](#check-current-history) instead.

If an earlier attempt has uncertain effects, stop. Preserve its logs and evidence,
confirm its Job and Pods are terminal, and reconcile the outcome with the database
history. Do not replay SQL.

Do not submit a second apply Job. If manual apply succeeded, finish log capture and cleanup
in step 1 for the original Job and its Pods. Then continue with step 2.

1. Keep the maintenance window active and both writers stopped. [Select guarded apply arguments](#select-guarded-apply-arguments)
   for `--apply-for-installation`, then create the maintenance Job with the selected
   immutable candidate image, this database's migrator credential and CA, and the guarded
   `args:` line above. Save the Job and Pod UIDs, image and logs. Require exit zero
   and `migration.completed`. Delete the Job and confirm it and its Pods are gone.
2. [Verify the original Installation](#verify-the-original-installation) with
   `--require-current-for-installation`. Use the migration check and cleanup above.
   Keep writers stopped. The sign-in procedure's `status` command cannot verify migrations.
3. [Resume the original upgrade](#resume-the-original-upgrade). The helper
   rechecks both stopped Deployments’ UIDs, generations and replica counts. Investigate
   any change. The Helm hook verifies the full candidate history before bootstrap and
   service replacement. The helper verifies rollout and OCC access.

The migration advisory lock serializes migrators. Until resume finishes, keep other
writers, autoscalers and deployment clients stopped. Keep the database target, migrator
Secret and any database CA Secret unchanged throughout. A Helm rollback cannot
reverse committed SQL. Keep the old services stopped after migration unless a separately
qualified recovery restores their matching database. The selected mode persists in Helm
values until a reviewed candidate selects `hook`.
