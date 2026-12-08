# OpenShell SandboxDriver

Use [OpenShell v0.1.11](https://github.com/ai-openshell/openshell/releases/tag/v0.1.11) with [Kubernetes Compute](kubernetes-compute.md) and dedicated Codex or native OpenClaw. Embedded execution is unsupported. The [Credential Proxy](credential-proxy.md) delivers managed Sources. Revision Providers supply enrollment and Codex files. See [credential support](../credential-sources.md#implementation-status) and [qualification](#remaining-qualification-work).

For Namespace-owned Gateways, see [setup](openshell-sandbox/namespace-gateway.md).

## Ownership model

[Kubernetes Compute](kubernetes-compute.md) retains baseline isolation, storage,
routing, and the per-Agent Gateway. Sandbox owns:

- `supportsHarnessExecutionMode` declares OpenClaw support. Operator mode requires `kubernetes.userNamespaces: false` and at most one ServiceAccount in `gateway.operatorWorkspaceResources`; see [mode support](sandbox.md#harness-mode-support) and [managed-mode bootstrap](kubernetes-openshell-compute.md#lifecycle-and-retained-files).
- `configureAgent` pins either dedicated Harness’s main workspace to the Sandbox data mount before OCC saves the revision. Codex retains app-server containment policy.
- `validateWorkspaceSetup` admits initial files only for that workspace and one main Agent (or no roster). Compute checks storage and identity; Sandbox initializes the mount.
- In `operator` mode, `ensureNamespace` applies labels, workspace resources, and NetworkPolicies and owns the active Workspace. A [preprovisioned namespace](kubernetes-compute/preprovisioned-namespace.md) only verifies them.
- `provisionHarness` creates and returns a Sandbox with a [runtime Provider](openshell-sandbox/harness-providers.md#dedicated-runtime-providers), validating Codex routing. Codex exposes app-server; native OpenClaw connects outward to Gateway and may expose a failure endpoint until enrollment. [Workspace initialization](../../flows/workspace-files.md#2-deployment-initializes-storage-before-execution) precedes execution.
- `provisionStagedHarness` creates an idle Sandbox for managed credentials. After policy and Provider readiness, Compute installs launch inputs with `prepareStagedHarness`. `activateStagedHarness` passes current Provider placeholders via fresh `ExecSandbox`; the supervisor starts the Harness.
- OpenShell's controller creates and owns the Sandbox's Harness Pod.
- `cleanup` derives Sandbox identity on retirement, even without its Pod. Namespace cleanup verifies ownership and removes the Workspace and configured resources before Compute deletes the namespace.

Compute serves only ready workloads with matching revision routes. Workers provision and clean up by stored `sandboxDriverId`.

## OpenShell containment facets

[Containment facets](sandbox.md#containment-facets):

| Facet        | Current OpenShell behavior                                                                    |
| ------------ | --------------------------------------------------------------------------------------------- |
| `networking` | Binary-scoped OpenShell policies for Harness tool traffic, plus Kubernetes baseline policies. |
| `filesystem` | Approved PVC subpath mounts and OpenShell filesystem policy for read-only/read-write paths.   |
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
      integrationMode: legacy
      gateway:
        operatorNamespaceLabels:
          openshell.ai/openclaw-workspace: "true"
        operatorWorkspaceResources: []
        networkPolicyResources: []
      kubernetes:
        userNamespaces: false
        serviceAccount:
          mode: gatewayConfigured
        sandboxDataMount:
          subPath: workspace
          mountPath: /sandbox/enterprise
          readOnly: false
      policy:
        process:
          runAsUser: "1000"
          runAsGroup: "1000"
        networkPolicies:
          - name: source-control
            binaries:
              - path: /usr/bin/git
            endpoints:
              - host: github.com
                ports: [443]
                protocol: tcp
                tls: skip
```

Without `policy.filesystem`, read-only paths include `/bin`, `/usr`, `/lib`, `/proc`, `/dev/urandom`, `/etc`, `/var/log`, `/app`, and `/opt/devtools`. Writable paths include `/tmp`, `/dev/null`, the image workdir, approved mounts, and `/sandbox/.openclaw-runtime`.

An explicit policy replaces defaults; the Driver adds required mounts, the runtime root, and `/tmp`. Include `/opt/devtools` in `policy.filesystem.readOnly` for packaged native tools. Deploy a new revision to change an existing Sandbox’s launch policy.

Startup rejects unknown Kubernetes, policy, and Gateway readiness keys. Use quoted non-negative quantities in `kubernetes.agentResources`. Sizing uses `spec.template.resources`; operator mounts remain in `spec.template.driver_config`. Ephemeral-storage defaults are `256Mi` request and `1Gi` limit. Provider templates can override sizing; verify the rendered container resources. Legacy adoption and maintenance reject sizing in `driver_config`. Redeploy after upgrading. See [service-mode recovery](kubernetes-openshell-compute.md#lifecycle-and-retained-files).

In operator mode, `kubernetes.agentResourceOverrides` binds exact `namespaceId` and `agentId`
pairs. Set `cpu` or `memory` in `requests` and `limits`. Omitted keys inherit
`agentResources`. Startup rejects malformed IDs, duplicates, and requests above
limits. Check scheduling before redeploying. Adoption requires an exact spec.
Configure RuntimeClass in Kubernetes or OpenShell.

Set `policy.process.runAsUser` and `runAsGroup`. The pinned OpenShell runs
Sandbox processes as the workload identity, normally `10001:10001`.

The credential provider already configures TLS inspection for `api.openai.com`.
An uninspected rule for that host conflicts.

Use unique network policy names and nonempty executable paths (`workspace-node-enrollment` is reserved). Options: `enforcement: enforce|audit` and `access: read_only|read_write|full`. Omit `tls` for automatic TLS inspection (`tls: terminate` compiles identically; `tls: skip` bypasses inspection; the gateway rejects explicit `terminate`/`passthrough`). Endpoint `protocol` accepts `tcp`, `rest`, `websocket`, `graphql`, `sql` (lowercased), or omitted (`tcp` rejects `access`/`enforcement`; others require `access`; `sql` allows `audit` only; `json-rpc`/`mcp` are refused). `gatewayConfigured` is the only ServiceAccount mode and does not satisfy the per-Agent production requirement below.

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

Optional readiness observes an OCC-namespace Service/Pods; paired Gateways normally use Backend `endpoint`. Require positive `timeoutMs` and `pollIntervalMs` ≤ `2147483647` (default 1000). Development uses Harness readiness without `startupDelayMs`.

Install OpenShell separately. For Harness HTTP and WebSocket traffic, set
`enable_gateway_service_routing: true` under `gatewayConfig."openshell.gateway"`.

`integrationMode` selects `legacy` (default) or
[`service`](kubernetes-openshell-compute.md), independently of OpenShell's workspace mode. OCE rejects `gateway.workspaceMode`.

For legacy integration, configure the Gateway's Kubernetes driver with `workspaceMode: operator`, a
namespace selector matching `operatorNamespaceLabels`, and `allowed_pod_labels`
listing `openclaw.dev/*`, `app.kubernetes.io/name`, and
`app.kubernetes.io/managed-by`; otherwise deployment fails with
`SANDBOX_POD_LABELS_NOT_PERMITTED`. Workspace names match pre-provisioned namespaces: `oce-` plus a 15-character digest.

The [development profile](../../guides/deploy/local-kubernetes-development.md#start-the-openshell-fail-closed-profile) installs the Gateway in `oce-system` (Kubernetes) or `openshell-system` (Compose) and Agent Sandbox in `agent-sandbox-system`. The launcher renders `openshell-workspace` separately. The Driver applies these trusted resources before creating each Workspace without additional Helm releases.

Kubernetes-only installations enable Gateway TLS, mTLS and authentication; static inference requires opt-in. Compose permits unauthenticated Gateway access. Control-plane RPCs and Harness traffic share a port; NetworkPolicies cannot give Agent Gateways service-only authority. Use only owned disposable development clusters.

`gateway.operatorWorkspaceResources` accepts workspace ServiceAccount, Role, RoleBinding and NetworkPolicy manifests; `gateway.networkPolicyResources` accepts namespaced provider networking manifests. Operator `ensureNamespace` applies both server-side to the Compute-owned namespace with OCC ownership metadata; `preprovisionedNamespace` only compares. Startup rejects Secrets, NetworkPolicy ingress `_from` (use `from`), and fields the Kubernetes client drops or changes (misspelled selector keys, LimitRange `default`). Neither list permits OpenShell credentials or cluster-scoped objects.

`kubernetes.sandboxDataMount` must match exactly one approved dedicated Harness
workspace mount. It may not mount the PVC root or use `..`, and must mount
under `/sandbox/`. For native OpenClaw, the permission preparer creates that subpath
before Sandbox creation. After supervisor readiness, Sandbox initializes
[private workspace inputs](../../flows/workspace-files.md#2-deployment-initializes-storage-before-execution)
through private stdin; the Harness verifies completion at its effective path.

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

## Kubernetes and admission requirements

Keep tenant namespaces under restricted Pod Security Admission. OCE does not
create a RuntimeClass, select a node runtime, or configure PSA exemptions or API
server admission flags. The supported OpenShell workload, bootstrap, and supervisor
containers run non-root without added capabilities or privilege escalation.
Retain approved images, ServiceAccounts, namespace ownership, and default-deny
networking. A compatible node runtime and the qualification checks below remain
required; omitting runtime selection does not establish runtime compatibility.

### Gateway Kubernetes authority

Stock OpenShell v0.1.11 operator mode
[watches Sandboxes cluster-wide](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-driver-kubernetes/src/driver.rs#L5810-L5823).
Selectors filter discovery, not RBAC. Sandbox `list`/`watch` exposes Pod templates,
literal values and Secret references, without granting Secret payload access.

The [operator ClusterRole](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/deploy/helm/openshell/templates/clusterrole.yaml#L67-L126)
permits cluster-wide Sandbox and Pod mutations. The
[0.1.11 Workspace Role](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/deploy/helm/openshell-workspace/templates/role.yaml#L40-L58)
adds Pod create/delete/list/patch/watch and Service/NetworkPolicy create/get.
The 0.1.6 operator ClusterRole already granted these verbs cluster-wide.
Disabling sandbox updates, namespace labels and NetworkPolicies
do not limit Kubernetes permissions. OCE's legacy integration requires operator mode.

OCE controller/worker grants remain separate: Compute access, namespace-scoped
policy apply and Gateway readiness, without Sandbox custom-resource permission.
Do not grant wildcard tenant permissions.

Kubernetes Compute retains default-deny policies. In the development profile,
provider transport grants the Agent Gateway egress only to the configured
shared OpenShell peer and port and omits direct Harness ingress. Broad namespace
allows can bypass this boundary. Production must instead select the separate
service port required by the qualification contract below.

Compute passes `provider-fenced-v1` to the provider Harness template; retain it
on the Pod. This profile admits no Compute DNS, model or authentication egress;
OpenShell's workload fence governs those decisions. The policy proxy opens node connections from
OpenShell supervisor Pods, which carry no `openclaw.dev` labels; on one cluster,
each Agent Gateway admits only its own Sandbox's supervisor
(`openshell.ai/sandbox-id`). The OpenShell Gateway also needs
scoped DNS/API policies. Redeploy an existing Agent to apply the profile
and this scoping. See the
[network profile reference](kubernetes-compute/networking-and-isolation.md#explicit-network-profiles).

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

OpenShell mounts `/sandbox/.openclaw-runtime` from an Agent revision's separate PVC subpath,
never the PVC root. Persistent categories use separate subpaths below
`/sandbox/.openclaw-mounts`. Exact mount paths, including
`OPENCLAW_NODE_STATE_DIR`, use a process-created `state` child so atomic writes
avoid symlinks and permission changes on root-owned mounts. PVC quota limits
runtime storage; Agent deletion removes it.

Before opening node state, the Codex Harness and dedicated OpenClaw worker set
their process-owned state root to `0700`, clearing inherited setgid bits. Shared
workspace directories keep their permissions. OpenClaw prepares its private
children, including a `control` directory retained after a failed setup.

The supervisor probes the image's `/tmp`; native OpenClaw uses its runtime-home
`tmp` child without changing supervisor directory permissions. Codex's container has
a `1Gi` ephemeral-storage limit. Operator-mode native provisioning privatizes writable PVC
subpaths, keeping retained entries, in a restricted per-revision Deployment;
ownership/mode checks, foreground deletion and writer termination
precede Sandbox creation. It needs `kubernetes.userNamespaces: false`,
at most one `gateway.operatorWorkspaceResources` ServiceAccount and the pinned
Gateway's default identity, without UID/GID overrides; Agent save refuses
dedicated OpenClaw otherwise. Ordinary Kubernetes Compute may use `/home/node`
and `/tmp` `emptyDir` volumes limited to `1Gi` and `64Mi`.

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

Inspected workspace-node traffic has a separate destination trust requirement.
The OpenShell supervisor verifies the upstream OCE Gateway certificate. Its
issuing CA must be in the public `ca.crt` bundle of the ConfigMap selected by
the OpenShell chart's `supervisor.network.additionalCaConfigMapName`. Supplying
the CA only to the workload does not configure the supervisor. Keep TLS
inspection and certificate verification enabled.

The Kubernetes-only `occ dev up` workflow configures this trust from its private
routing CA before it returns ready. For an operator-managed installation,
configure the [pinned chart's additional destination CAs](https://github.com/ai-openshell/openshell/blob/v0.1.11/deploy/helm/openshell/README.md#additional-destination-cas).
After changing the bundle, restart the OpenShell Gateway and redeploy affected
Agents so their supervisors receive it. Do not put private keys in the bundle.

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
