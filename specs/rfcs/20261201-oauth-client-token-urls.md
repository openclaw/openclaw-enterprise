---
status: Proposed
implementation_status: Not implemented
author: stevenlee-oai
---

# Approve token URLs when registering an OAuth Client

- **ID:** RFC-20261201-oauth-client-token-urls
- **Created:** 2026-12-01
- **Related:** [OAuth endpoint authority](20261125-oauth-endpoint-authority.md) · [Credential Design 1.0](20261124-credential-design-1-0/index.md)

## Summary

Let an administrator register an OAuth Client with its `issuer` and the exact token URLs it may use
(`allowedTokenUrls`). Each Connection Template version still specifies the one `tokenUrl`
it uses. OpenClaw Control Plane (OCC) can use the Client with that version only if the
issuers match and the list contains that URL.

An issuer can support manual Templates without publishing discovery metadata or returning
`iss`. Each Template version tells the administrator which callback URL to register.
Templates that use Model Context Protocol (MCP) discovery keep their discovery and
verification requirements.

## Why approve URLs on the Client?

[The current design](https://github.com/openclaw/openclaw-enterprise/pull/7384) asks the
issuer to confirm the URLs even when an administrator types them in. That protects an
existing Client. Someone who can save a Template could otherwise name the right issuer,
send users to its real sign-in page, and direct OCC to send the code and client secret to
their own token endpoint. But it also rules out issuers that document their endpoints
without publishing a `.well-known` document.

The person registering a Client can approve the token URLs at the same time they supply
its credentials. A later Template cannot expand that approval. The issuer and token
endpoint can have different origins.

## One Client, two Templates

An administrator registers one Client. These are the relevant fields.

```yaml
issuer: https://login.example.org
allowedTokenUrls:
  - https://tokens.example.org/team-a/token
  - https://tokens.example.org/team-b/token
```

Each manual Template below uses that issuer. Only the token URL differs.

| Template's `tokenUrl`                     | Result                                                                        |
| ----------------------------------------- | ----------------------------------------------------------------------------- |
| `https://tokens.example.org/team-a/token` | Exchange and renew at team A's URL.                                           |
| `https://tokens.example.org/team-b/token` | Reuse the same Client at team B's URL.                                        |
| `https://tokens.example.org/team-c/token` | Refuse before reading the secret or sending the grant, even on the same host. |

Each grant keeps the Client and Template version selected at consent. If team A's
endpoint fails, the grant stays pinned to A. Template destinations and Agent policy
separately govern which APIs the Agent can call.

## How OCC uses the approval

Typically, an Installation administrator saves a Template and registers its callback
URL with the OAuth provider. They use the resulting credentials to register the
Credential Client in OCC. The Console can prefill the Template's issuer and token URL,
but the administrator must explicitly approve each token URL. The API allows either
creation order.

1. **Save the Template.** For `manual`, the Installation administrator approves the issuer,
   browser authorization URL, token URL and optional revocation URL.
   OCC trusts those choices without fetching issuer metadata.
   Keep the unapproved Google starter unavailable until an administrator approves it.
   For `mcp_discovery`, OCC still discovers and verifies the resource and issuer, checks
   the advertised endpoints and authentication methods, and requires public addresses.
   Failed discovery cannot switch a Template to manual mode.
2. **Register the Client.** The Installation administrator supplies the authentication
   method and a nonempty list of exact HTTPS token URLs for a public or confidential
   Client. Apply the Template's URL validation and compare the full URL, including the
   path and any query. Do not match wildcards or prefixes. The list is immutable.
   Rotating a secret preserves it. To replace the list, retire dependent grants, remove
   the Client and register it again.
3. **Select and exchange.** Offer only Clients that satisfy the existing scope, visibility,
   TokenService and authentication rules, match the exact issuer, and allow the version's
   token URL. Enforce the same checks server-side at consent and callback, before
   retrieving a secret or sending a code and PKCE verifier. OCC sends the initial token
   request itself, before the TokenService stores the grant. Keep state, PKCE, HTTPS
   verification, address pinning and redirect refusal. Public Clients get the same
   destination check without a secret.
4. **Renew.** OCC renews OCC-owned grants. The Gateway renews OpenShell-owned grants.
   Both must send the refresh token only to the saved Template version's URL and refuse
   redirects, even to another approved URL. For manual Templates, approval stays in force
   even if the issuer stops advertising the URL. MCP requires metadata revalidation
   before renewal.

## Which callback URL should the administrator register?

OCC chooses a mix-up defense for each Template version, even with one issuer.
This replaces the [single shared callback](0027-agent-oauth-connections/index.md) and
[second-issuer check](20261124-credential-design-1-0/oauth-client-associations.md).
Adding an issuer no longer changes what another issuer must return.

OCC chooses the path when it saves the immutable Template version. Both paths use OCC's
configured public origin.

| Template version                                                                        | Callback path          | What OCC checks before exchange                                                                     |
| --------------------------------------------------------------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------- |
| Verified MCP issuer metadata has `authorization_response_iss_parameter_supported: true` | `/oauth/callback`      | Require `iss` to match the saved issuer exactly.                                                    |
| Verified MCP metadata omits the flag or sets it to `false`, or the Template is manual   | `/oauth/callback/<id>` | Require the exact saved callback path. If `iss` is present, it must match the saved issuer exactly. |

For `<id>`, hash the UTF-8 bytes of `JSON.stringify([issuer, authorizationUrl, tokenUrl])`
with SHA-256, using the exact saved strings. Encode the first 16 bytes of the digest
as unpadded base64url. This gives a 22-character ID. Templates with the same three
values share the path, regardless of scopes or API destinations. Reject the Template
save if the Installation already uses that ID for a different combination of URLs.

If both teams above use `https://login.example.org/authorize`, register these paths
under OCC's public origin with their authorization server.

- Team A uses `/oauth/callback/Xhul5EOFX0P5wrIuAh8-IA`.
- Team B uses `/oauth/callback/9d3NAqq5rXwEuASGauSxYA`.

Use separate registrations if the server permits only one redirect URI.
The [distinct redirect URI defense](https://www.rfc-editor.org/rfc/rfc9700.html#section-4.4.2.2)
depends on each server accepting only its own exact callbacks. It fails if a server also
accepts another server's callback, even under a different Client registration.

At consent start, OCC saves the exact redirect URI with the browser session, state,
Client and Template version. On return, use `state` to find the session. Compare the
actual callback origin and path with the saved URI, excluding the OAuth response
parameters. Reject a wrong route or issuer before reading the Client secret or sending
the code. Send the same saved `redirect_uri` at exchange. Never switch paths on return.

## Interface changes

### API

Require `allowedTokenUrls` at OAuth Client registration and return it as read-only
Client configuration. Expose it in the Console. Keep `tokenUrl` on each Template
version. Show whether the administrator approved a manual version or OCC verified MCP
metadata. Replace the installation-wide `meta.redirectUri` with a read-only `redirectUri`
on each OAuth Template version. Show it in the Console before Client registration.
Static bearer Templates have no callback.

### IAM

No changes. Installation administration controls registration and Template approval.
Namespace callers can select eligible Clients for consent under the existing Source
permissions. They cannot add a URL to a Client.

### Database entities

Persist the approved URLs with the OAuth Client. Preserve the unique registration per
scope, issuer and client ID. Distinguish an approved manual version, an unapproved starter
and a version with verified MCP metadata in Template storage and eligibility queries.
A Client with no explicit list authorizes no destination. Record verified support for
`iss` on the immutable version. Reuse the consent session's `redirectUri`.

### Driver contracts

Both the OCC and OpenShell TokenService Drivers must support public and confidential
Clients with manual and MCP Templates. Check Client scope at registration, even for
public Clients. OCC accepts Installation and Namespace Clients. OpenShell requires a
Client in the destination Namespace. Either Driver can use an Installation Template.
GitHub App keys and built-in sign-in flows without a registered Client are unchanged.

When registering a confidential Client, pass its approved URLs to the selected
TokenService with the secret. The OpenShell Driver copies `allowedTokenUrls` into
`refresh_use.allowed_endpoints` when creating the Workspace Secret. Each account Provider
references that Secret and uses its Template's single URL. OpenShell already checks the
destination when binding and minting. Public Clients have no Workspace Secret. OCC still
checks the URL before exchange and configures the Provider with the approved URL.

Enable each combination only when the Driver can enforce the renewal rules. Before
enabling public Clients on OpenShell, verify with a real Gateway that it sends refresh
tokens only to the selected URL and refuses redirects. For MCP, the Gateway must also
revalidate metadata before refresh. Until a combination meets its requirements, omit it from
selection and reject direct requests at consent and callback.

The proposed flow below shows why both OCC and the Gateway check the destination for a
confidential Client. OCC makes the first request. The Gateway can renew later on its own.

```mermaid
sequenceDiagram
  participant O as OCC
  participant G as OpenShell Gateway
  participant T as Token endpoint A
  O-->>G: Register shared Secret with allowed URLs A and B
  O->>O: Match issuer and find A in the Client's list
  O->>G: Resolve shared secret for exchange
  G->>O: Return secret to authorized operator
  O->>T: Exchange code at A
  O-->>G: Bind account Provider to A and the shared Secret
  G->>G: Check A against the Secret's allowed URLs
  G->>T: Refresh at A
```

[OpenShell 0.1.11](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-server/src/grpc/secret.rs#L156-L182)
accepts up to 16 endpoints per Workspace Secret and [rejects URLs with a query](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-core/src/token_endpoint.rs#L90-L104).
If the selected Driver cannot represent the list exactly, reject registration before
storing the secret.

## Simplifications

Remove issuer metadata requests from the manual path, including before exchange and
OCC-owned refresh. Keep discovery specific to MCP. Requiring only an issuer would let a
Template choose where an existing Client's credentials go. Requiring one URL per Client
would prevent sharing one registration across the two Templates above. Supplying the list
up front avoids an update API. OpenShell already lets the administrator rotate the
Workspace Secret value while keeping its approved endpoints fixed.

Expire any remaining old consent attempts when switching to the new rules. Users restart
consent after the administrator registers the Client with explicit token URLs and sets
up the displayed callback at the provider. This keeps the two callback policies separate
and lets OCC remove `hasOtherConnectionIssuer` and the per-session `issuerRequired` flag.

## Acceptance Criteria

- Through the API and PostgreSQL, register the Client and approve manual Templates in
  either order. Use a controlled HTTPS issuer with no metadata. Complete consent and
  renewal for public and confidential Clients without a metadata request. Verify which
  URL received each request. Reject in-place list edits. Rotate the shared secret,
  verify that the list is unchanged and renew both accounts.
- Refuse a same-issuer Template at an unlisted path and a different issuer at a listed URL.
  Check selection and direct requests. Show that no secret is read and no grant reaches
  the refused endpoint. Confirm that a new Template version cannot redirect renewal.
- With verified `iss` support, accept only a matching `iss` on the shared path, even with
  one issuer. For manual and verified MCP versions without advertised support, complete
  consent without `iss` on the exact derived path with multiple issuers configured.
  Reject a mismatched `iss`, a swapped path or the wrong callback mode before secret
  access or token traffic. Verify the exact `redirect_uri` at authorization and exchange.
- Reproduce both example paths. Vary each URL separately and verify that the path changes.
  Editing scopes preserves the path. Force an ID collision between different combinations
  and verify that OCC rejects the new version and preserves the original callback.
- An edit during consent leaves the pending session on its saved path. Verify that a
  session from before the switch must restart.
- Keep the unapproved starter unusable. Exercise MCP discovery, including missing or
  changed metadata, an advertised but unlisted token URL, and a private MCP address.
  None can bypass approval by falling back to manual mode.
- Complete consent and renewal for all four combinations on each Driver. When a Driver
  lacks a required capability, verify that OCC blocks consent and exchange. For MCP, change the
  advertised token URL after consent and verify that renewal stops before sending
  the refresh token.
- With a real OpenShell Gateway, renew two Providers through one Secret at their
  respective approved URLs. Verify that the Gateway refuses an unlisted URL without
  contacting it. Reject an unrepresentable list at registration.
- Verify direct renewal for a public Client on the same Gateway. For both Client types,
  redirect A to approved URL B and verify that renewal fails and B receives no request.
