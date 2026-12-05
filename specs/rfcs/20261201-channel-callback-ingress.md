---
status: Proposed
implementation_status: Partially implemented
author: miguelbranco80
---

# Proposal: Channel Drivers declare their public callback

- **ID:** RFC-20261201-channel-callback-ingress
- **Created:** 2026-12-01
- **Last updated:** 2026-12-05
- **RFC PR:** [#7806](https://github.com/openclaw/openclaw-enterprise/pull/7806)
- **Related:** [Teams issue #6821](https://github.com/openclaw/openclaw-enterprise/issues/6821),
  [RFC-20261203-gateway-routing-domains](20261203-gateway-routing-domains.md),
  [RFC-20261120-channel-provider-drivers](20261120-channel-provider-drivers.md),
  [ChannelDriver contract](../../docs/reference/drivers/channel.md)

## Summary

Some channel providers deliver messages by calling a public HTTPS address;
Microsoft Teams is the first that OCE supports. A Channel Driver declares such
a callback with an optional method, `publicCallbackPath(configuration)`. The
method returns the fixed path of the provider's handler on the Agent Gateway's
main HTTP port, and refuses a Configuration that could move the handler or
change how it authenticates. Kubernetes Compute publishes one exact route for
each Agent that enables such a provider, with no provider-specific code. The
public listener comes from the
[Gateway routing domains RFC](20261203-gateway-routing-domains.md).

## Motivation

A Channel Driver declares its provider's outbound destinations with
`enableRouting()`, and Kubernetes Compute enforces them without knowing the
provider. Teams also needs an inbound path. A Driver declaration for it keeps
Compute provider-neutral in the same way.

## Goals

- A provider's callback requirements live in its Channel Driver.
- Kubernetes Compute publishes and removes callback routes for any Driver that
  declares one, with one set of rules.
- A callback reaches only the declared handler of the Agent in its path, never
  administrative routes.
- No OCE credential or identity crosses the public path.
- A Driver without the method, such as Slack, gets no public route.

## Non-goals

- The public listener, its hostname, certificate, peers, and request limits.
  The [Gateway routing domains RFC](20261203-gateway-routing-domains.md) owns
  them.
- Authenticating the provider's request in Envoy or OCC. The provider's SDK in
  the Gateway owns it.
- A handler on its own Gateway port, and changes to the Agent's Configuration
  by the Driver.
- Callbacks for Compute Drivers other than Kubernetes.

## Proposal

### Driver declaration

```ts
interface ChannelDriver {
  publicCallbackPath?(configuration: Readonly<OpenClawConfigurationDocument>): `/${string}`;
}
```

The method reads the Configuration and returns the fixed `POST` handler path
that the provider owns and authenticates on the main Gateway port. It gives the
same answer for the same input. It does not change the Configuration, read
credentials, or make network calls. It throws `ConfigurationHarnessError`,
which names the setting and never its value, when a setting could move the
handler or change its authentication. Kubernetes Compute calls it at
Configuration save, deployment admission, and preparation.

The path is a literal path: no escapes, dot segments, or patterns. The Driver
must guarantee that its handler alone answers that path in the supported
Gateway. The handler must authenticate the signed request for the configured
application, and enforce tenant, sender, and conversation permissions, before
Agent work starts.

The Teams Driver returns `/api/messages`. It refuses:

- `channels.msteams.accounts` and `defaultAccount`, because the native runtime
  applies an account's settings over the channel's and serves a named account
  on another path;
- a webhook path other than `/api/messages`, and a legacy webhook listener;
- a `cloud` or `serviceUrl` other than Microsoft Public, which selects another
  token issuer or Bot Connector;
- federated authentication settings, because OCC checks only the app password;
- the native `MSTEAMS_*` environment names that replace an absent setting;
- app and tenant IDs, and access lists, that are not literal values.

### Route

For each Dedicated Agent whose serving revision enables a provider with a
declared callback, Kubernetes Compute publishes one `HTTPRoute` on the shared
public listener, on the `channels` domain. Compute derives everything except
the Driver's path:

- It matches only `POST` at
  `/namespaces/<namespace-id>/agents/<agent-id>/channels/<provider>`.
- It replaces the full path with the Driver's path and forwards to that Agent's
  revision-specific Gateway Service on the main HTTP port.
- It keeps the body, the query, and `authorization`, which carries the
  provider's signed token. It removes cookies, the API key, delegated identity,
  scopes, untrusted forwarding headers, and upgrade requests.
- It attaches a route-level SecurityPolicy, so that the OCC service key is not
  required on this route only.

Deployment admission refuses such a revision without a `channels` domain,
managed channel egress, or
[Gateway managed mode](../../docs/reference/agents/gateway-managed-mode.md).

### Trust boundary

OCE admits a callback by hostname, method and path only. The provider's SDK in
the Gateway authenticates it. For Teams, the SDK verifies Microsoft's signed
token for the configured app, and refuses the request before Agent work
starts. The full-path rewrite means that every admitted request reaches the
Gateway on the declared path, whatever the caller sent.

That holds only while the declared handler owns the path. Compute refuses:

- a provider with more than one installed Driver, and two Drivers that declare
  the same path;
- native hooks whose settings are not literal, or whose base path is a callback
  path or a parent of it, because the hooks handler runs before plugin routes
  and authenticates with the hook token;
- included configuration files and the Gateway's debug command, which can
  change settings outside the Configuration that the Driver read.

Managed mode makes the Gateway's configuration writer refuse edits, and a
callback Gateway starts from the read-only revision snapshot, so the deployed
settings stay as the Driver and Compute checked them. Managed mode does not
protect the configuration file against a direct write under the Gateway's
identity.

Envoy can normalize a path before it matches. The operator's trusted ingress
must therefore reject upgrades and paths that are not in canonical form before
any proxy normalizes them. The
[Channel Driver reference](../../docs/reference/drivers/channel.md#callback-ingress)
gives the checks.

The planned [access design](../../docs/design/access.md) lets the Ingress
Gateway forward only requests that the OpenClaw Access Gateway admitted. That
rule covers callers of OCC. A provider callback never reaches OCC and carries
no OCE identity, so it stays outside that admission.

### Lifecycle

Compute publishes the callback only for the serving revision, after its
activation checks. It verifies the Service and that the Drivers return the same
paths as for the saved revision. Withdrawal deletes the route before its
policy. A failed candidate leaves the serving revision's callback in place
until replacement starts.

## Interface changes

### APIs

No changes.

### IAM

No changes.

### Database entities

No changes.

### Driver contracts

- **Channel Driver:** adds the optional `publicCallbackPath(configuration)` to
  the [shared interface](../../packages/contracts/src/drivers/channel/index.ts).
  Existing Drivers need no change.
- **Kubernetes Compute required behavior:** for every installed Channel Driver
  that declares a callback, publish and remove the route, and apply the
  refusals in [Route](#route) and [Trust boundary](#trust-boundary).
- **Kubernetes Compute configuration:** no changes. The `channels` hostname
  comes from the Gateway routing domains RFC.

## Simplifications

Kubernetes Compute needs no Teams route type and no Teams settings rules. A
later provider with a `POST` callback on the main Gateway port needs a Driver
and no Compute change.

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
- **AC-4 — Configuration:** A Configuration that the Driver refuses, or one
  with an overlapping native hook path, is refused at save and at deployment.
  A revision with Gateway managed mode off is refused at deployment. Verify
  through the Configuration API and Kubernetes Compute integration tests.
- **AC-5 — Lifecycle:** Disabling the provider, stopping, or deleting the Agent
  removes the route. Verify with the real Compute worker on a cluster.

## Delivery and verification

The Driver method and the Kubernetes Compute route are implemented and verified
with a fixture Driver; see the
[Channel Driver reference](../../docs/reference/drivers/channel.md#public-callbacks).
The Teams Channel Driver is the first Driver that declares a callback, and is
not yet delivered: AC-1, AC-2 for Teams, and AC-3 remain. A token from another
tenant is not yet tested against the Teams SDK check.

## Rationale and alternatives

- **Provider code in Kubernetes Compute.** Each provider with a callback adds
  Compute code. Rejected.
- **The Driver returns the public hostname or port.** The operator owns both,
  in Helm. A Driver cannot be correct for every installation. Rejected.
- **The Driver returns a changed Configuration or its own Gateway port.** The
  pinned Teams plugin serves its callback on the main port without changes to
  the Configuration, so a read-only method that returns one path is enough.
  Rejected.
- **A separate `channels` listener.** It adds a second certificate and peer
  list beside the preview listener. Rejected.

## References

- [ChannelDriver contract](../../docs/reference/drivers/channel.md)
- [Gateway routing](../../docs/reference/gateway-routing.md)
- [Managed native configuration](../../docs/reference/drivers/kubernetes-compute/managed-native-configuration.md)
