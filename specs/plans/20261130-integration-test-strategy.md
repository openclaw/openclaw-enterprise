---
rfc: ../rfcs/20261130-integration-test-strategy/index.md
---

# Move OCE tests to QA Matrix and End2End

- **ID** RFC-20261130-integration-test-strategy
- **Delivery status** PRs 1–15 and three follow-ups merged. PR 16 in progress. PRs 17–19 planned.
- **Owners** CI maintainers own selection. Feature and release maintainers verify results.
- **Authority** [Proposed test strategy](../rfcs/20261130-integration-test-strategy/index.md)
- **Original inventory** [main at d5575b5efeec7568d6e58985eb1410d4711bd882](https://github.com/openclaw/openclaw-enterprise/commit/d5575b5efeec7568d6e58985eb1410d4711bd882)

## Problem and Decision

The original five stages assign tests and preserve existing callers.
Stage 6 completes the move to two test workflows. QA Matrix runs feature
scenarios. End2End runs use cases. An ordinary merge selects mandatory
checks. Extra scenarios require an explicit request.

## Selection labels

Each test configuration has one scenario, one workflow, named callers and
[run tags](../rfcs/20261130-integration-test-strategy/merge.md#selection-tags).
Tags grant no credential access and change no publication rules.

| Run tags | Lanes | Selection |
| --- | ---: | --- |
| `require-on-every-merge` and `full-integ` | 21 | Full CI and Full Integration. |
| `full-integ` | 14 | Additional Full Integration lanes. |
| `[]` | 22 | Existing caller or local command. |

[Private model tests](https://github.com/openclaw/openclaw-enterprise/pull/8785)
increased the [inventory](../rfcs/20261130-integration-test-strategy/routing.md#other-test-lanes)
from 56 to 57 lanes. Full Integration has 34 callers and 35 source lanes.
OpenShell splits two lanes into four jobs, giving 37 results. Run each
configuration once per request. Separate requests can require fresh results.
[Direct callers](../rfcs/20261130-integration-test-strategy/routing.md#callers-outside-the-lane-list)
such as First Agent Smoke keep their conditions.

## Scope

Include scripts and release tests. Preserve schedules, labels, manual
requests, release rules and documentation exceptions. Choose low-cost,
high-value mandatory additions separately. Never cut coverage to meet a deadline.

## Contract

Keep `ci.yml` for QA Matrix and [publication checks](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/container-release/admission.ts#L56-L105).
Keep `end2end.yml` for journeys. Build and release workflows can request
tests and verify results. After PR 18, only QA Matrix and End2End execute hosted tests.

**Every move must preserve shared setup and teardown for every test.**
Compare the same source and inputs. Keep fixture owners, lifetime,
concurrency, cleanup retries and failure recovery. Update [ci.md](../../docs/testing/ci.md)
and the [CI flow](../../docs/flows/github-actions-testing.md) with each caller change.

## Implementation

### 1. Agree on the capability taxonomy

- [x] **PR 1 — Merged.** Recorded the [capability map](../rfcs/20261130-integration-test-strategy/capabilities.md),
  [inventory](../rfcs/20261130-integration-test-strategy/routing.md), fixture owners and checks.

### 2. Organize QA Advisory as `{topic}+/{scenario}`

- [x] **PR 2 — Merged.** Assigned [QA Advisory cases](../rfcs/20261130-integration-test-strategy/advisory.md)
  to scenarios without changing execution.
- [x] **PR 3 — Merged.** Combined paths by existing job and configuration.
  Selecting both `console-secrets` outcomes still uses one invocation.

**Mandatory exit criteria.** Keep the [four comparisons](../rfcs/20261130-integration-test-strategy/merge.md#stage-2-exit-criteria)
for every move. Match cases, jobs, installations, concurrency, shared setup
and teardown. Prove cleanup after failure. Check elapsed time and runner cost.
The maintainer waived matched timings for PRs 1–6 only. Those merges do
not establish performance.

### 3. Refactor QA Advisory into parallel lanes

- [x] **PR 4 — Merged.** Moved `agent/chat` first. Kept turn, recall and
  denial checks in the shared installation.
- [x] **PR 5 — Merged.** Reported the other Advisory outcomes separately.
  Kept browser evidence, both OpenShell partitions and existing job boundaries.
- [x] **PR 6 — Merged.** Shared the runtime build and recorded parallel job timings.
- [x] **Job names — Merged.** [#8666](https://github.com/openclaw/openclaw-enterprise/pull/8666) shows scenario paths in each job.
- [x] **Conventions — Merged.** [#8780](https://github.com/openclaw/openclaw-enterprise/pull/8780) checks ownership and fixture sharing.
- [x] **Taxonomy — Merged.** [#8790](https://github.com/openclaw/openclaw-enterprise/pull/8790) checks the [living taxonomy](../../docs/testing/scenario-taxonomy.md) against the catalog.

### 4. Consolidate other CI tests in the same format

- [x] **[PR 7](https://github.com/openclaw/openclaw-enterprise/pull/8795)** assigned Node, Go, browser, docs tooling,
  interface sketch and conformance cases. Stopped [result reuse](../rfcs/20261130-integration-test-strategy/merge.md#check-both-workflow-transitions)
  before changing the lane table. Resolved conflicts and checked [main](https://github.com/openclaw/openclaw-enterprise/actions/runs/49643020903).
- [x] **[PR 8](https://github.com/openclaw/openclaw-enterprise/pull/8804)** assigned installed lanes, the demo and three Smoke flows.
  Compared shared cleanup after resolving conflicts. Checked [main](https://github.com/openclaw/openclaw-enterprise/actions/runs/49648219600).
- [x] **[PR 9](https://github.com/openclaw/openclaw-enterprise/pull/8814)** recorded remaining owners, [tags](../../docs/testing/scenario-taxonomy.md#read-the-selection-tags),
  direct calls, native images and staging. Checks reject missing owners,
  duplicates and unexplained fixture changes. The [final comparison](https://github.com/openclaw/openclaw-enterprise/actions/runs/49648581690)
  matched PR 8 on 13,312 ordinary results, 39 Smoke phases, 12 demo results
  and 319 Advisory inputs.
- [x] **[PR 10](https://github.com/openclaw/openclaw-enterprise/pull/8822)** selected mandatory lanes by tag in full CI.
  CI, Advisory and the demo share the lane action and retain separate triggers.
  Compared jobs, images, results and cleanup with [PR 9 on main](https://github.com/openclaw/openclaw-enterprise/actions/runs/49654253084).
  Checked [main after merge](https://github.com/openclaw/openclaw-enterprise/actions/runs/49661574824).
- [ ] Verify mandatory cleanup after failure, runner capacity, isolated accounts
  and [merge timings](../rfcs/20261130-integration-test-strategy/merge.md#which-result-counts).
  The waiver on 2026-12-15 applied only to merging PR 10. See PR 19.

### 5. Deliver End2End and switch release qualification

A checked merge records the code on `main`. Open checks below it still need
verification. Keep Bootstrap and First Agent opt-in.

- [x] **[PR 11](https://github.com/openclaw/openclaw-enterprise/pull/8833) merged.** Added two [manual bootstrap checks](../../docs/testing/ci.md#run-a-bootstrap-check)
  without run tags. Both reject unsupported targets before setup.
  - [x] On protected `main` at `109e4b4be`, [local k3d](https://github.com/openclaw/openclaw-enterprise/actions/runs/50123042095/job/154551348278)
    verified API access and Console sign-in. Cleanup removed the cluster and preserved the default kubeconfig.
    [Standalone K3s](https://github.com/openclaw/openclaw-enterprise/actions/runs/50122974830/job/154551396391)
    verified Helm installation, operator access, tenant permissions and allowed and denied traffic. The host responded after removal.
  - [ ] Verify cleanup after partial installation on both paths.
- [x] **[PR 12](https://github.com/openclaw/openclaw-enterprise/pull/8858) merged.** Added [First Agent by API](../../docs/testing/ci.md#run-first-agent)
  for dedicated Codex on k3d with OpenShell. Reused deployment, Slack and cleanup helpers.
  - [x] The OCE team can label a reviewed merge `e2e-first-agent-api`.
    The same member approves the PR environment. Check read-only Agent
    and observer grants independently of the PR App's write permissions.
    The [PR run](https://github.com/openclaw/openclaw-enterprise/actions/runs/49944985209/job/153942748131)
    proved both services in Slack, recall and cleanup.
  - [x] [#8879](https://github.com/openclaw/openclaw-enterprise/pull/8879) merged the catalog fix.
  - [ ] Confirm the [read-only App and account settings](../../docs/testing/ci.md#run-first-agent)
    on protected `main`. Verify [Slack, GitHub and Linear](../rfcs/20261130-integration-test-strategy/end2end.md#first-agent)
    on one Agent, denial, combined reply, recall and cleanup after success and partial failure.
- [x] **[PR 13](https://github.com/openclaw/openclaw-enterprise/pull/8882) merged.** Added First Agent by Console.
  The same approval applies to `e2e-first-agent-console`. Both journeys share setup and teardown.
  - [x] The [k3d PR run](https://github.com/openclaw/openclaw-enterprise/actions/runs/50116944844/job/154529087444)
    at `c4abc9ea7` verified onboarding, saved views, four versions, both Slack replies,
    GitHub access and denial, Linear, recall and cleanup. After a 15-second timeout
    it verified one new version without repeating deployment.
  - [ ] [Swap the environment](../rfcs/20261130-integration-test-strategy/end2end.md#swap-an-environment)
    on prepared Kubernetes. Reject standalone bootstrap for First Agent because
    it lacks OpenShell, browser routing and channel egress.
- [x] **[PR 14](https://github.com/openclaw/openclaw-enterprise/pull/8897) merged.** Switch Full Integration and release callers.
  - [x] Route [`full-integ`](../../docs/testing/ci/full-integration.md#scenarios)
    to QA Matrix and End2End. Retain `all`, 13 focused requests, queues and
    opt-in journeys. Preserve the aggregate name, commit, run and attempt checks
    for release, promotion and recovery. Keep image-only rules.
  - [x] The [approved PR run](https://github.com/openclaw/openclaw-enterprise/actions/runs/50406727762)
    on `6a6aa8905` ran 37 lanes with PR credentials and a separate cache.
    All 37 passed cleanup. Slack Live passed. k3d Model Runtime and OpenShell
    Policy failed on both the PR and [main](https://github.com/openclaw/openclaw-enterprise/actions/runs/50412189017).
    PR runs cannot qualify releases or scheduled coverage.
  - [x] All 280 job and request combinations matched. The 15 shared lane
    calls and 19 installed Skipper steps stayed the same.
  - [x] The [run after the fixes](https://github.com/openclaw/openclaw-enterprise/actions/runs/50681202224)
    on merge `8aee30bd4` (head `0feeabaf8`) ran all 653 selected files.
    All 13,627 tests passed without skips. All 37 lanes passed cleanup.
    The [aggregate](https://github.com/openclaw/openclaw-enterprise/actions/runs/50681202224/job/156407599722) passed.
  - [x] Ran the [non-publishing rehearsal](https://github.com/openclaw/openclaw-enterprise/actions/runs/50428099877)
    on protected workflow [`786f7fd0f`](https://github.com/openclaw/openclaw-enterprise/commit/786f7fd0fe2ed1f7f4b6933d59f3d0c75d15317e)
    with source [`115d76680`](https://github.com/openclaw/openclaw-enterprise/commit/115d76680166ad53defca3d6b3f9836d19138110).
    The current executor returned 34 of 35 expected results. [Production TUI](https://github.com/openclaw/openclaw-enterprise/actions/runs/50428099877/job/155596565397)
    stopped on HTTP 502 while pulling PostgreSQL. Both native runtime smoke
    jobs failed. The amd64 runner lost contact. The arm64 check expected
    OpenClaw `8ed97a8df`. The image contained `779f305ee`.
    Qualification failed. Nothing was published.
  - [x] The new planner matched all 35 lanes and 644 files. On replay, both
    aggregates rejected the failed job, missing result and 212 missing ownership entries.
    The [build record](#pr-14-release-rehearsal) lists the image digests.
  - [ ] [Verify an older source](../rfcs/20261130-integration-test-strategy/merge.md#check-both-workflow-transitions)
    separately. Fix the manifest and runtime version differences and repeat
    the release checks before retiring Full Integration.

### 6. Complete the two test workflows

At [`786f7fd0f`](https://github.com/openclaw/openclaw-enterprise/commit/786f7fd0fe2ed1f7f4b6933d59f3d0c75d15317e),
the [catalog](../../scripts/ci/qa-scenarios.json) lists 76 QA Matrix and 11 End2End
scenarios. [Advisory](../../scripts/ci/qa-advisory.mjs) selects 30 scenarios in 21 jobs for `all`.

- [x] **PR 15 — Select from the catalog and tags.** [#8989](https://github.com/openclaw/openclaw-enterprise/pull/8989)
  - [x] Derive `ci` and `full` from [run tags](../../scripts/ci/test-suites.json).
    Check owners, missing cases and duplicates. Preserve shared setup and teardown.
  - [x] Compare with `0fb6b3731`. All 619 mandatory files, 654 hosted Full
    Integration files, direct callers, untagged cases and older source plans match.
    Each of 48 Advisory topic and child pairs selects each configuration once.
- [ ] **PR 16 — Combine CI and Advisory execution in QA Matrix.**
  - [x] [Resolve each selected job](../../scripts/ci/qa-matrix-jobs.mjs) before setup.
    Preserve PR impact, static checks, docs exceptions and one `CI Required` result.
    Keep Advisory triggers, credentials and results separate. Leave broad QA off on merge.
  - [x] Match `268af50c3` on 174 Advisory requests, including `full-qa`, other labels,
    manual filters and schedules. Preserve job names, shared images and setup.
  - [ ] Verify hosted test selection and cleanup for both callers.
- [ ] **PR 17 — Move remaining test calls.** Route Smoke, the demo,
  quickstart, interface sketches, native image, release and staging tests
  to their QA Matrix or End2End owner. Check the [direct caller list](../../scripts/ci/direct-test-callers.json).
  Preserve local commands, approvals, evidence and failure consequences.
- [ ] **PR 18 — Retire the standalone Full Integration workflow.** Transfer
  schedule eligibility, coverage recording, manual and PR requests to the two
  owners. Replace the aggregate and release, promotion and recovery checks
  together. Reject missing results and wrong sources or attempts. Verify
  older sources and image-only releases before removing the caller. Keep
  `full-integ` as a selection tag. A previous CI run cannot qualify a release.
- [ ] **PR 19 — Enable [extra tests on request](../rfcs/20261130-integration-test-strategy/merge.md#ad-hoc-requests).**
  A separate action may request approved scenarios for a protected merge SHA.
  Reject unknown or unauthorized selections. Without a request, add no tests.
  Keep optional results separate from mandatory checks. Verify the merge
  budget below before enabling requests. A request must never cancel or
  replace the required run. Repeat the measurements on actual merges.

## Verification

| Required outcome | Proof to collect before the switch |
| --- | --- |
| Complete ownership | Compare discovery, labels and results for every caller. Prove each scenario through its caller or reassign its checks as supporting evidence. |
| Merge time | Measure the mandatory selection from push through queue and cleanup. Require under 20 minutes on a cold start and for each of seven overlapping pushes. Verify that no run can read or delete another run’s state. |
| Trust and release | Exercise a fork, reviewed label, merge group, main push, release, image-only run and recovery. Reject the wrong SHA, attempt, artifact, approval or partial selection. |
| Real use cases | Run both bootstrap paths and both first-Agent journeys. Check the actual service results, denial, isolation, UI evidence and teardown. |

If a comparison fails, keep or restore the previous caller and its matching
aggregate. Block publication when evidence is incomplete. Preserve failed
results. Repeat the affected checks before switching again.

## Open Decisions

- CI maintainers still need to confirm capacity and isolated accounts and
  credentials for mandatory cases. The [full Advisory sample](../rfcs/20261130-integration-test-strategy/merge.md#what-the-timing-data-shows) measures a different selection.
- Before adding new use cases to release qualification, release and feature
  maintainers must approve their environments and the change in coverage.

## Delivery record

### Merged through 2026-12-14

| Plan PR | Merged change | What shipped |
| --- | --- | --- |
| 1 | [#8620](https://github.com/openclaw/openclaw-enterprise/pull/8620) | Recorded the initial taxonomy, inventory and migration plan. |
| 2 | [#8624](https://github.com/openclaw/openclaw-enterprise/pull/8624) | Assigned QA Advisory cases to scenarios in the existing manifests. |
| 3 | [#8628](https://github.com/openclaw/openclaw-enterprise/pull/8628) | Combined topic and scenario selections in existing jobs. |
| 4 | [#8638](https://github.com/openclaw/openclaw-enterprise/pull/8638) | Verified `agent/chat` and both Agent cleanups together. |
| 5 | [#8648](https://github.com/openclaw/openclaw-enterprise/pull/8648) | Reported separate feature results from shared Advisory jobs. |
| 6 | [#8650](https://github.com/openclaw/openclaw-enterprise/pull/8650) | Shared the runtime build and recorded timing for parallel jobs. |

### Implemented and open

[PR 7](https://github.com/openclaw/openclaw-enterprise/actions/runs/49457016213)
at `838c7293d` reconciles all four baseline manifests with `2045b6429`.
Its inventory covers 401 Node.js, 85 Go and eight interface sketch files.
Full Integration can repeat work on a separate request because PR 7 removes
reuse of ordinary CI results.

[PR 8](https://github.com/openclaw/openclaw-enterprise/actions/runs/49457241002)
at `216254c54` matched PR 7 on 3,543 results across 17 installed lanes
and all 39 First Agent Smoke phases.
[The demo](https://github.com/openclaw/openclaw-enterprise/actions/runs/49457240921)
passed 12 results and cleanup. See [installed test results](../../docs/testing/ci.md#read-installed-test-results).

[PR 9](https://github.com/openclaw/openclaw-enterprise/pull/8814)
adds owners for 39 files in 28 lanes. Compared with PR 8, all 56 lanes
retain their groups, commands, file order, preparation and teardown.
The Advisory planner returned the same results for 319 inputs, including
78 rejected requests. A full Advisory request still selects 21 jobs.

At `d27be9489`, [ordinary CI](https://github.com/openclaw/openclaw-enterprise/actions/runs/49460204165)
matched PR 8 on 13,241 results across 21 lanes. File order, concurrency and
cleanup also matched. All 39 [First Agent Smoke phases](https://github.com/openclaw/openclaw-enterprise/actions/runs/49460204165/job/152255598698)
passed in both runs. [The demo](https://github.com/openclaw/openclaw-enterprise/actions/runs/49460203812)
matched on 12 results and produced all three Grafana images.

On December 15, PRs 7–9 incorporated [main at `a59dd81c5`](https://github.com/openclaw/openclaw-enterprise/commit/a59dd81c5d51c654d5a7c8ced28e92a264073156).
`CI Impact` checks ownership before the test jobs. Against PR 9 at `6547b7129`,
PR 10 matched all 28 CI matrix inputs and 319 Advisory requests. All 2,494
Advisory job selections matched before setup and during result verification.
A full request still plans 21 test jobs. Six share one runtime build.

[PR 10 at `a478b1646`](https://github.com/openclaw/openclaw-enterprise/actions/runs/49600248674)
matched [PR 9](https://github.com/openclaw/openclaw-enterprise/actions/runs/49597899270)
on 13,282 ordinary results, file order, concurrency and cleanup. Both passed
39 Smoke phases and 12 demo results. The 21 lanes used 77.37 active
runner-minutes on PR 10 and 82.57 on PR 9. `CI Required` took 25m 34s on PR 10.
The image jobs waited 17m 32s for runners. The run missed the target.

After [main at `dfbe49060`](https://github.com/openclaw/openclaw-enterprise/commit/dfbe49060e45028d003b3bb3c64d1045cbb5637f),
[PR 10 at `3ead2f90a`](https://github.com/openclaw/openclaw-enterprise/actions/runs/49611227467)
passed all 13,291 ordinary results and 39 Smoke phases on its first attempt.
[The demo](https://github.com/openclaw/openclaw-enterprise/actions/runs/49611227332) passed 12 results.
[PR 9](https://github.com/openclaw/openclaw-enterprise/actions/runs/49610656533)
selected the same tests and scenarios. Its first attempt failed the concurrent
SCIM group test and its parent. Cleanup passed. PR 10 took 12m 06s through
`CI Required` and 17m 41s through Smoke. This run alone cannot verify the target.

[Main at `f8ab15707`](https://github.com/openclaw/openclaw-enterprise/commit/f8ab1570774ab84e17df8e67e22353f590d67063)
added six model provider cases under `agent/switch-model` and six database
upgrade results. [PR 9](https://github.com/openclaw/openclaw-enterprise/actions/runs/49624885650)
and [PR 10](https://github.com/openclaw/openclaw-enterprise/actions/runs/49624939411)
matched on 13,303 ordinary results, file order, concurrency and cleanup.
`CI Required` took 18m 41s and 17m 54s respectively. Both workflows exceeded
20 minutes including Smoke.

[OpenShift](../../docs/testing/openshift-restricted-v2.md) requires an
explicit selection for either runtime. Keep both configurations outside
the default CI, Advisory and Full Integration selections.

### PR 14 release rehearsal

The build jobs recorded these per-platform manifest digests. The failed
rehearsal produced no qualified multi-platform image.

| Image | Architecture | Manifest digest |
| --- | --- | --- |
| [Controller](https://github.com/openclaw/openclaw-enterprise/actions/runs/50428099877/job/155594958240) | amd64 | `sha256:4a5a0da59e4f83a164494ddfe155548237adc42938d001625d8b53a3256d0035` |
| [Controller](https://github.com/openclaw/openclaw-enterprise/actions/runs/50428099877/job/155594958218) | arm64 | `sha256:52ea1c66fb3d1d67df777b2b3dc9e8da77fc9fa73c015e0e8b97d7a421d09dc9` |
| [Runtime](https://github.com/openclaw/openclaw-enterprise/actions/runs/50428099877/job/155594958221) | amd64 | `sha256:aef93a5a5670df4d4c7b17ac57fe666120ac19ebe1e5f977b54564a1beeec839` |
| [Runtime](https://github.com/openclaw/openclaw-enterprise/actions/runs/50428099877/job/155594958213) | arm64 | `sha256:86bf6da1c762ae76e2e79d3af39b4b8fc274063463bd343f8daef0ce9c2e6b02` |

### Remaining work

Verify the manual Azure case separately. Recheck changed selections after
each refresh. Stages 4–6 remain open pending the checks above.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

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
