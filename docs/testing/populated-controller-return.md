---
tags: [human_verified]
# Backfilled from the verification tag recorded in 17ff921c5.
last_verified: "2026-11-04"
---

# Rehearse a populated controller return

Check whether the previous OpenClaw Control Plane (OCC) controller can serve a
candidate-saved draft after an ordinary or interrupted upgrade. The test creates
an installation and PostgreSQL instance, then changes the controller image with the
[local image upgrade command](../guides/deploy/local-k3d-image-upgrade.md).
For a return on the same database, use the [in-place rehearsal](postgresql.md#rehearse-an-in-place-controller-switch).

## Prepare the cluster and images

Use native Linux with rootful Docker 29 or newer at `/var/run/docker.sock`.
Install k3d, Go, kubectl, Helm, OpenSSL, jq, yq v4, and Python 3. From the test
checkout, install the [workspace dependencies](README.md#requirements-and-credentials).

Create a fresh, disposable k3d cluster for this run. Use one server, no agents,
and these `k3d cluster create` flags:

```text
--no-lb --api-port 127.0.0.1:<free-port>
--kubeconfig-update-default=false --kubeconfig-switch-context=false
```

Keep the cluster exclusive through cleanup. The test derives a private kubeconfig
from the cluster and checks that the API endpoint matches the local Docker
server container. You are responsible for the cluster's freshness and exclusive
use.

Stage two distinct, compatible controller images in Docker and k3d. Use
[verified publications](../guides/deploy/published-images.md#check-publication-and-source)
or transfer the OCI artifacts from successful
[native image checks](../release/containers.md#check-native-images-without-publication).
Public registry publication is not required. For transferred artifacts,
[retain and verify native export evidence](../release/containers.md#retain-native-export-evidence)
before loading the images; the source revision label alone does not establish
approval.

Use owned local image names with their actual SHA-256 digests. Load the same
verified OCI archive into Docker and the owned k3d node's containerd, retaining
its original manifest or index target. Do not use an export that replaces an
index with a selected platform manifest. Verify the imported image identity:
the rehearsal compares Docker's reported root digest with the selected digest,
hashes the selected platform manifest and configuration, then checks the running
controller against those identities. Stop if
transport changes or loses the expected identity; do not assign a published
name to an unverified local image. Keep one approved runtime image fixed across
both controllers.

Before rehearsing a return, run [released controller compatibility](postgresql.md#released-controller-compatibility).
After candidate writes, the test runs the released image’s migrator with
`--require-current` against the disposable database. In the migration file’s
`measurements`, find `kind: "released-controller-history"`. Only `status: "current"`
confirms that the image accepts the upgraded history. `unsupported` means the
image rejected that history, even if forward compatibility passed. A missing
or `unconfirmed` result leaves the question open. With current history, still
verify the return and read back the acknowledged write.

In a private environment file, set the values below. Run from a local shell
without model or Git credentials. Release checkouts must
contain only their committed files, with no ignored build artifacts, hidden
index changes, or additional files. Keep them unchanged throughout the run;
workspace dependencies belong in the separate test checkout.

| Variable                                                                                                    | Value                                                                 |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `OCC_TEST_REHEARSAL_K3D_CLUSTER`                                                                            | Name of the disposable k3d cluster.                                   |
| `OCC_TEST_REHEARSAL_PREVIOUS_SOURCE`, `OCC_TEST_REHEARSAL_CANDIDATE_SOURCE`                                 | Absolute paths to the clean previous and candidate release checkouts. |
| `OCC_TEST_PRODUCTION_CONTROLLER_IMAGE`, `OCC_TEST_PRODUCTION_UPGRADE_CONTROLLER_IMAGE`                      | Previous and candidate controller images by digest.                   |
| `OCC_TEST_KUBERNETES_RUNTIME_IMAGE`, `OCC_TEST_PRODUCTION_POSTGRES_IMAGE`, `OCC_TEST_PRODUCTION_NODE_IMAGE` | Fixed fixture images by digest.                                       |

## Run the test and check the result

```bash
TEST_ENV_FILE="$HOME/.config/oce/rehearsal.env"
OCC_TEST_PRODUCTION_TUI_REHEARSAL=1 \
  node --env-file="$TEST_ENV_FILE" --test tests/integration/production-tui-k3d-real.test.mjs
```

Require a pass without skips. For ordinary upgrade timing, set
`OCC_TEST_PRODUCTION_TUI_REHEARSAL=ordinary`. After preflight, the test requires
one new deployed Helm revision and verifies the Installation.

With `OCC_TEST_PRODUCTION_TUI_REHEARSAL=1`, the test suspends the Helm client
after observing its attempt's initializer Job. Kubernetes finishes initialization
while Helm remains pending. The test terminates and reaps that client, checks
committed PostgreSQL history with the candidate migrator, and runs
`--resume --recover-helm --migration-history-checked --recovery-reviewed`.
Recovery must advance exactly one revision and preserve the completed initializer
Job, Pod, and committed migration history. The test leaves Helm storage and hooks
intact. It fails if Helm finishes before interruption.

Compare fresh clusters with matching image digests and limits. Archive returns use
chart defaults. Earlier fixtures used 1 CPU and 1 GiB.

Compare the previous, candidate, and returned controller observations in
`proof.json` with the UTC HTTP samples.

- Initializer Jobs record UID, creation, start, and completion. Optional
  `containerTimings` records Pod UID and start and finish times for
  `installation-check`, `migration`, and `bootstrap`. Compare container runtimes
  and gaps between them. Kubernetes can report both ends in the same second.
  Migration includes more than SQL. Count a retained Job (`retainedFromCandidate: true`) once.
- API and worker Pods record UID, limits (`null` if absent), creation, container
  start, and last `Ready=True` transition. Optional `apiStartup` gives total
  (`startupMs`) and phase durations (`phasesMs`) from the API's `listening` log
  when Pod and container identities match across the read.

Missing times are unknown. Clocks can differ. These observations cannot establish
uninterrupted service or exact downtime.

After the candidate acknowledges the new Agent, the previous image’s migrator
must report completed history on the candidate database. If this check fails,
the rehearsal stops before the return measurement or writer shutdown.

The pre-upgrade archive must omit the acknowledged draft. The post-write archive
must contain it. The previous controller must accept restored history. Both OCC
components must use the restored database after return. With the original service
key, OCC must return both drafts with their saved settings, including execution
mode. Metadata alone fails. Anonymous Installation reads must be denied.

`return-progress.json` records the last phase started.

The test samples authenticated HTTPS `GET /installation` before, during, and after
each action, even on failure. The archive return window covers writer shutdown,
restore, migration checks, and Helm rollback through Installation verification.
Anonymous access and saved Agent checks follow. Requests run serially at least
one second apart during each action, with a five-second deadline. Slow requests,
writes, or late timers can skip slots. The sampler records timestamps, durations,
outcomes, and HTTP status even for invalid bodies. Only HTTP 200 with the original
Installation ID counts as success.
A successful sample includes `requestId` when the `x-request-id` header and
`meta.requestId` match and have the controller’s request ID format. The client omits
the ID if it contains a known protected value. To identify the serving Pod, find
that ID in a corresponding `http.completed` record from a known Pod. Samples
without the ID still count as successful.

For a successful sample with a validated request ID, `upstreamSocketReused`
reports whether the rehearsal proxy reused its HTTP connection to the API.
An absent field means reuse is unknown. Even a fresh client connection to
the proxy can reach the old Pod over a pooled upstream connection.
A successful read on the new Pod alone cannot establish that the old Pod has drained.

Response bodies and credentials are omitted. If recording fails, the test reports
the write failure alongside any upgrade failure, preserving the upgrade as the
primary cause.

Each completed observation atomically replaces `forward-api-availability.json`
or `return-api-availability.json`. The last saved observations survive process
termination. Host or disk loss can still destroy them. `upgradeSucceeded` records
action success independently of HTTP results. A null value leaves the outcome
unknown. Interruption does not add an `after` sample.

In receipt version 2, `nominalIntervalMs` replaces the old sleep interval
(`intervalAfterResponseMs` is null). Compare `cadence.probedSlots` with
`cadence.scheduledSlots` to see how many one-second opportunities received a
completed first attempt. `unprobedSlots` counts the remainder. Slot 0 begins
when the helper invokes the action. Each `during` sample records the slot
in which it started and its delay within that slot. Boundary reads have no slot.
An HTTP error or timeout still counts as a probe.

`gapMs` measures the previous finish to the next start. Use `startGapMs` for
the interval between starts. `maxStartGapMs` includes the boundary reads.
`tailGapMs` covers the last start through the last completed response.
All offsets use the same monotonic clock. Wall-clock timestamps support log
correlation.

In the interrupted rehearsal's forward receipt, `guardedResume.startOffsetMs`
marks the start of the resume attempt after the migration history check. It
includes the fixture's cluster, database and release checks before the command
runs.
`guardedResume.endOffsetMs` marks when the attempt finishes, even on failure.
A checkpoint can omit the end offset or the whole interval. Missing timing cannot establish
whether the command ran or succeeded. Compare this interval with probe times
to locate overlapping failures. Timing alone cannot establish their cause.

For each window, use `responseSummary` to report `successful` and `unsuccessful`
observation counts, `unsuccessfulBeforeFirstSuccess`,
`unsuccessfulAfterLastSuccess`, and `maxSuccessfulResponseIntervalMs`. The
before and after counts are `null` when no observation succeeded. The maximum
interval estimates the longest gap between consecutive successful responses, in
whole milliseconds. It is `null` with fewer than two successes.

For older schema v2 receipts without `responseSummary`, use `samples`. Count
outcomes other than `ok` as unsuccessful and estimate each successful finish
with `startOffsetMs + elapsedMs`.

An interrupted receipt covers completed observations through `throughOffsetMs`.
An open slot can still receive a probe. On settlement, `cadence.endOffsetMs`
records when the helper observed the action finish, including an exact slot
boundary. The last in-flight request and the final read can finish later.
The final file write and time after the last response are outside coverage.

Timed phases show elapsed milliseconds. `OBSERVED` reports action duration,
request counts, the longest gap between successful responses and unprobed slots.
It includes the before and after counts (`n/a` if nothing succeeded, `unknown`
for missing counts). A positive count after the last success means the final
sample failed.
These samples cover the fixture’s HTTPS route only. A passing rehearsal
allows failed requests. Gaps cannot establish exact downtime.

Inspect retained fixture resources after a failure. Set
`OCC_TEST_PRODUCTION_TUI_KEEP=1` to retain fixture resources after a success.
Remove the disposable cluster when you finish inspecting the evidence.

A result applies only to the selected source and image pair. A pair with
identical migration catalogs proves the real idempotent initialization and
committed-history path, not a schema-changing migration. This draft-only
rehearsal does not prove active Agent, model, or Slack continuity. A historical
compatible pair does not qualify later schema changes or a deployment of current
main. Recheck migration, restore and saved-configuration compatibility when
selecting another pair; retain those limits with the evidence.

## Qualify distinct controller and runtime images

Set the [ordinary TUI inputs](kubernetes.md#run-an-isolated-upgrade-qualification-lane).
Use Helm 4 on `PATH`. Qualification requires an installed server-side apply release and distinct controller and runtime digests. Preparation checks imported image IDs.

Unset the sign-in, controller return and online migration rehearsal flags.
Run from the repository root. Keep this shell for cleanup.

```sh
run_dir="$(mktemp -d)" && (
  node --env-file="$TEST_ENV_FILE" --input-type=module-typescript -e '
    for (const role of ["CONTROLLER", "RUNTIME"]) {
      const key = `OCC_TEST_PRODUCTION_UPGRADE_${role}_IMAGE`;
      if (!process.env[key]?.trim()) throw new Error(`Missing ${key}`);
    }' || exit
  node --env-file="$TEST_ENV_FILE" scripts/ci/prepare.ts --lane production-tui --state "$run_dir/state.json" || exit
  TMPDIR="$run_dir" node --env-file="$TEST_ENV_FILE" scripts/ci/run-tests.ts run production-tui \
    --state "$run_dir/state.json" --results "$run_dir/results.json" || exit
  set -- "$run_dir"/oce-production-tui-*/proof.json
  test "$#" -eq 1 && test -f "$1" || exit 1
  jq -es '
    ["Incumbent Helm release uses server-side apply",
     "Independent controller upgrade retained Agent revisions",
     "Independent runtime image upgrade and fresh model reply",
     "Final production setup attachable"] as $required |
    length == 1 and ([.[0].rows[].row | select(. as $r | $required | index($r))] == $required)
  ' "$1"
)
```

Require exit zero and `true` for both upgrades and handoff in order. [Retain the private observations](#retain-ordinary-upgrade-observations).
Save the image mapping and clean up even on failure.

```sh
if [ -n "$run_dir" ] && [ -f "$run_dir/state.json" ]; then
  install -m 600 "$run_dir/state.json" "$run_dir/state-before-cleanup.json"
  node scripts/ci/cleanup.ts --state "$run_dir/state.json"
fi
```

Keep the environment file and run directory private. Retain state if cleanup fails. Local
imports can change digests. This lane cannot qualify registry deployment or live EKS.

## Retain ordinary upgrade observations

The [ordinary TUI upgrade lane](kubernetes.md#run-an-isolated-upgrade-qualification-lane) samples authenticated `GET /installation` through the operator Pod’s
HTTPS proxy. The runtime window starts before the deliberate interruption and
includes the checks while both controllers are stopped and the single resume.
Its success flag covers that sequence. Later fleet checks and model replies have
their own results. Both receipts use the sample outcomes and cadence described above.

In the distinct-image production TUI upgrade test, the independent controller-only phase selects the primary running Agent using `--verify-agent` and `--verify-agent-namespace`. It compares `agent-continuity.json` and `agent-continuity-after.json` to verify that the Agent remains in the same namespace with the same identity and saved active revision. The test reports whether the Gateway Pod was replaced and records the Gateway container’s restart count (`null` if unknown) before and after the upgrade. A healthy Pod replacement is allowed. The two observations cannot establish uninterrupted service during the upgrade.

The ordinary controller upgrade also writes `controller-api-endpoints.json`.
This read-only observer surrounds the unchanged HTTP sampler. It binds the API
Service UID before the action and records the named Service, its labeled
EndpointSlices and API Pods. The `during` phase covers the HTTP recorder, including
its baseline request and final receipt write. Each read has UTC start and finish
times and monotonic offsets. To compare windows, align the HTTP samples by UTC
and use the HTTP receipt’s own `cadence.startOffsetMs` and `endOffsetMs` for
the upgrade action. The two files use different monotonic origins. Polls sleep one second after a sample;
slow reads leave larger gaps. Reads have a two-second Kubernetes timeout and a
three-second command timeout, plus the fixture's bounded termination grace.

Match slice Service-owner UIDs to `boundServiceUID` and endpoint target UIDs to
Pod UIDs. A null binding means the baseline Service was not observed successfully;
the observer never adopts a replacement. Missing, stale or unmatched owner and
target UIDs leave attribution unknown even when a labeled slice is present.
An empty `objects` list means the scoped read returned zero objects. A placeholder
EndpointSlice with an owner reference to the named core `v1` Service can report
`endpoints: null`. The receipt records an empty `endpoints` list for that slice.
Missing readiness conditions stay null.
A command failure has status `read-error` and leaves the result unknown. After a
timeout, the observer can continue when the runner confirms that the command
exited and its process group is gone. An interruption or uncertain command cleanup
stops the observer. If this occurs during the baseline, the fixture stops before it
starts the upgrade. The three reads run independently. Polling cannot locate exact
transition times or prove reachability. Compare their UTC windows with the HTTP
samples. Pod condition transition timestamps come from Kubernetes.
`actionSucceeded` covers the upgrade and HTTP recorder, while
`complete` describes observer completion. Partial receipts remain uncertain.

In the fresh `run_dir` from the lane command, retain each available receipt before removing the runner. A phase
the test never reached has no receipt. An interrupted phase can leave a partial one.

```sh
for receipt in forward-api-availability.json return-api-availability.json runtime-api-availability.json controller-api-endpoints.json; do
  for source in "$run_dir"/oce-production-tui-*/"$receipt"; do
    if [ -f "$source" ]; then
      install -m 600 "$source" "$run_dir/$receipt" || exit 1
    fi
  done
done
```

## Check a separate migration while the incumbent serves

Use the same local fixture and image inputs with
`OCC_TEST_PRODUCTION_TUI_ONLINE_MIGRATION=1` in place of
`OCC_TEST_PRODUCTION_TUI_REHEARSAL=1`. Select an image pair whose candidate
appends entries to the incumbent's canonical PostgreSQL migration catalog.

The test installs the previous release and runs the candidate chart's migrator
in a separate Job. It holds the real PostgreSQL migration lock and confirms the
candidate is waiting for it on both sides of a successful authenticated HTTPS
request. After releasing the lock, it checks the Job exit, verifies the complete
ordered migration history against the candidate catalog, and repeats the read
through the original API endpoint. The original API and worker Pod identities
and Helm release must remain unchanged at the measured checks.

This test does not change how the production upgrade command runs. The reads
show that the incumbent served before, while the candidate waited, and after
the migration completed. They do not measure availability during SQL execution
or qualify overlapping API or worker versions, browser sessions, or rollback.
