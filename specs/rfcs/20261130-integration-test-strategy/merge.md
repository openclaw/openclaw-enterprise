---
rfc: index.md
---

# Select mandatory QA Advisory tests on merge

[Decision](index.md) · [Migration plan](../../plans/20261130-integration-test-strategy/index.md) · [Test sources](routing.md)

Use the QA Advisory catalog for feature ownership. Run the high-value,
low-cost checks required for a merge in parallel. Keep the rest available
through their current callers. Never use catalog membership to select a job.

## Selection tags

Start from the [56 existing lanes](routing.md#other-test-lanes). Resolve each
case and configuration against its existing callers at the same source SHA.

- **`require-on-every-merge`** selects mandatory QA Advisory tests when
  [ordinary CI](https://github.com/openclaw/openclaw-enterprise/blob/d8f2e2000477f30152bd38c605a88c1344bb2aca/scripts/ci/impact.ts#L564-L645)
  requires tests on `main`. Start with `groups.ci`. Keep the existing
  impact rules before merge. Never select End2End by this tag.
- **`full-integ`** selects the current Full Integration cases in **both**
  QA Advisory and End2End. Start with `groups.full`. Keep the same source
  checks, options, runtime profiles and credentials.
- **`[]`** means neither selection. Require an explicit caller or local command.
  For example, keep `dev-up-podman` in its existing Advisory requests and
  `k3d-two-cluster` in protected requests only.

A case can have both tags. Select it once per configuration in a request.
Different requests can require fresh results at the same SHA. Preserve shared
setup, teardown, retries and order across scenarios in each job. Do not copy
tags to a sibling case, another preset or every use of a shared file.

Before switching, compare the old and new lists of cases, configurations,
jobs, commands, fixture owners and failure consequences for every event.
Reject missing tags, unknown tags, duplicate owners and unexplained differences.
Require a separate decision to add or remove a mandatory case. Include its
failure impact, elapsed time and runner cost.

## Ad hoc requests

A user with workflow access can dispatch [Merge QA](../../../docs/testing/ci.md#run-merge-qa)
for a merged PR at the tip of protected `main`. Verify the caller, merge SHA
and checkout. A retry needs a new request. A push starts no extra work.

Require a configuration for each topic or scenario. Expand each pair against
the existing Advisory permissions. Reject the entire request if any pair is
empty, unknown or unavailable. Never default to `all`. Combine cases that
share an installation and teardown. Keep runs independent. An extra request
cannot cancel, replace or expand `CI Required` or qualify a release.

## Stage 2 exit criteria

Use these four comparisons for each move. The [delivery record](../../plans/20261130-integration-test-strategy/index.md#remaining-work)
identifies the limits of earlier evidence. Compare the old and
new selection on the same source SHA and inputs. Check fixtures and cleanup
for every test that uses a changed helper, including tests outside Advisory.
The timing waiver for PRs 1–6 does not extend to later changes.

1. **Selection.** Compare push, schedule, each label, file dispatch, `all` and
   local selections. Match IDs, configurations, commands, job counts, order
   constraints and concurrency. Keep triggers, credential scope and gates.
   Select a topic and one of its scenarios together. Run each case once per
   required configuration. Reject missing, skipped or repeated required cases.
2. **Shared fixtures.** Compare each resource's owner, users, lifetime and
   actual setup and teardown counts per job, [file and case](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/postgres-private-secret-create.test.ts#L46-L135).
   Count zero for [omitted setup](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/prepare.ts#L1207-L1226). Preserve [one routing cluster](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/prepare.ts#L1912-L1922),
   [one VM per OpenShell file](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/qa-advisory.yml#L419-L432), [catalogs per installation](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/qa-matrix-real.test.mjs#L573-L705), preset checks and
   conditional browser and repository setup. Keep [independent Agents concurrent and Slack last](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/qa-matrix-real.test.mjs#L975-L994).
3. **Failure and cleanup.** Show cleanup after partial setup and a failed
   scenario. Verify that the failed scenario cleans its own state, independent
   siblings finish and one owner starts [shared teardown](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/qa-installation.mjs#L414-L465) once after all users stop.
   On timeout or cancellation, [wait for work to stop](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/local-first-agent-real.test.mjs#L1739-L1748) and [block reuse](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/run-tests.ts#L174-L184)
   while cleanup is unresolved. Preserve [existing retries and recovery](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/dev-up-installation-workflows.ts#L745-L768).
   If cleanup is uncertain, fail, retain the affected installation and report
   both the original failure and cleanup error.
4. **Performance.** Repeat matched runs on the same runner pool and cache state.
   Compare time from request through final cleanup, total runner-minutes, pickup
   delay and [setup, execution and cleanup times](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/qa-phase-timing.ts#L47-L69).
   Repeat noisy comparisons. Missing evidence or a repeatable increase in elapsed
   time or runner-minutes blocks the change. The merge target applies later.

At `d5575b5ef`, a full request has **six QA Matrix jobs and installations**
for ten selector and configuration pairs. [Two Codex jobs](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/qa-advisory.yml#L113-L122)
each share one installation across three selectors. [Vault](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/qa-selection.mjs#L95-L102),
two OpenClaw HTTP jobs and [Podman model UI](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/qa-advisory.yml#L298-L318) each use one.
Ten installations would fail this check. Refresh the counts at the PR's SHA.

## What the timing data shows

[Manual run 48467436204, attempt 1](https://github.com/openclaw/openclaw-enterprise/actions/runs/48467436204/attempts/1)
ran the complete Advisory selection at `d5575b5ef` on December 10 UTC.
All 22 jobs passed in **35:47**. They used **271.08 active runner-minutes**.
At peak, 21 jobs ran together. Runner pickup took two to six seconds per job.

| Job family | Jobs | Last finish | Active seconds |
| --- | ---: | ---: | ---: |
| Selection | 1 | 0:22 | 17 |
| Compose and Kubernetes matrix, including [Vault](https://github.com/openclaw/openclaw-enterprise/actions/runs/48467436204/job/148883078372) | 5 | 8:19 | 2,118 |
| Local k3d installations | 4 | 14:25 | 2,503 |
| OpenShell files | 9 | 17:40 | 7,159 |
| Podman installation | 1 | 19:36 | 1,150 |
| [Native Agent browser](https://github.com/openclaw/openclaw-enterprise/actions/runs/48467436204/job/148883078287) | 1 | 20:24 | 1,196 |
| [Podman model UI](https://github.com/openclaw/openclaw-enterprise/actions/runs/48467436204/job/148883078326) | 1 | 35:47 | 2,122 |

Measure finish time from workflow creation in minutes and seconds. Sum each
job's start-to-completion seconds before converting to minutes. Measure pickup
from job creation to start. The [push at this commit](https://github.com/openclaw/openclaw-enterprise/actions/runs/48467430320)
skipped Advisory. Enabled Advisory pushes omit local k3d installation.
This sample does not measure the mandatory merge selection.

## A proposed 19-minute budget

Apply this budget to the mandatory merge selection only. Keep broad Advisory,
Full Integration and End2End timings separate.

| Elapsed time | Work on the longest path | Action when over budget |
| --- | --- | --- |
| 0–2 min | Receive push, select paths and start runners. | Check queue time and slots per runner pool. |
| 2–6 min | Restore or build verified images, prepare data and start isolated services. | Share immutable inputs. Measure a cold cache separately. |
| 6–14 min | Execute independent feature lanes concurrently. | Split long lanes by independent cases. Keep dependent steps in order. |
| 14–19 min | Clean up, upload evidence, check completeness and publish the result. | Keep teardown time available even when a test fails. |

Start the clock at the push event. Stop when the complete result is visible
after cleanup. Require **elapsed time < 1,200 seconds**. Keep the original clock
on retry. Record a late result even when all assertions pass. A failure, skip,
cancellation or missing case cannot qualify a trial. Do not shorten a timeout,
omit a required configuration or move a slow feature to End2End to meet the target.

Use [per-SHA concurrency](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/ci.yml#L11-L23).
Launch independent lanes without an upstream test dependency. Split a slow lane
only between independent fixtures. Run independent scenarios concurrently on
their shared installation. Keep exclusive steps in order and incompatible
settings on separate installations. Isolate databases, clusters, kubeconfigs, ports, users,
branches and artifacts by run, attempt and configuration. Use one Slack Socket
Mode consumer per app. Supply separate apps for overlaps or keep the move blocked.

Before switching selectors, replay the mandatory cases on a cold start
and at the [observed burst](https://github.com/openclaw/openclaw-enterprise/actions/workflows/qa-advisory.yml?query=event%3Apush+branch%3Amain+created%3A2026-12-08..2026-12-09) of seven SHAs in 20 minutes. Check each SHA against
its expected case list. Report pickup time, longest lane, cleanup, total elapsed
time, runner-minutes and peak slots by pool. Require every run to meet the target.
Repeat after the switch on actual merges. If a pool lacks capacity, arrange more
slots or reduce measured setup and execution time before removing the old caller.

## Which result counts

| Event | Proposed selection and consequence |
| --- | --- |
| PR or merge group | Keep [CI Required](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/docs/testing/ci/required-checks.md) as the one required check. Preserve static checks, docs-only PR selection, impact selection for test-only PRs and all ordinary checks for unknown impact or merge groups. Retain Smoke in full mode outside the required job. |
| Reviewed PR label | Preserve [the existing label scopes](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/docs/testing/ci/qa-advisory.md#trigger) and separate advisory results. Verify the reviewed source. Exclude forks and Dependabot from credentialed QA. Use only `integration-qa-pr` for its authorized jobs. No label can start End2End. |
| Push to `main` | Keep static checks and one `CI Required` result for each SHA. Verified docs-only changes omit test lanes. Otherwise run `require-on-every-merge`. Preserve First Agent Smoke in full CI mode and its separate publication consequence. Leave `QA_ADVISORY_ON_PUSH` off. |
| [Advisory schedule or dispatch](https://github.com/openclaw/openclaw-enterprise/blob/d8f2e2000477f30152bd38c605a88c1344bb2aca/.github/workflows/qa-advisory.yml#L3-L21) | Keep the six-hour schedule, current file and path choices, and current meaning of blank input and `all`. Adding mandatory tests to the catalog must not expand these requests or `full-qa`. |
| [Full Integration schedule or dispatch](https://github.com/openclaw/openclaw-enterprise/blob/d8f2e2000477f30152bd38c605a88c1344bb2aca/.github/workflows/full-integration.yml#L3-L47) | Check eligibility every 15 minutes. Keep [freshness, active-run and cooldown rules](https://github.com/openclaw/openclaw-enterprise/blob/d8f2e2000477f30152bd38c605a88c1344bb2aca/scripts/ci/full-integration-admission.ts#L19-L80). Select `full-integ` across both owners for eligible scheduled runs and approved `all` requests. Preserve each focused lane and manual approval on `main`. |
| Standalone CLI or container publication | Keep [admission](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/container-release/admission.ts#L56-L105) tied to the exact successful main push workflow, SHA, run, attempt and successful `CI Required`. Preserve Smoke and native image proof where required. |
| Full Release OCE | Preserve [approval and source selection](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/release-oce.yml#L108-L143). In that release run, call both workflows for the selected protected-main commit. Require the exact `full-integ` cases for `lane=all` from both owners. Add new journeys only by explicit decision. Prior push CI cannot substitute for these results. |
| Image-only or recovery | Keep image-only native checks and the existing skip of Full Integration. For recovery, verify the original successful evidence and exact bytes. Never treat a receipt alone as a successful assertion. |
| Explicit regression or manual request | Select named paths and configurations. Require the [appropriate approval and environment](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/docs/testing/ci/configuration.md#environments) before releasing credentials. A subset cannot qualify a full release. |

Give label-only requests a [separate concurrency group](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/qa-advisory.yml#L23-L32)
and a distinct check name. Add a label while required tests run. Verify that
it cannot cancel the PR run or produce another `CI Required` result, even a
skipped one. An unrelated label must not start tests.

Keep `integration-main` credentials confined to authorized jobs on protected
`main`. Preserve `integration-main-approval` and dispatcher checks for protected
manual work. Do not transfer release credentials to a new push or PR job.
A feature that needs unavailable authority, capacity or isolation blocks its
move. Require specific approval for any change to that policy.

[Release recovery](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/release-oce.ts#L52) and
[promotion](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/container-promote.ts#L283) look for
`Full Integration / Full Integration Aggregate`. Replace the producer and
consumers together. Preserve historical recovery and reject incomplete attempts,
unrelated SHAs and missing configurations. Keep both schedules and their selection
rules. A caller can delegate execution to the two workflows.

## Check both workflow transitions

**Before replacing the lane table or renaming CI**, stop [result reuse](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/full-integration-reuse.ts#L51-L64).
It parses the old table. Execute fresh cases until the same expected cases,
profile and evidence can be verified. Update [coverage recording](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/full-integration-coverage.ts#L27-L32)
in the same PR as the workflow name. Check both old and new selections for
missing receipts. A recorded execution can still contain a failed assertion.

**Before replacing the Full Integration executor**, rehearse an approved release from a
protected-main commit that predates path selection. Keep the [trusted caller](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/actions/select-integration-source/action.yml#L16-L30)
at the workflow SHA. Check out the approved source SHA for its existing suite
and helpers. Use its original selectors for those cases. Run the new journeys
from the trusted workflow against images built from the approved source.
Record both SHAs and image digests. Verify the same-run results against the
required case list. Block publication if the prior source cannot supply a
required result. Do not execute workflow definitions from the old checkout.
