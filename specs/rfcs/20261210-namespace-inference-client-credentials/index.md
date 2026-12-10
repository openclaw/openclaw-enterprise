---
status: Proposed
implementation_status: Not implemented
author: freeqaz-openai
---

# Proposal: Namespace client credentials for unattended inference

- **ID:** RFC-20261210-namespace-inference-client-credentials
- **Created:** 2026-12-10
- **Last updated:** 2026-12-10
- **Related:** [Credential Design 1.0](../20261124-credential-design-1-0/index.md), [OAuth endpoint authority](../20261125-oauth-endpoint-authority.md), [Client token URLs](../20261201-oauth-client-token-urls.md), [Reusable model providers](../0034-reusable-model-providers/index.md)

<a id="problem-and-decision"></a>

## Summary

Let a team run Dedicated Codex Agents under its own service principal without
asking a user to sign in. An administrator approves one inference-only Credential
Source in the team’s Namespace. TokenService uses OpenShell to obtain and renew
access tokens without redeploying the Agent. Start with
[Azure Databricks workspace OAuth](https://learn.microsoft.com/en-us/azure/databricks/dev-tools/auth/oauth-m2m).

## Motivation

[Harness admission](../../../packages/occ/src/agent-credential-access.ts) accepts
static or built-in Codex OAuth Sources. The
[OpenShell adapter](../../../apps/controller/src/backends/openshell/gateway-client.ts)
does not expose the [native minter](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-credential-issuer/src/refresh/minter.rs#L334-L342) for client credentials.

<a id="scope"></a>

## Goals

Keep secrets and tokens outside the workload. Isolate teams by Namespace and
let operators withdraw access from one Agent. **Every process in that Agent’s
Sandbox can use the approved route as the team.**

## Non-goals

Exclude individual attribution, federation, Embedded Agents, Plugins, arbitrary
environment bindings and general REST access.

<a id="design"></a>

## Proposal

### Architecture

OpenClaw Control Plane (OCC) approves the grant and the model route separately.
The Harness sends a placeholder. Only Credential Proxy can replace it with
the bound Provider’s token on the approved route.

[Proposed request lifecycle](request-lifecycle.svg) · [Diagram source](request-lifecycle.mmd)

### Request lifecycle

1. Assign a distinct Databricks-managed service principal to each team’s Namespace.
   Review [effective permissions](https://learn.microsoft.com/en-us/azure/databricks/ai-gateway/govern-model-services),
   including inherited `system.ai` grants and service-owner privileges.
   Databricks must restrict which models the principal may use because the request
   body selects the model. Exclude the `authentication` scope.
   Require explicit approval for `all-apis`, which covers every permitted API.
2. OpenShell checks the Workspace Secret reference and sole allowed HTTPS URL
   at each exchange. It verifies the hostname and certificate before sending the
   Databricks OAuth secret via Basic to the workspace’s `POST /oidc/v1/token`. Send only
   `grant_type=client_credentials` and the approved scope.
3. OpenShell requires a Bearer token, matching scope if returned and positive
   `expires_in` within approved limits. Discard any refresh token. The Proxy stops
   substitution even offline at the exchange start time plus the lifetime minus clock skew.
   Renew early with jitter and limited retries. Discard stale or late results.
   Stop delivery on terminal failure.
4. Compute resolves the request. OCC saves the grant generation and
   [network and injection policies](../../../docs/design/credential-proxy-architecture.md)
   on the Agent revision. The Worker rechecks authority and ownership before
   launch. The Sandbox enforces network access.
5. Credential Proxy requires TLS from the Sandbox and verifies upstream TLS,
   certificate, server name and HTTP authority **before substitution**. OCC separately approves only HTTPS
   `POST /ai-gateway/mlflow/v1/responses` on the same workspace at port 443.
   Disable standalone web search. Reject queries, conflicting headers,
   endpoint overrides and redirects at both recipients.

### Withdrawal and replacement

Removing deployer access affects future operations. [Withdraw one Agent](../../../docs/reference/credential-sources/withdrawal.md)
independently. On retirement, OCC atomically blocks new bindings and launches
and invalidates pending work. Stop renewal, reject late writes and detach every
revision. Installed copies may work until removed. Keep retirement pending
until native confirmation of removal or absence. Revoke upstream
separately. Tokens can outlive retirement.

To rotate credentials, provision a new principal, Client and Source. Stop the
Agent and deploy a fresh revision using the replacement before retiring the old grant.
Defer in-place rotation until OpenShell can confirm which secret generation
produced a token and reject stale writes.

## Interface changes

### APIs

[Registration](../../../docs/reference/api.md) returns metadata only.

- `POST /credential-clients` marks a confidential Namespace Client inference-only.
  Exclude it from consent, callbacks and other grants.
- `POST /namespaces/{namespaceId}/credential-sources` accepts
  `oauth2-client-credentials`, name, Client reference, scope and route.
- For this grant only, `DELETE /namespaces/{namespaceId}/credential-sources/{credentialSourceId}`
  starts retirement even while revisions reference the Source. Other Source types
  retain their [deletion rules](../../../docs/reference/credential-sources.md).

### IAM

Require [`installation:administer`](../../../docs/reference/cheatsheets/permissions.md)
for Client registration and explicit grant approval. The enrolling administrator also needs
`credential_source:create` in that Namespace. Check before effects and under lock
before marking the Source ready. Deployment requires ordinary Agent permissions and exact
`credential_source:operate` for deployer and Agent. Neither gains Client authority.
Keep `agent:operate` for withdrawal and `credential_source:delete` for retirement.

### Database entities

Extend [Client and Source constraints](../../../packages/occ/src/state/postgres-schema.ts).
Bind actor, Namespace, principal, Client, issuer, scope and route to an immutable
grant generation. Retain records through cleanup and reference removal.

### Driver contracts

[TokenService](../../../packages/contracts/src/drivers/token-service/index.ts)
rejects global, foreign or stale references before secret access. Persist
the registering Source and the empty Provider’s ID before configuring
`oauth2_client_credentials`. Restrict Gateway administration.
Recover by the recorded TokenService instance, Backend and Provider IDs.
Before reporting readiness, verify the strategy, key, secret mapping, scope,
endpoint and first usable token. Check the strategy explicitly even when two
grants use the same credential key.
[Credential Proxy](../../../packages/contracts/src/drivers/credential-proxy/index.ts)
attaches only that Provider. Reject Drivers unable to enforce transport or expiry.

## Simplifications

Reuse the OpenShell renewal scheduler and the existing Agent withdrawal flow.
No new gateway, scheduler or token retrieval API is needed.

## Acceptance Criteria

- **AC-1 — Continuity.** Through Fastify, PostgreSQL and installed OpenShell,
  authorized operators enroll a Source and run Agent turns against controlled
  TLS receivers. Verify renewal across expiry and restart without redeployment.
  Recover a single Provider after interrupted registration.
- **AC-2 — Isolation.** Across two concurrent Namespaces, remove each permission
  independently. Try stale or foreign grants, consent reuse, plaintext on 443,
  bad certificates, wrong hosts and paths, redirects, missing expiry and late
  renewals. Observe zero unauthorized releases, including offline after expiry.
- **AC-3 — Withdrawal.** Withdraw one Agent. Verify another keeps using that
  Source. Race retirement against attachment, delayed mint and Worker reconnect.
  Replace the principal and confirm that an old exchange cannot update the
  replacement. Confirm removal. Audit actor, Agent, revision, generation and outcome.
  Check workloads, OCC storage, responses and telemetry for leaks.
- **AC-4 — Provider.** With approved workspace principals, verify Bearer
  acceptance, streaming, tools, team attribution and denial of another model
  through actual [Unified Responses](https://learn.microsoft.com/en-us/azure/databricks/ai-gateway/query-model-services) turns.

## Delivery and verification

**All criteria remain unverified.** Start with AC-1 using synthetic credentials.
[Plaintext substitution](../../../docs/reference/credential-sources/managed-static.md)
and [fallback expiry](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-credential-issuer/src/refresh/minter.rs#L686-L734)
in OpenShell v0.1.11 block real credentials. Require qualified upstream releases
and AC-1 through AC-3 before AC-4. Allow enrollment only for controlled qualification
until AC-4 passes.

Upgrade schema and readers before writers. Preserve existing Sources.
Drain new grants before downgrade. Never fall back to static delivery.

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

Keep existing gateways that renew tokens behind team keys operator-owned.
[Microsoft Entra](https://learn.microsoft.com/en-us/azure/databricks/dev-tools/auth/aad-token-manual)
requires separate qualification for a tenant-specific token endpoint, an Entra
secret sent with `client_secret_post` and the Azure Databricks `.default` scope. The audience spans workspaces. Retain workspace checks.

## Unresolved questions

Workspace administrators must confirm minimum scope before AC-4.
TokenService and Proxy maintainers must set lifetime and skew limits before delivery.

## References

[TokenService ownership](../20261124-credential-design-1-0/token-service-instance-and-updates.md)
· [Current refresh checks](../../../apps/controller/src/drivers/token-service/openshell/refresh.ts)
