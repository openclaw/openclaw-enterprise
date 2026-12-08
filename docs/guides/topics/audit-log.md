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

After bootstrap, Control Plane audit queues `openclaw.api.request.admitted`
when a covered handler is admitted and `openclaw.api.request.result` when it selects
standard responses (including invalid, unauthenticated, account, service-key,
sign-in, recovery, and native administration routes). The
[installation Job](../../reference/authentication.md#installation-and-account-ownership)
saves its bootstrap receipt with the first administrator grants.
[HTTP chat](../../reference/agent-http-chat.md#kubernetes-configuration-and-audit)
queues `openclaw.agents.chat.*` for PostgreSQL; relayed responses skip
the API result hook.

The request ID connects admission and result records (operation, method, and
HTTP status on results). Successful single-resource reads of a Namespace,
Agent, Agent revision, deployment, Sandbox Policy, Configuration, Preset,
Secret, ServiceAccount, or CredentialSource record the returned ID and
Namespace; admission, lists, and failed reads identify the Installation.
Request records omit bodies and raw URLs.

OCC delivers these API observations asynchronously. A stalled writer cannot
change the selected response. Independent
`audit.delivery_health` diagnostics report delays and known losses. A process
crash can lose buffered observations without an exact count. For
`http.commit_outcome_unknown`, inspect the resource and work State before
resubmitting; missing evidence does not establish that an effect did not run.

Bootstrap, runtime log reads, and matched Google/OIDC callbacks use separate
recorders; unmatched paths and native proxy traffic are excluded. Control Plane
audit defaults on in PostgreSQL development and requires
[production enablement](../../reference/settings/production.md#control-plane-audit)
on both the API and worker.

### Worker events

With Control Plane audit enabled, OCC attempts `openclaw.controller_work.queued`
(linked to the request ID), `openclaw.controller_work.claimed`, and settlement
observations after the corresponding business transition. A unique attempt ID
links claim and result records when both are available. Claims, leases, work
progress, authorization, and duplicate prevention remain business State; a
failed evidence write does not stop dispatch or repeat an effect.

`reconcile` records retries, failures (`final: true` when terminal), expired
claims, and completions; with audit on, `openclaw.controller_work.deferred`
records repeated waiting claims. Provisioning completion records
`openclaw.controller_work.completed`, and Stop or Delete records
`openclaw.agents.provision.cancelled` (even with collection off if the claim
was already audited). Explicit retries can reuse the work ID. If a result
commit loses confirmation, `worker.error` reports `COMMIT_OUTCOME_UNKNOWN`;
check the job before retrying.

Provisioning begins in the Namespace. After the checkpoint identifies an Agent,
subsequent work observations appear on that Agent’s timeline.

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
[Gateway queues events](../../flows/audit-ledger.md#6-runtime-producers-deliver-observations-in-the-background).
Because the Gateway queues events locally and delivers them in the background,
chat continues when PostgreSQL cannot save a runtime event.

#### Tools, approvals, and policy

Use the [tool, approval, and send audit guide](agent-runtime-audit.md#tools-approvals-and-policy)
to follow a tool request, policy decision, review, and attempt. To inspect
permitted tool fields, [open the linked event](#open-the-message-for-a-turn).
For the OpenShell limit, see [network decision audit availability](openshell-audit.md).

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

For [container logs](agent-logs.md), OCC attempts to record
`openclaw.agents.runtime_logs.view` or `openclaw.agents.runtime_logs.download`
before the read. Delivery can fail without blocking an authorized read.
Follow polls reuse the view until the Pod changes.
Both `access` events name the permission (`read_logs` or `administer`), version,
source, Pod, container, previous-instance flag, line count, and view ID, without
log text.

## Manage audit storage

OCC retains audit rows after resource deletion. The application role cannot
update, delete, or truncate them. Without an explicit metadata retention policy,
metadata remains indefinitely; the policy permits bounded privileged expiry.

PostgreSQL limits each metadata event to 8 KiB of JSON. By default, PostgreSQL
stops new metadata at 1 GiB of combined ledger and content-descriptor table and
index size. Concurrent writes can push usage slightly past the limit. Gateway
runtime events and content descriptors stop earlier at 90 % of the
limit (`gateway_runtime_audit_headroom`) so control-plane events retain
headroom. The Gateway [retries](#recover-delayed-runtime-events) its events.

Check capacity before and during collection:

```sql
SELECT occ.audit_metadata_used_bytes() AS used_bytes,
       occ.control_plane_audit_max_bytes() AS max_bytes,
       occ.control_plane_audit_capacity_available() AS accepts_new_events;
```

`accepts_new_events` checks the 100 % limit. Encrypted content has a separate
quota. Expiry does not remove unexpired content or its metadata to make room.
Deleting rows might not shrink relation files; monitor disk space and vacuum.
Backups have an independent lifecycle.
Capacity limits apply to evidence writers. When a tier is full, the Gateway
queue retries within its bounds and OCC reports delayed or missing records;
ordinary Agent work, send receipts and worker claims continue.
A full ledger can block fresh installation and reads that require a receipt.
OCC does not delete evidence before its retention deadline to make room. Preserve
existing rows and monitor database free disk space separately. A database
administrator can provision space, raise `occ.control_plane_audit_max_bytes`
(positive integer in bytes, up to 16 digits), restart the API and worker, and
re-run the query.

With collection enabled, administrators can call `GET /installation/audit-storage-status` for audit usage and
[archive capacity](../../reference/settings/audit-archive.md#check-availability). Send
`Prefer: audit-monitoring=extended` for database size and archive metrics.
The header adds queue age and delivery rate to `GET /installation/audit-delivery-health`.
Default health reports queue depth, failures, drops, and unconfirmed writes, which may have committed.
Installation throughput and database free space remain unknown. Neither endpoint waits for audit delivery.

For private archive claims and availability checks, see [audit archive storage](../../reference/settings/audit-archive.md).

## Investigate an uncertain Agent edit

If an Agent draft save loses its response, read the Agent to compare edited
fields. A match confirms current state, not which writer saved it. Give your
platform operator the time, caller, Namespace and Agent IDs, and original
request ID (each request gets its own ID). Using approved database access, the
operator can check `openclaw.agents.update` for that actor and Agent. A missing
observation cannot rule out a committed edit.

## Investigate an external sign-in

Using approved database access, inspect recent sign-in outcomes:

```sql
SELECT occurred_at, outcome,
       details -> '__occAuditMetadata' ->> 'reasonCode' AS reason,
       details ->> 'provider' AS provider, details ->> 'subject' AS subject,
       details ->> 'attemptId' AS attempt_id
FROM occ.audit_events
WHERE action = 'authentication.login'
  AND details ->> 'provider' IN ('google', 'oidc')
  AND occurred_at > now() - interval '1 hour'
ORDER BY occurred_at DESC;
```

Failures before identity verification omit `subject`. To trace one attempt, the
user can share only `attemptId` from `/api/auth/providers/oidc/start` or
`/api/auth/providers/google/start` (never authorization URLs, callbacks,
cookies, or codes). Unmatched callbacks have no audit row, and `attemptId` does
not correlate separate attempts.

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
While Control Plane audit is off, the list returns `501`. Both recording modes
require current authority and a confirmed read transaction.

By default, OCC queues access records for pages (even empty ones), linked
messages and captured content. A record can arrive late or be lost.
With [required receipts](../../reference/settings/production.md#control-plane-audit),
OCC commits one access record before releasing data. A failed write or uncertain
commit returns `503` without data. The record can still exist after a lost reply
or disconnect. It identifies the reader and authorized selection, omits the body
and cannot prove delivery. Metadata retention applies. This setting does not
change capture, normal chat, runtime logs or tool execution.

### Read captured content

Capture defaults off. Check the [Installation policy](../../reference/api.md#get-installationauditcapturepolicy)
and the [effective Namespace policy](../../reference/api.md#get-namespacesnamespaceidauditcapturepolicy).
With direct `read_audit` and `read_audit_content` grants, request the event page
with `projectionVersion=6`. Use the event ID and a descriptor’s `ref` to
[read the encrypted record](../../reference/api.md#get-namespacesnamespaceidagentsagentidauditeventsauditeventidcontentref).
OCC decrypts it for the authorized response. A descriptor can remain after expiry.

Treat the result as sensitive. Filters remove recognized credentials and limit
attachment details, but arbitrary text can still contain secrets.

A Gateway revision keeps its original conversation access while its
original ConfigMap remains in place. If Compute must recreate the ConfigMap,
it applies the current default unless the submitted hooks disable access.
Deploy a new revision to use the current default with a new ConfigMap.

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
the Gateway on demand. If the final check finds no event or a
different link under the same ID, OCC returns `404` without the message.
List events again before opening the new link. Separately enabled capture
can retain encrypted content.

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
| `503`  | Gateway lookup, the read transaction or a required receipt failed. A lost reply can leave a committed receipt.                                                                                  |

## Access and limitations

When Installation policy allows it, a human with a direct `delete_audit` grant can
[request deletion](../../reference/api.md#post-namespacesnamespaceidagentsagentidauditdeletion)
for a deleted Agent. Check the [job status](../../reference/api.md#get-namespacesnamespaceidagentsagentidauditdeletion)
before treating deletion as complete. Backups have their own lifecycle.

For events outside the Agent audit API, use
your organization's approved PostgreSQL access with the approximate time,
Namespace, resource ID, and request ID.

For metrics and operational troubleshooting, see
[Observability](../observability.md). For audit and logging boundaries, see
[Security](../../reference/security.md#operational-log-collection-boundary).
