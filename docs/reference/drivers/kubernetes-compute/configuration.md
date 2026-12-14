# Kubernetes Compute configuration

**Contents**

- [Authentication](#authentication)
- [Images and resources](#images-and-resources)
- [Network](#network)
- [Workload identity](#workload-identity)
- [Runtime](#runtime)
- [Private routing](#private-routing)
- [Guarded stock Box tenant](#guarded-stock-box-tenant)
- [Experimental execution cluster](#experimental-execution-cluster)
- [Example](#example)

Set these fields under `drivers.compute.configuration` in the Installation
startup YAML, except [routing](#private-routing) when Helm runs OCC. Both API and worker load the file at `OCC_CONFIG_PATH`; restart
both after changes. The [schema and validator](../../../../apps/controller/src/drivers/compute/kubernetes/index.ts)
reject unknown fields and invalid combinations before provisioning.
[Selection fields](../compute.md#configuration) are shared with other Drivers.

Required rows have no default. Requirements inside an optional object apply
when that object is supplied; conditional requirements appear in the last column.
See the [implementation limits](../kubernetes-compute.md#limits) before deployment.

## Authentication

| Setting                         | Type   | Requirement | Value, default, and constraints                                                                                |
| ------------------------------- | ------ | ----------- | -------------------------------------------------------------------------------------------------------------- |
| `authentication.mode`           | string | Required    | `inCluster` uses the controller ServiceAccount and cluster CA; `kubeconfig` uses an explicit file and context. |
| `authentication.kubeconfigPath` | string | Optional    | Required with `kubeconfig`; no ambient-file fallback.                                                          |
| `authentication.context`        | string | Optional    | Required with `kubeconfig`; no current-context fallback.                                                       |

Kubernetes API certificates must be verified in either mode. Credentials remain
in the controller's ServiceAccount or protected kubeconfig, not inline YAML values.

## Images and resources

| Setting                                 | Type       | Requirement | Value, default, and constraints                                                                                         |
| --------------------------------------- | ---------- | ----------- | ----------------------------------------------------------------------------------------------------------------------- |
| `images.gateway`, `images.agent`        | string     | Required    | Approved image references with lowercase repository paths.                                                              |
| `images.requireImmutableDigest`         | boolean    | Required    | Must be `true` in production, requiring lowercase `@sha256:` digests.                                                   |
| `resources.gateway`, `resources.agent`  | object     | Required    | Each has `requests` and `limits`, both with non-negative `cpu` and `memory` quantity strings. Requests must fit limits. |
| `resources.namespace.quota`             | string map | Required    | Nonempty Kubernetes resource quota; non-negative quantity strings.                                                      |
| `resources.namespace.containerDefaults` | object     | Required    | Namespace default `requests` and `limits`, each with non-negative `cpu` and `memory` quantities.                        |

Quotas and defaults cover both roles in a shared tenant namespace; the two-cluster
profile applies them to each physical target. Quote quantities such as `cpu: "4"`.
The [installation profiles](../../../guides/deploy/installation-profiles.md) explain
the measured memory defaults. Invalid resource pairs, quotas, and selector labels
fail before resource creation.

Size `pods` by the Agents in one tenant namespace. An embedded OpenClaw Agent
uses one Pod and a dedicated Codex Agent two; with a Strands Box Sandbox, a
dedicated Agent uses two, and with an OpenShell Sandbox three, plus one
short-lived workspace preparation Pod while a native OpenClaw Agent deploys.
The example `"20"` fits six OpenShell Agents with one deploy in flight.

Object-count quotas, such as `pods`, `services`, and `count/deployments.apps`,
must satisfy Kubernetes integer precision. Use whole counts such as `"4"`;
quantity suffixes that represent a whole count, such as `"1000m"` or `"1.5Ki"`,
remain valid. Fractional CPU and storage quotas retain their existing rules.
Previously accepted counted quotas that Kubernetes refuses now stop API and
worker startup with a diagnostic naming `resources.namespace.quota` and the
resource. Correct that entry before restarting either process.

## Network

A peer object has required `namespace` and `podLabels` fields. Use exact workload
selectors; see [networking and isolation](networking-and-isolation.md#networking)
for label constraints, egress rules, and source-address verification.

| Setting                                | Type         | Requirement | Value, default, and constraints                                                                                                            |
| -------------------------------------- | ------------ | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `network.dns`                          | peer         | Required    | Cluster DNS namespace and Pod labels.                                                                                                      |
| `network.gatewayPort`                  | integer      | Required    | `1`–`65535`; cannot use runtime-status port `18791`. Sandbox routing also reserves the next port.                                          |
| `network.gatewayTrustedProxyCidrs`     | string array | Required    | Nonempty proxy socket-source CIDRs; all-source ranges are rejected.                                                                        |
| `network.gatewayClients`               | peer array   | Optional    | Nonempty without `gatewayRouting`; must be omitted with private routing.                                                                   |
| `network.pluginStatusProxySourceCidrs` | string array | Optional    | API-server Pod-proxy sources, preferably `/32` or `/128`. Omission adds no diagnostics ingress.                                            |
| `network.repositoryCredentials`        | object       | Optional    | Broker peer plus `port` (`1`–`65535`). Omission adds no broker peer rule.                                                                  |
| `network.publicGithubRead`             | object       | Optional    | Reader peer plus IPv4 ClusterIP `address`; single-cluster only. No reader rule by default.                                                 |
| `network.providerHarness`              | object       | Optional    | Revision-specific `namespace` route for the same cluster, or a fixed peer with an IP address. A port is required. No route set by default. |

For a same-cluster, revision-specific Harness Pod, set `mode: namespace` and
`port` (`1`–`65535`). For a fixed peer, set `namespace`, `podLabels`, IP
`address`, and `port`. The mode defaults to `fixed` for that peer. The ClusterIP bridge
is limited to the documented local OpenShell profile. See
[provider routing](networking-and-isolation.md#networking) and the [Strands Box configuration](../strands-box.md#configure-the-sandbox-without-credential-proxy).

## Workload identity

| Setting                                         | Type    | Requirement | Value, default, and constraints                                                                                   |
| ----------------------------------------------- | ------- | ----------- | ----------------------------------------------------------------------------------------------------------------- |
| `servicePrincipalCredentials.mode`              | string  | Required    | `disabled` or `projectedServiceAccountToken`. Production requires projection unless a Sandbox Driver is selected. |
| `servicePrincipalCredentials.audience`          | string  | Optional    | Required nonempty audience when projecting a token; no default.                                                   |
| `servicePrincipalCredentials.expirationSeconds` | integer | Optional    | Required with projection; `600`–`86400` seconds, no default.                                                      |

## Runtime

`runtime` is optional in the schema, but required for production workloads.
Omission selects the verification runtime. Storage requirements are defined in
[storage and credentials](storage-and-credentials.md).

| Setting                                 | Type         | Requirement | Value, default, and constraints                                                                                                                                                                                                    |
| --------------------------------------- | ------------ | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runtime.transportSecretPrefix`         | string       | Required    | Must form a DNS-safe Secret name with `-` and a 12-character suffix.                                                                                                                                                               |
| `runtime.gatewayStorageClassName`       | string       | Required    | DNS-safe StorageClass name for private RWO Gateway disks with filesystem locking and durability.                                                                                                                                   |
| `runtime.gatewayStorageSizeGiB`         | integer      | Optional    | `1`–`65536` GiB, default `10`. Choose before creating claims and keep fixed until they are removed; see [Gateway storage](storage-and-credentials.md#gateway-storage) and [Gateway session retention](#gateway-session-retention). |
| `runtime.nodeSelector`                  | string map   | Optional    | Compute-owned Harness and embedded Pod placement. Omission adds no selector. OpenShell does not forward it.                                                                                                                        |
| `runtime.gatewayNodeSelector`           | string map   | Optional    | Required for dedicated real Gateways, including their state initializer. Use separate trusted and tenant node pools.                                                                                                               |
| `runtime.nativeOpenClawSessionCapacity` | integer      | Optional    | `1`–`1024`, default `8` retained native session workers per AgentRevision Sandbox.                                                                                                                                                 |
| `runtime.codexSeccompProfile`           | string       | Optional    | Relative localhost profile installed on every eligible node. Omission uses `RuntimeDefault`.                                                                                                                                       |
| `runtime.modelProvider`                 | object       | Optional    | Default OpenAI-compatible provider for new revisions. Requires `protocol` and `baseUrl`; see [model providers](model-provider.md).                                                                                                 |
| `runtime.channelEgress`                 | object       | Optional    | Managed fleet, listener range, reserved OCC and inspection ports, exclusions, installed `upstreamProxies`, and optional `proxyTrust`. See [channel egress](channel-egress.md#upstream-proxy-configuration).                        |
| `runtime.scratchVolumes`                | object array | Optional    | Exclusive per-Agent bindings to existing scratch PVCs. Omission adds no scratch mount; see [scratch volumes](#scratch-volumes).                                                                                                    |

Stopping a hosted native session releases its slot; saved history does not consume
capacity. OpenClaw does not retire idle paired-node workers, so size capacity
against workload CPU and memory limits. See
[workload capacity checks](../../../guides/topics/agent-troubleshoot.md#check-workload-capacity)
before relying on totals reported inside the Sandbox.

[Revision model settings](model-provider.md) own endpoint selection and
validation. Credential Sources retain separate destination authorization.
Only the Harness receives its key. For dedicated Codex, transport uses the
authenticated app server and fail-closed HTTP; see
[Harness execution](../../harness-execution.md).

### Gateway session retention

With `runtime` configured, Kubernetes Compute sets an omitted
`session.maintenance.maxDiskBytes` in the Gateway's `openclaw.json` to half the
configured claim size, capped at OpenClaw's 10 GiB default.

| `runtime.gatewayStorageSizeGiB` | Derived `session.maintenance.maxDiskBytes` |
| ------------------------------- | ------------------------------------------ |
| `1`                             | `"512mb"`                                  |
| `10` (default)                  | `"5120mb"` (`5 GiB`)                       |
| `20`–`65536`                    | `"10240mb"` (`10 GiB`)                     |

Compute preserves explicit values (including `false` to disable the budget),
other session settings and the stored Configuration and revision.
If `highWaterBytes` exceeds the derived `maxDiskBytes`, OpenClaw clamps it to
that limit. Cleanup then targets the same threshold that triggers it. Lower
`highWaterBytes` or set a higher `maxDiskBytes` to restore the gap.

Compute reuses recognized snapshots, including those that predate the budget.
If such a snapshot is missing, repair recreates it with the derived budget for
the same revision without a new deployment. Changing the configured claim size
can cause [deployment failures](../../../guides/topics/agent-troubleshoot.md).

- If a retained snapshot has a different derived budget, Compute reports
  `REVISION_SNAPSHOT_CONFLICT` before checking the claim.
- Before writing a derived budget to a new or missing snapshot, Compute refuses
  a mismatched retained claim with `KUBERNETES_OWNERSHIP_CONFLICT`.

Restore the original [storage settings](storage-and-credentials.md#gateway-storage).
Deploy a new version after a failed deployment.
Running Pods keep their mount and any [writable copy](managed-native-configuration.md)
until replacement.

Deployment admission and snapshot creation check that the rendered JSON and
any execution cluster CA together fit in 1 MiB. If they exceed the limit,
shorten the Configuration and redeploy.

OpenClaw checks `maxDiskBytes` periodically. Active sessions, the embedded
workspace, media, skills and worktrees can still fill the claim. For many
distinct sessions, such as stateless
[`POST /agents/:agentId/chat`](../../agent-http-chat.md#session-storage) turns
without `user`, consider lowering `session.maintenance.maxEntries` from
OpenClaw's default of 5,000. Sessions archived by
this cap (`active-session-cap`) become eligible for disk-budget eviction
alongside unreferenced history and artifacts. Age-based archival
(`pruneAfter`) alone does not make sessions eligible.

### Scratch volumes

The bundled OpenShell Sandbox does not accept `runtime.scratchVolumes` for its
managed Harnesses. For a Sandbox provider that supports this Kubernetes Compute
setting, it selects existing operator-owned filesystem PVCs. Each entry requires
`namespaceId` and `agentId` (OCE IDs), `namespace` (the resolved execution Kubernetes
namespace), `claimName`, and `claimUid`. Each Agent and each namespace/claim pair
may appear only once in the configuration. The operator must reserve the claim
for that Agent while any retained revision can use it. The claim must be separate
from OCE's workspace and Gateway claims. Fields use nonempty visible ASCII without whitespace,
at most 253 characters each; `namespace` must be a Kubernetes DNS label and
`claimName` a DNS subdomain. The combined saved Compute admission must fit 1,024
characters.

Admission freezes the selected binding in the Agent revision. Changing or removing
the Installation entry affects new revisions only; revisions without a selection
do not inherit one later. Preparation and activation reread the claim, rejecting
missing, replaced, terminating, Lost, block-mode, or nonwritable claims. Pending
claims are allowed for `WaitForFirstConsumer`; a successful check does not prove
scheduling, filesystem permissions, or available capacity.

The Harness mounts private subpath `scratch` read-write at `/sandbox/scratch`.
It must be separate from durable workspace storage. Kubernetes or the storage
driver may change volume group ownership and modes through `fsGroup`; dedicate
the claim to this Agent.
Its workspace and the Gateway's state mounts stay unchanged. OCE retains the
scratch claim on revision retirement and Agent deletion; the operator owns
reclamation. Deleting its Kubernetes namespace still deletes the namespaced PVC. Native permission profiles still govern tool access. Commands must
select scratch explicitly; caches, temporary files, and workspaces are not
redirected automatically.

The [stop-before-prepare limitation](storage-and-credentials.md#harness-storage)
also applies to failed scratch checks.

## Private routing

Helm supplies the fields below. Omit the **entire** `gatewayRouting` object
from the Installation when Helm runs OCC, even if routing is disabled.
Outside Helm, set it here to use an external Gateway. Supply equivalent
[listeners, TLS and access controls](../../gateway-routing.md#routing-configuration).
For public domains, set `OCC_AUTH_BASE_URL`, `OCC_AGENT_NATIVE_ADMIN_DOMAIN`
and the same session mode on each startup consumer so it can check host isolation.
Omit it for direct access.

With `runtime` configured, dedicated Harnesses require `gatewayRouting` and
node enrollment. Direct gateway clients cannot satisfy this requirement.
When using private routing, omit `network.gatewayClients`;
Compute derives the Envoy peer. See [private routes](networking-and-isolation.md)
for deployment and authentication requirements.

| Setting                               | Type    | Requirement            | Value, default, and constraints                                                                                                                                     |
| ------------------------------------- | ------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gatewayRouting.gatewayName`          | string  | Required               | Existing Gateway name.                                                                                                                                              |
| `gatewayRouting.gatewayNamespace`     | string  | Required               | Namespace containing the Gateway.                                                                                                                                   |
| `gatewayRouting.envoyNamespace`       | string  | Required               | Namespace containing the Envoy proxy.                                                                                                                               |
| `gatewayRouting.hostname`             | string  | Optional               | Omit for Service DNS. Two clusters require an explicit host. Outside Helm, Compute also accepts canonical IPv4. Verify Gateway support and IP certificate coverage. |
| `gatewayRouting.endpointPort`         | integer | Optional               | External endpoint port, `1`–`65535`; default `443`.                                                                                                                 |
| `gatewayRouting.envoyHttpsTargetPort` | integer | Optional               | Envoy target port, `1`–`65535`; default `10443`.                                                                                                                    |
| `gatewayRouting.public`               | object  | Optional               | Omit for private access alone.                                                                                                                                      |
| `gatewayRouting.public.domains`       | array   | Required with `public` | Use `[]` for private access alone. See [domain rules](../../gateway-routing.md#public-domains).                                                                     |
| `gatewayRouting.public.externalPort`  | integer | Optional               | Advertised public HTTPS port, `1`–`65535`. Defaults to `443`.                                                                                                       |

## Guarded stock Box tenant

The optional `stockTenantAdmission` setting applies to one existing,
OCE-managed Namespace with a stock Box launcher on Kubernetes 1.36. Use the
bundled Kubernetes Compute, Configuration, and Secret Drivers with identical
cluster authentication. Use the canonical managed Namespace name and the live
UID. Select the same name in the Sandbox Driver's
`kubernetes.stockLauncher.namespace`. Use a single cluster with Gateway
routing. Adopted and preprovisioned Namespaces are ineligible. Keep
Installation-private Secrets in a separate Namespace. Use a dedicated API key
and omit the Strands Box Credential Proxy. Startup rejects managed delivery
with this guarded tenant binding.

```yaml
stockTenantAdmission:
  namespaceId: ns_01234567-89ab-4cde-8f01-23456789abcd
  namespaceName: <canonical Kubernetes Namespace name>
  namespaceUid: <live Kubernetes Namespace UID>
  policyVersion: v1.36
```

**Keep Restricted until you can verify the independent guard.** The binding
does not install admission policies. The RuntimeClass exemption procedure
applies only to the Restricted setup. Leave that exemption off for this path.

1. Record the Installation ID and the UID of its empty managed Namespace
   under Restricted. Keep both identities fixed. Stop the API,
   workers, and older OCE writers before changing labels. Prevent other writers
   from starting workloads during commissioning.
2. Keep `enforce`, `audit`, and `warn` at `restricted`. Pin `enforce-version`,
   `audit-version`, and `warn-version` to `v1.36`. Verify all six labels on
   the expected UID.
3. Supply the [all-Pod guard and writer restrictions](https://github.com/openclaw/openclaw-enterprise/blob/183cd43234ba3d8a3ed97447c9be97800f21a4a1/specs/rfcs/20261125-stock-box-launch.md#dedicated-eks-tenant-without-a-runtimeclass-exemption).
   A separate security administrator must prevent OCE and release operators
   from weakening or removing the last effective policy or Deny binding.
   Verify the guard on every serving API server. Use server dry runs and audit
   records to identify the policy and binding that denied a request. A denial
   from Restricted or RBAC alone cannot verify the guard.
4. Immediately before the first switch, confirm the guard is active and the
   tenant has no workload Pods or controllers that can recreate them.
   Admission does not check existing Pods again. If any check is incomplete,
   stay Restricted.
5. Only the designated Namespace operator may change `enforce` to `baseline`.
   Change that label alone. Verify the same UID and all six labels. Before
   starting the bound API and workers, check that admission allows the approved
   launcher and denies a Pod without a RuntimeClass that passes Baseline but
   violates Restricted. Follow the [admission checks](https://github.com/openclaw/openclaw-enterprise/blob/183cd43234ba3d8a3ed97447c9be97800f21a4a1/specs/rfcs/20261125-stock-box-launch.md#acceptance-criteria).
   If verification fails, keep writers stopped and restore Restricted.

Keep the guard and writer restrictions active throughout the Baseline
interval. Restricted audit and warn only report violations. Repeat qualification
after a Kubernetes or policy version change.

Compute checks policy and ownership before preparing
the tenant, and leaves the Namespace metadata to the operator. A missing,
replaced, or changed Namespace blocks access. Other managed Namespaces use
Restricted enforcement.

To remove the binding, stop the tenant's workloads and remove their material
while the guard is active. Stop the API and workers, restore Restricted on the
same UID, and verify enforcement before removing `stockTenantAdmission`.
Restart the API and workers with the ordinary configuration. Namespace deletion
is available after unbinding. Keep the guard active until you have prevented a
return to Baseline.

## Experimental execution cluster

Omit `executionCluster` for a single cluster. Two-cluster execution requires
`runtime` and an explicit control-plane routing hostname. Diagnostics identify `/executionCluster/...` fields, including
`/executionCluster/caBundle`. This profile still needs [complete runtime acceptance](../../../testing/kubernetes.md#two-cluster-validation).

| Setting                                                 | Type         | Requirement | Value, default, and constraints                                                                                       |
| ------------------------------------------------------- | ------------ | ----------- | --------------------------------------------------------------------------------------------------------------------- |
| `executionCluster.authentication`                       | object       | Required    | `mode: kubeconfig` with its own explicit `kubeconfigPath` and `context`.                                              |
| `executionCluster.harnessRouting`                       | object       | Required    | `hostname`, `gatewayName`, `gatewayNamespace`, `envoyNamespace`; optional `envoyHttpsTargetPort` defaults to `10443`. |
| `executionCluster.network.dns`                          | peer         | Required    | Execution-cluster DNS selector.                                                                                       |
| `executionCluster.network.harnessEndpointCidrs`         | string array | Required    | Explicit nonempty Harness endpoint ranges.                                                                            |
| `executionCluster.network.gatewayEndpointCidrs`         | string array | Required    | Explicit nonempty Gateway endpoint ranges.                                                                            |
| `executionCluster.network.pluginStatusProxySourceCidrs` | string array | Required    | Explicit nonempty Pod-proxy source ranges.                                                                            |
| `executionCluster.caBundle`                             | string       | Optional    | Up to 65,536 characters of X.509 PEM certificates and whitespace. Omission uses default trust.                        |

## Example

This example uses direct gateway clients and supports only embedded Harnesses.
Replace the illustrative image digests, StorageClass, node labels, and proxy
source CIDR with verified values for your cluster:

```yaml
drivers:
  compute:
    id: compute-kubernetes
    configuration:
      authentication:
        mode: inCluster
      images:
        gateway: registry.example/openclaw-gateway@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
        agent: registry.example/openclaw-codex@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
        requireImmutableDigest: true
      resources:
        gateway:
          requests: { cpu: 100m, memory: 2560Mi }
          limits: { cpu: "4", memory: 4Gi }
        agent:
          requests: { cpu: 100m, memory: 768Mi }
          limits: { cpu: "4", memory: 6Gi }
        namespace:
          quota: { pods: "20" }
          containerDefaults:
            requests: { cpu: 100m, memory: 128Mi }
            limits: { cpu: "4", memory: 256Mi }
      network:
        dns:
          namespace: kube-system
          podLabels: { k8s-app: kube-dns }
        gatewayPort: 8080
        # Replace with verified source CIDRs for your authenticated proxy.
        gatewayTrustedProxyCidrs: ["<actual-proxy-source-cidr>"]
        gatewayClients:
          - namespace: openclaw-system
            podLabels: { app: approved-gateway-client }
      servicePrincipalCredentials:
        mode: projectedServiceAccountToken
        audience: openclaw-enterprise
        expirationSeconds: 900
      runtime:
        gatewayStorageClassName: sqlite-block
        nativeOpenClawSessionCapacity: 8
        nodeSelector: { oce-role: agents }
        gatewayNodeSelector: { oce-role: control-plane }
        transportSecretPrefix: openclaw-agent-transport
        # Optional; first install this reviewed profile on every eligible node.
        codexSeccompProfile: profiles/codex-0.160.0.json
```

The [complete Installation example](../../../guides/deploy/production-installation.md#configure-the-installation)
adds the other required Drivers and settings.
