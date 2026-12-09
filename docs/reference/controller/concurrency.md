# Worker concurrency

The [controller worker](../controller.md) runs one claimed pass at a time by
default. Set `OCC_WORKER_CONCURRENCY` to let one worker process run passes for
different Agents at the same time (Helm `worker.concurrency` is withheld until
production qualification completes). The
[worker settings](../settings/operations.md#controller-worker-environment) own
the value and its range.

Raise it when a burst of Agent deployments waits for the worker. A deployment
needs several passes before its version is ready, and a serial worker runs the
passes of all queued Agents one after another. More CPU or memory does not
shorten that wait: passes spend most of their time waiting on external I/O and
readiness handoffs across Agents.

## What runs at the same time

Above `1`, the worker runs a single dispatcher loop that recovers stale claims,
schedules maintenance sweeps, and dispatches claimed passes into up to
`OCC_WORKER_CONCURRENCY` concurrent in-flight slots (distinct from per-Agent
queue lanes).

- Each pass keeps its own claim, lease renewal, authorization checks, and
  Driver calls. The [queue states](reconciliation.md#controller-queue-states)
  and their fences do not change.
- PostgreSQL grants one live claim per Agent and one per Namespace-scoped
  operation (`agent_id IS NULL`).
- Above `1`, the dispatcher serializes claim acquisition and enforces mutual
  exclusion between Namespace lifecycle work and Agent work in the same
  Namespace (pausing new Agent claims when due Namespace lifecycle work is
  queued).
- Provisioning work stays mutually exclusive with its own target Agent without
  pausing unrelated sibling Agents. Active or post-lease-expiry settling owners
  remain excluded until each in-flight pass exits. Overlapping passes work for
  different Agents or different Namespaces, and versions of one Agent still
  deploy in order.
- Per-pass worker state is isolated per pass via `AsyncLocalStorage` and fails
  if accessed outside an active pass.
- Maintenance sweeps stay on the dispatcher and never overlap an active pass.
  On startup, the dispatcher runs one sweep step before claiming work; after
  that it sweeps after an empty claim when no passes are in flight, or starts a
  sweep hold once at least 30 s of monotonic time have elapsed since the last
  sweep step completed (including when every slot is busy). Shutdown during a
  hold skips new sweeps and exits cleanly.
- During a sweep hold, draining claim heartbeats refresh liveness while elapsed
  time from hold start stays within `OCC_WORKER_SWEEP_HOLD_TIMEOUT_MS` (default
  1,800 s). Past that cutoff, the dispatcher logs
  `worker.sweep-hold-timeout-warning`. When `OCC_WORKER_LIVENESS_PATH` is set,
  liveness refreshes stop so the supervisor can restart the Pod; when unset
  (local development), the dispatcher skips that sweep and releases the hold
  without re-entering holds until the stuck pass exits.
- An optional Compute wait ends early during a sweep hold or when due Namespace
  lifecycle work waits in the asking Agent's Namespace. Otherwise it continues
  while a slot is free, and when every slot is busy it yields only if other
  claimable work (under the same fencing and settling exclusions) is waiting.

## Limits

- `OCC_WORKER_CONCURRENCY` accepts an integer from `1` to `8`.
- At `1`, the worker leaves PostgreSQL main pool `max` unset (`pg-pool` default
  `10`). Above `1`, the worker sets `max = 10 + 3 * (concurrency - 1)` (`13` at
  `2`, `19` at `4`, `31` at `8`), alongside `auditPool` (`max: 1`) and
  `metricsPool` (`max: 1` when enabled). Size PostgreSQL `max_connections` to
  at least `100` for headroom (up to `33` per worker Pod, `66` transiently
  across two overlapping `RollingUpdate` worker Pods at `8`, plus `11` for the
  single `Recreate` API Pod—`77` peak baseline connections).
- Requests to the Kubernetes API and to a Sandbox gateway increase with the
  number of passes.
- Every `Driver` capability (`DriverByCapability`), `NativeRepositorySender`
  (`open`/`status`/`close` under claims and `checkAdmissionReady` from claims
  and health checks), `computeLifecycleHooks`, and `namespaceLifecycleHooks` may
  run concurrently on one instance for different Agents or different Namespaces,
  including shared Namespace-scoped resources such as Credential Sources, when
  concurrency is above `1` (no capability is exempt).
- Integration tests prove the slots against PostgreSQL with a test Compute
  Driver. Values above `1` are currently development-mode only: `production`
  mode refuses them at startup (`WORKER_CONCURRENCY_UNSUPPORTED_IN_PRODUCTION`),
  and `development` mode emits `worker.experimental-concurrency-warning` until
  the bundled-Driver audit and live cluster qualification complete; the
  [proposal](../../../specs/rfcs/20261208-worker-claim-slots/index.md) tracks
  that work.
- The chart still requires one worker replica (`worker.replicaCount` `0` or
  `1`).

## Verify

`worker.started` reports `concurrency` when the value is above `1`. During a
burst, `worker.completed` events for different Agents interleave. If
`worker.claim-renewal-warning` appears after the change, check PostgreSQL
`max_connections`.
