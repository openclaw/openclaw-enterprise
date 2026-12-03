---
created: 2026-08-20
updated: 2026-12-03
last_updated_session: authoring-run/9ed86b1a-84be-4f74-9801-4e74bc8e7791
---

# Platform Startup Flow

## Overview

The OCC API and controller worker start as separate Node.js processes, resolve
the same singleton Installation and trusted Driver selections, and coordinate
through PostgreSQL. Each process constructs its own shared Driver instances;
when a ServiceAccount Driver is selected, only the API additionally initializes
its Backend client and Driver. PostgreSQL-backed development uses the
Docker Compute Driver by default, while the development filesystem
Configuration Driver is API-only. The singleton invariant is the selected Driver
identity, not JavaScript object identity. This trace ends when the API accepts
requests and the worker starts polling PostgreSQL for queued operations.

## Entry Points

- Trigger: Start the API with `node apps/controller/src/server.mjs`; start the
  worker separately with `node apps/controller/src/worker.mjs`.
- Source: `apps/controller/src/api-startup.ts:startApi`,
  `apps/controller/src/worker-startup.ts:startWorker`, and
  `apps/controller/src/composition/installation-config.ts:loadInstallationConfiguration`.
- Assumptions: PostgreSQL-backed startup requires the same migrated application
  database, one bootstrapped Installation, and persisted IAM policy. Production
  additionally requires the same absolute `OCC_CONFIG_PATH`, exact selected
  bundled or installed IAM, Compute, and Configuration Drivers, and the API's
  mounted Better Auth signing Secret. A selected ServiceAccount Driver additionally
  requires the provider admin Secret mounted only into the API. Compose
  development additionally mounts `occ_configuration_data` only into the API at
  `/app/.development/configurations`; manual host-process development must pass
  the same application-role PostgreSQL URL, configuration root, and Docker
  runtime-image inputs.

## Flow

```mermaid
graph TD
  subgraph Shared["Shared configuration and persistence"]
    Y["Trusted Installation startup YAML"]
    D["PostgreSQL Installation, IAM policy, and work queue"]
  end

  subgraph API["OCC API process"]
    A["startApi validates API settings"] --> B["Load shared Drivers and optional API-only ServiceAccount Driver"]
    B --> C["Compose authorized OCC and Fastify"]
    C --> E["Accept requests and queue controller operations"]
  end

  subgraph Worker["Controller worker process"]
    F["startWorker validates worker settings"] --> G["Load Installation and construct shared worker-owned Drivers"]
    G --> H["Validate persisted IAM and preflight Compute"]
    H --> I["Start polling and claim authorized work"]
  end

  subgraph Runtime["Compute-owned tenant runtimes"]
    N["One isolated backing namespace per Namespace"]
    J["One OpenClaw gateway per deployed Agent"]
    K["Embedded OpenClaw or dedicated Codex Agent revision"]
  end

  Y --> B
  Y --> G
  D --> C
  D --> H
  E -->|persist lifecycle work| D
  D -->|claim queued operations| I
  I -->|provision Namespace infrastructure| N
  I -->|prepare each deployed Agent's gateway| J
  I -->|development or production AgentRevision work| K
```

## Execution Trace

### 1. Launch independent API and worker processes

`apps/controller/src/api-startup.ts:startApi`

Before launch, the operator runs the supported migration command using the
separate migrator role. Its
[history preflight](../../scripts/migration-history-preflight.ts) accepts only reviewed
receipt and catalog prefixes, including the two published 31-receipt completed
lineages: the current Backend terminology history and the historical Provider
terminology history. The append-only compatibility migration converts the
Provider schema and owned persisted JSON to Backend terminology without
rewriting applied receipts or terminal provisioning fingerprints. It refuses
mixed receipt histories, manually edited catalogs, and the older divergent
credential history before migration DDL. It also refuses invalid release metadata
before connecting to PostgreSQL. The
[migration history reference](../reference/settings/operations.md#migration-history)
owns the exact supported shapes and recovery boundary. Neither API nor worker
startup rewrites migration receipts or converts an unsupported database.

The [API entrypoint](../../apps/controller/src/server.mjs) and
[worker entrypoint](../../apps/controller/src/worker.mjs) are separate commands;
the API never starts or embeds the worker. The API validates `NODE_ENV`, its
listener address and port, admission inputs, and optional PostgreSQL settings.
The worker validates its own `NODE_ENV`, required `OCC_DATABASE_URL`, poll
interval, lease duration, retry limit, and convergence timeout.

Production API binding requires one explicit Pod interface address.
Host-process development API binding permits only loopback. Compose binds the
API to `0.0.0.0` inside its private bridge, publishes only
`127.0.0.1:${OPENCLAW_DEV_PORT:-3000}` on the host, and requires the explicit
`OCC_DEVELOPMENT_TRUSTED_BRIDGE_CIDR`. The worker never opens the API listener
and does not receive API authentication configuration.

### 2. Resolve process-local Installation and Driver state

`apps/controller/src/composition/installation-config.ts:loadInstallationConfiguration`

When `OCC_CONFIG_PATH` is set, each process reads the same trusted file and
constructs its own Installation, Compute, Configuration, and mandatory
`createIAMDriver(state)` bundle. Kubernetes Compute's
`apps/controller/src/drivers/compute/kubernetes/index.ts:validateResources` refuses
negative CPU or memory requests and limits for Gateways, Agents, and Namespace
container defaults before persistence. Signed zero remains valid; each request
must also fit its limit. The shared loader parses Backend integration
metadata but never reads an admin credential or initializes a Backend client.
`packages/occ/src/backends.ts:validateOpenShellBackend` classifies an admitted
HTTPS endpoint case-insensitively, matching both gateway transports. HTTPS still
needs bearer-token authentication to count as protected; operator TLS cannot
replace that ordinary-RPC identity. HTTP still requires the explicit NetworkPolicy
boundary and cannot carry operator TLS.
Production requires the startup file. Development may omit it: the API then
uses PostgreSQL plus the filesystem Configuration Driver rooted at
`OCC_DEVELOPMENT_CONFIGURATION_ROOT`, and the worker uses the Docker Compute
Driver. The
[Driver package loading flow](driver-plugin-loading.md) owns package
resolution, identity, validation, and trust boundaries. Installation identity
comes from server-owned singleton state, never startup YAML.

API and worker use matching logical Driver identities but separate instances.
Each IAM Driver loads current persisted policy for every identity lookup and
authorization decision. Only `api-startup.ts` reads the mounted ChatGPT admin key,
constructs `Backend<ChatGPTClient>`, and injects it into the optional
ServiceAccount Driver factory. The worker consumes only nonsecret Backend
metadata and never receives the client or admin credential. Startup validates
required member selections without scanning saved Backend references. Exact
ownership is checked when credentials or deployments are used, allowing the API
to start so stale references can be repaired. Lifecycle owners remain stable,
and controller Drivers are never exposed to tenant workloads.

If API setup fails after Installation configuration loads but before composition
takes ownership, `apps/controller/src/api-startup.ts:startApi` closes the loaded
protected Driver and credential-delivery registration. It preserves the startup
error even if cleanup fails.

### 3. Compose the API according to its persistence and execution mode

`apps/controller/src/composition/production.ts:composeProduction`

When OpenShell audit export is enabled, the API checks that the configured
pool can open at least two connections before using it. An export can occupy
one connection. A smaller pool fails startup with `DATABASE_CONFIGURATION_INVALID`.

Production [API composition](../../apps/controller/src/composition/production.ts)
opens its own PostgreSQL pool, loads the already-bootstrapped Installation and
IAM policy, validates its user session configuration, constructs the
exact bundled or installed IAM Driver with platform state, and structurally
verifies the selected Compute and Configuration Drivers. It runs a selected
Compute preflight when present; bundled Kubernetes Compute must provide one.
During Installation loading, its `validateConfiguration` checks each Gateway,
Agent and Namespace container-default CPU/memory request against its limit.
`apps/controller/src/drivers/compute/kubernetes/resource-quantities.ts:compareResourceQuantities` uses fixed-point Kubernetes
quantity ordering, including Nano rounding and BinarySI saturation. Invalid
pairs fail construction with the setting path, before Namespace or Pod creation.
Preflight warnings are emitted through the API logger and do not block
composition. Configured
[development API composition](../../apps/controller/src/composition/development-postgres.ts)
also runs optional Compute preflight before initializing authentication or
registering routes. The default unconfigured development API retains its existing
startup path. The [production startup flow](production-startup.md#4-start-private-api-and-worker-deployments)
owns the Kubernetes version decision and warning details.
For the deprecated legacy credential-egress exchange, the production and
configured PostgreSQL development APIs pass the resolved
`drivers.credential_proxy.requestCapacity` to the `OpenClawController` constructor.
`packages/occ/src/controller-composition.ts:createControllerComposition` validates
the limits again. When a protected Driver is selected, `installEgressAuthority`
calls `packages/occ/src/controller.ts:OpenClawController.createCredentialProxy` to build
the exchange registry with those limits. The worker validates the setting when
loading Installation configuration and uses the default capacity for its
provisioning controller. See the
[legacy exchange capacity reference](../reference/drivers/credential-proxy.md#request-time-capacity).
The API composition registers IAM, Compute, Configuration, and any selected API-only
ServiceAccount Driver with OCC before
[`createFastifyApp`](../../apps/controller/src/index.ts) installs authenticated,
exact-resource-authorized API routes.
Route request validators and response serializers come from
[`route-compilers.ts`](../../apps/controller/src/http/route-compilers.ts). When
[`precompile-route-schemas.ts`](../../apps/controller/src/precompile-route-schemas.ts)
has written `apps/controller/dist/route-compilers.cjs`, as the image build does, the API
loads code generated for exactly the same schema, options, Node version and lockfile
instead of compiling it; anything else compiles at start, as before. The
[development image](../../Dockerfile) copies `pnpm-lock.yaml` with ownership for
the `node` user so this startup check can read a lockfile with restrictive permissions.

Development with `OCC_DATABASE_URL` instead calls
[`composePostgresDevelopment`](../../apps/controller/src/composition/development-postgres.ts)
and loads the initialized Installation and current IAM state. In both modes,
[`scripts/bootstrap-installation.mjs`](../../scripts/bootstrap-installation.mjs)
runs before composition; the API and worker fail if that state is absent.
Credential creation, private delivery, and failure handling belong to
the [bootstrap flow](local-password-authentication.md).

When `OCC_CONFIG_PATH` is absent, it registers the bundled Docker Compute Driver and filesystem
Configuration Driver, which writes native documents under
`OCC_DEVELOPMENT_CONFIGURATION_ROOT`. Compose always supplies PostgreSQL for
the supported development path.

### 4. Verify persisted ownership and start the independent worker

`apps/controller/src/worker.ts:ControllerWorker.start`

The [worker startup module](../../apps/controller/src/worker-startup.ts) creates a
separate PostgreSQL pool. With `OCC_CONFIG_PATH`, it passes independently
constructed Compute and Configuration Drivers into
[`ControllerWorker`](../../apps/controller/src/worker.ts). Without
`OCC_CONFIG_PATH` in development, it constructs only the Docker Compute Driver;
the filesystem Configuration Driver stays API-only. The constructor rejects
mismatched selected Compute, Configuration, or IAM identities and requires the
selected factory for packaged IAM. It never constructs a ServiceAccount Driver
or ChatGPT client. It claims Namespace lifecycle plus embedded OpenClaw and
dedicated Codex AgentRevision work using the exact selected Compute Driver.

`start()` loads the existing singleton Installation, validates current native
IAM policy from PostgreSQL, and uses its stable selected bundled or installed
IAM Driver. That Driver loads current policy for every identity lookup and
authorization decision. Every worker runs available Compute preflight; production
requires it for bundled Kubernetes. The worker emits any preflight warnings
before `worker.started`; a warning does not block startup. Successful startup
emits `worker.started` with the selected `computeDriverId`; no AgentRevision
workload is admitted or started merely because the worker boots.

### 5. Hand off to request serving and durable queue processing

`apps/controller/src/worker.ts:ControllerWorker.run`

The API registers shutdown callbacks, binds its listener, and emits `listening`.
The worker registers its own shutdown callbacks, starts polling, recovers stale
claims, and emits `worker.health`. Authorized API mutations persist lifecycle
work in PostgreSQL; the worker independently claims that work and invokes its
own selected ComputeDriver under the claim's ownership and cancellation scope.

Compute prepares Namespace backing infrastructure and creates one gateway for
each deployed Agent. Default PostgreSQL-backed development uses Docker networks
and runtime containers; the bundled Kubernetes Driver prepares either an
embedded OpenClaw or dedicated Codex Agent revision, activates its exact Agent-owned
gateway route, and retires any predecessor. Reviewed installed Compute Drivers
can also be selected in development and production. Docker containers and
Kubernetes Pods are downstream tenant
runtimes, not extra copies of the API or worker. Detailed lifecycle-hook
execution begins in the adjacent
[Compute Driver lifecycle flow](compute-driver-lifecycle-hooks.md).

## Debugging and Verification

- Check the startup errors reported when no Installation ID is set with
  `node --test --test-name-pattern='production server and worker resolve singleton startup without an Installation ID' tests/integration/configuration-startup.test.mjs`.
  The API rejects the missing authentication base URL before it loads Drivers. The worker reports the unavailable PostgreSQL connection.
- Expect API `{"event":"listening",...}` and worker
  `{"event":"worker.started","computeDriverId":"..."}` events, followed by
  `worker.health`. Startup failures emit `startup-error` or
  `worker.startup-error`; stale claim failures emit `CLAIM_LOST`.
- Compare both processes' `OCC_DATABASE_URL`, production `OCC_CONFIG_PATH`, and
  selected Driver IDs/implementations. Missing singleton bootstrap, incomplete
  persisted IAM policy, mismatched Driver identity, unavailable cluster access,
  and invalid API admission configuration fail before normal operation.
- Production queue processing includes Namespace lifecycle plus embedded
  OpenClaw and dedicated Codex AgentRevision work. A real Kubernetes cluster is
  required to prove gateway or Agent workload execution; startup tests alone do
  not establish that outcome.
- With a selected ServiceAccount Driver, verify the admin key and ChatGPT client
  exist only in the API process. See [service-account coverage](../testing/slack.md#service-account-coverage)
  for the checks and their limits.

## Related docs

- [Backend-managed credential delivery](service-account-driver-credential-delivery.md)

- [Platform architecture](../design.md)
- [Controller worker operation](../reference/controller.md)
- [Controller and Installation configuration](../reference/settings.md)
- [ComputeDriver contract](../reference/drivers/compute.md)
- [Configuration Driver and Agent revision flow](configuration-driver.md)
- [Installation Driver package loading flow](driver-plugin-loading.md)
- [Compute Driver lifecycle-hook flow](compute-driver-lifecycle-hooks.md)
- [Service Account Driver credential delivery flow](service-account-driver-credential-delivery.md)
- [Kubernetes ComputeDriver](../reference/drivers/kubernetes-compute.md)
- [Docker ComputeDriver](../reference/drivers/docker-compute.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-03 03:37: Document the effective API pool minimum for OpenShell audit export. (authoring-run/9ed86b1a-84be-4f74-9801-4e74bc8e7791 - 7433bfdd5e50a406c9f3d61e24c78a1e28da6005)

- 2026-12-03 03:36: Trace worker startup to its TypeScript module. (authoring-run/b1f14829-4d55-41c6-9c26-addc3b0468ec - 7433bfdd5e50a406c9f3d61e24c78a1e28da6005)
- 2026-11-24 03:21: Document API cleanup before composition takes ownership. (authoring-run/59040b80-7a9f-4651-bf33-dd81410ba9a1 - 3ab8f42b0e1933c0d9510c3f2331d089d244ba1a)

- 2026-11-20 19:04: Refresh sources. (authoring-run/8a8bde8b-71de-4de5-80bf-e32f0e335c34 - 220f62d86ceb3dfc6f66dbee7c6f86cda50e5d05)
- 2026-11-20 18:44: Update controller construction sources. (authoring-run/38e2165b-e5b2-4007-92cf-748673a94e25 - 261eb78aef5e3ae3b61bb0a0ea7e0583b5e59371)
- 2026-11-18 01:13: Record release-metadata refusal before the migration connection. (authoring-run/9a169618-9c17-48f1-927c-556605a302b2 - 254d0a96f86744b23f2394d233f0d7728480e844)

- 2026-11-12 00:19: Give the development image runtime user ownership of the lockfile used by route compiler checks. (authoring-run/a7e18694-91f7-4a70-9555-4ef0ed62d27b - a1e00c855e88f42499d266baeea4dca599e3b227)

- 2026-11-04 20:24: Refuse negative Kubernetes workload resources before persistence. (01a12074-7896-7f63-99fe-9f42e9041d02 - 9d714d63dd7d54b2b94546616f7d8c30571d70d3)

- 2026-11-04 09:42: Remove the retired hosted Provider Account test from verification instructions; retain service-account implementation coverage. (authoring-run/390095eb-01a9-4e24-b609-791b49f19f81 - e2311f4d2250874d622ab12c2fe8588a076bd19b)
- 2026-10-23: Pass the Installation's Credential Proxy request capacity from startup to the exchange registry.

- 2026-10-21: Load the route validators and serializers the image build precompiled.

- 2026-10-18 15:15: Match protected OpenShell transport admission to case-insensitive HTTPS schemes. (authoring-run/2173f820-1bb2-47dd-8d1a-8649183da29f - bcf4fbcf0f082367910d262b1f06732b0bdd80c8)

- 2026-10-10 04:40: Refuse invalid Kubernetes resource pairs during selected Driver construction. (authoring-run/e833fed6-3411-4493-bc8a-237fef04c6b3 - 8e5a06cec7f622185222a8a7dbafe3b0a7228d9f)

- 2026-10-03 16:02: Run configured development API and worker Compute preflight before admitting work. (01a0fe72-58b2-7cc3-b770-7310f5401deb - c04093189f2ba6240f8dc431847c2f487afd11de)

- 2026-09-24 22:50: Document exact Provider and Backend migration lineage handling accompanying the compatibility migration. (authoring-run/e027d71c-4d0b-4289-bf0d-f590c14c92cb - 1985586676c42cd359b9ecc22e22ce8f0e30034d)

- 2026-09-22 04:19: Record the migration prerequisite and refusal boundary accompanying the main synchronization. (authoring-run/a9a43fbc-2e26-46d5-a17c-ea6636555547 - a7fbcdc39a1cfb1d093c2b4d1e238e39e89dae2a)

- 2026-09-17 12:56: Record generic Compute preflight warning handoff to API and worker logs. (authoring-run/a6571e7c-996e-4f11-9c4c-f61418a8d109 - 324fe2d17f3856cd1602a57e4d8aa99a34d6514c)

[Platform startup documentation history](platform-startup/history.md) preserves the original dated entries.
