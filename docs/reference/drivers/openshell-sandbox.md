# OpenShell Sandbox Driver

Use [OpenShell v0.1.11](https://github.com/ai-openshell/openshell/releases/tag/v0.1.11) with [Kubernetes Compute](kubernetes-compute.md) and dedicated Codex or native OpenClaw. Embedded execution is unsupported. The [Credential Proxy](credential-proxy.md) delivers managed Sources. Revision Providers supply enrollment and Codex files. See [credential support](../credential-sources.md#implementation-status) and [qualification](#remaining-qualification-work).

OpenShell owns the Harness and persistent storage. OCE owns the Agent Gateway and revision activation.

## Ownership model

[Kubernetes Compute](kubernetes-compute.md) retains baseline isolation, storage,
routing, and the per-Agent Gateway. Sandbox owns:

- `configureAgent` pins either dedicated Harness’s main workspace to the Sandbox data mount before OCC saves the revision. Codex retains app-server containment policy.
- `validateWorkspaceSetup` admits initial files only for that workspace and one main Agent (or no roster). Compute checks storage and identity; Sandbox initializes the mount.
- `provisionHarness` creates and returns a Sandbox with a [runtime Provider](openshell-sandbox/harness-providers.md#dedicated-runtime-providers), validating Codex routing. Codex exposes app-server; native OpenClaw connects outward to Gateway and may expose a failure endpoint until enrollment. [Workspace initialization](../../flows/workspace-files.md#2-deployment-initializes-storage-before-execution) precedes execution.
- `provisionStagedHarness` creates an idle Sandbox for managed credentials. After policy and Provider readiness, Compute installs launch inputs with `prepareStagedHarness`. `activateStagedHarness` passes current Provider placeholders via fresh `ExecSandbox`; the supervisor starts the Harness.
- OpenShell's controller creates and owns the Sandbox's Harness Pod.
- Stop and retirement retain the Sandbox and its workspace. Final Agent deletion removes both through OpenShell. Namespace cleanup verifies ownership before deleting the logical Workspace.

Compute serves only ready workloads with matching revision routes. Workers provision and clean up by stored `sandboxDriverId`.

## OpenShell containment facets

[Containment facets](sandbox.md#containment-facets):

| Facet        | Current OpenShell behavior                                                                    |
| ------------ | --------------------------------------------------------------------------------------------- |
| `networking` | Binary-scoped OpenShell policies for Harness tool traffic, plus Kubernetes baseline policies. |
| `filesystem` | OpenShell-owned storage and filesystem policy for read-only/read-write paths.                 |
| `process`    | OpenShell runs the workload with the UID and GID selected by its driver.                      |

`policy.landlockCompatibility` must be omitted or `hard_requirement`. Other values
fail startup. Hosts lacking required Landlock operations fail launch.

`exec` runs inside the Harness sandbox. An `exec` facet, command authorization
and per-tool sandboxes are deferred.

## Configuration

Select `drivers.sandbox` with Kubernetes Compute. The [`openshell` Backend](../backends.md#openshell-gateway)
must list the Sandbox ID. Configure the Gateway service connection and WSS CA
(`rootCertificatePath`) on that Backend. For managed Sources, select the
[OpenShell Credential Proxy](selection.md#select-a-credential-proxy).

```yaml
drivers:
  compute:
    id: compute-kubernetes
    configuration:
      # See kubernetes-compute.md.

  sandbox:
    id: openshell-sandbox
    configuration:
      gateway: {}
      kubernetes:
        userNamespaces: false
        serviceAccount:
          mode: gatewayConfigured
        sandboxDataMount:
          subPath: workspace
          mountPath: /sandbox/oce/workspace
          readOnly: false
      policy:
        filesystem:
          readWrite: [/sandbox]
        process:
          runAsUser: "1000"
          runAsGroup: "1000"
        networkPolicies: []
```

The default OpenShell filesystem policy lets both Codex and OpenClaw read
and execute files throughout `/opt`. The runtime image keeps Yarn root-owned
at `/opt/yarn-v<version>` and optional tools under `/opt/devtools`.

**Keep secrets outside `/opt` in custom images and mounts.** The read grant
adds no write permissions. Managed OpenShell keeps its existing write grant
for `/opt/oce/managed`, including the Harness home at `/opt/oce/managed/private/home`.
Workers share the Harness user's access to that directory.

An explicit `policy.filesystem` replaces the defaults. Include `/sandbox` in
`readWrite` and the required tool directories in `readOnly`. A symlink on
`PATH` does not grant access to its target. A retained managed Sandbox has
a fixed filesystem policy. Changing it requires a new Sandbox.

Use quoted non-negative quantities in `kubernetes.agentResources`. Sizing uses
`spec.template.resources`. The ephemeral-storage defaults are a `256Mi` request
and a `1Gi` limit. Provider templates can override sizing; verify the rendered
container resources. Per-Agent overrides are unsupported. Configure RuntimeClass
in Kubernetes or OpenShell.

Set `policy.process.runAsUser` and `runAsGroup`. The pinned OpenShell runs
Sandbox processes as the workload identity, normally `10001:10001`.

The credential provider already configures TLS inspection for `api.openai.com`.
An uninspected rule for that host conflicts.

Use unique [network rule](../sandbox-policies.md#network-rules) names.
`workspace-node-enrollment` is reserved. To restrict a rule to particular
executables, set `binaries` to a nonempty list of paths or patterns.
OpenShell matches an executable and its ancestors. Omitting `binaries`
grants access to every process in the Sandbox.

Use DNS names, supported patterns or canonical IPv4 addresses for ordinary access.
OpenShell rejects gateway aliases, noncanonical numeric addresses and
wildcards that can match IP literals or gateway aliases. Inspected port 443
alone does not guarantee HTTPS. OpenShell can [inject a credential on a matching plaintext request](credential-proxy.md#limits).

Supply the [cluster exclusions](kubernetes-compute/configuration.md#network).
OpenShell checks resolved addresses against the ranges OCC generates for
each endpoint. It rejects overlapping rules that require different address
ranges for the same hostname and port, even for different executables.
Use separate ports or remove the overlap. See [wildcard delegation](../settings/installation-network-policy-ceiling.md).

OpenShell excludes the [IETF-reserved IPv6 blocks](https://www.iana.org/assignments/ipv6-address-space)
`::/8` and `100::/8`, including IPv4-mapped aliases and translation addresses.
The generated address ranges count toward the
[262,144-byte limit on a serialized OpenShell policy](https://github.com/ai-openshell/openshell/blob/v0.1.11/crates/openshell-policy/src/lib.rs#L2628-L2663).
Deployment checks the combined network rules, including managed and anonymous
requests, before queuing the revision. If admission rejects an oversized
policy, reduce the destinations, port ranges or repository grants. Keep
the cluster exclusions intact.

- Omit `tls` for automatic TLS inspection. `tls: terminate` compiles identically.
  `tls: skip` bypasses inspection. The gateway rejects explicit `terminate`
  and `passthrough` values on the wire.
- Omit `protocol` or use `tcp`, `rest`, `websocket`, `graphql` or `sql`.
  OpenShell uses lowercase names. `tcp` rejects `access` and `enforcement`.
  The other named protocols require `access` (`read_only`, `read_write` or
  `full`). Use `enforcement: enforce` or `audit`. SQL supports only `audit`.

`gatewayConfigured` is the only ServiceAccount mode. It does not satisfy the
per-Agent production requirement below.

### Public Git reads

New revisions allow [public GitHub reads](../repository-credentials/public-git-reads.md)
even with `networkPolicies: []`. Remove overlaps before saving or deploying,
or disable optional rules with [`sandboxNetworkPolicyDefaults: []`](../repository-credentials/public-git-reads.md#select-the-default).
Before downgrading, retire affected revisions, restore nonempty `networkPolicies`
and remove `sandboxNetworkPolicyDefaults`.

### Codex Plugin artifact rules

List [approved artifact rules](../../snippets/openshell-quickstart/plugin-network-policy.yaml)
in `policy.codexArtifactRuleNames`, for example
`codexArtifactRuleNames: [codex-plugin-artifacts]`. Each name must identify
exactly one `policy.networkPolicies` rule.

Use bundled Codex executable paths, exact DNS hosts, port 443,
`protocol: rest`, `enforcement: enforce`, and `access: read_only`.
Omit `tls` for verified REST TLS inspection. Admission rejects explicit TLS
modes, wildcards, IP addresses, GitHub repository hosts, reserved names,
credential fields, and Provider fields.

OpenShell removes the declared artifact rules for a Dedicated Codex Agent
with no enabled Plugin. With a managed Codex account (OAuth or PAT), OpenShell
keeps these rules only when OCC admits [hosted plugin requests](codex-plugin.md#hosted-plugin-requests).
Each listed executable can download packages without the model credential.
Other network defaults retain their scope.

<a id="github-actions-download-egress"></a>

### Integration deployment grants

OpenShell renders [deployment grants](sandbox.md#optional-network-policy-operations)
as inspected HTTP rules without credentials. Idle and withdrawn bindings have no rules.
Baseline or Agent overlaps fail admission. `policy.deploymentNetworkGrants: false`
disables new download admission; recovery retains authorized saved grants.
[GitHub eligibility](../repository-credentials/access-levels.md#github-actions-download-egress).

### Gateway readiness and workspace

Install OpenShell separately and configure its Gateway for
[managed execution](kubernetes-openshell-compute.md#configure-managed-execution).
OCE rejects `integrationMode`, operator Workspace manifests, Namespace Gateway
resources and explicit PVC selection. The Workspace name is the canonical OCE
Kubernetes Namespace name: `oce-` plus a 15-character digest. OpenShell creates
the Harness in a separate namespace.

Install OpenShell separately. For Harness HTTP and WebSocket traffic, set
`enable_gateway_service_routing: true` under `gatewayConfig."openshell.gateway"`.

Set `kubernetes.sandboxDataMount.mountPath` to `/sandbox/oce/workspace`. After
supervisor readiness, Sandbox initializes
[private workspace inputs](../../flows/workspace-files.md#2-deployment-initializes-storage-before-execution)
through private stdin. The Harness verifies completion at its effective path.

For dedicated Codex, OpenShell's `configureAgent` hook removes
`appServer.networkProxy` and adds this before OCC validates and saves the Agent revision:

```json
{
  "plugins": {
    "entries": {
      "codex": {
        "enabled": true,
        "config": {
          "appServer": {
            "sandbox": "danger-full-access",
            "approvalsReviewer": "user"
          }
        }
      }
    }
  }
}
```

<a id="codex-permission-profile"></a>

Codex requires `danger-full-access` mode, the `:danger-full-access` profile,
and `user` review. Readiness refusal produces
`RUNTIME_CODEX_PERMISSION_POLICY_INCOMPATIBLE` with fixed
[worker diagnostic categories](../../guides/topics/agent-troubleshoot.md#codex-refuses-the-required-permission-profile).
The [read limits](../../flows/openshell-sandbox-provisioning.md) distinguish
`RUNTIME_CODEX_REQUIREMENTS_TOO_LARGE` from incomplete evidence.
OpenShell isolates all login modes and blocks restricted profiles' nested bubblewrap
namespaces. The Gateway rejects constrained threads.

Native OpenClaw disables inner isolation. Its hook sets `agents.defaults.workspace`
and any `agents.entries.main.workspace` to `sandboxDataMount.mountPath` for the Gateway,
file transfer, and node. Admission requires `main` as the default Agent. Native workers
use separate workspaces and share the Sandbox user, filesystem, process, and network.
OpenShell isolates Agent revisions from other workloads. Sessions within one Agent
share that boundary. Kubernetes defaults to eight native workers;
`runtime.nativeOpenClawSessionCapacity` accepts `1` through `1024`. Stopping a
session releases its slot; idle workers are not retired automatically.

With managed repository access, OpenShell inspects the node's Gateway route. A
native worker uploads Workspace file content on the reconciliation route. On that
route only, OCC sets `allow_uninspected_credentials`, so OpenShell does not scan
the request body for credential placeholders. A file that contains
`openshell:resolve:env:` as text uploads unchanged. OpenShell resolves no
placeholder in that body.

## Kubernetes and admission requirements

Keep tenant namespaces under restricted Pod Security Admission. OCE does not
create a RuntimeClass, select a node runtime, or configure PSA exemptions or API
server admission flags. The supported OpenShell workload, bootstrap, and supervisor
containers run non-root without added capabilities or privilege escalation.
Retain approved images, ServiceAccounts, namespace ownership, and default-deny
networking. A compatible node runtime and the qualification checks below remain
required; omitting runtime selection does not establish runtime compatibility.

### Gateway Kubernetes authority

In Kubernetes installations, scope OCE API and worker workload permissions to
the OCE tenant namespace. Do not grant them workload access to the OpenShell-managed
Harness namespace. The [local Compose profile](../../guides/deploy/local-kubernetes-development.md)
retains the disposable cluster's administrator kubeconfig, but still manages the
Harness only through the OpenShell API.
Grant the exact Harness namespace's supervisor Pods access to the OpenShell
Gateway and private Envoy listener as described in
[managed execution](kubernetes-openshell-compute.md#configure-managed-execution).
Keep default-deny networking. A TCP grant to the shared Gateway port does not
by itself restrict which RPCs a client can call.

## Qualification contract

### Workload identity

OpenShell cannot preserve an Agent ServiceAccount and projected token. Dedicated
Agents need Compute's `servicePrincipalCredentials.mode: disabled` or a compatible
Sandbox Driver. Deployment admission rejects projected identity; saving a
credential-source binding does not validate it. OpenShell may use its
gateway-configured infrastructure ServiceAccount; supervisor credentials must
remain inaccessible to the Agent.

Kubernetes ServiceAccount tokens cannot identify an OCE Agent across cluster
trust domains. Future exchange must scope evidence to its ServicePrincipal and
Agent revision; Gateway and Harness authenticate separately. See
[authorization](../authorization.md#principals).

### Writable runtime state

OpenShell supplies the writable `/sandbox` volume. The Harness uses logical
retained directories for workspace files, node state and sessions. OCE does
not mount a tenant PVC into the Harness. The OpenClaw worker rejects a group-
or world-writable `/sandbox` without the sticky bit. See
[lifecycle and retained files](kubernetes-openshell-compute.md#lifecycle-and-retained-files).

### Remaining qualification work

OpenShell's optional [supervisor application listener](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/docs/how-it-works/gateways/configuration.mdx#supervisor-application-listener)
serves HTTP and WebSocket traffic on a separate port. OCE still needs routing to
the owning supervisor and application authentication. Verify a real model turn
there, deny management RPCs from Agent Gateways, and reserve control-plane
access for authenticated Sandbox and Credential Proxy callers.

OpenShell gateway authentication must bind each trusted control-plane caller to
the requested Sandbox or Pod identity. Provider-managed files require real
Kubernetes proof of their lifecycle, limits, direct-open behavior, and failures.
The proxy-mediated workspace-node enrollment above requires an exact k3d proof.
Missing admission, node enrollment, or gateway guarantees must fail the Agent revision
instead of launching a weakened Harness.

## Sandbox log reads

`readSandboxLogs` calls only `GetSandboxLogs`. The OCC gateway identity needs
the `sandbox:read` scope and Workspace role `user`. OpenShell `NOT_FOUND`
becomes `RUNTIME_LOGS_SANDBOX_NOT_FOUND`. See
[Agent logs](../../guides/topics/agent-logs.md#sandbox-source).

## Troubleshooting

- Startup requires bundled Kubernetes Compute and an OpenShell Backend. Configure
  the Gateway endpoint on the Backend.
- If managed delivery fails, check that the selected TokenService owns the
  Source and that the paired Proxy can reach the Sandbox. Verify the
  [Source and delivery status](../credential-sources.md#retry-credential-delivery).
- For an unavailable Gateway, check Service and Pod readiness.
- For `SANDBOX_HARNESS_UNSUPPORTED`, select dedicated Codex or OpenClaw.
- `OpenShell refused <method>: ... limit of durable request admissions ...`
  reports `SANDBOX_ADMISSION_LIMIT_REACHED`. Raise the
  [configured limit](../../guides/deploy/eks-openshell-setup.md#openshell-gateway-admission-limit)
  or, since no API resets unresolved records, inspect the Gateway database, then redeploy.
  Other `RESOURCE_EXHAUSTED` errors retry.
- `OpenShell dedicated Harness exposure requires one literal APP_TOKEN_SHA verifier.`
  Malformed deployment or raw app-server token.
- `Codex plugin preparation failed before native WebSocket startup.`
  Verify plugin availability for the bound Codex account and connect its app.
  Correct the selection or access, then redeploy.
  See [plugin installation](openshell-sandbox/harness-providers.md#codex-plugin-installation).
- `Provider environment is unavailable or changed during preparation` with no
  Codex app-server: verify Unix write access to `/sandbox/.openclaw-runtime/home/.codex`
  and exclude PVC mounts below `/sandbox/.openclaw-runtime`. Landlock grants
  cannot override image ownership.

### Private CAs for Gateway peers

For inspected workspace-node traffic, configure supervisor trust with the OCE
Gateway CA's public `ca.crt` ConfigMap through
`supervisor.network.additionalCaConfigMapName`; workload trust alone is insufficient.
Keep TLS inspection and certificate verification enabled.

Kubernetes-only `occ dev up` configures this trust before returning ready.
Operators configure [additional destination CAs](https://github.com/ai-openshell/openshell/blob/v0.1.11/deploy/helm/openshell/README.md#additional-destination-cas).
After bundle changes, restart the OpenShell Gateway and redeploy affected Agents.
Never include private keys.

If both `pkiInitJob.enabled` and `certManager.enabled` are false and the Gateway container does not trust the issuing CA, set:

```yaml
server:
  extraEnv:
    - name: OPENSHELL_PEER_TLS_CA_FILE
      value: /etc/openshell-tls/server/ca.crt
```

Include the public `ca.crt` in the Secret named by `server.tls.certSecretName`. Middleware uses `tls_ca_cert_path` separately.

### Gateway identity and removal

During stop, deletion, or credential withdrawal, check `sandbox-gateway-identity`
for `SANDBOX_GATEWAY_UNAUTHORIZED`. Missing Workspace roles fail immediately.
Restore the role or redeploy an externally removed Workspace. For authentication
failures, check the controller token file and Gateway signing-key refresh.
Workers retry transient failures within their attempt budget.

OpenShell can hide resources with `NOT_FOUND`. To confirm absence, the Driver
reads the Workspace as the controller and rereads the resource. A delete that
returns `NOT_FOUND` immediately after a successful read raises
`SANDBOX_DELETION_UNCONFIRMED`. The exposure sweep logs
`worker.harness-exposure-withdrawal-unconfirmed` and retries.

During Namespace setup or cleanup, the lifecycle adapter treats
`SandboxNamespaceRefusedError` (`PERMISSION_DENIED` or `UNAUTHENTICATED`) as
permanent. The worker records the setup refusal code. Restore gateway identity
and Workspace access before retrying. Diagnostics include the method, gRPC
status and validation category, and omit provider text and request values.

### CreateSandbox and UpdateConfig admission failures

For `CreateSandbox` and `UpdateConfig`, `worker.completed` reports `grpcStatus` and
`validationCategory` without resource names or supplier text.

- **3, `POLICY_SAFETY` / `POLICY_MIDDLEWARE_VALIDATION`**: Permanent policy refusal (`SANDBOX_POLICY_REJECTED` on create, `SANDBOX_POLICY_PROVIDER_FAILED` on live apply), not retried. Correct the rejected Sandbox policy before deploying or applying again.
- **9, `CALLER_DRIVER_CONFIG_DISABLED`** — Legacy mounts require `allow_driver_config`.
- **9, `PVC_ADMISSION_LABELS`**: Check admission labels on the namespaced PersistentVolumeClaim.
- **9, `CLASS_ADMISSION_LABELS`**: Check RuntimeClass or PriorityClass admission labels. For either refusal, use an approved resource or obtain owner approval before relabeling.
- **13, `RESOURCE_METADATA_FORBIDDEN`**: Kubernetes denied a metadata read (HTTP 403). Verify the Gateway ServiceAccount's read permission for the claim or cluster-scoped class.
- **`UNKNOWN`**: The status alone does not identify the cause. Inspect the request configuration and Gateway diagnostics.

See [Sandbox startup refusal codes](openshell-sandbox/harness-providers.md#sandbox-startup-refusals).

## Related documentation

- [Development and production deployment](../../guides/deploy.md)

- [OpenShell testing](../../testing/openshell.md)
- [OpenShell Sandbox provisioning flow](../../flows/openshell-sandbox-provisioning.md)
- [OpenShell Harness providers and exposure](openshell-sandbox/harness-providers.md)
- [SandboxDriver contract](sandbox.md) and [Credential Proxy](credential-proxy.md)
- [ComputeDriver contract](compute.md)
- [Kubernetes ComputeDriver](kubernetes-compute.md)
- [Configuration reference](../settings.md)
