---
created: 2026-08-28
updated: 2026-12-08
last_updated_session: authoring-run/42c6dce0-4791-4dc4-8a73-e447d1e4e40c
---

# Controller Worker Flow

## Overview

The worker claims PostgreSQL work, rechecks authorization, calls Compute, and
saves Namespace, Agent stop/deletion, and revision results under its claim.
See the [controller reference](../reference/controller.md) and
[deployment guide](../guides/deploy.md).

## Entry Points

- Trigger: Compose or Helm starts `apps/controller/src/worker.mjs`.
  Authenticated API mutations enqueue Namespace and Agent work.
- Source: `apps/controller/src/worker-startup.ts:startWorker`,
  `apps/controller/src/worker.ts:ControllerWorker.start`, and
  `packages/occ/src/state/postgres-state.ts:operations.append`.
- Assumptions: The database holds the Installation. API and worker share its
  application role and Drivers. Production supplies trusted Installation YAML.

## Flow

```mermaid
graph TD
    subgraph Admission["HTTP API and PostgreSQL"]
        A["Authenticate and authorize the mutation"] --> B["Commit business state and work"]
    end
    subgraph Worker["Independent controller worker"]
        C["Validate startup and attach lifecycle Drivers"] --> D["Recover expired claims and claim eligible work"]
        B --> D
        D -->|claim saved| E["Reload exact resources and current IAM state"]
        E --> F{"Authorized and valid?"}
        F -->|scoped deployment| S{"Dispatch fence passes?"}
        S -->|yes| G["Invoke Compute under the claim"]
        S -->|no| H["Persist refusal; queue observation"]
        F -->|other work| G
        F -->|no| H
        G --> I{"Observed result"}
        G -->|rejected| R["Emit validated Driver diagnostic"]
    end
    subgraph Outcome["Claim-protected result and next handoff"]
        I -->|ready| J["Publish lifecycle result and complete work"]
        I -->|pending| K["Defer without spending failure budget"]
        I -->|temporary failure| L["Retry within the attempt budget"]
        R --> L
        I -->|invalid or exhausted| H
        K --> D
        L --> D
    end
```

## Execution Trace

### 1. Initialize the independent worker process

`apps/controller/src/worker-startup.ts:startWorker`,
`apps/controller/src/worker.ts:ControllerWorker.start`

`startWorker` validates settings, clears stale readiness and creates `ControllerWorker`
with an application-role pool. Development without `OCC_CONFIG_PATH` preflights
Docker. Production requires explicit configuration.

`start()` loads the Installation, validates IAM, attaches lifecycle hooks and
checks Compute support before `worker.started`. Unsupported selections abort.

`packages/occ/src/state/postgres-metrics.ts:PostgresMetricsSnapshot.collect`
reads lifecycle and backlog metrics without runtime probes. The
[metrics contract](../reference/metrics.md#shared-snapshots-and-outages) defines
connection and outage handling.

<span id="2-commit-api-admission-and-the-durable-work-record" class="anchor-alias"></span>

### 2. Save the admission decision and queue the operation

`apps/controller/src/http/agents.ts:createAgentHandlers`,
`packages/occ/src/agent-deployment-admission.ts:admitAgentDeployment`,
`packages/occ/src/state/postgres-state.ts:operations.append`

`operations.append` checks ownership, then calls `PostgresWorkQueue.enqueue`.
With audit enabled, the resource change, work, and `controller_work.queued`
commit together. The event links request and work IDs.

Agent deployment keeps the validated `deploy` request and decision with the
saved version; the API's audit event uses that decision's IAM Driver, principal,
exact Agent target and evidence even if Driver selection changes first, without
reauthorizing or relabeling. Audit
failure rolls back the version, desired runtime state and queued work; an
unknown PostgreSQL commit outcome remains unknown and is not retried.

The queue records the actor, owner and target. Revision work also records the
Agent and revision IDs; lifecycle work records the Agent and `stopped` or
`deleted` target. An idempotency key cannot change actor, owner or target. The API
returns before Compute dispatch.

For an already-deleting Agent, `packages/occ/src/agent-termination.ts:deleteAgent` leaves active
work unchanged. After terminal failure, `operations.retryFailedAgentDeletion`
checks delete permission and resets only the stopped, deleting Agent's terminal
work, keeping prior audits ([who can retry](../reference/agents.md#deletion)); a
takeover becomes the work's actor, audited as `takeover`, and the worker
reauthorizes normally.
`deleteNamespace` recovers Namespace teardown the same way via
`retryFailedNamespaceDeletion`.

### 3. Recover expired claims and claim one eligible operation

`apps/controller/src/worker.ts:ControllerWorker.run`,
`packages/occ/src/state/postgres-work-queue.ts:PostgresWorkQueue.claim`

Each pass calls `recoverStale()`. When idle and every five claims,
`withdrawHarnessExposure` sweeps one active-at-start or failed version with
five logged attempts.

`FOR UPDATE SKIP LOCKED` protects claims. PostgreSQL commits the claim before processing and attempts `controller_work.claimed` independently. Audit failure cannot stop dispatch. Attempt IDs remain unique across refunds. Lease tokens stay private.

If shutdown starts during `claim()`, the worker defers the unprocessed claim
under its lease, restoring the attempt. Audited claims record `WORKER_STOPPING`
without replacing reconciliation evidence. Lease recovery handles failed returns, interrupted processing and
capped repository cleanup claims, which may not have incremented the count.

`health()` queries work and emits `worker.health`. `HEALTH_UNAVAILABLE` consumes
no retries. [Progress probes](../reference/settings/operations.md#controller-worker-environment)
track passes and renewals.

### 4. Reload ownership and reauthorize before infrastructure effects

`apps/controller/src/worker.ts:ControllerWorker.process`,
`apps/controller/src/worker.ts:ControllerWorker.processRevision`,
`apps/controller/src/worker.ts:ControllerWorker.authorizeRevision`

Namespace work verifies the target is still `provisioning` or `deleting`.
A changed target completes as `SUPERSEDED_TARGET`. Otherwise `authorizeNamespace()`
rechecks the original actor. Provisioning enforces Namespace restrictions.
Placement into an existing Kubernetes namespace requires Installation administration.

Version work reloads its Namespace, Agent, saved version, and selected version.
`processRevision()` rejects mismatched owners, an unready Namespace, an invalid
Agent Principal, a changed Harness descriptor, or a different Compute Driver.
`authorizeRevision()` rechecks current `deploy` and, for a ServiceAccount
snapshot, `read` on that exact ServiceAccount. Before Compute effects, the worker
rechecks each managed credential's frozen Backend binding; the
[Backend-managed credential delivery flow](service-account-driver-credential-delivery.md#bind-the-source-and-deploy)
owns these checks.

For a deployment with an explicit [repository network policy](../reference/sandbox-policies.md#repository-network-policy),
including `[]`, the worker also rechecks the original actor’s `read` and `update`
on the exact SandboxPolicy and `manage_policy` on the Agent. It validates stored
execution admission through Compute. A recovered candidate with any unscoped
revision in its history fails as `REPOSITORY_POLICY_HISTORY_INCOMPATIBLE` before
this pass calls the runtime or stops a predecessor. Stop and credential withdrawal retain their
own paths.

Revocation and denial fail permanently. Selected versions enter maintenance or
finalization; older versions become superseded. During
[exclusive replacement](../reference/drivers/compute.md#production-revision-stages),
the [stop boundary](../reference/agents/planned-replacement.md) governs native access
and maintenance. Neither redeploy after explicit Stop nor a new replacement mode
reopens a stopped predecessor. Retargeting refunds the old claim. Superseded inactive
versions stop with `SUPERSEDED_STOP_YIELDED`; deploy again to recover.

Agent-stop work rechecks current exact-Agent `operate`; superseded desired state
completes without shutdown.

Agent-deletion work requires the Agent to remain `deleting` and stopped, then
rechecks the original actor's exact-Agent `delete`. It loads every owned version
and rejects ownership or Compute-Driver mismatches before teardown.

### 5. Invoke Compute while renewing the live claim

`apps/controller/src/worker.ts:ControllerWorker.observeNamespace`,
`apps/controller/src/worker.ts:ControllerWorker.observeRevision`,
`apps/controller/src/worker.ts:ControllerWorker.withClaimHeartbeat`

Namespace dispatch uses `OpenClawController.observeNamespaceLifecycle` and
`packages/occ/src/namespace-lifecycle.ts:reconcileNamespaceLifecycle` for
[ordered, claim-cancelled setup and cleanup](../reference/drivers/namespace-lifecycle.md).
Results join claim-protected audit evidence. Version dispatch can bind the Agent
before passing its snapshot to `prepareRevision`. Invalid observations fail.
Pending observations defer convergence.

`ControllerWorker.withRevisionDispatch` locks IAM configuration, the Namespace
and Agent for scoped binding, preparation and activation. PostgreSQL Read
Committed lets the worker see IAM changes committed during the lock wait. It
rechecks authority and running state, renews the claim, and starts the Driver
call. It awaits the call after releasing the locks. The Driver owns effects the
transaction cannot roll back.

For [exclusive replacement](../reference/drivers/compute.md#production-revision-stages)
(`requiresStoppedPredecessors`), `apps/controller/src/worker.ts:ControllerWorker.prepareRevision`
checks scoped authority under Read Committed before recording the stop under the
live claim. It closes credentials and stops earlier revisions, including failed
candidates, before preparation. `PREDECESSOR_STOP_YIELDED` defers stops. Failing,
superseded and stopped Work must finish them. Maintenance cannot recreate stopped
predecessors.

The worker validates Compute's startup plugin warning codes and selection keys
against the immutable version; the
[plugin startup warnings contract](../reference/drivers/compute.md#plugin-startup-warnings)
defines when warnings permit deployment.

Agent-stop dispatch validates captured versions on the current Compute and stops
the selected version first, then terminal candidates and predecessors. An active
version on another Compute fails closed. Each shutdown rechecks ownership and
stopped desired state. Partial failures retry idempotently, retaining the pointer
and workspace. Before the deadline, Gateway drains yield to due work as
`AGENT_STOP_YIELDED`, refunding the attempt.

Before shutdown or retirement, including stopped-version recovery, the worker
binds the server-owned Namespace and Agent after IAM and exact-resource checks.
Preparation and maintenance recheck `desiredRuntimeState`; a candidate that
overlaps stop is shut down instead of activated.

Agent-deletion dispatch binds the same way, rebuilding Driver-local ownership
after restart, retires every owned version, then invokes the optional Agent
credential-deletion capability. A Driver that can provision
runtime credentials but cannot delete them fails permanently before binding or
retirement. Compute retirement owns workload termination and Sandbox cleanup;
the worker invokes neither independently.

`withClaimHeartbeat()` renews before effects and every third of the lease. Lease
loss, heartbeat failure or shutdown aborts Compute. Stale tokens cannot publish.
Unanswered renewals cannot extend leases. In-flight requests can complete.
Health updates do not delay renewal. Health failure does not prove lease loss.

[Kubernetes Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
and [Docker](docker-compose-development.md) own infrastructure and Sandbox dispatch.
An active setup claim blocks teardown for that Namespace. Compute checks
deletion eligibility before participant cleanup. Unclaimed external namespaces
stay intact (`compute-unclaimed`). If Compute setup never completed for an
OCC-owned Namespace, OCC records `never-ready` and Compute deletes the backing
namespace without participant cleanup. On retry, [Strands cleanup](../../apps/controller/src/drivers/sandbox/strands-box/driver.ts)
completes after 403/404 only when the same Kubernetes client confirms the exact
backing Namespace's core-v1 `NotFound` (404). Later participants, including Compute,
still run.

On `prepareRevision` rejection, the worker requests Compute's optional validated
failure description, emits `worker.compute-prepare-failed` and retains retries.
Kubernetes reports the stage and maps reviewed classifications, status codes and messages.
An unreachable Sandbox gateway during preparation or predecessor stop defers as
`SANDBOX_GATEWAY_UNAVAILABLE` and refunds attempts until the deadline fails with
that code. Other work retains attempt budgets.

<a id="6-persist-the-result-and-finish-revision-activation" class="anchor-alias"></a>

### 6. Persist the result and finish version activation

`apps/controller/src/worker.ts:ControllerWorker.finalize`,
`apps/controller/src/worker.ts:ControllerWorker.commitRevisionTransition`,
`apps/controller/src/worker.ts:ControllerWorker.finishRevisionTransition`,
`apps/controller/src/worker.ts:ControllerWorker.completeActivatedRevision`

After claim renewal, one transaction records Namespace readiness or deletion,
lifecycle evidence, and queue completion. Provisioning can record failure.
Deletion succeeds only after cleanup completes.

With `activationOrder: beforeCommit`, Compute activates before selection.
Otherwise, production deactivates the first dedicated revision before selection.
After commit, production requires activation and development calls it when
implemented. A failed compare-and-set records an `ACTIVE_REVISION_CHANGED` retry.
The committed result tells the worker whether to activate, stop, or report.

A v5 `online-request` or v6 `request-hook-observed` hold leaves work queued until
the selected revision is ready. The worker activates it and retires its
predecessor. In a separate transaction, `completeActivatedRevision()` rechecks
the claim and selection, appends evidence, and completes work. Retries recheck
the selected revision before effects. Claim loss prevents completion.

`finalizeAgentStop()` checks the claim, Agent owner, and desired state.
It clears `activeRevisionId` only if it points to the stopped version.
A later deployment supersedes the stop even with that pointer. Version
rows and persistent runtime state remain. After commit, successful stops that were
not superseded and successful activations record
[operation durations](../reference/metrics.md#shared-snapshots-and-outages).

`finalizeAgentDeletion()` calls a restricted database function. It validates
the live claim, records success, and removes the Agent and its
[lifecycle records](../reference/controller/reconciliation.md#agent-lifecycle)
in one transaction. The application role cannot delete those records directly.

`settleAgentTeardownAttempt()` writes IAM denials and lifecycle evidence
before it settles Stop outcomes and Delete failures. A Stop that yields
defers without an attempt record.

### 7. Defer, retry, or stop and hand off the next iteration

`apps/controller/src/worker.ts:ControllerWorker.finalizeActiveRevision`,
`packages/occ/src/state/postgres-work-queue.ts:PostgresWorkQueue.defer`,
`packages/occ/src/state/postgres-work-queue.ts:PostgresWorkQueue.retry`

Pending convergence refunds the attempt. The Worker
[rechecks unready versions](../reference/agents/deployment.md#pending-deployment-progress)
and backs off otherwise.
Compute supplies `pendingReason`. Deferrals normally append `reconcile` evidence
only when the outcome or code changes. Retries consume attempts. Permanent failure, exhaustion,
deadline or `AUTHENTICATION_FAILED` ends work. See [outcomes](../reference/controller.md)
and [timing controls](../reference/settings/operations.md#controller-worker-environment).

If admission refuses the first claim before any effect, the Worker can record
`candidateNotStarted`. Otherwise `stopRefusedCandidate` stops inactive exclusive
versions and prepared shared versions with no active version. Pod waits yield.
Held failures retain diagnostics. Startup copies can require cleanup at timeout
or retry exhaustion.

After stop and retirement, the queue records `candidateStopped` unless an
earlier claim expired. That claimant could still write. For a shared successor without repository policy,
this lets an older unpublished version resume startup under current permissions.

An unfinished stop defers as `REFUSED_CANDIDATE_STOP_PENDING`, preserving the
refusal across retries, deadlines and recovered claims. Rechecks back off to five
minutes and at least four times the stop duration. Later passes retry the stop
unless superseded or the refusal lifts. If it lifts after the deadline, the stop
then publishes `CONVERGENCE_DEADLINE_EXCEEDED`.

`settleRepositoryCleanup()` defers incomplete cleanup without consuming retries.
Closing sessions keep the Driver interval; other stalled cleanup slows with age.
`ControllerWorker.run` uses `packages/occ/src/repository-withdrawal.ts:isRepositoryCleanupWork`
before revision classification. Attached/detached session cleanup and runtime
retirement share `agent_repository_cleanup` outcomes and durations, separate from
deployment/stop completion timers.

Terminal rows store `reason_code` and optional `result_data`, shaped as the
[terminal results reference](../reference/controller/reconciliation.md#terminal-results)
and [deployment status](../reference/agents.md#deployment-status) define. For
`runtimeFailure`, Compute reads cached startup results from its private status
path, including unready Harnesses without plugins, and verifies runtime
incarnation without repeating the model probe. Missing or invalid evidence
leaves the cause unspecified.

`packages/occ/src/controller-work-result.ts:validateFailureData` validates reads
and writes and rejects data for other failure reasons; the PostgreSQL constraint
enforces the persisted shape.
`PostgresWorkQueue.complete` and `PostgresWorkQueue.fail` publish only under the
live claim; [deployment status](../reference/agents.md#deployment-status) derives
`error` and `warnings` from that result. Completion needs no acknowledgment or
post-commit cleanup; maintenance cannot rewrite deployment warnings.

`getDeploymentStatus` reads the revision, Agent and work in one authorized snapshot.
Only exact-work attempts supply progress (none in memory). Cleanup checks the
revision’s retirement and session keys, not Git expiry or finite removal.

Legacy terminal rows derive `reason_code` from matching activation or terminal
reconcile audit evidence, otherwise `LEGACY_OUTCOME_UNKNOWN`, with `NULL` `result_data`.

Activation schedules maintenance at the shortest applicable Driver interval.
Each claim reauthorizes its actor. `ControllerWorker.runtimeSuccessor` blocks
repair of a serving predecessor as `SUCCESSOR_EXECUTION_ADMISSION_UNAVAILABLE`
when a scoped successor could have changed execution. A matching terminal
`candidateNotStarted` receipt permits repair unless predecessor stopping has
already begun. Without that proof, the worker does not infer that a failed
successor is harmless. Outages do not retire the serving version.

`worker.completed` reports the target, outcome, and code. On `namespace.ensure`
and `namespace.delete`, it can report a [Kubernetes access hint](../reference/drivers/kubernetes-compute.md#failure-conditions)
from the current pass, outside the Driver observation. A failed pass also reports
its bounded `reason`; the audit keeps it and any `participantCleanupSkipped` source.
Results link to claims. Repeated pending states can record `controller_work.deferred`
instead of `reconcile`. Scoped Agent deploy denials record a claim-protected
`authorization_denial` with the action, exact resource and IAM reason.
A lost claim logs `worker.pass-interrupted` during shutdown, including when
returning work. Otherwise it logs `worker.error` with `CLAIM_LOST`. On `SIGTERM` or
`SIGINT`, the worker aborts in-flight work, joins the loop, removes readiness,
closes dependencies (PostgreSQL last), and emits `worker.stopped`.

`PostgresWorkQueue.recoverStale()` atomically records exhaustion, fails a target
Namespace still provisioning toward `ready`, and appends audit evidence. A published
deployment gets one extra attempt (`ACTIVE_REVISION_RECOVERY`, keeping its active
runtime on failure). So does a deployment whose predecessor stop yielded
(`PREDECESSOR_STOP_RECOVERY`).

## Debugging and Verification

- `worker.started` names the Drivers. Ready `worker.health` confirms a work query.
- `worker.startup-error` reports startup failures. The
  [worker exec probe](../../scripts/production-healthcheck.ts) checks the
  readiness and progress markers.
- For queued work, compare API and worker database and Installation settings.
  Check `worker.completed` and `worker.error`. Check IAM for `ACTOR_REVOKED` or
  `AUTHORIZATION_DENIED`. `DEPENDENCY_UNAVAILABLE` retries within
  `OCC_WORKER_MAX_ATTEMPTS`. `CLAIM_LOST` ends publication rights.
  A [dependency deferral](../reference/controller/reconciliation.md#deferred-namespace-and-agent-convergence)
  logs `dependency` and `cause` (`unreachable`, `timeout` or `unavailable`).
  Other failures log the error class in `cause` and the HTTP `status` when present.
- `worker.compute-prepare-failed` names the failed Driver stage without the raw
  exception; match its `workId` or `revisionId` to the next `worker.completed`.
- [Version](../../tests/integration/postgres-worker-agent-revision.test.mjs),
  [revision lifecycle](../../tests/integration/postgres-worker-agent-revision-lifecycle.test.ts),
  [convergence](../../tests/integration/postgres-worker-agent-revision-convergence.test.ts),
  [credential-sources](../../tests/integration/postgres-worker-agent-revision-credential-sources.test.ts),
  [health](../../tests/integration/postgres-worker-agent-revision-health.test.mjs),
  [replacement](../../tests/integration/postgres-worker-agent-revision-replacement.test.ts),
  [refused-stop](../../tests/integration/postgres-worker-agent-revision-refused-stop.test.ts),
  [refused-wait](../../tests/integration/postgres-worker-agent-revision-refused-wait.test.ts),
  [yielded-redeploy](../../tests/integration/postgres-worker-agent-revision-yielded-redeploy.test.ts),
  [teardown](../../tests/integration/postgres-worker-agent-revision-teardown.test.ts),
  [stop](../../tests/integration/postgres-worker-agent-revision-stop.test.ts),
  [scoped dispatch](../../tests/integration/postgres-worker-agent-revision-dispatch-cases.ts),
  [claim audit](../../tests/integration/postgres-worker-audit.test.ts) and
  [stale-claim](../../tests/integration/postgres-worker-stale-claim.test.ts)
  require PostgreSQL; none proves model execution.
- [OCC API](../../tests/integration/occ-api.test.mjs) checks deploy audit attribution
  and append-failure rollback after an IAM Driver change.
- [Sandbox startup](../../tests/integration/sandbox-driver-startup.test.ts),
  [Installation configuration](../../tests/integration/sandbox-driver-installation-configuration.test.ts)
  and [IPv6 endpoints](../../tests/integration/sandbox-driver-ipv6-endpoints.test.ts)
  check startup. [k3d tests](../../tests/helpers/openshell-sandbox-workflows.mjs)
  check infrastructure.

## Related docs

- [Agent repository session preparation and durable cleanup](agent-repository-credentials.md)
- [Backend-managed credential delivery](service-account-driver-credential-delivery.md)
- [Controller settings](../reference/settings.md)
- [IAM authorization](../reference/authorization.md)
- [Production startup flow](production-startup.md)
- [Harness execution topology](harness-execution-topology.md)
- [Compute Driver contract](../reference/drivers/compute.md)
- [Sandbox Driver contract](../reference/drivers/sandbox.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-08 16:13: Classify repository cleanup metrics. (authoring-run/42c6dce0-4791-4dc4-8a73-e447d1e4e40c - 68f0a7c9894ed50cbd3931d362c4b3ac01f175a7)

- 2026-12-03 07:40: Trace shutdown during claims. (authoring-run/a37ac6ed-f765-45ee-80b4-0312be939fff - c1b01649de7a52fa9aa0d9d04cb9d23fe2391d18)
- 2026-12-03 03:36: Trace worker startup to its TypeScript module. (authoring-run/b1f14829-4d55-41c6-9c26-addc3b0468ec - 7433bfdd5e50a406c9f3d61e24c78a1e28da6005)
- 2026-12-01 08:55: Record claim ordering for Namespace setup and deletion. (authoring-run/b537699b-7b53-4ee5-8730-d322298004fc - b883c37c810f3ba5451e937add04da7a6864d441)
- 2026-11-22 23:55: Remove unrelated retry edge. (authoring-run/1addf51b-6904-4124-bfe7-9e103a974c29 - 003f7f0740756b4d685b5d737f6203a626dcd16a)
- 2026-11-22 10:47: Trace repository cleanup settlement and metrics. (authoring-run/18e09cc2-273a-4950-b512-3648f405ac27 - f31e3395fff2f025a36a31e8b7bcca31d5d45938)
- 2026-11-22 10:32: Trace revision finalization through the committed result. (authoring-run/07ab0ce1-dc1f-41fa-99cb-21af375ac8cb - ac82af3d6e61946fc2a6874eeb39363c9ba8c3f5)
- 2026-11-22 10:30: Trace shared Agent Stop and Delete settlement. (authoring-run/e04921d4-0e64-4748-963f-ea2bdbee1215 - ac82af3d6e61946fc2a6874eeb39363c9ba8c3f5)
- 2026-11-22 09:29: Trace Read Committed for scoped deployment. (authoring-run/a23751cb-afdb-4ffa-88ca-2294ad51d576 - db0227da135c6bf5e437038ec1fdbbfcc46ba548)
- 2026-11-14 10:00: Hint tenant access on delete. (fix-4929)

[Controller worker documentation history](controller-worker/history.md) preserves the older dated entries.
