---
rfc: ../rfcs/0039-event-contract-ownership/index.md
---

# Control-plane audit coverage

- **ID:** RFC-0039
- **Delivery status:** In progress
- **Owner:** OCE maintainers
- **Authority:** [RFC-0039 milestones 1–4](../rfcs/0039-event-contract-ownership/index.md)
- **Source baseline:** `cea7d46c6956c59ba9604a710022159930eb5aa4`

## Outcome and scope

When Control Plane audit is enabled, the OpenClaw Control Plane (OCC) saves
records for supported control-plane operations (Milestone 1: API requests,
authentication, resource changes, and durable worker transitions) and runtime
activity (Milestone 2: sessions, turns, and model observations reported by
managed Gateways). Both milestones use the existing `controlPlaneAudit.enabled`
switch and PostgreSQL ledger. Milestone 3 adds tool execution, policy approvals, network decisions, and
receipt-linked send authorization. Milestone 4 revises audit delivery and adds protected content. External export
remains outside this plan.

## Contract and source touchpoints

The [audit flow](../../docs/flows/audit-ledger.md) owns the request, worker,
and disclosure paths. The [audit guide](../../docs/guides/topics/audit-log.md)
identifies the recorded operations and their limits.

The registered operation supplies the audit action or operation ID. OCC
uses verified caller and resource IDs when it has them. It commits required
mutation records with the corresponding state changes. No request or response
body is needed to record an operation's result.

## Implementation

1. Inventory the supported operations in the published API. Check control-plane
   routes that the API registers separately. Record the request result, or
   identify the dedicated recorder that owns the operation.
2. Check authentication and key mutations for transactions that can commit
   before the required record. Check worker paths that register follow-up
   work or finish a resource lifecycle without evidence.
3. Return Agent creation, deployment, and provisioning records through the
   existing Agent audit API. Check exact Agent grants and page authorization.
4. Record the scope and remaining gaps in the audit guide. Keep the request
   evidence, resource evidence, and audit read permissions distinct.

## Verification

| Required outcome                                        | Evidence                                                                                                                                                                |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Each documented HTTP operation has a recorder           | Real Fastify requests saved a result for 150 of 153 operations in PostgreSQL. Separate tests verified the Google and OIDC sign-in callbacks and runtime log disclosure. |
| Required evidence and state changes commit together     | PostgreSQL tests refused an audit write and checked password sessions, service API keys, and worker follow-up jobs. A successful retry saved the change and record.     |
| A reader can find creation and deployment for one Agent | The Agent audit API returned lifecycle records with a direct Agent grant. Tests checked a peer Agent, provisioning handoff, and a failed disclosure.                    |
| An upgrade preserves existing records                   | PostgreSQL 18.6 passed the canonical and Provider migration and restore cases for the lifecycle index.                                                                  |
| Saved OAuth connection cleanup records completion       | The required Keycloak CI lane runs the browser and worker test. The local fixture requires a loopback host entry.                                                       |

The route inventory checks the published HTTP operations. It excludes
arbitrary unmatched URLs. The worker checks durable job and resource changes.
The separate Harness exposure sweep logs its outcome. The Driver can report
the same result after removal, prior absence, or omission of the Sandbox hook.

## Milestone 2

Extend the existing PostgreSQL ledger and Agent audit API to record runtime
sessions, turns, and model observations under the same audit switch. The
[enrollment proposal](../rfcs/0039-event-contract-ownership/runtime-audit-producers.md)
defines the producer scope, delivery rules, and acceptance checks.

1. Extend the PostgreSQL audit ledger, 90 % runtime headroom guard, and Agent
   audit API (including direct PostgreSQL HTTP chat records, confirmed turn
   links, and authorized message disclosure).
2. Register and revoke per-revision Gateway producers and replay verifiers
   during normal revision deployment, stop, and retirement. Changes to
   `controlPlaneAudit.enabled` take effect when Agents deploy or redeploy.
3. Add managed Gateway runtime recorders: embedded OpenClaw and dedicated
   OpenClaw (`openclaw.worker.model`) report sessions, turns, model calls, and
   HTTP attempts (plus saved responses and assistant errors for dedicated
   OpenClaw); dedicated Codex reports sessions, turns, and model responses.
4. Exercise embedded OpenClaw, dedicated OpenClaw, and dedicated Codex across
   revisions through integration and installed workflows, checking Agent audit
   reads, message disclosure, HTTP chat links, and grant revocation on stop.

## Milestone 3

Extend the [Gateway audit plugin](../../deploy/runtime/managed-runtime-audit/)
from Milestone 2. Add tool, policy, approval, and attempt actions to the existing
[Agent audit history](../../docs/guides/topics/agent-runtime-audit.md#tools-approvals-and-policy).
A managed tool can report its request, policy decision, approval request,
approval verdict, attempt admission, start, and result under one `toolCallId`.

1. Define each producer's fields in the [runtime schemas](../../packages/contracts/src/runtime-audit.ts).
   OCC binds each event to the enrolled revision. Include turn identifiers
   when the producer has a trusted scope. Exclude arguments, output, and rationale.
2. Use the stock tool hook for calls it can stop. Require an acknowledgement
   from OCC before the hook releases an identified call. For a managed MCP
   review, the policy plugin checks admission immediately before node invocation.
   Use the Gateway's existing queue for reported results. Record the boundary
   of each observation. Native runtimes can retry internally.
3. Enroll each revision-specific OpenShell Sandbox and authenticate its
   [security exporter](../rfcs/0039-event-contract-ownership/network-audit-producer.md).
   Attribute network policy decisions to the enrolled revision and Sandbox.
4. Commit the send authorization and receipt together for covered repository
   and egress operations. Use the receipt to investigate the external effect.

### Verification

- The managed MCP integration uses both OCE plugins, private HTTPS, PostgreSQL,
  and the authorized reader with a fixture reviewer and node. A lost reply
  produces seven linked rows (`tool_call.requested`, `policy.decided`,
  `approval.requested`, `approval.resolved`, `tool_attempt.admitted`,
  `tool_attempt.started`, and `tool_attempt.completed` ending in `outcome: "unknown"`)
  grouped under one `toolCallId` (`local-` UUID when no verified host run
  identity is present). A denied review or rejected admission prevents the node
  invocation.
- First Agent Smoke checks model-driven tools in embedded OpenClaw and
  dedicated Codex (the two runtimes it deploys; dedicated OpenClaw is covered
  outside First Agent Smoke). Check the attempt ID across hook admission and
  reported completion. A logical command result leaves internal sandbox retries
  unobserved.
- A local Helm deployment enrolled a revision-specific Sandbox and verified an
  `allow` network decision in the authorized Agent audit read. `deny` decisions
  and binding removal on unbind or grant revocation are verified in
  `tests/integration/postgres-agent-audit-sandbox-case.ts`.
- The PostgreSQL `repository_send` receipt test checks rollback on a refused
  audit insert (`tests/integration/postgres-prepared-repository-git-broker.test.ts`).
  The PostgreSQL `egress_send` transaction test checks that a lost commit reply
  preserves the receipt and its authorization on retry
  (`tests/integration/postgres-egress-policy-transaction.test.ts`).

## Milestone 4

Keep the meaning of historical receipts. Commit the bootstrap success record
with the first administrator grants, even with optional collection off.
The frontend ships separately. Most new observations can fail independently of the operation. Strict tool
dispatch still needs a durable receipt. See the
[tool delivery contract](../rfcs/0039-event-contract-ownership/index.md#runtime-tool-audit-delivery).
Turn-only approval reporting and complete provider coverage remain open.

1. Revise RFC-0039 and version the Agent event contract. Use generic `agent.*`
   actions for new activity and retain legacy reader and producer support.
   Distinguish managed policy authorization from central admission and actual
   execution. Keep raw protected content out of metadata.
2. Deliver OCC and runtime evidence through bounded background work with stable
   IDs, limited retries, independent health, and honest gap reporting. Remove
   audit-only API, chat, ordinary mutation and worker gates. Preserve
   permission, approval, claim, receipt, and business-state checks. Move worker
   recovery facts out of the audit ledger into exact work-scoped State before
   removing transactional worker evidence. Never repeat an effect to reconstruct
   evidence.
3. Add opt-in protected content in existing PostgreSQL, off by default, with
   Installation policy and permitted Namespace overrides. Capture all supported
   types together. Enforce credential filtering, size and capacity bounds,
   retention, and exact-resource metadata/content permissions. Store attachment
   details only. Define audit deletion authority separately from Agent deletion.
4. Record actual incoming/outgoing messages, physical model attempts, tool
   arguments/results, and channel observations only at exposed boundaries. Mark
   partial or missing output honestly. Identify upstream gaps by runtime and path.
5. Keep an independent deleted-Agent record with Namespace, deleting actor, time,
   and disposition. Default to retaining audit data. Add scoped lookup, content,
   health, policy, retention, and separately authorized deletion APIs for the later UI.
6. Extend real Agent workflow integration tests through the API, worker, runtime,
   and PostgreSQL. Prove permitted work proceeds with a full/unavailable audit
   writer while denied work stays denied; prove scoped reads, capture on/off,
   expiry/deletion, retry identity, and no repeated user effects. Measure storage
   contention before selecting quota and retention defaults. Unrun proofs keep M4
   incomplete.

Exact size, quota, retention, and installation-default proposals remain pending
review and workload evidence. No export service or customer infrastructure is required.

M4 progress: the backend has a bounded background writer, separately encrypted
PostgreSQL payloads, policy version checks, shared metadata and descriptor capacity,
and bounded expiry. The content filter normalizes bounded serialized JSON before
removing attachment payloads and links. The versioned Agent reader preserves legacy
entries and returns generic event metadata and content descriptors separately when
clients opt into projection v6. Existing clients and live v5 cursors remain on v5
by default. An exact-event content endpoint checks both direct Agent audit grants at read time,
returns `no-store` and uses the same disclosure policy as pages and linked
messages. By default OCC queues access records. Operators can require a committed
receipt before release on all three routes. Real PostgreSQL
tests lock the ledger during permitted and restricted reads and verify recovery.
Installation administrators can save explicit capture bounds and, when permitted,
set a Namespace override while holding read access to that exact Namespace. Policy
changes update the effective version only when settings change and stage the saved
version and settings independently of delivery. A quota-stalled writer yields policy
locks before the administrator deadline; real PostgreSQL tests cover disable during
contention and unchanged-policy replay. OCC attaches the submitted HTTP message list
to the existing chat-admitted observation and the output actually observed by its
completed relay to the existing chat-completed observation, with explicit HTTP
provenance. Neither record proves runtime turn start or channel delivery. A real
PostgreSQL test holds the ledger lock through a successful chat and checks that
recovery delivers each same-event descriptor without repeating the Gateway call.
A bounded startup lookup and periodic refresh keep sparse and long-running relays
warm. Expired or unknown policy is unavailable, and background delivery rechecks
disabled descriptors against authoritative policy. Mixed choices retain their
indexes and carry a partial status; interrupted or unsupported output is unavailable.
Installation administrators can read this controller process's writer health, effective retention, and a separate database storage-status view. Storage reports physical metadata/descriptor relation bytes, configured or default writer budget and headroom, and logical encrypted usage against the capture ceiling; null means unknown or unconfigured. Health does not claim to aggregate other controllers or workers. Metadata remains indefinite by default; changing Installation-wide metadata expiry requires separately defined deletion authority. PostgreSQL relation-size headroom includes metadata and descriptor indexes but can remain exhausted after deletes because physical pages are not automatically shrunk. Deleted-Agent evidence is retained by default, with exact audit denies, new direct
reader grants, discovery directly from durable tombstones with deleting actor/time/disposition, independent deletion jobs, and refusal of pending-purge evidence reads.
When the revision collects tool evidence, Gateway hooks attach sanitized arguments to the signed request and record
unqualified results separately at call scope. Native attempt outcomes retain their
original signed identity; a result hook does not identify an attempt. Their volatile content queues
are encrypted, the SQLite spool contains metadata only, and delivery uses the private
registered HTTPS endpoint. v6 projects those same records as generic activity while
v5 remains unchanged. A synthetic public-hook workflow through real HTTPS and
PostgreSQL proves the outage, scope, filtering, and replay path. Exact runtime resends count partial or unavailable content only on the first committed disposition. Revision-scoped gap batches are idempotent and participate in bounded shutdown. Installed CI at `53094509` passed HTTP retained reads, healthy tool arguments/results and delayed recovery or an exact affected-event gap, embedded OpenClaw and Codex turn-level model content, exact committed transcript IDs after session deletion, and both sides of an offline local Slack exchange. This does not prove dedicated OpenClaw worker content, Telegram edits, failed sends, other providers, physical model requests, or downstream delivery. Permitted Gateway `llm_input` and
`llm_output` hooks now report partial, turn-scoped input and response for embedded
OpenClaw and Codex; the hook payload is not a physical request or retry. Public
channel receive/send hooks report content, available attachment details, explicit
provenance and send success. Outbound turn correlation and dedicated OpenClaw worker
conversation hooks remain unsupported unless upstream attribution is available.
Newly linked committed user rows and matching saved assistant replies are distinct
from model input and channel delivery. Verified Telegram edits and explicit send
failures have separate actions. The [support table](../rfcs/0039-event-contract-ownership/runtime-audit-producers.md#supported-content-boundaries) records path-specific gaps.

A paced synthetic workload at `24ef9706` used six observations per simulated Agent.
For 100 Agents (600 events), measured table and index growth was 0.47 MiB with capture
off and 4.43 MiB with capture on. For 1,000 Agents (6,000 events), it was 4.38 MiB
off and 43.03 MiB on, including 30.43 MiB of encrypted text. All expected rows arrived,
the usage counter matched, and concurrent authenticated Installation reads succeeded.
These were individual local runs with synthetic Agent IDs and a paced queue; they do
not establish live runtime coverage, production performance, or quota defaults.

A repeat at `4e7f30e9` registered 1,000 Agents and paced 6,000 simulated
observations. Table and index growth was 6.34 MiB with capture off and 43.23 MiB
with capture on, including 30.43 MiB of encrypted payload. The measured p95
Installation read rose from 17.5 ms to 21 ms. This was not 1,000 running Agents
and does not measure live model or channel load.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-04: Add tombstone discovery and current storage measurements.
- 2026-12-04: Record installed runtime evidence and process-scoped health and retention views.

- 2026-12-04: Record confirmed runtime loss accounting, idempotent gap batches and bounded shutdown.

- 2026-12-03: Add Milestone 4 asynchronous evidence and protected-content delivery scope.

- 2026-12-03: Align Milestone 3 verification scope with seven linked MCP rows, embedded OpenClaw and dedicated Codex smoke coverage, local Helm `allow` vs integration `deny`/unbind proofs, and `repository_send` rollback evidence.
- 2026-12-02 21:00: Align plan scope and Milestone 2 steps with final delivered M1 and M2 coverage.
- 2026-11-20 12:08: Adapt Milestone 3 to the Gateway plugin in #6397. (authoring-run/fb9d5c95-634f-48b0-b530-57f4e4070cf4 - fdfeb68f18ed3c13a1d6264c1873eedca50ba3a6)
- 2026-11-19 13:59: Add Milestone 3 delivery and verification. (authoring-run/b27b9b49-3582-4508-b240-99f8b49e047d - 0a07df5f47c4f46422e79d3bf1a7127e6c20cc9a)
- 2026-11-18 17:36: Refocus the draft on control-plane audit. (authoring-run/612e8009-6fb8-4bb3-8bca-d93dd03873a9 - cea7d46c6956c59ba9604a710022159930eb5aa4)
