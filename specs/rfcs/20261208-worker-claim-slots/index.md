---
status: Proposed
implementation_status: Partially implemented
author: sjug
---

# Proposal: Run worker passes for different Agents at the same time

- **ID:** RFC-20261208-worker-claim-slots
- **Created:** 2026-12-08
- **Last updated:** 2026-12-09
- **RFC PR:** [#8487](https://github.com/openclaw/openclaw-enterprise/pull/8487)
- **Related:** [#8486](https://github.com/openclaw/openclaw-enterprise/issues/8486),
  [#8489](https://github.com/openclaw/openclaw-enterprise/pull/8489),
  [#7724](https://github.com/openclaw/openclaw-enterprise/pull/7724),
  the [reconciliation reference](../../../docs/reference/controller/reconciliation.md),
  the [controller worker flow](../../../docs/flows/controller-worker.md), and the
  [fencing and liveness companion](fencing-and-liveness.md).

<a id="problem-and-decision"></a>

## Summary

Allow one controller worker process to run up to 8 claimed passes concurrently
using in-process worker claim slots (`OCC_WORKER_CONCURRENCY`, integer `1`–`8`,
default `1`; Helm `worker.concurrency` added in step 3). Claim slots are
in-process execution capacity, distinct from per-Agent queue lanes in the
reconciliation reference. Each pass keeps its own claim, lease renewal,
authorization, and Driver calls. At default `1`, scheduling, queries, pool
sizing, optional waits, liveness, readiness, and sweeps stay unchanged; only
per-pass state moves into an `AsyncLocalStorage` store that throws if read
outside an active pass.

## Motivation

Under a burst of `deployAgent` requests
(`POST /namespaces/{namespaceId}/agents/{agentId}/deploy`),
`ControllerWorker.run` runs one pass at a time. Each deployment needs several
passes before its Pods become ready. Serial passes already overlap Pod startup
while deferred on `revisionReadinessRecheckMs`, and `readinessWaitMs` records
that cross-pass elapsed time (`apps/controller/src/worker/deployment-timing.ts`).
What serial passes cannot overlap is the worker's own per-Agent I/O across
queued Agents (`prepareRevision`, readiness checks, and optional waits that
yield early when `computeWorkWaiting` is true).

In an operator cluster run at commit `ea6f9492f0` (using AC-8's procedure; full
run data will be recorded in the step-1 companion plan), 16 simultaneous
`deployAgent` requests ran across two Namespaces (8 existing Dedicated Codex
Agents each, Kubernetes Compute Driver without OpenShell). All 16 reached active
revisions in 246.5 s (3.89 deploys/min, median convergence 228.3 s). The worker
stayed busy 99% of wall time on 26m CPU, with median cumulative `prepareMs` of
12.3 s per Agent (`~197 s` of serial worker preparation across 16 Agents) and
median cross-pass `readinessWaitMs` of 189.6 s. Raising Pod limits from
`500m / 512Mi` to `2 CPU / 2Gi` changed wall time 0.85% (244.4 s, 3.93
deploys/min), ruling out worker CPU and memory saturation and pointing to
cross-Agent I/O serialization. Open PR
[#7724](https://github.com/openclaw/openclaw-enterprise/pull/7724) parallelizes
manifest waves within one Agent's `prepareRevision`, while different Agents stay
serial. Once 4–8 slots overlap worker I/O across Agents, remaining wall time is bounded
by per-Agent Pod startup and readiness; preliminary prototype measurements in
[#8486](https://github.com/openclaw/openclaw-enterprise/issues/8486) reached
`1.85x` at `4` slots and `2.09x` at `8` slots, so `4` slots target `>= 1.8x` and
`8` slots target `>= 2.0x` rather than linear `8x`. `PostgresWorkQueue.claim`
already enforces one live claim per owner (`FOR UPDATE SKIP LOCKED`,
`controller_work_one_claim_per_resource`).

<a id="scope"></a>

## Goals

- **G1:** For the Kubernetes Compute Driver without OpenShell (AC-8, verified in
  step 3), reach `>= 1.8x` same-commit serial burst throughput at `4` slots and
  `>= 2.0x` at `8` slots on `500m` limits. Preserve optional waits while a slot
  is free, except during a sweep hold or when a due Namespace lifecycle row
  waits on the asking pass. Keep `work_kind = 'provisioning'` serialized per
  Namespace while initial deploys overlap.
- **G2:** Within one worker process, preserve one live claim per owner,
  per-pass authorization and credential checks, dispatch fences, and claim-loss
  handling; never overlap same-Agent passes (including provisioning or settling)
  or mix `namespace_target IS NOT NULL` rows with `agent_id IS NOT NULL` rows in
  one Namespace. Cross-Pod `RollingUpdate` overlap is gated before step 3.
- **G3:** At default `1`, keep today's loop, queries, pool sizing, waits,
  liveness, readiness, and sweeps unchanged aside from `AsyncLocalStorage` pass
  state.
- **G4:** Within one worker process, unclaimed sweeps never overlap passes.
  Supervised runs (`onProgress` set with a restarting supervisor—required above
  `1` in `production` in step 3) cannot starve sweeps; unsupervised
  `development` runs (`onProgress` unset) skip sweeps after a hold timeout until
  the stuck pass exits so healthy slots keep dispatching.

## Non-goals

- Multiple worker replicas (`worker.replicaCount` stays `0` or `1`).
- Changing intra-pass preparation or readiness cadence
  ([#7724](https://github.com/openclaw/openclaw-enterprise/pull/7724)).
- Parallelizing `work_kind = 'provisioning'` within one Namespace.
- Raising default concurrency above `1` before audit and qualification finish.

<a id="design"></a>

## Proposal

All changes stay inside the controller worker, PostgreSQL work queue, and (in
step 3) Helm chart. At `1`, `ControllerWorker.run` stays unchanged. Above `1`,
it runs a **single dispatcher loop** that recovers stale claims, schedules
maintenance sweeps (Harness exposure withdrawal, connection revocation,
credential client cleanup), and dispatches claimed passes into up to
`OCC_WORKER_CONCURRENCY` concurrent in-flight slots. Only the single dispatcher
calls `recoverStale()` and `queue.claim()` (serializing queue control operations
onto one loop rather than `N` independent pollers), never blocking inside a
claimed pass's Driver call. When all `N` slots are busy or no work is claimable,
the dispatcher sleeps for at most `pollIntervalMs` (waking early when any pass
settles or shutdown starts). Outside a sweep hold, each dispatcher wake-up
refreshes liveness (`onProgress`), runs at most one stale-claim recovery pass
(`recoverStale()`, waking on each pass settle and at least every
`pollIntervalMs`), and checks the monotonic 30 s sweep-hold interval. While a
sweep hold is actively draining in-flight passes, the dispatcher pauses new
claims and recovery passes until the hold exits.

The [fencing and liveness companion](fencing-and-liveness.md) specifies row-shape
fencing, Namespace anti-starvation, per-Agent provisioning exclusion,
post-lease-expiry settling exclusion, `AsyncLocalStorage` pass state, sweep-hold
liveness and watchdog expiry, optional-wait yielding, and PostgreSQL pool
sizing.

```mermaid
---
config:
  theme: base
  htmlLabels: true
---
flowchart TB
  Queue[("<b>PostgreSQL</b><br/>Queue + fencing")]
  Dispatch["<b>Dispatcher</b><br/>Recover, sweep, claim"]
  Slots["<b>In-flight slots (1..N)</b><br/>AsyncLocalStorage passes"]
  Drivers["<b>Drivers and hooks</b>"]
  Sweeps["<b>Sweeps</b><br/>No claim"]
  Dispatch -.->|serial claim| Queue
  Dispatch -.->|dispatch| Slots
  Slots -.->|concurrent| Drivers
  Dispatch -.->|sweep hold| Sweeps
  Sweeps --> Drivers
  classDef state fill:#EDF2F7,stroke:#879AB0,color:#25364A
  classDef op fill:#EBF3F0,stroke:#7F9D93,color:#2B4038
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532
  class Queue state
  class Dispatch,Slots,Drivers op
  class Sweeps gate
```

_Proposed claim-slot architecture; dashed arrows mark proposed changes._

## Interface changes

### APIs

No changes.

### IAM

No changes.

### Database entities

No schema changes in step 2 (step 3's unresolved rollout-overlap decision may
add schema state if database-level worker fencing is chosen over `Recreate`).
Above `1`, `PostgresWorkQueue.claim` and `claimableWorkWaiting` accept optional
fencing and settling predicates; at `1`, both queries stay unchanged.

### Configuration

Adds `OCC_WORKER_CONCURRENCY` (`1`–`8`, default `1`) and
`OCC_WORKER_SWEEP_HOLD_TIMEOUT_MS` (positive timer integer, default `1800000`);
invalid values fail startup. Step 2 refuses `> 1` in `production`
(`WORKER_CONCURRENCY_UNSUPPORTED_IN_PRODUCTION`), warns in `development`
(`worker.experimental-concurrency-warning`), and withholds Helm
`worker.concurrency` until step 3 (when invalid values fail Helm rendering and
`production` requires `OCC_WORKER_LIVENESS_PATH` above `1`). Operator
prerequisite: PostgreSQL `max_connections >= 100` at `8` slots (`66` peak worker
plus `11` default API = `77` baseline connections plus headroom for Jobs,
reserved slots, and any custom `OCC_DATABASE_POOL_MAX`).

### Driver contracts

- No Driver signatures or settings change.
- **Concurrency above `1`:** Every `Driver` capability (`DriverByCapability`),
  `NativeRepositorySender` (`open`, `status`, `close`, `checkAdmissionReady`),
  `computeLifecycleHooks`, and `namespaceLifecycleHooks` may run concurrently on
  one instance for different Agents or Namespaces, including shared resources
  such as Credential Sources. Same-Agent calls stay serial until settling exits
  (including provisioning), and `namespace_target IS NOT NULL` passes never
  overlap Agent calls in that Namespace within one worker process.
- **Per-call bound above `1`:** Each Driver call must enforce its own request
  timeout or deadline, and honor `AbortSignal` where the capability contract or
  Compute operation context supplies one (calls without a signal, such as
  `IAMDriver.authorize`, rely on their own request timeout during shutdown or
  restart). The cutoff does not abort in-flight calls directly; typical healthy
  passes drain within `OCC_WORKER_SWEEP_HOLD_TIMEOUT_MS`, while unusually long
  waits or uncapped predecessor-stop chains may cross the cutoff and trigger a
  watchdog restart unless operators raise that setting. Step 3 updates Driver
  reference docs.

## Simplifications

No other OCE infrastructure is simplified; in-process slots avoid extra Pods,
distributed locks, and schema migrations. Capping at `8` instead of `4` keeps
burst headroom (`>= 2.0x` vs `>= 1.8x`) within `max_connections >= 100` while
letting operators run `4` (`19` main connections) on smaller databases. Omitting
Namespace lifecycle fencing would race because drafts are allowed during
Namespace provisioning (`packages/occ/src/agent-drafts.ts`) and
`processAgentStop`/`processAgentDeletion` ignore `namespace.status`.

## Acceptance Criteria

- **AC-1 — G3:** Existing `1`-slot suites pass (direct pass-method callers enter
  a pass store); startup tests verify invalid values, pool sizing, step-2
  `production` refusal, and `development` warning.
- **AC-2 — G1, G2:** PostgreSQL (`3` slots, 3 sibling deploys): 3 passes overlap
  in Compute, no Agent overlaps itself, all activate.
- **AC-3 — G2:** PostgreSQL (`3` slots, Namespace lifecycle + sibling deploy +
  `provisionAgent`): `namespace_target IS NOT NULL` never overlaps Agents, due
  Namespace rows pause Agent claims, provisioning never stalls deploys.
- **AC-4 — G2:** PostgreSQL (`3` slots, lease expiry + `recoverStale()`):
  settling Agents block same-Agent and `namespace_target IS NOT NULL` rows;
  settling Namespace lifecycle blocks Agents; settling cancelled provisioning
  blocks its Agent.
- **AC-5 — G2:** PostgreSQL (overlapping passes + direct accessor): pass
  evidence stays isolated; reading pass state outside `AsyncLocalStorage` throws.
- **AC-6 — G4:** PostgreSQL (`2`–`3` slots, saturated queues and sweeps).
  A newly started or restarted concurrent worker runs one maintenance sweep
  before dispatching from a queue with work already due. Under load, sweeps run
  after 30 s of monotonic elapsed time with 0 active passes, and shutdown skips
  sweeps and exits. When every slot hangs renewing leases with `onProgress` set,
  the timed wake-up starts a hold, heartbeats refresh liveness up to the cutoff,
  crossing the cutoff logs `worker.sweep-hold-timeout-warning` once and stops
  liveness refreshes (as does lease loss), and restart recovery requeues
  remaining attempts while failing claims at `maxAttempts` with `LEASE_EXPIRED`.
  Without `onProgress`, timeout logs `worker.sweep-hold-timeout-warning`, skips
  the sweep, and keeps dispatching healthy slots without re-entering holds until
  the stuck pass exits.
- **AC-7 — G1, G2:** PostgreSQL (`2` slots, optional waits + `stopLoop()`):
  waits continue with a free slot unless a sweep hold is active or a due
  `namespace_target IS NOT NULL` row waits in the asking Agent's Namespace,
  yield when full with claimable work, ignore other fenced/settling rows, and
  abort on shutdown keeping claims.
- **AC-8 — G1:** Kubernetes burst (16 Agents, 2 Namespaces x 8, Kubernetes
  Compute without OpenShell, `500m` limits vs `1`-slot baseline): `4` slots hit
  `>= 1.8x` and `8` slots hit `>= 2.0x` deploys/min with zero errors, claim
  losses, late renewals, pool timeouts, or unrecovered 429s; record sweep-hold
  count, total held time, and `recoverStale()` query volume.
- **AC-9 — G2:** Shared-state audit of bundled Drivers and worker state (keyed
  maps, `provisioningController`, Credential Source renewal, `AbortSignal`
  isolation) in `specs/plans/`, mixed-lifecycle Kubernetes run recording
  sweep-hold count and held time with zero ownership/credential/update failures,
  dispatcher-at-`1` equivalence verification against AC-1, plus step-3 Helm
  `worker.concurrency` (`1..8`), rollout-overlap resolution, and `production`
  `OCC_WORKER_LIVENESS_PATH` validation.

## Delivery and verification

1. Accept this RFC and publish a companion plan under `specs/plans/` (detailing
   test inventory, run data, and step-2 rollout checks).
2. Implement slots, fencing, settling exclusion, `OCC_WORKER_CONCURRENCY`
   (default `1`), `OCC_WORKER_SWEEP_HOLD_TIMEOUT_MS` (default `1800000`), and
   AC-1 to AC-7; refuse `> 1` in `production`, warn in `development`, withhold
   Helm `worker.concurrency`, and omit unaudited Driver reference docs.
3. Resolve both Unresolved questions and finish AC-9's audit; run AC-8 and AC-9
   in `production` mode (requiring `OCC_WORKER_LIVENESS_PATH` above `1`), add
   Helm `worker.concurrency` and Driver reference docs, verify dispatcher
   equivalence at `1` to decide serial-loop retirement, and decide the default.

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

- **Keep serial `1`-slot loop:** Caps burst throughput at 3.89–3.93 deploys/min
  on 26m CPU regardless of Pod limits.
- **Run the dispatcher at `1` immediately:** Retiring the serial loop avoids two
  run paths, but keeping the serial loop at `1` guarantees zero default-path
  drift (G3) through step 2; step 3 verifies dispatcher equivalence at `1`
  (AC-9) and decides whether to retire the serial loop.
- **N independent worker loops:** Multiplies idle and recovery queries by `N`,
  needs a claim gate that can stall liveness, and lets a hung Driver call on
  slot 0 stall sweeps.
- **Target-scoped sweep locking instead of whole-worker holds:** Avoids pausing
  unrelated slots behind a slow non-yielding pass, but couples all three sweep
  types into fencing and settling state; AC-8 and AC-9 hold metrics decide if it
  is needed later.
- **Intra-pass manifest waves ([#7724](https://github.com/openclaw/openclaw-enterprise/pull/7724)) alone:**
  Reduces per-pass manifest apply latency inside one Agent's `prepareRevision`,
  but different Agents' preparation and readiness-check passes still execute
  serially (`~197 s` cumulative `prepareMs` across 16 Agents in the baseline
  run). Claim slots overlap work across Agents and complement `#7724`.
- **Multiple worker replicas:** Breaks single-worker assumptions
  (`worker.replicaCount` max `1`,
  [OpenShell stop ordering](../../../docs/flows/openshell-managed-workload.md#stop-and-replacement-ordering)).

## Unresolved questions

Resolve both before step 3 marks `> 1` production-supported:

- **External Driver opt-in:** Should step 3 require external Drivers to opt in
  to `> 1` concurrency (via operator startup config or a capability-level
  contract rather than a registration flag), or reopen the `DriverRegistration`
  no-support-flags invariant (`packages/contracts/src/drivers/index.ts`)?
  _Owner:_ controller and Driver maintainers. _Consequence:_ omitting opt-in
  risks concurrent calls on unqualified external Drivers; requiring opt-in keeps
  them serial until configured or updated.
- **Rollout overlap:** Should Helm use `Recreate` above `1` or move fencing to
  PostgreSQL? _Owner:_ Helm and controller maintainers. _Consequence:_
  `RollingUpdate` allows two-Pod overlap (unbounded if readiness fails) and
  doubles worker connections; `Recreate` pauses rollouts; DB fencing needs
  schema or lock changes. _Binding invariant:_ in-process settling cannot cross
  Pods.

## References

- [`ControllerWorker.run`](../../../apps/controller/src/worker.ts) and
  [`PostgresWorkQueue.claim`](../../../packages/occ/src/state/postgres-work-queue.ts)
- [Compute operation context](../../../apps/controller/src/drivers/compute/operation-context.ts)
- [Namespace and Agent reconciliation](../../../docs/reference/controller/reconciliation.md)
- [Controller worker flow](../../../docs/flows/controller-worker.md)
