---
status: Proposed
implementation_status: Not implemented
author: kevinlin-openai
---

# Proposal: Private and public Gateway routing

- **ID:** RFC-20261203-gateway-routing-domains
- **Created:** 2026-12-03
- **Last updated:** 2026-12-03

## Decision

Keep one private HTTPS listener on the shared Envoy Gateway when
routing is enabled. This listener is required. Add one optional public HTTPS listener. Operators list
public domains in Helm. Each entry enables a purpose. Kubernetes Compute
selects the exact routes, backends and authentication rules for that purpose.
Agents cannot choose a public host, path, authentication exemption or backend.

On [main at 629bfb87f3](https://github.com/openclaw/openclaw-enterprise/commit/629bfb87f3d5e074f16d4abbd0794229ea32131c),
[Gateway routing](../../docs/reference/gateway-routing.md) has a private
listener and an optional HTML preview listener. Operators enter the preview
domain in both Helm and the Installation.
[The callback RFC](https://github.com/openclaw/openclaw-enterprise/pull/7806)
proposes another listener for messaging providers.
[The Teams PR](https://github.com/openclaw/openclaw-enterprise/pull/7771)
implements that proposal on its branch. This RFC keeps their exact callback
route and provider authentication requirements. It proposes a different
listener and configuration contract. Provider implementation, outbound
channel traffic and arbitrary public webhooks are outside this decision.

## Helm configuration

This example assumes the Console and native admin share cookies under
`oce.example.com`. The operator sends public HTTPS traffic on port 443 to
Envoy on 8443. The private Service port 443 reaches Envoy on 10443.

```yaml
gatewayRouting:
  enabled: true
  gatewayClassName: eg
  gatewayName: oce-agent-gateways
  envoyNamespace: envoy-gateway-system
  serviceType: ClusterIP
  tenantGatewayPort: 8080

  private:
    hostname: gateway.internal.example.com
    tlsSecretName: oce-private-tls
    apiKeySecretName: occ-private-gateway-key
    listenerPort: 443
    targetPort: 10443
    remoteNodeCidrs: []
    issuerRef:
      name: "" # Generate a private CA
      kind: ClusterIssuer
      group: cert-manager.io
    caSecretName: ""
    caSecretKey: ""

  public:
    listenerPort: 8443
    tlsSecretName: oce-public-tls
    ingressPeers:
      - namespaceSelector:
          matchLabels:
            kubernetes.io/metadata.name: ingress-nginx
        podSelector:
          matchLabels:
            app.kubernetes.io/name: ingress-nginx
    domains:
      - hostname: "*.public.example.com"
        purpose: sandbox
      - hostname: channels.public.example.com
        purpose: channels
```

| Configuration                                                     | What Helm renders and Compute can publish                          |
| ----------------------------------------------------------------- | ------------------------------------------------------------------ |
| `enabled: false`                                                  | No chart Gateway. Reject a nonempty public list.                   |
| Enabled (default), `public` or `domains` absent, or `domains: []` | Private only. No public Secret or peers required.                  |
| Only `sandbox`                                                    | Private and public. Eligible Agents get preview routes.            |
| Only `channels`                                                   | Private and public. Only admitted callback transports get routes.  |
| Both purposes                                                     | The same two listeners. Each purpose retains its own route checks. |

With routing enabled, Helm always renders the private listener. Keep the
[chart defaults](../../docs/reference/gateway-routing.md#routing-configuration),
including `<release>-agent-gateways` and shared `envoyGatewayPodLabels`.
Require an existing GatewayClass and the private service-key Secret with key
`occ`. Empty private hostname and TLS Secret name retain Service DNS and
chart naming. An empty issuer name selects the generated CA.
Only an external issuer permits the optional CA Secret name and key. Supply
both together. Remote node CIDRs default to none. Continue to reject `/0`.

Use the ports shown by default. Validate TCP ranges and the actual Service to
Pod mapping. `private.targetPort` tells NetworkPolicy which port Envoy uses.
Changing this number cannot remap Envoy. Require an unprivileged public listener
port distinct from both private ports. Allow optional `public.externalPort`
(default 443) for installations that advertise another HTTPS port. Use it in
external URLs. Keep `ClusterIP` by default. Operators who expose the Service
must keep its private port inaccessible from public networks.

### Domain rules

Validate the list in Helm and again in Compute. Accept only `hostname` and
`purpose` per entry. Initially allow one entry per purpose so each Agent has
one canonical preview origin and each callback has one advertised URL.
Reject duplicates, unknown purposes and ambiguous names in any list order.

- Use lowercase DNS names with valid labels and lengths. Reject addresses,
  numeric or `0x` final labels, trailing dots, ports, paths and schemes.
- Require exactly one leading `*.` for `sandbox`. Limit the suffix to 214
  characters. For `channels`, require an exact name. It can sit under the
  wildcard. Reject a callback name there with an `agent-<32 lowercase hex>`
  label. Compute reserves that entire set, even before an Agent exists.
- Keep public names separate from private and admin hosts. Keep the preview
  suffix disjoint from the shared cookie domain in both directions. Also
  exclude callback hosts from session cookie scope. Reject previews in
  [host-only exchange mode](../../docs/guides/deploy/native-admin.md#enable-html-previews).

Require one distinct operator TLS Secret in the release namespace for public
traffic. In the example, the certificate name `*.public.example.com` covers
both a generated single-label preview host and `channels.public.example.com`.
For unrelated domains, include both names in the certificate. The operator
provides DNS and verifies the served chain and names before opening ingress.
Keep ingress closed on a missing Secret, invalid certificate or failed attachment.

## Request handling

The dashed paths show the proposed public routes.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    fontSize: 14px
    edgeLabelBackground: "#FFFFFF"
  flowchart:
    curve: linear
    nodeSpacing: 28
    rankSpacing: 32
---
flowchart TB
  Private["OCC and admitted nodes"] --> HTTPS["<b>Private Envoy listener</b><br/>https · 443"]
  Edge["Trusted public ingress"] -.-> Public["<b>Public Envoy listener</b><br/>public · 8443"]
  HTTPS -->|Private routes| Gateway["<b>Agent Gateway</b><br/>Main port · 8080"]
  Public -.->|Exact provider callback| Gateway
  Public -.->|Preview GET or HEAD| Preview["<b>Agent preview server</b><br/>Separate port · 8081"]
  classDef existing fill:#EBF3F0,stroke:#7F9D93,color:#2B4038
  classDef proposed fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-dasharray:4 4
  class Private,HTTPS,Gateway,Preview existing
  class Edge,Public proposed
```

Keep the private section name `https`. Envoy checks and removes the OCC
service key by default. Machine routes set the trusted identity. Only browser
routes preserve the delegated credential and scopes after OCC authorizes the
session. Keep the node route exception, identity stripping, device verification
and route-specific worker credentials. Private peers and remote node CIDRs
retain their existing access on the private target port.

A [Gateway API listener](https://gateway-api.sigs.k8s.io/docs/concepts/hostnames/)
has at most one hostname. Omit it on `public`. Restrict attachment to labeled
namespaces. Reserve labels, route and policy writes for trusted controllers
through cluster permissions and admission. Namespace selection alone is insufficient.
Require explicit listener sections on **all** routes. Compute sets
`parentRefs[].sectionName: public` and one exact hostname per public HTTPRoute.
Use the wildcard for name generation, DNS and TLS. Never install a
wildcard route, a default backend or a fallback to private routing. Reject
conflicting routes. Unknown hosts and unmatched requests reach no backend.

Require explicit, nonempty `ingressPeers` for public routing. Reject unrestricted
peers, including empty rules and all-address CIDRs. The
example selects Pods matching both selectors. NetworkPolicy permits each peer
to reach **both purposes** on this port. It grants no private access. Installations that need separate
network peers must enforce that distinction at trusted ingress or keep one
purpose off. Ingress must validate the requested authority against TLS server
name, preserve it upstream, verify TLS and limit requests, bodies and
connections. Public traffic shares Envoy capacity with private traffic.

For public traffic, override the inherited SecurityPolicy only on each Compute
HTTPRoute. Check that the override takes effect. Strip cookies, API keys, delegated
credentials, identity, scope, Tailscale and untrusted forwarding headers.
Derive client address from the trusted hop. Drop Authorization unless the
provider requires it. A public request never receives OCC identity.

### HTML previews

For a Dedicated Agent, replace `*` with `agent-` and the first 32 lowercase
hex digits of SHA-256 over `namespaceId/agentId`. For example, the resulting
host can be `agent-0123456789abcdef0123456789abcdef.public.example.com`.
Keep this origin stable across revisions. Only GET and HEAD reach the separate
preview server. Compute owns `mcp.apps.sandboxOrigin`, `mcp.apps.sandboxPort`,
the Service port and the matching ingress and egress grants. Only previews
require a compatible preview runtime and a valid `network.gatewayPort + 1`
other than the reserved 18791. Reject conflicting Agent settings. Keep private
HTML delivery through the authenticated native UI and runtime iframe isolation.
Embedded Agents keep their existing behavior.

### Channel callbacks

Require an explicit Compute rule per supported provider transport and an
enabled provider on the serving Agent revision. Bind the exact Namespace and
Agent path to that Agent's Service. Refuse deployments that require an unavailable
callback. Outbound transports such as Slack Socket Mode need no public route.

For example, the Teams proposal admits only
`POST /namespaces/<namespace-id>/agents/<agent-id>/channels/msteams` on
`channels.public.example.com`. Replace the entire path with `/api/messages`
on that Agent's Gateway. Refuse ambiguous encodings, alternate paths and
protocol upgrades. Preserve the signed inputs required by the provider. For
Teams, pass the bearer token to the SDK. It must verify signature, issuer and
the configured app audience. Enforce applicable tenant, sender and
conversation permissions before work starts. A matching URL grants no authority.

Require exclusive handler ownership for as long as the route exists. In the
[pinned Gateway](https://github.com/openclaw/openclaw/blob/67f29364a94a82f93ca37e28f7e2d980ae05205a/src/gateway/server-http-request.ts#L473),
native hooks can claim a path before ordinary plugin dispatch. For example,
enabled `hooks.path=/api` can claim `/api/messages`. Check effective settings,
including overrides. Refuse overlaps and prevent later edits or reloads from
changing dispatch while exposed. If ownership cannot be guaranteed, keep the
route closed. A path rewrite alone cannot establish which handler authenticates.

## Interface changes

### APIs

No OCC endpoint changes. External callbacks terminate at the selected Agent.
Driver configuration inspection shows the effective settings.

### IAM

No changes. Keep existing exact Agent and credential permissions. The callback
confers no OCC permissions.

### Database entities

No changes.

### Driver contracts

Keep the [Kubernetes Compute](../../docs/reference/drivers/kubernetes-compute/configuration.md)
private fields under `drivers.compute.configuration.gatewayRouting`. Match
Gateway name, release namespace, Envoy namespace and effective private hostname
as today. Match `envoyHttpsTargetPort` to `private.targetPort` and
`network.gatewayPort` to `tenantGatewayPort`. Keep `endpointPort` as the
client port (default 443). Verify forwarding if it differs from the listener.

For the example, the operator supplies only these routing fields in the
Installation (assuming release namespace `oce`). Other Compute settings,
including `network.gatewayPort`, remain required as today.

```yaml
# drivers.compute.configuration
gatewayRouting:
  gatewayName: oce-agent-gateways
  gatewayNamespace: oce
  envoyNamespace: envoy-gateway-system
  hostname: gateway.internal.example.com
```

Use Helm as the only source of public domains for a chart-managed Gateway.

1. Extend [the chart expectation](../../deploy/helm/openclaw-enterprise/templates/_helpers.tpl)
   in `OCC_CHART_GATEWAY_ROUTING` with the expected ports and normalized
   `public: {domains, externalPort}`, including an explicit empty list.
   TLS material and peers stay with Helm. Reject an older expectation missing
   the list so that an upgrade cannot silently disable previews.
2. Today [startup](../../apps/controller/src/composition/installation-fields.ts)
   only compares private identity after Driver selection. Instead,
   [compose](../../apps/controller/src/composition/installation-config.ts)
   a copy of the bundled Kubernetes selection with that public object **before**
   schema validation and the inspection snapshot. Use the same result for the
   upgrade check, API admission and worker. Leave the Installation Secret intact.
3. Reject duplicate Installation input (even if equal), malformed expectations, private
   mismatches and nonempty domains without compatible Kubernetes routing.
   For externally managed Gateways with no chart expectation, accept the same
   `gatewayRouting.public` object in the Installation alone. Omission enables
   no public routes. Operators enforce equivalent edge controls and supply
   the same listener sections. Other Drivers stay unchanged.

The shared Compute and Channel Driver interfaces stay unchanged. The upgrade
check reads configuration. It cannot verify live routes or certificates.

## Migration and withdrawal

First migrate private routing and previews with matching chart and controller
versions. Qualify callbacks separately. The implementation plan must cover
[profile rendering](../../scripts/render-installation-profile.ts), upgrade
validation and operator guides. Reject obsolete keys with replacement paths.
Start from fresh chart defaults.

- Move flat Helm `hostname`, `tlsSecretName`, `apiKeySecretName`,
  `remoteNodeCidrs`, `issuerRef`, `caSecretName` and `caSecretKey` under
  `private`. Rename `envoyHttpsTargetPort` to `private.targetPort`. Keep the
  private listener at 443 during migration.
- For enabled Helm `sandbox`, move the listener port, TLS Secret and peers to
  `public`. Convert bare domain `d` to `*.d` with purpose `sandbox`. Omit
  the entry when disabled. Remove both old sandbox blocks. Transfer any
  Compute `sandbox.publicPort` to `public.externalPort`. Move the domain into
  the Installation only for external Gateways. Add callbacks separately.

[Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts) must
remove routes it no longer needs. Follow the serving Deployment. A failed
candidate must preserve the serving routes. On withdrawal, stop or deletion,
check ownership, revision and UID. Delete the route before its policy. Then
remove unused preview ports and network grants. Retirement must preserve newer resources.

The Agent Service can outlive a revision. Before switching to a backend that
cannot safely serve an existing callback, confirm that Envoy has withdrawn
that route and drained requests. A Kubernetes deletion request is insufficient.
Keep incompatible backends out of service on uncertainty. Publish only when
every reachable backend enforces the intended handler and provider policy.

Changing Helm values alone cannot revoke an attached route on a shared port.
Use a controlled upgrade for migration, removal, rename and re-enablement.

1. Block affected traffic at every trusted ingress first. Close the whole
   public port if isolation is uncertain. Keep access closed on failure.
   Before removing callbacks, deploy revisions without the dependent transport
   or stop those Agents. Finish outstanding operations and stop old workers.
2. Apply the new configuration and restart the API and workers. Use OCC to
   redeploy each affected serving Agent to reconcile routes and origins.
   Include Agents with unchanged files. Check stopped Agents for incomplete cleanup.
   Remove stale attachments, including the old `sandbox` section. Removing the
   last domain removes the public listener and peer grant. Before disabling
   routing entirely, finish cleanup while Compute still has routing and access.
3. Verify obsolete URLs fail and only current serving routes attach before
   reopening traffic. Update provider registrations when URLs change. For rollback,
   keep ingress closed, restore matching values, image and Installation, then
   repeat reconciliation and verification. Do not restore revoked access.

## Simplifications

One public port removes a listener, peer list and certificate configuration
from the combined proposals. Putting callbacks on the private port would expose
administrative traffic to public peers. A single wildcard proxy would lose
per-Agent backend and authentication checks. No new registry or polling service
is needed.

## Acceptance Criteria

These are implementation requirements. No runtime qualification accompanies this RFC.

- **AC-1.** Render all rows in the configuration table. Exercise upgrade checks
  and both startup paths. Verify matching effective settings, external ownership
  and refusal of invalid, mixed or conflicting inputs.
- **AC-2.** On an enforcing Kubernetes cluster with real Envoy, DNS and TLS,
  check attachments, certificates and allowed and denied peers. Verify private
  machine, delegated browser and node operations and denials. Try forged headers,
  wrong authorities and private paths through public ingress. Verify no private
  access and no forwarded identity. Include a missing or wrong certificate.
- **AC-3.** As an authorized user, open HTML for two Agents. Verify distinct
  origins, no session cookie, only preview assets and no administrative access.
  Confirm unknown hosts, extra DNS labels and unsupported methods reach no backend.
- **AC-4.** Before enabling a provider, demonstrate authorized delivery through
  its real service. Show rejection without work for invalid credentials, wrong
  audience or sender, path variants and conflicting handlers. A valid native
  hook credential must never start work through a callback.
- **AC-5.** Upgrade a preview installation. Fail a candidate, replace and stop
  Agents, remove each purpose independently, then remove both. Send callbacks
  during an incompatible switch and verify no other handler runs. Interrupt cleanup,
  retry, re-enable and roll back. Record redacted route status and request outcomes.
  Verify surviving routes work and stale access stays closed.

## Open decisions

Maintainers must decide whether shared capacity and ingress limits suffice
for the first callback deployment. Provider owners must establish how their
runtime preserves exclusive dispatch under configuration changes before
publication. Separate peer sets and multiple aliases per purpose remain deferred.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-03 11:49 — Propose private and shared public Gateway routing against `629bfb87f3`.
