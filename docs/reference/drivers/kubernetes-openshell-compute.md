# Kubernetes Compute with OpenShell service integration

OpenShell service integration keeps one Sandbox per Agent across revisions.
OpenShell owns the Harness and its persistent storage. Kubernetes Compute
manages the Agent Gateway, routing, Secrets and network policies in the OCE
tenant namespace. The workspace node connects through the Gateway for file
operations. This prototype remains subject to RFC review and cluster qualification.

## Select the prototype

Start with the [Kubernetes configuration](kubernetes-compute.md) and
[OpenShell Backend](../backends.md#openshell-gateway). Apply this overlay to the
Installation file read by both API and worker:

```yaml
drivers:
  compute:
    id: compute-kubernetes
    configuration:
      # Retain the existing Kubernetes authentication, image, network,
      # resource and runtime settings.
      servicePrincipalCredentials:
        mode: disabled
  sandbox:
    id: openshell-sandbox
    configuration:
      # Retain the existing process and network policy.
      integrationMode: service
      gateway: {}
      kubernetes:
        sandboxDataMount:
          subPath: workspace
          mountPath: /sandbox/oce/workspace
          readOnly: false
```

List the Sandbox Driver on the OpenShell Backend and set an endpoint reachable
from the OCE Namespace. Use TokenService and its paired native Credential Proxy
for managed Sources. `legacy` is the default OpenShell integration mode.
Both modes keep the configured Compute Driver ID and use `occ/kubernetes`.
The Compute schema rejects the removed `managedOpenShell` block.

Select the storage owner before deploying Agents. Preparation, activation, stop
and retirement require the same storage owner that Compute saved for the
revision. Restore the original Installation settings if they differ.

Use one cluster with enforcing NetworkPolicies, OpenShell-owned persistent
Sandbox storage and one OCE worker replica. Configure the replica count on the
deployment. Configure the OpenShell gateway's workspace mode independently.
The workspace node uses the [Envoy route](../gateway-routing.md#native-node-endpoint).
The Gateway admits the Envoy Pods, and activation removes obsolete direct
workspace-node policies. Separate-cluster connectivity remains unqualified.

Set `server.workspaceStorageClass` in the OpenShell Helm values to select the
StorageClass for Sandbox workspace volumes. When the workspace StorageClass is
unset, Kubernetes uses the cluster default.

For Dedicated OpenClaw, run `stat -c '%a %u:%g %n' /sandbox` inside a fresh
Sandbox and repeat after Pod replacement. Check the mode **after** Kubernetes
applies `fsGroup`. Inside the workload, the owner must be UID 0 or the
workload's effective UID. On Linux, the owner must also differ from the
kernel's overflow UID. Linux reports
that UID for unmapped owners, so the bootstrap cannot verify who owns the mount.

A workload-owned `0700` mount works. For a root-owned mount that relies on group write access, preserve the sticky bit
(for example, `3770` with the workload's group).

The native bootstrap refuses a group- or world-writable root without the
sticky bit (for example, `0777` or `2777`) before preparing retained state.
The bootstrap logs the mode on the workload's stderr before the node connects.
Configure the provisioner for new volumes. Changing the selected StorageClass
does not change a bound claim. For an existing claim, stop its writers and have
the storage owner verify the retained data and correct the root permissions.
The sticky bit does not isolate processes that share the same UID.

For an OpenShell-managed namespace, allow its supervisor Pods to reach both
the OpenShell gateway (TCP 8080) and the Envoy HTTPS listener (default target
10443). The default OCE development policies select operator-owned namespaces.
Add an ingress peer to each destination policy, scoped to the managed namespace
and gateway. Keep both selectors in the same peer.

```yaml
namespaceSelector:
  matchLabels:
    kubernetes.io/metadata.name: YOUR_MANAGED_NAMESPACE
    openshell.ai/gateway-id: YOUR_OPENSHELL_GATEWAY_ID
    openshell.ai/sandbox-workspace: YOUR_WORKSPACE
podSelector:
  matchLabels:
    openshell.ai/managed-by: openshell
    openshell.ai/boundary-role: supervisor
```

Protected Git verifies execution ownership and readiness through OpenShell's API.
The worker does not need Kubernetes Pod-read access in OpenShell-managed namespaces.
OpenShell owns the workload identities and reports them through its authenticated
supervisor and Provider status. See the
[Git execution trust boundary](../repository-credentials/protected-openshell-git.md#execution-identity).

Build a Harness image containing `/opt/oce/runtime/openshell-bootstrap.cjs` and
select it by immutable reference. See the [OpenShell development and CI pin](openshell-sandbox.md).
For the prototype, verify that the OpenShell gateway enables
`SandboxUpdates.UpdateSandbox` and that its Compute Driver applies updates to
image, command, environment, labels and annotations with resource-version checks.
The [wire fixture's upstream commit](https://github.com/NVIDIA/OpenShell/blob/42671c2dd2c02b744850e0bda72b99d5509969c1/proto/openshell.proto#L863)
defines the RPC. The gateway also needs `StopSandbox`, `StartSandbox`,
`ExposeService`, `AttachSandboxProvider`, `DetachSandboxProvider` and
`UpdateConfig`. Policy updates require workspace-admin authority. Combined
Provider and policy replacement requires a gateway that validates attachments
against the latest stored policy, including credential inspection rules.

## Lifecycle and retained files

Managed creation sends `kubernetes.agentResources` in the `spec.template.resources`
protobuf Struct and omits `driver_config`. New Sandboxes can run with `allow_driver_config` disabled. Per-Agent sizing overrides remain legacy-mode only. See
[resource settings](openshell-sandbox.md#configuration) for validation and defaults.

Before upgrading a service installation that stores sizing in `driver_config`,
copy each affected Agent’s retained files outside its Sandbox while it is running.
After upgrading, create replacement Agents, restore and verify their files, then
delete the originals. Keep `allow_driver_config` enabled until all Sandboxes that
use it have been retired. Redeployment stops the predecessor before checking
its template. Provisioning refuses the old layout with `SANDBOX_RECREATION_REQUIRED`,
including on resume. Deleting an Agent removes its retained storage.

Changing resource requests or limits on a retained Sandbox stops the predecessor
and fails the deployment with `SANDBOX_WORKLOAD_IMMUTABLE`. Restore the original
Installation sizing and deploy again to resume with the retained files.

The Sandbox and runtime Provider names derive from the Agent ID. Stop and
revision retirement retain the Sandbox and its storage. Replacement updates
runtime material, policy and workload while stopped. Each update checks the
resource version and verifies the result. OCE starts the Sandbox after readback
matches and reports it ready after OpenShell loads the latest policy.
Final Agent deletion removes the Sandbox and runtime Provider.

After a Sandbox Driver or OpenShell Backend configuration change, Stop,
retirement and credential withdrawal of earlier revisions use the current
Gateway. Stop all Agents before a configuration change that moves the Gateway
(`endpoint` or `serviceName`). Otherwise a Sandbox left on the old Gateway can
read as absent, and its revision is recorded as stopped while it keeps running.

A revision can replace Credential Source Providers and change network rules.
OCE clears base rules before changing attachments, detaches obsolete Providers,
attaches replacements, then installs the final policy. Detachment preserves
shared Providers and other Agents' access. If a step fails, the Sandbox stays
stopped and the next attempt reconciles stored policy and attachments.
Runtime Provider updates delete obsolete keys and preserve unchanged empty
fields. A changed field must have a nonempty value because OpenShell treats an
empty update as deletion.

The bootstrap keeps private runtime state under `/opt/oce/managed/private/home` and the
Node compile cache beside it on the workload filesystem. A replacement starts
with a fresh home and links the workspace, generated images and Codex sessions
to `/sandbox/oce`. `OPENCLAW_NODE_STATE_DIR` points directly to retained node
state for atomic writes. The bootstrap refuses symlink ancestors, conflicting
links and private homes left on the volume by earlier builds.

Dedicated OpenClaw uses the bootstrap to prepare its storage and can keep
`kubernetes.userNamespaces` enabled. Every real ancestor of its node state
directory must pass the worker's permissions check. Group- or world-writable
ancestors require sticky protection. Before restart, OCE restores any missing
startup exposure, checks its port and bearer-passthrough authorization, and
withdraws it after enrollment. Codex keeps its app-server exposure.

OCE delivers initial workspace files from an Agent-owned setup Secret over
authenticated `ExecSandbox` stdin. See the
[provisioning flow](../../flows/openshell-managed-workload.md) for ordering and
failure handling.

## Limits and diagnosis

- Dedicated native OpenClaw and Codex only. Embedded execution, an external
  execution cluster, operator workspace resources and explicit PVC selection
  are refused. Bootstrap requires writable `/sandbox`; read-only policy paths
  within that root are refused. The inherited `sandboxDataMount` fields describe a logical
  workspace path; no mount using them is submitted to OpenShell.
- Changing the Harness type, static policy, non-Git middleware bindings, or resource
  requests or limits through workload replacement is refused.
- For [Source-backed Git](../../guides/repository-credentials.md#set-github-app-access-for-an-openshell-agent),
  use dedicated Codex. Stop an active Agent before deploying changes to managed
  credential delivery. To remove Git from a running Agent, clear its saved
  repository selection and verify withdrawal. Files already fetched remain in
  the workspace. See [native Git proof](https://github.com/openclaw/openclaw-enterprise/pull/7224).
- For [prepared Git](../repository-credentials/protected-openshell-git.md), retire
  the previous route and any standing approval before changing the bound
  repository. Its protected sender requires its own durable route store.
- Replacement relies on one OCE worker and OpenShell's serialized lifecycle
  operations. See [stop and replacement ordering](../../flows/openshell-managed-workload.md#stop-and-replacement-ordering)
  for the cancellation argument. Provider credential mutations and exposure
  withdrawal require separate qualification.
- A missing bootstrap fails launch. An unreachable Envoy endpoint prevents node
  connection. A workload-update mismatch leaves the Sandbox stopped; inspect the
  server capability and stored specification before retrying.

Use the [managed OpenShell test checklist](../../testing/openshell-managed.md)
to verify cluster permissions, networking, model execution and replacement.
