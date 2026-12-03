---
status: Proposed
implementation_status: Not implemented
author: stevenlee-oai
---

# Give an Agent access to another GitHub repository

**RFC-20261203-github-app-discovery** · [Implementation plan](../plans/20261203-github-app-discovery.md)

Suppose you already connected a GitHub App for the `acme` account. You want
an Agent to read `acme/docs`. Today that can require a ConfigMap rollout.
We propose doing this in the Console without submitting the key again,
editing configuration or restarting OpenClaw Control Plane (OCC).

1. The GitHub account owner adds `acme/docs` to the App’s access on GitHub.
2. An OpenClaw Enterprise (OCE) Installation administrator opens `acme` in
   the Console. On `acme/docs`, the administrator allows Write for the
   Installation and Read for the Docs Namespace in the same form.
3. If the Agent has no account yet, the administrator assigns the saved App
   connection (the Client) and `acme`. The administrator can save with zero
   repositories. Assignment alone grants no access.
4. An Agent editor selects `acme/docs` by name. An authorized operator deploys
   the revision. The Agent can fetch the repository but cannot push.

| GitHub App | OCE Installation limit | Docs Namespace limit | Agent choice |
| ---------- | ---------------------- | -------------------- | ------------ |
| Write      | Write                  | Read                 | Read         |

## Connect the App for the first time

A GitHub App installation connects an App to a GitHub account. The OCE
Installation contains the Namespaces that can use that connection.

The Installation administrator enters the numeric App ID and selects the key
file once. OCC verifies the App and lists accounts by name. The administrator
selects accounts, reviews their permissions and exact token URLs, then saves.
TokenService stores the key only on Save. Approving an account grants no
repository access.

## Where the key goes

OCC discovers accounts and repositories with either TokenService. One Client
can cover several accounts. Each Agent revision uses one Client and account.

| Task                           | OCC stores the key                      | OpenShell stores the key                                        |
| ------------------------------ | --------------------------------------- | --------------------------------------------------------------- |
| Discover after registration    | Sign in OCC from its private store      | Reveal the key to OCC to sign                                   |
| Add a repository               | Approve it in the Console               | Same                                                            |
| Approve another GitHub account | Add it to the Client                    | A new token URL needs a separate Client and a supplied key      |
| Rotate the key                 | Supply a replacement and keep approvals | Same                                                            |
| Renew a deployed token         | OCC renews within the approved scope    | The Gateway renews independently at the Provider’s approved URL |

**OpenShell Secret reveal applies to the whole Gateway.** It requires
explicit opt-in. Authorized operators can then read other accessible Workspace Secrets too.
The long-lived key enters OCC memory and gives OCC authority across the App.
OCC keeps no second copy.

With reveal off, OCC cannot list accounts or repositories using the saved
key. Deployments that need that check fail. Administrators can still supply a
key to register or rotate it, and remove saved access. Providers can still renew.

Operators who keep reveal off can continue using the existing file-based Git
setup with IDs they supply at startup. Console-managed Git never falls back
to those files when verification fails.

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
the Worker removes it.
For urgent removal, revoke access at GitHub.

## Interface changes

### APIs

Add App preview, discovery and approval edits. Carry reviewed IDs through deployment.

### IAM

Require Installation `administer` for setup, both limits and changing the Agent’s
assignment. Keep existing editor, disclosure, deployment and Source permissions.

### Database entities

Store approved accounts and versioned repository policy in PostgreSQL.

### Driver contracts

TokenService takes a supplied App or stored Client and returns verified accounts.
For an approved account it returns repositories. Signing stays private.

## Simplifications

Listing names alone would still require a rollout to change policy. Move both
the startup registry and repository ceiling into OCC for this workflow. Reuse
its GitHub integration and built-in policy. Leave the public Repo Driver unchanged.

## Acceptance Criteria

- **AC-1.** Preview and cancellation grant nothing.
- **AC-2.** Complete the example with separate administrator and editor identities.
- **AC-3.** Block stale deployments and withdraw affected revisions automatically.
- **AC-4.** Keep other authorized Agents working through rotation, renewal and retirement.
- **AC-5.** Verify both custodians and the limits with reveal disabled.
