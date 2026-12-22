# Kubernetes Compute with OpenShell

The bundled OpenShell integration keeps one Sandbox per Agent across revisions.
OpenShell owns the Harness and its persistent storage. Kubernetes Compute
manages the Agent Gateway, routing, Secrets and network policies in the OCE
tenant namespace. The workspace node connects through the Gateway for file
operations.

<a id="select-the-prototype"></a>

## Configure managed execution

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
      gateway: {}
      kubernetes:
        sandboxDataMount:
          subPath: workspace
          mountPath: /sandbox/oce/workspace
          readOnly: false
```

List the Sandbox Driver on the OpenShell Backend and set an endpoint reachable
from the OCE Namespace. Use TokenService and its paired native Credential Proxy
for managed Sources. Keep the configured Compute Driver ID and use `occ/kubernetes`.
The Sandbox schema rejects `integrationMode`; the Compute schema rejects `managedOpenShell`.
Preparation, activation, stop and retirement reject revisions with operator-owned storage.
An Installation with any saved operator-owned OpenShell revision is not eligible
for managed-only execution. This includes stopped Agents and historical revisions:
final Agent deletion cannot complete if the worker cannot retire one of its revisions.

Use one cluster with enforcing NetworkPolicies, OpenShell-owned persistent
Sandbox storage and one OCE worker replica. Configure the replica count on the
deployment. Set `server.drivers.kubernetes.workspaceMode: managed` on the OpenShell Gateway. Disable caller `driver_config` and enable stopped-Sandbox updates.
The workspace node uses the [Envoy route](../gateway-routing.md#native-node-endpoint).
The Gateway admits the Envoy Pods, and activation removes obsolete direct
workspace-node policies. Separate-cluster connectivity remains unqualified.

Set `server.workspaceStorageClass` in the OpenShell Helm values to select the
StorageClass for Sandbox workspace volumes. When the workspace StorageClass is
unset, Kubernetes uses the cluster default.

In a fresh Dedicated OpenClaw Sandbox, run `stat -c '%a %n' /sandbox` after
Kubernetes applies `fsGroup`. Mode `2777` fails the
[worker's storage permissions check](#lifecycle-and-retained-files) because it lacks
the sticky bit.

For an OpenShell-managed namespace, allow its supervisor Pods to reach both
the OpenShell gateway (TCP 8080) and the Envoy HTTPS listener (default target
10443). The Kubernetes-only development profile installs these ingress policies for the initial Namespace.
On other installations, scope each peer to the exact managed namespace and gateway. Keep both selectors in the same peer.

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

The Worker does not need Kubernetes Pod-read access in OpenShell-managed
namespaces. For Source-backed Git, Compute checks delivery readiness through
the Sandbox and Credential Proxy. See the
[Source delivery flow](../../flows/credential-source-lifecycle.md).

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
protobuf Struct and omits `driver_config`. New Sandboxes can run with `allow_driver_config` disabled. The bundled Driver rejects per-Agent sizing overrides. See
[resource settings](openshell-sandbox.md#configuration) for validation and defaults.

Before upgrading a service installation that stores sizing in `driver_config`,
copy each affected Agent’s retained files outside its Sandbox while it is running.
After upgrading, create replacement Agents, restore and verify their files, then
delete the originals. Keep `allow_driver_config` enabled until all Sandboxes that
use it have been retired. Redeployment checks the template before it stops the
predecessor. It refuses the old layout with `SANDBOX_RECREATION_REQUIRED`,
also on resume. Deleting an Agent removes its retained storage.

<a id="retained-sandbox-check"></a>

A retained Sandbox keeps its resource requests and limits, log level, user
namespace setting and static policy. Redeployment compares these settings with
the Driver configuration before it stops the predecessor.

- **A value that OCE supplies:** a release can change it. The Sandbox keeps the
  value that it has and the deployment continues. The new value applies only
  to new Sandboxes. This covers sizing, the log level, the user namespace
  setting, and the read-only and read-write path lists.
- **A value that the Installation sets:** a different value fails the
  deployment with `SANDBOX_WORKLOAD_IMMUTABLE`, or `SANDBOX_POLICY_IMMUTABLE`
  for the static policy. The Agent continues to run its current version.
  Restore the original Installation settings and deploy again.

The Installation sets the `kubernetes.agentResources` quantities that the Driver
does not replace, `policy.process`, and these settings when they are present:
`kubernetes.userNamespaces`, `logLevel` and `policy.filesystem`. The Driver
replaces `ephemeral-storage` in requests and limits.

OCE also refuses these differences, which are not an earlier default:

- A setting that the Sandbox does not have, or a field that OCE does not send.
- A Landlock setting or a policy version other than the supported one.
- Path lists without a path that the Harness needs.
- A difference between the policy from creation and the current policy.
- Any filesystem difference when the Installation sets `policy.filesystem`.
  This includes a path that the Driver adds. No Installation setting recovers
  such an Agent. Copy its retained files and replace it, as the procedure
  above describes.

The Worker's local `worker.compute-prepare-failed` log event names up to three
settings that differ, for example `template.resources.requests.memory`. It
never holds a value. Exported logs do not keep the message. After a Stop, a
deployment makes the same comparison and the Agent stays stopped.
A missing Sandbox passes the comparison only while OCE can read the Namespace's
Workspace. If it cannot, OCE retries, then fails the deployment. The current
version keeps running.

The Sandbox and runtime Provider names derive from the Agent ID. Stop and
revision retirement retain the Sandbox and its storage. Replacement updates
runtime material, policy and workload while stopped. Each update checks the
resource version and verifies the result. OCE starts the Sandbox after readback
matches and waits for OpenShell to load the latest policy. If the supervisor
changes during a [credential readiness check](../../flows/credential-source-lifecycle.md#3-prepare-credential-delivery),
activation waits for a fresh check. A Provider that still identifies a different
process fails deployment.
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
- Replacement relies on one OCE worker and OpenShell's serialized lifecycle
  operations. See [stop and replacement ordering](../../flows/openshell-managed-workload.md#stop-and-replacement-ordering)
  for the cancellation argument. Provider credential mutations and exposure
  withdrawal require separate qualification.
- A missing bootstrap fails launch. An unreachable Envoy endpoint prevents node
  connection. A workload-update mismatch leaves the Sandbox stopped; inspect the
  server capability and stored specification before retrying.

Use the [managed OpenShell test checklist](../../testing/openshell-managed.md)
to verify cluster permissions, networking, model execution and replacement.
