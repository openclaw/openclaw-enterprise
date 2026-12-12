---
rfc: index.md
---

# Separate OAuth clients from Connection Templates

An administrator can register one public OAuth Client for the Installation.
Two Namespaces can use it to connect separate accounts. Each account gets its
own Credential Source, tokens and grants in its Namespace. With OpenShell
custody, each account also gets its own Provider in that Namespace's Workspace.

A Connection Template defines the authorization settings. The caller selects
a compatible Client at consent. Several Clients can use the same Template, and
one Client can serve several Templates for the same issuer.

This amends [RFC-0027](../0027-agent-oauth-connections/index.md) and the
[TokenService contract](../0023-egress-proxy-credential-lifecycle/index.md).

```mermaid
---
config:
  theme: base
  htmlLabels: true
  flowchart:
    curve: linear
    nodeSpacing: 24
    rankSpacing: 28
    padding: 12
---
flowchart TB
  A["<b>Consent caller</b><br/>Template and client IDs"] -.->|submits| O["<b>OCC</b><br/>Validates and reserves"]
  O -.->|checks| T["<b>Template version</b><br/>Approved OAuth settings"]
  O -.->|checks| C["<b>Selected client</b><br/>Registration and scope"]
  O -.->|reserves pair| P["<b>Pending connection</b><br/>Version and client"]
  P -.->|exchange succeeds| S["<b>Saved connection</b><br/>Original pair"]
  classDef actor fill:#F1EEF5,stroke:#A091AD,color:#3A3243,stroke-width:1px
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-width:1px,stroke-dasharray:4 4
  class A actor
  class O,T,C,P,S pending
  linkStyle default stroke:#8B949E,stroke-width:1px
```

## Eligibility and consent

OCC requires permission to create a Source in the destination Namespace.
The Template and Client can each belong to that Namespace or the Installation.
OCC checks both scopes when it lists choices and again when the caller submits
`connectionTemplateId`, `oauthClientId` and optional `selectedScopes` to
`POST /namespaces/{namespaceId}/connections`.

The issuer must match exactly. The Client must allow the Template version's
exact token URL. For MCP, the issuer must also support the Client's authentication
method. The [token URL and callback rules](../20261201-oauth-client-token-urls.md)
govern discovery, PKCE, issuer checks and exchange for both Client types.

OCC reserves the chosen pair before redirecting. The callback consumes the state
once, verifies the actor and browser session, and rechecks authority and the pair.
The reservation protects the Client from deletion through exchange until the
saved Source or terminal cleanup takes over. Renewal keeps the same Client and
Template version. Rotation changes only the confidential Client's secret.

## Secret scope and custody

The TokenService Driver declares registration scopes in `clientScopes`. OCC
selects the entry by Client kind and authentication method. If the entry is
absent, OCC refuses registration and selection for that purpose.

| Registration           | Driver entry    | OCC custody               | OpenShell custody                   |
| ---------------------- | --------------- | ------------------------- | ----------------------------------- |
| Public OAuth (`none`)  | `oauth2-public` | Installation or Namespace | Installation or Namespace           |
| Confidential OAuth     | `oauth2`        | Installation or Namespace | Namespace with operator credentials |
| GitHub App signing key | `github-app`    | Installation or Namespace | Namespace with operator credentials |

All OAuth Clients keep `kind: "oauth2"` in the API. OCC stores public
registration metadata without operator access or a
Workspace Secret. Before configuring renewal, verify the selected Client's
identity, scope, issuer, method and allowed URL even for `none`. For a
confidential Client, also verify the secret reference, owner and TokenService
instance.

OpenShell stores secrets in [Workspaces](https://github.com/ai-openshell/openshell/blob/c24fcd232f84c132d1e9c163b0375e5c6c8e0614/rfc/0024-workspace-secrets/README.md#L68-L80).
Compute must map the destination Namespace to the correct Workspace. Native
attachment requires the same Backend and Gateway. Sharing a public Client gives
no access to another Namespace's Provider. Reading a Provider value, including
for authenticated Plugin discovery, still requires operator access.

## Persistence and verification

Keep the existing Client records, Source references and grants. No database
change, per-pair approval or secret copy is needed. A missing capability,
placement or authorization stops the operation. Never switch Clients or custody.

Exercise both scopes with two Namespaces. Check that consent pins the selected
Client even when several qualify. Reject foreign Clients, mismatched endpoints,
unsupported methods and attempts to delete a reserved or referenced Client.
Verify that public registration works without operator credentials and that
confidential registration, signing and Provider reads retain their checks.
For renewal and delivery evidence, follow the
[token URL acceptance criteria](../20261201-oauth-client-token-urls.md#acceptance-criteria).
