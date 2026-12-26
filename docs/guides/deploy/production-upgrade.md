# Upgrade production images

Upgrade [Kubernetes Compute releases](production-installation.md) with
`scripts/upgrade-production-images` or [profile commands](production-upgrade-command.md)
and the [OCC CLI](../cli.md#connect-to-your-installation).
[Preprovisioned Namespace canaries](../../reference/drivers/kubernetes-compute/preprovisioned-namespace.md)
lack the required chart-owned initializer.

1. [Prepare the release](#prepare-the-release) and live baseline. Take [required backups](upgrade-checklist.md).
2. [Check OIDC literals](oidc-upgrade.md#preserve-oidc-values-during-a-chart-upgrade),
   [run preflight](#rehearse-before-the-maintenance-window) and [compare manifests](upgrade-baseline.md#compare-the-candidate-with-the-installed-manifest).
3. Plan traffic handoff and freeze writers. Apply the [control plane](#upgrade-the-control-plane)
   or [runtime](#upgrade-agent-runtimes) upgrade once with fresh evidence.
4. [Verify](#verify-the-release) with a real workload.
5. [Recover from a partial failure](#recover-from-a-partial-failure) before retrying.

Use `--controller-image` for API and worker. Repository credentials also require
`--broker-image`; restarting the broker can interrupt existing Agents.
`--runtime-image` updates Gateway and runtime images, redeploying running Agents
concurrently. Allow capacity for overlapping versions. API and worker stop during
migration and rollout.

Reserve the unchanged checkout. Keep evidence and baselines outside the chart.
Chart checks precede cluster access.

Configure endpoint and TLS settings in the selected kubeconfig.
Unset `HELM_KUBEAPISERVER`, `HELM_KUBECAFILE`, `HELM_KUBETLS_SERVER_NAME` and
`HELM_KUBEINSECURE_SKIP_TLS_VERIFY` before starting or resuming.
These override kubeconfig/context flags.

[Review settings](#include-reviewed-settings). For [required audit receipts](one-off-upgrades.md#required-audit-receipts),
stop audit reads before upgrading.
For the experimental two-cluster profile, first
[upgrade the execution chart](../../testing/kubernetes.md#upgrade-the-execution-chart).

## Prepare the release

Before switching controllers, [retire managed stock Box workloads](../integrations/build-strands-box-companion.md#upgrade-or-roll-back-the-image-pair)
with the original API and Worker. Some releases need the companion first.

Stop preserves Agents and workspaces. Confirm Stop succeeded, `activeRevisionId`
cleared, and Pods and managed credential copies disappeared, even after failed
starts. Resolve pending deletions separately.

New deployments include [managed repository names and permissions](../../reference/settings.md#agent-system-prompt)
by default. Model providers and chat users may see them. Check custom Gateway
plugin paths and verify compatible API, worker and runtime images before
reopening deployments.

For retained conversations, send a unique nonsecret marker through the approved
interface. Privately record its Agent and location.

- [Published](../../release/containers.md#prepare-and-publish) or built images pinned by
  lowercase `@sha256:` digest from the reviewed commit with passing checks.
- Clean checkout at `RELEASE_SOURCE_SHA`. Run the helper from its root.
- Matching [OCC CLI](../cli.md#connect-to-your-installation) at `--occ`. To build
  it, run `go build -trimpath -o bin/occ ./cmd/occ` in the release checkout.
- [Baseline](upgrade-baseline.md) of Helm, Kubernetes, OCC and database state.
- Protected production kubeconfig, Helm values, Installation YAML, OCC service key
  and optional CA bundle.
- Bash, Python 3, Node.js matching `package.json` `engines.node`, Helm, kubectl,
  jq, yq, cmp and mktemp. The Helm upgrade identity lists Deployments, StatefulSets,
  Pods and PVCs cluster-wide. In the release namespace it creates, reads and deletes
  preflight Jobs, Secrets and NetworkPolicies, lists Jobs, reads Pods, logs and
  Installation Secrets, and gets, patches and watches Deployments. Rendered
  cert-manager Certificates require server-side dry-run apply.
  Preparation and resume check `update` on the named Installation Secret only
  for pending writes. Staged immutable Secrets remain read-only. Apply and resume
  check `patch` before stopping a running worker. Denials stop the command.
  Inconclusive checks warn.
- for the bundled Collector, grant `get` on its config Secret in the release namespace.
  [Refresh that Secret](../observability.md#refresh-the-collector-configuration-on-upgrade)
  from the release checkout and restart the Collector, including for image-only releases.
  Differences in `collector.yaml` or `kubernetes.yaml` stop preparation.
  Use `--collector-config-reviewed` only for intentional, reviewed differences.
- PostgreSQL backups for controller migrations and Agent-volume backups for
  runtime releases that can require data restoration.

Upgrades ignore `bootstrap.password` and `bootstrap.serviceKey`.
Keep original values and the legacy PVC through [verification](#verify-the-release)
and the rollback window. Find the claim in the release namespace using the
effective `bootstrap.password.claimName` or saved initializer hook. Preserve
needed credentials outside the claim. Verify no workload, retained Helm
manifest, or hook references it before deletion.

Repository-enabled releases require `--controller-image` and `--broker-image`,
even for unchanged digests. Stage trusted images as UID 1000 on Linux with OpenSSL
and Docker Engine supporting platform-specific inspection and export. Nodes
matching the control-plane selector must share the host's native `linux/amd64`
or `linux/arm64`. Freeze those nodes and labels. The helper lists Nodes and
release namespace ReplicaSets and runs a read-only worker exec check. Local preflight checks protocol compatibility. Check image availability,
admission, image trust, database durability and session disposal separately.

Check [operator access before the freeze](upgrade-checklist.md#check-operator-access).
The service key needs Installation `read` and `administer` and all Namespace and Agent reads.
For running Agents with a selected revision and no pending deployment, allow Agent `deploy` and revision `read`.
Controller digest changes require reading every selection, including during Stop and deletion.

Controller-only upgrades require retained running Agents’ saved Harness settings
(`occ agent revision`) and accepted [repository restart assessments](../../reference/repository-credentials/worker-replacement.md)
from the API. Repeat preparation after inventory changes. Check
[Git continuity](upgrade-checklist.md#record-the-starting-state)
and [release order](upgrade-checklist.md#apply-the-release-in-dependency-order).

For runtime upgrades, review drafts. The OCC key needs Configuration and
replacement AgentRevision `read`. Doctor needs Kubernetes reads of replacement
Pods and gateway exec.

For OpenShell, changed Harness commands require fresh Agent revisions. Existing
Sandboxes require the original launch specification. Plan an authorized
redeployment from reviewed drafts, even with an unchanged runtime image.

In controller-only releases, changed Pod specs restart affected Agent Pods once on the same image. Broker restarts recreate dedicated Codex Pods and can leave sessions the Worker cannot replace. Review the interruption, drafts, deploy grants and authorized replacements. Stop if recovery is unsafe and follow [broker recovery](../repository-credentials/installation.md#install-and-verify).

Use a dedicated Bash shell in the reviewed checkout. Set `OCC_CA_BUNDLE` only for a private CA.

```bash
umask 077
export OCC_URL='https://<internal-occ-host>'
export OCC_SERVICE_KEY_FILE='/secure/occ/operator-service-key.json'
# export OCC_CA_BUNDLE='/secure/occ/occ-ca.pem'
export RELEASE_SOURCE_SHA='<full-40-character-git-sha>'
export UPGRADE_EVIDENCE="/secure/occ/upgrades/$(date -u +%Y%m%dT%H%M%SZ)"
git rev-parse HEAD
git status --short --untracked-files=all
```

Continue only if HEAD matches the reviewed commit and status succeeds without
output. The evidence directory must not exist; it is created with mode `0700`. Set the target once in the same shell:

```bash
target=(--kubeconfig /secure/occ/kubeconfig --context '<reviewed-context>'
        --namespace openclaw-system --release oce
        --values /secure/occ/values.yaml --installation /secure/occ/installation.yaml
        --source-revision "$RELEASE_SOURCE_SHA" --occ /secure/occ/bin/occ)
```

### Include reviewed settings

Keep `--values` and `--installation` unchanged. Review private copies.

```bash
cp /secure/occ/values.yaml /secure/occ/candidate-values.yaml
cp /secure/occ/installation.yaml /secure/occ/candidate-installation.yaml
chmod 600 /secure/occ/candidate-values.yaml /secure/occ/candidate-installation.yaml
```

[Convert flat routing](gateway-routing-upgrade.md).
Candidates support [separate migrations](separate-database-upgrade.md) and [immutable Installation Secrets](immutable-installation-upgrade.md).
If `codex-plugin` uses `catalogSource: openai-curated`, check
[hosted discovery connectivity](installation-profiles.md#hosted-discovery-connectivity).
Set `catalogSource: hosted` in the file you pass to `--candidate-installation`.
For OpenShell, add [cluster exclusions](one-off-upgrades.md#openshell-cluster-exclusions) there.
See [one-off upgrades](one-off-upgrades.md#envoy-channel-egress) for legacy Slack proxies.
A candidate can wrap one existing `drivers.plugin` registration in an array
with the same `id` and `configuration`. Remove `agentNativeAdmin.sharedCookieDomain`
and preserve `auth.baseUrl` and `agentNativeAdmin.domain` for cookie scope.
For migration 0163, [convert Agent chat grants](one-off-upgrades.md#agent-chat-permissions)
and supply the required controller report. Review images, drafts and credentials
before maintenance. Check external access separately.
Candidates cannot change other IAM settings, authentication, Installation identity, database credentials,
bootstrap, native administration, Compute identity or cluster trust, or repository
settings, including the GitHub Backend, registry path, Repo Driver and Compute credential-service peer.
Select images with their flags; do not edit image fields or the managed
Installation checksum in candidate files.

Keep the referenced repository registry ConfigMap, broker trust Secrets and
other external credential-service configuration unchanged through release
and recovery. The helper compares references, not contents; review them first
with the [repository installation guide](../repository-credentials/installation.md).

Add either or both flags:

```text
--candidate-values /secure/occ/candidate-values.yaml
--candidate-installation /secure/occ/candidate-installation.yaml
```

The helper saves private evidence, applies selected images and the preserved
broker endpoint, then writes to `--values` and, if changed, `--installation`.
Installation changes update the mutable Secret or select its staged immutable
successor and restart OCC with the new checksum. Keep supplied candidate files
unchanged for recovery.

### Apply other Installation changes

Unsupported candidate settings stop the helper with `candidate
Installation changes a protected setting`. Apply other changes, such as newly
recommended resource values, [separately](production-installation-changes.md).
The installed controller refuses [new cluster exclusions](one-off-upgrades.md#openshell-cluster-exclusions).

## Bind the Installation once

Set `OCC_URL` and `OCC_SERVICE_KEY_FILE`. Use the API ID, not bootstrap JSON;
skip correct annotations:

```bash
(
  set -o pipefail
  OCC_INSTALLATION_ID=$(occ installation get --output json | jq -ser '
    select(length == 1) | .[0].id | select(type == "string") |
    select(test("\\Ains_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\z"))
  ') &&
  OCC_INSTALLATION_SECRET=$(yq -o=json '.' /secure/occ/values.yaml | jq -ser '
    select(length == 1) | .[0] | objects | .installation.secretName |
    if . == null then "occ-installation-startup" else . end |
    select(type == "string" and length <= 253) |
    select(test("\\A[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*\\z"))
  ') || { printf '%s\n' 'Invalid inputs; annotation unchanged.' >&2; exit 1; }
  kubectl --kubeconfig /secure/occ/kubeconfig \
    --context '<reviewed-context>' --namespace openclaw-system \
    annotate secret "$OCC_INSTALLATION_SECRET" \
    openclaw.dev/installation-id="$OCC_INSTALLATION_ID"
)
```

Never overwrite a different ID; reconcile cluster and bootstrap records.

## Rehearse before the maintenance window

Add `--preflight-only --evidence-dir "${UPGRADE_EVIDENCE}-preflight"` to either
command. While writers run, preflight checks inputs, image pairs, Helm server dry run,
Certificate admission, startup and migrations.

The migration Job uses the candidate image, initializer credential and CA.
Hook mode uses `--check`. [Separate mode](separate-database-upgrade.md) checks
Installation identity with `--check-for-installation`. Both allow recognized
pending history. The separate hook requires completed history. Pods retain
chart security and NetworkPolicy labels.
Cleanup confirms Jobs and Pods disappear before Secrets and NetworkPolicies.

Controller-only rehearsal lists up to ten repository blockers. Missing or unknown
assessments prevent startup and migration checks. For `original-worker-required`,
plan downtime for Stop and cleanup or [replacement](#upgrade-agent-runtimes).

For controller digest changes, check `inventory/` for [`managedBox`](#prepare-the-release).
If Worker preflight blocks without a match, check unselected revisions, failed
deployments and Stop outcomes on the original release.
Either blocker returns 1 after cleanup.

Keep the live immutable Installation Secret or
[stage a successor](immutable-installation-upgrade.md) before preflight.

After [preflight cleanup](production-upgrade-recovery.md#clean-up-preflight-resources),
freeze other Helm changes, automated OCC restarts and scaling, and Agent deployments.
Freeze drafts for runtime upgrades. Settle queued and running work.
The helper stops this release's API and worker. Stop all other writers,
including independent APIs, workers and maintenance processes. Check node connectivity. Never force-delete
OCC Pods. Verify partitioned processes stopped despite Pod removal.
Maintain restrictions through recovery.

Omit `--preflight-only` and use unused `"$UPGRADE_EVIDENCE"`. Checks repeat.

Time both interruptions on an isolated, populated installation using separate
endpoints, the same command, a [protected baseline](upgrade-baseline.md), and
fresh evidence. [Preserve candidate writes](upgrade-baseline.md#restore-the-retained-candidate-database).
Return to software compatible with retained state and schema, then read back an
acknowledged candidate write.

## Upgrade the control plane

[Prepare credentials](production-upgrade-credentials.md). Shared-namespace releases refuse
[split-layout tenants](../../reference/drivers/kubernetes-compute.md#existing-split-layout-installations). Check before maintenance.

With `--controller-image`, `--controller-compatibility-results FILE` checks
[PostgreSQL qualification](../../testing/postgresql.md#released-controller-compatibility)
for installed and candidate digests (index, manifest and config differ).
Writes, configured IAM activation and cleanup must pass before shutdown.
[Recovery retains the report](production-upgrade-recovery.md). `sourceSha` identifies only the test commit.

Only supplied reports trigger preflight warnings for missing, inconclusive or
rejected history. Rejection requires another recovery controller.
Always [run `recovery-history` on the recovery/candidate report](../../testing/postgresql.md#check-a-recovery-controller-before-maintenance)
before maintenance (same candidate). Require exactly one `current` result and
[read back candidate writes](../../testing/postgresql.md#rehearse-an-in-place-controller-switch).
Writers stop. Online migration and rollback remain unqualified.

```bash
export CONTROLLER_IMAGE='<registry>/controller@sha256:<64-hex-digest>'

scripts/upgrade-production-images "${target[@]}" \
  --controller-image "$CONTROLLER_IMAGE" \
  --evidence-dir "$UPGRADE_EVIDENCE"
```

```text
Upgrade: Preparing the upgrade. [2026-11-20T10:00:00Z]
...
Upgrade: Verifying upgrade completion. [2026-11-20T10:05:12Z]
Upgraded controller image; no Agent deployments were requested.
```

Stderr shows phases with UTC timestamps when available. Numbered Doctor checks
include memory waits. Stdout confirms completion. `--verbose` shows native
output. Private evidence retains scale/rollout logs. Reconcile uncertain writes.

Repository-enabled releases also require immutable `--broker-image "$BROKER_IMAGE"`.
Keep protected values equal to live values. The helper preserves the broker hostname,
qualifies the pair before mutation, and verifies deployment and capability.

Check a running Agent before upgrade with `--verify-agent AGENT_ID --verify-agent-namespace NAMESPACE_ID`
(incompatible with `--runtime-image`). Before shutdown, verify [runtime inspection](../../reference/cli.md#runtime-status-and-logs),
exact Agent `read`/`operate` and active AgentRevision `read`. Freeze its deployment,
stop and deletion through verification.

Completion requires the original active revision, Ready workload roles and any
observed provider Harness still running; replacement Pod UIDs are allowed. Readiness
does not prove routing, model or channel availability. A final-check failure leaves no
`completed` marker; follow [recovery](production-upgrade-recovery.md#resume-an-unfinished-prepared-upgrade).

Initial preflight keeps writers serving. Inspect any `preflight-<api|worker|migration>.log`.
[Identity checks](../../flows/coordinated-production-upgrade.md) reject missing, different or unreadable Installations before further shutdown.
Failed resume stops further shutdown; writers may already be stopped. Preserve the lock and
current `upgrade-preflight-resume.*` evidence; follow [preflight cleanup](production-upgrade-recovery.md#clean-up-preflight-resources).

The helper stops both writers before updating protected inputs or replacing changed mutable Secret data.
Helm migrates or [verifies a separate database deployment](separate-database-upgrade.md), bootstraps, and restores Deployments.

## Upgrade Agent runtimes

For separate Gateway and Box images, skip `--runtime-image` and
use the [separate image procedure](../integrations/build-strands-box-companion.md#upgrade-or-roll-back-the-image-pair).

```bash
export RUNTIME_IMAGE='<registry>/runtime@sha256:<64-hex-digest>'

scripts/upgrade-production-images "${target[@]}" \
  --runtime-image "$RUNTIME_IMAGE" \
  --evidence-dir "$UPGRADE_EVIDENCE"
```

With repository credentials, also pass `--controller-image` (current
digest) and `--broker-image` (selected digest). The worker and broker still restart.

Automatic deployments leave [development mode](../../reference/agents/deployment.md#development-mode)
off. If preflight refuses an Agent that needs it, stop that Agent, upgrade,
then review and deploy it manually with `--development`.

Correct refused drafts. Older images and oversized Configurations can defer
validation until deployment. Check preflight warnings.

Before mutation, the command requires a complete authorized inventory,
no pending deployment and a readable selected version in a ready Namespace
for each running Agent. It lists up to ten Agents missing versions. Stop,
delete or deploy each, then use a new evidence directory.

After quiescing OCC, the command updates the mutable startup Secret or selects
its staged immutable successor, then runs Helm with the selected controller. The
checksum restarts API and Worker.

After recovery, the command redeploys recorded running Agents.
One fleet deadline (`--timeout-seconds`) covers deployment success,
revision selection and `Running`, `Ready` Pods on the requested digest.
If OCC refuses deployment, correct the named Agent and
[resume](production-upgrade-recovery.md#correct-a-refused-agent-deployment).
Stopped and deleting Agents remain untouched. An empty fleet updates defaults without proving startup.

OpenClaw runs startup-safe migrations and plugin convergence before each gateway
becomes ready. This workflow replaces immutable images instead of running
`openclaw update`, so the command then runs
`openclaw doctor --lint --json --severity-min error` inside every replacement
gateway, one at a time, each within `--timeout-seconds`. Doctor shares the
gateway's memory limit, so it first waits for free gateway memory; this cannot
reserve memory or guarantee no OOM kill. Doctor is read-only here; a reported
error, or a gateway evicted, replaced, restarted, or not `Ready` after the last
Doctor, fails the upgrade. Doctor output is saved under `status/*.doctor.*`; see
[Doctor recovery](production-upgrade-recovery.md#correct-a-doctor-failure).
Gateways run `doctor --fix` themselves only
for [older state](../../reference/drivers/kubernetes-compute/storage-and-credentials.md#gateway-storage).

```text
Upgraded runtime image; controller image remained unchanged and <count> running Agents selected new revisions.
```

One Helm release applies the selected images before fleet deployment.

## Verify the release

Keep evidence private. Match `source-revision` to the target source commit,
`.id` in `installation-after.json` to the expected Installation ID, and `.version`
in `after-helm-status.json` to this upgrade's deployed Helm revision.
`after-helm-status.txt` summarizes the response.
`completed` confirms Helm revision, authenticated Installation access and selected
[fleet](#upgrade-agent-runtimes) or [continuity](#upgrade-the-control-plane) checks.
In `after-workloads.json`, each API and worker Deployment must match its rollout
UID and generation with one updated, available replica. On error or a missing
marker, save these observations before [recovery](production-upgrade-recovery.md).
Resume can replace them.

Before ending maintenance, confirm current readiness with [monitoring](production-handoff.md#connect-alerts-to-a-response)
or manual checks. Require passing [post-rollout checks](upgrade-checklist.md#verify-the-retained-installation)
for the target release and expected Agent revision. Check manually if synthetic
evidence is missing, stale or inconclusive. Investigate failures and reconcile
uncertain writes before retrying.

Reopen marked conversations, find the marker and get fresh replies.

After traffic selection, [verify the served Console](production-upgrade-console.md).

## Recover from a partial failure

Maintain the freeze. Use a recovery controller that reads saved revisions.
Keep the evidence directory and sibling runtime `.dispatch-state` journal.
After disconnect, check Helm, rollout and Agent results. Without `completed`,
the outcome remains uncertain.

Check initialization with the matching CLI and a trusted kubeconfig:

```bash
job_target=(--kubeconfig /secure/occ/kubeconfig --context '<reviewed-context>'
            --kube-namespace openclaw-system --release oce)
/secure/occ/bin/occ installation plan "${job_target[@]}"
```

Both `plan` and `doctor` (Job status only) are read-only. Without a recorded
UID, [results](production-handoff.md#resume-an-installation-in-progress) describe the current Job.
To confirm database state and completion, [reconcile migrations and Agent deployments](production-upgrade-recovery.md)
before resuming.

### Roll back across human sign-in

Migration `0037` adds the human sign-in state, and `helm rollback` never reverses it. See [roll back across human sign-in](production-upgrade-recovery.md#roll-back-across-human-sign-in) before any rollback.

## Current limits

- No canary, batching, general runtime compatibility check, automatic rollback,
  or cluster-wide upgrade lock.
- Redeployment uses current drafts.
- The runtime flag selects one image for both roles.
- Verify workflows and restores separately.

See the [production image upgrade flow](../../flows/coordinated-production-upgrade.md)
for implementation details and failure boundaries.
