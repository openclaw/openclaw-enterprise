# Controller reconciliation

The controller worker advances Namespaces from `provisioning` to `ready`,
finishes deleting empty Namespaces, stops or deletes Agents, and prepares and
activates admitted Agent revisions. It runs separately from the OpenClaw Control Plane
(OCC) HTTP API, polls durable PostgreSQL work, and calls its selected Compute
Driver. The default development Docker Compute Driver creates one Docker
network per Namespace. It rejects the Harness authentication required by the
public deployment API and cannot deploy Agents. Select Kubernetes to deploy
Agents locally; it supports embedded OpenClaw, dedicated Codex, and dedicated
native OpenClaw when a full-facet provisioning SandboxDriver is selected. Reviewed
bundled or installed Drivers can reconcile their supported operations in both
development and production. See the [deployment guide](../guides/deploy.md).

This reference owns durable reconciliation, queue states, and recovery guarantees.
The [worker flow](../flows/controller-worker.md) explains their execution through
the source; the [quickstart](../guides/quickstart.md) and deployment guide own
process startup procedures.

## Requirements

- Node.js 24 or newer and the repository's existing workspace dependencies.
- For the Docker Compute development preview, Docker Engine and `docker compose`. To deploy
  Agents locally, follow [Local Setup](../guides/quickstart.md).
- A migrated local PostgreSQL database and an API using the same application
  connection; the full Compose stack starts both. See the
  [configuration reference](settings/operations.md#local-compose-and-postgresql-configuration).
- For default PostgreSQL-backed development, the API must also use the
  filesystem Configuration Driver root. Compose mounts `occ_configuration_data`
  only into the controller at `/app/.development/configurations`.
- A bootstrapped Installation. Compose's `bootstrap` service and the Helm
  initialization Job run `scripts/bootstrap-installation.mjs` after migration
  and before the API or worker. Direct-process setups run that initializer first.
- `NODE_ENV=development` or `NODE_ENV=production` and the application-role
  `OCC_DATABASE_URL`.
- In production, the shared absolute `OCC_CONFIG_PATH` to trusted Installation
  startup YAML selecting approved IAM, Compute, and Configuration Drivers and the
  bundled Kubernetes Secret Driver.

The worker does not support process-local state. Never start it with migration or
PostgreSQL administrator credentials.

## Configuration

The worker requires its own `NODE_ENV` and `OCC_DATABASE_URL`. Production also
requires the same absolute `OCC_CONFIG_PATH` startup YAML as the API.
Development omits `OCC_CONFIG_PATH` to select the bundled Docker Compute
Driver; the default filesystem Configuration Driver is API-only and uses the
controller's `OCC_DEVELOPMENT_CONFIGURATION_ROOT`. Set `OCC_CONFIG_PATH` only to
choose another trusted Driver set explicitly. The worker resolves the singleton
Installation internally. Driver IDs,
implementations, and closed-schema settings come from the YAML; worker
environment variables can tune the poll interval, claim lease, maximum
attempts, and optional readiness-marker path. Defaults and validation are
defined in the [worker configuration reference](settings/operations.md#controller-worker-environment).

The API's listener and Better Auth settings are not worker inputs. Both
processes must use the same migrated PostgreSQL database.

## Startup and readiness contract

Both processes resolve the persisted singleton Installation internally. Their
YAML selects approved IAM, Compute, and Configuration Drivers and the bundled
Kubernetes Secret Driver. Reviewed bundled and installed implementations are
available according to the [Driver selection reference](drivers/selection.md#supported-selections).
Driver-owned closed schemas are validated before construction;
missing files, unknown fields, unavailable implementations, or plaintext
credentials fail closed. See the [Configuration guide](configuration.md).

The API additionally requires `OCC_AUTH_SECRET` and `OCC_AUTH_BASE_URL`.
User sessions authenticate controller API callers; ordinary
exact-resource IAM permissions and Restrictions still authorize every
operation. Operators must expose the API only through an internal `ClusterIP`
Service and enforce default-deny ingress with explicitly approved namespace and
Pod selectors.

Before serving requests or claiming work, both processes verify the existing
Installation and persisted IAM state. When the bundled Kubernetes Compute
Driver is selected, they also verify explicit Kubernetes credentials, TLS
trust, and exact Kubernetes Namespace access. The bundled Kubernetes
Configuration Driver validates its authentication settings at startup but
checks tenant ConfigMap access only when its first CRUD request runs; a
driver-managed provisioning Namespace can return `503` until its tenant
namespace and API RoleBinding exist. Explicitly selected external Namespaces
instead reject Configuration creation with `409` until ready. AgentRevisions
retain their selected Compute identity and immutable
Configuration snapshot and explicit Harness execution mode. Production worker
claim, stale-claim recovery, and backlog queries include Namespace and both
approved AgentRevision pairs: `dedicated` Codex and `embedded` OpenClaw. Each
Agent-owned gateway serves only its own selected version; unsupported
Harness/mode combinations and external ingress remain unavailable.

## Reconciliation lifecycle

Namespace creation and deletion queue infrastructure work. Agent stop and
deletion queue exact-Agent lifecycle work. Agent deployment queues an immutable
version; the worker prepares it, activates its route, and retires its
predecessor. Kubernetes uses a single-replica gateway with `Recreate`, so
replacement can interrupt serving. For embedded OpenClaw, the predecessor can
stop before the replacement passes authentication and readiness. Read
[Namespace and Agent reconciliation](controller/reconciliation.md) for lifecycle,
queue states, authorization, and recovery.

## Observability

Optional [OCC metrics](metrics.md) expose request, reconciliation, Agent inventory,
and process measurements through separate private API/worker listeners. Metrics
remain active independently of log level.

Use the [observability guide](../guides/observability.md) to set log levels,
configure export, and verify delivery. The API and worker share the OCC Pino
logger. The API disables Fastify's default request logging and emits one
sanitized `http.completed` record per response with the generated
request ID, method, route template, status, and duration. Unexpected internal
failures add `http.unexpected_error` with an error code that passes the log filter.

The worker emits fixed operational event classes through the same logger:

- `worker.started`: confirms the selected Compute Driver and optional
  SandboxDriver.
- `worker.health`: reports readiness and pending work count at debug level.
  A failed check logs code `HEALTH_UNAVAILABLE` with `dependency`, the failed
  step (`work-queue`, `repository-credential-broker` or `readiness-report`), and
  `cause`, the error class. The first check after start logs it as
  `worker.health-warning`, because a sidecar can still be starting; every later
  failure logs `worker.error`.
- `worker.completed`: includes `namespaceId`, work identity, attempt, outcome
  and a stable result code; for an Agent stop, deletion or credential-source
  withdrawal, an exhausted retry is `outcome: permanent` while `result` stays
  the Driver's classification; AgentRevision operations also include `agentId` and
  `revisionId`. A failed or deferred version pass adds `cause`: the error class,
  or for a transient dependency its closed failure code, with `dependency` naming
  the dependency. An HTTP failure adds `status`, and the Kubernetes Status `reason`
  when its cause keeps one, such as `403` and `Forbidden` for a refused Secret
  write. When a bundled Compute Driver's cleanup after the failed preparation or
  activation failed too, the pass adds `cleanupCause`, the first cleanup failure's
  class. A version pass that loses the race for the Agent's selected version logs
  outcome `retry` with code `ACTIVE_REVISION_CHANGED`; the work fails once its
  attempts are exhausted.
  A pass that could not stop a refused candidate stays pending with code
  `REFUSED_CANDIDATE_STOP_PENDING` and adds `refusal`, the refusal's code
  (`CONVERGENCE_DEADLINE_EXCEEDED` once a lifted refusal outlived the deadline),
  until the stop succeeds. A stopped Agent's stop or version pass whose Gateway drain
  yielded to other work stays pending with `AGENT_STOP_YIELDED` and runs again after it;
  a deployment whose dedicated predecessor's drain yielded stays pending with
  `PREDECESSOR_STOP_YIELDED`. Such a deployment that then fails (with the full wait), is
  superseded or ends stopped first finishes that stop. A failed or superseded one adds
  `predecessorStop`, the stop's `cause`, if it still fails; a stopped one retries it.
  A superseded, inactive dedicated version whose own stop's drain yielded stays pending
  with `SUPERSEDED_STOP_YIELDED` until a later pass finishes that stop.
  Only the work's first yield, then at most one a minute, is logged; these lines and
  the work's next other line add `stopYields`, the yields this worker counted for it.
  A provisioning plan that the Compute Driver refuses for a reason the caller cannot
  fix adds that `reason`. A failed Namespace pass, ensure or delete, adds a `reason`
  when the Compute Driver or a participant composition hook supplies one: at most 256
  printable characters that never carry another tenant's values. These fields stay in
  the local log; the Collector exports only the result code. Each deployment pass adds
  worker wall-clock milliseconds:
  `durationMs` for the pass, `deployPasses` and summed Compute `prepareMs` so
  far, `readinessWaitMs` from the first unready observation to the first ready
  one (or to now while pending), `activationMs` from the ready observation to
  completion, and `elapsedMs` since admission. Totals cover the passes this
  worker process ran. A restart resets them. Maintenance, cleanup, and stop
  work carry no deployment timing.

  For Kubernetes channel egress, `channelPrepareMs` measures channel preparation
  in this pass. It includes `channelWaitInstalledMs`, the time spent checking that
  the expected Envoy configuration is installed across the egress fleet, including
  validation and polling. Both durations use a monotonic clock and sum repeated
  calls within the pass, including calls that fail. A step that did not run has no
  field. Do not add these durations together or add them to `prepareMs`.

  During a dedicated Kubernetes replacement, `predecessorHarnessStopMs`
  measures the Worker’s call to `harness.stop` for the active predecessor.
  The timer starts after the old Gateway Pods are gone. A successful return
  records the duration, including any cleanup inside that call. Later removal
  of staged credentials and channel retirement are outside the timer. This
  interval is part of `prepareMs`. Paths that skip the call omit the field.

  On a replacement, `predecessorStoppingAtMs` gives the Unix time in milliseconds
  when the database first recorded the old revision entering the
  [stopping phase](agents/planned-replacement.md#common-stop-boundary). The Worker
  logs it after observing a successful transaction for that pair of revisions.
  If another deployment takes over the same stop, it reports the original time.
  A first deployment omits the field. A restart or an evicted timing record can
  also leave it absent until the Worker observes the stop again. Use independent
  probes to measure downtime. The workload may still be running at this timestamp.

- `worker.error`: reports `CLAIM_LOST` or `WORKER_UNAVAILABLE` without exposing
  credentials. A deployment pass that cannot read its stored refusal adds the work
  identity and `cause`, then leaves its claim to lease recovery. An unreadable
  Namespace, Agent or candidate revision row cannot recover by itself, so that pass stays an
  ordinary retry that the attempt limit ends. A claim lost around
  an external effect adds the work identity and `cause`: `CLAIM_RENEWAL_REFUSED`,
  `CLAIM_RENEWAL_LATE`, `CLAIM_RENEWAL_FAILED`, or `CLAIM_LEASE_LAPSED` (no renewal
  was confirmed within the lease). The repository
  credential codes `OPENSHELL_GIT_RECONCILIATION_REQUIRED` and
  `PREPARED_GITHUB_RECOVERY_REQUIRED` add a `reason` class and the affected
  Namespace, revision and `repositoryRef` (see
  [Git through OpenShell](repository-credentials/protected-openshell-git.md#route-state-restarts-and-recovery)).
- `worker.claim-renewal-warning`: a lease renewal that succeeded but answered after
  the lease could have run out, at warn level with the work identity, code
  `CLAIM_RENEWAL_LATE` and the renewal's `durationMs`. The worker stops that work,
  because another worker may already own it.
- `worker.pass-interrupted`: a graceful shutdown aborted the pass in flight, at
  info level with `cause` `WorkerStopping`; another worker resumes the work once
  its lease expires, unless that was its last attempt (`LEASE_EXPIRED`).
- `worker.repository-cleanup-warning`: a repository cleanup that another
  pass cannot settle, at warn level, once per work item and `cause`. `cause` is
  `REPOSITORY_ATTEMPT_INVALIDATED` or the cleanup error code (for example
  `COMPUTE_DRIVER_MISMATCH`).
- `worker.stopped`: confirms graceful shutdown.

Bootstrap and migration scripts use the same level and write machine-protocol
success records to stdout. Their structured failure diagnostics go to stderr.
Startup failures write `startup-error`, `worker.startup-error`,
`installation.bootstrap-failed`, or `migration.failed` and exit before serving
or processing work. Log sanitization keeps only reviewed fields and up to 32 configuration diagnostics, and drops
credentials, provider payloads, request objects, and unbounded error values. The
worker does not expose an HTTP health endpoint. Driver startup schema or semantic
refusals emit `DRIVER_CONFIGURATION_INVALID` with `details`: schema-owned
JSON Pointer paths, codes, and safe messages. This includes invalid StorageClass
names and runtime image settings. Submitted values and exception text are omitted.
A prepared repository App key that cannot sign stops the worker with
`PREPARED_GITHUB_APP_KEY_INVALID` and a fixed `reason`.

## Failures and diagnostics

- **Namespace stays `provisioning`:** Start the separate worker, verify both
  processes use the same database, and inspect `worker.health` and
  `worker.completed` output.
- **Docker Namespace does not become ready:** Confirm Docker Engine access from
  the worker and inspect the per-Namespace Docker network labels. Docker Agent
  container tooling is for contributor verification; it cannot deploy through
  the public API. Use [Docker Compute Driver troubleshooting](drivers/docker-compute.md#troubleshooting).
- **Configuration creation returns `503`:** For the Kubernetes Configuration Driver, check the
  [tenant namespace and API RoleBinding](#startup-and-readiness-contract). For the filesystem
  Driver in Compose development, confirm the API has `OCC_DEVELOPMENT_CONFIGURATION_ROOT` set
  and can write to the `/app/.development/configurations` mount backed by
  `occ_configuration_data`.
- **AgentRevision does not activate:** Confirm its Namespace is `ready`, the
  original actor retains exact-Agent `deploy` permission and `read` on any
  account in its immutable version, and its pinned Harness descriptor and
  Compute implementation match the worker.
- **Kubernetes Namespace or Agent workload does not become ready:** Confirm
  the API and worker selected the same configured driver and the worker uses
  the bootstrapped singleton Installation; check explicit cluster authentication,
  externally provisioned tenant-local RBAC, enforced NetworkPolicies, image
  availability, and gateway EndpointSlices. See the
  [Kubernetes Compute Driver guide](drivers/kubernetes-compute.md).
- **Installation is not bootstrapped:** Confirm the Compose `bootstrap` service
  or Helm initialization Job succeeded against the API/worker database. For
  direct-process setup, run `scripts/bootstrap-installation.mjs` with the selected
  environment's protected output settings before starting either process.
  Resolve [failed initialization](../guides/deploy/service-keys.md#recover-an-incomplete-bootstrap)
  manually before another attempt; bootstrap does not clean up or retry.
- **Startup YAML is missing or rejected:** Set production `OCC_CONFIG_PATH` to
  the same absolute, readable file for API and worker. Remove unknown Driver
  fields and plaintext credentials; verify all selected Driver
  implementations and exact Kubernetes access.
- **`KUBERNETES_API_UNAVAILABLE` at startup:** The Compute preflight got no
  answer from the Kubernetes API server in the event's `host` and `port`.
  Confirm the server is running and that the API and worker can resolve and
  reach the reported address. The chart permits their outbound connections.
- **`AUTH_SECRET_INVALID` or `AUTH_BASE_URL_INVALID` at startup:** The API
  and initialization Job require an auth secret of at least 32 characters,
  an HTTPS Console origin, and an Agent DNS domain. The two hosts must share
  a non-public DNS suffix. IP-based origins and the removed cookie-domain
  settings are rejected. See [shared browser sessions](authentication.md#native-admin-shared-sessions).
- **`GATEWAY_API_KEY_UNAVAILABLE` at startup:** The API refuses an
  `OCC_GATEWAY_API_KEY_PATH` that is blank or not absolute, and a key file that
  is missing, not a regular file, over 4 KiB, or not printable ASCII without
  spaces (a trailing newline counts). Native admin without the path reports
  this code too. Helm mounts the file from `gatewayRouting.apiKeySecretName`;
  see [gateway routing](gateway-routing.md#service-key-and-native-identity).
- **`WORKER_HEALTH_CONFIGURATION_INVALID` at startup:** The worker refuses an
  incomplete `OCC_WORKER_HEALTH_HOST`/`OCC_WORKER_HEALTH_PORT` pair, a port that
  collides with `OCC_METRICS_PORT`, an address or port it cannot bind, a non-loopback address in development, or a
  wildcard/loopback address in production.
- **`WORKER_READINESS_PATH_INVALID` or `WORKER_LIVENESS_PATH_INVALID` at startup:**
  The worker refuses an `OCC_WORKER_READINESS_PATH` or `OCC_WORKER_LIVENESS_PATH`
  that is relative, names a directory, or cannot be written.
- **`EXTERNAL_SIGN_IN_NATIVE_ADMIN_UNSUPPORTED` at startup:** Google does not support
  native access. OIDC supports shared cookies or the
  [host-only exchange](agent-native-admin.md#host-only-session-exchange).
- **Configuration operations fail:** Verify exact Namespace or Configuration
  authorization, tenant-local ConfigMap CRUD, and a native JSON configuration
  document;
  see [Configuration troubleshooting](configuration.md#failure-semantics-and-limitations).
- **`A valid PostgreSQL connection URL must be explicitly configured.`:** Set
  `OCC_DATABASE_URL` to the migrated application's `postgresql:` connection.
- **Worker mode is rejected:** Set `NODE_ENV=development` or
  `NODE_ENV=production` explicitly. Production additionally requires valid
  trusted startup YAML selecting approved Drivers, including the bundled
  Kubernetes Secret Driver.
- **`AUTHORIZATION_DENIED` or `ACTOR_REVOKED`:** Inspect the initiating actor's
  current role, binding, exact-Namespace Restrictions, and `read` permission on
  any service account captured in the immutable version; see [IAM](authorization.md).
- **`CLAIM_LOST`:** The worker lost its claim or could not confirm renewal in time. The stale
  attempt cannot publish lifecycle state. Check subsequent worker events for recovery. Verify
  the outcome of any external operation already in progress.

## Related

- [API operations, authentication, and permission reference](api.md)
- [Namespace lifecycle and deletion](namespaces.md)
- [Agent Configuration, versions, and deployment](agents.md)
- [Native service accounts and account authorization](service-accounts.md)
- [Controller and PostgreSQL configuration](settings.md)
- [Docker Compute Driver and Compose development](drivers/docker-compute.md)
- [Namespace Configuration and Kubernetes ConfigMaps](configuration.md)
- [Kubernetes Compute Driver and local-cluster verification](drivers/kubernetes-compute.md)
- [Identity and access management](authorization.md)
- [Platform architecture](../design.md)
