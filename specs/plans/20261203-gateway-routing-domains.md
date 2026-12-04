# Implementation plan for private and public Gateway routing

- **ID** RFC-20261203-gateway-routing-domains
- **Delivery status** In progress
- **Source baseline** `f76f20ffbdbcb1d8567cfdfa300601158ee74efb`
- **Authority** [Submitted proposal at 9f9139dd](https://github.com/openclaw/openclaw-enterprise/blob/9f9139dd23b2bbde7d1aebe7b59a4a6b5e8ed23b/specs/rfcs/20261203-gateway-routing-domains.md)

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
   Envoy egress. Derive the private Pod port from the listener. Give the
   check Job, API and worker the same routing input,
   including an explicit disabled state. Update profiles and examples.
2. Installation composition derives the effective Kubernetes selection before
   validation and inspection. Leave the mounted Secret unchanged. Outside
   Helm, keep explicit external routing and direct access.
3. Compute owns each Agent's ports, ingress and routes. Limit the public
   preview to GET and HEAD on the separate server. Check ownership before
   withdrawal and retain the policy until the route disappears.
4. Keep existing Channel Driver admission. Slack Socket Mode needs no callback.
   A `channels` hostname alone cannot enable a route or waive authentication.
   Keep callbacks closed until a provider authenticates requests, enforces
   sender permissions and owns dispatch across configuration changes.
5. Allow equivalent conversion in the production upgrade helper. Keep ingress
   closed through conversion and recovery. Reconcile affected Agents before
   reopening access. Follow the
   [conversion and recovery guide](../../docs/guides/deploy/gateway-routing-upgrade.md).

## Verification

| Criterion | Verification and remaining work                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-1      | Helm, startup and upgrade checks exercise all five configurations. They cover custom ports, mixed ownership, external and direct access, and the two-cluster hostname requirement.                                                                                                                                                                                                                                                                                                       |
| AC-2      | On k3d, Envoy accepted the routes and policies. Probes checked TLS, peer restrictions, wrong authorities, machine credentials, delegated subjects and node authentication. Chromium completed a real turn through the private Control UI.                                                                                                                                                                                                                                                |
| AC-3      | Chromium rendered two Dedicated Agent attachments on distinct origins without session cookies. Each host denied the other Agent's grants. Revoked assets, unknown hosts and unsupported methods failed. Stopping one Agent left the other preview available.                                                                                                                                                                                                                             |
| AC-4      | Blocked on a provider with exclusive dispatch. Verify delivery and credential, sender, audience, path and native-hook refusals before admitting one.                                                                                                                                                                                                                                                                                                                                     |
| AC-5      | Two live upgrades and a rollback preserved Installation identity and restored the same preview after reconciliation. The helper refused expanded access and unrelated edits. A held finalizer delayed withdrawal. Cleanup resumed after release. A rename invalidated the old browser destination. Clearing explicit overrides preserved unrelated settings and immutable revisions. Removing each purpose independently preserved private access. Removing both closed the public port. |
| AC-6      | Revoking deploy permission before the worker ran preserved the predecessor and route UID. A conflicting preview origin after stop left routes withdrawn until a valid deployment recovered. Callback probes reached no upstream throughout. Testing an authorized handler still depends on AC-4.                                                                                                                                                                                         |

[Implementation and browser evidence](https://github.com/openclaw/openclaw-enterprise/pull/8114#verification)
identify the tested revisions. The private turn used Embedded OpenClaw. The
Dedicated Agents rendered uploaded files. The host blocked the Dedicated
Codex filesystem sandbox before model dispatch.

## Dependencies

The [callback proposal](https://github.com/openclaw/openclaw-enterprise/pull/7806)
and [Teams work](https://github.com/openclaw/openclaw-enterprise/pull/7771)
are separate. Before exposing a callback, its owner must also prove withdrawal
and request drain before an incompatible backend can serve the same Service.
Reject ambiguous encodings before path normalization. In the live check,
Envoy redirected an escaped slash without selecting an upstream.
Operators must verify authority, certificates and capacity limits at trusted ingress.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-04 — Derive the private Pod port and keep callback delivery separate from channel admission.
- 2026-12-04 — Record the live checks in [#8114](https://github.com/openclaw/openclaw-enterprise/pull/8114) and the provider dependency.
- 2026-12-03 — Record delivery scope and verification dependencies against `fce5826e`.
