---
status: Proposed
implementation_status: Not implemented
author: freeqaz-openai
---

<a id="proposal-use-microsoft-entra-for-unattended-team-inference"></a>

# Proposal: Use OAuth 2.0 client credentials for team inference

- **ID:** RFC-20261210-namespace-inference-client-credentials
- **Created:** 2026-12-10
- **Last updated:** 2026-12-10
- **RFC PR:** [#8592](https://github.com/openclaw/openclaw-enterprise/pull/8592)
- **Related:** [Credential Design 1.0](../20261124-credential-design-1-0/index.md), [OAuth endpoint authority](../20261125-oauth-endpoint-authority.md), [Client token URLs](../20261201-oauth-client-token-urls.md), [Reusable model providers](../0034-reusable-model-providers/index.md)

<a id="problem-and-decision"></a>

## Summary

<a id="motivation"></a>

Dedicated Codex Agents need to call a model as their team without signing in.
Add an inference-only OAuth 2.0 grant to Namespace Credential Clients and
[Credential Sources](../../../packages/occ/src/agent-credential-access.ts).
Start with Microsoft Entra ID and Azure Databricks Codex Responses.

<a id="delivery-and-verification"></a>

**Real credentials remain blocked.** OpenShell v0.1.11 permits [plaintext substitution](../../../docs/reference/credential-sources/managed-static.md)
and [fallback expiry](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-credential-issuer/src/refresh/minter.rs#L686-L734).
Use synthetic credentials until AC-4 receives approval. Require AC-4 before production.

<a id="scope"></a>
<a id="goals"></a>
<a id="non-goals"></a>
<a id="design"></a>

## Proposal

Installation administrators approve each combination explicitly. Changing how
a Client authenticates grants no additional scope or network access.

- **Issuer.** TokenService maintainers review each issuer profile in code.
  It canonicalizes issuer identity and fixes the HTTPS endpoint, allowed
  authentication methods and grant encoding.
  `entra-public-cloud` requires a tenant UUID and [posts](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow)
  `grant_type=client_credentials` to
  `https://login.microsoftonline.com/{tenant-id}/oauth2/v2.0/token`.
  Reject aliases, discovery and caller-supplied URLs.
- **Client authentication.** Start with one service principal per team,
  a managed secret, the registered client ID and `client_secret_post`. Later, [workload federation](https://learn.microsoft.com/en-us/entra/workload-id/workload-identity-federation-create-trust)
  replaces the secret with a fresh `client_assertion` and JWT bearer assertion type. Pin the
  workload issuer, team subject and assertion audience `api://AzureADTokenExchange`.
  Prove rotation and cross-team denial first.
- **Token request.** Both methods request the [Databricks resource](https://learn.microsoft.com/en-us/azure/databricks/dev-tools/auth/aad-token-manual)
  with scope `2ff814a6-3304-4ab8-85cb-cd0e6f879c1d/.default`.
- **Destination.** An inference-only [Connection Template](../../../docs/reference/connection-templates.md)
  permits only HTTPS `POST /ai-gateway/codex/v1/responses` on the
  approved workspace host, port 443. Disable WebSockets and standalone web search.

**Every Sandbox process can use this route as the team.** The audience spans
workspaces. The body selects the model. Administrators must [assign the principal](https://learn.microsoft.com/en-us/azure/databricks/dev-tools/auth/azure-sp)
and restrict [model access](https://learn.microsoft.com/en-us/azure/databricks/ai-gateway/govern-model-services), including inherited `system.ai` grants and service-owner privileges.

<a id="architecture"></a>
<a id="request-lifecycle"></a>

[Proposed request lifecycle](request-lifecycle.svg) · [Diagram source](request-lifecycle.mmd)

## Interface changes

### APIs

[Registration](../../../docs/reference/api.md) returns metadata only. Never export credentials to callers or workloads. Keep other [deletion rules](../../../docs/reference/credential-sources.md).

- `POST /credential-clients` adds Namespace-only kind `oauth2-client-credentials`.
  Reject callbacks, consent, other grants and reuse of interactive Clients.
- `POST /namespaces/{namespaceId}/credential-sources` accepts this type, name,
  Client reference, approved scope and Template. Exclude Embedded Agents,
  Plugins, environment bindings and general REST access.
- `POST /credential-clients/{credentialClientId}/rotate`, Source
  `PATCH /{credentialSourceId}` and `POST /{credentialSourceId}/rotate`
  return `409 Conflict` before any write.
- Source `DELETE /{credentialSourceId}` returns `202 Accepted` despite references.
  `GET` reports pending until OpenShell confirms removal across revisions.

### IAM

OpenClaw Control Plane (OCC) requires [`installation:administer`](../../../docs/reference/cheatsheets/permissions.md)
for Client registration and grant approval, plus Namespace `credential_source:create`
for enrollment. Check before effects and under lock before readiness.

Deployment requires Agent permissions and exact `credential_source:operate`
for deployer and Agent. Neither gains Client authority. Deployer revocation
affects future operations.

[Individual withdrawal](../../../docs/reference/credential-sources/withdrawal.md) requires `agent:operate`.
**Proposed for human review.** Exact `credential_source:delete` alone authorizes
retirement across Agents. OCC records this decision. Even after requester
revocation, the Worker removes only that generation’s Provider, profile and
recorded attachments, including concurrent ones. Preserve Agent settings.

### Database entities

[Constraints](../../../packages/occ/src/state/postgres-schema.ts) bind actor, Namespace, principal, Client, canonical issuer,
profile, authentication, scope and Template version per immutable generation.
Retirement atomically blocks bindings and launches and invalidates pending work.
Retain records through cleanup and reference removal.

### Driver contracts

[TokenService](../../../packages/contracts/src/drivers/token-service/index.ts) rejects global, foreign or stale Clients and unsupported combinations before secret access.
Restrict Gateway administration. Before creating the profile and empty Provider,
record distinct request IDs, generation, [TokenService instance and store](../20261124-credential-design-1-0/token-service-instance-and-updates.md),
Backend and exclusive Workspace ID.

Keep enrollment pending until OpenShell matches both objects to those requests
in that Workspace. Verify profile name, `resource_version` and empty Provider.
Never adopt, delete or retry by name or label alone. Persist profile version
and Provider ID before the [adapter](../../../apps/controller/src/backends/openshell/gateway-client.ts) configures `oauth2_client_credentials`.

<a id="references"></a>

[Refresh checks](../../../apps/controller/src/drivers/token-service/openshell/refresh.ts) independently verify strategy, key, secret mapping, scope,
endpoint and first usable token before readiness. For every exchange,
OpenShell verifies the managed Workspace Secret reference, sole allowed URL,
hostname and TLS certificate. Reject redirects.

Treat Bearer tokens as opaque. Require bounded positive `expires_in`.
Reject unexpected scopes and stale or late results. Discard refresh tokens.
Renew early with jitter and bounded retries.

`harnessAuth` selects this Source. Compute resolves the workspace and fully
qualified model. OCC saves separate [network and injection policies](../../../docs/design/credential-proxy-architecture.md)
and generation per revision. This grants no Sandbox access to the issuer.
The Worker rechecks authority and ownership before launch. Sandbox enforces network policy.

Before replacing the Harness placeholder with the bound Provider’s token,
[Credential Proxy](../../../packages/contracts/src/drivers/credential-proxy/index.ts) requires Sandbox TLS and verifies upstream TLS, certificate,
hostname and HTTP authority. Reject queries, conflicting headers, overrides,
redirects and Drivers unable to enforce these rules. Stop on terminal failure
or at exchange start plus lifetime minus clock skew, even offline.

Disconnected installations may renew until retirement arrives. Then stop
renewal and reject late writes. Installed copies may work until removed.
Revoke upstream separately. Issued tokens may outlive retirement.

<a id="alternatives-and-open-decisions"></a>
<a id="rationale-and-alternatives"></a>

## Simplifications

Reuse OpenShell renewal. Static tokens require manual replacement.
OpenShell cannot prove which secret minted a token. For rotation, replace
principal, Client and Source. Stop and redeploy affected Agents on fresh revisions before retirement.

<a id="unresolved-questions"></a>

TokenService and Proxy maintainers set lifetime and skew limits in the implementation plan.
Upgrade readers and schema before writers. Drain grants before downgrade.
Never fall back to another issuer, static token or login.

## Acceptance Criteria

All remain unverified. AC-1–AC-3 require synthetic credentials, Fastify,
PostgreSQL, installed OpenShell and controlled TLS receivers.

- **AC-1 · Continuity.** Interrupt enrollment after Provider creation before ID
  persistence. Recover only the original, leaving replacements pending.
  Verify turns and renewal through expiry and restart without redeployment.
- **AC-2 · Isolation.** Add a test-only issuer with a fixed endpoint, [`client_secret_basic`](https://www.rfc-editor.org/rfc/rfc6749#section-2.3.1)
  and `inference.read`. Use the same client ID in both profiles. Through the
  same workflow, verify each issuer gets only its secret and each target only
  its renewed token. Swap issuers, endpoints, scopes and targets. Remove
  permissions individually across Namespaces. Confirm zero unauthorized releases, including consent reuse,
  stale grants, wrong tenants, workspaces or routes, redirects, plaintext on 443, bad
  certificates, missing expiry, late renewal and offline expiry.
- **AC-3 · Withdrawal.** Withdraw one Agent while another continues. Each `409`
  preserves secret and generation. Retire with delete permission alone, then
  revoke requester access. Race attachment, delayed mint and Worker reconnect.
  Spare unrelated Agents, grants and replacements.
- **AC-4 · Provider.** After AC-1–AC-3 pass on qualified releases, obtain live approval.
  Verify [Codex Responses](https://learn.microsoft.com/en-us/azure/databricks/ai-gateway/coding-agent-codex#configure-models-manually)
  accepts Entra tokens across renewal. Confirm streaming, a tool round trip,
  team attribution and denial of an unapproved model.

Audit actor, Agent, revision, generation and outcome. Check workloads, OCC
storage, responses and telemetry for leaks.
