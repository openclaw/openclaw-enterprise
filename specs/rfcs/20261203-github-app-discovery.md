---
status: Proposed
implementation_status: Not implemented
author: stevenlee-oai
---

# Discover GitHub App installations and repositories in the Console

**RFC-20261203-github-app-discovery** · [Implementation plan](../plans/20261203-github-app-discovery.md)

Today an operator supplies a GitHub App installation ID, a repository list
and access limits in startup configuration, often a ConfigMap. Adding a
repository can require restarting OpenClaw Control Plane (OCC).

We propose letting administrators do this in the Console. OCC asks GitHub
where the App is installed and which repositories each selected installation
can access. OpenClaw Enterprise (OCE) stores the administrator’s approvals
in PostgreSQL. Adding a repository then needs no file edit or restart.

## From App registration to a running Agent

A GitHub App installation connects an App to one GitHub account, such as
`acme`. An OCE Installation contains Namespaces such as Docs and Release.

1. **Connect the App.** An OCE Installation administrator enters the numeric
   App ID and selects a private key file. OCC signs a short-lived App JSON Web
   Token (JWT) to verify the App and list installations by account name.
   The administrator chooses accounts, reviews permissions and exact token
   URLs, then saves the connection (the Client). Only then does TokenService
   store the key.
2. **Browse repositories.** OCC can sign another App JWT with the stored key
   to refresh the account list. When the administrator opens `acme`, OCC uses
   the JWT to request a temporary installation token with only metadata read
   access. OCC lists repositories with that token and revokes it after use.
   Refresh runs on demand. Discovery grants nothing automatically.
3. **Approve a subset.** For `acme/site`, the administrator gives Docs Read.
   An OpenShell Client shows only its own Namespace. With OCC custody, a
   Client can also serve several Namespaces. The administrator can then
   choose access for each.
4. **Assign and deploy.** The administrator assigns the Client and `acme`
   to an Agent. Saving with zero repositories grants no access. An Agent
   editor can later select `acme/site` by name. An authorized operator deploys
   the revision. It can fetch the repository but cannot push.

Changing Docs through this Client leaves Release and other Clients alone.
Even if GitHub allows Write, an Agent using the Docs grant can only read.

**Add another repository.** When the GitHub account owner gives the App
access to `acme/docs`, refresh `acme`, approve the repository, select it on
the Agent and deploy. The same Client works without another key submission.

**Add another account.** Refresh the installations and explicitly approve the
new one. One Client can cover several accounts. OpenShell fixes token URLs
at registration, so a new URL requires a separate Client and a supplied key.
[OpenShell #6141](https://github.com/ai-openshell/openshell/issues/6141) concerns editing these URLs in place.
Each Agent revision uses one Client and account.

## Where the key goes

| Task                               | OCC stores the key                      | OpenShell stores the key                                        |
| ---------------------------------- | --------------------------------------- | --------------------------------------------------------------- |
| Sign an App JWT after registration | OCC reads its private store             | OpenShell reveals the key to OCC                                |
| Rotate the key                     | Supply a replacement and keep approvals | Same                                                            |
| Renew an Agent token               | OCC renews within the approved scope    | The Gateway renews independently at the Provider’s approved URL |

**OpenShell Secret reveal applies to the whole Gateway.** It requires explicit
opt-in. Authorized operators can read other accessible Workspace Secrets too.
The long-lived key enters OCC memory and gives OCC authority across the App.
OCC keeps no second copy.
[OpenShell #6188](https://github.com/ai-openshell/openshell/issues/6188) could
keep signing inside OpenShell. It is optional and no longer blocks Credential Design 1.0.

With reveal off, checks that need the stored key fail, including at deployment.
Administrators can still register or rotate a supplied key and remove access.
Providers can still renew. The existing file-based setup works without reveal.
Console-managed Git never falls back to files.

## Optional Installation limits

No separate setup is required for the first grant. An Installation administrator
can use the API to restrict a repository across Clients. For example, a shared
Read limit rules out Write even if GitHub permits it. The Console explains a
restriction where it applies. Saving a Client never changes that limit.

An explicit denial blocks every Client. Clearing a limit grants nothing and
never restores previous access. A Console page for managing Installation
limits is future work.

## When access changes

At deployment and before activation, OCC checks IDs, names, permissions and
local grants. Incomplete checks block use. Agents can share a credential
(Source) only for the same Namespace, Client, account, repositories and token
permissions. OCC repeats the checks on reuse. Each Agent keeps its own request rules.

A local reduction blocks new use on Save. If GitHub removes access, OCC learns
of it only when it lists choices, checks a selection, deploys or activates a
revision. If a list omits an approved repository, OCC checks that repository
directly before treating it as removed.

OCC records and enforces withdrawal for each affected queued or running
revision, even if an editor without deployment rights discovered the change.
Other Agents that still qualify keep access. Running access can continue until
the Worker removes it. For urgent removal, revoke access at GitHub.

## Interface changes

### APIs

Add App preview, discovery and approval edits. Carry reviewed IDs through deployment.

### IAM

Require Installation `administer` for setup, Namespace grants, shared limits and
changes to the Agent’s assignment. Keep existing editor, disclosure, deployment and Source permissions.

### Database entities

Store approved accounts and versioned repository policy in PostgreSQL.

### Driver contracts

Both TokenService implementations sign inside OCC. They return verified
accounts and repositories. Keys and discovery tokens stay private.

## Simplifications

Replace both the startup registry and the repository network ceiling for
Console-managed Git. Reuse OCC’s GitHub integration and built-in policy.
Add no discovery operation to the public Repo Driver.

## Acceptance Criteria

- **AC-1.** Preview and cancellation grant nothing.
- **AC-2.** Complete the example with separate administrator and editor identities.
- **AC-3.** Block stale deployments and withdraw affected revisions automatically.
- **AC-4.** Keep other authorized Agents working through rotation, renewal and retirement.
- **AC-5.** Verify both custodians and the limits with reveal disabled.
