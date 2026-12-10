---
status: Proposed
implementation_status: Not implemented
author: freeqaz-openai
---

# Proposal: Namespace client credentials for unattended inference

- **ID:** RFC-20261210-namespace-inference-client-credentials
- **Created:** 2026-12-10
- **Last updated:** 2026-12-10
- **RFC PR:** [#8592](https://github.com/openclaw/openclaw-enterprise/pull/8592)
- **Related:** [Credential Design 1.0](../20261124-credential-design-1-0/index.md), [OAuth endpoint authority](../20261125-oauth-endpoint-authority.md), [Client token URLs](../20261201-oauth-client-token-urls.md), [Reusable model providers](../0034-reusable-model-providers/index.md)

<a id="problem-and-decision"></a>

## Summary

<a id="motivation"></a>

Let Dedicated Codex Agents use their team’s service principal without user
sign-in. Today [Harness admission](../../../packages/occ/src/agent-credential-access.ts)
accepts static or built-in Codex OAuth Sources. We propose one inference-only
Namespace Source. Through the [adapter](../../../apps/controller/src/backends/openshell/gateway-client.ts)
TokenService would configure OpenShell to renew [Databricks workspace tokens](https://learn.microsoft.com/en-us/azure/databricks/dev-tools/auth/oauth-m2m)
without redeployment.

<a id="delivery-and-verification"></a>

**Real credentials remain blocked** by OpenShell v0.1.11 [plaintext substitution](../../../docs/reference/credential-sources/managed-static.md)
and [fallback expiry](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-credential-issuer/src/refresh/minter.rs#L686-L734). Enrollment stays restricted to controlled testing until AC-4 passes.

<a id="scope"></a>
<a id="goals"></a>
<a id="non-goals"></a>
<a id="design"></a>

## Proposal

Assign each team’s Namespace a distinct Databricks-managed service principal.
**Every process in the Sandbox can use the approved route as the team** without receiving credentials.
Request bodies select models. Workspace administrators must restrict
[effective permissions](https://learn.microsoft.com/en-us/azure/databricks/ai-gateway/govern-model-services), including inherited `system.ai` grants and service-owner
privileges. Exclude the `authentication` scope. Require explicit approval for `all-apis` (every permitted API).

Exclude individual attribution, federation, Embedded Agents, Plugins,
environment bindings and general REST access. Disable standalone web search.

<a id="architecture"></a>
<a id="request-lifecycle"></a>

[Proposed request lifecycle](request-lifecycle.svg) · [Diagram source](request-lifecycle.mmd)

## Interface changes

### APIs

[Registration](../../../docs/reference/api.md) returns metadata only. Never export credentials through the UI, CLI or general resolver.
Preserve other [deletion rules](../../../docs/reference/credential-sources.md).

- `POST /credential-clients` registers confidential inference-only Namespace
  Clients. Reject consent, callbacks and other grants.
- `POST /namespaces/{namespaceId}/credential-sources` accepts
  `oauth2-client-credentials`, name, Client reference, scope and route.
- `POST /credential-clients/{credentialClientId}/rotate` and, under the Source collection,
  `PATCH /{credentialSourceId}` and `POST /{credentialSourceId}/rotate` return
  `409 Conflict` before writes for this grant.
- `DELETE /{credentialSourceId}` returns `202 Accepted` despite references.
  `GET` reports pending until OpenShell confirms absence across revisions.

### IAM

OpenClaw Control Plane (OCC) requires [`installation:administer`](../../../docs/reference/cheatsheets/permissions.md) for Client
registration and grant approval. Enrollment adds Namespace
`credential_source:create`. Check before effects and under lock before readiness.

The deployer needs ordinary Agent permissions. Both deployer and Agent need
exact `credential_source:operate`. Neither gains Client authority. Deployer revocation affects future operations.

[Withdraw one Agent](../../../docs/reference/credential-sources/withdrawal.md) with `agent:operate`. Retirement requires
`credential_source:delete` on this Source alone. OCC’s recorded approval survives requester revocation.
The Worker may remove only that generation’s recorded attachments (including
concurrent ones), Provider and profile. Preserve Agent settings.

### Database entities

[Client and Source constraints](../../../packages/occ/src/state/postgres-schema.ts) bind actor, Namespace, principal, Client,
issuer, scope and route per immutable generation. Retain records through cleanup
and reference removal. Retirement atomically blocks bindings and launches
and invalidates pending work.

### Driver contracts

[TokenService](../../../packages/contracts/src/drivers/token-service/index.ts) rejects global, foreign or stale references before secret access.
Restrict Gateway administration. Before creating the profile and empty Provider,
persist distinct RPC request IDs, generation, instance, store, Backend and
exclusive Workspace ID per [TokenService ownership](../20261124-credential-design-1-0/token-service-instance-and-updates.md).

Recovery requires native proof linking request IDs to resources created
in that Workspace. Verify profile name, `resource_version` and empty Provider.
Without proof, keep enrollment pending. Never adopt, delete or retry by name or label alone.
Save profile version and Provider ID before configuring `oauth2_client_credentials`.

<a id="references"></a>

Extend [current refresh checks](../../../apps/controller/src/drivers/token-service/openshell/refresh.ts). Independently verify strategy, key,
secret mapping, scope, endpoint and first usable token before readiness.

OCC approves issuer and inference routes separately, forbidding queries,
conflicting headers, overrides and redirects. Refuse Drivers unable to enforce transport or expiry.

OpenShell’s [native minter](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-credential-issuer/src/refresh/minter.rs#L334-L342) must verify the Workspace Secret reference, sole approved HTTPS
URL, hostname and certificate before each workspace `POST /oidc/v1/token`.
Use Basic authentication with only `grant_type=client_credentials` and approved
scope. Require a Bearer token, matching scope if returned and positive `expires_in`
within limits. Discard refresh tokens and stale or late results. Renew early
with jitter and limited retries.

Compute resolves requests. OCC saves [network and injection policies](../../../docs/design/credential-proxy-architecture.md)
and generation per revision. The Worker rechecks authority and ownership
before launch. The Sandbox enforces network policy.

Only [Credential Proxy](../../../packages/contracts/src/drivers/credential-proxy/index.ts) substitutes that Provider’s token for the Harness
placeholder. Before substitution, require Sandbox TLS and verify upstream TLS,
certificate, server name and HTTP authority. Permit only workspace HTTPS
`POST /ai-gateway/mlflow/v1/responses` on port 443. Stop even offline at
known terminal failure or expiry (exchange start plus lifetime minus skew).

Disconnected installations may renew until retirement arrives. Then stop renewal
and reject late writes. Copies may work until removal.
Revoke upstream separately. Tokens may outlive retirement.

<a id="alternatives-and-open-decisions"></a>
<a id="rationale-and-alternatives"></a>

## Simplifications

Reuse OpenShell renewal and Agent withdrawal. Tokens cannot prove secret
generation. Rotate by replacing principal, Client and Source. Stop and redeploy affected
Agents with fresh revisions before retirement.

Existing gateways stay operator-managed. [Microsoft Entra](https://learn.microsoft.com/en-us/azure/databricks/dev-tools/auth/aad-token-manual) needs separate qualification
for its tenant endpoint, `client_secret_post` and Azure Databricks `.default` scope.
The audience spans workspaces. Keep the workspace check.

<a id="unresolved-questions"></a>

TokenService and Proxy maintainers set lifetime and skew limits before delivery.
Upgrade schema and readers before writers. Drain grants before downgrade.
Forbid static fallback.

## Acceptance Criteria

All remain unverified. AC-1–AC-3 use synthetic credentials, Fastify,
PostgreSQL, installed OpenShell and controlled TLS receivers.

- **AC-1 · Continuity.** Interrupt enrollment between Provider creation and ID persistence.
  Recover only the original, leaving replacements pending. Verify turns and
  renewal through expiry and restart without redeployment.
- **AC-2 · Isolation.** Across two Namespaces, remove each permission independently.
  Prove the receivers work, then observe zero credential releases for foreign or stale grants,
  consent reuse, wrong routes, redirects, plaintext on 443, bad certificates,
  missing expiry, late renewal and offline use after expiry.
- **AC-3 · Withdrawal.** Withdraw one Agent while another continues. Each `409` preserves
  secret and generation. Retire with delete permission alone, then revoke access.
  Race attachment, delayed mint and Worker reconnect. Confirm removal spares
  unrelated Agents, grants and replacements.
- **AC-4 · Provider.** After AC-1–AC-3 pass on qualified releases and administrators approve the minimum scope, verify live [Unified Responses](https://learn.microsoft.com/en-us/azure/databricks/ai-gateway/query-model-services) Bearer acceptance,
  streaming, tools, team attribution and denial of an unapproved model.

Audit actor, Agent, revision, generation and outcome. Check workloads, OCC
storage, responses and telemetry for leaks.
