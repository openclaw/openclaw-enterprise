---
status: Proposed
implementation_status: Not implemented
author: stevenlee-oai
---

# Connect a GitHub App after installation

**RFC-20261203-github-app-discovery** · [Implementation plan and proof](../plans/20261203-github-app-discovery.md)

Today an operator puts GitHub installation IDs, repository IDs and access limits in
startup configuration. Adding a repository can require another ConfigMap rollout.
Let an Installation administrator do this in the Console while OpenClaw Control Plane
(OCC) keeps running.

## What the administrator and Agent editor do

1. **Register the App.** In Credential clients, choose the scope, enter the numeric
   GitHub App ID and select the private key file once. OCC verifies the App and lists
   its GitHub installations by account name. A GitHub installation connects the App
   to an account. An OpenClaw Enterprise Installation contains Namespaces.
2. **Choose installations.** Suppose GitHub shows `acme` and `example`. Select only
   `acme` and save. OCC derives and displays the exact mint URL, such as
   `https://api.github.com/app/installations/123/access_tokens`. Only now does
   TokenService store the key. This grants no Agent access.
3. **Approve repositories.** Open `acme` and select `acme/site` by name. Set the
   Installation limit to Write. Give the docs Namespace Read through this Client
   and installation. Keep the selection across these steps. Leave `acme/payroll`
   unapproved.
4. **Assign the account.** The Installation administrator selects the Client and
   `acme` for the Agent. Only an Installation administrator can change that pair.
5. **Choose repositories.** An Agent editor sees `acme/site` with Read and selects it.
   OCC hides `payroll`. After an authorized deployment the Agent can fetch `site`.
   It cannot push or fetch `payroll`.

One Client can have several approved GitHub installations. Each Agent revision uses
one Client and one installation because a GitHub token belongs to one installation.
Carry stable IDs from selection through deployment. Never ask users to copy IDs or
URLs between forms. When only one assignment fits, show it directly. Selecting a
repository and granting access always require an explicit choice.

## Discover what GitHub allows

Use one set of internal GitHub calls beside OCC’s [App issuer](../../apps/controller/src/drivers/token-service/github-app-issuer.ts).
The selected TokenService signs a short-lived App JSON Web Token (JWT) in OCC.
Only TokenService handles the stored private key. Its storage depends on custody.

| Operation                       | OCC custody                       | OpenShell custody                                                 |
| ------------------------------- | --------------------------------- | ----------------------------------------------------------------- |
| Preview and confirm             | Sign with the supplied key        | Same                                                              |
| Discover after registration     | Read the registered private store | Read the exact Workspace Secret over operator mutual TLS          |
| Issue and renew the Agent token | OCC uses the approved scope       | The Gateway uses the bound Provider and checks its exact mint URL |

Before storage, keep the file in browser memory only. Send it over the protected connection
for preview and again on Save without asking for it again. Release it on the server after
each request. Clear the form on completion, cancellation, failure or a short timeout.
Cancel before Save leaves no grant. Reauthorize and verify each selection on Save.
Publish only confirmed registrations. Reconcile uncertain writes and remove proven orphans.

For initial discovery and later refresh, verify the App and [list installations](https://docs.github.com/en/rest/apps/apps#list-installations-for-the-authenticated-app).
Show login, account type, identifiers, permissions and suspension. Start with none approved.
Derive URLs from the trusted GitHub origin and approved IDs. For an approved, active user
or organization installation, request a temporary token with only `metadata: read`
across that installation. Verify its scope, [list repositories](https://docs.github.com/en/rest/apps/installations#list-repositories-accessible-to-the-app-installation)
and revoke it even on failure. Reject targets whose tokens cannot be narrowed.
Keep keys and discovery credentials out of responses, persisted Sources, logs, audit
payloads and Agents. Never create a Provider for discovery.

## What OpenShell reveal allows

OpenShell custody remains a development preview. Keep `operatorTls`. Never enable
`RevealSecret` automatically. **Reveal applies to the whole Gateway.** Authorized
operators can read all accessible Workspace Secrets, including unrelated credentials.
Review every operator identity. Explain this before registration.

The long-lived App key enters OCC memory for signing. Check caller, Client, placement
and ownership first. Keep no second copy. Audit access without credential values.
Provider URL limits cannot restrict a copied key or JWT at GitHub. Revoke exposed keys there.

With reveal off, registration and rotation can use a supplied key. Report stored-key
discovery as unavailable. Refuse selections, deployment, reuse and activation that
require live verification. The configured Git baseline in [#7870](https://github.com/openclaw/openclaw-enterprise/pull/7870)
works without reveal. Keep existing Provider renewal independent of discovery. Never
fall back to configured policy when a live check fails.

[OpenShell #6188](https://github.com/ai-openshell/openshell/issues/6188) is optional and
no longer blocks Credential Design 1.0. It could later keep the key inside OpenShell.
[#6141](https://github.com/ai-openshell/openshell/issues/6141) concerns editing exact mint
URLs on the same Secret. Until then, register a separate Client for a new OpenShell URL.
Rotation preserves approvals.

## Decide what the Agent may use

For Source-backed Git move both the [registry and repository network ceiling](../../docs/reference/repository-credentials/access-levels.md#tokenservice-registry-example)
out of startup configuration. Keep infrastructure settings there. OCC owns the live
Installation limits, Namespace assignments and approvals. Do not import grants from
configuration or maintain two policy authorities. Require explicit setup for missing or
incompatible state. Preserve original ownership for withdrawal and cleanup.

Filter choices by caller rights, current GitHub access, approved installation, Installation
ceiling and Namespace policy. The editor can narrow them. New GitHub access grants nothing
automatically. Recheck on direct writes, deployment and queued activation, **including
reuse of a ready Source**. Block incomplete evidence. Require review for renames, transfers,
reused names or wider operations. Save exact IDs, reviewed paths and grants with the revision.

Keep #7870’s sharing, delivery, renewal and retirement. Request only selected repository IDs
and minimum permissions. GitHub applies one permission map across a token. Sandbox and
Credential Proxy must enforce each Agent’s grants per repository. Refuse combinations
that cannot preserve this distinction.

A local reduction takes effect when the administrator saves it. OCC learns of a GitHub
change only when it checks the affected installation or repository during discovery,
selection, deployment or activation. Independent OpenShell renewal can continue between
checks. An outage alone does not establish loss.

On a reduction or confirmed loss, OCC blocks new use and records
[withdrawal](../../docs/reference/credential-sources/withdrawal.md) for affected queued and
running revisions, including those using OpenShell. Administrators need no separate Source
withdrawal. Preserve eligible peers. Existing access can continue until the Worker confirms
removal. Revoke upstream for urgent containment.

## Interface changes

### APIs

Add preview, refresh and versioned policy edits. Extend registration, repository options,
Agent saves and Source enrollment with reviewed identities. Return only authorized results.
Distinguish empty, incomplete and unavailable lists.

### IAM

Require Installation `administer` for registration, approvals, limits and Namespace
assignments. Also require it to assign or change an Agent’s Client or installation.
Other editors select within the assigned pair. Preserve exact Agent edit, disclosure,
deploy and Source permissions.

### Database entities

Bind approved identities and origin to the Client. Version both policy levels in PostgreSQL.
Reject stale writes and cross-scope references. Preserve revision and custody evidence.

### Driver contracts

Extend [TokenService](../../packages/contracts/src/drivers/token-service/index.ts) for
GitHub discovery. Given the submitted App or registered Client, list verified installations.
Given an approved installation, return current permissions and repository identities.
Sign internally. Return only nonsecret facts to policy. Keep general Client secret resolution OAuth-only. Leave the
[public Repo Driver](../../packages/contracts/src/drivers/repo/index.ts) unchanged.

## Simplifications

Administrators inspect the App before Namespace grants exist. Use the bundled policy to
list permitted choices and resolve bindings once approvals exist. Preserve restrictions
of custom callers. [Repo Driver retirement](https://github.com/openclaw/openclaw-enterprise/pull/5186)
is separate. This follows the [Repository direction](https://github.com/openclaw/openclaw-enterprise/pull/7745#issuecomment-7325136763)
and amends registration in [Credential Design 1.0](20261124-credential-design-1-0/index.md).
Discovery needs no Agent Plugin or [new REST routes for Agents](https://github.com/openclaw/openclaw-enterprise/pull/7482).

## Acceptance Criteria

- **AC-1.** Preview precedes custody. Cancel grants nothing. Failed writes stay pending through cleanup.
- **AC-2.** Complete the Console workflow and deploy a newly approved repository without a rollout.
- **AC-3.** Lost access blocks new deployments even on reuse. Exact Agent grants hold through renewal.
- **AC-4.** Rotation, withdrawal and retirement preserve unrelated users.
- **AC-5.** Verify both custodians and the configured Git and live discovery outcomes with reveal off.
