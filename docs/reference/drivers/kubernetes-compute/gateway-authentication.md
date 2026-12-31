# Kubernetes Gateway authentication

Compute renders `gateway.auth.mode: trusted-proxy` and
`trustedProxy.userHeader: x-occ-identity`; Configurations may omit these fields
or set them to those exact values. Omission defaults `allowUsers` to
`["occ-workspace-files"]` and its `identityScopes` grant to `["operator.admin"]`.
Human policies must retain the machine identity and its exact `["operator.admin"]` grant.
Empty allowlists and nonstring, blank, untrimmed or non-printable-ASCII identities
fail closed, as do JavaScript object property names such as `constructor`. So do duplicates and case variants of `occ-workspace-files` or of an
email-style identity: OpenClaw matches `identityScopes` case-insensitively for
identities containing `@`, so such variants would share one grant.

> **Warning: trusted teammates only.** Shared human access is opt-in for teammates
> trusted with the Agent's configured tools, credentials and workspace. Preserving
> distinct native identities and grants improves attribution and permission control
> compared with sharing one Control UI identity. Gateway roles restrict operations,
> but these controls provide neither per-person execution nor data isolation.
> Participants share the Agent's sandbox
> and its OpenShell policy when OpenShell is configured. Use separate Agents and
> sandboxes when people must not share that authority or data. See OpenClaw's
> [multi-user trust boundary](https://docs.openclaw.ai/concepts/multi-user#trust-boundary).
>
> **Access withdrawal is not execution cancellation.** Already accepted work,
> including background commands, may continue after a role change or
> Gateway-access removal. This feature does not guarantee cancellation before
> further effects.
>
> - For static ingress, remove the person from both `allowUsers` and
>   `identityScopes`. Review the Configuration and redeploy each affected running
>   Agent with the change. Identity grants can also authorize linked channel identities.
> - For [OCC browser access](#occ-browser-delegation), withdraw both effective
>   permissions on the Agent, `administer` and `interact`. Check direct and Group
>   [bindings](../../authorization.md#access-bindings-and-groups) on this Agent
>   and across its Namespace or Installation. Removing `administer` alone can
>   leave chat available. Removing `interact` also withdraws [HTTP chat](../../agent-http-chat.md).
>   Removing `operate` leaves both chat paths unchanged.
>
> Withdrawal does not delete saved personal model accounts or clear existing
> sessions' account selections. Revoke credentials with the provider when their
> use must stop.
>
> **IdP withdrawal has no OCE revocation deadline.** When identity-provider account
> disablement or group-membership removal blocks new Gateway admission depends
> on the external ingress's token/session lifetimes and revalidation policy.
> Operators must configure and verify that policy; this feature supplies no
> bounded identity-provider revocation guarantee.

Compute renders `gateway.trustedProxies` from `network.gatewayTrustedProxyCidrs`
and `gateway.allowRealIpFallback: true`; CIDR order may differ.
Conflicting/unsupported settings return `409 RESOURCE_CONFLICT` with setting/requirement,
never values. Configuration save refuses an invalid `allowUsers` or a
`deviceAutoApprove` that is not an object of an optional boolean `enabled` and
an optional array of nonblank scope strings `scopes` (`400 INVALID_REQUEST`, setting and requirement only);
deployment refuses a stored one with the same text before it stops a running revision,
and the Console Agent page holds **Deploy** with that text.
`trustedProxy.allowLoopback` must be omitted or false; local verification uses the
separate password. A Dedicated Codex Gateway that applies its workspace node at
runtime signs in with that password, so save and deployment refuse such an Agent's
Configuration without it ([Compute admission](../compute-admission.md#kubernetes-compute)).

```json
{
  "gateway": {
    "auth": {
      "trustedProxy": {
        "allowUsers": ["occ-workspace-files", "oidc:member-01"]
      },
      "identityScopes": {
        "occ-workspace-files": ["operator.admin"],
        "oidc:member-01": ["operator.read", "operator.write"]
      }
    }
  }
}
```

## OCC browser delegation

OCC browser access uses a separate delegated identity for each OCE Principal.
Compute encodes the subject as `oce:v1:` followed by the lowercase hexadecimal
SHA-256 of UTF-8 `JSON.stringify([installationId, principalId])`. Both IDs come
from authenticated server state. The Gateway binds authority `oce` and that
exact subject to a native profile, independently of email aliases.

For a browser-enabled revision, Compute renders
`gateway.auth.trustedProxy.delegation` with only
`credentialFile: "/var/run/openclaw/browser-delegation/browser-key"`.
The authority `oce` and subject prefix `oce:v1:` are fixed protocol values.
The immutable revision-owned Secret holds a random 32-byte credential encoded
as lowercase hex in `browser-key`. Preparation retries reuse it; admission only
reads it. The Gateway mounts it read-only. Retirement removes it without
removing retained profiles. Missing, malformed, terminating, or incorrectly
owned Secrets fail closed.

Configurations may omit this setting or retain that exact generated value;
conflicting values fail admission. Native profiles persist in
[Gateway storage](storage-and-credentials.md#gateway-storage).

OCC replaces browser-supplied `x-occ-identity`, `x-occ-browser-key` and
`x-openclaw-scopes`. On both the exact browser path and its prefix, Envoy
requires `x-occ-identity` to match `^oce:v1:[0-9a-f]{64}$`. Even with a valid
service key, a machine identity cannot match. Use the private machine route
for machine requests.

Compute writes both browser rules to the Agent's HTTPRoute for one Agent
revision: during preparation, or at the end of activation for staged credentials
and predecessor recovery. Until that route carries both rules for the selected
revision, Compute resolves no browser transport and the
[status API](../../agent-native-admin.md) returns `503 DEPENDENCY_UNAVAILABLE`.
The check reads the route's rules, not whether the Gateway accepted them.

Envoy preserves the delegated headers. OpenClaw separately verifies the
revision credential, reserved subject and permitted scope together. It
rejects a reserved subject through static, password or device authentication
without valid delegation. Missing profile storage or credentials block access.

The delegated scope is `operator.admin` or `operator.sessions.write` according
to current [OCE Agent access](../../agent-native-admin.md#native-authority-and-drift).
Native roles can narrow it. Delegated connections neither enroll devices nor
issue reusable device tokens; static and device grants cannot expand this scope.
Native policy and credential checks also protect subsequent RPCs and events.

## Human ingress

Human ingress is operator-managed; OCE deploys neither the route nor its
identity provider. Humans need no OCE account. The ingress must authenticate
humans, authorize access to the exact Gateway, and overwrite client-supplied
identity and authority headers. Use stable, namespaced human identities, such
as an issuer-qualified OIDC subject. Reserve `occ-workspace-files` for OCC:
the human ingress must never emit that identity. It must also strip
`x-occ-browser-key` and never emit a subject with the reserved `oce:v1:` prefix.
Use OCC browser access for OCE-managed people.

The ingress must also set `x-openclaw-scopes` on every request, HTTP and WebSocket
upgrade, to that person's granted scopes, replacing any client value. To grant none,
send a value that is not a scope, such as `none`: many proxies drop empty
headers. Native HTTP APIs, such as `/tools/invoke` and `/sessions/<key>/kill`,
ignore `identityScopes`: without the header, OpenClaw gives a trusted-proxy request
its default operator scopes, including `operator.admin`, narrowed only by native
role ceilings. So whenever `allowUsers` admits a human, Compute adds
`x-openclaw-scopes` to `trustedProxy.requiredHeaders` (operator entries are kept;
they must be nonblank, trimmed names, and on routed Agents may not name a header
the route removes), and the Gateway refuses any trusted-proxy request without it:
`401` on HTTP, and a WebSocket connect falls back to device authentication. The
requirement proves the header is present, not who set it: an ingress that forwards
a client's `x-openclaw-scopes` still lets a person claim `operator.admin` on those
APIs. The administration HTTPRoute sets the header to `operator.admin` for the
machine identity. [OCC browser delegation](#occ-browser-delegation) uses its
separate person identity and scope. On static-user WebSocket upgrades the
header caps the union of device and identity grants.

Private routing can remain enabled. Its operator HTTPRoute always replaces
`x-occ-identity` with the machine identity, so human traffic needs a separate
identity-preserving route to the Gateway Service. With a separate proxy, the
operator must add an exact-peer NetworkPolicy permitting that proxy to reach
the selected Agent's Gateway port, configure proxy egress, include its actual
socket-source addresses in `network.gatewayTrustedProxyCidrs`, and add the
human UI origin to `gateway.controlUi.allowedOrigins`. Kubernetes ingress
policies are additive; the operator's policy permits this path alongside
Compute's Envoy policy. Keep `network.gatewayClients` omitted in routed mode.
An OpenShift Route with Keycloak/OAuth2 Proxy is one external implementation;
OCE does not provision or reconcile it. The existing OCC route retains machine
identity, which native roles must allow to administer.

## Device grants

This section applies to static human ingress. OCC delegated browser access does
not use these grants. On a static trusted-proxy connection, an approved Control UI device can receive a personal device token bound to the signed-in profile. The scope header still caps each trusted-proxy WebSocket connection.

Human allowlists forbid `operator.admin` in `deviceAutoApprove.scopes`, including
surrounding whitespace. Device grants are unioned with `identityScopes`; grant
human admins explicitly. Identity grant keys must be nonblank, trimmed and in
`allowUsers` (omission admits only the machine identity). Grants must be arrays
of scopes supported by the pinned Gateway; unknown or padded scope names fail
admission before rollout. Machine-only admin auto-approval remains valid.

With auto-approval enabled, device scopes are a shared grant, not a per-human cap.
Omitting them uses OpenClaw's defaults: `operator.read`, `operator.write`,
`operator.approvals` and `operator.questions`. Explicit read/write device scopes
can likewise widen a narrower identity grant. For human-enabled automatic
enrollment, choose device scopes explicitly for the least-privileged admitted
human rather than rely on the native defaults. Per-identity grants cannot
subtract device scopes, but the ingress's per-person `x-openclaw-scopes` cap can. A paired device keeps its grant under any
admitted identity that presents its key, and narrowing a person's grant does not
narrow their devices. Admitting humans does not narrow devices already paired
with admin grants, for example under earlier machine-only admin auto-approval:
review and revoke those pairings first.

When native configuration is writable, any `operator.admin` holder, human or
machine, can change `allowUsers`, `identityScopes` and device auto-approval in
the running Gateway, bypassing these checks until the Pod is replaced. Grant
human admin only to people trusted to decide who else gets access.

## Listener and proxy trust

Compute renders `gateway.bind: lan` when it is omitted or `auto`, as native
container detection misses containerd on cgroup v2. Deployment/provisioning
refuse any other bind, `custom` unless `customBindHost` is `0.0.0.0`, and any
`gateway.tailscale.mode` but `off`. Accepted `lan` and `custom` binds listen on
IPv4 `0.0.0.0`, so Gateways need an IPv4 Pod address.

An optional [loopback password](storage-and-credentials.md#runtime-credentials)
supports operator verification.
Kubernetes private status-port `GET /readyz` returns empty `200`/`503`, retaining
readiness gates; Gateway probes HTTP. `gateway.tls.enabled: true` is refused
before an Agent revision is created. Envoy terminates TLS. Docker/SSH
retain managed-password defaults and explicit trusted-proxy HTTP.

Configured CIDRs must contain the proxy's source addresses and exclude untrusted sources.
CIDRs do not authenticate a proxy: retain the exact Envoy NetworkPolicy peer, TLS verification, service-key
authentication, and identity/header sanitization.

## Related

- [Networking and isolation](networking-and-isolation.md)
- [Configure private Agent routing](../../../guides/deploy/workspace-routing.md#configure-native-gateway-authentication)
