# Plan an OpenClaw Enterprise upgrade

Follow the [production](production-upgrade.md) or
[persistent local k3d](local-k3d-image-upgrade.md) procedure. Use this checklist
for inventory only on custom Compose or Compose-and-k3d installations. They
have no supported in-place upgrade command.

## Classify the release

- [ ] Record candidate OCE and upstream OpenClaw commits, Codex version,
      image references and immutable controller and runtime digests.
      Verify builds used clean source with required changes.
- [ ] Diff the deployed and candidate source for database migrations, Helm
      templates, Installation schema, bundled Presets, Driver settings, runtime
      dependencies, and required Kubernetes assets.
- [ ] Before preflight, review [Worker access to the OpenShell operator key](../../reference/credential-sources/openshell.md#supply-the-gateway-credentials)
      if you set `backend.openshell.operatorSecretName`.
- [ ] Review [public Git reads](../../reference/repository-credentials/public-git-reads.md)
      for OpenShell and Strands Box. Operator `github.com:443` rules stay intact.
      Agent `github.com:443` grants or direct Templates fail on next deploy:
      remove, narrow, or opt out. OpenClaw needs the matching runtime image.
      Managed Strands Box with `github.com:443` needs the matching Box runtime
      image rolled with or before the controller so public clones do not send
      managed Git headers. To opt out, freeze deployments, upgrade the
      controller, then [apply](production-installation-changes.md) top-level
      `sandboxNetworkPolicyDefaults: []` first.
- [ ] Verify `presets.files` paths in the candidate controller image. Missing files
      block preflight. Restore required files. Flag obsolete entries.
- [ ] With a [preprovisioned Namespace](../../reference/drivers/kubernetes-compute/preprovisioned-namespace.md),
      verify the binding and stop here. No initialization Job runs.
      Database migration and Installation bootstrap are separate prerequisites.
- [ ] For single-cluster discovery, [check for split layouts](../../reference/drivers/kubernetes-compute/split-layout-installations.md)
      with the release's reviewed kubeconfig and context. Require a complete,
      successful list. Confirmed matches block startup. Adopt them before upgrading.
- [ ] Check [OIDC settings](../../reference/settings/oidc.md#startup-checks-for-both-configurations)
      even for one provider. [Rehearse before maintenance](oidc-operations.md#check-settings-before-an-image-upgrade);
      the API Job checks sign-in settings and Secret values.
- [ ] Before maintenance, render the candidate chart with live values
      (`helm template --is-upgrade`) and
      [correct refused values](production-upgrade-recovery.md#correct-values-the-candidate-refuses).
      [Check OIDC values for dollar signs](oidc-upgrade.md#preserve-oidc-values-during-a-chart-upgrade).
      The helper renders again and runs preflight before Stop.
- [ ] Choose controller-only, runtime-only, or coordinated. Identify broker changes.
      Ordinary controller-only upgrades request no deployments but can restart
      Agent Pods once and interrupt repository access.
      [One-time channel transitions](one-off-upgrades.md#envoy-channel-egress)
      can redeploy Agents without changing runtime images. Changed OpenShell Harness
      commands require authorized redeployment from reviewed drafts even on the same image.
      Runtime upgrades use current Agent and Configuration drafts.
- [ ] Trace the final runtime stage through `COPY --from` with
      `grep -nE '^(FROM|COPY)' deploy/runtime/Dockerfile`. Rebuild for changes to
      its inputs, pinned OpenClaw commit or Codex version. Inputs include
      `apps/controller/src/drivers/repo/github/access/client/` and
      `apps/controller/src/drivers/repo/access/client-contracts.ts`.
      Changes to `apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts`
      apply when the controller rerenders Pods.
- [ ] [Check fresh stock Box workspaces](upgrade-dispositions.md#check-a-fresh-strands-box-workspace).
- [ ] Upgrade the controller first if it supports the deployed runtime.
      Otherwise, follow the release-specific sequence.
- [ ] [Check operator access](#check-operator-access) while the incumbent serves traffic.
- [ ] [Pause and settle](#stop-and-recover-safely) Agent deployments and
      [repository access saves](../repository-credentials.md#assign-repositories)
      (manual and automated). Record pending edits. After recovery, editors
      reload Console tabs, review edits, then resume.
- [ ] Freeze reviewed Agent and Configuration drafts through recovery.
- [ ] Stop other Helm and database writes through recovery.
      Disable OCC autoscalers and automatic restarts.

### Check operator access

Use the upgrade's OCC CLI, endpoint, CA and protected key file. Verify any
recorded key expiry falls after the recovery window. Check the Installation
ID and fleet access before freezing writers. Set `BASELINE` to the release's
[baseline directory](upgrade-baseline.md#record-the-release-and-its-configuration).

```bash
(
  set -euo pipefail
  installation_id=$(jq -er '.installationId | strings | select(length > 0)' \
    "${BASELINE:?}/installation-secret.json")
  /secure/occ/bin/occ --output json installation get |
    jq -es --arg id "$installation_id" 'length == 1 and .[0].id == $id' >/dev/null
  /secure/occ/bin/occ --output json installation deployment-inventory |
    jq -es --arg id "$installation_id" \
      'length == 1 and .[0].installationId == $id and (.[0].namespaces | type == "array")' >/dev/null
)
```

Continue on exit zero, including for an empty fleet. If OCC rejects the key,
obtain a current key from the Installation administrator and repeat both reads.
For permission failures, check the [inventory grants](upgrade-baseline.md#record-the-occ-inventory).
Resolve target or connection errors before maintenance. The helper rechecks the
inventory before stopping writers.

If several ingress instances serve the HTTPS host, repeat the Installation
read over fresh connections. Match reads to instances in access logs. Stop
unless every instance returns the expected ID. Keep TLS verification enabled
and credentials out of logs.

### Check ReplicaSet capacity

Plan capacity before Helm or stopping workloads. For planning or a stalled
rollout, use Bash with the release's kubeconfig, context and namespace. Set the
affected Deployment name.

```bash
kube=(kubectl --kubeconfig /secure/occ/kubeconfig --context '<reviewed-context>'
  --namespace '<release-namespace>')
deployment=openclaw-enterprise-api # repeat for openclaw-enterprise-worker
"${kube[@]}" get resourcequota -o yaml
"${kube[@]}" get replicasets
"${kube[@]}" describe deployment "$deployment"
"${kube[@]}" get events --field-selector "involvedObject.kind=Deployment,involvedObject.name=$deployment" \
  --sort-by=.metadata.creationTimestamp
```

These commands are read-only. A condition or event naming the affected
Deployment and reporting `exceeded quota` for `count/replicasets.apps` during
this rollout identifies the cause. A full quota alone does not. Reason names
vary, and events expire.

Inspect `spec.hard`, `status.hard` and `status.used` for `count/replicasets.apps`.
Only complete, successful lists establish absent limits. Failed reads
or missing or stale status leave capacity unknown. Ask the namespace owner
to resolve uncertainty without adding privileges. Compare each limit with
namespace usage plus needed slots. Other admission checks can still fail.

Count current sets, retained history and other releases, including zero-replica sets.
Before Helm, compare each **candidate** Pod template rendered with target values
against the Deployment's owned sets. Account for admission defaults and mutations.
Reserve a slot per concurrent rollout unless the resulting template is known
to match an owned set. The old Deployment cannot establish this match.

After Helm submits the candidate, inspect the live `spec.template` and
`revisionHistoryLimit` with `"${kube[@]}" get deployment "$deployment" -o yaml`.
Compare the template with `"${kube[@]}" get replicaset '<set-name>' -o yaml`.
Check owner UIDs and ignore the generated `pod-template-hash` label. Scaling or
a generation change alone does not require a new set. Preserve history; do not
count on cleanup before creation.

If room is insufficient, ask the namespace owner for object capacity. After
recovery, confirm rollout completion, Ready Pods and expected running `imageID`
values when checking manually. Do not replay Helm or delete history or data.
Follow [upgrade recovery](production-upgrade-recovery.md) and preserve any
existing helper or rollback owner's control.

### Check Job object capacity

Before Helm, use the reviewed context and Bash `kube` array for read-only
checks in each receiving namespace.

```bash
"${kube[@]}" get resourcequota -o yaml
"${kube[@]}" get jobs.batch
"${kube[@]}" get events --sort-by=.metadata.creationTimestamp
```

Apply the quota rules above, including missing or stale status and multiple
quotas. For each `count/jobs.batch` limit, check `spec.hard`, `status.hard` and
`status.used`. Usage plus peak concurrent new Jobs must fit `status.hard`.
Count retained completed and failed Jobs. Do not rely on cleanup first.
With 9 of 12 slots used, 3 more Jobs fit. Ask the namespace owner for any shortfall.
See Kubernetes [object count quota](https://kubernetes.io/docs/concepts/policy/resource-quotas/#quota-on-object-count).

Server dry runs reserve no capacity. Confirm quota refusal from a Kubernetes API
rejection of Job creation naming `count/jobs.batch` or a controller event recording it.
Full quotas alone cannot confirm refusal. Events expire. Other admission checks can fail.

## Record the starting state

Before mutation, record the [baseline](upgrade-baseline.md) in a private directory.

- [ ] OCC Installation ID, cluster/context, Helm release or Compose project,
      source commit, chart revision, and all running image digests.
- [ ] Protected Helm values and Installation YAML, plus the live rendered values
      and mounted Installation Secret or file. Resolve unexplained drift first.
- [ ] Database migration catalog and receipts. Back up PostgreSQL when
      recovery could require restoring control-plane data.
- [ ] Namespace, Agent, Configuration, Preset, IAM Role,
      AccessBinding, Backend, service account, selected version, desired state,
      deployment work, and audit-record inventories. Never record credential values.
- [ ] Kubernetes Namespace labels, RoleBindings, Services, NetworkPolicies,
      Gateway resources, storage classes, seccomp profiles, and supporting
      controller or sidecar versions.
- [ ] PVC names and UIDs, PV names,
      [workspace hashes, modes and link targets](upgrade-baseline.md#record-agent-data),
      saved OpenClaw chat providers and models (including workers), session
      counts, and Gateway state.
      Back up whole Agent volumes, including dedicated Harness claims.
      From source volume roots, record both conflicting copies
      (check `.workspace.kubelet-created`).
      In the isolated restore, match each to its original before
      accepting backups or resuming writes.
      Streamed archives require producer success and matching byte counts
      and SHA-256 at both ends.
      Retain partial output and diagnostics.
- [ ] Capture required stores together, including the Configuration Driver’s
      current values and dedicated Codex
      [Harness sessions](../../reference/drivers/kubernetes-compute/storage-and-credentials.md#harness-storage)
      (`codex-sessions`). For Kubernetes, capture
      [Configuration ConfigMaps](../../reference/configuration/kubernetes.md)
      in tenant storage namespaces with existing authorized access.
      Pause writers throughout or guarantee consistency across stores.
      Snapshots within one PostgreSQL recovery window can disagree.
- [ ] At capture, sample one session per populated execution mode,
      with completed turns if available. Record its last completed turn
      and dedicated Codex native thread ID, noting absences.
      Omit secrets and message bodies.
- [ ] Before booking downtime, restore the database, Configuration, Gateway
      state, workspaces and Harness sessions together in isolation.
      Before startup, block production traffic, including outbound repository,
      channel and model access. Use isolated test endpoints and credentials.
      Otherwise the worker can revoke credentials or send live deliveries.
- [ ] [Compare restored workspace data](upgrade-baseline.md#compare-workspace-metadata).
      In the application, match expected Agent revisions by a nonsecret
      setting. Drafts can differ. Never print or record sensitive values.
      Reopen each sample. Match recorded turns. Verify the native thread
      ID or absence on the restored Codex Harness.
      [Test continuity](production-handoff.md#check-conversation-continuity)
      only in isolated test chats with threads. Record untested cases.
      Stop on uncertainty or mismatch. Record recovery time.
      For recovery after production writes,
      [take a fresh archive of the retained candidate database](upgrade-baseline.md).
- [ ] If you restored a Configuration, keep production blocked. Read it through
      the application by exact Namespace and Configuration IDs. Compare its
      generation and a representative nonsecret setting with the baseline.
      On this copy, use the candidate controller to save representative release
      settings. Switch to the intended recovery controller. Save those same
      values and deploy a test Agent from that Configuration.
- [ ] Authentication origin, cookie domain, auth-secret identity, TLS material,
      bootstrap key storage, service-principal and service-key identities,
      repository registry metadata, broker sessions, and external provider or
      channel grants.
- [ ] Record Credential Source IDs, status, Agent bindings and any Client IDs. Note the
      selected TokenService and Credential Proxy and which credentials need
      [re-enrollment](production-upgrade-credentials.md) when upgrading retired Gateway delivery.
      Include the Source IDs for Slack Channel credentials.
- [ ] Compare Agent drafts and persisted Preset plugin policies with the
      candidate's [plugin policy contract](../../reference/agent-plugins.md).
      Resolve unsupported approval fields or values deliberately. Verify
      intended reviewer and approval behavior
      before deploying those drafts.
- [ ] If the dedicated Codex Localhost seccomp profile is used, verify its
      artifact and sandbox probe on every eligible node, including replacement
      nodes. Reassess it when the node or runtime inputs change; follow the
      [Codex sandbox procedure](codex-sandbox.md).
- [ ] Before broker restart, inspect sessions and cleanup obligations. `CLOSED`, missing
      inventory and `invalidated` attempts do not establish `DISPOSED`.
      Retain unresolved cleanup evidence. Review [broker configuration](../repository-credentials/installation.md#select-composition-and-network-access)
      and [recovery](../repository-credentials/installation.md#install-and-verify).
      For running Agents with delivered sessions, plan interruptions and authorized
      replacements even on controller-only upgrades. Review drafts and deploy grants.
      Stop if recovery is unsafe.
- [ ] Before removing obsolete `presets.files` entries, obtain separate review.
      Stop for immutable Installation Secrets.
      For every retained running revision, verify readable saved Harness settings
      (`occ agent revision`). Require `repositoryWorkerRestart` of `not-applicable`
      or `reverification-supported` in the installed API's complete
      [deployment inventory](../../reference/repository-credentials/worker-replacement.md). Stop otherwise.

## Assign every surface a disposition

Follow the [operator instructions for each surface](upgrade-dispositions.md).

## Apply the release in dependency order

1. Install cluster prerequisites (on two clusters, upgrade the
   [execution chart](../../testing/kubernetes.md#upgrade-the-execution-chart)
   first) and reconcile protected inputs without replacing retained data.
   Unless removing obsolete `presets.files` entries, continue to step 2.
   Before restarting, complete baseline and broker recovery checks above. [Remove obsolete entries](production-installation-changes.md)
   separately. Restart API and worker. Preserve saved Presets and grants. Verify recovery
   against the unchanged original baseline. Reconcile protected and live inputs.
   Capture a [new complete baseline](upgrade-baseline.md) and set `BASELINE`.
2. Run the [upgrade preflight](production-upgrade.md#rehearse-before-the-maintenance-window),
   including the candidate's canonical migration check. Stop on unsupported
   history or an unresolved required quiescence step.
3. Upgrade the controller, worker, and Console. The API Pod’s
   [30-second grace period](../../flows/production-startup.md#4-start-private-api-and-worker-deployments)
   can expire mid-request. Keep writers paused through recovery. After forced
   or uncertain shutdown, wait for the database owner to confirm old transactions
   have ended. Pod removal, drained ingress connections, and migration checks
   cannot confirm this. Verify migration, bootstrap, authenticated API recovery,
   and worker readiness.
4. Reconcile resources that startup preserves. Compare complete objects,
   including same-name Presets.
5. With [`--runtime-image`](production-upgrade.md#upgrade-agent-runtimes), the helper deploys
   recorded running Agents. After interruption, reconcile all unknown deployments,
   [correct refusals and pre-send errors](production-upgrade-recovery.md#correct-a-refused-agent-deployment)
   and [resume](production-upgrade-recovery.md#resume-an-unfinished-prepared-upgrade)
   with the original evidence directory and dispatch journal. Never retry refused
   or unsent deployments manually. Replace journaled failed revisions only with authorization.
6. Reconcile external integrations and cluster-owned supporting services.
7. Run the acceptance checks below before ending the interruption window.

## Verify the retained installation

- [ ] The [debug](../../reference/console/debug-fields.md) Console **OCE commit**
      matches the candidate's `OCC_BUILD_REVISION`. API and worker run the
      expected controller digest; migration history is canonical.
- [ ] The authenticated Installation and protected startup configuration agree.
      API and worker selected the same Driver identities.
- [ ] Repeat the [operator access checks](#check-operator-access) before
      reopening traffic. Include every restarted or replaced ingress instance.
- [ ] Verify expected Namespace, Agent, Configuration, Preset, Credential Source
      and Client IDs against `BASELINE`. Reconcile IAM, Backend, service-account,
      deployment-work and audit-record inventories. Check readiness of restarted
      Agent Pods and any replacement revisions after broker restart.
- [ ] Persisted Preset templates match the intended source definitions. Missing
      defaults were created, intended same-name copies were updated in place,
      and obsolete copies were handled deliberately.
- [ ] Runtime releases selected new successful versions. Gateway and Agent Pods
      are ready on the requested digest; stopped Agents were not started.
- [ ] PVC and PV identities, workspace hashes, gateway state, and representative
      sessions match `BASELINE`.
- [ ] The configured sign-in paths work and expected operations appear in the
      audit ledger. Check that configured metrics, traces, and test alerts
      reach their destinations.
- [ ] Before resuming, compare each idle chat’s selection with the baseline.
      If Doctor changed the provider, reselect the intended pair.
- [ ] For each execution mode and provider in use, verify the expected Agent
      revision, allowed and denied gateway access, and a fresh reply from the
      intended model provider.
      For manual checks, follow [production workload verification](production-agents.md#verify-production-workloads).
- [ ] Run a representative request for each workflow in use and
      check its result at the destination. Include relevant channel delivery,
      repository clone or write, plugin tool policy, workspace access, and
      native admin UI. For installed integrations, verify negotiated
      capabilities through the authenticated connection, then verify the
      downstream operation. Where plugin approval is required, verify approval
      and denial through the intended reviewer. See
      [workflow verification](production-handoff.md#verify-the-deployed-workflow).
- [ ] Confirm TokenService Source status, exact operator and Agent grants,
      and the active revision's bindings. Verify a real model reply through
      the selected Credential Proxy delivery path.
- [ ] Evidence contains the before/after inventory, rendered configuration,
      migration receipt, rollout status, deployment results, and any accepted
      exceptions, but no credential values.

## Stop and recover safely

Stop before mutation when the source or image identity is unknown, protected and
live configuration differ unexpectedly, migration history is unsupported,
required backups are missing, deployment work is active, or a cluster-specific
override has no reviewed candidate equivalent.

After a controller failure, inspect migration and bootstrap results before
considering rollback. Do not run an older controller against state it cannot
read. For partial runtime failures, retain the healthy control plane and follow
step 5 for affected Agents. Never delete persistent resources to make the
upgrade appear clean.

Writes can commit after a timeout or HTTP `503`. Once the database owner
confirms transaction completion, use authorized reads to check the resource
and its [audit record](../../flows/audit-ledger.md). Never retry committed
or uncertain writes. Keep writers paused while uncertain.

If the candidate accepted writes, preserve them before restoring older data and
reconcile them before reopening traffic, or repair the candidate in place.

## Related guides

- [Upgrade production images](production-upgrade.md)
- [Upgrade images on a persistent local k3d installation](local-k3d-image-upgrade.md)
- [Local Kubernetes development](local-kubernetes-development.md)
- [Install the production control plane](production-installation.md)
- [Deploy and verify production Agents](production-agents.md)
- [Preset behavior](../../reference/presets.md)
- [Production upgrade flow](../../flows/coordinated-production-upgrade.md)
