#!/usr/bin/env bash
# Bootstrap stops after the first operator opens the empty Agents page.
set -euo pipefail
set +x
umask 077
[[ ${RUNNER_TEMP:?} == /* && ${GITHUB_RUN_ID:?} =~ ^[1-9][0-9]*$ && ${GITHUB_RUN_ATTEMPT:?} =~ ^[1-9][0-9]*$ ]]
export RUN_DIR="$RUNNER_TEMP/oce-quickstart"
export OCC_DEVELOPMENT_KUBERNETES_CLUSTER="occ-dev-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
step=scripts/ci/k3d-quickstart/private-step.sh
receipt="$RUNNER_TEMP/oce-quickstart-cluster-uid"

default_config() {
  if [[ -e "$HOME/.kube/config" ]]; then
    sha256sum < "$HOME/.kube/config"
  else
    printf '%s\n' absent
  fi
}

case "$*" in
  "")
    # Never adopt an existing installation, ambient context or unpinned image.
    [[ -z ${KUBECONFIG:-} && ! -e $receipt && ! -L $receipt ]]
    [[ ${OCC_DEVELOPMENT_CONTROLLER_IMAGE:?} =~ @sha256:[0-9a-f]{64}$ ]]
    [[ ${OCC_KUBERNETES_RUNTIME_IMAGE:?} =~ @sha256:[0-9a-f]{64}$ ]]
    test -x "${OCC_TEST_BROWSER_EXECUTABLE:?}"
    k3d cluster list -o json | jq -e 'length == 0' > /dev/null
    mkdir -m 700 "$RUN_DIR"
    printf '%s\n' "$OCC_DEVELOPMENT_KUBERNETES_CLUSTER" > "$RUN_DIR/owner"
    default_config > "$RUN_DIR/default-before"
    node --input-type=module <<'JS'
import { chromium } from "playwright";
import { preflightTrustingBrowser } from "./tests/helpers/trusted-chromium.ts";
await preflightTrustingBrowser(chromium, process.env.RUN_DIR, []);
JS
    bash "$step" setup bootstrap
    cp "$RUN_DIR/cluster-uid" "$receipt"
    ;;
  teardown)
    # The workflow also calls this after a failed or interrupted setup.
    if [[ ! -e $RUN_DIR ]]; then
      test ! -e "$receipt"
      exit 0
    fi
    [[ -O $RUN_DIR && ! -L $RUN_DIR && -f $RUN_DIR/owner ]]
    test "$(<"$RUN_DIR/owner")" = "$OCC_DEVELOPMENT_KUBERNETES_CLUSTER"
    status=0
    bash "$step" teardown bootstrap || status=$?
    default_config > "$RUN_DIR/default-after"
    if ! cmp -s "$RUN_DIR/default-before" "$RUN_DIR/default-after"; then
      echo '::error::The default kubeconfig changed.'
      exit 1
    fi
    # Retain the launcher's private records if cleanup needs recovery.
    if (( status != 0 )); then exit "$status"; fi
    test ! -e "$RUN_DIR/k3d-state"
    rm -rf -- "$RUN_DIR"
    test ! -e "$RUN_DIR"
    ;;
  *) exit 2 ;;
esac
