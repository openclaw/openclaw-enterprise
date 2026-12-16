---
status: Proposed
implementation_status: Implemented
author: kevinlin-openai
---

# Give Agent chat its own permission

- **ID** RFC-20261215-agent-interact
- **Created** 2026-12-15
- **Related** [Browser chat](../0031-oidc-agent-chat.md), [native profiles](../20261110-oidc-native-profiles.md), [HTTP chat](../0040-agent-chat-completions.md)

## Summary

Add `agent:interact` for native session chat and HTTP chat in OpenClaw Enterprise (OCE).
An administrator can let a colleague chat with one Agent without giving them
direct permission to edit settings, stop the Agent, change workspace files or
schedule jobs through the control plane.
A service can submit HTTP turns with the same permission.

At upgrade, preserve each existing allow and deny decision. After upgrade, granting
or revoking `agent:operate` has no effect on chat. See the
[grant audit](grant-audit.md) and [migration](migration.md).

## Why change it?

At the [audited revision](grant-audit.md), saving an [Agent draft](../../../packages/occ/src/agent-drafts.ts#L858-L902)
required `agent:update`. Saving a [Configuration](../../../packages/occ/src/configuration-operations.ts#L346-L360)
required `configuration:update`. Both chat paths required
[`operate`](../../../packages/occ/src/agent-queries.ts#L122-L244) for ordinary users.
That permission also allows Stop and other [operations](../../../docs/reference/cheatsheets/permissions.md).
The Console's [Share Agent](../../../docs/reference/console/agent-sharing.md)
granted full native administration. Neither choice fit a colleague who only needed chat.

## Proposal

The OpenClaw Control Plane (OCC) asks the selected identity and access management
(IAM) Driver about the exact Agent in its stored Namespace. Each row assumes a running, supported Agent,
a valid credential for that surface, and the effective grants shown.

| Effective Agent permissions      | Native browser session   | HTTP chat | Stop  |
| -------------------------------- | ------------------------ | --------- | ----- |
| None, or only `read` or `update` | Deny                     | Deny      | Deny  |
| `interact`                       | Chat                     | Allow     | Deny  |
| `operate`                        | Deny                     | Deny      | Allow |
| `operate` and `interact`         | Chat                     | Allow     | Allow |
| `administer`                     | Admin UI, including chat | Deny      | Deny  |
| `administer` and `interact`      | Admin UI, including chat | Allow     | Deny  |

**Native sessions.** Keep the [browser admission flow](../../../docs/flows/agent-native-admin.md).
An eligible human session gets admin mode if `administer` is allowed. On a
definite denial, check `interact` for chat mode. An IAM failure never selects
another mode. Apply this rule to status, copied links, launch, confirmation,
redemption, Agent-host requests, WebSocket admission and renewal. Keep the
[stopping and deletion checks](../../../packages/occ/src/agent-queries.ts#L556-L582)
for chat when changing the action. Close a socket on loss of access, failed
renewal or a change of mode, session or revision. Keep browser enablement,
sign-in and runtime requirements. Service keys cannot open the browser.

**HTTP turns.** Require `interact` for `POST /agents/:agentId/chat`, including
JSON and server-sent events (SSE). Keep [session and service-key checks](../../../docs/reference/agent-http-chat.md),
CSRF protection, key scope and conversation labels. Recheck the same action
every 25 seconds and before completion. Preserve 404 for hidden, missing or
out-of-scope Agents and 403 for a visible Agent without permission. On failed
revalidation, abort the relay under the [existing response rules](../../../docs/flows/agent-http-chat.md).
OCC cannot recover bytes already sent or undo tool effects.

**Authority inside the Gateway.** Reuse [browser delegation](../../../apps/controller/src/drivers/compute/kubernetes/index.ts#L5802-L5811)
and the [private HTTP route](../../../apps/controller/src/drivers/compute/kubernetes/index.ts#L15918-L15940).
Both chat paths keep the `operator.sessions.write` ceiling. Native admin retains
`operator.admin`. To remove all OCC chat access, remove effective `interact`
**and** `administer`, including inherited grants.

Chat can trigger [Agent tools](../../../apps/controller/src/drivers/compute/gateway-tool-policy.ts#L10-L66)
that write files, run commands or schedule jobs with the Agent's access.
Session write includes session read. Browser users can
[see other users' HTTP conversations](../../../docs/reference/agent-http-chat.md#conversations-and-execution).
This change provides no private transcripts, tool isolation, or control over
[separate human ingress](../../../docs/reference/drivers/kubernetes-compute/gateway-authentication.md)
or channel membership.

## Interface changes

### APIs

Add an advisory `interact` boolean to
`GET /namespaces/:namespaceId/agents/:agentId/permissions`. Keep its Agent
`read` check. Update permission metadata, errors, OpenAPI and audit attribution.
Record the action actually checked for grants and denials, including WebSocket
events and HTTP turn outcomes. Preserve existing event names and historical records.

### IAM

Add `interact` only for `agent`. It implies no other permission. Keep exact
resource checks, matching deny Restrictions, and existing requirements for
settings, deployment, operations and access management.

Offer **Chat** and **Native administration** in **Share Agent**. Default to Chat.
Both grant Namespace `read` for discovery and exact Agent `read` for details,
including [permitted workspace files](../../../packages/contracts/src/api/routes.ts#L2883-L2890).
Chat adds only `interact` and warns about shared history, files and tool effects. Native
administration keeps the existing acknowledgment and adds only `administer`.
Reuse Roles only on exact scope and permission matches. Sharing adds grants.
It cannot downgrade an existing administrator. For an HTTP client, bind a Role
with just `agent:interact` to an eligible ServicePrincipal through the IAM API
or CLI. Direct browser admission with an eligible session checks the Agent
grant. A copied link that returns through [Console sign-in](../../../apps/controller/src/console/console.mts#L2666-L2685)
opens Agent details. That page also requires both read grants.

### Database entities

Extend the action constraint on `occ.iam_restrictions`. Migrate its deny rows
and `occ.iam_roles.permissions` together. Keep all existing AccessBindings.
A one-time `occ.installation.agent_interact_pending` flag prevents stale
startup policy from deleting converted Owner grants. It clears in the same
transaction that verifies and reconciles the policy. No new table or session state.

### Driver contracts

The [IAM Driver](../../../packages/contracts/src/drivers/iam/index.ts) must
evaluate `interact` independently in authorization and access coverage.
Drivers that manage policy must accept the new pair. No changes to Compute,
Gateway scopes or service keys.

## Simplifications

A Role with `operate` still grants Stop. Hiding controls leaves the API open.
Accepting either action forever prevents an operator from losing chat alone.
One action serves both transports with the existing IAM checks. Separate
browser and HTTP grants would let a human use only one transport, which this
proposal intentionally excludes. No infrastructure simplifications.

## Acceptance Criteria

- **AC-1 — Upgrade.** On a populated PostgreSQL Installation, complete the
  [parity checks](migration.md#prove-parity-before-reopening) with zero differences,
  including a second restart and a later upgrade after removing chat.
- **AC-2 — Ownership.** On fresh and upgraded Installations, use direct creation
  and guided provisioning. Verify the original requester can chat according to
  the configured Owner Role. Check Namespace ownership, retry, missing ownership,
  revoked bindings and a sibling Agent.
- **AC-3 — Browser.** In the [real OIDC scenario](../../../tests/integration/oidc-agent-chat-k3d-real.test.ts),
  share Chat, obtain a model reply and verify the scope. Deny native config
  writes, forged admin headers and direct control-plane requests to change
  settings, stop the Agent, write files or change automations. Exercise a copied
  link, shared cookies and host-only exchange. Revoke access during use and verify
  closure. Repeat with admin precedence and a mode change.
- **AC-4 — HTTP.** With a human session and a scoped service key, obtain real
  JSON and streamed replies. Check the matrix, Namespace isolation, revocation
  mid-stream and failure at the final check. Inspect grant and denial evidence
  on both surfaces. Verify IAM outages fail closed.

## Delivery and verification

Release compatible readers before the [policy migration](../../../migrations/0163_agent_interact.sql).
Deliver both chat checks, Console sharing and updated references together.
The [implementation plan](../../plans/20261215-agent-interact.md) records local
results and the remaining image and live Gateway checks for AC-1 through AC-4.
