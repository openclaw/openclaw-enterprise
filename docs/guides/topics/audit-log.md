# Audit log

OpenClaw Control Plane (OCC) records audit events for resource API requests,
Installation bootstrap, resource changes, authorization denials, background
work, and Agent runtime activity in the controller's PostgreSQL database.
The [OpenTelemetry Collector](../observability.md) exports operational logs.

## What is recorded

Each event identifies its time, Installation, actor, action, resource, and
outcome, and can include a Namespace, request ID, and authorization decision.
Denials name the refused permission and resource; `AGENT_PRINCIPAL_NOT_AUTHORIZED`
names a refused Agent principal and grant. Service-key changes record the
caller, principal, key ID, and key name, never the credential. A request using a
[service API key](../../reference/authentication/service-api-keys.md#revocation-and-audit)
records `actorServiceKeyId` on the resource event.

### API requests

After bootstrap, Control Plane audit records `openclaw.api.request.admitted`
before covered handlers run and `openclaw.api.request.result` before sending
standard responses (including invalid, unauthenticated, account, service-key,
sign-in, recovery, and native administration routes; bootstrap records its
result after saving the Installation).
[HTTP chat](../../reference/agent-http-chat.md#kubernetes-configuration-and-audit)
writes `openclaw.agents.chat.*` directly to PostgreSQL; relayed responses skip
the API result hook.

The request ID connects admission and result records (operation, method, and
HTTP status on results). Successful single-resource reads of a Namespace,
Agent, Agent revision, deployment, Sandbox Policy, Configuration, Preset,
Secret, ServiceAccount, or CredentialSource record the returned ID and
Namespace; admission, lists, and failed reads identify the Installation.
Request records omit bodies and raw URLs.

Failed admission writes return `503` before running the handler. Failed result
or most permission-denial writes keep the response and log
`http.audit_append_failed` (device login scope denials return `503`). For
`http.commit_outcome_unknown`, check mutation events and
`openclaw.controller_work.queued` for that request ID before resubmitting.

Bootstrap, runtime log reads, and matched Google/OIDC callbacks use separate
recorders; unmatched paths and native proxy traffic are excluded. Control Plane
audit defaults on in PostgreSQL development and requires
[production enablement](../../reference/settings/production.md#control-plane-audit)
on both the API and worker.

### Worker events

With Control Plane audit enabled, PostgreSQL commits covered API jobs with
`openclaw.controller_work.queued` (linked to the request ID), follow-up work
from repository cleanup and maintenance recovery, and each claim with
`openclaw.controller_work.claimed` (failed claim writes leave the job queued).
A unique attempt ID links claim and result records. The worker waits up to
15 seconds for database connections or queries unless a shorter worker limit
applies.

`reconcile` records retries, failures (`final: true` when terminal), expired
claims, and completions; with audit on, `openclaw.controller_work.deferred`
records repeated waiting claims. Provisioning completion records
`openclaw.controller_work.completed`, and Stop or Delete records
`openclaw.agents.provision.cancelled` (even with collection off if the claim
was already audited). Explicit retries can reuse the work ID. If a result
commit loses confirmation, `worker.error` reports `COMMIT_OUTCOME_UNKNOWN`;
check the job before retrying.

### Agent runtime activity

Enable [Control Plane audit](../../reference/settings/production.md#control-plane-audit)
with Helm-managed Gateway routing. Each Gateway on the control cluster receives
the `oce-runtime-audit` plugin and a revision credential (disabling the plugin
prevents setup). Changing `controlPlaneAudit.enabled` takes effect when Agents
are deployed or redeployed.

| Action                                     | What the Gateway observed                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `openclaw.runtime.session.started`         | New session. Empty chats and sessions created by a first message can lack this record.     |
| `openclaw.runtime.session.ended`           | Session deletion.                                                                          |
| `openclaw.runtime.turn.started`            | Start of a turn.                                                                           |
| `openclaw.runtime.turn.completed`          | Final turn result in `details.outcome`.                                                    |
| `openclaw.runtime.model_call.started`      | Start of an embedded or dedicated OpenClaw model call.                                     |
| `openclaw.runtime.model_call.completed`    | Embedded or dedicated OpenClaw model call result for the same `modelCallId`.               |
| `openclaw.runtime.model_attempt.observed`  | Embedded or dedicated OpenClaw HTTP attempt.                                               |
| `openclaw.runtime.model_response.observed` | Dedicated OpenClaw or dedicated Codex response (`responseIdHash` identifies the response). |
| `openclaw.runtime.model_error.observed`    | Dedicated OpenClaw worker saved an assistant error (`errorCode` can give the HTTP status). |

Each turn carries `sessionId` and `turnId`; recovery can reuse turn IDs, and a
missing completion leaves the outcome unknown. OCE hashes IDs that fail format
checks or exceed 256 characters. [Message links](#open-the-message-for-a-turn)
require original session and message IDs but accept hashed turn IDs.

Group OpenClaw HTTP attempts by revision and `modelCallId`. Each attempt has a
`model`, `provider`, unique `modelAttemptId`, 1-based `attempt` count, and
either `httpStatus` (from response headers; `200` does not prove stream
completion) or `TRANSPORT_ERROR` (failure before headers). Different call IDs
cannot prove a retry.

- **Embedded OpenClaw** reports OpenAI Responses, Chat Completions, and
  Anthropic Messages attempts whose full `traceparent` matches an active call;
  background session recaps are omitted and a trace exporter can prevent a match.
- **Dedicated OpenClaw** publishes `openclaw.worker.model` in the current
  runtime image for `model_call.started`, `model_call.completed`, and
  `model_attempt.observed`, and also records saved responses and assistant errors.
- **Dedicated Codex** reports `session.started`, `session.ended`,
  `turn.started`, `turn.completed`, and `model_response.observed`.

Attempts can arrive after the turn result; WebSockets, pre-send failures, or
overflow can leave gaps before the
[Gateway queues events](../../flows/audit-ledger.md#7-a-gateway-reports-work-for-one-revision).
Because the Gateway queues events locally and delivers them in the background,
chat continues when PostgreSQL cannot save a runtime event.

#### Tools, approvals, and policy

Use the [tool, approval, and send audit guide](agent-runtime-audit.md#tools-approvals-and-policy)
to follow a tool request, policy decision, review, and attempt. To inspect
permitted tool fields, [open the linked event](#open-the-message-for-a-turn).
For network decisions, see [OpenShell audit](openshell-audit.md).

### Recover delayed runtime events

The Gateway retries HTTP 429 using `Retry-After` (clamped to 1–15 seconds), and
retries network errors and HTTP 401, 408, and 5xx after 15 seconds. HTTP 204
confirms delivery. Other responses hold the event for manual retry.

The Gateway refuses a new event if at least 256 events are pending for its
revision, source, and endpoint, or at least 512 are pending for the Agent.
It keeps up to 64 held events separately. If there are more, it discards the
ones that entered the queue first. You cannot retry discarded events. If the
queue is full or fails, the Gateway logs a warning and can drop new events.

Pod replacement preserves the queue. A successor Gateway can relay signed
events to the same endpoint. OCC verifies the original signature and revision.
The old credential stays revoked. Changing the endpoint prevents delivery.
Deleting the Agent removes the queue.

To inspect or release held events, you need `kubectl exec` access to the
Gateway Pod (`namespace` and `pod`):

```sh
kubectl exec -n "$namespace" "$pod" -c gateway -- node /app/oce-plugins/oce-runtime-audit/sink.mjs status
```

`pending` counts events awaiting delivery for the current revision, source,
and endpoint. `held` lists held event IDs and status codes. `droppedHeld` counts
held events discarded after the 64-event limit; those records are missing.
`otherScope` counts records for another revision, source, or endpoint. Fix the
cause of the refusal, set `eventId`, and release the event (retrying never
repeats the turn):

```sh
kubectl exec -n "$namespace" "$pod" -c gateway -- node /app/oce-plugins/oce-runtime-audit/sink.mjs retry "$eventId"
```

If the Agent queue or the event’s original scope is full, the event stays held.
Retry after a pending event leaves the queue. The audit API assigns its own
event ID. Match the action, revision, source, time, and any
session, turn, or model IDs to the record you expected. If you cannot identify
the specific event, delivery is unconfirmed.

### Agent runtime logs

Before returning [container logs](agent-logs.md), OCC commits
`openclaw.agents.runtime_logs.view` or `openclaw.agents.runtime_logs.download`
(failure withholds output). Follow polls reuse the view until the Pod changes.
Both `access` events name the permission (`read_logs` or `administer`), version,
source, Pod, container, previous-instance flag, line count, and view ID, without
log text.

## Manage audit storage

OCC retains audit rows after resource deletion. The application role can only
insert rows; it cannot update, delete, or truncate them.

PostgreSQL limits each Control Plane request, HTTP chat, work, disclosure, and
runtime event to 8 KiB of JSON. By default, PostgreSQL stops new records of
these types at 1 GiB of total `occ.audit_events` table and index size (other
event types can still grow the table, and concurrent writes can push usage
slightly past the limit). Gateway runtime events stop earlier at 90 % of the
limit (`gateway_runtime_audit_headroom`) so control-plane events retain
headroom; [OpenShell network decisions](openshell-audit.md) stop at 75 % of
the limit. The Gateway [retries](#recover-delayed-runtime-events) its events.

Check capacity before enabling Control Plane audit and while it runs:

```sql
SELECT pg_total_relation_size('occ.audit_events') AS used_bytes,
       occ.control_plane_audit_max_bytes() AS max_bytes,
       occ.control_plane_audit_capacity_available() AS accepts_new_events;
```

`accepts_new_events` checks the 100 % limit (`max_bytes`), whereas Gateway
runtime audit stops at 90 % of `max_bytes` (`gateway_runtime_audit_headroom`).
Synchronous tool admission writes (`tool_attempt.admitted` and managed MCP
request, policy, and approval writes) hit that 90 % tier, so covered tool
dispatches are blocked even while `accepts_new_events` is still `true`. When
`accepts_new_events` is `false`, the API also blocks covered control-plane
requests, Repository broker send receipts, and audit pages, and the worker
stops claiming covered jobs and logs `worker.error` with
`AUDIT_CAPACITY_EXCEEDED`. The [Gateway queue](#recover-delayed-runtime-events)
keeps buffering asynchronous runtime events up to its limits. Preserve existing rows and monitor
free disk space separately. A database administrator can provision space, raise
`occ.control_plane_audit_max_bytes` on the database (positive integer in bytes,
up to 16 digits), restart the API and worker, and re-run the query.

## Investigate an uncertain Agent edit

If an Agent draft save loses its response, read the Agent to compare edited
fields. A match confirms current state, not which writer saved it. Give your
platform operator the time, caller, Namespace and Agent IDs, and original
request ID (each request gets its own ID). Using approved database access, the
operator can check `openclaw.agents.update` for that actor and Agent, which OCC
commits in the same transaction as the edit.

## Investigate an external sign-in

Using approved database access, inspect recent sign-in outcomes:

```sql
SELECT occurred_at, outcome,
       details -> '__occAuditMetadata' ->> 'reasonCode' AS reason,
       details ->> 'provider' AS provider, details ->> 'providerId' AS provider_id,
       details ->> 'subject' AS subject,
       details ->> 'attemptId' AS attempt_id
FROM occ.audit_events
WHERE action = 'authentication.login'
  AND details ->> 'provider' IN ('google', 'oidc')
  AND occurred_at > now() - interval '1 hour'
ORDER BY occurred_at DESC;
```

To trace one known sign-in, ask only for `data.attemptId` from the start
response. Each attempt has its own ID. Keep audit results, authorization
URLs, callbacks, tokens, cookies and codes private. Unmatched callbacks have
no login audit row. Failures before identity verification omit `subject`.

To [identify an attached method](../deploy/oidc-operations.md#identify-an-attached-method),
verify which provider served the route at sign-in. The audit omits the key.
Find the `success` row by attempt ID. On that row, also select
`details ->> 'userId'` and `details ->> 'methodId'`. Match both IDs and
the exact subject to the current account.
For named OIDC, also match the full `provider_id`, even on the legacy callback.
Flat OIDC login records omit it. Read the full ID from the matching account
method. Older records can lack fields. Stop if you cannot establish the mapping.

## Read an Agent’s audit events

Sign in with a human account. Ask an Installation administrator to
[bind a Namespace Role](../../reference/authorization.md#manage-namespace-policy)
with `read_audit` directly to your Principal and the Agent. OCC checks the grant
on every page.

Send `GET /namespaces/{namespaceId}/agents/{agentId}/audit-events`. The response
returns Agent lifecycle, HTTP chat, runtime, API read, and worker records for a
24-hour window, newest first, ending now by default. For older records, pass
`end` as a past UTC timestamp (for example, `?end=2026-11-20T00:00:00.000Z`) on
the first page only. Lifecycle records include the verified revision ID; work IDs
connect job records. For `http_chat`, `requestId` connects admission and result,
`messageCount` counts submitted entries, and `turnId` appears once a matching
runtime turn is saved.

Set `limit` from 1 to 100 (default 50). Pass `nextCursor` as `cursor` within
15 minutes using the same session and Agent; OCC keeps the original time window.
OCC commits a disclosure record before returning every page (including empty
pages) and returns `503` without data if that write fails. While Control Plane
audit is off, the list returns `501`; stored history is readable again when
audit is on.

<a id="open-the-message-for-a-turn"></a>

### Open a linked message or tool content

Ask an Installation administrator to grant your human Principal both
`read_audit` and `read_audit_content` directly on the Agent (one Role can
contain both). `read_audit_content` grants access to linked turn user messages
and permitted `tool_content.linked` fields, including chats started by other
users.

1. List the Agent's audit events and find a turn with `details.messageLink: linked`
   or a `tool_content.linked` event. Other events return `404` without a `reason`.
2. Request its content using the event's top-level `id`:

```http
GET /namespaces/{namespaceId}/agents/{agentId}/audit-events/{auditEventId}/message
```

The [response](../../reference/api.md#get-namespacesnamespaceidagentsagentidauditeventsauditeventidmessage)
returns the audit event in `data.event` and, for a turn event, linked user text
in `data.message.text` (untruncated, up to 64 KiB). OCC fetches the record from
the Gateway on demand and stores only the message ID and disclosure record in
PostgreSQL.

For a `tool_content.linked` event, the same request returns
`data.message.arguments` or `data.message.classifierReason`. The event list
omits file text, request bodies, and classifier text. See
[Linked tool content and filtering](agent-runtime-audit.md#linked-tool-content-and-filtering)
for eligible fields, size caps, and secret-filter rules. A deleted message,
inactive revision, duplicate call ID, conflicting or missing automatic verdict,
or filtered field prevents the read; sibling text, stdout, or diff truncation in
chat history does not block reading linked tool fields.

Only calls named in chat history can link content. Dedicated Codex links shell
commands and Guardian review reasons. Embedded and dedicated OpenClaw link
arguments and exec review reasons for tools called directly by the model.
Calls inside a Code Mode `exec` script on a dedicated OpenClaw worker are absent
from chat history and have no content link.

Browser chat turns link across all three runtimes. OpenClaw HTTP chat links
single-user-message requests with no earlier conversation entries (sending the
same text twice creates distinct turns and saved messages); Codex links HTTP
turns when it identifies the saved prompt. If the start event has no link, check
the completion. `messageLink` is `linked`, `input_hidden`, `input_blocked`,
`steering_input`, `internal_input`, `multiple_inputs` (conflicting saved inputs),
`invalid_reference`, or `unknown`.

| Status | What to check                                                                                                                                                                                   |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `403`  | Check both direct grants on this Agent.                                                                                                                                                         |
| `404`  | `revision_unavailable`: event's revision cannot serve the lookup. `message_unavailable`: history cannot return eligible turn text (≤ 64 KiB) or permitted tool fields. Neither proves deletion. |
| `501`  | Installation must use Native IAM, PostgreSQL, and Control Plane audit with managed Gateway routing.                                                                                             |
| `503`  | Gateway lookup or disclosure commit failed. Retry later.                                                                                                                                        |

## Access and limitations

Console audit browsing, automatic retention, expiry, purge, archive, and export
are outside the current workflow. For events outside the Agent audit API, use
your organization's approved PostgreSQL access with the approximate time,
Namespace, resource ID, and request ID.

For metrics and operational troubleshooting, see
[Observability](../observability.md). For audit and logging boundaries, see
[Security](../../reference/security.md#operational-log-collection-boundary).
