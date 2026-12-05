---
status: Proposed
implementation_status: Implemented
author: stevenlee-oai
---

# Configure allowed token URLs on OAuth Clients

- **ID:** RFC-20261201-oauth-client-token-urls
- **Created:** 2026-12-01
- **Related:** [OAuth endpoint authority](20261125-oauth-endpoint-authority.md) · [Credential Design 1.0](20261124-credential-design-1-0/index.md)

## Summary

An OAuth Client can serve several Connection Templates. Each Template uses one
token URL, and each Client needs an explicit list of URLs trusted to receive
its credentials.

Set `allowedTokenUrls` when registering an OAuth Client. OpenClaw Control Plane
(OCC) can use the Client with a Template only if their issuers match exactly
and the list contains that version's `tokenUrl`. Renewal uses the original URL.

For manual Templates, administrators enter the provider settings. This works
even when the provider publishes no metadata. For Model Context Protocol (MCP)
Templates, OCC verifies metadata at setup and before code exchange.

OCC shows the exact callback URL to register with the provider. A manual
Template gets a distinct callback by default. An administrator can choose the
shared callback if the provider always returns its issuer. For MCP, verified
metadata determines the choice.

## Why keep the allowlist on the Client?

An issuer can host sign-in and token exchange on different domains. Someone editing a
Template could keep the real issuer and sign-in page but point the token URL at their
own server. The Client's allowlist prevents OCC from sending codes or secrets there.

For example, teams A and B can share this Client even though each uses a different
token endpoint.

```yaml
issuer: https://login.example.org
allowedTokenUrls:
  - https://tokens.example.org/team-a/token
  - https://tokens.example.org/team-b/token
```

Each team's Template names the same issuer and its own token URL. A third Template
using `https://tokens.example.org/team-c/token` cannot use this Client, even though
the host matches.

The list controls which URL OCC can use for exchange or configure for renewal.
See the [Gateway limits](#renewal-with-openshell) for delegated requests.
Template destinations and Agent policy govern which APIs the Agent can call.

## Setup and consent

An Installation administrator can create the Client and Template in either order.
Starting with the Template gives them the callback URL before they register the app.

1. **Save the Template.** For `manual`, the administrator sets the issuer, authorization
   URL, token URL and optional revocation URL. Manual Templates require no issuer
   metadata at setup, exchange or refresh. The administrator chooses whether to
   share a callback. The Google starter shows **Setup required** until an
   administrator reviews and saves the full configuration. A rename keeps the
   existing version and leaves setup incomplete.

   For `mcp_discovery`, OCC verifies the resource, issuer, advertised endpoints and
   authentication methods. Discovery requires public addresses. If discovery fails,
   OCC rejects the configuration without switching to manual mode.

2. **Register the app with the provider.** Copy the [callback URL](#callback-urls)
   from the saved Template into the provider registration. The provider supplies
   a Client ID and, for a confidential Client, a secret.

3. **Register the Client in OCC.** Supply the credentials and authentication method.
   The Console can prefill the issuer and token URL from the Template. Review and submit
   the issuer and at least one allowed HTTPS token URL. OCC applies the Template's URL
   validation rules. Each URL must match exactly, including path and query. Wildcards
   and prefixes cannot authorize other URLs.

   The list is immutable. Rotating a secret preserves it. To change the list, retire
   the dependent grants, remove the Client and register it again.

4. **Connect an account.** OCC offers only Clients whose issuer matches and whose list
   includes the Template's token URL. Existing scope, visibility, TokenService and
   authentication rules still apply at consent and callback. For MCP, OCC also
   fetches fresh metadata at callback to confirm the issuer, authorization URL,
   token URL, authentication method and support for issuer reporting. Complete these checks before reading a secret or sending
   the code and PKCE verifier.

For both Client types, OCC checks `state` and exchanges the code using PKCE.
Refresh reuses the Client, authentication method and Template version saved at
consent. It sends the refresh token to that version's allowed URL, even if issuer
metadata changes or becomes unavailable.

For requests OCC sends, verify HTTPS, pin the resolved address and refuse redirects.
For MCP, reject any nonpublic address. Keep these checks for discovery, exchange,
OCC renewal and authenticated tool listing.

### Renewal with OpenShell

The Gateway renews the Provider for the Source's Namespace. OCC supplies the
saved Client ID, authentication method, exact allowed token URL and, for MCP,
the resource used at consent. Changing a Template or discovering new metadata
cannot retarget an existing grant.

**Use only trusted, direct HTTPS token endpoints that never redirect.** With
OpenShell 0.1.11, a public Client has no Workspace Secret to restrict renewal
destinations. If you require redirect refusal on every request, use OCC custody.

For both Client types, restrict Gateway egress to trusted destinations.
The Gateway resolves the host independently. Use OCC custody if each MCP
renewal must verify that all resolved addresses are public and connect to
one of those verified addresses.
[OpenShell #6248](https://github.com/ai-openshell/openshell/issues/6248) tracks
optional IP policy only.

### Renewal with OCC

With OCC custody, a transport failure before the refresh token could be sent
allows a retry. If transmission was possible and the outcome is unknown, stop
renewal and require fresh consent. The issuer may have rotated the token, and
reusing it can invalidate the grant.

## Callback URLs

Register the exact URL shown on the Template version. OCC chooses the path when saving
the version and combines it with OCC's configured public origin. Adding another issuer
cannot change the path.

OCC must identify the authorization server even in an Installation with one issuer.
A shared callback relies on the [authorization response issuer parameter](https://www.rfc-editor.org/rfc/rfc9207.html)
(`iss`). A distinct callback also works with servers that omit it.

- **Manual.** Leave **Use shared callback URL** off by default. Enable it only
  when the provider returns the exact configured issuer in `iss` on every
  authorization response, including errors. The administrator checks this
  requirement against the provider's behavior.
- **MCP discovery.** OCC chooses automatically. Use the shared callback only
  when verified issuer metadata reports
  `authorization_response_iss_parameter_supported: true`. Otherwise use a
  distinct callback. Failed discovery still blocks setup.

| Saved `useSharedCallback` | Callback path          | Issuer check                                            |
| ------------------------- | ---------------------- | ------------------------------------------------------- |
| `false`                   | `/oauth/callback/<id>` | Allow missing `iss`. Require an exact match if present. |
| `true`                    | `/oauth/callback`      | Require `iss` to match the saved issuer exactly.        |

Suppose both teams leave the manual setting off and use
`https://login.example.org/authorize`. Their different token URLs give them
different callback paths.

- Team A uses `/oauth/callback/Xhul5EOFX0P5wrIuAh8-IA`.
- Team B uses `/oauth/callback/9d3NAqq5rXwEuASGauSxYA`.

Register both URLs if the teams share one Client. Use separate registrations if the
provider permits only one redirect URI. The [distinct redirect URI defense](https://www.rfc-editor.org/rfc/rfc9700.html#section-4.4.2.2)
requires each authorization server to accept only its own exact derived URLs across
all its Client registrations.

### How OCC derives the ID

Hash the UTF-8 bytes of `JSON.stringify([issuer, authorizationUrl, tokenUrl])` with
SHA-256, using the exact saved strings. Encode the first 16 bytes as unpadded base64url.
The resulting ID has 22 characters. The same three values produce the same ID regardless
of scopes or API destinations. Reject the save if the Installation already uses that
ID for a different combination.

### What OCC checks on return

At consent start, OCC saves the exact redirect URI with the browser session, state, Client
and Template version. For both paths, OCC uses `state` to find the session and compares
the actual callback origin and path with the saved URI, excluding OAuth response
parameters. Check the path and issuer even on an error response. Reject mismatches
and missing required issuers before reading the secret or sending the code. Never
switch paths during an attempt. OCC uses the same saved `redirect_uri` for exchange.

Changing the callback setting creates an immutable version. Later attempts use
the new URL. Pending attempts keep the original URL and issuer checks.

## Interface changes

### API

- Require `allowedTokenUrls` at OAuth Client registration. Return it as read-only Client
  configuration and show it in the Console.
- Keep one `tokenUrl` on each OAuth Template version. Accept `useSharedCallback`
  only with manual settings. Default it to `false`. Return the effective value
  on both manual and MCP versions.
- Return `configured` on OAuth versions. This indicates that an administrator
  saved the settings. Check Client availability separately.
- Replace the Installation-wide `meta.redirectUri` with a read-only `redirectUri`
  on configured OAuth versions. Show it before Client registration. If OCC lacks
  a public origin, omit the URL and show **Public origin required** in the Console.
  Static Templates have no callback.

### IAM

No changes. Installation administrators register Clients and configure Templates.
Namespace callers can select eligible Clients for consent under the existing Source
permissions. They cannot add a URL to a Client.

### Database entities

Store the allowlist on the Client. Keep registrations unique by scope, issuer and
Client ID. A Client without a list cannot use any token URL.

Record the callback choice on each configured, immutable OAuth Template version.
The mode identifies its source (administrator settings or verified MCP discovery).
Exclude unconfigured versions from consent. Reuse the session's `redirectUri`.

### Driver contracts

OCC stores `allowedTokenUrls` for both Client types. For a confidential Client,
OCC includes the list in the registration passed to `prepareClientSecret` (when
implemented) and `registerClientSecret`. Public Clients skip secret registration.
Use the [registration scopes](20261124-credential-design-1-0/oauth-client-associations.md#secret-scope-and-custody)
for the Client's authentication method. Keep identity checks and secret rotation.

The OpenShell Driver copies the list into `refresh_use.allowed_endpoints` when creating
the Workspace Secret. Registration needs no Template or discovery metadata.

```mermaid
sequenceDiagram
  participant O as OCC
  participant D as OpenShell Driver
  participant G as Gateway
  Note over O: Save Client with URLs A and B
  opt Confidential Client only
    O-->>D: Register secret with allowed URLs A and B
    D-->>G: Create Workspace Secret restricted to A and B
  end
  Note over O: At consent, check the selected URL<br/>against the Client list
```

[OpenShell 0.1.11](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-server/src/grpc/secret.rs#L156-L182)
accepts up to 16 endpoints per Workspace Secret and [rejects URLs with a query](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-core/src/token_endpoint.rs#L90-L104).
Reject confidential Client registration before storing a secret if the Driver cannot
represent the list exactly.

Both bundled Drivers can renew grants for manual and MCP Templates with public
or confidential Clients. Remove the separate `supportsRenewal` filter at consent.
Keep the selected owner's grant storage, renewal and retirement responsibilities.
Never fall back to another Driver.

## Simplifications

A single URL per Client would prevent the teams above from sharing a registration.
An immutable list supports both teams without an update API.

The [earlier issuer check](https://github.com/openclaw/openclaw-enterprise/pull/7384)
assumed every provider published metadata. The explicit list lets an administrator
configure a provider from its documented endpoints. It also lets refresh continue
during a metadata outage or after the provider stops advertising a token URL.
If the URL is no longer trusted, retire the affected grants. To use a different
URL, reconnect the accounts.

Choosing the callback per Template version replaces the
[single shared callback](0027-agent-oauth-connections/index.md) and
[second-issuer check](https://github.com/openclaw/openclaw-enterprise/blob/f00a53f559bce0273f61afc99dad6d1c9fda93a1/specs/rfcs/20261124-credential-design-1-0/oauth-client-associations.md#eligibility-and-consent).
Remove `hasOtherConnectionIssuer` and the per-session `issuerRequired` flag.

## Switching to the new rules

Expire pending Template consent attempts during the upgrade. Leave earlier Client
allowlists empty and earlier versions unconfigured. Never infer permission from a
Template, a previous exchange or a newer registration.

An incompatible grant requires fresh consent. Mark renewal as failed with
`consent_upgrade_required` and recovery action `reauthorize`. Stop scheduling
renewal. Refuse forced renewal, new Plugin selection and token resolution even
while an access token is unexpired. Keep the Source available for removal.
Credentials already delivered can remain valid at the provider. Built-in device
login is unaffected.

Retire affected Sources. Administrators save the Template settings, register the
displayed callback with the provider and register Clients with explicit allowed
URLs. Users reconnect and select the replacement Sources.

## Acceptance Criteria

- **Registration.** Through the API and PostgreSQL, create a Client and manual Templates
  in either order. Reject in-place list edits. Connect both teams' accounts, rotate the
  shared secret, verify that the list is unchanged and renew both accounts.
- **Exchange and renewal.** With a controlled HTTPS issuer that publishes no metadata,
  connect and renew accounts with public and confidential Clients. Verify the exact
  destinations and absence of discovery requests. A new Template version cannot
  redirect renewal.
- **Client selection.** Reject an unlisted path for the same issuer and a listed URL
  for a different issuer. Check both selection and direct requests. Verify that OCC
  reads no secret and sends no grant to the refused endpoint.
- **Template validation.** Keep the starter unconfigured through a rename. Block
  consent until an administrator saves its settings. Distinguish that case from
  a configured Template missing a public origin. At MCP setup and exchange,
  reject missing required metadata, inconsistent metadata and private addresses.
  Reject an advertised but unlisted token URL at Client selection. Never fall back
  to manual mode.
- **MCP refresh.** Test public and confidential Clients, including delegated renewal
  where supported. After consent, change the advertised token URL, then take metadata
  offline. In both cases, verify that refresh uses the original allowed endpoint,
  sends the saved resource and makes no discovery request. For OCC requests,
  reject private DNS answers, invalid TLS certificates and redirects. Verify
  that no credentials reach a redirect target. Exercise native renewal with a
  trusted direct endpoint under the [Gateway limits](#renewal-with-openshell).
- **Callback choice.** Check the manual default and explicit opt-in. For MCP,
  reject manual overrides and derive the choice from verified issuer metadata.
  Check the effective value and callback URL in the API and Console.
- **Callback validation.** With one or more issuers, test both modes on success
  and provider errors. Require the exact issuer on the shared path. Accept its
  omission on the derived path. Reject a mismatched issuer or swapped path before
  secret access or token traffic. Verify the exact `redirect_uri` at authorization
  and exchange.
- **Callback stability.** Reproduce both example paths. Vary each URL separately and
  verify that the ID changes. Editing scopes preserves it. Force a collision and verify
  that OCC rejects the new version and preserves the original callback. An edit during
  consent preserves the pending session's path and issuer checks.
- **Upgrade.** Require earlier attempts to restart. Verify that a new Template
  version cannot reactivate an incompatible grant. Check the recovery status,
  absence of repeated renewals and refusal to serve even an unexpired token.
  Remove the Source and reconnect with an explicit allowlist.
- **Secret registration.** Register a confidential Client before creating any Template.
  Verify that the Driver receives the exact list. For a public Client, verify that OCC
  enforces the list without calling `registerClientSecret`.
- **OpenShell.** With a real Gateway, verify that the Workspace Secret permits exactly
  the listed endpoints before and after rotation. Reject an unrepresentable list before
  creating the Secret. With a public Client, verify renewal without a Workspace
  Secret. Enroll, use, renew, use again and withdraw access for manual and MCP
  Templates. Check authenticated MCP tool listing, calls, denied access and
  Namespace separation. Repeat delivery with OCC custody and the same Sandbox
  Driver. Identify controlled issuers separately from real provider accounts.
