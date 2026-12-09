---
created: "2026-09-26"
updated: "2026-12-09"
last_updated_session: "authoring-run/37417947-a4a1-482b-b3cc-8cc79ce3a24d"
---

# Audit ledger flow

## Overview

OCC records control-plane and runtime observations in PostgreSQL. Permissions,
claims, approvals and business state govern execution. Independent delivery can
lag or lose events. Historical admission records retain their original meaning.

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
  Status["Authorized storage request"] -->|Disabled| Disabled["Report disabled and database usage"]
  Disabled --> Result
  Status -->|Enabled| Archive["Query archive reader"]
  Archive -->|Volume or writer unavailable| ArchiveFailure["Report archive unavailable"]
  Archive -->|Probe succeeds| ArchiveStatus["Report capacity and writer status"]
  ArchiveFailure --> Recheck["Recheck session and Installation grant"]
  ArchiveStatus --> Recheck
  Recheck --> Result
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

### 1. API admission runs independently of audit delivery

`apps/controller/src/index.ts:requestAuditHooks` queues request admission and
selected-result observations. `createFastifyApp` wraps sinks in bounded delivery
so a failed or stalled sink cannot change the selected response. HTTP chat
queues its own admission and terminal observations. Shutdown waits for active
handlers and attempts a bounded delivery drain; `queued` does not mean durable.

### 2. State stages mutation observations separately from business rows

`packages/occ/src/state/postgres-state.ts:stageAudit` snapshots bounded metadata
in memory. Rollback discards staged events. Confirmed COMMIT releases them to
`BackgroundAuditDelivery`. Delivery failure leaves the mutation intact.
Never replay uncertain commits automatically. `AuditEventFactory` sanitizes event details and
rejects invalid actor or scope data.

The [installation Job](local-password-authentication.md) calls
`PostgresPlatformState.appendAuditReceipt` in the grant transaction. If the required
`bootstrap` insert fails, the grant rolls back even with collection off. After a
lost reply, the Job cannot confirm the commit and never queues a duplicate.

### 3. An independent writer persists available evidence

`packages/audit/src/background-delivery.ts:BackgroundAuditDelivery` bounds the queue,
retries evidence by ID, and reports failures independently through a separate pool.
`appendAuditRow` checks scope, capacity and identity. A deliberate post-purge suppression
releases its callback without delivery, loss or retry. Crashes can lose unobserved events.
A singleton gap may name its validated event ID; aggregate gaps cannot.

`packages/occ/src/audit-capture-observer.ts:AuditCaptureObserver` refreshes
bounded Installation and Namespace snapshots in the background. It separately
refreshes recently used Namespaces outside the startup prefix, and treats an
unknown or expired policy as unavailable. The writer rechecks the effective
policy version; a matching committed descriptor completes an exact replay even
if the policy changed after the first commit. If a quota rejection committed but
its acknowledgement was lost, the delivery retry reconciles the unavailable
descriptor and reports that content loss once. Runtime sidecars carry an opaque
keyed reference bound to the exact input and ordinal. On a policy-version
change, the writer checks a committed descriptor before inserting an unavailable
disposition or recording loss; concurrent retries serialize at that descriptor.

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

`packages/occ/src/agent-audit-reader.ts:createAgentAuditReader` checks direct
`read_audit` on the Agent under State/IAM authority. Content also requires
direct `read_audit_content`. OCC releases locks for Gateway I/O, then reauthorizes.
Retention can free IDs. If the selected event or revision changed, OCC withholds
the message without recording disclosure.

`apps/controller/src/composition/control-plane-audit.ts:postgresAgentAuditState`
selects [disclosure delivery](../reference/settings/production.md#control-plane-audit).
By default the final transaction stages one access observation, including for
an empty page. When a receipt is required, it inserts that same metadata
directly with `appendAuditReceipt` and skips the queue. A failed insert withholds
the response. In both modes OCC checks the session again and waits for confirmed
commit before returning data. Cursors remain encrypted and scoped to session,
Agent and window.

For both the timeline and a linked message, PostgreSQL selects eligible events
in the authorized transaction. `packages/occ/src/state/postgres-agent-audit.ts:postgresRuntimeEvidenceStore`
reads the selected runtime details from those same rows by Agent scope and event ID.
`projectAgentAuditRows` checks that each result matches the selected ID and action
in order, including the extra row used for pagination, then projects the public fields.
A failed check withholds the result. If the initial link check fails, OCC does not contact the Gateway.

### 6. Runtime producers deliver observations in the background

Kubernetes Compute enables conversation access for the audit plugin on new
Gateway configurations unless the submitted hooks explicitly disable it.
When preparing the same revision again, Compute also accepts the exact audited
ConfigMap it rendered before adding that default. It leaves those bytes intact.
Deploy a new revision to pick up the default. See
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

Installation status requires a human session and `administer`. Health is independent
of ledger writes. Deleted-Agent discovery requires Namespace read and exact `read_audit`,
respects retained denies and returns no content.

### 8. Archive status does not gate Agent work

`audit-archive.yaml` probes the opt-in StatefulSet's reader over TCP independently of writer health. The reader mounts storage read-only. `archive-storage.mjs` closes the listener on termination. On start, `removeArchiveScratch` reaps scratch. `packages/occ/src/state/audit-archive-storage.ts:createArchiveWriter` publishes synced files without replacement. [Publication](audit-archive.md) runs in the writer container and keeps cleanup during pauses; its PostgreSQL advisory lock keeps a single writer. `fetchArchiveStatus` validates capacity and timestamps, preserving progress across local faults. `handleAuditPolicyOperation` rechecks authority after status I/O.

## Debugging and Verification

- Inspect `audit.delivery_health`, PostgreSQL capacity and archive status.
- Check business State and claims before retrying. Missing evidence cannot rule out execution.
- Run disposable PostgreSQL, HTTP and audit conformance fixtures.

## Related docs

- [Audit log](../guides/topics/audit-log.md)
- [Namespace IAM policy flow](namespace-iam-policy.md)
- [Controller worker and durable reconciliation](controller-worker.md)
- [Logging flow](common-logging.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-09 20:27: Keep the publishing writer and the reader in one Pod.

- 2026-12-09 10:02: Preserve reader readiness during publication. (authoring-run/37417947-a4a1-482b-b3cc-8cc79ce3a24d - 8328e85020494cb32cfd2e89ebe6a6aca37eb5f1)

- 2026-12-09 09:59: Combine readiness and monitoring. (authoring-run/37417947-a4a1-482b-b3cc-8cc79ce3a24d - b5973ef1026f9e8dcde4ef1844c7a35f90a67832)

- 2026-12-09 08:59: Trace reader readiness and shutdown. (authoring-run/c280248b-7a97-4bd8-ad29-1ada31efa71d - 8bf214528544d2e0a575b6fa7bfcfccb607db74d)

- 2026-12-08 20:35: Trace isolated publication. (authoring-run/9401be9c-50d0-4a53-b2ea-52a3cb996f27 - c05a8f4479ee69af722f805d021c0239050afc31)

- 2026-12-08 20:27: Trace opt-in archive monitoring. (authoring-run/9e46f731-06c7-47e0-9064-468dee84af41 - 7e45c4144fd697c5cba5998668ca8af991b934bd)

- 2026-12-08 20:04: Trace the opt-in StatefulSet and volume identity. (authoring-run/814f7680-dc71-475f-9ebd-62c0bfae5007 - 2d0f55d9a24ec524ca37f9a122fdc23164f1904b)

- 2026-12-08 15:56: Identify the archive writer source. (authoring-run/a410938a-a4f9-4586-a39c-5bc78c430935 - fec61fe88f4812e562be58a1c35dcd97e8d452f1)

- 2026-12-08 14:56: Clarify monitoring preference parsing. (authoring-run/b64c40f7-caa4-4660-a71f-b680b2a9dfc8 - 776530650a1e94ca3c68ff1085cb5f420a3aae62)

- 2026-12-08 14:46: Trace suppression, negotiated monitoring and archive validation. (authoring-run/d4700ac2-c227-403e-8624-118f7ff34a5e - 559fd880392f7afc15cd49fc0a45eb647feb6cef)
- 2026-12-08 12:20: Link publication handoff. (authoring-run/178c0be8-58ad-45eb-ab1f-3f87553fe7ef - f82e6dddb57f12b489c60c972b4db77c451c76ab)

- 2026-12-08 12:05: Integrate archive Job safety with monitoring and status compatibility. (authoring-run/afef62d4-fb41-4e9e-8627-62c969f4dec1 - 631a86932dd8987f59a6d5f975d3c1cd93d88f7c)

- 2026-12-08 12:09: Preserve retained identity and recover writer locks. (authoring-run/6bc1f6a8-04f9-43f4-b820-96e0f67fdcc8 - e94a6424fec7e8699a69cda231e428921fa36a6f)

- 2026-12-08 11:53: Separate archive readiness and publish immutable files atomically. (authoring-run/becb3b6a-cbe6-4bb6-8dc5-e62dbf78768a - 6c6704ae30c21dcdff3d6a1b1ad7b0300a2dd9ec)

- 2026-12-08 11:51: Preserve status and backlog accuracy across upgrades and retries. (authoring-run/5b278c36-14c7-460c-a428-08faefee6040 - 32c7228690c0ee93246bcf02aab8f3dcca819fd9)

- 2026-12-08 11:39: Trace database, delivery, capacity sampling, and bounded archive progress status. (authoring-run/ccf144e8-ce7a-40c4-9e5d-9265cd4dc303 - 0f7a316c008891e724bbd2519fbb706eff1862c1)

- 2026-12-08 11:29: Trace isolated archive storage and on-demand status. (authoring-run/f8525417-f12f-45dd-b2fc-230ee67dd9e1 - 68f0a7c9894ed50cbd3931d362c4b3ac01f175a7)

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
