---
status: Proposed
implementation_status: Not implemented
author: kevinlin-openai
---

# Proposal: Private and public Gateway routing

- **ID:** RFC-20261203-gateway-routing-domains
- **Created:** 2026-12-03
- **Last updated:** 2026-12-03
- **RFC PR:** [#8072](https://github.com/openclaw/openclaw-enterprise/pull/8072)

## Decision

Configure Gateway routing once in Helm. When enabled, the shared Envoy
Gateway requires one private HTTPS listener. Listing public domains adds one
public HTTPS listener. Each purpose enables fixed Kubernetes Compute rules.
Agents cannot choose public hosts, paths, authentication exemptions or backends.

Today operators repeat [routing settings](../../docs/reference/gateway-routing.md)
in the Installation. [The callback RFC](https://github.com/openclaw/openclaw-enterprise/pull/7806)
and [Teams implementation](https://github.com/openclaw/openclaw-enterprise/pull/7771)
propose a third listener. Keep their exact callback route and provider checks.
Share the public listener with HTML previews. Provider implementation,
outbound traffic and arbitrary webhooks remain outside scope.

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

Keep [chart defaults](../../docs/reference/gateway-routing.md#routing-configuration),
including `<release>-agent-gateways` and shared `envoyGatewayPodLabels`.
Require a GatewayClass and service-key Secret with key `occ`. Empty private
hostname and TLS Secret name select Service DNS and chart naming. An empty
issuer name generates a private CA. Only external issuers allow the optional
CA Secret name and key pair. Remote node CIDRs default to none. Reject `/0`.

Ports default as shown. Verify TCP ranges and Service forwarding.
`private.targetPort` describes Envoy's Pod port for NetworkPolicy.
The public listener needs an unprivileged port distinct from both private
ports. For external forwarding, set the private client port
`private.endpointPort` (defaults to `private.listenerPort`) or the advertised
`public.externalPort` (defaults to 443). Keep the private port off public networks.

### Domain rules

Helm and Compute accept only `hostname` and `purpose` per entry. Allow at most
one entry per purpose to keep URLs unambiguous. Reject duplicates and unknown
purposes regardless of order.

- Require lowercase DNS names. Enforce DNS lengths. Reject addresses, numeric
  or hex address suffixes, trailing dots, ports, paths and schemes.
- Require one leading `*.` and a suffix of at most 214 characters for `sandbox`.
  Require an exact `channels` host. Allow it under the wildcard except for
  `agent-<32 lowercase hex>` labels, which Compute reserves even before deployment.
- Exclude private hosts, admin hosts and session cookie scope. Keep the preview
  suffix disjoint from the cookie domain in both directions. Reject previews in
  [host-only exchange mode](../../docs/guides/deploy/native-admin.md#enable-html-previews).

Require one separate public TLS Secret in the release namespace.
`*.public.example.com` covers each generated single-label preview host and
`channels.public.example.com`. Include unrelated names on the same certificate.
Operators supply DNS and keep ingress closed until routes attach and the
served certificate chain and names verify.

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
takes one hostname at most. Omit it on `public`. Restrict attachment to labeled
namespaces. Reserve label, route and policy writes for trusted controllers.
Require explicit listener sections. Compute sets `parentRefs[].sectionName: public`
and one exact hostname per public HTTPRoute. Reject conflicts. Never install
wildcard routes or default backends. Unmatched requests cannot reach private routes.

Require nonempty `ingressPeers`. Reject open rules and all-address CIDRs.
Helm admits these peers only on the public port. Both example selectors must
match. Each peer can reach **both purposes**. Enforce finer restrictions at
trusted ingress or keep one purpose off. Ingress must match authority to TLS
server name, preserve authority upstream and verify TLS. Limit requests,
bodies and connections because private traffic shares Envoy capacity.

Override the service-key policy only on individual public routes. Verify the
override. Strip cookies, keys, delegation, identity, scope, Tailscale and
untrusted forwarding headers. Derive client address from the trusted hop.
Drop Authorization unless the provider requires it. Never grant OCC identity.

### HTML previews

For a Dedicated Agent, replace `*` with `agent-` and the first 32 lowercase
hex digits of SHA-256 over `namespaceId/agentId`. For example, the resulting
host can be `agent-0123456789abcdef0123456789abcdef.public.example.com`.
Keep this origin stable across revisions. Only GET and HEAD reach the preview
server. Require a compatible runtime and valid `network.gatewayPort + 1`
excluding 18791. Compute owns `mcp.apps.sandboxOrigin` and `sandboxPort`.
Reject conflicting Agent settings. Preserve authenticated native UI delivery,
iframe isolation and existing Embedded behavior.

[Helm](../../deploy/helm/openclaw-enterprise/templates/gateway-routing.yaml)
allows shared Envoy egress to that port only while `sandbox` is listed.
[Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
owns each Agent's Service port and ingress policy. Stopping one Agent leaves
shared egress intact.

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

For every Helm installation, including disabled routing, omit **all** of
`drivers.compute.configuration.gatewayRouting` from the Installation.
Reject the field if present, even if values match. Update [profiles](../../scripts/render-installation-profile.ts)
and examples to emit routing only in Helm values.

Today [startup](../../apps/controller/src/composition/installation-fields.ts)
compares private identity after Driver selection. Instead, extend the existing
[Helm input](../../deploy/helm/openclaw-enterprise/templates/_helpers.tpl)
`OCC_CHART_GATEWAY_ROUTING`. Always emit it. With routing disabled, send
`{"enabled":false}` and derive no Gateway. Preserve direct access validation,
including `network.gatewayClients`. With routing enabled, send
`enabled: true` and derive the following effective
[Kubernetes Compute](../../docs/reference/drivers/kubernetes-compute/configuration.md)
settings from the release.

| Compute field                                       | Helm source                                                                                                 |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `gatewayName`, `gatewayNamespace`, `envoyNamespace` | Resolved Gateway name, release namespace, Envoy namespace                                                   |
| `hostname`                                          | `private.hostname`. Preserve omission for automatic Service DNS. Require an explicit name for two clusters. |
| `endpointPort`, `envoyHttpsTargetPort`              | Resolved `private.endpointPort`, `private.targetPort`                                                       |
| `public`                                            | `domains` (explicitly empty when private only) and `externalPort`                                           |

[Composition](../../apps/controller/src/composition/installation-config.ts)
inserts this object into a copy of the bundled Kubernetes selection before
schema validation and inspection. Reject malformed or obsolete chart input.
Include Helm `tenantGatewayPort` in the startup input to check equality with
Compute’s existing `network.gatewayPort`. Reject chart domains without
compatible bundled Kubernetes routing. Keep certificates, keys and peers in Helm.
Use the same result in the chart check Job, API and worker. Switch readers
of raw Installation settings, including upgrade diagnostics, to effective
routing. Preserve preprovisioned namespace and Strands Box validation.
Startup leaves the Installation Secret intact. Restart consumers on changes.
Check live attachment and TLS separately from configuration validation.

Only deployments outside Helm omit the chart input. There the Installation
can configure an external Gateway with the same fields, defaulting to private
only. Operators supply equivalent listeners and controls. Omitting routing
retains direct access rules. Other Drivers and shared interfaces stay unchanged.

## Replacement and withdrawal

Follow the serving Deployment and the [replacement stop boundary](../../docs/reference/agents/planned-replacement.md).
A failed candidate preserves routes while its predecessor serves. Dedicated replacement
stops the predecessor before preparation. If preparation fails, keep routes
withdrawn. Deploy a valid revision to recover. Publish only for an eligible
serving revision.

Check ownership, revision and UID before deleting obsolete routes on withdrawal,
stop or retirement. Delete each route before its policy. Remove unused Agent
ports and grants. Preserve newer resources. Helm removes the public listener
and peer grant with the last domain.

A Service can outlive its revision. Before switching to an incompatible backend,
confirm Envoy has withdrawn the callback and drained requests. Keep the backend
unavailable on uncertainty. Publish only when every reachable backend enforces
the intended handler and provider policy.

## Migration

Extend [the production upgrade helper](../../scripts/upgrade-production-images).
Its normal guards reject this conversion. Allow the old and new files to differ
only by the equivalent conversion below and the helper’s normal permitted
changes. Refuse inconsistent old inputs and any expansion of public access.
Preserve Installation identity, Secret handling, checksum updates and recovery
checks. Validate candidate inputs together before
stopping writers. Prevent old API and worker instances from writing during
the switch. Apply chart, controller and Installation together. Keep the
conversion out of normal Driver startup.
Reject obsolete keys with replacement paths. Put a comment like this at the
temporary validator and each call site.

```sh
# RFC-20261203-gateway-routing-domains. Remove this conversion and its callers
# when no supported upgrade or recovery starts from flat Gateway settings.
```

### Manual steps for Helm installations

Prepare both candidate files before running the helper. Stop automatic
conversion if the old chart and Kubernetes Compute disagree on whether routing
is enabled. This includes a disabled chart Gateway with Installation-supplied
routing. Require the operator to choose direct access, Helm routing or external
management outside Helm. Never silently enable or discard routes.

1. Save current inputs. Block affected public traffic at every trusted ingress.
   Close the whole port if necessary. Keep it closed on failure.
2. In Helm, move `hostname`, `tlsSecretName`, `apiKeySecretName`, `remoteNodeCidrs`,
   `issuerRef`, `caSecretName` and `caSecretKey` under `private`. Rename
   `envoyHttpsTargetPort` to `private.targetPort`. Keep listener 443.
3. Replace enabled Helm `sandbox` with `public`. Transfer its port, TLS Secret
   and peers. Convert domain `d` to `*.d` with purpose `sandbox`. Omit disabled
   settings. Add callbacks separately after migration.
4. Preserve Compute `endpointPort` and `sandbox.publicPort` in Helm
   `private.endpointPort` and `public.externalPort`. Verify matching Gateway
   identity and domains. **Delete the entire Compute `gatewayRouting` block**
   from the candidate Installation. Retain independent fields such as
   `executionCluster.harnessRouting`.
5. Complete the preflight preparation below. Supply both files to the helper
   with `--candidate-values` and `--candidate-installation`. Reconcile as below.

Outside Helm, external Gateway operators keep their Installation block. Replace its
`sandbox` with `public.domains` and `public.externalPort` using the same
mapping. Update external listener sections, peers and policies together.

### Prepare and reconcile migrations and domain changes

Block affected ingress before changes. Before removing callbacks, disable
dependent transports or stop their Agents. Before disabling routing entirely,
finish cleanup while Compute retains access.

Before preflight or changing domains, inspect saved Agent drafts. Clear
explicit copies of retiring `mcp.apps.sandboxOrigin` and `sandboxPort` in
mutable Configuration. Otherwise preflight can reject a rename or browsers
can retain an obsolete origin after removal. Preserve independent native
settings and immutable revisions.

After the switch, deploy new revisions for every affected serving Agent,
even with unchanged files. Remove stale attachments, including the old
`sandbox` section. Check stopped Agents too.

Verify browser destinations, current routes and denial of obsolete URLs before
reopening. Update provider registrations. For rollback, keep ingress closed,
use the helper’s recovery checks, restore matching chart, image, values and
Installation, then reconcile again. Do not reopen revoked access.

## Simplifications

One public listener shares peers and TLS. Helm supplies routing once.
Exact routes preserve per-Agent authorization and keep administration private.
Putting callbacks on the private port would expose administrative routes to
public peers. A wildcard proxy cannot enforce the separate backend rules by
hostname alone.

## Acceptance Criteria

These are future checks.

- **AC-1.** Exercise every configuration row through upgrade checks, API and
  worker startup. Verify identical effective routing, custom ports, two-cluster
  hostname validation, external and direct modes. Reject Installation routing
  even with the chart Gateway disabled. Refuse automatic conversion of mixed ownership.
- **AC-2.** On an enforcing cluster, verify real Envoy, DNS, TLS, policy overrides
  and allowed and denied peers. Exercise private machine, browser and node
  authorization. Deny forged identities, wrong authorities, invalid certificates
  and public access to private routes.
- **AC-3.** Render HTML for two Agents. Verify distinct origins, isolated assets,
  no session cookie and denial of unknown hosts and unsupported methods. Stop
  one Agent and verify the other preview works.
- **AC-4.** Demonstrate real provider delivery. Reject invalid credentials,
  audience, sender, path variants and conflicting handlers without work.
  A native hook credential must never start work through a callback.
- **AC-5.** Upgrade an existing preview installation through the helper. Verify
  identity, rollback and rejection of unrelated changes. Rename and remove domains
  with explicit Agent overrides. Inspect browser destinations. Interrupt cleanup,
  retry and re-enable. Remove each purpose independently and then both.
  Verify surviving routes work and stale access stays closed.
- **AC-6.** Fail Dedicated replacement before and after stop. Verify continued
  service before stop and denial after stop until recovery. Send callbacks
  throughout and confirm only the authorized handler runs. Capture redacted
  route conditions and request outcomes.

## Open decisions

Maintainers must assess shared capacity and ingress limits. Provider owners
must prove exclusive dispatch across configuration changes. Separate peer sets
and multiple aliases per purpose remain deferred.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-03 15:48 — Derive chart-managed routing from Helm. Define conversion, withdrawal and replacement checks.
- 2026-12-03 11:49 — Propose private and shared public Gateway routing against `629bfb87f3`.
