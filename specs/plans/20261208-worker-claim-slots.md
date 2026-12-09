---
status: In progress
rfc: ../rfcs/20261208-worker-claim-slots/index.md
---

# Implementation plan for worker claim slots

- **ID** RFC-20261208-worker-claim-slots
- **Source baseline** `68f0a7c989`
- **Authority** [Run worker passes for different Agents at the same time](../rfcs/20261208-worker-claim-slots/index.md)

## Outcome and scope

Step 2 implements bounded in-process worker claim slots (`OCC_WORKER_CONCURRENCY`,
integer `1`–`8`, default `1`) and the multi-slot maintenance sweep-hold timeout
(`OCC_WORKER_SWEEP_HOLD_TIMEOUT_MS`, default `1800000` ms) in `development` mode,
leaving default `1`-slot execution unchanged and refusing values above `1` in
`production` (`WORKER_CONCURRENCY_UNSUPPORTED_IN_PRODUCTION`).

Step 3 owns the bundled Driver shared-state audit, production qualification
(AC-8 and AC-9), Helm `worker.concurrency` validation, rollout-overlap policy,
and requiring `OCC_WORKER_LIVENESS_PATH` above `1` in `production`.

## Baseline and controlled run data

All measurements below ran 16 simultaneous `deployAgent` requests across two
Namespaces (8 existing Dedicated Codex Agents per Namespace, Kubernetes Compute
Driver without OpenShell, 2 workload Pods per Agent, zero errors across all runs).

### Baseline motivation run (`ea6f9492f0`)

| Worker Pod limits | Concurrency | Wall time | Throughput | Median convergence | Median `prepareMs` | Median `readinessWaitMs` |
| ----------------- | ----------- | --------- | ---------- | ------------------ | ------------------ | ------------------------ |
| `500m / 512Mi`    | `1`         | 246.5 s   | 3.89 / min | 228.3 s            | 12.3 s             | 189.6 s                  |
| `2 CPU / 2Gi`     | `1`         | 244.4 s   | 3.93 / min | —                  | —                  | —                        |

Raising Pod limits 4x changed wall time by 0.85% while the worker stayed busy
99% of wall time on 26m CPU (`~197 s` cumulative `prepareMs` across 16 Agents),
confirming cross-Agent I/O serialization rather than CPU or memory saturation.

### Preliminary controlled 5-cell burst evaluation (patched prototype on `e8f5a36861`)

Before staging step 2, a 5-cell controlled comparison evaluated unmodified
upstream `e8f5a36861` (Cell 0) against a patched prototype built on `e8f5a36861`
carrying the worker claim-slot changes from this branch plus a separate
Kubernetes server-side-apply (SSA) manifest receipt-cache prototype (Cells 1–3b).
Across 80 Agent activations (`80 / 80` succeeded), every cell recorded zero
errors, zero warnings, zero claim losses, and zero HTTP 429 responses:

| Cell | Build on `e8f5a36861`                     | Worker Pod limits | Wall time | Throughput | Relative | Median convergence | Cleanup (16 Agents) |
| ---- | ----------------------------------------- | ----------------- | --------- | ---------- | -------- | ------------------ | ------------------- |
| 0    | Unmodified baseline (`c=1`)               | `500m / 512Mi`    | 239.26 s  | 4.01 / min | 1.00x    | 221.15 s           | 49.1 s              |
| 1    | SSA receipt-cache prototype only (`c=1`)  | `500m / 512Mi`    | 236.65 s  | 4.06 / min | 1.01x    | 219.29 s           | 49.3 s              |
| 2    | Claim-slots prototype (`c=4`) + SSA cache | `500m / 512Mi`    | 129.09 s  | 7.44 / min | 1.85x    | 114.99 s           | 17.6 s              |
| 3    | Claim-slots prototype (`c=8`) + SSA cache | `500m / 512Mi`    | 114.24 s  | 8.40 / min | 2.09x    | 95.74 s            | 11.4 s              |
| 3b   | Claim-slots prototype (`c=8`) + SSA cache | `2 CPU / 2Gi`     | 105.69 s  | 9.08 / min | 2.26x    | 91.21 s            | 11.2 s              |

Step 3 repeats AC-8 on the merged `production` build without external patches
and records sweep-hold count and total held time.

## Implementation

1. **Step 1 (RFC and plan):** Accept the RFC and maintain this plan with run
   data, test inventory, and step-3 qualification gates.
2. **Step 2 (core worker claim slots, development-only):**
   - `packages/occ/src/state/postgres-work-queue.ts` and `postgres-state.ts`:
     optional fencing predicates in `claim()` and `claimableWorkWaiting()`
     (bidirectional Namespace lifecycle fencing, Namespace anti-starvation,
     per-Agent provisioning fencing, 5-set post-lease-expiry settling
     exclusions) and `dueNamespaceLifecycleWaiting()` sharing the same raw due
     predicate as the anti-starvation gate.
   - `apps/controller/src/worker/timer-settings.ts`, `worker-startup.ts`,
     `worker.ts`, `logging.ts`, and `drivers/compute/operation-context.ts`:
     single-dispatcher loop (`runDispatcher()`) above `1`, unchanged serial loop
     (`runSerial()`) at `1`, `AsyncLocalStorage<WorkPass>` per-pass state,
     single `assertSupportedWorkerConcurrency()` policy check,
     `workerDatabasePoolOptions()` (`10 + 3 * (concurrency - 1)` above `1`),
     drained maintenance sweep holds with `OCC_WORKER_SWEEP_HOLD_TIMEOUT_MS`
     liveness cutoff / unsupervised skip (monotonic sweep timer and startup
     sweep before first claim), `worker.started` /
     `worker.experimental-concurrency-warning` /
     `worker.sweep-hold-timeout-warning` events, and
     `deploy/logging/collector.yaml` export allowlist updates.
   - Documentation under `docs/reference/controller/concurrency.md`,
     `docs/flows/controller-worker.md`, `docs/flows/platform-startup.md`,
     `docs/reference/settings/operations.md`, and
     `docs/reference/cheatsheets/environment-variables.md`.
3. **Step 3 (production qualification and Helm exposure — remaining):**
   - Complete the bundled Driver and shared worker-state concurrency audit
     (keyed maps, `provisioningController`, Credential Source renewal,
     `AbortSignal` isolation) and record findings here.
   - Run AC-8 and AC-9 in `production` mode, recording sweep-hold count and
     total held time.
   - Add Helm `worker.concurrency` (`1..8`), enforce `OCC_WORKER_LIVENESS_PATH`
     above `1` in `production`, resolve rollout overlap, evaluate retiring
     `runSerial()` after dispatcher-at-`1` equivalence checks, and document
     qualified Drivers.

## Verification

| Criterion | Status                                    | Verification and remaining work                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AC-1      | Step 2 complete                           | Existing 1-slot suites (`tests/integration/configuration-startup.test.mjs`, `tests/conformance/kubernetes-compute.test.mjs`, `tests/integration/compute-singleton-worker.test.ts`, `tests/integration/postgres-worker-agent-revision-health.test.mjs`) pass with `AsyncLocalStorage` pass state. Startup tests cover `OCC_WORKER_CONCURRENCY` bounds, pool sizing (`max=19` at `4`, `max=31` at `8`), subprocess `production` refusal (`WORKER_CONCURRENCY_UNSUPPORTED_IN_PRODUCTION`), and `development` warning. |
| AC-2      | Step 2 complete                           | `overlapPassesAcrossAgents` in `tests/integration/postgres-worker-revision-claim-slots-cases.ts` verifies 3 overlapping Compute passes across distinct Agents with zero self-overlap.                                                                                                                                                                                                                                                                                                                              |
| AC-3      | Step 2 complete                           | `fenceNamespaceAndAgentPassesInSameNamespace` verifies bidirectional Namespace lifecycle fencing, anti-starvation, sibling overlap, and non-stalling `provisionAgent`.                                                                                                                                                                                                                                                                                                                                             |
| AC-4      | Step 2 complete                           | `keepSettlingPassExclusiveAfterLeaseExpiry` (same-Agent and due Namespace lifecycle exclusion), `keepCancelledProvisioningSettlingBeforeAgentDeletion`, and `fenceNamespaceAndAgentPassesInSameNamespace` (settling Namespace lifecycle vs. Agent deletion) verify all five settling-exclusion sets after lease expiry and `recoverStale()`.                                                                                                                                                                       |
| AC-5      | Step 2 complete                           | `keepOverlappingPassEvidenceApart` and `requireActiveWorkPassStore` verify per-pass evidence isolation and unconditional throw outside `WorkPass`.                                                                                                                                                                                                                                                                                                                                                                 |
| AC-6      | Step 2 complete                           | `runSweepsBetweenPasses` (including startup sweep before first dispatch and full-window overlap detection), `capHeartbeatLivenessDuringSweepHold`, and `releaseSweepHoldAfterTimeoutWithoutLivenessProbe` verify drained sweeps, supervised liveness cutoff + `worker.sweep-hold-timeout-warning` + `LEASE_EXPIRED` recovery, and unsupervised warning + skip without re-entering holds.                                                                                                                           |
| AC-7      | Step 2 complete                           | `endOptionalWaitsOnlyWhenEverySlotIsBusy` (free slot, due Namespace lifecycle, full slots with fenced/in-flight backlog, full slots with claimable work, active sweep hold), `paceClaimsAfterFailedPassResolvesFalse` (enforcing `pollIntervalMs` failure pacing when `runClaimedPass()` catches a pass error and resolves `false`), and `interruptEverySlotOnShutdown` verify optional Compute waits, failed-pass pacing, and graceful shutdown across every slot.                                                          |
| AC-8      | Preliminary data recorded; step 3 pending | Controlled prototype evaluation on `e8f5a36861` achieved `1.85x` at `4` slots (`7.44/min`) and `2.09x` at `8` slots (`8.40/min`) on `500m / 512Mi` (`2.26x`, `9.08/min` on `2 CPU / 2Gi`). Step 3 repeats AC-8 on the merged `production` build recording sweep-hold count and held time.                                                                                                                                                                                                                          |
| AC-9      | Step 3 pending                            | Shared-state Driver audit, mixed-lifecycle Kubernetes run with hold metrics, dispatcher-at-`1` equivalence against AC-1, Helm `worker.concurrency`, rollout-overlap resolution, and `production` `OCC_WORKER_LIVENESS_PATH` enforcement remain for step 3.                                                                                                                                                                                                                                                         |

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-08: Initial companion plan with baseline and preliminary prototype burst run data, step-2 implementation scope, and AC-1 through AC-9 verification status.
