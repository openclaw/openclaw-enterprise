# Shared by the normal upgrade and explicit interrupted-preflight cleanup.

# Open the log before any observation opens a private output path. If even
# the log cannot open, hide Bash's path and let the caller report the failure.
with_cleanup_log() {
  # Bash itself can report a failed pipeline to a capped log. Keep that
  # signal in the observation process, away from the cleanup owner.
  { ( "$@" 2>>"$cleanup_log" ); } 2>/dev/null
}

preflight_cleanup_note() {
  # A full log can signal its writer. Keep SIGXFSZ out of the shell that
  # owns the cleanup queue and its EXIT trap.
  if (trap '' XFSZ; printf '%s\n' "$@" 2>/dev/null >>"$cleanup_log"); then
    cleanup_advice="see preflight-cleanup.err in the evidence directory."
  else
    cleanup_advice="$reconcile The upgrade could not write preflight-cleanup.err."
  fi
}

preflight_cleanup_error() {
  local resource=$1 errors=$2
  preflight_cleanup_note "${resource:0:300}:" "$errors"
  if [[ "$errors" == *"Precondition failed: UID in precondition"* ]]; then
    warn "could not confirm cleanup of ${resource:0:300}: an object with a different UID now holds this name, so it was left in place; $cleanup_advice"
  else
    warn "could not confirm cleanup of ${resource:0:300}: the delete request failed; $cleanup_advice"
  fi
}

# The API may return a replacement Job or Secret. Persist only its identity,
# never its contents. Empty successful output means absence; malformed or failed reads do not.
# The caller captures output-open errors. Discard jq diagnostics from the unfiltered response.
read_preflight_identity() {
  "${kube[@]}" --request-timeout=10s --namespace "$namespace" get "$1" \
    --ignore-not-found -o json |
    jq -cs '
      if length == 0 then empty
      elif length == 1 and (.[0].metadata.uid | type == "string" and length > 0)
      then {metadata: {uid: .[0].metadata.uid}}
      else error("invalid preflight identity") end
    ' >"$2" 2>/dev/null
}

remaining_preflight_consumers() {
  local resource=$1 uid=$2 child_name=$3 child_uid=$4
  local job="$evidence_dir/preflight-cleanup-job.json"
  local pods="$evidence_dir/preflight-cleanup-pods.json"
  local child="$evidence_dir/preflight-cleanup-child.json"
  # A previous Job may have left a child observation in this shared file.
  true >"$child" || return 1
  read_preflight_identity "$resource" "$job" || return 1
  "${kube[@]}" --request-timeout=10s --namespace "$namespace" get pods -o json |
    jq -ce --arg uid "$uid" 'if (.items | type) != "array" then error("invalid Pod inventory") else
      {items: [.items[] | select(
        .metadata.labels["batch.kubernetes.io/controller-uid"] == $uid or
        any(.metadata.ownerReferences[]?; .uid == $uid)
      ) | {metadata: (.metadata | {uid, name, namespace, ownerReferences})}]} end' >"$pods" || return 1
  if [[ -n "$child_name" ]]; then
    read_preflight_identity "pod/$child_name" "$child" || return 1
  fi
  node scripts/upgrade-startup-preflight.ts remaining "$job" "$uid" "$pods" "$child" "$child_uid"
}

cleanup_preflight() {
  local job_cleanup_mode=${1:-delete}
  local reconcile="preserve the evidence and reconcile pending operations against recorded UIDs."
  local cleanup_advice=$reconcile
  local cleanup_log="$evidence_dir/preflight-cleanup.err"
  local dependency="$evidence_dir/preflight-cleanup-dependency.json"
  local entry resource name uri delete_options errors uid deadline remaining child child_name child_uid
  local consumers_stopped=1 cleanup_failed=0
  ((preflight_consumer_unknown == 0)) || consumers_stopped=0
  # Stop controllers first. Foreground deletion keeps each Job until its dependent Pods end.
  for entry in ${preflight_resources[@]+"${preflight_resources[@]}"}; do
    resource=${entry%% *}
    [[ "$resource" == job.batch/* ]] || continue
    name=${resource#*/}
    delete_options=${entry#* }
    if ! uid=$(jq -er '.preconditions.uid' <<<"$delete_options") ||
      ! delete_options=$(jq -ce '.propagationPolicy = "Foreground"' <<<"$delete_options"); then
      preflight_cleanup_note "Cannot build UID-guarded deletion for $resource."
      consumers_stopped=0
      continue
    fi
    uri="/apis/batch/v1/namespaces/$namespace/jobs/$name"
    if [[ "$job_cleanup_mode" == delete ]] &&
      ! errors=$("${kube[@]}" --request-timeout=15s delete --raw="$uri" -f - \
      <<<"$delete_options" 2>&1 >/dev/null); then
      # A prior cleanup may have deleted the original. Re-read instead of
      # interpreting kubectl's error text; child settlement is still required.
      if ! with_cleanup_log read_preflight_identity "$resource" \
        "$evidence_dir/preflight-cleanup-job.json" ||
        [[ -s "$evidence_dir/preflight-cleanup-job.json" ]]; then
        preflight_cleanup_error "$resource" "$errors"
        consumers_stopped=0
        continue
      fi
    fi
    child_name= child_uid=
    for child in ${preflight_children[@]+"${preflight_children[@]}"}; do
      [[ "${child%% *}" == "$uid" ]] || continue
      child=${child#* }
      child_name=${child%% *}
      child_uid=${child#* }
    done
    deadline=$((SECONDS + 30))
    while true; do
      if ! remaining=$(with_cleanup_log remaining_preflight_consumers \
        "$resource" "$uid" "$child_name" "$child_uid"); then
        preflight_cleanup_note "Cannot confirm Job and Pod cleanup for $resource."
        consumers_stopped=0
        break
      fi
      [[ "$remaining" != false ]] || break
      if ((SECONDS >= deadline)); then
        preflight_cleanup_note "Timed out stopping $resource and its child Pods."
        consumers_stopped=0
        break
      fi
      sleep 1
    done
  done
  if ((consumers_stopped == 0)); then
    warn "preflight Job or child Pod cleanup is unconfirmed. The upgrade retained the candidate Secret and NetworkPolicy. For recovery, $cleanup_advice"
    preflight_resources=()
    return 1
  fi
  for entry in ${preflight_resources[@]+"${preflight_resources[@]}"}; do
    resource=${entry%% *}
    delete_options=${entry#* }
    name=${resource#*/}
    case "$resource" in
      job.batch/* | pod/*) continue ;;
      secret/*) uri="/api/v1/namespaces/$namespace/secrets/$name" ;;
      networkpolicy.networking.k8s.io/*)
        uri="/apis/networking.k8s.io/v1/namespaces/$namespace/networkpolicies/$name" ;;
    esac
    # Compare the original UID atomically; leave same-name replacements untouched.
    if ! errors=$("${kube[@]}" --request-timeout=15s delete --raw="$uri" -f - \
      <<<"$delete_options" 2>&1 >/dev/null); then
      if with_cleanup_log read_preflight_identity "$resource" "$dependency" &&
        [[ ! -s "$dependency" ]]; then
        continue
      fi
      preflight_cleanup_error "$resource" "$errors"
      cleanup_failed=1
      continue
    fi
    # DELETE acceptance is not disappearance: finalizers may retain the object.
    uid=$(jq -er '.preconditions.uid' <<<"$delete_options") || { cleanup_failed=1; continue; }
    deadline=$((SECONDS + 30))
    while true; do
      if ! with_cleanup_log read_preflight_identity "$resource" "$dependency"; then
        preflight_cleanup_note "Cannot record identity for $resource after deletion."
        warn "could not confirm cleanup of ${resource:0:300}. For recovery, $cleanup_advice"
        cleanup_failed=1
        break
      fi
      [[ -s "$dependency" ]] || break
      if ! with_cleanup_log jq -e --arg uid "$uid" '.metadata.uid == $uid' \
        "$dependency" >/dev/null; then
        preflight_cleanup_note "Cannot confirm original identity for $resource after deletion."
        warn "could not confirm cleanup of ${resource:0:300} because the original identity could not be verified. For recovery, $cleanup_advice"
        cleanup_failed=1
        break
      fi
      if ((SECONDS >= deadline)); then
        preflight_cleanup_note "Timed out deleting $resource."
        warn "could not confirm cleanup of ${resource:0:300} because deletion is still pending. For recovery, $cleanup_advice"
        cleanup_failed=1
        break
      fi
      sleep 1
    done
  done
  preflight_resources=()
  return "$cleanup_failed"
}
