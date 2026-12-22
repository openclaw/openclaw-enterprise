# Troubleshoot Agents

Give operators the Namespace, Agent/version IDs, time and request ID. Never include
API keys, tokens, or Secret values.

## Codex refuses the required permission profile

For `RUNTIME_CODEX_PERMISSION_POLICY_INCOMPATIBLE`, find the revision's
`worker.completed` event. Its `failure` field (`occ.failure` in the Collector) lists
`sandbox-mode-denied`, `named-profile-denied`, or `reviewer-denied`, separated by
underscores. Ask the policy owner to check
[OpenShell's requirements](../../reference/drivers/openshell-sandbox.md#codex-permission-profile).
For `RUNTIME_CODEX_REQUIREMENTS_TOO_LARGE`, ask the policy owner to reduce the reply
to at most 1 MiB, then redeploy.

If a dedicated Codex Agent on OpenShell reports `Codex did not grant the requested :danger-full-access profile`, inspect the error's `comparison` category:

- `sandbox-readOnly` or `sandbox-workspaceWrite`: Codex returned a restricted sandbox. Ask the account administrator to check its managed permission requirements against [OpenShell's requirement](../../reference/drivers/openshell-sandbox.md#codex-permission-profile).
- `sandbox-externalSandbox`: Codex returned a different sandbox mode. Ask the operator to check the selected native profile and runtime compatibility.
- `nonobject-result`, `field-absent`, `field-null`, `field-not-object`, `type-not-string`, or `type-unrecognized`: the response did not provide a recognized sandbox. Check the packaged runtime version and response contract before attributing the failure to account policy.

Login, source readiness, and a model reply under another profile cannot prove compatibility. Use an approved compatible credential or policy change. [Update copied API-key or PAT sources](../../reference/credential-sources.md#update-a-source). For device login, sign in again and replace the Agent binding. Redeploy, then [verify a model response from the Agent](../operate/model-verification.md). Keep the Gateway permission check and OpenShell isolation in place.

## The configured model is unavailable

Open the failed version in the Agent’s **Deployment** tab. If the startup model check reports an unavailable model, [choose a model ID for the same credential](../operate/model-verification.md#choose-a-model-for-dedicated-codex).

For the dedicated Codex quickstart, open **Configuration** → **Edit current Configuration**. Replace the model ID in three places:

- Set `agents.defaults.model` to `codex/<new-id>`.
- Rename its entry in `agents.defaults.models` to the same prefixed ID. Keep the entry’s Codex runtime settings.
- Set the corresponding `models.providers.codex.models` entry’s `id` and `name` to the new ID without the prefix.

Save the Configuration and select **Deploy new version** on the same Agent. Then send a prompt in **Open Agent UI** to confirm the model replies.

## The Agent or Namespace is missing

Open **Namespaces** and confirm that you selected the intended Namespace. The
console and HTTP API only list resources your identity can read. If the
Namespace is absent, ask your administrator to check your access. If it is
`provisioning` or `failed`, an operator must check its
[provisioning status](../../reference/namespaces.md#lifecycle) before deployment.
Then refresh and confirm the Namespace is `ready`.

<span id="deployment-is-blocked-or-has-no-selected-revision" class="anchor-alias"></span>

## Deployment is blocked or has no selected version

If `400 INVALID_REQUEST` names a
[Gateway setting](../../reference/drivers/compute-admission.md#gateway-tools-and-skills),
fix it. If it says the
[Gateway ConfigMap exceeds 1 MiB](../../reference/drivers/compute-admission.md#gateway-configmap-size),
shorten the Configuration. In either case, OCC saves no new version. Deploy again.

An `active` Agent can lack a selected version or healthy workload.
Without a version ID, check the latest deployment you can read:

```bash
occ --namespace NAMESPACE_ID agent deployment-status AGENT_ID --output json
```

Check the [deployment error](../../reference/agents.md#deployment-status) before changing credentials.

On Kubernetes, open the Agent's **Open draft** draft, then
**Credentials**. Select **Reload authentication source**, then confirm under
**Harness authentication** that **Authentication source** is the source you
expect, not **None**. Check that the saved model authentication matches the
execution mode. For an OpenAI API key, the person selecting it and the Agent's
own identity both need `operate` on the exact platform Secret. See
[Harness authentication](../../reference/agents.md#harness-authentication).

If the deployment was accepted, use the returned version ID to check its
[deployment status](../../reference/agents.md#deployment-status):

```text
GET /namespaces/:namespaceId/agents/:agentId/deployments/:revisionId
```

| Status      | Next check                                                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `queued`    | If it stays queued, ask the operator whether a worker is available.                                                            |
| `running`   | A worker started the work. If it stays running, ask the operator to check workload startup, storage, and required credentials. |
| `failed`    | Follow the next step in `error.message`. If it names an administrator or operator, give them the error code and version ID.    |
| `succeeded` | The requested work completed; this does not establish live model availability. Verify a model response separately.             |

Check [Compute failures](../../reference/drivers/kubernetes-compute.md#failure-conditions)
and [workspace storage topology](../deploy/workspace-storage.md#diagnose-a-pending-workspace).
For `DEPENDENCY_UNAVAILABLE` or failed repair, check `worker.compute-prepare-failed`
events (the Collector omits step and reason). For `KUBERNETES_CONFIGURATION_INVALID`
at `gateway_config_map` naming 1 MiB, shorten the Configuration and redeploy
(complete Stop first for active staged managed-credential revisions).

`INVALID_GATEWAY_CONFIGURATION` fails a saved version without retries.
When preparation fails, `worker.compute-prepare-failed` names the setting.
Correct the Configuration and deploy again.

`KUBERNETES_OWNERSHIP_CONFLICT` means the
driver refused an object it does not own, such as a Deployment with the Agent's
workload name but no OCE ownership labels. The driver never adopts it; delete
it, then deploy again.

`REVISION_SNAPSHOT_CONFLICT` means the immutable ConfigMap differs from the
current rendering, for example after `network.gatewayTrustedProxyCidrs` changed.
The worker fails without retrying. Deploy a new version. During preparation,
`worker.compute-prepare-failed` reports that code and names the ConfigMap.

For a dedicated Agent, a connected workspace node alone does not establish
enrollment: OCC must record its device through setup handoff. If deployment
stays pending, give the operator the version ID and worker's reason code. Keep
the node's retained identity and workspace intact; repeated restarts do not prove
that handoff completed. Unconfirmed credential possession after setup expiry requires the
[scoped node-Secret recovery](../../reference/drivers/kubernetes-compute/storage-and-credentials.md#harness-storage);
do not delete the node identity or workspace.

A second node runner using the same local profile fails immediately. Keep one
runner per profile. Its lock remains held until clients, runtime shutdown and
pending endpoint writes finish. Recovery requires a definitely dead owner or a
process-start identity mismatch; age alone never permits reclaiming a live or
ambiguous owner. This local runner lock
does not coordinate other hosts or arbitrary credential writers; workload
exclusion remains the execution provider's responsibility.

For an OpenShell `workspace-baseline` failure with `created directory admission
failed` and `insecure-permissions`, ask the operator to check the node-state
directory's owner and mode. Its private root must be `0700`; OCE prepares it at
startup, including on storage that adds setgid. After correcting the startup or
storage problem, deploy the Agent again. Keep its retained state and shared
workspace intact. See [writable runtime state](../../reference/drivers/openshell-sandbox.md#writable-runtime-state).

<span id="the-console-says-serving-status-unavailable"></span>

## Verify runtime health after deployment

The console's **Deployment** tab shows persisted status, with no live gateway-health
or chat view. **Current version** identifies the control plane's selection, even
[after a failed deployment](../../reference/agents/deployment.md#the-active-revision-after-a-failed-deployment):
an embedded replacement can reject its key during the model check after replacing
its predecessor. Selection does not establish credential validity or model responses.
[Verify the Agent's model response](../operate/model-verification.md) or ask an
operator to [verify the workload](../deploy/production-agents.md#verify-production-workloads).
Require an answer from the configured model; a successful file read is insufficient.

## Check workload capacity

For Kubernetes, compare configured requests/limits, admitted Agent Pod limits
and enclosing cgroup constraints with the infrastructure owner. Sandbox-visible host totals
do not establish usable CPU/memory; an unlimited visible cgroup does not rule
out hidden limits. Unreadable outer limits remain unknown until verified through
authorized infrastructure tooling. OCE runtime descriptions and diagnostics do
not measure effective capacity.

## An embedded Gateway reports an unverifiable state owner

A hard stop can leave the old Gateway's locks on the Agent's volume. In either
Gateway managed mode, OCE can recover a verified Docker predecessor
or the first eligible Kubernetes container in the same Pod. A new Pod cannot
verify a killed Pod's owner. An older image may also lack a record of the
original PID 1 start time. If the replacement reports an unverifiable owner,
follow this procedure.

A dedicated Gateway does not recover a killed container's locks. On
Kubernetes it holds unready on `gateway-state-lock`; the deployment fails with
`RUNTIME_STATE_LOCK_UNVERIFIED` while the Pod waits. `occ agent logs AGENT_ID
--source gateway` shows `The Gateway cannot start: …` with the holder. If the
holder stops cleanly, the Gateway restarts after its next 5-minute check;
otherwise use the same procedure, which stops the Agent first.

A dedicated Harness Pod killed during Doctor or native setup (node failure, or
an OpenShell Sandbox stopped while still starting) can leave
its workspace node state locked. Later versions fail with
`RUNTIME_STATE_LOCK_UNVERIFIED`; until OCE deletes their Pods, `occ agent logs
AGENT_ID --source agent` shows `The Harness cannot start: …` with the holder. For
the Harness Deployment that Kubernetes Compute creates, use the same procedure
with these changes:

- Step 1: The holder is usually an earlier version's deleted Pod. Record the Pod
  name from the log's `holder N at POD_NAME/pid-ns` text, not the current Pod.
  Before you stop the Agent (stopping deletes the Harness Deployment), find the Deployment's volume mount at
  `/home/node/.openclaw-node` and record its claim, `workspace-node-…` subPath
  and the Pod's `securityContext`. After the stop, `kubectl get pods -A -l openclaw.dev/agent=AGENT_ID`
  must list no Pod, including `Terminating` Pods, and the holder Pod must not
  exist. Kubernetes removes a Pod only after its kubelet reports that the
  containers stopped, unless someone force-deleted the Pod, deleted its node or
  tainted the node `node.kubernetes.io/out-of-service`; `kubectl get nodes`
  shows every node Ready without that taint. If one of these occurred, or a
  node is unreachable, keep the Agent stopped until the
  infrastructure operator verifies on the node that the holder's containers
  exited.
- Step 2: Start the maintenance container from the Harness image with the
  Harness Pod's `runAsUser` and `runAsGroup`. Do not set `fsGroup`, unless you
  also copy the Harness Pod's `fsGroupChangePolicy: OnRootMismatch`. With the
  default policy, the kubelet gives the group read and write access to every
  file on the claim, and the next version fails `workspace-baseline` with
  `Runtime pin store owner is unsafe`. Mount only the subPath, not the claim
  root, at the same path, and set `OPENCLAW_STATE_DIR` to
  `/home/node/.openclaw-node`. The lock file names depend on this path. A
  Harness has no profile.
- Step 3: Run the inspection and `--confirm` in the same container, for example
  a Pod that sleeps, with `kubectl exec` for each command. A new Pod can change
  the lock files' metadata, and OpenClaw then reports a changed record.
- If a version already fails with `Runtime pin store owner is unsafe`, stop the
  Agent and verify as in step 1. From a maintenance container without `fsGroup`, run
  `chmod -R go-rwx,g-s /home/node/.openclaw-node`, then deploy again.

1. Record the Agent, state volume and original container ID. On Kubernetes,
   also record the Pod UID and node, and save the Gateway Deployment's manifest. Stop the Agent in OCC and verify with the
   compute provider that the exact container exited. A missing Pod or expired
   heartbeat alone cannot establish this. A force-deleted holder Pod leaves no
   container ID: record its name from the log's `holder N at POD_NAME/pid-ns`
   text, and the infrastructure operator verifies that the container runtime on
   its node lists no sandbox or container for it, for example with
   `crictl pods --name POD_NAME`. If its node is unreachable, keep the
   Agent stopped until the infrastructure operator verifies shutdown.
   [Stop and resume](../../reference/agents/deployment.md#stop-and-resume)
2. Keep other writers off the volume. Start a maintenance container from the
   Gateway's pinned image as its runtime user. Mount the retained volume and,
   on Docker, the configuration at the Gateway's paths, and use its state
   directory and profile. On Kubernetes, copy from the saved manifest the Pod's
   `securityContext`, `prepare-private-state` init container and volumes, and
   the `gateway` container's mounts and `OPENCLAW_STATE_DIR`, but leave out the
   configuration ConfigMaps: the stop deleted them and `recover-lock` does not
   need them. Without the init container the command fails with
   `No safe OpenClaw temp root is available`. Inspect the holders without
   starting a Gateway.

   ```sh
   node /app/openclaw.mjs gateway recover-lock --json
   ```

3. Match every reported holder to the stopped workload. If any holder could
   still write or cannot be identified, leave all locks in place. Otherwise repeat the
   command with `--confirm` and the exact `confirmation` fingerprint from the
   inspection. If OpenClaw reports a changed record, inspect and verify its holders again.
4. Exit the maintenance container, deploy the Agent again and send a chat
   message to verify it can use its retained state.

## A save or deployment lost its response

In the original Namespace, check before retrying.

- **Draft edit.** Compare the edited fields in `occ agent get AGENT_ID --output json`.
  For concurrent edits, check the [audit evidence](audit-log.md#investigate-an-uncertain-agent-edit).
- **Credentials.** Reload **Credentials** and check the saved bindings. Operators
  can inspect generated transport storage through the Agent's runtime-credentials API.
- **Deployment.** Check **Viewing version** and its status. Deploying again creates
  another version. For `deploy-first`, use the printed [read-only recovery command](agent-revisions.md#guarded-first-deployment-and-receipt-recovery).
- **[Workspace file](workspace-files.md).** Reload and compare its contents with your edit.

For partial Agent creation, see [Console recovery](../../reference/console/create-and-deploy.md).

## A plugin does not work after deployment

Look for `PLUGIN_INSTALL_FAILED` or `PLUGIN_AUTH_REQUIRED` in the
[deployment status](../../reference/agents.md#deployment-status). A deployment can
succeed while the affected plugin is disabled for that startup. Inspect the
[plugin configuration](plugins-configure.md#check-the-result) before redeploying;
a successful deployment does not confirm that a third-party connector is usable.

## An OpenShell Agent stops answering

For a dedicated Codex Agent on OpenShell, if the Sandbox is running but replies
time out, ask the operator to check the Agent Gateway's route to OpenShell:
Gateway egress, matching OpenShell ingress
and, for secure WebSocket (WSS) connections, the served certificate's coverage
of the advertised service hostname. A successful control-endpoint check does
not establish that the certificate covers the advertised hostname. Keep
hostname verification enabled; correct the owning network or certificate
configuration, then [verify a model response](../operate/model-verification.md).

OCE asks OpenShell to restart an exited Harness. `occ agent runtime AGENT_ID`
briefly shows `Harness Sandbox: starting (HARNESS_RESTARTING, last exit code N, restart N)`,
then `running`. Chat usually recovers within a minute. Repeated exits increase
the restart count and delay (up to three minutes). Diagnostics flag the failed
`agent` `sandbox` check. Read [Sandbox logs](agent-logs.md#sandbox-source).
Plain `starting` can mean the Harness has yet to start.

OCE leaves the Agent `active` after Sandbox loss, but chat fails. Console
**Live serving** shows **Sandbox lost**. `occ agent get` and `occ agent runtime`
show `Harness Sandbox: lost (CODE)`. Diagnostics report the same code on the
failed `agent` `sandbox` check.

- `SANDBOX_FAILED` follows Harness Pod deletion or eviction.
- `SANDBOX_STOPPED` follows node restart or supervisor Pod deletion.
- `HARNESS_EXITED` indicates an exited Harness on older versions.

Deploy again (`occ agent deploy AGENT_ID`) to replace a lost Sandbox, or if a
controller upgrade prevents adoption of an older development Sandbox by changing
its immutable command. `unknown (UNAVAILABLE)` means OCC couldn't read the
Sandbox record.

## Read OpenShell sandbox and supervisor logs

[Sandbox logs](agent-logs.md#sandbox-source) show only gateway records.
Set `NS` to the Agent's Kubernetes execution namespace and `REVISION_ID` to
its version ID. You need read access to Pods, Pod logs, Sandboxes and events
there. Kubernetes output bypasses OCC redaction. Treat it as sensitive.

```bash
(
  set -eu
  harness="openclaw.dev/workload-role=agent,openclaw.dev/revision=${REVISION_ID:?}"
  id=$(kubectl -n "${NS:?}" get pods -l "$harness" \
    -o jsonpath='{.items[*].metadata.annotations.openshell\.ai/sandbox-id}') || exit 1
  pair="openshell.ai/sandbox-id=${id:?missing Sandbox ID}"
  supervisor="$pair,openshell.ai/boundary-role=supervisor"
  kubectl -n "$NS" get sandbox,pod -l "$pair" -o wide
  kubectl -n "$NS" describe pod -l "$supervisor"
  kubectl -n "$NS" logs --all-containers --tail=200 -l "$harness"
  kubectl -n "$NS" logs --all-containers --tail=200 -l "$supervisor"
)
```

For `missing Sandbox ID`, check [deployment status](../../reference/agents.md#deployment-status).
Check permissions for `Forbidden`.

For `FailedMount` naming `csi.spiffe.io`, the cluster operator needs read
access to Nodes, CSINodes and RuntimeClasses. Check
`kubectl get csinode NODE -o yaml` on every eligible node. Select a RuntimeClass with a compatible handler and `scheduling.nodeSelector`
restricted to nodes with working SPIFFE mounts.

```yaml
gatewayConfig:
  openshell.drivers.kubernetes:
    supervisor_runtime_class_name: openshell-identity-supervisor
```

Have the release owner upgrade the [OpenShell release](../deploy/eks-openshell-installation.md)
with that class name in its Helm values. Preserve the Harness class. This
restarts the gateway and affects all new dedicated supervisors.
Wait for a successful gateway rollout and failed deployment cleanup before
redeploying. Verify the
replacement supervisor's `runtimeClassName`, node and readiness, then
[verify a model response](../operate/model-verification.md).
A manually replaced supervisor Pod can lack its bootstrap Secret.
