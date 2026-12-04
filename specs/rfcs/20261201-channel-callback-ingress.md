---
status: Proposed
implementation_status: Not implemented
author: miguelbranco80
---

# Proposal: Channel Drivers declare their public callback

- **ID:** RFC-20261201-channel-callback-ingress
- **Created:** 2026-12-01
- **Last updated:** 2026-12-04
- **RFC PR:** [#7806](https://github.com/openclaw/openclaw-enterprise/pull/7806)
- **Related:** [Teams issue #6821](https://github.com/openclaw/openclaw-enterprise/issues/6821),
  [Teams implementation PR #7771](https://github.com/openclaw/openclaw-enterprise/pull/7771),
  [Gateway routing domains RFC, PR #8072](https://github.com/openclaw/openclaw-enterprise/pull/8072),
  [RFC-20261120-channel-provider-drivers](20261120-channel-provider-drivers.md),
  [ChannelDriver contract](../../docs/reference/drivers/channel.md)

## Summary

Some channel providers deliver messages by calling a public HTTPS address.
Microsoft Teams is the first one that OCE supports. This RFC adds an optional
method, `enablePublicListener()`, to the Channel Driver contract. A Driver that
needs a callback declares the Gateway handler path and the native settings that
keep that handler in place. Kubernetes Compute publishes one exact route for
each Agent that enables such a provider, and contains no provider-specific
callback code. The public listener, its hostname, certificate and peers come
from the [Gateway routing domains RFC](https://github.com/openclaw/openclaw-enterprise/pull/8072).
This RFC does not add a listener.

## Motivation

A Channel Driver already declares its provider's outbound destinations with
`enableRouting()`, and Kubernetes Compute enforces them without knowing the
provider. Slack needs nothing else, because its Gateway opens an outbound
connection.

Teams needs an inbound path. The first version of this proposal and its
implementation put that path in Kubernetes Compute as a Teams route and Teams
settings rules. Each later provider with a callback would then need more
Compute code. [Review of this RFC](https://github.com/openclaw/openclaw-enterprise/pull/7806)
asked for a Driver method instead, and for callbacks to reuse the public
listener that HTML previews use.

## Goals

- A provider's callback requirements live in its Channel Driver.
- Kubernetes Compute publishes and removes callback routes for any Driver that
  declares one, with one set of rules.
- A callback reaches only the declared handler of the Agent in its path, never
  administrative routes.
- No OCE credential or identity crosses the public path.
- A Driver without the method, such as Slack, gets no public route.

## Non-goals

- The public listener and its configuration. The
  [Gateway routing domains RFC](https://github.com/openclaw/openclaw-enterprise/pull/8072)
  owns the listener, hostname, certificate, peers, and request limits.
- Authenticating the provider's request in Envoy or OCC. The provider's SDK in
  the Gateway owns it.
- Provider settings that do not concern the callback.
- Callbacks for Compute Drivers other than Kubernetes.

## Proposal

### Driver declaration

```ts
interface ChannelPublicListener {
  /** Path of the provider's handler on the Agent Gateway's main HTTP port. */
  readonly path: `/${string}`;
  /** Native settings under channels.<provider> that Compute owns. */
  readonly configuration: Readonly<Record<string, JSONValue>>;
}

interface ChannelDriver {
  enablePublicListener?(): ChannelPublicListener;
}
```

The method follows the rules of `enableRouting()`: it is deterministic, reads
no credentials, and changes no infrastructure. Kubernetes Compute calls it at
Configuration save, deployment admission, and preparation.

`configuration` lists the native settings that fix the handler. Compute applies
one rule to each key:

- When the Agent's Configuration omits the key, Compute sets the declared value
  in the deployed revision.
- When the Configuration sets a different value, Compute refuses it at save and
  at deployment.
- A declared `null` means that the key must be absent.

The Teams Driver returns `path: "/api/messages"` and this configuration:

```json
{
  "webhook": { "path": "/api/messages" },
  "legacyWebhook": false,
  "cloud": "Public",
  "accounts": null,
  "defaultAccount": null
}
```

The native Teams runtime applies an account's settings over the channel's, and
serves a named account on another path. The two `null` entries keep one bot on
the declared path.

### Route

For each Agent whose serving revision enables a provider with a declared
callback, Kubernetes Compute publishes one `HTTPRoute` on the public listener,
on the hostname that the operator gave the `channels` purpose. Compute derives
everything except the Driver's `path`:

- It matches only `POST` at
  `/namespaces/<namespace-id>/agents/<agent-id>/channels/<provider>`.
- It replaces the full path with the Driver's `path` and forwards to that
  Agent's Gateway Service on its main HTTP port.
- It removes `cookie`, `forwarded`, `x-forwarded-for`, `x-api-key`, OCC trusted
  identity and scope headers, and Tailscale identity headers. It keeps
  `authorization`, which carries the provider's signed token.
- It attaches a route-level SecurityPolicy without authentication fields, as
  the node and preview routes do, so that the OCC service key is not required
  on this route only.

Deployment admission refuses a revision that enables such a provider when the
Installation has no `channels` domain.

### Trust boundary

OCE admits a callback by hostname, method and path only. The provider's SDK in
the Gateway authenticates it. For Teams, the SDK verifies the token's
signature, issuer, and audience against the configured app ID, and refuses the
request before Agent work starts. The full-path rewrite means that every
admitted request reaches the Gateway on the declared path, whatever the caller
sent.

That holds only while the declared handler owns the path. In the pinned
Gateway, the native hooks handler runs before plugin routes and claims its
configured base path. Compute therefore refuses a Configuration with enabled
native hooks whose path equals a declared callback path or is a prefix of it.
With Gateway managed mode off, a native administrator can edit the Gateway's
writable configuration after deployment. Compute sets the declared values again
at each deployment; it does not detect an edit between deployments.

The planned [access design](../../docs/design/access.md) lets the Ingress
Gateway forward only requests that the OpenClaw Access Gateway admitted. That
rule covers callers of OCC. A provider callback never reaches OCC and carries
no OCE identity, so it stays outside that admission.

### Lifecycle

Compute publishes the callback from the serving Gateway Deployment, not from a
candidate. A failed candidate cannot remove or replace its predecessor's
callback. Compute deletes the route and then its policy when the serving
revision disables the provider, or when the Agent stops or is deleted.

## Interface changes

### APIs

No changes.

### IAM

No changes.

### Database entities

No changes.

### Driver contracts

- **Channel Driver:** adds the optional `enablePublicListener()` and the
  `ChannelPublicListener` type to the
  [shared interface](../../packages/contracts/src/drivers/channel/index.ts).
  Existing Drivers need no change.
- **Kubernetes Compute required behavior:** publish and remove the callback
  route, apply the declared configuration, and refuse the conflicts described
  above, for every installed Channel Driver that declares a callback.
- **Kubernetes Compute configuration:** no changes in this RFC. The `channels`
  hostname comes from the Gateway routing domains RFC.

## Simplifications

Kubernetes Compute needs no Teams route type and no Teams settings rules. The
next provider with a callback needs a Driver and no Compute change. This RFC no
longer adds a listener, Helm values, or a Compute setting.

## Acceptance Criteria

- **AC-1 — Delivery:** Given a Teams Agent deployed from the Console on an
  installation with a `channels` domain, when a permitted user sends a message,
  then the Agent replies in Teams, before and after a redeploy. Verify with a
  live Teams tenant.
- **AC-2 — Refusal:** An unsigned `POST` returns `401` from the Teams SDK. A
  `GET`, or a path with no serving Teams Agent, returns `404` from Envoy.
  Verify in Linux First Agent Smoke and in the live run.
- **AC-3 — Provider neutrality:** A Slack Agent gets no public route. The Teams
  route comes only from the Teams Driver's declaration. Verify with Slack-only,
  Teams-only, and combined Agents on a real cluster.
- **AC-4 — Owned settings:** Compute sets an omitted declared setting, and
  refuses a conflicting one, a forbidden key, and an overlapping native hook
  path, at save and at deployment. Verify through the Configuration API and
  Kubernetes Compute integration tests.
- **AC-5 — Lifecycle:** Disabling the provider, stopping, or deleting the Agent
  removes the route. A failed candidate leaves the serving callback in place.
  Verify with the real Compute worker on a cluster.

## Delivery and verification

PR #7771 implements Teams. It currently has its own `channels` listener and
Teams code in Kubernetes Compute, and must be reworked to this contract. Its
callback route needs the public listener from the Gateway routing domains RFC,
which is not implemented. The live callback results in that PR predate this
contract and must be run again.

## Rationale and alternatives

- **Driver declaration (proposed).** Matches `enableRouting()`, keeps provider
  knowledge in the Driver, and keeps Compute provider-neutral.
- **Provider code in Kubernetes Compute.** The first version of this RFC.
  Each provider with a callback adds Compute code. Rejected in review.
- **The Driver returns the public hostname or listener port.** The operator
  owns both, in Helm. A Driver that returned them could not be correct for
  every installation. Not proposed; see [Unresolved questions](#unresolved-questions).
- **A separate `channels` listener.** The first version of this RFC. It adds a
  second certificate and peer list. Replaced by the shared public listener.

## Unresolved questions

- **Return shape.** The review asked for "listener properties like hostname,
  port". This proposal returns the handler path and uses the Gateway's main
  port, because the pinned Teams plugin serves callbacks there. Should the
  declaration also carry a port, for a provider with its own listener? Decided
  by the reviewing maintainers.
- **Other Teams rules.** Kubernetes Compute also requires literal GUID app and
  tenant IDs, because the Teams Driver uses them as written. That rule is not
  about the callback. Should it move to the Teams Driver? Decided by the
  reviewing maintainers.
- **Native edits between deployments.** Is setting the declared values at each
  deployment enough, or must Compute keep them fixed at runtime? Decided by OCE
  maintainers.
- **Cross-tenant tokens.** A token from another tenant is untested against the
  Teams SDK check. Owned by the implementation PR.

## References

- [ChannelDriver contract](../../docs/reference/drivers/channel.md)
- [Gateway routing](../../docs/reference/gateway-routing.md)
- [Managed native configuration](../../docs/reference/drivers/kubernetes-compute/managed-native-configuration.md)
