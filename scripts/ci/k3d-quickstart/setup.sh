#!/usr/bin/env bash
# Run only from a trusted release checkout. Execute the quickstart's Bash blocks
# in one operator shell so steps use precisely the variables established above.
set -euo pipefail
set +x
umask 077
: "${RUN_DIR:?}"
if [[ ${1:-} != bootstrap ]]; then
  : "${MODEL:?}" "${CODEX_TOKEN_FILE:?}"
  [[ -f $CODEX_TOKEN_FILE && -s $CODEX_TOKEN_FILE ]]
fi
mkdir -p -m 700 "$RUN_DIR"
[[ -O $RUN_DIR && ! -L $RUN_DIR && ! -e $RUN_DIR/session.sh && ! -e $RUN_DIR/k3d-state ]]
install -m 600 docs/snippets/openshell-quickstart/plugin-network-policy.yaml "$RUN_DIR/artifacts.yaml"
install -m 600 docs/snippets/openshell-quickstart/configure-installation.mts "$RUN_DIR/configure-installation.mts"
source docs/snippets/openshell-quickstart/stage-session.sh
node scripts/ci/k3d-quickstart/setup-blocks.ts "$RUN_DIR" "$@"
source "$RUN_DIR/setup-before-browser.sh"

if [[ ${1:-} == bootstrap ]]; then
  test "$CONTEXT" = "k3d-${OCC_DEVELOPMENT_KUBERNETES_CLUSTER:?}"
  uid=$(kube get namespace kube-system -o json |
    jq -er '.metadata.uid | select(test("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"))')
  printf '%s\n' "$uid" > "$RUN_DIR/cluster-uid"
  export namespace CONSOLE_ORIGIN
  node scripts/ci/k3d-quickstart/browser.ts bootstrap
  exit 0
fi

# Verify the bootstrap file in the same Agent workspace before and after onboarding.
revision=$(request GET "$base/agents/$agent" | jq -er .data.activeRevisionId)
harness_namespace="openshell-openshell-gateway-${TENANT_NAMESPACE:?}"
# The managed Sandbox name is derived from the Agent ID, and its workload Pod carries
# only the gateway's boundary labels. Select the Pod through its Sandbox owner.
sandbox_name="oc-$(printf %s "$agent" | sha256sum | cut -c1-16)"
agent_pod=$(kube -n "$harness_namespace" get pods -o json |
  jq -er --arg sandbox "$sandbox_name" '[.items[] | select(.metadata.deletionTimestamp == null and
    any(.metadata.ownerReferences[]?; .kind == "Sandbox" and .name == $sandbox) and
    any(.status.containerStatuses[]?; .name == "agent" and .ready))] |
    select(length == 1) | first.metadata.name')
workspace_check() {
  kube -n "$harness_namespace" exec "$agent_pod" -c agent -- sh -c \
    'cd /sandbox/oce/workspace && test -x . && test "$@"' sh "$@"
}
workspace_check -f BOOTSTRAP.md

save_session
export agent namespace revision CONSOLE_ORIGIN
node scripts/ci/k3d-quickstart/browser.ts onboard
workspace_check ! -e BOOTSTRAP.md
source "$RUN_DIR/setup-after-browser.sh"
