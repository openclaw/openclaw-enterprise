---
created: 2026-08-25
updated: "2026-12-27"
last_updated_session: "authoring-run/0ae221a9-dfbb-42d5-8906-58ba79d5addd"
---

# Production Startup Flow

## Overview

After the private API and Worker start, check `/installation` with the service key.

## Entry Points

- Trigger: Precreate the bootstrap credential Secret, then run
  `occ installation install` with explicit target, local chart, values and receipt.
- Source: `scripts/lib/bootstrap-credentials.ts:bootstrapCredentials`,
  `deploy/helm/openclaw-enterprise/templates/jobs.yaml:8`, and
  `apps/controller/src/composition/production.ts:28`.
- Assumptions: Explicit kubeconfig/context, enforcing NetworkPolicies, external
  PostgreSQL, approved immutable images, protected operator files, fresh
  bootstrap credential Secret, exact API/client selectors, `/32` egress hosts,
  reviewed control-plane node labels, and an approved private OCC URL.

## Flow

First install requires [empty OCE history](../reference/settings/operations.md#migration-history).

```mermaid
graph TD
    subgraph Operator["Operator-owned preparation"]
        A["Prepare values, Installation YAML and private credential files"]
        A --> B["Create namespace and Secrets; check prerequisites"]
        B --> RC["Snapshot inputs and sync intent"]
        RC --> RN{"Receipt notice write failed?"}
        RN -->|Yes| RF["Preserve intent; stop before dispatch"]
        RN -->|No| RD["Sync dispatch marker"]
    end
    subgraph Argo["Direct Argo CD experiment"]
        B --> AR{"Full sync phase"}
        AR -->|Bootstrap once| AJ["Retain the fresh initialization Job"]
        AJ -->|Startup, migration and bootstrap succeed| AW["Roll out API and worker"]
        AR -->|Verify| AV["Verify startup, schema, Installation ID and administrator"]
        AV -->|Refused| AB["Stop before rollout"]
        AV -->|Passed| AW
        AW --> L
    end
    subgraph Helm["Native Helm initialization and shared startup checks"]
        RD --> E["Run Helm install once with attempt marker"]
        E --> F["Check Installation file<br/>and Helm routing"]
        F -->|Checksum mismatch| P
        F -->|Startup checks pass| V{"PostgreSQL before 17?"}
        V -->|Yes| P["Refuse initialization before migration DDL"]
        V -->|No| O{"Canonical migration history?"}
        O -->|No| P
        O -->|Yes| G["Apply migrations; bootstrap registers supplied credentials"]
        G --> H["Start private API Deployment"]
        G --> I["Start independent worker Deployment"]
        I --> R{"Repository credentials enabled?"}
        R -->|Yes| S["Sidecar copies protected inputs and starts private control"]
        S --> Q["Sidecar probe gates worker Pod readiness"]
        H --> L["Run Kubernetes Compute preflight"]
        I --> L
        L --> M{"Kubernetes older than 1.35?"}
        M -->|Yes| N["Emit advisory warning and continue"]
    end
    subgraph Handoff["Read-only operator handoff"]
        F -->|Inspect retained Job| T["occ installation doctor or plan reads named Job"]
        T --> U["Check target, Job identity and terminal status"]
        U --> W["Report checkpoint; operator reconciles remaining work"]
    end
    subgraph Proof["Operator-owned authenticated proof"]
        M -->|No| J["Prepare CLI JSON from retained service key"]
        N --> J
        J --> K["occ installation get from approved client"]
    end
```

## Execution Trace

Migration, bootstrap, API and worker use
[`createPostgresPool`](../../packages/occ/src/state/postgres-pool.ts) with
[password or Azure workload-identity authentication](../reference/settings/operations.md#postgresql-connection-authentication).
The factory parses password-mode URLs before applying caller limits and startup
options. TLS-file reads and IP-host certificate checks remain.
Failover, maintenance restart, `idle_session_timeout` or proxy reset discards the
idle client and logs only its error code to stderr as `database.idle-client-error`.
Queries reconnect.

### 1. Prepare native production inputs

`scripts/diagnose-kubernetes-prerequisites.ts:diagnose`
[checks prerequisites](../guides/deploy/prerequisite-diagnosis.md).
It pins kubeconfig and selected `KUBERC` policy. Without policy,
`--require-kuberc` fails and exec needs explicit opt-out. It retries proxy startup only for `ENOENT` or `ECONNREFUSED`,
reports unsent requests, rechecks policy per GET and never follows redirects
or replays requests. It compares Service egress grants.
[EKS inventory](../guides/deploy/prerequisite-diagnosis.md#collect-eks-addresses)
verifies account, ARN, endpoint and CA. TLS hostname matching ignores ASCII case
and preserves kubectl's SNI. It reads EKS interfaces, the API Service and
EndpointSlices twice under one deadline. A change to either address list
stops output.
With `--eks-inventory`, context and ARN must match the plan before provider or
cluster calls. Diagnosis still compares saved and current addresses.

`deploy/helm/openclaw-enterprise/values.yaml:1`

Keep files outside the checkout. Helm selects images, endpoints, placement,
egress and Secret names. Release Namespace labels must fit 63 characters.
Installation YAML selects Drivers, Backends, runtime images, projected identity, network
and storage. Secrets supply startup YAML, database credentials and optional CA,
Better Auth signing and optional ChatGPT administrator credentials.

### 2. Precreate the bootstrap credential Secret

`deploy/helm/openclaw-enterprise/templates/jobs.yaml:1` mounts the precreated
`bootstrap.credentials.secretName` read-only at `/run/openclaw-bootstrap`
only for bootstrap on install. Token automount stays disabled. Bootstrap needs
no Secret API access.

`scripts/lib/bootstrap-credentials.ts:bootstrapCredentials` follows Secret symlinks
and validates both [input files](../reference/authentication.md#installation-and-account-ownership)
before creating credentials. Upgrades verify the Installation without mounting
them. Editing retained files does not rotate credentials.

### Direct Argo CD initialization

The [direct Argo CD example](../guides/deploy/argocd-control-plane.md) uses the
same chart without a Helm release. In `templates/_helpers.tpl`,
`openclaw.initializationMode` selects bootstrap or verification explicitly.
`templates/jobs.yaml` orders the Job after its network policy and service account.
The retained `oce-bootstrap` Job keeps the fresh database and administrator checks.
The site file supplies the phase. The Application pins the controller, bootstrap
Secret name and Installation ID. An empty ID permits bootstrap with zero workers.
The recorded ID blocks returning to bootstrap by reverting site values alone.

For each subsequent full sync, the verification hook checks the mounted
Installation, runs `--require-current-for-installation` on the migrator connection
and `--verify-existing` on the application connection. It mounts no bootstrap
credentials. Failure blocks the later rollout wave. Existing writers can keep
serving. Selective sync can bypass the hook. This path cannot coordinate a
schema change. Preserve the Argo operation and Job evidence before retrying.

### 3. Run Helm initialization

`deploy/helm/openclaw-enterprise/templates/_helpers.tpl:openclaw.podSecurity`
omits the fixed UID and groups for the initialization Job, API, and worker when
[admission assigns identity](../guides/deploy/openshift.md#let-openshift-assign-pod-identity).
On OpenShift, verify the selected SCC on the admitted Pods, not on the rendered
Job or Deployment templates.

`internal/occcli/installation_receipt.go:installationInstallCommand` snapshots
kubeconfig/chart/values, checks release states and syncs intent and its directory.
A failed stdout notice names and preserves intent; dispatch stops. Otherwise the
CLI syncs the unknown marker before Helm. `observeInstallationJob` records the
first recognized, attempt-matched Job UID. Reporting errors preserve Helm's
outcome and never replay install.

Template failures link to [offline rendering](../guides/deploy/production-handoff.md#record-the-initialization-job-for-handoff).
The CLI caps Helm stderr at 4 MiB in memory only.

`deploy/helm/openclaw-enterprise/templates/bootstrap-networkpolicies.yaml:1`
installs isolation before the Job; it and later policies grant configured
DNS peers UDP/TCP `53` and `5353`
([Helm DNS contract](../reference/settings/production.md#required-production-controller-environment)).

`deploy/helm/openclaw-enterprise/templates/jobs.yaml:8` refuses existing or unreadable
Jobs during connected installs. Offline rendering cannot check this; lookup
neither locks names nor verifies database/volume freshness.

`openclaw.validate` in `deploy/helm/openclaw-enterprise/templates/_helpers.tpl`
checks ports and peers. See [routing opt-out](../guides/deploy/workspace-routing.md#explicit-opt-out)
and [refused values](../guides/deploy/production-upgrade-recovery.md#correct-values-the-candidate-refuses).

Helm runs `deploy/helm/openclaw-enterprise/files/check-installation.mjs`
(from `deploy/helm/src/check-installation.ts`) before migration, bootstrap and
rollout. `files/migrate-selected-image.cjs` validates `db:migrate:production`
and forwards arguments in-process. Flags require `NODE_ENV=production`.
Legacy entries accept only unflagged apply. `formatStartupConfigurationFailure`
and `configurationLogDetails` report up to 32 field names.

When `controlPlane.installationChecksum` is set, `openclaw.startupEnv` gives
`OCC_INSTALLATION_CHECKSUM` to the Installation check, API and worker.
`apps/controller/src/composition/startup-file.ts:startupConfiguration` compares
it with the SHA-256 digest of the mounted bytes before parsing YAML. A mismatch
stops startup before [IAM reconciliation](namespace-iam-policy.md#6-default-users-owners-and-deploy-time-grants).

[Startup](../../apps/controller/src/composition/installation-config.ts) checks
the selected Proxy against its Sandbox. [OpenShell custody](../reference/credential-sources/openshell.md)
requires neither. [Activation](../../apps/controller/src/composition/token-service.ts)
checks Gateway store identity.

Startup and Helm check `operatorTls` paths. Helm mounts the optional key in the API
and Worker or just the Worker (`operatorWorkerOnly`). Hooks and
[preflight](../../scripts/upgrade-startup-preflight.ts) omit it.

Helm supplies `OCC_CHART_GATEWAY_ROUTING` even when disabled.
[`effectiveComputeSelection`](../../apps/controller/src/composition/gateway-routing.ts)
rejects duplicate Installation routing, checks the Agent port and supplies
[Compute settings](../reference/gateway-routing.md#routing-configuration)
before validation. `requirePublicOriginIsolation` checks cookie and admin scope.

Strands Box checks Worker ReplicaSet reads and TCP 18791 egress. Verify live access.

The hook checks its name and distinct [database keys](../reference/settings/production.md). Both containers support CA mounts.

For [handoff](../guides/deploy/production-handoff.md#resume-an-installation-in-progress),
`internal/occcli/installation_doctor.go:installationHandoffCommand` verifies the receipt
target before reading the Job. `initializationEvidence` checks its marker, UID, exact chart
steps, controller and terminal status. Guarded checks require the current wrapper
or typed entry; flagged historical Jobs remain unknown. Separate-upgrade verifies schema
before bootstrap.
Missing, replaced, refused or inconclusive evidence stays unknown.
Doctor reports Helm separately; write errors exit `1`.

`scripts/migrate-production.ts:1`, `scripts/migration-history.mjs:migrateWithHistory`

After source verification, [PostgreSQL below 17](../reference/settings/operations.md#postgresql-server-compatibility)
fails before locking or catalog access (`MIGRATION_SERVER_UNSUPPORTED`).
On SIGINT/SIGTERM another connection terminates the uniquely named session.
If cancellation fails, the migrator logs `migration.cancellation-failed` and waits.
Cleanup ignores repeated signals and releases the lock and client.

The migrator takes an advisory lock and checks [history](../reference/settings/operations.md#migration-history),
roles, catalogs and grants against native or reviewed restore digests before DDL or bootstrap.
Unfinished managed TokenService registrations block check and apply on 0085
(`MIGRATION_REGISTRATION_PENDING`, enforced in SQL).

[Upgrade preflight](coordinated-production-upgrade.md) runs before shutdown.
Before 0095, `checkMigration0095` guards [0095](../../migrations/0095_credential_cutover.sql)
(`MIGRATION_CREDENTIAL_CUTOVER_BLOCKED`: legacy PATs, OAuth custody/Clients/consent,
standalone v8 Repository revisions, active Gateway delivery/work;
`MIGRATION_DEVICE_LOGIN_PENDING`: pending Codex logins). On 0095–0096,
`checkMigration0097` guards OAuth consent/Sources (`MIGRATION_OAUTH_CONNECTIONS_PENDING`)
before confidential Clients (`MIGRATION_OAUTH_CLIENT_CLEANUP_REQUIRED`).
Apply rechecks; completed history skips Drizzle with `transaction_read_only` off.

`scripts/lib/bootstrap-configuration.ts:bootstrapConfiguration` requires an HTTPS
Console origin before database access, including during `--verify-existing`.

`scripts/bootstrap-installation.mjs` creates or verifies Installation,
human/service administrators, IAM seed, audit evidence and initial service key.
Only fresh bootstrap creates OCE's `default` Namespace via
`OpenClawController.createNamespace` as the bootstrap Principal.
Reconciliation queues atomically with Installation/IAM and audit. The worker
provisions Driver infrastructure. Operators provide tenant RoleBindings.
Fresh bootstrap validates and registers credentials, reporting non-secret attempt IDs.
[`--verify-existing`](../reference/settings/production.md#production-installation-bootstrap-environment)
checks a populated candidate with the incumbent ID and a read-only snapshot.
Helm runs ordinary bootstrap. Inconsistent accounts or IAM fail the Job.
Helm failure cannot prove database-hook rollback.

[Quickstart](../guides/deploy/quickstart-session.md) saves the operator session before upgrade and after tenant bindings through `docs/snippets/openshell-quickstart/operator-session.sh:save_session`.
`docs/snippets/openshell-quickstart/platform-kubernetes.sh:deployment_preflight` refuses a missing tenant before deployment. The fixed wrapper also checks saved namespaces. Operators verify live Gateway ownership separately.

### 4. Start private API and worker Deployments

`apps/controller/src/api-startup.ts:configuration`, `apps/controller/src/worker.ts:312`

`apps/controller/src/drivers/compute/kubernetes/index.ts:KubernetesComputeDriver.preflight`

With [OIDC CA settings](../reference/settings/oidc.md), generated
[`assemble-api-ca.mjs`](../layout.md#deployment-tooling-and-checks) combines
validated IdP and Gateway roots for `NODE_EXTRA_CA_CERTS`.
The `check-api-database-ca.mjs` preload requires the selected CA and DNS hostname
verification for PostgreSQL.

`apps/controller/src/auth/configuration.ts:validateAuthSecret` rejects short
secrets before Driver construction or PostgreSQL access. `composeProduction`
and the auth factory repeat validation.

Startup failure thresholds: API `/healthz` 120 × 1s;
[Worker startup](../../scripts/production-healthcheck.ts) 24 × 5s.
`apps/controller/src/composition/postgres-readiness.ts:createPostgresReadinessCheck`
shares one application-pool `SELECT 1` per instance across overlapping `/readyz`
probes (`GET` or implicit `HEAD`, 1s timeout) until completion, despite disconnects.

`apps/controller/src/metrics/index.ts:createOccMetrics` zeroes six API status
counters per `process_run_id` before
`apps/controller/src/metrics/listener.ts:startMetricsListener`
[accepts scrapes](../reference/metrics.md#configuration-and-access).
`apps/controller/src/index.ts:createFastifyApp` counts completed responses
[by status and route](../reference/metrics.md#application-families).

On `SIGTERM`, the sole `Recreate` API replica (no `preStop`) refuses new
connections. `Connection: close` bypasses 72s keep-alives during the 30s drain.
`shutdown.started` (`signal`) without `shutdown.completed` (`durationMs`) or
`shutdown.failed` (exit 1) indicates interruption.

Cleanup continues, preserving the first failure:

- The [production](../../apps/controller/src/composition/production.ts) and
  [development](../../apps/controller/src/composition/development-postgres.ts) APIs
  stop TokenService maintenance, then close the exchange binding,
  [Drivers](../../apps/controller/src/composition/close-resources.ts) and database.
- `apps/controller/src/worker/shutdown.ts:closeWorkerComposition` stops the loop,
  removes the readiness marker, then closes Git transport, prepared Git owner,
  receipt listener, metrics and database. Failures log `worker.error`
  (`SHUTDOWN_FAILED`, exit 1). Open listeners delay termination until grace expires.
  Failed startup closes even rejected Driver packages without masking the cause.

Optional `controlPlane.nodeSelector` places API, worker, migration,
bootstrap and private proxy on reviewed nodes.
`deploy/helm/openclaw-enterprise/templates/gateway-routing.yaml` sets
`EnvoyProxy.spec.provider.kubernetes.envoyDeployment.pod`. Compute places tenant
Gateways and Agents.

With `database.caSecretName`, `_helpers.tpl` rejects paths masking active client
mounts. It normalizes relative paths, dot segments and trailing slashes for
comparison only.

[NetworkPolicies](../../deploy/helm/openclaw-enterprise/templates/networkpolicies.yaml)
restrict release ingress. Kubernetes combines grants. Despite release-wide
default deny, only `api` and `worker` components receive the unrestricted
control-plane egress grant. Initialization allows DNS, database and Kubernetes
API access. Pre-install hooks retain DNS and database grants.

[Channel egress](channel-egress.md) configures the reserved OCC provider
listener and per-Agent listener allocation together. Listeners admit only
authorized callers. If unavailable, startup warns, channel operations fail
closed and OCC stays available.

The Kubernetes Compute Driver checks API server version and authenticated Namespace access.
Below 1.35, the API logs both versions (`compute.preflight-warning`) and continues.
Preflight fails on invalid versions, unreachable API or failed Namespace access.

Settings lists the [Proxy](../reference/drivers/selection.md#select-a-credential-proxy).
API and Worker check it against retained revisions. The Worker emits `worker.started`
before polling. Readiness requires fresh queue health.

`apps/controller/src/composition/installation-config.ts:loadInstallationConfiguration`

With `repository`, API and worker load the same registry and construct
`GitHubRepositoryPolicy`. The GitHub Backend's `drivers.repo` must match
`repository.id`. Startup rejects Installation-level `drivers.repo`. Only native
delivery loads `GitHubNativeRepositorySender`'s Unix client and CA reader.
API startup loads no App key and sends no control request. Readiness checks
PostgreSQL. The worker owns sessions. With prepared Git it checks the App key
at startup, exiting before readiness on signing failure (`PREPARED_GITHUB_APP_KEY_INVALID`).

`apps/controller/src/composition/repository-credentials/projected-inputs.ts:prepareProjectedInputs`

The optional sidecar pins one projection generation, copies config/key/TLS/registry
into owned private regular files, validates Backend and exact Service origin, then
starts both listeners through the protected loader. App/TLS private material
stays in the sidecar. Only the worker receives a projected Kubernetes API
token. They share only the private control volume. The single `Recreate` Pod
has 75 seconds to terminate. Readiness requires the Unix-listener and worker
queue-health probes. The worker retries unavailable session operations through its Driver.
Neither has independent high availability. See the
[Agent repository credential flow](agent-repository-credentials.md).

### 5. Use the retained key and prove authenticated access

`internal/occclient/client.go:Client.GetInstallation`

Prepare private CLI JSON with [the retained `data.key`](../reference/authentication/service-api-keys.md#retrieve-the-bootstrap-service-key).
Bootstrap emits no credentials. The API and worker cannot retrieve them.
Authenticated `occ installation get` supplies the Installation ID. The startup
Secret's `openclaw.dev/installation-id` annotation binds upgrades to it.

The operator session's `upgrade_installation` checks Helm's deployed revision
and API Pod binding. The scoped `docs/snippets/openshell-quickstart/request.mts`
requires a string path that stays under `/namespaces` after URL normalization,
or a bodyless `GET /installation` to verify the Installation before the patch.
The shell initializes the missing annotation, patches with UID and
`resourceVersion` preconditions, and sets `controlPlane.installationChecksum`.

## Debugging and Verification

- Check credential Secret names and keys only. Missing Secrets prevent mounts.
  `BOOTSTRAP_INPUT_INVALID` indicates rejected contents.
- Upgrade Jobs omit bootstrap projections. Rendering proves neither mounts nor authentication.
- [Verify Job completion](../guides/deploy/production-handoff.md#resume-an-installation-in-progress)
  before checking API and worker rollouts.
- `pnpm db:migrate:production --check` checks history without applying migrations.
  On `MIGRATION_HISTORY_UNSUPPORTED`, inspect the database. Initialization never repairs the ledger.
- The API emits `listening`; the worker emits `worker.started`, then `worker.health`.
  `listening` reports `startupMs` (since process start) and per-phase `phasesMs`.
- For `KUBERNETES_VERSION_BELOW_MINIMUM`, upgrade Kubernetes to 1.35 or later.
- `startup-error` or `worker.startup-error` with code
  `KUBERNETES_API_UNAVAILABLE`: Compute cannot reach Kubernetes at the logged
  `host` and `port`. Check the server endpoint and connectivity from the
  affected Pod; restarted clusters can move it. Helm `cluster.cidrs` and
  `cluster.port` restrict initialization egress only.
- Code `PRESET_FILE_INVALID`: an invalid `presets.files` entry or file.
- `DRIVER_CONFIGURATION_INVALID`: inspect `details` (JSON Pointer, code, message).
  `/runtime/gatewayStorageClassName` requires a Kubernetes DNS-subdomain name.
  `apps/controller/src/api-startup.ts:startupFailureFields` passes these diagnostics
  to `server.mjs`.
- [Diagnose failures by Job UID](../guides/deploy/production-handoff.md#resume-an-installation-in-progress).
  Check for unsafe output storage, existing outputs, database-role failures,
  `AUTH_SECRET_INVALID`, `AUTH_BASE_URL_INVALID` and administrator/IAM mismatch.
- Changing an external startup Secret alone does not restart the API or worker;
  run an explicit rollout and repeat readiness plus authenticated proof.
- `tests/integration/production-kubernetes-packaging.test.mjs` checks rendering only.
- `tests/integration/installation-handoff-k3d-real.test.ts` checks CLI handoff with
  real named-Job RBAC and replacement UIDs. Suspended Jobs skip migration and
  bootstrap. See [Kubernetes tests](../testing/kubernetes.md).

## Related docs

- [Deployment guide: production](../guides/deploy.md#production)
- [Settings reference](../reference/settings.md)
- [Kubernetes Compute Driver](../reference/drivers/kubernetes-compute.md)
- [Backend-managed credential delivery](service-account-driver-credential-delivery.md)
- [Repository credential setup](../guides/repository-credentials.md)
- [Controller worker execution flow](controller-worker.md)
- [Production TUI flow](production-tui.md)
- [Local password authentication flow](local-password-authentication.md)
- [Authoritative platform design](../design.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-27 18:40: Identify API runs. (authoring-run/0ae221a9-dfbb-42d5-8906-58ba79d5addd - e3896b453783d4120736964476c677a8dec51141)

- 2026-12-27 17:31: Restore startup detail. (authoring-run/67155c4f-dd0f-48f8-b08b-920acb642b22 - 75a890409f5b6117eed7372ac7f04c3c7fbc50a2)

- 2026-12-27 17:16: Condense API and worker startup. (authoring-run/e7c29217-ef5c-49c8-b82a-fd33aaa15513 - 860c11f8b80e816c77a166eaf56fbbdb7695c512)

- 2026-12-27 16:27: Trace API status counters from startup to response completion. (authoring-run/01c64f49-35bb-4e07-8e16-7083a65cc975 - dd119d393f5d8bbda5feb81c2704539bf9b2c86f)

- 2026-12-22 21:34: Merge inventory safety and tenant checkpoints. (authoring-run/57291ded-adc9-4bce-b709-67ab0f281e5d - 25458f0f35bd7084e0ccc5ad19b31a5a561f3256)

- 2026-12-22 21:28: Require the tenant before deployment. (authoring-run/56d9e59b-a37b-463e-a843-e4922ebc24fd - 47dbfcc9ab234f7ff3343914b02906d89baff4a0)

- 2026-12-22 21:07: Trace quickstart checkpoint and Gateway checks. (authoring-run/b8b2db03-8704-41f7-949b-6e04d9527b31 - bd857bad5c0a7328bd475ff9eaa7202170fbfa94)

- 2026-12-22 20:58: Preserve reviewed inventory and current startup checks. (authoring-run/c32361bf-f0ec-4a2f-bba1-cca5931ad4f4 - 26f8effe9b9bda385bd4b3f7020d94477ebe1db8)

- 2026-12-16 15:07: Trace Installation checksum verification before startup. (authoring-run/4bf6ab40-e9ff-4701-a5f7-bc966d230537 - 469fbe5cfeeb18a2da04515dc0710d992338d100)
- 2026-12-11 10:02: Trace admission-assigned identity for Helm initialization and controller Pods (authoring-run/ecc95cb4-c176-42db-975d-f381d0c977e5 - e7893ec1990726686417e610f2dc3feb3633f056)

- 2026-12-07 18:39: Trace direct Argo CD bootstrap and verification (UTC). (authoring-run/1d3910bf-2c65-4d3b-b865-8528855879a4 - 24f8eeae991a444bb4530b5070b26d4258d3583b)

- 2026-12-05 08:32: Distinguish Proxy selection from OpenShell custody at startup. (authoring-run/e8729a4b-ca0d-4bb7-8800-88f487859a4e - fc8ff926be80ca7ca920c448c72f966fa490e331)
- 2026-12-04 20:02: Trace Worker-only operator access. (authoring-run/e8779e51-d5f3-4278-839a-e7b222109ec4 - 42d5f20df495736884bd18719e4b7d0e84260f28)
- 2026-12-04 14:58: Use the same routing schema at startup and in Compute. (authoring-run/8d9f9ea3-1a82-4efc-9d56-6970ff58adf2 - f76f20ffbdbcb1d8567cfdfa300601158ee74efb)
- 2026-12-04 10:31: Detect changing EKS addresses. (authoring-run/7d28db2f-fbed-4f0b-a29a-62c3b415cf21 - 00cd8bbeae5478bd83f457bfc6479e2ea328af3f)

- 2026-12-04 08:58: Check the shared OpenShell operator mount against the Installation. (authoring-run/a3240340-2544-46d7-a96a-401477a1aa7f - 17f59e94fb153c2d6506c3c499aede52d75a8e33)

- 2026-12-04 03:56: Trace explicit Credential Proxy selection at startup and in Settings. (authoring-run/8cc81560-2f25-4ca5-b651-205fec48df7c - 8fa2842552a1948a5d3674f6ffe26c266adefb6f)

- 2026-12-04 01:17: Check Worker operator paths. (authoring-run/f4cf615b-a84f-4e0d-8048-4dd8f5955ff7 - 1bc403436d3c8155f7cd784aafe227a8a68b61bf)

- 2026-12-04 01:03: Limit the optional operator mount to the API. (authoring-run/8f708615-944f-49a1-b7d7-26d762f2e9c4 - b9b83ef05096adbafbcdc8f7ef968019850d6aef)

[Production startup documentation history](production-startup/history.md) preserves the older dated entries.
