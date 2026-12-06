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

| Setup and action                                                                   | Expected outcome                                                                                                                                                                          | Test source                                                                         |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Build the checkout images and run Kubernetes-only Local Setup.                     | Installation becomes available with the selected images.                                                                                                                                  | Smoke script: `buildImages` and `startLocalSetup`.                                  |
| Create an embedded OpenClaw Agent and a dedicated Codex Agent; send chat requests. | Both Agents return the expected simulated-provider response. The audit API shows runtime turn and model events and linked messages.                                                       | [First-Agent helper](../../../scripts/first-agent.ts) and smoke script: `chatTurn`. |
| Read gateway logs and dedicated Agent logs through the CLI.                        | `occ agent logs` returns nonempty logs for the selected sources.                                                                                                                          | Smoke script: `readLogs`.                                                           |
| Withdraw public Git reader access and deploy a revision without that access.       | The old workload and policy are removed and open connections close. The retired revision and the successor without reader access make no further reads; the control Agent retains access. | Smoke script: `proveRetirement`.                                                    |
| Write and read Codex `USER.md`, then stop and start both Agents.                   | Stopped Pods terminate, runtime audit grants are revoked, and new revisions start. Saved edits persist across restart, new edits read back, and new revisions record chat audit events.   | `checkCodexWorkspaceFile`, `stopAgent`, `deployAgent`, and `chatTurn`.              |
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

The second command builds images and saves the selection in `images.json` in
the smoke work directory. `run` uses that selection as a whole, including the
provider image. It reads image settings from the environment only when the file
is absent. Do not substitute a production cluster for the script's disposable
installation.

Image build commands have a 40-minute budget. The protected prepared-Git job
allows 120 minutes for image builds and its installed proof; the ordinary
artifact-backed smoke job allows 40 minutes. These are cancellation limits,
not expected durations.

### Local isolation

Run on the Linux host that owns the k3d bridge. The three test proxies bind
only to its IPv4 gateway address. Isolate the host from other clients that
can reach that address.

Keep the same directory and slot for `images` and `run`. Use distinct slots
to isolate host-wide names.

| Setting                           | Default                                                       | Purpose                                                                                                       |
| --------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `OCC_FIRST_AGENT_SMOKE_DIRECTORY` | `$RUNNER_TEMP/first-agent-smoke`, or `/tmp/first-agent-smoke` | Images, certificates, and Local Setup state.                                                                  |
| `OCC_FIRST_AGENT_SMOKE_SLOT`      | `0`                                                           | `0`–`31`; selects distinct cluster, registry, and model names, port, and subnet. Also vary development ports. |

### Find the registry after a failed image build

The image command prints a unique owner label before asking Docker to start
the registry. It also prints the path where Docker writes the container ID.
If the command fails before it writes `images.json`, use the printed
`docker ps -a --no-trunc --filter label=...` command on the same Docker daemon.
A lost create reply can leave a container even when the ID file is empty or missing.

The build step waits for its parallel commands before reporting failure. If a
client lost its connection, check that the daemon has finished the original
work. Keep the registry while an installer still needs it. Once it is unused,
match the unique label to a single container and check the full ID against
the ID file when available. Remove that container with
`docker rm --force --volumes <full-container-id>`. If the identities disagree,
leave the container in place. A later run can reuse the same slot name.

## Results and limits

Inspect the **Build checkout images** and **Install, deploy, chat, stop and start**
steps. The script prints named stages, timing, assertions, and failure diagnostics.
An image build alone is not a passing lifecycle check. Verify that the run
completes, including cleanup, before reporting success.

### Reuse the controller from a main push

For one day, a full CI push to the canonical `main` can retain
`first-agent-smoke-controller-amd64-<run>-<attempt>`. Check that both the
whole run and First Agent Smoke succeeded at the reviewed commit. On the
`controller` line under **Build checkout images** in that attempt, take only the
`sha256:…` after `@`. Record the artifact ID and verify the downloaded ZIP
against its Actions SHA-256. Extract into a fresh private directory, rejecting
absolute paths, traversal and links. From that checkout, verify the extracted
OCI layout offline with those independent inputs.

```sh
GITHUB_SHA="$commit" GITHUB_RUN_ID="$run" GITHUB_RUN_ATTEMPT="$attempt" \
  IMAGE_DIGEST="$controller_digest" \
  node scripts/ci/first-agent-smoke/controller-artifact.ts verify "$layout"
```

The check prints the manifest and config digests with the producer receipt.
The smoke compares the API Deployment’s desired image reference with the
install input and reads the Console stamp in an executing API container.
It does not check the Pod’s live `imageID`. The export keeps that `linux/amd64`
controller, built with the cache epoch of zero. It
omits the test-CA runtime and all smoke state. It supplies neither a native
release receipt nor BuildKit material attestations. Keep the usual image
qualification and approval before use.

Retention is best effort. Only a successful smoke can upload. Checks use the
run creation time and runner uptime to reserve 12 minutes inside the 40-minute
job for verification, copy, upload and cleanup. Late runs, old reruns or unknown
timing can skip the export. Copy or upload can fail, builds above 512 MiB are
excluded, and other events or skipped jobs produce no export. If no verified artifact is available, use the normal source
build.

### Read the timing log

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

Compare each deployment's `wait` with `sampled gateway Pod intervals` (milliseconds)
between creation, scheduling, Gateway container start and the latest Ready transition.
The script samples after deployment. Failure can leave no sample. Readiness can
change after the wait.

For `channel-proxy-move-deploy-a`, `sampled gateway startup` splits the last
interval at the log timestamp of `native-spawn`. The wrapper emits this marker
before it tries to launch the Gateway. Pod times have whole-second precision.
Only `gatewayWrapperToSpawnMarkerMs` starts at wrapper initialization.
The script skips timestamped responses over 64 KiB. It requires one complete
marker from the same running container. Rotation can hide earlier entries.
The container log cannot authenticate the process that wrote the marker.

These offsets start when PostgreSQL records the Agent revision.

| Field                               | Event                                                    |
| ----------------------------------- | -------------------------------------------------------- |
| `revisionToHarnessPodCreationMs`    | Kubernetes created the sampled Harness Pod.              |
| `revisionToHarnessPodLatestReadyMs` | The Harness Pod last became Ready, if it is still Ready. |
| `revisionToPodCreationMs`           | Kubernetes created the sampled Gateway Pod.              |

If the Harness appears at 2 seconds, becomes Ready at 18 and the Gateway
appears at 20, check Harness startup first. Either Pod can appear first.
Harness timings require one live match in the Pod list.

`sampled gateway configuration snapshot offsets` splits `revisionToPodCreationMs`
at the creation time of the immutable ConfigMap that the Ready Gateway
references. Check the longer interval first.

- `revisionToGatewayConfigMapCreationMs` can include controller queueing, predecessor
  cleanup, preparation, or retries.
- `gatewayConfigMapToPodCreationMs` can include remaining preparation, channel
  policy reconciliation, workload creation, or retries.

For a controlling ReplicaSet created between the ConfigMap and Pod, compare
`gatewayConfigMapToReplicaSetCreationMs` and `gatewayReplicaSetToPodCreationMs`.
A matching Deployment adds
`gatewayConfigMapToDeploymentCreationMs` and
`gatewayDeploymentToReplicaSetCreationMs`. Optional timing reads share two
seconds and omit failed or out-of-order measurements.

Compare `gatewayConfigMapToDeploymentCreationMs` across Agent A's first channel proxy
deployment (HTTP), move to HTTPS, and redeployment after clearing the upstream
proxy. A already has a running revision before the first channel proxy deployment.
When the script reports Deployment offsets for these three cases, it uses the
remaining time to sample the Worker log for that Agent and revision.
`channelPrepareMs` is the longest sampled channel preparation. It includes
`channelWaitInstalledMs` from the same pass when available. The log tail can
miss a pass. These durations alone cannot explain the gap or measure downtime.

Only `channel-proxy-move-deploy-a` also samples the Harness workspace-node log.

- `revisionToEarliestSampledHelloMs`: revision creation to earliest sampled connection.
- `lastSampled503ToHelloMs`: last sampled 503 WebSocket upgrade to that connection (omitted without a preceding 503).

For a dedicated Kubernetes replacement, `predecessorHarnessStopMs` reports the
longest sampled stop of the predecessor Harness (after Gateway removal, before
credential removal or channel retirement). When the Worker reports pass timings,
the sample also shows the passes with the longest `predecessorGatewayRemovalMs`
and `predecessorChannelRetireMs` (first pass wins ties; shared pass prints once,
keeping each pass's timings together, omitting missing or invalid values while
preserving zero; `stop yielded` means that pass did not finish the stop).
Compare `reader-successor` with `codex-after-stop` cautiously because different
starting states prevent isolating channel cost. Clocks can differ. The script
omits missing or invalid offsets and those outside 0–60 minutes.

For real model providers and browser checks, use [QA Matrix Advisory](qa-advisory.md).
A skipped job does not verify the installed Agent workflow.

### Investigate workspace interruptions

`workspace reads` checks A's saved `USER.md` during joint deployment
(`channel-proxy-initial-deploy`) and A's HTTP-to-HTTPS move
(`channel-proxy-move-deploy`). The sampler waits two seconds between reads.
Both phases require `baselineConfirmed=1` and a fresh match afterward.
Only unconfirmed reads get retries (three attempts total after deployment).
Malformed successes and incorrect names or contents fail the phase.

- `during` and `after` group matches, unconfirmed reads and mismatches by
  start time. For unconfirmed reads,
  `workspace unconfirmed HTTP status` counts received statuses, even for
  unreadable bodies. Missing statuses count as `unknown`. For 409, check
  the active revision. For 503, check workspace dependencies.
- `firstUnconfirmedReadCompletedMs` and `firstConfirmedAfterUnconfirmedReadCompletedMs`
  measure completion from the start of sampling. Their difference cannot
  establish downtime. Missing times use `-1`.
- The first unconfirmed read that **finishes** during the move starts
  `peer file check` and one extra Gateway lookup.
  If B's read matches before deployment ends, `peer save check` writes once
  and verifies the edit. Check `peerReadCompletedMs` and `peerSaveCompletedMs`
  on A's clock for late results. A skipped save reports `not-attempted`. B must
  match before and after deployment. Failed checks fail the phase. The
  deployment error takes precedence.

Compare the `Gateway EndpointSlices` samples before and after the move.
For the extra lookup, `completion=late` means it finished after deployment.
Each lookup uses A's Service label in the previous Gateway's Kubernetes namespace.

- `state=unknown` includes incomplete lists and failures (limits of two
  seconds and 64 KiB). An empty list differs from a slice without endpoints.
- `readyNonTerminating` counts entries, including duplicates. Missing or
  null fields default to ready and nonterminating. Check the unset counts.

These optional observations do not affect the verdict or identify which
backend, if any, served a request.

### Audit results

First Agent Smoke exercises live runtime audit for embedded OpenClaw and
dedicated Codex using the simulated model provider, and confirms that the
ordinary API listener returns HTTP `404` for `/internal/runtime-audit`.

- **Runtime audit and persistence.** Each Agent records turn lifecycle and
  model observations in the Agent audit API and PostgreSQL (`occ.audit_events`).
- **Message access.** Direct `read_audit` permits event listing, while message
  lookup returns HTTP `403` until the reader also holds `read_audit_content`.
  Linked `chat.send` messages match history (including hashed long keys), and
  Codex checks the resulting `openclaw.audit.agent.message.read` disclosure
  record.
- **HTTP chat.** Sending identical text twice to `POST /agents/{agentId}/chat`
  produces one session, two turns, and distinct linked messages. Two inputs in
  one embedded OpenClaw request omit the message link and return HTTP `404` on
  message lookup.
- **Tool calls.** Embedded OpenClaw reads a workspace file (`proveEmbeddedFileToolAudit`).
  The reader already granted both `read_audit` and `read_audit_content` during
  `embedded-audit` opens the linked `arguments` path without exposing the file
  contents or user prompt (`403` enforcement for a `read_audit`-only reader is
  checked in `embedded-audit` for turn messages and in
  `tests/integration/postgres-agent-audit-read.test.ts` for linked tool content).
  The event list omits the path and file contents. An admitted read of a missing
  file reports failure. If PostgreSQL refuses admission, the tool cannot return
  the file contents. Dedicated Codex reads a public repository. For both tools,
  match the request, admission and result by turn, call and attempt ID.
- **Stop and start.** Stopping both Agents revokes their runtime audit grants.
  Starting new revisions records fresh runtime audit events on the new
  revisions, and message lookup for the superseded Codex revision returns HTTP
  `404`.

## Files

- [CI workflow](../../../.github/workflows/ci.yml): job eligibility, runner, tools, and execution steps.
- [Smoke script](../../../scripts/ci/first-agent-smoke.ts) dispatches the command, runs the smoke phases, and reports results.
- [Image selection](../../../scripts/ci/first-agent-smoke/images.ts) builds, publishes, and selects images for Local Setup.
- [Local Setup and model routing](../../../scripts/ci/first-agent-smoke/setup.ts) install the stack, capture startup diagnostics, and route model traffic.
- [Agent checks](../../../scripts/ci/first-agent-smoke/agents.ts) verify deployment, chat, logs, and stop/start.
- [Public reader checks](../../../scripts/ci/first-agent-smoke/reader.ts) install the reader, verify access and retirement, and collect failure diagnostics.
- [First-Agent helper](../../../scripts/first-agent.ts): embedded Agent workflow.
- [Local Setup](../../../internal/occdev/up.go): installation entry point used by the CLI.
