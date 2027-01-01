---
status: Proposed
implementation_status: Not implemented
author: eshulman2
---

# Proposal: Explicit service access to Agent automations

- **ID:** RFC-20261228-service-agent-automations
- **Created:** 2026-12-28
- **Last updated:** 2026-12-28
- **RFC and implementation PR:** [#9094](https://github.com/openclaw/openclaw-enterprise/pull/9094)
- **Related:** [Agent automation APIs](20261121-agent-automations.md), [service access request #8761](https://github.com/openclaw/openclaw-enterprise/issues/8761)

## Summary

Propose an Agent-only `manage_automations` permission for service principals.
A service API key needs both this permission and `operate` on the requested
Agent to use any of the six native automation routes. Existing keys with
`administer` and `operate` alone must remain denied after upgrade. Human
sessions retain their existing `operate` requirement.

## Motivation

GitOps controllers cannot reconcile native schedules through the current
human-session-only API. Native jobs persist and run with the Gateway's
machine authority. Reusing existing administration grants would give some
already-issued keys access to persistent jobs when OCE is upgraded. Operators
need an explicit decision to enable that authority for a service and Agent.
This proposal succeeds the human-only caller boundary in the accepted RFC;
it does not rewrite that historical decision.

## Goals

- Allow an explicitly authorized service to manage schedules through OCE HTTPS.
- Keep existing service grants insufficient until an administrator delegates
  the new action for the intended Agent.
- Preserve attributable denials, human-session protection, native ownership,
  concurrency checks, and uncertain-outcome recovery.

## Proposal

The existing authentication path verifies the service key, revocation,
Namespace scope, and non-Agent service principal. The Agent authorization
owner checks `manage_automations` and `operate` against the same exact Agent
before reading Agent state, selecting its revision, opening a Gateway
connection, or loading Gateway credentials. Missing authorization returns
an attributable `403` for both existing and absent Agent IDs. Invalid keys
remain `401`, including when a valid session cookie is supplied.

The selected IAM Driver evaluates the new action through its existing
permission contract. Administrators explicitly create and bind a Role that
grants `manage_automations` for the intended Agent. For Native IAM, existing Roles and bindings
are not backfilled, bootstrap reconciliation does not add the action, and no
existing action implies it. Namespace delegation retains its current scope,
anti-escalation checks, and Restrictions. Existing management APIs must support
this deliberate grant; implementation must verify the administrator workflow. The issuing human also
needs the new exact-Agent grant so existing key-issuance coverage checks pass;
bind that grant separately instead of expanding the shared bootstrap Role.
Only grant the action after all readers understand it: older controllers can
reject Roles containing an unknown action. External IAM providers must qualify
explicit grant enforcement; a blanket-allow provider cannot establish opt-in.

After authorization, OCC reuses the six cron methods and the current
running-revision selection. The Gateway retains definitions, scheduling,
execution, and history. Callers with access can manage other callers' native
jobs on the same Agent. The API adds no creator isolation or tool restrictions.
Revoking a key prevents later management requests; it does not stop saved jobs.
Another authorized caller must pause or delete them. Unknown mutation outcomes
remain pinned for readback rather than automatic retries.

## Interface changes

### APIs

No new routes, request fields, or response shapes. All six operations under
`/namespaces/{namespaceId}/agents/{agentId}/automations` gain the proposed
service caller. Public permission metadata and generated OpenAPI describe the
conditional service-key requirement. Human Origin and CSRF checks remain.

### IAM

Add `manage_automations` to the public action vocabulary, supported only on
Agents. Service-key automation calls require it together with `operate`.
`administer`, `read`, and existing broad Roles do not imply the new action.
An explicit grant does not replace either key scope or a denying Restriction.

### Database entities

No new entities or fields. Extend the PostgreSQL action validation constraint
for Agent Restrictions. Preserve existing Role permission lists, bindings,
Restrictions, and deferred migration state without a grant backfill.

### Driver contracts

Extend `PermissionAction` and the Agent supported-action table in
`packages/contracts/src/index.ts`. IAM implementations must evaluate the new
Agent action and return attributable allow or deny decisions through the
existing authorization interface. Update the API schema and current Driver
reference. Compute, Harness, Gateway, and scheduler contracts do not change.

## Simplifications

Requiring only existing `operate`, or `administer` plus `operate`, is smaller
but expands the authority of existing keys at upgrade. Keeping human-only
access leaves reconciliation manual. The dedicated action reuses Roles,
bindings, Restrictions, and the cron relay. It adds no scheduler, job table,
creator record, or key format. No infrastructure simplifications.

## Acceptance Criteria

- **AC-1 — Explicit enablement:** With real OCC authentication and IAM, an
  existing service with `administer` and `operate` remains denied after
  upgrade. An authorized administrator deliberately grants and binds the new
  action through the supported API; the intended service then gains access.
  Evidence must cover persisted pre-upgrade Roles and bootstrap reconciliation.
- **AC-2 — Before-state authorization:** Exercise all six HTTP operations for
  existing and absent Agents while either required permission is missing.
  Responses deny access consistently, audit the actor and non-secret key ID,
  and do not select a private route or load Gateway credentials. Include an
  unrelated Agent, Namespace mismatch, Restrictions, and revoked keys with
  a valid cookie. Human mutations still require Origin and CSRF protection.
- **AC-3 — Native lifecycle:** On a Docker-compatible host with the prepared
  Gateway and Envoy images, extend the existing native Agent workflow to create
  a paused job, list it, read it, edit it with its configuration revision, read
  its history, and delete it through a service key. Confirm human readback,
  mutation audit attribution, stale-write refusal, and no prompt execution.
  HTTP fixtures and source review do not replace this packaged runtime proof.
- **AC-4 — Delegation and revocation:** Verify Agent-only schema and persisted
  Restriction validation, exact scope, and refusal of unauthorized grants.
  Revoke a service key and verify later management fails while an authorized
  caller can still read and pause the saved job.

## Delivery and verification

Submit this proposal before changing the IAM Driver contract. Implementation
and review may then proceed in parallel. Keep the implementation draft until
maintainers resolve the authorization-boundary change and required evidence
passes. Update current API, IAM, service-key, and automation flow documentation
with generated contracts and the controller's credential requirements.

The initial implementation has HTTP/IAM tests, but its native Gateway test was
skipped because compatible container networking and prepared runtime images
were unavailable. This proposal does not claim native interoperability or
waive that requirement. The repository's approved runtime CI lane or an
equivalent prepared host must provide AC-3 evidence before merge.
