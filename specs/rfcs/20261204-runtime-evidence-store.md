---
status: Proposed
implementation_status: Not implemented
author: freeqaz-openai
---

# Proposal: Read runtime evidence through a swappable store

- **ID:** RFC-20261204-runtime-evidence-store
- **Created:** 2026-12-04
- **Last updated:** 2026-12-06

## Summary

When an administrator opens a chat from an Agent’s timeline, OCE uses an audit event to find the message. Today both reads get the event from PostgreSQL. Let them read selected runtime events from a local Parquet file through the same interface. OCC still decides what the administrator may see. The Gateway still supplies the message itself.

Start with the existing PostgreSQL reader. A second implementation should serve the same timeline and links without changing an API, granting a browser file access, or putting an object store on the tool execution path.

## Proposal

Put the store where the [timeline and linked-message selectors](../../packages/occ/src/state/postgres-agent-audit.ts) feed runtime details into their shared projector. Export it through the owning package’s top-level entry point.

```ts
type AgentScope = Readonly<{
  installationId: string;
  namespaceId: string;
  agentId: string;
}>;

type RuntimeEvidence = Readonly<Pick<AuditEvent, "id" | "action" | "details">>;

interface RuntimeEvidenceStore {
  read(scope: AgentScope, eventIds: readonly string[]): Promise<readonly RuntimeEvidence[]>;
}
```

State supplies the authorized scope and ordered event IDs. Return one record per ID, in order. An empty request is valid. Refuse missing, duplicate, unexpected or mismatched records. Keep storage details private to the adapter.

**PostgreSQL.** Use the runtime rows the two selectors already read, or one scoped query in the same transaction. Keep pagination, lookahead, correlation across the time window, field filtering and link eligibility in their current owners. The other timeline sources stay in SQL.

**Local Parquet.** An operator publishes a bounded set of committed events for one Agent to a private volume on single-node k3d. Write a Zstandard-compressed Parquet file before publishing its index. The file holds event metadata. Chat text stays in the Gateway. Verify the bytes and membership, then atomically bind the scope, event IDs and digests in SQL. Identify the batch so the operator can check whether an interrupted publish committed.

Only the publisher writes the volume. The reader verifies the segment and selected records against their expected scope, IDs and digests. Unpublished files are invisible. If a bound record is missing, corrupt, mismatched or retired, refuse the affected read without exposing data or storage details. Never fall back to its SQL copy. Rows never published still come from SQL.

**Rollout and rollback.** Every reader of the database must enforce publication bindings before an operator publishes the first batch. Stopping publication leaves existing bindings in force. If file reads are disabled or the mount is unavailable, readers must refuse bound reads. While any binding remains, even for a retired batch, never roll back to a reader that ignores bindings. It could disclose the retained SQL copy.

### Disclosure and linked chat

For a file-backed read, the [audit reader](../../packages/occ/src/agent-audit-reader.ts) selects the page or link under session authority. Release the State transaction and the session queue before file I/O. A logout or permission change must be able to finish during that read.

Reauthorize and repeat the selection with the same window and cursor, including lookahead, retention, link eligibility and file bindings. Check the ordered IDs and digests and use current enrichment. Coordinate publication and policy changes with this final check. If the selection changed, discard the result and retry within a bound or refuse. Preserve the existing disclosure requirement, including for empty pages.

For linked chat, the [HTTP route](../../apps/controller/src/http/agent-audit.ts) checks the session, both direct grants, the exact link, its binding and the running revision before contacting the Gateway. After the Gateway replies, OCC must repeat these checks, verify that the message matches the link and commit disclosure before releasing the message.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  flowchart:
    curve: linear
    nodeSpacing: 20
    rankSpacing: 24
---
flowchart TB
  S["<b>Select link</b><br/>State transaction"] -.-> F["<b>Read evidence</b><br/>Outside locks"]
  F -.-> A["<b>Recheck authority</b><br/>Fresh transaction"]
  A -.-> G["<b>Fetch message</b><br/>Gateway outside locks"]
  G -.-> R["<b>Recheck and release</b><br/>Confirmed disclosure commit"]
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#344054,stroke-width:1px,stroke-dasharray:4 4
  class S,F,A,G,R pending
```

## Interface changes

### APIs

No public HTTP changes. Add the supported local publication command.

### IAM

No changes. Reuse session authority and direct `read_audit` and `read_audit_content` grants.

### Database entities

Add SQL publication bindings for membership, integrity and retirement. Retain audit rows and operational tables.

### Driver contracts

Add `RuntimeEvidenceStore` and composition selection for PostgreSQL and opt-in local adapters. Keep ingestion and Compute unchanged. The SQL-only read stays inside its original transaction.

## Simplifications

Keeping every read in PostgreSQL avoids a publisher and a volume, but leaves no way to move event payloads independently of query and access policy. Sharing the existing selectors and projector keeps both backends on the same access path.

## Acceptance Criteria

- **AC-1 — Read from the file.** In First Agent Smoke, run two embedded Agent turns and publish selected events. Restart the reader. Compare a fixed time window. A signed-in investigator must see the same timeline and open the exact earlier message. Remove or corrupt the segment while the SQL rows still exist. Both affected reads must fail before disclosure or Gateway contact. An unbound SQL read still works. Restoring the verified bytes restores access.
  - In the [PostgreSQL integration case](https://github.com/openclaw/openclaw-enterprise/blob/8041074030dbbd7d2e54a7c7edff1fe457f7bf36/tests/integration/postgres-agent-audit-parquet-case.ts#L124-L131), disable the reader’s mount after publication. The bound link lookup must fail even with the SQL row intact.
- **AC-2 — Revoke access during a read.** In the [PostgreSQL integration test](../../tests/integration/postgres-agent-audit-read.test.ts), pause file I/O. Complete a logout or revoke the grant, then resume. The reader must withhold the result and make no new Gateway request. Repeat with a change that invalidates the link or binding. Keep an authorized control.
  - Also let a valid message request reach the Gateway. [Retire the batch](https://github.com/openclaw/openclaw-enterprise/blob/8041074030dbbd7d2e54a7c7edff1fe457f7bf36/tests/integration/postgres-agent-audit-parquet-case.ts#L259-L275), then let the Gateway return the message successfully. OCC must [withhold the data and commit no successful disclosure](https://github.com/openclaw/openclaw-enterprise/blob/8041074030dbbd7d2e54a7c7edff1fe457f7bf36/tests/integration/postgres-agent-audit-parquet-case.ts#L117-L122).

## Delivery and limits

On `main`, both selectors still read PostgreSQL directly. [The shared reader](https://github.com/openclaw/openclaw-enterprise/pull/8163) and [the local Parquet adapter](https://github.com/openclaw/openclaw-enterprise/pull/8167) are under review. Keep Parquet disabled by default.

The [First Agent Smoke run](https://github.com/openclaw/openclaw-enterprise/actions/runs/47329497347/job/145029687196) at `80410740` verified both reads after a reader restart in a single-node k3d installation. Removing the segment blocked both bound reads while an unbound SQL read succeeded. Both bound reads succeeded again when the test restored the file.

This first version keeps the SQL copies and existing write rate. Batching writes, reclaiming SQL space, retaining transcripts, and adding S3 or a warehouse are separate decisions.
