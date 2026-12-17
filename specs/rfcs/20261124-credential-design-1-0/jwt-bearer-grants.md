---
rfc: index.md
---

# Obtain OAuth access tokens with a signed JWT

Amend [Credential Design 1.0](index.md). A team wants an Agent to call an inference
endpoint as a service account without asking a person to sign in. Let TokenService
exchange a signed JSON Web Token (JWT) for a short-lived access token. Use the existing
[Model Provider](../0034-reusable-model-providers/index.md) and its approved inference
request. Neither the signing key nor the assertion goes to the Harness, Credential Proxy
or inference server.

The [current TokenService contract](tokenservice-cutover-contract.md#source-lifecycle)
supports static credentials, OAuth refresh tokens and GitHub App installation tokens. None
covers this exchange. A service account signs a new assertion for each access token
instead of refreshing a user's grant.

## Two requests, two destinations

An Installation administrator registers a signing Client for a Namespace and approves its
token endpoint, identity, audience, scopes and Connection Template. The Template defines
which inference request may receive the resulting access token. A Source refers to both.
The Agent creator selects the Source, not a signing key, set of claims or exchange URL.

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

Dashed arrows show the proposed flow for this grant. TokenService sends these form fields
in an HTTPS POST to the approved token endpoint:

```text
grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer
assertion=<signed JWT>
```

The assertion **is the grant**
([RFC 7523 §2.1](https://www.rfc-editor.org/rfc/rfc7523#section-2.1)). It is not a
`client_assertion` that authenticates a client using a different grant, such as
[client credentials](https://github.com/openclaw/openclaw-enterprise/pull/8592). Do not
store or send a refresh token. Sign a new assertion for each renewal.

## What is generic?

TokenService signs assertions, exchanges them and renews tokens before expiry. Credential
Proxy supplies the current token on approved requests. The TokenService implementation’s
issuer profile fixes the permitted signing algorithm, claim mapping, audience and scope
encoding. For the [standard claim set](https://www.rfc-editor.org/rfc/rfc7523#section-3),
use the registered issuer, subject (`sub`) and audience. Request the approved scopes in
the form.

The
[Google service account profile](https://developers.google.com/identity/protocols/oauth2/service-account)
uses RS256, the account email as `iss`, space-separated scopes in `scope` and
`https://oauth2.googleapis.com/token` as both endpoint and `aud`. It omits `sub` because
Google uses that field for user impersonation. TokenService sets the issue and expiry
times. The API accepts neither raw signing requests nor caller-supplied claim expressions.

Read only the account and signing key fields from a Google key file. Never take the token
endpoint from that file. Never follow redirects during exchange. An Agent cannot widen the
grant by selecting a different Template. Bind the Client approval to the exact token URL,
scopes and allowed model route. A Template edit can narrow that approval but cannot expand
it. Use the existing model binding for the exact approved inference POST. Listing models,
when enabled, needs its own approved control-plane request.

## Interface changes

### APIs

Extend `POST /credential-clients` with a JWT Bearer signing Client. Accept the private key
as write-only input. Use a distinct JWT Bearer mode on `/connection-templates` with model
destinations but no browser callback. Enroll a Namespace Source through
`POST /namespaces/{namespaceId}/credential-sources` with the Client and Template IDs. Keep
the Agent and Model Provider references unchanged.

### IAM

A service account has no browser consent step. Propose that an Installation administrator
with Source creation permission in the Client’s Namespace enroll the account. Source
creation alone must not grant use of a signing Client. Require the existing exact Source
grants at selection and deployment. Access to a Source grants no signing operation.

### Database entities

Extend the Client, Template and Source variants and their reference checks. Store the
approved profile, grant parameters and Template association as metadata. Enforce matching
Client kind and Namespace. Do not fabricate browser consent or persist keys, assertions or
tokens in public records.

### Driver contracts

Extend the
[TokenService contract](../../../packages/contracts/src/drivers/token-service/index.ts)
with a signing Client purpose and a JWT Bearer Source registration. Advertise support
through Client scopes. Start with OCC TokenService. An unsupported owner refuses
enrollment before any private write. Reuse private Client
[registration and recovery](client-custody-receipts.md) and the
[versioned delivery lifecycle](token-service-instance-and-updates.md). Allow this Source
in the staged model binding, not as a static startup secret.

Verify a successful exchange before marking a Source ready. Reject a non-bearer token,
missing or invalid expiry, or scope expansion. Retry transient failures. Surface issuer
refusals to the administrator. If renewal or delivery fails, stop using the old token by
its expiry. A Proxy that cannot enforce that deadline cannot accept the binding. A
delivery retry uses the committed token version, not a second exchange. Changing a key
requires proof that the issuer accepts the new key for the same approved identity before
replacing the old one. Withdrawal removes that binding, not the shared Client. Block
Client deletion while referenced and retire private material through its recorded owner.

## Simplifications

Do not add a Vertex-specific Model Provider, a JWT signing API or a second scheduler.
Reuse the private key handling needed for GitHub Apps where it fits, but keep GitHub's
installation-token request separate. Browser OAuth still uses consent and refresh tokens.

## Acceptance Criteria

1. Register a signing Client, enroll a Source and deploy a Dedicated Agent. A controlled
   issuer verifies the signature, form and claims. Exercise both subject handling and the
   Google profile without delegation. Refuse a wrong key, audience, redirect or
   unauthorized enrollment without publishing a usable Source.
2. Through a real Harness and enforcing Proxy, verify a tool call before and after token
   replacement. Only the approved server receives the bearer. The Agent cannot obtain the
   assertion or private key. Refuse use after expiry or withdrawal, including after
   restart.
3. Exercise lost enrollment replies, a failed delivery, key replacement and final cleanup.
   Verify another Agent sharing the Source keeps working after one binding is withdrawn.
   Confirm that logs and audit omit all material.

Proposed, not implemented. Implement after the OAuth model binding changes. Test with
synthetic identities before requesting approval for live qualification. A successful
exchange does not establish Vertex model compatibility or transport enforcement.
