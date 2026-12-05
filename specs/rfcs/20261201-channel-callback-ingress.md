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
  [Gateway routing domains RFC, PR #8072](https://github.com/openclaw/openclaw-enterprise/pull/8072),
  [RFC-20261120-channel-provider-drivers](20261120-channel-provider-drivers.md),
  [ChannelDriver contract](../../docs/reference/drivers/channel.md)

## Summary

Some channel providers deliver messages by calling a public HTTPS address.
Microsoft Teams is the first one that OCE supports. This RFC adds an optional
method, `enablePublicListener()`, to the Channel Driver contract. A Driver that
needs a callback declares where its handler listens inside the Agent's Gateway
and returns the Gateway configuration that the callback requires. Kubernetes
Compute publishes one exact route for each Agent that enables such a provider,
and contains no provider-specific callback code. The public listener, its
hostname, certificate and peers come from the [Gateway routing domains
RFC](https://github.com/openclaw/openclaw-enterprise/pull/8072). This RFC does
not add a listener.

## Motivation

A Channel Driver already declares its provider's outbound destinations with
`enableRouting()`, and Kubernetes Compute enforces them without knowing the
provider. Slack needs nothing else, because its Gateway opens an outbound
connection.

Teams needs an inbound path. If Kubernetes Compute held a Teams route and
Teams settings rules, each later provider with a callback would need more
Compute code. A Driver declaration keeps Compute provider-neutral, as for
outbound traffic.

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
- Callbacks for Compute Drivers other than Kubernetes.

## Proposal

### Driver declaration

```ts
interface ChannelPublicListener {
  /** Gateway port of the provider's handler. Omitted: the main HTTP port. */
  readonly port?: number;
  /** Path of the provider's handler on that port. */
  readonly path: `/${string}`;
  /** The Agent's Configuration with the callback's settings applied. */
  readonly configuration: OpenClawConfigurationDocument;
}

interface ChannelDriver {
  enablePublicListener?(
    configuration: Readonly<OpenClawConfigurationDocument>,
  ): ChannelPublicListener;
}
```

The listener properties describe the provider's handler inside the Agent's
Gateway, not the public address. The operator owns the public hostname and
port, in Helm, so a Driver cannot know them. Kubernetes Compute reaches the
Gateway through its Service, so the declaration carries no bind host.

The method is deterministic, reads no credentials, and changes no
infrastructure, as `enableRouting()`. Kubernetes Compute calls it at
Configuration save, deployment admission, and preparation, for each enabled
provider whose Driver has the method.

The Driver returns the Agent's Configuration with its callback settings
applied, as the Sandbox Driver's `configureAgent()` does. Kubernetes Compute
deploys that Configuration to the Agent's Gateway. The Driver throws
`ConfigurationHarnessError`, which names the setting and never its value, for
a Configuration that it cannot serve.

The Teams Driver omits `port` and returns `path: "/api/messages"`. It sets
`channels.msteams.webhook.path` to that path and `legacyWebhook` to `false`,
so that the handler stays on the main port. It refuses:

- `channels.msteams.accounts` and `defaultAccount`, because the native runtime
  applies an account's settings over the channel's and serves a named account
  on another path;
- a `cloud` other than `Public`, which selects another token issuer;
- app and tenant IDs that are not literal GUIDs, because the Driver uses them
  as written.

Kubernetes Compute keeps no Teams callback rule.

### Route

For each Agent whose serving revision enables a provider with a declared
callback, Kubernetes Compute publishes one `HTTPRoute` on the public listener,
on the hostname that the operator gave the `channels` purpose. The Driver's
declaration is the per-provider rule that the Gateway routing domains RFC
requires. Compute derives the rest:

- It matches only `POST` at
  `/namespaces/<namespace-id>/agents/<agent-id>/channels/<provider>`.
- It replaces the full path with the Driver's `path` and forwards to that
  Agent's Gateway Service on the declared port.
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
the Gateway authenticates it. For Teams, the SDK verifies Microsoft's signed
token for the configured app, and refuses the request before Agent work
starts. The full-path rewrite means that every admitted request reaches the
Gateway on the declared path, whatever the caller sent.

That holds only while the declared handler owns the path. On the main port of
the pinned Gateway, the native hooks handler runs before plugin routes. It
claims its configured base path and every path under it, and authenticates with
the hook token. Compute therefore refuses a Configuration with enabled native
hooks whose base path is a declared callback path or a parent of it.

A later edit must not change that ownership. Compute therefore deploys a
provider with a declared callback only when
[Gateway managed mode](../../docs/reference/agents/gateway-managed-mode.md) is
on. In that mode the Gateway's configuration writer refuses edits, so the
deployed settings stay as the Driver and Compute checked them. Deployment
admission refuses the revision when managed mode is off. Managed mode does not
protect the configuration file against a direct write under the Gateway's
identity.

The planned [access design](../../docs/design/access.md) lets the Ingress
Gateway forward only requests that the OpenClaw Access Gateway admitted. That
rule covers callers of OCC. A provider callback never reaches OCC and carries
no OCE identity, so it stays outside that admission.

### Lifecycle

Compute publishes the callback only for the serving revision. It removes the
route and then its policy when the serving revision disables the provider, or
when the Agent stops or is deleted. Replacement and withdrawal follow the rules
of the Gateway routing domains RFC.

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
- **Kubernetes Compute required behavior:** for every installed Channel Driver
  that declares a callback, publish and remove the route, deploy the returned
  configuration, and refuse an overlapping native hook path and a revision
  with Gateway managed mode off.
- **Kubernetes Compute configuration:** no changes in this RFC. The `channels`
  hostname comes from the Gateway routing domains RFC.

## Simplifications

Kubernetes Compute needs no Teams route type and no Teams settings rules. The
next provider with a callback needs a Driver and no Compute change. This RFC
adds no listener, Helm values, or Compute setting.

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
- **AC-4 — Configuration:** The deployed revision has the Driver's callback
  settings. A Configuration that the Driver refuses, or one with an overlapping
  native hook path, is refused at save and at deployment. A revision with
  Gateway managed mode off is refused at deployment. Verify through the
  Configuration API and Kubernetes Compute integration tests.
- **AC-5 — Lifecycle:** Disabling the provider, stopping, or deleting the Agent
  removes the route. Verify with the real Compute worker on a cluster.

## Delivery and verification

The Teams Channel Driver is the first Driver that declares a callback. The
callback route needs the public listener from the Gateway routing domains RFC.
A token from another tenant is not yet tested against the Teams SDK check.

## Rationale and alternatives

- **Driver declaration (proposed).** Matches `enableRouting()`, keeps provider
  knowledge in the Driver, and keeps Compute provider-neutral.
- **Provider code in Kubernetes Compute.** Each provider with a callback adds
  Compute code. Rejected.
- **The Driver returns the public hostname or port.** The operator owns both,
  in Helm. A Driver cannot be correct for every installation. Rejected.
- **A table of settings that Compute enforces.** Compute would need a new
  generic rule. Drivers already transform and refuse configuration through
  methods. Rejected.
- **A separate `channels` listener.** It adds a second certificate and peer
  list beside the preview listener. Rejected.

## References

- [ChannelDriver contract](../../docs/reference/drivers/channel.md)
- [Gateway routing](../../docs/reference/gateway-routing.md)
- [Managed native configuration](../../docs/reference/drivers/kubernetes-compute/managed-native-configuration.md)
