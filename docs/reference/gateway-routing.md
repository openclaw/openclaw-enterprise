# Gateway routing with Envoy

The OpenClaw Control Plane (OCC) reaches Agent Gateways through a private
Envoy HTTPS listener on Kubernetes. An optional [public listener](#public-domains)
serves isolated preview assets. Keep administration private.

See [private setup](../guides/deploy/workspace-routing.md#configure-private-routing),
[HTML previews](../guides/deploy/native-admin.md#enable-html-previews),
[routing changes](../guides/deploy/gateway-routing-upgrade.md) and
[workspace permissions](agents.md#workspace-files).

## Resources and ownership

| Owner                     | Resources or responsibility                                                                                                                                          |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Installation operator     | Envoy Gateway and cert-manager controllers, Gateway API CRDs, an existing GatewayClass, enforced NetworkPolicies, the service-key Secret, public DNS and public TLS. |
| Helm chart                | Shared Gateway, EnvoyProxy, SecurityPolicy, certificates and optional CA issuers, API/worker credential mounts, and controller/Envoy NetworkPolicies.                |
| Kubernetes Compute Driver | Tenant attachment labels, Agent HTTPRoutes and route-specific SecurityPolicies, gateway Services, and tenant NetworkPolicies through worker reconciliation.          |
| OCC API                   | Caller authorization, endpoint derivation through Compute, and native file RPCs using the mounted service key.                                                       |
| OCC worker                | Compute enrolls native nodes with the mounted service key and that Agent revision's enrollment Secrets.                                                              |

Proxy Pods inherit `controlPlane.nodeSelector`, keeping credential checks on the
trusted OCC pool. Run Envoy Gateway and cert-manager controllers on trusted
nodes too.

The shared Gateway and certificate resources are in the Helm release namespace.
Envoy's proxy Service and Pods are in `envoyNamespace`. Each Agent's HTTPRoute
and gateway Service are in its tenant namespace, or for a dedicated Agent in the
two-cluster profile, its `oce-gateways-<hash>` namespace in the control cluster.
The installer needs
permission to create the shared resources, including the NetworkPolicy in the
Envoy namespace. The worker needs tenant HTTPRoute and SecurityPolicy permissions; the API does
not need to write routes or execute commands in gateway Pods.

## Endpoint and route

The private endpoint is:

```text
wss://<hostname>/namespaces/<namespaceId>/agents/<agentId>
```

With no explicit hostname, Helm and Compute independently derive:

```text
serviceName = occ-gateway-<first 12 hex characters of SHA-256(gatewayNamespace/gatewayName)>
hostname    = <serviceName>.<envoyNamespace>.svc
```

Pod DNS search resolves the Service without a fixed cluster suffix.
For Helm, use lowercase DNS names covered by the certificate that resolve
to Envoy. The chart requests DNS subject alternative names (SANs) and
refuses addresses, including shorthand IPv4.

`getGatewayEndpoint(revision)` derives the URL without reading Kubernetes,
checking readiness or storing an endpoint. Compute attaches an HTTPRoute
to the shared `https` listener. It matches the exact hostname and targets
the local Agent Service. The exact Agent path rewrites to `/`. A prefix
rule preserves native UI suffixes. See the
[Kubernetes route rules](drivers/kubernetes-compute/networking-and-isolation.md#private-agent-gateway-routes).
TLS ends at Envoy. From there, plaintext HTTP and WebSocket traffic to the
gateway is restricted by NetworkPolicy.

The URL stays stable across Pod changes. Preparing an Embedded replacement
leaves the serving revision's routes intact. Dedicated replacement has a
[stop boundary](agents/planned-replacement.md). Before changing the shared
backend, Compute withdraws obsolete routes and their authentication exceptions.
If the write fails after withdrawal, access can stay closed until retry even
if the old Pod still runs. Runtime audit adds a private path per revision for
[message lookup](../flows/audit-ledger.md#5-evidence-reads-retain-exact-authorization).

### Native node endpoint

Compute enrolls workspace nodes through Envoy on both control planes.

Runtime-enabled dedicated versions also receive an exact `/node` route and an
exact `/node/__openclaw__/worker` route under the same Agent URL, hostname and
`https` listener, plus `/node/__openclaw__/worker-bundle/v1/` and
`/node/__openclaw__/worker-transfer/v1/` prefix routes. All use the same backend
Service; the worker routes rewrite to OpenClaw's `/__openclaw__/` ingress paths.
Envoy strips OCC identity, API keys, browser delegation, cookies,
forwarded identity, scopes and Tailscale identity. It sets `x-real-ip`
from the downstream socket. It strips `Authorization` on the exact node
and worker routes. The bundle and transfer prefixes retain `Authorization`
for their own one-time bearer tokens. None grants OCC identity.

Compute attaches a tenant-local SecurityPolicy with no authentication fields
to this node HTTPRoute. Envoy Gateway v1.6.7 replaces the entire inherited
Gateway policy at this more specific scope, so the node route does not require
the OCC service key. Native OpenClaw verifies the signed device identity and
node-only bootstrap or device token. Invalid credentials and attempts to use
node credentials as an operator fail at the native Gateway. Worker callbacks
authenticate their first WebSocket frame with the Gateway-minted, session-bound
worker admission credential; the Harness never receives the OCC service key.

Dedicated Codex also receives a POST-only
`/node/__openclaw__/native-hook/` prefix, rewritten to
`/__openclaw__/native-hook/`. It preserves the Authorization header while
removing the administrative identity headers listed above. OpenClaw authenticates
each callback with its per-relay capability and generation; this route does not
grant node or operator access. Compute derives the callback URL from this Agent's
private endpoint and refuses a caller-selected override.

The Gateway delivers each hook capability through its authenticated Codex
app-server connection. The Harness stores it under `.oce-native-hooks` in its
HOME (a SandboxDriver's `harnessHome`, else `/home/node`), outside the workspace
and file-transfer roots. This directory is Harness runtime state (on OpenShell, the
version's runtime PVC subpath). Each Codex start replaces it with an empty private
directory. It is not an isolation boundary against compromised Harness code running as
the same user. Gateway checks bind each
capability to this Agent's live provider/relay and exact generation; it grants
neither another Agent's callbacks nor node or operator access. Native hooks use the installation's public CA bundle
(the node's CA) with normal HTTPS certificate verification.

After a Dedicated stop, failed preparation leaves routes withdrawn.
Deploy a valid revision to recover.
The Compute enrollment path also admits Harness egress to this installation's
Envoy Pods on the configured HTTPS target port. File, Memory and Skills access
use the enrolled node. Dedicated Gateway does not mount the Harness workspace
or generated-image directories; sessions stay in Gateway private storage.
For verification, see the
[enrollment trace](../flows/workspace-files.md#6-compute-resolves-a-route-and-occ-loads-the-current-key)
and [routing tests](../testing/kubernetes.md#private-gateway-routing).

## Service key and native identity

Create a dedicated Opaque Secret in the release namespace. Store 32 random
bytes as hex without a trailing newline under `occ`. See
[setup commands](../guides/deploy/workspace-routing.md#configure-private-routing).

Helm mounts that Secret into the OCC API and worker at
`/etc/openclaw/gateway-api-key/key` and sets `OCC_GATEWAY_API_KEY_PATH`.
The Gateway-level SecurityPolicy references the same Secret. OCC reads the key
for each operation and sends it as `x-api-key`. Envoy validates and strips that
header before forwarding.

The tenant-worker role grants Secret get/create/update/delete for admitted Gateway
credential delivery and Compute-owned node enrollment. Operators bind this role
only in approved tenant runtime namespaces; the chart creates no
cluster-wide binding for it. The worker
is part of the trusted control plane. Harnesses receive a node-only setup code
and public CA bundle, never this administrative service key.

The machine HTTPRoute sets `x-occ-identity: occ-workspace-files`, `x-openclaw-scopes:
operator.admin` and direct-connection `x-real-ip`, removing `authorization`,
`cookie`, `x-forwarded-for`, `forwarded`, and `x-occ-browser-key`. Compute renders `network.gatewayTrustedProxyCidrs`,
`allowRealIpFallback: true`, and the machine identity's exact `operator.admin` grant.
Agent Configuration may add human grants, never replace machine access or
Driver-owned trust. Humans use [OCC browser delegation](#native-admin-ui-routing)
or [separate static-user ingress](drivers/kubernetes-compute/gateway-authentication.md#human-ingress).
Loopback access requires the Driver-managed password's
[environment SecretRef](drivers/kubernetes-compute/storage-and-credentials.md#runtime-credentials).
Keep that password separate from the Envoy service key. See
[proxy trust setup](../guides/deploy/workspace-routing.md#configure-native-gateway-authentication).

This key grants native administrative access across the Installation's routed
gateways. OCC separately checks the caller's exact Agent permission. Keep the
key separate from Better Auth, provider, and native Agent credentials. Agent
Gateway and Harness Pods never receive it.

## TLS and certificate lifecycle

In default `gatewayRouting.private.tlsMode: cert-manager` with an empty
`issuerRef.name`, Helm creates a namespaced SelfSigned Issuer,
root CA Certificate, and CA Issuer for the listener certificate;
cert-manager generates and renews key material.

| Certificate | Requested lifetime | Renew before expiry | Additional settings                                     |
| ----------- | ------------------ | ------------------- | ------------------------------------------------------- |
| Root CA     | 87,600 hours       | 720 hours           | ECDSA P-256; `isCA: true`; key rotation policy `Never`. |
| Listener    | 2,160 hours        | 720 hours           | DNS name equals the routing hostname.                   |

API and worker Pods mount only the root Secret's public `tls.crt` as `ca.crt`
via `NODE_EXTRA_CA_CERTS`, waiting for the Secret before starting. The CA
signing key is never mounted into OCC. Standard CA and hostname verification
remain enabled without leaf pinning.

For an external issuer, set `issuerRef.name`, `kind`, and `group`.
With `tlsMode: existingSecret`, Helm omits Issuers and Certificates; supply
`tlsSecretName` (`tls.crt`, `tls.key`) with empty `issuerRef.name` — the
operator or local launcher owns provisioning, trust distribution, and rotation.
In either mode, set `caSecretName` and `caSecretKey` together for extra public
CA trust (otherwise Node uses default trust). Keep CA, listener, service-key,
and credential Secrets distinct.

Overlap procedures require an already-selected external issuer. Generated-CA
migration is unqualified; the chart rejects a separate bundle without
`issuerRef.name`.

OCC rereads the service-key file per operation, allowing projected Secret
updates without API restart once Envoy observes them (not atomic across both).
CA changes require restarting API/worker Pods and replacing Harness workloads,
which snapshot trust at launch. Same-CA listener renewal needs no trust change.

## Routing configuration

Set `gatewayRouting.envoyImage` to an approved digest reference to pin the
Gateway data plane in the chart's EnvoyProxy. Omit it to leave image selection
to Envoy Gateway. This setting is independent of the channel egress image.

When Helm runs OCC, configure routing **only in Helm values**. Startup rejects
`drivers.compute.configuration.gatewayRouting` in the Installation, even when
routing is disabled. The check Job, API and worker derive the same Kubernetes
Compute settings. Restart consumers after changes. Startup leaves the
Installation Secret intact. Outside Helm, use the
[Compute fields](drivers/kubernetes-compute/configuration.md#private-routing)
for external routing, or omit them for direct access.

Under Helm `gatewayRouting`, `enabled` defaults to `true`. Disabling it omits
the Gateway, requires empty public domains and retains direct client checks.
With routing enabled, omit Compute `network.gatewayClients`.

| Setting                                       | Default or requirement                                                                                                                  |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `gatewayClassName`                            | Required existing Envoy GatewayClass.                                                                                                   |
| `gatewayName`                                 | `<release>-agent-gateways`. Use a DNS-safe Kubernetes name up to 63 characters.                                                         |
| `envoyNamespace`                              | `envoy-gateway-system`. One DNS label.                                                                                                  |
| `envoyGatewayPodLabels`                       | Select the Envoy Gateway controller for egress.                                                                                         |
| `serviceType`                                 | `ClusterIP` by default. With `NodePort` or `LoadBalancer`, isolate the private listener.                                                |
| `tenantGatewayPort`                           | `8080`. Must match Compute `network.gatewayPort`.                                                                                       |
| `private.hostname`                            | Service DNS. Two clusters require an explicit DNS name.                                                                                 |
| `private.apiKeySecretName`                    | Required service-key Secret.                                                                                                            |
| `private.tlsMode`                             | `cert-manager` (default) or `existingSecret` (omits Issuers and Certificates).                                                          |
| `private.tlsSecretName`                       | `<gatewayName>-tls` (truncated to 63 chars without trailing hyphens); required for `existingSecret`.                                    |
| `private.certificateProfile`                  | Empty; requires `cert-manager` mode. See [external-issuer profile](../flows/private-gateway-certificate.md#configuration-and-recovery). |
| `private.issuerRef`                           | Empty generates CA (`cert-manager`); external defaults `ClusterIssuer`/`cert-manager.io`; empty for `existingSecret`.                   |
| `private.caSecretName`, `private.caSecretKey` | Optional pair for external issuer or `existingSecret` public CA trust.                                                                  |
| `private.remoteNodeCidrs`                     | No remote nodes. Use IPv4 or IPv6 CIDRs. No `/0`.                                                                                       |
| `private.listenerPort`                        | Service port `443`. Helm derives the Pod port for NetworkPolicy.                                                                        |
| `private.endpointPort`                        | Client port defaults to the listener port. Arrange external forwarding yourself.                                                        |
| `public.listenerPort`                         | Service and Pod port `8443`. Use at least `1024`, distinct from both private listener and target.                                       |
| `public.externalPort`                         | Advertised HTTPS port `443`.                                                                                                            |

Use decimal TCP ports from 1 to 65535 without leading zeros.
Helm follows Envoy Gateway v1.6.7. For a private listener below 1024, it adds
10000 to get the Pod port (443 becomes 10443). Otherwise both ports match.
Verify Service forwarding. Helm rejects Envoy management ports 19000–19003
for both listeners' Pod traffic. Keep Agent port 18791 for runtime status.
With previews, `tenantGatewayPort` cannot be 18790 or 65535 either.

### Public domains

Omit `public.domains` or use `[]` for private access alone. Otherwise Helm adds
one `public` HTTPS listener without a hostname. It needs a separate
`public.tlsSecretName` in the release namespace covering every public name,
and nonempty `public.ingressPeers` restricted to trusted ingress.
For example, `*.public.example.com` covers generated preview names and
`channels.public.example.com`. Include other names on the same certificate.

Use a scoped `ipBlock` or selectors. Both remote nodes and public peers
exclude `/0` and its IPv4-mapped `/96` equivalent. Selector peers need a
namespace or Pod `matchLabels`, `In` or `Exists` constraint. Checking only
that the namespace name label exists admits every namespace. Both selectors
in one peer must match. Each peer can reach both purposes. Enforce finer
restrictions at ingress.

Each domain entry takes only `hostname` and `purpose`. Use each purpose at most once.

- `sandbox` requires `*.` and a suffix with at least two labels and at most
  214 characters. Keep it disjoint from the session cookie domain in both
  directions. Host-only exchange refuses previews.
- `channels` requires an exact name. It can share the wildcard suffix except
  for reserved `agent-<32 lowercase hex digits>` names. **No bundled transport
  publishes an inbound callback.** A domain alone cannot guarantee provider
  authentication or prevent another handler from claiming a rewritten path.
  [Slack Socket Mode](drivers/slack-channel.md) needs no public listener.
  See [Callback ingress](drivers/channel.md#callback-ingress) before installing a callback Driver.

Use distinct lowercase DNS names (253 characters total, 63 per label) outside
private, admin and cookie scope. Exclude addresses, numeric or `0x` address
suffixes, trailing dots, ports, paths and schemes.

## Network enforcement and failures

On the private target port, Envoy admits selected OCC Pods, Harnesses and
OpenShell supervisors in attached namespaces, and configured remote nodes.
The attachment label also limits HTTPRoutes. Envoy egress permits tenant
Gateways, configured DNS and its control plane. Require enforcing NetworkPolicies
and restrict writes to labels, routes, policies and native Configuration.
Real-IP fallback requires a nonloopback OCC source.

| Symptom                                            | Check                                                                                                   |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Helm render fails                                  | Required GatewayClass/service-key settings and distinct Secret names.                                   |
| API Pod waits or startup fails                     | Service-key/root-CA Secret availability and valid key-file contents.                                    |
| Agent reconciliation fails                         | Routing/native-auth configuration, installed CRDs, and worker RBAC.                                     |
| Workspace API returns `503 DEPENDENCY_UNAVAILABLE` | Endpoint support, active gateway, DNS, TLS trust, key agreement, route attachment, and NetworkPolicies. |
| A write returns `503 UNKNOWN_OUTCOME`              | Read the file before deciding whether to resubmit; OCC does not replay uncertain writes.                |

The Kubernetes Driver implements the optional `ComputeDriver.getGatewayEndpoint`
method. It returns no endpoint when routing is not configured. The Docker Driver
does not implement this method; exposing its gateway port on localhost does
not enable workspace-file access through OCC.

## Native admin UI routing

Route browser hosts under `agentNativeAdmin.domain` to OCC. OCC authenticates
the session, checks Agent access and strips browser credentials. In shared-cookie
mode, trust every host under the common Console and Agent suffix. See
[session modes](agent-native-admin.md).

Both browser modes use the private Compute browser endpoint:

```text
wss://<private-host>/native-browser/namespaces/<namespaceId>/agents/<agentId>
```

OCC resolves the exact Agent and selected revision before proxying. It uses
HTTPS for browser HTTP traffic. Both browser rules
require a [delegated subject](drivers/kubernetes-compute/gateway-authentication.md#occ-browser-delegation)
and the service key. A machine identity must use its own route, even with
a valid key. OpenClaw checks the revision credential and scope. Machine and
node routes strip the delegation credential.

## Public preview routing

For Dedicated Agents with a compatible runtime, Compute replaces `*` with
`agent-` and the first 32 lowercase hex digits of SHA-256 over
`namespaceId/agentId`. The origin survives revision changes. Compute sets
`mcp.apps.sandboxOrigin` and `sandboxPort` (`network.gatewayPort + 1`) and rejects
conflicting values. Embedded Agents retain native settings.

Only GET and HEAD for that exact host attach to `public`. The route strips cookies,
`Authorization`, API keys, delegation, identity, scope, Tailscale and untrusted
forwarding headers. It sets `x-real-ip` from the direct peer. Its SecurityPolicy
overrides the service key for the preview server alone. OpenClaw serves shell and renderer assets,
enforces iframe isolation and delivers private content through authenticated
native UI access.

Helm grants shared Envoy egress to the preview port only for `sandbox`.
Compute owns each Agent's Service. After rollout and readiness it publishes
the route and grants ingress only to the serving revision. Stopping one Agent preserves other
Agents' access.

## Route-specific exceptions

Node, preview and callback SecurityPolicies exempt an HTTPRoute by name. Compute
withdraws stale owned exceptions before repair and preserves newer revisions.
It verifies the owned route, Service UID, revision and rules before granting
an exception. It records the route UID as policy owner and checks both
resources again. Reserve writes for trusted controllers. Verify attachment
and enforcement
[before admitting traffic](../guides/deploy/gateway-routing-upgrade.md#reconcile-and-verify).

On withdrawal, Compute checks ownership and revision and deletes by UID
and resource version. It confirms route removal before deleting associated
policies. A finalizer can delay cleanup. Retry after resolving it.

## Source and verification

- [Helm values](../../deploy/helm/openclaw-enterprise/values.yaml),
  [routing resources](../../deploy/helm/openclaw-enterprise/templates/gateway-routing.yaml),
  [routing validation](../../deploy/helm/openclaw-enterprise/templates/_gateway-routing.tpl),
  and [API mounts](../../deploy/helm/openclaw-enterprise/templates/deployments.yaml).
- [Kubernetes route contract](drivers/kubernetes-compute/networking-and-isolation.md#private-agent-gateway-routes)
  and [workspace-file execution flow](../flows/workspace-files.md).
- [Private-routing testing](../testing/kubernetes.md#private-gateway-routing).
