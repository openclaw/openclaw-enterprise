---
created: 2026-09-04
updated: "2026-12-03 16:35"
last_updated_session: "authoring-run/46f309af-fac9-44c6-b669-1bbf087f08f4"
---

# GitHub Actions testing flow

## Overview

[Coverage requirements](../testing/ci/required-checks.md)

## Entry Points

- `.github/workflows/ci.yml:jobs`: PR, main push, merge-group and manual checks on ephemeral runners.
- `.github/workflows/qa-advisory.yml:jobs`: QA every six hours on `main`; post-merge when `QA_ADVISORY_ON_PUSH=true`; trusted PRs select [advisory QA](../testing/ci/qa-advisory.md).
- `.github/workflows/full-integration.yml:jobs`: scheduled and approved manual main integrations, pinned to `github.sha`.

## Flow

```mermaid
graph TD
  A["PR or other CI event"] --> S["Select impact mode"]
  A --> AQ["Select advisory scope"]
  AQ -->|eligible; focused source verified| AJ["Selected advisory jobs: setup, tests, cleanup, results"]
  A --> N["Suite Audit and Static Checks: every mode"]
  S -->|full PR| Q["Report affected packages (advisory)"]
  S -->|full or tests| B["All ordinary or selected CI lanes"]
  B --> F["Prepare owned resources"]
  F -->|prepared| H["Run tests and validate cases"]
  F -->|preparation fails| J["Owned-resource cleanup"]
  H --> J
  H --> K["Sanitized lane results"]
  J --> G["CI Required: verify mode and job states"]
  S --> G
  N --> G
  K --> G
  G -->|full or tests| L["Aggregate same-source lane results"]
  G -->|docs| M["Documentation coverage result"]
  L --> R["CI coverage for selected lanes"]
  C["Scheduled tick or approved manual dispatch"] --> P["Source and environment preflight"]
  P -->|scheduled tick skips admission| D["Finish without suite jobs"]
  P -->|eligible| V["Acquire execution lock and revalidate"]
  V -->|scheduled recheck skips admission| D
  V -->|eligible| E["Protected test jobs"]
  V -->|all or dev-up-k3d| U["Credential-free installation job"]
  U --> T
  P -->|missing protection| X["Failed check"]
  V -->|missing protection| X
  E --> T["Owned preparation, tests, cleanup and aggregation"]
```

## Execution Trace

<a id="1-select-one-source-revision-and-coverage-group" class="anchor-alias"></a>

### 1. Select one source commit and coverage group

`.github/workflows/ci.yml:jobs`, `.github/workflows/full-integration.yml:jobs`,
`.github/workflows/full-integration-execution.yml:jobs`,
`scripts/ci/full-integration-preflight.ts:validateFullIntegrationPreflight`, and
`scripts/ci/test-suites.ts:loadTestSuites`

`loadTestSuites` reads ordered test, input, and preparation definitions.
`scripts/ci/run-tests.ts:main` rejects noncanonical manifests before [complete attempts](../testing/ci/run-lanes.md#run-a-complete-local-attempt).
`runner-inputs.ts:parseArgs` rejects unknown options and duplicate
`--test-name`. `selectLane` validates paths and names.
`runFile` uses an anchored, escaped pattern for one required standalone case.
`runner-aggregate.ts:validateLaneEvidence` rejects focused results.

`CI Impact` selects coverage. `Suite Audit and Static Checks` verifies checkout identity.
[Ordinary CI](../testing/ci/required-checks.md#scenarios) uses the event checkout without external service credentials.
Kubernetes runners require kernel NetworkPolicy enforcement.

PRs use the verified merge’s first-parent policy and diff; its second parent must
match the event head. Main pushes use the `before` policy for the verified `before`→`after`
diff. Forced pushes, older policies and missing history retain full CI.
Filename decoding preserves leading UTF-8 BOMs.
`scripts/ci/impact.ts:documentationPath` admits allowlisted Markdown, `docs/docs.json`
and `specs/rfcs/**/*.png`. Generated API references, other images, executables and
symlinks require full CI.

Registered test edits may include docs and corresponding manifest entries. Either
version’s `export` selects full CI because consumers can compute import paths.
Otherwise eligible tests run both trees’ owning lanes, plus `checks-baseline-2` for
TypeScript or `checks-baseline-1` for fixture-only coverage. Other changes, test-only
main pushes and remaining events require full CI. Unverifiable inputs fail closed.

`CI Required` rechecks mode and lanes: impact, static checks and selected lanes
must succeed; others must skip. Full/tests aggregate same-source results;
docs omits test artifacts. Impact summaries exclude paths and raw output,
exposing mode, fixed reason and accepted lanes. Selector errors fail.

`affected-packages` verifies full-mode PR checkouts and reports dependents without
selecting tests or gating CI. Base-loaded policy cannot prevent PR workflow changes.

`.github/workflows/qa-advisory.yml:eligibility` selects fixed, nonempty scopes.
Focused jobs verify SHA and ordered PR parents. QA materializes only the
[selected credential](../testing/ci/qa-advisory.md#trigger).

[Scheduled admission](../testing/ci/full-integration.md#trigger) rechecks
`github.sha`, cadence and receipts under lock. Cooldown skips coverage lookup.
`readUnmarkedClock` excludes explicit live targets.
`scripts/ci/full-integration-schedule-history.ts` validates workflow IDs before
filtering. Each attempt page requires valid, unique job IDs.

Scheduled GETs share one 502/503/504 retry unless `Retry-After` or zero quota
prevents it. Admission and coverage share one short-list recheck (limit 100).
Both require complete lists, nondecreasing totals and unchanged eligible
artifact IDs, runs, SHAs and timestamps.
Matching short pages can only justify skipping. Preflight rechecks the newest
scheduled admission and verifies a running lane step or completed work in
cooldown. Both job timestamps must precede or equal run completion. Only
skipped jobs can report them in reverse order. Partial history never proves
eligibility.
“Scheduled preflight diagnostic” shows stage and allowlisted HTTP codes.
Reruns require [fresh approved dispatch](../testing/ci/configuration.md#environments)
(dispatcher, team, environment). Slack Live permits one concurrent job across the repository; Local Kubernetes
Installation and Skipper Git each permit one per branch.

`scripts/ci/full-integration-reuse.ts:validateResults` permits first-attempt `all`
reuse; otherwise lanes run fresh.

After preflight on `main`, installation QA and Slack Live can overlap.
With `source_sha`, both queue on Slack Live in either order. Cancellation prevents
starts. [Aggregation](../testing/ci/full-integration.md#scenarios) requires both selected results.

Migration and application suites use separate PostgreSQL servers. Each Kubernetes
fixture lane owns its cluster and PostgreSQL server and verifies NetworkPolicy.
The action checks bridge netfilter before k3d startup. Blacksmith runs repository
credential HTTP, PostgreSQL, Unix-control and credential-material checks.
`scripts/ci/run-tests.ts:runLane` runs only audited `parallelFiles` concurrently.
Runners own state and cleanup.

Only the native IAM barrier test gets its disposable migrated database and application and migrator connections outside `GITHUB_ENV`. Its unregistered supplier stays local. Verify production writers separately.

`runtime-artifact` supplies CI `image-lanes`, Full Integration's `image-lanes-same-sha`
and Docker Model Runtime, and [First Agent Smoke](../testing/ci/first-agent-smoke.md).
Aggregates check producer and consumers.

`scripts/ci/first-agent-smoke/images.ts:buildImages` labels the registry before handoff
and waits for parallel commands before reporting failure.

[run-ci-lane](../../.github/actions/run-ci-lane/action.yml) prepares, tests, cleans up and uploads sanitized results. Callers supply source, credentials, environment and timeout. Tests reserve five minutes.

PR merge-ref and main dependency caches exclude results and credential-bearing state. Protected jobs never promote PR artifacts.

### 2. Prepare resources under the job owner

`scripts/ci/prepare-cli.ts:runPreparationCli` and `scripts/ci/k3d-preparation.ts:ensureK3dCluster`

[Resource preparation](github-actions-testing/preparation.md).

`scripts/ci/prepare.ts:prepareLane` pre-pulls `logging-collector`’s
Collector and Node images plus Prometheus and Grafana pins.
`scripts/ci/k3d-image-admission.ts:ensureDockerSourceImage` verifies local digests or calls
`scripts/ci/image-pull.ts:pullImage` and checks the downloaded digest. Registry 5xx/rate limits retry within budget; missing manifests or authorization refusals fail immediately. Unpinned Node overrides retain test-owned pulls.

Full Integration requires [compatible cache exports](github-actions-testing/preparation.md)
before OpenShell source builds. Exports retain their builder and fixed epoch;
credentials stay in preparation. Mutable scopes make cache hits best effort.

`scripts/ci/k3d-preparation-diagnostics.ts` records Kubernetes host snapshots. Failed reads, bounded
by time and size, save `<state-file>.diagnostics.json` outside the cluster directory.
Fixture lanes use `--no-rollback` and registered teardown. Staged sign-in disables
rollback too; unacknowledged creation requires reconciliation rather than
name-based deletion/retry. Observation failures preserve the original error.
`nodeLogExcerpt` orders streams and retry summaries by UTC timestamp and ASCII
comparison ([CI guide](../testing/ci.md)).

`scripts/ci/run-tests.ts:runFile` waits up to ten seconds per file for initial k3d bookmarks,
bounded by the lane deadline. Tests need one second left.
`scripts/ci/k3d-diagnostics.ts:projectAgentNamespaceActivity` keeps 40 `agentNamespaces`
entries, capped at 200 Pod and 200 Event records per file and cluster. Events require
namespaces seen by that cluster’s managed Pod watch, including concurrent siblings.
Messages are redacted and truncated. Pod specs are omitted. Failed removal of private
raw files emits a sanitized warning.

Before Agent Pods exist, `tests/helpers/kubernetes-real.ts:waitForDeploymentAvailable`
captures Deployment logs and Pod/events, retaining the last eight `containerLogs` records.
Without runner capture, it emits projected diagnostics. `unavailable` means
observation failed; missing records do not prove healthy startup.

Dedicated Codex preparation and offline operator profile generation share
`scripts/lib/codex-seccomp-profile.ts:deriveCodexBwrapProfile`. Before publishing the Localhost profile to the live suite, preparation must verify
a successful workspace write and a denied write to a container-writable path outside it.
Native runtime-image tests require the exact `cluster.codexDockerSeccompProfile`
path and SHA in `OPENCLAW_ENTERPRISE_CI_STATE` for dynamic profiles.
Standalone runs fall back to the reviewed, pinned manual profile.
[Operators provision production nodes](../guides/deploy/codex-sandbox.md).

`scripts/ci/staging-qualification.ts:prepare-signin` checks both sources before
image pulls and again when creating the
[sign-in plan](../release/staging-qualification.md#prepare-a-controller-pair).

### 3. Execute and account for actual cases

`scripts/ci/run-tests.ts:runFile` starts Node via `runner-process.ts:runNode`.
`runner-reporter-output.ts:readFileEvidence` accounts for
`reporter.ts:jsonLinesReporter` JSON Lines. `runner-lifecycle.ts:runCompleteLifecycle`
forks per phase using checkout-supplied manifests, tests, preparation and cleanup.

`runner-inputs.ts:normalizeFile` validates `file.env`. `runFile` merges filtered inherited/declared values, `lane.env`, preparation defaults, `file.env`, then generated values. `validateLaneInputsBeforeSideEffects` reads manifests before OpenShell
preparation. `file.env` wins for model selectors. Unfocused
`openshell`, `openshell-policy`, and `openshell-installers` require both
credentials. `scripts/k3d` passes `--selected-file` to `scripts/ci/prepare.ts`.

Compact results retain test names, locations and outcomes. Messages/frames cap at 600/240 UTF-16 units before markers. Saved message/stack inputs cap at 16,384. A second cut splitting a complete registered single-line value omits its field and context. Redaction strips checkout paths. Nonpublic job/child values (8+ units) use `[env:NAME]`. Token/key shapes, URL passwords and password assignments use `[redacted]`, including generated values. Saved diagnostics mask whole credential-bearing lines and may include a direct cause’s same-file coordinates.

HTTP diagnostics keep numeric actual/expected statuses, allowlisted OCC codes and available ChatGPT operation/status. Denials, plugin-readiness and rollout stages use allowlists. Rollouts keep allowlisted Pod phases/reasons, readiness/scheduling flags, restarts and exit codes.

`skipper-release.ts:runSkipperOperation` projects captured errors. `skipper-failure-receipt.ts` publishes failed installed-proof wrapper
[checkpoints](../testing/ci/full-integration.md#results-and-limits).

`openshell-progress.ts:emitOpenShellProgress` emits fixed lifecycle categories.
`runFile` adds lane/file labels. [Receipts](../testing/ci/openshell-execution.md#interpret-timing-and-proof)
retain installation ordinals and millisecond offsets outside live logs. Parent
byte limits precede partial-record bounds. Failure tails omit markers/separators.

Coverage requires actual cases and final reporter output. Results retain failure,
timeout and cleanup outcomes. A skipped suite fails the file without adding a
case. A skipped test or a test marked TODO also fails the file. If both apply,
the runner counts the test as skipped when it records a case.

Node names its file wrapper after the absolute file path. If a test case has
that exact name and a skip or TODO, the runner counts it even without a
declaration line. The receipt shows the relative path and sets
`nameWasAbsolutePath` to `true`. This display label cannot satisfy a required
name. Every required name needs a literal match, and every counted occurrence
of that literal name must pass.

For other test cases without a declaration line, a skip or TODO adds no case
to the totals. The runner records `unexpected-skip` with the file and status.
The issue omits the name and reason. `runner-aggregate.ts:validateLaneEvidence`
rejects a passing file with a marked case. It also rejects success if a file
or lane retains `unexpected-skip`, even without a corresponding case row.

A failure from directives alone can use `locationsOnly` diagnostics. These
entries keep fixed labels, checked locations and omission counts. Full entries
take priority in `runner-failure-diagnostics.ts:recordFailure`. Diagnostics
cannot establish coverage.

<a id="4-clean-up-and-publish-the-bounded-result" class="anchor-alias"></a>

### 4. Clean up and report results

`scripts/ci/cleanup.ts:main` and `scripts/ci/run-tests.ts:main`

`.github/actions/run-ci-lane/action.yml` replaces the retried lane’s sanitized result.
`attempt-<run attempt>-<artifact-prefix>-<lane>` keeps failed `--failed` attempts outside aggregation.

Every 15 seconds, `scripts/ci/memory-sampler.sh` samples memory pressure, RSS,
process IDs, containers and disk, excluding arguments and environment.
`k3d-fixture-configuration` logs live test summaries.
Runtime startup and browser lanes sample before preparation through cleanup, then summarize.
Attempts upload `memory-<artifact-prefix>-<lane>-attempt-<run attempt>` (about 1 MiB maximum).
Sampling/upload failures are advisory. Only live summaries survive runner loss.

`scripts/ci/export-image-reconciliation.ts` retains available `images-packaging`
controller and runtime tag cleanup records. Planned records cannot prove creation.
Tags grant no authentication or deletion authority. Missing state or empty inventories
cannot prove cleanup. The export excludes the runtime-images test tag, other
resources and private environment values. Export, upload or runner failure can prevent retention.

`diagnostics-<artifact-prefix>-<lane>-attempt-<N>` preserves fixture bootstrap
diagnostics through cluster/private-state cleanup.

Per-file cleanup releases databases. After namespace removal,
`scripts/ci/reset-k3d-model.ts:main` locks the journal, rejects duplicate IDs,
and delegates database cleanup and ownership checks to `cleanupResourceIds`.
Job cleanup removes owned resources, including Collector objects and logs.
Sign-in transitions and proof readers reject expired issuance.
Cleanup errors fail except [QA image warnings](github-actions-testing/preparation.md).
`cleanup-staged-signin.ts` supplies the state digest and custody.
`scripts/ci/cleanup.ts:cleanupState` validates both under lock before exact
server/network deletion and volume checks. After a persisted mutation marker,
fixture fallback requires completed cleanup. Verified pre-mutation refusals permit fallback.
See [named-volume limits](../testing/local.md#staged-sign-in-cleanup).

`scripts/ci/command-supervision.ts:runCommand` awaits exit and pipe closure for preparation and cleanup.
`scripts/ci/cleanup-command.ts` stops POSIX groups when caller IPC closes.
At [timeout](../testing/ci/configuration.md#runner-overrides), the caller sends TERM, KILL after one grace period,
and closes retained pipes after another. Windows signals its direct child.

`scripts/ci/runner-process.ts:killDescendants` stops cleanup groups before sweeping descendants.
`tests/helpers/postgres-worker-revision-fixture.mjs:disposeStep` records timeouts and continues.
Root hooks allow two seconds for reports (immediate on cleanup failure), with a
60-second skipped-hook backstop. Failed resources remain recorded.

`scripts/ci/runner-aggregate.ts:aggregateGroup` checks SHA, ownership, jobs and execution.
For a selected Skipper release, `skipper-release.ts:qualifySkipperRelease` also
requires complete full-scope runner evidence from the exercised owning file,
alongside the source, image, journey proof and cleanup checks.
Reused lanes retain separate owners; fresh lanes retain matrix parents.
`scripts/ci/cleanup.ts:main` records final cleanup. Complete mode retains its
journal until cleanup. Confirmed loss stops automatic cleanup for reconciliation. Installed Skipper records its own. [Execution evidence](../testing/ci/full-integration.md#results-and-limits)
requires every lane's required cleanup to pass. Later delivery failures
keep checks red; missing artifacts cannot qualify.
`ssh-host` needs a [disposable host](../testing/ssh.md#ssh-raw-hosts).
Runner loss can prevent teardown and erase private `RUNNER_TEMP` state; external reconciliation
awaits an approved resource ledger.

## Debugging and Verification

- `node scripts/ci/run-tests.ts audit` checks checkout inventory against the suite map.
- `node --test tests/integration/ci-runner.test.ts 'tests/integration/ci-runner-*.test.ts'` checks runner outcomes, process cleanup, preparation, redaction, startup, and OpenShell reporting.
- Serialize unstable local Kubernetes lanes; GitHub Actions keeps its matrix.
- Missing prerequisites fail setup; supply approved resources without skipping required tests or substituting fixtures.
- Retain sanitized results for seven days, excluding private state and credentials. Recover teardown from run-owned state on its original host and path.

## Related docs

- [Testing guide](../testing/README.md)
- [CI suite map](../../scripts/ci/test-suites.json)
- [Integration implementation specification](../../specs/plans/19-github-actions-test-coverage/index.md)
- [Upstream infrastructure report](../../specs/plans/19-github-actions-test-coverage/source-audit.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-09 05:52: Explain skipped job timestamps.

- 2026-12-07 00:35: Limit directive diagnostics. (authoring-run/b83c667b-5740-4a70-ba01-3215f9f40282 - 3e69d41fcbf50e6265c2a3636c125a79b32b04ca)

- 2026-12-03 16:35: Trace registry handoff. (authoring-run/46f309af-fac9-44c6-b669-1bbf087f08f4 - f582e3f8509673237c7267dedd08c4c5b153ae2d)

- 2026-12-03 12:42: Locate direct causes. (authoring-run/d217e062-37c3-4816-870d-ee8a6573376b - 0f7b19331790b5e487fb1b1917283b555a5603f1)

- 2026-12-03 10:29: Synchronize k3d watches. (authoring-run/c7ce139c-5294-4768-b420-41f730ba443d - 4ee454ae6eecab4954bed5375a9a8ce018ffd6f7)
- 2026-12-03 10:23: Clarify failure diagnostic limits. (authoring-run/aa99624e-8559-4753-971b-1519d6996ccc - 4ee454ae6eecab4954bed5375a9a8ce018ffd6f7)

- 2026-12-02 16:44: Explain scheduler identity checks. (authoring-run/22ce5378-a852-4757-bea6-e3c388eeb021 - efb8b0a6b9448ab14707c3294e60e21735dbba53)

- 2026-12-01 03:07: Explain completed-run cooldown skips. (authoring-run/20abe145-f1d9-4120-9588-db121db780e1 - 0927203c08f8d4e20395f894099e47c1f418e24b)

- 2026-11-30 14:50: Explain the active-run check on short admission lists. (authoring-run/6830ae68-f134-4ba2-a5da-9e0f03056776 - 476bc692bf95f80e7f82d809b7128cefbd9ee672)

- 2026-11-30 08:42: Document the shared artifact-list recheck. (authoring-run/580938b0-18ec-4176-a950-2860ae7f66df - 1c914695e19ca748087d706eb4b4a4b6cd88098d)

- 2026-11-27 23:38: Require complete runner evidence for selected Skipper release qualification. (authoring-run/d707de84-8d1d-420b-942f-fe6319b6277a - 0b9b2054cf1f52a2e46199b45262fba263ae99aa)

- 2026-11-26 09:22: Correct QA and Slack job ordering after preflight. (authoring-run/c0252158-2b99-4167-b929-2fb7bb342dbc - c388219bf7ca532d031a8c49c83029c135cc6a55)

- 2026-11-24 23:19: Label the CI result by the lanes selected. (authoring-run/1f0b6c73-ecfe-4be5-9871-4efc67a2ff76 - 59e36d118540fd64ed43d8feddbcd9599604afd7)

- 2026-11-24 22:18: Check sign-in compatibility before pulls. (authoring-run/6f832bfe-362b-4a10-a2c9-6d2e71f33bd5 - e74f86b18a839cd2b7b6d82a1c43b960f50b5f01)

- 2026-11-22 10:45: Trace the shared parent-side command supervisor. (authoring-run/78c89934-02fc-415d-b3ba-2fdb677b314e - 427e14ba93239035c9cc7445dcf19710d72bab67)

- 2026-11-20 17:14: Trace journal loss. (authoring-run/afe48f49-5009-4789-a0b2-7fa6818bb815 - acbfc35811e8929485813bbd315f5d12f71a4028)

- 2026-11-19 19:23: Retry reads and report failures. (authoring-run/ca808f62-526d-4d1c-84db-c33c517e3954 - ebcbd2f60535c36b3a9b63847a2d052363cd29a6)

- 2026-11-18 03:26: Use TypeScript preparation. (authoring-run/ac86eb9c-8f66-4c1a-b92a-ec70193e5fd5 - f5ac2329754d41a36a6cc47950cd3a95eae1ebfc)

- 2026-11-18 01:27: Update preparation pointer. (authoring-run/e8f2d1a8-8c76-495f-a77d-cfae21e183ef - 86c25391636e35f3d4bbdc88e2acd52e03aaa7a7)

- 2026-11-16 14:39: Trace k3d reset. (authoring-run/e5aafd87-9592-4149-91ef-70e267b07458 - 6b5a5de39078edb635f92d983bef6f364af1007d)

- 2026-11-14 20:09: Trace image receipt and binary validation in Repository Credentials preparation. (authoring-run/58978de1-4b4d-4b2a-837b-1213bb8a2abb - a411a7eba68705e57330acfd2057083c367cbd9d)

- 2026-11-14 16:26: Run the CI test runner directly from TypeScript and identify the subprocess, reporter, and lifecycle owners. (authoring-run/a666c2a4-38f8-44f8-ba0a-ab21c9a1610d - 5e9510884b5aabf79ed6a73d4362cb245eec8b05)

- 2026-11-14 13:17: Validate options. (authoring-run/d26b1f82-7e6f-460d-97d3-6a187c060e96 - cc06a6ec22b7071dc7913086a0d891da53d8f8be)

- 2026-11-12 11:00: Validate OpenShell cohort credentials. (authoring-run/2f421f2e-6313-4a70-a0e0-821995778b2f - 7040f7a648359a9c43d280b83efbc27be991049c)

- 2026-11-12 04:19: Reconcile admission history. (authoring-run/8af5a8e8-5e42-409d-b53e-989087ed46ce - e17d59871db7fbdf53543e055236a849d33f9efd)

- 2026-11-12 04:02: Repair admission diagnostics. (authoring-run/8403e2bb-cd27-449b-8ae7-ef78b7a05922 - 61ec16d5f18a8875213dd072b97384a880f82b25)

[GitHub Actions testing documentation history](github-actions-testing/history.md) preserves the older dated entries.
