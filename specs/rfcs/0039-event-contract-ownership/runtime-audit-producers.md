---
rfc: index.md
---

# Milestone 2 runtime audit

## Milestone 4 protected runtime observations

Runtime content travels to OCC over the private authenticated HTTPS listener. Keep
protected text out of the Gateway's metadata spool and plaintext retry queues; seal
volatile buffers under a process-local key. Tool arguments attach to the original signed
request. The public result hook identifies a logical call, not a native attempt;
record its output as `agent.tool_call.result_observed` with that call ID. Never
attach unqualified output to an attempt based on timing. v6 projects signed tool
facts using the same event IDs; v5 remains unchanged.
Unknown policy, unavailable hooks, transport drops, and ambiguous attempts are not
captured content and cannot prevent execution.

The permitted `llm_input` and `llm_output` hooks report turn-scoped model input and
response, with hook provenance and partial coverage. They do not identify a physical
request or retry. Received channel hooks report their actual run ID when supplied;
outbound hooks may report only a session key and success, which cannot prove delivery
or disambiguate concurrent turns. Verified Telegram edit updates produce
`agent.channel_message.edited` with `channel_message_edit`; explicit send failure
produces `agent.channel_message.failed`. Attachment observations contain details only, never
bytes, paths, or links. Dedicated OpenClaw worker hook coverage requires independent
verification; do not infer it from Gateway hooks or saved assistant text.

### Supported content boundaries

| Path                                   | Observation and protected kind                                                                     | Limit                                                                                                                                                                                                         | Proof at `53094509`                                                                        |
| -------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| OCC HTTP chat                          | Existing admitted/completed record; `http_message_list` and observed relay output                  | HTTP submission and relay are not runtime start or delivery. Interrupted or unsupported output is unavailable.                                                                                                | Installed, including retained reads                                                        |
| Gateway original user row              | `agent.message.received`; `message_input`, provenance `committed_user_message`                     | Publish only after terminal linkage confirms one newly committed user row for the run. Hidden, blocked, steering, internal, ambiguous, or unlinked inputs are excluded.                                       | Installed embedded; exact committed history ID after session deletion                      |
| Gateway saved assistant reply          | `agent.message.saved`; `message_output`, provenance `committed_assistant_reply`                    | Visible text and approved attachment details only; no reasoning or unknown blocks. Requires a matching committed assistant row and successful settlement in the same run generation. Storage is not delivery. | Installed embedded; exact committed history ID after session deletion                      |
| Embedded OpenClaw and Codex App Server | `agent.model_input.observed` / `agent.model_response.observed`; `model_request` / `model_response` | Permitted public hooks, turn granularity, partial coverage. No physical request body, retry, or attempt ID is inferred.                                                                                       | Installed for both paths                                                                   |
| Gateway tools                          | Signed request arguments; `agent.tool_call.result_observed` output                                 | Result hook proves the call ID, not the native attempt. Approval, authorization, and signed attempt facts remain separate.                                                                                    | Installed healthy and scoped outage; exact capture or affected-event gap, plus call result |
| Supported channels                     | Receive and explicit send result; `message_input`, `message_output`, `attachment_details`          | Event provenance and supplied IDs only. Send success does not establish downstream delivery; outbound run IDs are often absent. Attachment bytes, paths, links, and unavailable filenames are excluded.       | Installed offline Slack receive/send exchange; other providers unproved                    |
| Telegram edits                         | `agent.channel_message.edited`; `channel_message_edit`                                             | Only `edited_message` and `edited_channel_post` provider updates.                                                                                                                                             | Synthetic hook tests; no installed Telegram run                                            |
| Explicit channel send failure          | `agent.channel_message.failed`; attempted `message_output`                                         | Only `message_sent.success === false`; unknown success is not failure.                                                                                                                                        | Synthetic hook tests; no installed failed-send run                                         |
| Dedicated OpenClaw worker              | Existing model/attempt metadata and committed transcript observations where attributed             | Gateway conversation-hook forwarding and protected worker model payloads are not verified.                                                                                                                    | Unproved/unsupported content boundary                                                      |
| Other channel/provider operations      | None without an attributed supported signal                                                        | Acknowledgements, deletions, other edits, unobservable failures, physical retries, and downstream delivery remain unsupported.                                                                                | Unsupported unless attributable public hooks exist                                         |

The content switch is checked by the receiver for every write. Conversation hooks
also require the deployed plugin's conversation-access permission; enabling that
permission for an existing revision requires redeployment. A policy change alone
does not enable a hook that the deployed runtime cannot expose.

An Installation administrator enables Control Plane audit once. Users deploy
Agent revisions and send messages as usual. An authorized audit reader can
find the session, turn, and model calls for each audited revision.

## Kubernetes Compute Driver

Use the existing Installation audit setting to select runtime audit.
Installation composition supplies the Kubernetes Compute Driver with the
managed audit endpoint, its TLS trust configuration, and access to register
and revoke audit producers. The endpoint is private to the Installation.
Users supply no audit endpoint or credential when they deploy a revision.

Before starting an audited revision, Compute must register its producer with
OpenClaw Control Plane (OCC). Registration identifies the exact Installation,
Namespace, Agent, revision, and producer. Compute provisions a credential for
that registration and gives it to the reporting component. It can retry
preparation for the same revision without creating a second registration.
Compute revokes the registration when it stops or retires the revision.
Changing `controlPlaneAudit.enabled` takes effect when Agents are deployed or
redeployed.

## Event producers

Use the existing runtime image for each mode. Add a recorder where the
runtime starts a turn or observes model execution. Link each model observation
to the turn that caused it. Give each HTTP attempt a distinct ID, keeping the
call ID across retries within a call when the runtime reports them.

- Embedded OpenClaw runs the turn and sends model requests inside the Gateway,
  reporting sessions, turns, model calls, and HTTP attempts.
- Dedicated OpenClaw runs in a Sandbox. The worker publishes model call and
  attempt events on `openclaw.worker.model` to the Gateway and commits saved
  model responses and assistant errors with turn metadata.
- Dedicated Codex sends model requests from the App Server. Its connection to
  the Gateway reports sessions, turns, and observed model responses.

Compute gives the credential to the Gateway. The credential identifies one
revision. OCC trusts that revision to report its own activity. Code with the
same operating system identity as a reporter can affect its records. This
includes tools that run under that identity. A compromised revision can
omit or falsify its own observations. OCC must prevent it from writing for
another revision or using the credential to read records.

## Write and read behavior

Runtime content loss uses an immutable revision-scoped batch identity. The receiver commits one gap row per batch and updates independent health only once; confirmed local drops use exact loss counts, while missing HTTPS acknowledgements use unconfirmed counts and unknown accuracy. A lost acknowledgement retries the observation, never the tool or model effect. A singleton may name only the receiver-derived opaque event ID. Shutdown gives metadata and encrypted content a shared bounded flush, then attempts final reporting of discarded content.

OCC authenticates each producer and obtains its scope from the saved
registration. It rejects events for another revision and actions outside the
producer's role. OCC uses the existing PostgreSQL audit log, stopping Gateway
runtime inserts at 90 % of the shared audit storage limit so control-plane
records retain headroom.

For [HTTP chat](../0040-agent-chat-completions.md#iam-trusted-proxy-and-audit),
OCC writes `openclaw.agents.chat.*` directly to the PostgreSQL audit log.
OCC checks access and the running revision before forwarding, and queues the
[admission observation](index.md#3-reuse-state-and-postgresql) independently. OCC never repeats a chat request to recover an event.

The Gateway queues runtime events on the Agent's persistent Gateway volume
and sends them to OCC in the background. The turn can start without
confirmation from PostgreSQL. The queue survives Pod replacement.
Deleting the Agent removes the queue.

Send an event only for its original revision, source, and endpoint. Remove
it when OCC confirms delivery. Retry network errors and HTTP 401, 408, 429,
and 5xx. Hold other refusals for manual retry.

Refuse a new event if at least 256 are pending for its revision, source, and
endpoint, or at least 512 are pending for the Agent. Keep up to 64 held events
separately. Discard held events in the order they entered the queue. Manual
retry moves a held event back to pending once a pending slot is free, keeping
the queue within its capacity bounds. If the queue is
full or unavailable, chat continues. The Gateway warns that events may be
missing.

Report a session start when OpenClaw emits `session_start` for a new session.
An empty chat or a first message can create a session without this event.
Record each observed turn start and result with its session and turn IDs.

Give each execution attempt a new ID. Keep the event ID when retrying
delivery. OCC accepts identical copies as one record and rejects a different
record with the same ID. A missing turn result leaves the outcome unknown.

Return runtime records through the Agent audit API. Keep the exact Agent grant
check and apply the [disclosure policy](index.md#4-protect-content-separately) to every page. The payload
contains event metadata. The parent RFC defines the separate work for
protected prompt and response storage.

## Acceptance criteria

1. Enable audit once in a disposable installation. Deploy and chat with an
   embedded OpenClaw Agent, a dedicated OpenClaw Agent, and a dedicated Codex
   Agent. Repeat after deploying a new revision of each Agent.
2. Use the Agent audit API to find the exact revision, session, turn, and model
   observations from the normal chat workflow (model calls and HTTP attempts for
   embedded and dedicated OpenClaw; model responses for dedicated OpenClaw and
   dedicated Codex). Confirm the same events in PostgreSQL. Confirm that a
   reader without the Agent grant receives no page.
3. Cancel a real turn and interrupt a producer during delivery. Restart the
   producer and retry a delivery. Confirm that a repeated delivery keeps the
   event ID, a new model attempt has a new ID, and a missing result remains
   unknown.
4. Reject a write for another revision and a write after revocation. Check
   that the credential gives no read access.
5. Temporarily refuse the PostgreSQL write for `openclaw.runtime.turn.started`.
   Confirm that the user receives a reply. Restore writes. Confirm that
   the API returns the original event ID once, with no extra model request.
6. Replace the Gateway Pod with an event held for retry. Confirm that the
   operator can retry delivery for the original revision only. Fill the
   queue and confirm that chat continues with a Gateway warning.
7. Disable audit, deploy a new revision, and repeat the normal chat workflow.
   Confirm that the workflow succeeds and creates no runtime audit records.
