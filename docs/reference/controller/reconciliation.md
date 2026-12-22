# Namespace and Agent reconciliation

The [controller worker](../controller.md) reconciles durable Namespace and AgentRevision operations. This reference defines lifecycle transitions, queue ownership, retries, and recovery.

## Namespace lifecycle

Creating a Namespace saves `provisioning` and queues its provisioning operation
in the same transaction. An Installation administrator can also specify
`existingNamespace` to persist the exact existing Kubernetes namespace before
provisioning starts. Before acting, the worker reloads current IAM policy,
reauthorizes the original actor, and confirms the operation still belongs to
its exact Namespace. External selection additionally requires Installation
`administer` authorization at admission and immediately before adoption. The
worker asks the Compute Driver to ensure backing infrastructure and sets `ready`
once it is ready; selecting an existing namespace never requires stopping the
shared worker.

Deleting an empty Namespace saves `deleting` and queues a distinct teardown
operation. The worker rechecks the original actor's permission, asks the same
Compute Driver to delete the Namespace and its owned Agent gateways, and records
a tombstone after Namespace deletion. Tombstoned Namespaces disappear from public reads.
A failed delete pass reports its bounded `reason` on `worker.completed` and in
the lifecycle audit, beside any participant-cleanup skip source. A Namespace
recorded as never having run participants skips participant cleanup;
participants that ran, or unknown history, keep it
([deletion semantics](../namespaces.md#deletion-and-tombstones)).

Selected non-Compute Drivers may run hooks after Namespace infrastructure
readiness, before workload start, before workload retirement, and before
Namespace removal. Compute owns every transition; revocation failures block
teardown, and launch values are restricted to `opaque-` placeholders. See
[ComputeDriver lifecycle hooks](../drivers/compute.md#optional-selected-driver-hooks).

Backing infrastructure behavior is defined by the selected
[Docker](../drivers/docker-compute.md) or [Kubernetes](../drivers/kubernetes-compute.md)
Compute implementation. A successful
queue transition does not itself establish enforcement of cluster admission,
NetworkPolicy, or a SandboxDriver facet; those guarantees require the selected
implementation and its documented infrastructure.

## Agent lifecycle

Stopping an Agent sets its desired runtime state to `stopped` and queues an
exact-Agent `stopped` target. The worker reauthorizes the original actor, stops
the selected version, and clears `activeRevisionId` only if it still identifies
that version. Version history, credentials, and persistent state remain; a
later deployment starts a new version.

Deleting an Agent sets its lifecycle status to `deleting`, sets desired runtime
state to `stopped`, and queues an exact-Agent `deleted` target. Synchronous Agent
mutations reject this state. The worker reauthorizes `delete`, retires every
version, and removes runtime credentials before a claim-protected database
finalizer removes the Agent, Agent revisions, service principal, API keys, exact IAM
references, and Agent work rows. The function records durable success evidence;
an expired claim or failed external cleanup leaves the rows intact for safe
retry. Deleting the Agent leaves its Namespace Configurations and Credential Sources intact.

## AgentRevision lifecycle

OCC reads the selected Configuration. The Sandbox Driver can transform a copy
before validation. Each [revision](../agents/deployment.md#versions-and-deployment)
records the Configuration ID and generation, the admitted copy, its credential
bindings, the Harness and version, the execution mode and the selected Drivers.
OCC checks [development mode](../agents/deployment.md#development-mode) for
this deployment and saves the choice. It authorizes the Configuration and
Sources before queuing the operation in the same transaction. PostgreSQL
enforces the revision structure. Later draft edits cannot change it.

Before launch or recovery, the Worker checks the saved revision against the
current placement and IAM policy. It reauthorizes the deployer for the Agent
and Configuration. Both the deployer and the Agent service principal need
`operate` on each bound Source. The Worker checks the Source owner, Namespace
readiness, Agent identity, Harness version, execution mode and Compute Driver.
If IAM revokes access, the Worker refuses activation with
`AUTHORIZATION_DENIED` and records the denial in the audit log.
See [Harness credential delivery](../../flows/native-service-account-credential-delivery.md)
for the checks on each recipient.

Dedicated Codex prepares the workload for its
version before the Agent Service selects it. Embedded OpenClaw replaces and
checks the shared Agent gateway during activation. The worker records the exact
selected version, activates the Kubernetes route when applicable, and retires the
prior version. Its live claim remains unfinished until it atomically records
one attributable activation audit and completes the durable operation.
Recovery for an already selected version repeats route activation and predecessor retirement
before that audit and finalization. Kubernetes dedicated replacement stops all
earlier runtimes before preparing the candidate and reuses the Harness-only RWO
claim. Each stop removes that runtime's managed credential delivery. This
interrupts serving, including the gateway; a failed candidate needs retry or a
new version, not automatic rollback. Compute can first refuse a
candidate that the retained workload cannot accept. The selected version
keeps running. A candidate the worker refuses,
for example after revoked authority, is stopped before its failure is recorded,
so it never serves in place of the stopped selected version. See the
[exclusive replacement contract](../drivers/compute.md#production-revision-stages).
Pod termination does not fence independent processes during node partitions or
manual replacement.
See the
[Harness execution topology flow](../../flows/harness-execution-topology.md) for the
full placement, runtime, and recovery sequence.

A recovered older operation never replaces a newer selected version: the worker
marks it superseded without preparing it. An older candidate also ends
superseded once the newest version, on the same Compute and without repository
credentials, failed with a held runtime failure: the worker keeps that runtime, so
the older one cannot become ready. A superseded exclusive candidate finishes its
yielded predecessor stops, then stops its own runtime, which a newer version may
never stop. The failure of a version with repository credentials queues
retirement of its runtime, so the older one keeps waiting.
A stop or deletion owns the versions admitted before it was requested. PostgreSQL
stamps both times on its own clock, so controller clock skew cannot exempt a
running version.
Sibling Agents have independent
queue lanes, while versions for the same Agent serialize. The default
PostgreSQL-backed development Compute Driver provisions Docker Namespace resources
but rejects harness bindings for Agent deployment; manual
host-process debugging also needs PostgreSQL for a durable worker path. The explicitly selected
Kubernetes driver creates a hardened Deployment and dedicated Kubernetes
ServiceAccount for the version's existing Agent ServicePrincipal. Its
audience-scoped projected token is required in production but does not
implement ServicePrincipal token verification or exchange. The dedicated Codex
Agent Service does not select a replacement workload until it is ready and the
version is selected; embedded OpenClaw reuses and replaces its existing gateway.
Selected SandboxDriver facets are pinned at admission and enforced by the
selected Driver. See the [SandboxDriver contract](../drivers/sandbox.md) for
provider-specific preparation and failure boundaries.

## Controller queue states

Every controller operation persists in PostgreSQL and moves through the
following states:

```mermaid
stateDiagram-v2
    [*] --> queued: Namespace or Agent operation committed
    queued --> claimed: Worker acquires claim and lease
    claimed --> claimed: Heartbeat renews lease
    claimed --> succeeded: Effect and lifecycle update commit
    claimed --> queued: Pending convergence, retryable failure, or expired lease
    claimed --> failed_permanent: Access denied or attempts exhausted
    queued --> failed_permanent: Recovery finds attempts exhausted
    succeeded --> [*]
    failed_permanent --> [*]
```

- **`queued`:** The operation is durable and awaiting an eligible worker. New
  work becomes available immediately; retries wait until their persisted
  backoff expires. Both development and production workers process Namespace
  operations and admitted AgentRevisions through the selected bundled or
  installed Compute Driver. The bundled Kubernetes Driver supports embedded
  OpenClaw and dedicated Codex in both modes.
- **`claimed`:** One worker owns a time-limited claim and increments the attempt
  count. It checks current authorization, calls the appropriate Compute Driver
  method, renews its lease before each effect, and keeps renewing while it runs.
  Consecutive short effects must not starve renewal. Only the current claim
  token can publish lifecycle state, audit evidence, or completion.
- **`succeeded`:** The exact Namespace or Agent operation completed
  successfully. Namespace transitions finalize with their audit; an Agent
  version is selected and its route is enabled before the worker commits its
  activation audit and queue completion together. These terminal records remain
  available for idempotency. Successful Agent deletion instead removes its work
  rows after recording lifecycle evidence because the owner no longer exists.
- **`failed_permanent`:** Processing stopped because authorization failed, an
  unrecoverable error occurred, or the retry limit was exhausted. The failure
  is audited, and the terminal operation is never retried automatically.
  The initiating caller can explicitly [retry Agent deletion](../agents.md#deletion)
  or [Namespace deletion](../namespaces.md#failure-semantics-and-limitations).

### Terminal results

Terminal work stores its overall outcome in `reasonCode` and optional structured
success or failure details in `resultData` (the PostgreSQL `result_data` column).
Successful activation keeps `REVISION_ACTIVATED` or `REVISION_ALREADY_ACTIVE`
even when `resultData.warnings` contains different plugin failure codes.
Convergence deadline failures store their allowed `timeoutMs` in the same field.
Queued and claimed work have no result data.

Warnings contain only an allowed code and an admitted plugin ID. The
[deployment status API](../agents.md#deployment-status) derives `error` and
`warnings` from this saved outcome; a successful deployment with plugin warnings
still returns `error: null`. Only the current live claim can publish the result.

### Deferred Namespace and Agent convergence

The worker defers a Namespace or AgentRevision operation when its Compute Driver
successfully observes infrastructure that is not ready yet and reports no
operational failure. Examples include waiting for an operator-provisioned
tenant RoleBinding, Agent image startup, a ready gateway Pod or EndpointSlice,
or completion of Kubernetes Namespace deletion.

`defer()` is a transition, not an additional queue state. It returns the work
to `queued`, releases its claim, schedules backoff up to five minutes, records audit
evidence, and restores the attempt consumed when the work was claimed. The
worker can observe ordinary convergence repeatedly without exhausting its
failure budget.

Actual dependency failures instead use `retry()`, which also returns work to
`queued` but retains the consumed attempt. Once `OCC_WORKER_MAX_ATTEMPTS` is
exhausted, the operation becomes `failed_permanent`. A Compute or Sandbox dependency
failure that clears without a change to the version is deferred like
convergence instead: the Agent Gateway route refusing or dropping the worker's
connection while it converges (`AGENT_GATEWAY_UNAVAILABLE`), a Kubernetes API
request that timed out, never reached the API server, or got 429 or 5xx
(`KUBERNETES_API_UNAVAILABLE`), an OpenShell gateway refusing new requests at
its durable request admission limit (`SANDBOX_ADMISSION_LIMIT_REACHED`), or not
answering while it is down or restarting (`SANDBOX_GATEWAY_UNAVAILABLE`: no
connection, a dropped one, or a Harness status read left unanswered; an
`UNAVAILABLE` the gateway itself sends spends the attempt budget). Each such
pass records that code, and `worker.completed` names the `dependency` and its
`cause`. If the dependency is still failing at the convergence deadline, the
deployment fails with that code rather than `CONVERGENCE_DEADLINE_EXCEEDED`.
When a bundled Compute Driver's cleanup after a failed preparation or activation
fails too, the pass is decided by the preparation's or activation's own failure,
and `worker.completed` adds `cleanupCause`.

Pending Namespace convergence and Agent deployment share
`OCC_WORKER_CONVERGENCE_TIMEOUT_MS` (default: 15 minutes), measured from
operation creation on PostgreSQL's clock. Queue time counts; starting or
restarting the worker does not reset it. Have the worker ready before submitting
deployment work. After the limit, a deployment's first pending result can fail
with `CONVERGENCE_DEADLINE_EXCEEDED`.

For an intentional longer wait, configure the worker timeout before resuming
(`worker.convergenceTimeoutMs` in Helm). It must cover the operation's total age
plus remaining convergence time. The setting applies across that worker's
Namespace and Agent deployment work and live SandboxPolicy applications.
Extending it can delay `SANDBOX_POLICY_UNCONFIRMED`; the provider may already
have applied the policy. Follow [SandboxPolicy recovery](../sandbox-policies.md#desired-and-applied-versions)
for an unconfirmed outcome. The setting cannot reopen terminal operations.
Restore the normal limit after affected work finishes.

If the runtime reports a startup authentication failure, deployment ends early with
`RUNTIME_AUTHENTICATION_FAILED`. If the startup model probe runs out of CPU at
its limit, deployment ends with `RUNTIME_CPU_STARVED`. Other failures that need a new
version fail it early too: `RUNTIME_MODEL_PROBE_TIMEOUT`,
`RUNTIME_MODEL_PROBE_FAILED`, `RUNTIME_LOGIN_FAILED`, `RUNTIME_STARTUP_FAILED`,
`RUNTIME_STATE_LOCK_UNVERIFIED`, and a workspace setup refusal (`WORKSPACE_SETUP_REFUSED`). A dedicated gateway that refuses its own in-Pod CLI as
unauthorized fails activation at once with `AGENT_GATEWAY_UNAUTHORIZED`, and a `403` on a
private Secret write fails preparation or activation at once with
[`KUBERNETES_SECRET_WRITE_FORBIDDEN`](../../guides/operate/troubleshooting.md#a-deployment-fails-because-kubernetes-refused-a-secret).
A new version's immutable ConfigMap that differs from what Compute renders for it
fails preparation or activation at once with
[`REVISION_SNAPSHOT_CONFLICT`](../../guides/topics/agent-troubleshoot.md#deployment-is-blocked-or-has-no-selected-version).
A saved version whose
[Gateway tool, skill, or agents setting](../drivers/compute-admission.md#gateway-tools-and-skills)
Compute cannot apply fails preparation or activation at once with
[`INVALID_GATEWAY_CONFIGURATION`](../../guides/topics/agent-troubleshoot.md#deployment-is-blocked-or-has-no-selected-version)
after any unpublished candidate cleanup, without retrying; for a historical
dedicated replacement, the worker may already have stopped the previous workload
and does not restore it, while periodic maintenance keeps a running version's
chain.
A Sandbox Driver that cannot run
the version fails it on the first attempt with its
[closed code](../drivers/sandbox.md), such as
`SANDBOX_SECRET_ENVIRONMENT_UNSUPPORTED`, and two credential sources that share
a placeholder variable fail it the same way with
`CREDENTIAL_SOURCE_ENVIRONMENT_CONFLICT`. Dispatch also fails it at once when
the Harness credential source was withdrawn from the version
(`CREDENTIAL_WITHDRAWN`), when the Harness authentication Secret or source, or a
listed credential source, is missing or changed since admission
(`HARNESS_AUTH_SOURCE_UNAVAILABLE`, `CREDENTIAL_SOURCE_UNAVAILABLE`), when the
selected credential delivery owner no longer matches the revision
(`CREDENTIAL_SOURCE_UNAVAILABLE`), or when the selected Secret Driver does not
match (`SECRET_DRIVER_MISMATCH`). A version pinned to a Compute Driver the
controller no longer selects, or to a Harness version it no longer approves,
fails with `COMPUTE_DRIVER_MISMATCH` or `HARNESS_DESCRIPTOR_MISMATCH`. Each status message names the fix. See the
[worker configuration reference](../settings/operations.md#controller-worker-environment) for
defaults and supported overrides.

Terminal credential preparation also fails at once through
[`ComputePreparationFailedError`](../drivers/compute.md#core-lifecycle-operations).
The worker saves failure and cleanup for that Agent revision in one transaction. Cleanup
continues after worker restart and does not reopen the failed deployment. The
selected Compute Driver owns the external failure condition and resource cleanup.
It may supply preparation evidence within the public type's field and item limits;
OCC validates and persists it before deleting resources. Deployment status exposes
cleanup separately and retains failure evidence after cleanup and restart.

Replacement behavior depends on the Harness. Dedicated Codex prepares the
workload for its version before the worker switches the Agent Service, but the
shared single-replica gateway can still interrupt serving during its rollout.
Embedded OpenClaw replaces that shared gateway using Kubernetes `Recreate`: the
predecessor can stop before the replacement passes startup authentication and
readiness. A failed embedded rollout can interrupt serving; the worker retries
according to its queue policy but does not guarantee that the predecessor stays
available or restore it automatically.

If a worker exits or stops renewing its lease, stale-claim recovery either
requeues the operation or marks it `failed_permanent` after its final attempt.
Recovery can also terminalize an already queued operation whose attempts are
exhausted. When that work targets Namespace creation, recovery changes a still
`provisioning` Namespace to `failed` in the same atomic statement as the terminal
work state and audit evidence. Retryable recovery leaves it `provisioning`;
Agent work, Namespace deletion work, and Namespaces already past provisioning
do not change Namespace status through this recovery path.

## Authorization, retries, and scope

- Namespace provisioning and deletion remain the only Namespace infrastructure
  operations; Agent lifecycle and AgentRevision work use the same Compute Driver.
- PostgreSQL accepts only Namespace lifecycle, exact-Agent lifecycle, or fully
  owned AgentRevision work and rejects malformed queue shapes.
- Creating or updating Agent metadata does not enqueue infrastructure work.
- Every admitted AgentRevision is created through the canonical deployment
  path with pinned Harness and Compute metadata, then processed asynchronously.
- Work is isolated by `namespaceId`. Namespace lifecycle operations serialize
  per Namespace, while the underlying queue preserves independent Agent lanes.
- Current IAM policy is reloaded before each effect. Denial can require
  Compute to stop a serving candidate before permanent failure. Temporary
  dependency failures retry.
- Expiring claim leases recover interrupted work. A stale worker cannot commit
  Namespace changes, version activation, audit evidence, or completion after
  losing its claim.
