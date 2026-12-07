---
status: Proposed
implementation_status: Partially implemented
author: freeqaz-openai
---

# Proposal: Read runtime evidence through a swappable store

- **ID:** RFC-20261204-runtime-evidence-store
- **Created:** 2026-12-04
- **Last updated:** 2026-12-07

## Summary

An investigator opens an Agent’s timeline and follows a link to an earlier chat. Both lookups now use the same PostgreSQL reader. Let operators publish selected events to local Parquet and keep both reads working. OCC still controls access. The Gateway still supplies the message text.

## Proposal

Use the existing [`RuntimeEvidenceStore`](../../packages/occ/src/ports/agent-audit.ts) for both stores. The [timeline and linked-message selectors](../../packages/occ/src/state/postgres-agent-audit.ts) supply the authorized Installation, Namespace, Agent and ordered event IDs. The store returns each event’s ID, action and details in order. An empty request is valid. Refuse missing, duplicate, unexpected or mismatched records. Keep storage details private to the adapter.

**PostgreSQL.** The reader uses the rows from each selector’s SQL query. Keep pagination, lookahead, correlation across the time window, field filtering and link eligibility in their current owners. The other timeline sources stay in SQL.

**Local Parquet.** An operator publishes a bounded set of committed events for one Agent to a private volume on single-node k3d. Write a Zstandard-compressed Parquet file before publishing its index. The file holds event metadata. Chat text stays in the Gateway. Verify the bytes and membership, then atomically bind the scope, event IDs and digests in SQL. Identify the batch so the operator can check whether an interrupted publish committed.

Only the publisher writes the volume. The reader verifies the segment and selected records against their expected scope, IDs and digests. Unpublished files are invisible. Preserve each published event’s binding. If a required binding or record is missing, corrupt, mismatched or retired, refuse the affected read without exposing data or storage details. Never fall back to its SQL copy. Rows never published still come from SQL.

**Rollout and rollback.** Upgrade every reader of the database before publishing the first batch. Readers must honor existing bindings even if the operator stops publishing or disables the mount. While any binding remains, including a retired one, rolling back to a reader that ignores bindings could expose the SQL copy. Only roll back to a version that enforces them.

### Disclosure and linked chat

Before a file read, the [audit reader](../../packages/occ/src/agent-audit-reader.ts) checks the session and grants, then selects the page or link. Release the State transaction and session queue before file I/O so logout and permission changes can finish.

On return, reauthorize and repeat the selection with the same window and cursor. Include lookahead, retention, link eligibility and bindings for every required event. Check the ordered IDs and digests. Use the current data for related turns and links. If the selection changed, discard the result. Limit retries and refuse the read if the selection keeps changing.

For linked chat, the [HTTP route](../../apps/controller/src/http/agent-audit.ts) checks the session, both direct grants, the exact link, its binding and the running revision before contacting the Gateway. After the Gateway replies, repeat these checks and verify that the message matches the link.

The final State transaction must serialize each read with publication, retirement and policy changes. This includes retained history after Agent deletion. Withhold the result if OCC cannot establish that order.

For integration with [Milestone 4](https://github.com/openclaw/openclaw-enterprise/pull/8104) of [RFC-0039](0039-event-contract-ownership/index.md), this proposal requires one disclosure policy for both stores. The operator selects the mode for the Installation. For each audit page (even an empty one), linked message or saved protected payload, OCC tries to record the requester and the scope of the authorized read. Omit the content.

- **Best effort (default).** If only recording fails, OCC can return the result. The audit history may have a gap.
- **Strict.** Before release, OCC must commit exactly one small access record in the final State transaction that authorizes the read.

Both modes require current authorization, valid evidence and confirmation that the final transaction committed. If confirmation is lost, a record can exist even though OCC withheld the result. Neither mode waits for an external exporter.

This diagram shows the proposed read of a linked message for a published event.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    lineColor: "#788693"
  flowchart:
    curve: linear
    nodeSpacing: 20
    rankSpacing: 24
---
flowchart TB
  S["<b>Select link</b><br/>State transaction"] -.-> F["<b>Read evidence</b><br/>Outside locks"]
  F -.-> A["<b>Recheck authority</b><br/>Fresh transaction"]
  A -.-> G["<b>Fetch message</b><br/>Gateway outside locks"]
  G -.-> R["<b>Recheck and commit</b><br/>Strict requires a record"]
  R -.->|Commit confirmed| D["<b>Return message</b>"]
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#344054,stroke-width:1px,stroke-dasharray:4 4
  class S,F,A,G,R,D pending
```

## Interface changes

### APIs

Keep the same HTTP routes and response shapes. Add the local publication command.

### IAM

No changes. Reuse session authority and direct `read_audit` and `read_audit_content` grants.

### Database entities

Add SQL publication bindings for membership, integrity and retirement. Retain audit rows and operational tables.

### Driver contracts

Select the PostgreSQL or local adapter for `RuntimeEvidenceStore` when composing the platform. Keep ingestion and Compute unchanged. The SQL-only read stays inside its original transaction.

## Simplifications

Keeping every read in PostgreSQL avoids a publisher and a volume, but leaves no way to move event payloads independently of query and access policy. Sharing the existing selectors and projector keeps both backends on the same access path.

## Acceptance Criteria

- **AC-1 — Read from the file.** In First Agent Smoke, run two embedded Agent turns and publish selected events. Restart the reader. Compare a fixed time window. A signed-in investigator must see the same timeline and open the exact earlier message. Remove or corrupt the segment while the SQL rows still exist. Both affected reads must fail before disclosure or Gateway contact. An unbound SQL read still works. Restoring the verified bytes restores access.
  Repeat with the reader’s mount disabled. Bound reads must still fail and unbound reads must still work.
- **AC-2 — Revoke access during a file read.** Pause file I/O. Complete a logout or revoke the grant, then resume. OCC must withhold the result and make no Gateway request. Repeat with a change that invalidates the link or binding. Keep an authorized control.
- **AC-3 — Retire a batch during a Gateway request.** Let an authorized request reach the Gateway. Retire the batch, then return the requested message. OCC must withhold the message and record no successful disclosure.
- **AC-4 — Retire events during a retained read.** After Agent deletion, use a valid grant to read a page of published events. If retirement commits first, withhold the page. If the read commits first, allow that page and refuse the next read of the retired events.
- **AC-5 — Fail only the access record.** Reject disclosure inserts in PostgreSQL. Request pages (including an empty page) and linked messages through each store. Repeat for saved protected payloads in Milestone 4. Best effort must return the authorized results. Strict must withhold them. Restore writes and verify that strict mode waits for exactly one committed record per read.
- **AC-6 — Interrupt the final commit.** Test rollback and loss of the commit reply separately. Neither mode may return data.

Run the [PostgreSQL integration cases](../../tests/integration/postgres-agent-audit-read.test.ts) under both policies. After pending writes finish, verify that OCC recorded no successful disclosure for access denials or invalid evidence.

## Delivery and limits

[The shared PostgreSQL reader](https://github.com/openclaw/openclaw-enterprise/pull/8163) is on `main`. OCC still [commits a disclosure record](../../docs/guides/topics/audit-log.md#read-an-agents-audit-events) before returning a page or linked message. [Local Parquet](https://github.com/openclaw/openclaw-enterprise/pull/8167) is under review. Keep it disabled by default.

[First Agent Smoke](https://github.com/openclaw/openclaw-enterprise/actions/runs/47329497347/job/145029687196) verified restart, file loss and recovery on single-node k3d at `80410740`. The [PostgreSQL cases](https://github.com/openclaw/openclaw-enterprise/blob/8041074030dbbd7d2e54a7c7edff1fe457f7bf36/tests/integration/postgres-agent-audit-parquet-case.ts) exercise disabled reads and changes during disclosure. Both proposed modes still need verification with Milestone 4.

Publication keeps the SQL copies and does not reduce writes to the audit ledger. Batching writes, reclaiming SQL space, retaining transcripts, and adding S3 or a warehouse are separate decisions.
