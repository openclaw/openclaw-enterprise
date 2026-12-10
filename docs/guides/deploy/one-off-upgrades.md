# One Off Upgrades

Check these release-specific transitions before the
[normal image upgrade](production-upgrade.md). Fresh installations use
[installation setup](production-installation.md).

For flat Gateway settings alone, follow [Gateway conversion](gateway-routing-upgrade.md).
For Kubernetes Compute installations that predate channel egress, use
[Envoy channel egress](#envoy-channel-egress) once, even with channels disabled.
It also converts flat Gateway settings. Use the normal command for later upgrades.

## Required audit receipts

Earlier audited releases required a committed access record for each Agent
audit page and linked message. The [new setting](../../reference/settings/production.md#control-plane-audit)
defaults to best effort when omitted. The managed image upgrade cannot switch
it on. Both `occ installation upgrade` and `scripts/upgrade-production-images`
protect Helm settings. Adding `controlPlaneAudit.requireDisclosureReceipt` only
to `--candidate-values` fails the comparison. Editing the baseline first makes
it differ from the live release.

If you require receipts, the image upgrade cannot guarantee continuity.
Postpone the upgrade unless you have a reviewed procedure for a separate
settings change and can complete these checks.

1. Rehearse the image upgrade with the installed settings and the separate
   change to set `controlPlaneAudit.requireDisclosureReceipt` to `true` on a matching
   isolated installation. Verify that allowed reads write receipts. When you
   reject receipt inserts there, pages, linked messages and captured content
   must return `503` without data.
2. Stop and drain Agent audit reads on all routes before upgrading. Keep them
   stopped during rollout and recovery, including access through older replicas.
3. Apply the rehearsed changes. Check the live release before refreshing
   protected inputs. Match `values.yaml` to Helm release values and
   `installation.yaml` to the live Installation Secret, including the
   directory selected by the operator profile if applicable. Preserve upgrade evidence.
4. Verify the setting and a successful receipt on every serving API replica
   before reopening reads. A rendered chart alone cannot establish enforcement.

## Envoy channel egress

`scripts/upgrade-channel-egress` replaces the chart-managed Slack proxy with
managed Envoy through the checked controller, database and Helm upgrade.
Ordinary image upgrades refuse this change.

**Supported sources.** Kubernetes Compute before [PR #6529](https://github.com/openclaw/openclaw-enterprise/pull/6529).
The parent of `32662b9d22aed39f782a7058ace80d0f82df44a6` defines the format.

- **Enabled.** Helm sets `slackProxy.enabled: true`. In the external Installation,
  `runtime.channels.proxyUrl` and `runtime.channels.managedProxy` must match
  this release’s chart-managed Slack proxy.
- **Disabled.** Helm omits `slackProxy` or supplies an object with `enabled`
  absent or `false`. The Installation omits `runtime.channels`. The helper
  accepts `{}`, but the installed controller requires a valid `proxyUrl` in
  that object. The upgrade removes obsolete keys, keeps channels disabled
  and skips Envoy provisioning and Agent Stop and Deploy. Release and
  inventory checks still apply.

In both cases, `api.channelDirectoryProxyUrl` must be absent or empty. The helper rejects external
proxies and existing `channelEgress` keys in Helm or the Installation’s Compute runtime.

For both channel settings, set `OCC_BINARY` to the target CLI path. Use
`OCC_BINARY=occ` if `PATH` selects the correct binary.

For enabled legacy channels with running Agents, check guarded Stop in a
trusted checkout. `--preflight-only` skips Stop.
Set `INCUMBENT_SOURCE_REVISION` from the installed controller image’s verified
source commit. Reserve `SOURCE_REVISION` for the target.

```bash
(
  set -o pipefail
  [[ ${INCUMBENT_SOURCE_REVISION:-} =~ ^[0-9a-f]{40}$ ]] &&
    GIT_ALLOW_PROTOCOL= GIT_NO_LAZY_FETCH=1 git --no-replace-objects cat-file blob \
      "${INCUMBENT_SOURCE_REVISION}^{commit}:packages/contracts/openapi/occ-api.openapi.json" |
    jq -e '.paths["/namespaces/{namespaceId}/agents/{agentId}/stop"].post |
      .operationId == "stopAgent" and
      any(.parameters[]?; .in == "query" and .name == "expectedActiveRevisionId")' >/dev/null &&
    "${OCC_BINARY:?Select the operator CLI}" agent stop --help |
    grep -E '^[[:space:]]+--if-active-revision[[:space:]]' >/dev/null &&
    printf '%s\n' 'Guarded Stop source and CLI checks passed.'
) || { printf '%s\n' 'Hold the upgrade. Verify the installed controller and operator CLI.' >&2; false; }
```

Hold if provenance is missing or either check fails. Declared support cannot
prove live enforcement. Older APIs can return HTTP 400 after the journal
records `sending`. [Reconcile uncertain Stops](#recover-and-verify).

**Target.** Use this checkout’s controller image and stock chart from the same
full Git commit. The upgrader checks image/source identity, installed migration
history, candidate startup and Installation selection. PR #6529 alone rejects
old settings and lacks this script. [TASK-0054](../../../specs/plans/0054-channel-egress-installation-upgrade.md)
records live qualification and remaining checks.

### Check Configuration bindings

Follow the [upgrade checklist](upgrade-checklist.md). Back up affected data
and verify restoration before retiring credentials or deleting Agents on
the installed release. Check
[retired credential delivery](production-upgrade-credentials.md) and
[old proxy selections](../../reference/agents/network-proxy.md#existing-namespace-secret-selections).

For either channel setting, new attempts require migration preflight before
Stop or writer shutdown. Rehearsal also checks pending migrations. Inspect
`preflight-migration.log`.

- `MIGRATION_LEGACY_CONFIGURATION_BINDINGS` (0123). Remove or replace Namespace
  Secret bindings in all Configuration drafts, including disabled accounts
  and channels other than Slack. Settle queued and running provisioning.
  Retained revisions with old bindings or a top-level `secret_driver_id` also block migration.
- `MIGRATION_LEGACY_HARNESS_BINDINGS` (0130). Retire model Secret references
  in Agent drafts, Presets and retained revisions. Finish pending provisioning
  and retry failed requests. If you abandon a failed request, retire other uses
  before deleting its model Secret.
- `MIGRATION_NAMESPACE_SECRETS_REMAIN` (0131). Remove references, then retire
  all remaining Namespace Secrets through the installed controller. Even on
  success, confirm the Driver removed backing objects. Resolve pending cleanup.
  Leave TokenService storage and Compute delivery copies to their owners.

Stop and a fresh attempt both preserve immutable revisions. If a revision still
blocks migration, pause for a separately approved recovery plan.
[Deleting an Agent](../../reference/agents.md#deletion) permanently removes its
workspace, history and identity. If you need to keep the identity, do not proceed.

Before the image upgrade, remove [obsolete Secret permissions](../../reference/authorization/default-users.md#how-occ-applies-the-configuration)
in a separate, authorized change to the installed release. Keep unrelated
grants. Use the updated live configuration for the upgrade. The target
controller cannot start with the obsolete permissions.

Require migration preflight to pass. Apply repeats the checks under lock.
For a partial attempt, keep stopped writers stopped. Preserve the original
inputs, evidence and any journal. [Reconcile earlier operations](#recover-and-verify)
before continuing. Restore a database only with a compatible schema and
release under an approved recovery plan.

### Prepare the maintenance window

Follow the [upgrade checklist](upgrade-checklist.md) for backups, exclusive
access, permissions and protected files. Keep installed Helm values and
external Installation YAML. The helper compares both with the live release.
Do not regenerate them from a profile.

For enabled channels, review and freeze the Agent and Configuration drafts
through redeployment. Review the running revision’s requested Harness overrides.
Deploy reuses them and includes unpublished edits in the new revision. The
candidate controller validates the overrides at admission. Agent identity,
credentials and workspace follow ordinary
[Stop and resume](../../reference/agents/deployment.md#stop-and-resume) rules.

Before the first Stop, pause workspace writes for every dedicated Codex Agent
that will redeploy. [Compare each edited file](upgrade-baseline.md#record-agent-data)
on its volume with an independent copy of the latest submission. If any edit
is unverified, postpone and keep the original Gateway Pod running. It may hold
the only copy. If the Pod is gone, wait for an authorized operator to recover
and verify missing edits before continuing.

Settle deployments, pending Stops, and Agent deletions under the old controller.
Previously stopped Agents stay stopped. Do not delete Agents during an active
upgrade attempt. Recovery needs the recorded inventory.

If the baseline uses flat Gateway settings, [prepare routing changes](gateway-routing-upgrade.md#prepare-the-change)
before preflight. Keep public ingress closed until you
[reconcile and verify](gateway-routing-upgrade.md#reconcile-and-verify).

For both paths, use an Installation-scoped OCC service key with the
[standard inventory permissions](production-upgrade.md#prepare-the-release).
These include Agent `deploy` and AgentRevision `read` for the running Agents
specified there.

- **Disabled channels.** The script reads each retained running Agent’s active
  revision. Its saved Harness configuration and overrides must both be readable
  objects. Each revision also needs an accepted [repository restart assessment](../../reference/repository-credentials/worker-replacement.md).
  Execution stops before writer shutdown if either check fails.
- **Enabled channels.** For running Agents that need Stop and Deploy, the key
  also needs Agent `operate`, Configuration `read` and AgentRevision
  `read` on the replacement revisions. Check the other permissions each
  deployment requires.

Set `OCC_URL`, `OCC_SERVICE_KEY_FILE` and, if required, `OCC_CA_BUNDLE`.
Keep credentials out of arguments and terminal output.

In a trusted environment, set `KUBECONFIG_FILE` to a private kubeconfig. Set
`CONTEXT`, `NAMESPACE` and `RELEASE`. Keep all four unchanged throughout.
Set `HELM_REVISION` to the installed revision (positive decimal integer
without leading zeros). Set `INPUT_DIRECTORY`
to an existing private directory you control. Leave the Helm overrides checked
below unset throughout.

Before capture, check the `CONTEXT` user against the
[production upgrade credential policy](production-upgrade-command.md#run-the-image-upgrade).
With kubectl preferences enabled, use a token or client certificate.
For exec credential plugins with preferences enabled, stop and follow your
approved upgrade procedure. Built-in `auth-provider` entries are unsupported.

Use one Bash shell for capture, preparation and execution. Capture creates a
private `ATTEMPT_DIRECTORY` for values and candidates. Resolve errors before continuing.

```bash
ATTEMPT_DIRECTORY=$(
  { set +x; } >&2
  : "${INPUT_DIRECTORY:?}" "${KUBECONFIG_FILE:?}" "${CONTEXT:?}" "${NAMESPACE:?}" "${RELEASE:?}" "${HELM_REVISION:?}"
  case "$HELM_REVISION" in
    0*|*[!0123456789]*)
      printf '%s\n' 'Set HELM_REVISION to a positive decimal integer without leading zeros.' >&2
      exit 1
      ;;
  esac
  if [[ "${HELM_DRIVER:-secret}" != secret ]]; then
    printf '%s\n' 'Unset HELM_DRIVER or set it to secret to read Helm release Secrets.' >&2
    exit 1
  fi
  for variable in \
    HELM_KUBEAPISERVER HELM_KUBECAFILE HELM_KUBETLS_SERVER_NAME HELM_KUBEINSECURE_SKIP_TLS_VERIFY \
    HELM_KUBETOKEN HELM_KUBEASUSER HELM_KUBEASGROUPS; do
    if [[ -n "${!variable:-}" ]]; then
      printf 'Unset %s and use the settings in the selected kubeconfig.\n' "$variable" >&2
      exit 1
    fi
  done
  umask 077 &&
    ATTEMPT_DIRECTORY=$(mktemp -d "$INPUT_DIRECTORY/channel-upgrade.XXXXXXXX") &&
    helm get values \
      --kubeconfig "$KUBECONFIG_FILE" --kube-context "$CONTEXT" \
      --namespace "$NAMESPACE" --revision "$HELM_REVISION" --output yaml -- "$RELEASE" \
      > "$ATTEMPT_DIRECTORY/values.yaml" &&
    printf '%s\n' "$ATTEMPT_DIRECTORY"
)
```

If line one reads `USER-SUPPLIED VALUES:` or `COMPUTED VALUES:` (optional
trailing whitespace), the helper checks it as YAML. Parse errors or an
implicit null there prompt recapture. In authored values, write `null`
explicitly to distinguish that entry from a display heading.

If `run` might have submitted work, stop and reconcile recorded operations
using [Recover and verify](#recover-and-verify). Otherwise, if prompted, keep
the previous attempt private, recapture with identical selectors and prepare
the candidate in the new attempt directory.

Create candidates outside the checkout. For disabled channels, omit every
`--excluded-cidr` option below. For enabled channels, replace the examples
with every Pod and Service CIDR and all node addresses, including public ones.
Built-in private-address denials remain in force.

```bash
umask 077
scripts/upgrade-channel-egress prepare \
  --namespace "${NAMESPACE:?}" --release "${RELEASE:?}" \
  --values "${ATTEMPT_DIRECTORY:?}/values.yaml" \
  --installation "${INPUT_DIRECTORY:?}/installation.yaml" \
  --excluded-cidr 10.42.0.0/16 --excluded-cidr 10.43.0.0/16 \
  --excluded-cidr 192.0.2.10/32 \
  --out-dir "$ATTEMPT_DIRECTORY/candidate"
```

`prepare` preserves cluster resources and originals. It updates channel
fields, converts equivalent flat Gateway settings and checks that unrelated
normalized settings match. Review `$ATTEMPT_DIRECTORY/candidate/values.yaml`
and `$ATTEMPT_DIRECTORY/candidate/installation.yaml` in a private editor.
For immutable Installation Secrets, [prepare an owned replacement](immutable-installation-upgrade.md)
and pass `prepare --installation-secret NAME`. Ownership, unrelated Secret
data, identity and candidate checks still apply.

### Prepare Envoy before stopping Agents

Before execution, complete the dependency check in
[Set up managed channel egress](channel-egress.md) with
`$ATTEMPT_DIRECTORY/candidate/values.yaml`. Existing dependencies retain
their owner. Disabled channels skip provisioning.

### Run the transition

Use the controller image and `occ` from `SOURCE_REVISION`. Keep runtime images unchanged.
If the installed release enables repository credentials, add
`--broker-image "$BROKER_IMAGE"` to each `run` command. Use the
[qualified controller and broker pair](production-upgrade.md#upgrade-the-control-plane).
Otherwise omit the flag.

```bash
scripts/upgrade-channel-egress run \
  --kubeconfig "${KUBECONFIG_FILE:?}" --context "${CONTEXT:?}" \
  --namespace "${NAMESPACE:?}" --release "${RELEASE:?}" \
  --values "${ATTEMPT_DIRECTORY:?}/values.yaml" \
  --installation "${INPUT_DIRECTORY:?}/installation.yaml" \
  --candidate-values "$ATTEMPT_DIRECTORY/candidate/values.yaml" \
  --candidate-installation "$ATTEMPT_DIRECTORY/candidate/installation.yaml" \
  --controller-image "${CONTROLLER_IMAGE:?}" --source-revision "${SOURCE_REVISION:?}" \
  --occ "${OCC_BINARY:?}" --evidence-dir "${EVIDENCE_DIRECTORY:?}"
```

Add `--preflight-only` and use a separate fresh evidence directory for a rehearsal.
It creates temporary readiness probes and startup/migration Jobs, then cleans
them. It does not stop Agents or OCC and does not run the Configuration or revision
checks at the Stop boundary. A successful rehearsal is not execution proof.

With channels enabled, execution records all originally running Agents after
preflight. For every Agent still awaiting redeployment, the script checks the
current saved Configuration and confirms the CLI can recover the original
revision’s requested Harness overrides. It does this before the first Stop and
again before further Stops on resume. For enabled Slack and its active
accounts, either setting below blocks Stop.

- **Policy reference.** Replace the reference in the reported Configuration
  setting with the required literal Slack user or channel ID. Before you retry,
  remove the binding if no other setting uses it.
- **Credential bound to a public Namespace Secret.** Even if the helper
  suggests Stop and a fresh attempt, [reconcile earlier operations](#recover-and-verify)
  and [check Configuration bindings](#check-configuration-bindings) first.
  Settle the attempt on the old controller before you [prepare a fresh inventory](#prepare-the-maintenance-window).
  A fresh attempt omits already stopped Agents from automatic redeployment.
  If you cannot prepare a supported draft, pause for a separate transition plan.

A readable revision must contain an overrides object, including an explicit
`{}` when none were requested. For unreadable saved settings, the exact
revision's Harness summary must identify the recorded overrides or confirm
that none were recorded. If a check fails, inspect
the CLI, revision access and saved Harness evidence before resuming. The script
waits for each asynchronous Stop to clear the active revision under the old
controller. It then checks the expected inventory changes, stops OCC writers,
runs the selected migration mode, updates the Installation and Helm release, and
checks authenticated access to the same Installation. Finally, it deploys the
recorded Agents sequentially and waits for each deployment to succeed.

With channels enabled, the protected `channel-agent-operations.json` journal
records original revisions, Stop responses, deployment IDs and completed operations.
Disabled channels skip this journal but still require controller, database and
Helm upgrades. Shared evidence covers identity, Secret, migration, Helm and
concurrency checks.

### Recover and verify

Keep the original evidence, journal, and attempt paths while the outcome is
unresolved. `$EVIDENCE_DIRECTORY/before-values.yaml` holds the original captured
Helm values. Do not restore an older journal from backup. Use the same command,
checkout, inputs, and evidence with `--resume` only after inspecting actual
cluster state. Resume skips the [OIDC comparison](oidc-upgrade.md#preserve-oidc-values-during-a-chart-upgrade).
If the API was replaced, reconcile its settings first. Completed operations
are not repeated.

For enabled channels, before another Stop on a partial Agent journal, the script
checks all original revisions still needed for redeployment,
including Agents already stopped. Earlier Stops remain recorded if a check fails.
The script checks that Agents still select their recorded new revisions. While
both OCC writers are quiesced, it validates the recorded Stop inventory offline.

For either channel setting in database mode `separate`, repeat the same one-off `run` command with
`--migration-apply-only` after exit 3, without `--resume`. It applies and verifies
the original Installation's database through the shared guarded Jobs. Then repeat
the original command with `--resume --migration-history-checked`. Follow the
[database handoff](separate-database-upgrade.md) for Secret identity, quiescence
and unresolved-Job requirements. For an uncertain Helm outcome, use the existing
[Helm recovery procedure](production-upgrade-recovery.md).

For enabled channels, an Agent journal operation marked `sending` has an **unknown outcome**. The script stops
and refuses automatic resubmission. Inspect that Agent's revision history,
deployment status and audit events using the normal CLI/API. For a confirmed
accepted deployment, record its exact deployment ID and change only that target's
`deploy` state to `accepted` in the protected journal. For a confirmed accepted
Stop, change its `stop` state to `accepted`. Set a state back to `unsent` only when
records establish that the request was not accepted. If acceptance cannot be
established, keep the script stopped and recover manually. Never infer failure
from a missing response or missing completion marker.

The upgrade does not import old Secret values. Configure delivery on the
target, recreate required credentials as Sources and recreate any deleted
Agents. Update their bindings. For Slack, select ready [Credential Sources](../../reference/configuration/secrets.md#secret-bindings)
with a supported TokenService, such as OCC TokenService with Kubernetes Compute.
Deploy only the Agents you intend to run.

For enabled channels, [keep dedicated Codex writes paused](production-upgrade-command.md#run-the-image-upgrade)
until every edited file read through the replacement Gateway matches its
independent copy. Verify channel delivery, OCC directory lookup and allowed
and denied egress. For disabled channels, confirm `channelEgress.enabled` remains
false. In both cases, verify a model turn with an authorized identity.
Deployment status alone proves neither Slack delivery nor model execution.

After verification succeeds, stage the updated `--values` file at
`$ATTEMPT_DIRECTORY/values.yaml` and `$INPUT_DIRECTORY/installation.yaml` as a
matched pair in the protected `installationDirectory` of your
[normal image upgrade profile](production-upgrade-command.md). Use that profile
for subsequent upgrades.
