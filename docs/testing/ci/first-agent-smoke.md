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
| Move Agent A's channel proxy while sampling A and checking Agent B's workspace.    | B returns the expected marker before and after deployment. If timing permits, a new B-only edit saves and reads back exactly.                                                             | Smoke script: `observeChannelProxyWorkspaceReads`.                                  |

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

If either GET loses its socket before receiving response headers (`UND_ERR_SOCKET`),
the wait logs which GET was lost and retries that GET once. Both reads share one
retry for the entire wait. The original deadline still applies. HTTP errors,
invalid bodies, and writes do not get this retry.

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

For a slow channel proxy deployment, compare its `wait` time with
`sampled gateway Pod intervals` under the same label. The intervals (milliseconds) cover Pod
creation to scheduling, scheduling to Gateway container start, and container
start to the latest Ready time. The script samples the Pod after deployment.
A failed deployment can have no sample. A later readiness change can extend
the last interval past the wait.

To see where the time before Gateway creation went, compare three log fields
for the same deployment. Each measures milliseconds since PostgreSQL recorded
the Agent revision.

| Field                               | Event                                                    |
| ----------------------------------- | -------------------------------------------------------- |
| `revisionToHarnessPodCreationMs`    | Kubernetes created the sampled Harness Pod.              |
| `revisionToHarnessPodLatestReadyMs` | The Harness Pod last became Ready, if it is still Ready. |
| `revisionToPodCreationMs`           | Kubernetes created the sampled Gateway Pod.              |

For example, if the Harness appears at 2 seconds, becomes Ready at 18 seconds,
and the Gateway appears at 20 seconds, check Harness startup first. Either
Pod can appear first. Harness timings require one live matching Pod in the
same Pod list.

`sampled gateway configuration snapshot offsets` splits `revisionToPodCreationMs`
at the creation time of the immutable ConfigMap that the Ready Gateway
references. Check the longer interval first.

- `revisionToGatewayConfigMapCreationMs` can include controller queueing, predecessor
  cleanup, preparation, or retries.
- `gatewayConfigMapToPodCreationMs` can include remaining preparation, channel
  policy reconciliation, workload creation, or retries.

When the sampled Pod has a controlling ReplicaSet, a parallel lookup checks its
UID. If its creation falls between the ConfigMap and Pod,
`gatewayConfigMapToReplicaSetCreationMs` and `gatewayReplicaSetToPodCreationMs`
split that gap. Both lookups are optional. The ConfigMap name can refer to a
reused or recreated snapshot. Timestamps do not measure controller execution,
Pod scheduling, stop, or channel duration. `kubectl` can receive whole objects,
outputs selected fields, and logs only timings.

The test then checks the ReplicaSet's controlling Deployment by matching UIDs.
If Deployment creation falls between ConfigMap and ReplicaSet creation, it logs
`gatewayConfigMapToDeploymentCreationMs` and `gatewayDeploymentToReplicaSetCreationMs`.
These do not date later Pod template updates or explain delays; failed or
out-of-order reads omit both. All optional ConfigMap, ReplicaSet, and Deployment
reads share a two-second deadline.

For `channel-proxy-move-deploy-a`, two log samples share the remaining time.
The test reports `channelPrepareMs` for the longest channel preparation in the Worker sample.
That time includes `channelWaitInstalledMs` when the Worker waits for the proxy configuration.

For a dedicated Kubernetes replacement, `predecessorHarnessStopMs` gives the
longest successful call to stop the active predecessor's Harness in the sample.
The call runs after Gateway removal and before the Worker removes staged
credentials or retires the channel. The longest stop and the longest channel
preparation can come from different passes. The sample can miss the stop.

The Harness log shows when the workspace node reported a connection.

- `revisionToEarliestSampledHelloMs`: revision creation to earliest sampled connection.
- `lastSampled503ToHelloMs`: last sampled 503 WebSocket upgrade to that connection (omitted without a preceding 503).

Samples can miss earlier attempts; check the workspace reads below for file match times.

Compare `reader-successor` (after reader access and old Harness Pod removal) with
`codex-after-stop` (both Agents restart). Both sample the same pre-channel
timestamps outside the deployment wait, so different starting states prevent
isolating channel cost.

Either Pod can be a replacement. Pod timestamps have whole-second precision.
Clocks can differ. The script omits missing or invalid values and offsets
outside 0–60 minutes. These timings cannot show which component waited or
how long users lost access.

The `workspace reads` lines check Agent A's saved `USER.md` during
`channel-proxy-initial-deploy` (A and B deploy together) and
`channel-proxy-move-deploy` (A changes from HTTP to HTTPS). Each phase
requires a matching baseline (`baselineConfirmed=1`). A failed baseline
stops the phase before its summary.

- `duringConfirmed` and `afterConfirmed` count exact matches.
- `duringUnconfirmed` and `afterUnconfirmed` count transport or HTTP errors.
- `duringMismatch` and `afterMismatch` count malformed successes or incorrect
  file names or content. Any mismatch fails the phase.

Reads run sequentially, two seconds apart. A read that starts during deployment
can finish later. After deployment, the script makes up to three reads.
It retries only unconfirmed reads and requires a match. A failed deployment skips these checks
but can still print a summary.

`firstUnconfirmedReadCompletedMs` and `firstConfirmedAfterUnconfirmedReadCompletedMs`
give the completion times of the first unconfirmed read and the next confirmed
read, including post-deployment reads. Times start after the baseline.
Missing observations use `-1`. Samples cannot establish the cause or duration
of an outage.

During the move, `peer file check` requires B's original marker before deployment.
The first unconfirmed A read during deployment triggers one B read if the
deployment is still running. An unconfirmed or mismatched B read fails the phase.
If B returns its marker before deployment ends, `peer save check` sends one PUT
for a new B-only marker and reads it back. Both checks report the following
outcomes.

- `confirmed-inside-action` means the read or save and readback finished during deployment.
- `confirmed-late` means it succeeded later.
- `not-attempted` means the trigger did not occur in time. This provides no evidence and does not fail the phase.

A `failed` save fails the phase, even if a later read finds the marker.
The script never repeats a PUT, including after HTTP 421. The write might
have succeeded. `peerReadCompletedMs` and `peerSaveCompletedMs` use the same
clock and missing-value rule as A. After deployment, B must return its new
marker if the script tried a save, or its original marker otherwise.
Deployment failure skips this check and remains the primary error. A can
recover before B finishes. These samples cannot prove continuous availability
or exact overlap.

For tests with real model providers and browser interaction, use [QA Matrix Advisory](qa-advisory.md).
A skipped job does not verify the installed Agent workflow.

### Audit results

First Agent Smoke checks embedded OpenClaw and dedicated Codex. For dedicated
OpenClaw, use the separate [OpenShell test](../openshell.md#guided-native-openclaw-redeployment)
with the `qa-openshell-k3d` label. It checks two revisions, the reply, and the
worker tool result. It matches `chat.send` messages to history even after a
model error. The API rejects lookups for replaced revisions.

- **Message access.** For embedded OpenClaw and Codex, `read_audit` permits
  listing. Message lookup returns HTTP 403 until the reader has
  `read_audit_content`. Send two messages with `chat.send` in one session.
  The IDs and text must match history. The second request uses a key with
  spaces and more than 256 characters. Audit records contain its hash.
  The Codex test checks the disclosure record's event ID. A failed disclosure
  write returns HTTP 503.
- **HTTP chat.** In each runtime, send identical text twice to
  `POST /agents/{agentId}/chat`. Expect one session, two turns, and the
  correct message ID and text for each. In both OpenClaw modes, two inputs
  in one request produce no message ID. Lookup returns HTTP 404.
- **Delivery.** When PostgreSQL rejects the [four HTTP records](../../reference/agent-http-chat.md#kubernetes-configuration-and-audit)
  or `openclaw.runtime.turn.started`, chat succeeds. Each original ID arrives
  once after recovery, without another model request. Check the OpenShell
  log for dedicated OpenClaw and the provider log otherwise. If the API
  queue rejects admission, expect HTTP 503 and no model request.
- **Database outage.** The second chat returns HTTP 503
  (`PERMISSION_CHECK_UNAVAILABLE`) before model execution. Its receipt and
  result share a request ID. Recovery must not repeat the first chat.
- **Codex recovery.** After HTTP 401, restore the Gateway credential and
  [retry delivery](../../guides/topics/audit-log.md#recover-delayed-runtime-events).
  Expect the start, result, HTTP attempt, and response without another
  model request. A Gateway restart in the same Pod during a refused write
  preserves one start record for the interrupted turn, with no result.
- **Model attempts.** Compare provider requests with the turn's attempt IDs
  and order. The provider records recaps separately. Embedded OpenClaw and
  Codex retry after HTTP 503 or a lost connection. Embedded OpenClaw also
  retries after HTTP 400 (`previous_response_not_found`). Expect two model
  calls and one retry. For Codex, expect three attempt IDs and two response
  hashes. Only the failed attempt and its retry share a call ID (attempts
  1 and 2). The Codex test also checks session start, deletion, and turn cancellation.
- **Queue capacity.** Embedded chat continues with 256 queued events in
  one revision or 512 across two retired revisions. Each queued event
  arrives once after recovery.
- **Audit switch.** Disable audit in Helm. Both Agents keep the same chat
  and revision list. Chat succeeds without new runtime records. Enable audit again.
  Read the next turn and open the first message. A third Agent deployed
  with audit off must also record events in the same revision.

## Files

- [CI workflow](../../../.github/workflows/ci.yml): job eligibility, runner, tools, and execution steps.
- [Smoke script](../../../scripts/ci/first-agent-smoke.ts) dispatches the command, runs the smoke phases, and reports results.
- [Image selection](../../../scripts/ci/first-agent-smoke/images.ts) builds, publishes, and selects images for Local Setup.
- [Local Setup and model routing](../../../scripts/ci/first-agent-smoke/setup.ts) install the stack, capture startup diagnostics, and route model traffic.
- [Agent checks](../../../scripts/ci/first-agent-smoke/agents.ts) verify deployment, chat, logs, and stop/start.
- [Public reader checks](../../../scripts/ci/first-agent-smoke/reader.ts) install the reader, verify access and retirement, and collect failure diagnostics.
- [First-Agent helper](../../../scripts/first-agent.ts): embedded Agent workflow.
- [Local Setup](../../../internal/occdev/up.go): installation entry point used by the CLI.
