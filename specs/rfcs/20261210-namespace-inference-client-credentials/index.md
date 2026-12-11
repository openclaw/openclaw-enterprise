---
status: Proposed
implementation_status: Not implemented
author: freeqaz-openai
---

<a id="proposal-use-microsoft-entra-for-unattended-team-inference"></a>

# Proposal: Use OAuth 2.0 client credentials for team inference

- **ID:** RFC-20261210-namespace-inference-client-credentials
- **Created:** 2026-12-10
- **Last updated:** 2026-12-11
- **RFC PR:** [#8592](https://github.com/openclaw/openclaw-enterprise/pull/8592)
- **Related:** [Credential Design 1.0](../20261124-credential-design-1-0/index.md), [OAuth endpoint authority](../20261125-oauth-endpoint-authority.md), [Client token URLs](../20261201-oauth-client-token-urls.md), [Reusable model providers](../0034-reusable-model-providers/index.md)

<a id="problem-and-decision"></a>

## Summary

<a id="motivation"></a>

Dedicated Codex Agents need unattended team inference. Use Namespace Clients and
[Credential Sources](../../../packages/occ/src/agent-credential-access.ts), starting with Entra ID and Azure Databricks Codex Responses.

<a id="delivery-and-verification"></a>

**Real credentials remain blocked.** OpenShell v0.1.11 permits [plaintext substitution](../../../docs/reference/credential-sources/managed-static.md)
and [fallback expiry](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-credential-issuer/src/refresh/minter.rs#L686-L734).
Require approval for AC-4 and a pass before production.

<a id="scope"></a>
<a id="goals"></a>
<a id="non-goals"></a>
<a id="design"></a>

## Proposal

### Shared contract

Approve four choices together. Qualify each issuer and target pair before enabling it.

- **Issuer.** OCE profiles canonicalize application identity and fix the HTTPS token URL. Reject aliases, discovery and caller-supplied URLs.
- **Authentication.** Use a profile-approved method supported by the Backend.
- **Token.** Pin the resource, scopes and supported client credentials encoding.
- **Target.** An inference-only [Connection Template](../../../docs/reference/connection-templates.md) pins the HTTPS host, port, method and path. Every Sandbox process can use this route as the team.

Add compatible issuers through reviewed profiles and tests without changing the Driver or database. Profile changes cannot reinterpret existing grants.

### First profile — Entra and Azure Databricks

Use one service principal per team. With `entra-public-cloud`, [post](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow)
`grant_type=client_credentials` to `https://login.microsoftonline.com/{tenant-id}/oauth2/v2.0/token`.
Start with a managed secret and `client_secret_post`.

Later, [workload federation](https://learn.microsoft.com/en-us/entra/workload-id/workload-identity-federation-create-trust)
uses a fresh JWT `client_assertion` and JWT bearer assertion type. Pin the issuer,
team subject and assertion audience `api://AzureADTokenExchange`. Test rotation and cross-team denial first.

Both methods request an access token for [Azure Databricks](https://learn.microsoft.com/en-us/azure/databricks/dev-tools/auth/aad-token-manual)
with scope `2ff814a6-3304-4ab8-85cb-cd0e6f879c1d/.default`. Its audience spans workspaces.
Allow only `POST /ai-gateway/codex/v1/responses` on the approved workspace’s HTTPS port 443.
Disable WebSockets and standalone web search.

The body selects the model. [Assign the principal](https://learn.microsoft.com/en-us/azure/databricks/dev-tools/auth/azure-sp)
and restrict [model access](https://learn.microsoft.com/en-us/azure/databricks/ai-gateway/govern-model-services), including inherited `system.ai` grants and service-owner privileges.

<a id="architecture"></a>
<a id="request-lifecycle"></a>

[Proposed request lifecycle](request-lifecycle.svg) · [Diagram source](request-lifecycle.mmd)

## Interface changes

### APIs

[Registration](../../../docs/reference/api.md) returns metadata only. Never export credentials. Keep other [deletion rules](../../../docs/reference/credential-sources.md).

- `POST /credential-clients` adds Namespace-only kind `oauth2-client-credentials`.
  Set `issuerProfile.kind` to `entra-public-cloud` and supply the UUID `issuerProfile.tenantId`,
  `clientId` and a write-only `clientSecret`. Reject callbacks, consent and interactive Clients.
- `POST /namespaces/{namespaceId}/credential-sources` accepts this type, name,
  Client, scope and Template. Exclude Embedded Agents, Plugins, environment bindings and general REST access.
- `POST /credential-clients/{credentialClientId}/rotate`, Source
  `PATCH /{credentialSourceId}` and `POST /{credentialSourceId}/rotate`
  return `409 Conflict` before any write.
- Source `DELETE /{credentialSourceId}` returns `202 Accepted` despite references.
  `GET` reports pending until OpenShell confirms removal across revisions.

### IAM

OpenClaw Control Plane (OCC) requires [`installation:administer`](../../../docs/reference/cheatsheets/permissions.md)
to register Clients and approve grants. Enrollment also needs Namespace
`credential_source:create`. Check before effects and under lock before readiness.

Deployment requires Agent permissions. Both deployer and Agent need exact
`credential_source:operate`. Neither gains Client authority. Deployer revocation affects future operations.

[Individual withdrawal](../../../docs/reference/credential-sources/withdrawal.md) requires `agent:operate`.
**Open decision.** Should exact `credential_source:delete` suffice across Agents?
OCC would record authorization. Even after requester revocation, the Worker would remove only that
generation’s Provider, profile and recorded attachments, including concurrent ones. Preserve Agent settings.

### Database entities

Canonical `(issuer, clientId)` identifies one inference principal across Namespaces.
Reject duplicate aliases. [Constraints](../../../packages/occ/src/state/postgres-schema.ts) bind the actor, Namespace,
Client, profile, authentication, scope and Template version per generation.
Retirement atomically blocks bindings and launches and invalidates pending work.
Retain records through cleanup and reference removal.

### Driver contracts

[TokenService](../../../packages/contracts/src/drivers/token-service/index.ts) rejects global, foreign or stale Clients and unsupported combinations before secret access.
Restrict Gateway admins. Before creation, record distinct request IDs,
generation, [TokenService instance and store](../20261124-credential-design-1-0/token-service-instance-and-updates.md),
Backend and exclusive Workspace ID.

OpenShell must prove each request created its own profile or empty Provider
for that generation in that Workspace. Names, labels, profile matches and Workspace control cannot prove this.
Without proof after a lost reply, keep enrollment pending without recreating, adopting or deleting either object.
Save Provider ID, profile name and `resource_version` before the [adapter](../../../apps/controller/src/backends/openshell/gateway-client.ts) configures `oauth2_client_credentials`.

<a id="references"></a>

[Refresh checks](../../../apps/controller/src/drivers/token-service/openshell/refresh.ts) independently verify strategy, key, secret mapping, scope,
endpoint and first usable token before readiness. For every exchange,
OpenShell verifies the managed Workspace Secret reference, sole allowed URL,
hostname and TLS certificate. Reject redirects.

Treat Bearer tokens as opaque. Require bounded positive `expires_in`.
Reject unexpected scopes and stale or late results. Discard refresh tokens.
Renew early with jitter and bounded retries.

Compute resolves the workspace and model for `harnessAuth`. OCC saves [network and injection policies](../../../docs/design/credential-proxy-architecture.md)
and generation per revision. The Worker rechecks authority and ownership before launch.
Sandbox enforces network policy without issuer access.

Before replacing the Harness placeholder with the bound Provider’s token,
[Credential Proxy](../../../packages/contracts/src/drivers/credential-proxy/index.ts) requires Sandbox TLS and verifies upstream TLS, certificate,
hostname and HTTP authority. Reject queries, conflicting headers, overrides,
redirects and Drivers unable to enforce these rules. Stop on terminal failure
or at exchange start plus lifetime minus clock skew, even offline.

Retirement stops renewal and late writes once received. Offline renewal can continue
until then. Installed copies may work until removed. Revoke upstream access separately.
Issued tokens may remain valid until expiry.

<a id="alternatives-and-open-decisions"></a>
<a id="rationale-and-alternatives"></a>

## Simplifications

OpenShell renews tokens but cannot prove which secret minted them. Rotate by replacing
the principal, Client and Source. Stop and redeploy on fresh revisions before retirement.

<a id="unresolved-questions"></a>

TokenService and Proxy owners set lifetime and skew limits. Upgrade readers and schema
before writers. Drain before downgrade. Forbid fallback to other issuers, static tokens or login.

## Acceptance Criteria

All remain unverified. AC-1–AC-3 require synthetic credentials, Fastify,
PostgreSQL, installed OpenShell and controlled TLS receivers.

- **AC-1 · Continuity.** Lose the Provider creation reply before saving its ID. Require proof to recover or stay pending without writes.
  Test turns and renewal across expiry and restart without redeploying.
- **AC-2 · Isolation.** Add a test-only issuer with a fixed endpoint, [`client_secret_basic`](https://www.rfc-editor.org/rfc/rfc6749#section-2.3.1)
  and `inference.read`. Reuse one client ID across issuers. Check Basic versus POST. Each issuer gets only
  its secret and each target only its renewed token. Swap issuers, endpoints,
  scopes and targets. Remove permissions individually across Namespaces.
  Verify no unauthorized release on invalid token types, consent reuse,
  stale grants, wrong tenants, workspaces or routes, redirects, plaintext on 443, bad
  certificates, missing expiry, late renewal and offline expiry.
- **AC-3 · Withdrawal.** Withdraw one Agent while another continues. Each `409`
  preserves secret and generation. Retire with delete permission alone, then
  revoke requester access. Race attachment, delayed mint and Worker reconnect.
  Spare unrelated Agents, grants and replacements.
- **AC-4 · Provider.** After AC-1–AC-3 pass on qualified releases, obtain live approval.
  Verify [Codex Responses](https://learn.microsoft.com/en-us/azure/databricks/ai-gateway/coding-agent-codex#configure-models-manually)
  with Entra across renewal, streaming, a tool round trip, team attribution and model denial.

Audit actor, Agent, revision, generation and outcome. Check workloads, OCC
storage, responses and telemetry for leaks.
