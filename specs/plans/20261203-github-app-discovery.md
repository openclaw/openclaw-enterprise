---
rfc: ../rfcs/20261203-github-app-discovery.md
---

# Deliver GitHub App discovery

**RFC-20261203-github-app-discovery** · Planned · [Decision and acceptance criteria](../rfcs/20261203-github-app-discovery.md)

An administrator should register the App once, approve accounts and repositories by
name and deploy an Agent from the Console. Adding a repository must work without changing
a ConfigMap or restarting the API or Worker.

Build on the merged [#7870](https://github.com/openclaw/openclaw-enterprise/pull/7870). Its configured
registration already accepts an empty repository list but still needs an App ID and a
configured installation URL. Keep its scoped issuance, delivery and cleanup. Neither
OpenShell proposal blocks this work.

## 1. Submit the contract and add discovery

Submit the RFC before changing Drivers. Put the API definitions, generated schema and
client together. Follow with the implementation and its integration coverage.

**Verify before storage.** Extend [Client administration](../../packages/occ/src/credential-client-administration.ts)
and the [Console form](../../apps/controller/src/console/credential-clients.mts). Authorize
each request before reading credentials. Use one short-lived form for preview and Save.
Expire it after five minutes. Send only reviewed selections with the same file on Save.
Recheck origin, App, account, status and permissions. Reject empty, duplicate or changed
selections. Derive exact URLs before reserving storage.

Use existing audited publication and [recovery](../../packages/occ/src/credential-client-cleanup.ts).
Recheck session, authority, Namespace and receipt. Correlate retries with the reservation.
Resolve lost replies without duplicating a Client. A late write can follow an absent result.
Keep uncertain registrations unavailable. Delete only confirmed orphans. With reveal enabled,
check possible exposure before cleanup and flag the need for upstream key revocation.

**Sign inside TokenService.** Use one RS256 signer with the numeric App ID as issuer and
fixed short expiry. For stored keys serialize with rotation and retirement. Resolve the
published Client and original store on the server. Match scope, App and TokenService.

- With OCC custody sign inside the private store’s `withValue` callback.
- With OpenShell custody require a ready Namespace and exclusive generated Workspace.
  Reuse the [private read checks](../../apps/controller/src/drivers/token-service/openshell/workspace-secret.ts).
  Match placement, Workspace and Secret IDs, ownership labels and endpoint digest.
  [RevealSecret](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-server/src/grpc/secret.rs#L787-L831)
  selects by name. Recheck identity and resource version afterwards. Discard on change.
  Keep names exclusive because a replacement could already have exposed its value.
  Keep `operatorTls`. Explain the [Gateway-wide trust decision](../rfcs/20261203-github-app-discovery.md#what-openshell-reveal-allows)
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
  separately. Use the token only for `GET /installation/repositories` and revocation.
- Page both lists on the trusted origin and expected path. Refuse redirects and inconsistent
  IDs. Bound time, bytes and pages. Bind cursors to caller, scope, selection and policy
  version. Reauthorize and filter names, counts and cursors. Allow retry on incomplete
  results. A missing page cannot prove removal.
- Attempt `DELETE /installation/token` even after invalid scope, errors or cancellation.
  Use a fresh cleanup deadline. Report possible exposure until expiry on uncertain results.

## 2. Approve access and select repositories

Replace file policy for Source-backed Git. Remove both the registry and
`repositoryNetworkPolicyCeiling` as startup requirements for this path, including Helm.
Keep Backend identity, trusted origin, duration, delivery and `sandboxNetworkPolicyCeiling`.
Use one source of policy per Installation. Require fresh setup for incompatible state.
Skip import, dual writes and migration shims. Never bypass custom policy or infer a grant.

Wire the GitHub calls through [controller composition](../../apps/controller/src/composition/installation-config.ts).
Pass verified facts to OCC. Load versioned PostgreSQL policy before synchronous checks.
Reuse the [bundled policy](../../apps/controller/src/drivers/repo/github/policy.ts) for
`listCatalog`, `resolveBindings` and grants. Keep programmatic callers and standing
approval checks intact. [Driver retirement](https://github.com/openclaw/openclaw-enterprise/pull/5186)
can proceed separately.

Let the Installation administrator choose repositories once, set limits and assign
the permitted subset to Namespaces with the Client, installation, profiles, permissions
and API limits. Enforce uniqueness, scope and version checks. Reuse the same checks in
[repository options](../../packages/occ/src/repository-policy.ts), direct writes and the
[Agent editor](../../apps/controller/src/console/agents/repositories.mts). Require Namespace
Agent create or exact Agent update. Preserve separate disclosure checks for limits.
Carry the selected IDs forward. Save reviewed names and operations. Clear incompatible
selections on account change. Permit removal during outages.

## 3. Deploy, recheck and withdraw

Apply fresh checks to explicit Source enrollment and [deployment](../../packages/occ/src/agent-deployment-admission.ts),
including [reuse](../../packages/occ/src/managed-credential-sources.ts). Verify exact
membership, paths, effective permissions and custody receipt. Reject mixed installations,
incompatible permission maps and more than 16 repositories. Require caller `operate`
for reuse or Source create for enrollment. Preserve deploy, Agent ServicePrincipal,
topology and publication checks. Never widen an unchanged draft.

Do discovery outside admission locks. Recheck authority, draft, versions, owner, Source
and grants under lock. Reject conflicts. Repeat validation before Worker activation.
Retire unused preparations. Recheck current limits during OCC renewal and delivery,
including Box. Keep Gateway renewal independent with the approved Provider URL.

On reductions or confirmed loss, block new use and record withdrawal for affected queued
and serving revisions. Reapproval cannot cancel pending withdrawal. Keep immutable evidence
until the Worker confirms removal. Retain shared Sources for peers. Retry cleanup. Retire
unused automatic Sources after the deployment window and outstanding references clear.
Delete manual Sources explicitly. An outage alone cannot prove loss.

Rotate for the same App without changing approvals. With OCC custody approve new URLs
locally. OpenShell accepts 1–16 fixed URLs at creation. For additions register a separate
Client with a supplied key. Never copy a revealed key. For removal deny locally first.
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
- **AC-2.** With a real test App, record configuration hashes, API and Worker process starts,
  Pod IDs and restart counts. Register by account name. Add a private repository at GitHub
  after startup. As Installation administrator, set the limit, assign the Namespace and
  select the Agent’s Client and installation. As a separate editor, verify that switching
  the pair fails. Select the permitted repository and deploy a Dedicated Agent. Fetch a known
  commit and verify an allowed push upstream. Discover a second installation without
  uploading a key. Verify it has no automatic access. Compare processes and configuration.
  Repeat with OCC custody and development OpenShell custody with reveal enabled.
- **AC-3.** Extend [PostgreSQL admission](../../tests/integration/postgres-staged-github-source-admission.test.ts).
  Deny cross-Namespace reads, unauthorized account switches on direct writes, reuse without rights, stale policy and
  path reuse across mixed grants. Remove membership or lower Write before admission and
  again before activation. Save a local reduction with a running peer. Separately,
  remove access at GitHub and trigger discovery while the Gateway renews independently.
  Verify withdrawal for affected queued and running revisions without a manual Source
  action. Verify the eligible peer still works and no forbidden request reaches GitHub.
  Check running Box delivery separately with OCC custody after a route narrows.
- **AC-4.** Share between readers. Isolate a writer. Rotate, renew past expiry, withdraw,
  reapprove and verify peer recovery and final retirement. Verify autonomous Gateway renewal.
- **AC-5.** Check signer identity, authorization before reads, replacement during reveal,
  exact URLs, metadata-only scope, revocation and redaction. With reveal disabled on a real
  Gateway, verify preview succeeds and stored-key discovery fails, including reuse and
  activation. Compare with configured Git on the merged baseline. Verify existing Provider
  renewal still needs no reveal after discovery changes.

Update Console stories, API, Driver references, affected cheat sheets, setup and Source
flow with implementation. Capture both simulated UI and real workflow evidence.

## Change record

2026-12-03 · Drafted on main `637ad46e`.

2026-12-04 · Prepared for review on [main after #7870](https://github.com/openclaw/openclaw-enterprise/commit/8f970020a1e93918b279bfdf16b479d36dd1a69a).
