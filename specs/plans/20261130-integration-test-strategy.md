---
rfc: ../rfcs/20261130-integration-test-strategy/index.md
---

# Move OCE tests to QA Matrix and End2End

- **ID** RFC-20261130-integration-test-strategy
- **Delivery status** PRs 1–13 and three follow-ups merged. PR 14 is in progress. See the [delivery record](#delivery-record).
- **Owners** CI maintainers own selection. Feature and release maintainers verify results.
- **Authority** [Proposed test strategy](../rfcs/20261130-integration-test-strategy/index.md)
- **Original inventory** [main at d5575b5efeec7568d6e58985eb1410d4711bd882](https://github.com/openclaw/openclaw-enterprise/commit/d5575b5efeec7568d6e58985eb1410d4711bd882)

## Problem and Decision

Keep **14 PRs in five stages**. Put feature tests in one QA Advisory
catalog. QA Matrix runs the selected scenarios. End2End runs complete use
cases. **Keep the same tests for each trigger.** A merge selects the
mandatory checks. It must never select the entire Advisory catalog by default.

## Selection labels

Assign each test and configuration one scenario, one workflow, its current
callers and an explicit list of [run tags](../rfcs/20261130-integration-test-strategy/merge.md#selection-tags).
PR 9 records what runs today. PR 10 uses the mandatory tag in full CI mode.
Tags do not grant access or change which failures block publication.

| Run tags | Existing lanes | Selection |
| --- | ---: | --- |
| `require-on-every-merge` and `full-integ` | 21 | Mandatory QA Advisory checks that also run in Full Integration. |
| `full-integ` | 14 | Additional Full Integration checks from QA Advisory or End2End. Keep other callers where applicable. |
| `[]` | 22 | Neither group. Name the existing trigger or local command for each configuration. |

The [original inventory](../rfcs/20261130-integration-test-strategy/routing.md#other-test-lanes)
had 56 lanes. [Private model tests](https://github.com/openclaw/openclaw-enterprise/pull/8785)
bring the total to 57. The 34 Full Integration callers select 35 source lanes.
OpenShell expands two source lanes into four jobs for policy, installers and
two private model tests. This gives 37 results. A request that matches both tags runs the case once
per selected configuration. Separate requests can require fresh results.
Keep [direct callers](../rfcs/20261130-integration-test-strategy/routing.md#callers-outside-the-lane-list)
such as First Agent Smoke on their current triggers.
Choose high-value, low-cost checks for future additions to the mandatory set.
Do not remove or add tests to meet a time target during this migration.

## Scope

Move all tests, including direct scripts and release tests. Keep other operations
and product interfaces in place. Keep the existing schedules, labels, manual
requests, release conditions and exceptions for documentation changes.

## Contract

Use [one owner per test](../rfcs/20261130-integration-test-strategy/index.md#contract). Keep `ci.yml` as the final
QA Matrix workflow to preserve [publication checks](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/container-release/admission.ts#L56-L105).
Add `end2end.yml` for use cases. Release and build workflows may call these
owners and verify results. They must stop executing their own tests.

For **every existing test**, preserve shared setup and teardown through all
five stages. Before each move, compare cases and [fixture lifetimes](../rfcs/20261130-integration-test-strategy/merge.md#stage-2-exit-criteria)
at the same source SHA. Record changes to triggers, credentials, configurations,
proof and failure consequences in [ci.md](../../docs/testing/ci.md) and the [CI flow](../../docs/flows/github-actions-testing.md).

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

- [x] **PR 7 — Merged.** [Baseline checks](https://github.com/openclaw/openclaw-enterprise/pull/8795)
  - [x] Assign Node, Go, browser, docs tooling, interface sketch and conformance
    tests by caller. Stop [Full Integration result reuse](../rfcs/20261130-integration-test-strategy/merge.md#check-both-workflow-transitions)
    before changing the lane table.
  - [x] Resolve the conflicts with `main` and recheck ownership and CI.
  - [x] [Check CI on main](https://github.com/openclaw/openclaw-enterprise/actions/runs/49643020903) after the merge.
- [x] **PR 8 — Merged.** [Installed tests](https://github.com/openclaw/openclaw-enterprise/pull/8804)
  - [x] Assign PostgreSQL, images, Kubernetes, the demo and the three Smoke
    flows. Compare the 17 ordinary installed lanes and shared cleanup.
  - [x] Resolve the conflicts with the updated PR 7. Compare the new CI results.
  - [x] Verify the new base after PR 7 merges. [Check CI on main](https://github.com/openclaw/openclaw-enterprise/actions/runs/49648219600) after PR 8 merges.
- [x] **PR 9 — Merged.** [Label every test and configuration](https://github.com/openclaw/openclaw-enterprise/pull/8814)
  - [x] Add the remaining scenario owners. Mark mandatory QA Advisory cases
    `require-on-every-merge`. Mark Full Integration cases in both QA Advisory
    and End2End `full-integ`. Record direct calls, native images and staging.
  - [x] Check [run tags](../../docs/testing/scenario-taxonomy.md#read-the-selection-tags)
    against the existing groups and matrix configurations. Reject missing
    owners, duplicate registrations and changes to shared fixture boundaries
    without an explanation. Keep existing triggers and execution.
  - [x] Compare the runner inputs, Advisory selections, ordinary CI results,
    Smoke phases and demo cleanup with PR 8. See the [delivery record](#implemented-and-open).
  - [x] Recheck the final base after PR 8 merges. [PR 9](https://github.com/openclaw/openclaw-enterprise/actions/runs/49648581690)
    matched all 13,312 ordinary results, 39 Smoke phases and 12 demo results.
    The 319 Advisory inputs selected the same jobs and shared fixtures.
- [x] **PR 10 — Merged.** [Select mandatory tests by tag](https://github.com/openclaw/openclaw-enterprise/pull/8822).
  - [x] In `ci.yml`, select `require-on-every-merge` for full CI. Keep static checks,
    docs exceptions, PR impact selection, Smoke and one `CI Required` result.
  - [x] Check CI, Advisory and demo requests in the same QA Matrix lane action.
    Keep trigger workflows separate. Preserve job names, credentials, coverage
    recording and shared setup and teardown. Leave broad QA off by default.
  - [x] Compare the selected jobs, runner settings and shared images with PR 9.
  - [x] Compare the first hosted run with PR 9, including results and cleanup.
  - [x] Compare with [PR 9 on main](https://github.com/openclaw/openclaw-enterprise/actions/runs/49654253084)
    and recheck [CI on main after PR 10](https://github.com/openclaw/openclaw-enterprise/actions/runs/49661574824).
  - [ ] Verify live cleanup after failure, runner capacity, account isolation
    and [cold-start and seven-push timing](../rfcs/20261130-integration-test-strategy/merge.md#which-result-counts).
    On 2026-12-15 the maintainer waived these prerequisites for the PR 10
    merge only. The 20-minute target remains unverified.

**Future option, outside PRs 9 and 10.** A separate GitHub Action can request
[extra scenarios for a merge](../rfcs/20261130-integration-test-strategy/merge.md#ad-hoc-requests).
No request means no extra tests. Keep this action disabled during migration.

### 5. Deliver End2End and switch release qualification

- [ ] **[PR 11](https://github.com/openclaw/openclaw-enterprise/pull/8833) — Merged. Cleanup after failure pending.** [Manual bootstrap checks](../../docs/testing/ci.md#run-a-bootstrap-check).
  - [x] Add a protected caller for [both paths](../rfcs/20261130-integration-test-strategy/end2end.md#bootstrap).
    Reject unsupported targets before setup. Keep both untagged.
  - [x] Reuse local setup through operator sign-in and the production Helm
    installer on a separate Kubernetes host. Preserve existing callers,
    selections, shared setup and teardown.
  - [x] [Local k3d](https://github.com/openclaw/openclaw-enterprise/actions/runs/50123042095/job/154551348278)
    on protected `main` at `109e4b4be` verified API access and Console sign-in.
    Cleanup removed the cluster and left the default kubeconfig unchanged.
  - [x] [Standalone K3s](https://github.com/openclaw/openclaw-enterprise/actions/runs/50122974830/job/154551396391)
    on protected `main` at `109e4b4be` verified operator access, tenant
    permissions and allowed and denied API traffic. The same host responded
    after the test removed the installation.
  - [ ] Verify cleanup after a partial installation on each path.
- [ ] **[PR 12](https://github.com/openclaw/openclaw-enterprise/pull/8858) — Merged. Main verification pending.** [First Agent by API](../../docs/testing/ci.md#run-first-agent).
  - [x] Add an approved manual request for one dedicated Codex Agent on
    k3d with OpenShell. Reuse installation, deployment, Slack and cleanup
    helpers. Keep existing selections and both run tags unchanged.
  - [x] Allow one exception to the [PR label rule](../rfcs/20261130-integration-test-strategy/merge.md#which-result-counts).
    The OCE team can request `first-agent/api` on a reviewed PR merge with
    `e2e-first-agent-api`. Require the same member to approve the separate
    test environment. Use the existing test App for PRs. Verify the read-only
    Agent grant and observer token separately from the App's write permissions.
    Keep release credentials and bootstrap on protected `main`.
  - [x] The [protected PR run](https://github.com/openclaw/openclaw-enterprise/actions/runs/49944985209/job/153942748131) verified both services in Slack, recall and cleanup with the [catalog fix](https://github.com/openclaw/openclaw-enterprise/pull/8879). This run cannot qualify a release.
  - [ ] Before a protected run on `main`, confirm the catalog fix, the
    [read-only GitHub App and account settings](../../docs/testing/ci.md#run-first-agent).
  - [ ] On protected `main`, verify [Slack, GitHub and Linear](../rfcs/20261130-integration-test-strategy/end2end.md#first-agent)
    on the same Agent. Check denial, the combined reply, recall and cleanup
    after success and partial failure.
- [ ] **[PR 13](https://github.com/openclaw/openclaw-enterprise/pull/8882) — Merged. Environment swap pending.** [First Agent by Console](../../docs/testing/ci.md#run-first-agent).
  - [x] Reuse the installation, Slack queue, service checks and cleanup.
    Keep quickstart callers and existing selections. Require the same OCE team
    approval for `e2e-first-agent-console` as for the API label.
  - [x] The [protected PR run](https://github.com/openclaw/openclaw-enterprise/actions/runs/50116944844/job/154529087444)
    at `c4abc9ea7` verified creation, saved views, onboarding, four versions,
    both Slack replies, GitHub access and denial, Linear, recall and cleanup
    on k3d. When the Console timed out after 15 seconds, the test verified
    one new version without repeating the deployment request.
  - [ ] Verify the [environment swap](../rfcs/20261130-integration-test-strategy/end2end.md#swap-an-environment)
    on a prepared Kubernetes target. Standalone bootstrap lacks OpenShell,
    browser routing and channel egress. Reject it for First Agent.
- [ ] **PR 14 — In progress. Switch Full Integration and release callers.**
  - [x] Select [QA Matrix and End2End](../../docs/testing/ci/full-integration.md#scenarios)
    by `full-integ`. Preserve all 13 focused requests, shared setup, teardown,
    queues and selectors. Keep new journeys opt-in.
  - [x] Check both owners in the same aggregate. Keep its name and source,
    run and attempt checks for release, promotion and recovery. Preserve image-only selection.
  - [ ] [Run `full-integ` on the reviewed PR](../../docs/testing/ci/full-integration.md#run-the-full-suite-on-a-pr)
    with OCE team approval, PR credentials and a separate cache. Compare
    selection and verify cleanup for all 37 lanes. Exclude PR runs from
    scheduled coverage and release qualification.
  - [ ] Before switching on `main`, verify equivalent coverage and cleanup.
    Rehearse an approved [release from an older commit](../rfcs/20261130-integration-test-strategy/merge.md#check-both-workflow-transitions).
    Record both commits, image digests and results. Keep the existing executor
    until the comparison passes.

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

Use the [scenario taxonomy](../../docs/testing/scenario-taxonomy.md) to choose a path
and the [CI guide](../../docs/testing/ci.md) to find its current caller.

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
the default CI, Advisory and Full Integration selections. Recheck results
against PR 9 on the same base before merging.

### Remaining work

These runs do not verify the manual Azure case, Full Integration or the
merge time target. Recheck changed selections after updating each branch.
Stages 4 and 5 remain open until the applicable verification passes.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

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
