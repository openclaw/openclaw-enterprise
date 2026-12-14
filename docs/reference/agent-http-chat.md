# Agent HTTP chat

`POST /agents/:agentId/chat` submits a turn to the Agent's OpenClaw HTTP Chat
Completions endpoint. The turn can execute tools through the selected Harness.
Human sessions and service API keys need exact-Agent `operate`; session requests
also require the normal CSRF checks. Namespace ownership comes from stored Agent
state. The operation does not require browser chat or a browser launch.

## Request and response

Send `application/json` with a `messages` array. `stream: true` selects SSE;
otherwise the response is native Chat Completions JSON. Supported native
completion parameters, including nested values, pass through unchanged. The
runtime validates their semantics. OCC does not add its usual success envelope.

`model` may be omitted or set to `openclaw`. OCC replaces it with the exact native
Agent target supplied by Compute. Other values, unknown query parameters and
caller-supplied `x-openclaw-*` headers are rejected. Caller credentials, cookies,
forwarding headers and `x-occ-*` claims are not forwarded. OCC does not follow
upstream redirects. Responses relay content type and selected rate-limit headers,
never cookies or upstream authority headers.

## Conversations and execution

Omit `user` for a fresh conversation. To continue a conversation, send the same
opaque `user` label, containing 1–128 UTF-8 bytes, and only the new messages. OCC
hashes a versioned tuple of Installation, Namespace, Agent, principal kind,
principal ID and label before forwarding it. Session changes and service-key
rotation preserve continuation for the same principal. Another principal or
Agent cannot use the label to select that conversation.

The label separates conversations; it is not an access boundary. Each HTTP chat
conversation is a session of the Agent's Gateway, like its browser chat
sessions. Every user with browser access to the Agent, including chat-only
users with `operate`, can see it in the Agent UI's session list and read its
prompts and replies. When a transcript must not be shared with those users, use
a dedicated Agent whose browser access is limited to the people allowed to read
it.

The Gateway owns history. This operation adds no transcript store, cross-revision
history transfer, ordering guarantee, turn queue or idempotency key. Shared Agent
workspace and tool permissions still apply. A retry can execute tools again.
OCC never repeats a chat request automatically.

The Gateway can also send background utility-model requests after HTTP chat
turns, including Activity recaps. With `agents.defaults.utilityModel` unset,
the pinned runtime selects the primary provider's declared small model when
available (otherwise the primary model) and can issue up to 40 recap requests
per session per hour. Because a request without `user` starts a new session,
each independent turn can trigger an additional provider request. To disable
utility routing, see
[Stop background model requests](../guides/agent-http-chat.md#stop-background-model-requests).

### Session storage

Omitting `user` starts a new Gateway session for each turn. With `runtime`
configured and the default `session.store` path, Kubernetes Compute persists the
native `main` Agent's session database on the
[Gateway claim](drivers/kubernetes-compute/storage-and-credentials.md#gateway-storage).
A custom path such as `custom/history.sqlite` resolves under `/home/node/.openclaw`
on the Pod's `emptyDir`. An embedded Gateway can also route chat to another
native Agent whose default database is Pod-local. Pod replacement discards
sessions stored in either Pod-local database.

Compute derives an omitted `session.maintenance.maxDiskBytes` from
`runtime.gatewayStorageSizeGiB` even when the database uses Pod-local storage.
For high-volume stateless calls, consider lowering `session.maintenance.maxEntries`
from OpenClaw's default of 5,000 so older sessions become eligible for eviction
sooner. OpenClaw protects active sessions and those archived only by age
(`pruneAfter`). See
[Gateway session retention](drivers/kubernetes-compute/configuration.md#gateway-session-retention).

## Availability and failures

After authentication, lookup and exact-Agent authorization, OCC first checks for
the optional Compute capability. If it is absent, OCC returns `501`, including
for Docker and SSH Compute. Otherwise a stopped or deleting Agent, missing
running revision, or mismatched Compute owner returns `503` before endpoint
resolution. Compute maps `unsupported` to `501`, and `disabled` or `unavailable`
to `503`. Only `available` permits forwarding.

For `strands-box`, OCC also returns `503` before endpoint resolution while
[withdrawal of the running revision's Harness model Source](credential-sources/withdrawal.md#chat-after-model-source-withdrawal)
is pending. This guard does not apply to other Drivers or a Source used only for
Git or another API.

Kubernetes Compute supports the private route for single-cluster runtime
configurations. It rejects unsupported authority or topology before checking
opt-out, then checks route availability. Resolution is not a readiness probe:
connection failure returns `502`; an OCC deadline returns `504`. Authentication
fails with `401`. Hidden or missing Agents return `404`; a visible Agent without
`operate` returns `403`. Native application errors retain their native status
and body.

Requests are limited to 20 MiB and 60 seconds to receive the body (`413` and
`408`). Upstream connection establishment has a 10-second deadline; the admitted
request has a 10-minute deadline. A stricter native limit still applies. SSE
uses backpressure. Non-streamed replies up to 256 KiB wait for the final
admission check before committing response headers, so a pre-header check failure
or check timeout returns the normal `502` error envelope (and a connection or
request deadline returns `504`) without leaking body bytes. Streamed replies and non-streamed replies above 256 KiB commit headers
early, withhold the final 128 bytes until the check succeeds, and close the
connection on interruption rather than replacing it with an OCC error body.

The deadline aborts the upstream connection. The pinned runtime then ends the
turn within seconds; a command that is already running can finish in the
background. A response carries no bytes while tools run. A proxy or load
balancer in front of OCC whose idle timeout is shorter than such a silent
interval closes the connection first: the caller gets a connection reset,
not `504`.

OCC rechecks credential validity, principal status, permission and the selected
revision every 25 seconds and before ending the response. Each check has a
5-second deadline. A JSON caller can receive the entire body before the final
check. For HTTP 200 streams, OCC [holds the completion suffix](../flows/agent-http-chat.md)
until the check passes. Revocation, dependency
failure, stop, deletion, replacement or client disconnect aborts the upstream
connection. Aborting does not prove execution stopped or undo tool effects. A
request that waits behind a turn when its Gateway ends is not kept. Silence or
a connection error does not tell you whether the turn started. Before you retry
or continue, follow the [HTTP chat recovery steps](agents/interrupted-turns.md#http-chat-callers).

## Kubernetes configuration and audit

New Kubernetes Agent revisions default
`gateway.http.endpoints.chatCompletions.enabled` to `true`. Explicit `false`
disables this operation. The default applies when a revision starts; running
revisions are not modified. Authentication defaults to `trusted-proxy`.
Incompatible explicit modes or trusted-proxy settings fail before deployment.
The private proxy supplies identity and `operator.sessions.write`; required
headers and network isolation enforce that boundary. Its completion route
matches only the exact POST. Model-list, embedding and Responses routes are not
exposed by OCC chat.

A native SSE error can arrive after HTTP `200` and still end with `[DONE]`.
Clients must inspect error events; the terminator alone does not prove success.
Dedicated Codex streaming remains subject to the
[current qualification limit](../testing/agent-http-chat.md#current-pinned-runtime-qualification-limit).

OCC writes HTTP chat audit records directly to PostgreSQL (`occ.audit_events`),
subject to the 8 KiB JSON record limit and shared audit storage limit.

| Record                                                                                                | When OCC writes it                                                                                          |
| ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `openclaw.api.request.admitted`                                                                       | After authentication, before the handler starts. Control Plane audit must be on.                            |
| `openclaw.api.request.result`                                                                         | When Control Plane audit is on and OCC prepares an API response, such as a refusal before forwarding.       |
| `openclaw.agents.chat.admitted`                                                                       | After OCC checks permission and selects the revision, before forwarding. This applies with audit on or off. |
| `openclaw.agents.chat.completed`, `openclaw.agents.chat.failed` or `openclaw.agents.chat.interrupted` | Before calling `end` after the final check, or in interruption cleanup. Best effort, with audit on or off.  |

OCC must save the required admission records before forwarding the message.
If PostgreSQL cannot save them, OCC returns `503` without forwarding the
message. If OCC cannot check credentials, identity, or permission, it returns
`503` (`PERMISSION_CHECK_UNAVAILABLE` on the audit record when recorded; a
permission denial records outcome `denied`) and interrupts open requests at the
next check.

`openclaw.agents.chat.*` records identify the request, caller, authentication
method, Agent, Namespace, revision, timing, streaming mode, result,
`messageCount` (submitted `messages` entries), and, for interrupted relays,
`interruptionReason`. A result can include `completionIdHash`, a SHA-256 hash
of the completion ID returned by the Gateway. These records exclude message
text, response text, credentials, and raw conversation labels. The result
describes the relay decision, not confirmed delivery. Interrupted relays also
emit a local `http.chat_interrupted` operational log and increment
`occ_agent_chat_interruptions_total` before terminal audit persistence. If
writing a terminal record fails, OCC logs `http.audit_append_failed`; it cannot
undo the turn.

The [Agent audit API](../guides/topics/audit-log.md#read-an-agents-audit-events)
returns these records as `http_chat`. Their request ID connects admission and
result. The API adds `turnId` only when `completionIdHash` matches one recorded
session and turn for the same Agent and revision during the request. Missing or
ambiguous evidence leaves the link absent; delayed runtime records can delay
the link.

See the [operator procedure](../guides/agent-http-chat.md),
[Compute contract](drivers/compute.md), [source flow](../flows/agent-http-chat.md)
and [runtime verification requirements](../testing/ci/qa-advisory.md).
Implementation alone is not evidence that a deployment passes those runtime checks.
