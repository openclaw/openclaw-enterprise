#!/usr/bin/env bash
# Only the staging step receives raw credentials. No private files go to Actions artifacts.
set -euo pipefail
set +x
umask 077
: "${RUNNER_TEMP:?}" "${GITHUB_RUN_ID:?}" "${GITHUB_RUN_ATTEMPT:?}"
[[ "$GITHUB_RUN_ATTEMPT" == 1 && "$GITHUB_RUN_ID" =~ ^[0-9]+$ ]]
root="$RUNNER_TEMP/first-agent-api-$GITHUB_RUN_ID"
case "${1:-}" in
  stage)
    : "${CODEX_PAT:?}" "${SLACK_APP_TOKEN:?}" "${SLACK_BOT_TOKEN:?}" "${SLACK_SENDER_TOKEN:?}" "${REPOSITORY_APP_KEY:?}"
    mkdir "$root"
    printf 'OCC_TEST_FIRST_AGENT_DIRECTORY=%s\n' "$root" >> "$GITHUB_ENV"
    mkdir "$root/private" "$root/work"
    printf '%s' "$CODEX_PAT" > "$root/private/codex"
    printf '%s' "$SLACK_APP_TOKEN" > "$root/private/slack-app"
    printf '%s' "$SLACK_BOT_TOKEN" > "$root/private/slack-bot"
    printf '%s' "$SLACK_SENDER_TOKEN" > "$root/private/slack-sender"
    printf '%s' "$REPOSITORY_APP_KEY" > "$root/private/github"
    ;;
  teardown)
    if [[ -z ${OCC_TEST_FIRST_AGENT_DIRECTORY:-} ]]; then exit 0; fi
    [[ "$OCC_TEST_FIRST_AGENT_DIRECTORY" == "$root" && -O "$root" && -d "$root" && ! -L "$root" ]]
    # Still try both cleanups and clear the account files if either one fails.
    clear_inputs() {
      result=$?
      trap - EXIT
      if [[ -d "$root/private" && ! -L "$root/private" ]]; then
        node scripts/ci/end2end/first-agent-slack.ts || result=1
      fi
      rm -rf -- "$root"
      test ! -e "$root"
      exit "$result"
    }
    trap clear_inputs EXIT
    # The QA scope normally closes the installation. Recover a launcher interrupted
    # after ownership was recorded, without ever selecting the default context.
    owner="$root/kubernetes-ownership.json"
    if [[ -f "$owner" ]]; then
      [[ ! -L "$owner" ]]
      cluster=$(jq -er --arg sha "$GITHUB_SHA" 'select(.base==$sha and .controlPlane=="kubernetes") | .cluster' "$owner")
      [[ $cluster =~ ^occ-dev-qa-k-[a-f0-9]{8}$ ]]
      state=$(jq -er '.stateDirectory' "$owner")
      [[ "$state" == "$root/work/$cluster-"??????/state ]]
      [[ "$(dirname "$state")" == "$(realpath -e "$(dirname "$state")")" && ! -L "$state" ]]
      if [[ -f "$state/state.json" ]]; then
        jq -e --arg cluster "$cluster" '.cluster==$cluster' "$state/state.json" >/dev/null
        OCC_DEVELOPMENT_STATE_DIRECTORY="$state" OCC_DEVELOPMENT_KUBERNETES_CLUSTER="$cluster" \
          OCC_DEVELOPMENT_COMPUTE_DRIVER=kubernetes OCC_DEVELOPMENT_CONTROL_PLANE=kubernetes \
          OCC_DEVELOPMENT_SANDBOX_DRIVER=openshell scripts/dev-down > "$root/recovery.log" 2>&1
      fi
      k3d cluster list -o json | jq -e --arg cluster "$cluster" 'all(.[]; .name!=$cluster)' >/dev/null
      test ! -e "$state/state.json"
    fi
    ;;
  *) exit 2 ;;
esac
