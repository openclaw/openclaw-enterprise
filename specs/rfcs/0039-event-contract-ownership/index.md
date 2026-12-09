---
status: Proposed
implementation_status: Partially implemented
author: kevinlin-openai
---

# Proposal: Shared event contract and ownership

- **ID:** RFC-0039
- **Created:** 2026-11-06
- **Last updated:** 2026-12-08
- **RFC PR:** [#4974](https://github.com/openclaw/openclaw-enterprise/pull/4974)
- **Related:** [Platform audit](../0013-platform-audit/index.md), [production observability](../0012-production-observability.md), [platform design](../../../docs/design.md#implementation-status).
- **Implementation:** [Milestone 4](https://github.com/openclaw/openclaw-enterprise/pull/8104) covers [background delivery and protected content](../../../docs/flows/audit-ledger.md). M5 adds isolated storage, monitoring and [opt-in Parquet publication](../../../docs/flows/audit-archive.md) of audit metadata. PostgreSQL retains originals and serves API reads. The writer replaces segments affected by expiry or purge. Archive recovery, export and collection remain unimplemented. Turn-only approval reporting remains proposed.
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

Keep diagnostics, activity evidence and content separate in the existing event model.

## Proposal

### 1. Separate logs from required events

Diagnostic logs explain component behavior. Their level, sampling and external
backend remain configurable. Log levels and sampling cannot disable required
events. Most observations use best-effort delivery and can be lost.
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
operator chooses `controlPlaneAudit.approvalReporting`.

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
queues. A failed background write cannot change an otherwise permitted operation. Authorization, approval,
claim ownership, effect receipts, duplicate-execution prevention, and required
business state remain authoritative and can still refuse work. A database outage
can stop work that needs the database for its own purpose.

The installation Job must commit one bootstrap success event with the first
administrator grants, initial Namespace and queued work, even when optional
audit collection is off. This preserves the grant record if the Job loses the
commit reply. A lock, quota or write failure can prevent installation.
Preserve any earlier authentication writes for [reconciliation](../../../docs/reference/authentication/service-api-keys.md#recover-an-incomplete-bootstrap).
Metadata retention applies.

This revises the M1–M3 rules for new operations. Historical transactional
records and `openclaw.runtime.tool_attempt.admitted` retain their original,
stronger meaning. New tool permission observations use
`agent.tool_attempt.authorized`; they do not assert durable admission or execution.
API and chat admission records describe observed authorization or relay admission,
not a durable prerequisite. An OCC HTTP submission is an observation at the relay,
not proof that a runtime turn started. Output observed by a completed relay is not
proof of downstream delivery. Attach protected relay content to those existing
observations with explicit provenance.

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

Use authenticated HTTPS and encrypted volatile buffers for [runtime content](runtime-audit-producers.md#milestone-4-protected-runtime-observations).

### 4. Protect content separately

One opt-in capture setting covers supported prompts, model responses, tool inputs
and outputs, and channel messages together. Capture defaults off. Installation
policy controls permitted Namespace overrides; record the effective policy version.
Changing either policy requires Installation administration, and scoped overrides also
require read access to that exact Namespace.
State must serialize policy changes with content writes, including creation of an
override, and reject queued content whose effective version is no longer current.
A rejected payload leaves metadata with an unavailable content state. A contended
reservation must release policy locks before the administrator's policy deadline;
it may retry evidence, never the originating effect. Repeating unchanged policy
settings preserves their version. Current effective settings live in the policy
tables while changes emit audited policy-update records, and each descriptor
carries the policy version active when it was captured.
Store protected content separately from metadata. Credentials remain excluded,
including from content and free-text metadata. Capture attachment details only;
exclude file bytes and access links, including inside bounded serialized content.

IAM owns exact-resource metadata, content and export permissions. Administrative
and ordinary Agent access confer no conversation access. Resolve content only
under the exact Namespace, Agent and event with both current grants. Do not
cache responses or broaden RFC-0013 History access.

Queue disclosure observations by default. If the operator enables
[`controlPlaneAudit.requireDisclosureReceipt`](../../../docs/reference/settings/production.md#control-plane-audit),
commit one access record in the final authority transaction for each Agent
audit page (even empty), linked message or protected item. Record authorization
without copying content. Withhold data on write failure or uncertain commit.
In either mode reauthorize after Gateway I/O. A receipt cannot prove delivery.

Every storing milestone must define basic retention, capacity, deletion and
access rules before enablement. State owns enforcement. M4 must define bounded retention and capacity, exact-resource
content retrieval, and separately authorized audit deletion. Keep deleted Agent
records by default, including the deleting actor and time, independently of audit
delivery. Do not remove retained evidence early to make room. Operational export, archive and
restore behavior belong to M5. Restoring data must not silently restore access to
deleted or expired content.

After Agent deletion, remove its operational AccessBindings and preserve exact audit denies.
Retained evidence is readable only through a new explicit human grant on the deleted Agent;
archived revision ownership keeps historical revision rows in that exact scope. Purging retained
evidence requires a separate exact `delete_audit` grant and an Installation policy that permits
audit deletion. The request and its policy version are business state, and a bounded background
job removes content, descriptors, and scoped metadata. Pending or late writes cannot restore
purged Agent evidence. Keep the tombstone, deletion job, and independently delivered Installation
observation after purge. The Agent deletion itself must not wait for audit writes or formatting.

Accepting an audit deletion request ends access to the Agent's evidence immediately, including
protected content; the separately authorized job status remains available. Serialize requests for
the same tombstone and return the same durable job on replay. Run expiry and purge independently,
and defer a blocked job so other Agents can progress. For tombstones created by a legacy finalizer
that destroyed revision ownership or exact denies, record `legacy_incomplete` coverage. Backfill
only independently verified ownership and refuse to claim a complete purge while coverage is
incomplete. If an older job had already reported completion, preserve that timestamp separately
and report the job as blocked rather than complete.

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

| Milestone | Remaining delivery and proof                                                                                                               |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| M1        | Complete covered API/worker audit and authorized retrieval; real PostgreSQL commit, denial, abort and failed-append cases.                 |
| M2        | Authenticated OpenClaw and Codex activity; real turns, retries, cancellation, restart and duplicate delivery.                              |
| M3        | Tool/enforcement evidence; allowed, denied, failed and uncertain effects with receipt correlation.                                         |
| M4        | Asynchronous delivery, generic Agent events, observed messages/channels, protected PostgreSQL content, separate permissions and lifecycle. |
| M5        | Export and collection framework; outage recovery, retention, deletion, archive/restore and gap reporting.                                  |
| M6        | Provider adapters; authorized API collection, late records, interrupted pagination, revocation and verified reconciliation.                |

Use the regular Agent workflow for proof: message → turn → policy decision →
tool execution → result → reply. Missing runtime, provider or infrastructure
proof remains an explicit gap. This document changes no runtime behavior.

The [Milestone 2 runtime audit proposal](runtime-audit-producers.md) defines
the proposed Compute Driver behavior for sessions, turns, and model calls.

The [Milestone 3 network proposal](network-audit-producer.md) defines how
the Sandbox Driver registers the source of network decisions. For tool calls,
extend the enrolled runtime's reporting role to cover requests, local policy
decisions, approval requests and resolutions, and attempt admissions and results.
For new calls, report authorization asynchronously wherever the Gateway plugin can
observe the actual permission decision.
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
