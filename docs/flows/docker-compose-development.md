---
created: 2026-08-24
updated: 2026-12-19
last_updated_session: authoring-run/a2cdb6de-c85b-4543-977d-d69d798b9528
---

# Compose development flow

## Overview

`./bin/occ dev up` and `scripts/dev-up` start checkout-local development.
`internal/occdev/profile.go:ResolveProfile` defaults to
[local k3d](../guides/deploy/local-kubernetes-development.md): Kubernetes Compute
and control plane. Operators can select the Compose
control plane, or Docker Compute with OCC and PostgreSQL in Compose. The
Kubernetes profile can select the bundled OpenShell Sandbox Driver. The
launcher installs the pinned Gateway in managed mode. The worker ensures the
Workspace through the OpenShell API before reporting readiness.
Compose profiles select Docker or Podman, prepare images, and wait for migration,
bootstrap, API and worker readiness. Kubernetes-only runs equivalent checks
inside its owned cluster.
All profiles prepare HTTPS Console/Agent hosts and the loopback TLS proxy,
even without Agent native access. Cookie scope derives from those hosts;
cookie-domain settings are refused.
For Docker Compute, `scripts/dev-up` calls the hidden CLI adapter backed by
`internal/occdev/docker_browser.go:DockerBrowserEnvironment`. It reuses the
TLS generator and keeps private per-checkout certificates in the system
temporary directory across stop/start. The launcher prints the Console
URL and CA certificate path. `occ dev down` reloads the same proxy settings.
Startup proves Installation access with the retained key, not Agent deployment
or model execution.

For Docker Compute, the worker can reconcile Namespace infrastructure, but
Agent deployment stops at harness authentication admission because Docker
Compute rejects bindings. Kubernetes Agent execution continues through the
selected Kubernetes Compute Driver and the
[authenticated Agent deployment procedure](../guides/deploy/production-agents.md).

## Entry Points

- Trigger: `./bin/occ dev up [--key-output PATH] [-- COMPOSE_GLOBAL_OPTIONS...]`
  from the repository root, followed by authenticated Namespace operations.
- Source: `scripts/dev-up:require_command` and `internal/occdev/up.go:Up`.
- Assumptions: Docker Engine with Compose, or Podman with `docker-compose` or `podman-compose` (Docker Compute: `podman-compose`);
  Bash and Python 3 for the Docker profile; writable PostgreSQL
  and Configuration volumes; loopback API publication; executable `bin/occ`
  built with `pnpm cli:build`. Startup needs no model credential.

The Kubernetes profile additionally uses `compose.kubernetes.yaml`,
`internal/occdev`, k3d, and kubectl. `./bin/occ dev down` owns profile cleanup;
`scripts/dev-down` dispatches to it. When only the default or explicit state path
selects Kubernetes, `Down` checks the recorded checkout under the state lock
and refuses to stop another checkout's stack. See
[cleanup selection](../reference/cli/local-development.md) and
`internal/occdev/profile.go:chooseDownStack`.
The local Kubernetes development guide owns the operator procedure and
destructive cleanup boundary.

## Flow

```mermaid
graph TD
  A["./bin/occ dev up"] --> Checkout{"Valid checkout markers<br/>and LF module?"}
  Checkout -->|No| Refuse["Refuse before startup"]
  Checkout -->|Yes| Guard{"Development settings valid?"}
  Guard -->|No| Refuse
  Guard -->|Yes| Profile{"Compute profile"}
  Profile -->|Docker| B["Preflight host tools, resolve Podman machine connection,<br/>and inspect Compose config"]
  Profile -->|Kubernetes default| KPre["Pin engine endpoint<br/>reject existing resources"]
  KPre --> KControl{"Control plane"}
  KControl -->|Kubernetes default| KOwned["Create cluster<br/>check DNS and API<br/>select kubeconfig"]
  KOwned --> KDriver{"Sandbox Driver"}
  KDriver -->|none default| KSerial["workspace-write source build:<br/>build & import runtime first"]
  KSerial --> KCodex["Selected runtime & Codex<br/>check; install routing"]
  KSerial --> KImages["Controller, isolation check,<br/>Postgres/repo & full-access runtime"]
  KCodex --> KJoin["Join setup"]
  KImages --> KJoin
  KDriver -->|OpenShell| KOpenPrep["Import images and runtime<br/>prepare assets and routing<br/>check network isolation"]
  KOpenPrep --> KJoin
  KJoin -->|OpenShell| KGateway["Install authenticated Gateway"]
  KJoin -->|none| KOnly["Install and wait for<br/>control plane"]
  KGateway --> KOnly
  KOnly --> KProof
  KControl -->|Compose| KConfig["Claim Compose snapshot"]
  KConfig --> KStart["Default cold build or Podman<br/>bootstrap database<br/>create cluster"]
  KStart --> KSandbox{"Sandbox Driver"}
  KSandbox -->|none default| KComposeCodex["Import runtime<br/>verify Codex sandbox<br/>if workspace-write (default)"]
  KComposeCodex --> KReady["Start API and worker"]
  KSandbox -->|OpenShell| KOpenShell["Import runtime<br/>prepare Gateway<br/>and routing controllers"]
  KOpenShell --> KPrivate["Prepare private route<br/>and key/CA mounts"]
  KPrivate --> KReady
  KReady -->|OpenShell| KFinalize["Finalize routing"]
  KReady -->|none| KProof["Verify authenticated<br/>Installation"]
  KFinalize --> KProof
  KProof -->|Kubernetes only or Compose OpenShell| KNamespace["Wait for Namespace<br/>OpenShell worker ensures Workspace"]
  KNamespace -->|Kubernetes only| KPost["Check gateway isolation"]
  KNamespace -->|Compose OpenShell| KRunning["Running"]
  KPost --> KRunning
  KProof -->|Compose none| KRunning
  KRunning -->|operator runs dev down| KDown["Reuse recorded endpoint<br/>and project"]
  KDown --> KRemove["Stop reconcilers and delete<br/>owned cluster and volumes"]
  KRemove -->|success| KDone["Remove private state"]
  KRemove -->|failure| KRetain["Keep state for recovery"]
  KFailure["Kubernetes setup failure<br/>after ownership"] --> KRollback["Roll back by default<br/>retain on request or<br/>incomplete cleanup"]
  B --> C["Select quickstart runtime image or validate custom images"]
  C --> Cred["Prepare private input files and local CLI key JSON"]
  Cred --> D["Selected Compose starts PostgreSQL, migrate, bootstrap, API, and worker"]
  D --> E["Use retained key; no container extraction"]
  E --> F["./bin/occ installation get proves authenticated access"]
  F --> G["Operator creates Namespace through authenticated API"]
  G --> H["Worker claims durable Namespace operation"]
  H --> I["Docker Driver ensures owned tenant network"]
  I --> J["Namespace becomes ready"]
  F --> K["Operator requests Agent deployment on Docker Compute"]
  K --> L["Admission rejects missing or unsupported harness binding"]
  J --> M["Authorized deletion removes owned Namespace resources"]
  D -->|operator cleanup| CDown["occ dev down keeps<br/>selected engine connection"]
  M --> CDown
  CDown --> CVolumes{"--volumes?"}
  CVolumes -->|No| CKeep["Remove Compose containers and network;<br/>retain named volumes"]
  CVolumes -->|Yes| CDelete["Remove Compose containers,<br/>network and named volumes"]
```

## Execution Trace

### 1. Start and initialize the local stack

`internal/occcli/dev.go:developmentCommand`,
`internal/occdev/egress_k3d.go:CheckDevelopmentProfile`, `scripts/dev-up`

`internal/occcli/dev.go:developmentRepository` selects the nearest enclosing
checkout with an OCE module declaration and a regular `compose.yaml` file,
including a symlink to one. An absent Compose marker allows the ancestor search
to continue. A present marker that is not a regular file or cannot be resolved
stops both `up` and `down` with its exact path before profile dispatch. CRLF in
`go.mod` also stops both commands with an LF repair error. These invalid markers
cannot fall through to an outer checkout and target its stack or volumes.

Before Compute dispatch, the CLI checks protected-egress, database, and host-gateway
selectors through the existing development validators. Direct Docker script startup
calls the same check through `occ dev check-profile` before temporary-state creation
or engine probes; Kubernetes script startup dispatches to the guarded CLI.
Invalid or incompatible selections stop startup. Unset or `0` protected egress
preserves ordinary startup when its related selectors are absent.

Both shell wrappers locate the checkout with command-local `CDPATH="" cd`,
so shell search paths cannot change the selected repository or contaminate the
captured path; the delegated CLI retains the caller's original `CDPATH`.

[Docker or Podman Compose startup](docker-compose-development/startup.md) owns
engine selection, database initialization, local API admission and worker startup.

### 2. Prepare Namespace infrastructure and enforce Agent admission

`apps/controller/src/drivers/compute/docker/index.ts:DockerComputeDriver`

[Namespace execution and Agent admission](docker-compose-development/agent-execution.md)
traces authorization, network ownership, admission and cleanup.
The Driver rejects Docker API responses above 4 MiB, by declared length or
bytes received, before buffering the body.
For in-flight aborts, `DockerComputeDriver.request` preserves the error and adds
[request diagnostics](../reference/drivers/docker-compute.md#troubleshooting)
to its message. Preflight cancellation remains unchanged.

[Driver tests](../testing/docker.md#driver-regressions) call `prepareRevision` without `revision.harnessAuth`.
After [optional workspace setup](workspace-files.md#2-deployment-initializes-storage-before-execution),
`createRuntimeContainer` starts the container. `waitForHealthyContainer` checks a monotonic
clock before each poll. On timeout, `createRuntimeContainer` tries to stop and remove
the container, then rethrows the timeout.

### 3. Clean up Docker or Podman Compose

`internal/occdev/down.go:Down`, `internal/occdev/down.go:podmanComposeArgs`

`occ dev down` uses the selected engine and forwarded Compose project and file
options, including after partial startup. Podman keeps the caller's connection;
its reported API socket sets `OCC_CONTAINER_ENGINE_SOCKET` only to resolve the
worker mount, never replacing the host connection with a macOS VM socket. An
unavailable engine or invalid socket fails cleanup.

Compose removes its project containers and network. With `--volumes`, it also
removes project volumes. Down leaves local service-key copies and Docker Compute Namespace
networks in place because the Compose project does not own them. See
[safe development shutdown](../guides/deploy/local-operations.md#stop-development-safely).

### 4. Start and clean up Kubernetes development

`internal/occdev/up.go:Up`, `internal/occdev/down.go:Down`.

See the [Kubernetes startup and cleanup trace](docker-compose-development/startup.md#12-select-kubernetes-development-and-preserve-cleanup-ownership)
for profile selection and cleanup through the recorded engine.

`internal/occdev/openshell_k3d.go:upK3d` creates the cluster, checks DNS, and
selects kubeconfig. With Sandbox Driver `none`, default `workspace-write`
source builds build and import runtime serially first; selected runtimes import
in the [Codex](docker-compose-development/startup.md#kubernetes-only-startup)
branch before routing. `danger-full-access` skips Codex checks and builds or
imports runtime in the parallel image branch after controller, PostgreSQL, and
repository imports, alongside routing. Controller import precedes network
checks, overlapping remaining imports. Failure cancels siblings and rolls back;
`OCC_DEVELOPMENT_KEEP_ON_FAILURE` retains the stack for `occ dev down`. Both
Drivers join before platform install and readiness, then check Gateway
isolation.

Compose cold builds and Podman bootstrap before cluster setup; with a selected
runtime, Docker overlaps bootstrap with cluster setup and OpenShell controllers
with runtime setup. Private routing joins all branches. See [startup details](docker-compose-development/startup.md#13-bootstrap-occ-create-k3d-and-prepare-runtime-configuration).

`internal/occdev/kubernetes.go:importDevelopmentImage` exports each selected
image to its own temporary archive, with an explicit Linux platform on Docker.
`internal/occdev/k3d_import.go:importArchiveDirect` streams it into
k3d, retrying only its known closed-stream race, three times at most. The launcher
resolves the imported digest from containerd, rejects missing or ambiguous
results, and removes the archive. Tagged builds share this path.
`internal/occdev/registry_k3d.go:pullDevelopmentImage` pulls digest-pinned
`OCC_DEVELOPMENT_IMAGE_REGISTRY_CONTAINER` images instead; `state.json` records
the registry attachment for `occ dev down` to detach. Kubernetes-only uses its
owned k3d network; Compose uses its exact recorded Compose network and selects
only a runtime image with the current checkout label. Both detach after imports
and on rollback, including recovery after interrupted startup.
State rewrites set mode `0600` so recovery can read `state.json` under
restrictive umasks.
For Kubernetes-only OpenShell, the image branch imports runtime after PostgreSQL
and optional repository images, then prepares Agent Sandbox assets while network
checks finish; platform install and credentials wait for every branch, keeping
builds serial and runtime before smaller assets.

### 5. Prepare the optional OpenShell development profile

`internal/occdev/openshell_k3d.go:upK3d`,
`internal/occdev/openshell.go:prepareOpenShell`,
`apps/controller/src/drivers/sandbox/openshell/managed.ts:ensureNamespace`

With `OCC_DEVELOPMENT_CONTROL_PLANE=kubernetes`, the launcher skips Compose.
It pins K3s and OpenShell 0.1.11, installs PostgreSQL, OCE and one Gateway in
`oce-system`, and exposes only the admitted API proxy on loopback. The default
pairs OCC TokenService with native OpenShell delivery for
[Source-backed Git](agent-repository-credentials.md#tokenservice-git).

With `OCC_DEVELOPMENT_CONTROL_PLANE=compose`, Compose runs PostgreSQL,
migration, bootstrap, API, and worker while the central Gateway runs in
`openshell-system` on a fixed NodePort bound to the owned container network.
Before starting API and worker, the launcher installs pinned Envoy Gateway,
mints gateway TLS in Go (applying TLS/CA Secrets, writing the public CA and
service key), and renders Helm routing with `tlsMode: existingSecret`. The
Installation targets the k3d node name and Envoy HTTPS NodePort; post-start,
the launcher reapplies Envoy ingress with controller, worker, and node `/32`
addresses. In both modes, the worker reconciles the bootstrap Namespace via
Compute and ensures its Workspace via the OpenShell API; OpenShell creates a
separate Harness namespace on first Sandbox placement. Startup awaits OCE
Namespace readiness. See the
[OpenShell flow](openshell-sandbox-provisioning.md#0-create-the-development-control-plane).

<a id="6-start-protected-openshell-transport"></a>

### 6. Start authenticated OpenShell transport

`internal/occdev/egress_k3d.go:protectedEgressSelection`,
`internal/occdev/openshell_k3d.go:installDevelopmentPlatform`,
`apps/controller/src/backends/openshell/gateway-client.ts:createClient`

`internal/occdev/openshell.go:installOpenShellGateway` enables native PKI,
TLS, mTLS and authentication for every Kubernetes-only OpenShell installation.
`openShellBackendConfiguration` selects HTTPS and client certificates;
`installKubernetesControlPlane` projects them into the API and worker through Helm.
The default profile registers no static-inference middleware and waits for the
Gateway before installing OCE. It needs no corrective Gateway upgrade or Pod deletion.

New protected static-inference launches are retired: `CheckDevelopmentProfile`
and direct Kubernetes startup (`protectedEgressSelection`) reject
`OCC_DEVELOPMENT_PROTECTED_EGRESS=1` and any
`OCC_DEVELOPMENT_OPENSHELL_HOST_GATEWAY_IP` (even empty) before provisioning
without fallback. Unset, empty, or `0` protected-egress selections keep ordinary
startup; malformed values fail validation.

For an existing installation, keep the recorded state and ownership evidence
for cleanup. Legacy protected fields remain readable in cleanup receipts but
do not configure startup.

The chart projects the administrative client certificate into API and worker
only. The Backend supplies it to verified gRPC TLS for DNS or exact-IP server
identities. Service traffic keeps its separate scoped bearer identity. For
separately prepared production installations with an authority, the API alone
receives authority TLS and the issuer public key; selected Gateway and supervisor
Pods can reach that listener through narrow NetworkPolicies. See the
[Backend authentication boundary](../reference/backends.md#openshell-gateway).

`selectedDevelopmentDatabase` validates an optional disposable database name
before effects. `installKubernetesControlPlane` uses that name in creation, readiness,
migrator and application URLs. Bootstrap, API and worker share the limited
application-role URL. `internal/occdev/bootstrap.go:prepareBootstrapCredentials`
creates private inputs and CLI JSON outside the checkout.
`installKubernetesControlPlane` precreates the bootstrap Secret;
`verifyBootstrapKey` discovers the Installation ID through the API. See
[startup](docker-compose-development/startup.md#3-initialize-before-starting-the-api-or-worker)
for projection and key-export boundaries. Unselected profiles retain the existing database and
transport defaults. The [retirement notice](../guides/deploy/local-openshell-images.md#select-the-protected-profile)
describes accepted selectors.

## Debugging and Verification

- Default `./scripts/dev-up` reports
  `Deployment: Kubernetes only`, `Compute Driver: Kubernetes`,
  `Sandbox Driver: none`, a private kubeconfig and the k3d context. The
  Kubernetes worker has no engine socket mount.
- `OCC_DEVELOPMENT_COMPUTE_DRIVER=docker ./scripts/dev-up` reports
  `Compute Driver: Docker (control-plane preview; it cannot deploy Agents)`,
  the API URL, Installation ID and service key file. The printed command checks
  authenticated access.
- The [Kubernetes-only OpenShell test](../testing/openshell.md#test-setup-and-cleanup)
  checks `oce-system/openshell-gateway`, the Agent Sandbox CRD and the managed
  Workspace. It reads the Workspace through the Gateway API and checks a model
  reply in a browser with an OIDC fixture. OpenShell rejects unsupported
  `secretKeyRef` environment variables.
- With `OCC_DEVELOPMENT_CONTROL_PLANE=compose`, OpenShell startup reports
  `Control plane: Compose`. The launcher retains the private Compose snapshot,
  installs the Gateway in `openshell-system` and programs
  `oce-system/openclaw-enterprise-agent-gateways`. The worker ensures the bootstrap Namespace's managed
  Workspace during reconciliation. `installation.yaml` contains the Envoy NodePort endpoint. Only
  the controller and `worker-kubernetes` receive `gateway-api-key` and
  `gateway-ca.crt` mounts.
- Docker Compute on Podman startup verification should show Podman as the
  selected engine, mount only its reported API socket into the worker, and
  complete the same authenticated Installation proof without a `docker` alias.
  The [startup flow](docker-compose-development/startup.md) documents the macOS
  prerequisite.
- `<engine> network ls --filter label=org.openclaw.enterprise.compute-driver=docker`
  should show the owned network for a ready development Namespace.
- Docker Compute Agent deployment must reject a missing or unsupported harness binding before
  workload creation. A worker `OPENAI_API_KEY` cannot make it supported.
- Retained Docker/Podman model suites currently cannot pass through this admission
  boundary. See [Docker test status](../testing/docker.md); old model-turn evidence
  does not establish current support.
- Namespace deletion removes its owned resources while preserving unrelated ones.
- The [real Compose cleanup case](../testing/docker.md#verify-compose-cleanup)
  verifies the compiled CLI against a partially started project, including volume
  retention and explicit deletion on the selected engine connection.

## Related docs

- [Development and production deployment](../guides/deploy.md)
- [Local Kubernetes development](../guides/deploy/local-kubernetes-development.md)
- [Quickstart](../guides/quickstart.md)
- [Docker Compute Driver](../reference/drivers/docker-compute.md)
- [Kubernetes Agent deployment and TUI](../guides/deploy/production-agents.md)
- [Controller worker flow](controller-worker.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-19 08:13: Trace Docker readiness timeouts. (authoring-run/a2cdb6de-c85b-4543-977d-d69d798b9528 - fe3665ccf99fe76df37ab39df84c5e81b0b9d77c)
- 2026-12-14 12:22: Use native Git for OpenShell development. (authoring-run/87a4d8e9-0945-4eaa-889e-9e3df9523f2d - 50a8b078fc)

- 2026-12-03 21:52: Check the recorded checkout when only the state path selects cleanup. (authoring-run/b26d6cc5-26c0-4a3d-9f0f-413fbaf635a9 - 79d08140e11ca72b7593159d024ee2bef31c3533)
- 2026-12-03 11:02: Retain the OpenShell 0.1.11 pin with the managed Workspace profile. (authoring-run/489ab2b3-7eba-4137-8fd8-7502b8dd4ed8 - 1a197ac46398b8fd3f0cdca9c9f0d517e9ea1505)
- 2026-12-02 14:21: Trace managed Workspace reconciliation in both local OpenShell profiles. (authoring-run/ab9a7946-0f73-4d92-8b13-d072ab588326 - 8311e22fa930b8080b18a27de9d3b2382c8da120)
- 2026-12-02 09:37: Pin OpenShell 0.1.11. (authoring-run/6b7430b0-7515-43bc-9a7c-e7e67f5540a8 - a3b9c544caa2d8a74afa0613f62f5bb1e49bfeb8)
- 2026-11-23 06:11: Correct startup ordering, defaults and OpenShell verification. (authoring-run/6fb5b1fd-3462-4afa-b59a-da8a6412cdfe - 7e51be77638e6784b75a12f2b4b5c6fc3c0222c4)

- 2026-11-16 13:04: Remove RuntimeClass and PSA setup. (01a1e535-91ca-7273-913f-aaacfd69c1c2 - edbe5ec43)

- 2026-11-16 09:42: Trace local credential preparation instead of bootstrap-volume extraction in the accompanying uncommitted implementation. (authoring-run/e8039d10-1e3b-41aa-82f2-0d2c709b421f - 81ab0a9fbe38cd2eea88f599a5e0ac9aad9c4f92)

- 2026-11-11 03:59: Limit Compose shutdown to its project. (authoring-run/f416a831-2d60-4973-af5c-9f0bf35a8899 - 5ee1a6b2650e988ddd2f03ded0142dba685ca504)

- 2026-11-10 22:18: Identify in-flight Docker request aborts while preserving caller cancellation and cleanup. (authoring-run/a9d9f372-a4a3-4832-9356-328d27967ab2 - ee73157fdf2982a8e0eab3dcb22d8ff9cf87fbd0)

- 2026-11-08 05:18: Reject invalid or unresolvable Compose markers before development dispatch. (authoring-run/2c3fb5d2-955a-471d-a236-332a4bdb34c2 - 2b6201f1bd74549ffb38bfa910d00b49e6ebc07c)

- 2026-11-06 20:03: Refuse a nearest CRLF checkout before startup or cleanup can select an outer stack. (authoring-run/b63d4772-19f9-4e46-8f8e-bd52bd2ea26f - 7cc3f1b9f2b372bf6da57a980d03eeebf8256506)

- 2026-11-04 20:46: Overlap selected-image setup while retaining joined readiness and rollback gates. (authoring-run/4dc828f0-0acc-4001-b6e2-3f57824db925 - 7951de4edf7abadc02725484771bcd6207ed9b9d)

- 2026-11-04 08:53: Remove retired local authority provisioning and retain authenticated Gateway readiness and recorded-state cleanup. (authoring-run/a8b6b1f4-19b7-48f0-bb5b-f86a5dcf62a9 - d0421ca03868db643faa8ba2d13e784fc637cc2e)

- 2026-11-02 13:31: Separate default authenticated Gateway bootstrap from opt-in static inference; accompanying launcher changes. (01a19d8b-33a8-76c0-9817-521a7f10626d - f5bef23f5796c2c3421189c79e6508079257cfd5)

- 2026-10-30 16:09: Reconcile patched OpenShell documentation with capability-based repository admission. (authoring-run/9aae796b-aac3-4058-99fd-5d9f4d403d4f - 87d52638bda95e06820328e244ba2ad9960df1c4)

- 2026-10-30 10:12: Select paired OpenShell 0.1.6 and preserve guarded preview admission. (authoring-run/9d2efbc4-c4d4-4678-a191-7b23d350a008 - 319e24a88facddd38a883bdfd5b226652d2a6e26)

- 2026-10-28 21:21: Select paired OpenShell 0.1.6 inputs without widening credential preview admission. (authoring-run/cc92d8d2-ac00-488a-a581-bba758672967 - aa2cfe543b3bba361679e7e1a3028c3327d2c388)

- 2026-10-15 23:41: Isolate development-wrapper path resolution from CDPATH while preserving the CLI environment. (authoring-run/92de1204-326a-4c11-a868-5b3f1b9de0c1 - 04514330688378316bd0641b8d5560da56aeff85)

- 2026-10-14 18:14: Bound declared and streamed Docker API response bodies before complete buffering. (issue-2406 - 1fc3258afdd73b2888c524092b988a2110449bbb)

- 2026-10-14 17:03: Validate protected development selectors before CLI dispatch and direct Docker script effects. (authoring-run/5607c5fd-a268-466b-a5c9-93e0cc984807 - 3fba9be5bae09aa9c33483a768221f44079edc3b)

- 2026-10-14 16:11: Add the default-off protected OpenShell launch, native mTLS credential ownership, authority-first readiness and disposable database selection. (authoring-run/b0bd473e-3b1d-44cc-a1b1-4a1d411a1829 - 126b6a1b13b48281aee5d3ca4d476ec75da8a24a)

[Compose development documentation history](docker-compose-development/history.md) preserves the older dated entries.
