---
status: Completed
rfc: ../rfcs/20261203-gateway-routing-domains.md
---

# Implementation plan for private and public Gateway routing

- **ID** RFC-20261203-gateway-routing-domains
- **Source baseline** `f76f20ffbdbcb1d8567cfdfa300601158ee74efb`
- **Authority** [Private and public Gateway routing](../rfcs/20261203-gateway-routing-domains.md)

## Outcome and scope

Operators configure [Gateway routing](../../docs/reference/gateway-routing.md)
once per Helm release. Kubernetes Compute publishes an exact preview hostname
for each eligible Dedicated Agent. Private machine, browser and node access
keep their separate authorization rules.

The [callback proposal](https://github.com/openclaw/openclaw-enterprise/pull/7806)
owns provider delivery, including AC-4 and the callback checks in AC-6.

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
| AC-4      | Deferred to the callback proposal. Verify delivery and credential, sender, audience, path and native-hook refusals before admitting one.                                                                                                                                                                                                                                                                                                                                                 |
| AC-5      | Two live upgrades and a rollback preserved Installation identity and restored the same preview after reconciliation. The helper refused expanded access and unrelated edits. A held finalizer delayed withdrawal. Cleanup resumed after release. A rename invalidated the old browser destination. Clearing explicit overrides preserved unrelated settings and immutable revisions. Removing each purpose independently preserved private access. Removing both closed the public port. |
| AC-6      | Revoking deploy permission before the worker ran preserved the predecessor and route UID. A conflicting preview origin after stop left routes withdrawn until a valid deployment recovered. Callback probes reached no upstream throughout. Testing an authorized handler still depends on AC-4.                                                                                                                                                                                         |

[Browser and upgrade evidence](https://github.com/openclaw/openclaw-enterprise/pull/8114#verification)
covers controller and chart `c3436e16` with runtime `d75a842d` on isolated k3d.
Two Embedded OpenClaw turns persisted after reload. Dedicated Agents rendered
uploaded HTML. The host blocked Dedicated Codex sandbox setup before model dispatch.
No internet endpoint was opened.

An interrupted Dedicated-to-Embedded switch left the old Service and the new
Deployment. Compute had already withdrawn the obsolete routes and exceptions.
Stop removed both workloads and routing resources. A separate switch completed
and preserved private browser access.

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

- 2026-12-04 — Link the merged RFC and record the final k3d checks.
- 2026-12-04 — Derive the private Pod port and keep callback delivery separate from channel admission.
- 2026-12-04 — Record the live checks in [#8114](https://github.com/openclaw/openclaw-enterprise/pull/8114) and the provider dependency.
- 2026-12-03 — Record delivery scope and verification dependencies against `fce5826e`.
