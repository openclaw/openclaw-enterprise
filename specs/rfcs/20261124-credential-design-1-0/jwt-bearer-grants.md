---
rfc: index.md
---

# OAuth JWT Bearer grants for service accounts

[#8906](https://github.com/openclaw/openclaw-enterprise/pull/8906) implements [JWT Bearer Templates](../../../docs/reference/credential-sources/jwt-bearer.md). [Enrollment](https://github.com/openclaw/openclaw-enterprise/pull/8922) remains open.

**Let an Agent use a service account without a person signing in.** Add a JWT Bearer grant to
[Credential Design 1.0](index.md). TokenService exchanges a signed JSON Web Token (JWT) for a
short-lived access token. To renew, it signs a new JWT instead of using a refresh token.

**Amendment: Use the same grant for direct requests, Plugins and models.**
A reporting Plugin and a model endpoint can both accept bearer tokens. The
grant specifies how TokenService gets the token, not which integration may
use it. An Agent can attach the Source directly or select it for a Plugin
without creating a Model Provider.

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
  Proxy["<b>Credential Proxy</b><br/>Checks the request"]
  API["<b>Approved API</b><br/>Receives the access token"]
  Owner -.->|signed assertion| Issuer
  Issuer -.->|access token and expiry| Owner
  Owner -.->|supply a current token| Proxy
  Proxy -.->|approved request| API
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-width:1px,stroke-dasharray:4 4
  class Owner,Issuer,Proxy,API pending
  linkStyle default stroke:#8B949E,stroke-width:1px
```

## Configure the grant

An OAuth Template names its grant: `authorization_code` uses browser consent;
`jwt_bearer` uses a signing Client. The setup mode (`manual` or `mcp_discovery`)
does not select the grant.

| Setting                | Choices                                    | [Google service account preset](https://developers.google.com/identity/protocols/oauth2/service-account) |
| ---------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Token URL and audience | Exact HTTPS endpoint and intended audience | Both `https://oauth2.googleapis.com/token`                                                               |
| `subjectMode`          | `client` or `omit`                         | Omit to avoid user impersonation                                                                         |
| `scopePlacement`       | `form` or `jwt` (signed claim)             | Signed claim                                                                                             |

The admin selects scopes and API destinations. Save the settings, not a provider name.
Never take the token URL from an imported key.

## Interface changes

### APIs

Save the Template with `mode: oauth`, `oauthMetadata.setup: manual` and
`oauthMetadata.grantType: jwt_bearer`. Register the
signing identity (`iss`, optional `sub` and key ID) and write-only RSA key at
`POST /credential-clients`. For Google, use the account email as `iss`.
Pass both IDs to `POST /namespaces/{namespaceId}/credential-sources`.
The Agent creator selects the ready Source in a direct binding, a Plugin
connection or a [saved Model Provider](https://github.com/openclaw/openclaw-enterprise/pull/8899).
No new binding type or enrollment endpoint is needed.

### IAM

Enrollment requires Installation administration and Namespace Source creation.
Source use grants no authority to sign arbitrary claims.

### Database entities

Pin the Client, Namespace, identity and approved Template version, including
claims, scopes and destinations. Edits cannot expand access. Discovery needs
separate approval. Public records contain no secrets.

### Authorize requests

At admission, OCC intersects the current Template with the version the
signing Client approved. A later edit can narrow access, not redirect the
credential. For example, if the Client approved GET and PUT but the current
Template allows GET and POST on the same path, only GET remains. OCC rejects
a binding with no approved requests. Existing revisions keep their snapshots.

- Direct attachment uses an environment placeholder and the usual
  [explicit methods](template-destinations.md). Neither version can omit them.
- A Plugin can use only its reviewed requests within both approvals. As for
  manual OAuth, omitted methods permit only Plugin-declared HTTP operations.
  Managed MCP requires explicit POST approval for the transport endpoint.
- A saved Model Provider still requires the exact inference POST.

### Driver contracts

The Plugin Driver accepts a compatible JWT Bearer Source in a bearer slot.
OCC records the narrowed requests in the revision's network and injection
policies. The Sandbox and Credential Proxy enforce those policies as for
other managed credentials. Neither receives the signing key or assertion.
Renewal does not change the approved routes.

Both [TokenService Drivers](../../../packages/contracts/src/drivers/token-service/index.ts)
use the same Template and signing Client. Each advertises its supported Client
scopes and rejects settings it cannot honor before storing a key.

- **OCC** signs and exchanges the grant with its existing OAuth transport.
- **OpenShell** uses a Namespace Workspace Secret and the Gateway's
  [`google_service_account_jwt` strategy](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-credential-issuer/src/refresh/minter.rs#L418-L469).
  Select it by settings, not by issuer: the audience equals the token URL,
  the JWT carries at least one scope and the Client specifies no key ID.
  Map `iss` to `client_email` and pass `sub` only when configured.

For enrollment, renewal and rotation, send the RS256 [JWT Bearer grant](https://www.rfc-editor.org/rfc/rfc7523#section-2.1)
only to the [Client-approved HTTPS token URL](../20261201-oauth-client-token-urls.md), without redirects
or separate client authentication. The Gateway resolves the host itself and trusts
the issuer to return a bearer token within the approved scopes. If the issuer
omits the expiry, the Gateway uses its configured lifetime.

Verify a replacement key for the same identity before switching. Renew before
expiry and retry transient failures and [delivery](token-service-instance-and-updates.md).
The Proxy stops using expired tokens. Block deletion of referenced Clients.
The [recorded owner](client-custody-receipts.md) retires the key.

## Simplifications

No issuer registry or arbitrary claim editor. GitHub App keeps its installation
token API and repository permission checks.

## Acceptance Criteria

- Exercise the Google preset and a non-Google token URL on both Drivers.
  Test form scopes and a distinct audience on OCC. OpenShell must reject
  settings it cannot reproduce rather than change the grant.
- Reject unapproved URLs, redirects, wrong keys and unauthorized enrollment.
  Exercise expiry, rotation, lost replies, withdrawal and cleanup across restarts.
- Before and after renewal, run a Dedicated Harness tool call. Only the approved
  inference POST receives the model token. Keep keys and assertions out of the Harness, Proxy and logs.
- Admit a direct binding and a Plugin connection without a Model Provider
  for the signing account. Verify that neither a Template edit nor a Plugin
  declaration expands the approved requests. Check rejection after removal
  of the last shared request and preservation of the previous revision.
