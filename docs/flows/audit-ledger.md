---
created: "2026-09-26"
updated: "2026-12-03 02:48"
last_updated_session: "/root/resolve_m3_docs"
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
  Linked["Open a linked message"] -->|Both grants| Lookup["Read the saved message"]
  Lookup -->|Recheck access| Disclose["Commit the disclosure"]
  Disclose -->|Confirmed| Text["Return permitted fields"]
  Tool["Covered tool request"] --> ToolGate{"OCC saved admission?"}
  ToolGate -->|Yes| Dispatch["Continue tool checks"]
  ToolGate -->|No| RefuseTool["Refuse this tool"]
  Dispatch -->|Observed result| Gateway
  Supervisor["OpenShell network decision"] -->|Enrolled Sandbox| Ledger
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
   Agent in a PostgreSQL transaction. The linked turn or tool event must match
   `activeRevisionId` with desired state `running` (otherwise
   `revision_unavailable`).
2. Envoy verifies the OCC service key on the [private route](../reference/gateway-routing.md#endpoint-and-route).
   OCC requires `operator.sessions.read`, calls `sessions.resolve` and
   `chat.message.get`, and verifies the message and turn IDs. For a turn, it also
   checks the user role and visible text (max 64 KiB; otherwise
   `message_unavailable`). For a tool, it returns only permitted fields from
   the linked history record. Exceeding four
   concurrent lookups per API process or five seconds returns `503`.
3. OCC repeats step 1 and commits `openclaw.audit.agent.message.read` before
   returning the event and permitted fields with `Cache-Control: no-store`.

### 9. The Gateway records tools and approvals

`deploy/runtime/managed-runtime-audit/tools.ts:createToolAudit`,
`deploy/runtime/managed-runtime-audit/guardian.ts:registerCodexGuardianSubscription`
and `deploy/runtime/managed-runtime-audit/tool-content.ts:createToolContentLinks`

The image copies the plugin directory. Node.js loads these modules directly.
CI checks their types through `tests/tsconfig.json`.

Gateway-run tools need saved admission. Dedicated OpenClaw Sandbox tools are
only observed. Replay cannot release a tool.
Other observations use the queue. Revision, session, turn and `toolCallId`
identify a call. Attempts use `attemptId`. Reviews use `approvalId`. Codex Guardian needs a target item ID. Its `reviewTrigger`
is `unavailable`.

The Gateway stores hashed attempt IDs so it can refuse duplicates after restart.
It prunes IDs older than 30 days. When full, it evicts completed or refused IDs
first, then admitted or started IDs. A duplicate records a `gateway_tool_audit`
denial unless the caller aborted. The original can finish. The Gateway ignores
plugin-tagged starts. Only private decisions record human decisions.
A private decision needs its session ID.

The Gateway reserves a revocation before queuing a reason link. Before sending,
it rechecks the saved decision, drops superseded links and sends revocations first.
An in-flight link can reach OCC before its revocation.
OCC checks links before listing and opening them in
`packages/occ/src/state/postgres-agent-audit.ts:SELECT_LINKED_AUDIT_MESSAGE`.
It checks the message before disclosure.
See [tool audit](../guides/topics/agent-runtime-audit.md#tools-approvals-and-policy).

### 10. OpenShell enrolls a Sandbox for network observations

`apps/controller/src/drivers/sandbox/openshell.ts:OpenShellSandboxDriver` and
`apps/controller/src/http/openshell-runtime-audit.ts:registerOpenShellRuntimeAudit`

The Sandbox Driver enrolls the owned Sandbox ID with the revision's audit grant
and withdraws the binding at cleanup. The supervisor exports supported network
decisions after enforcement. OCC authenticates the exporter and verifies Sandbox
identity and enrollment. It saves the Sandbox ID, decision, and source time
before acknowledging. Past 75 % of the audit limit it answers 503. It logs
refused batches, unenrolled Sandboxes and loss reports.
See [OpenShell audit setup](../guides/topics/openshell-audit.md).

### 11. A receipt owner authorizes a covered send

`packages/occ/src/state/postgres-state.ts:appendReceiptAuthorization` and
`apps/controller/src/drivers/repo/github/access/prepared-repository-git.ts`

OCC appends `repository_send` or `egress_send` authorization inside the
receipt transaction; append failure blocks issuance. The event links the receipt
and verified revision. The receipt owner retains dispatch authority, and
upstream responses establish only what it observed.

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

- 2026-12-03 02:48: Merge landed runtime audit coverage with tool, approval, network, and receipt flows. (/root/resolve_m3_docs - 9d222f11104e8f79bc9a5186bb76d8e114e2b619)
- 2026-12-02 21:00: Trace runtime audit enrollment, embedded/dedicated OpenClaw and Codex reporting, headroom limits, signed replay, HTTP chat turn links, and message disclosure. (authoring-run/9b482bb7-9cf2-48e0-99d5-a644354a3cfe)
- 2026-12-02 11:41: Observe worker Sandbox tools. (authoring-run/18f9354c-9e6b-40d7-9a7d-435d9ca1fca0 - f7363c1fd2f88245587cdc7cd04fa597b958c68e)
- 2026-12-02 09:42: Log lost OpenShell decisions; stop them at 75 %. (authoring-run/18f9354c-9e6b-40d7-9a7d-435d9ca1fca0 - 47026e3212710eed50f37eee707ecd61b761767a)
- 2026-12-02 09:18: Add audit headroom; replace stale grants. (authoring-run/18f9354c-9e6b-40d7-9a7d-435d9ca1fca0 - 087027baf58e1757c33be7c7711c00f11baa0183)
- 2026-12-02 09:10: Trace attempt retention. (authoring-run/18f9354c-9e6b-40d7-9a7d-435d9ca1fca0 - 739e875216d38188ef58f5d84246db11f76353ad)
- 2026-12-02 03:28: Require the session on private decisions. (authoring-run/214562d3-ff66-4116-aa22-2ed5970995a9 - c0046a68005d077c79611d02c2b66d2279af650c)
- 2026-12-01 23:58: Trace duplicate refusals. (authoring-run/f6fa40a7-2d14-47ff-bb6a-01783bc191ba - 1f8054c63316a51251038189da0a312c5402b46f)
- 2026-12-01 15:48: Trace revocation delivery across revisions. (authoring-run/e21079c6-71b3-45b9-9320-73f9fd14701a - 4e2d14d0eff947c1bc3d5035e56306b21e24a632)
- 2026-12-01 15:40: Trace review storage recovery. (authoring-run/12405175-ccc7-45b6-9c1b-ecbe47d28582 - 0e12ed14b7f8309db9f86f54de3b8d03e8f93629)
- 2026-12-01 15:32: Trace pending decisions and ambiguous tool names. (authoring-run/8d4b8ea1-8039-4ed7-be5f-7459ef4cf0ab - 314b6fb966509c606f7df427a78724337d96e191)
- 2026-12-01 15:25: Trace automatic decision replay and conflict delivery. (authoring-run/b3bcf31d-62f8-4a90-869c-2f8a7eebeee8 - c1f816784a330f91a5c4bd952d6903d5816bdfcd)
- 2026-12-01 15:16: Trace saved attempt IDs and conflicting review links. (authoring-run/8bed3008-a654-4a56-bddb-06f55d856a90 - 0ea61465f909a02c6259ecf4249ac2800ae21763)
- 2026-12-01 15:00: Check the source of each review and track native attempts separately. (authoring-run/60a25f70-04d7-49a0-9aaa-614fb4d98796 - e70430f441f67fb09280dcc9d81556d56d47bc8b)
- 2026-11-30 16:46: Trace tool attempts, reviews and protected message reads. (authoring-run/3a649267-81a8-4fea-b8f6-bce4da9adcf0 - 6dcf797b8fdf49bb488aaedd64df9ca7aa1bcb7a)
- 2026-11-30 13:32: Trace dedicated worker model observations. (authoring-run/9b482bb7-9cf2-48e0-99d5-a644354a3cfe - c5adc3e51e8436fd4f8f2ab8afd51169b2941668)
- 2026-11-30 11:23: Preserve request shutdown, HTTP chat, account, and Namespace audit behavior after merging main. (authoring-run/6cb20677-15be-4267-a3d6-ed37259b12c4 - 8f8933d44aa21e0d55f5e1dc0492cf2dd15dd789)
- 2026-11-26 14:32: Trace audit setup in the Codex worker module. (authoring-run/c14b7752-dc1d-449e-9cee-f248859972e8 - bd777b4f20f948a415cc710c0602df2ee9b92c49)
- 2026-11-24 19:56: Trace independent worker maintenance. (authoring-run/c14b7752-dc1d-449e-9cee-f248859972e8 - 08f6125c8a49d2d17d7bc75cfe0016eb78704215)
- 2026-11-24 19:07: Trace HTTP chat projection and confirmed message-link reasons. (authoring-run/c14b7752-dc1d-449e-9cee-f248859972e8 - c2c2c657d183f6a7beec125d1e9b05aab877c161)
- 2026-11-24 17:38: Trace signed replay after revision retirement. (authoring-run/5f4255c4-b1d1-4890-b127-2882657adce0 - 61b5d467d3ed00c9f955ab0d09c73420f332ce78)
- 2026-11-24 17:02: Trace worker responses and model transport failures. (authoring-run/5f4255c4-b1d1-4890-b127-2882657adce0 - 47b6265e9ecbc11ec4d13b4309166836af2bba1d)
- 2026-11-24 16:32: Trace embedded OpenClaw HTTP attempts. (authoring-run/952e24f7-42a2-4586-9b70-95b040806b9e - f3feee183fc2ab1b78e398371df27c41d77d6a3b)
- 2026-11-24 16:06: Trace Codex HTTP attempts through the worker and Gateway. (authoring-run/7db9d106-49fe-478e-be1d-69a8a1709b11 - 3d5608cc7f1cf05a79b460fa3b208ab2560fc567)
- 2026-11-24 15:07: Trace turn records independent of session starts. (authoring-run/03d51d83-3016-48c4-8ca8-f10d451e24eb - 338c8a4102dfd13457c5714ff78f7af3ae5c9ac1)
- 2026-11-24 11:55: Identify the modules that check message access and record queued work. (authoring-run/398ebd74-9254-4f53-9416-263c57eca6f2 - bf3d0ed3a444c0c70768c713d66efee717152b7a)
- 2026-11-24 11:24: Identify the separate API volume for pending HTTP chat records. (authoring-run/b6bdb7b2-6bd6-4074-9551-f936deb0ad23 - 24f84269c9fa2ae3dc49461b071931b1b27a27fa)
- 2026-11-24 10:21: Identify queued HTTP chat records. (authoring-run/e84c6230-3e81-429a-93ee-4459af104384 - de7a98fdbb33b5ed3ac59b2a8ca004b2aeb5f705)
- 2026-11-24 09:37: Trace background delivery of Gateway turn records. (authoring-run/d108b4d9-d114-4611-befc-6fb2787baee3 - 3e0ed219b6022212dbe331dfe48c940e3d24a94e)
- 2026-11-24 01:02: Describe how shutdown waits for request result audits after a disconnect. (authoring-run/57f5eb0a-0165-4fce-afd2-db468006930b - 04dc50d43cda589166b395f130b01b5a60015c20)
- 2026-11-22 10:38: Trace how PostgreSQL binds repository methods for read and write transactions. (authoring-run/11295583-8a4b-4157-9cd9-4c7a768ae999 - b766b8ed991110ad86ce9e44adb59215ddb91293)
- 2026-11-20 16:35: Trace audit setting changes for running Gateways. (authoring-run/2fce19b6-c5f9-489d-862a-df3396f922c2 - fb0f4dc39a9b736919375069d258bab9c7d98b75)
- 2026-11-20 15:15: Trace session creation and the required turn admission write. (authoring-run/2fce19b6-c5f9-489d-862a-df3396f922c2 - e2d6da28746ecc1cc756a226c91bd0e360da2211)
- 2026-11-20 14:01: Trace the saved HTTP message ID from OpenClaw to the turn event. (authoring-run/2fce19b6-c5f9-489d-862a-df3396f922c2 - 097f01174caa0d1db9a7e412efd2558b352a59d2)
- 2026-11-20 11:55: Trace tool audit through the Gateway plugin and preserve saved message disclosure. (authoring-run/9a96fecc-0b87-4c37-ac1c-12e77468762a - b994780c5ab32cd59534cfb77c449dfbe31ef28f)
- 2026-11-19 17:16: Trace how OCC links a turn to a saved chat message and authorizes the text read. (authoring-run/bccca424-a66f-4ab2-ad5a-e639f845a228 - 04dbfef7e367b86ee5b5275fb510c21798b759b5)
- 2026-11-19 14:28: Record runtime observations through the OCE Gateway plugin. (authoring-run/4dfd652a-6550-45c4-b86a-ce9b35ec4705 - f637b353b485f8610c0f58df801eb5feb577f291)
- 2026-11-19 10:04: Trace runtime enrollment, event delivery, and reads. (authoring-run/fe4ad3ff-b579-4d9b-a15e-622a822cd15f - d517d45f0ffdce32b9b7663efe062fc3e8a997bb)
- 2026-11-18 17:35: Trace Agent lifecycle reads and additional control-plane audit sources. (authoring-run/d9552e4e-b5ce-4d02-aa1f-b9e2666a360d - 86265b4ed8e8b22ae3882889d4febccdef1b5f65)
- 2026-11-12 16:19: Trace how composition supplies the Agent audit reader and verifies its IAM Driver. (authoring-run/0262148b-40f3-48c2-a3e1-546feb2e265b - 9912bddae4ac3d94e9f4d22c6283d957a4cf1e9a)
- 2026-11-12 16:19: Explain how Native IAM counts Agent audit grants for account and key management. (authoring-run/09158870-8481-4ef1-9ff0-f1e2d5ae4df9 - 9912bddae4ac3d94e9f4d22c6283d957a4cf1e9a)
- 2026-11-12 15:31: Trace how a successful Agent read saves the verified Agent and Namespace IDs. (authoring-run/bb7f16b1-d73b-4957-b5bb-212692e7ada9 - 8658496ea654b960bebabca40d18c7d71994db50)
- 2026-11-12 14:30: Document the covered request rejection path and audit-write failure response. (authoring-run/184ad244-ddb9-4dc2-b9ff-1d35f57fb8e0 - 8658496ea654b960bebabca40d18c7d71994db50)
- 2026-11-12 14:04: Document request admission and results and the atomic queue claim audit. (authoring-run/2e85d711-50c8-4e66-aa55-842b05f80ba9 - 8658496ea654b960bebabca40d18c7d71994db50)
- 2026-09-28 11:15: Document observed client errors in the transaction owner alongside the accompanying source correction. (authoring-run/48243369-59ed-41da-bc9e-21f627f7e6a2 - eb25ab1e4105defd4b6bbb19ef28570863d8df63)
- 2026-09-26 02:55: Clarify that the initial flow inspection included the uncommitted audit decoder fix from 7966519007124bdf77be78324b3c705cf6980199. (authoring-run/48c2199e-221b-4f32-9f69-2d21e68712ba - a501f64abbd1a5821b6c8f0da7f9466195f7dc6d)
- 2026-09-26 02:38: Prepare the public audit ledger flow from the reviewed source and local draft. (authoring-run/b9f3fb59-fdac-4727-9071-61a19b7d940a - 3b58323f762f5742e8b44be3e269af0696ed7cde)
