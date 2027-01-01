---
created: "2026-11-23"
updated: "2026-12-28"
last_updated_session: "authoring-run/2bb57bba-0eae-463f-b86c-8caab22cbe16"
---

# Agent automation request flow

## Overview

A person opens **Automations** on a running Agent. A person or service can also call the API.
OCC authorizes access to that Agent and forwards the request to native cron.
The Gateway retains the job and its run history.

## Entry Points

- Console tab from a readable Agent page with `operate` on that Agent.
- API request with a human session or a non-Agent service API key.
- Source `apps/controller/src/console/agents/automations.mts:renderAgentAutomations`.
- API source `apps/controller/src/http/agent-automations.ts:relayAgentAutomation`.

## Flow

```mermaid
graph TD
  api["OCC verifies the caller"] -->|Human session| check{"Can operate the<br/>running Agent?"}
  api -->|Service key| automation{"Non-Agent principal<br/>in scope with manage_automations?"}
  automation -->|Yes| check
  automation -->|No| refused["OCC refuses access"]
  check -->|Yes| cron["Gateway reads or saves<br/>the native job"]
  check -->|No| refused
  cron --> result["OCC returns the result"]
  cron --> native["Control UI reads the same job"]
```

## Execution Trace

### 1. The Console opens the Agent’s job list

`apps/controller/src/console/agents/detail.mts:renderAgentDetail`
`apps/controller/src/console/agents/automations.mts:renderAgentAutomations`
`apps/controller/src/console/navigation.mts:captureIntent`
`apps/controller/src/console/agents/automation-editor.mts:automationEditor`

If the session is missing or expired, sign-in returns to the requested Agent
and Automations tab. The tab requests the Agent’s paged list. The editor
retains entered values when the operator changes schedule types, but only
fields for the selected type can block the save or appear in the request.
The editor rejects a one-time local time skipped by a clock change and
converts repeating intervals exactly to whole milliseconds.

Before editing a job, the tab reads its current configuration revision.
Enable, pause, and delete also send the revision so a concurrent change
prevents a stale write. When the Agent stops or its serving revision changes,
the tab discards old list responses and closes unsent dialogs. The active
panel reloads the list when a version can serve requests. A dialog with a
submitted write preserves its outcome, but cannot submit again after the
runtime changes. After a confirmed write, the Console releases the navigation
block before it reloads the list. The Console clears the list when OCC refuses
access.

### 2. OCC dispatches the operation

`apps/controller/src/auth/index.ts:verifyControllerRequest`
`apps/controller/src/http/request-admission.ts:resolveIdentity`
`apps/controller/src/http/agent-automations.ts:relayAgentAutomation`

A human session must pass Origin and CSRF checks for mutations. A supplied
`x-api-key` takes precedence over the cookie. OCC verifies the key and asks
the selected IAM Driver for its current non-Agent ServicePrincipal. OCC checks
the key's Namespace scope and rejects a missing or mismatched identity.

The relay requires a verified key ID for a service key and passes the admitted
caller kind to `packages/occ/src/controller.ts:getAgentAutomationRevision`.
In `packages/occ/src/agent-queries.ts:authorizeAgentAccess`, OCC checks
`manage_automations` for a service caller and `operate` for both callers before
reading the Agent or its revision. A service caller missing either grant
receives an authorization denial even when the Agent does not exist. After
authorization, OCC selects the running revision, asks Compute for the private
Gateway route, and loads the shared Gateway key.

### 3. The Gateway client calls native cron

`apps/controller/src/gateway/automations-client.ts:requestAgentAutomation`
`apps/controller/src/gateway/private-client.ts:withPrivateGatewayClient`

The client opens a fresh connection for each operation. It checks that the
Gateway grants the operator role and `operator.admin` scope, identifies a sole
Agent without requiring a selection, and supports the requested cron method.
OCC makes one client call per operation. The Gateway SDK can retry an
explicit startup refusal. Native cron owns job IDs, schedule normalization,
execution, and run history.

### 4. OCC reports the outcome

`apps/controller/src/http/agent-automations.ts:relayAgentAutomation`

`apps/controller/src/http/request-audit.ts:event`

OCC submits an audit event for each confirmed change. For service requests,
the event and IAM denials name the acting principal and the non-secret key ID
in `actorServiceKeyId`. [Audit delivery](audit-ledger.md#1-the-api-attempts-observations-without-admitting-work-through-the-ledger)
runs in the background. A later delivery failure leaves the HTTP response
unchanged.

For an edit, the Gateway must return the requested job ID and a nonempty
configuration revision. If OCC cannot confirm a dispatched write or the
audit callback rejects, OCC attempts to submit a failure event and returns
`UNKNOWN_OUTCOME`. OCC does not replay the uncertain write.

The Console keeps submit disabled in that dialog and warns the operator
not to repeat the request while the outcome is unclear.
After an unanswered create, the Console tells the operator to check all pages
for a match. An empty list does not prove that the job did not run. See
[Agent automations](../reference/agent-automations.md#unanswered-automation-mutations)
for recovery guidance.
The native Control UI reads the same job from the Gateway for administrators.

## Debugging and Verification

- For HTTP 403, check the key scope and the denied action in the audit event.
  Service callers need both `manage_automations` and `operate` on the same Agent.
- The [native Gateway test](../../tests/integration/workspace-files-native.test.ts)
  exercises paused jobs and run history through both authentication paths.
- An HTTP 409 on a mutation means the job revision changed. Read the job again.
- The [OIDC browser scenario](../../tests/integration/oidc-agent-chat-k3d-real.test.ts)
  creates a paused job as a Console operator and checks its ID in the native
  Control UI as an administrator.

## Related docs

- [Agent automations](../reference/agent-automations.md)
- [Private Gateway access](workspace-files.md#6-compute-resolves-a-route-and-occ-loads-the-current-key)

## Manual Notes

## Changelog

- 2026-12-28 16:01: Trace service API key admission, exact Agent checks and audit attribution. (authoring-run/2bb57bba-0eae-463f-b86c-8caab22cbe16 - 826c58775ee6ce27229cd377b94cef0a8155577f)
- 2026-12-14 12:04: Document how OCC confirms the result of a job edit. (authoring-run/845a5b29-3170-4f79-bdf8-435ad743c16d - a1482108ff5b60bd3190ad8db567eafc012dd0e4)
- 2026-12-14 12:01: Clarify startup retries, uncertain writes and background audit delivery. (authoring-run/5b72de32-cefe-4ca9-ac55-277d07fd8df3 - 905fe19052d3268e9cae36933910e213d2132c98)
- 2026-12-14 11:33: Trace the private Gateway client and how OCC handles an unanswered write. (authoring-run/73e873f3-3588-4473-b46e-cfa083461f37 - 6fedb2914018eb286804de1d4ba5c7ce8543568e)
- 2026-12-09 18:51: Release navigation after a confirmed save and clarify schedule and run-history guidance. (authoring-run/5dc94c60-93bf-43e4-b1b9-c9be3ecaad5c - 532a2f855f65f5c22578acf147361cb04e54b78b)
- 2026-12-09 03:17: Refresh Automations on runtime changes and validate schedule times and intervals. (authoring-run/c81a2566-e2fa-4176-abeb-13014ebbc103 - 88ed1f31cbb58d2b3e31e4e17ceaf6e9170e5ea1)
- 2026-12-08 22:58: Preserve the Automations sign-in return and validate only the selected schedule type. (authoring-run/5552e598-f6fd-428b-9c19-79846b804c5f - d1af3a90b1a8e4b149c8f90378260081c43dab74)
- 2026-12-08 13:59: Document the Console tab and shared Gateway job store. (authoring-run/e8abbed7-2eba-4639-9af5-2d64445b3e5d - 68f0a7c9894ed50cbd3931d362c4b3ac01f175a7)
