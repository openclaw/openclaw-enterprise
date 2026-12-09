---
rfc: index.md
---

# Worker claim slots: fencing, sweeps, liveness, and sizing

This companion to the [worker claim slots RFC](index.md) defines the queue
fencing predicates, pass-state isolation, maintenance sweep holds, liveness and
readiness rules, optional-wait yielding, and PostgreSQL pool sizing that apply
when `OCC_WORKER_CONCURRENCY` is above `1`.

## Row-shape fencing, fairness, and settling exclusion

`occ.controller_work` has three `agent_id IS NULL` row shapes:

- **Namespace lifecycle:** `namespace_target IN ('ready', 'deleted')`.
- **Agent provisioning:** `work_kind = 'provisioning'`.
- **Detached cleanup:** `work_kind = 'lifecycle'`, `agent_id IS NULL`,
  `namespace_target IS NULL`, `agent_target IS NULL`.

At default `1`, `claimablePredicate` and `claimableWorkWaiting` stay unchanged
(G3). Above `1`:

1. **Serialized dispatch:** Only the single dispatcher calls `recoverStale()`
   and `queue.claim()`, while dispatched passes execute concurrently.
2. **Namespace lifecycle fencing and fairness:** In the same `namespace_id`,
   active `namespace_target IS NOT NULL` claims and active `agent_id IS NOT NULL`
   claims block each other. This protects `processAgentStop` and
   `processAgentDeletion`, which do not check `namespace.status`. While a due
   `namespace_target IS NOT NULL` row is queued (`state = 'queued'`,
   `available_at <= clock_timestamp()`, `attempt_count < maxAttempts`), new
   `agent_id IS NOT NULL` claims in that Namespace wait so Namespace lifecycle
   rows are not starved. Detached cleanup stays serialized with other
   `agent_id IS NULL` rows under `COALESCE(agent_id, namespace_id)`.
3. **Per-Agent provisioning exclusion:** Because `work_kind = 'provisioning'`
   re-defers every 1,000 ms to observe its initial deploy, fencing provisioning
   Namespace-wide would stall unrelated sibling Agents. Instead, provisioning
   and `agent_id IS NOT NULL` rows block each other only when
   `occ.agent_provisioning_work.agent_id` matches.
4. **Post-lease-expiry settling exclusion:** Active pass owners stay tracked in
   process memory until `finally` exits, even after claim loss or
   `recoverStale()`. `claim()` and `claimableWorkWaiting()` exclude rows
   matching five tracked owner sets:
   - Settling Agents and their Namespaces block that `agent_id`, matching
     `occ.agent_provisioning_work.agent_id` rows, and
     `namespace_target IS NOT NULL` rows in that Namespace.
   - Settling Namespace lifecycle passes block all rows in that Namespace.
   - Settling `agent_id IS NULL` passes block other `agent_id IS NULL` rows in
     that Namespace.
   - Settling `work_kind = 'provisioning'` work IDs match live against
     `occ.agent_provisioning_work.agent_id` to block all rows for that Agent
     until settling finishes.

_Single-process rollout boundary:_ These predicates and in-process settling sets
enforce exclusion within one worker process without schema changes. When
`repositoryCredentials.enabled` is false, Helm uses `RollingUpdate`
(`maxSurge: 25%`, `maxUnavailable: 25%`): the new worker claims from `start()`
before Readiness while the old Pod stays until Ready, overlapping two Pods
(unbounded if readiness fails). Step 3 gates this overlap under
[Unresolved questions](index.md#alternatives-and-open-decisions).

## Pass state

The five per-pass fields (`passOutcome`, `preparedThisPass`,
`untouchedCandidate`, `refusalWait`, `stopYieldedThisPass`) move into an
`AsyncLocalStorage` store spanning each claimed pass (`process()`, error
handling, `finally`), exposed through prototype accessors (getters and setters)
so in-pass reads such as `Reflect.get(worker, "preparedThisPass")` in
`tests/integration/postgres-staged-strands-github-admission.test.ts` keep
working unchanged. Reading or writing pass state outside a store throws
unconditionally; direct callers in
`tests/integration/configuration-startup.test.mjs` and
`tests/conformance/kubernetes-channel-policy-diagnostic-case.ts` enter a pass
store.

Keyed worker maps (`stoppedPredecessors`, `deployTimings`, `stopYields`,
`auditedPendingLifecycle`, `repositoryCleanupCauses`) and the shared
`provisioningController` stay isolated by per-Agent and per-Namespace fencing
and are audited alongside bundled Drivers in AC-9.

## Maintenance sweeps, liveness, and readiness

Maintenance sweeps (Harness exposure withdrawal, connection revocation,
credential client cleanup) stay on the dispatcher and never overlap a pass
within one worker process. At `1`, sweeps, liveness, and readiness stay
unchanged (empty claim or every 5 claimed passes; both loop and heartbeats
refresh `onProgress` and `onHealthy`).

Above `1`:

- **Startup sweep before first claim:** Before dispatching its first claim on
  startup (including after a watchdog restart), the dispatcher runs one
  maintenance sweep step—matching the serial worker's `claimedLastPass = false`
  behavior—so a restart cycle on a continuously non-empty queue still gets at
  least one sweep step per process start, as in the serial worker.
- The dispatcher sweeps immediately after an empty claim when
  `inFlight.size === 0`.
- While passes are in flight—including when all `N` slots are busy—the
  dispatcher starts a **sweep hold** once 30 s of monotonic time elapse since
  the last sweep step, pausing new claims until in-flight passes drain, running
  one sweep step, and resuming dispatching. The 30 s floor avoids continuous
  holds from `1,000 ms` provisioning re-defers while bounding single-step sweep
  delay to 30 s plus the longest draining pass; under continuous load, a backlog
  of `K` revocations or exposures therefore drains at most one step per 30 s
  plus drain time (at least `K × 30 s`).
- Shutdown during a hold skips sweeps and exits.
- Readiness (`onHealthy`) keeps refreshing after each pass, on idle cycles, and
  on `withClaimHeartbeat` renewals (including during holds).

### Liveness and watchdog cutoff

Outside a sweep hold, the dispatcher refreshes `onProgress` on every loop
iteration—including timed `pollIntervalMs` wake-ups when all `N` slots are
busy—and in-flight pass heartbeats do not refresh `onProgress`.

During a sweep hold, the dispatcher stops refreshing `onProgress`, and draining
`withClaimHeartbeat` renewals refresh `onProgress` only while elapsed time from
**hold start** stays within `OCC_WORKER_SWEEP_HOLD_TIMEOUT_MS` (default
`1,800 s`, separate from `OCC_WORKER_CONVERGENCE_TIMEOUT_MS`).

`OCC_WORKER_SWEEP_HOLD_TIMEOUT_MS` is a **configurable watchdog cutoff**, not an
absolute pass bound. Built-in Kubernetes Harness termination waits take up to
`460 s` per stop (`340 s` Gateway plus `120 s` Harness, excluding hooks, API
requests, and cleanup), OpenShell workspace setup waits up to `300 s`, and
`stopPredecessors(..., "wait")` loops all earlier revisions without a fixed
count cap. Operators with longer Driver waits or deep stop chains raise this
setting without inflating convergence deadlines.

Expiry actions at `OCC_WORKER_SWEEP_HOLD_TIMEOUT_MS`:

- **Supervised (`onProgress` set; required above `1` in `production` in step 3,
  always set by Helm; omit `OCC_WORKER_LIVENESS_PATH` when no restarting
  supervisor watches the marker):** Past the cutoff, the dispatcher logs
  `worker.sweep-hold-timeout-warning` once and heartbeats stop refreshing
  `onProgress` (a lease-lost settling pass that stops renewing earlier also lets
  liveness go stale without emitting that warning); the hold stays active until
  liveness age (`max(120 s, poll * 240, lease * 6, database * 2)`,
  `scripts/production-healthcheck.ts`) triggers a Pod restart (it does not
  abort in-flight Driver calls directly; Drivers bound external calls with
  their own timeouts and honor `AbortSignal` where provided by the contract or
  Compute operation context on shutdown/restart). Any worker
  restart (watchdog or graceful shutdown) aborts up to `N` in-flight passes
  without refunding attempts: `recoverStale()` requeues claims with remaining
  attempts under exponential backoff and permanently fails claims already at
  `maxAttempts` with `LEASE_EXPIRED` (outside existing special recovery cases).
  Because `stoppedPredecessors` lives in process memory, the restarted worker
  repeats predecessor stop calls idempotently.
- **Unsupervised (`onProgress` unset, local `development` only):** Past the
  cutoff, the dispatcher logs `worker.sweep-hold-timeout-warning`, skips that
  sweep step, records the still-running pass(es), and releases the hold without
  starting another hold until those pass(es) exit. Healthy slots keep
  dispatching continuously instead of re-pausing every 30 s.

## Optional waits and pool sizing

Above `1`, the callback passed to `withComputeWorkWaiting` returns:

1. `true` during a sweep hold so passes drain promptly.
2. `true` when the asking pass has `agent_id IS NOT NULL` and a due
   `namespace_target IS NOT NULL` row is queued in its Namespace, so waiting
   Namespace lifecycle work (fenced by the asking pass itself) ends optional
   waits promptly instead of stalling sibling claims up to 340 s.
3. `false` while any slot is free.
4. Otherwise (all slots busy), `queue.claimableWorkWaiting`, preserving
   `except: this.stopYields.waiting(wait)` alongside `claim()`'s fencing and
   settling predicates so unclaimable rows never churn waits.

At `1`, the worker leaves PostgreSQL main pool `max` unset (`pg-pool` default
`10`). Above `1`, `max = 10 + 3 * (concurrency - 1)` (`13` at 2 slots, `19` at 4
slots, `31` at 8 slots) covers three concurrent connections per pass (fence
transaction, heartbeat, Driver callback). Together with `auditPool` (`max: 1`)
and `metricsPool` (`max: 1` when enabled), each worker Pod uses up to `33`
connections (`66` across two overlapping `RollingUpdate` worker Pods at `8`
slots). The API Deployment runs one replica with `strategy: Recreate` (`10`
default main unless `OCC_DATABASE_POOL_MAX` is raised, plus `1` audit = `11`
connections), bringing baseline peak usage to `77` connections. Operators using
`8` slots should size PostgreSQL `max_connections >= 100` for headroom including
migration or upgrade Jobs, reserved connections, and any custom
`OCC_DATABASE_POOL_MAX`.

Shutdown aborts in-flight passes, wakes the dispatcher, cancels any hold, and
joins all passes before closing Drivers and pools.
