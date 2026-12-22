---
rfc: ../rfcs/20261130-integration-test-strategy/index.md
---

# Move OCE tests to QA Matrix and End2End

- **ID** RFC-20261130-integration-test-strategy
- **Delivery status** In progress. PRs 1–20 and three follow-ups merged. [Rollout checks remain](#remaining-work).
- **Owners** CI maintainers own selection. Feature and release maintainers verify results.
- **Authority** [Proposed test strategy](../rfcs/20261130-integration-test-strategy/index.md)
- **Original inventory** [main at d5575b5efeec7568d6e58985eb1410d4711bd882](https://github.com/openclaw/openclaw-enterprise/commit/d5575b5efeec7568d6e58985eb1410d4711bd882)

## Problem and Decision

QA Matrix runs feature scenarios. End2End runs use cases.
Assign one owner to every case and configuration. Each approved combination
has **exactly one automatic tier**. List explicit-only combinations separately
with the reason and required approval.

## Selection labels

| Tier | Tag | Automatic selection from PR 18 |
| --- | --- | --- |
| Mandatory | `require-on-every-merge` | Fast, high-value checks selected by [CI Impact](../../docs/testing/ci.md#when-does-ordinary-ci-run-integration-tests). |
| Quality | `qa-advisory` | Additional feature checks on `main` every six hours. |
| Full Integration | `full-integ` | Heavy integration tests and journeys on `main` every 12 hours. |

[Tags](../../docs/testing/scenario-taxonomy.md#read-the-selection-tags) determine which requests can select a lane.
Compare configurations to assign each automatic run. Keep the complete
`checks-baseline-2` fixture. A push uses its previous tip for the upgrade.
A schedule uses the first parent.

## Scope

Include tests from [every caller](../rfcs/20261130-integration-test-strategy/routing.md#callers-outside-the-lane-list).
Automatic tiers set frequency. Preserve separate selections, approvals
and failure consequences for labels, manual requests and releases.
Tags grant no credentials.

## Contract

QA Matrix (`ci.yml`) and End2End (`end2end.yml`) run the shared suites.
Other workflows may validate requests and approvals, then call these executors.
Keep [publication checks](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/container-release/admission.ts#L56-L105).
Update [ci.md](../../docs/testing/ci.md), the [taxonomy](../../docs/testing/scenario-taxonomy.md)
and [CI flow](../../docs/flows/github-actions-testing.md) with each change.

**Preserve shared setup and teardown for every test.** Before setup, reject
plans that split a live fixture across jobs or tiers. Each request
keeps the original owner, grouping, one setup and one teardown per live fixture.
Separate requests never share live state.
Retain immutable image and artifact producers and consumers. Preserve helpers,
order, concurrency, retries and recovery.

## Implementation

### 1. Agree on the capability taxonomy

- [x] **PR 1** recorded the [capability map](../rfcs/20261130-integration-test-strategy/capabilities.md),
  [inventory](../rfcs/20261130-integration-test-strategy/routing.md), fixture owners and checks.

### 2. Organize QA Advisory as `{topic}+/{scenario}`

- [x] **PR 2** assigned [QA Advisory cases](../rfcs/20261130-integration-test-strategy/advisory.md)
  to scenarios without changing execution.
- [x] **PR 3** combined paths by existing job and configuration.
  Selecting both `console-secrets` outcomes still uses one invocation.

**Mandatory exit criteria.** Use the [four comparisons](../rfcs/20261130-integration-test-strategy/merge.md#stage-2-exit-criteria)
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
- [x] [#8790](https://github.com/openclaw/openclaw-enterprise/pull/8790) checks the [living taxonomy](../../docs/testing/scenario-taxonomy.md) against the catalog.

### 4. Consolidate other CI tests in the same format

- [x] **[PR 7](https://github.com/openclaw/openclaw-enterprise/pull/8795)** assigned Node, Go, browser, docs tooling,
  interface sketch and conformance cases. Stopped [result reuse](../rfcs/20261130-integration-test-strategy/merge.md#check-both-workflow-transitions)
  before changing the lane table. Resolved conflicts and checked [main](https://github.com/openclaw/openclaw-enterprise/actions/runs/49643020903).
- [x] **[PR 8](https://github.com/openclaw/openclaw-enterprise/pull/8804)** assigned installed lanes, the demo and three Smoke flows.
  Compared shared cleanup after resolving conflicts. Verified [main](https://github.com/openclaw/openclaw-enterprise/actions/runs/49648219600).
- [x] **[PR 9](https://github.com/openclaw/openclaw-enterprise/pull/8814)** recorded remaining owners, [tags](../../docs/testing/scenario-taxonomy.md#read-the-selection-tags),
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

- [x] **[PR 11](https://github.com/openclaw/openclaw-enterprise/pull/8833) merged.** Added two [manual bootstrap checks](../../docs/testing/ci.md#run-a-bootstrap-check)
  without run tags. Both reject unsupported targets before setup.
  - [x] On protected `main` at `109e4b4be`, [local k3d](https://github.com/openclaw/openclaw-enterprise/actions/runs/50123042095/job/154551348278)
    verified API access and Console sign-in. Cleanup removed the cluster and preserved the default kubeconfig.
    [Standalone K3s](https://github.com/openclaw/openclaw-enterprise/actions/runs/50122974830/job/154551396391)
    verified Helm installation, operator access, tenant permissions and allowed and denied traffic. The host responded after removal.
- [x] **[PR 12](https://github.com/openclaw/openclaw-enterprise/pull/8858) merged.** Added [First Agent by API](../../docs/testing/ci.md#run-first-agent)
  for dedicated Codex on k3d with OpenShell. Reused deployment, Slack and cleanup helpers.
  - [x] One OCE member labels a reviewed merge `e2e-first-agent-api` and approves the PR environment.
    Verify read-only Agent and observer grants separately from the PR App's write access.
    The [PR run](https://github.com/openclaw/openclaw-enterprise/actions/runs/49944985209/job/153942748131)
    proved both services in Slack, recall and cleanup.
  - [x] [#8879](https://github.com/openclaw/openclaw-enterprise/pull/8879) merged the catalog fix.
- [x] **[PR 13](https://github.com/openclaw/openclaw-enterprise/pull/8882) merged.** Added First Agent by Console.
  The same approval applies to `e2e-first-agent-console`. Both journeys share setup and teardown.
  - [x] The [k3d PR run](https://github.com/openclaw/openclaw-enterprise/actions/runs/50116944844/job/154529087444)
    at `c4abc9ea7` verified onboarding, saved views, four versions, both Slack replies,
    GitHub access and denial, Linear, recall and cleanup. After a 15-second timeout
    it verified one new version without repeating deployment.
- [x] **[PR 14](https://github.com/openclaw/openclaw-enterprise/pull/8897) merged.** Updated Full Integration and release callers.
  - [x] Route [`full-integ`](../../docs/testing/ci/full-integration.md#scenarios)
    to QA Matrix and End2End. Retain `all`, 13 focused requests, queues and
    opt-in journeys. Preserve the aggregate name, commit, run and attempt checks
    for release, promotion and recovery. Keep image-only rules.
  - [x] The [approved PR run](https://github.com/openclaw/openclaw-enterprise/actions/runs/50406727762)
    on `6a6aa8905` ran 37 lanes with PR credentials and a separate cache.
    All 37 passed cleanup. Slack Live passed. k3d Model Runtime and OpenShell
    Policy failed on both the PR and [main](https://github.com/openclaw/openclaw-enterprise/actions/runs/50412189017).
    PR runs cannot qualify releases or scheduled coverage.
  - [x] Matched 280 combinations, 15 shared calls and 19 installed Skipper steps.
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
  - [x] Both plans matched 35 lanes and 644 files. Both aggregates rejected
    the failed job, missing result and 212 missing ownership entries.
    The [build record](#pr-14-release-rehearsal) lists the image digests.

### 6. Complete the two test workflows

At [`786f7fd0f`](https://github.com/openclaw/openclaw-enterprise/commit/786f7fd0fe2ed1f7f4b6933d59f3d0c75d15317e),
the [catalog](../../scripts/ci/qa-scenarios.json) lists 76 QA Matrix and 11 End2End
scenarios. [Advisory](../../scripts/ci/qa-advisory.mjs) selects 30 scenarios in 21 jobs for `all`.

- [x] **[PR 15](https://github.com/openclaw/openclaw-enterprise/pull/8989) — Select by tag.**
  - [x] Derive `ci` and `full` from [run tags](../../scripts/ci/test-suites.json). Check ownership, omissions and duplicates.
  - [x] Matched `0fb6b3731` on 619 mandatory files, 654 hosted Full Integration files,
    direct callers, untagged cases and older sources. Each of 48 Advisory topic and
    child pairs selects each configuration once.
- [x] **[PR 16](https://github.com/openclaw/openclaw-enterprise/pull/8995) — Share QA Matrix execution.**
  - [x] [Verify each job](../../scripts/ci/qa-matrix-jobs.mjs) before setup.
    Preserve static checks, docs-only and test-only filters and one `CI Required` result.
    Separate CI and Advisory triggers, credentials and results. Leave broad QA off on merge.
  - [x] Match `268af50c3` on 174 Advisory requests (labels, filters and schedules).
    Six jobs share one runtime build.
  - [x] On `bab137413`, [CI](https://github.com/openclaw/openclaw-enterprise/actions/runs/50884542554)
    matched 13,450 tests across 619 files. [Advisory](https://github.com/openclaw/openclaw-enterprise/actions/runs/50884643288)
    matched 162 tests across 25 file results. All 21 lanes in each run passed cleanup.
  - [x] Merged at [8ef6c689d](https://github.com/openclaw/openclaw-enterprise/commit/8ef6c689d9a7aa3aefe39ccbb2b86ad8f48c9d49).
    Across two matched pairs, [Advisory](https://github.com/openclaw/openclaw-enterprise/actions/runs/50899777300)
    averaged 34 seconds longer and 4.07 fewer runner-minutes than [main](https://github.com/openclaw/openclaw-enterprise/actions/runs/50897927130).
- [x] **[PR 17](https://github.com/openclaw/openclaw-enterprise/pull/9007) — Assign tests and move direct callers.**
  - [x] Resolve generated cases, aliases and [direct callers](../../scripts/ci/direct-test-callers.json)
    by configuration. Run `console-secrets` once per configuration.
    Keep both `bootstrap/k3d` journeys distinct and interactive commands local.
  - [x] [CI](https://github.com/openclaw/openclaw-enterprise/actions/runs/50922787497)
    matched 13,469 tests in 619 files and added one regression check.
    All 21 jobs passed cleanup. Smoke matched 39 phases.
    [Demo](https://github.com/openclaw/openclaw-enterprise/actions/runs/50922787629)
    and [sketches](https://github.com/openclaw/openclaw-enterprise/actions/runs/50922787492) passed.
- [x] **[PR 18](https://github.com/openclaw/openclaw-enterprise/pull/9011) — Switch the three automatic tiers.**
  - [x] [CI on `f685b3343`](https://github.com/openclaw/openclaw-enterprise/actions/runs/50936459342)
    passed 13,474 tests in 619 files. All 21 lanes passed cleanup.
    Preserve docs-only and test-only selection, one required check and separate Smoke.
  - [x] Remove the broad Advisory push. Allow repeat schedules on unchanged
    `main` with existing approval and cooldown checks. Quality runs 21 jobs.
    Full runs 16 lanes and the populated upgrade. Explicit qualification keeps
    37 lanes and requires fresh results for one source, run and attempt.
- [x] **[PR 19](https://github.com/openclaw/openclaw-enterprise/pull/9014) — Retire standalone Full Integration.**
  - [x] Route both schedules, labels and manual selections through
    [QA Matrix Requests](../../.github/workflows/qa-advisory.yml).
    Keep [QA Matrix](../../.github/workflows/ci.yml) and [End2End](../../.github/workflows/end2end.yml)
    jobs separate. Preserve shared fixtures, approvals, prior runs and cooldowns.
  - [x] [PR CI](https://github.com/openclaw/openclaw-enterprise/actions/runs/50947421406) preserved 13,479 tests and added five schedule checks.
    All 21 lanes matched setup and teardown. Cleanup passed. Merged as `5479b6e6e`.
  - [x] Scheduled Quality runs on `189d6b63a` ([06:28](https://github.com/openclaw/openclaw-enterprise/actions/runs/50990586446)
    and [12:24 UTC](https://github.com/openclaw/openclaw-enterprise/actions/runs/51056754521))
    matched 21 jobs, 162 passing tests, setup and teardown.
- [x] **[PR 20](https://github.com/openclaw/openclaw-enterprise/pull/9020) — Enable [Merge QA](../../docs/testing/ci.md#run-merge-qa) on request.**
  - [x] Verify the protected merge SHA. Reject empty, unknown or unauthorized
    [pairs](../rfcs/20261130-integration-test-strategy/merge.md#ad-hoc-requests). Pushes start no extra QA.
  - [x] On [`f5d3466d3`](https://github.com/openclaw/openclaw-enterprise/commit/f5d3466d360a43a49aacfccd52153f7c89035b5e), [Merge QA](https://github.com/openclaw/openclaw-enterprise/actions/runs/50955037215)
    ran `agent/chat` and `observability/trace-audit` on one Compose/Codex installation
    in 8m 14s. Chat ran once despite duplicate selection. Cleanup stopped three Agents.
  - [x] [Push CI](https://github.com/openclaw/openclaw-enterprise/actions/runs/50955028721), Merge QA and
    [Keycloak label run](https://github.com/openclaw/openclaw-enterprise/actions/runs/50954746613) on PR merge `121a5dc38`
    overlapped and cleaned up independently. Only push CI reported [CI Required](https://github.com/openclaw/openclaw-enterprise/actions/runs/50955028721/job/157306646786).
    Its 21 lanes kept shared setup and teardown. All 13,484 tests and two new checks
    passed in 12m 28s. Publication checks stayed unchanged.

## Remaining work

Rollout waivers covered only PRs 10, 18, 19 and 20.

- [ ] **Capacity.** Verify runner capacity and account isolation. [Measure](../rfcs/20261130-integration-test-strategy/merge.md#a-proposed-19-minute-budget)
  a cold start and seven overlapping pushes within 20 minutes.
  Require under 20 minutes per push including queues and cleanup.
- [ ] **Cleanup.** Verify cleanup after mandatory lane failures and cancellations,
  and after partial installation on both bootstrap paths.
- [ ] **Full Integration.** Verify two eligible scheduled runs on unchanged `main`.
  [Failure](https://github.com/openclaw/openclaw-enterprise/actions/runs/50961361670) and [success](https://github.com/openclaw/openclaw-enterprise/actions/runs/51092365261) used different commits.
- [ ] **First Agent.** Confirm the [read-only App and accounts](../../docs/testing/ci.md#run-first-agent)
  on protected `main`. Verify [Slack, GitHub and Linear](../rfcs/20261130-integration-test-strategy/end2end.md#first-agent)
  on one Agent, including denial, combined reply, recall and cleanup after success
  and partial failure. [Repeat API and Console journeys](../rfcs/20261130-integration-test-strategy/end2end.md#swap-an-environment)
  on prepared Kubernetes. Reject standalone K3s. It lacks OpenShell, browser routing and channel egress.
- [ ] **Environments.** Verify [protected quickstart](../../docs/testing/ci/k3d-quickstart.md), images and staging.
  [Check Azure databases](../../docs/testing/manual-tests.md) separately.
- [ ] **Releases.** Resolve the [PR 14](#pr-14-release-rehearsal) manifest and runtime differences.
  [Rehearse an older release](../rfcs/20261130-integration-test-strategy/merge.md#check-both-workflow-transitions)
  without publishing. Verify selection, teardown, image-only releases, promotion and recovery.

## Verification

| Required outcome | Required evidence |
| --- | --- |
| Ownership | Verify flows through callers. Assign supporting checks to their flow. |
| Exactly one tier | [Compare](../../scripts/ci/check-test-ownership.ts) each PR with independent discovery at its SHA. Include each approved combination once. Reject unknown and explicit-only entries. |
| Execution | Match docs-only, test-only, full, scheduled and requested runs to each commit's plan. Reject omissions, extras, duplicates and skips. |
| Shared fixtures | Match setup and teardown counts for identical inputs. Verify cleanup after success, partial setup, failure and cancellation. |
| Merge time | Verify state isolation and the [timing targets](#remaining-work) for every SHA. |
| Trust and release | Exercise forks, reviewed labels, merge groups, main pushes, releases, image-only runs and recovery. Reject incorrect SHAs, attempts, artifacts, approvals and incomplete results. |
| Use cases | Check both bootstrap paths and First Agent journeys for service results, denial, isolation, UI evidence and teardown. |

Recheck changed selections. On failure, retain evidence, keep or restore the
previous caller and aggregate, then rerun affected checks. Failed qualification blocks publication.

## Open Decisions

- CI maintainers must confirm access to each environment.
- Release and feature maintainers must approve new release cases and environments.

## Delivery record

### Merged through 2026-12-14

[PR 1 · Taxonomy](https://github.com/openclaw/openclaw-enterprise/pull/8620) ·
[PR 2 · Ownership](https://github.com/openclaw/openclaw-enterprise/pull/8624) ·
[PR 3 · Selection](https://github.com/openclaw/openclaw-enterprise/pull/8628) ·
[PR 4 · Chat and both Agent cleanups](https://github.com/openclaw/openclaw-enterprise/pull/8638) ·
[PR 5 · Shared jobs](https://github.com/openclaw/openclaw-enterprise/pull/8648) ·
[PR 6 · Runtime build and timing](https://github.com/openclaw/openclaw-enterprise/pull/8650)

### PRs 7–10

| Comparison | Results |
| --- | --- |
| [PR 7](https://github.com/openclaw/openclaw-enterprise/actions/runs/49457016213) `838c7293d` vs `2045b6429` | Four matching manifests covered 401 Node.js, 85 Go and eight interface sketch files. |
| [PR 8](https://github.com/openclaw/openclaw-enterprise/actions/runs/49457241002) `216254c54` vs PR 7 | 3,543 [results](../../docs/testing/ci.md#read-installed-test-results), 17 installed lanes and 39 Smoke phases matched. [Demo](https://github.com/openclaw/openclaw-enterprise/actions/runs/49457240921) passed 12 checks and cleanup. |
| [PR 9](https://github.com/openclaw/openclaw-enterprise/actions/runs/49460204165) `d27be9489` vs PR 8 | Assigned 39 files in 28 lanes. All 56 retained grouping, commands, order and fixtures. Matched 319 Advisory inputs (78 rejections), 13,241 results across 21 lanes, concurrency, cleanup, 39 [Smoke phases](https://github.com/openclaw/openclaw-enterprise/actions/runs/49460204165/job/152255598698) and 12 [demo checks](https://github.com/openclaw/openclaw-enterprise/actions/runs/49460203812) with three Grafana images. |
| PR 10 vs PR 9 `6547b7129` after [`a59dd81c5`](https://github.com/openclaw/openclaw-enterprise/commit/a59dd81c5d51c654d5a7c8ced28e92a264073156) | Matched 28 CI inputs, 319 Advisory requests and 2,494 jobs before setup and at verification. CI Impact checked ownership before jobs. Six of 21 jobs shared a runtime build. |
| [PR 10](https://github.com/openclaw/openclaw-enterprise/actions/runs/49600248674) `a478b1646` vs [PR 9](https://github.com/openclaw/openclaw-enterprise/actions/runs/49597899270) | Matched 13,282 results, order, concurrency, cleanup, 39 Smoke phases and 12 demo checks. The 21 lanes used 77.37 vs 82.57 runner-minutes. `CI Required` took 25m 34s including 17m 32s waiting for image runners. |
| [PR 10](https://github.com/openclaw/openclaw-enterprise/actions/runs/49611227467) `3ead2f90a` after [`dfbe49060`](https://github.com/openclaw/openclaw-enterprise/commit/dfbe49060e45028d003b3bb3c64d1045cbb5637f) | Passed 13,291 results, 39 Smoke phases and 12 [demo checks](https://github.com/openclaw/openclaw-enterprise/actions/runs/49611227332) on attempt one. Required checks took 12m 06s, 17m 41s including Smoke. [PR 9](https://github.com/openclaw/openclaw-enterprise/actions/runs/49610656533) matched selection. Its concurrent SCIM group test and parent failed. Cleanup passed. |
| [PR 9](https://github.com/openclaw/openclaw-enterprise/actions/runs/49624885650) vs [PR 10](https://github.com/openclaw/openclaw-enterprise/actions/runs/49624939411) after [`f8ab15707`](https://github.com/openclaw/openclaw-enterprise/commit/f8ab1570774ab84e17df8e67e22353f590d67063) | Six `agent/switch-model` and six database upgrade additions. Matched 13,303 results, order, concurrency and cleanup. Required checks took 18m 41s and 17m 54s. Both exceeded 20 minutes including Smoke. |

Both [OpenShift](../../docs/testing/openshift-restricted-v2.md) configurations require
explicit selection until approved for automatic runs.

### PR 14 release rehearsal

No multi-platform image qualified.

| Image | Architecture | Manifest digest |
| --- | --- | --- |
| [Controller](https://github.com/openclaw/openclaw-enterprise/actions/runs/50428099877/job/155594958240) | amd64 | `sha256:4a5a0da59e4f83a164494ddfe155548237adc42938d001625d8b53a3256d0035` |
| [Controller](https://github.com/openclaw/openclaw-enterprise/actions/runs/50428099877/job/155594958218) | arm64 | `sha256:52ea1c66fb3d1d67df777b2b3dc9e8da77fc9fa73c015e0e8b97d7a421d09dc9` |
| [Runtime](https://github.com/openclaw/openclaw-enterprise/actions/runs/50428099877/job/155594958221) | amd64 | `sha256:aef93a5a5670df4d4c7b17ac57fe666120ac19ebe1e5f977b54564a1beeec839` |
| [Runtime](https://github.com/openclaw/openclaw-enterprise/actions/runs/50428099877/job/155594958213) | arm64 | `sha256:86bf6da1c762ae76e2e79d3af39b4b8fc274063463bd343f8daef0ce9c2e6b02` |

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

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
