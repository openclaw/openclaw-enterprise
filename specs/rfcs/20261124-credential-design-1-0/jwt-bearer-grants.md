---
rfc: index.md
---

# OAuth JWT Bearer grants for service accounts

**Partially implemented.** [#8904](https://github.com/openclaw/openclaw-enterprise/pull/8904) defines the contract. The [Template editor and OCC exchange](../../../docs/reference/credential-sources.md#jwt-bearer-templates) are in place. Signing Client registration, Source enrollment, scheduled renewal and Agent delivery remain open.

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

## Configure the grant

Choose **OAuth 2.0 → JWT Bearer** on a Connection Template. Authorization Code
uses a browser callback. JWT Bearer uses a signing Client instead.

| Setting                | Choices                                    | [Google service account preset](https://developers.google.com/identity/protocols/oauth2/service-account) |
| ---------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Token URL and audience | Exact HTTPS endpoint and intended audience | Both `https://oauth2.googleapis.com/token`                                                               |
| `subjectMode`          | `client` or `omit`                         | Omit to avoid user impersonation                                                                         |
| `scopePlacement`       | `form` or `jwt` (signed claim)             | Signed claim                                                                                             |

The admin selects scopes and API destinations. Save the settings, not a provider name.
Never take the token URL from an imported key.

## Interface changes

### APIs

Save the Template with `type: oauth2` and `grantType: jwt_bearer`. Register the
signing identity (`iss`, optional `sub` and key ID) and write-only RSA key at
`POST /credential-clients`. For Google, use the account email as `iss`.
Pass both IDs to `POST /namespaces/{namespaceId}/credential-sources`.
The Agent creator [selects the Source](https://github.com/openclaw/openclaw-enterprise/pull/8899).

### IAM

Enrollment requires Installation administration and Namespace Source creation.
Source use grants no authority to sign arbitrary claims.

### Database entities

Pin the Client, Namespace, identity and approved Template version, including
claims, scopes and destinations. Edits cannot expand access. Discovery needs
separate approval. Public records contain no secrets.

### Driver contracts

[OCC TokenService](../../../packages/contracts/src/drivers/token-service/index.ts)
advertises signing Client support by scope. Unsupported owners reject keys before storage.

- For enrollment, renewal and rotation, use the [exact Client-approved token URL](../20261201-oauth-client-token-urls.md).
  Apply manual OAuth address checks, pin resolution per request, verify TLS and reject redirects.
- Sign with RS256 and set issue and expiry times. POST the [JWT Bearer grant](https://www.rfc-editor.org/rfc/rfc7523#section-2.1)
  as `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` and `assertion`.
  The issuer must accept it without separate client authentication.
- Before saving or delivering **any** token, require a bearer token with a future expiry
  within approved scopes. Omitted scopes mean the requested set. On failure,
  keep the previous token only until expiry. Verify a replacement key for the
  same identity before switching.
- Renew before expiry. Retry transient failures and [delivery](token-service-instance-and-updates.md)
  of the saved version. Require Proxy expiry enforcement. Block deletion of referenced
  Clients. The [recorded owner](client-custody-receipts.md) retires the key.

## Simplifications

No issuer registry or arbitrary claim editor. GitHub App keeps its installation
token API and repository permission checks.

## Acceptance Criteria

- Use a controlled issuer for both scope placements and the Google preset.
  Reject unapproved addresses, redirects, wrong keys, audiences, unauthorized
  enrollment and issuers requiring separate authentication.
- A broader renewal never reaches the Proxy. Exercise expiry, rotation, lost replies,
  withdrawal and cleanup across restarts.
- Before and after renewal, run a Dedicated Harness tool call. Only the approved
  POST receives the token. Keep keys and assertions out of the Harness, Proxy and logs.
