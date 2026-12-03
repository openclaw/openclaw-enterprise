---
rfc: ../rfcs/20261203-github-app-discovery.md
---

# Deliver GitHub App discovery

**RFC-20261203-github-app-discovery** · Planned · [Decision and acceptance criteria](../rfcs/20261203-github-app-discovery.md)

This plan amends GitHub registration in [Credential Design 1.0](../rfcs/20261124-credential-design-1-0/index.md).
It covers the new Console workflow. The existing [file-based setup](https://github.com/openclaw/openclaw-enterprise/pull/7870)
lets operators keep OpenShell reveal off by supplying IDs and policy at startup.
Test that setup separately. This plan adds no features to it and imports no grants.

## 1. Verify the App and register the key

**Verify before storage.** Extend [Client administration](../../packages/occ/src/credential-client-administration.ts)
and the [Console form](../../apps/controller/src/console/credential-clients.mts). Authorize
each request before reading credentials. Offer only scopes the selected TokenService
supports. Keep the file in browser memory for five minutes at most. Send it over the
protected connection for preview and again with reviewed selections on Save.
Clear it on completion, cancellation, failure or expiry. Release it after each server
request. Exclude keys, App credentials and discovery tokens from responses, Sources,
Agents, logs and audit records. Audit who used the key.
Recheck origin, App, account, status and permissions. Reject empty, duplicate or changed
selections. Derive exact URLs before reserving storage.

Use existing audited publication and [recovery](../../packages/occ/src/credential-client-cleanup.ts).
Recheck session, authority, Namespace and receipt. Correlate retries with the reservation.
Resolve lost replies without duplicating a Client. A late write can follow an absent result.
Keep uncertain registrations unavailable. Delete only confirmed orphans. With reveal enabled,
check possible exposure before cleanup and flag the need for upstream key revocation.

**Sign inside TokenService.** Issue a short-lived App JSON Web Token (JWT)
using the shared RS256 signer and numeric App ID as issuer. Serialize stored-key
reads with rotation and retirement. Resolve the
published Client and original store on the server. Match scope, App and TokenService.

- With OCC custody sign inside the private store’s `withValue` callback.
- With OpenShell custody require a ready Namespace and exclusive generated Workspace.
  Reuse the [private read checks](../../apps/controller/src/drivers/token-service/openshell/workspace-secret.ts).
  Match placement, Workspace and Secret IDs, ownership labels and endpoint digest.
  [RevealSecret](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-server/src/grpc/secret.rs#L787-L831)
  selects by name. Recheck identity and resource version afterwards. Discard on change.
  Keep names exclusive because a replacement could already have exposed its value.
  A revealed key or JWT can authorize actions outside the Provider URLs.
  Revoke exposed keys at GitHub. Keep `operatorTls`. Explain the [Gateway-wide trust decision](../rfcs/20261203-github-app-discovery.md#where-the-key-goes)
  before Save. Having an operator client cannot prove reveal is enabled.

Release key references even on errors. Keep the runtime OAuth guard on `resolveClientSecret`.
Pass only the JWT to the internal GitHub calls.

**Share discovery.** Extend the controller’s [GitHub App integration](../../apps/controller/src/drivers/token-service/github-app-issuer.ts).
Reuse its HTTPS transport, identity checks, URL builder, mint request and revocation.
Keep the discovery token checks separate from Agent token scope validation.

- Verify `GET /app`. List `GET /app/installations`. Inspect each selection at
  `GET /app/installations/{id}`. Match `app_id`, installation and account IDs, login,
  type, active status and permissions. Allow only user and organization installations.
- For an approved installation request `{"permissions":{"metadata":"read"}}` at its
  exact URL without a repository filter. Omitting permissions can grant full access.
  Reject any other returned permissions or invalid expiry. Verify installation permissions
  separately. Never create a Provider for discovery. Use the token only for repository metadata and revocation.
- Page both lists on the trusted origin and expected path. Refuse redirects and inconsistent
  IDs. Bound time, bytes and pages. Bind cursors to caller, scope, selection and policy
  version if exposing pages to callers. Filter names, counts and cursors. Allow retry on incomplete
  results.
- Pages can shift even when counts match. If a list omits an approval, check the
  exact installation or the [App installation for that repository](https://docs.github.com/en/rest/apps/apps#get-a-repository-installation-for-the-authenticated-app).
  Match the reviewed path and repository ID. On conflicting or incomplete evidence,
  block new use, retain the grant and let the caller retry.
- Attempt `DELETE /installation/token` even after invalid scope, errors or cancellation.
  Use a fresh cleanup deadline. Report possible exposure until expiry on uncertain results.

## 2. Approve access and select repositories

For Console-managed Git, omit both the registry and `repositoryNetworkPolicyCeiling`
at startup, including in Helm. Reject mixed policy settings.
Keep Backend identity, trusted origin, duration, delivery and `sandboxNetworkPolicyCeiling`.
Require fresh setup for incompatible state.
Skip import, dual writes and migration shims. Never bypass custom policy or infer a grant.

Wire the GitHub calls through [controller composition](../../apps/controller/src/composition/installation-config.ts).
Pass verified facts to OCC. Load versioned PostgreSQL policy before synchronous checks.
Reuse the [bundled policy](../../apps/controller/src/drivers/repo/github/policy.ts) for
`listCatalog`, `resolveBindings` and grants. Keep programmatic callers and standing
approval checks intact. Discovery needs neither a new public Repo Driver operation
nor an Agent Plugin. It can ship independently of Repo Driver retirement and changes
to the REST routes an Agent can use.

A Client save replaces only the named repositories’ Namespace grants through
that Client and GitHub account. Show the fixed Namespace for a scoped Client.
Allow separate choices for a shared Client. Keep pull request creation explicit.
Store each reviewed path with its grants. On a rename, require a fresh choice.
An edit must never change a different Client’s grants or move them to a new path.

Keep optional Installation limits in the backend. Use a separate, versioned
administrator request on the same API. Reject mixed edits. Bind each limit to
the GitHub repository ID across renames. An absent limit adds no restriction.
An explicit denial persists even after all assignments are gone. Lowering a
limit narrows existing grants and triggers withdrawal across affected Clients.
Raising or clearing a limit restores nothing. Derive network access from the
remaining approvals. Explain binding limits in the Client form. Defer a separate
Installation administration page.

Fix the [Agent editor](../../apps/controller/src/console/agents/repositories.mts).
Today `hasPolicy` and `accessIntent` can drop the Client when no repositories
are selected. Save the Client and account independently of the list. Reload an
empty assignment as assigned. Issue no Source for it. Require Installation
`administer` to set, change or clear the pair. Let an editor remove the last
repository without clearing the assignment, even during an outage.

Check Namespace Agent create or exact Agent update. Apply the same rules to
[repository options](../../packages/occ/src/repository-policy.ts) and direct writes.
Respect separate disclosure rights. Show the assigned account and only eligible
repositories. Carry IDs forward. Require explicit review for a rename, transfer,
reused path or broader access. Clear incompatible choices on account change.

## 3. Deploy, recheck and withdraw

Apply fresh checks to explicit Source enrollment and [deployment](../../packages/occ/src/agent-deployment-admission.ts),
including [reuse](../../packages/occ/src/managed-credential-sources.ts). Verify exact
membership, paths, effective permissions and custody receipt. OCC captures the current
policy version for Source creation and checks it again before publication.
Reject mixed installations,
incompatible permission maps and more than 16 repositories. Require caller `operate`
for reuse or Source create for enrollment. Preserve deploy, Agent ServicePrincipal,
topology and publication checks. Never widen an unchanged draft.

Keep the original custodian and placement on reuse and retirement.
Do discovery outside admission locks. Recheck authority, draft, versions, owner, Source
and grants under lock. Reject conflicts. Repeat validation before Worker activation.
Retire unused preparations. Recheck current limits during OCC renewal and delivery,
including Box. Keep Gateway renewal independent with the approved Provider URL.

If OCC cannot verify a Console selection, refuse it. Never consult file policy as a fallback.
A committed reduction or verified loss authorizes OCC to withdraw access.
Audit the change and who triggered the check. The Worker enforces it even when
that caller lacks Agent `operate`. Manual withdrawal still requires its own authorization.
Block new use. Record durable removal work against each affected queued or serving
revision and its Source binding. Check again before activation and publication.
Reapproval cannot cancel pending withdrawal. Keep the record until cleanup succeeds.
Keep shared Sources for other authorized Agents. Retry cleanup. Retire
unused automatic Sources after the deployment window and outstanding references clear.
Delete manual Sources explicitly. An outage alone cannot prove loss.

OpenShell custody remains a development preview. It accepts 1–16 fixed URLs at
creation. Never copy a revealed key to another Client. For removal deny locally first.
Move remaining users and retire the old Secret before reporting remote removal.
[OpenShell #6141](https://github.com/ai-openshell/openshell/issues/6141) only affects
editing URLs in place. [#6188](https://github.com/ai-openshell/openshell/issues/6188)
is optional and no longer blocks Credential Design 1.0.

## Verification

Planned proof. Use PostgreSQL, Console, real API authorization and a disposable Installation.
Record commits, binaries, custody, policy versions and redacted results. Separate controlled
failure cases from live evidence.

- **AC-1.** Exercise preview, cancellation, expiry, invalid keys, changed selections,
  lost rights, pagination failures, late writes and lost replies. Verify cleanup and audit.
- **AC-2.** For each custodian, use a real App and a private test repository. Enable
  reveal for OpenShell. Record configuration hashes, API and Worker start times, Pod
  IDs and restart counts. Register once. Add the repository at GitHub after startup.
  As administrator, grant the Namespace Read and save an Agent with the account and
  zero repositories. Reload. As a separate editor, verify that switching or clearing
  the pair fails. Select the first repository. Deploy, fetch a known commit and verify
  push denial. Then authorize Write, redeploy and verify a push upstream. Discover
  another account without uploading the key. Check that it has no automatic grants.
  Compare the configuration and processes with the original records.
- **AC-3.** Extend [PostgreSQL admission](../../tests/integration/postgres-staged-github-source-admission.test.ts).
  Deny cross-Namespace reads, unauthorized account switches on direct writes, reuse without rights, stale policy and
  path reuse across mixed grants. Remove membership or lower Write before admission and
  again before activation. Save a local reduction with a running peer. Separately,
  remove access at GitHub while the Gateway renews independently. Have an editor
  without `operate` discover the change. Verify automatic withdrawal, including a
  queued revision after reapproval. Verify the authorized peer still works and no
  forbidden request reaches GitHub. Shift entries between successful pages and
  verify the still-authorized Agent keeps access.
  Give two Clients access to the same repository. Edit, remove and rename through
  one. Verify that the other keeps its reviewed grant until its own check detects
  loss. Set a shared limit separately. Verify denial survives Client edits and
  removing the limit does not restore grants.
  Check running Box delivery separately with OCC custody after a route narrows.
- **AC-4.** Share between readers. Isolate a writer. Rotate, renew past expiry, withdraw,
  reapprove and verify peer recovery and final retirement. Verify autonomous Gateway renewal.
- **AC-5.** Check signer identity, authorization before reads, replacement during reveal,
  exact URLs, metadata-only scope, revocation and redaction. With reveal disabled on a real
  Gateway, verify preview with a supplied key succeeds. Listing repositories with
  the saved key, reusing a Source for deployment and activating the revision must
  fail when they need that check. Verify the existing file-based setup and Provider
  renewal still work without reveal.

Update Console stories, API, Driver references, affected cheat sheets, setup and Source
flow with implementation. Capture both simulated UI and real workflow evidence.
