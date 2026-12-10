---
status: Proposed
implementation_status: Not implemented
author: freeqaz-openai
---

# Proposal: Use Microsoft Entra for unattended team inference

- **ID:** RFC-20261210-namespace-inference-client-credentials
- **Created:** 2026-12-10
- **Last updated:** 2026-12-10
- **RFC PR:** [#8592](https://github.com/openclaw/openclaw-enterprise/pull/8592)
- **Related:** [Credential Design 1.0](../20261124-credential-design-1-0/index.md), [OAuth endpoint authority](../20261125-oauth-endpoint-authority.md), [Client token URLs](../20261201-oauth-client-token-urls.md), [Reusable model providers](../0034-reusable-model-providers/index.md)

<a id="problem-and-decision"></a>

## Summary

<a id="motivation"></a>

Dedicated Codex Agents need unattended Azure Databricks inference.
Give each team’s Namespace one service principal and an inference-only
[Credential Source](../../../packages/occ/src/agent-credential-access.ts).
**Microsoft Entra must issue the tokens.** Start with an approved managed client secret,
then replace it with workload identity federation. Neither requires user sign-in.

<a id="delivery-and-verification"></a>

**Real credentials remain blocked.** OpenShell v0.1.11 permits [plaintext substitution](../../../docs/reference/credential-sources/managed-static.md)
and [fallback expiry](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-credential-issuer/src/refresh/minter.rs#L686-L734).
Allow only synthetic tests until AC-4 is authorized. Require AC-4 before production.

<a id="scope"></a>
<a id="goals"></a>
<a id="non-goals"></a>
<a id="design"></a>

## Proposal

**Every process in the Sandbox can use the route as the team.** The Azure
Databricks audience spans workspaces. The request body selects the model.
Administrators must [assign the principal to the workspace](https://learn.microsoft.com/en-us/azure/databricks/dev-tools/auth/azure-sp)
and restrict [effective model permissions](https://learn.microsoft.com/en-us/azure/databricks/ai-gateway/govern-model-services),
including inherited `system.ai` grants and service-owner privileges.

Exclude Embedded Agents, Plugins, environment bindings and general REST access.
Disable WebSockets and standalone web search.

<a id="architecture"></a>
<a id="request-lifecycle"></a>

[Proposed request lifecycle](request-lifecycle.svg) · [Diagram source](request-lifecycle.mmd)

## Interface changes

### APIs

[Registration](../../../docs/reference/api.md) returns metadata only. Never export credentials to callers or workloads. Preserve other [deletion rules](../../../docs/reference/credential-sources.md).

- `POST /credential-clients` registers an inference-only Namespace Client. Reject consent, callbacks and other grants.
- `POST /namespaces/{namespaceId}/credential-sources` accepts
  `oauth2-client-credentials`, name, Client reference, fixed scope and approved route.
- `POST /credential-clients/{credentialClientId}/rotate`, Source
  `PATCH /{credentialSourceId}` and `POST /{credentialSourceId}/rotate`
  return `409 Conflict` before any write for this grant.
- Source `DELETE /{credentialSourceId}` returns `202 Accepted` despite references.
  `GET` reports pending until OpenShell confirms removal across revisions.

### IAM

OpenClaw Control Plane (OCC) requires [`installation:administer`](../../../docs/reference/cheatsheets/permissions.md)
for Client registration and grant approval, plus Namespace `credential_source:create`
for enrollment. Check before effects and under lock before readiness.

Deployment requires Agent permissions and exact `credential_source:operate`
for deployer and Agent. Neither gains Client authority. Removing deployer
access affects future operations.

[Single-Agent withdrawal](../../../docs/reference/credential-sources/withdrawal.md) requires `agent:operate`.
**Proposed for human review.** Exact `credential_source:delete` alone authorizes
retirement across Agents. OCC records that decision. Even after requester
revocation, the Worker removes only this generation’s Provider, profile and
attachments, including concurrent ones. Agent settings stay unchanged.

### Database entities

[Client and Source constraints](../../../packages/occ/src/state/postgres-schema.ts) bind actor, Namespace, tenant, principal,
Client, issuer, scope and route per immutable generation. Retirement atomically
blocks bindings and launches and invalidates pending work. Retain records
through cleanup and reference removal.

### Driver contracts

[TokenService](../../../packages/contracts/src/drivers/token-service/index.ts) rejects global, foreign or stale references before secret access.
Restrict Gateway administration. Before creating the profile and empty Provider,
record distinct request IDs, generation, [TokenService instance and store](../20261124-credential-design-1-0/token-service-instance-and-updates.md),
Backend and exclusive Workspace ID.

Keep enrollment pending until OpenShell ties each creation to its request
in that Workspace. Verify the profile name, `resource_version` and empty
Provider. Never adopt, delete or retry by name or label alone.
Persist profile version and Provider ID before the [adapter](../../../apps/controller/src/backends/openshell/gateway-client.ts)
configures `oauth2_client_credentials`.

<a id="references"></a>

[Refresh checks](../../../apps/controller/src/drivers/token-service/openshell/refresh.ts) independently verify strategy, key, secret mapping,
scope, endpoint and first usable token before readiness.

OCC approves issuer and inference routes separately. Reject queries, conflicting
headers, overrides, redirects and Drivers unable to enforce transport or expiry.

**Managed secret.** Before each [exchange](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow), OpenShell verifies the managed Workspace Secret reference,
its sole allowed tenant URL, hostname and certificate. POST only to
`https://login.microsoftonline.com/{tenant-id}/oauth2/v2.0/token`. Use
`client_secret_post` with the registered client ID, approved client secret,
`grant_type=client_credentials` and [Azure Databricks scope](https://learn.microsoft.com/en-us/azure/databricks/dev-tools/auth/aad-token-manual)
`2ff814a6-3304-4ab8-85cb-cd0e6f879c1d/.default`.

Treat the Bearer token as opaque. Require bounded positive `expires_in`.
Reject unexpected scopes and stale or late results. Discard refresh tokens. Renew early
with jitter and bounded retries.

Compute resolves the workspace and fully qualified model. OCC saves [policies](../../../docs/design/credential-proxy-architecture.md)
and generation per revision. The Worker rechecks authority and ownership
before launch. The Sandbox enforces network policy.

Before replacing the Harness placeholder with the bound Provider’s token,
[Credential Proxy](../../../packages/contracts/src/drivers/credential-proxy/index.ts) requires Sandbox TLS and verifies upstream TLS, certificate,
hostname and HTTP authority. Permit only the approved workspace’s HTTPS
`POST /ai-gateway/codex/v1/responses` on port 443. Stop on terminal failure
or at exchange start plus token lifetime minus clock skew, even offline.

Disconnected installations may renew until retirement arrives. Then stop
renewal and reject late writes. Installed copies may work until removed. Revoke upstream
separately. Issued tokens may outlive retirement.

<a id="alternatives-and-open-decisions"></a>
<a id="rationale-and-alternatives"></a>

## Simplifications

Reuse OpenShell renewal and Agent withdrawal. OpenShell cannot prove which
secret minted a token. For planned rotation, replace the principal, Client
and Source. Stop and redeploy affected Agents on fresh revisions before retirement.

**Secretless federation.** Replace the secret with a fresh `client_assertion`
and JWT bearer assertion type. [Entra trust](https://learn.microsoft.com/en-us/entra/workload-id/workload-identity-federation-create-trust)
pins issuer, team-specific subject and assertion audience `api://AzureADTokenExchange`.
Keep the tenant, application, Databricks scope and workspace. Before enabling
federation, prove assertion rotation and cross-team denial.

<a id="unresolved-questions"></a>

TokenService and Proxy maintainers set lifetime and skew limits before delivery.
Upgrade schema and readers before writers. Drain grants before downgrade.
Never fall back to a static token or another issuer.

## Acceptance Criteria

All remain unverified. AC-1–AC-3 require synthetic credentials, Fastify,
PostgreSQL, installed OpenShell and controlled TLS receivers.

- **AC-1 · Continuity.** Interrupt enrollment between Provider creation and ID
  persistence. Recover only the original, leaving replacements pending. Verify
  turns and renewal through expiry and restart without redeployment.
- **AC-2 · Isolation.** Remove permissions individually across two Namespaces.
  Confirm receivers work. Verify zero unauthorized releases for
  foreign or stale grants, consent reuse, wrong tenants, workspaces or routes, redirects,
  plaintext on 443, bad certificates, missing expiry, late renewal and offline use after expiry.
- **AC-3 · Withdrawal.** Withdraw one Agent while another continues. Each `409`
  preserves secret and generation. Retire with delete permission alone, then
  revoke requester access. Race attachment, delayed mint and Worker reconnect. Confirm
  removal spares unrelated Agents, grants and replacements.
- **AC-4 · Provider.** After AC-1–AC-3 pass on qualified releases, obtain live approval.
  Verify the exact [Codex Responses route](https://learn.microsoft.com/en-us/azure/databricks/ai-gateway/coding-agent-codex#configure-models-manually)
  accepts Entra tokens across renewal. Confirm streaming, a tool round trip,
  team attribution and denial of an unapproved model.

Audit actor, Agent, revision, generation and outcome. Check workloads, OCC
storage, responses and telemetry for leaks.
