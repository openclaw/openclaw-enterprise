# Tool, approval, and send audit

Use the [Agent audit API](audit-log.md#read-an-agents-audit-events) to trace
tool calls, policy reviews, network decisions, and authorized sends. See
[Agent runtime activity](audit-log.md#agent-runtime-activity) for session, turn,
and model records.

## Tools, approvals, and policy

To choose how the Gateway and managed MCP record tool calls for a new Agent
revision, set
[`controlPlaneAudit.toolDelivery`](../../reference/settings/production.md#control-plane-audit)
in Helm. Leave it out to keep current behavior. Fresh installations leave audit
off. An audited Gateway defaults to `require_ack`. In every mode, a separate policy
controls audit capture of HTTP chat messages.

| Mode          | What happens before a covered tool runs                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `require_ack` | OCC must acknowledge the required records. The Gateway refuses the call if it receives no acknowledgment.                      |
| `async`       | The Gateway tries to queue records locally. A permitted call can run even if the queue is full or the recorder is unavailable. |
| `none`        | Skip tool records, including policy, approval, worker observations, and content links. Keep other enabled records.             |

The setting requires Control Plane audit, managed routing, and a Kubernetes
Gateway on the control cluster. Upgrade the controller and worker before
the API admits revisions with this choice. Verify support in the Gateway
image and its managed MCP policy if you use it. Older audit plugins reject
the new configuration key. An incompatible image can interrupt service
because Compute replaces the Gateway before it verifies readiness.

For a new revision, Compute saves whether to collect runtime audit even when
you omit the setting. A revision admitted with collection off stays off if you
enable the receiver later. If collection was on, restore the receiver before
preparing or restarting that revision. Deploy a new revision to change the
choice. Changing modes does not erase records or cancel queued deliveries.

For older revisions without a saved choice, Compute uses the receiver setting
at preparation. If the retained Gateway ConfigMap has a different audit
setting, preparation fails with `invalid immutable Kubernetes ConfigMap`.
Restore the previous receiver setting or deploy a new revision.

OCC checks live records, protected content and replay against the **original** revision. A
successor can deliver an older revision's queued tool records even if the
successor uses `none`. OCC returns HTTP `403` for tool records from a `none`
revision and admission records from an `async` revision. The Gateway holds
refused queue entries for inspection. Check the producer version before
[retrying delivery](audit-log.md#recover-delayed-runtime-events).

Check the Gateway log for missing records. A later successful delivery or an
empty queue cannot prove that all earlier events arrived. Policy, human review,
cancellation, and native duplicate checks still apply. The setting leaves HTTP
chat admission, State writes, disclosure checks, and send receipts unchanged.

Follow a tool call by revision, session, turn, and `toolCallId` (for example, a
[hosted MCP plugin](plugins-configure.md#configure-a-hosted-mcp-plugin) set to
**Every action** approval). Without a verified turn, a managed MCP call carries
revision scope only; without a verified native ID, its `local-` ID groups one
dispatch. For short names in the table, add the `openclaw.runtime.` prefix.

| Action                          | Recorded fact                                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------------------------ |
| `tool_call.requested`           | Caller requested the named tool.                                                                 |
| `policy.decided`                | Policy allowed, required review, or refused the request.                                         |
| `approval.requested`            | Review requested (`approvalId`). The approval dialog might never open.                           |
| `approval.resolved`             | Review decision (human decisions may include `reviewerId`).                                      |
| `tool_attempt.admitted`         | OCC committed the required admission. The runtime might never receive the reply.                 |
| `agent.tool_attempt.authorized` | The managed MCP policy permitted the attempt after any required approval.                        |
| `tool_attempt.started`          | Managed policy began dispatch, or the runtime reported start.                                    |
| `tool_attempt.completed`        | Outcome for that `attemptId`.                                                                    |
| `tool_content.linked`           | Eligible history link; read via the [content request](audit-log.md#open-the-message-for-a-turn). |

`observedBy` names the reporter: `managed_mcp` (managed MCP policy),
`gateway_hook` (pre-dispatch check), or `runtime` (runtime observations; the
only source permitted to emit automatic reviews). A duplicate native attempt
is refused independently of policy. The managed approval dialog and the
runtime report human decisions. Shared credentials cannot identify an
individual reviewer. Native call IDs are caller-supplied.
Codex omits internal retries.

For managed MCP, match authorization, admission, start and completion by
`attemptId`. The policy queues authorization separately. Only `require_ack`
records admission. A lost reply stops dispatch even if you see the admission.
Without a start or completion, execution or outcome can remain unknown.

- **Embedded OpenClaw and dedicated Codex:** with `require_ack`, turn-scoped calls wait for durable
  `tool_attempt.admitted` (managed MCP also requires durable request, policy,
  and approval writes) and fail closed when OCC cannot write, including past the
  90 % [headroom tier](audit-log.md#manage-audit-storage).
- **Dedicated OpenClaw workers:** Sandbox shell, file, browser, and computer
  tools skip the Gateway hook, report asynchronously (`runtime`), and run during
  audit outages. With `none`, the Gateway skips those observations too.
  Gateway-hosted tools (`sessions_spawn`) and managed MCP follow the selected
  mode. When collecting, OCE omits wrapper Code Mode `exec` starts only on
  dedicated OpenClaw workers. Inner tool calls keep separate records.

Automatic reviews set `reviewTrigger` (`unavailable` when omitted, including
Codex Guardian). Identical automatic verdicts deduplicate; a `classifierReason`
link appears only when one matching automatic `approval.resolved` row exists for
that revision, call, tool, and `approvalId` with matching status and no conflict.

With `none`, the Gateway and managed MCP skip tool records, including
arguments, results, reviews tied to a call, reasons and links. The Gateway
also omits `historyMessages`, `tools` and `lastAssistant` from model records
because they can contain calls, results or reasoning. It can still capture
the prompt, system prompt, image count and assistant text.

Even with `none`, OCC can save submitted HTTP chat messages when protected
capture is on. The encrypted `http_message_list` can include structured
arguments in an assistant's `tool_calls` and results in `tool` messages.
Ordinary prompts and replies can repeat both. Restrict access to this history.
A submitted call does not prove that a tool ran.

To stop saving protected copies of these messages, set `enabled` to `false`
in the Installation capture policy or a permitted Namespace override. Verify
the [effective capture policy](audit-log.md#read-captured-content) before
accepting messages. Disabling capture leaves earlier records and Gateway
history unchanged.

## Linked tool content and filtering

With direct `read_audit` and `read_audit_content` grants on the Agent, fetch
`tool_content.linked` fields via the
[content request](audit-log.md#open-the-message-for-a-turn):

- **`arguments`:** `path` for file tools (`read`, `write`, `edit`, `delete`,
  `read_file`, `write_file`, `delete_file`), or simple file commands (`cat`,
  `ls`, `head`, `tail`, `stat`, `wc`, `pwd`, `rm`, `touch`, `mkdir`, `rmdir`,
  `cp`, `mv`, plus Codex `bash -c` wrappers) and optional `cwd` for `exec`
  (Codex `bash`/`exec_command` normalize to `exec`).
- **`classifierReason`:** trimmed rationale from a terminal automatic review
  (`approved`, `denied`, `timed_out`, `aborted`) in the last 16 reviews on a
  `toolResult`, max 2,000 UTF-16 code units.

Fields are capped at 4 KiB (UTF-8), checked raw and NFKC-normalized (after
`Denied: `), and withheld when matching:

- `[A-Za-z0-9+_-]{20,}` mixing case and digits; 32–64-char hex keys mixing
  letters and digits; or non-path ≥36-char base64 tokens with ≤2 `/` (AWS-style
  keys) mixing case and digits.
- Bearer/Basic headers, PEM private-key headers, prefixed API tokens, or control
  characters.
- Credential words (`password`, `passwd`, `secret`, `token`, `api key`,
  `access key`, `private key`) in prose, or credential substrings in paths or
  commands (e.g. `api_token.txt`).
- URLs (`scheme://`), flags other than `--help`/`--version`, or structured,
  escaped, or URL-encoded delimiters (`:`, `=`, `{`, `}`, `["`, `['`, escapes,
  `%22`/`%27`/`%3a`/`%3d`/`%5c`/`%7b`/`%7d`, colon lookalikes).

No filter catches every secret in prose; restrict `read_audit_content`. A file
path does not prove Sandbox access succeeded.

<a id="recover-local-tool-audit-state"></a>

On `Runtime audit could not start`, check the configured mode. With
`require_ack`, the Gateway refuses gated tools. With `async` or `none`,
permitted tools can run. Worker Sandbox tools can run in all three modes.
Check the destination, key, queue directory, and permissions. Fix and restart the Gateway.
See [Recover delayed runtime events](audit-log.md#recover-delayed-runtime-events).

## Network decisions and external sends

The optional [OpenShell exporter](openshell-audit.md) reports network decisions
after enforcement for enrolled Sandboxes. Outages can leave gaps.

For Repository broker requests, use the `receiptId` from a `repository_send`
observation to check the outcome with the broker. Earlier `egress_send` events
identify sends through the retired Proxy by `senderId`, `senderGeneration`,
`instanceId`, `useId`, and `attemptId`. Native Credential Proxy requests do not
produce these events.
