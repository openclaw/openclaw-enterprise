---
kind: reference/driver
tags: [human_verified]
# Backfilled from the verification tag recorded in 62a00c3c5.
last_verified: "2026-10-27"
---

# SandboxDriver contract

**Interface contents**

- [Properties](#properties)
  - [`id`](#property-id)
  - [`implementation`](#property-implementation)
  - [`capability`](#property-capability)
  - [`supportsHarnessExecutionMode`](#property-supports-harness-execution-mode)
  - [`facets`](#property-facets)
  - [`harnessHome`](#property-harness-home)
  - [`repositoryAccess`](#property-repository-access)
  - [`networkPolicy`](#property-network-policy)
  - [`supportsInlinePluginFiles`](#property-supports-inline-plugin-files)
  - [`managedMcpBinaries`](#property-managed-mcp-binaries)
  - [`computeLifecycleHooks`](#property-compute-lifecycle-hooks)
  - [`namespaceLifecycleHooks`](#property-namespace-lifecycle-hooks)
- [Methods](#methods)
  - [`cleanup`](#method-cleanup)
  - [`configureAgent`](#method-configure-agent)
  - [`validateWorkspaceSetup`](#method-validate-workspace-setup)
  - [`ensureNamespace`](#method-ensure-namespace)
  - [`provisionHarness`](#method-provision-harness)
  - [`provisionStagedHarness`](#method-provision-staged-harness)
  - [`verifyRetainedHarness`](#method-verify-retained-harness)
  - [`harnessEndpoint`](#method-harness-endpoint)
  - [`harnessStatus`](#method-harness-status)
  - [`withdrawHarnessExposure`](#method-withdraw-harness-exposure)
  - [`harnessResource`](#method-harness-resource)
  - [`workspaceNodePeerLabels`](#method-workspace-node-peer-labels)
  - [`readSandboxLogs`](#method-read-sandbox-logs)
  - [`observeHarness`](#method-observe-harness)
  - [`admitNetworkPolicy`](#method-admit-network-policy)
  - [`admitRepositoryNetworkPolicy`](#method-admit-repository-network-policy)
  - [`observeNetworkPolicy`](#method-observe-network-policy)
  - [`applyNetworkPolicy`](#method-apply-network-policy)
  - [`readPolicyRecommendations`](#method-read-policy-recommendations)

## Overview

`SandboxDriver` confines an Agent Harness's network, filesystem, or processes.
OCC supports it with [Kubernetes Compute](kubernetes-compute.md).
The Sandbox can provision a dedicated Harness. Compute owns the gateway,
workload identity, baseline isolation, routing, and activation.

## Interface

<a id="driver-interface"></a>

The [exported interface](../../../packages/contracts/src/drivers/sandbox/index.ts) extends `Driver`.

### Properties

| Property                                                                            | Requirement | Value and meaning                                                                                                                                            |
| ----------------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| <a id="property-id"></a>`id`, <a id="property-implementation"></a>`implementation`  | Required    | Identify the selected Driver and its implementation.                                                                                                         |
| <a id="property-capability"></a>`capability`                                        | Required    | Must be `"sandbox"`.                                                                                                                                         |
| <a id="property-supports-harness-execution-mode"></a>`supportsHarnessExecutionMode` | Required    | OpenClaw mode support set during Driver construction. See [mode support](#harness-mode-support).                                                             |
| <a id="property-facets"></a>`facets`                                                | Required    | Declare at least one distinct [containment facet](#containment-facets). Startup rejects unknown, duplicate, or empty declarations.                           |
| <a id="property-harness-home"></a>`harnessHome`                                     | Optional    | Normalized absolute Harness user home. Compute uses it for Harness-local paths. Default: `/home/node`.                                                       |
| <a id="property-repository-access"></a>`repositoryAccess`                           | Optional    | Verify repository execution and route readiness, retire access, and optionally assess [worker replacement](../repository-credentials/worker-replacement.md). |
| <a id="property-network-policy"></a>`networkPolicy`                                 | Optional    | Declare support for [network policy operations](#optional-network-policy-operations).                                                                        |
| <a id="property-supports-inline-plugin-files"></a>`supportsInlinePluginFiles`       | Optional    | Accept inline plugin files during provisioning.                                                                                                              |
| <a id="property-managed-mcp-binaries"></a>`managedMcpBinaries`                      | Optional    | Allowed MCP credential recipients by Harness ID.                                                                                                             |
| <a id="property-compute-lifecycle-hooks"></a>`computeLifecycleHooks`                | Optional    | Workload hooks, supplied on the registration for installed packages.                                                                                         |
| <a id="property-namespace-lifecycle-hooks"></a>`namespaceLifecycleHooks`            | Optional    | [Registration-level Namespace setup and cleanup](namespace-lifecycle.md).                                                                                    |

### Harness mode support

Set `supportsHarnessExecutionMode.openclaw` entries for `embedded` and `dedicated`
in the constructor. Each `HarnessExecutionModeSupport` is `{ supported: true }` or
`{ supported: false, reason?: string }`. Registration checks the shape and
requires `Object.freeze` on the support object, `openclaw` and both entries.

For Installation settings, keep `reason` to setting names and corrective actions.
OCC uses it in `openclaw.settingRefusals` and admission, with a standard fallback.

Installation reads combine this declaration with native-worker support and
provisioning requirements. A selected Sandbox still requires Dedicated execution.
Agent save, deployment, and provisioning writes check support before transforming
Configuration values. Provisioning status reads return stored work.
The Configuration resource supplies the input; OCC stores the validated result in
the Agent revision. OCC rejects a result that selects a different Harness.
Construct a new Driver after changing Installation settings.

### Methods

| Method                                                                                                                         | Requirement | Caller and behavior                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------ | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| <a id="method-cleanup"></a>`cleanup`                                                                                           | Required    | Stop or retire an Agent revision, or clean a Namespace when the revision is omitted.                                                                                                                                                                      |
| <a id="method-configure-agent"></a>`configureAgent`                                                                            | Optional    | Synchronously transform the resolved Harness's Configuration values. OCC validates and stores the result in the Agent revision. Original values apply by default.                                                                                         |
| <a id="method-validate-workspace-setup"></a>`validateWorkspaceSetup`                                                           | Optional    | Synchronously checks the projected configuration. Without it, Compute rejects initial workspace files in a Sandbox. Compute still checks storage and workload identity.                                                                                   |
| <a id="method-ensure-namespace"></a>`ensureNamespace`                                                                          | Optional    | Prepare the backend after baseline Namespace isolation through the OCC Namespace lifecycle.                                                                                                                                                               |
| <a id="method-provision-harness"></a>`provisionHarness`                                                                        | Optional    | Create a dedicated Harness and return its [resource identity](#sandbox-resource-identity). Required for a non-staged provider-owned Harness.                                                                                                              |
| <a id="method-provision-staged-harness"></a>`provisionStagedHarness`                                                           | Optional    | Provision an idle target. `prepareStagedHarness` prepares launch inputs after policy readiness; `activateStagedHarness` starts the Harness. All three are required for staged deployment.                                                                 |
| <a id="method-verify-retained-harness"></a>`verifyRetainedHarness`                                                             | Optional    | Read the retained Sandbox. Refuse a revision that `provisionHarness` would refuse after the stop. Reject unconfirmed absence.                                                                                                                             |
| <a id="method-harness-endpoint"></a>`harnessEndpoint`, <a id="method-harness-status"></a>`harnessStatus`                       | Optional    | Compute calls `harnessEndpoint` for the transport and `harnessStatus` to check startup. See [Sandbox-provided Harness transport](#harness-transport).                                                                                                     |
| <a id="method-withdraw-harness-exposure"></a>`withdrawHarnessExposure`                                                         | Optional    | Remove the temporary Harness status endpoint after the dedicated worker's workspace node enrolls.                                                                                                                                                         |
| <a id="method-harness-resource"></a>`harnessResource`                                                                          | Optional    | Derives the Sandbox reference without side effects.                                                                                                                                                                                                       |
| <a id="method-workspace-node-peer-labels"></a>`workspaceNodePeerLabels`                                                        | Optional    | Return exact Pod labels for this revision's workspace-node connection, or `undefined` before its Sandbox exists. Compute admits only those Pods and the serving revision's Pods during replacement.                                                       |
| <a id="method-read-sandbox-logs"></a>`readSandboxLogs`                                                                         | Optional    | Derive the Sandbox from the revision. Return at most `lines` raw lines at or after `sinceTime` and the number examined, using read-only access. OCC classifies and redacts each line. See [Agent logs](../../guides/topics/agent-logs.md#sandbox-source). |
| <a id="method-observe-harness"></a>`observeHarness`                                                                            | Optional    | Read provider lifecycle state for [Harness Sandbox status](#harness-sandbox-status).                                                                                                                                                                      |
| <a id="method-admit-network-policy"></a>`admitNetworkPolicy`                                                                   | Optional    | Admit additions; required for `networkPolicy` at startup.                                                                                                                                                                                                 |
| <a id="method-admit-repository-network-policy"></a>`admitRepositoryNetworkPolicy`                                              | Optional    | Synchronous, side-effect-free [admission](../sandbox-policies.md#repository-network-policy). Returns opaque defaults: inspected HTTPS, additive ENFORCE, default deny; omission refuses `[]`.                                                             |
| <a id="method-observe-network-policy"></a>`observeNetworkPolicy`, <a id="method-apply-network-policy"></a>`applyNetworkPolicy` | Optional    | Read provider state or apply the snapshot against the expected version. Declaring live policy support without both methods fails startup.                                                                                                                 |
| <a id="method-read-policy-recommendations"></a>`readPolicyRecommendations`                                                     | Optional    | Return provider suggestions for review.                                                                                                                                                                                                                   |

<a id="harness-transport"></a>

### Sandbox-provided Harness transport

For a provider-owned endpoint, Compute routes Gateway traffic through the [configured peer](kubernetes-compute/networking-and-isolation.md#networking). For Codex, Compute derives the native hook credential
directory from `harnessHome`. The Sandbox creates that owner-only directory
outside the Harness workspace and file-transfer roots. Compute validates the path
and owns the relay URL and authentication.

Compute calls `harnessStatus(context)` with the Agent transport token. The
Driver returns `serving` only after an authenticated handshake. It returns
`starting` while startup is pending, or `failed` with evidence of a startup
failure. Compute validates that evidence before it fails the revision. If the
provider does not answer, Compute reports a transient dependency failure.

For Codex, when the Driver supplies a provider endpoint and `harnessStatus`,
Compute checks status while the workspace node is pending and waits for
`serving` before it activates the revision.
For a dedicated OpenClaw worker, Compute checks status only before its node
enrolls. After enrollment, `withdrawHarnessExposure(context)` removes the
temporary status endpoint. The method resolves only after a read under the
controller's identity confirms removal. A missing response does not confirm removal.
Compute can also call this method for a serving or permanently failed revision.

The endpoint can select `codexPermissionProfile: ":danger-full-access"` when the
provider supplies the sandbox boundary. Kubernetes Compute projects the selection
to the Gateway. Without it, the Codex bridge keeps its configured sandbox behavior.

The endpoint can supply `tls.caBundle` with public PEM CA certificates for a WSS
origin. It accepts no private keys, client credentials, or source paths. Without a bundle, the Gateway uses system trust. Kubernetes Compute mounts one combined `NODE_EXTRA_CA_CERTS`
bundle read-only into the dedicated Agent Gateway. Certificate and hostname
verification remain enabled. Compute creates the revision's ConfigMap with
`immutable: true` before Gateway rollout and removes it after the revision
workloads terminate.
Changing its certificates requires a new revision.

### Harness Sandbox status

`observeHarness(context)` reads the provider's lifecycle record without contacting
the Harness endpoint. The Driver reports `running`, `starting`, `unknown`, or
`lost` with a reason code. For a provider-managed restart, it can report `starting` with
`HARNESS_RESTARTING`, the last exit code, and the restart count.

The [Harness status API](../api.md#get-namespacesnamespaceidagentsagentidharnessstatus)
requires Agent `read`. For an active Agent set to run with a dedicated Sandbox,
OCC returns the provider state for the selected revision. If the Sandbox
cannot be observed or no longer serves the revision, check the result below.

- `unobserved` if the Driver omits `observeHarness`.
- `observed` with `harness.state: unknown` if the provider read fails.
- `observed` with `harness.state: lost` and a reason code if the provider reports
  loss. OCC treats a missing or deleting Sandbox as lost only for the selected
  revision of an Agent set to run. Deploy a new revision to replace a lost Sandbox.

`occ agent get` and the Console's **Live serving** show this result.
[OpenShell Harness observation](openshell-sandbox/harness-providers.md#harness-observation)
describes how that provider maps its phases to these states.

### Containment facets

| Facet        | What the Driver enforces                                                           |
| ------------ | ---------------------------------------------------------------------------------- |
| `networking` | Connections only to approved destinations and peers.                               |
| `filesystem` | Approved image paths and Agent-owned workspace paths, with their read/write modes. |
| `process`    | Approved process identity, capabilities, and operating-system limits.              |

### Provisioning inputs

Use Compute's [context and launch requirements](../../../packages/contracts/src/drivers/sandbox/index.ts)
without changing identity, login mode or credentials.
`retainedDirectories` describes storage-independent paths and environment bindings.
`workspaceMounts` supplies approved PVC subpaths/modes; provider-owned storage
(`workspaceStorage: "provider"`) leaves it empty.

If `workspaceSetup` is present, read only the specified key of the Agent-owned
Secret in the same Namespace. Initialize the approved workspace and verify its
completion marker before starting the Harness. If OCC recorded completion but
the marker is missing or mismatched, refuse startup with
`SandboxWorkspaceSetupRefusedError` to preserve later edits. See the
[workspace setup sequence](../../flows/workspace-files.md#2-deployment-initializes-storage-before-execution).

For managed credentials, Compute provisions an idle Sandbox. The paired
[Credential Proxy](credential-proxy.md#interface) configures delivery for the
revision's admitted Sources. Compute waits for the applied policies and delivery
before starting the Harness. `credentialAttachments` remains required by the
launch interface for compatibility. Bundled Kubernetes Compute passes an empty
array, and OpenShell refuses nonempty attachments on the managed path.

For a new Box execution release, use the Worker callback under the
[staged startup write contract](credential-proxy.md#startup-write-dispatch).

### Sandbox resource identity

`SandboxResourceRef` retains `namespaceName`, `resourceName`, `agentId` and
`revisionId` across Pod replacement/removal.

[Managed OpenShell](kubernetes-openshell-compute.md) uses the authenticated Envoy
node route without Kubernetes namespace or Pod selectors for its Sandboxes.

### Optional network policy operations

`networkPolicy` declares `distinguishesExecutable`, `wildcards`, `portRanges`
and `live`. Set `distinguishesExecutable: true` only if the Driver can restrict
a grant by executable. Refuse unsupported selectors. Register
`{ scope: "agent", key: "sandbox-network-policy" }` for `{ additions }` using the
[shared definition contract](selection.md#configuration-definitions-and-discovery).
OCC resolves it before admission. Reject invalid settings with `ConfigurationValidationError`, field paths in
`error.details`, and no secret values.

`admitNetworkPolicy(additions, version, defaults?, scope?)` validates requested
constraints and returns a detached snapshot of Driver identity, version, defaults,
and additions. Provisioning uses this snapshot after startup defaults change.
With `scope.repositoryCredentials`, reject grants that bypass the Driver's
repository route with a `SandboxNetworkPolicyConflictError` naming the rule.
`scope.pluginArtifactConsumer: null` removes the declared Codex package-download
rules. OCC passes it for a Dedicated Codex Agent without an enabled plugin,
or with a managed Codex account (OAuth or PAT) and no hosted plugin requests.
Repository admission checks the same scope.

For an exact name delegated through a [wildcard ceiling](../settings/installation-network-policy-ceiling.md),
`scope.publicOnlyAdditions` lists each affected addition ID and port ranges.
Keep this list unchanged in the snapshot. Enforce public addresses only
on those ports or refuse admission.

OCC passes up to 256 verified `SandboxDeploymentNetworkGrant` entries in
`scope.deploymentGrants`. Each adds an HTTP constraint and a `bindingRef`
to a network grant. Every grant requires `binary`. Use `/**` for every
process. Reject a grant if the Driver cannot enforce its selector, method,
destination or path.

Return the complete grants unchanged in `snapshot.deploymentGrants`.
OCC rejects missing or expanded results. The revision saves the snapshot and
allowed requests. Enforce these grants without injecting credentials. Omit them
while idle and remove them with the binding. The SandboxPolicy API accepts
only [ordinary additions](../sandbox-policies.md#network-rules).

`observeNetworkPolicy(context, snapshot)` returns provider resource version,
policy version, load state, and whether the complete policy matches.
`applyNetworkPolicy(context, {snapshot, expectedProviderVersion, operationId})`
checks the provider version and supports retries with the same operation ID.
OCC confirms the change once the provider loads the matching snapshot.
Preserve static, default, and generated policy.

`readPolicyRecommendations(context, limit)` must honor `limit`. OCC currently
requests at most 32 suggestions. Return each suggestion's ID, grant, status,
and optional observation count. Reviewing a suggestion does not apply it, and
its observation count is not a count of denied requests.

A Driver that parses network decisions from its logs can return
`SandboxLogLine.decision`. OCC validates and redacts the result. See
[per-Agent policies](../sandbox-policies.md#denials-and-recommendations) for
denial events and the review workflow.

## IAM

OCC authorizes deployment and access to the bound credential sources.
Use the supplied Namespace, Agent revision, workload identity, and credential
references. Refuse provisioning if the Sandbox cannot enforce those bindings
or Compute's network and workspace isolation.

Keep Secret values out of configuration, revision metadata, logs, and provider
configuration. Deliver private workspace files only through the authenticated
setup call. Keep their contents out of arguments and environment variables.
See [authorization](../authorization.md) and [Harness execution](../harness-execution.md).

## Lifecycle

### Admission and lifecycle

Startup validates Sandbox facets. Namespace and workload removal share one cleanup operation. Drivers have no initializer or destructor.

Dedicated native OpenClaw requires `provisionHarness` and all three containment facets. Other dedicated Harnesses may use fewer facets or omit the Sandbox.

An optional positive `maintenanceIntervalMs` schedules active-revision checks and requires `provisionHarness`. During those checks, `existingHarnessOnly` requires the provider to report a missing Harness without recreating it.

```mermaid
sequenceDiagram
    participant O as OCC
    participant C as Compute
    participant S as Sandbox
    O->>C: Prepare Namespace
    C->>C: Establish isolation
    opt ensureNamespace supplied
        O->>S: ensureNamespace through registration adapter
    end
    O->>O: Resolve Harness
    opt configureAgent supplied
        O->>S: configureAgent
        S->>O: Return configuration
    end
    O->>O: Validate and freeze configuration
    O->>C: Prepare revision
    C->>C: Prepare gateway and workload resources
    alt Sandbox provisions the Harness
        C->>S: provisionHarness
        S->>C: Return Sandbox resource reference
    else Compute owns the Harness
        C->>C: Create Harness workload
    end
    C->>C: Verify revision and credential delivery readiness
    C->>C: Activate traffic
    opt Revision stop or retirement
        C->>C: Stop any Compute-owned workload
        C->>S: cleanup with revision
    end
    opt Namespace deletion after revision cleanup
        C->>S: cleanup without revision
        C->>C: Release Namespace after cleanup succeeds
    end
```

The revision stores the selected `sandboxDriverId`. Before routing traffic,
Compute checks that the workload's revision ID matches the requested revision.
Namespace setup, provisioning, and cleanup must be safe to repeat.
Run revision cleanup even when the Pod is already absent. The Sandbox removes
any workload it owns. Namespace cleanup follows revision cleanup.

- If the Driver cannot run this revision, throw
  [`SandboxRevisionUnsupportedError`](../../../packages/occ/src/errors.ts).
  The worker fails the deployment with the error code. The provider's message
  stays in controller diagnostics.
- If the provider rejects the controller's identity during Namespace setup or
  cleanup, throw `SandboxNamespaceRefusedError`. Compute marks the step as a
  permanent failure.
- During removal, a missing role is a permanent `SANDBOX_GATEWAY_UNAUTHORIZED`
  failure. The worker retries transient authentication failures within the
  attempt budget. Leave removal pending if the provider cannot confirm absence.

## Configuration

Sandbox selection is optional. When selecting one, set these fields under
`drivers.sandbox` in the Installation startup YAML:

| Setting         | Type   | Requirement | Value, default, and constraints                                                                                                        |
| --------------- | ------ | ----------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `id`            | string | Required    | Nonempty Driver identity. No default.                                                                                                  |
| `configuration` | object | Required    | Settings validated by the selected implementation. No default; use `{}` only if its schema permits it.                                 |
| `package`       | string | Optional    | Installed Driver package name. Omit for bundled OpenShell; see [package selection](selection.md#package-identity-and-factory-exports). |

OpenShell and Strands Box share the [network rule format](../sandbox-policies.md#network-rules)
under `configuration.policy.networkPolicies`. Restart the API and Worker after
changing startup settings.
See [configuration validation and discovery](selection.md#configuration-definitions-and-discovery).

Per-Agent network additions use the `sandbox-network-policy` configuration
contribution when the selected Driver declares network policy support. The
[SandboxPolicy resource](../sandbox-policies.md) owns those settings and their
application. Admission saves the policy used by a deployment; changing startup
defaults does not rewrite that saved policy. See [network policy operations](#optional-network-policy-operations)
for admission and live-update behavior.

Compute supplies [provisioning inputs](#provisioning-inputs), including workload
identity and credential references. Operators do not configure those method
inputs as Sandbox startup fields.

## Limits

- Sandbox selection is optional. Only dedicated execution with bundled Kubernetes Compute supports a Sandbox, including one from an installed package.
- Supported facets are `networking`, `filesystem`, and `process`. The Sandbox
  does not authorize commands or create a Sandbox for each tool invocation.
- Each Sandbox reports Harness status, including [Strands](strands-box.md). Compute activates traffic.

## Troubleshooting

| Symptom                                                 | Check                                                                                                       | Recovery and expected result                                                                                           |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Startup rejects the Sandbox                             | Check the Compute Driver. Authors must declare a nonempty `facets` list of distinct, supported values.      | For a Compute mismatch, select bundled Kubernetes Compute. For invalid facets, use a compatible or corrected package.  |
| Dedicated native OpenClaw deployment is refused         | Check for `provisionHarness` and all three containment facets.                                              | Select a Driver that meets both checks and supports the supplied workload identity, mounts, and credential references. |
| Cleanup retries after the Pod disappears                | Look up the provider resource using the revision's [Sandbox resource identity](#sandbox-resource-identity). | Confirm removal with a read authorized for that resource. Pod absence alone does not complete cleanup.                 |
| The temporary Harness status endpoint cannot be removed | Check whether the controller can still read the resource.                                                   | Restore access before retrying. See [OpenShell gateway recovery](openshell-sandbox.md#gateway-identity-and-removal).   |

## Implementations

- [OpenShell SandboxDriver](openshell-sandbox.md): bundled implementation
  with an `openshell` Backend and paired native Credential Proxy delivery.
- [Strands Box](strands-box.md) for dedicated Codex, with a stock launcher or container receiver.
- [Installed Sandbox packages](selection.md#select-the-installed-driver): operators
  can select a trusted registration in Installation YAML.

## Related

- [Kubernetes ComputeDriver](kubernetes-compute.md) and [Compute Sandbox coordination](compute.md#sandboxdriver-coordination)
- [OCC deployment admission](../../../packages/occ/src/agent-deployment-admission.ts) and [Kubernetes Compute caller](../../../apps/controller/src/drivers/compute/kubernetes/index.ts)
- [OpenShell verification guide](../../testing/openshell.md)
