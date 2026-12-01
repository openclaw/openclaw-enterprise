---
status: Proposed
implementation_status: Not implemented
author: miguelbranco80
---

# Proposal: Public channel callbacks through a dedicated Envoy listener

- **ID:** RFC-20261201-channel-callback-ingress
- **Created:** 2026-12-01
- **Last updated:** 2026-12-01
- **RFC PR:** [#7806](https://github.com/openclaw/openclaw-enterprise/pull/7806)
- **Related:** [Teams issue #6821](https://github.com/openclaw/openclaw-enterprise/issues/6821),
  [Teams implementation PR #7771](https://github.com/openclaw/openclaw-enterprise/pull/7771),
  [RFC-20261118-channel-egress](20261118-channel-egress.md),
  [RFC-20261120-channel-provider-drivers](20261120-channel-provider-drivers.md),
  [Gateway routing](../../docs/reference/gateway-routing.md)

## Summary

Microsoft Teams delivers each message to the bot as an HTTPS `POST` to a public
messaging endpoint. OCE has no public path to an Agent's Gateway for a channel
provider. This RFC adds one: an optional public `channels` listener on the
shared Envoy Gateway. For each Agent whose serving revision enables Teams,
Kubernetes Compute publishes one route that accepts only `POST` at
`/namespaces/<namespace-id>/agents/<agent-id>/channels/msteams` and forwards it
to the native Teams handler in that Agent's Gateway. OCE does not authenticate
the request. The Teams SDK in the Gateway verifies Microsoft's signed token and
refuses a missing or invalid token.

## Motivation

Slack uses Socket Mode, so the Gateway opens an outbound connection and needs no
inbound path. Teams has no equivalent: the Azure Bot messaging endpoint must be
a public HTTPS URL that Microsoft can reach.

The current Gateway listeners do not fit:

- The private `https` listener serves OCC and administrative routes. Its
  Gateway-level SecurityPolicy requires the OCC service key, and its peers are
  OCC and the operator's private network. Microsoft cannot hold that key, and
  this listener must not face the internet.
- The public `sandbox` listener serves only `GET` and `HEAD` preview assets on
  its own wildcard domain.

[Managed channel egress](20261118-channel-egress.md) covers outbound traffic
only, and the [per-provider Driver RFC](20261120-channel-provider-drivers.md)
excludes Teams. The [Teams issue](https://github.com/openclaw/openclaw-enterprise/issues/6821)
requires an RFC for any new ingress.

## Goals

- Microsoft can deliver Teams activities to the serving revision of exactly one
  Agent, through an operator-provided public HTTPS origin.
- An Agent's callback path reaches only that Agent's native Teams handler, never
  administrative routes.
- No OCE credential or identity crosses the public path.
- The callback follows the serving revision and goes away when Teams is
  disabled, the Agent stops or is deleted, or the operator removes the listener.
- The listener is off by default.

## Non-goals

- Authenticating Microsoft's token in Envoy or OCC. The native SDK owns it.
- Clouds other than Microsoft Public, managed identity, and certificate
  authentication. Configuration save and deployment refuse them.
- A public endpoint per Agent, a load balancer, or DNS automation. The operator
  provides the public origin, certificate, and ingress.
- Callbacks for other providers. A later provider can add its own path on this
  listener after its own review.

## Proposal

### Architecture

```mermaid
sequenceDiagram
  participant MS as Microsoft Bot Service
  participant IN as Operator ingress
  participant EN as Envoy channels listener
  participant GW as Agent Gateway (Teams SDK)
  MS-->>IN: POST /namespaces/<ns>/agents/<agent>/channels/msteams
  IN-->>EN: TCP 443 to listenerPort, TLS for channels hostname
  alt Exact POST path of a serving Teams revision
    EN-->>GW: POST /api/messages, OCE headers removed
    alt Valid Microsoft token for this app
      GW-->>MS: 200, Agent handles the activity
    else Missing or invalid token
      GW-->>MS: 401
    end
  else Any other method, or a path with no serving Teams Agent
    EN-->>MS: 404
  end
```

This flow is proposed; PR #7771 implements it.

### Operator setup

The operator enables the listener in Helm with a public hostname, a dedicated
TLS Secret with a certificate that Microsoft trusts, an unprivileged listener
port, and a list of NetworkPolicy peers for the public ingress. Public TCP 443
forwards only to that port. The operator sets the same hostname in the
Installation's Kubernetes Compute configuration as
`gatewayRouting.channels.hostname`.

Helm applies the existing [public-listener rules](../../docs/reference/gateway-routing.md#routing-configuration)
to both `channels` and `sandbox`. Envoy's ingress NetworkPolicy admits only the
listed peers, and only on that port.

The chart renders its channels hostname into the Gateway expectation that OCC
already reads at startup. OCC refuses to start when the Installation's
`gatewayRouting.channels.hostname` and the chart's value differ, because
Compute attaches callback routes to the chart's listener by name. A chart from
before this listener renders no value; OCC reads that as no listener.

### Shared Envoy fleet

The `channels` listener runs on the Envoy Pods that serve the private `https`
listener for every Agent. Public callback traffic therefore shares capacity
with administrative routing. This follows the existing public `sandbox`
listener and adds no infrastructure, but a flood of callback requests can
degrade private routing. [Request limits](#request-limits) bound that load.
A separate public Envoy fleet would remove the shared capacity; see
[Rationale and alternatives](#rationale-and-alternatives).

### Route and trust boundary

Kubernetes Compute owns the route. For each Agent with Teams enabled, it applies
an `HTTPRoute` named `<route>-msteams` to the `channels` listener and a
route-level SecurityPolicy without authentication fields. Envoy Gateway v1.6.7
replaces the inherited Gateway policy at the route scope, so the OCC service
key is not required on this route only. This is the same mechanism that the
node and sandbox routes use.

The route:

- matches only `POST` at the exact path and rewrites it to `/api/messages`;
- removes `cookie`, `forwarded`, `x-forwarded-for`, `x-api-key`, OCC trusted
  identity and scope headers, and Tailscale identity headers;
- keeps `authorization`, which carries Microsoft's token, and sets `x-real-ip`
  from Envoy's downstream address;
- forwards to the Agent's Gateway Service on its main HTTP port.

That port also serves the Gateway's administrative routes. The native Teams
plugin serves callbacks there, and its separate-port listener is a legacy mode
that this proposal refuses. The sandbox route, in contrast, has its own backend
port. The exact match and the full-path rewrite are what keep a public caller
off administrative routes: every admitted request reaches the Gateway as
`POST /api/messages`, whatever the caller sent.

The trust decision is that **OCE admits the request by path and method only,
and the Teams SDK authenticates it**. The SDK verifies the token's signature,
issuer, and audience against the configured app ID. An unauthenticated request
reaches the Gateway process, which refuses it before Agent work starts.

The planned [access design](../../docs/design/access.md) lets the Ingress
Gateway forward only requests that the OpenClaw Access Gateway (OAG) admitted.
That rule covers callers of OCC. A provider callback is a different class: it
never reaches OCC, carries no OCE identity, and is authenticated by the
provider's signed token, so OAG cannot admit it. This listener stays outside
OAG admission.

### Native configuration

Kubernetes Compute serves one Teams bot, configured on `channels.msteams`. It
refuses `channels.msteams.accounts` and `defaultAccount` at Configuration save,
admission, and preparation. The native runtime applies an account's settings
over the channel's, which would change the access policy or callback path that
OCE checked.

With Gateway managed mode off, a native administrator can still edit Teams
access settings in the Gateway's writable configuration after deployment, as
for Slack. A native edit cannot publish a callback: Compute creates the route
only from the revision that OCE deployed.

### Request limits

The callback route gets a request body limit and a local rate limit, and the
`channels` listener gets a connection limit, so unauthenticated requests cannot
exhaust an Agent's Gateway or the shared Envoy Pods. Envoy Gateway offers
`BackendTrafficPolicy` (`requestBuffer`, local `rateLimit`) and
`ClientTrafficPolicy` (`connection.connectionLimit`). Implementation must
qualify on v1.6.7 that these policies can target one route and one listener
without changing the private listener. PR #7771 does not implement these limits
yet. Until then, only the operator's public ingress can limit these requests.

### Lifecycle

The serving Gateway Deployment carries an annotation when its revision enables
Teams. Compute publishes the callback from the serving Deployment, not from a
candidate, so a failed candidate cannot remove or replace its predecessor's
callback. Compute deletes the route and then its policy when the serving
revision disables Teams or the Agent stops or is deleted. When the Installation
no longer configures the listener, Compute deletes the route at the Agent's
next deployment.

Deployment admission refuses a Teams revision when the Installation has no
`gatewayRouting.channels`. Save and admission refuse a custom webhook path, the
legacy webhook, and non-Public clouds, because the route serves only
`/api/messages`.

## Interface changes

### APIs

No changes to the OCC HTTP API. The public callback path is served by Envoy and
the Agent Gateway, not by OCC.

### IAM

No changes. Deploying a Teams revision uses the existing Agent and Credential
Source permissions.

### Database entities

No changes.

### Driver contracts

- **Kubernetes Compute configuration:** adds optional
  `gatewayRouting.channels.hostname`, a DNS name distinct from
  `gatewayRouting.hostname`. Absent means no callback listener.
- **Kubernetes Compute required behavior:** publish, move, and remove the
  callback route as described in [Lifecycle](#lifecycle); refuse Teams
  revisions without the listener.
- **Chart expectation:** the Gateway expectation that OCC reads at startup gains
  `channelsHostname`, and OCC refuses a mismatch.
- **Helm values (operator contract):** adds `gatewayRouting.channels` with
  `enabled`, `hostname`, `tlsSecretName`, `listenerPort` (default 8444), and
  `ingressPeers`.
- **Channel Driver contract:** no changes.

## Simplifications

The callback is a third public route type beside node and sandbox. It reuses
their shared Gateway, Envoy fleet, certificate handling, route-level policy
override, and serving-revision ownership. One Helm rule validates every public
listener. No infrastructure is removed. Dropping the separate listener is the
only simpler option; see [Rationale and alternatives](#rationale-and-alternatives).

## Acceptance Criteria

- **AC-1 — Delivery:** Given a Helm installation with the listener, a public
  origin, and a Teams Agent deployed from the Console, when a permitted user
  sends a personal message or channel mention, then the Agent replies in Teams,
  before and after a redeploy. Verify with a live Teams tenant.
- **AC-2 — Refusal:** An unsigned `POST` returns `401` from the Teams SDK. A
  `GET`, or a path with no serving Teams Agent, returns `404` from Envoy. Verify
  in Linux First Agent Smoke and in the live run.
- **AC-3 — Isolation:** The public listener admits only its configured peers on
  its port and cannot reach administrative routes. Verify with allowed and
  denied NetworkPolicy checks on a real cluster.
- **AC-4 — Lifecycle:** Disabling Teams, stopping or deleting the Agent, or
  removing the listener removes the route; a failed candidate leaves the
  serving callback in place. Verify with the real Compute worker on a cluster.
- **AC-5 — Configuration:** Helm refuses invalid listener values, OCC refuses a
  hostname mismatch at startup, and save and admission refuse unsupported
  callback settings and native Teams accounts. Verify with Helm and Compute
  integration tests.
- **AC-6 — Limits:** A callback body above the limit and requests above the
  rate are refused by Envoy before the Gateway, and private routes keep
  answering during the excess load. Verify on a real cluster.

## Delivery and verification

PR #7771 implements this proposal with the Teams Channel Driver. Its plan,
`specs/plans/0056-teams-channel-support.md`, records live replies through Helm
Envoy behind a Microsoft Dev Tunnel (AC-1, AC-2), Slack and Teams isolation on
Helm (AC-3), and Compute and Helm tests (AC-4, AC-5). A public certificate on
the listener itself is untested, and AC-6 is not implemented.

## Rationale and alternatives

- **Dedicated public listener (proposed).** Public and administrative traffic
  use separate ports, certificates, and peers.
- **Callback on the private `https` listener.** Fewer resources, but it exposes
  the administrative listener and mixes two trust levels. Rejected.
- **OCC receives callbacks and forwards them.** OCC would handle untrusted
  provider traffic and become a message relay for every Agent. Rejected.
- **A public load balancer per Agent.** More endpoints and certificates, and no
  shared enforcement point. Rejected.
- **A separate public Envoy fleet.** Public traffic would not share Pods with
  private routing, as the channel egress fleet does for outbound traffic. It
  adds a second Gateway, fleet, and certificate path for one route per Agent.
  Not proposed; open to maintainer decision.
- **The native legacy webhook port.** Keeps callbacks off the Gateway's main
  port, but depends on the listener that the native plugin marks as legacy.
  Rejected.
- **Validate Microsoft's token in Envoy as well.** Adds defense in depth but
  needs per-app audiences and Microsoft's key set in Envoy configuration. Kept
  as an open question.

## Unresolved questions

- **Public ingress qualification.** Is the Dev Tunnel evidence sufficient, or is
  a run with a public certificate on the listener required before merge?
  Decided by the reviewing maintainers.
- **Token checks in Envoy.** Should Envoy also validate Microsoft's token, so
  unauthenticated requests stop before the Gateway? Decided by OCE maintainers;
  the SDK check stays required either way.
- **Fleet.** Is sharing the private routing fleet acceptable with the proposed
  limits, or is a separate public fleet required? Decided by OCE maintainers.
- **Milestone.** Does a provider-authenticated public listener fit the approved
  milestones before OAG exists? Decided by OCE maintainers.
- **Limit values.** The body size, rate, and connection limits need values and
  qualification on Envoy Gateway v1.6.7. Owned by the implementation PR.
- **Cross-tenant tokens.** A token from another tenant is untested against the
  SDK check. Owned by the implementation PR.

## References

- [Managed channel egress](../../docs/reference/drivers/kubernetes-compute/channel-egress.md)
- [Create a bot for Teams](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/create-a-bot-for-teams)
