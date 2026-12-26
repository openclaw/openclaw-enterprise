#!/usr/bin/env bash
# Step outcomes and public Kubernetes UIDs only. Never upload the work directory.
set -euo pipefail
case "$SCENARIO:$TARGET" in
  bootstrap/k3d:local-k3d)
    receipt="$RUNNER_TEMP/oce-quickstart-cluster-uid"
    count=1
    selected="$K3D:$LOCAL_CLEANUP"
    other="$K8S:$CLUSTER_CLEANUP"
    ;;
  bootstrap/k8s:standalone-k3s)
    receipt="$RUNNER_TEMP/oce-k8s-uids"
    count=3
    selected="$K8S:$CLUSTER_CLEANUP"
    other="$K3D:$LOCAL_CLEANUP"
    ;;
  *) exit 1 ;;
esac
{
  printf '### %s on %s\n\n' "$SCENARIO" "$TARGET"
  printf 'Commit `%s`, run %s, attempt %s\n\n' "$GITHUB_SHA" "$GITHUB_RUN_ID" "$GITHUB_RUN_ATTEMPT"
  printf 'Installation and verification **%s**, teardown **%s**, registry cleanup **%s**\n\n' \
    "${selected%:*}" "${selected#*:}" "$REGISTRY"
} >> "$GITHUB_STEP_SUMMARY"
[[ $selected == success:success && $other == skipped:skipped && $REGISTRY == success ]]
uids=()
while IFS= read -r uid; do
  [[ $uid =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]
  uids+=("$uid")
done < "$receipt"
[[ ${#uids[@]} == "$count" ]]
printf 'Verified namespace UIDs (kube-system, then system and tenant if present) `%s`\n' "${uids[*]}" >> "$GITHUB_STEP_SUMMARY"
