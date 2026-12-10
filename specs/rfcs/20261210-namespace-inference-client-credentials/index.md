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

A team should be able to run Dedicated Codex Agents under its service principal
without user sign-in. Today, [Harness admission](../../../packages/occ/src/agent-credential-access.ts) accepts static or built-in Codex OAuth Sources.
The [OpenShell adapter](../../../apps/controller/src/backends/openshell/gateway-client.ts) lacks client-credentials support.

Add an inference-only Namespace Source. TokenService would use
the [native minter](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-credential-issuer/src/refresh/minter.rs#L334-L342)
to renew [Azure Databricks workspace OAuth](https://learn.microsoft.com/en-us/azure/databricks/dev-tools/auth/oauth-m2m)
tokens without redeployment.

<a id="scope"></a>

<a id="goals"></a>
<a id="non-goals"></a>

Keep credentials outside workloads. **Every process in that Agent’s Sandbox can
use the route as the team.** Exclude individual attribution, federation, Embedded Agents,
Plugins, environment bindings and general REST access.

<a id="design"></a>

## Proposal

<a id="architecture"></a>

[Proposed request lifecycle](request-lifecycle.svg) · [Diagram source](request-lifecycle.mmd)

<a id="request-lifecycle"></a>

### Team isolation

Assign each team’s Namespace a distinct Databricks-managed service principal.
Callers select models in request bodies. Workspace administrators must restrict
[effective permissions](https://learn.microsoft.com/en-us/azure/databricks/ai-gateway/govern-model-services), including inherited `system.ai` grants
and service-owner privileges. Exclude `authentication`. Require explicit approval for
`all-apis` (every permitted API).

OpenClaw Control Plane (OCC) approves issuer and inference routes separately.
Reject queries, conflicting headers, endpoint overrides and redirects on both.

### Token renewal

OpenShell must verify the Workspace Secret reference, sole approved HTTPS URL,
hostname and certificate before each exchange. Send the secret via Basic to
the workspace’s `POST /oidc/v1/token` with only `grant_type=client_credentials`
and approved scope.

Require a Bearer token, matching scope if returned and positive `expires_in`
within limits. Discard refresh tokens and stale or late results.
Renew early with jitter and limited retries.

### Delivery

Compute resolves requests. OCC saves the generation and [network and injection policies](../../../docs/design/credential-proxy-architecture.md)
on the Agent revision. The Worker rechecks authority and ownership before launch.
The Sandbox enforces network policy. Disable standalone web search.

[Credential Proxy](../../../packages/contracts/src/drivers/credential-proxy/index.ts) alone may replace the Harness placeholder with the Provider token.
Permit only HTTPS `POST /ai-gateway/mlflow/v1/responses` on that workspace’s port 443.
Before substitution, require Sandbox TLS and verify upstream TLS, certificate, server name
and HTTP authority. Stop on known terminal failure. The Proxy refuses expired
tokens even offline. Its deadline is the exchange start time plus the token
lifetime, less a clock-skew allowance.

### Withdrawal and replacement

For planned rotation, replace the team’s principal, Client and Source.
Previously issued tokens cannot prove which Client secret generation OpenShell used.
Stop and redeploy each affected Agent with a fresh revision before retiring the old grant.

Retirement atomically blocks bindings and launches and invalidates pending work.
Disconnected installations may renew until retirement reaches them. Then stop
renewal and reject late writes. Copies may work until removed.
Revoke upstream separately. Tokens can outlive retirement.

## Interface changes

### APIs

[Registration](../../../docs/reference/api.md) returns metadata only.
The UI and CLI receive no secret values. Forbid credential export through
general resolution. Preserve other [deletion rules](../../../docs/reference/credential-sources.md).

- `POST /credential-clients` registers confidential inference-only Namespace
  Clients. Reject consent, callbacks and other grants.
- `POST /namespaces/{namespaceId}/credential-sources` accepts
  `oauth2-client-credentials`, name, Client reference, scope and route.
- For this grant, `POST /credential-clients/{credentialClientId}/rotate`,
  `PATCH /namespaces/{namespaceId}/credential-sources/{credentialSourceId}`
  and `POST /namespaces/{namespaceId}/credential-sources/{credentialSourceId}/rotate`
  return `409 Conflict` before writes.
- `DELETE /namespaces/{namespaceId}/credential-sources/{credentialSourceId}`
  returns `202 Accepted` despite references. `GET` shows retirement pending
  until OpenShell confirms removal or absence across revisions.

### IAM

Require [`installation:administer`](../../../docs/reference/cheatsheets/permissions.md) for Client registration and grant approval.
Enrollment also requires Namespace `credential_source:create`. Check before
effects and under lock before readiness. Deployment requires Agent permissions
and exact `credential_source:operate` for deployer and Agent. Neither gains
Client authority. Deployer revocation affects future operations.

[Withdraw one Agent](../../../docs/reference/credential-sources/withdrawal.md) with `agent:operate`. Retirement requires only
`credential_source:delete`. OCC records approval. Even after requester revocation,
the Worker may remove only that Source generation’s attachments (including
concurrent ones), Provider and profile. It cannot edit Agent settings.

### Database entities

[Client and Source constraints](../../../packages/occ/src/state/postgres-schema.ts) bind actor, Namespace, principal, Client, issuer, scope and route per
immutable generation. Retain records through cleanup and reference removal.

### Driver contracts

[TokenService](../../../packages/contracts/src/drivers/token-service/index.ts) rejects global, foreign or stale references before secret access.
Restrict Gateway administration. Before creating a profile and empty Provider,
save distinct RPC request IDs, Source generation, instance, store,
Backend and exclusive Workspace ID per [TokenService ownership](../20261124-credential-design-1-0/token-service-instance-and-updates.md).

Require native proof linking each submitted request ID to the resource it
created in the original Workspace. Verify the expected profile by name and
`resource_version` and confirm that the Provider is empty. Without this proof,
keep recovery pending. Never adopt, delete or retry based on names or labels.
Record the confirmed profile version and Provider ID before configuring
`oauth2_client_credentials`.

<a id="references"></a>

Extend [current refresh checks](../../../apps/controller/src/drivers/token-service/openshell/refresh.ts). Before readiness, verify strategy, key,
secret mapping, scope, endpoint and first usable token independently.
Proxy attaches only that Provider.
Reject Drivers lacking transport or expiry enforcement.

## Simplifications

Reuse OpenShell renewal and Agent withdrawal.

## Acceptance Criteria

- **AC-1 — Continuity.** Interrupt Fastify enrollment after Provider creation, before
  PostgreSQL records its ID. Recover only the original that installed
  OpenShell confirms. Leave ambiguous replacements pending. Verify turns and
  renewal through expiry and restart against controlled TLS receivers
  without redeployment.
- **AC-2 — Isolation.** Deny permissions individually across concurrent Namespaces.
  Prevent releases for stale or foreign grants, consent reuse,
  wrong hosts or paths, redirects, plaintext on 443, bad certificates on either
  hop, missing expiry, late renewal and offline use after expiry.
- **AC-3 — Withdrawal.** Withdraw one Agent while another continues. Each `409`
  preserves secret and generation. Retire with delete permission alone, then
  revoke access. Race attachment, delayed mint and Worker reconnect.
  Confirm removal preserves unrelated Agents, grants and replacements.
  Audit actor, Agent, revision, generation and outcome. Check workloads,
  OCC storage, responses and telemetry for leaks.
- **AC-4 — Provider.** Verify Bearer acceptance, streaming, tools, team attribution
  and denial of another model through live [Unified Responses](https://learn.microsoft.com/en-us/azure/databricks/ai-gateway/query-model-services) turns with approved principals.

<a id="alternatives-and-open-decisions"></a>

<a id="delivery-and-verification"></a>

## Qualification

**All criteria unverified.** Start AC-1 with synthetic credentials.
[Plaintext substitution](../../../docs/reference/credential-sources/managed-static.md) and [fallback expiry](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-credential-issuer/src/refresh/minter.rs#L686-L734)
in OpenShell v0.1.11 block real credentials. AC-4 requires qualified upstream releases, AC-1–AC-3
and workspace administrators’ approval of minimum scope.
Until AC-4 passes, restrict enrollment to controlled qualification.

<a id="unresolved-questions"></a>

TokenService and Proxy maintainers set lifetime and skew limits before delivery.
Upgrade schema and readers before writers. Drain new grants before downgrade.
Forbid static fallback.

<a id="rationale-and-alternatives"></a>

Gateways remain operator-owned. [Microsoft Entra](https://learn.microsoft.com/en-us/azure/databricks/dev-tools/auth/aad-token-manual) requires separate qualification
for its tenant endpoint, secret via `client_secret_post` and Azure Databricks
`.default` scope. Its cross-workspace audience requires workspace checks.
