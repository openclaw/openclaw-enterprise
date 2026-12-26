---
rfc: ../rfcs/0004-occ-prometheus-metrics.md
---

# Repository cleanup metrics classification

- **ID:** TASK-0057
- **Delivery status:** Implemented; PR review and CI pending
- **Owner:** OCC worker metrics
- **Source baseline:** `68f0a7c9894ed50cbd3931d362c4b3ac01f175a7`

## Outcome and scope

Classify repository cleanup passes consistently before and after Agent deletion.
The [metrics reference](../../docs/reference/metrics.md) owns the supported labels
and series budget. This repairs classification within
[RFC-0004](../rfcs/0004-occ-prometheus-metrics.md); it changes no Driver contract,
schema, credential lifecycle, or deployment behavior.

## Implementation

- [x] Add `agent_repository_cleanup` to the finite work kinds and use
      `isRepositoryCleanupWork()` before generic revision classification in
      `apps/controller/src/worker.ts:ControllerWorker.run`.
- [x] Extend existing PostgreSQL Stop/deletion scenarios with real worker
      registries. Check attached success and pending cleanup, detached sender
      refusal/recovery, and retained runtime retirement. Join the worker before
      scraping so queue settlement cannot race the pass observation.
- [x] Check counters, duration counts, unchanged deployment/Stop completion
      counts, and anonymous labels. Count genuine revision and Namespace passes
      separately. Register the existing sender-refusal case in the application lane.
- [x] Update the [worker flow](../../docs/flows/controller-worker.md) and the
      reference's nine-kind conservative budget of 234 application series.
- [x] Finish selected PostgreSQL lane checks, source checks, and review readiness.

## Verification

On the baseline worker, the three changed cases failed with no skips because
`agent_repository_cleanup` counters were absent: detached pending cleanup expected
two observations; attached pending and attached success each expected one.
With the classification repair, all three passed without skips.

The scenarios use real PostgreSQL, IAM, queue settlement, and worker dispatch.
Their Repository and Compute boundary fixtures do not qualify a live credential
provider, Agent runtime, or production deployment. No model or cluster proof is
required for this classification repair.

## Delivery record

The selected `postgres-application` files passed with no skips:

| File under `tests/integration/`                    | Passed | Failed | Skipped |
| -------------------------------------------------- | -----: | -----: | ------: |
| `postgres-worker-agent-revision-stop.test.ts`      |     52 |      0 |       0 |
| `postgres-worker-agent-revision.test.mjs`          |     55 |      0 |       0 |
| `postgres-worker-agent-revision-lifecycle.test.ts` |      8 |      0 |       0 |
| `occ-metrics.test.ts`                              |     13 |      0 |       0 |

The final refresh includes main at `ecdb4771d23a97ee84e79c05270293f472569c1b`
and passes 128 tests without failures or skips. The earlier refresh at
`28f2b9445edccdeeb99935aa9af383278308670d` passed its 129 cases; the initial
implementation at `6da7c88024` passed its 124 cases. The refreshes preserve
upstream worker-flow changes and add the current scenario ownership registration.

Each file ran with `node scripts/ci/run-tests.ts run postgres-application --file`
using the owned prepared PostgreSQL fixture. The initial deployment run had one
timing-dependent failure: that case passed separately on baseline and fixed code,
then the complete file passed. The API metrics case initially failed during
certificate setup with macOS LibreSSL; it passed with OpenSSL 3 on PATH.

Lint, typecheck, formatting, workspace isolation, docs checks, CI selection audit,
flow validation, and diff checks passed. The changed cases extend existing
registered workflows; no new QA scenario, Driver contract, API, database entity,
configuration setting, runtime image, or Console UI is introduced. Cheat-sheet
inventories and navigation do not change. Manual Notes are preserved.

### Review follow-up

The previous head, `efc49b042ca9be7259b63151c2ebdf82c61e5e42`, failed
[PostgreSQL Application run 49434781603](https://github.com/openclaw/openclaw-enterprise/actions/runs/49434781603/job/152168975263):
the original-sender cleanup case still selected `agent_revision` and failed its
pending-pass assertion at line 686. Its pending, success, and error selectors now
use `agent_repository_cleanup`, preserving the existing outcome checks.

The retained wrong-sender case now records the event index before the new worker
starts, requires its warning and pending completion after that index, and checks
that the scraped pending cleanup count increases by exactly one. Earlier attached
passes remain available for aggregate checks but cannot satisfy the new phase.

Verification after both fixes:

- Repository roles file: 20 passed, 0 failed, 0 skipped.
- Focused retained sender refusal/recovery case: 1 passed, 0 failed, 0 skipped.
- Complete `postgres-application` lane: 389 passed, 0 failed, 0 skipped across
  17 files. The prepared PostgreSQL fixture and its resources were removed.
- Lint, typecheck, formatting, workspace isolation, CI registration and scenario
  ownership checks, and diff checks passed.

This follow-up changes only tests and the delivery record. The documented runtime
flow is unchanged. Current hosted CI and review status belong to the PR.

The implementation is open in [PR #8808](https://github.com/openclaw/openclaw-enterprise/pull/8808). Independent review and required PR CI
remain pending; merging is not authorized by this handoff.

The flow remains one worker lifecycle topic, with detailed repository behavior
linked to its owning flow. It stays below the 2,500-word hard limit.

## Manual Notes

## Changelog

- 2026-12-15 10:08: Address both review findings and record 389 passing PostgreSQL
  Application cases (authoring-run/42c6dce0-4791-4dc4-8a73-e447d1e4e40c).
- 2026-12-14 20:01: Resolve the latest flow metadata conflict and record 128 passing cases
  against current GitHub main (authoring-run/42c6dce0-4791-4dc4-8a73-e447d1e4e40c).
- 2026-12-14 19:55: Record current-main refresh and 129 passing PostgreSQL cases
  (authoring-run/42c6dce0-4791-4dc4-8a73-e447d1e4e40c).
- 2026-12-11 13:08: Record 124 passing selected PostgreSQL checks and source checks
  (authoring-run/42c6dce0-4791-4dc4-8a73-e447d1e4e40c).
- 2026-12-10 13:38: Record implementation and regression comparison against
  `68f0a7c9894ed50cbd3931d362c4b3ac01f175a7`
  (authoring-run/42c6dce0-4791-4dc4-8a73-e447d1e4e40c).
