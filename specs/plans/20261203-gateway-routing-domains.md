# Implementation plan for private and public Gateway routing

- **ID** RFC-20261203-gateway-routing-domains
- **Delivery status** In progress
- **Source baseline** `fce5826eed04134aa78562459aac4635bbd83cdd`
- **Authority** [Submitted proposal at ca6910c5](https://github.com/openclaw/openclaw-enterprise/blob/ca6910c546ec8bcc942fd76aab2ad6eaa8ffae00/specs/rfcs/20261203-gateway-routing-domains.md)

## Outcome and scope

Operators configure [Gateway routing](../../docs/reference/gateway-routing.md)
once per Helm release. Kubernetes Compute publishes an exact preview hostname
for each eligible Dedicated Agent. Private machine, browser and node access
keep their separate authorization rules.

The proposal is under review in [#8072](https://github.com/openclaw/openclaw-enterprise/pull/8072).
When it lands, set this plan's `rfc` field to
`../rfcs/20261203-gateway-routing-domains.md` and link the plan from the RFC.
The base revision has no local copy.

## Implementation

1. Helm owns the listeners, TLS references, peer restrictions and shared
   Envoy egress. Give the check Job, API and worker the same routing input,
   including an explicit disabled state. Update profiles and examples.
2. Installation composition derives the effective Kubernetes selection before
   validation and inspection. Leave the mounted Secret unchanged. Outside
   Helm, keep explicit external routing and direct access.
3. Compute owns each Agent's ports, ingress and routes. Limit the public
   preview to GET and HEAD on the separate server. Check ownership before
   withdrawal and retain the policy until the route disappears.
4. Admit only supported transports. Slack Socket Mode needs no callback.
   A `channels` hostname alone cannot enable a route or waive authentication.
   Keep callbacks closed until a provider authenticates requests, enforces
   sender permissions and owns dispatch across configuration changes.
5. Allow equivalent conversion in the production upgrade helper. Keep ingress
   closed through conversion and recovery. Reconcile affected Agents before
   reopening access. Follow the current operator instructions in the routing
   reference and its linked guides.

## Verification

| Criterion | Evidence to collect |
| --- | --- |
| AC-1 | Render each configuration, start consumers, compare effective settings and exercise mixed ownership, external, direct and two-cluster refusals. |
| AC-2 | Inspect attachment, policy and TLS on an enforcing cluster. Exercise permitted peers, forbidden peers, forged identities, wrong hosts and private browser, machine and node credentials. |
| AC-3 | Render two real previews in a browser. Check origins, cookies, assets, unsupported methods and continued delivery after one Agent stops. |
| AC-4 | Blocked on a provider with exclusive dispatch. Verify delivery and credential, sender, audience, path and native-hook refusals before admitting one. |
| AC-5 | Convert a preview installation, reject unrelated changes and exercise recovery. Change domains, remove explicit overrides, interrupt cleanup, retry and check stale URLs. |
| AC-6 | Fail Dedicated replacement on each side of the stop boundary. Check route conditions, request results and recovery. Continuous callback checks depend on AC-4. |

## Dependencies

The [callback proposal](https://github.com/openclaw/openclaw-enterprise/pull/7806)
and [Teams work](https://github.com/openclaw/openclaw-enterprise/pull/7771)
are separate. Before exposing a callback, its owner must also prove withdrawal
and request drain before an incompatible backend can serve the same Service.
Operators must verify authority, certificates and capacity limits at trusted ingress.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-03 — Record delivery scope and verification dependencies against `fce5826e`.
