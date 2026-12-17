---
rfc: index.md
---

# OAuth JWT Bearer grants for service accounts

**Let an Agent use a service account without a person signing in.** Add a JWT Bearer grant to
[Credential Design 1.0](index.md). TokenService exchanges a signed JSON Web Token (JWT) for a
short-lived access token. To renew, it signs a new JWT instead of using a refresh token.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    fontSize: 14px
    primaryTextColor: "#344054"
    lineColor: "#8B949E"
    edgeLabelBackground: "#FFFFFF"
  flowchart:
    curve: linear
    nodeSpacing: 28
    rankSpacing: 32
    padding: 14
---
flowchart TB
  Owner["<b>TokenService</b><br/>Holds the private key"]
  Issuer["<b>OAuth token endpoint</b><br/>Verifies the signature"]
  Proxy["<b>Credential Proxy</b><br/>Checks the model request"]
  Model["<b>Inference endpoint</b><br/>Receives the access token"]
  Owner -.->|signed assertion| Issuer
  Issuer -.->|access token and expiry| Owner
  Owner -.->|supply a current token| Proxy
  Proxy -.->|approved inference POST| Model
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-width:1px,stroke-dasharray:4 4
  class Owner,Issuer,Proxy,Model pending
  linkStyle default stroke:#8B949E,stroke-width:1px
```

TokenService posts this form to the approved HTTPS token endpoint without following
redirects. The assertion [is the grant](https://www.rfc-editor.org/rfc/rfc7523#section-2.1),
not a `client_assertion` for
[client credentials](https://github.com/openclaw/openclaw-enterprise/pull/8592).

```text
grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer
assertion=<signed JWT>
```

TokenService sets issue and expiry times. The issuer profile fixes the algorithm and claims:

- [Standard](https://www.rfc-editor.org/rfc/rfc7523#section-3): registered issuer, subject
  and audience. Send scopes in the form.
- [Google service account](https://developers.google.com/identity/protocols/oauth2/service-account):
  RS256, account email as `iss`, space-separated `scope`, and
  `https://oauth2.googleapis.com/token` as endpoint and audience. Omit `sub` to avoid
  impersonation. Import only the identity and key, never the endpoint.

## Interface changes

### APIs

Register a signing Client (`POST /credential-clients`, write-only key) and a JWT Bearer
Connection Template without a browser callback. Pass both IDs to
`POST /namespaces/{namespaceId}/credential-sources`. The Agent creator
[selects the Source](https://github.com/openclaw/openclaw-enterprise/pull/8899), never a key
or claims.

### IAM

Only an Installation admin with Source creation permission in the Namespace can enroll an
account. Existing Source grants allow use, not signing.

### Database entities

Enforce matching Client kind and Namespace. Bind the Client to the approved identity,
profile, token URL, audience, scopes, Template and inference POST. Template edits cannot
expand approval. Model discovery needs separate authorization. Public records contain no
secrets.

### Driver contracts

Add a signing Client purpose and JWT Bearer Source to
[TokenService](../../../packages/contracts/src/drivers/token-service/index.ts), starting with
OCC. Advertise support through Client scopes. Unsupported owners reject enrollment before
storing keys.

- Require a valid, expiring bearer token within approved scopes before marking the Source
  ready. Retry transient errors and report issuer refusals.
- Renew before expiry. Retry [delivery](token-service-instance-and-updates.md) with the saved
  version. Reject proxies that cannot stop use at expiry.
- Verify a replacement key with the issuer for the same identity before switching. Block
  deletion of referenced Clients. The [recorded owner](client-custody-receipts.md) retires
  the key.

## Simplifications

Reuse TokenService scheduling and Credential Proxy delivery. No Vertex-specific provider,
static startup key or change to GitHub App exchange.

## Acceptance Criteria

Proposed, not verified against Vertex. Use synthetic identities before live qualification.

- Verify both profiles with a controlled issuer. Reject wrong keys, audiences, redirects and
  unauthorized enrollment.
- Run a Dedicated Harness tool call through the Proxy before and after renewal. Only the
  approved model request receives the access token. Neither the Harness nor the Proxy
  receives the key or assertion. Logs and audit contain no secrets.
- Exercise lost replies, delivery failure, rotation and cleanup. Enforce expiry and
  withdrawal across restarts without disrupting other bindings.
