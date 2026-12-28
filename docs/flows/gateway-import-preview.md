---
created: "2026-12-28"
updated: "2026-12-28"
last_updated_session: authoring-run/cb64bdd6-9979-4605-9015-f65eb67ed117
---

# Gateway import preview flow

## Overview

An operator submits a backup to review it before provisioning. OCC streams it
only after the selected Compute Driver accepts the exact destination. The response
contains private workspace metadata, never file contents. Neither preview route
creates an Agent or starts the Gateway.

## Entry Points

- `packages/contracts/src/api/routes.ts:createGatewayImportPreview` and `getGatewayImportPreview` define the authenticated Namespace routes.
- `apps/controller/src/http/gateway-import.ts:registerGatewayImportParser` exposes an unread gzip stream to the POST handler only.
- The selected PostgreSQL Installation, Namespace, Compute and Sandbox must be ready. The original actor needs Agent and Configuration create and exact Source operate access.

## Flow

```mermaid
graph TD
  POST["Owner submits target and gzip stream"] --> Authorization["Check Namespace, IAM, Source and native target"]
  Authorization --> Reserve["Compute verifies placement, capacity and protected custody"]
  Reserve -->|Unavailable| Refuse["Refuse before consuming archive bytes"]
  Reserve -->|Ready| Stream["Count and hash one upload into protected staging"]
  Stream --> Verify["Compute verifies evidence; OCC rechecks authority and pins"]
  Verify -->|Confirmed| Freeze["Save nonsecret preview and audit event"]
  Verify -->|Failed| Discard["Compute discards staging and retries cleanup"]
  Freeze --> Result["Return owner-only review data"]
  GET["Original owner requests preview"] --> Read["Reauthorize; compare stored and private evidence"]
  Read -->|Unused and unchanged| Result
```

## Execution Trace

### 1. Authorize and reserve

`packages/occ/src/gateway-import-producer.ts:authorizeTarget` holds the caller's
session authority, checks both create grants and locks the ready Source in its
Namespace. It checks the Source preset, selected model, available name and
Dedicated OpenClaw topology. Configuration and Compute use ordinary provisioning
validators. Compute must register cleanup before creating a reservation and
return its exact owner, protected capacity, immutable image and two deadlines.

### 2. Stream, verify and freeze

`packages/occ/src/gateway-import-producer.ts:createGatewayImportPreview` checks
the byte quota even without Content-Length, and passes the original bytes with
backpressure and cancellation. No database transaction surrounds the upload.
Only the first protected pull sends the CLI its reserved 103 acceptance signal.
Compute reauthorizes protected processing through OCC. OCC compares its stream
digest with Compute's archive digest and recomputes the private inventory digest.
It validates `sourceReview` before returning Compute's commitment and exclusion
counts. Table names, source values and the underlying history stay private.
Only allowed preferences can enter the destination Configuration.

The final transaction rechecks the original binding and saves the preview and
audit event through `packages/occ/src/state/postgres-provisioning.ts:insertGatewayImportPreview`.
It contains no paths, options or source contents. Failure or cancellation requests
discard. Compute must retry unresolved cleanup independently after a crash.

### 3. Read or refuse without changing custody

`packages/occ/src/gateway-import-producer.ts:getGatewayImportPreview` finds the
unused preview by Installation, Namespace, actor and preview ID. It reauthorizes
the frozen Source, reads immutable evidence from the selected Compute Driver,
and rechecks the preview, expiry and binding before disclosure. Compute owns
the immutable omission evidence; PostgreSQL does not store the review or its
source data. GET does not renew the reservation. [Provisioning](agent-provisioning.md) owns later Apply.

## Debugging and Verification

- A refusal before any bytes can mean that Compute lacks protected custody or the selected Sandbox cannot support the target. Changing the archive does not fix placement.
- `tests/integration/kubernetes-compute-provisioning-api-case.ts` sends only request headers and waits for stock staging refusal. `tests/integration/postgres-agent-provisioning-member.test.ts` checks denial of another member's Source.
- These cases do not prove encrypted storage, conversion, key destruction, a successful preview or first start. Those require a qualified provider and a real backup.

## Related docs

- [Gateway import wire and Compute contract](../reference/agents/gateway-import-preview.md)
- [Agent provisioning](agent-provisioning.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-28 18:25: Trace the owner-only omission summary on the admission base. (authoring-run/cb64bdd6-9979-4605-9015-f65eb67ed117 - 3c40a2b803)

- 2026-12-28 07:44: Signal protected acceptance before upload and constrain public report guidance (authoring-run/1dbe9955-a82d-4e48-806b-5cd028538be9 - ec848660cfbd4381b9d28ac89bb7da8c43314289)

- 2026-12-28 07:28: Trace the authorized streamed preview and owner read before provisioning. (authoring-run/99ceb3a2-3b33-479a-84cc-b244b066efa2 - ba56f6b305)
