---
created: "2026-09-26"
updated: "2026-12-02 21:00"
last_updated_session: "authoring-run/9b482bb7-9cf2-48e0-99d5-a644354a3cfe"
---

# Audit ledger flow

## Overview

OpenClaw Control Plane (OCC) records API requests, worker jobs, and Gateway
observations in PostgreSQL. The [audit guide](../guides/topics/audit-log.md)
explains which records an analyst can read and how operators recover delayed
Gateway events.

## Entry Points

- Trigger: an API request, a controller operation, a Gateway runtime observation,
  or an internal audit query.
- Source: `apps/controller/src/index.ts:appendRequestAudit`
- Source: `packages/occ/src/state/postgres-state.ts:PostgresPlatformState`
- Source: `packages/occ/src/state/postgres-work-queue.ts:INSERT_EVIDENCE_CTE_SQL`
- Assumptions: PostgreSQL State owns the Installation. Each caller checks
  admission and permission. The repository list is internal.

## Flow

```mermaid
graph TD
  HTTP["Resource API request"] --> Admission{"Save admission?"}
  Admission -->|Saved| Request
  Admission -->|Write failed| Refused["Prepare HTTP 503"]
  HTTP -->|Rejected before handler| RefusedEarly["Prepare refusal"]
  HTTP -->|Route records result only| Request
  Request --> HTTPResult["Prepare response"]
  Refused --> ResultEvent["Try to save request result"]
  RefusedEarly --> ResultEvent
  HTTPResult --> ResultEvent
  ResultEvent -->|Saved| Send["Send selected response"]
  ResultEvent -->|Write failed| Diagnostic["Log audit write failure"]
  Diagnostic --> Send
  Request["Controller operation"] --> Factory["Create and sanitize event"]
  Factory --> Append["State audit append"]
  Append --> Scope{"Installation and<br/>Namespace scopes match?"}
  Scope -->|yes| Encode["Encode metadata<br/>and insert row"]
  Scope -->|no| Reject["Reject append"]
  Encode --> Pending["Transaction-local row"]
  Encode -->|reserved key or insert error| Reject
  Queue["Claim or transition work"] --> QueueSQL["Write work change and evidence"]
  QueueSQL --> Pending
  DirectQueue["Pool-backed stale-work recovery"] --> DirectSQL["Run two SQL statements<br/>with transition evidence"]
  DirectSQL -->|each may commit| Ledger
  DirectSQL -->|later statement fails| Partial["Earlier statement may<br/>already be committed"]
  Pending --> Commit{"State transaction outcome"}
  Commit -->|COMMIT acknowledged| Ledger[("Committed audit rows<br/>in PostgreSQL")]
  Commit -->|COMMIT acknowledged| Cleanup{"Client cleanup"}
  Commit -->|definite rollback| RolledBack["Discard transaction changes"]
  Commit -->|unknown COMMIT| Unknown["Report unknown;<br/>do not replay automatically"]
  Unknown -->|may have committed| Ledger
  Cleanup -->|success| Returned["Return unit result"]
  Cleanup -->|failure after COMMIT| Unknown
  Reader["Internal State list"] --> Installation{"Installation exists?"}
  Installation -->|no| Empty["Return empty list"]
  Installation -->|yes| Rows["Read rows ordered<br/>by time and ID"]
  Ledger --> Rows
  Pending -->|same transaction| Rows
  Rows --> Decode["Decode envelope and<br/>recognized metadata"]
  Decode --> Result["Return immutable events"]
  Decode -->|invalid row or JSON| Error["Reject list"]
  Linked["Open a linked turn"] -->|Both grants| Lookup["Read the saved message"]
  Lookup -->|Recheck access| Disclose["Commit the disclosure"]
  Disclose -->|Confirmed| Text["Return message text"]
  Embedded["OpenClaw embedded or dedicated worker"] -->|Model calls and attempts| Gateway
  Codex["Dedicated Codex"] -->|Sessions, turns, responses| Gateway
  Gateway["Gateway reports runtime activity"] --> Local{"Queue event on disk?"}
  Local -->|Yes| Continue["Continue chat"]
  Local -->|Yes| Deliver["Send to OCC in background"]
  Local -->|No| Warn["Warn of missing record"]
  Warn --> Continue
  Deliver -->|Temporary failure| Retry["Retry in 15 seconds"]
  Deliver -->|Other refusal| Hold["Hold for operator retry"]
  Deliver -->|Committed| Ledger

  classDef storage fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef operation fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  class Ledger,Rows storage
  class Request,Factory,Append,Encode,Queue,QueueSQL,DirectQueue,DirectSQL,Pending,Reader,Decode,Result,Empty,Returned operation
  class Scope,Reject,Commit,RolledBack,Unknown,Cleanup,Installation,Error,Partial gate
```

## Execution Trace

### 1. The API records admission and the result

`apps/controller/src/index.ts:requestAuditHooks` and
`apps/controller/src/http/agents.ts:getAgent`

With Control Plane audit on after bootstrap, OCC writes
`openclaw.api.request.admitted` to PostgreSQL before covered handlers run
(failure returns `503`), and writes `openclaw.api.request.result` before
sending standard responses (including validation, auth, account, service-key,
sign-in, recovery, and native administration routes).
[HTTP chat](agent-http-chat.md) writes `openclaw.agents.chat.*` directly to
PostgreSQL; relayed responses skip the API result hook. Google/OIDC callbacks
use the authentication recorder; runtime log reads use the disclosure recorder.

At shutdown, OCC drains audited `occApiRoutes` handlers and result writes
(even after disconnect, excluding admitted chat handlers and separate
account/auth routes), logging `http.audit_drain_started` and
`http.audit_drain_finished` (`recorded` or `reconcile` with
`AUDIT_RESULT_UNCONFIRMED` or `COMMIT_OUTCOME_UNKNOWN`). See
[common logging](common-logging.md#7-collector-exports-only-operational-classes)
for Collector filtering. Keep writers stopped until transactions settle and
check `http.audit_append_failed`, `http.commit_outcome_unknown`, and mutation
audit before retrying.

Request records carry request ID, operation, method, Installation, and verified
actor when known; results add HTTP status. Failed result or denial writes log
`http.audit_append_failed` and preserve the response, except a
[device login scope denial](credential-source-lifecycle.md#device-authorization-and-configuration)
(`503`). A concealed resource `404` records `denied`. Successful
`getAgent` and [single-resource reads](../guides/topics/audit-log.md#api-requests)
identify their returned resource and Namespace; admission and failed results
identify the Installation.

### 2. A caller constructs resource evidence

`apps/controller/src/index.ts:event` and `packages/audit/src/index.ts:AuditEventFactory.create`

The controller appends Namespace mutation evidence in the mutation's transaction.
The factory supplies ID, time, kind, and outcome defaults, checks required
fields and Namespace scope, sanitizes details and actors, and freezes the event.
Direct repository callers must sanitize their own evidence.

### 3. State appends a row in the caller's transaction

`packages/occ/src/state/postgres-state.ts:PostgresPlatformState`,
`packages/occ/src/state/postgres-state.ts:auditDetails`, and
`apps/controller/src/worker.ts:ControllerWorker`

State requires the server-owned Installation and matching resource and event
Namespaces. It rejects caller details containing `__occAuditMetadata`, storing
nine optional metadata fields (`schemaVersion`, `source`, `requestId`,
`admissionDecisionId`, `actor`, `iamDriverId`, `authorization`,
`decisionReason`, `reasonCode`) under that key in `occ.audit_events`. A
duplicate ID succeeds only for an identical stored event and adds no row.

Standalone PostgreSQL audit appends open their own transaction (API writes have
a two-second statement and lock-wait limit when Control Plane audit is on).
`apps/controller/src/auth/service-keys.ts` commits key issuance and revocation
with their audit events in one PostgreSQL transaction.

The work queue commits each transition with its event;
`packages/occ/src/controller-work-recorder.ts:record` adds the request ID when
present. Claim and result events share an attempt ID, and a failed claim write
leaves the job queued. Maintenance and repository cleanup record follow-up work
atomically; audit scheduling failures do not block credential cleanup.
Pool-backed stale-work recovery uses two atomic SQL statements (a later failure
cannot undo an earlier commit). Queue `reasonCode`, `attemptCount`, and `final`
(set only on `failed_permanent`) are ordinary details.

### 4. The transaction owner finishes or fails

`packages/occ/src/controller-transactions.ts:createControllerTransactions`,
`packages/occ/src/state/postgres-state.ts:PostgresPlatformState`, and
`packages/occ/src/ports/transaction.ts:RepositoryTransactionLifetime`

Nested mutations share one unit of work and compensation callbacks. Definite
failures run compensation; an unknown commit propagates before callbacks run.
PostgreSQL binds reads to the transaction lifetime and shares one client across
writes, audit, and Native IAM.

Before COMMIT, State stops new operations and waits for admitted work. It rolls
back only started transactions without uncertain COMMIT or client errors, then
releases or discards the client. Lost COMMIT replies or post-COMMIT cleanup
failures report an unknown outcome (`http.commit_outcome_unknown` and a
`COMMIT_OUTCOME_UNKNOWN` audit attempt); do not replay automatically. Observed
transport errors stop further results and discard the client.

### 5. Internal list decodes the ledger

`packages/occ/src/state/postgres-state.ts:auditFromRow`

Without an Installation, State returns an empty list. Otherwise it reads visible
rows in `occurred_at, id` order (including uncommitted rows) and attaches the
Installation ID. Invalid resource kinds, outcomes, event kinds, timestamps, or
JSON reject the list. State strips reserved metadata, copies the nine
recognized keys as-is, and returns immutable events.

### 6. The Agent audit API saves a disclosure for each page

`apps/controller/src/http/agent-audit.ts:createAgentAuditReader`,
`packages/occ/src/agent-audit-reader.ts:listAgentAuditEvents`, and
`apps/controller/src/composition/control-plane-audit.ts:postgresAgentAuditState`

Audit must be on with Native IAM and OCC sharing PostgreSQL State. A human
reader needs direct `read_audit` on the Agent (rechecked under lock).

State selects [approved records](../guides/topics/audit-log.md#read-an-agents-audit-events)
for the 24-hour window, derives public work IDs, and links `http_chat`
`completionIdHash` to a matching Agent/revision turn. Before returning each
page, OCC commits `openclaw.audit.agent.read` (actor, Agent, request ID, window,
projection version, count). Cursors are encrypted, bound to session, Agent, and
window, and expire after 15 minutes.

### 7. A Gateway reports work for one revision

`apps/controller/src/drivers/compute/kubernetes/index.ts:ensureGatewayRuntimeAudit`
and `apps/controller/src/http/runtime-audit.ts`

With audit and managed routing, Helm adds a private HTTPS listener. Compute
mounts the revision token and CA, permits egress, and registers the token hash
and public replay verifier (replacing stale grants). Stop revokes the grant;
retirement deletes the Secret. Changes to `controlPlaneAudit.enabled` apply on
deploy or redeploy.

The plugin records `session_start`, `session_end` (`deleted`), and turns via
`deploy/runtime/managed-runtime-audit/index.mjs:recordLifecycle` without
waiting for a session record or OCC:

- **Embedded OpenClaw:** `deploy/runtime/managed-runtime-audit/openclaw.mjs:subscribeOpenClawAttempts`
  matches each POST `traceparent` to one active call on `/responses`,
  `/chat/completions`, or `/messages`, recording attempt number and HTTP status
  or `TRANSPORT_ERROR` without URLs or bodies.
- **Dedicated OpenClaw:** `deploy/runtime/managed-runtime-audit/dedicated.mjs:subscribeDedicatedCalls`
  subscribes to `openclaw.worker.model` in the current runtime image and queues
  `model_call.started`, `model_call.completed`, and `model_attempt.observed`.
  `recordDedicatedModel` records saved `model_response.observed` hashes and
  `model_error.observed` codes from worker commits.
- **Dedicated Codex:** `deploy/runtime/managed-runtime-audit/codex.mjs:subscribeCodexResponses`
  reports `model_response.observed` alongside session and turn events.

`deploy/runtime/managed-runtime-audit/sink.mjs:createAuditSink` stores pending
signed events in `/home/node/.openclaw/state/pending-runtime-audit/observations.sqlite`
across Pod replacements so a successor Gateway can relay them to the same
endpoint. OCC checks Agent scope and the original public verifier before
committing the original revision and event ID (HTTP 204 confirms commit; past
90 % of the audit storage limit, `gateway_runtime_audit_headroom` stops inserts
and OCC returns 503). See
[runtime event recovery](../guides/topics/audit-log.md#recover-delayed-runtime-events)
for queue limits and retry commands. Retirement revokes the old credential; OCC
rejects tampered or conflicting records.

### 8. An analyst opens the user message for a turn

`deploy/runtime/managed-runtime-audit/index.mjs:recordInput`,
`apps/controller/src/http/agent-audit.ts:getAgentAuditEventMessage`, and
`apps/controller/src/gateway/audit-message-client.ts:readAgentAuditMessage`

The plugin sets `messageLink` and attaches `messageId` only for confirmed
inputs (matching OpenClaw HTTP inputs via `openai-http` and `<turn ID>:user`).
`runtimeAuditReference` may hash turn IDs; links need original session and
message IDs.

1. `packages/occ/src/agent-audit-reader.ts:selectAgentAuditMessage` checks a
   human session and direct `read_audit` and `read_audit_content` grants on the
   Agent in a PostgreSQL transaction. The linked turn must match
   `activeRevisionId` with desired state `running` (otherwise
   `revision_unavailable`).
2. Envoy verifies the OCC service key on the [private route](../reference/gateway-routing.md#endpoint-and-route).
   OCC requires `operator.sessions.read`, calls `sessions.resolve` and
   `chat.message.get`, and verifies message ID, user role, turn ID, and visible
   text (max 64 KiB; otherwise `message_unavailable`). Exceeding four
   concurrent lookups per API process or five seconds returns `503`.
3. OCC repeats step 1 and commits `openclaw.audit.agent.message.read` before
   returning the event and text with `Cache-Control: no-store`.

## Debugging and Verification

- The [audit guide](../guides/topics/audit-log.md#read-an-agents-audit-events)
  describes access and pagination for one Agent. The internal repository list
  serves State callers.
- `ScopeViolationError` on append can indicate an Installation mismatch,
  Namespace mismatch, or reserved persistence metadata. Invalid persisted values
  or JSON fail the internal list.
- `tests/integration/postgres-api-request-audit.test.ts`,
  `postgres-worker-audit.test.ts`, `postgres-agent-audit-read.test.ts`, and
  `postgres-repository-transactions.test.ts` cover PostgreSQL request, worker,
  disclosure, grant-revocation, and transaction cases using the
  [PostgreSQL test setup](../testing/postgresql.md). Presence of tests and this
  source trace does not prove a deployment passed.

## Related docs

- [Audit log](../guides/topics/audit-log.md)
- [Namespace IAM policy flow](namespace-iam-policy.md)
- [Controller worker and durable reconciliation](controller-worker.md)
- [Logging flow](common-logging.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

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
