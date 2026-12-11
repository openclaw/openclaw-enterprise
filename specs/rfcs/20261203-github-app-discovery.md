---
status: Proposed
implementation_status: Implemented
author: stevenlee-oai
---

# Discover GitHub App installations and repositories in the Console

**RFC-20261203-github-app-discovery** · [Implementation plan](../plans/20261203-github-app-discovery.md)

Today, adding a repository can require a ConfigMap edit and a restart of
OpenClaw Control Plane (OCC). We propose a Console option. **OCC lists GitHub
installations when an administrator registers the App. Later the administrator
can refresh and approve repositories without restarting OCC.**

The operator chooses one source of repository policy for the OpenClaw
Enterprise (OCE) Installation when starting the API and Worker.

- **Keep the file.** Set the GitHub Backend’s `registryPath`. The operator’s
  registry, often a mounted ConfigMap, still defines the GitHub installation,
  repositories and Namespace grants. The Installation’s
  `repositoryNetworkPolicyCeiling` still limits Agent access.
- **Use the Console.** Select TokenService delivery and omit both `registryPath`
  and `repositoryNetworkPolicyCeiling`. GitHub supplies the list. An Installation
  administrator approves access in the Console. OCC saves approvals in PostgreSQL.

Discovery alone grants nothing. OCC never combines lists, imports file grants
or falls back to the file if a GitHub check fails.

## Give an Agent read access to acme/site

Suppose the App can write to `acme/site`. The Docs team wants its Agent to
fetch the site without being able to push.

1. **Register the App.** An OCE Installation administrator enters the numeric
   App ID and supplies the private key. OCC signs a short-lived App JSON Web
   Token (JWT), verifies the App and lists its GitHub installations by account.
   The administrator chooses `acme`, reviews permissions and saves the
   connection (the Client). Only then does TokenService store the key.
2. **Give Docs access.** The administrator opens `acme`. OCC signs another
   App JWT with the stored key. It requests a temporary installation token
   with metadata read access, lists repositories and revokes the token.
   The administrator selects `acme/site`, chooses **Read** for the Docs
   Namespace and saves. That is the only grant needed in this form.
3. **Assign the account.** The administrator assigns the Client and `acme`
   to the Docs Agent. The administrator can save with no repositories.
   The Agent has no Git access yet.
4. **Select and deploy.** An Agent editor selects `acme/site` and **Read**.
   An authorized operator deploys the revision. OCC checks access again.
   The Agent can fetch the site. Git push is denied.

**Next week GitHub adds `acme/docs`.** The administrator refreshes `acme` and
approves the new repository for Docs. The editor adds it to the Agent and the
operator deploys again. Nobody uploads another key, edits a file or restarts OCC.

GitHub applies one token’s permissions to every repository it covers. The
Console therefore requires the same access for the whole selection. For Write,
the pull request permission must also match. If Docs can write to `acme/docs`
but only read `acme/site`, the editor can select Read for both.

A GitHub installation connects the App to one GitHub account. The administrator
can refresh the account list and approve another installation separately.
Each Agent revision uses one Client and one account. A Client can cover several
accounts, subject to the token URL restriction below.

## Where the key goes

To let OCC discover installations and repositories with a key stored in
OpenShell, an operator must set `--enable-secret-reveal true` on the Gateway.
**This setting applies to the whole Gateway.** It lets authorized operators
read the values of all accessible Workspace Secrets. Operators cannot limit
it to the App key. The default is off. OCC never turns it on.
The API checks access at deployment. The Worker checks again before activation.
Give the Worker its own operator certificate only if you trust it with this access.

OCC calls `RevealSecret` for the registered Workspace Secret over its operator
mutual TLS connection. The long-lived private key enters OCC memory and gives
OCC authority across the App. TokenService checks that the Secret still belongs
to the Client, then signs a short-lived App JWT inside OCC. OCC uses the JWT to
list installations and request a temporary token with metadata read access
to list repositories. OCC saves no second copy of the key and never sends it
to an Agent.

| Task                                     | OCC stores the key                      | OpenShell stores the key                                                                                               |
| ---------------------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Choose a Client scope                    | One Namespace or the whole Installation | One fixed Namespace                                                                                                    |
| Refresh from GitHub                      | TokenService reads its private store    | Requires Secret reveal                                                                                                 |
| Add an installation with a new token URL | Approve it on the Client                | Requires reveal and [endpoint updates](#amendment-change-installations-without-replacing-the-key), both off by default |
| Rotate the key                           | Supply a replacement and keep approvals | Same                                                                                                                   |
| Renew a deployed token                   | OCC checks the approved scope           | The Gateway renews independently at the approved Provider URL                                                          |

With reveal alone on 0.1.12 or 0.1.11, administrators can see new accounts
but cannot save new URLs. They can still register another Client with the key.

With reveal off, administrators can register or rotate a supplied key and
remove grants. Discovery and deployment checks that need the stored key fail.
Provider renewal and the existing file-based setup still work.

[OpenShell #6188](https://github.com/ai-openshell/openshell/issues/6188) could
keep signing inside OpenShell. It is optional and does not block Credential Design 1.0.

## Amendment: change installations without replacing the key

[PR #8678](https://github.com/openclaw/openclaw-enterprise/pull/8678) implements
[in-place changes](../../docs/reference/credential-sources/openshell.md#manage-repositories-in-the-console).
An Installation administrator can use **Review installations** to add or
remove accounts on the same Console-managed Client. This replaces the
requirement to register a second Client for a new OpenShell token URL.
The existing approvals PUT accepts reviewed installations. OCC checks the
policy version and verifies new selections with GitHub. It derives the full
set of exact token URLs from those installations. Administrators cannot
supply other destinations.

OpenShell [added endpoint updates](https://github.com/ai-openshell/openshell/pull/6277)
in v0.1.12. The Gateway operator must separately enable
`enable_secret_endpoint_updates` (off by default). This gives an operator
authority to change where a Secret can be used. OCC uses operator mutual TLS
and never enables either switch. Removing accounts needs no key read.
Registration still requires 1–16 URLs under OpenShell custody. Removing the
last account clears the list. With reveal enabled, OCC can still sign an App
JWT to discover accounts again.

OCC commits reductions and withdrawal even when a lookup partially fails
or the Gateway cannot change endpoints. An earlier Gateway or a disabled
setting can leave Provider renewal active. Report incomplete updates so the
administrator can retry. Only publish additions after confirming the exact
set on the original Secret. Reconcile lost replies and database failures
against the recorded change. Refuse unrelated changes. Reapproval must not
restore old grants or restart renewal under a withdrawn grant. Removing an
endpoint stops future mints there once enforced. Tokens already issued can
remain valid until expiry.

Key rotation, configured Git, OCC custody and OAuth Client URLs keep their
existing rules.

## Optional limits across Clients

The OCE Installation contains all Namespaces. Suppose Release uses a different
Client to write to `acme/site`. Editing Docs through its Client leaves Release
unchanged.

To restrict **every** Client, an Installation administrator can separately set
a maximum for that repository through the API. A Read maximum also reduces
Release to Read. An explicit denial blocks all access. Without a maximum,
GitHub permissions, Namespace grants and Agent selections still apply.

The Client form explains any restriction. It cannot change it. A Console page
for Installation limits is future work.

## When access changes

A saved reduction blocks new use. OCC learns about GitHub changes when it
refreshes choices, checks a selection, deploys or activates a revision.
A missing list entry needs a direct check. A timeout blocks new use that
requires verification. It leaves saved grants intact. If GitHub confirms
that it suspended `acme`, OCC acts on that result even if another check fails.

The [Credential Design sharing rule](20261124-credential-design-1-0/index.md#what-can-agents-share)
still applies. Two readers with matching scope can share a credential (Source).
A writer needs a different token. Each Agent keeps its own request rules.

A saved reduction or confirmed loss triggers withdrawal for affected queued
and running revisions, including those whose Providers renew independently.
Running access can last until the Worker removes it. For urgent removal, revoke access at GitHub. Lifting a
restriction never restores withdrawn access.

## Interface changes

### APIs

Preview the App, refresh accounts and repositories, and edit approvals.
Carry reviewed repository IDs and paths through deployment. The Client catalog
reports `githubDiscovery.tokenUrlLimit` instead of `fixedTokenUrlLimit`. The
limit applies to registration and edits, regardless of the Gateway settings.

### IAM

Installation `administer` controls setup, policy and the Agent’s assigned
account. Existing disclosure, Agent editing, deployment and Source checks apply.

### Database entities

Store versioned approvals, Namespace grants and optional limits in PostgreSQL.
Keep confirmed URLs, their digest and unresolved changes in the Client's
private `github_endpoint_state`. No additional key storage is needed.

### Driver contracts

TokenService can implement `reconcileClientSecretEndpoints`. It takes the
registered Client, the complete target list (possibly empty) and withdrawn
Sources. It stops their independent renewal before restoring any destination
and returns updated private custody metadata. OCC retains GitHub discovery
and authorization.

The OpenShell Driver calls `DeleteProviderRefresh` for withdrawn Providers.
Each attempt reads the original Workspace Secret and checks ownership.
`SetSecretRefreshUse` replaces its allowed endpoints only for the expected
Secret ID and current resource version. Recovery checks the live list against
recorded targets without relying on a request ID. A no-op leaves the version
unchanged, so OCC retains superseded targets until a version-changing write
prevents an earlier request from taking effect.

OCC’s GitHub integration calls GitHub for discovery and checks approvals.
For a saved Client, it asks the selected TokenService to sign a short-lived
App JWT inside OCC. The signer fixes the claims, including the registered
App ID as issuer. The JWT gives OCC authority across the App.

**Use the Client as the parent in 1.0.** A Client identifies an application
registration and can have a private credential. A Source that needs the
registration refers to that Client. For example, several connected OAuth
accounts can use one Client. Several GitHub installation tokens can depend
on the same App key. Rotating the secret keeps the Client ID.

This amends the [earlier proposal for a separate Source for the application
secret](20261124-credential-design-1-0/index.md#credential-resources-and-ownership).
Only the account or installation Source can serve an Agent. TokenService
issues and renews its tokens under the approved scope. The Client cannot be
deleted while a Source depends on it.

Before requesting a GitHub Source, OCC resolves the repository choices and
permissions. TokenService receives the scope to issue and whether to retire
the Source after deployment use ends. For Console approvals, it also carries
the reviewed policy version into the transaction that publishes the Source.
OCC checks that version under lock. A grant can change while GitHub responds.

## Simplifications

Reuse OCC’s GitHub integration and built-in policy. The public Repo Driver
needs no discovery operations.

## Acceptance Criteria

- **AC-1.** Cancelling before Save leaves no usable Client or grant.
- **AC-2.** Complete the example with separate administrator and editor identities and no restart.
- **AC-3.** Enforce Client isolation, explicit shared limits and automatic withdrawal.
- **AC-4.** Preserve other authorized Agents through Source reuse, rotation and retirement.
- **AC-5.** Verify both custodians and the behavior with reveal disabled.
- **AC-6.** With PostgreSQL, a real Gateway and a controlled GitHub issuer,
  add B to A, remove A, verify B still mints and renews, clear the list and
  reapprove without replacing the Client, Secret or key. Verify withdrawal
  and fresh grants. Exercise stale reviews, lost replies, database failures
  and independent Gateway settings. Verify OCC custody separately.
