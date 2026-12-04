---
status: Proposed
implementation_status: Not implemented
author: kevinlin-openai
---

# Proposal: Shared event contract and ownership

- **ID:** RFC-0039
- **Created:** 2026-11-06
- **Last updated:** 2026-12-04
- **RFC PR:** [#4974](https://github.com/openclaw/openclaw-enterprise/pull/4974)
- **Related:** [Platform audit](../0013-platform-audit/index.md), [production observability](../0012-production-observability.md), [platform design](../../../docs/design.md#implementation-status).
- **Plan:** [Control-plane audit coverage](../../plans/0039-event-contract-ownership.md)

## Summary

Extend OpenClaw Enterprise's (OCE) existing `AuditEvent` to record required
control-plane and Agent activity. Keep diagnostic logs separate, persist event
metadata through State in PostgreSQL, and reference optional protected content.
This decision defines event ownership. The Milestone 4 revision changes delivery
guarantees for new operations and adds optional content capture. It does not
claim that every runtime exposes each observation.

## Motivation

An operator needs to follow an API request or channel message through an Agent
turn, tool call, policy decision and result. Today, the
[OpenClaw Control Plane (OCC) audit ledger](../../../docs/flows/audit-ledger.md)
records selected administrative facts. The
[Collector](../../../deploy/logging/collector.yaml) exports selected diagnostics
and excludes conversation content. Neither supplies complete execution history.

Use the existing audit foundation instead of introducing another universal event
model. This retains the useful separation between operational diagnostics,
activity evidence and content found in Google audit/tracing and ChatGPT
compliance APIs, without copying their infrastructure or schemas.

## Proposal

### 1. Separate logs from required events

Diagnostic logs explain component behavior. Their level, sampling and external
backend remain configurable. Required event types cannot be disabled by log level
or sampled away. Most observations are best effort and may be missing.
[Strict tool dispatch](#runtime-tool-audit-delivery) requires a durable receipt.
Keep the Collector's content filters.

The event's registered `kind` and `action` determine its schema, producer,
required fields and access policy. Producers cannot choose whether a required
record counts as audit evidence. `packages/contracts` owns these definitions;
`packages/audit` owns construction and sanitization. No catalog service is needed.

### 2. Extend the current event contract

Preserve the names and meanings in
[`AuditEvent`](../../../packages/contracts/src/index.ts): `id`, `occurredAt`,
scope, actor, `kind`, `action`, `resource` and `outcome`. Extend its trusted source
identity, add optional typed execution context and content references, and give
`details` an action-specific schema. [Appendix A](event-fields.md) defines the
fields and explains what stays outside the common record.

Use action names to distinguish lifecycle observations. A successful
`turn.started` means the turn started, not that it completed. Add outcome or kind
values only where required by an implemented event family; define their meaning
before enabling its producer. Missing completion is unknown, never success.

| Required facts                                                                                       | Authoritative producer                                      | First delivery       |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | -------------------- |
| API admission and result, including reads, invalid requests and denials; resource and worker changes | OCC request/operation owner and State                       | M1                   |
| Sessions, turns and model calls                                                                      | Selected Harness at actual execution                        | M2                   |
| Tool attempts and results; policy decisions and approvals                                            | Actual executor; actual enforcement owner                   | M3                   |
| Channel receive/send, acknowledgement, failure, edit and delete                                      | Runtime channel integration                                 | M4                   |
| Evidence access/export and capture-policy changes                                                    | Authorized query/export/configuration owner                 | With that capability |
| Imported records and collection failures                                                             | Provider assertion; adapter for its own collection activity | M6                   |

Each fact has one authoritative record. Link existing repository and egress
receipts rather than creating a competing account of their effects. Correlation
identifies related observations; it does not confer authority. Only an enforcer
can assert its policy result.

#### A reviewer is known, but the tool call is unknown

The Gateway can sometimes verify who decided an approval and which turn
requested it, yet cannot verify the tool call. For example, two tools may
share a worker's turn credential. A call ID in a request cannot tell the
Gateway which tool requested approval.

The Helm chart leaves Control Plane audit off by default; while audit is off,
neither mode emits approval records. When audit is enabled, the Installation
operator chooses `controlPlaneAudit.approvalReporting`. The call column applies
only when [tool collection](#runtime-tool-audit-delivery) is enabled. With
`toolDelivery: none`, omit call-bound approvals in either reporting mode.
Do not relabel a known call as a turn-only decision. Independently eligible
turn-only decisions still follow the last column. The tool must obtain the
same human decision whether or not OCE records it.

| Setting               | When the enforcement owner can verify the call | When it can verify only the turn and the human decision |
| --------------------- | ---------------------------------------------- | ------------------------------------------------------- |
| `call-only` (default) | Record the call decision.                      | Omit the decision.                                      |
| `include-turn`        | Record the same call decision once.            | Record `openclaw.runtime.turn_approval.resolved`.       |

A turn record identifies the session, turn, approval, approval kind and
authenticated reviewer. It contains the winning decision, its original
time and a stable event ID. It has no tool, message, attempt or content
link. It tells the reader who resolved that approval during the turn.
It gives no authority over other calls and says nothing about execution.
Omit it if the session, turn, approval, reviewer or winning settlement is
uncertain. Public progress and caller-supplied IDs cannot fill in missing
evidence.

Bind the setting to the revision at admission. A revision without a saved
choice uses `call-only`, even if the operator later enables `include-turn`.
Reject unknown values and record policy changes. Apply the choice before
queueing. Check it against the original registration on receipt and replay.
Execution, admission and evidence access follow the same rules in both modes.

**Turning audit off.** The listener and the Gateways stop separately. OCC
shows each revision as pending until its auditing Gateway stops or is replaced
without capture and its live grant is withdrawn. OCC surfaces failed
maintenance. Maintenance can interrupt a turn. Before cutoff the old Gateway
can still queue decisions and an in-flight append can commit. After cutoff,
capture and delivery stay off. Disabling audit preserves committed history.
Queued records can survive on the Agent volume, subject to capacity, storage
and retention. The Gateway and queue status report delayed, held or lost
evidence.

**Turning audit back on.** Re-enrollment keeps the revision's saved choice.
Send surviving records only to the original destination. Verify the original
revision, source and signature, including after credential rotation on the
same revision. Keep the body, event ID and time. Held records still require
authorized release. Leave the post-cutoff disabled interval empty. Never repeat
an approval or tool action to reconstruct evidence.

**Enabling turn records.** Upgrade receivers and readers first. Before
enrolling a revision in `include-turn`, require evidence for the selected
Gateway image digest and runtime path. Both the managed runtime producer and
the trusted winning-decision signal must work. If support is missing or
unknown, refuse `include-turn` enrollment without silently falling back to
`call-only`, preserve any currently serving revision and its existing
registration, and leave an unenrolled Agent unregistered. After startup,
check the running Gateway Pod's observed digest against that evidence before
marking the revision ready. If the observed digest does not match, do not
mark the revision ready or silently fall back to `call-only`, and preserve
any currently serving revision and its existing registration. Tell the
operator which revision, image and capability failed and how to deploy a
qualified image or switch the Installation back to `call-only` before
deploying. Retain read and replay support when switching back.

Verify both modes with a duplicated decision, a substituted call ID and a
reader without access. Disable audit with a queued decision, delay or fail
maintenance, confirm the cutoff, then re-enable the same revision under
the opposite default with a new credential. Check the original signature
and the gap in capture. With upgraded receivers, test a retained unsupported
image, a missing trusted signal and a qualified producer through the reader.

### 3. Reuse State and PostgreSQL

State owns durable metadata and protected content in the existing PostgreSQL
deployment. OCC and runtime producers deliver observations in bounded background
queues. Except for the required records in `require_ack`, no audit-only wait,
insert, quota, or failed disclosure record may stop, roll back, or change an
otherwise permitted operation. Authorization, approval,
claim ownership, effect receipts, duplicate-execution prevention, and required
business state remain authoritative and can still refuse work. A database outage
can stop work that needs the database for its own purpose.

This revises the M1–M3 rules for new operations. Historical transactional
records keep their original meaning. In `async` and `require_ack`, the managed MCP policy queues
`agent.tool_attempt.authorized` after it grants permission, including any
required human approval. Use the same attempt ID for authorization, strict
admission when required, start and completion. Only the policy owner can
report authorization. That observation proves neither admission nor execution.
API and chat admission records describe observed authorization or relay admission,
not a durable prerequisite. State changes and evidence no longer commit together.

Worker recovery currently consults reconciliation audit rows to decide whether a
candidate or predecessor still needs cleanup and whether a recovery was already
used. Before decoupling those inserts, State must retain the exact work-scoped
progress needed for recovery as business state, independent of audit capacity.
Backfill current work from verified legacy reconciliation rows. Keep claim tokens,
leases, recovery limits, and cleanup ownership unchanged. The worker can then
deliver its separate audit observation asynchronously.

Authenticate producers and establish exact scope before accepting evidence. Keep
stable event IDs across bounded retries; reject conflicting identity reuse. A
retry may repeat delivery of evidence, never the user effect. Report queue pressure,
writer failures, and known gaps independently of the ledger. After recovery, append
a gap observation with only known times and counts. Volatile queues can lose data
on process failure; do not imply complete coverage.

#### Runtime tool audit delivery

An Installation operator can keep session, turn and model observations without
making every covered tool wait for the control plane. Set
`controlPlaneAudit.toolDelivery` for Gateway and managed MCP tool events.

| Mode | What happens before a permitted tool runs |
| --- | --- |
| `none` | Skip tool audit. Other enabled event families continue. |
| `async` | Try the [bounded local queue](runtime-audit-producers.md#write-and-read-behavior). Dispatch without waiting for a remote receipt, even if the recorder is unavailable or the queue is full. Report missing evidence. |
| `require_ack` | Keep today's gate. Where the Gateway or managed MCP requires a record, OCC must acknowledge it before dispatch. Refuse the call if the receipt is missing. |

In every mode enforce tool policy, human approval, cancellation and native
duplicate-attempt checks. A missing recorder cannot grant permission. Never
change modes on failure. Worker tools that already report asynchronously
acquire no new wait.

Omitting the setting preserves both fresh installs and upgrades. The chart
defaults Control Plane audit off. Without managed runtime collection there is
no tool audit. With it enabled, the default remains `require_ack`. Operators
must opt in to `async`. Reject unknown modes and requests for delivery without
managed runtime collection. Bind the effective mode to the deployed revision.
Both plugins need it even if the recorder fails to start. A restart must not
silently change an existing revision's guarantee.

Keep `tool_attempt.admitted` for a centrally recorded admission. In `async`,
report the request, decision and observed execution stages as they occur.
Replay evidence by its original ID. Never replay the tool. The mode does not select how HTTP chat,
State mutations, disclosure or send receipts deliver their own observations.

Verify an allowed call, a denial and a human approval through the normal
dispatch path with OCC unavailable. Repeat with a missing recorder, a full
queue, cancellation and a duplicate attempt. Check both the invocation count
and the evidence. A lost acknowledgment after a strict admission commits must
still result in zero dispatches. With `none`, check both approval reporting choices. An approved
call runs once with no call record. Only an independently eligible turn-only
decision appears with `include-turn`.

### 4. Protect content separately

One opt-in capture setting covers supported prompts, model responses, tool inputs
and outputs, and channel messages together. Capture defaults off. Installation
policy controls permitted Namespace overrides; record the effective policy version.
Store protected content separately from metadata. Credentials remain excluded,
including from content and free-text metadata. Capture attachment details only;
exclude file bytes and access links.

IAM owns exact-resource metadata, content and export permissions. Administrative
or ordinary Agent access does not implicitly grant conversation access. Queue an observation of authorized disclosure; failure to save that observation
must not deny the permitted read. This RFC does not broaden
RFC-0013's administrative view or supersede its History/access restrictions.

Every storing milestone must define basic retention, capacity, deletion and
access rules before enablement. State owns enforcement. M4 must define bounded retention and capacity, exact-resource
content retrieval, and separately authorized audit deletion. Keep deleted Agent
records by default, including the deleting actor and time, independently of audit
delivery. Do not remove retained evidence early to make room. Operational export, archive and
restore behavior belong to M5. Restoring data must not silently restore access to
deleted or expired content.

## External API sources

Imported records, including OpenAI Compliance records, retain their provider
scope and native identity. They remain provider assertions, not proof that an
OCE action ran. A fetched snapshot is not an invented historical transition.
Map provider actors and conversations to OCE only through verified mappings;
retain unmatched records under separately authorized source scope.

Collection mechanics belong to M5/M6: credentials, API entitlements, pagination,
checkpoints, replay, late arrivals, deduplication and schema mappings. Collectors
must distinguish their own failures from imported activity. Provider-specific
fields do not become requirements for every OCC or runtime event.

## Delivery and verification

M0 is complete when reviewers accept these four decisions and producer
assignments. The separate delivery plan must resolve each producer's exact
schema, permissions, retention, limits and failure proof before enablement.
Acceptance of M0 is not a claim that comprehensive audit exists.

| Milestone | Remaining delivery and proof                                                                                                |
| --------- | --------------------------------------------------------------------------------------------------------------------------- |
| M1        | Complete covered API/worker audit and authorized retrieval; real PostgreSQL commit, denial, abort and failed-append cases.  |
| M2        | Authenticated OpenClaw and Codex activity; real turns, retries, cancellation, restart and duplicate delivery.               |
| M3        | Tool/enforcement evidence; allowed, denied, failed and uncertain effects with receipt correlation.                          |
| M4        | Asynchronous delivery, generic Agent events, observed messages/channels, protected PostgreSQL content, separate permissions and lifecycle.                       |
| M5        | Export and collection framework; outage recovery, retention, deletion, archive/restore and gap reporting.                   |
| M6        | Provider adapters; authorized API collection, late records, interrupted pagination, revocation and verified reconciliation. |

Use the regular Agent workflow for proof: message → turn → policy decision →
tool execution → result → reply. Missing runtime, provider or infrastructure
proof remains an explicit gap. This document changes no runtime behavior.

The [Milestone 2 runtime audit proposal](runtime-audit-producers.md) defines
the proposed Compute Driver behavior for sessions, turns, and model calls.

The [Milestone 3 network proposal](network-audit-producer.md) defines how
the Sandbox Driver registers the source of network decisions. For tool calls,
extend the enrolled runtime's reporting role to cover requests, local policy
decisions, approval requests and resolutions, and attempt admissions and results.
Apply the [selected tool delivery mode](#runtime-tool-audit-delivery) at the
Gateway and managed MCP boundaries.
The managed MCP policy can stop the node invocation after review. A runtime
hook can stop the call at the hook. Label each boundary so a reader can
distinguish permission to proceed from a reported result. The repository and
egress services should link their own receipt when they authorize a send.
Use each service's verified identifiers for correlation.

## Rationale and alternatives

Extending the existing contract reuses its producers, ownership and persistence.
A new universal envelope would add translations before there is a second working
pipeline. Raw Collector export cannot replace scoped event evidence or trusted attribution. Keep specialized fields with the event families that need them and
choose additional infrastructure only after measuring the delivered workload.
