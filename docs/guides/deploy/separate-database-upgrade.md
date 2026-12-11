# Deploy the database before replacing services

Follow the [production upgrade preparation](production-upgrade.md#prepare-the-release), including the backup and exclusive maintenance window.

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

Confirm that the upgrade reported the separate migration pause and that both
writers are stopped. Other failures can also exit with status **3**. If you
missed the result, [reconcile the original run](production-upgrade-recovery.md)
before continuing.

If resume reports pending migrations after verification,
[check the current database](#check-current-history). Repeating a completed
apply returns the earlier result.

For a new handoff, use the original profile, checkout, evidence directory and
candidate options.

```sh
occ installation upgrade migration apply /secure/occ/upgrade-1 \
  --profile /secure/occ/upgrade.json \
  -- --candidate-values /secure/occ/candidate-values.yaml
```

Review the original run before approving. This command can commit irreversible
SQL. Type `yes` at a terminal or pass `--auto-approve` before `--`.

Keep other writers, autoscalers and Helm changes under exclusive maintenance
control until resume finishes. The helper checks the recorded Secret identities
before creating each Job and after verification. If a check finds a change,
preserve both evidence locations, keep writers stopped and reconcile the database
target before continuing.

The apply Job checks that the database has recognized history and belongs to
the recorded Installation before running SQL. A separate verification Job
checks the same Installation and requires completed history. Use a candidate
image that supports both guarded commands.

Keep the API and Worker stopped. Wait for `migration apply` to succeed and
confirm that its Jobs and Pods are gone.

### Check current history

A restore can preserve the Installation ID and leave migrations pending.
If resume reports this, inspect the private log it names in the evidence directory.

`migration apply` can report **No new verification Job was submitted**.
Resume can also cite an earlier verification. In either case, check the database
again. Do the same if you missed the result or cannot confirm verification since
the last restore or target change.

First reconcile any Jobs with uncertain outcomes and confirm cleanup. Then
complete both steps before you resume.

1. Confirm that the migrator, API and Worker all target the intended database.
2. Follow the [selected-image procedure](#run-a-selected-image-migration).
   Select `--require-current-for-installation` with the original Installation
   ID. This read-only check must report completed history. Confirm that the
   check Job and its Pods are gone.

If the check or resume reports pending migrations, keep both writers stopped.
Reconcile the database target and history, then repeat the read-only check
before you resume.

### Resume the original upgrade

After verification and cleanup, resume with the original options and
`--migration-history-checked`.

```sh
occ installation upgrade resume /secure/occ/upgrade-1 \
  --profile /secure/occ/upgrade.json \
  -- --candidate-values /secure/occ/candidate-values.yaml --migration-history-checked
```

The command rechecks the recorded migrator and CA Secret identities before
Helm writes, including recovery.

Keep `<evidence-directory>.migration-state.json` beside the original evidence
in a directory that protects it from removal by other users. Keep the journal
outside backups that you restore over the evidence. After interruption, settle the
original local processes using [upgrade recovery](production-upgrade-recovery.md).
Repeat `migration apply` with the same inputs to read the original Job and Pod
after a log-read failure or to confirm cleanup. If a create is unknown, the apply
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

After a failed verification Job has ended and its cleanup is confirmed, address
the failure and run the same command to retry verification.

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

For Kubernetes, choose one mode before creating the
[maintenance Job](auth-maintenance.md#run-the-command). To inspect recognized history without applying SQL:

```sh
MIGRATION_ARGS="$(jq -nc \
  --arg program "${MIGRATION_PROGRAM:?Extract the migration program first}" \
  '["-e",$program,"--","--check"]')" || { unset MIGRATION_ARGS; false; }
```

To apply authorized pending SQL:

```sh
MIGRATION_ARGS="$(jq -nc \
  --arg program "${MIGRATION_PROGRAM:?Extract the migration program first}" \
  '["-e",$program,"--"]')" || { unset MIGRATION_ARGS; false; }
```

To require completed history without applying SQL:

```sh
MIGRATION_ARGS="$(jq -nc \
  --arg program "${MIGRATION_PROGRAM:?Extract the migration program first}" \
  '["-e",$program,"--","--require-current"]')" || { unset MIGRATION_ARGS; false; }
```

To check completed history for the original Installation without applying SQL,
keep both writers stopped. Use the same reviewed controller image, database,
migrator Secret and CA. Replace `/secure/occ/upgrade-1` with the original evidence
directory. Stop if you cannot read its Installation ID.

```sh
installation_id="$(cat /secure/occ/upgrade-1/installation-id)" &&
  MIGRATION_ARGS="$(jq -nc \
    --arg program "${MIGRATION_PROGRAM:?Extract the migration program first}" \
    --arg id "${installation_id:?Missing recorded Installation ID}" \
    '["-e",$program,"--","--require-current-for-installation",$id]')" ||
  { unset MIGRATION_ARGS; false; }
```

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

For each Installation check, save the Job and Pod UIDs, image and log with
the original evidence. Require exit zero and
`{"event":"migration.checked","history":"completed"}`.
Delete the check Job. Confirm and record that it and its Pods are gone before you
[resume the original upgrade](#resume-the-original-upgrade).
If you cannot confirm the target, result or cleanup, leave both writers stopped.

## Deploy the database

Use this procedure for a handoff with no tool-managed migration Job journal.

1. Keep the maintenance window active and both writers stopped. Assign `MIGRATION_ARGS`
   for apply, then create the maintenance Job with the selected immutable candidate image,
   this database's migrator credential and CA, and the guarded `args:` line above. Wait for
   completion, save the logs, delete the Job, and wait for its Pods to stop. If the
   outcome is uncertain, retain those logs and confirm the Job and Pods are terminal.
2. Assign `MIGRATION_ARGS` for `--require-current` and create a new Job against the
   same image and database. Proceed only after exit zero and `migration.checked`
   with history `completed`. Delete the check Job and
   wait for its Pods to stop. Use these migration checks, not the sign-in procedure's
   `status` command, and keep writers stopped.
3. Repeat the upgrade command with `--resume --migration-history-checked` and the original
   evidence directory. The helper rechecks both stopped Deployments’ UIDs, generations and
   replica counts. Investigate any change. The Helm hook verifies the full candidate history
   before bootstrap and service replacement. The helper verifies rollout and OCC access.

The migration advisory lock serializes migrators. The operator keeps other writers,
autoscalers and deployment clients stopped across both steps. Freeze the target database
and its connection Secret through verification. A Helm rollback cannot
reverse committed SQL. Keep the old services stopped after migration unless a separately
qualified recovery restores their matching database. The selected mode persists in Helm
values until a reviewed candidate selects `hook`.
