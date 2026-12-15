# Record the pre-upgrade baseline

Record the [starting state](upgrade-checklist.md#record-the-starting-state)
for rehearsal and comparison before the [production image upgrade](production-upgrade.md).
The helper records the release it changes.

## Set the inputs

Use the [protected files and OCC connection](production-upgrade.md#prepare-the-release)
and the OCC CLI you will pass to the helper. Your host needs cluster and database access.
Use `occ_migrator` (owner of the `occ` and `drizzle` schemas), a protected
[password file](https://www.postgresql.org/docs/current/libpq-pgpass.html)
and TLS verification in the database URL. Keep all outputs private.
The dump contains all control-plane data.

```bash
umask 077
mkdir -p /secure/occ/upgrades || exit 1
BASELINE="$(mktemp -d /secure/occ/upgrades/baseline-XXXXXXXX)" || exit 1
export BASELINE
export PGPASSFILE=/secure/occ/pgpass
export OCC_MIGRATION_DATABASE_URL='postgresql://occ_migrator@<postgres-host>:5432/<database>?sslmode=verify-full&sslrootcert=/secure/occ/database-ca.pem'
kube=(kubectl --kubeconfig /secure/occ/kubeconfig --context '<reviewed-context>')
helm_args=(--kubeconfig /secure/occ/kubeconfig --kube-context '<reviewed-context>' --namespace openclaw-system)
occ_json=(/secure/occ/bin/occ --output json)
```

## Record the release and its configuration

Use Bash, yq v4 and jq at the repository root. Read the Installation ID and
configuration from the same Secret version.

```bash
(
  set +x
  set +a
  set -euo pipefail
  trap 'echo "Baseline capture failed. Check access, tools, inputs and storage." >&2; exit 2' ERR
  history_limit=256
  helm history oce "${helm_args[@]}" --max "$history_limit" -o json >"$BASELINE/helm-history.json" 2>/dev/null
  revision=$(jq -ers --argjson limit "$history_limit" '
    select(length == 1) | .[0] | arrays | select(length < $limit) |
    map(select(.status == "deployed")) | select(length == 1) |
    .[0].revision | numbers | select(. > 0 and . == floor)
  ' "$BASELINE/helm-history.json" 2>/dev/null)
  helm get values oce "${helm_args[@]}" --revision "$revision" --output yaml \
    >"$BASELINE/live-values.yaml" 2>/dev/null
  scripts/compare-upgrade-baseline /secure/occ/values.yaml "$BASELINE/live-values.yaml" || exit "$?"
  OCC_INSTALLATION_SECRET="$(yq -er '.installation.secretName // "occ-installation-startup"' "$BASELINE/live-values.yaml" 2>/dev/null)"
  OCC_INSTALLATION_KEY="$(yq -er '.installation.key // "installation.yaml"' "$BASELINE/live-values.yaml" 2>/dev/null)"
  "${kube[@]}" -n openclaw-system get secret "$OCC_INSTALLATION_SECRET" -o json 2>/dev/null |
    jq -sej --arg key "$OCC_INSTALLATION_KEY" '
      select(length == 1) | .[0] |
      .data[$key] as $encoded | ($encoded | @base64d) as $yaml |
      select(($yaml | @base64) == $encoded) |
      ({installationId: .metadata.annotations["openclaw.dev/installation-id"]} | tojson),
      "\n", $yaml
    ' 2>/dev/null | {
      # Copy the YAML after the JSON line unchanged.
      unset installation_id_json
      IFS= read -r installation_id_json &&
        printf '%s\n' "$installation_id_json" >"$BASELINE/installation-secret.json" &&
        cat >"$BASELINE/live-installation.yaml"
    }
  scripts/compare-upgrade-baseline /secure/occ/installation.yaml "$BASELINE/live-installation.yaml" || exit "$?"
)
```

Check the exit status immediately. Require exactly one deployed revision.
If history fills `history_limit`, increase it. Discard failed captures,
correct the cause and retry in a fresh directory.

- Exit 0 means both comparisons printed `Configurations match.`
- On exit 1, reconcile configuration drift before maintenance.
- On exit 2, check history, reads, writes, decoding and parsing.

Each input must contain one YAML mapping (possibly `{}`).
Comparisons ignore formatting and field order but check scalar types and array order.
They print no paths or configuration and save no parsed data.

If `installation-secret.json` records `null` for a missing
`openclaw.dev/installation-id` annotation,
[bind the Installation once](production-upgrade.md#bind-the-installation-once)
and repeat the capture before [checking access](upgrade-checklist.md#check-operator-access).

On success, [verify mounts and preserve external inputs](production-installation-changes.md#preserve-the-inputs-for-each-release).

## Record images and Kubernetes state

```bash
(
  set -uo pipefail
  "${kube[@]}" get pods -A -o jsonpath='{range .items[*]}{.metadata.namespace}/{.metadata.name}{range .status.initContainerStatuses[*]} {.name}={.imageID}{end}{range .status.containerStatuses[*]} {.name}={.imageID}{end}{"\n"}{end}' \
    >"$BASELINE/pod-images.txt" || exit
  "${kube[@]}" get namespaces -o json |
    jq -S '[.items[] | {name: .metadata.name, labels: .metadata.labels}]' >"$BASELINE/namespaces.json" || exit
  for kind in rolebindings networkpolicies services; do
    "${kube[@]}" get "$kind" -A -o json |
      jq -S '[.items[] | {namespace: .metadata.namespace, name: .metadata.name, roleRef, subjects, spec}]' \
        >"$BASELINE/$kind.json" || exit
  done
  "${kube[@]}" get storageclasses -o json |
    jq -S '[.items[] | {name: .metadata.name, provisioner, reclaimPolicy, volumeBindingMode,
      allowVolumeExpansion, parameters,
      default: .metadata.annotations["storageclass.kubernetes.io/is-default-class"]}]' \
      >"$BASELINE/storageclasses.json" || exit
  "${kube[@]}" get pvc -A -o custom-columns='NAMESPACE:.metadata.namespace,NAME:.metadata.name,UID:.metadata.uid,VOLUME:.spec.volumeName' \
    | cat >"$BASELINE/pvcs.txt" || exit
)
```

Check the exit status immediately. On failure, discard the capture, fix
the cause and repeat setup and capture in a fresh directory.
Private Agent routing also requires this read to succeed before using the baseline.

```bash
"${kube[@]}" get gateways,httproutes -A -o yaml >"$BASELINE/gateway-api.yaml"
```

`pod-images.txt` records running image digests. PVC UIDs must survive upgrades.
A changed UID identifies a different claim even if data survived. Stop and
reconcile the claim, volume identity and workspace against the baseline.

## Record the OCC inventory

Where supported, record the Installation’s deployment inventory.

```bash
"${occ_json[@]}" installation deployment-inventory >"$BASELINE/deployment-inventory.json"
```

Require success. You need Installation `administer` and read access to each
Namespace and Agent. For active, desired-running Agents with a selected
revision and no deployment in progress, you also need Agent `deploy` and
revision read access. Authorization or connection errors cannot prove the
endpoint is missing.

For older controllers, ask the resource or database owner for Namespace and
Agent IDs, desired states and selected revisions. Include stopped Agents.
The image helper still requires the deployment inventory endpoint.

Collect the remaining records in Bash.

```bash
(
  set -euo pipefail
  "${occ_json[@]}" installation get >"$BASELINE/installation.json"
  "${occ_json[@]}" namespace list >"$BASELINE/occ-namespaces.json"
  jq -r '.[].id' "$BASELINE/occ-namespaces.json" | while read -r ns; do
    "${occ_json[@]}" --namespace "$ns" agent list >"$BASELINE/occ-$ns-agents.json"
    jq -e 'all(.[]; .configurationReadError == null)' "$BASELINE/occ-$ns-agents.json" >/dev/null
    "${occ_json[@]}" --namespace "$ns" credential-source list >"$BASELINE/occ-$ns-credential-sources.json"
    "${occ_json[@]}" --namespace "$ns" iam role list >"$BASELINE/occ-$ns-roles.json"
    "${occ_json[@]}" --namespace "$ns" iam access-binding list >"$BASELINE/occ-$ns-access-bindings.json"
  done
)
```

Lists omit resources you cannot read. Compare IDs and states with the owner's
inventory before changing production. Stop on any missing record, unknown
inventory, failed command or unreadable Configuration. Record Client IDs
separately. Keep only credential metadata.

For older Namespace Secrets, [complete cleanup on the installed release](one-off-upgrades.md#prepare-the-maintenance-window).

## Record the database

```bash
psql "$OCC_MIGRATION_DATABASE_URL" -At \
  -c 'SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id' \
  >"$BASELINE/migrations.txt"
pg_dump --format=custom --file "$BASELINE/openclaw_enterprise.pgdump" "$OCC_MIGRATION_DATABASE_URL"
pg_restore --list "$BASELINE/openclaw_enterprise.pgdump" >/dev/null
```

`migrations.txt` holds the pre-upgrade migration receipts. `pg_restore --list`
checks that the dump is readable. Rehearse the restore in a separate, empty,
disposable database before maintenance. Provision the required roles first and
use an identity authorized to restore ownership and grants. Set
`RESTORE_DATABASE_URL` to that database privately. Keep passwords in the
protected password file because the PostgreSQL clients take URLs as arguments.
Use a `pg_dump` at least as new as the source server and `pg_restore` from the
same PostgreSQL client release. Stop the rehearsal if any command fails.

```bash
pg_restore --exit-on-error --single-transaction --dbname "$RESTORE_DATABASE_URL" -- \
  "$BASELINE/openclaw_enterprise.pgdump"
```

Keep normal ownership and ACL restoration; do not use `--no-owner` or
`--no-acl`. Set `RESTORED_MIGRATION_DATABASE_URL` privately to the dedicated
migrator login for that same restored database. From the root of a checkout of
the pre-upgrade release, install its dependencies and run:

```bash
pnpm install --frozen-lockfile
OCC_MIGRATION_DATABASE_URL="$RESTORED_MIGRATION_DATABASE_URL" pnpm db:migrate:production --check
```

Require exit 0, `migration.checked`, and the expected pre-upgrade `history`.
Compare the rehearsal database's receipts with the pre-upgrade receipts:

```bash
(
  set -euo pipefail
  psql "$RESTORED_MIGRATION_DATABASE_URL" -At \
    -c 'SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id' |
    diff -u "$BASELINE/migrations.txt" -
)
```

Compare restored data with the baseline. The
[migration history check](../../reference/settings/operations.md#migration-history)
recognizes a reviewed logical catalog restore. It cannot prove backup completeness or
provenance, or authorize launch, recovery or retry. Never overwrite the original database.

## Restore the retained candidate database

Keep writers stopped. Retain the candidate and reconcile accepted and
uncertain operations before capturing fresh receipts and a backup.

Older backups can lose writes and revive withdrawn grants or revoked service keys.
Reconcile later revocations using the retained database or, if unavailable,
independent records. Keep access closed until you confirm those denials.

Reuse the rehearsal's PostgreSQL clients, TLS settings and protected password
file. Set `CANDIDATE_MIGRATION_DATABASE_URL` privately for the candidate's
`occ_migrator`. Provision roles and a separate empty target. Confirm
`occ_migrator` has database `CREATE` and `occ_app` lacks it.
Set `RESTORE_DATABASE_URL` and `RESTORED_MIGRATION_DATABASE_URL` for its
restore and migrator logins respectively. Preserve ownership and grants.
Never overwrite the candidate, use `--clean` or drop schemas.

Install dependencies. Run Bash and jq from the candidate root without tracing.
Set `EXPECTED_CANDIDATE_HISTORY` from reconciled history (`completed` once current).

```bash
(
  set -euo pipefail
  umask 077
  : "${CANDIDATE_MIGRATION_DATABASE_URL:?}" "${RESTORE_DATABASE_URL:?}"
  : "${RESTORED_MIGRATION_DATABASE_URL:?}" "${EXPECTED_CANDIDATE_HISTORY:?}"
  CANDIDATE_RETURN=$(mktemp -d /secure/occ/upgrades/candidate-return.XXXXXXXX)
  printf 'Candidate recovery evidence: %s\n' "$CANDIDATE_RETURN"
  psql "$CANDIDATE_MIGRATION_DATABASE_URL" -XAt -v ON_ERROR_STOP=1 \
    -c 'SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id' \
    >"$CANDIDATE_RETURN/candidate-migrations.txt"
  pg_dump --format=custom --file "$CANDIDATE_RETURN/candidate.pgdump" "$CANDIDATE_MIGRATION_DATABASE_URL"
  pg_restore --exit-on-error --single-transaction --dbname "$RESTORE_DATABASE_URL" -- \
    "$CANDIDATE_RETURN/candidate.pgdump"
  OCC_MIGRATION_DATABASE_URL="$RESTORED_MIGRATION_DATABASE_URL" \
    pnpm db:migrate:production --check >"$CANDIDATE_RETURN/restored-history.json"
  jq -se --arg expected "$EXPECTED_CANDIDATE_HISTORY" \
    'length == 1 and .[0].event == "migration.checked" and .[0].history == $expected' \
    "$CANDIDATE_RETURN/restored-history.json" >/dev/null
  psql "$RESTORED_MIGRATION_DATABASE_URL" -XAt -v ON_ERROR_STOP=1 \
    -c 'SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id' \
    >"$CANDIDATE_RETURN/restored-migrations.txt"
  cmp "$CANDIDATE_RETURN/candidate-migrations.txt" "$CANDIDATE_RETURN/restored-migrations.txt"
)
```

Verify every accepted operation against the candidate, including
Agent revisions and selections, audit records, queued work IDs and other required data.

Run the [read-only check](separate-database-upgrade.md#run-a-selected-image-migration)
with `CONTROLLER_IMAGE` pinned to the return controller,
`OCC_MIGRATION_DATABASE_URL="$RESTORED_MIGRATION_DATABASE_URL"` and `--require-current`
instead of `--check`. Require exit 0 and `migration.checked` with history `completed`.
Verify Gateway and workspace volumes and image compatibility. Keep writers stopped
on discrepancies or uncertainty. After restart, verify operation and queued work
outcomes without replay.

Before reopening Console-managed GitHub access, use Installation `administer`
and `savedOnly=true` to compare each applicable Client's
[approved installations](../../reference/api.md#get-credentialclientscredentialclientidgithubappinstallations)
and [repository limits](../../reference/api.md#get-credentialclientscredentialclientidgithubappinstallationsinstallationidrepositories),
including Namespace grants, with the recovery record and later revocations.
These reads skip GitHub. Keep the restore isolated on failure or mismatch.
Older backups can show `read` instead of `none`. An absent `installationLimit`
adds no restriction.

## Verify a restored saved Configuration

With source writers paused, record the Namespace, Agent, and linked
Configuration IDs, the Configuration `generation`, and one known nonsecret
setting at the same recovery point. The check follows the Agent's
`configurationId` to read the current draft. Agent revisions preserve settings
from past deployments. Check the required revision separately using the
[upgrade checklist](upgrade-checklist.md#record-the-starting-state).

Use Bash, jq, and the release CLI (`OCC_BIN`). Point `RESTORED_OCC_URL` at the
private restored application. Use a protected `SERVICE_KEY_FILE` with read
access to the Agent and Configuration. Set the IDs and `EXPECTED_GENERATION`
from the source record. This example uses the saved assistant name as
`EXPECTED_NAME`. If it was unset, use another recorded nonsecret string and
replace `.values.ui.assistant.name` in the check.

```bash
(
  set +x
  set -euo pipefail
  restored_occ=("${OCC_BIN:?}" --url "${RESTORED_OCC_URL:?}" --service-key-file "${SERVICE_KEY_FILE:?}"
    --namespace "${NAMESPACE_ID:?}" --output json)
  configuration_id=$("${restored_occ[@]}" agent get "${AGENT_ID:?}" 2>/dev/null |
    jq -ers --arg ns "$NAMESPACE_ID" --arg agent "$AGENT_ID" --arg config "${EXPECTED_CONFIGURATION_ID:?}" '
      select(length == 1) | .[0] | select(.namespaceId == $ns and .id == $agent and
        .configurationId == $config and .configurationReadError == null)
      | .configurationId
    ' 2>/dev/null) || exit 1
  "${restored_occ[@]}" configuration get "$configuration_id" 2>/dev/null |
    jq -es --arg ns "$NAMESPACE_ID" --arg config "$configuration_id" \
      --arg generation "${EXPECTED_GENERATION:?}" --arg name "${EXPECTED_NAME:?}" '
        select(length == 1) | .[0] | .namespaceId == $ns and .id == $config
        and (.generation | type == "number" and . >= 1 and . == floor)
        and (.generation | tostring) == $generation and .values.ui.assistant.name == $name
      ' >/dev/null 2>&1
)
```

The check prints no Configuration values. Require exit 0 to accept the
rehearsal or return a restored copy to service. On failure, keep the restored
copy isolated and verify that both stores came from the recorded recovery
point. A matching Agent ID and migration history cannot verify the saved draft.

## Record Agent data

Pause workspace writes. Keep stopped Agents stopped.

For a dedicated Codex Harness, compare each edited file on the volume with an
independent copy of its latest submission **before restarting or replacing the
Gateway Pod**. Unless all match, keep the Pod running. It may hold the only
copy. Leave writes and the upgrade paused until an authorized operator preserves
and reconciles the files.

If configured, [record the dedicated Codex seccomp profile hash](codex-sandbox.md)
on every eligible node.

Verify each workspace path, PVC UID and bound volume against its inventory.
The stock Strands Box `agent` listener lacks the workspace mount.
[Compare protected storage](#compare-workspace-metadata) directly if either
side lacks the expected mount, authorized Pod access or a sample.
Do not switch containers or extend access.

Otherwise set [`TENANT_NAMESPACE` and `AGENT_ID`](production-agents.md).
Specify the Harness Pod, verified path, PVC name and basename of a trusted regular
file the Agent or user wrote in the workspace root.
For embedded Agents use the Gateway Pod,
`ROLE=gateway` and `WORKSPACE=/home/node/.openclaw/workspace`.
Use one baseline writer. Run Bash with `kubectl`, `jq`, `mktemp`, `mv` and `rm`.
Containers need Bash, `sha256sum`, `wc`, GNU find 4.9+ and `sort -z`.

```bash
(
  set +x
  set -euo pipefail
  umask 077
  HARNESS_POD='<exact-pod-name>'
  ROLE=agent
  PVC='<expected-claim>'
  WORKSPACE=/home/node/workspace
  REPRESENTATIVE_FILE='<existing-file>'
  evidence="${BASELINE:?}/workspace-${AGENT_ID:?}.txt"
  "${kube[@]}" -n "$TENANT_NAMESPACE" get pod "$HARNESS_POD" -o json 2>/dev/null |
    jq -e --arg agent "$AGENT_ID" --arg role "$ROLE" --arg path "$WORKSPACE" --arg pvc "$PVC" '
      .spec as $pod |
      ($pod.containers[] | select(.name == $role).volumeMounts) as $mounts |
      .metadata.labels["openclaw.dev/agent"] == $agent and
      .metadata.labels["openclaw.dev/workload-role"] == $role and
      .metadata.deletionTimestamp == null and .status.phase == "Running" and
      any(.status.conditions[]?; .type == "Ready" and .status == "True") and
      all($mounts[]?; .mountPath |
        (startswith($path + "/") or test("//|/\\.{1,2}(/|$)")) | not) and
      any($mounts[]?;
        .name as $volume |
        .mountPath == $path and .subPath == "workspace" and (.subPathExpr // "") == "" and
        any($pod.volumes[]; .name == $volume and .persistentVolumeClaim.claimName == $pvc))
    ' >/dev/null || exit 1
  capture=$(mktemp "$BASELINE/.workspace.XXXXXXXX") || exit 1
  trap 'rm -f -- "$capture"' EXIT
  "${kube[@]}" -n "$TENANT_NAMESPACE" exec "$HARNESS_POD" -c "$ROLE" -- \
    bash -e -o pipefail -c '
      cd -- "$1"
      case "$2" in ""|.|..|*/*) exit 1 ;; esac
      [[ ! -L "$2" && -f "$2" ]]
      hash=$(sha256sum < "$2")
      count=$(find . -type f -printf . | wc -c)
      export LC_ALL=C
      metadata=$(find . -print0 | sort -z |
        find -files0-from - -maxdepth 0 -printf "%p\0%y\0%m\0%l\0" | sha256sum)
      printf "%s %s %s complete\n" "${hash%% *}" "$count" "${metadata%% *}"
    ' bash "$WORKSPACE" "$REPRESENTATIVE_FILE" 2>/dev/null |
    jq -eRrs 'capture("\\A(?<hash>[0-9a-f]{64}) (?<count>[0-9]+) (?<meta>[0-9a-f]{64}) complete\\n\\z")
      | .hash, .count, .meta' >"$capture" || exit 1
  [[ ! -e "$evidence" && ! -L "$evidence" ]] || exit 1
  mv -- "$capture" "$evidence" || exit 1
)
```

Failed reads preserve evidence. Recheck after upgrading.

### Compare workspace metadata

Keep writes paused. Compare sample SHA-256 when available, regular-file count
and metadata (sorted paths, types, modes and raw targets without following
links). Check ownership, ACLs and required contents separately.

For direct checks, use a read-only procedure approved by the storage owner.
Verify each [workspace](../../reference/drivers/kubernetes-compute/storage-and-credentials.md)
and volume against its inventory. Before upgrading, save the source measurements
and expected absences privately outside the volume. Repeat the same checks on
the restored or upgraded volume. Save those results separately and compare them
with the source. Stop on a failed read, uncertainty or mismatch.

For Pod checks, line three hashes metadata. Point `kube` at the isolated copy.
Repeat with its namespace, Pod, PVC, the same file and fresh `BASELINE`.
Set `ORIGINAL` to the source baseline.
Require exit 0 from both captures and comparison.

```bash
original="${ORIGINAL:?}/workspace-${AGENT_ID:?}.txt"
copy="${BASELINE:?}/workspace-$AGENT_ID.txt"
[[ ! "$original" -ef "$copy" ]] && cmp -s "$original" "$copy"
```

## Compare the candidate with the installed manifest

Before the upgrade, compare the candidate chart render with the manifest Helm
saved for the revision recorded by a successful
[upgrade preflight](production-upgrade.md#rehearse-before-the-maintenance-window).
Use its `UPGRADE_EVIDENCE` directory and the same release, namespace and context.
Keep shell tracing off and keep the comparison files private because manifests
can contain Secrets.

```bash
(
  set +x
  set -euo pipefail
  umask 077
  comparison=$(mktemp -d "$UPGRADE_EVIDENCE/manifest-comparison.XXXXXXXX")
  revision=$(jq -er '.version | select(type == "number" and . >= 1)' \
    "$UPGRADE_EVIDENCE/before-helm-status.json")
  helm get manifest oce --revision "$revision" \
    --kubeconfig /secure/occ/kubeconfig --kube-context '<reviewed-context>' \
    --namespace openclaw-system >"$comparison/installed.yaml" 2>"$comparison/helm.err"
  test -s "$comparison/installed.yaml"
  attempt="$UPGRADE_EVIDENCE/helm-attempts/$(jq -er .nonce "$UPGRADE_EVIDENCE/prepared-helm-attempt.json")"
  test -s "$attempt/rendered.yaml"
  { diff -u "$comparison/installed.yaml" "$attempt/rendered.yaml" || test "$?" -eq 1; } >"$comparison/manifest.diff"
  printf 'Review the private comparison in %s\n' "$comparison"
)
```

Stop if the comparison cannot run. Use the diff to locate changes, then check
the required objects and fields in both files. Account for intended changes
such as image digests and the upgrade-attempt UUID. Review the attempt's
`server-dry-run.txt` for Helm's
upgrade-mode output and hooks. Helm history omits later live patches. Check
affected objects against the [live Kubernetes records](#record-images-and-kubernetes-state)
as well. Read the live object for any required field that the baseline does
not record.

If a required setting is missing, put it in supported chart values or
Installation settings. For example, retain a required placement label in
`controlPlane.nodeSelector` in the protected Helm values and in the
[profile input](installation-profiles.md#use-rendered-files) if you generate
those values. Reconcile protected settings with the installed release in a
separate reviewed configuration change. Use the candidate file flags only for
the [settings they support](production-upgrade.md#include-reviewed-settings).
Rerun the preflight and comparison after a change to the release or inputs.
The helper uses the stock chart without a post-renderer. Stop if a required
change still depends on a live patch or a post-renderer that the helper does
not run.

## Compare after the upgrade

Repeat in a fresh directory, including the remaining
[checklist inventory](upgrade-checklist.md#record-the-starting-state).
Expect new digests, Pod names, Helm revisions, live controller image and
Installation checksum, and appended migration receipts. Runtime releases
change selected Agent revision IDs and matching NetworkPolicy and Harness
Service selectors. Dedicated Gateway Deployment, Service and HTTPRoute
replacement can change the cluster IP and revision annotations.

Reconcile count and metadata changes with Agent writes. Investigate other
differences, especially changed PVC UIDs, missing or altered receipts,
NetworkPolicy, Service or RoleBinding changes, different file hashes and
empty or nearly empty workspaces.
