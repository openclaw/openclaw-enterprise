---
rfc: ../rfcs/20261130-integration-test-strategy/index.md
---

# Move OCE tests to QA Matrix and End2End

- **ID** RFC-20261130-integration-test-strategy
- **Delivery status** PRs 1–6 merged. PRs 7 and 8 are in progress. See the [delivery record](#delivery-record) for outstanding verification.
- **Owners** CI maintainers own selection. Feature and release maintainers verify results.
- **Authority** [Proposed test strategy](../rfcs/20261130-integration-test-strategy/index.md)
- **Source baseline** [main at d5575b5efeec7568d6e58985eb1410d4711bd882](https://github.com/openclaw/openclaw-enterprise/commit/d5575b5efeec7568d6e58985eb1410d4711bd882)

## Problem and Decision

Use **14 PRs in five stages**. QA Matrix runs feature scenarios in parallel on
each merge in under 20 minutes. End2End runs use cases only for releases,
explicit regression checks or manual requests.

## Scope

Move all tests, including direct scripts and release tests. Keep other operations
and product interfaces in place. PR 1 changes no CI behavior or access.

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

1. **PR 1 — Review the [capability map](../rfcs/20261130-integration-test-strategy/capabilities.md).** Confirm the
   product topics, eleven Driver capabilities and use cases. Reconcile the [inventory](../rfcs/20261130-integration-test-strategy/routing.md)
   at the implementation SHA. Record jobs, fixture owners, timing and gates.
   Assign each family a feature owner and expected result. List gaps.

### 2. Organize QA Advisory as `{topic}+/{scenario}`

2. **PR 2 — Add ownership metadata only.** Map every [QA Advisory case](../rfcs/20261130-integration-test-strategy/advisory.md)
   at the implementation SHA. Give each independent outcome one owner. Record
   selectors, file calls, aliases and configurations in the [suite manifests](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/test-suites.json).
   Reject missing or repeated owners. Mark prepared journeys for stage 5.
3. **PR 3 — Resolve paths into existing jobs.** Combine [selections](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/helpers/qa-selection.mjs)
   by existing [runner invocation](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/run-tests.ts) and configuration.
   Keep mixed cases intact until stage 3. Selecting either or both outcomes of
   [`console-secrets`](../rfcs/20261130-integration-test-strategy/advisory-files.md#matrix) must run it once per configuration.
   [Report](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/qa-matrix-summary.ts) all failures. Credit only verified, selected outcomes. Keep diagnostic selectors.

**Mandatory exit criteria.** CI maintainers must attach [all four comparisons](../rfcs/20261130-integration-test-strategy/merge.md#stage-2-exit-criteria)
to PR 3. Require unchanged coverage, jobs, installation counts, concurrency,
shared setup and teardown. Prove cleanup after failure and no regression in
elapsed time or runner-minutes. Missing or failed proof blocks PR 3 and PR 4.

### 3. Refactor QA Advisory into parallel lanes

4. **PR 4 — Move `agent/chat` first.** Keep turn, recall and denial checks
   inside the same [matrix setup and teardown](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/tests/integration/qa-matrix-real.test.mjs#L573-L705).
   Prove an isolated selection and a topic selection on both supported presets.
   Withhold a required input and verify a visible failure.
5. **PR 5 — Move the other advisory paths.** Split model UI, Source management
   and OIDC by outcome. Route installation, Podman, OpenShell and remaining
   feature jobs through the same selection. Keep existing label scope,
   browser evidence and both OpenShell partitions. Compare each case and variant.
6. **PR 6 — Run lanes concurrently.** Share verified images, isolate mutable
   fixtures and publish per-lane timing and cleanup. Exercise the [merge budget](../rfcs/20261130-integration-test-strategy/merge.md)
   under load. Exit when all migrated features can run together within budget
   and adjacent runs cannot read or delete each other's state.

### 4. Consolidate other CI tests in the same format

7. **PR 7 — Move baseline checks.** Stop [result reuse](../rfcs/20261130-integration-test-strategy/merge.md#check-both-workflow-transitions) before
   changing the lane table. Assign Node, Go, browser, docs tooling,
   interface-sketches and conformance tests by caller. Trace imports and generated
   cases. Preserve [pre-merge selection](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/scripts/ci/impact.ts) and fail on required skips.
8. **PR 8 — Move installed feature tests.** Cover PostgreSQL, images, Kubernetes,
   [the demo](../rfcs/20261130-integration-test-strategy/end2end.md#what-can-move-now) and the three [Smoke flows](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/docs/testing/ci/first-agent-smoke.md).
   Retain Smoke's controlled services and publication consequence. Require
   dashboard evidence for the demo. Compare ordinary CI results per variant.
9. **PR 9 — Resolve remaining callers.** Split Full Integration and direct
   release checks by outcome. Route feature cases through QA Matrix. Keep
   use cases with their existing protected caller until stage 5. Compare
   the full release list, native image identities and staging evidence.
10. **PR 10 — Switch merge runs.** Fold QA Advisory into [CI](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/ci.yml).
    Update name-based coverage recording. Isolate label runs from `CI Required`.
    Verify [timing and gate criteria](../rfcs/20261130-integration-test-strategy/merge.md)
    before enabling all paths on each main push. Retire duplicate QA and demo
    entry points. Require a complete result for each SHA in under 20 minutes.

### 5. Deliver End2End and switch release qualification

11. **PR 11 — Bootstrap.** Add a protected caller and an explicit environment
    selection for [both bootstrap paths](../rfcs/20261130-integration-test-strategy/end2end.md#bootstrap). Reuse
    k3d setup. Verify clean Kubernetes installation, failed setup and teardown.
    Reject unsupported choices before starting a journey.
12. **PR 12 — First Agent by API.** Prove live Slack delivery, scoped GitHub
    access, plugin installation and a real tool result on one Agent. Verify
    the [combined result](../rfcs/20261130-integration-test-strategy/end2end.md#first-agent) and cleanup.
13. **PR 13 — First Agent by Console.** Repeat through the UI with the same
    external checks. Preserve onboarding and recall. Verify a supported
    [environment swap](../rfcs/20261130-integration-test-strategy/end2end.md#swap-an-environment). Retire the
    quickstart workflow and its special branch trigger after equivalent proof.
14. **PR 14 — Switch the release caller.** Route remaining prepared journeys
    through End2End. Release maintainers must verify both workflow results in
    the same approved [release run](https://github.com/openclaw/openclaw-enterprise/blob/d5575b5efeec7568d6e58985eb1410d4711bd882/.github/workflows/release-oce.yml).
    Rehearse a [release from an older commit](../rfcs/20261130-integration-test-strategy/merge.md#check-both-workflow-transitions). Switch aggregate consumers and
    recovery together. Remove Full Integration execution and polling. Only the two workflows may run tests.

## Verification

| Required outcome | Proof to collect before the switch |
| --- | --- |
| Complete ownership | Compare discovery, path expansion and results. Reject duplicate, missing, skipped or incomplete required cases. |
| Merge time | Measure all required configurations, cold setup and overlapping pushes through final cleanup. Every complete result takes less than 1,200 seconds. |
| Trust and release | Exercise a fork, reviewed label, merge group, main push, release, image-only run and recovery. Reject the wrong SHA, attempt, artifact, approval or partial selection. |
| Real use cases | Run both bootstrap paths and both first-Agent journeys. Check the actual service results, denial, isolation, UI evidence and teardown. |

If a comparison fails, keep or restore the previous caller and its matching
aggregate. Block publication when evidence is incomplete. Preserve failed
results. Repeat the affected checks before switching again.

## Open Decisions

- Before PR 10, CI maintainers must confirm runner capacity, isolated accounts
  and merge credentials. The [timing sample](../rfcs/20261130-integration-test-strategy/merge.md#what-the-timing-data-shows) misses the target.
- Before PR 14, release and feature maintainers must select the required
  environments for each release, including Slack, GitHub and plugin combinations.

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

Three follow-ups added [scenario paths to job names](https://github.com/openclaw/openclaw-enterprise/pull/8666),
[checks for test ownership and shared setup](https://github.com/openclaw/openclaw-enterprise/pull/8780)
and a [catalog check for the living taxonomy](https://github.com/openclaw/openclaw-enterprise/pull/8790).
Use the [scenario taxonomy](../../docs/testing/scenario-taxonomy.md) to choose a path
and the [CI guide](../../docs/testing/ci.md) to find its current caller.

### Remaining work

The maintainer waived the matched timing comparisons for the first six PRs.
The merges do not establish the 20-minute target. Before PR 10 enables all
paths, measure cold setup, queue time and final cleanup for seven overlapping
pushes. Include local k3d coverage, which Advisory omits on push.

[PR 7](https://github.com/openclaw/openclaw-enterprise/pull/8795) starts
stage 4 with baseline ownership and fresh Full Integration results.
PR 8 assigns [installed tests](../../docs/testing/ci.md#read-installed-test-results)
and the three Smoke flows to scenarios. Compare each installed variant with
the same caller on PR 7, including required cases, shared setup and cleanup.
Keep the dashboard images with the demo run.

PRs 9 and 10 cover the remaining callers and the merge switch. PRs 11–14
cover End2End and the release switch.

## Manual Notes

[keep this for the user to add notes. do not change between edits]
