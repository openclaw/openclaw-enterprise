#!/usr/bin/env bash
# The launcher prints its bootstrap credentials and tool failures can include
# provider output. Expose only the failing phase, exit code and static diagnoses.
set -euo pipefail
umask 077
case "${1:-}" in
  setup|git|linear|browser-recall|git-cleanup|teardown) phase=$1 ;;
  *) exit 2 ;;
esac
log="$RUNNER_TEMP/oce-credentials/$phase.log"
# Return through the diagnostic path before the runner's 105-minute setup limit.
# Kill the setup process group before teardown can acquire its installation lock.
limit=()
if [[ $phase == setup ]]; then
  limit=(timeout --signal=TERM --kill-after=15s 102m)
fi
# Record source locations without tracing command arguments or variable values.
if "${limit[@]}" bash -E -c '
  location() { printf "quickstart-location %s:%d\n" "${1##*/}" "$2" >&2; }
  trap "location \"\${BASH_SOURCE[0]}\" \"\$LINENO\"" ERR
  source "$0"
' "scripts/ci/k3d-quickstart/$phase.sh" >"$log" 2>&1; then
  printf '%s passed.\n' "$phase"
else
  status=$?
  printf '::error::%s failed (exit %s).\n' "$phase" "$status"
  grep -Ex '\[occ-dev-timing\] stage=(runtime-build|controller-build|compose-build-and-start|compose-build|image-pull|image-export|image-import|node-image-pull|cluster-create|k3d-image-import|kubernetes-readiness|helm-install) elapsed_ms=[0-9]{1,16} failed=(true|false)' "$log" | tail -12 || true
  for diagnostic in 'no space left on device' 'ImagePullBackOff' 'CrashLoopBackOff' 'connection refused' 'context deadline exceeded' 'too many open files' 'development lifecycle is already using' 'must be private and owned by the current user'; do
    if grep -Fqi -- "$diagnostic" "$log"; then printf 'Detected: %s\n' "$diagnostic"; fi
  done
  # Accept only known script names, numeric locations and fixed browser stage names.
  grep -Ex 'quickstart-location (setup|git|linear|browser-recall|git-cleanup|teardown|operator-session|setup-(before|after)-browser|git-guide-step|linear-(catalog|deploy|prompt|send|transcript))\.sh:[0-9]{1,5}' "$log" | tail -5 || true
  grep -Ex 'Control UI verification failed during (initialize|launch trusted Chromium|sign in to Console|resolve the running revision|complete onboarding|verify Workspace identity and preference|verify ready reply|reopen original conversation from chat history|search signed-in session history|open matching session history row|verify original session selected|recall saved preference)\.|OCE REST request failed with HTTP [1-5][0-9]{2}' "$log" | tail -3 || true
  grep -Ex 'quickstart-location browser\.ts:[0-9]{1,5}|Control UI navigation HTTP (0|[1-5][0-9]{2})' "$log" | tail -2 || true
  if [[ $phase == linear ]]; then
    if ! node scripts/ci/k3d-quickstart/linear-evidence.ts diagnose "$RUN_DIR" 2>>"$log"; then
      printf '%s\n' 'Linear diagnostics unavailable.'
    fi
    # Nested Bash blocks keep their visible examples in private files. Surface
    # only script locations; command text can contain credentials.
    grep -Eh '^quickstart-location (linear-(deploy|catalog|send|transcript)|operator-session)\.sh:[0-9]{1,5}$' \
      "$RUN_DIR"/linear-*.log 2>/dev/null | tail -5 || true
  fi
  if [[ $phase == setup || $phase == git || $phase == linear ]]; then
    if [[ -s "$RUN_DIR/session.sh" && -s "$RUN_DIR/requested-revision" ]]; then
      (
        source "$RUN_DIR/session.sh"
        for milestone in git-deploy-started last-write-revision git-intent.json git-write-retired git-read-result linear-deployment.json failed-deployment.json; do
          if [[ -e "$RUN_DIR/$milestone" ]]; then printf 'Reached: %s\n' "$milestone"; fi
        done
        revision=$(cat "$RUN_DIR/requested-revision")
        kube --request-timeout=10s -n "$PLATFORM_NS" get pods \
          -l "app.kubernetes.io/instance=$RELEASE,app.kubernetes.io/component=api" -o json |
          jq -r '[.items[] | select(.metadata.deletionTimestamp==null)] as $pods |
            "API Pods: " + ($pods|length|tostring) + ", Ready: " +
            ([$pods[] | select(any(.status.containerStatuses[]?; .name=="api" and .ready))]|length|tostring)' || true
        if timeout --signal=TERM --kill-after=5s 20s bash -c \
          'source "$1"; request GET "$2"' bash "$RUN_DIR/session.sh" \
          "$base/agents/$agent/deployments/$revision" > "$RUN_DIR/capability-status.json"; then
          jq -r '.data.status | select(.=="succeeded" or .=="running" or .=="failed" or .=="cancelled" or .=="pending") | "Capability deployment status: " + .' "$RUN_DIR/capability-status.json"
          # The API contract strips provider text. Only emit codes also present
          # in this checkout, never server messages, URLs, or response bodies.
          jq -r '.data | [(.warnings[]?.code), .error.code, .error.data.runtimeFailure.code,
            .error.data.runtimeFailure.cause.kind, .error.data.preparation.code] | .[] |
            strings | select(test("^[A-Z][A-Z0-9_]{2,63}$"))' "$RUN_DIR/capability-status.json" |
            while IFS= read -r code; do
              if git grep -q -F -e "\"$code\"" -- apps/controller/src packages/contracts/src; then printf 'Capability deployment: %s\n' "$code"; fi
            done
          jq -r '.data.error.data.preparation.pods[]?.containers[]? |
            select(.reason=="OOMKilled" or .reason=="Error" or .reason=="ContainerCannotRun" or .reason=="ErrImagePull") |
            "Preparation container: " + .reason + " (exit " + ((.exitCode // 0) | tostring) + ")"' "$RUN_DIR/capability-status.json"
          node --input-type=module - "$RUN_DIR/capability-status.json" <<'JS'
import { readFileSync } from "node:fs";
import { runtimeFailureCause } from "./packages/occ/src/index.ts";
const data = JSON.parse(readFileSync(process.argv[2], "utf8"));
const cause = runtimeFailureCause(data.data?.error?.data?.runtimeFailure?.cause);
if (cause) {
  console.log(`Runtime model cause: ${cause.kind}${cause.detail ? `/${cause.detail}` : ""}`);
}
JS
        else
          printf 'Capability deployment status unavailable.\n'
        fi
        # The disposable cluster has one tenant. Inspect the Gateway, Sandbox
        # supervisor and operator, including an earlier supervisor if retained.
        # Print only regional package hostnames, never paths or signed queries.
        if [[ $phase == git ]]; then
          kube -n "$PLATFORM_NS" exec -i deployment/openclaw-enterprise-worker -c worker -- \
            node --input-type=module-typescript - "$namespace" "$agent" "$revision" < scripts/ci/k3d-quickstart/git-route-status.ts || true
        fi
        runtime_log="$RUNNER_TEMP/oce-credentials/capability-runtime.log"
        harness_namespace="openshell-openshell-gateway-${TENANT_NAMESPACE:?}"
        for scope in "$harness_namespace:openshell.ai/boundary-role=supervisor" "$harness_namespace:openclaw.dev/agent=$agent" "$PLATFORM_NS:app.kubernetes.io/instance=openshell-gateway"; do
          kube --request-timeout=10s -n "${scope%%:*}" logs -l "${scope#*:}" --all-containers --tail=4000 --prefix --ignore-errors=true
        done > "$runtime_log" 2>/dev/null
        # A preparation Pod can disappear on failure. Include the worker's own
        # runtime startup classifications while keeping all logs runner-private.
        kube --request-timeout=10s -n "$PLATFORM_NS" logs deployment/openclaw-enterprise-worker -c worker --tail=1500 >> "$runtime_log" 2>/dev/null || true
        jq -Rr 'fromjson? | .code? | strings | select(test("^[A-Z][A-Z0-9_]{2,63}$"))' "$runtime_log" | sort -u |
          while IFS= read -r code; do
            if git grep -q -F -e "\"$code\"" -- apps/controller/src packages/contracts/src; then printf 'Worker diagnostic: %s\n' "$code"; fi
          done
        grep -F -- "$revision" "$runtime_log" | grep -F 'worker.openshell-git-' |
          grep -Eo 'git-recipient|git-provider-generation|git-supervisor-process|git-supervisor-network|git-reconnected-installation|bootstrap_failed|execution_replaced|supervisor_replaced|worker_replaced|write_unknown|write_refused|gateway_unauthorized|provider_overlap|preview_install_unverified|preview_release_unconfirmed|grant_changed|material_mismatch|withdrawn' |
          sort -u | sed 's/^/Git worker reason: /' || true
        grep -Eo 'PLUGIN_(NOT_IN_CATALOG|DETAIL_MISSING|NOT_READY|AUTH_REQUIRED|INSTALL_FAILED)|MODEL_PROBE_FAILED|http_401_403|http_5xx|http_other|rate_limit_exceeded|insufficient_quota|no space left on device|permission denied|certificate verify failed|unknown authority|x509: certificate' "$runtime_log" | sort -u | sed 's/^/Runtime diagnostic: /' || true
        grep -Ei 'den(y|ied)|block(ed)?|reject|403|download|failed to fetch' "$runtime_log" |
          grep -Eio 'sdmntpr[a-z]{2,25}[0-9]{0,2}\.oaiusercontent\.com' | sort -u |
          sed 's/^/Package host in diagnostic: /'
      ) 2>/dev/null || true
    fi
  fi
  if [[ $phase == git && -s "$RUN_DIR/git-read-recovery-guard" ]]; then
    grep -Ex 'deployment|route|ownership|stop|retirement|custody|sandbox|pods|registry|successor' "$RUN_DIR/git-read-recovery-guard" |
      sed 's/^/Read recovery check: /' || true
  fi
  # File presence distinguishes cluster bootstrap, model registration and Agent deployment.
  for milestone in k3d-state/state.json values.json model-source agent transport requested-revision failed-deployment.json session.sh; do
    if [[ -s "$RUN_DIR/$milestone" ]]; then printf 'Created: %s\n' "$milestone"; fi
  done
  if [[ -s "$RUN_DIR/failed-deployment.json" ]]; then
    # Print only codes documented by this checkout. Never print a provider message.
    grep -Eo '`[A-Z][A-Z0-9_]{3,}`' docs/reference/agents/deployment.md | tr -d '`' | sort -u |
      while IFS= read -r code; do
        if grep -Fq -- "$code" "$RUN_DIR/failed-deployment.json"; then printf 'Deployment: %s\n' "$code"; fi
      done
  fi
  if [[ -s "$RUN_DIR/k3d-state/kubeconfig" ]]; then
    kubectl --kubeconfig "$RUN_DIR/k3d-state/kubeconfig" --request-timeout=5s get events -A -o json 2>/dev/null |
      jq -r '[.items[] | select(.type=="Warning") | .reason | select(
        .=="FailedScheduling" or .=="FailedMount" or .=="FailedCreatePodSandBox" or
        .=="FailedAttachVolume" or .=="FailedCreate" or .=="BackOff" or .=="Unhealthy"
      )] | unique[] | "Kubernetes event: " + .' || true
  fi
  exit "$status"
fi
