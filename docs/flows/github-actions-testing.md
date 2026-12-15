---
created: 2026-09-04
updated: "2026-12-15 05:29"
last_updated_session: "authoring-run/2dc2ca28-b48e-4236-ab5b-c11e202eb547"
---

# GitHub Actions testing flow

## Overview

[Coverage requirements](../testing/ci/required-checks.md)

## Entry Points

- `.github/workflows/ci.yml:jobs`: PR, main push, merge-group and manual checks on ephemeral runners.
- `.github/workflows/qa-advisory.yml:jobs`: [Advisory triggers](../testing/ci/qa-advisory.md#trigger).
- `.github/workflows/full-integration.yml:jobs`: scheduled and approved manual main integrations, pinned to `github.sha`.

## Flow

```mermaid
graph TD
  A["PR or other CI event"] --> S["Select impact mode"]
  A --> AQ["Select advisory scope"]
  AQ -->|eligible; focused source verified| AJ["Selected advisory jobs: setup, tests, cleanup, results"]
  A --> N["Suite Audit and Static Checks: every mode"]
  S --> O["Check test scenarios and shared setup"]
  O -->|valid full PR| Q["Report affected packages (advisory)"]
  O -->|valid full or tests| B["All ordinary or selected CI lanes"]
  O -->|invalid| G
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

`scripts/ci/test-suites.ts:loadTestSuites` reads order, inputs and setup.
[Complete attempts](../testing/ci/run-lanes.md#run-a-complete-local-attempt) require canonical manifests and unfocused results.
`parseArgs` rejects unknown options and repeated `--test-name`.
`selectLane` checks paths and names. `runFile` anchors and escapes standalone names.

`static-checks` verifies the checkout and runs alongside `CI Impact`.
After selecting coverage, `CI Impact` installs the pinned workspace dependencies
and runs `scripts/ci/check-test-ownership.ts:checkRegistrations` to check
[new tests](../testing/ci.md#register-a-test-under-a-scenario) against the first
parent or push or group base. Test jobs wait for this check; an ownership failure
fails `CI Impact` and prevents the matrix from starting. Static checks still run.
[Ordinary CI](../testing/ci/required-checks.md#scenarios) uses the event checkout without external service credentials.
Kubernetes runners require kernel NetworkPolicy enforcement.

`CI Impact` uses the merge's first-parent policy and diff for PRs. The second
parent must match the event head. Pushes use the `before` policy and verified
`before`→`after` diff. Forced pushes, older policies and missing history
retain full CI. Filenames retain leading UTF-8 BOMs.
`scripts/ci/impact.ts:documentationPath` admits allowlisted Markdown, `docs/docs.json`
and `specs/rfcs/**/*.png`. Generated API references, other images, executables and
symlinks require full CI.

Registered test edits may include docs and corresponding manifest entries. A possible
export declaration in either version selects full CI because consumers can compute
import paths. Method calls such as `.export()` remain eligible.
Otherwise eligible tests run both trees’ owning lanes, plus `checks-baseline-2` for
TypeScript or `checks-baseline-1` for fixture-only coverage. Other changes, test-only
main pushes and remaining events require full CI. Unverifiable inputs fail closed.

`CI Required` checks impact, static checks and selected lanes. Others must skip.
Full/tests aggregate same-source results. Docs omits test artifacts.
Impact reports only mode, reason and accepted lanes.

`affected-packages` reports dependents on verified full-mode PRs without gating CI.
PRs can change workflows.

`.github/workflows/qa-advisory.yml:eligibility` preserves file and label scope.
Focused PRs verify SHA and parent order. `scripts/ci/qa-advisory.mjs:planAdvisory`
groups [paths](../testing/ci.md#select-qa-advisory-by-feature) before credential setup.
`scripts/ci/qa-runtime-image.mjs:advisoryRuntimeConsumers` selects the jobs that wait for `runtime-artifact`.

`.github/workflows/full-integration-execution.yml:jobs`,
`scripts/ci/full-integration-preflight.ts:validateFullIntegrationPreflight`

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

Only the native IAM barrier test gets a disposable migrated database and both role connections outside `GITHUB_ENV`. Its unregistered supplier stays local. Verify production writers separately.

`runtime-artifact` supplies CI `image-lanes`, Full Integration's `image-lanes-same-sha`
and Docker Model Runtime, and [First Agent Smoke](../testing/ci/first-agent-smoke.md).
Aggregates check producer and consumers.

`scripts/ci/first-agent-smoke/images.ts:buildImages` labels the registry before handoff
and waits for parallel commands before reporting failure.

[run-ci-lane](../../.github/actions/run-ci-lane/action.yml) runs tests and uploads sanitized results.
Callers supply source, credentials, environment and timeout. Tests reserve five minutes.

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

`scripts/ci/run-tests.ts:runFile` waits up to ten seconds per file for k3d bookmarks
within the lane deadline. Tests need one second left.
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

`scripts/ci/run-tests.ts:runFile` calls `runner-process.ts:runNode`.
`runner-reporter-output.ts:readFileEvidence` reads `reporter.ts:jsonLinesReporter` output.
`runner-lifecycle.ts:runCompleteLifecycle` forks each phase from the checkout.

`tests/integration/qa-matrix-real.test.mjs:runScenario` shares installation and catalogs.
`tests/helpers/qa-http-chat.ts:verifyQaHttpChat` checks recall and isolation.
`tests/helpers/qa-installation.mjs:cleanupQaScenario` stops both chat Agents in `finally`.

`runner-inputs.ts:normalizeFile` validates `file.env`. `fileInputEnv` excludes the
Advisory journal owner from child tests. `runFile` merges filtered inherited/declared values, `lane.env`, preparation defaults, `file.env`, then generated values. `validateLaneInputsBeforeSideEffects` reads manifests before OpenShell
preparation. `file.env` wins for model selectors. Unfocused
`openshell`, `openshell-policy`, and `openshell-installers` require both
credentials. `scripts/k3d` passes `--selected-file` to `scripts/ci/prepare.ts`.

Compact results retain test names, locations and outcomes. Messages/frames cap at 600/240 UTF-16 units before markers. Saved message/stack inputs cap at 16,384. A second cut splitting a complete registered single-line value omits its field and context. Redaction strips checkout paths. Nonpublic job/child values (8+ units) use `[env:NAME]`. Token/key shapes, URL passwords and password assignments use `[redacted]`, including generated values. Saved diagnostics mask whole credential-bearing lines and may include a direct cause’s same-file coordinates.

HTTP diagnostics keep numeric actual/expected statuses, allowlisted OCC codes and available ChatGPT operation/status. Denials, plugin-readiness and rollout stages use allowlists. Rollouts keep allowlisted Pod phases/reasons, readiness/scheduling flags, restarts and exit codes.

`skipper-release.ts:runSkipperOperation` projects captured errors. `skipper-failure-receipt.ts` publishes failed installed-proof wrapper
[checkpoints](../testing/ci/full-integration.md#results-and-limits).

`runFile` labels `openshell-progress.ts:emitOpenShellProgress` categories by lane/file.
[Receipts](../testing/ci/openshell-execution.md#interpret-timing-and-proof) retain installation ordinals and millisecond offsets outside live logs.
Parent byte limits precede partial-record limits. Failure tails omit markers/separators.

Coverage requires final reporter results. Skipped or TODO cases fail required
checks. Results retain failures, timeouts and cleanup.

<a id="4-clean-up-and-publish-the-bounded-result" class="anchor-alias"></a>

### 4. Clean up and report results

After `scripts/ci/cleanup.ts:main`, `scripts/ci/qa-advisory-results.ts:checkLane` verifies
file checks, OIDC subtests and cleanup. `checkMatrix` matches [outcomes](../testing/ci.md#select-qa-advisory-by-feature)
by path, cell and Agent. `scripts/ci/qa-phase-timing.ts:summarize` records
[each job's phases](../testing/ci.md#measure-qa-advisory-time).

`.github/actions/run-ci-lane/action.yml` replaces the retried lane’s sanitized result.
`attempt-<run attempt>-<artifact-prefix>-<lane>` keeps failed `--failed` attempts outside aggregation.

Every 15 seconds, `scripts/ci/memory-sampler.sh` records only memory pressure,
RSS, process IDs, containers and disk.
`k3d-fixture-configuration` logs live test summaries.
Runtime startup and browser lanes sample from setup through cleanup.
Attempts upload `memory-<artifact-prefix>-<lane>-attempt-<run attempt>` (about 1 MiB maximum).
Sampling/upload failures are advisory. Only live summaries survive runner loss.

`scripts/ci/export-image-reconciliation.ts` retains only `images-packaging` controller
and runtime tag cleanup records. Plans cannot prove creation. Tags grant no
access. Missing state or empty inventories cannot prove cleanup. Export, upload
or runner failure can prevent retention.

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

- `node scripts/ci/run-tests.ts audit` verifies suite membership.
- `node --test tests/integration/ci-runner.test.ts 'tests/integration/ci-runner-*.test.ts'` checks preparation, outcomes, cleanup, redaction and OpenShell reporting.
- Serialize unstable Kubernetes lanes only locally. Never skip required tests or substitute fixtures.
- Keep sanitized results seven days without private state or credentials.
  Recover via the original host's state path.

## Related docs

- [Testing guide](../testing/README.md)
- [CI suite map](../../scripts/ci/test-suites.json)
- [Integration implementation specification](../../specs/plans/19-github-actions-test-coverage/index.md)
- [Upstream infrastructure report](../../specs/plans/19-github-actions-test-coverage/source-audit.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-15 05:29: Validate test ownership before starting the ordinary CI matrix. (authoring-run/2dc2ca28-b48e-4236-ab5b-c11e202eb547 - 11a3661e61c16a2929f62c7bf065d9b9b67fbc54)

- 2026-12-14 10:13: Check scenario registration and shared installations. (authoring-run/4fdcc8d5-3041-4b89-930f-232e0dfda640 - d825db029830d42101dc39b699bfd759c2341a5c)

- 2026-12-10 11:13: Isolate nested runners. (authoring-run/51acafe2-9b55-4507-887c-98bc9363716a - 4abdde0a3bf78583d0b9748459a43d8ebfdefab1)

- 2026-12-10 10:45: Trace parallel Advisory jobs and timing. (authoring-run/51acafe2-9b55-4507-887c-98bc9363716a - 820656fa18a7298bec00a72a115567d50ee2995e)

- 2026-12-10 10:36: Check shared outcomes. (authoring-run/794c9368-b63c-4b3f-9f19-c14b0901ce77 - b807f95d31be6fc195c0d03cd8e4395bb4593b9d)

- 2026-12-10 08:47: Link chat and cleanup. (authoring-run/d7f06226-04ab-4283-897a-78c42740e6b3 - 7b4c5caf1c9f9e1a6bd97eebe8356c48207882dc)

- 2026-12-09 22:08: Trace Advisory paths and cleanup checks. (authoring-run/a6a234d7-dee5-493f-9e0c-93c030d1729a - 327d6c6160a1b1032247c1faef04a1da46f55b7a)

- 2026-12-09 05:52: Explain skipped job timestamps.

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

- 2026-11-11 23:18: Require the complete installer cohort’s credentials before setup. (authoring-run/1eb4586e-e5dd-41d2-80e3-338b75d13f6a - 0e264d010c2f5c80f4077a1e9fee5515216bcfe4)

- 2026-11-11 23:11: Include declared file model selectors in OpenShell credential admission. (authoring-run/0759ff85-9e18-4fc7-b2bb-29e29bb5935a - f63959062058a5e5c630f36318a381e27ac07cf2)

- 2026-11-11 10:47: Fix PostgreSQL topology ordering. (01a1cbd6-deb9-71a1-bebc-ec5228d76c16 - 225ef5203)

- 2026-11-11 16:52: Publish journals atomically. (authoring-run/fac6c060-7d04-496a-9194-8dfc3ba080e5 - 9209a107a78a5850f7f11b68e1763956d65cde3a)

- 2026-11-11 16:18: Bind child cleanup ownership. (authoring-run/bfbc4468-ece0-4912-b2df-e60c34f373b1 - b5eb70f7384601a69ad62e089e5909c01789e011)

- 2026-11-11 15:55: Retain child cleanup custody. (authoring-run/567c3011-a36a-4bfb-b1f1-c2390ca67345 - cbd2ffb5bff1896373bd4a91d0a1636fcd3a40ff)

- 2026-11-11 15:48: Preserve named-test selection. (authoring-run/8a46c797-57e1-4ac7-8fae-a65a81c7975a - 757f3c5eaf042c55e92f0776384fdbb853cd7bc5)

- 2026-11-11 15:36: Require the real PostgreSQL preparation lifecycle in its Docker-capable lane. (authoring-run/8381f18d-77a3-4a7a-91af-23d1151f2f9e - 7dbcfc5ec7a62c35ff3585e965470db8cc8c840b)

- 2026-11-11 15:21: Literal selection. (authoring-run/713d85c0-4416-4c1d-b492-d63c41faeea4 - 93460c542b3ca6840aab156e2311fe5b22d1ad29)

- 2026-11-11 14:43: Preserve installed sign-in and complete CI lifecycle paths. (authoring-run/e533d196-4ff0-450d-b662-d41ede51e945 - 21417f21dd22a6410350395ac43a24146a2f8027)

- 2026-11-11 14:02: Document canonical manifest guard. (authoring-run/c4d4109e-2324-46f7-bceb-42e3780475b1 - 6bfff2b8a3a07d91637dac4391affc9dde8e0547)

- 2026-11-11 13:14: Refresh the exact current sign-in profile. (authoring-run/d71f35f5-549c-4312-9000-cc24c8cee1cd - 2b8436a5da1e75427c8aa72523d16b9bdc6d0f35)

- 2026-11-11 09:34: Allocate PostgreSQL ports through Docker and retain discovery cleanup ownership. (authoring-run/24db2a8e-6abc-40a2-9332-103ff02f4d4f - 89e4d8b565e511f0dc4688e6dcaed093659e447a)

- 2026-11-11 08:45: Preserve uncertain cleanup. (authoring-run/2f6528e7-fc71-4854-a473-7c5fd68410cc - b561b6bc134053ea9ff7ab4286c4f2f501a80391)

- 2026-11-11 08:39: Retain unacknowledged staging resources. (authoring-run/43e450db-975c-4b32-b88b-ed179d4d50f0 - 16478e96645985bd7501e149a19dbbd784500501)

- 2026-11-11 08:17: Carry prepared custody into destructive cleanup. (authoring-run/f3df3f10-664e-40c7-9f31-907e3bcf7ad1 - 6a60e750c83a3508041ef5100a36f7232ed226ea)

- 2026-11-11 08:11: Bind sign-in rehearsal to the current v3 profile. (authoring-run/8a266aca-074d-4db2-a374-624cabc77861 - 9bf18bf3244b0a0e6f26f5a10263f51ea0b08b3c)

- 2026-11-11 07:55: Retain selected runtime Codex provenance in CI evidence. (authoring-run/59e3fbae-c2ef-496b-ad18-c965758bee04 - 7fa7a37738bb24b27d9a835e409ea20eafb43cee)

- 2026-11-11 04:31: Order OpenShell cache prerequisites. (authoring-run/3b974b52-31d5-4b10-a36c-7cd8a485fc74 - 5d28dd8e93338af9f0ece8796b3bb4a83bd46295)

- 2026-11-11 03:43: Guard reuse and fresh fallback. (authoring-run/c0ca6f34-2aa6-47f9-87c1-e5f3708617f6 - 993a38b318c249b00f951bf92c8d136214ec82fd)
- 2026-11-11 03:28: Explain qualified CI reuse. (authoring-run/1b85588b-87c6-47d0-8c6e-8b78b0030aea - dfd55e679c9c9869ddc786b85f6f9b27a53fb833)

- 2026-11-11 02:49: Trace installed failure receipts. (authoring-run/ca550d16-3b1c-4ed9-9ec7-d10efbb6baf9 - 2f93d2d9a4e452c79813467b4fbe0f9218410835)

- 2026-11-11 02:22: Persist defaults separately. (authoring-run/468c8b0e-17e2-4d4e-988e-f00f3434ccfa - 52faf13e94dab59c20c80b161169c1d32429da36)

- 2026-11-11 02:08: Trace per-file environment precedence and preparation boundaries. (authoring-run/3950ed4c-e0a8-42f9-8fc0-6b5fa60d7d3a - 08c7419aea802667090483843a386071c13e9050)

- 2026-11-11 01:21: Include the OTEL lane in sanitized image-cache observations. (authoring-run/d63d3aa5-5c9c-493a-b4ea-51a1d64e9454 - 60289cbf3d6995ed46960ddb32402e52bf5efad7)

- 2026-11-11 00:08: Select focused advisory jobs and verify their PR merge identity. (authoring-run/bf3df73c-1de0-42d0-b8e4-1326f775739f - 90cee90b34bf20c96538423778a652e55ff02eb4)

- 2026-11-10 19:00: Classify RFC PNG illustrations as documentation. (authoring-run/320d719f-dd4a-44fd-968c-59c377d1a5bc - b3f542cdf738ffcbc4c351e7c9123228ae76a415)

- 2026-11-10 18:32: Preserve safe Installed Skipper operation details for asynchronous failures. (authoring-run/0336b456-2d89-4535-9e04-eeb36c2970d9 - b4528e53458339a1df59473f068142675b1982a5)

- 2026-11-10 17:37: Admit eligible Full Integration work before acquiring its execution lock. (authoring-run/9f72faf1-4740-48d3-8519-5d38e749b961 - c6541831756ae40d0485d16d8f0ffeab9851372d)

- 2026-11-10 16:48: Consolidate native proof diagnostics and clarify observation limits. (authoring-run/62ff26b1-e2b9-4035-a938-e86a07a423b7 - faf4426fba16f164353970c5eaebd4b6b41b60f4)

- 2026-11-10 16:26: Reconcile installation receipts and cleanup coverage. (authoring-run/b99ad0c3-5ba1-40a6-8719-e0216a7c49a8 - 9641a352044b81f1f00afc40870ba54cccdefa75)

- 2026-11-10 16:05: Preserve cleanup failures across missing-state retries. (authoring-run/9259c9bd-8e96-4172-ba73-d945dedd0c0e - ef14f2ab13e47d703fd4bddac3c1862de65b0092)

- 2026-11-10 16:02: Document installation receipt retention. (authoring-run/a06db5de-e6ec-40b7-811e-7f04ff14b7e2 - 242eed4481d16c13227383acd8b58c4d8757ae1f)

- 2026-11-10 15:47: Require final lane cleanup evidence for execution coverage. (authoring-run/8af45432-2706-4ed9-aafd-7750cfea1905 - 60dba17cf36b796aee257e61499803b5dacc5a8c)

- 2026-11-10 13:06: Admit navigation in docs-only CI. (authoring-run/3fcf2723-e440-4ce4-8994-00066241bc2b - 554857e441d9348adfac651bd382c17ffef67c8d)

- 2026-11-10 12:53: Trace cache observations. (authoring-run/9ff30b3c-1145-4acb-9fa3-8a4eb3a5e594 - dd7a47c0e1d7428068bdc79d311ceb07fbea767f)

[GitHub Actions testing documentation history](github-actions-testing/history.md) preserves the older dated entries.
