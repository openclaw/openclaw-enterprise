# Read runtime audit events

Use the [Agent audit API](audit-log.md#read-an-agents-audit-events) to investigate
a session, turn, tool request or review. For missing records, check the
[delivery queue](audit-log.md#recover-delayed-runtime-events).

For session, turn, and model records, see [Agent runtime activity](audit-log.md#agent-runtime-activity).
That section also explains which events each runtime reports and when audit-setting changes take effect.
[HTTP chat audit records](../../reference/agent-http-chat.md#kubernetes-configuration-and-audit)
are written directly to PostgreSQL.

## Tools, approvals, and policy

For example, [configure Slack search](plugins-configure.md#configure-a-hosted-mcp-plugin)
with **Every action** approval. Find the tool request in the Agent audit API.
Use the same revision, session, turn and `toolCallId` to follow that call.
Without a verified turn, a managed call has only revision scope.
When a managed call has no verified native ID, a `local-` ID groups only the
records for this dispatch. Do not use it to find a different call in chat. Each action has the
`openclaw.runtime.` prefix.

| Action                   | What the record shows                                                                                                              |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `tool_call.requested`    | A caller requested the named tool.                                                                                                 |
| `policy.decided`         | The policy allowed the request, required review, or refused it.                                                                    |
| `approval.requested`     | A review was requested. Each review has an `approvalId`.                                                                           |
| `approval.resolved`      | The decision for that review. A human decision can identify the reviewer.                                                          |
| `tool_attempt.admitted`  | OCC saved admission for the attempt. Further checks can refuse execution.                                                          |
| `tool_attempt.started`   | The managed policy began dispatch, or the runtime reported that the tool started.                                                  |
| `tool_attempt.completed` | The observer reported the result for that `attemptId`.                                                                             |
| `tool_content.linked`    | A saved message identifies the call. Use the [content request](audit-log.md#open-the-message-for-a-turn) to read permitted fields. |

`observedBy` tells you who reported the record. `managed_mcp` is the managed
tool policy. `gateway_hook` is the Gateway’s check before tool dispatch.
`runtime` reports what the runtime observed. Missing admission or completion leaves the result uncertain. A refused duplicate
does not stop the original attempt, which can still finish. The Gateway records
the refusal as `gateway_tool_audit`, unless the caller aborted. A retry has its
own attempt ID if the runtime supplies one.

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

To read a linked reason or tool field, obtain the required direct Agent grants and
use the [content request](audit-log.md#open-the-message-for-a-turn). OCE filters
credential labels, structured values, command flags, and key-like strings, but
the filter cannot identify every secret in ordinary text. Limit access to review
reasons. A tool request for a file does not prove that the Sandbox allowed the
Agent to open it. Shared credentials cannot identify a human reviewer; OpenClaw
reports human decisions through a private decision event. The requester supplies
its tool call ID, so a dedicated worker or plugin can name another call in the
same turn. Codex does not report each internal tool retry.

### Recover local tool audit state

The Gateway keeps three SQLite files beside the delivery queue on the Agent's
state volume. They survive a Gateway restart. A node crash can lose recent
writes.

- `native-attempts.sqlite` stores each native attempt ID as a hash. It
  prevents a second admission of the same attempt. Its limit is 64 MiB.
  When the file is full, the Gateway warns and deletes up to 8,192 old
  completed or refused IDs, or admitted or started IDs if none are available.
  It does not evict pending IDs. A deleted ID can be admitted again.
- `review-links.sqlite` matches messages to decisions. It also holds
  signed updates until the queue accepts them. Its limit is 16 MiB.
- `review-guard.sqlite` records which review links must stay closed.
  Before the Gateway sends a link, it saves a signed event here that can
  close the link. Its limit is 16 MiB.

On first use and at most once per hour, the Gateway prunes rows older than
30 days. Unsent updates and required link closures retain their state.
Allow extra space for SQLite journals. These files contain no reason text.
The Gateway hashes sensitive review IDs and omits sensitive message IDs.
A hash cannot open a message. The queue's `status` and `retry` commands
do not clear the files.

If native attempt storage fails, the Gateway refuses new attempts with
native IDs. Restore storage and restart the Gateway.

If the Gateway log shows `Runtime audit could not start` with a reason, the
Gateway refuses the tool calls it checks. Check the reported cause, correct it, and restart the Gateway. Startup repairs
group or other permissions on a queue directory owned by the Gateway user; it
refuses an invalid owner, path, or queue file.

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
If you cannot verify retirement, keep the rows and escalate to the storage owner.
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
