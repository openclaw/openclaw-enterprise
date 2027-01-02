---
created: "2026-12-28"
updated: "2026-12-30"
last_updated_session: authoring-run/0c121885-9de1-479a-922d-d429749c21fd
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
  Authorization --> Transport["Can this transport deliver the reserved HTTP 103?"]
  Transport -->|No| Refuse["Refuse before consuming archive bytes"]
  Transport -->|Yes| Destination["Does the destination support protected import?"]
  Destination -->|Unsupported| Refuse
  Destination -->|Supported| Reserve["Compute verifies placement, capacity and protected custody"]
  Reserve -->|Unavailable| Refuse
  Reserve -->|Ready| Stream["Count and hash one upload into protected staging"]
  Stream --> Verify["Compute verifies evidence; OCC rechecks authority and pins"]
  Verify -->|Confirmed| Freeze["Save preview pins and stage the success audit"]
  Verify -->|Failed| Discard["Compute discards staging and retries cleanup"]
  Freeze -->|Definite rollback| Discard
  Freeze -->|Commit outcome unknown| Retain["Report uncertainty; leave staging under Compute custody"]
  Freeze -->|Commit acknowledged| Result["Return owner-only review data"]
  GET["Original owner requests preview"] --> Read["Reauthorize; compare stored and private evidence"]
  Read -->|Unused and unchanged| Result
```

## Execution Trace

### 1. Authorize and reserve

`apps/controller/src/index.ts:createFastifyApp` rejects a declared length above
the selected HTTP limit with `413` before route admission, without reading the
archive. This route uses the explicit application limit or defaults to 64 MiB
of compressed data. The Fetch adapter uses the operation Fastify matched to leave
the preview body unread, including when the URL contains percent-encoded characters.

`packages/occ/src/gateway-import-producer.ts:authorizeTarget` holds the caller's
session authority, checks both create grants and locks the ready Source in its
Namespace. It checks the Source preset, selected model, available name and
Dedicated OpenClaw topology. Configuration and Compute use ordinary provisioning
validators. After these checks, the embedded Fetch adapter receives a `400`:
it cannot deliver the reserved HTTP 103. OCC does not reserve staging. A Driver
selection or Configuration validation error keeps its ordinary diagnostic.

Apply enables Gateway managed mode. OCC checks the same Compute capability as
first deployment and asks the current provisioning repository whether it can save
a preview for Apply. PostgreSQL can; the in-memory repository cannot. OCC also
requires transactional IAM Namespace policy, Compute workspace selection,
receipt verification and runtime credential status, and Configuration recovery.
An unsupported destination receives no reservation or upload hint.
Compute must register cleanup before creating a reservation and
return its exact owner, protected capacity, immutable image and two deadlines.

### 2. Stream, verify and freeze

`packages/occ/src/gateway-import-producer.ts:createGatewayImportPreview` checks
the byte quota even without Content-Length, and passes the original bytes with
backpressure and cancellation. No database transaction surrounds the upload.
The reservation deadline interrupts a pending HTTP read even if the client sends
no more bytes. The reader removes its listeners without closing the response socket.
Only the first protected pull sends the CLI its reserved 103 acceptance signal.
Compute reauthorizes protected processing through OCC. OCC compares its stream
digest with Compute's archive digest and recomputes the private inventory digest.
It validates `sourceReview` before returning Compute's commitment and exclusion
counts. Table names, source values and the underlying history stay private.
Only allowed preferences can enter the destination Configuration.

OCC binds the selected Sandbox view and its Installation registration, including the
registration's configuration ID, to the authorized Source. It compares this digest
before staging, during reauthorization, and again before saving the preview through
`packages/occ/src/state/postgres-provisioning.ts:insertGatewayImportPreview`.
PostgreSQL stages the mutation audit on the same unit of work. Its affected resource
is the Namespace, with the preview ID in the event details. Its authorization
remains Agent create in that Namespace. Only an
acknowledged commit queues it for delivery as a success. Neither the preview
row nor the audit contains file paths, options or source contents. If reservation loses
its reply or the save definitely fails, OCC requests discard. If PostgreSQL may
have committed the save, OCC reports an unknown outcome instead of returning a
preview or discarding its staging. A disconnect after commit does not revoke the
preview. Compute still owns expiry and retries unresolved cleanup after a crash.

### 3. Read or refuse without changing custody

`packages/occ/src/gateway-import-producer.ts:getGatewayImportPreview` finds the
unused preview by Installation, Namespace, actor and preview ID. The repository
excludes previews without a destination digest from both lookup and consumption.
It keeps their original restore pins, spent status and deadlines for Compute: an
unspent preview expires at `expires_at`; spent staging uses the original
`staging_retained_until` deadline. Neither deadline grants access. OCC reauthorizes
the Source and compares the [destination binding](../../packages/occ/src/gateway-import-destination.ts)
and Compute identity with the stored pins before reading private evidence. It
rechecks the preview, expiry and binding before disclosure. An unused preview that predates the registration pin cannot be read or spent. Its original retirement deadlines still apply. Compute owns
the immutable omission evidence; PostgreSQL does not store the review or its
source data. GET does not renew the reservation. [Provisioning](agent-provisioning.md) owns later Apply.

## Debugging and Verification

- A refusal before any bytes can mean that Compute lacks protected custody or the selected Sandbox cannot support the target. Changing the archive does not fix placement.
- `tests/integration/kubernetes-compute-provisioning-api-case.ts` sends only request headers and waits for stock staging refusal. `tests/integration/postgres-agent-provisioning-member.test.ts` checks denial of another member's Source.
- `tests/integration/gateway-import-upload-limit.test.ts` compares Fetch and HTTP listener refusals for the same authorized request. It also checks in-memory storage, managed mode and Compute routing. The stock Drivers do not stage a backup.
- `tests/integration/gateway-import-http-stream.test.ts` keeps a real upload socket open through expiry and checks that the reader releases it for the final response.
- `tests/integration/postgres-gateway-import-freeze.test.ts` checks the preview row, success audit and immediate-discard decision around a lost COMMIT reply and cancellation. It starts at the verified metadata boundary; it does not stage a backup.
- These cases do not prove encrypted storage, conversion, key destruction, a successful preview or first start. Those require a qualified provider and a real backup.

## Related docs

- [Gateway import wire and Compute contract](../reference/agents/gateway-import-preview.md)
- [Agent provisioning](agent-provisioning.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-30 16:15: Bind unused previews to the installed Sandbox registration. (authoring-run/0c121885-9de1-479a-922d-d429749c21fd - d4b84c9e)

- 2026-12-29 17:59: Distinguish the preview mutation target from its authorization. (authoring-run/671baefa-1a77-461f-a4b2-b05f5068ee8c - 4bd98ee506)

- 2026-12-29 07:44: Distinguish preview admission from the evidence retained for staging retirement. (authoring-run/08f5146c-adbe-435b-a665-14ed7e3b939b - 24200fcb8f29a4d9a84fdef097e4ac83f795a7bc)

- 2026-12-29 07:21: Identify the destination binding frozen with the preview and checked on GET. (authoring-run/910a1a1b-cc53-43f7-8994-122ecc4d8b62 - 4a825400ead747c3da7f14a4baf7150952751ffb)

- 2026-12-29 05:38: Trace Fetch refusal before reservation and the HTTP listener remedy. (authoring-run/d6e8ae4b-d187-42db-9446-081418f0a9d5 - 33434f9e6f)

- 2026-12-29 04:23: Trace managed-mode and durable storage checks before reservation. (authoring-run/9648ed0c-f854-492c-ab52-05c403494448 - c6500a8b05)

- 2026-12-29 03:16: Trace the IAM prerequisite and staging custody across final commit. (authoring-run/0d303b01-e723-4e11-a4e4-a21f9dcf8b8d - c6a1b9213b)

- 2026-12-29 02:23: Distinguish the gzip transport default from ordinary JSON and the protected reservation quota. (authoring-run/5a952629-fa45-40c9-9f6a-aae29de0bc5e - 19ba529c30)

- 2026-12-29 02:06: Trace preview transport limits, Apply preflight and cancellation of stalled uploads. (authoring-run/499aab65-ce3e-4132-88dc-6f8319e2fb77 - e888f763be)

- 2026-12-28 18:25: Trace the owner-only omission summary on the admission base. (authoring-run/cb64bdd6-9979-4605-9015-f65eb67ed117 - 3c40a2b803)

- 2026-12-28 07:44: Signal protected acceptance before upload and constrain public report guidance (authoring-run/1dbe9955-a82d-4e48-806b-5cd028538be9 - ec848660cfbd4381b9d28ac89bb7da8c43314289)

- 2026-12-28 07:28: Trace the authorized streamed preview and owner read before provisioning. (authoring-run/99ceb3a2-3b33-479a-84cc-b244b066efa2 - ba56f6b305)
