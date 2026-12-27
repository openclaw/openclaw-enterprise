---
rfc: ../../rfcs/20261130-integration-test-strategy/index.md
---

# QA Matrix and End2End delivery record

[Milestone plan](index.md#implementation) · [Remaining work](index.md#remaining-work)

## Merged through 2026-12-14

[PR 1 · Taxonomy](https://github.com/openclaw/openclaw-enterprise/pull/8620) ·
[PR 2 · Ownership](https://github.com/openclaw/openclaw-enterprise/pull/8624) ·
[PR 3 · Selection](https://github.com/openclaw/openclaw-enterprise/pull/8628) ·
[PR 4 · Chat and both Agent cleanups](https://github.com/openclaw/openclaw-enterprise/pull/8638) ·
[PR 5 · Shared jobs](https://github.com/openclaw/openclaw-enterprise/pull/8648) ·
[PR 6 · Runtime build and timing](https://github.com/openclaw/openclaw-enterprise/pull/8650)

## PRs 7–10

| Comparison                                                                                                                                                                                                                                                                                 | Results                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [PR 7](https://github.com/openclaw/openclaw-enterprise/actions/runs/49457016213) `838c7293d` vs `2045b6429`                                                                                                                                                                                | Four matching manifests covered 401 Node.js, 85 Go and eight interface sketch files.                                                                                                                                                                                                                                                                                                                                             |
| [PR 8](https://github.com/openclaw/openclaw-enterprise/actions/runs/49457241002) `216254c54` vs PR 7                                                                                                                                                                                       | 3,543 [results](../../../docs/testing/ci.md#read-installed-test-results), 17 installed lanes and 39 Smoke phases matched. [Demo](https://github.com/openclaw/openclaw-enterprise/actions/runs/49457240921) passed 12 checks and cleanup.                                                                                                                                                                                         |
| [PR 9](https://github.com/openclaw/openclaw-enterprise/actions/runs/49460204165) `d27be9489` vs PR 8                                                                                                                                                                                       | Assigned 39 files in 28 lanes. All 56 retained grouping, commands, order and fixtures. Matched 319 Advisory inputs (78 rejections), 13,241 results across 21 lanes, concurrency, cleanup, 39 [Smoke phases](https://github.com/openclaw/openclaw-enterprise/actions/runs/49460204165/job/152255598698) and 12 [demo checks](https://github.com/openclaw/openclaw-enterprise/actions/runs/49460203812) with three Grafana images. |
| PR 10 vs PR 9 `6547b7129` after [`a59dd81c5`](https://github.com/openclaw/openclaw-enterprise/commit/a59dd81c5d51c654d5a7c8ced28e92a264073156)                                                                                                                                             | Matched 28 CI inputs, 319 Advisory requests and 2,494 jobs before setup and at verification. CI Impact checked ownership before jobs. Six of 21 jobs shared a runtime build.                                                                                                                                                                                                                                                     |
| [PR 10](https://github.com/openclaw/openclaw-enterprise/actions/runs/49600248674) `a478b1646` vs [PR 9](https://github.com/openclaw/openclaw-enterprise/actions/runs/49597899270)                                                                                                          | Matched 13,282 results, order, concurrency, cleanup, 39 Smoke phases and 12 demo checks. The 21 lanes used 77.37 vs 82.57 runner-minutes. `CI Required` took 25m 34s including 17m 32s waiting for image runners.                                                                                                                                                                                                                |
| [PR 10](https://github.com/openclaw/openclaw-enterprise/actions/runs/49611227467) `3ead2f90a` after [`dfbe49060`](https://github.com/openclaw/openclaw-enterprise/commit/dfbe49060e45028d003b3bb3c64d1045cbb5637f)                                                                         | Passed 13,291 results, 39 Smoke phases and 12 [demo checks](https://github.com/openclaw/openclaw-enterprise/actions/runs/49611227332) on attempt one. Required checks took 12m 06s, 17m 41s including Smoke. [PR 9](https://github.com/openclaw/openclaw-enterprise/actions/runs/49610656533) matched selection. Its concurrent SCIM group test and parent failed. Cleanup passed.                                               |
| [PR 9](https://github.com/openclaw/openclaw-enterprise/actions/runs/49624885650) vs [PR 10](https://github.com/openclaw/openclaw-enterprise/actions/runs/49624939411) after [`f8ab15707`](https://github.com/openclaw/openclaw-enterprise/commit/f8ab1570774ab84e17df8e67e22353f590d67063) | Six `agent/switch-model` and six database upgrade additions. Matched 13,303 results, order, concurrency and cleanup. Required checks took 18m 41s and 17m 54s. Both exceeded 20 minutes including Smoke.                                                                                                                                                                                                                         |

Both [OpenShift](../../../docs/testing/openshift-restricted-v2.md) configurations require
explicit selection until approved for automatic runs.

## PR 11

[Bootstrap](https://github.com/openclaw/openclaw-enterprise/pull/8833)

- [x] On protected `main` at `109e4b4be`, [local k3d](https://github.com/openclaw/openclaw-enterprise/actions/runs/50123042095/job/154551348278)
      verified API access and Console sign-in. Cleanup removed the cluster and preserved the default kubeconfig.
      [Standalone K3s](https://github.com/openclaw/openclaw-enterprise/actions/runs/50122974830/job/154551396391)
      verified Helm installation, operator access, tenant permissions and allowed and denied traffic. The host responded after removal.

## PR 12

[First Agent by API](https://github.com/openclaw/openclaw-enterprise/pull/8858)

- [x] One OCE member labels a reviewed merge `e2e-first-agent-api` and approves the PR environment.
      Verify read-only Agent and observer grants separately from the PR App's write access.
      The [PR run](https://github.com/openclaw/openclaw-enterprise/actions/runs/49944985209/job/153942748131)
      proved both services in Slack, recall and cleanup.
- [x] [#8879](https://github.com/openclaw/openclaw-enterprise/pull/8879) merged the catalog fix.

## PR 13

[First Agent by Console](https://github.com/openclaw/openclaw-enterprise/pull/8882)

- [x] The [k3d PR run](https://github.com/openclaw/openclaw-enterprise/actions/runs/50116944844/job/154529087444)
      at `c4abc9ea7` verified onboarding, saved views, four versions, both Slack replies,
      GitHub access and denial, Linear, recall and cleanup. After a 15-second timeout
      it verified one new version without repeating deployment.

## PR 14

[Full Integration and releases](https://github.com/openclaw/openclaw-enterprise/pull/8897)

- [x] Route [`full-integ`](../../../docs/testing/ci/full-integration.md#scenarios)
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

### PR 14 release rehearsal

No multi-platform image qualified.

| Image                                                                                                   | Architecture | Manifest digest                                                           |
| ------------------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------- |
| [Controller](https://github.com/openclaw/openclaw-enterprise/actions/runs/50428099877/job/155594958240) | amd64        | `sha256:4a5a0da59e4f83a164494ddfe155548237adc42938d001625d8b53a3256d0035` |
| [Controller](https://github.com/openclaw/openclaw-enterprise/actions/runs/50428099877/job/155594958218) | arm64        | `sha256:52ea1c66fb3d1d67df777b2b3dc9e8da77fc9fa73c015e0e8b97d7a421d09dc9` |
| [Runtime](https://github.com/openclaw/openclaw-enterprise/actions/runs/50428099877/job/155594958221)    | amd64        | `sha256:aef93a5a5670df4d4c7b17ac57fe666120ac19ebe1e5f977b54564a1beeec839` |
| [Runtime](https://github.com/openclaw/openclaw-enterprise/actions/runs/50428099877/job/155594958213)    | arm64        | `sha256:86bf6da1c762ae76e2e79d3af39b4b8fc274063463bd343f8daef0ce9c2e6b02` |

## PR 15

[Run tags](https://github.com/openclaw/openclaw-enterprise/pull/8989)

- [x] Derive `ci` and `full` from [run tags](../../../scripts/ci/test-suites.json). Check ownership, omissions and duplicates.
- [x] Matched `0fb6b3731` on 619 mandatory files, 654 hosted Full Integration files,
      direct callers, untagged cases and older sources. Each of 48 Advisory topic and
      child pairs selects each configuration once.

## PR 16

[Shared QA Matrix execution](https://github.com/openclaw/openclaw-enterprise/pull/8995)

- [x] [Verify each job](../../../scripts/ci/qa-matrix-jobs.mjs) before setup.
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

## PR 17

[Direct callers](https://github.com/openclaw/openclaw-enterprise/pull/9007)

- [x] Resolve generated cases, aliases and [direct callers](../../../scripts/ci/direct-test-callers.json)
      by configuration. Run `console-secrets` once per configuration.
      Keep both `bootstrap/k3d` journeys distinct and interactive commands local.
- [x] [CI](https://github.com/openclaw/openclaw-enterprise/actions/runs/50922787497)
      matched 13,469 tests in 619 files and added one regression check.
      All 21 jobs passed cleanup. Smoke matched 39 phases.
      [Demo](https://github.com/openclaw/openclaw-enterprise/actions/runs/50922787629)
      and [sketches](https://github.com/openclaw/openclaw-enterprise/actions/runs/50922787492) passed.

## PR 18

[Automatic tiers](https://github.com/openclaw/openclaw-enterprise/pull/9011)

- [x] [CI on `f685b3343`](https://github.com/openclaw/openclaw-enterprise/actions/runs/50936459342)
      passed 13,474 tests in 619 files. All 21 lanes passed cleanup.
      Preserve docs-only and test-only selection, one required check and separate Smoke.
- [x] Remove the broad Advisory push. Allow repeat schedules on unchanged
      `main` with existing approval and cooldown checks. Quality runs 21 jobs.
      Full runs 16 lanes and the populated upgrade. Explicit qualification keeps
      37 lanes and requires fresh results for one source, run and attempt.

## PR 19

[Full Integration schedules](https://github.com/openclaw/openclaw-enterprise/pull/9014)

- [x] Route both schedules, labels and manual selections through
      [QA Matrix Requests](../../../.github/workflows/qa-advisory.yml).
      Keep [QA Matrix](../../../.github/workflows/ci.yml) and [End2End](../../../.github/workflows/end2end.yml)
      jobs separate. Preserve shared fixtures, approvals, prior runs and cooldowns.
- [x] [PR CI](https://github.com/openclaw/openclaw-enterprise/actions/runs/50947421406) preserved 13,479 tests and added five schedule checks.
      All 21 lanes matched setup and teardown. Cleanup passed. Merged as `5479b6e6e`.
- [x] Scheduled Quality runs on `189d6b63a` ([06:28](https://github.com/openclaw/openclaw-enterprise/actions/runs/50990586446)
      and [12:24 UTC](https://github.com/openclaw/openclaw-enterprise/actions/runs/51056754521))
      matched 21 jobs, 162 passing tests, setup and teardown.

## PR 20

[Merge QA](https://github.com/openclaw/openclaw-enterprise/pull/9020)

- [x] Verify the protected merge SHA. Reject empty, unknown or unauthorized
      [pairs](../../rfcs/20261130-integration-test-strategy/merge.md#ad-hoc-requests). Pushes start no extra QA.
- [x] On [`f5d3466d3`](https://github.com/openclaw/openclaw-enterprise/commit/f5d3466d360a43a49aacfccd52153f7c89035b5e), [Merge QA](https://github.com/openclaw/openclaw-enterprise/actions/runs/50955037215)
      ran `agent/chat` and `observability/trace-audit` on one Compose/Codex installation
      in 8m 14s. Chat ran once despite duplicate selection. Cleanup stopped three Agents.
- [x] [Push CI](https://github.com/openclaw/openclaw-enterprise/actions/runs/50955028721), Merge QA and
      [Keycloak label run](https://github.com/openclaw/openclaw-enterprise/actions/runs/50954746613) on PR merge `121a5dc38`
      overlapped and cleaned up independently. Only push CI reported [CI Required](https://github.com/openclaw/openclaw-enterprise/actions/runs/50955028721/job/157306646786).
      Its 21 lanes kept shared setup and teardown. All 13,484 tests and two new checks
      passed in 12m 28s. Publication checks stayed unchanged.

## PRs 21 and 22

All three tiers passed on each `main` commit below. These unfiltered runs
include queue time and cleanup.

| Commit      | Mandatory                                                                           | Scheduled Quality                                                                   | Scheduled Full                                                                                                                                                              |
| ----------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eef0ea300` | [12m 33s](https://github.com/openclaw/openclaw-enterprise/actions/runs/51227332021) | [42m 13s](https://github.com/openclaw/openclaw-enterprise/actions/runs/51266203798) | [59m 36s](https://github.com/openclaw/openclaw-enterprise/actions/runs/51235780171) and [58m 07s](https://github.com/openclaw/openclaw-enterprise/actions/runs/51365456249) |
| `dd119d393` | [11m 35s](https://github.com/openclaw/openclaw-enterprise/actions/runs/51929155976) | [38m 57s](https://github.com/openclaw/openclaw-enterprise/actions/runs/52107978615) | [60m 19s](https://github.com/openclaw/openclaw-enterprise/actions/runs/52127981887)                                                                                         |

- Mandatory reported 13,568 results in 621 file runs. It kept the 3,678
  [baseline results](https://github.com/openclaw/openclaw-enterprise/actions/runs/51186368666/job/158094235295)
  and added 13 to First Agent startup. All 21 lanes completed cleanup.
- Quality reported 136 results in 25 file runs. Full reported 164 in 33,
  including the [separate populated upgrade](../../../docs/testing/ci/full-integration.md#populated-openshell-upgrade).
  Compared with earlier [Quality](https://github.com/openclaw/openclaw-enterprise/actions/runs/51135032584)
  and [Full](https://github.com/openclaw/openclaw-enterprise/actions/runs/51092365261)
  runs, the retained cases, file order, setup and cleanup matched. The earlier
  commits differed, so these times cannot establish a performance change.
- Quality kept six matrix installations and cleaned up 15 Agents per run.
  Full kept two installations and cleaned up 17 Agents per run.
  Both schedules verified Agent reuse, refusal to replace a key, native
  redeployment, the Compose UI and six Kubernetes audit checks.
  Full also kept the k3d model test.

### Seven failed schedules

From the PR 22 merge through 15:10 UTC on 2026-12-27, 17 of 19 Quality runs
and 5 of 10 Full runs passed. Three Full runs stopped before setup.
In the 26 runs that started tests, all 267 live First Agent results and
59 file cleanups passed. Each of the 52 First Agent jobs ran setup and teardown once.

No failure points to the changes in PRs 21 or 22. Five failures match
earlier runs. The two OpenShell failures need more evidence.

- **Full admission.** Both December 24 runs ([03:15](https://github.com/openclaw/openclaw-enterprise/actions/runs/51498680187/job/159151879324)
  and [15:12 UTC](https://github.com/openclaw/openclaw-enterprise/actions/runs/51612181387/job/159527070090))
  and the [December 27 run](https://github.com/openclaw/openclaw-enterprise/actions/runs/52049372304/job/160936502139)
  stopped before test selection. The scheduler could not verify the complete
  list of prior runs. An [earlier run](https://github.com/openclaw/openclaw-enterprise/actions/runs/46564106144/job/142358612373)
  reported the same error.
- **Gateway routing.** On [December 26](https://github.com/openclaw/openclaw-enterprise/actions/runs/51988964525/job/160742827095)
  and [December 27](https://github.com/openclaw/openclaw-enterprise/actions/runs/52032693441/job/160882975541)
  a workspace file read returned HTTP 503 after certificate renewal.
  The [same read failed on December 17](https://github.com/openclaw/openclaw-enterprise/actions/runs/49942841032/job/153935498486)
  and [later passed on `dd119d393`](https://github.com/openclaw/openclaw-enterprise/actions/runs/52068792427/job/160998809097).
- **Populated upgrade.** The [December 25 job](https://github.com/openclaw/openclaw-enterprise/actions/runs/51805053811/job/160157179094)
  failed after setup. Cleanup passed. The job did not record which step failed.
  [Earlier](https://github.com/openclaw/openclaw-enterprise/actions/runs/51715476982/job/159869653061)
  and [later](https://github.com/openclaw/openclaw-enterprise/actions/runs/51888891222/job/160425683176)
  runs passed with the same source commits and different image digests.
  [#9074](https://github.com/openclaw/openclaw-enterprise/pull/9074) added diagnostics for the failed step.
- **Credential delivery.** The [December 26 credential push](https://github.com/openclaw/openclaw-enterprise/actions/runs/51888891222/job/160425861516)
  returned `delivery_failed` before withdrawal. Cleanup passed.
  [The same job](https://github.com/openclaw/openclaw-enterprise/actions/runs/51805053811/job/160157374653)
  passed on the same commit. [#9073](https://github.com/openclaw/openclaw-enterprise/pull/9073)
  added Gateway diagnostics. The cause remains unknown.
