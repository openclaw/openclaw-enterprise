---
created: 2026-08-25
updated: 2026-12-05
last_updated_session: authoring-run/e8729a4b-ca0d-4bb7-8800-88f487859a4e
---

# Production Startup Flow

## Overview

After Helm starts the private API and Worker, check `/installation` with the service key.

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
    subgraph Helm["Helm-owned startup"]
        RD --> E["Run Helm install once with attempt marker"]
        E --> F["Check Installation with Helm routing"]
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

### 3. Run Helm initialization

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

### 4. Start private API and worker Deployments

`apps/controller/src/api-startup.ts:configuration`, `apps/controller/src/worker.ts:312`

`apps/controller/src/drivers/compute/kubernetes/index.ts:KubernetesComputeDriver.preflight`

With [OIDC CA settings](../reference/settings/oidc.md), generated
[`assemble-api-ca.mjs`](../layout.md#deployment-tooling-and-checks) combines
validated IdP and Gateway roots for `NODE_EXTRA_CA_CERTS`.
The `check-api-database-ca.mjs` preload requires the selected CA and DNS hostname
verification for PostgreSQL.

`apps/controller/src/auth/configuration.ts:validateAuthSecret` rejects short
secrets before Driver construction or PostgreSQL access. `composeProduction` and
the auth factory repeat it. Endpoints include `/healthz` and `/readyz`.
`apps/controller/src/composition/postgres-readiness.ts:createPostgresReadinessCheck`
shares one application-pool `SELECT 1` per instance across overlapping `GET` and
implicit `HEAD` probes, even after disconnects; later probes query again once it
returns. API startup allows 120 one-second failures; readiness times out after one
second. [Worker startup](../../scripts/production-healthcheck.ts) allows 24
five-second failures.

`apps/controller/src/metrics/listener.ts:startMetricsListener`
[bounds scrapes](../reference/metrics.md#configuration-and-access).

`apps/controller/src/index.ts:createFastifyApp`

On `SIGTERM`, the API stops accepting connections and drains requests with
`Connection: close`, avoiding the 72-second keep-alive wait. Its single `Recreate`
replica has no peer or `preStop`; the 30-second grace cuts off unfinished requests.
Logs show `shutdown.started` (`signal`), then `shutdown.completed` (`durationMs`),
or `shutdown.failed` (exit 1). Only `shutdown.started` means an interrupted drain.

The [production](../../apps/controller/src/composition/production.ts) and
[development](../../apps/controller/src/composition/development-postgres.ts) APIs
stop TokenService maintenance, then close the exchange binding,
[Drivers](../../apps/controller/src/composition/close-resources.ts)
and database. Cleanup continues after errors and preserves the first failure.

`apps/controller/src/worker/shutdown.ts:closeWorkerComposition` stops the Worker
loop and removes its readiness marker before closing the Git transport, prepared
Git owner, receipt listener, metrics, and database. It continues after errors and logs
`worker.error` with `SHUTDOWN_FAILED` (exit 1). An open listener holds the Pod
until grace expires. Failed startup closes the installed Driver package, even
if refused, and preserves the original error.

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

- 2026-12-05 08:32: Distinguish Proxy selection from OpenShell custody at startup. (authoring-run/e8729a4b-ca0d-4bb7-8800-88f487859a4e - fc8ff926be80ca7ca920c448c72f966fa490e331)
- 2026-12-04 20:02: Trace Worker-only operator access. (authoring-run/e8779e51-d5f3-4278-839a-e7b222109ec4 - 42d5f20df495736884bd18719e4b7d0e84260f28)
- 2026-12-04 14:58: Use the same routing schema at startup and in Compute. (authoring-run/8d9f9ea3-1a82-4efc-9d56-6970ff58adf2 - f76f20ffbdbcb1d8567cfdfa300601158ee74efb)
- 2026-12-04 10:31: Detect changing EKS addresses. (authoring-run/7d28db2f-fbed-4f0b-a29a-62c3b415cf21 - 00cd8bbeae5478bd83f457bfc6479e2ea328af3f)

- 2026-12-04 08:58: Check the shared OpenShell operator mount against the Installation. (authoring-run/a3240340-2544-46d7-a96a-401477a1aa7f - 17f59e94fb153c2d6506c3c499aede52d75a8e33)

- 2026-12-04 03:56: Trace explicit Credential Proxy selection at startup and in Settings. (authoring-run/8cc81560-2f25-4ca5-b651-205fec48df7c - 8fa2842552a1948a5d3674f6ffe26c266adefb6f)

- 2026-12-04 01:17: Check Worker operator paths. (authoring-run/f4cf615b-a84f-4e0d-8048-4dd8f5955ff7 - 1bc403436d3c8155f7cd784aafe227a8a68b61bf)

- 2026-12-04 01:03: Limit the optional operator mount to the API. (authoring-run/8f708615-944f-49a1-b7d7-26d762f2e9c4 - b9b83ef05096adbafbcdc8f7ef968019850d6aef)

- 2026-12-04 00:56: Trace OpenShell selection, operator credentials and store validation. (authoring-run/8f708615-944f-49a1-b7d7-26d762f2e9c4 - c724b0760a6723f2a39c97505f4676bb20e91c65)

- 2026-12-03 16:46: Trace Helm routing before Driver validation. (authoring-run/bade3596-b567-40b2-8c73-884e186a2a89 - fce5826eed04134aa78562459aac4635bbd83cdd)

- 2026-12-03 19:54: Document EKS hostname matching. (authoring-run/9d63c001-36f9-4304-b0bd-120b039b25a1 - 629bfb87f3d5e074f16d4abbd0794229ea32131c)

- 2026-12-01 05:25: Trace the chart check for Strands Box worker readiness. (authoring-run/166f600f-d99f-485e-b9c4-45cb0daee394 - a62dad329e7458148b6ccd280f1a8688b5eef0bc)

- 2026-11-30 22:48: Explain which local connection failures retry and when a read may have reached the API. (authoring-run/dc4bd35e-5a35-48dc-9eef-37b8e241ed04 - 4b69877a1d49efc9518d1b556954b270eac8c3d6)

- 2026-11-30 10:03: Reconcile prerequisite policy and upgrade checks. (authoring-run/4d640ef4-035a-4d1c-9e62-dff32c82a0dc - 700bdb7e2111fc142b089bbf99a6023991640498)

- 2026-11-30 09:00: Align OAuth refusals. (authoring-run/0e5daf41-ef87-473c-8d11-9eef3d472460 - 3f70e22c6895cab83c64ee5d3cb0e5f49bfb6e9d)

- 2026-11-30 07:27: Trace OAuth preflight refusal. (authoring-run/08477ed1-bf6a-436c-9259-6ac40e33509d - c8e97b1409760db8c0ceb6c238c84ed19dc09981)

- 2026-11-25 06:36: Enforce the selected kuberc policy. (authoring-run/57102818-ae10-4101-97ab-94643c12fcf3 - 895e90b817f3279fef3440363074657a811b0c0d)

- 2026-11-25 06:34: Trace device login refusal. (authoring-run/0ad789eb-4f86-4c27-93c3-08f6e51106f7 - 738d973508be39f8c8f426d7e4688d209d094404)

- 2026-11-25 04:07: Wait for the private proxy before a read. (authoring-run/178ebf38-4eb3-485d-9582-a65c54236dbf - 5d3ecae51db52a4b559e0731cf6b6801617f5761)

- 2026-11-24 23:03: Check the selected credential plugin policy before Kubernetes reads. (authoring-run/16c42be4-2ccf-4749-aa31-ff8545237a2d - a012271e4e3b5d6688fcfb49c2803e4c7faf4390)

- 2026-11-24 21:59: Limit Service checks to egress. (authoring-run/d640fdf3-e74c-4b97-a2b2-603febc1a78c - cabc3559c04447fc30ae80675db688c23d673e48)

- 2026-11-24 10:41: Trace unrestricted API and refresh Worker egress while preserving initialization isolation. (authoring-run/327102e0-6dec-42cc-b735-3c5cfe2874d3 - 219356409a900924f407bb247b6bc064710a218a)

- 2026-11-24 02:19: Validate API address inventory and document credential opt-in. (authoring-run/e942eb38-a6b6-461f-beaa-0a1efaa489da - 1b6b18670a33c9d51b4fc4cbc0a901a08782c963)

- 2026-11-23 19:26: Trace pinned prerequisite reads and EKS identity checks. (authoring-run/ce6b5562-b2f2-4821-b112-f012b4c0de17 - b899d185e0d9ae6a59922d813eeb0bda45172eac)

- 2026-11-23: Bound scrapes.

- 2026-11-23 12:51: Correct Job checks. (authoring-run/07352eb0-f0e9-4aa3-bbe2-6be9c96a1476 - 7ef4d08319f4ad8dfd1dd52473db764ccad53235)

- 2026-11-21 16:06: Detect unfinished TokenService registrations before shutdown. (authoring-run/5ee5925d-a18c-4ea3-b360-a02c2ad9f162 - 883d6d5cf59ac4184550954f2f8d1625c24164a0)

- 2026-11-19 22:27: Require EKS inventory preferences opt-in. (authoring-run/e7df3cc8-639a-48dc-818c-a5168de86ef1 - 00abb268cdd420d9eed8c3096a15d7f0cdc65934)

- 2026-11-19 22:19: Trace the EKS address collection mode. (authoring-run/a5a3aec7-bb99-4933-b5a1-51dd301739ed - 0ac6f863218c79c2c4143d552a0207a24d20f604)

- 2026-11-19 19:08: Trace the verified prerequisite context. (authoring-run/fb46fd44-f1b3-4ac7-9bd8-0096c2f70fa9 - a99a9c85206960539cf27f47cbe350b033d8b2ca)

- 2026-11-18 13:48: Recognize migration hooks (PST). (authoring-run/fcffdcd5-85ba-4fd1-ad35-bfbbcd6953b6 - 62b4fb61d91580e4080fe3bd22da3e981bffb603)

- 2026-11-18 13:11: Shorten startup prose (PST). (authoring-run/3fdef1cf-e0cc-4e68-a3f4-4950c5f43c02 - ced12b9028ea989d2da2893ebff60cdcb9d4e689)

- 2026-11-18 20:56: Trace the selected image's migration mode guard before import. (authoring-run/839744da-eafc-4b7e-81a4-91094255f4f0 - 084874338baf51ad05d0b1a2b438e8bcd0120c1b)

- 2026-11-18 02:53: Select the migration entry point from each controller image and retain signal handlers through cleanup. (authoring-run/4bed3583-f449-4bab-a6c6-2e8af70a39e9 - 4616630e8ab5edf25de29af948e80c72627af9c4)

- 2026-11-18 02:26: Run the migration entry directly and distinguish separate-upgrade verification. (authoring-run/c3b46e7f-1066-4c87-9808-34e281ccaa98 - 8e8474eec4c7027bb45b5fe470e675e2e3e321cf)

- 2026-11-18 01:53: Reconcile the generated Installation check with the production migration command. (authoring-run/d1d2f3b0-6dbf-4fce-b8d6-94df71d391b8 - 0bd8061ff988a0847541fa3d890f676f1a57a676)

- 2026-11-16 09:42: Trace precreated credential Secret projection and retained-key authentication in the accompanying uncommitted implementation. (authoring-run/e8039d10-1e3b-41aa-82f2-0d2c709b421f - 81ab0a9fbe38cd2eea88f599a5e0ac9aad9c4f92)

- 2026-11-16 09:47: Document the request helper’s scoped path validation. (authoring-run/04994f45-a986-442f-8747-1595e124325f - b4a03d909a2815bbf6c44eb6e195d4503a59fe70)

- 2026-11-14 17:11: Identify the generated API CA programs and link their TypeScript source layout. (authoring-run/6b781d32-d772-4aed-beb9-1598b28632b4 - 4ecdd59c5a64f217f0b7fafdf7a034e74b890ffc)

- 2026-11-14 12:25: Document the TypeScript worker probe. (authoring-run/1be06605-515e-4261-8b21-d0d796809916 - f0bfd8b1834a7a07fc008fa822fed9035f12ffbe)

- 2026-11-13 19:24: Validate auth. (authoring-run/e8f36db7-807b-453f-8274-f89ca52fcb7c - 795a920ef266c1246d7774ceb0188a0ee206fe17)

- 2026-11-13: Document the opt-in check of an existing Installation and its bootstrap administrator. (authoring-run/b1c2409a-da5e-4236-9fd6-3e89f1773b94 - 3c8ee8b97066d1e82a4ba9f95ad6d6f6afea5df8)

- 2026-11-12 09:45: Skip completed writable DDL; preserve read-only refusal. (authoring-run/eedb034b-cdad-4526-af11-0ce3490e267a - 11e22a5dc95b54a4fd7eb05e68a06f732033e7f8)

- 2026-11-12 06:35: Document static Helm template refusal guidance without changing recovery. (authoring-run/da0f3f3f-c550-48b6-8ef4-60e3f2d1b973 - 64358aae61847dea8a3834fbe06bed079b5727cc)

[Production startup documentation history](production-startup/history.md) preserves the older dated entries.
