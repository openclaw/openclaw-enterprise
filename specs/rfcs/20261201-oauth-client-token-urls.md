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

This lets an administrator set up a manual Template for an issuer that publishes no
discovery metadata. Templates that use Model Context Protocol (MCP) discovery keep their
discovery and verification requirements.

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

1. **Register the Client.** The Installation administrator supplies a nonempty list of
   exact HTTPS token URLs for a public or confidential Client. Apply the Template's URL
   validation and compare the full URL, including the path and any query. Do not match
   wildcards or prefixes. Secret rotation preserves the list. To change it, retire
   dependent grants, remove the Client and register it again. Existing deletion and
   uniqueness checks still apply. Never infer approval from a Template.
2. **Save the Template.** The Client and Template can be created in either order. For
   `manual`, the Installation administrator approves the issuer, browser authorization
   URL, token URL and optional revocation URL. They configure the Client's authentication
   method at registration. OCC trusts those choices without fetching issuer metadata.
   Keep the unapproved Google starter unavailable until an administrator approves it.
   For `mcp_discovery`, OCC still discovers and verifies the resource and issuer, checks
   the advertised endpoints and authentication methods, and requires public addresses.
   Failed discovery cannot switch a Template to manual mode.
3. **Select and exchange.** Offer only Clients that satisfy the existing scope, visibility,
   TokenService and authentication rules, match the exact issuer, and allow the version's
   token URL. Enforce the same checks server-side at consent and callback, before
   retrieving a secret or sending a code and PKCE verifier. OCC sends the initial token
   request itself, before the TokenService stores the grant. Keep state, PKCE, callback
   issuer checks (including multi-issuer detection), HTTPS verification, address pinning
   and redirect refusal. Public Clients get the same destination check without a secret.
4. **Renew.** The component that sends the refresh token enforces the approved destination.
   This is OCC for OCC-owned grants and the Gateway for OpenShell-owned grants. For manual
   Templates, approval stays in force even if the issuer stops advertising the URL.
   MCP keeps its existing metadata revalidation.

## Interface changes

### API

Add required `allowedTokenUrls` to OAuth Client registration and return it with the
nonsecret Client configuration. Expose it in the Console. Keep `tokenUrl` on each Template
version. Show whether the administrator approved a manual version or OCC verified MCP
metadata. Do not fabricate issuer metadata for a manual approval.

### IAM

No changes. Installation administration controls registration and Template approval.
Namespace callers can select eligible Clients for consent under the existing Source
permissions. They cannot add a URL to a Client.

### Database entities

Persist the approved URLs with the OAuth Client. Preserve the unique registration per
scope, issuer and client ID. Distinguish an approved manual version, an unapproved starter
and a version with verified MCP metadata in Template storage and eligibility queries.
A Client with no explicit list authorizes no destination.

### Driver contracts

Pass the Client's approved URLs to the selected TokenService when registering confidential
material. The Client owns the approval. The Driver enforces it where it sends credentials.
The selected Driver must still support the Client's scope, including for public Clients.
GitHub App keys and built-in sign-in flows without a registered Client are unchanged.

For a confidential Client, the OpenShell Driver copies `allowedTokenUrls` into
`refresh_use.allowed_endpoints` when creating the Workspace Secret. Each account Provider
references that Secret and uses its Template's single URL. OpenShell already checks the
destination when binding and minting. Public Clients have no Workspace Secret. OCC still
checks the URL before exchange and configures the Provider with the approved URL.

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
accepts up to 16 entries and [rejects URLs with a query](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-core/src/token_endpoint.rs#L90-L104).
If the selected Driver cannot represent the list exactly, reject registration before
storing the secret. This mapping uses the existing OpenShell API. Native renewal remains
ineligible for MCP wherever it cannot revalidate metadata.

## Simplifications

Remove issuer metadata requests from the manual path, including before exchange and
OCC-owned refresh. Keep discovery specific to MCP. Requiring only an issuer would let a
Template choose where an existing Client's credentials go. Requiring one URL per Client
would prevent sharing one registration across the two Templates above. Supplying the list
up front avoids a later approval API and works with immutable Workspace Secrets.

## Acceptance Criteria

- Through the API and PostgreSQL, register the Client and approve manual Templates in
  either order. Use a controlled HTTPS issuer with no metadata. Complete consent and
  renewal for public and confidential Clients without a metadata request. Verify which
  URL received each request. Rotate the shared secret and renew both accounts.
- Refuse a same-issuer Template at an unlisted path and a different issuer at a listed URL.
  Check selection and direct requests. Show that no secret is read and no grant reaches
  the refused endpoint. Verify callback issuer checks with multiple issuers and confirm
  that a new Template version cannot redirect renewal.
- Keep the unapproved starter unusable. Exercise MCP discovery, including missing or
  changed metadata, an advertised but unlisted token URL, and a private MCP address.
  None can bypass approval by falling back to manual mode.
- For native custody, verify with a real OpenShell Gateway that two Providers can renew
  through one Secret at their respective approved URLs and that an unlisted URL receives
  nothing. Reject an unrepresentable list at registration.
