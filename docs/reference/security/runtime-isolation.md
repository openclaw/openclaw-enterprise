# Agent runtime security

This reference defines credential delivery, workload ownership, and isolation
limits for Kubernetes Agent runtimes. Apply these boundaries together with the
[infrastructure security controls](../security.md).

Single-cluster Gateway and Harness workloads share a tenant namespace with
canonical storage. Namespace workload managers are trusted for both roles;
separate Pod mounts and credentials constrain runtime delivery. The two-cluster
profile retains its separate control storage target.

## Temporary runtime credential exceptions

Dedicated Agents retain separate canonical app-server transport and Gateway
password Secrets in their tenant storage namespace. Compute delivers the
app-server token, never the Gateway password, into a Harness
Secret for that Agent revision in the data plane. Kubernetes gateway authentication uses trusted proxy,
with an optional separately configured loopback password. Dedicated Codex and
its Gateway use the existing capability-token app-server protocol over
`ws://`; the server verifies the token's SHA-256 digest.
This connection does not implement mutual TLS.
Embedded OpenClaw retains its combined data-plane workload; its transport token
and Gateway password are separate Secrets, as in dedicated mode. For an Agent
deployed before that split, its next deployment copies the password from the
combined transport Secret into the separate Secret and keeps the combined key for
older Gateway Pods.

The initial credential API requires exact Agent read and operate access, a ready
Namespace, and no historical versions. It generates an app-server transport
token and a local gateway password internally in separately owned canonical Secrets.
Channel credentials use the separately authorized OCC Secret API.
Those values pass transiently through the authorized API; they are excluded from
Configuration, database records, audit fields, responses, and logs. Provisioning
creates missing whole Secrets only and rejects foreign, malformed, or conflicting
existing groups. It provides no credential readback, rotation, or deletion API.
A failed request can leave completed Secret creates in place; recovery reads
metadata and never deletes them as a rollback.

For [model authentication](../agents.md#harness-authentication), bind a
Credential Source from the Agent Namespace. Deployment and dispatch check
both the deployer and the Agent service principal for `operate` on that Source.

- **Direct delivery** requires a static Source and
  [development mode](../agents/deployment.md#development-mode).
  The receiving workload and its tools can read the key. Embedded OpenClaw
  receives it in the combined Gateway and Harness. With plain Kubernetes
  Codex or the default Strands receiver, only the Dedicated Harness receives it.
- **Proxy delivery** gives the Harness a placeholder. A trusted interceptor
  supplies the credential on approved requests. The selected Sandbox determines
  which callers and credential types it supports.

A separate Gateway receives no model credential through this binding. Public OCC Agent
and AgentRevision responses can include the configured provider ID, which OCC
stores on the Agent and copies into each Agent revision at deployment. Later
edits to the Agent leave that copy unchanged. Credential
bytes stay out of OCC resources, AgentRevision snapshots, ConfigMaps, responses,
and audit records. Upstream account, credential, and workspace identifiers remain
private: the internal immutable auth snapshot retains verified Backend/workspace
ownership, while public responses expose only safe references. The runtime
Secret retains the credential material required for authentication.

The API's dedicated controller identity receives tenant control-plane Secret `get`,
`create`, `update`, `patch`, and `delete` permissions for credential provisioning
and account-credential lifecycle operations. It also receives Deployment `list`
to reject initial credential provisioning when an Agent runtime already exists.
Its operator-provisioned RoleBindings grant no cluster-wide Secret access or
Secret `list` or `watch` permissions.

The Helm worker role reads canonical Secrets and creates, updates and deletes
runtime Secrets for each Agent revision in the data plane. Enabling
[repository credentials](../repository-credentials.md) also permits Secret listing
for session material cleanup. Grants are namespace-scoped; Compute checks exact
owner and admitted source identities before normal operations.
Agent workload identities receive no direct Secret API permissions.
Kubernetes RBAC cannot constrain dynamic Secret creation by `resourceNames`, so
compromise of the API or worker identity can affect Secrets
across each granted tenant namespace. Even without direct Secret permissions,
a compromised worker with tenant Deployment write permissions can indirectly
project and expose any Secret in that namespace. Distinct identities and exact
ownership checks do not eliminate this namespace-level trust; independently
enforced workload admission is required for stronger isolation.

For an [Agent Gateway channel proxy](../agents/network-proxy.md), the worker
updates only preallocated, exact-name credential slots in the OCC release
namespace. Envoy Gateway becomes a trusted reader of that credential; the
Gateway and Harness do not receive it. The inspection listener excludes
credential-derived SDS versions. A configured upstream proxy is trusted for
final destination resolution and address enforcement.

The upstream ChatGPT admin key is read only by the API-side `ChatGPTClient`
owned by its configured [Backend](../backends.md); it
never appears in startup YAML, persistence, public account data, workload Pods,
or the worker. The chart permits unrestricted egress from both API and worker
Pods; credential ownership still limits the administrator key to the API.
For [ServiceAccounts](../service-accounts.md), OCC checks Backend ownership
during issuance and deletion. TokenService stores the issued PAT as a
Credential Source. The Agent needs a separate grant to use that Source.
Changing the Installation does not transfer ownership or revoke issued
credentials. Keep the original Backend available for cleanup.
The issued account credential requests only
`chatgpt.workspace.feature.allow-codex-local-access.access`, has a maximum
30-day configured lifetime, and is not refreshed automatically.

Direct model-credential possession, Agent TCP/443 egress, and capability-token
`ws://` remain explicit temporary exceptions: brokered model credentials, a
restricted model egress proxy, mutually authenticated TLS, and short-lived
workload-bound transport identity remain required follow-up work.

## Selected SandboxDriver boundary

An Installation may select an optional SandboxDriver with declared networking,
filesystem, or process containment facets. Current startup requires bundled
Kubernetes Compute for that selection. Compute retains the Namespace baseline,
Agent identity, gateway, and routing; a selected provider may own the dedicated
Harness workload. The Compute-owned Pod templates above do not independently
prove the containment of a provider-owned workload.

Dedicated native OpenClaw is admitted only when the selected SandboxDriver
provisions the Harness and declares networking, filesystem, and process
containment. The bundled OpenShell provider supports dedicated Codex and native
OpenClaw. OpenShell enforces the outer Sandbox policy.
On managed [Credential Proxy paths](../credential-sources.md#implementation-status)
and pre-cutover Gateway delivery on main, the Harness receives a placeholder for
the model credential. OpenShell still requires upstream support for the
app-server token Secret reference and projected identity. Stock gateway incompatibilities fail
explicitly, and test-only bridges are not production support. Do not infer a
complete pre-execution policy barrier or command-level sandbox admission from
Driver selection alone. See the [Sandbox overview](../../guides/topics/sandbox.md),
[SandboxDriver contract](../drivers/sandbox.md), and
[OpenShell compatibility limits](../drivers/openshell-sandbox.md).

## Agent runtime isolation

Each Agent has its own gateway, one selected version, and an exact-owner
Service. Guarded routing does not guarantee a physical process singleton during
Kubernetes node partitions or manual replacement; the
[Compute reference](../drivers/kubernetes-compute.md#execution-modes) records that
limitation. Dedicated Codex uses authenticated
WebSocket transport. A dedicated replacement app-server can start idle before the current workload is retired.
Existing claim-fenced worker reconciliation allows temporary unavailability but
fails closed across Agent and Namespace boundaries. General model credential
mediation and workload-bound transport authentication remain design requirements.

OpenShell provides one Sandbox for the Dedicated Harness. Codex sessions
share one app server without nested Codex containment. Native OpenClaw runs
session workers in one node host up to the configured limit.

In managed OpenShell service mode, the OpenClaw node applies Linux Landlock
to each session worker and its descendants. Launch fails if the node cannot
apply the profile or if writable storage overlaps a protected runtime path.
The worker can write its assigned workspace, model home, scratch directory
and operation-specific outputs. It cannot read the launcher's other private
files. Both the [OpenShell policy](../drivers/openshell-sandbox.md#configuration)
and the worker profile must allow a file operation. Legacy mode does not select
this worker profile.

Direct node commands and operator commands outside the worker retain the
outer Sandbox permissions. Landlock permits some metadata changes, such as
changing permissions on files owned by the same user. Exclude other untrusted
writers for the lifetime of the workspace. Sessions share a user, process
and network boundary and must belong to the same Agent trust domain.

## Related

- [Kubernetes storage and credentials](../drivers/kubernetes-compute/storage-and-credentials.md)
- [Service accounts and credential ownership](../service-accounts.md)
