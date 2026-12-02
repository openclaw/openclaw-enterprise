# Read runtime audit events

Use the [Agent audit API](audit-log.md#read-an-agents-audit-events) to investigate
a session, turn, tool request or review. For missing records, check the
[delivery queue](audit-log.md#recover-delayed-runtime-events).

## Sessions, turns and model attempts

Enable [Control Plane audit](../../reference/settings/production.md#control-plane-audit)
with Helm-managed Gateway routing. Each Gateway on the control cluster
gets the `oce-runtime-audit` plugin and a revision credential.
Disabling the plugin prevents setup.

Changing the setting can restart Gateways and dedicated Codex workers. A turn
can fail or use the old setting during restart. If maintenance fails, restore
the original deployer's permission and deploy the Agent.
`GATEWAY_AUDIT_MAINTENANCE_FAILED` means scheduling failed. The worker retries
after 30 seconds and can continue credential cleanup.

| Action                                     | What the Gateway observed                                                                 |
| ------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `openclaw.runtime.session.started`         | New session. Empty chats and sessions created by a first message can lack this record.    |
| `openclaw.runtime.session.ended`           | Session deletion.                                                                         |
| `openclaw.runtime.turn.started`            | Start of a turn.                                                                          |
| `openclaw.runtime.turn.completed`          | Final turn result in `details.outcome`.                                                   |
| `openclaw.runtime.model_call.started`      | Start of an OpenClaw or dedicated Codex model call.                                       |
| `openclaw.runtime.model_call.completed`    | OpenClaw result for the same `modelCallId`.                                               |
| `openclaw.runtime.model_attempt.observed`  | OpenClaw or dedicated Codex HTTP attempt.                                                 |
| `openclaw.runtime.model_response.observed` | Dedicated OpenClaw or Codex response. `responseIdHash` identifies the provider response.  |
| `openclaw.runtime.model_error.observed`    | Dedicated OpenClaw worker saved an assistant error. `errorCode` can give the HTTP status. |

Each turn includes `sessionId` and `turnId`. Recovery can reuse turn IDs.
Without a result, the outcome is unknown.
OCE hashes IDs that fail format checks or exceed
256 characters. [Message links](audit-log.md#open-the-message-for-a-turn) require
original session and message IDs but allow hashed turn IDs.

Group a turn's HTTP attempts by revision and `modelCallId`. Each has a
`model`, `provider` and unique `modelAttemptId`. `attempt` starts at 1 per call.
`httpStatus` comes from response headers. `TRANSPORT_ERROR` means failure before
headers. HTTP 200 cannot confirm stream completion. Different call IDs
cannot prove a retry.

- Embedded OpenClaw reports OpenAI Responses, Chat Completions and Anthropic
  Messages attempts. The full `traceparent` must match a model call. Background
  session recap calls are not reported. A trace exporter can prevent a match.
- A dedicated OpenClaw worker reports the start, HTTP attempts and result of
  each call, and the saved response or error.
- Dedicated Codex requires a managed Pod on the control cluster with a
  direct Gateway connection. Codex in an OpenShell Sandbox does not meet
  this condition and reports only responses. An HTTP 503 retry can share the call ID.
  A stream retry starts a new call. Call starts can appear after the request.
  Check Gateway logs for reporting warnings.

Attempts can arrive after the result. WebSockets, failures before sending,
missing traces and ambiguous matches can leave gaps. Restart or overflow
can erase attempts before the [Gateway queues them](../../flows/audit-ledger.md#7-a-gateway-reports-work-for-one-revision).

The Gateway queues events locally and sends them in the background.
Chat continues if PostgreSQL cannot save a runtime event.

For HTTP chat, OCC saves admission records in a
[queue on the API's persistent volume](../agent-http-chat.md#retry-delayed-http-chat-audit-records).
OCC can queue a chat result during a PostgreSQL outage. It still needs
PostgreSQL to check access and the Agent revision.

## Tools, approvals, and policy

For example, [configure Slack search](plugins-configure.md#configure-slack-search)
with **Every action** approval. Find the tool request in the Agent audit API.
Use the same revision, session, turn and `toolCallId` to follow that call.
Without a verified turn, a managed call has only revision scope.
When a managed call has no verified native ID, a `local-` ID groups only the
records for this dispatch. Do not use it to find a different call in chat. Each action has the
`openclaw.runtime.` prefix.

| Action                   | What the record shows                                                                                                              |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `tool_call.requested`    | The Agent requested the named tool.                                                                                                |
| `policy.decided`         | The policy allowed the request, required review, or refused it.                                                                    |
| `approval.requested`     | The reviewer received a request. Each review has an `approvalId`.                                                                  |
| `approval.resolved`      | The decision for that review. A human decision can identify the reviewer.                                                          |
| `tool_attempt.admitted`  | OCC saved admission for the attempt. Further checks can refuse execution.                                                          |
| `tool_attempt.started`   | The managed policy began dispatch, or OpenClaw reported that the tool started.                                                     |
| `tool_attempt.completed` | The observer reported the result for that `attemptId`.                                                                             |
| `tool_content.linked`    | A saved message identifies the call. Use the [content request](audit-log.md#open-the-message-for-a-turn) to read permitted fields. |

`observedBy` tells you who reported the record. `managed_mcp` is the managed
tool policy. `gateway_hook` is the check before OpenClaw dispatches a tool.
`runtime` reports what the runtime observed. Missing admission or completion
leaves the result uncertain. A refusal stops that attempt. A retry has its own
attempt ID if the runtime supplies one.

Admission applies only to tools that run where the Gateway can check them.
For embedded OpenClaw and dedicated Codex, a tool call in a turn waits for
`tool_attempt.admitted` and is refused if OCC cannot save it. A dedicated
OpenClaw worker runs its shell, file, browser and computer tools in its
Sandbox without that check. They are only observed: they have `runtime`
records sent after the tool starts, and they run even when OCC cannot save
records. Its tools that run on the Gateway, such as `sessions_spawn`, are
checked. Code Mode `exec` has no record; each tool that it calls has its own.

For automatic review, `reviewTrigger` states which check required the review.
`unavailable` means the reporter did not supply the check. This includes Codex
Guardian reviews. A linked reason explains the decision. It can be absent even
when the trigger is known. OCE checks that one saved result matches one
automatic decision for that tool call and review ID. An identical decision
can arrive twice. OCE counts it once, even after a Gateway restart.
If two messages claim the same review or two decisions disagree, OCE hides
the link when it receives the conflict. An old link then stops working.
While the Gateway waits for the tool name, it can track eight candidate
names for a review. If it sees a ninth name, it withholds the reason even
after restart. Another review has its own limit.

A decision can also arrive before the tool name. The Gateway saves up to
eight pending review IDs per tool call. After restart, a tool start can
recover those decisions. For an extra review, the Gateway can record a
repeated decision after the tool starts. It withholds that review's reason.

OCE withholds structured data, labeled values and most command flags.
It also withholds a path or command that contains a credential word such
as `token` or `secret`, also inside a file name.
It permits a leading `Denied: ` status. This can hide harmless text
such as `ls -l` or a time. The filter cannot
identify every secret in ordinary text. Limit access to review reasons.
Shared credentials cannot identify a human reviewer. OpenClaw supplies a
private decision, and OCE uses it to identify the reviewer.
Its tool call ID comes from the requester, so a dedicated worker or plugin
can name another call of the same turn. An automatic OpenClaw exec review
records `approval.resolved` with `reviewerType: auto`. OCE has no screen for
human exec approval: an `ask` exec fails with `missing scope: operator.approvals`.
Codex does not report each internal tool retry. A tool request for a
file cannot prove that the Sandbox let the Agent open it.

### Recover local tool audit state

The Gateway keeps three SQLite files beside the delivery queue. Each
file is on the Agent's state volume. The files survive a Gateway restart.
The Gateway does not wait for the disk on each write. If the node
crashes, the queue and these files can lose the writes of the last moments.

- `native-attempts.sqlite` stores each native attempt ID as a hash. It
  prevents a second admission of the same attempt. Its limit is 64 MiB.
  When the file is full, the Gateway deletes the 8,192 oldest attempt
  IDs, completed attempts first, and warns. A deleted ID can be admitted again.
- `review-links.sqlite` matches messages to decisions. It also holds
  signed updates until the queue accepts them. Its limit is 16 MiB.
- `review-guard.sqlite` records which review links must stay closed.
  Before the Gateway sends a link, it saves a signed event here that can
  close the link. Its limit is 16 MiB.

Every hour the Gateway deletes rows older than 30 days, except unsent
updates and link closures. No OpenClaw run lasts longer than 24.8 days.
Allow extra space for SQLite journals. These files contain no reason text.
The Gateway hashes sensitive review IDs and omits sensitive message IDs.
A hash cannot open a message. The queue's `status` and `retry` commands
do not clear the files.

If native attempt storage fails, the Gateway refuses new attempts with
native IDs. Restore storage and restart the Gateway.

If the Gateway log shows `Runtime audit could not start` with a reason, the
Gateway refuses the tool calls it checks. For example, the queue directory must not have
group or other permissions. Correct the cause and restart the Gateway.

If review storage fails, a decision can be missing. The Gateway blocks
the affected reason link across restarts. It sends a saved event to close
an existing link. Until OCC receives that event, the old link can still
open. If the queue is full, the Gateway tries again when space is available,
at startup and every 15 seconds. If one revision cannot queue a closure,
the Gateway tries the other revisions. No new review is necessary.

If the guard cannot record the affected review, the Gateway disables
reason links for that revision. Keep the `review-disabled-*` marker.
Restore storage and deploy a new revision to get new reason links. Do not
clear the hold on the old revision. If the volume cannot accept any writes,
even the hold can be lost. Stop the affected revision and restrict content
access until the operator verifies the records.

If a review file reaches its limit, stop all writers to the Agent's volume.
Back up each database with SQLite. Remove state only for revisions that
can never run again. Confirm that their workloads are gone and their
credentials are revoked. Keep pending updates in `review_outbox` and
pending link closures in `review_guard`. Keep related rows in
`unbound_reviews` and `review_guard_revisions` until delivery finishes.
A stopped revision can run again. Keep its rows.
If you cannot verify retirement, contact the operator.
Do not delete the databases or volume. Deletion removes the record of
blocked links. Restart the Gateway and verify a new attempt and a review
link. SQLite can reuse pages even if the file size does not change.

## Network decisions and external sends

The optional [OpenShell security event exporter](openshell-audit.md) reports
supported network decisions after enforcement. OCC links the decision to the
enrolled Sandbox and revision. Exporter outages can leave gaps.

OCC records repository or egress authorization with the existing send receipt.
Use `receiptId` for a repository send or the sender, generation, instance, use,
and attempt IDs for egress. Check the receipt owner for the outcome before
repeating a send whose result is unknown.
