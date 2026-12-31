---
kind: reference/ci
tags: [human_verified]
# Backfilled from the verification tag recorded in 17ff921c5.
last_verified: "2026-11-04"
---

# Full Integration

## Overview

Use [QA Matrix Requests](../../../.github/workflows/qa-advisory.yml) to run
selected lanes against their databases, containers, clusters and providers.
`Full Integration Aggregate` checks their results outside the merge gate.

<a id="when-it-runs"></a>

## Trigger

GitHub schedules the [Full tier](../ci.md#when-do-separate-integration-workflows-run)
at 03:07 and 15:07 UTC. An unchanged `main` commit can run again. The workflow
skips tests if `main` has moved past the scheduled commit, a full run is active
or the cooldown still applies. Automatic starts must be at least 60 minutes
apart and at least 15 minutes after the previous run finishes.

The workflow checks eligibility before and after it enters the queue. It must
confirm the admission receipt before setup. A successful preflight can mean
the workflow skipped tests.

If GitHub lists fewer receipts than it reports, preflight reads the list again.
If both lists match and remain incomplete, a new start requires complete schedule
history from QA Matrix Requests and the retired Full Integration workflow.
Preflight must find the current run. Every other scheduled run in those workflows,
including Quality, must have finished at least 60 minutes earlier. Preflight still
checks manual runs, earlier pushes and environment policy. Missing or conflicting
evidence fails the check before setup.

On `main`, replace the default `lane=advisory` with one supported Full Integration
lane or `all`. Leave `paths` and `test_file` blank. The workflow rejects mixed
requests. The dispatcher must [approve the run](configuration.md#environments).
On a PR, the `full-integ` label requests
[the full suite on the merge commit](#run-the-full-suite-on-a-pr).

To qualify a full release, [Release OCE](../../release/README.md) calls `ci.yml` directly
with `lane=all`. The source must be in protected `main` history or be the
[verified patch commit](../../../scripts/ci/release-source.ts) for an approved version change.
The release requires a successful aggregate for that SHA in its own run and attempt.
CI, schedule and PR results cannot qualify a release.

## Scenarios

Dispatch Preflight checks environment policy. For an explicit `all`, the
[planner](../../../scripts/ci/full-integration-plan.ts) selects `full-integ`
from the approved source. It checks the resulting `full` group against the
shared matrix and individual jobs before setup. A focused request keeps
only the requested caller.
The `openshell` caller can select several jobs. Logging Collector shares
the full matrix and has a separate job for a focused request.

On a schedule, the planner checks the complete job table first. It omits the
configurations that [ordinary CI](required-checks.md) or [Advisory](qa-advisory.md)
already covers. Advisory owns the four local k3d installation jobs.

In `checks-baseline-2`, the schedule runs only the [OpenShell predecessor upgrade](../../../tests/integration/openshell-predecessor-upgrade.test.ts)
from the tested commit's first parent. The job keeps full Git history, tool
setup, typecheck, CLI build and cleanup. The schedule does not repeat the
other 172 files on unchanged commits or run them after CI Impact skips a
docs-only push. To run the complete lane, [request `all`](#run-a-protected-integration-lane).
The scheduled OpenShell and k3d model jobs keep their live tests.
Automatic CI owns their [First Agent support checks](../ci.md#first-agent-support-checks).

[QA Matrix](../../../.github/workflows/ci.yml) runs the selected
feature tests. It calls [End2End](../../../.github/workflows/end2end.yml)
only for `repository/withdraw-during-fetch`. That job gets read access to
repository contents and no inherited secrets. Bootstrap and First Agent
keep their [own requests](../ci.md#when-do-separate-integration-workflows-run).

Each job keeps its shared setup and cleanup. Full Integration Aggregate
requires every selected result in this attempt and checks each job's status.
Older sources keep their saved group order, helpers and selectors. If a source
has both tags and a saved group, membership must agree. Only approved sources
from [before run tags](https://github.com/openclaw/openclaw-enterprise/pull/8814)
can use a saved group alone.
The workflow and aggregate stay at the trusted workflow commit.

After preflight, the Shipped Installation QA Matrix and Slack Live can run in
parallel on ordinary `main` runs. Release QA shares the Slack Live queue, which
prevents overlap with Slack Live and serializes Slack jobs across runs.
The table includes explicit requests. Use the [tier preview](../ci.md#compare-test-selections)
to see which jobs run on a schedule.

| Setup and action                                                                                        | Expected outcome                                                                                                                                                                       | Test source                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Docker and Kubernetes model execution                                                                   | [Docker deployment refusals](../docker.md) and [Kubernetes model calls, Pod replacement, Secret rotation, and first-Agent reuse](../kubernetes.md#kubernetes-model-turns-and-secrets). | [Docker Model Runtime](../../../scripts/ci/test-suites/docker-model.json), [k3d Model Runtime](../../../scripts/ci/test-suites/k3d-model.json) |
| [Private gateway routing](../kubernetes.md#private-gateway-routing)                                     | Workspace files and native administration requests pass through Envoy and OCC while preserving Agent access boundaries.                                                                | [Gateway Routing](../../../scripts/ci/test-suites/gateway-routing.json)                                                                        |
| [Terminal chat across deployment changes](../kubernetes.md#production-tui-tests)                        | Interactive terminal chat continues across an Agent revision change in a Helm installation.                                                                                            | [Production TUI](../../../scripts/ci/test-suites/production-tui.json)                                                                          |
| [Slack access](../slack.md)                                                                             | Slack isolation, issued credentials, and model calls.                                                                                                                                  | [Slack Live](../../../scripts/ci/test-suites/slack.json)                                                                                       |
| [OpenShell Agent deployment and sandbox policies](../openshell.md)                                      | Sandbox enforcement and first-Agent setup.                                                                                                                                             | [OpenShell](../../../scripts/ci/test-suites/openshell.json)                                                                                    |
| [Local Kubernetes installation and recovery](../kubernetes.md#local-kubernetes-installation)            | Installation, recovery, and Keycloak sign-in.                                                                                                                                          | [Local Kubernetes Installation](../../../scripts/ci/test-suites/dev-up-k3d.json)                                                               |
| [Private Git access and credential withdrawal](../repository-credentials.md#verify-prepared-native-git) | An installed Agent can use private Git; withdrawing its credentials interrupts an authenticated fetch while chat remains available. Uses synthetic model and Git credentials.          | [Installed Skipper private Git and live withdrawal](../../../scripts/ci/test-suites/skipper-prepared-git-installed.json)                       |
| [Log forwarding and recovery](../local.md#metrics-and-observability-tests)                              | The collector forwards logs and recovers after exporter failures.                                                                                                                      | [Logging Collector](../../../scripts/ci/test-suites/logging-collector.json)                                                                    |
| [Logs from live model calls](../local.md#kubernetes-observability-acceptance)                           | Embedded and dedicated runtimes emit OpenTelemetry logs during real model calls.                                                                                                       | [k3d OTEL](../../../scripts/ci/test-suites/k3d-otel.json)                                                                                      |
| [Multi-provider Keycloak Helm upgrades](../kubernetes.md#keycloak-oidc-tests)                           | Helm upgrades transition from single to two-realm Keycloak OIDC and remove a provider on k3d without model API credentials.                                                            | [Keycloak Multi-OIDC Helm on k3d](../../../scripts/ci/test-suites/keycloak-oidc-k3d.json)                                                      |
| [Worker startup deadline](../../../tests/integration/dev-up-timeout.test.ts)                            | Local Setup waits the full 300-second deadline before failing a worker that is running but not ready.                                                                                  | [Helper Timeout](../../../scripts/ci/test-suites/helper-timeout.json)                                                                          |
| [Agent workflows across installations](qa-advisory.md#scenarios)                                        | Selected installation, preset, and scenario combinations.                                                                                                                              | [Shipped Installation QA Matrix](../../../scripts/ci/test-suites/qa-matrix.json)                                                               |

The links open each job's manifest. In QA Matrix Requests, look under
`Execute /`. In Release OCE, look under `Full Integration /`.

The [isolated upgrade qualification](../kubernetes.md#run-an-isolated-upgrade-qualification-lane)
selects two distinct runtime images. It checks continuation through the production
upgrade and verifies that the stopped Agent first runs the new image when
explicitly deployed after the upgrade. Its cancelled turn must stay cancelled.
The scheduled Production TUI job exercises the regular revision cutover.

### Populated OpenShell upgrade

On an admitted scheduled run on `main`, **Populated OpenShell controller upgrade** installs the first-parent commit on disposable k3d with Helm 4 and PostgreSQL. The previous controller deploys a Dedicated OpenClaw Agent in the bundled OpenShell Sandbox. The Agent writes a unique marker to its workspace. The job runs `occ installation upgrade apply` with the candidate controller and keeps the runtime image fixed. It checks the Installation ID, saved Agent revision, and replacement API and Worker Pods. A fresh session with the same Agent must read the marker.

Check the job conclusion for the result and `lifecycle.json` for test counts and cleanup.
The [rehearsal](../../../scripts/ci/test-suites/openshell-populated-upgrade.json) runs separately from the release aggregate.

- `images.json` identifies the source commits and image digests.
- `upgrade.json` records the upgrade duration and the successful workspace check.
- If the test fails, check `phase` in `upgrade-failure.json` to locate the failed step.
  For Helm failures, `observed` lists known milestone files that the helper found.
  The receipt excludes file contents and error messages.

`all` selects the workflow's supported lanes, not every lane registered in the
repository. [Manually prepared lanes](../manual-tests.md)
remain excluded. QA's default `all` also excludes its four
[explicit scenario selectors](qa-advisory.md#select-scenarios).

In the hosted QA matrix, the CI account can select only built-in Codex
permission profiles. Both Compose and Kubernetes run OpenClaw model/UI checks
and Console credential management for both presets. The matrix excludes Codex Git write,
denied Git push, and Slack because each starts a native
Codex turn with a custom permission profile. The test log and `matrix.json`
list the exclusions. The separate Slack Live lane still runs. A local QA run
with an account that supports custom profiles can select all three scenarios.

<a id="run-it"></a>

## Execution

### Run the full suite on a PR

A member of `@openclaw/maintainers-oce` can request `lane=all` on an open,
ready PR from this repository to `main`. The PR author must be a person.
The merge commit supplies the workflow and test code. The run uses live
test accounts and sends messages in the test Slack channel.

1. [Verify both merge parents](configuration.md#verify-pr-source-before-labeling).
   Review all code that can access the [PR test accounts](configuration.md#environments).
2. Apply the `full-integ` label. In **Review deployments**, check the workflow,
   requester and merge SHA. The member who applied the label must approve
   `integration-end2end-pr`. Repeat the check if Slack Live requests approval.
   Reject any mismatch.
3. Check [results and cleanup](#results-and-limits) for every lane at the
   reviewed merge SHA. Keep the label until the run ends, then remove it.

The workflow checks the current label, base, head and merge after approval.
Only the first attempt can run. For a retry or a changed commit, review the
current merge and apply the label again. PR runs cannot select a release source,
qualify a release or change scheduled coverage.

### Run a protected integration lane

Configure [integration environments](configuration.md#environments), inspect
the intended `main` commit and dispatch the required lane. For Gateway Routing,
run this command.

```sh
gh workflow run qa-advisory.yml --ref main -f lane=gateway-routing
```

Confirm the run's `headSha` matches the inspected commit, then complete the
[dispatcher's team approval](configuration.md#environments). To request every
supported Full Integration lane, use the same approval procedure with this command.

```sh
gh workflow run qa-advisory.yml --ref main -f lane=all
```

Each manual request has its own execution queue. It can proceed while a
scheduled run is active.

### Run the hosted local installation lane

```sh
gh workflow run qa-advisory.yml --ref main -f lane=dev-up-k3d
```

Check `headSha` and `full-results-dev-up-k3d`; every case must pass without skips.
The 180-minute job budget includes setup/cleanup. Manual runs require the same
team approval as credentialed lanes. Start a new approved dispatch to retry a manual run.
Retry a scheduled failure through a new approved manual dispatch.

## Results and limits

Check `Execute / Full Integration Aggregate` in QA Matrix Requests or
`Full Integration / Full Integration Aggregate` in Release OCE. Check the
selected jobs and their `full-results` artifacts for the tested commit. Apply the shared
[result and cleanup requirements](run-lanes.md#results-and-cleanup) to each selected lane.

For a scheduled run, check the 16 lanes in the aggregate and the separate
[populated OpenShell upgrade](#populated-openshell-upgrade). Its result and
cleanup appear in its own job. A schedule cannot issue a full-coverage marker
or a release qualification.

After the queue checks, preflight uploads `full-integration-admitted-v1` on
the first attempt of a scheduled or manual `all` run on `main`. This one-day
receipt records admission only. Check the lane results for execution evidence.

Only a manual `all` run on `main` can upload `full-integration-exercised-v1-<sha>`.
It expires after seven days. Match the run, attempt and tested SHA.
This marker records complete execution. Assertion failures can still make
the aggregate fail. Setup errors, missing or skipped cases, incomplete
cleanup, cancellation and retries prevent the marker. Its absence gives no
execution proof. Use the aggregate for the pass or fail result.

Each lane must record final cleanup separately from file cleanup. Missing
resource state cannot clear an earlier cleanup failure. A later export or
upload failure still fails the job and aggregate. Missing lane artifacts
prevent qualification.

The installed-Skipper lane publishes a sanitized passing receipt only after its
test and owned-resource cleanup succeed. Complete full-scope results retain
empty issue lists and each file's exercised status, exit code, and signal for
coverage validation. Focused or incomplete results carry no full-coverage proof.

When an aggregate selects a Skipper release, qualification requires complete
full-scope runner evidence. The owning test file must be exercised and pass
with a Node exit code of zero and no signal or file failure. The runner and file
must report matching passing counts and empty issue lists. The selected
source SHA, checkout-image scope and digests, journey proof, and cleanup checks
still apply. This evidence covers checkout images with a synthetic model trust
layer; it does not qualify published images.

Raw test output and diagnostics remain private. Failed native operations report a known operation label and, when available, a bounded exit code or allowlisted signal/error code. These log fields do not prove that the installed journey passed.

If the installed proof fails and the job can continue, look for
`attempt-<attempt>-full-failure-skipper-prepared-git-installed`, retained for seven
days. Its single JSON file records the run, attempt, source SHA, failed outcome,
last recorded stage and installed cleanup status. For `selected-test`, the
receipt also records the allowlisted `testOperation` and `lastTestCheckpoint`,
with `unknown` for missing or unrecognized values. For a selected structured
Gateway chat refusal, the receipt includes `gatewayChatPhase` when it can identify
ordinary chat before private Git (`before-private-git`), a native Git turn
(`native-git`), or ordinary chat after Git withdrawal (`after-withdrawal`).

For a selected `gateway-exec` failure, the optional `gatewayExec` object contains
the recorded process `exitCode`, allowlisted `signal`, or allowlisted error `code`.
`helperEntered: true` means the failed exec returned a matching entry marker from
its Gateway Node helper. The helper emits the marker before it attempts the
HTTP request. If the field is absent, helper entry is unknown.
Missing and invalid fields are omitted. A signal alone leaves the cause of
termination unknown.
After a failed runner, the writer uses complete valid ledger rows before the
first malformed or non-object row. It ignores blank rows and selects the last
recognized checkpoint for the selected mode, excluding retirement. A missing
or unreadable ledger leaves the checkpoint `unknown` but preserves a verified
operation. Optional failure evidence cannot replace the selected-test failure;
passing proof still requires strict ledger parsing. A missed stage write can leave an earlier stage
visible. Checkpoints do not establish successful cleanup.

Cleanup `passed` covers registered teardown callbacks, verified cluster and
network removal, released installation ports and model-directory removal. It
excludes the private work directory and the outer Git fixture's teardown. This
failure receipt is separate from success aggregation and cannot qualify images.
Cancellation, runner loss or job timeout can prevent its publication. A passing
proof does not exercise this failure upload.

Checkout image-build failures identify each failed role (controller or runtime), exit code, known error code or signal, killed flag, elapsed time and configured budget. Process fields come only from Docker command failures; journal and pre-dispatch failures leave them `unknown`. Accessor-backed fields also stay `unknown`. A signal or elapsed time alone does not prove a timeout. The [build helper](../../../tests/helpers/dev-up-model-provider.ts) preserves original errors for local inspection but excludes their command arguments and output from CI summaries.

The `openshell` dispatch runs policy, installers, and the two
[private inference tests](../openshell-coverage.md#private-inference) on separate VMs.
Older releases without the private tests keep their two original lanes.
Before the jobs start, the shared cache warmer exports both image caches
from the selected commit. A PR can write only to its own merge ref's cache.
A failed export or cleanup blocks the jobs. Each job still builds from source.
Another export, eviction, or import failure can cause a cache miss. The aggregate
requires a result from each selected lane. QA Advisory uses
[parallel per-file runners](qa-advisory.md#openshell-file-coverage).
Use the [shared cleanup procedure](run-lanes.md#results-and-cleanup) for local runs.

Full Integration runs its own checks even when ordinary CI passed on the same
commit. An ordinary CI artifact cannot replace a missing result. Shared image
caches and preparation within each job still apply.

## Files

- [QA Matrix Requests](../../../.github/workflows/qa-advisory.yml) selects the request, checks approval and manages the execution queue.
- [CI](../../../.github/workflows/ci.yml) runs Full Integration and checks the selected results.
- [Dispatch preflight](../../../scripts/ci/full-integration-preflight.ts): lane and environment policy.
- [PR approval](../../../scripts/ci/end2end/pr-request.ts) verifies the reviewer and merge commit.
- [Suite index](../../../scripts/ci/test-suites.json): group membership; exact manifests are linked in Scenarios.
- [Test runner](../../../scripts/ci/run-tests.ts): expected-case and result checks.
- [Lane action](../../../.github/actions/run-ci-lane/action.yml): preparation and cleanup.
