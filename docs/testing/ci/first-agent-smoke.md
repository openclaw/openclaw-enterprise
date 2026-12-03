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
| Create an embedded OpenClaw Agent and a dedicated Codex Agent; send chat requests. | Both Agents return the expected simulated-provider response.                                                                                                                              | [First-Agent helper](../../../scripts/first-agent.ts) and smoke script: `chatTurn`. |
| Read gateway logs and dedicated Agent logs through the CLI.                        | `occ agent logs` returns nonempty logs for the selected sources.                                                                                                                          | Smoke script: `readLogs`.                                                           |
| Withdraw public Git reader access and deploy a revision without that access.       | The old workload and policy are removed and open connections close. The retired revision and the successor without reader access make no further reads; the control Agent retains access. | Smoke script: `proveRetirement`.                                                    |
| Write and read Codex `USER.md`, then stop and start both Agents.                   | Stopped Pods terminate and new revisions start. Before another write, the Codex file matches the saved edit. A new edit also reads back exactly, and both Agents can chat.                | `checkCodexWorkspaceFile`, `stopAgent`, `deployAgent`, and `chatTurn`.              |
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
reused or recreated. Neither interval measures stop or channel duration.

When the sampled Pod has a controlling ReplicaSet, the test also looks up
that ReplicaSet by name in the Pod's namespace, in parallel with the ConfigMap.
If its UID matches the owner reference and its creation falls between ConfigMap
and Pod creation, `gatewayConfigMapToReplicaSetCreationMs` and
`gatewayReplicaSetToPodCreationMs` split that gap. These are differences
between creation timestamps. They do not measure controller execution or Pod
scheduling, or establish what caused a delay. Both lookups are optional.
`kubectl` can receive whole objects, but outputs selected fields and the test
logs only timings.

After logging that split, the test reads the same ReplicaSet again to check its
owner. If it has one controlling Deployment, the test reads that Deployment by
name. When both UIDs match their owner references and Deployment creation falls
between ConfigMap and ReplicaSet creation, the test reports two more intervals.

- `gatewayConfigMapToDeploymentCreationMs` measures from ConfigMap creation to Deployment creation.
- `gatewayDeploymentToReplicaSetCreationMs` measures from Deployment creation to ReplicaSet creation.

These timestamps do not date a later Pod template update or explain the delay.
If either follow-up read fails or the timestamps are out of order, the test omits
both values. Timings already logged remain available. All optional ConfigMap,
ReplicaSet and Deployment reads share a two-second deadline.

For `channel-proxy-move-deploy-a`, two log samples share the remaining time.
The test reports `channelPrepareMs` for the longest channel preparation in the Worker sample.
That time includes `channelWaitInstalledMs` when the Worker waits for the proxy configuration.

For a dedicated Kubernetes replacement, `predecessorHarnessStopMs` gives the
longest successful call to stop the active predecessor's Harness in the sample.
The call runs after Gateway removal and before the Worker removes staged
credentials or retires the channel. The longest stop and the longest channel
preparation can come from different passes. The sample can miss the stop.

When the Worker reports these timings, the sample also shows the pass that
spent the longest removing the old Gateway (`predecessorGatewayRemovalMs`)
and the pass that spent the longest retiring its channel
(`predecessorChannelRetireMs`). For each measurement, a tie selects the first
pass in log order. If both selections name the same pass, the log prints it
once. Each line keeps the timings from that pass together, including the
incoming channel timings if preparation ran. The sample omits missing or
invalid measurements and preserves zero. A `stop yielded` label means that
pass did not finish the stop. A later pass may already have completed it.

The Harness log shows when the workspace node reported a connection.

- `revisionToEarliestSampledHelloMs` runs from revision creation to the earliest connection in the sample.
- `lastSampled503ToHelloMs` measures the wait after the last WebSocket upgrade that returned 503 before that connection. Without a preceding 503 in the sample, the test omits this field.

The sample can miss earlier attempts. Check the workspace reads below to see when
the saved file matched.

Two existing deployments show how long the same Codex Agent takes before channels
are configured. `reader-successor` deploys after the test has withdrawn public
reader access and removed the old Harness Pod. `codex-after-stop` starts the
Agent alongside an embedded Agent after both were stopped. Each samples the
same configuration and Pod timestamps as the channel deployments. The optional
metadata reads happen during the reader retirement or post-start chat check,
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
while Agent A changes its proxy. The script requires B's original `USER.md`
marker before deployment. When an A read is unconfirmed and the deployment is
still running, it starts one B read and continues sampling A.
`during=confirmed-inside-action` means B returned its exact marker before the
deployment ended. `during=confirmed-late` means the matching response arrived later. `during=not-attempted` means no A
read triggered the sample. An unconfirmed or mismatched B read fails the phase.
`peerReadCompletedMs` is the response completion offset from the observation
start, or `-1` if no read was attempted.

If B's read is confirmed before the deployment ends, the script sends one PUT
to save a new B-only marker, then reads it back. The separate `peer save check`
line reports `save` and `peerSaveCompletedMs`.

- `confirmed-inside-action` means the PUT and matching readback completed before
  A's deployment ended.
- `confirmed-late` means both succeeded, but the readback completed after the
  deployment ended.
- `not-attempted` means no eligible B response arrived before the deployment
  ended. The missed window does not fail the phase and provides no save evidence.
- `failed` means the PUT or exact readback could not be confirmed. The phase
  fails even if a later read finds the new marker. The script does not retry the
  PUT because the write might have taken effect. An HTTP 421 response also
  fails the check without resending the PUT.

`peerSaveCompletedMs` records when the save check completed, using the same
observation clock, or `-1` if no save was attempted. After a successful
deployment, B must return the new marker if a save was attempted, or its original
marker otherwise. A deployment failure skips this post-check and remains the
primary error. A can recover before B's read or save completes. These samples
do not establish continuous availability or an exact overlap with A's
unconfirmed read.

For tests with real model providers and browser interaction, use [QA Matrix Advisory](qa-advisory.md).
A skipped job does not verify the installed Agent workflow.

## Files

- [CI workflow](../../../.github/workflows/ci.yml): job eligibility, runner, tools, and execution steps.
- [Smoke script](../../../scripts/ci/first-agent-smoke.ts) dispatches the command, runs the smoke phases, and reports results.
- [Image selection](../../../scripts/ci/first-agent-smoke/images.ts) builds, publishes, and selects images for Local Setup.
- [Local Setup and model routing](../../../scripts/ci/first-agent-smoke/setup.ts) install the stack, capture startup diagnostics, and route model traffic.
- [Agent checks](../../../scripts/ci/first-agent-smoke/agents.ts) verify deployment, chat, logs, and stop/start.
- [Public reader checks](../../../scripts/ci/first-agent-smoke/reader.ts) install the reader, verify access and retirement, and collect failure diagnostics.
- [First-Agent helper](../../../scripts/first-agent.ts): embedded Agent workflow.
- [Local Setup](../../../internal/occdev/up.go): installation entry point used by the CLI.
