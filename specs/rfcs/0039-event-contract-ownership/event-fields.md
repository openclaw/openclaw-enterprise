---
rfc: index.md
---

# Appendix A: event field glossary

[RFC-0039](index.md) extends the existing
[`AuditEvent`](../../../packages/contracts/src/index.ts). This appendix defines
intent, not a released wire schema. Preserve current field names; delivery must
specify typed variants, required fields and size limits before enabling new
producers. Omit inapplicable context and disclose unknown observations instead of
inventing identities or results.

## Existing common fields

| Field            | What it captures                                                                                                                                                                                                                                                |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`             | One observation's stable identity within the Installation. Retries preserve it. Imported IDs must include their source identity to avoid collisions with other providers or sources.                                                                            |
| `schemaVersion`  | The contract version used to interpret the record. Version 1 retains legacy names and guarantees. Version 2 uses generic `agent.*` activity names and asynchronous delivery semantics.                                                                          |
| `occurredAt`     | When the source observed the fact. Preserve provider event time; do not substitute fetch time for missing historical time. A variant without known event time must represent that absence explicitly.                                                           |
| `installationId` | The owning Installation, established from trusted ingestion configuration.                                                                                                                                                                                      |
| `namespaceId`    | The owning Namespace when applicable. Do not assign source-wide provider records to a Namespace merely to expose them.                                                                                                                                          |
| `source`         | Who emitted the record. Today this is restricted to `occ`; extend it to identify an authenticated registered runtime or provider source. The precise structure belongs to the delivery schema. It must distinguish local observations from imported assertions. |
| `actorId`        | The stable OCE actor identifier, or the established unresolved representation. An authenticated emitter is not automatically the actor. Keep unmatched provider identities in provider details.                                                                 |
| `actor`          | Structured identity evidence, currently including principal/id, identity kind, issuer, subject and unresolved status. Preserve verified attribution and delegation; reject contradictions with `actorId`.                                                       |
| `kind`           | The broad audit category. Existing values are bootstrap, mutation, access and authorization denial. New families require reviewed values, not a second category system.                                                                                         |
| `action`         | The exact observation. Version 2 uses `agent.*` for runtime activity and `audit.*` for new audit administration. Existing OCC actions retain their names. A start and completion are separate facts.                                                            |
| `resource`       | The exact target: kind, identity and applicable scope. It is distinct from the Agent performing the work. New variants must explicitly handle observations with no known target, such as unmatched requests.                                                    |
| `outcome`        | The result of this observation's action. Current values are success, denied and failure. A successful start does not mean successful completion; cancellation and unknown results need defined variants.                                                        |
| `details`        | Action-specific facts such as sanitized HTTP classification, token counts or collection failures. Replace unrestricted use with typed allowed fields; never use metadata to bypass content policy.                                                              |

## Existing contextual fields

These stay optional where they do not apply. They are not reasons to require
HTTP or IAM concepts on every runtime event.

| Field                 | What it captures                                                                                                                       |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `requestId`           | The HTTP request correlation identifier. One request is not necessarily one logical operation.                                         |
| `admissionDecisionId` | The admission decision associated with the action. It is not the version of the policy evaluated.                                      |
| `iamDriverId`         | The selected IAM Driver responsible for authorization.                                                                                 |
| `authorization`       | The exact authorization request evaluated, including its principal, action and target. It does not contain authentication credentials. |
| `decisionReason`      | Approved, sanitized explanatory text for a decision. Never raw exceptions, credentials or conversation content.                        |
| `reasonCode`          | A stable machine-readable reason for a decision or failure.                                                                            |

## Proposed optional context

Add `context` only for event families that need execution correlation. Its
members have the following meanings; their exact required combinations belong
to each action's schema. Producers must not choose another Agent's scope.

| Field                     | What it captures                                                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `context.agentId`         | The OCE Agent performing the work, independently of the action's target resource.                                               |
| `context.agentRevisionId` | The immutable Agent revision actually used. Never infer it from the Agent's current configuration after the event.              |
| `context.sessionId`       | The execution session containing related turns. Provider conversation IDs remain provider data until a verified mapping exists. |
| `context.turnId`          | One admitted unit of Agent work; it may contain several model calls and tool invocations.                                       |
| `context.operationId`     | One logical operation across lifecycle events and execution retries.                                                            |
| `context.invocationId`    | One logical tool invocation. Nested calls receive separate identities.                                                          |
| `context.attemptId`       | One execution attempt. A new execution attempt gets a new ID; redelivery of its event does not.                                 |
| `context.parentId`        | The causal parent event's identity, scoped to the Installation. It does not replace the session or operation identity.          |

## Proposed optional content reference

A content-capable event may carry `content`, a typed list of descriptors. This
keeps multiple payloads attached to one observation without placing them in
metadata. Each descriptor contains:

| Field                  | What it captures                                                                                                                                                                                                              |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ref`                  | An opaque reference to separately protected content, if captured. It is not a public URL or bearer credential and grants no access by itself.                                                                                 |
| `kind`                 | The payload category, such as prompt, response, tool input/output or channel attachment.                                                                                                                                      |
| `status`               | `captured` or `truncated` requires a reference; `redacted` may reference a sanitized remainder; `disabled`, `expired`, and `unavailable` must not expose retrievable content. Absence is not proof that capture was disabled. |
| `capturePolicyVersion` | The effective policy applied to this payload, including resolved Installation/Namespace rules. Record it even when capture is disabled.                                                                                       |

The M4 backend defines the kinds `message_input`, `message_output`, `http_message_list`, `model_request`, `model_response`, `model_error`, `tool_arguments`, `tool_result`, `review_explanation`, `channel_message_edit`, and `attachment_details`. A single enabled policy applies to all supported kinds. An enabled Installation policy must explicitly set content retention, item size, and total capacity; the backend supplies no new enablement defaults. Item size is additionally bounded by the delivery envelope.

Policy saves reject retention that would produce an expiry outside the supported
four-digit ISO timestamp range. Capture treats an unsupported timestamp or input
as unavailable. Filtering runs under byte and traversal limits before serialization;
attachment bytes and links are excluded even when nested inside another content kind.

Later expiry or authorized deletion changes the separately stored content state; it
does not rewrite the original event. A read reports that current state and must not
return removed content.

Version 2 content kinds include message input/output, submitted HTTP message lists,
model request/response/error, tool arguments/results, review explanations, channel
edits, and attachment details. Capture only content observed at its real boundary.
An HTTP history list is context; it does not establish new messages. An HTTP status
is not a completed model response. Channel acknowledgements describe the actual
protocol acknowledgement and never imply human readership.

Verify signed version 1 producer records before any versioned reader projection.
Preserve their original identity, provenance, and meaning. Never pretend a signature
covered a transformed version 2 record, rewrite historical rows, or create duplicate
observations under both names.

## Keep specialized data out of the common record

- **Ingestion time:** State records first durable acceptance separately from source
  time. Duplicate delivery preserves it; historical imports cannot invent it.
- **Producer versions, sequence numbers and epochs:** transport metadata where
  required for diagnosis and gap detection, not universal event fields.
- **Policy versions and receipt references:** typed details on enforcement and
  effect events. Preserve authoritative policy/receipt identity and qualify
  references to their owning source.
- **Provider identifiers, schema versions and snapshot times:** typed provider
  details. Collection checkpoints belong to the adapter's durable state.

There is no parallel `eventId`/`eventType`/`payload` envelope or mechanical rename
of `id`/`kind`/`action`/`details`. Existing records keep their recorded meaning;
missing context cannot be fabricated to imply complete historical coverage.
