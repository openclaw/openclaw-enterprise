---
status: Proposed
implementation_status: Partially implemented
author: stevenlee-oai
---

# Configure allowed token URLs on OAuth Clients

- **ID:** RFC-20261201-oauth-client-token-urls
- **Created:** 2026-12-01
- **Related:** [OAuth endpoint authority](20261125-oauth-endpoint-authority.md) · [Credential Design 1.0](20261124-credential-design-1-0/index.md)

## Summary

Some OAuth providers document their endpoints without publishing discovery metadata.
The [current issuer check](https://github.com/openclaw/openclaw-enterprise/pull/7384)
prevents administrators from using these providers even with a manual Connection Template.

Let administrators set `allowedTokenUrls` when registering an OAuth Client. Each
Template version specifies one `tokenUrl`. OpenClaw Control Plane (OCC) can use a
Client with a Template only if their issuers match exactly and the list contains that URL.

Manual Templates can then work without discovery. For Model Context Protocol (MCP)
Templates, OCC verifies metadata at setup and before code exchange. In both cases,
OCC shows the exact callback URL to register with the provider. Refresh uses the
saved token URL without fetching metadata again.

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

The list controls where credentials go for token exchange and renewal. Template
destinations and Agent policy separately govern which APIs the Agent can call.

## Setup and consent

An Installation administrator can create the Client and Template in either order.
Starting with the Template gives them the callback URL before they register the app.

1. **Save the Template.** For `manual`, the administrator sets the issuer, authorization
   URL, token URL and optional revocation URL. Manual Templates require no issuer
   metadata at setup, exchange or refresh. The Google starter stays unavailable for
   consent until an administrator reviews and saves it.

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
   fetches fresh issuer metadata at callback to confirm the issuer, token URL and
   authentication method. Complete these checks before reading a secret or sending
   the code and PKCE verifier.

For both Client types, OCC checks `state` and exchanges the code using PKCE.
Refresh reuses the Client, authentication method and Template version saved at
consent. It sends the refresh token to that version's allowed URL without discovery.

Every token request, including refresh, must verify HTTPS, pin the resolved address
and refuse redirects. For MCP, the sender must also check that all resolved addresses
are public. These requirements apply when a Driver delegates renewal to a Gateway.

## Callback URLs

Register the exact URL shown on the Template version. OCC chooses the path when saving
the version and combines it with OCC's configured public origin. Adding another issuer
cannot change the path.

The callback must identify the expected authorization server, even in an Installation
with one issuer. Some servers return their issuer in the OAuth response parameter
`iss`. OCC uses the shared path only when verified MCP metadata advertises that
behavior with `authorization_response_iss_parameter_supported: true`.

| Template version                                 | Callback path          | Issuer check                                                   |
| ------------------------------------------------ | ---------------------- | -------------------------------------------------------------- |
| MCP with advertised support                      | `/oauth/callback`      | Require `iss` to match the saved issuer exactly.               |
| All manual Templates and all other MCP Templates | `/oauth/callback/<id>` | Allow missing `iss`. If present, require the same exact match. |

For example, suppose both teams use manual Templates with
`https://login.example.org/authorize`. Their different token URLs give them different
callback paths.

- Team A uses `/oauth/callback/Xhul5EOFX0P5wrIuAh8-IA`.
- Team B uses `/oauth/callback/9d3NAqq5rXwEuASGauSxYA`.

Register both URLs if the teams share one Client. Use separate registrations if the
provider permits only one redirect URI. The [distinct redirect URI defense](https://www.rfc-editor.org/rfc/rfc9700.html#section-4.4.2.2)
requires each authorization server to accept only its own exact callbacks, across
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
parameters. OCC rejects any route or issuer mismatch before reading the secret or
sending the code. It uses the same saved `redirect_uri` for exchange.

## Interface changes

### API

- Require `allowedTokenUrls` at OAuth Client registration. Return it as read-only Client
  configuration and show it in the Console.
- Keep `tokenUrl` on each Template version. Show whether an administrator configured
  the version manually or OCC verified the endpoints through MCP discovery.
- Replace the Installation-wide `meta.redirectUri` with a read-only `redirectUri` on
  each OAuth Template version. Show it before Client registration. Static bearer
  Templates have no callback.

### IAM

No changes. Installation administrators register Clients and configure Templates.
Namespace callers can select eligible Clients for consent under the existing Source
permissions. They cannot add a URL to a Client.

### Database entities

Store the allowlist on the Client. Keep registrations unique by scope, issuer and
Client ID. A Client without a list cannot use any token URL.

Record verified `iss` support on the immutable Template version. Eligibility queries
must distinguish manual versions saved by an administrator, untouched starters
and versions with verified MCP metadata. Reuse the consent session's `redirectUri`.

### Driver contracts

The only TokenService contract change is to supply `allowedTokenUrls` to
`registerClientSecret` for a confidential OAuth Client. Keep the existing Client
identity, scope checks and secret rotation behavior. OCC stores the list for both
Client types. Public Clients skip secret registration.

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

Account grant storage and renewal interfaces stay unchanged. Before enabling OpenShell
renewal for public Clients, verify redirect refusal with a real Gateway.

## Simplifications

A single URL per Client would prevent the teams above from sharing a registration.
An immutable list supports both teams without an update API.

Using the saved token URL lets refresh continue during a discovery outage. OCC can
also keep sending credentials to that URL after the issuer stops advertising it.
If the URL is no longer trusted, retire the affected grants. To use a different
URL, reconnect the accounts.

Choosing the callback per Template version replaces the
[single shared callback](0027-agent-oauth-connections/index.md) and
[second-issuer check](20261124-credential-design-1-0/oauth-client-associations.md).
Remove `hasOtherConnectionIssuer` and the per-session `issuerRequired` flag.

## Switching to the new rules

Expire pending consent attempts. Administrators register Clients with explicit token
URLs and configure the displayed callbacks at the provider. Users then restart consent.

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
- **Template validation.** Block consent with the untouched starter. At MCP setup
  and exchange, reject missing or inconsistent metadata and private addresses.
  Reject an advertised but unlisted token URL at Client selection. Never fall back
  to manual mode.
- **MCP refresh.** Test public and confidential Clients, including delegated renewal
  where supported. After consent, change the advertised token URL, then take metadata
  offline. In both cases, verify that refresh contacts only the original allowed
  endpoint and makes no discovery request. Reject a private DNS answer, invalid TLS
  certificate or redirect. Verify that no credentials reach a redirect target.
- **Callback validation.** With one issuer, require a matching `iss` on the shared path.
  With multiple issuers, complete consent without `iss` on the saved derived path for
  both manual and MCP Templates without advertised support. Reject a mismatched `iss`,
  swapped path or wrong callback mode before secret access or token traffic. Verify
  the exact `redirect_uri` at authorization and exchange.
- **Callback stability.** Reproduce both example paths. Vary each URL separately and
  verify that the ID changes. Editing scopes preserves it. Force a collision and verify
  that OCC rejects the new version and preserves the original callback. An edit during
  consent preserves the pending session's path. Sessions from before the switch must restart.
- **Secret registration.** Register a confidential Client before creating any Template.
  Verify that the Driver receives the exact list. For a public Client, verify that OCC
  enforces the list without calling `registerClientSecret`.
- **OpenShell.** With a real Gateway, verify that the Workspace Secret permits exactly
  the listed endpoints before and after rotation. Reject an unrepresentable list before
  creating the Secret.
