---
created: 2026-08-21
updated: 2026-12-17
last_updated_session: authoring-run/25cfba32-f5c4-4473-90c2-6b331e3bdb26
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

OCC locks the Agent and Configuration, resolves `agentRuntime.id` and validates
the [topology](../reference/harness-execution.md). Fallbacks keep native order,
provider and Harness. Only unambiguous built-in settings default to Embedded OpenClaw.
Dedicated `pi` is an approved id. OCC refuses a Sandbox Driver and a separate
execution cluster. Kubernetes Compute starts a Pi workload. The gateway installs pinned acpx, applies the
admitted tool policy, rewrites every selected OpenAI model to the Pi runtime, and
seeds its private workspace. The listener installs its packages without the model
key or transport token, then rejects a caller without that revision's token. A
development-mode Agent uses a static model Source. Docker and SSH Compute refuse the listener.
`apps/controller/src/drivers/compute/native-gateway-transport.ts:validatePlaintextNativeGateway`
rejects Gateway TLS for Docker, SSH and Kubernetes before revision creation.

The revision records Gateway managed mode, Configuration, Harness identity/version/mode,
Compute and Agent ServicePrincipal. OCC verifies static Gateway Sources and records
their TokenService instance. In [Embedded testing](../reference/drivers/kubernetes-compute/gateway-credentials.md#embedded-openclaw),
Gateway tools can read the key. Custom images declare native-worker support.

For [saved providers](../reference/drivers/kubernetes-compute/model-provider.md),
OCC checks Template identity and POST approval. `packages/occ/src/configured-harness.ts:resolveModelProvider`
resolves primary, fallbacks and alternatives without discovery. Only all mode
permits unlisted IDs. `apps/controller/src/drivers/compute/model-provider.ts:renderKubernetesModelProvider`
renders models, URL and protocol. OCC snapshots provider ID, settings and policies.
[`stagedModelLogin`](../../apps/controller/src/drivers/compute/staged-codex-login.ts)
matches binding and Source snapshot. Saved providers use `OPENAI_API_KEY`.
Codex device login and PAT use `CODEX_ACCESS_TOKEN`. Only device login needs account metadata.

For Dedicated Codex, [Strands Box](../reference/drivers/strands-box.md) binds the WebSocket address, token and peer certificates to the revision. Its Gateway uses that listener even if custom Configuration omits or replaces the URL.

### 2. Claim work and realize the approved topology

`apps/controller/src/worker.ts:ControllerWorker`

On claim, the worker rechecks authority and Harness. Before `ComputeDriver.prepareRevision`, dedicated Kubernetes replacements stop all predecessors, including embedded revisions. Yield preserves the candidate.

Worker caches confirmed stops for one claim lease, twice on repeat success. Failed
preparation or predecessor reactivation clears the cache; returning predecessors
block readiness. Exclusive replacement supersedes predecessor work. See
[Production version stages](../reference/drivers/compute.md#production-revision-stages).

`apps/controller/src/drivers/compute/runtime-startup.ts:gatewayManagedModeEnvironment`
supplies native administration controls to the Gateway child after OCE setup.
Dedicated Gateways enforce tool policy, including [MCP routing](agent-plugins.md#2-admit-an-immutable-plugin-deployment), in both administration modes.

`apps/controller/src/drivers/compute/openclaw-program.ts:openClawProgram` selects the
Gateway, native worker or Codex app-server by Harness ID and mode.

`apps/controller/src/drivers/compute/docker/index.ts:DockerComputeDriver.prepareRevision`
supports embedded OpenClaw and dedicated Codex. Docker rejects Harness
authentication bindings, blocking Agent deployment.
`dockerGatewayConfigurationDocument` checks [authentication settings](../reference/drivers/docker-compute.md#gateway-authentication).
`reconcileGateway` generates `OPENCLAW_GATEWAY_PASSWORD` only for new containers.

The Strands supervisor and workload share read-only runtime objects. `listenerCertificate` binds the supervisor certificate and Pod UID to the revision.
[SSH](pr-24-ssh-compute.md) supports runtime authentication for unmanaged embedded OpenClaw. Operator credentials stay on the host. OCC checks Gateway readiness without model validation.

`apps/controller/src/drivers/compute/kubernetes/index.ts:KubernetesComputeDriver.prepareRevision`

`validateRevisionExecution` requires redeployment for provider changes or removal
before credential reads or execution updates. Cleanup and public-reader withdrawal
use `runtimeAdmission`.

Preparation and activation verify the provider via `dedicatedProgram`.
`apps/controller/src/drivers/compute/kubernetes/harness/program.ts:harnessCommand`
combines program, owner and workspace settings.

`apps/controller/src/drivers/compute/kubernetes/index.ts:KubernetesComputeDriver.reconcile`
checks ownership, routing preconditions and Deployment authorization.

Compute rejects newer or conflicting Gateway revisions. Deployment and
Service updates require the observed UID and `resourceVersion`. The same
read determines the Service selector. Compute creates missing objects with
POST and transfers its fields to the Apply manager before caching a later
Apply. Conflicts require a fresh read.

`apps/controller/src/drivers/compute/kubernetes/applied-manifests.ts:AppliedManifests.apply`
skips unchanged verified writes only while a fresh read confirms resource
identity and ownership. Failed writes or conflicting fields drop the receipt.
`projectRuntimeSecrets` rejects terminating Secrets and reuses verified reads
when data and Source versions match.

Direct startup uses a revision-specific Kubernetes Secret. Embedded OpenClaw
receives the static model credential in its Gateway. Dedicated Codex receives
it in the Harness only. These placements require
[development mode](../reference/agents/deployment.md#development-mode).
With proxied account delivery, the Dedicated launcher receives a placeholder
and public account metadata.
Compute selects the native HTTPS provider for the probe and app-server. See the
[Harness authentication flow](native-service-account-credential-delivery.md).

API and Worker run `KubernetesComputeDriver.preflight` at startup. It checks all
storage Namespace pages for the labels required by the
[split-layout rules](../reference/drivers/kubernetes-compute.md#existing-split-layout-installations).
Configuration rejects listener overlap with private status TCP/18791.

`ensureNamespace` prepares one single-cluster tenant namespace, including adopted
targets; its storage-role label enables discovery. Two-cluster Gateways retain
their control-cluster target. Dedicated Gateway/Harness Pods, identities and Compute-owned PVCs remain separate.
In [admission mode](../reference/drivers/kubernetes-compute/configuration.md#pod-identity),
`KubernetesComputeDriver.deployment` omits fixed user and group IDs. Its
`privateStateInitContainer` creates private subpaths under the admitted UID and
fails on foreign ownership. Compute points `HOME` at the mounted home even
when the UID has no passwd entry. `deliverGatewaySecrets` validates sources;
`deliverHarnessAuth` creates selected model/transport projections.
Worker callbacks recheck the claim, revision, owner, bindings and grants around Gateway Source resolution. Compute stages the credential, authorizes launch and cleans up after Pods stop.
Compute separates transport and Gateway passwords. It retains combined sources for older Pods and copies the password before switching templates. Concurrent creators accept only an identical password with matching ownership.
[Namespace routing](../reference/drivers/kubernetes-compute/networking-and-isolation.md#namespaces-and-isolation) defines DNS and exact NetworkPolicy/Service selectors. Compute waits for the candidate Harness peer before namespace-routed Gateway cutover. Harness selectors include version and network profile. Gateway selectors omit version.
`deploy/helm/openclaw-execution/templates/routing.yaml` validates DNS and Envoy peers before rendering NetworkPolicies.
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
projects `models.providers.openai` and an environment SecretRef. It validates
each HTTPS endpoint, preserves its port and normalized base path, and defaults
to the first endpoint. The [Source preset or Static Template](credential-source-lifecycle.md#2-bind-and-admit-an-agent-revision)
must approve the request. The Worker rechecks access before delivery.
`apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts:NATIVE_WORKER_ENTRYPOINT`
writes capacity/isolation settings and Driver-provided `OPENCLAW_WORKSPACE_DIR`;
Compute and Sandbox supply private temporary directories.
`apps/controller/src/drivers/sandbox/openshell/driver.ts:configureAgent` pins default/main workspace to its data mount; file transfer uses that root absent an endpoint override. Node-local snapshots supply models, credentials and authorized workspaces.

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

For API-key inference, `modelProviderConfiguration` in
`apps/controller/src/drivers/compute/model-provider.ts` translates the provider
saved in the revision for OpenClaw. `pluginRuntimeSnapshot` in
`apps/controller/src/drivers/compute/kubernetes/index.ts` supplies it to Codex.
Recovery repeats snapshot validation without reading Installation defaults.
Missing or inconsistent saved settings refuse execution before workload effects.
Source authorization cannot override routing.
`pluginRuntimeConfigMapData` in `apps/controller/src/drivers/compute/plugin-runtime.ts`
writes Codex's provider and optional standalone-search declaration.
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

For a new dedicated Codex revision on a provider-owned Sandbox other than OpenShell,
Kubernetes Compute records which probe command to use. That probe inherits the
Harness's nonempty `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY` settings in either case, just
as the serving Codex process already did. Codex decides how to use them; the Sandbox
still enforces egress. Retrying a revision admitted before this change reuses its
original command. Deploy a new revision to pick up the fix.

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

Gateway replacement retains SQLite and the separate `delivery-queue-media` spool.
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
- Check delayed Gateway writes with
  `node --test --test-name-pattern='delayed Gateway writes' tests/conformance/kubernetes-compute.test.mjs`.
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

- 2026-12-17 22:28: Distinguish provider OAuth from Codex account login. (authoring-run/25cfba32-f5c4-4473-90c2-6b331e3bdb26 - 0086c25c9a736f3f147373cc498689c2171b68d3)
- 2026-12-16 00:59: Trace provider overrides at revision creation. (authoring-run/46423dec-5bd5-493a-afd7-0d630b9364d5 - 623c10cd610c076886fc5076b44753ed5d72a080)
- 2026-12-15 21:22: Trace custom inference paths. (authoring-run/789ff2da-0e6f-4f32-921c-f943f83bf9fd - 7e2efa3d957a8a0bbf05650737d4bb93599eb1f9)
- 2026-12-15 12:19: Trace program selection and workspace setup. (authoring-run/7d92f423-372c-4647-884d-e39a533ff4b4 - 11a3661e61c16a2929f62c7bf065d9b9b67fbc54)
- 2026-12-14 21:39: Trace provider resolution in OCC. (authoring-run/42410a52-1f67-4770-a50c-a8c4bb7b878c - b0e5fc427e2161661f17d79571eb6b5c3c1c70bb)
- 2026-12-14 19:21: Trace approved private model endpoints and custom HTTPS ports. (authoring-run/1ba6fa99-d76f-45db-8543-9e0a8528c486 - d69248628955b21d76813fc6e3b0518893e21787)
- 2026-12-14 19:00: Trace admission of a saved Model Provider. (authoring-run/998545ab-3c6e-40d5-99e7-2a7fac0b2de5 - 882dc0f3c3739aa85b0fe4a8c5d93caa84bc5c13)

[Earlier changes](harness-execution-topology/history.md).
