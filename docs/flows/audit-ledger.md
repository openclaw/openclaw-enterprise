---
created: "2026-09-26"
updated: "2026-12-15"
last_updated_session: "authoring-run/c91cd05c-c19b-492d-8413-828b3fdd2403"
---

# Audit ledger flow

## Overview

OCC records control-plane and runtime events in PostgreSQL. Permissions,
claims, approvals and business rules govern work. Independent delivery can
lag or fail. Historical admission records retain their meaning.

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
  Auth -->|Yes| Effect["Perform the business action once"]
  Deny --> Observation["Construct bounded audit observation"]
  Effect --> Observation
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
  Disclose --> Required{"Require disclosure receipt?"}
  Required -->|No| Confirm{"Read commit confirmed?"}
  Confirm -->|Yes| Observation
  Confirm -->|Yes| Result
  Confirm -->|No| Withhold["Withhold evidence"]
  Required -->|Yes| Receipt{"Access row and read commit confirmed?"}
  Receipt -->|Yes| Result
  Receipt -->|No| Withhold
  Disclose -->|Read fails| Withhold
  classDef storage fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef operation fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  class Ledger,Buffer storage
  class Request,Effect,Observation,Writer,Retry,Health,Gap,Read,Disclose,Result operation
  class Auth,Grant,Deny,Required,Confirm,Receipt gate
```

## Execution Trace

### 1. The API attempts observations without admitting work through the ledger

`apps/controller/src/index.ts:requestAuditHooks` queues admission and result
observations. HTTP chat queues its own. `createFastifyApp` isolates responses
from failed or stalled sinks. Shutdown waits for handlers and limits queue
draining. Queued events can still be lost.

### 2. State stages mutation observations separately from business rows

`packages/occ/src/state/postgres-state.ts:stageAudit` buffers bounded metadata.
`AuditEventFactory` sanitizes details and rejects invalid actors or scopes.
Rollback discards staged events. Confirmed `COMMIT` releases them to
`BackgroundAuditDelivery`. Delivery failure leaves the mutation intact.

`PostgresPlatformState.execute` drains pending operations before commit.
PostgreSQL may keep running after a client `query_timeout`. Before commit,
even a caught timeout or one detected while draining blocks further SQL,
including `COMMIT` and `ROLLBACK`. State discards the connection and preserves
callback errors. Server cancellation (`57014`) permits reuse after confirmed rollback.

Unconfirmed rollback discards the connection and preserves the original error.
A lost `COMMIT` reply or failed post-commit cleanup leaves the outcome unknown.

On definite failure, `packages/occ/src/controller-transactions.ts:createControllerTransactions`
runs all compensations in reverse, hides callback errors and reports ordinary
failures as unavailable. Uncertain commits or unreadable callback errors leave
outcomes unknown and suppress enclosing compensation. Never replay them automatically.

The [installation Job](local-password-authentication.md) commits one required
`bootstrap` receipt with the grant through `PostgresPlatformState.appendAuditReceipt`.
Insert failure rolls back the grant even with collection off. A lost reply
leaves the outcome unknown. The Job never queues a duplicate.

### 3. An independent writer persists available evidence

`packages/audit/src/background-delivery.ts:BackgroundAuditDelivery` bounds queued
events and bytes. Retries preserve event IDs. It records failures and losses
separately and attempts gap records after recovery. API and Worker each use
a dedicated single-connection pool. `appendAuditRow` checks scope, capacity
and duplicate identity without authorizing the action. Crashes can lose queued
events. Health counts observed losses only. Only single-event gaps for lost or
unconfirmed events may include a validated opaque audit event ID.

`packages/occ/src/audit-capture-observer.ts:AuditCaptureObserver` refreshes
bounded Installation and Namespace snapshots in the background, separately
refreshing recently used Namespaces beyond the startup prefix. Unknown or expired
policies count as unavailable. Runtime sidecars bind an opaque keyed reference
to input and ordinal. The writer rechecks policy versions. Concurrent retries
serialize on the descriptor. Even after policy changes, a matching committed
descriptor completes exact replay without recording new unavailability or loss.
If quota rejection commits without acknowledgment, retry reconciles the
unavailable descriptor and reports content loss once.

### 4. Worker safety depends on work State

`packages/occ/src/state/postgres-work-queue.ts:PostgresWorkQueue` commits claims,
leases, transitions, and necessary revision recovery facts to work tables. It
observes a successful transition through `observeWorkAudit` separately. Claim
and settlement observations share an attempt ID when available. No audit insert
is part of the business statement, and a full ledger cannot keep work queued or
cause an effect to run again. `controller_work_progress` holds the facts
revision recovery needs even when evidence cannot be recorded.

Provisioning starts in the Namespace. Each work transition reads the Agent ID
from the checkpoint for that work ID, Namespace and actor. Once the checkpoint
names an Agent, that Agent’s timeline includes subsequent claims and results.
Earlier Namespace observations keep their original scope.

### 5. Evidence reads retain exact authorization

`apps/controller/src/console/agents/audit.mts:renderAgentAudit` reads one
Agent’s 24-hour window across versions. Each cursor extends the loaded
metadata. `apps/controller/src/console/agents/audit-event.mts:protectedContent`
requests a captured item or linked message only on **View**. Changing events
clears the body. A forbidden read clears the evidence before a retry.

`packages/occ/src/agent-audit-reader.ts:createAgentAuditReader` checks
`read_audit` for metadata and both audit read actions for content. If a grant
is missing, a signed-in human with `read` on that active Agent can also read
the evidence. A matching audit Restriction blocks either path.
`packages/occ/src/state/postgres-state.ts:isHumanAndActiveAgent` checks the
Principal and Agent in the read transaction. OCC repeats authorization after
locking the resource. Deleted Agent reads still require direct audit grants.

OCC releases locks for Gateway I/O, then reauthorizes.
Retention can free IDs. If the selected event or revision changed, OCC withholds
the message without recording disclosure.

`apps/controller/src/composition/control-plane-audit.ts:postgresAgentAuditState`
selects [disclosure delivery](../reference/settings/production.md#control-plane-audit).
By default, the final transaction stages one access observation even for
empty pages. Required receipts use `appendAuditReceipt` directly. Both modes
recheck the session and require confirmed commit before disclosure. Encrypted
cursors bind the session, Agent and window.

For timeline and message reads,
`packages/occ/src/state/postgres-agent-audit.ts:postgresRuntimeEvidenceStore`
loads details by Agent scope and selected event ID in the authorized transaction.
`projectAgentAuditRows` verifies IDs, actions and order, including the extra
pagination row, before projecting public fields. A mismatch withholds the result.
A failed initial link check prevents Gateway contact.

When automatic review evidence conflicts, State records its scoped digest.
Both reads withhold the explanation through expiry and replay. Only an
authorized Agent audit purge removes the digest.

### 6. Runtime producers deliver observations in the background

Kubernetes Compute enables audit conversation access on new Gateway
configurations unless hooks explicitly disable it. Reusing a revision preserves
its original audited ConfigMap. Deploy a new revision for the default. See
`apps/controller/src/drivers/compute/kubernetes/index.ts:gatewayAuditPluginDocument`.

The runtime and OCC share the bounded filter in
`packages/audit/src/protected-content.ts:sanitize`.
The filter checks decoded text for credentials, including Cookie and
Set-Cookie headers and signed links. It finds overlapping matches before
it replaces any text. It uses the same credential names for fields, text
assignments and URL queries. For example, it keeps the field name `API Key`
and replaces its value. It hides a URL with an `access_token` parameter.
If a map key contains a recognized credential or encodes a JSON string,
object or array, the filter omits the entry.

The filter can discard extra text when the byte limit or ambiguous quoting
hides a boundary. OCC checks the runtime output again. If a string starts
with `[REDACTED]`, OCC can treat it as an invalid JSON array and discard
the rest of the string even when it fits.

For recognized attachments it keeps selected display names, media types,
counts and sizes. It drops paths, URLs and payloads, including arrays of
file bytes. Secrets in ordinary prose or unrecognized encodings can survive.
Treat captured content as sensitive.

`deploy/runtime/managed-runtime-audit/sink.mjs:createAuditDelivery` stores signed
metadata observations in the bounded Gateway SQLite spool and retries private
HTTPS delivery. The receiver authenticates revision scope before committing;
its 204 confirms evidence persistence. Gateway capacity tiers still return
retryable failures to evidence producers. Helm rejects a non-empty
`controlPlaneAudit.openShellExporterSecret` before changing workloads. This
rejects network decision export for the bundled Driver because the same Sandbox
ID can span Agent revisions. [Network policy enforcement remains active](../guides/topics/openshell-audit.md).

`hook-observations.ts:observeChannelHook` reports only channel facts supplied by
the public hooks. Telegram `edited_message` and `edited_channel_post` updates
produce an edit observation; an explicit `success: false` produces a failed
send observation. Neither outcome establishes downstream delivery. Protected
content uses the effective capture policy and separate encrypted delivery.
`capture-delivery.ts:createRuntimeCaptureDelivery` retries each content-loss report with an immutable revision-scoped batch ID. `PostgresPlatformState.reportGatewayRuntimeCaptureGap` commits one idempotent gap row before updating independent delivery health; retries cannot count the same batch twice. Partial or unavailable runtime content counts as a loss only on the first committed descriptor, including when queue pressure substitutes an unavailable sidecar. A downgraded runtime replay keeps the original opaque reference so a previously committed capture remains authoritative. Local discards are known losses; an in-flight or retried HTTPS write without an acknowledgement is unconfirmed, even if its receiver may have saved it. Shutdown drains protected and metadata delivery concurrently within a deadline, then reports discarded content without placing text in the gap report.

`transcript-observations.ts:createTranscriptCapture` observes linked committed
user rows only with conversation access. It projects visible text blocks and
approved attachment details, excluding reasoning and unknown fields. It seals
input and reply candidates in a bounded volatile buffer. The active owner keeps
its encrypted question past the generic held-item timeout; forced eviction
reports loss and never extends the item or byte bounds. Terminal linkage must
still be unique before input publication; a reopened run resets settlement. The
recorder emits `agent.message.saved` only after the execution owner confirms
success for the same run. It never reports a saved reply as channel delivery.

### 7. Tool and send owners preserve their actual authority

`deploy/runtime/managed-mcp-policy/index.mjs:mode` checks managed-tool policy and any
required human approval, then invokes the node once. The recorder emits
`agent.tool_attempt.authorized` only at that policy owner; started and completed
remain distinct observations. `tools.ts` keeps the known-duplicate attempt
guard while missing observation scope or failed delivery cannot block a new
call. The public result hook provides a call ID but no native attempt ID, so
`tools.ts:afterToolCall` records `agent.tool_call.result_observed` at call scope.
Late native attempts cannot receive that output. Legacy
`openclaw.runtime.tool_attempt.admitted` records remain readable.

`PreparedRepositoryGitStore` keeps durable Repository broker send receipts and their
business fences. After a confirmed receipt transition it attempts a `repository_send`
observation separately. Evidence failure cannot revoke a permitted receipt or
trigger a second send. Earlier `egress_send` records came from the retired Proxy;
the native Credential Proxy does not issue those receipts.

`apps/controller/src/http/audit-routes.ts:registerAuditRoutes` requires a human session.
`packages/occ/src/agent-audit-reader.ts:createAgentAuditReader` rechecks the session
and Installation administration, serializes retention updates, checks the
version and requires confirmation before shortening retention. Policy and
receipt commit together. Only the matching receipt can use the reserve in
`migrations/0144_audit_metadata_retention.sql:guard_control_plane_audit_append`.

Commit wakes `packages/occ/src/state/postgres-audit-lifecycle.ts:PostgresAuditLifecycle`.
Content expiry, metadata expiry and Agent purge each commit in independent
bounded transactions. Metadata expiry holds the policy through commit, uses
indexed cutoffs and rechecks content protection before deleting rows.
Only idle or progressing batches advance `lastSuccessAt`; deferred work reports
`waiting`, and backed-off purge failures stay `failed` until a later retry succeeds.

`packages/occ/src/state/postgres-audit-policy.ts:postgresAuditPolicy` measures
relation allocation and encrypted usage. The API reports writer headroom,
queue age, losses and cleanup health.

`OpenClawController.getDeletedAgent` and `listDeletedAgents` read deletion
tombstones independently of audit delivery. Discovery requires Namespace read
and filters each row through the current exact `read_audit` decision. The
single lookup checks the same Agent grant and retained denies.

## Debugging and Verification

- Inspect independent `audit.delivery_health` diagnostics and PostgreSQL ledger capacity.
- Check State and claims before retrying. Missing evidence cannot exclude execution.
- Run the PostgreSQL API, worker, and Agent-audit integration files with their dedicated disposable CI fixtures, plus HTTP chat and audit conformance tests.

## Related docs

- [Audit log](../guides/topics/audit-log.md)
- [Agent audit export flow](audit-otlp-export.md)
- [Namespace IAM policy flow](namespace-iam-policy.md)
- [Controller worker and durable reconciliation](controller-worker.md)
- [Logging flow](common-logging.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-15 17:55: Trace Console audit reads, Agent reader access and Restrictions. (authoring-run/c91cd05c-c19b-492d-8413-828b3fdd2403 - 9e2bf9c7e1e160a033d976bd96873933ac678019)
- 2026-12-11 22:00: Trace rollback and compensation. (authoring-run/b6a613e4-5b32-4db2-8934-449af0c00357 - 669aa851cc38b29738ed2e9d8d97fe8fa6b42c80)

- 2026-12-11 21:51: Trace client timeouts. (authoring-run/ce250a91-4dc6-48ca-831a-12d2d3b237db - 669aa851cc38b29738ed2e9d8d97fe8fa6b42c80)

- 2026-12-11 20:59: Move retention to 0144 after the network policy ceiling. (authoring-run/ab7d215b-580a-4ad8-8d9f-c68fc94a2ad2 - da0b16abd34dac85e76c5984358c38190d72bb92)

- 2026-12-11 20:59: Trace timeout cleanup. (authoring-run/246a7108-cb21-48ee-b218-fee44cf51927 - ea469514fad1b7ab9f2dea1af5c51c02c3d45fe0)

- 2026-12-11 19:49: Reconcile rollback with background delivery. (authoring-run/59038139-f226-49a7-a9c8-dc448b597777 - ea469514fad1b7ab9f2dea1af5c51c02c3d45fe0)

- 2026-12-11 07:24: Move retention to 0142 after MCP. (authoring-run/af09cb32-f2d4-4e28-ba74-7bdf6423655b - 80d7dd0c3e8c14dd5bf24691177a91cb0fb8e82e)

- 2026-12-10 23:00: Trace how expiry and signed replay keep conflicting review explanations hidden until Agent purge. (authoring-run/fa0742d0-4d6c-4360-a056-2ecf54cf78c5 - b4809d3d61bf88cfb18208aa78107e63670b1020)

- 2026-12-10: Trace versioned metadata retention, receipt headroom, split expiry and purge transactions, PostgreSQL capacity, and controller cleanup health.
- 2026-12-09 22:40: Link the Agent audit export flow. (authoring-run/4c414e66-bc17-402e-a0d3-557e500f9117 - f2afc07ae4a3cbd04fcfd72519f0e02e991e4585)

- 2026-12-07 09:48: Trace rejection of the retired OpenShell exporter at chart render. (authoring-run/bc127eda-c852-4d63-9f77-f99108e9d526 - e492eb277c369a3dc90ca2202816c3b09f4ed23c)

- 2026-12-07 09:20: Recheck the selected event and revision before disclosure. (authoring-run/f737d204-1254-48a8-97df-7c2560da9728 - dfbf02a135b84d685eac53f857b4b02d5d07066c)

- 2026-12-07 07:36: Trace the shared runtime evidence check before projection and disclosure. (authoring-run/d7f2918e-bc0a-4eb5-b5ef-e67a8dddd0a5 - 34c34bf04c86f15510eeb5079e286eda12d5d01a)

- 2026-12-07 07:19: Trace optional committed disclosure receipts and the final session check. (authoring-run/206cc5bf-d260-4a96-91fd-6a9a6e4e77aa - c67c79197c5626faacff8b3406c2d3ea7bc16636)

- 2026-12-07 07:03: Distinguish the installation Job receipt from queued observations. (authoring-run/9cbb228a-acab-4a28-ad08-a8ddd2ad56bc - d735ffa5f945dc2ce6e5c049e30437c483746ee5)

- 2026-12-07 02:26: Explain credential names and when OCC can omit text after a redaction marker. (authoring-run/acd0bb2a-c66f-410e-a2c3-0b867b34cf80 - 700ad54a8f31db3756d4bf54cbbdbc7b301a9a40)

- 2026-12-07 01:57: Explain how the filter handles overlapping credentials, byte limits and sensitive keys. (authoring-run/087cc9f0-96c4-4e98-aa4b-4366d1b5b549 - 187920d33cf76892fbe683f5e63c4ab1d0806fb6)

- 2026-12-07 01:13: Describe how the accompanying filter handles quoted credentials and attachment arrays. (authoring-run/2eb07838-ea4c-4da6-a624-9b4b0534bff3 - e2ad8f1f7edcb4d6dbb4bf42a24f412040f5bb30)

- 2026-12-07 00:05: Explain conversation access on existing Gateway revisions. (authoring-run/153ce16c-b9c6-48d3-8791-9cadbb0ac8c1 - 021cd4548a5005758edb3e3e757cb3fb02d2b10d)

- 2026-12-07 00:00: Describe the shared capture filter and its limits. (authoring-run/2ca48483-c3b6-4379-8493-d0cb96a1dd10 - 9c43f8868d1d96ba8581ad3651b9747f44cc75e9)

- 2026-12-06 23:52: Trace provisioning scope at the work transition. (authoring-run/b6a74686-be02-492e-8270-a933d36b5a92 - f3e0dc5f6a466d5537930569d6d7acc3bfc9f14e)

- 2026-12-06 09:36: Explain connection reuse after rollback and uncertainty during compensation. (authoring-run/73f464d7-48fb-4ab8-a0aa-a450e50cbebe - c4d0f88ed88932f4c600977b6f7526aba8792fe4)

- 2026-12-06 07:47: Explain when a client query timeout prevents commit and forces connection discard. (authoring-run/ab03c04a-e0d2-4401-a0ee-26eec2b47df9 - 78b25099812fb9e9d5c8823e418f387b41d7a663)

- 2026-12-04 15:21: Trace tombstone discovery and independent storage usage measurements. (authoring-run/01a23d5a-b944-7c70-a8af-5ec3986cf649 - 31ac589e)

- 2026-12-04 14:59: Trace the process-scoped audit health reader. (authoring-run/01a23d5a-b944-7c70-a8af-5ec3986cf649 - 53094509)

- 2026-12-04 14:53: Distinguish local content drops from unconfirmed transport outcomes and avoid counting pressure fallback twice. (authoring-run/01a23d5a-b944-7c70-a8af-5ec3986cf649 - 2574c6fd)

- 2026-12-04 14:35: Trace idempotent runtime gap batches and bounded shutdown reporting. (authoring-run/01a23d5a-b944-7c70-a8af-5ec3986cf649 - 1f687265)

- 2026-12-04 14:24: Retain actively owned questions for long turns under fixed queue bounds. (authoring-run/01a23d5a-b944-7c70-a8af-5ec3986cf649 - 186fd069)

- 2026-12-04 14:20: Reconcile exact runtime HTTPS replay across a policy change. (authoring-run/01a23d5a-b944-7c70-a8af-5ec3986cf649 - 4e7f30e9)

- 2026-12-04 14:12: Fence transcript generations, defer linked input, and project visible content only. (authoring-run/01a23d5a-b944-7c70-a8af-5ec3986cf649 - 414a3237)

- 2026-12-04 14:07: Reconcile content loss after an uncertain writer COMMIT. (authoring-run/01a23d5a-b944-7c70-a8af-5ec3986cf649 - 643191f9)

- 2026-12-04 14:02: Attribute singleton delivery gaps to validated opaque event IDs. (authoring-run/01a23d5a-b944-7c70-a8af-5ec3986cf649 - 3eaab4a8)

- 2026-12-04 13:55: Trace committed user messages and saved assistant replies. (authoring-run/01a23d5a-b944-7c70-a8af-5ec3986cf649 - 8480427c)

- 2026-12-04 13:46: Record unqualified tool output at call scope. (authoring-run/01a23d5a-b944-7c70-a8af-5ec3986cf649 - b7f58ae8)

- 2026-12-04 13:40: Trace verified channel edits and failed sends. (authoring-run/01a23d5a-b944-7c70-a8af-5ec3986cf649 - ed786fa9)

- 2026-12-04 13:34: Trace bounded policy snapshots and committed descriptor replay. (authoring-run/01a23d5a-b944-7c70-a8af-5ec3986cf649 - 2c6107fa)

- 2026-12-04: Preserve the distinction between Repository broker receipts and retired Proxy records. (authoring-run/f14f1bda-ca7b-471f-bd5c-73dc32ff6832 - 645f15fb)

- 2026-12-04 10:30: Trace the PostgreSQL runtime evidence read for pages and linked messages. (authoring-run/19a661a6-7191-4460-9b04-08ac601c7ee0 - 00cd8bbeae5478bd83f457bfc6479e2ea328af3f)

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
