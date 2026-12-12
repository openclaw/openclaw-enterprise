---
created: 2026-11-19
updated: 2026-12-11
last_updated_session: authoring-run/0e87f4e2-b7f1-45db-a2f8-e52d8c653bbe
---

# Channel egress flow

## Overview

Channel Drivers declare destinations. Kubernetes Compute verifies Envoy's
policy, limits each listener to the matching Gateway revision and binding,
and revokes access before reuse.

Managed profiles and Helm enable channel egress by default. Production
operators supply Pod, Service and node exclusions. Existing Slack proxies
require the [one-time upgrade](coordinated-production-upgrade.md).

## Entry Points

- Trigger: installation setup, the explicit `scripts/upgrade-channel-egress run`, or an authorized Agent deployment, retry, stop or deletion.
- `apps/controller/src/composition/installation-config.ts:composeInstallationConfiguration`
- `apps/controller/src/drivers/compute/kubernetes/index.ts:KubernetesComputeDriver.prepareRevision`
- `apps/controller/src/drivers/compute/kubernetes/channel-egress.ts:KubernetesChannelEgress.prepare`

The [Worker](controller-worker.md) holds a live PostgreSQL claim and rechecks
the original actor's permissions before Compute acts. Revisions with enabled
channels also need the managed fleet and enforced NetworkPolicies.

## Flow

```mermaid
graph TD
  I["One-off upgrade<br/>Check channel settings<br/>and Gateway conversion"] --> K{"Legacy channels<br/>enabled?"}
  K -->|no| Q["Check retained revisions"]
  K -->|yes| L["Check Envoy dependencies<br/>and patch delivery"]
  Q --> P{"Startup and migration<br/>preflight passed?"}
  L --> P
  P -->|no| PAUSE["Resolve the refusal<br/>Keep any existing journal"]
  P -->|yes, disabled| KEEP["Upgrade OCC and Helm<br/>without Agent transitions"]
  P -->|yes, enabled| H["Journal running Agents"]
  H --> C0{"Can all required revisions<br/>retain Harness overrides?"}
  C0 -->|no| W["Block further Stops"]
  C0 -->|yes| C1{"Reference instead of a<br/>literal Slack user or<br/>channel ID?"}
  C1 -->|yes| W
  C1 -->|no| C2{"Active Slack credential<br/>bound to a public<br/>Namespace Secret?"}
  C2 -->|yes| W
  C2 -->|no| M["Compare revisions<br/>Stop on old controller"]
```

After Stop, the upgrade checks the journal and inventory before it replaces OCC.

```mermaid
graph TD
  N{"Stops settled and<br/>inventory as expected?"}
  N -->|no| CHECK["Inspect journal and inventory"]
  N -->|yes| O["Upgrade OCC and Helm<br/>Wait for the fleet"]
  O --> PRE{"Agent stopped and original<br/>overrides recoverable?"}
  PRE -->|no| HOLD["Leave Deploy unsent"]
  PRE -->|yes| Y["Record sending<br/>Invoke Deploy"]
  Y -->|unknown outcome| REC["Reconcile the journal<br/>Do not replay"]
  Y -->|accepted| A1["Wait for deployment<br/>Verify the new revision"]
```

The Worker follows the same activation path for upgrade deployments,
ordinary deployments and retries.

```mermaid
graph TD
  A["Worker reads saved Agent revision"] --> CH{"Channels enabled?"}
  CH -->|no| FREE["Continue without a channel binding"]
  CH -->|yes| B["Resolve current Channel Drivers"]
  B --> C{"Routing supported and fleet available?"}
  C -->|no| X["Fail activation without direct fallback"]
  C -->|yes| D["Reserve a port using resourceVersion"]
  D --> E["Install the binding's Envoy policy"]
  E --> F["Check active generation and exact network grants"]
  F --> G["Start Gateway with assigned HTTPS_PROXY"]
  R["Stop or retire the revision"] --> V["Remove old Gateway workloads"]
  V --> S["Replace its filter chain with deny"]
  S --> T["Wait for old chains and tunnels to close"]
  T --> U["Fence network grants and release the slot"]
```

The proxy path below describes implemented source behavior. It does not by
itself establish live Agent acceptance.

```mermaid
---
config:
  flowchart:
    htmlLabels: true
---
flowchart TB
  Draft["<b>Agent draft</b><br/>Endpoint and optional Source"] -->|deploy| Revision["<b>Agent revision</b><br/>Approved route and owner"]
  Revision -->|authenticated proxy| Worker["<b>Worker</b><br/>Read authorized Source"]
  Revision -->|reserve| Binding["<b>Compute binding</b><br/>Listener and scoped grant"]
  Binding -->|assign slot| Slot["<b>Envoy Secret</b><br/>One slot per listener"]
  Worker -->|Compute writes header| Slot
  Binding --> Envoy["<b>Envoy listener</b><br/>Authorize CONNECT"]
  Slot -->|inject upstream| Envoy
  Envoy -->|no proxy selected| Provider["<b>Channel provider</b><br/>End-to-end TLS"]
  Envoy -->|proxy selected| Proxy["<b>Upstream proxy</b><br/>Resolve final address"]
  Proxy --> Provider
  classDef state fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef operation fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  class Draft,Revision state
  class Binding,Slot,Worker,Envoy,Proxy,Provider operation
```

## Execution Trace

### 0. Install or upgrade channel routing

`scripts/render-installation-profile.ts:renderInstallationProfile` writes matching channel
settings into Helm and the external Installation. Explicit false remains off.
`internal/occdev/channel_egress.go:prepareDevelopmentChannelEgress` runs when
`OCC_DEVELOPMENT_CHANNEL_EGRESS=1` (off by default), applying chart defaults and
discovered exclusions on `gateway_k3d.go`'s Envoy Gateway without
`scripts/setup-channel-egress`.
`scripts/setup-channel-egress:main` checks the pinned controller, CRDs and
GatewayClass. Its probe verifies actual patch delivery and deletes only its
acknowledged resources with UID preconditions. Existing dependencies retain
ownership; incompatible configuration requires the owner's repair.

`scripts/upgrade-channel-egress:prepare` builds candidates from the installed
files. For flat Gateway routing it also runs
`scripts/upgrade-gateway-routing.py:convert`. See
[Gateway conversion](../guides/deploy/gateway-routing-upgrade.md).
Before writing or comparing candidates, `helm_values` reads a private regular
file once. It checks a leading Helm display heading as YAML. Then `yq` selects
the parser by filename and reads the same bytes. See the [capture and recapture rules](../guides/deploy/one-off-upgrades.md#prepare-the-maintenance-window).
`validate` compares against the converted baseline. It checks the supported
source and matching channel fields, permits a verified immutable Secret switch
and rejects unrelated changes. The shared `scripts/upgrade-production-images`
binds the mode and helper hashes to recovery evidence and retains its live
input, identity, Secret, startup, migration, quiescence and Helm checks.

The candidate Worker startup Job receives a compact list of dedicated channel
targets and resolves each Agent's tenant namespace. In a single cluster it uses
the tenant namespace for the Gateway. In a two-cluster installation it checks
the control-plane Gateway namespace after resolving the execution namespace.
If tenant labels yield no execution namespace, the Worker reads the expected
name before switching clusters. A foreign or inactive namespace stops the upgrade
before Agent Stop. Provisioning handles absent namespaces.

`KubernetesComputeDriver.verifyUpgradeChannelDirectEgressGuard` uses saved drafts
to identify affected Gateways. It applies the same source-label selector and
direct-egress predicate as activation. Selectors that depend on generated
revision or binding values are deferred to activation. The forecast reports
when the Worker would refuse a rule with unspecified destinations or an IP
block outside the allowed ranges. The diagnostic includes the Kubernetes
namespace and a validated policy UID when available. After Agent Stop,
activation still checks Envoy inspection, ingress, and the actual assigned
listener, including conflicts.

The preflight Secret includes complete API drafts if space permits. The Worker
gets channel targets if they fit, even when drafts exceed the limit. The upgrade
warns if targets exceed the limit. With targets mounted, a refusal or missing
result blocks Stop. If the Worker explicitly reports that it cannot forecast,
the upgrade warns and leaves the check to activation.

On new attempts, before the Agent journal or writer shutdown,
`scripts/migration-history.mjs:migrateWithHistory`
checks pending migrations for [old proxy selections](../reference/agents/network-proxy.md#existing-namespace-secret-selections),
[legacy bindings](../guides/deploy/one-off-upgrades.md#check-configuration-bindings)
and remaining Namespace Secrets. Stop preserves revisions. Apply rechecks under lock.

Disabled channels skip Agent transitions. Otherwise,
`scripts/upgrade-channel-egress:lifecycle` journals the original running set.
An uncertain Stop blocks further Stops. Before each Stop pass, the script
checks the original revision of every Agent still awaiting Deploy, even after Stop.
`occ --output json --namespace NAMESPACE_ID agent revision AGENT_ID REVISION_ID --check-retain-harness-overrides`
uses the same reader as Deploy
(`internal/occcli/cli.go:readRetainedHarnessOverrides`). The receipt must match
the Namespace, Agent and revision and confirm `canRetainHarnessOverrides`
without exposing values. See the [override evidence and Slack remedies](../guides/deploy/one-off-upgrades.md#run-the-transition).

The later Stop helper checks each target's saved Configuration and bindings
without fetching Secret values. For enabled Slack and its active accounts, it rejects
references where literal IDs are required. It also rejects active Slack credentials
bound to public Namespace Secrets.

The script requests Stop for the original revision and waits until the
Agent is stopped with no active revision. Before writer shutdown,
`stopped_inventory` checks the expected selection changes.
While both writers are quiesced, resume verifies the recorded inventory offline.

Once the same Installation and fleet recover, each Deploy stays `unsent` until
the script confirms the Agent is stopped and rechecks override retention.
It records `sending` before invoking Deploy with `--retain-harness-overrides`.
The CLI rereads the original revision and submits its requested overrides
with the current draft. Empty overrides select current Installation defaults.
If Deploy cannot write the fallback notice to stderr, it stops before submission.
Even a failed second read leaves `sending`. [Reconcile the journal](../guides/deploy/one-off-upgrades.md#recover-and-verify)
before resuming. Never replay an uncertain request. The script waits for each
accepted deployment and verifies the new revision.

### 1. Resolve one coherent set of requirements

[Public callbacks](../reference/drivers/channel.md#callback-ingress) leave
outbound validation unchanged. In `apps/controller/src/drivers/compute/kubernetes/index.ts`,
`callbackRoute` checks the revision Service and immutable snapshot before
Compute retains or publishes an exception. Slack Socket Mode declares no callback.

`apps/controller/src/drivers/channel/routing.ts:resolveChannelRouting`

Each attempt resolves enabled providers in the saved revision to one Driver
each. Validation normalizes DNS names and ports and rejects malformed rules
and unsupported IPv6. Retries derive destinations again.

`packages/occ/src/agent-deployment-admission.ts:createAgentDeploymentAdmission`

OCC saves the approved proxy route in the revision. For an authenticated
proxy, it checks the deployer and Agent service principal on the exact
same-Namespace Source and records its ID and TokenService instance.
Without enabled channels, Compute creates no listener binding or proxy grant.

### 2. Reserve and configure a listener

`apps/controller/src/worker.ts:ControllerWorker.withNetworkProxyCredential`

Compute checks that the route still matches admission. For authentication,
the Worker calls the selected TokenService's `resolveCredential`. It checks
the claim, Source, owner and both grants before and after the read. An
OpenShell read uses [operator access](../reference/credential-sources/openshell.md#supply-the-gateway-credentials).
Compute rejects an invalid Basic header before it reserves the listener.

`apps/controller/src/drivers/compute/kubernetes/channel-egress.ts:KubernetesChannelEgress.reserve`

Compute checks the Gateway owner, dedicated Service ports and ready Envoy Pods.
It recovers an exact existing binding or reserves an idle port through the
stable EnvoyPatchPolicy's Kubernetes resource version. The initial policy denies
all targets. A conflicting reservation is read again; exhaustion rejects
activation. A different rules hash gets a different binding.
For a proxy, the hash includes the approved endpoint, addresses, trust settings
and any Source ID and version. A changed Source version on retry requires a
new deployment.

Compute checks access before it fills or reuses the assigned Envoy Secret.
It waits for acceptance of the deny-only route and rechecks access before
activation. If either step fails, Compute tries to clear a newly reserved slot.
Retirement retries incomplete cleanup.

`apps/controller/src/drivers/compute/kubernetes/channel-egress-policy.ts:channelEgressFilterChain`

The direct allow chain checks CONNECT authority and port, resolves a strict-DNS
subcluster, and checks the selected upstream address. The proxy chain applies
the same authority and port rules. CIDR rules match only literal IPv4 authorities
inside the declared network. Before forwarding, Envoy rejects literal final IPs
inside global private/metadata exclusions or Installation-excluded cluster ranges,
even when an IP or CIDR declaration would otherwise include them. It also rejects
hexadecimal, octal, shortened, or mixed numeric IPv4 spellings before a DNS rule
can authorize them. It checks the selected proxy address and port
and adds the Basic header for an authenticated proxy. Envoy gets the header
through its Secret Discovery Service (SDS).
The proxy owns final address resolution. Provider TLS stays end-to-end.

### 3. Verify enforcement before workload start

`apps/controller/src/drivers/compute/kubernetes/channel-egress.ts:KubernetesChannelEgress.waitInstalled`

The worker reads every serving Pod's configuration through exact listener and
cluster inspection queries. Names-only SDS inspection excludes
credential-derived delta versions. It requires the assigned actual TCP port, one matching listener, the intended
active filter chain, no alternate or older draining chain, and a stable Pod set. It installs the exact Gateway
source and Envoy ingress grants, then checks the complete additive policy sets.
For a proxy binding, it also verifies the exact cluster, SDS name, and scoped
fleet egress grant before Gateway startup.

`apps/controller/src/drivers/compute/kubernetes/index.ts:KubernetesComputeDriver.reconcile`

Before applying the Gateway Deployment, Compute asks the Worker to recheck
proxy Source access. The Gateway receives the listener URL and binding label.
This route delivers the header only to Envoy.

### 4. Revoke before reuse

`apps/controller/src/drivers/compute/kubernetes/channel-egress.ts:KubernetesChannelEgress.retire`

[Withdrawal](../reference/credential-sources/withdrawal.md) blocks new delivery.
For a revision with enabled channels, withdrawal waits for Stop or retirement
to clear the proxy copy.

Compute marks the revision's bindings as revoking, installs deny filters and
empties the access policies. On each serving Pod it checks the active generation
and waits for `listener_manager.total_filter_chains_draining` to reach zero.
This fleet-wide gauge covers connections that `config_dump` omits during
in-place drains.

Stop and retirement remove the Gateway first. Before reuse, Compute requires
the old Pods to be gone and their Deployments and ReplicaSets to request zero
replicas. Policy readback alone cannot confirm CNI revocation. Resource versions
block stale writes. If inspection or ownership is uncertain, Compute keeps the
reservation for retry.

For an authenticated proxy, Compute updates the exact Secret slot even when it
is empty, so a delayed fill using its former resource version cannot succeed.
Fill also checks that the listener still belongs to the non-revoking binding.
Compute then waits for
the controller to reject its empty route and for the old SDS name to disappear,
marks the slot idle, and only then releases the listener port.

### 5. Keep OCC requests separate

`apps/controller/src/composition/installation-config.ts:composeInstallationConfiguration`

OCC derives its reserved provider endpoint from the same validated installation
settings. Its Slack Driver uses that listener for credential validation and
directory requests. Helm generates the OCC policy from the Driver declaration;
API-only grants do not expose an Agent listener. Envoy receives no Slack token.
See [directory lookup](agent-channel-directory.md) for Source authorization.

## Debugging and Verification

Inspect the managed Gateway, EnvoyPatchPolicy bindings and network grants when
activation fails. Translation status alone is insufficient; the active listener
generation must match. Retained revoking records indicate incomplete cleanup.
Do not delete them to reclaim a port.

If preparation detects an additive NetworkPolicy that lets the Gateway reach
unrestricted or public destinations directly, check the worker's
`worker.compute-prepare-failed` event. If the event includes a NetworkPolicy UID,
find the policy in the Gateway's Kubernetes namespace before correcting it.
When the forecast identifies a direct-egress guard refusal, `preflight-worker.log`
reports the unsupported peer type and the validated policy UID when available.
Run `kubectl get networkpolicy -n <gateway-namespace> -o custom-columns=NAME:.metadata.name,UID:.metadata.uid`.

[The Kubernetes and Slack procedures](../testing/slack.md) select the real
runtime tests. Controlled endpoint probes prove transport, not another channel
provider's integration. The implementation plan records qualification results
and remaining acceptance evidence.

## Related docs

- [Agent proxy credentials](../reference/agents/network-proxy.md)
- [Managed channel egress](../reference/drivers/kubernetes-compute/channel-egress.md)
- [Channel Driver](../reference/drivers/channel.md)
- [RFC implementation plan](../../specs/plans/0043-channel-egress.md)

## Manual Notes

## Changelog

- 2026-12-11 15:28: Clarify preflight prerequisites. (authoring-run/0e87f4e2-b7f1-45db-a2f8-e52d8c653bbe - e9f355b9743dd253dd11039e2c5208b60febf528)
- 2026-12-06 14:24: Trace Gateway conversion, migration checks before Stop, Slack refusals and journal recovery. (authoring-run/97c0c49d-3d86-4018-b189-92f71b6a07b7 - 4a3bda29e111d16857f16ac31999d5f694b3a6d7)
- 2026-12-04 17:38: Describe read-only callback paths and the shared route checks. (authoring-run/c7a37a9f-e84d-4690-9f73-1bfb8f2ed657 - d088e069c4c7e141cfac7df060459e5bbdce7b84)
- 2026-12-04 23:54: Keep the proxy authorization check at the shared Gateway deployment write. (authoring-run/0b2ae7c1-23e6-4903-975b-39dab2328bf0 - 22f3cda9546ccf9d6c580f1c88553fbeb2d8c69a)
- 2026-12-04 23:45: Update the proxy preflight reference after the GitHub read migration. (authoring-run/1e8b5099-3095-4636-a069-9cc7fdcbc52f - 899d37f6e884d68a8e4dc9462416fdb802696c3e)
- 2026-12-04 19:57: Summarize listener ownership and link the current proxy selection check. (authoring-run/8b33a823-006c-4f3d-98df-b23bb0b76116 - 2377a865441e5ebda04911839456b20b4cfd2e05)
- 2026-12-04 16:11: Trace callback declaration, publication and withdrawal. (authoring-run/840b01ac-e614-442f-b73f-ef40ea0ece1f - 75de38be88c9c451b162e32906ebeaa245062f57)
- 2026-12-04 14:58: Keep outbound channel checks independent of public domains. (authoring-run/8d9f9ea3-1a82-4efc-9d56-6970ff58adf2 - f76f20ffbdbcb1d8567cfdfa300601158ee74efb)
- 2026-12-04 09:14: Trace per-Agent proxy Source selection, authorization, delivery to Envoy and retirement. (authoring-run/d9e546b2-b0d9-4584-885d-4669b5f2dc5d - 00c63e5f455ade20ab0d72bc575003653cf37daf)
- 2026-12-04 08:58: Keep Namespace Secret authorization for upstream proxies and the Slack checks before Stop. (authoring-run/a3240340-2544-46d7-a96a-401477a1aa7f - 17f59e94fb153c2d6506c3c499aede52d75a8e33)
- 2026-12-03 16:49: Record transport admission and Gateway conversion. (authoring-run/bade3596-b567-40b2-8c73-884e186a2a89 - fce5826eed04134aa78562459aac4635bbd83cdd)
- 2026-11-26 17:37: Refuse legacy Slack policy references before stopping Agents for the one-off channel transition (authoring-run/a45d74f8-81b7-44d8-af7a-db566e79ea5f - 972a2335)

- 2026-11-23 22:56: Distinguish uncertain upgrades, ordinary deployments and revisions without channels. (authoring-run/fbe7e744-822d-470c-aca7-20edc8b0b8a2 - a4d2b07e7f0efd28e1e2f1fe70d6ab3fde2703ee)

- 2026-11-23 16:55: Check the original revision again before recording each one-off Deploy as sending.

- 2026-11-21 14:07: Enforce exact CIDR authority membership and excluded final-IP literals before proxy forwarding (authoring-run/01a1fbf1-03d5-7d21-af95-cdba37f77298 - 376a3e044ded0b3f5317e1f899bbbbeb3483d1fd)

- 2026-11-21 04:39: Trace Agent proxy admission, exact Secret slots, scoped Envoy enforcement, safe inspection, and drain-fenced retirement (authoring-run/01a1fbf1-03d5-7d21-af95-cdba37f77298 - 1e1803913)

- 2026-11-21 04:15: Check every required original revision before a new one-off Stop (authoring-run/b9e0b8fc-0057-44bd-b184-c3de7be3267b - 67ecfd947c8969dec25777d7caebf77459ac978f)

- 2026-11-20 18:02: Forecast the Worker's direct-egress guard before Stop and verify execution and Gateway namespace ownership (authoring-run/bf16e7c9-029c-4a8c-8fba-00d9249599e2 - 499592f85223d2a36369d6e230915c549ff09864)

- 2026-11-20 14:26: Check Helm display headings and parse values from one file read (authoring-run/1298084c-0ccd-44f1-84ab-4170b4c56d21 - d2c019d17f3c4471b6a10579b1e8c9876240689f)

- 2026-11-20 11:37: Retain requested Harness overrides during the one-off deployment (authoring-run/450eca24-b9e6-4940-9ee5-9ec1200643b0 - d215c0d95c2336244519eca4968df04ec4376ae2)

- 2026-11-20 11:06: Reject either Helm display heading in one-off upgrade values (authoring-run/6cc6b66e-34c0-474e-98fb-7b1a6de5c987 - c86f69daac0044e7a4f770e43aead2121b05f8bd)
- 2026-11-20 10:51: Preserve valid Helm values mappings that share the display heading (authoring-run/ee570ea2-5d17-4170-a37b-0f46c4fbd8ea - d26c1eb9420d4ec22662f390534a73653325d42f)
- 2026-11-20 10:26: Reject Helm display output in one-off upgrade values (authoring-run/73549c13-fca6-4842-813d-62fa224637ec - 9092839d0c3b9598e85300451f425ac6d3084fe5)
- 2026-11-20 09:53: Documented the worker diagnostic for additive public egress policies (authoring-run/7734097f-2ed2-4eb1-afc9-b87345676072 - 9092839d0c3b9598e85300451f425ac6d3084fe5)

- 2026-11-19 20:41: Verify recorded Agent state before one-off completion and on resume (authoring-run/3d885bbf-20eb-48f1-9e9e-975b986c82ab - 87d5c0d63f6765816d0e4a6dee9cb20f8be1d5c1)

- 2026-11-19 19:30: Linked installation defaults and the explicit one-off upgrade in accompanying changes (authoring-run/3d885bbf-20eb-48f1-9e9e-975b986c82ab - ebcbd2f60535c36b3a9b63847a2d052363cd29a6)

- 2026-11-19 05:02: Require Envoy drain acknowledgement and stopped source workloads before port reuse. (authoring-run/64d7828e-4701-4e9c-8c92-0b3617945c7a - fc683cdfe9b73215d0503cdfaf7917f54be7f17e)

- 2026-11-19 00:02: Documented channel declaration, listener ownership and revocation in the accompanying implementation (authoring-run/64d7828e-4701-4e9c-8c92-0b3617945c7a - e05a54b4b3daf86249c89aaeb2a8491dd52c80cc).
