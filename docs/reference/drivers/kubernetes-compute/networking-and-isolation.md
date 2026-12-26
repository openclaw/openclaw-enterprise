# Kubernetes networking and isolation

Configure networking and private routes for the
[Kubernetes Compute Driver](../kubernetes-compute.md).

## Networking

Configure cluster DNS namespace/Pod labels and gateway port. Peer namespaces
must be DNS labels of at most 63 characters. `network.gatewayTrustedProxyCidrs`
requires nonempty proxy socket-source CIDRs; it has no production default and
rejects all-source ranges, including IPv4-mapped equivalents. Without private
routing, set `network.gatewayClients` namespace/Pod selectors for the authenticated proxy.

`podLabels` use [Kubernetes label syntax](https://kubernetes.io/docs/concepts/overview/working-with-objects/labels/#syntax-and-character-set), checked before provisioning.
For every peer selector, values may be empty; key names and values allow 63
characters, DNS prefixes 253.

Each tenant starts with default-deny ingress and egress. Explicit policies allow
DNS (UDP/TCP ports `53` and `5353` through `allow-dns`), approved gateway clients,
and required communication between an Agent's gateway and dedicated Harness.
Cross-tenant traffic, traffic between different Agents, Kubernetes API access,
and cloud metadata access remain denied where those addresses fall inside the
model egress exclusions below.

For a same-cluster provider with revision-specific Harness Pods, set `network.providerHarness` to `{ "mode": "namespace", "port": 8080 }` with the actual transport port. `harnessPeerLabels` returns the Pod labels for the requested Namespace, Agent, revision, and agent workload role, or `undefined` until that Pod exists. Compute limits Gateway egress to that peer. An outbound-only OpenClaw worker needs no inbound peer. If a predecessor still serves during preparation, its grant stays available. Dedicated Kubernetes replacement stops the predecessor before preparing the candidate. A missing candidate gets no Harness route. Activation admits only the candidate.

For a fixed provider endpoint, configure
`network.providerHarness` with its namespace, Pod labels, Service ClusterIP in
`address`, and `port`. Compute maps the hostname to that address,
limits Gateway egress to the peer, and disables its direct Harness route.
This ClusterIP bridge supports only owned k3d profiles advertising
`*.openshell.localhost`; production cannot use it. Drivers without
the endpoint capability retain ordinary Service or private routing.

For startup, plugin and deployment diagnostics, set
`network.pluginStatusProxySourceCidrs` to the API server's Pod-proxy source
addresses as `/32` or `/128`: wider ranges warn; all-address ranges fail.
On overlays, the source can be the control-plane node's overlay address. A
managed control plane can use different sources for OCC and direct operator
requests. [Verify deployment diagnostics through OCC](../../../guides/operate/network-isolation.md#check-the-status-port)
with the policies enforced. This setting admits private TCP/18791 for the listed
sources, including for Agents without plugins.
API and worker ServiceAccounts need namespace-local `get` on `pods/proxy`.
Omission adds no ingress rule, potentially blocking diagnostics, and restarts the
Gateway once per dedicated Codex first deploy. It grants neither native Gateway
nor Kubernetes API access.

With private Agent routing, Compute derives its Gateway ingress peer
from `gatewayRouting`: the Envoy namespace and the Gateway's exact owning name
and namespace labels. Omit `network.gatewayClients`; startup rejects explicit
clients in routed mode. The native gateway trusts
the proxy's source range; NetworkPolicy distinguishes the authenticated proxy
from other Pods in that range. Remove direct API or tenant-workload access to
the native gateway port in this mode.

### Gateway authentication

Compute retains OCC's machine administration and preserves explicit native human
identities and grants. Human access requires a separate operator-managed ingress;
see [Gateway authentication](gateway-authentication.md) for trust settings,
identity validation, network requirements and withdrawal limits.

For Agent revisions with repository bindings, Compute grants credential-service egress to
the embedded gateway/Harness or dedicated Codex Pod. The separate dedicated
gateway receives no repository egress rule. With `repositoryCredentials.enabled`,
Helm admits TCP/8443 ingress to the worker's credential sidecar from managed
gateway Pods carrying an Agent label, and managed dedicated Agent Pods carrying
both Agent ID and Agent revision ID labels. Each peer also requires the tenant namespace
label. These selectors permit transport; the credential service still validates
the session and repository grant.

Compute projects repository broker policy to the actual Codex consumer: the
Agent Pod for dedicated Codex, or the gateway for embedded OpenClaw with
`plugins.driver.implementation: occ/codex-plugin`. Embedded OpenClaw using
`occ/openclaw-plugin` or no PluginDriver selection receives no Codex projection.

Selected Codex plugins get filesystem-only, read-only access to
`/app/node_modules/openclaw`, `/home/node/.openclaw/plugin-skills` and
`/home/node/openclaw-runtime-assets/plugin-skills`. This enables neither proxy
networking, repository credential paths nor whole-filesystem reads, and leaves
project write permissions unchanged.

For Codex consumers with repository bindings, Compute also adds the exact broker
hostname from admitted session material to the tool proxy's domain allowlist and
sets stock Codex `allow_local_binding = true` and `mode = "full"`. An explicit
deny matching the broker hostname fails closed. The repository-bound filesystem
profile additionally grants read-only access to the repository client at
`/opt/oce/repository-credentials` and admitted session material at
`/run/oce/repository-credentials`. Dedicated Codex with an enabled proxy also
reads `/home/node/.codex/skills/.system`, even without a binding. Embedded
Codex uses another home; a disabled proxy stays disabled.

These settings apply to the Agent's whole tool proxy: local binding is allowed,
Codex's additional private-address guard is disabled, and every HTTP method is
allowed at otherwise allowed destinations. Domain rules match hostnames, not
ports: an allowed host is reachable on any port permitted by the lower network
layers. Managed requirements
that forbid local binding or require limited mode reject the conflicting
configuration. Domain allowlisting, explicit denies, Kubernetes NetworkPolicy,
TLS verification, and broker session/repository authorization remain separate
boundaries. The workspace sandbox remains enabled.

Compute supplies the broker's public CA to that consumer before Codex starts. Stock full mode
normally tunnels HTTPS, so Git verifies the broker certificate directly. If
Codex separately requires HTTPS interception, it retains platform and startup
roots upstream and supplies child tools with its managed CA bundle. Preserve
inherited `GIT_SSL_CAINFO`; TLS verification remains enabled in both paths.

The model egress rule allows TCP/443 to any IPv4 address outside
`10.0.0.0/8`, `100.64.0.0/10`, `172.16.0.0/12`, `192.168.0.0/16` and
`169.254.0.0/16`. The rule selects the shared Gateway and Harness Pod in embedded
mode or an ordinary Harness Pod in dedicated mode. The Sandbox provider controls
egress for Harness Pods it provisions. A restricted model proxy is not yet
available. Confirm that your API server endpoint, Pod and Service CIDRs, and
metadata endpoint fall inside the excluded ranges.

For an ordinary dedicated
Harness, Compute pins the Agent's authentication egress policy to the prepared
Agent revision ID. After stop, that policy and the Agent's runtime and
plugin-status policies can remain without a matching Pod. Retiring the last
revision removes the authentication policy when cleanup succeeds.

Enabled channels require dedicated mode and
[managed channel egress](channel-egress.md) in `runtime.channelEgress`.
Each channel-enabled Gateway uses its assigned Envoy listener. NetworkPolicies
select its Agent revision and binding. These policies grant the dedicated
Gateway no direct access to public channel providers. OCC uses a separate
provider listener.

Teams Gateways use their Envoy listener for [guarded attachment downloads](../../../guides/integrations/teams.md#prepare-attachment-downloads).

## Explicit network profiles

Ordinary DNS, model, repository-credential, authentication, channel, workspace-node,
plugin-status, sandbox-preview ingress and gateway/Harness allow policies require the reserved Pod label
`openclaw.dev/network-profile=broad-egress-v1` plus their existing
role, Agent ID, Namespace ID and Agent revision ID selectors. Gateway/Harness peer selectors require the
same profile. Missing, empty or unknown profiles receive no ordinary grant;
default-deny policies still select every Pod in each runtime target.

Compute assigns this profile to ordinary embedded and dedicated workload
templates, preserving routes and ports. Readiness requires
the expected template profile.

Harness Pods provisioned by a SandboxDriver, such as OpenShell, carry
`provider-fenced-v1` instead. The provider fences their egress, so Compute grants
them only Gateway transport and status ingress (`allow-agent-runtime` is
ingress-only for them) and the workspace-node route: no DNS, model or
authentication egress.
Provider Harness readiness and activation reject other Pod profiles.

Policy names stay stable; controller upgrades restart no Pod.
Compute preserves existing namespace policy selectors until recreation. During
Agent preparation, it adds missing DNS ports to the tenant and Gateway policies
with UID/resource-version guards, preserving peers and other rules. Running Pods
retain their templates until Compute prepares a version for their Agent:

- Preparing a version re-renders that Agent's grants and templates with the
  profile; other Agents are untouched. Preparing the selected version again (as
  repository-credential maintenance does) rolls its Pods once.
- When preparation finds an older Gateway Deployment with an unprofiled
  template, Compute preserves its Gateway grants and skips the profile check
  for that Gateway. The stable Agent Service, if present, keeps its selector
  during this preparation. For a
  dedicated replacement, the worker stops predecessors before preparing the
  candidate.

Existing OpenShell Sandboxes are not relabeled because Sandbox names use the
Agent revision ID: redeploy the Agent. For development, follow the
[development recovery procedure](../../../guides/deploy/local-operations.md#build-images-for-local-kubernetes).

The separately installed OpenShell gateway needs separate scoped DNS/API and
callback policies. Its caller, the OpenShell supervisor Pod
(`openshell.ai/boundary-role=supervisor`), carries no `openclaw.dev` labels, so
supervisor-labelled peers admit it; an Agent Gateway admits only its Sandbox's.
Platform services keep their Helm policy selectors.

Profile assignment is a trusted controller decision. The label qualifies a Pod
for network grants but supplies no workload identity or authorization to
request them. Operators must control workload creation, profile-label
mutation and NetworkPolicy writes; this Driver installs no admission controls
for them.

Kubernetes combines grants from every matching policy, so stale or additional
allow policies can bypass this. Inspect installed policies and
[check allowed and denied connections](../../../guides/operate/network-isolation.md)
with NetworkPolicy enforcement.

## Private Agent gateway routes

See [gateway routing with Envoy](../../gateway-routing.md) for shared infrastructure,
service-key bootstrap, TLS, and network enforcement.

Runtime-enabled dedicated Harnesses require private routing and node enrollment
before Compute can prepare or activate them. Missing wiring raises a configuration
error before changing workloads. A dedicated Codex Gateway started through the
managed entry point refuses file reads and saves until its workspace node connects.
Embedded Harnesses can use direct access.

Helm supplies routing at startup. Only outside Helm, select your external
Gateway in the Installation under `drivers.compute.configuration`.

```yaml
gatewayRouting:
  gatewayName: oce-agent-gateways
  gatewayNamespace: openclaw-system
  envoyNamespace: envoy-gateway-system
```

Use the Gateway's actual name and namespace. `envoyNamespace` selects its
proxy Pods. Compute permits Harness egress to those Pods on
`envoyHttpsTargetPort` (default `10443`) before enrollment. Set `endpointPort`
to the client port (default `443`) and arrange forwarding if necessary.
Omit `hostname` for [Service DNS](../../gateway-routing.md#endpoint-and-route).
Two clusters require an explicit name. For Helm, see
[private routing setup](../../../guides/deploy/workspace-routing.md#agent-workspace-files).
Do not put an Agent endpoint, service key, certificate, or file contents into
native Configuration or an AgentRevision.

`getGatewayEndpoint` derives `wss://<hostname>/namespaces/<namespaceId>/agents/<agentId>`
without Kubernetes calls. Preparation/activation reconcile an owned `HTTPRoute`
in the Gateway's physical namespace (control plane: dedicated; data plane: embedded).
It attaches to the Gateway's `https` listener; both rules match its private
hostname and same-namespace Service:

- The exact Agent path rewrites to `/`, preserving workspace-file WSS access.
- A prefix rule below that Agent path rewrites the prefix to `/` and retains
  the suffix for native UI assets, deep links, and WebSocket paths.

OCC bounds proxy requests to the selected Agent base. Public native UI browser
traffic enters through OCC. Keep the Envoy administrative listener and Agent Services private. See
[Agent native admin UI](../../agent-native-admin.md#agent-host-identity).
Namespaces receive the Gateway membership label used by `allowedRoutes`.
Runtime-enabled dedicated versions receive a `/node` route and a
route-specific SecurityPolicy for native device authentication. The
[routing reference](../../gateway-routing.md#native-node-endpoint) owns its
credential boundary and the remaining Harness lifecycle requirements.

The Service and route stay stable across versions; see
[endpoint and route](../../gateway-routing.md#endpoint-and-route). Missing CRDs
or denied worker permissions fail reconciliation rather than disabling routing
silently.

Envoy authenticates the OCC service key and the route rewrites identity headers
([service key and native identity](../../gateway-routing.md#service-key-and-native-identity)).
Native `allowRealIpFallback` accepts Envoy's direct downstream address when OCC
and Envoy share a Pod CIDR. Loopback port-forwarding alone cannot supply native attribution.

## Namespaces and isolation

Single-cluster Compute shares one created or adopted tenant namespace, labeled
`openclaw.dev/namespace=<namespaceId>` and
`openclaw.dev/gateway-namespace=<namespaceId>`. Secret and Configuration Drivers
require one owned storage target; adopted targets require restricted Pod Security.
Discovery excludes OCC's namespace.

Only the experimental two-cluster profile creates `oce-gateways-<hash>` in the
control cluster, with the first 24 hexadecimal characters of `sha256(namespaceId)`.
That target has the storage-role label and omits the tenant discovery label.

Compute prepares quotas, defaults, and default-deny and DNS policies per target.
It sets Restricted Pod Security by default. For a [guarded stock Box tenant](configuration.md#guarded-stock-box-tenant),
Compute verifies the labels that the operator controls.
Dedicated Gateway/Harness Pods, ServiceAccounts, private
PVCs and credential mounts stay separate. Harness projections exclude Gateway
password/channel credentials; OCE does not project Harness model credentials
into dedicated Gateways. Humans with native `operator.write` can separately save
personal model accounts in the Gateway's persistent profile store; those
credentials and session selections survive access withdrawal.
Namespace-wide Pod/Secret privileges, quotas and deletion affect both roles,
so workload managers are trusted for both.
Namespace **and** Pod selectors admit only the Agent's selected Harness revision
on app-server/plugin-status ports. DNS: `agent-<hash>.<harness-namespace>.svc`.
Active Harness Service labels match policy selectors: network-profile,
Namespace, Agent, Agent revision ID and workload-role. Successors change the
selector only at activation; deactivation restores an inactive selector.
Gateway Services use Namespace/Agent/gateway-role labels to match policies
independently of Agent revision ID. These selectors support the
[AWS VPC CNI pre-DNAT policy resolution requirement](https://github.com/aws/amazon-network-policy-controller-k8s#networkpolicy-podselector-must-match-the-target-services-selector).
App-server transport is capability-token `ws://`, not mTLS; cross-cluster
transport and runtime attestation are not implemented.

Stop/retirement retain durable claims. Agent deletion removes owned claims and
credentials by UID regardless of draft execution mode. Namespace deletion removes
managed tenant namespaces or only owned resources in adopted targets, preserving
adopted ownership metadata. Two-cluster deletion also removes the exact-owned
Gateway namespace. Both preserve OCC infrastructure. Missing/foreign targets fail preparation.

Identity labels under `openclaw.dev/` contain full platform IDs for ownership,
discovery and network selectors; resource names use shortened hashes to meet
Kubernetes name limits.

An Installation administrator can select an existing, exclusively dedicated
Kubernetes namespace when creating the OpenClaw Namespace:

```json
{
  "name": "customer-support",
  "existingNamespace": "customer-support-prod"
}
```

Prepare the namespace by annotating
`openclaw.dev/namespace-lifecycle=external`, applying
`pod-security.kubernetes.io/enforce=restricted`,
`pod-security.kubernetes.io/audit=restricted`, and
`pod-security.kubernetes.io/warn=restricted`, and granting the tenant-local
[worker and API RoleBindings](../../../guides/deploy/production-agents.md#grant-tenant-rolebindings).
The worker rechecks
[administrator authorization and foreign ownership](../../security.md#namespace-admission-and-resource-isolation)
before binding the tenant identity; no pause or restart is required.
Missing worker permissions keep provisioning pending; missing API permissions
prevent Configuration access. Docker and external Compute Drivers reject
existing-namespace selection with `409`.

When the controller cannot create namespaces, bind one operator-created
namespace with the Helm value
[`preprovisionedNamespace`](preprovisioned-namespace.md).

Workload Pods use the restricted
[Pod and container hardening](../../security.md#pod-and-container-hardening),
including the optional `runtime.codexSeccompProfile`, which applies only to the
dedicated Codex Agent container. Workloads never receive controller credentials.

For [dedicated Agents on OpenShell](../openshell-sandbox.md#workload-identity),
set Kubernetes Compute's `servicePrincipalCredentials.mode` to `disabled`.
Agent admission rejects token projection for this combination. On supported
deployments, a projected ServiceAccount token is short-lived, audience-scoped
evidence from the issuing cluster. OCC does not accept it to
[authenticate Agent requests](../../authorization.md#principals).

### Limit Worker Namespace writes

By default, the Worker can create, patch and delete Namespaces. After bootstrap,
set the Helm value `namespaceWorker.tenantNamespace` to the Kubernetes name of
one tenant Namespace (`oce-` and 15 hexadecimal digits). The Worker can then
patch and delete only that Namespace and cannot create Namespaces. To provision
another OCE Namespace, clear the value and upgrade the release.

Keep the value in every Helm upgrade. Do not edit the live ClusterRole: a later
upgrade restores the chart's rules or stops with a field ownership conflict.
Helm rejects the value with `preprovisionedNamespace` or an execution cluster.
The Kubernetes-only OpenShell launcher saves it for its bootstrap Namespace.

## Related

- [Driver configuration and troubleshooting](../kubernetes-compute.md)
- [Kubernetes security controls](../../security.md)

## Teams callbacks

The Teams Channel Driver declares its callback, so Compute publishes the
[callback route](../channel.md#callback-ingress) for each Dedicated Agent that
serves Teams. The route accepts only `POST` at
`/namespaces/<namespace-id>/agents/<agent-id>/channels/msteams` on the
`channels` public domain and rewrites it to the native `/api/messages` handler.
The Teams SDK validates Microsoft's bearer token. See
[Teams setup](../../../guides/integrations/teams.md) for the public hostname and
credentials.
