---
created: 2026-08-20
updated: 2026-12-28
last_updated_session: authoring-run/7ade6dbf-8d60-4211-b8b0-85f8db2d658d
---

# Compute Driver Lifecycle Hooks Flow

## Overview

Selected Drivers can participate in workload lifecycles through Compute and
Namespace lifecycles through OCC without owning
infrastructure or receiving deployment authority. This flow starts when trusted startup composition
selects hook owners, follows Compute readiness, workload preparation, revocation, and teardown, and
stops when Compute returns its existing lifecycle observation to OCC or the independent worker.

## Entry Points

- Trigger: OCC reconciliation or an independently claimed Namespace or Agent revision lifecycle job.
- Source: `apps/controller/src/composition/installation-config.ts:loadInstallationConfiguration`,
  `packages/occ/src/driver-registry.ts:DriverRegistry.selectDriver`, and
  `apps/controller/src/worker.ts:ControllerWorker`.
- Assumptions: one server-owned Installation, exact selected Driver identities, established IAM
  authorization, a Namespace or saved Agent version, and an unchanged concrete ComputeDriver.

## Flow

```mermaid
graph TD
  subgraph Startup["Trusted Installation startup"]
    A["Select exact non-Compute Driver owners"] --> B["Freeze ordered hook callbacks"]
    B --> C["Inject hooks into concrete ComputeDriver"]
  end

  subgraph Lifecycle["Compute-owned lifecycle"]
    C --> D{"Lifecycle operation"}
    D -->|ensure Namespace| E["OCC prepares infrastructure and lifecycle participants"]
    D -->|prepare version| F["Prepare or stage version resources"]
    D -->|retire version| G["Revoke workload access before stopping"]
    D -->|delete Namespace| H["OCC checks eligibility and calls lifecycle participants"]
    E -->|success| I["Report ready"]
    F -->|Platform selection| P["Check frozen inputs, deployment state and resource grants"]
    P -->|allowed| Q["Compose the Gateway Pod"]
    P -->|unavailable| R["Defer changes and keep the serving revision"]
    P -->|withdrawn| G
    Q -->|ready| J
    F -->|ready| J["Return readiness for worker activation"]
    E -->|pending or failed| M["Block readiness and keep completed effects"]
    F -->|beforeWorkloadStart fails| K["Try stop hooks for completed owners in reverse order"]
    G -->|revocation fails| L["Preserve owned runtime for retry"]
    H -->|revocation fails| L
  end
```

## Execution Trace

### 1. Attach selected hook owners before Compute starts

`apps/controller/src/composition/installation-config.ts:loadInstallationConfiguration`

The [Driver package loading flow](driver-plugin-loading.md) resolves exact IAM,
Configuration, and Compute identities. During OCC and worker startup, the OCC Driver registry gives Compute its selected
lifecycle hooks before publishing each new selection. The selected IAM
Driver remains stable and loads current policy for every authorization decision.

Trusted startup enforces the
[production version-stage contract](../reference/drivers/compute.md#production-revision-stages).
The worker invokes each stage only when the Harness lifecycle requires it and
fails closed if a required stage or owner is unavailable.

### 2. Snapshot owners and bind cancellation

`apps/controller/src/drivers/compute/lifecycle-hooks.ts:ComputeLifecycleDispatcher`

The [hook dispatcher](../../apps/controller/src/drivers/compute/lifecycle-hooks.ts) snapshots exact
Driver capability, identity, and callbacks once during registration. It preserves controller
selection order for preparation and reverses that order for teardown. Registered callbacks remain
stable even if their trusted owner changes. Hooks receive the worker's existing claim-owned abort
signal; direct Compute calls receive a nonaborted fallback.
`apps/controller/src/drivers/compute/operation-context.ts:withComputeAbortSignal`
combines nested operation signals with the enclosing signal, even when the enclosing
operation has no deadline. It preserves an enclosing deadline and the abort reason.

### 3. Gate Namespace readiness on completed hooks

`apps/controller/src/drivers/compute/kubernetes/index.ts:KubernetesComputeDriver.ensureNamespace`

`apps/controller/src/drivers/compute/kubernetes/index.ts:validatePeer` checks peer
Pod-label keys and values during Driver construction, before any Namespace API
request. Invalid selectors stop configuration loading instead of creating a tenant
that later fails NetworkPolicy admission. Empty values, qualified keys, and valid
length boundaries remain unchanged.

`packages/occ/src/namespace-lifecycle.ts:reconcileNamespaceLifecycle` first asks
Compute to prepare infrastructure, then runs selected Namespace participants.
Pending or failed setup blocks readiness. Retries recheck completed effects;
there is no Namespace compensation. OpenShell can create its namespace-owned
gateway before any Agent exists. See [Namespace hooks](../reference/drivers/namespace-lifecycle.md).

For the guarded stock Box tenant, Compute resolves the live Namespace before
infrastructure writes. `apps/controller/src/drivers/compute/kubernetes/index.ts:StockKubernetesNamespace.verify`
checks the UID, owner, Gateway membership, lifecycle, and six Pod Security labels.
Compute leaves Namespace metadata to the operator, reconciles tenant resources,
and verifies the binding again before reporting readiness.
`apps/controller/src/drivers/compute/kubernetes/index.ts:resolveKubernetesControlNamespace`
checks the same binding before the Configuration Driver accesses a tenant
ConfigMap. The Secret Driver stores Source and Client values in a separate
Installation namespace. Both deletion paths refuse the bound tenant. See the
[operator sequence](../reference/drivers/kubernetes-compute/configuration.md#guarded-stock-box-tenant).

### 4. Validate launch contributions before starting a workload

`apps/controller/src/drivers/compute/lifecycle-hooks.ts:ComputeLifecycleDispatcher.beforeWorkloadStart`

Before workload hooks, `DockerComputeDriver.prepareRevision` refuses Gateway restore
without contacting the Docker Engine. `SshComputeDriver.validateWorkloadRevision`
refuses preparation and activation before any host command.
`KubernetesComputeDriver.refuseUnsupportedInitialState` blocks both before claim
creation, Gateway start or staged Harness release. No bundled Driver prepares import storage.

During repair of a released first revision, the worker renews its claim while
Compute verifies the existing receipts. Lease loss or shutdown aborts verification;
a late result cannot authorize repair. Verification never reopens staging.

Kubernetes `prepareRevision` invokes selected workload hooks for initial embedded gateway creation
and for dedicated Codex workload preparation. Before a dedicated Codex workload starts, preparation
stages the gateway-to-Agent runtime NetworkPolicies, the temporary authentication egress policy,
and workspace-node enrollment material; the gateway cannot enroll its node or reach the Agent
app-server until those policies exist. Embedded replacement versions are different: after staging
the immutable configuration, Service, and private claim, `prepareRevision` can return ready without
starting the replacement gateway. After the worker commits the new selected version,
`KubernetesComputeDriver.activateRevision` invokes `beforeWorkloadStart`, updates the `Recreate`
gateway Deployment and Service, then checks gateway readiness.

`runtime.nodeSelector` schedules Harness and embedded Pods. Dedicated real Gateways require
`runtime.gatewayNodeSelector` and run in the logical Namespace's managed control-plane runtime
namespace. With `runtime` set, `validateHarnessAuth` refuses a dedicated Harness without that
selector, gateway routing or node enrollment: at deployment admission, before the replacement stops
its predecessors, and at Agent save, which passes `null` for `secretBindings`. The Pod-level selector also schedules the Gateway's private-state initializer
there. At deployment admission it also refuses a Configuration draft that selects no model,
naming `agents.defaults.model`; Agent save skips that check until a model is selected.
Compute owns both targets through the same version lifecycle; teardown selects each resource's
physical namespace and preserves newer versions and durable Agent claims.
Dedicated replacement stops earlier Harnesses before preparing the successor.
The Agent-owned authentication NetworkPolicy selects only the successor version;
superseded reconciliation cannot move that grant back to a predecessor.

SSH stages embedded snapshots without starting the candidate gateway. After the
worker commits the selected version, `SshComputeDriver.activateRevision` invokes
`beforeWorkloadStart`, then projects accepted launch placeholders into the
Agent's systemd unit before restart. Failed activation compensates prepared
bindings through `beforeWorkloadStop`.

The dispatcher rejects reserved environment keys and values outside the explicit `opaque-`
placeholder format, then freezes a detached launch snapshot using the shared
[immutability helpers](../../packages/utils/src/index.ts). Kubernetes and Docker Compute project
accepted placeholders only into the combined embedded gateway or separate dedicated Codex container,
never a separate dedicated gateway. A failed launch or activation revokes successfully prepared
workload bindings.

For [Platform Drivers](../reference/drivers/platform.md),
`packages/occ/src/agent-deployment-admission.ts:admitAgentDeployment` saves
selected manifests, routing rules and ConfigMap identities. It reads external
assets before taking row locks and checks the selection again under the Agent
lock. Compute checks reserved inputs before replacement.
`apps/controller/src/worker.ts:preparePlatformContext` checks authority
and calls each selected Driver with frozen inputs. Drivers return contributions
without I/O. Draft audit events record registration IDs in selection order.
`apps/controller/src/http/agents.ts:deploymentAudit` records the
selected registration IDs and extension digests. Large lists use
[audit batches linked to the deployment](../reference/drivers/platform.md#lifecycle).

For [Gateway extensions](../reference/drivers/platform.md#install-a-gateway-extension),
`KubernetesManifestPlatformDriver` keeps decoded code in process.
In [Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts),
`validateNewGatewaySnapshot` checks the module digests and rendered size
at API admission and again before the Worker stops the serving revision.
The Worker uses its own tracing and certificate settings for a new snapshot.
During repair, `gatewaySnapshotFiles` reads the approved modules and tracing
settings from the same immutable ConfigMap. Only a missing snapshot can
use matching local source. The init container checks each digest again and
writes private modules. The Gateway mounts them read-only. The
[launcher](../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts)
checks the selected paths and active registry. It withholds the default
File Transfer workspace until the revision has a bound node. The extension
sends files through that node. Stop retires the plugin with the Gateway.
Workspace retention still applies.

`servingPlatformRevision` requires
a matching active revision and a successful deployment record. Publishing
the pointer can precede activation. The original claim still checks
`deploy`. A pending detach also checks the caller before stopping the
Gateway. `beforePlatformStop` checks the exact handoff for an admission refusal.
For repair, `runtimeSuccessor` checks the active owner and current `pre-stop`
target. A replacement can change that target while the Worker is offline.
If the latest deployment fails, the same boundary covers failed exclusive
candidates between the serving revision and that target. A `stopping` record
still prevents repair.

`commitRevisionTransition` saves `publishedDetach` with the new active
pointer. A retry can then recognize the pending detach even though its
selection is empty. A confirmed denial queues release of that revision
and conditionally clears its pointer. A successor keeps its own pointer.
`apps/controller/src/drivers/compute/kubernetes/index.ts:writeGatewayDeployment`
uses `preparePlatform` during preparation, activation and repair.
Kubernetes Compute calls `platformPlan` for both preflight and rendering.
`apps/controller/src/drivers/platform/gateway-policy.ts:GatewayPlatformPolicy.apply`
checks the final template and adds native sidecars, init containers, variables and mounts only to the
Gateway template. Compute stages immutable copies and revision grants in
the Gateway namespace. Kubernetes probes and restarts continue during Worker
outages. An unavailable IAM decision defers deployment. Repair checks
resource and credential grants independently of the deployer's current
permission to deploy.

### 5. Revoke access before stopping owned resources

`apps/controller/src/drivers/compute/kubernetes/index.ts:KubernetesComputeDriver.retireRevision`

Workload retirement runs `beforeWorkloadStop` in reverse owner order before stopping the workload
for this version. A failed revocation preserves the owned resource for retry; aborted preparation receives a new
cleanup signal that requests cancellation after five seconds. The original cancellation
cannot prevent this cleanup attempt.

`apps/controller/src/drivers/compute/docker/index.ts:DockerComputeDriver.deleteNamespace`

OCC checks deletion eligibility and runs Namespace registration cleanup before
Docker removes owned containers and workspace volumes. If the network has already been removed externally,
the Driver still runs these cleanup steps; network absence alone does not establish
Namespace deletion. It verifies any existing network before teardown and removes it
after the remaining resources. The worker settles deletion only from the resulting
`namespaceDeleted` observation.

Worker `recordPlatformWithdrawal` queues release on confirmed withdrawal or
terminal candidate failure.

`packages/occ/src/state/postgres-work-queue.ts:recoverStale` gives a published
deployment one recovery attempt after loss of its final claim. If that attempt fails, the original
deployment transfers cleanup even if the pointer still names it.
`releasePlatform` closes credentials and stops the exact revision.
Compute deletes its copies and NetworkPolicy.
Compute retries from frozen inputs even if the registration is gone.
Worker `appendPlatformCleanup` records the revision and registration IDs
when the owning transition commits. Exclusive replacement records the
confirmed stop before the candidate starts. The `auditedStop` ID prevents a
repeat if that candidate fails and the predecessor pointer remains.
`completeSupersededRevision` confirms that an unpublished exclusive candidate
has stopped. The claim records cleanup and the stop evidence together.
`runtimeSuccessor` can then resume repair if the newer replacement failed
before handoff. `auditPlatformTeardown` checks the active revision and batches
lookups for newer pending deployments during Stop and deletion. It attributes cleanup to the operator
before deletion removes the Work. Rechecking history adds no events.
See [Platform Driver verification](../testing/ci.md#platform-driver).

## Debugging and Verification

- Run `node --test tests/conformance/utils.test.ts tests/conformance/compute-lifecycle-hooks.test.ts`
  for shared immutable copies, callback capture, preparation/teardown ordering, opaque placeholders,
  cancellation, and rollback.
- Run `node --test --test-name-pattern='Kubernetes lifecycle owners cannot be replaced|Kubernetes lifecycle hooks never run' tests/conformance/kubernetes-compute.test.mjs`
  for concrete Kubernetes owner and lifecycle-boundary behavior.
- Run `node --test --test-name-pattern "embedded plugin preparation applies runtime egress before gateway readiness" tests/conformance/plugin-compute.test.ts`
  for Kubernetes preparation ordering of embedded and dedicated runtime NetworkPolicies before Gateway readiness.
- Errors include only the failing hook phase and owner. Investigate exact selected identities,
  operation cancellation, unsafe placeholder values, and pending revocation without printing
  credentials or sensitive endpoints.
- PostgreSQL, Docker, live Kubernetes, and OpenShell proof require their real
  dependencies and infrastructure; unavailable integrations must be skipped explicitly.

## Related docs

- [Installation Driver package loading flow](driver-plugin-loading.md)
- [Compute Driver lifecycle implementation specification](../../specs/.archive/04-compute-driver-lifecycle-hooks.md)
- [ComputeDriver contract](../reference/drivers/compute.md)
- [Kubernetes Compute Driver](../reference/drivers/kubernetes-compute.md#selected-driver-lifecycle-hooks)
- [Docker Compute Driver](../reference/drivers/docker-compute.md)
- [Configuration Driver and Agent Revision flow](configuration-driver.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-28 16:12: Bind repair receipt verification to the work lease. (authoring-run/7ade6dbf-8d60-4211-b8b0-85f8db2d658d - dbeca9fdd)

- 2026-12-28 06:38: Trace restore refusal before workload access. (authoring-run/57f584c3-13ac-4f35-b452-90c25099f2a5 - 826c58775)

- 2026-12-21 14:22: Trace Worker preflight and deployment audit batches. (authoring-run/530e18ae-a142-4db8-81e3-b41bd7d1db80 - 45e861625)

- 2026-12-21 12:25: Trace inline module loading, Gateway staging and node enrollment. (authoring-run/530e18ae-a142-4db8-81e3-b41bd7d1db80 - 26d5b638d)

- 2026-12-16 16:24: Trace retargeted replacements and cleanup during Agent deletion. (01a2585b-a432-7670-aa3f-b280ae628f9e - f5eaae4a4)

- 2026-12-16 16:13: Trace failed Platform activation recovery, repair and pending Stop. (01a2585b-a432-7670-aa3f-b280ae628f9e - c9adfec9a)

- 2026-12-16 09:18: Trace preflight failures and superseded candidate cleanup. (01a2585b-a432-7670-aa3f-b280ae628f9e - 7d7b70834)

- 2026-12-15 16:25: Record confirmed predecessor stops before replacement startup. (01a2585b-a432-7670-aa3f-b280ae628f9e - 364c531f1)

- 2026-12-15 16:17: Trace declarative Gateway composition and Compute cleanup audit. (01a2585b-a432-7670-aa3f-b280ae628f9e - 4b0e2f5f6)

- 2026-12-15 15:12: Distinguish pending deployments from repair of successful Gateway revisions. (01a2585b-a432-7670-aa3f-b280ae628f9e - eef9b03e6)

- 2026-12-15 13:11: Limit Gateway composition to processes, mounts, variables and routes. (01a2585b-a432-7670-aa3f-b280ae628f9e - 36440f7ee)

- 2026-12-09 10:23: Preserve approved execution during outages and recover failed candidate cleanup. (01a2585b-a432-7670-aa3f-b280ae628f9e - db97706c8)

- 2026-12-15 11:54: Trace Gateway composition and revision cleanup. (01a2585b-a432-7670-aa3f-b280ae628f9e - c9046ce6d)

- 2026-12-09 09:50: Trace Platform preflight, reservation locking and failed candidate release. (01a2585b-a432-7670-aa3f-b280ae628f9e - 68229c47e)

- 2026-12-08 18:10: Trace Platform setup, projection and release. (01a2585b-a432-7670-aa3f-b280ae628f9e - 01cf4118cbabe03edf2aed3c19c16bfa93d4e3a2)

- 2026-12-07 18:29: Distinguish tenant Configuration checks from Installation credential storage. (authoring-run/8a94a2dd-de4d-4ba5-b630-14695ab40261 - e369f91b42961fd937bd3877534e20d5dbe400d3)
- 2026-12-05 00:58: Trace guarded Namespace verification through Compute and tenant storage. (authoring-run/0239529e-971c-4904-a8b8-c80b4c115067 - 01ed803af1f27b45d0d4a11e750e60b24bc52ae9)

- 2026-11-22 21:57: Correct Namespace readiness and workload hook cleanup branches. (authoring-run/e2bf3c80-1ad0-4e71-b380-f12048c9fc37 - 51156ad89111a818a4515e3f902d7e6fbc09f065)

- 2026-11-20 16:28: Trace lifecycle hook selection through the OCC Driver registry. (authoring-run/0c835bbb-ddf1-4774-98f0-abeeaad6ed97 - 890c90afd2db8ab7406fe4ea0f7483be2a44e597)

- 2026-11-06 23:26: Move Namespace orchestration to OCC in the accompanying implementation. (authoring-run/cc94d782-dafd-44ca-bc46-6d902f4ae4d1 - 91b1a51eb)

- 2026-10-31 05:00: Name the missing model of a draft at deployment admission. (fix-3022, finding 3022)

- 2026-10-29 03:37: Preserve enclosing cancellation in nested Compute operations. (authoring-run/0befad8f-89c2-473e-bf8d-6b978197921e - 8e20e2019fb4d067e0876fb10e59231dd70c5761)

- 2026-10-24 23:40: Check dedicated placement at Agent save too. (fix-2376-2378)

- 2026-10-09 23:11: Reject invalid Kubernetes peer Pod selectors before Namespace effects in the accompanying validation repair. (authoring-run/b2bd682f-f0c3-4476-8725-2f9174362221 - 21f34928437fb7d6f4391ba4af5d3e15bf9ce480)

- 2026-10-09 21:59: Trace Docker Namespace teardown after external network removal in the accompanying fix. (authoring-run/d4db043e-4d5b-48b3-96cf-d7e7e94e9bd7 - dc95c2261d4b46cff8aca703e13e43cdd71d153e)

- 2026-09-27 20:59: Align two-cluster authentication policy with exclusive Harness replacement. (authoring-run/594aec20-cebc-431e-8190-8fdbd2a2ceb4 - bbb02cd9bad2c9ae0497d0340271730bdc647b55)

- 2026-09-26 10:36: Document dedicated Codex runtime NetworkPolicy staging before workspace-node enrollment. (authoring-run/2f86d216-c9e9-4160-b47d-ae17e8c58fcd - caf123193961444ad99d6ebddbdbd49f040d1922)

- 2026-09-23 11:31: Separate dedicated Gateway scheduling and lifecycle placement from the Harness target. (01a0cf72-6985-7712-ba92-d8cc32470f24 - b141ba1157c2f28276717d35c8c63028f209a479)

- 2026-09-18 17:15: Document Kubernetes runtime node selector rendering for gateway and Agent Pods. (authoring-run/8e0bc064-817d-47a5-b4fe-eb352ceeb661 - 3bc07ccd2feec9d87c91171354ce1eb850264594)
- 2026-09-08 07:49: Document SSH activation-time workload hooks and compensation. (01a07d92-d866-7731-afe5-abab67d8966c - 4d83087229961f3665b923d2581c0b71b988cc9c)

- 2026-09-01 19:09: Corrected Kubernetes embedded replacement hook ordering so `prepareRevision` stages readiness and `activateRevision` starts the replacement gateway. (01a05f95-dd80-7011-990f-d1c46b5bb3cc - aa366c49c44834d59f74994c5fd37fb8096f169f)
- 2026-08-28 21:20: Updated the lifecycle trace and verification for Docker and Kubernetes. (01a036f4-cf1d-7cc1-bbc1-000879038ac8 - 3ec166eb5fae39ed0f51ffb5ebd93338c4a2db94)
- 2026-08-28 21:20: Removed the local-test Compute Driver, its dedicated tests and docs; trace supported Docker and Kubernetes lifecycle hooks. (01a036f4-cf1d-7cc1-bbc1-000879038ac8 - 3ec166eb5fae39ed0f51ffb5ebd93338c4a2db94) (NOT_IN_SPEC)
- 2026-08-28 17:58: Updated moved feature-reference links for the documentation organization. (01a036f4-cf1d-7cc1-bbc1-000879038ac8 - 4270aa29b7015562049f46c6027962fd85b584a9)
- 2026-08-24 17:12: Documented stable lifecycle-owner selection and current-policy IAM authorization. (01a0352c-debe-73b1-baa6-379855af874f - 4502d7e)
- 2026-08-24 17:12: Removed IAM policy snapshots and refresh; stable lifecycle owners retain IAM Drivers that load current policy for every authorization decision. (01a0352c-debe-73b1-baa6-379855af874f - 4502d7e) (NOT_IN_SPEC)
- 2026-08-21 20:53: Linked the canonical production Compute-stage contract while preserving owner snapshots and fail-closed lifecycle execution. (01a0269c-0551-7f01-9dfc-ffb2a0896c94 - f6491502262d6190c95d2a910ee46283c30244f9)
- 2026-08-21 20:12: Clarified that production validates both version stages during startup before later fail-closed lifecycle execution. (01a0269c-0551-7f01-9dfc-ffb2a0896c94 - b651c4ae38310032f8cda47c868a9b282fb12ff3)
- 2026-08-21 20:05: Scoped the trace to lifecycle owner attachment, typed optional version stages, and unchanged Harness topology. (01a0269c-0551-7f01-9dfc-ffb2a0896c94 - b651c4ae38310032f8cda47c868a9b282fb12ff3)
- 2026-08-21 19:28: Extended trusted lifecycle composition to production-capable packaged IAM, Compute, and Configuration while preserving staged hooks and Harness ownership. (01a0269c-0551-7f01-9dfc-ffb2a0896c94 - a45b01d258c6a6b10db2301cad3303e2fa520f09)
- 2026-08-21 17:28: Replaced the removed public startup factory with the single asynchronous Installation-and-Drivers loading entry point. (01a0269c-0551-7f01-9dfc-ffb2a0896c94 - d17a87541cbebc8e333bd00bd90c42e734d91a80)
- 2026-08-20 16:05: Consolidated controller-owned validation, selection-ordered callbacks, final environment checks, and reverse cleanup. (01a01dfc-dbec-79e1-9400-356f32af7d11 - 8bbdcb2)
- 2026-08-20 15:33: Shared immutable snapshots across the workspace and reduced workload launch configuration to opaque environment placeholders. (01a01dfc-dbec-79e1-9400-356f32af7d11 - d1294fc)
- 2026-08-20 07:37: Documented trusted selected-driver startup, ordered lifecycle dispatch, launch validation against allowed values, cancellation-safe compensation, and revocation-before-teardown. (01a01dfc-dbec-79e1-9400-356f32af7d11 - 875f7a1b47f3ee3645a432c27aa72da57e300f29)
