---
created: 2026-08-25
updated: "2026-11-30"
last_updated_session: "authoring-run/4d640ef4-035a-4d1c-9e62-dff32c82a0dc"
---

# Production Startup Flow

## Overview

Helm initializes OCE from approved inputs and protected storage. Authenticate
`/installation` with the service key after private API/worker readiness.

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
        E --> F["Initialization Job validates mounted Installation"]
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
It pins kubeconfig and any selected `KUBERC` policy.
`--require-kuberc` rejects a missing policy. Without one, exec requires
an explicit opt-out. Each read connects to the private proxy, rechecks
policy and sends one GET without redirects or retries. Service checks compare
NetworkPolicy egress grants.
[EKS inventory](../guides/deploy/prerequisite-diagnosis.md#collect-eks-addresses)
verifies account, ARN, endpoint and CA before reading Service and EndpointSlice addresses.

`projectCheck` isolates controller and certificate reads under the same policy.
It returns only findings. Client workload UID or `resourceVersion` changes
during Secret reads yield `unknown`.

`deploy/helm/openclaw-enterprise/values.yaml:1`

Keep values, Installation YAML and credentials outside the checkout. Helm
selects images, endpoint, Secret names, placement and egress.
`openclaw.validate` limits DNS-1123 release Namespace labels to 63 characters.
Installation YAML selects Drivers, Backends, runtime images, projected identity,
networking and storage.

File-backed Secrets supply Installation startup, database URLs/optional CA, Better Auth
signing, and optional ChatGPT administrator credentials. Helm neither synchronizes
inputs, rewrites Driver configuration, nor infers runtime images.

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
first recognized, attempt-matched install Job UID. Report errors leave Helm's
outcome unchanged and never replay install.

Template failures add [offline-render guidance](../guides/deploy/production-handoff.md#record-the-initialization-job-for-handoff).
Helm stderr is bounded to 4 MiB in memory; raw diagnostics are not printed or saved.

`deploy/helm/openclaw-enterprise/templates/bootstrap-networkpolicies.yaml:1`
installs isolation before the Job; it and later policies grant configured
DNS peers UDP/TCP `53` and `5353`
([Helm DNS contract](../reference/settings/production.md#required-production-controller-environment)).

`deploy/helm/openclaw-enterprise/templates/jobs.yaml:8` refuses existing or unreadable
Jobs during connected installs. Offline rendering cannot check this; lookup
neither locks names nor verifies database/volume freshness.

`openclaw.validate` in `deploy/helm/openclaw-enterprise/templates/_helpers.tpl`
checks routing, ports and peer labels. See [routing opt-out](../guides/deploy/workspace-routing.md#explicit-opt-out)
and [refused values](../guides/deploy/production-upgrade-recovery.md#correct-values-the-candidate-refuses).

Helm runs `deploy/helm/openclaw-enterprise/files/check-installation.mjs`
(generated from `deploy/helm/src/check-installation.ts`) before migration, bootstrap
and API rollout. `files/migrate-selected-image.cjs` validates the image's
`db:migrate:production` entry and forwards arguments in-process. Flagged modes
require `NODE_ENV=production`. Bare legacy entries permit only unflagged apply.
`formatStartupConfigurationFailure` and `configurationLogDetails` report
up to 32 fields without values. When `OCC_EGRESS_AUTHORITY_PORT` or
`OCC_OPENSHELL_GIT_PORT` is set, `requireChartListener` reports refused
ports, hosts or paths as `CHART_LISTENER_MISMATCH`.

`openclaw.listenerEnv` passes routing settings to the hook, API and worker.
`requireChartGatewayRouting` reports mismatched fields without values.

The hook validates its name and distinct database Secret keys; both database containers can mount the CA ([production settings](../reference/settings/production.md)).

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

[Upgrade preflight](coordinated-production-upgrade.md) checks before shutdown.
Unexpired, unfinished Codex device logins block [0095](../../migrations/0095_credential_cutover.sql)
(`MIGRATION_DEVICE_LOGIN_PENDING`). On 0095–0096, `checkMigration0097` checks retained
consent (even consumed or expired) and template-backed OAuth Sources
(`MIGRATION_OAUTH_CONNECTIONS_PENDING`) before confidential Clients
(`MIGRATION_OAUTH_CLIENT_CLEANUP_REQUIRED`), matching [0097](../../migrations/0097_oauth_endpoint_authority.sql).
Both migrations recheck.
Apply skips Drizzle only for completed history with `transaction_read_only` off.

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
stop TokenService maintenance before closing the exchange binding,
protected Driver, and database in order. Resource cleanup continues after an
error and reports the first failure. Failed startup preserves its original error.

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

The worker validates settings, connects as the application role, loads Drivers,
checks IAM, runs Compute preflight, emits `worker.started` and polls durable
Namespace/AgentRevision work. Readiness requires fresh queue health.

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
- For initialization, [verify Job completion](../guides/deploy/production-handoff.md#resume-an-installation-in-progress)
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

- 2026-11-30 10:03: Reconcile prerequisite policy and upgrade checks. (authoring-run/4d640ef4-035a-4d1c-9e62-dff32c82a0dc - 700bdb7e2111fc142b089bbf99a6023991640498)

- 2026-11-30 09:00: Align OAuth refusals. (authoring-run/0e5daf41-ef87-473c-8d11-9eef3d472460 - 3f70e22c6895cab83c64ee5d3cb0e5f49bfb6e9d)

- 2026-11-30 07:27: Trace OAuth preflight refusal. (authoring-run/08477ed1-bf6a-436c-9259-6ac40e33509d - c8e97b1409760db8c0ceb6c238c84ed19dc09981)

- 2026-11-25 06:36: Enforce the selected kuberc policy. (authoring-run/57102818-ae10-4101-97ab-94643c12fcf3 - 29b45bfd01d545b39cdc53e093990a0f326348e1)

- 2026-11-25 06:36: Enforce the selected kuberc policy. (authoring-run/57102818-ae10-4101-97ab-94643c12fcf3 - 895e90b817f3279fef3440363074657a811b0c0d)

- 2026-11-25 06:34: Trace device login refusal. (authoring-run/0ad789eb-4f86-4c27-93c3-08f6e51106f7 - 738d973508be39f8c8f426d7e4688d209d094404)

- 2026-11-25 04:09: Apply the same policy to isolated reads. (authoring-run/260fe853-dd79-4ddc-b8cf-541f4c2fd13e - 96274fd324d5555f267bc068c882fbba845bcd00)

- 2026-11-25 04:07: Wait for the private proxy before a read. (authoring-run/178ebf38-4eb3-485d-9582-a65c54236dbf - 5d3ecae51db52a4b559e0731cf6b6801617f5761)

- 2026-11-24 23:03: Check the selected credential plugin policy before Kubernetes reads. (authoring-run/16c42be4-2ccf-4749-aa31-ff8545237a2d - a012271e4e3b5d6688fcfb49c2803e4c7faf4390)

- 2026-11-24 21:59: Limit Service checks to egress. (authoring-run/d640fdf3-e74c-4b97-a2b2-603febc1a78c - cabc3559c04447fc30ae80675db688c23d673e48)

- 2026-11-24 10:41: Trace unrestricted API and refresh Worker egress while preserving initialization isolation. (authoring-run/327102e0-6dec-42cc-b735-3c5cfe2874d3 - 219356409a900924f407bb247b6bc064710a218a)

- 2026-11-24 02:58: Check Secret item path byte limits. (authoring-run/d741699f-1816-4494-b673-ec5ca6b39ead - b75c6cd3a6fbddf70f550a5a9a3462ed3872a3ae)

- 2026-11-24 02:20: Restrict certificate and controller projection to the validated parent request. (authoring-run/adf92678-9370-432d-b05f-fc9b18392642 - 1b6b18670a33c9d51b4fc4cbc0a901a08782c963)

- 2026-11-24 02:19: Validate API address inventory and document credential opt-in. (authoring-run/e942eb38-a6b6-461f-beaa-0a1efaa489da - 1b6b18670a33c9d51b4fc4cbc0a901a08782c963)

- 2026-11-23 20:03: Check path conflicts in mounted Secret volumes. (authoring-run/273e5f77-256f-4a55-9c68-0f103675bad7 - b899d185e0d9ae6a59922d813eeb0bda45172eac)

- 2026-11-23 19:17: Verify mounted client certificates through the pinned prerequisite transport. (authoring-run/ec4d5f5d-a1ba-4f38-bf60-40eff379e05f - b899d185e0d9ae6a59922d813eeb0bda45172eac)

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

- 2026-11-11 17:05: Coalesce database readiness. (authoring-run/89773c17-5c87-4c2d-aa19-3b5a0af84b68 - 755ebc38280f84b3ec420cc0b2a475ed1fb2be0a)

- 2026-11-11 15:06: Preserve explicit PostgreSQL caller options after URL parsing. (authoring-run/8367ab20-ba98-4ec6-9700-296442c6eb96 - ee419a1969d414d4aa934c59b39b868e8777b127)

- 2026-11-07 21:10: Stop install dispatch on intent output failure and return final report write errors. (authoring-run/f573af51-9766-49f8-88ff-2c6294283466 - 9b23338c49448b9fc56d637a53bd0d71ec3be76b)

- 2026-11-08 07:15: Clarify receipt directory. (authoring-run/ef34e45f-633b-49fb-8884-cdf519ed7d40 - 7e2eb23a7f55b5f375e52883fcb6a7bb0f10049e)

- 2026-11-08 05:16: Document the preserved intent and stop before dispatch when the receipt notice write fails. (authoring-run/5809b7e1-70ee-4446-8c3a-020e78a0e7af - e0d329d9ad9560e954ce94889079ef55ba43080f)

- 2026-11-04 23:30: Check complete handoff reports, including receipt outcomes. (authoring-run/48787d5f-913a-4fa5-910a-2f9ec35e504a - ce06d47cfb0b4fb29495ad4bc85bb71aa5941975)

- 2026-11-04 23:14: Document report write failures. (authoring-run/58196aeb-45b5-4ea5-850d-e368b48f15f9 - 582236adfbbb392c2247995dde054eef929ca6c1)

[Production startup documentation history](production-startup/history.md) preserves the older dated entries.
