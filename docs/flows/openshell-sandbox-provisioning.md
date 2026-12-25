---
created: "2026-09-21"
updated: 2026-12-22
last_updated_session: 01a29f3e-3154-7401-b443-337ee08894f1
---

# OpenShell Sandbox provisioning flow

## Overview

The [managed workload flow](openshell-managed-workload.md) owns startup, storage
and replacement. This page explains the request and readiness boundaries.

## Entry Points

- `apps/controller/src/drivers/compute/kubernetes/index.ts:harnessLaunch` prepares
  the Harness request from the saved revision.
- `apps/controller/src/drivers/sandbox/openshell/driver.ts:provisionHarness` validates
  the request before sending it to OpenShell.

## Flow

```mermaid
graph TD
  A["<b>Saved revision</b><br/>OCC worker"] --> B["<b>Build request</b><br/>Kubernetes Compute"]
  B --> C["<b>Reconcile Sandbox</b><br/>OpenShell Gateway API"]
  C --> D["<b>Initialize workspace</b><br/>OpenShell Harness"]
  D --> E["<b>Confirm readiness</b><br/>OpenShell and OCC"]
  classDef state fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef operation fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  class A state
  class B,C,D,E operation
```

## Execution trace

### 0. Create the development control plane

The [Kubernetes-only launcher](docker-compose-development.md#5-prepare-the-optional-openshell-development-profile)
installs a managed OpenShell Gateway, OpenShell workspace StorageClass and private
Envoy routes. It scopes API and worker workload access to the bootstrap OCE
Namespace, not the OpenShell Harness namespace. After Compute creates that
Namespace, `internal/occdev/openshell_k3d.go:configureManagedOpenShellTenant`
checks its name against the OCE Namespace ID and saves the name in the Helm value
[`namespaceWorker.tenantNamespace`](../reference/drivers/kubernetes-compute/networking-and-isolation.md#limit-worker-namespace-writes).
It upgrades the release and checks the installed ClusterRole before it applies
the tenant RoleBindings. Helm renders and
owns the Worker's Namespace rules, so later upgrades from the saved or live
values keep the limit. Compose installs the same
managed integration and retains the administrator kubeconfig for its disposable
cluster. Both profiles manage the Harness through the OpenShell API. The
launcher enables `enable_gateway_service_routing` in the OpenShell 0.1.11 chart
so OCC and the Agent Gateway can connect to Harness HTTP and WebSocket services.

After private routing is ready,
[`configureOpenShellDestinationTrust`](../../internal/occdev/openshell_destination_trust.go)
supplies its public CA through an immutable ConfigMap selected by
`supervisor.network.additionalCaConfigMapName`. Supervisors need this CA for
inspected upstream TLS; workload trust alone is insufficient. An invalid CA
or failed chart upgrade stops startup.

`internal/occdev/sandbox_network_policy.go:loadSandboxNetworkPolicies` checks
[startup policy](../guides/deploy/local-sandbox-network-policy.md) (1 MiB maximum)
before provisioning. Installation-level `sandboxNetworkPolicyDefaults` preserves
`[]` across reloads. Omission selects compatible defaults for new revisions only.

`internal/occdev/sandbox_network_policy.go:prepareOpenShellNetwork` calls
`internal/occdev/channel_egress.go:developmentClusterExclusions` for both
k3d profiles. It reads Pod CIDRs and IP addresses from Nodes and reads
the cluster's ServiceCIDRs. Missing inventory stops setup, even with a
custom ceiling or managed channel egress off. `internal/occdev/kubernetes.go:writeInstallation`
writes the list to `network.excludedCidrs`. Enabled channel egress reuses it.
`scripts/first-agent.ts:ensureModelCredentialGrant` authorizes the model Source.
The first deployment needs no generated ceiling or saved Agent addition.
OpenShell checks the approved request under its [native transport limits](../reference/drivers/credential-proxy.md#limits).

`writeInstallation` selects the GitHub Backend and Repo Driver only for the
Kubernetes-only profile (`authenticatedOpenShell()`). The bundled Gateway uses
mutual TLS. An external Gateway uses OIDC client credentials. Compose
omits both. The local quickstart selects the plugin artifact rule in
`docs/snippets/openshell-quickstart/configure-installation.mts` and preserves
the repository settings. The EKS quickstart renders the same repository
configuration from
`docs/snippets/openshell-quickstart/kubernetes/installation.jq`. Both start
without a GitHub App key or repository grants. OCC TokenService owns GitHub
credential custody. The paired Credential Proxy delivers credentials after an
operator registers a Client and an Agent deployment admits its repository selections.

### 0.1. Check Harness mode support

`packages/occ/src/agent-harness-topology.ts:validateSavedAgentTopology` checks
Sandbox support at Agent save. Bundled OpenShell accepts dedicated Codex and
OpenClaw. It does not support embedded execution or projected Agent identity.

### 1. Prepare the Namespace and OpenShell Workspace

`apps/controller/src/drivers/sandbox/openshell/managed.ts:ensureNamespace` resolves
an active Workspace with ownership matching the OCE Namespace. OpenShell
creates the separate Harness namespace. See [Workspace ownership](openshell-managed-workload.md#1-prepare-the-workspace-and-gateway).

### 2. Derive the provider-owned Harness request

`apps/controller/src/drivers/compute/kubernetes/index.ts:harnessLaunch` prepares
logical retained directories and node enrollment material after Compute prepares
the Agent Gateway. It does not pass an OCE PVC mount to the Sandbox.
The [runtime Provider](../reference/drivers/openshell-sandbox/harness-providers.md#dedicated-runtime-providers)
supplies setup material and Codex runtime files.

### 3. Validate and serialize the Sandbox

`apps/controller/src/drivers/sandbox/openshell/driver.ts:provisionHarness` validates
Harness inputs before `managed.ts:reconcileHarness` calls OpenShell.
The Sandbox runs on writable `/sandbox` storage. The image bootstrap uses
`/sandbox/oce/workspace` and prepares private runtime directories. After
supervisor readiness, `initializeWorkspace` validates the setup Secret's
ownership and sends the files over authenticated `ExecSandbox` stdin.
See [workspace initialization](workspace-files.md#2-deployment-initializes-storage-before-execution).

Dedicated Codex requires one lowercase `APP_TOKEN_SHA` and two runtime files,
each at most 65,536 bytes. `APP_SERVER_TOKEN` is forbidden. A second model proxy,
malformed files and unsupported Secret-backed environment fail before Gateway
mutation. OpenShell allows 32 KiB per command argument and 256 KiB total.

### 4. Call the versioned gateway contract

`apps/controller/src/backends/openshell/gateway-client.ts:createSandbox`

`apps/controller/src/drivers/sandbox/openshell/endpoint-addresses.ts:openShellEndpointAddresses`
derives the IP ranges outside the [protected destinations](../../apps/controller/src/drivers/compute/kubernetes/sandbox-destinations.ts).
DNS wildcards and exact additions authorized only by a wildcard exclude
private addresses. An IPv4 literal allows only itself. `apps/controller/src/backends/openshell/gateway-client.ts:sandboxPolicyAddresses`
sets `allowed_ips` on outgoing policies. The generated Workspace enrollment
route has its own checks. `GetSandbox` retains the original creation spec.
OCC checks the current addresses through `GetSandboxPolicyStatus`.

`apps/controller/src/drivers/sandbox/openshell/managed.ts:reconcilePolicy`
refuses an unverified address list for execution. When a new revision reuses
a stopped Sandbox, OCC checks the fixed policy and replaces unverified
network rules. Before starting the Sandbox, it rereads the policy and
verifies the new addresses and unchanged ownership.

The managed request includes the Workspace, stable Agent Sandbox name,
Agent ownership labels and revision annotations. It sends sizing in
`template.resources` without caller `driver_config`. The Driver checks the
existing Sandbox's ownership before adoption or update. The previous workload
must stop before the Driver changes runtime material. See
[stop and replacement](openshell-managed-workload.md#stop-and-replacement-ordering).

The Backend reuses clients and retries setup. Cancellation follows
setup/credential preparation; stalled initialization/file reads have no cancellation deadline.
After dispatch it stops local gRPC, but remote mutations may require recovery.

`GetService` separates control/workload addresses. `harnessEndpoint` returns the WebSocket
origin and `sandboxDataMount.mountPath` (`/sandbox/oce/workspace`). Native hooks
use `harnessHome` (`0700`). Invalid or changed exposure fails closed.

`apps/controller/src/drivers/sandbox/openshell/driver.ts:harnessStatus` calls
`apps/controller/src/backends/openshell/service-transport.ts:serviceCodexReadinessStatus`
on the exact Harness exposure. After bearer-authenticated initialization, `configRequirements/read`
denials fail preparation or activation with `RUNTIME_CODEX_PERMISSION_POLICY_INCOMPATIBLE`.
`worker.completed.failure` records fixed categories even when candidate stop defers.
Missing/malformed replies stay `starting`; null means no managed policy.
Readiness rejects restrictions that forbid read-only setup or user review. It
does not require a full-access profile or establish external policy support.
Requirements allow 1 MiB; other replies and notifications share 16 KiB. Each message and
exchange caps at 1 MiB + 16 KiB. Within that cap, complete correlated usable requirements over
1 MiB yield `RUNTIME_CODEX_REQUIREMENTS_TOO_LARGE`.

For `credential_source`/`codex_pat`, the same connection sends `getAuthStatus` with
`includeToken:false` and `refreshToken:false`. Only `personalAccessToken`, null `authToken`
and `requiresOpenaiAuth:true` permit serving; other replies stay `starting`. The Gateway checks
real thread grants. Native OpenClaw uses the authenticated WebSocket handshake. Unavailable WebSockets
permit held-failure reads. Timeouts yield transient `SANDBOX_GATEWAY_UNAVAILABLE`.

Provider files use reported absolute paths. Gateway failure blocks readiness.
Providers survive uncertain creates; cleanup deletes their Sandbox first.

The workspace node uses the Gateway's scoped WSS route. Envoy rewrites
worker-transfer paths and attributes clients. Policy binds executable/host/port.
On process-group `EPERM`, the supervisor signals the process directly.

### 5. Observe readiness or clean up

`apps/controller/src/drivers/compute/kubernetes/index.ts:prepareRevision`

Compute verifies Namespace, Agent, ServicePrincipal and revision IDs.
Codex `harnessEndpoint` sets `APP_SERVER_URL`, `OPENCLAW_REMOTE_WORKSPACE_ROOT`
and `OPENCLAW_CODEX_PROVIDER_SANDBOX=external`; owned k3d pins the provider host.
The packaged `provider-sandbox.ts:CodexProviderSandbox` client guard in
`deploy/runtime/openclaw-codex-provider-sandbox.patch` serializes settings changes
and input admission. After read-only setup, it subscribes before sending the
external policy update and verifies the matching settings notification. Loaded
resume confirms read-only, then external policy, because Codex omits unchanged-settings notifications.
The Gateway applies the same policy to ordinary turns, side questions and bound
conversations. Bounded turns keep their tool limits and request the user reviewer.
Remote attachment reads pass the external policy on each `command/exec`.
A disconnect or policy change invalidates confirmation. If the Gateway cannot
confirm a settings update, it closes the connection. A rejected input leaves
other threads connected. If cancellation follows a write, the caller can still
interrupt the remote turn.
`gatewayConfigurationDocument` maps `/home/node/workspace` to the Sandbox root
without Harness storage mounts. `gatewayNativeHookRelayConfiguration` uses
`harnessHome` and Compute-owned relay URL/auth. Egress permits only the provider
peer/port; the direct Agent Service stays inactive without a Harness route.
Dedicated replacement stops earlier runtimes before candidate preparation.
`apps/controller/src/worker.ts:finalizeRevision` publishes selection before the
activation check. Permanent activation refusal fails deployment and keeps the
selection, Gateway, and predecessor.
Without `harnessEndpoint`, Codex uses Kubernetes transport and `/home/node/workspace`.
Native OpenClaw enrolls outbound into its admitted workspace.

Activation requires the Harness Pod and enrolled Secret node. Each retry rereads
provider setup, retaining valid values during projection outages. The Codex
supervisor restarts workspace-node one second after every exit until shutdown.

`attachmentStatus`/`GetSandboxProviderStatus` retries pending or missing status.
A `failed`, `withheld`, `revoked`, or `absent` status fails preparation.
Revision cleanup stops the exact workload and leaves the Sandbox for reuse.
Agent deletion removes the Sandbox and its owned runtime Provider.

Namespace cleanup verifies Workspace ownership, removes unused runtime profiles,
and calls `DeleteWorkspace`. See [Workspace ownership](openshell-managed-workload.md#1-prepare-the-workspace-and-gateway)
for retry behavior. Compute deletes the Kubernetes namespace only after Sandbox
cleanup succeeds.

`apps/controller/src/drivers/sandbox/openshell/managed.ts:cleanupWorkspace`
checks each runtime profile through
`apps/controller/src/drivers/sandbox/openshell/driver.ts:deleteRuntimeProfileIfUnused`.
If `listProviders` receives a repeated or whitespace-padded page token,
`apps/controller/src/backends/openshell/gateway-client.ts:inventoryPageToken`
throws `OpenShellGatewayFailure`. Cleanup stops before `DeleteWorkspace`.

### 6. Withdraw Git without retiring the execution

`apps/controller/src/worker.ts:ControllerWorker.withdrawStagedRepositoryAccess`
resolves the Repository binding's exact TokenService Source and rechecks its owner.
Compute asks the native Credential Proxy to remove delivery for that binding.

[`withdrawRepositoryDeploymentRoute`](../../apps/controller/src/drivers/credential-proxy/openshell/driver.ts)
checks the loaded Sandbox policy against the admitted revision. It removes the
rules bound to the Repository Provider and verifies the reduced policy before
detaching the Provider. Other credential routes and the credential-free public
Repository metadata rule remain available.

The worker records withdrawal after Compute reports the Source revoked or absent.
Unconfirmed removal stays pending. If the binding cannot be withdrawn on its own,
the worker requires runtime retirement.

## Debugging and verification

The [quickstart chat probe](../snippets/openshell-quickstart/chat.mts) runs in the
ready API Pod. It waits on the ID from its only `chat.send`, then reads history.
A malformed reply fails the command and closes the WebSocket.

See [test prerequisites](../testing/openshell.md). Compose requires the provider
ClusterIP, advertised `ws://*.openshell.localhost:8080/` route, and inactive
direct Service. Native model proof requires Landlock.

`tests/integration/runtime-image-node-state-permissions.test.ts` checks packaged
setup, retry and restart under setgid parents. It excludes Kubernetes and model execution.

## Related docs

- [Agent Sandbox policy admission and live application](agent-sandbox-policy.md)

- [OpenShell Sandbox Driver](../reference/drivers/openshell-sandbox.md) and [Credential Proxy](../reference/drivers/credential-proxy.md)
- [Credential source lifecycle](credential-source-lifecycle.md)
- [OpenShell tests](../testing/openshell.md)
- [Kubernetes Compute Driver](../reference/drivers/kubernetes-compute.md)
- [Harness execution topology](harness-execution-topology.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-22 19:43: Clarify attachment policy, input cancellation and connection cleanup. (01a29f3e-3154-7401-b443-337ee08894f1 - d8ee0295b)

- 2026-12-22 02:27: Trace confirmed provider external policy before Codex input. (01a29b8a-24a5-75a3-a659-ea3eee0ede43 - 7dbf570c9)

- 2026-12-21 12:21: Trace how the release keeps the Worker's Namespace write limit. (authoring-run/da403e2c-d24d-412b-b626-351570d250a0 - 4645e7a2bb420081dfd3c0fbc992e454529ec0aa)

- 2026-12-16 11:45: Trace inventory failure before Workspace deletion. (authoring-run/0559520f-ae4e-4d23-9b0f-0dce8dc1c045 - e8b43e25c284bffb9fd7d8e2f4d9d970a4cca667)

- 2026-12-15 22:57: Describe the native model request after Source authorization. (authoring-run/a075746a-72dd-488f-a764-4deb0b43e237 - 8e06d5ad9120e99ed47ac5a87894e5182d0ea842)

- 2026-12-15 01:05: Distinguish Source authorization from blocked delivery. (authoring-run/01007061-1c6e-4780-b7ed-4c78d4a24601 - 1f91cb88bb9121a7616874b1a003a5dbb52f5d95)

- 2026-12-15 00:47: Trace local cluster exclusions and address checks at the OpenShell Gateway. (authoring-run/01007061-1c6e-4780-b7ed-4c78d4a24601 - a31e11ea27c13d91d92e28043505f3c382ba7406)

- 2026-12-09 01:27: Trace local built-in network policy defaults and authenticated OpenShell managed GitHub setup. (authoring-run/d049cef7-9bfc-4a3e-9f7c-ec0ed20ef67b - c91470cd78f8dc536a0c58b39b88d65455a58b6c)

- 2026-12-07 22:54: Trace development Gateway CA delivery to OpenShell supervisors with the accompanying setup fix. (authoring-run/ee959bb2-a3d1-4b9a-851a-338c8a4a642d - 6e4e92a45ef58bb2311154916d43089dc30d14ac)

- 2026-12-07 08:51: Record the provider page failure in Namespace cleanup. (authoring-run/bd56724b-121c-488a-86fc-8683b73eaf14 - c16a93bb176db03cbc3d80a7cb6683330414e045)

- 2026-12-03 11:02: Trace managed Workspace setup with the OpenShell 0.1.11 Gateway listener. (authoring-run/489ab2b3-7eba-4137-8fd8-7502b8dd4ed8 - 1a197ac46398b8fd3f0cdca9c9f0d517e9ea1505)
- 2026-12-06 01:24: Trace managed GitHub configuration in fresh OpenShell quickstarts. (authoring-run/8dddd2cc-4dab-4322-8ca1-1b3ca28649fd - da40f288)

- 2026-12-03 16:36: Link Git withdrawal to the native Credential Proxy implementation. (authoring-run/e811ce1e-6f29-4994-a09e-3de4034d7f62 - 7ec128c324a6908da0f182cba1022a9318cbd559)

- 2026-12-02 09:37: Enable Harness service routing in the Gateway chart. (authoring-run/6b7430b0-7515-43bc-9a7c-e7e67f5540a8 - a3b9c544caa2d8a74afa0613f62f5bb1e49bfeb8)

- 2026-12-02 05:36: Explain how a revision selects its staged supervisor. (authoring-run/8394b4c5-f543-4ab6-ae2f-a8d26abd0100 - bfaa8b7b8ed6b4e5e476acaf098b5d472ede4f67)

- 2026-11-22 10:40: Link the exposure sweep. (authoring-run/88a02f98-14c3-4a30-af11-58217411a763 - ac82af3d6e61946fc2a6874eeb39363c9ba8c3f5)

- 2026-11-20 19:04: Refresh sources. (authoring-run/8a8bde8b-71de-4de5-80bf-e32f0e335c34 - 220f62d86ceb3dfc6f66dbee7c6f86cda50e5d05)
- 2026-11-20 08:39: Stop native workspace preparation at a full Pod quota and report the pending quota reason. (authoring-run/275abc15-117c-45f0-920d-9ff2e08084c9 - e54145b9772eb083b2cb9a33ffef6274d99eb269)

- 2026-11-20 08:09: Serialize sizing. (01a1f50f-138b-756e-be12-ada2880622e2 - 6967d8e4dea2b4c5bb769c8697e7d4cfd046c55a)

- 2026-11-19 10:42: Trace Sandbox startup refusal diagnostics. (authoring-run/3c318cd8-e481-47d2-9b58-d22f1fd3b01e - 6ff25175b2158ca12e49137cb980295af001a98c)

- 2026-11-19 09:27: Trace the packaged tool grant and exact Sandbox adoption. (authoring-run/8bccbe00-7528-4259-ac29-fa076bc32b2a - ec602263727fa848a921a86d755cb38293bfab76)

- 2026-11-18 14:08: Accept Podman cache misses. (authoring-run/cfd6b388-34b4-46c3-8b54-88867893a604 - f07a2b05a8db5e88142ca1a2c9fd90f0ec812284)

- 2026-11-16 13:04: Remove RuntimeClass selection. (01a1e535-91ca-7273-913f-aaacfd69c1c2 - edbe5ec43)

- 2026-11-16 13:30: Trace Gateway reply checks in the operator turn helper. (authoring-run/e9ccbf5f-ad37-4b03-80d1-9af4109c533d - 7a8e52f38b378151c8c08ef1b6dd466ab24834bb)

- 2026-11-14 14:53: Explain workspace lock and retry timing. (authoring-run/e22da2ae-8be7-42d3-876f-6355fa901e9f - 8a15b18175c508fe54672fc12ea0ff5a0847967d)

[OpenShell Sandbox provisioning documentation history](openshell-sandbox-provisioning/history.md) preserves the older dated entries.
