---
created: 2026-08-21
updated: 2026-12-11
last_updated_session: authoring-run/2600bf69-cb09-41c4-a0a1-e5ebeb3e0632
---

# Harness Execution Topology Flow

## Overview

Compute checks readiness, including [Strands diagnostics](../reference/drivers/strands-box.md), activates candidates and retires predecessors.

Dedicated Kubernetes replacement stops predecessors first. Failed preparation can leave the Agent unavailable through retries.

## Entry Points

- Trigger: exact-Agent `POST /namespaces/:namespaceId/agents/:agentId/deploy` and durable version
  reconciliation.
- Source: `packages/occ/src/agent-deployment-admission.ts:admitAgentDeployment` and
  `apps/controller/src/worker.ts:ControllerWorker`.
- Assumptions: authorized actor; ready Namespace; same-Namespace native agent Configuration;
  explicit execution mode and an authorized `harnessAuth` binding.

## Flow

This diagram covers ordinary Kubernetes replacement. [First managed-credential startup](credential-source-lifecycle.md#4-activate-and-stop-the-agent) differs.

```mermaid
graph TD
  A["Authorize Agent/Configuration"]-->B["Resolve runtime/placement, native HTTP, Harness"]
  B-->C{"Eligible topology and required Source authorization?"}
  C-->|no|X["OCC rejects"]
  C-->|yes|D["Freeze settings/authentication"]
  D-->E["Controller worker claims, reauthorizes"]
  E-->F{"Approved topology?"}
  F-->|embedded OpenClaw|G["Prepare Gateway"]
  G-->H["Activate Recreate Gateway"]
  H-->I{"Gateway ready?"}
  I-->|no|U["Agent may be unavailable"]
  I-->|yes|Z["Retire and audit"]
  F-->|dedicated Codex|J["Stop predecessors"]
  F-->|dedicated OpenClaw with full-containment provisioning Sandbox|J
  J-->|yield|Y["Candidate untouched"]
  J-->|complete|L["Prepare Gateway/Harness"]
  L-->|failed|V
  L-->|prepared|M{"Ready and enrolled?"}
  M-->|no|V["Agent may be unavailable"]
  M-->|yes|N["Activate revision"]
  N-->Z
```

## Execution Trace

### 1. Freeze Gateway and Harness settings

`packages/occ/src/agent-deployment-admission.ts:admitAgentDeployment`

OCC locks the authorized Agent and Configuration, resolves `agentRuntime.id`,
and validates primary/fallback routes and Harness modes. Fallbacks preserve native order,
primary provider and Harness. Only unambiguous built-in configuration defaults
to embedded OpenClaw. Missing/ambiguous policies, unsupported IDs and incompatible
modes fail closed.
Compute's `apps/controller/src/drivers/compute/native-gateway-transport.ts:validatePlaintextNativeGateway`
rejects `gateway.tls.enabled: true` before version creation and preparation:
Docker, SSH and Kubernetes require native HTTP.
The revision saves [Gateway managed mode](../reference/agent-native-admin.md#gateway-managed-mode),
native configuration, Harness identity/version/mode, Compute selection, and Agent
ServicePrincipal. Compute and Sandbox gate the [Harness topology](../reference/harness-execution.md).
For Gateway delivery, OCC checks each static Source and records the TokenService
instance. Kubernetes supports [Embedded OpenClaw](../reference/drivers/kubernetes-compute/gateway-credentials.md#embedded-openclaw)
for testing. Its Gateway, Harness and tools share the Pod and can read the model key.
Custom images declare native-worker support. An associated `access_token` requires
dedicated Codex and an opaque Secret snapshot. Compute resolves overrides before
admission; OCC saves Harness settings, checks consent, and fingerprints the provider.

For Dedicated Codex, [Strands Box](../reference/drivers/strands-box.md) sets the revision’s WebSocket address, token and peer certificate references together. The Gateway uses the listener for that revision even when a custom Configuration omits the URL or names another server.

### 2. Claim work and realize the approved topology

`apps/controller/src/worker.ts:ControllerWorker`

The worker rechecks authority and Harness on claim. For dedicated Kubernetes replacements, it stops every predecessor, including embedded revisions, before `ComputeDriver.prepareRevision`. Yield leaves the candidate untouched.

Worker caches confirmed stops for one claim lease, twice on repeat success. Failed
preparation or predecessor reactivation clears the cache; returning predecessors
block readiness. Exclusive replacement supersedes predecessor work. See
[Production version stages](../reference/drivers/compute.md#production-revision-stages).

`apps/controller/src/drivers/compute/runtime-startup.ts:gatewayManagedModeEnvironment`
supplies native administration controls to the Gateway child after OCE setup.
Dedicated Gateways enforce tool policy, including [MCP routing](agent-plugins.md#2-admit-an-immutable-plugin-deployment), in both administration modes.

`apps/controller/src/drivers/compute/docker/index.ts:DockerComputeDriver.prepareRevision`

Docker starts embedded gateways or dedicated Codex containers but rejects
harness-auth bindings before deployment; no Agent path is deployable.
`dockerGatewayConfigurationDocument` admits supported authentication fields/modes;
`reconcileGateway` generates `OPENCLAW_GATEWAY_PASSWORD` only for new containers.
The [Docker gateway authentication reference](../reference/drivers/docker-compute.md#gateway-authentication)
owns mode and password rules.

The Strands supervisor and workload share read-only runtime objects. `listenerCertificate` binds the supervisor certificate and Pod UID to the revision.
[SSH](pr-24-ssh-compute.md) supports runtime authentication for unmanaged embedded OpenClaw. Operator credentials stay on the host. OCC checks Gateway readiness without model validation.

`apps/controller/src/drivers/compute/kubernetes/index.ts:KubernetesComputeDriver.prepareRevision`

`prepareRevisionWorkloads` calls `validateExecutionOrWithdrawPublicGithubRead`;
`validateRevisionExecution` refuses provider changes or removal before credential
reads or execution updates. Refusal requires a new deployment. `runtimeAdmission`
separately reads saved launch facts for cleanup and public-reader withdrawal.

`apps/controller/src/drivers/compute/kubernetes/index.ts:KubernetesComputeDriver.reconcile`
checks ownership, routing preconditions and Deployment authorization.
`apps/controller/src/drivers/compute/kubernetes/applied-manifests.ts:AppliedManifests.apply`
skips writes when canonical digest and fresh UID match a verified apply for that
plane/resource, and either
[resource version](https://kubernetes.io/docs/reference/using-api/api-concepts/#resource-versions)
or (`Deployment`) `generation`, labels, annotations, `ownerReferences`,
finalizers, and non-status apply `managedFields` match. Failed writes or extra
co-owned list items drop receipts; its 4,096-entry LRU keeps no bodies.
`projectRuntimeSecrets` rejects terminating `Secret` objects before writes and
reuses verified reads when `data` (and `HARNESS_SOURCE_VERSION_ANNOTATION` on
model Secrets) matches.

Direct startup uses a revision-specific Kubernetes Secret. Embedded OpenClaw
receives the static model credential in its Gateway. Dedicated Codex receives
it in the Harness only. These placements require
[development mode](../reference/agents/deployment.md#development-mode).
With proxied account delivery, the Dedicated launcher receives a placeholder
and public account metadata.
Compute selects the native HTTPS provider for the probe and app-server. See the
[Harness authentication flow](native-service-account-credential-delivery.md).

API and Worker startup run `KubernetesComputeDriver.preflight`. Configuration
rejects listener overlap with private status TCP/18791. Single-cluster preflight
checks all storage Namespace pages and refuses split targets without the tenant
label; adopted tenants also require the storage label.
The [upgrade requirements](../reference/drivers/kubernetes-compute.md#existing-split-layout-installations)
own the operator boundary.

`ensureNamespace` prepares one single-cluster tenant namespace, including adopted
targets; its storage-role label enables discovery. Two-cluster Gateways retain
their control-cluster target. Dedicated Gateway/Harness Pods, identities and Compute-owned PVCs remain separate. `deliverGatewaySecrets` validates canonical sources;
`deliverHarnessAuth` creates selected model/transport projections.
Worker callbacks recheck the claim, revision, owner, bindings and grants around Gateway Source resolution. Compute stages the credential, authorizes launch and cleans up after Pods stop.
Compute separates transport and Gateway passwords. It retains combined sources for older Pods and copies the password before switching templates. Concurrent creators accept only an identical password with matching ownership.
[Namespace routing](../reference/drivers/kubernetes-compute/networking-and-isolation.md#namespaces-and-isolation) defines DNS and exact NetworkPolicy/Service selectors. Compute waits for the candidate Harness peer before namespace-routed Gateway cutover. Harness selectors include version and network profile. Gateway selectors omit version.
`deploy/helm/openclaw-execution/templates/routing.yaml` validates DNS and Envoy peer maps before rendering NetworkPolicies. It names invalid settings and accepts strings or native null.
`runtime.gatewayNodeSelector` places Gateways and private-state initializers.
`runtime-entrypoints.ts:agentRuntimeReady` and the Docker healthcheck require
Codex initialization for Compute-owned launches; provider commands remain
unchanged. See the [readiness contract](../reference/drivers/kubernetes-compute.md#troubleshooting).

Ordinary dedicated replacement enrolls the node before activation. Compute can reuse a surviving ready Gateway for enrollment or repair an unready one. Dedicated Codex retains `agent-<agent digest>-workspace`.
`KubernetesComputeDriver.gatewayNativeHookRelayConfiguration` binds callbacks; `AGENT_WITH_NODE_ENTRYPOINT` prepares capability storage and TLS for OpenClaw-authorized [native hooks](../reference/gateway-routing.md#native-node-endpoint).

Compute owns the Gateway; SandboxDriver owns the native Harness, with separate
ServiceAccounts. The Harness retains identity, workspace and model credentials.
OpenShell delivers version-owned setup and Gateway CA files; startup combines
trust, writes a private one-use target and reconnects with the saved device token.
Renewal and cleanup preserve exact ownership.

`internal/occdev/kubernetes.go:writeInstallation` permits Node and pinned Codex model egress. Native workers connect outbound without an app-server endpoint. Compute binds `dedicated-native` with `inference: "worker"`; a missing or disconnected Harness fails without Gateway inference. Exact callbacks and session admission scope transport to the Agent.
`apps/controller/src/drivers/compute/kubernetes/index.ts:nativeRuntimeConfiguration`
projects `models.providers.openai` and an environment SecretRef. It retains
normalized model HTTPS endpoints (port 443, paths ending in `/v1`), using the first
as provider default. Invalid URLs fail admission. The managed Source path
requires an approved model preset and the corresponding admitted credential
projection. Compute prepares the Sandbox and the Worker checks Source access
before asking Credential Proxy to configure delivery. See the
[credential Source lifecycle](credential-source-lifecycle.md#3-prepare-credential-delivery).
`apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts:NATIVE_WORKER_ENTRYPOINT`
writes capacity/isolation settings and Driver-provided `OPENCLAW_WORKSPACE_DIR`;
Compute and Sandbox supply private temporary directories.
`apps/controller/src/drivers/sandbox/openshell/driver.ts:configureAgent` pins default/main workspace to its data mount; file transfer uses that root absent an endpoint override. Node-local snapshots provide models/credentials and authorized workspaces, without an inference file, grant catalog or retired `nativeInferenceConfig`.

Embedded OpenClaw combines identity and model credentials. Scoped worker permissions deliver Secrets and enrollment; Gateways receive no controller or Harness Kubernetes credentials.

Sandbox receives projections and login mode through `HarnessWorkloadRequirements`; unsupported delivery fails.

Compute templates, allow policies and peers require the
[network profile](../reference/drivers/kubernetes-compute/networking-and-isolation.md#explicit-network-profiles); readiness rejects its absence.

Compute checks its Harness Deployment’s network profile, observed generation and ready replicas. For a Sandbox-provisioned Harness with Compute storage, Compute counts all nonterminating Service matches in the complete, valid Pod list. The sole match needs every required label and `Ready=True`. Invalid lists trigger preparation cleanup or block activation before routing. Provider storage requires `observeHarness` to report `running`. [Sandbox provisioning](../reference/drivers/kubernetes-compute.md#sandbox-provisioning).

After authenticated HTTP 101 and accept-key validation,
`apps/controller/src/backends/openshell/service-transport.ts:serviceWebSocketHandshake`
sends a masked normal-close frame without a Harness request. Cleanup is bounded.

### 3. Publish safely and complete activation once

`apps/controller/src/worker.ts:ControllerWorker`

Stock admission and OpenShell refuse [inference Sources](../reference/credential-sources/team-inference.md).
`withStagedHandoffFence` requires current exchange proof, matching Template and route,
and independent Source permission for deployer and Agent. Readiness alone cannot
authorize delivery or token export. Deployment cannot delegate inference access.
The Worker rechecks authority after reading proof and expiry before dispatch.

For API-key inference, `modelProviderConfiguration` in
`apps/controller/src/drivers/compute/model-provider.ts` translates the provider
saved in the revision for OpenClaw. `pluginRuntimeSnapshot` in
`apps/controller/src/drivers/compute/kubernetes/index.ts` supplies it to Codex.
Recovery repeats snapshot validation without reading Installation defaults.
Missing or inconsistent saved settings refuse execution before workload effects.
Source authorization cannot override routing.
`pluginRuntimeConfigMapData` in `apps/controller/src/drivers/compute/plugin-runtime.ts`
writes Codex's provider and optional standalone-search declaration.
Protected `providerTools: none` still disables search.
Nested Codex omits native helpers (`runtime-entrypoints.ts:pluginRuntimeHelpers`).
OpenShell compresses preludes with `node-program.ts:prependNodeProgramArguments`.
`apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts:writeCodexConfigToml`
writes the generated file into `CODEX_HOME` before native startup. Codex owns this user
configuration, outside workspace overrides.
Login, authentication probes and app-server launch override native log and metrics exporters.
[Runtime logging](../reference/harness-execution.md#runtime-logging) defines the export defaults.
`apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts:probeCodexAuthentication`
uses CLI overrides because the probe ignores user configuration. Account login and
other Harnesses keep their endpoints; only the Harness holds model credentials.

New protected Codex revisions limit native probe and app-server retries.
On provider-owned Sandboxes except OpenShell, new dedicated Kubernetes Codex
probes inherit the same nonempty `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and
`NO_PROXY` settings (either case) as the serving process. Codex interprets
them. The Sandbox enforces egress. Stored revisions retain their probe
and retry settings.

For custom endpoints, `gatewayConfigurationDocument` uses
`apps/controller/src/drivers/compute/codex-model-configuration.ts:codexGatewayModelConfiguration`
to clone the admitted document and qualify chat selections checked by
`configuration-rules.ts:rewriteModelSelections`, including allowlists,
primary/fallback objects and catalog IDs. It drops the `openai` source provider block. Selections
enter the projected catalog; aliases and omitted selectors retain their meaning.
Full refs preserve native ID namespaces, including `codex/`. The projected `codex` provider sets
`nativeCodexRouting`, so the runtime's first-start config migrations keep that catalog and its
`codex/<model>` refs executable in a writable, unmanaged configuration. OpenClaw separates
the explicit provider for thread start, resume and turns; the Harness probe keeps
the native ID.

Kubelet probes private `/readyz`: Gateway plugin status and native `/startupz`
and `/readyz`, Codex plugin state and authenticated app-server WebSocket, or
dedicated OpenClaw identity gate runtime-backed workload readiness.
Concurrent probes share one check. After five seconds it returns unready and frees the slot for the next probe.
While first-deploy [workspace setup](workspace-files.md) is pending, embedded
preparation starts the replacement Gateway before activation. If a never-served
version's Gateway is unready (its Service selects no Pod), for example after rejected
model authentication, the next version repairs it with its own template instead of
waiting for the predecessor. Repair deletes the embedded predecessor's version Secret
and ConfigMap copies.

The worker commits `activeRevisionId` by exact compare-and-set before activation. For active maintenance requested by the selected Sandbox, it passes [`existingHarnessOnly`](../reference/drivers/sandbox.md#admission-and-lifecycle) through Compute.

`activateRevisionWorkloads` rechecks the provider before reading Secrets or changing embedded or dedicated workloads. `KubernetesComputeDriver.activateRevision` updates the shared Gateway's `Recreate` Deployment and Service. Embedded cutover can stop the serving Gateway before its replacement [validates credentials](native-service-account-credential-delivery.md#5-authenticate-during-runtime-startup). Gateway readiness uses a CPU-based deadline capped at 600 seconds. Provider failures hold the Gateway unready until repair and restart or redeployment. Polling never repeats model requests. Worker retries preserve unchanged Pods. Rollback is manual.
Embedded activation deletes predecessor copies on re-render even if the replacement
never becomes ready. Dedicated predecessor copies remain while its Harness Deployment
or terminating Pod survives; retirement stops the Harness and removes the artifacts.

Activation, readiness, predecessor retirement or audit failure requeues the version
with `REVISION_FINALIZATION_INCOMPLETE` or the known wait's [pending code](../reference/agents/deployment.md#pending-deployment-progress).
Recovery retries activation and retirement for that version; lost claims and
foreign or stale workloads fail closed. Dedicated activation waits for the Gateway
to report its assigned workspace node: a 20-second budget per version and node across
activation retries, then one status read per retry. That wait and the pairing wait end
early when other Work is claimable.

Ordinary stop allows 330 seconds for Gateway drain. Harness shutdown follows Gateway Pod removal. When stopping a refused candidate, Compute cuts serving and stops the Harness first. Retirement also stops it first. Graceful shutdown aborts active turns and
records eligible work for [native recovery](../reference/agents/interrupted-turns.md).
Upstream can refuse previously scoped work. Idle Gateways and pre-start wrappers
exit promptly. Forced termination requires proof the old owner stopped before
reusing retained state; see
[embedded recovery](../guides/topics/agent-troubleshoot.md#an-embedded-gateway-reports-an-unverifiable-state-owner).

Gateway state survives replacements.
`apps/controller/src/drivers/compute/kubernetes/index.ts:KubernetesComputeDriver.gatewayPrivateStateClaim`
uses `runtime.gatewayStorageSizeGiB`, default 10. `verifyPersistentVolumeClaim`
compares storage quantities exactly, accepting equivalent units while rejecting
different capacities during reuse and deletion without resizing. Each start,
`privateStateInitContainer` creates every `GATEWAY_PRIVATE_STATE_CATEGORIES`
directory, existing claims included; `gatewayPrivateStateVolumeMounts` mounts
them. Claims precede Pods for `WaitForFirstConsumer`; the
[storage contract](../reference/drivers/kubernetes-compute/storage-and-credentials.md#gateway-storage)
owns sizing, recovery and mounts.

The enrolled Harness node serves workspace files after pairing. Gateway and
Harness share no workspace, session, skill or image mounts. Codex receives its
Harness path before startup.
The [storage contract](../reference/drivers/kubernetes-compute/storage-and-credentials.md#harness-storage)
covers image assets and return. Node bundles and `/home/node/workspace` stay
separate from Gateway state, `CODEX_HOME` and credentials. Restart republishes
assets and reconnects; readiness checks paired identity. Compile cache and model
probe state use node state and Sandbox-grantable `TMPDIR`.
`apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts` sets
`XDG_CACHE_HOME=/tmp` for node and Doctor private SQLite staging, avoiding
group-writable persistent ancestors without weakening permission checks.

Interrupting setup can lock workspace node state and block replacements. For ordinary Agent or predecessor stops of OpenShell Codex with Compute storage, each worker’s runtime instance allows up to 120 seconds from its first `starting` read. State change or read failure ends the wait. Attempts starting at or after the convergence deadline skip it.

Compute deletes its own Harness Deployment and awaits Pod removal before Sandbox cleanup. Provisioning Sandboxes clean up first. Only Compute storage requires a subsequent Pod wait. Either wait allows 120 seconds. Cleanup runs without Deployments. Retirement checks Gateway ownership and retains Compute-owned PVCs.
Successors keep their Gateway Deployment, identity, Service and policies.
`apps/controller/src/worker.ts:ControllerWorker.processAgentDeletion` retires every
version, then calls
`apps/controller/src/drivers/compute/kubernetes/index.ts:KubernetesComputeDriver.deleteAgentRuntimeCredentials`
to delete exact-owned private and shared claims by UID across all selected targets,
whatever the draft mode. Cleanup retries precede database identity
removal.

## Debugging and Verification

[Strands companion](strands-box-companion.md).

- `apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts:agentWithNodeEntrypoint`
  reports `runtime.process_exit` and `runtime.process_error` with the component
  and exit, signal, or spawn-error metadata. Collect these events while Pods
  exist. Stop can remove their logs.
- `codex-plugin-stdio.ts:CODEX_PLUGIN_STDIO_HELPER` reports catalog queue, pipe-write,
  pending and matched-reply flags, plus bounded message and unmatched-ID-type counts.
  Pipe-write completion does not establish native acceptance. Counts retain no ID
  values or payloads; stderr suppression and deadlines remain.

- Placement, immutable policy and conflicts:
  `node --test tests/conformance/configuration-occ.test.ts`.
- Guarded activation and recovery:
  `node --test tests/integration/postgres-worker-agent-revision.test.mjs` with an explicitly
  provisioned application-role PostgreSQL database.
- Dedicated Gateway repair after an unready predecessor:
  `pnpm test:files --test-name-pattern='dedicated replacement starts a candidate Gateway' -- tests/conformance/kubernetes-compute.test.mjs`.
- Embedded Gateway repair after a never-served unready predecessor:
  `pnpm test:files --test-name-pattern='never-served unready Gateway' -- tests/conformance/kubernetes-compute.test.mjs`.
- Real model turns:
  `node --test tests/integration/harness-topology-k3d-real.test.mjs` with
  [Kubernetes test inputs](../testing/kubernetes.md#run-the-real-runtime-suite-directly).
  Docker Compute deploys no Agent: it rejects every Harness authentication binding.
- Missing credentials, images, access or either model response fail verification;
  readiness probes, handshakes, fixtures and skipped tests are not substitutes.
- HTTP 401 before worker admission indicates callback fallthrough from node-only
  worker ingress to the administrative route.

## Related docs

- [Harness topology specification](../../specs/.archive/07-harness-execution-topology.md)
- [Platform design](../design/workloads.md#openclaw-gateways)
- [Agent placement](../reference/agents/deployment.md#execution-mode)
- [Controller worker](../reference/controller/reconciliation.md#agentrevision-lifecycle)
- [Docker Compute Driver](../reference/drivers/docker-compute.md)
- [Kubernetes Compute Driver](../reference/drivers/kubernetes-compute.md)
- [Compute Driver lifecycle hooks flow](compute-driver-lifecycle-hooks.md)
- [Service Account Driver credential delivery flow](service-account-driver-credential-delivery.md)
- [Shared-drive specification](../../specs/.archive/12-dedicated-harness-shared-workspace-drive.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-11 08:53: Trace inference refusal. (authoring-run/2600bf69-cb09-41c4-a0a1-e5ebeb3e0632 - 609b9e28a341188b41861a6898a1ad1393859bc0)

- 2026-12-10 20:09: Shorten verification labels. (authoring-run/7f690fa9-cf70-493d-85c1-d5bc97928fbb - b26b60ffdd20ffce5ff256802bae3dcb8d1a1c4e)
- 2026-12-09 11:05: Document verified-apply manifest receipt reuse (including non-status apply `managedFields`) and terminating-Secret rejection before runtime Secret writes. (authoring-run/b59c4237-a62f-46df-922d-c1829589c307 - 6502dabb25)
- 2026-12-07 22:34: Link the per-deployment development requirements. (authoring-run/b524071a-ca00-4be7-932b-b5ee0eea679c - cf05ac70fe37e165ddec22b873720724e2b373c3)

[Earlier changes](harness-execution-topology/history.md).
