# Verify or recover an OCC sync

Use this procedure with the [direct Argo CD example](argocd-control-plane.md) and its protected Bash session. Keep one operator. Limit project, repository, Application and sync access to trusted platform administrators. They can change cluster RBAC or bypass the checks.

## Change settings at the same release

After activation, [repeat a full sync](#run-a-full-sync) or edit the last verified site commit. Keep the chart commit, image digests, `verify` phase and Installation ID fixed.

For example, if port 9465 is free, move both [private metrics listeners](../observability/metrics.md) from 9464 to 9465. Coordinate with your scraper owner. Review and publish the values change.

```bash
yq -e '.installation.argoCD.phase == "verify" and .metrics.enabled == true' "$SITE/oce/values.yaml"
yq -i '.metrics.port = 9465' "$SITE/oce/values.yaml"
git -C "$SITE" diff -- oce/values.yaml
```

If you use protected CI, [prepare a proposal](#propose-a-values-change-from-ci) and skip this manual edit. Otherwise, check out the published commit in `SITE`. Update only the second source in the protected Application. Review the file before applying it.

```bash
site_commit=$(git -C "$SITE" rev-parse HEAD)
yq -e '.spec.sources[1].ref == "site"' "$APPS/application.yaml"
SITE_COMMIT="$site_commit" yq -i '.spec.sources[1].targetRevision = strenv(SITE_COMMIT)' "$APPS/application.yaml"
```

Continue through **Update the Application** and **Run a full sync**. After both rollouts, check that each process serves `GET /metrics` on the new port. If verification fails, [recover the last verified settings](#recover-or-stop).

## Propose a values change from CI

After binding, a protected CI job can [prepare the next Application](../../../deploy/examples/argocd/occ/promote-values.sh) without cluster access. Run the reviewed example from the OCE checkout with Bash, Git, `jq` and Mike Farah's `yq` v4.

Start with the last verified Application in `APPS`. Check out the published site commit in `SITE` with history back to the current pin. Its `origin` URL must match the Application. Supply the full commit from the approved change as `REVIEWED_COMMIT`.

```bash
proposal=$(mktemp -d)
bash deploy/examples/argocd/occ/promote-values.sh \
  "$APPS/application.yaml" "$SITE" "$REVIEWED_COMMIT" "$proposal/next"
```

The command reads committed values and writes `$proposal/next/application.yaml`. It expects the bound example, a descendant commit in `verify` phase and the same Installation Secret and image pins. Check publication and review the values separately. Have CI propose only the site pin in the protected Application repository. Regenerate if the base moves.

After approval, check out the accepted `application.yaml` in `APPS`. Continue with the guarded update and full manual sync below.

## Update the Application

Skip this step on first creation or when repeating the same commits. For a change, compare the live Application with the accepted copy and the proposed file. Require the same owner, destination, project, chart and image pins. Resolve any active or uncertain operation before updating.

The following patch refuses a replacement Application or an unexpected spec change. Keep the returned record even if the subsequent sync fails. Acceptance records the requested settings. Verify rollout separately.

```bash
change=$(mktemp -d "$RUN_DIR/change.XXXXXXXX")
cp "$RUN_DIR/accepted-app.json" "$change/previous.json"
yq -o=json '.spec' "$APPS/application.yaml" > "$change/candidate.json"
jq --slurpfile new "$change/candidate.json" '[
  {op:"test",path:"/metadata/uid",value:.metadata.uid},
  {op:"test",path:"/spec",value:.spec},
  {op:"replace",path:"/spec",value:$new[0]}
]' "$change/previous.json" > "$change/patch.json"
"${k[@]}" -n argocd patch application oce --type=json \
  --patch-file "$change/patch.json" -o json > "$change/accepted.json"
cp "$change/accepted.json" "$RUN_DIR/accepted-app.json"
```

## Run a full sync

Confirm the Argo CLI and kubectl target the same installation. Review both resolved commits, the live manual sync policy, Helm overrides and desired manifests. Exclude automated sync, retries, resource selection, apply-only, force, replace and pruning. [Selective sync skips hooks](https://argo-cd.readthedocs.io/en/stable/user-guide/sync-waves/). Check ownership on every change, including new names, cluster roles, policies in shared namespaces and the verification Job. Inspect `metadata.managedFields` on existing objects. Argo CD 3.6.4 can take conflicting fields during server-side apply even without the CLI force option. `FailOnSharedResource=true` only catches resources tracked by another Application. Stop if another writer owns a field you intend to change.

```bash
run=$(mktemp -d "$RUN_DIR/sync.XXXXXXXX")
printf 'Keep this private sync directory: %s\n' "$run"
# Keep paths and nonsecret settings for a fresh shell, even before save_session.
declare -p RUN_DIR KUBECONFIG CONTEXT APPS SITE OCC_SERVICE_KEY_FILE \
  PLATFORM CLUSTER_NAME PLATFORM_NS RELEASE CLUSTER_DOMAIN assets \
  CONTROLLER_IMAGE ENVOY_IMAGE > "$run/inputs.sh"
for name in EKS_CLUSTER AWS_REGION OPENSHELL_NAMESPACE OCC_SECRET_DIR; do
  if declare -p "$name" >/dev/null 2>&1; then
    declare -p "$name" >> "$run/inputs.sh"
  fi
done
app() { "${k[@]}" -n argocd get application oce -o json; }
job() { "${k[@]}" -n oce-system get job "$1" -o json; }
app > "$run/before.json"
jq -e --slurpfile a "$RUN_DIR/accepted-app.json" '
  .metadata.uid == $a[0].metadata.uid and .spec == $a[0].spec and
  .operation == null and .spec.syncPolicy.automated == null and
  .spec.syncPolicy.retry == null and .status.operationState.phase != "Running"
' "$run/before.json"
# Request both revisions explicitly. The cached resource list omits hooks.
chart=$(jq -er '.spec.sources[0].targetRevision' "$run/before.json")
site=$(jq -er '.spec.sources[1].targetRevision' "$run/before.json")
argocd app manifests oce \
  --revisions "$chart" --source-positions 1 \
  --revisions "$site" --source-positions 2 > "$run/desired.yaml"
```

Require the initialization NetworkPolicy and ServiceAccount in waves `-30` and `-20`. Require the Job in wave `-10`, before the Deployments. Stop on native Helm hook annotations.

- **Bootstrap** requires an unused `oce-bootstrap` name, zero workers and both fresh-install checks. Never repeat bootstrap to repair a failed attempt.
- **Verify** requires the retained bootstrap UID and a separate `oce-verify` Sync hook. Both `--require-current-for-installation` and `--verify-existing` must name the recorded ID. The verification Job must omit bootstrap credentials. Archive any previous verification Job and Pod evidence now. The next full sync replaces that hook.

After inspecting the files, submit once. On a timeout or disconnect, inspect the original operation before any further write. A client timeout can leave the operation running.

```bash
"${k[@]}" -n oce-system get job oce-verify --ignore-not-found -o jsonpath='{.metadata.uid}' > "$run/previous-verify"
if argocd app sync oce --strategy hook --info "run=${run##*/}" --retry-limit 0 --timeout 600 &&
   argocd app wait oce --operation --sync --health --timeout 600; then
  echo "Check the operation and Job below."
else
  app > "$run/interrupted.json"
  echo "Stop here. Inspect this operation under Recover or stop."
fi
```

After success, run these reads separately. Require a new successful operation on both requested commits. An unchanged installation can still look healthy after a hook refusal.

```bash
app > "$run/result.json"
jq -e --arg run "${run##*/}" --slurpfile before "$run/before.json" '
  .status.operationState as $op |
  .metadata.uid == $before[0].metadata.uid and .spec == $before[0].spec and
  .operation == null and
  any($op.operation.info[]?; .name == "run" and .value == $run) and
  ($op.operation.sync.resources | length) == 0 and
  .status.sync.revisions == [.spec.sources[].targetRevision] and
  $op.phase == "Succeeded" and
  $op.syncResult.revisions == [.spec.sources[].targetRevision] and
  .status.sync.status == "Synced" and .status.health.status == "Healthy"
' "$run/result.json"
job oce-bootstrap > "$run/bootstrap.json"
jq -er 'select(any(.status.conditions[]?; .type=="Complete" and .status=="True")) |
  .metadata.uid' "$run/bootstrap.json" > "$run/bootstrap-uid"
"${k[@]}" -n oce-system rollout status deploy/openclaw-enterprise-api --timeout=5m
"${k[@]}" -n oce-system rollout status deploy/openclaw-enterprise-worker --timeout=5m
```

On the first success, return to [the bootstrap instructions](argocd-control-plane.md#bootstrap-once) to save the UID and bind the Installation. On every verification sync, also require a new completed Job and authenticated access.

```bash
cmp "$RUN_DIR/first-job-uid" "$run/bootstrap-uid"
jq -e 'any(.status.operationState.syncResult.resources[]?;
  .kind=="Job" and .name=="oce-verify" and .syncPhase=="Sync" and .hookPhase=="Succeeded")' \
  "$run/result.json"
job oce-verify > "$run/verify.json"
jq -e --arg old "$(cat "$run/previous-verify")" '
  .metadata.uid != $old and any(.status.conditions[]?; .type=="Complete" and .status=="True")
' "$run/verify.json"
request GET /installation | jq -er '.data.id' > "$run/installation-id"
cmp "$RUN_DIR/installation-id" "$run/installation-id"
```

Check the live Deployment images, mounted Secret names and worker count. Keep the accepted files with the run. The check verifies administrator authority for the configured email. Exercise the original account separately.

## Exercise a configuration change

For this optional drill, use a disposable installation. Preserve backups. Record the Installation ID, bootstrap UID, both Deployment generations, Agent ID and a workspace marker.

1. Repeat a full sync at the same commits. Require a new verification Job and unchanged identities. Read the marker and send a fresh Agent request.
2. In an isolated trial, propose a visible change such as moving the metrics listeners from 9464 to an unused port. Pair it with a deliberately wrong, well-formed Installation ID. Keep the correct record independently. Require a failed migration check for the identity mismatch, unchanged Deployments and the original serving ports. Preserve failure evidence.
3. Correct only the ID. Require a new successful hook, both rollouts, working metrics at the new port, the same Installation and Agent, the marker and a fresh response. Record actual model use separately.

## Recover or stop

Freeze syncs. Keep the original credentials, database and volumes. After a disconnect, reopen the **original** directory in a private Bash session. Only source your own protected files. Before activation there may be no `session.sh`.

```bash
set -euo pipefail
set +x
umask 077
run=/path/to/original/sync.directory
source "$run/inputs.sh"
if [[ -f "$RUN_DIR/session.sh" ]]; then source "$RUN_DIR/session.sh"; fi
k=(kubectl --kubeconfig "$KUBECONFIG" --context "$CONTEXT")
app() { "${k[@]}" -n argocd get application oce -o json; }
job() { "${k[@]}" -n oce-system get job "$1" -o json; }
app > "$run/reconnected.json"
jq '.status.operationState | {phase,startedAt,finishedAt,info:.operation.info,revisions:.syncResult.revisions}' "$run/reconnected.json"
```

Match the Application UID, the `run` tag (the last part of the directory name) and both commits to the original request. If the original operation is missing or another operation replaced it, stop and reconcile before writing. Observe a running operation to completion. Preserve Job and Pod identities, outcomes and logs privately. On confirmed success finish the read checks for that attempt. After the first sync, return to [binding the Installation](argocd-control-plane.md#bind-the-installation-and-start-the-worker) in the restored shell. Use your original AWS login and private owner files. For the intentional wrong-ID test require the specific refusal and unchanged workloads before submitting the correction.

- **Interrupted bootstrap.** Reconnect to the original attempt. A missing Job cannot establish an empty database. Migrations, authentication and Installation creation can commit separately. Check [bootstrap recovery](../../reference/authentication/service-api-keys.md#recover-an-incomplete-bootstrap), including the administrator, key, default Namespace and audit evidence. A completed bootstrap can precede a failed rollout. Stop on either failure or uncertain identity. This experiment has no automatic recovery for a partial first install. Preserve the Job and use a separate fresh installation if necessary.
- **Failed verification.** Existing writers can keep serving. Stop on pending migrations or unexplained identity drift. For a known configuration error, restore the last verified immutable settings with the same ID and a new full sync. Inspect both Deployments after a partial rollout. A Git revert cannot undo database writes. Never return to bootstrap.
- **Changed Envoy addresses.** Recheck the approved proxy image and actual ready peers. Run `bash "$RUN_DIR/kubernetes/trusted-envoy-peers.sh" "$RUN_DIR/kubeconfig"` into a new private file. Stage the corrected Installation in another immutable Secret. Check the stored bytes and ID before changing the site reference and checksum. After verification and rollout, confirm the live peers still match. Preserve the previous session files, then update `$RUN_DIR/trusted-peers.json`, `$INSTALLATION_FILE` and `$VALUES_FILE` to match the accepted configuration. Run `deployment_preflight` before deploying another Agent.
- **Removal.** Delete Agents while OCC is running. Stop syncs, remove the OCC Application without cascading and retire its owned resources before its dependencies. Skip the quickstart Helm uninstall commands for OCC and OpenShell. Leave reused dependencies with their owners. Preserve shared resources, claims and keys.
