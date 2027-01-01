---
rfc: ../../rfcs/20261130-integration-test-strategy/index.md
---

# Move OCE tests to QA Matrix and End2End

- **ID** RFC-20261130-integration-test-strategy
- **Delivery status** PRs 1–22 and three follow-ups merged. [Rollout checks](#remaining-work) remain open.
- **Owners** CI maintainers own selection. Feature and release maintainers verify results.
- **Authority** [Proposed test strategy](../../rfcs/20261130-integration-test-strategy/index.md)
- **Original inventory** [main at d5575b5efeec7568d6e58985eb1410d4711bd882](https://github.com/openclaw/openclaw-enterprise/commit/d5575b5efeec7568d6e58985eb1410d4711bd882)

## Problem and Decision

QA Matrix runs feature scenarios. End2End runs use cases.
Assign one owner to every case and configuration. Each approved combination
has **exactly one automatic tier**. List explicit-only combinations separately
with the reason and required approval.

## Selection labels

| Tier             | Tag                      | Automatic selection from PR 18                                                                                            |
| ---------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Mandatory        | `require-on-every-merge` | Fast, high-value checks selected by [CI Impact](../../../docs/testing/ci.md#when-does-ordinary-ci-run-integration-tests). |
| Quality          | `qa-advisory`            | Additional feature checks on `main` every six hours.                                                                      |
| Full Integration | `full-integ`             | Heavy integration tests and journeys on `main` every 12 hours.                                                            |

[Tags](../../../docs/testing/scenario-taxonomy.md#read-the-selection-tags) determine which requests can select a lane.
When CI Impact selects `checks-baseline-2`, Mandatory runs all 173 files and
the [13 First Agent support checks](../../../docs/testing/ci.md#first-agent-support-checks).
Scheduled Full runs only the first-parent upgrade from that job.
Explicit Full keeps the complete baseline and the original First Agent checks.

## Scope

Include tests from [every caller](../../rfcs/20261130-integration-test-strategy/routing.md#callers-outside-the-lane-list).
Automatic tiers set frequency. Preserve separate selections, approvals
and failure consequences for labels, manual requests and releases.
Tags grant no credentials.

## Contract

QA Matrix (`ci.yml`) and End2End (`end2end.yml`) run the shared suites.
Other workflows may validate requests and approvals, then call these executors.
Keep [publication checks](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/container-release/admission.ts#L56-L105).
Update [ci.md](../../../docs/testing/ci.md), the [taxonomy](../../../docs/testing/scenario-taxonomy.md)
and [CI flow](../../../docs/flows/github-actions-testing.md) with each change.

**Preserve shared setup and teardown for every test.** Before setup, reject
plans that split a live fixture across jobs or tiers. Each request
keeps the original owner, grouping, one setup and one teardown per live fixture.
Separate requests never share live state.
Retain immutable image and artifact producers and consumers. Preserve helpers,
order, concurrency, retries and recovery.

## Implementation

### 1. Agree on the capability taxonomy

- [x] **PR 1** recorded the [capability map](../../rfcs/20261130-integration-test-strategy/capabilities.md),
      [inventory](../../rfcs/20261130-integration-test-strategy/routing.md), fixture owners and checks.

### 2. Organize QA Advisory as `{topic}+/{scenario}`

- [x] **PR 2** assigned [QA Advisory cases](../../rfcs/20261130-integration-test-strategy/advisory.md)
      to scenarios without changing execution.
- [x] **PR 3** combined paths by existing job and configuration.
      Selecting both `console-secrets` outcomes still uses one invocation.

**Mandatory exit criteria.** Use the [four comparisons](../../rfcs/20261130-integration-test-strategy/merge.md#stage-2-exit-criteria)
for every move. For identical selections, match cases, jobs, installations,
concurrency, shared setup and teardown. Prove cleanup after failure.
Check elapsed time and runner cost.
The matched timing waiver covered PRs 1–6 only.

### 3. Refactor QA Advisory into parallel lanes

- [x] **PR 4** moved `agent/chat` first, sharing one installation for turns, recall and denial.
- [x] **PR 5** separated outcome reports, retaining browser evidence, OpenShell partitions and jobs.
- [x] **PR 6** shared the runtime build and recorded parallel job timings.
- [x] [#8666](https://github.com/openclaw/openclaw-enterprise/pull/8666) shows scenario paths in each job.
- [x] [#8780](https://github.com/openclaw/openclaw-enterprise/pull/8780) checks ownership and fixture sharing.
- [x] [#8790](https://github.com/openclaw/openclaw-enterprise/pull/8790) checks the [living taxonomy](../../../docs/testing/scenario-taxonomy.md) against the catalog.

### 4. Consolidate other CI tests in the same format

- [x] **[PR 7](https://github.com/openclaw/openclaw-enterprise/pull/8795)** assigned Node, Go, browser, docs tooling,
      interface sketch and conformance cases. Stopped [result reuse](../../rfcs/20261130-integration-test-strategy/merge.md#check-both-workflow-transitions)
      before changing the lane table. Resolved conflicts and checked [main](https://github.com/openclaw/openclaw-enterprise/actions/runs/49643020903).
- [x] **[PR 8](https://github.com/openclaw/openclaw-enterprise/pull/8804)** assigned installed lanes, the demo and three Smoke flows.
      Compared shared cleanup after resolving conflicts. Verified [main](https://github.com/openclaw/openclaw-enterprise/actions/runs/49648219600).
- [x] **[PR 9](https://github.com/openclaw/openclaw-enterprise/pull/8814)** recorded remaining owners, [tags](../../../docs/testing/scenario-taxonomy.md#read-the-selection-tags),
      direct calls, native images and staging. Checks reject missing owners,
      duplicates and unexplained fixture changes. The [final comparison](https://github.com/openclaw/openclaw-enterprise/actions/runs/49648581690)
      matched PR 8 on 13,312 ordinary results, 39 Smoke phases, 12 demo results
      and 319 Advisory inputs.
- [x] **[PR 10](https://github.com/openclaw/openclaw-enterprise/pull/8822)** selected mandatory lanes by tag in full CI.
      CI, Advisory and the demo share the lane action and retain separate triggers.
      Compared jobs, images, results and cleanup with [PR 9 on main](https://github.com/openclaw/openclaw-enterprise/actions/runs/49654253084).
      Verified [main](https://github.com/openclaw/openclaw-enterprise/actions/runs/49661574824).

### 5. Deliver End2End and switch release qualification

Bootstrap and First Agent stay opt-in across the switch.
Scheduling either requires separate approval.

- [x] **[PR 11](https://github.com/openclaw/openclaw-enterprise/pull/8833) merged.** Added two [manual bootstrap checks](../../../docs/testing/ci.md#run-a-bootstrap-check)
      without run tags. Both reject unsupported targets before setup. [Evidence](delivery.md#pr-11)
- [x] **[PR 12](https://github.com/openclaw/openclaw-enterprise/pull/8858) merged.** Added [First Agent by API](../../../docs/testing/ci.md#run-first-agent)
      for dedicated Codex on k3d with OpenShell. Reused deployment, Slack and cleanup helpers. [Evidence](delivery.md#pr-12)
- [x] **[PR 13](https://github.com/openclaw/openclaw-enterprise/pull/8882) merged.** Added First Agent by Console.
      The [API approval rules](delivery.md#pr-12) also apply to `e2e-first-agent-console`. Both journeys share setup and teardown. [Evidence](delivery.md#pr-13)
- [x] **[PR 14](https://github.com/openclaw/openclaw-enterprise/pull/8897) merged.** Updated Full Integration and release callers. [Evidence](delivery.md#pr-14)

### 6. Complete the two test workflows

At [`786f7fd0f`](https://github.com/openclaw/openclaw-enterprise/commit/786f7fd0fe2ed1f7f4b6933d59f3d0c75d15317e),
the [catalog](../../../scripts/ci/qa-scenarios.json) lists 76 QA Matrix and 11 End2End
scenarios. [Advisory](../../../scripts/ci/qa-advisory.mjs) selects 30 scenarios in 21 jobs for `all`.

- [x] **[PR 15](https://github.com/openclaw/openclaw-enterprise/pull/8989) — Select by tag.** [Evidence](delivery.md#pr-15)
- [x] **[PR 16](https://github.com/openclaw/openclaw-enterprise/pull/8995) — Share QA Matrix execution.** [Evidence](delivery.md#pr-16)
- [x] **[PR 17](https://github.com/openclaw/openclaw-enterprise/pull/9007) — Assign tests and move direct callers.** [Evidence](delivery.md#pr-17)
- [x] **[PR 18](https://github.com/openclaw/openclaw-enterprise/pull/9011) — Switch the three automatic tiers.** [Evidence](delivery.md#pr-18)
- [x] **[PR 19](https://github.com/openclaw/openclaw-enterprise/pull/9014) — Retire standalone Full Integration.** [Evidence](delivery.md#pr-19)
- [x] **[PR 20](https://github.com/openclaw/openclaw-enterprise/pull/9020) — Enable [Merge QA](../../../docs/testing/ci.md#run-merge-qa) on request.** [Evidence](delivery.md#pr-20)

### 7. Remove duplicate automatic runs

At [`7e0b420de`](https://github.com/openclaw/openclaw-enterprise/commit/7e0b420decbade410c0f7f178be000ac0e2fbfa2),
[Mandatory](https://github.com/openclaw/openclaw-enterprise/actions/runs/51152815418/job/157977968704)
reported 3,678 passing checks in 173 baseline files. The [scheduled Full run](https://github.com/openclaw/openclaw-enterprise/actions/runs/51092365261)
used an older commit. The [delivery record](delivery.md#prs-21-and-22) compares
the three tiers on two commits after both PRs merged.

**Decision accepted on 2026-12-22.** Stop periodic reruns of the 172 files,
including on unchanged `main`. CI Impact can skip the baseline on docs-only
pushes. Those commits can have no automatic result for these files.
Explicit Full still runs the entire baseline.

- [x] **[PR 21](https://github.com/openclaw/openclaw-enterprise/pull/9041) — Remove 172 repeated file runs from scheduled Full.**
  - [x] Merged at [`63618d2bd`](https://github.com/openclaw/openclaw-enterprise/commit/63618d2bd7ca358407f6ac4f8fa13f8c2bf4a720).
        [PR CI](https://github.com/openclaw/openclaw-enterprise/actions/runs/51175635750/job/158056995787)
        passed 3,678 checks in all 173 files. File and lane cleanup passed.
  - [x] Compared selections at [`7d7e7b1bb`](https://github.com/openclaw/openclaw-enterprise/commit/7d7e7b1bb5f012bca9bccfc077a4f893d6aa2850).
        Mandatory and explicit Full retain all 173 files. The schedule omits
        129 integration files, 40 conformance files and three helpers.
  - [x] Selected the [OpenShell predecessor upgrade](../../../tests/integration/openshell-predecessor-upgrade.test.ts)
        from the [baseline manifest](../../../scripts/ci/test-suites/checks-baseline-2.json).
        Kept the job, full history, `baseline-upgrade` tools, typecheck,
        CLI build, file order, concurrency and teardown. The local scheduled
        upgrade and cleanup passed. The populated upgrade stays separate.
  - [x] Ran the workflow step locally with distinct push and merge group bases.
        The push used `push.before`. The merge group used its base.
        PRs and manual CI used `HEAD^1`. Scheduled Full rejects a predecessor override.
  - [x] Used one selection for the [planner](../../../scripts/ci/full-integration-plan.ts),
        [preview](../../../scripts/ci/preview-test-tiers.ts), job validation,
        [runner](../../../scripts/ci/runner-inputs.ts) and [aggregate](../../../scripts/ci/runner-aggregate.ts).
        Rejected file overrides, missing and extra files, and focused evidence.
        Scheduled results cannot qualify a release.
  - [x] The preview dropped from 205 to 33 scheduled file runs in 17 jobs.
        It kept 621 Mandatory runs before CI Impact, 25 Quality runs and 656
        explicit Full runs in 37 jobs. Checked older releases with their own manifests.
  - [x] On `dd119d393`, the [Mandatory baseline job](https://github.com/openclaw/openclaw-enterprise/actions/runs/51929155976/job/160554136056)
        ran all 173 files in 3m 07s. The [scheduled Full baseline job](https://github.com/openclaw/openclaw-enterprise/actions/runs/52127981887/job/161188209258)
        ran the predecessor upgrade in 49s. Both jobs kept full history, setup
        and cleanup. The push selected `push.before`. Full used `HEAD^1`.

- [x] **[PR 22](https://github.com/openclaw/openclaw-enterprise/pull/9043) — Give 13 First Agent support checks one automatic owner.**
  - [x] Merged at [`e024d0f23`](https://github.com/openclaw/openclaw-enterprise/commit/e024d0f233f0334664860bbd8e6257c8a87371d3).
        [Mandatory](https://github.com/openclaw/openclaw-enterprise/actions/runs/51194877890/job/158123298581)
        retained all 3,678 baseline results and added the 13 checks once each.
  - [x] Shared [four parents and nine children](../../../tests/integration/local-first-agent-support-cases.mjs)
        between [First Agent startup](../../../tests/integration/first-agent-startup.test.ts)
        and the [live callers](../../../tests/integration/local-first-agent-real.test.mjs).
        A local Mandatory run of the startup file passed 59 checks and cleanup.
        The 13 additions matched two `agent/first-start` and eleven `agent/diagnose` results.
  - [x] Compared selections with `d1f2ed39a`. Scheduled Quality omits 26 support
        results and scheduled Full omits 39. Both keep the same jobs, files,
        installations, credentials and cleanup. [Explicit requests](../../../docs/testing/ci.md#first-agent-support-checks)
        keep all 30 Advisory paths, including `agent/diagnose`. Explicit Full
        keeps the three original copies without adding one to startup.
  - [x] Updated ownership, [Advisory selection](../../../scripts/ci/qa-advisory.mjs)
        and [result checks](../../../scripts/ci/qa-advisory-results.ts).
        Verified rejection of missing, repeated, failed and skipped results.
  - [x] [Unfiltered runs on two commits](delivery.md#prs-21-and-22) confirmed
        13 support results in Mandatory and zero in each schedule. A complete
        pass across all three tiers now reports 13 support results instead of 65.
        Both OpenShell installations and k3d Model Runtime kept their live checks,
        shared setup and teardown.
- [x] **Repeat schedules.** [Two scheduled Full runs](delivery.md#prs-21-and-22)
      passed on unchanged `main` at `eef0ea300`, including the separate populated upgrade.

**Exit criteria for both PRs.** Apply the [four comparisons](../../rfcs/20261130-integration-test-strategy/merge.md#stage-2-exit-criteria).
Match results by case, occurrence, scenario and configuration. Allow only
the listed removals. Verify CI Impact skips eligible docs-only changes and
selects the affected lanes for eligible test-only PRs. Keep Gateway routing,
matrix jobs, Smoke and End2End unchanged. Require fresh evidence per request.
Each owner must set up its shared fixture once and start teardown once after
all users stop.
Check partial setup, failure and cancellation. Preserve the original failure
if cleanup fails. Measure runner cost at actual trigger frequencies.
Restore the prior selection and checks together if coverage, cleanup or timing
regresses. Update the [Full Integration guide](../../../docs/testing/ci/full-integration.md#scenarios)
and [related docs](#contract) with implementation.

## Remaining work

Rollout waivers covered only PRs 10, 18, 19 and 20.

- [ ] **Performance.** Compare elapsed time and runner-minutes before and after
      the changes with the same source, runner pool and cache state.
      Include queue time, setup and teardown. Use actual trigger frequencies.
- [ ] **Capacity.** Verify runner capacity and account isolation. [Measure](../../rfcs/20261130-integration-test-strategy/merge.md#a-proposed-19-minute-budget)
      a cold start and seven overlapping pushes within 20 minutes.
      Require under 20 minutes per push including queues and cleanup.
- [ ] **Cleanup.** Verify cleanup after mandatory lane failures and cancellations,
      and after partial installation on both bootstrap paths.
- [ ] **Scheduled failures.** Investigate the [seven failed runs](delivery.md#seven-failed-schedules).
      Check why Full could not verify past runs and why Gateway reads returned
      HTTP 503. Identify where the populated upgrade and credential delivery failed.
- [ ] **First Agent.** Confirm the [read-only App and accounts](../../../docs/testing/ci.md#run-first-agent)
      on protected `main`. Verify [Slack, GitHub and Linear](../../rfcs/20261130-integration-test-strategy/end2end.md#first-agent)
      on one Agent, including denial, combined reply, recall and cleanup after success
      and partial failure. [Repeat API and Console journeys](../../rfcs/20261130-integration-test-strategy/end2end.md#swap-an-environment)
      on prepared Kubernetes. Reject standalone K3s. It lacks OpenShell, browser routing and channel egress.
- [ ] **Environments.** Verify [protected quickstart](../../../docs/testing/ci/k3d-quickstart.md), images and staging.
      [Check Azure databases](../../../docs/testing/manual-tests.md) separately.
- [ ] **Releases.** Resolve the [PR 14](delivery.md#pr-14-release-rehearsal) manifest and runtime differences.
      [Rehearse an older release](../../rfcs/20261130-integration-test-strategy/merge.md#check-both-workflow-transitions)
      without publishing. Verify selection, teardown, image-only releases, promotion and recovery.

## Verification

| Required outcome  | Required evidence                                                                                                                                                                       |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ownership         | Verify flows through callers. Assign supporting checks to their flow.                                                                                                                   |
| Exactly one tier  | [Compare](../../../scripts/ci/check-test-ownership.ts) each PR with independent discovery at its SHA. Include each approved combination once. Reject unknown and explicit-only entries. |
| Execution         | Match docs-only, test-only, full, scheduled and requested runs to each commit's plan. Reject omissions, extras, duplicates and skips.                                                   |
| Shared fixtures   | Match setup and teardown counts for identical inputs. Verify cleanup after success, partial setup, failure and cancellation.                                                            |
| Merge time        | Verify state isolation and the [timing targets](#remaining-work) for every SHA.                                                                                                         |
| Trust and release | Exercise forks, reviewed labels, merge groups, main pushes, releases, image-only runs and recovery. Reject incorrect SHAs, attempts, artifacts, approvals and incomplete results.       |
| Use cases         | Check both bootstrap paths and First Agent journeys for service results, denial, isolation, UI evidence and teardown.                                                                   |

Recheck changed selections. On failure, retain evidence, keep or restore the
previous caller and aggregate, then rerun affected checks. Failed qualification blocks publication.

## Open Decisions

- CI maintainers must confirm access to each environment.
- Release and feature maintainers must approve new release cases and environments.

## Delivery record

See [PRs 1–22, run comparisons and image digests](delivery.md).

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-27 10:33 PST — Record the PR 22 merge, compare all three tiers and identify the remaining rollout checks. (authoring-run/01a22ed8-bc06-7203-825e-ca96d106c9fc - 826c58775ee6ce27229cd377b94cef0a8155577f)

- 2026-12-22 22:40 UTC — Record the PR 21 merge and PR 22 selection checks. (authoring-run/01a22ed8-bc06-7203-825e-ca96d106c9fc - d1f2ed39acde1db786af8e13a209141e76730089)

- 2026-12-22 21:19 UTC — Record the decision to stop periodic baseline reruns and verify PR 21 locally. (authoring-run/01a22ed8-bc06-7203-825e-ca96d106c9fc - 7d7e7b1bb5f012bca9bccfc077a4f893d6aa2850)

- 2026-12-22 20:00 UTC — Plan PRs 21–22 and move run evidence to the delivery record. (authoring-run/01a22ed8-bc06-7203-825e-ca96d106c9fc - 7e0b420decbade410c0f7f178be000ac0e2fbfa2)

- 2026-12-22 10:08 PST — Compare scheduled runs. (authoring-run/01a22ed8-bc06-7203-825e-ca96d106c9fc - 65e499b74821453b67edd7c2d8c6fb1302a54708)

- 2026-12-21 18:51 PST — Record PR 20 and consolidate remaining checks. (authoring-run/1a1dfc12-c937-4858-8ec5-ae36ce87950a - f5d3466d360a43a49aacfccd52153f7c89035b5e)

- 2026-12-21 17:58 PST — Record PR 19 and define Merge QA. (authoring-run/699d6186-b786-4846-9f48-f86e7573a5e7 - 5479b6e6ea207f233c3b01b3362daa3457b247b3)

- 2026-12-21 16:50 PST — Record the PR 18 waiver and route Full requests in PR 19. (authoring-run/241a2eab-0bec-4a6f-add5-9ca5baa5fab9 - f685b33438913bd95471bef2292daadd0859ed23)

- 2026-12-21 15:56 PST — Record PR 17 and separate scheduled tests from release qualification. (authoring-run/f9175315-19c6-457f-8659-f9100c353403 - 91a0d43f5996d6fd1354369dfdde82ac0211a6a7)

- 2026-12-21 15:01 PST — Record PR 16 and preview PR 17. (authoring-run/11e9601c-1fe0-4040-bd79-502e677f8b61 - 8ef6c689d9a7aa3aefe39ccbb2b86ad8f48c9d49)

- 2026-12-21 13:05 PST — Record PR 16 proof. Clarify schedules, protected requests, execution and shared fixtures. (authoring-run/675596b7-87b1-4e9d-a9fc-3cce68e830ff - c7a0d42177be0ac653db2452b14264e4e52256da)

- 2026-12-21 20:51 UTC — Preserve CI impact selection in PR 18. (authoring-run/f20df0ec-fc7c-447a-9edd-856fd170bcdd - c7a0d42177be0ac653db2452b14264e4e52256da)

- 2026-12-21 19:51 UTC — Plan exclusive test tiers and shared fixture checks. (authoring-run/01a29a1d-7fb2-76f2-b136-94d4fe82b76d - c7a0d42177be0ac653db2452b14264e4e52256da)

- 2026-12-21 19:45 UTC — Record PR 15 and compare PR 16 selection. (authoring-run/3d2ab4dc-266f-44fd-b2a5-95b7c4fa1e95 - 268af50c3d6837421c8bccc497c5f16a660a9d7f)

- 2026-12-21 18:33 UTC — Record the PR 14 merge and PR 15 comparisons. (authoring-run/e60f7339-f00e-420f-b99d-cf2610b575e8 - 0fb6b373190798684ee404ee114b565d235d9e66)

- 2026-12-20 22:21 UTC — Record the 37-lane run and older-source comparison. (authoring-run/3cdc283b-ddb6-476d-a2c2-c002bd659884 - 0feeabaf879dc9a0aeb2f889b433915b433d5097)

- 2026-12-20 21:13 UTC — Record older-source rehearsal results and digests. (authoring-run/d7e94bab-9b6e-4281-9a6d-3123d0c0d727 - 36cb91c06f22ea1a80eb9891572f76ca6fe07263)

- 2026-12-19 01:52 UTC — Record PR 14 evidence and plan PRs 15–19. (authoring-run/90cbd31c-361b-44a5-a8a5-306a01983371 - 6202c679ba7af8eb127c64f93a8af15a7eaaf897)

- 2026-12-17 17:19 — Add the PR approval and cleanup checks. (authoring-run/b6701496-bccb-45d2-a423-39a328ae63ab - f58e00fbe26d6541a3de35e1b15d242c9c243fc5)

- 2026-12-17 12:15 — Record the Console merge and Full Integration switch criteria. (authoring-run/af035b19-61e6-4ab1-a763-24344b032ac3 - 9a37eea1cc32b8af866cb717dff5b294b3afd842)

- 2026-12-17 10:21 PST — Recorded the bootstrap and Console results. (authoring-run/178777a6-6e09-4acf-83f5-95c43ac39797 - c4abc9ea7d6493fb229cf73bb25fad9bcf806e12)
- 2026-12-15 16:13 PST — Added the API journey and its live verification requirements. (authoring-run/4f9edb6a-5591-41d5-98b7-b335da157637 - cb136a806b07efea0ac5fb5120b84a1497a4863d)
- 2026-12-15 13:42 PST — Recorded the merges through `56577e2d5` and the PR 10 exception.
- 2026-12-15 11:37 PST — Recorded the provider comparison and the explicit OpenShift selection.
- 2026-12-15 11:09 PST — Recorded the second PR 10 run and the new provider cases.
- 2026-12-15 10:06 PST — Linked PR 10 and recorded the first hosted comparison.
- 2026-12-15 10:04 PST — Counted private model checks under the OpenShell caller.
- 2026-12-15 09:12 PST — Recorded the stack refresh, PR 10 selection and remaining merge checks.
- 2026-12-14 20:17 PST — Linked PR 9 and recorded the CI and demo results for `d27be9489`.
- 2026-12-14 19:54 PST — Recorded the PR 7 and 8 updates and the PR 9 comparison against `216254c54`.
- 2026-12-14 17:58 PST — Revised the merge and Full Integration selections.
  Checked [main at `d8f2e2000`](https://github.com/openclaw/openclaw-enterprise/commit/d8f2e2000477f30152bd38c605a88c1344bb2aca) against the plan on `5c0bc8225`.
