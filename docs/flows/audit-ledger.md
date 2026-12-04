---
created: "2026-09-26"
updated: 2026-12-04
last_updated_session: authoring-run/18a7d0d5-08cf-47fa-af92-bd8c2224f38c
---

# Audit ledger flow

## Overview

OCC records control-plane and runtime observations in PostgreSQL. Permission,
claim, approval, and business-state checks determine whether work may proceed.
Most observations can be delayed or lost. With `require_ack`, a covered tool
also needs OCC to acknowledge its required records before dispatch.

## Entry Points

- Trigger: a resource API request, controller mutation, worker transition, runtime observation, or authorized evidence read.
- Source: `apps/controller/src/index.ts:createFastifyApp`
- Source: `packages/occ/src/state/postgres-state.ts:PostgresPlatformState`
- Source: `packages/audit/src/background-delivery.ts:BackgroundAuditDelivery`
- Assumptions: State owns the Installation and IAM authorizes the exact resource.

## Flow

```mermaid
graph TD
  Request["Request or worker dispatch"] --> Auth{"Authorized and business checks pass?"}
  Auth -->|No| Deny["Deny the action"]
  Auth -->|Yes| Strict{"Covered tool with require_ack?"}
  Strict -->|Yes| Ack{"OCC acknowledged required records?"}
  Ack -->|No| Deny
  Ack -->|Yes| Effect["Perform the business action once"]
  Strict -->|No| Effect
  Deny -->|When collected| Observation["Construct bounded audit observation"]
  Effect -->|When collected| Observation
  Effect --> Result["Return the business result"]
  Observation --> Buffer["Bounded process queue or Gateway spool"]
  Buffer --> Writer["Independent PostgreSQL writer"]
  Writer -->|Committed| Ledger[("Audit rows")]
  Writer -->|Transient failure| Retry["Bounded retry of evidence only"]
  Retry --> Writer
  Buffer -->|Overflow or exhausted retries| Health["Independent health and loss report"]
  Writer -->|Failure| Health
  Health -->|Writer later recovers| Gap["Gap observation"]
  Gap --> Writer
  Read["Evidence read"] --> Grant{"Exact audit permissions?"}
  Grant -->|No| Deny
  Grant -->|Yes| Disclose["Read scoped evidence and recheck authority"]
  Disclose --> Result
  Disclose --> Observation
  classDef storage fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef operation fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  class Ledger,Buffer storage
  class Request,Effect,Observation,Writer,Retry,Health,Gap,Read,Disclose,Result operation
  class Auth,Grant,Deny,Strict,Ack gate
```

## Execution Trace

### 1. The API attempts observations without admitting work through the ledger

`apps/controller/src/index.ts:requestAuditHooks` queues request admission and
selected-result observations. `createFastifyApp` wraps sinks in bounded delivery
so a failed or stalled sink cannot change the selected response. HTTP chat
queues its own admission and terminal observations. During shutdown, active
handlers hand off their results before the API gives each delivery queue up to
one second to drain. State and its writer close afterward. A `queued` result
can still be lost. The delivery health report distinguishes queued events lost
at the deadline from writes whose outcome remains unconfirmed.

### 2. State stages mutation observations separately from business rows

`packages/occ/src/state/postgres-state.ts:stageAudit` snapshots bounded metadata
in memory. A definite business rollback discards staged events; acknowledged
COMMIT releases them to `BackgroundAuditDelivery`. Audit failures never roll
back the mutation. Unknown business COMMIT outcomes remain unknown and must not
be automatically replayed. `AuditEventFactory` sanitizes event details and
rejects invalid actor or scope data.

### 3. An independent writer persists available evidence

`packages/audit/src/background-delivery.ts:BackgroundAuditDelivery` bounds
queued events and bytes, retries only the same event ID, reports failure and
loss independently, and attempts a gap record after recovery. The API and
worker compositions use a separate one-connection pool for audit writes.
`appendAuditRow` checks scope, capacity, and duplicate identity. Business
transactions run independently of this writer. Covered strict tool calls use
the direct receipt path below. A crash can lose in-memory events. Health counts
only losses the process observed.

### 4. Worker safety depends on work State

`packages/occ/src/state/postgres-work-queue.ts:PostgresWorkQueue` commits claims,
leases, transitions, and necessary revision recovery facts to work tables. It
observes a successful transition through `observeWorkAudit` separately. Claim
and settlement observations share an attempt ID when available. No audit insert
is part of the business statement, and a full ledger cannot keep work queued or
cause an effect to run again. `controller_work_progress` holds the facts
revision recovery needs even when evidence cannot be recorded.

### 5. Evidence reads retain exact authorization

`packages/occ/src/agent-audit-reader.ts:createAgentAuditReader` checks direct `read_audit` on the exact
Agent under State/IAM authority. Linked message reads also require direct
`read_audit_content`, recheck the active revision and session, and return only
permitted fields. Disclosure observations are queued independently. Failure of
the authorization or resource transaction itself still prevents disclosure.
Cursors remain encrypted and scoped to session, Agent, and window.

### 6. Runtime producers deliver observations in the background

`deploy/runtime/managed-runtime-audit/sink.mjs:createAuditDelivery` stores signed
metadata observations in the bounded Gateway SQLite spool and retries private
HTTPS delivery. The receiver authenticates revision scope before committing;
its 204 confirms evidence persistence. Gateway and OpenShell capacity tiers
still return retryable failures to their evidence producers. OpenShell network
policy enforcement remains independent of this receiver.

### 7. Tool and send owners preserve their actual authority

For new managed Gateways, Kubernetes Compute saves the collection choice in
`admitRevision`. Without collection, it omits the plugin and its transport.
With collection, preparation requires the managed target even when tool delivery
defaults to strict. Legacy admissions without a saved choice still follow the
target available at preparation. Only an explicit `controlPlaneAudit.toolDelivery`
adds the read-only `tool-delivery.json` mount and plugin compatibility key. Both
plugins read the revision's mode and identity independently of the destination,
key, and queue. An Agent configuration cannot select the mode. Without the
file, a managed audited revision keeps the existing `require_ack` behavior.
In `async`, the Gateway and managed MCP enqueue request and decision records
and report execution as observed. They never queue `tool_attempt.admitted`
or repeat an action to recover a record. In `none`, they keep native attempt
checks and actual approvals but omit tool records. Session, turn, and model
observations continue through the same sink.

With `require_ack`, Gateway-gated calls (`before_tool_call` in embedded OpenClaw, dedicated Codex,
and Gateway-hosted dedicated OpenClaw tools) wait for synchronous
`tool_attempt.admitted` via `sink.requireRecord`; managed MCP calls also require
synchronous request, policy, `approval.requested`, and `allow-once`
`approval.resolved` writes. Failure refuses dispatch, and replay cannot release
a tool. Dedicated OpenClaw Sandbox tools are only observed asynchronously
(`runtime`). Revision, session, turn, and `toolCallId` (`local-` UUID when
managed MCP lacks a verified native ID) identify calls; attempts use `attemptId`
and reviews use `approvalId`. Codex Guardian (folded into `tools.ts`) watches
`command`, `applyPatch`, and `mcpToolCall` targets with
`reviewTrigger: "unavailable"`.

`deploy/runtime/managed-mcp-policy/index.mjs:mode` checks the tool policy.
After any required approval, `managed-mcp.ts:registerManagedMcpAudit` queues
`agent.tool_attempt.authorized` in both collecting modes. Only the managed
policy owns this observation. Authorization, strict admission when required,
start and completion share one attempt ID. A missing strict receipt stops
dispatch even if the policy granted permission. Neither replaying evidence nor
retrying delivery invokes the tool. The native duplicate guard applies in all modes.

`PreparedRepositoryGitStore` keeps durable send receipts and its business
fences. After a confirmed receipt transition it attempts a `repository_send`
observation separately. Evidence failure cannot revoke a permitted receipt or
trigger a second send. The retired Proxy used `egress_send` receipts. Native
Credential Proxy requests do not issue those receipts.

## Debugging and Verification

- Inspect independent `audit.delivery_health` diagnostics and PostgreSQL ledger capacity.
- Check business State and work claims before retrying an uncertain operation; absence of audit evidence is not proof that it did not run.
- Run the PostgreSQL API, worker, and Agent-audit integration files with their dedicated disposable CI fixtures, plus HTTP chat and audit conformance tests.

## Related docs

- [Audit log](../guides/topics/audit-log.md)
- [Namespace IAM policy flow](namespace-iam-policy.md)
- [Controller worker and durable reconciliation](controller-worker.md)
- [Logging flow](common-logging.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-04 10:59: Describe request handoff, bounded delivery and State close order. (authoring-run/18a7d0d5-08cf-47fa-af92-bd8c2224f38c - 0a95ab0ab9c8e5b63dd46682ecc277355084ac52)
- 2026-12-04 10:24: Distinguish managed permission, strict admission, and observed execution by revision. (authoring-run/c113faa7-031f-4311-a90e-e55f163cd8f1 - 62a6d5542668e2b27ca7ecb9ede98c541187fa88)
- 2026-12-04 00:00: Trace how Compute saves the tool delivery mode and how the Gateway applies it. (authoring-run/d7206df1-e117-40a9-9e0e-a912eef46184 - c101f83e19a9090acb3a157198d588c2918aaef3)
- 2026-12-04 04:42: Distinguish Repository broker receipts from retired Proxy records. (authoring-run/f14f1bda-ca7b-471f-bd5c-73dc32ff6832 - 645f15fb7aac940e796b84c6c0ed609d96cb7834)
- 2026-12-03 16:26: Trace independent asynchronous delivery, worker recovery State, exact disclosure authorization, tool policy, and receipt observations. (authoring-run/01a23d5a-b944-7c70-a8af-5ec3986cf649 - ed4ef832)

- 2026-12-03: Trace tool admission, approvals, linked tool content, single-spool deduplication, OpenShell network enrollment, and send-receipt authorization. (authoring-run/3aa6a9c1-7c85-46e2-b8f5-c6a60134905f)
- 2026-12-02 21:00: Trace runtime audit enrollment, embedded/dedicated OpenClaw and Codex reporting, headroom limits, signed replay, HTTP chat turn links, and message disclosure. (authoring-run/9b482bb7-9cf2-48e0-99d5-a644354a3cfe)
- 2026-11-24 01:02: Describe how shutdown waits for request result audits after a disconnect. (authoring-run/57f5eb0a-0165-4fce-afd2-db468006930b - 04dc50d43cda589166b395f130b01b5a60015c20)
- 2026-11-22 10:38: Trace how PostgreSQL binds repository methods for read and write transactions. (authoring-run/11295583-8a4b-4157-9cd9-4c7a768ae999 - b766b8ed991110ad86ce9e44adb59215ddb91293)
- 2026-11-12 16:19: Explain how Native IAM counts Agent audit grants for account and key management. (authoring-run/09158870-8481-4ef1-9ff0-f1e2d5ae4df9 - 9912bddae4ac3d94e9f4d22c6283d957a4cf1e9a)
- 2026-11-12 16:19: Trace how composition supplies the Agent audit reader and verifies its IAM Driver. (authoring-run/0262148b-40f3-48c2-a3e1-546feb2e265b - 9912bddae4ac3d94e9f4d22c6283d957a4cf1e9a)
- 2026-11-12 15:31: Trace how a successful Agent read saves the verified Agent and Namespace IDs. (authoring-run/bb7f16b1-d73b-4957-b5bb-212692e7ada9 - 8658496ea654b960bebabca40d18c7d71994db50)
- 2026-11-12 14:30: Document the covered request rejection path and audit-write failure response. (authoring-run/184ad244-ddb9-4dc2-b9ff-1d35f57fb8e0 - 8658496ea654b960bebabca40d18c7d71994db50)
- 2026-11-12 14:04: Document request admission and results and the atomic queue claim audit. (authoring-run/2e85d711-50c8-4e66-aa55-842b05f80ba9 - 8658496ea654b960bebabca40d18c7d71994db50)
- 2026-09-28 11:15: Document observed client errors in the transaction owner alongside the accompanying source correction. (authoring-run/48243369-59ed-41da-bc9e-21f627f7e6a2 - eb25ab1e4105defd4b6bbb19ef28570863d8df63)
- 2026-09-26 02:55: Clarify that the initial flow inspection included the uncommitted audit decoder fix from 7966519007124bdf77be78324b3c705cf6980199. (authoring-run/48c2199e-221b-4f32-9f69-2d21e68712ba - a501f64abbd1a5821b6c8f0da7f9466195f7dc6d)
- 2026-09-26 02:38: Prepare the public audit ledger flow from the reviewed source and local draft. (authoring-run/b9f3fb59-fdac-4727-9071-61a19b7d940a - 3b58323f762f5742e8b44be3e269af0696ed7cde)
