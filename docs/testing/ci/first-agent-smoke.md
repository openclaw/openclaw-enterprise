---
kind: reference/ci
tags: [human_verified]
# Backfilled from the verification tag recorded in 17ff921c5.
last_verified: "2026-11-04"
---

# First Agent Smoke

## Overview

First Agent Smoke installs the Kubernetes platform from images built from the checkout
and exercises embedded OpenClaw and dedicated Codex Agents. It uses a simulated
model provider, so it tests deployment, chat, logs, stop/start, and saved workspace edits
without proving access to a real model service.

<a id="when-it-runs"></a>

## Trigger

This is a job in the CI workflow, selected when CI Impact chooses `full` mode.
Documentation-only and recognized test-only changes skip it. CI also runs on
`main` pushes, merge groups, and manual dispatch.

In hosted CI, the job reuses the same verified runtime artifact as the four
ordinary image lanes. It adds test trust to the runtime and pushes that image
and the controller to its existing local registry. The simulated provider uses
the pinned Node base, copies the WebSocket package from the verified runtime,
and loads into the job's Docker engine. All installation, chat and lifecycle
checks still run.
See [shared runtime images](run-lanes.md#shared-runtime-image-in-ordinary-ci) for
artifact verification and rerun behavior.

The job is outside `CI Required`, so its failure does not fail that merge gate.
A failed main-push CI workflow can still block standalone container and CLI publication,
which require successful CI for their source.

## Scenarios

The [smoke script](../../../scripts/ci/first-agent-smoke.ts) owns these checks;
it does not use a suite manifest.

| Setup and action                                                                   | Expected outcome                                                                                                                                                                          | Source                                                                              |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Build the checkout images and run Kubernetes-only Local Setup.                     | Installation becomes available with the selected images.                                                                                                                                  | Smoke script: `buildImages` and `startLocalSetup`.                                  |
| Create an embedded OpenClaw Agent and a dedicated Codex Agent; send chat requests. | Both Agents return the expected simulated-provider response. The audit API shows when each turn started and finished.                                                                     | [First-Agent helper](../../../scripts/first-agent.ts) and smoke script: `chatTurn`. |
| Read gateway logs and dedicated Agent logs through the CLI.                        | `occ agent logs` returns nonempty logs for the selected sources.                                                                                                                          | Smoke script: `readLogs`.                                                           |
| Withdraw public Git reader access and deploy a revision without that access.       | The old workload and policy are removed and open connections close. The retired revision and the successor without reader access make no further reads; the control Agent retains access. | Smoke script: `proveRetirement`.                                                    |
| Write and read Codex `USER.md`, then stop and start both Agents.                   | Stopped Pods terminate and new revisions start. Before another write, the Codex file matches the saved edit. A new edit also reads back exactly, and both Agents can chat.                | `checkCodexWorkspaceFile`, `stopAgent`, `deployAgent`, and `chatTurn`.              |
| Stop PostgreSQL during an embedded OpenClaw HTTP turn. Replace the API Pod.        | OCC interrupts the request and keeps the audit record on disk. After recovery, PostgreSQL stores the original ID once. The model receives no extra request.                               | Smoke script, `http-chat-audit-recovery` stage.                                     |

<a id="run-it"></a>

## Execution

Use the CI job on a code/configuration change for a hosted run. For local
reproduction, use a disposable host with the workflow's Docker, Kubernetes,
Helm, Go, and Node tooling. The script uses named containers, a local registry,
and a disposable cluster; select a distinct
[smoke slot and directories](#local-isolation) before concurrent runs.
It needs no real model credentials.

From the repository root:

```sh
pnpm cli:build
node scripts/ci/first-agent-smoke.ts images
node scripts/ci/first-agent-smoke.ts run
```

The second command builds images; `run` requires those build results. Do not
substitute a production cluster for the script's disposable installation.

Image build commands have a 40-minute budget. The protected prepared-Git job
allows 120 minutes for image builds and its installed proof; the ordinary
artifact-backed smoke job allows 40 minutes. These are cancellation limits,
not expected durations.

### Local isolation

Keep the same directory and slot for `images` and `run`. Only a distinct slot
isolates host-wide names; changing the directory alone does not.

| Setting                           | Default                                                       | Purpose                                                                                                       |
| --------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `OCC_FIRST_AGENT_SMOKE_DIRECTORY` | `$RUNNER_TEMP/first-agent-smoke`, or `/tmp/first-agent-smoke` | Images, certificates, and Local Setup state.                                                                  |
| `OCC_FIRST_AGENT_SMOKE_SLOT`      | `0`                                                           | `0`–`31`; selects distinct cluster, registry, and model names, port, and subnet. Also vary development ports. |

## Results and limits

Inspect the **Build checkout images** and **Install, deploy, chat, stop and start**
steps. The script prints named stages, timing, assertions, and failure diagnostics.
An image build alone is not a passing lifecycle check. Verify that the run
completes, including cleanup, before reporting success.

Search for `wait observed` and the deployment label. Each line records the first
poll that sees a signal. Signals include `deployment-succeeded`, `active-revision`,
and selected previous-attempt codes. The selected codes are
`PREDECESSOR_STOP_YIELDED`, `REVISION_INCOMPLETE`, `WORKSPACE_NODE_PENDING`, and
`WORKSPACE_NODE_BINDING_PENDING`. `elapsedMs` is the time since the wait started.
Each poll reads the deployment and Agent separately, so the responses are not an
atomic snapshot. The wait completes when the same poll reports deployment status
`succeeded` and the intended revision in the Agent's `activeRevisionId`. A
previous-attempt code describes an earlier report, not the current cause of
delay.

When the last attempt yielded while stopping the previous revision, the
deployment can report `running` in either state below.

- `predecessor-stop-retry-queued` means the poll saw a queued retry.
  `nextAttemptAt` says when the Worker may claim it. That time can already have
  passed.
- `predecessor-stop-retry-claimed` means the poll saw a claim. Here
  `nextAttemptAt` is explicitly `null`. The lease may already have expired.

A missing field produces neither signal. Polling can miss a state, and a later
attempt can queue the work again. Subtracting the two times does not tell you
how long the retry waited in the queue. Neither signal proves the Agent can
serve requests.

If a channel proxy deployment is slow, find its `wait` time in the log. Look
for `sampled gateway Pod intervals` with the same deployment label. The three
intervals cover creation to scheduling, scheduling to Gateway container start,
and container start to the latest time the Pod became Ready. Values are in
milliseconds. The Pod timestamps have whole-second precision and can come from
different clocks. The test reads the selected Pod after deployment and omits
intervals it cannot measure. A failed deployment can have no sample. The
intervals exclude work before Pod creation and can extend past the deployment
wait if readiness changed again.

To see where the time before Gateway creation went, compare three log fields
for the same deployment. Each measures milliseconds since PostgreSQL recorded
the Agent revision.

| Field                               | Event                                                    |
| ----------------------------------- | -------------------------------------------------------- |
| `revisionToHarnessPodCreationMs`    | Kubernetes created the sampled Harness Pod.              |
| `revisionToHarnessPodLatestReadyMs` | The Harness Pod last became Ready, if it is still Ready. |
| `revisionToPodCreationMs`           | Kubernetes created the sampled Gateway Pod.              |

For example, if the Harness Pod appeared at 2 seconds, became Ready at 18 seconds,
and the Gateway Pod appeared at 20 seconds, look first at Harness startup. The
Gateway can also appear first. The test reports Harness timings only when one
live Harness Pod matches the Agent and revision in the same Pod list.

When available, `sampled gateway configuration snapshot offsets` splits
`revisionToPodCreationMs` at the creation timestamp of the immutable ConfigMap
found at the name referenced by the Ready Gateway's volume when sampled. If
`revisionToGatewayConfigMapCreationMs` is long, investigate controller queueing,
the dedicated predecessor sweep, retries, or earlier preparation. If
`gatewayConfigMapToPodCreationMs` is long, investigate remaining preparation,
channel policy reconciliation, workload creation, or retries. The timestamp
does not prove a phase start or historical object identity; the snapshot can be
reused or recreated. Neither interval measures stop or channel duration. The
test makes one optional named lookup after deployment where applicable.
`kubectl` can receive the whole object internally, but the command outputs
selected fields and the test logs only timings.

Two existing deployments show how long the same Codex Agent takes before channels
are configured. `reader-successor` deploys after the test has withdrawn public
reader access and removed the old Harness Pod. `codex-after-stop` starts the
Agent alongside an embedded Agent after both were stopped. Each samples the
same configuration and Pod timestamps as the channel deployments. The optional
metadata read happens during the reader retirement or post-start chat check,
outside the deployment wait. Neither sample adds an artifact phase. The starting
states differ, so subtracting the timings cannot isolate the cost of channels.

Either Pod can be a replacement. Timestamps come from different clocks, and
Pod timestamps have whole-second precision. These samples cannot establish
which component waited for another or how long users lost access. The test omits
missing or invalid values and offsets outside 0–60 minutes.

Find the `workspace reads` lines for `channel-proxy-initial-deploy` and
`channel-proxy-move-deploy`. They sample Agent A's saved `USER.md` through the
workspace API while A and B deploy together, then while A alone moves from an
HTTP to an HTTPS proxy. Each phase requires a matching baseline before deployment.
`baselineConfirmed=1` records that check. The `duringConfirmed`, `duringUnconfirmed`,
and `duringMismatch` counts classify reads started during deployment. Confirmed
reads match the saved edit. A transport error or unsuccessful HTTP status leaves the
read unconfirmed. A malformed success response or the wrong file name or content
counts as a mismatch. After a successful deployment, the script tries
up to three reads, retrying unconfirmed results, and reports `afterConfirmed`,
`afterUnconfirmed`, and `afterMismatch`. Any sampled mismatch or failure to confirm
a post-check fails the phase. A failed baseline stops the phase before its summary.
A deployment failure skips post-checks and can still print a summary.

`firstUnconfirmedReadCompletedMs` records when the first unconfirmed read completed,
in milliseconds from the observation start after the baseline.
`firstConfirmedAfterUnconfirmedReadCompletedMs` records when the first later
confirmed read completed, including a post-check. Either field is `-1` when its
observation is absent. Reads run sequentially with a two-second delay between
samples during deployment, and an in-flight read can finish after deployment.
The phases also use different proxy configurations and deployment concurrency.
These samples cannot identify the cause of a failed read, establish continuous
availability, or determine exact downtime.

For `channel-proxy-move-deploy`, the `peer file check` line checks Agent B
while only Agent A changes its proxy. The script saves a different `USER.md`
marker for each Agent before the paired deployment. It requires B's exact marker
before A's solo deployment and again after that deployment succeeds. If an A
read is unconfirmed while the solo deployment is still running, the script
starts one B read and continues sampling A. `during=confirmed-inside-action`
means B returned its own exact marker before the deployment action ended. A
can recover before B replies.
`during=not-attempted` means no qualifying A read triggered the B sample, and
`during=confirmed-late` means B's matching response arrived after the action
ended.
Neither establishes B's availability during A's unconfirmed read. An attempted
B read that is unconfirmed or mismatched fails the phase, even if A recovers.
`peerReadCompletedMs` records the B response completion offset, or `-1` if no
sample was attempted. These checks establish sampled responses only.

For tests with real model providers and browser interaction, use [QA Matrix Advisory](qa-advisory.md).
A skipped job does not verify the installed Agent workflow.

Use the `qa-openshell-k3d` pull request label to select the Kubernetes
[OpenShell test](../openshell.md#guided-native-openclaw-redeployment).
It starts a disposable installation with a Sandbox Driver, enables the same
audit setting, and tests two revisions of a dedicated OpenClaw Agent. The
test sends a message with `chat.send` and compares the ID in the audit event
with the ID in chat history. It reads the original text through the audit API
even if the model reports an error. Separate checks require the expected
reply and a tool result from the assigned worker.
After redeployment, the API must refuse to open the previous revision's message.

For embedded OpenClaw and dedicated Codex, the smoke test sends two messages
in one Gateway chat. A reader with `read_audit` can list the events. The
message request must return HTTP 403. The test grants `read_audit_content` on
the same Agent and opens both events. The second request uses a key that contains
spaces and exceeds 256 characters. The audit event must use the hash of that
key. Each event must return the correct message ID and text from chat history.

For Codex, the test checks that PostgreSQL records the event ID when the
reader opens its message. The test then makes PostgreSQL refuse the next
disclosure record. The message request must return HTTP 503.

For each runtime, the installed test sends two requests to
`POST /agents/{agentId}/chat` in one session. Both requests contain the
same text. The JSON responses must identify different turns. Both turns
must have the same session ID in the audit API. The test compares each
message ID with the ID in chat history. An authorized reader must get
the exact text through the audit API.

When PostgreSQL rejects the [four records for a successful HTTP chat](../../reference/agent-http-chat.md#kubernetes-configuration-and-audit),
the user must get a reply. Delivery must preserve each ID without another
model call. If the API queue rejects admission, expect HTTP 503 and no
model call.

During the outage, a second request goes directly to the API Pod.
Expect HTTP 503. After recovery, the receipt and result must share a
request ID. The result must show `PERMISSION_CHECK_UNAVAILABLE`.

PostgreSQL rejects `openclaw.runtime.turn.started` until the second reply
arrives. After recovery, expect the original event ID once for that turn
and no extra model request. The test counts requests in the OpenShell log
for dedicated OpenClaw and the provider log otherwise.

For Codex, the test makes OCC reject the Gateway audit credential during
a third HTTP turn. The Gateway must hold the events after HTTP 401.
The test restores access and runs the
[retry command](../../guides/topics/audit-log.md#recover-delayed-runtime-events)
for each held event. The API must then show the turn start, result,
HTTP attempt and provider response without another model request.

In both OpenClaw modes, two user inputs in one HTTP request must produce
a completed turn without a message ID. Message lookup must return HTTP 404.

For embedded OpenClaw, the test compares three HTTPS requests per tool turn
with the audit API. With HTTP 200, 503 and 200, expect three call IDs
and a reply while PostgreSQL rejects the turn start. With HTTP 200,
400 (`previous_response_not_found`) and 200, the last two attempts share
a call ID and have numbers 1 and 2. Only the call with HTTP 503 fails.

For dedicated Codex, the simulated provider requests a tool. It returns
HTTP 503 when Codex sends the tool result, then accepts the retry.
The test compares the provider log with the audit API for that turn.
Expect three distinct attempt IDs and two response ID hashes. Only the
503 and its 200 retry share a call ID, with attempt numbers 1 and 2.
The test also checks session records from `chat.send` and
`sessions.delete` and the result of a cancelled turn.

To test recovery, PostgreSQL temporarily rejects the record for the start of
one Codex turn. The provider receives the request. The test restarts the Gateway
in the same Pod, then restores database writes. It checks that the API returns
the original audit ID once and that the interrupted turn has no recorded result.

The test changes the Helm audit setting for running embedded OpenClaw and
dedicated Codex Agents. It waits for each Gateway to apply the setting.
With audit off, each Agent must answer in the same chat. The runtime record
count must stay at its previous value. With audit on again, the reader must
see the next turn and open the first message. The session ID and revision
list must stay the same. A third Agent starts a revision while audit is off.
That revision must start recording when the test enables audit.

## Files

- [CI workflow](../../../.github/workflows/ci.yml): job eligibility, runner, tools, and execution steps.
- [Smoke script](../../../scripts/ci/first-agent-smoke.ts) dispatches the command, runs the smoke phases, and reports results.
- [Image selection](../../../scripts/ci/first-agent-smoke/images.ts) builds, publishes, and selects images for Local Setup.
- [Local Setup and model routing](../../../scripts/ci/first-agent-smoke/setup.ts) install the stack, capture startup diagnostics, and route model traffic.
- [Agent checks](../../../scripts/ci/first-agent-smoke/agents.ts) verify deployment, chat, logs, and stop/start.
- [Public reader checks](../../../scripts/ci/first-agent-smoke/reader.ts) install the reader, verify access and retirement, and collect failure diagnostics.
- [First-Agent helper](../../../scripts/first-agent.ts): embedded Agent workflow.
- [Local Setup](../../../internal/occdev/up.go): installation entry point used by the CLI.
