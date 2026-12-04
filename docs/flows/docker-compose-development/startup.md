---
created: 2026-09-09
updated: "2026-12-04 04:02"
last_updated_session: "authoring-run/db3efdc1-4018-4959-8902-219133c88880"
---

# Compose development startup

## Overview

`scripts/dev-up` runs PostgreSQL, migration, bootstrap, API, and worker in Compose
or an owned k3d cluster, by default the Kubernetes-only profile
(`internal/occdev/profile.go:ResolveProfile`). Startup requires authenticated Installation and
bootstrap Namespace readiness, plus Workspace readiness for OpenShell.

## Entry Points

- Trigger: `./scripts/dev-up [--key-output PATH] [-- COMPOSE_GLOBAL_OPTIONS...]`.
- Source: `scripts/dev-up:require_command`
- Source: `internal/occdev/up.go:Up`
- Source: `internal/occdev/openshell_k3d.go:upK3d`
- Assumptions: the checkout-local OCC CLI is built; the selected container
  engine is running; Kubernetes profiles also have k3d, kubectl, and, on Podman, root or a
  [rootful machine](../../guides/deploy/local-kubernetes-development.md#start-the-profile); Kubernetes-only and OpenShell
  profiles require Helm, and OpenShell requires its pinned or selected assets.

## Flow

```mermaid
graph TD
  A["<b>Start development</b><br/>scripts/dev-up"] --> B{"<b>Compute Driver</b><br/>Docker or Kubernetes"}
  B -- "Docker" --> C["<b>Render Compose</b><br/>Validate publications"]
  B -- "Kubernetes" --> D{"<b>Control plane</b><br/>Compose or Kubernetes"}
  D -- "Kubernetes (default)" --> E["<b>Owned k3d stack</b><br/>PostgreSQL and OCE"]
  D -- "Compose" --> F["<b>Hybrid stack</b><br/>Compose OCC and k3d Compute"]
  C --> G["<b>Prove Installation</b><br/>Authenticated service key"]
  F --> F2{"<b>OpenShell selected?</b>"}
  F2 -- "No" --> R["<b>Resolve Pod proxy source</b><br/>Bound bridge-route queries"]
  F2 -- "Yes" --> F3["<b>Expose browser endpoint</b><br/>Loopback HTTPS console and Agent hosts"]
  F3 --> F4["<b>Admit exact browser origin</b><br/>Trusted bridge peer only"]
  F4 --> R
  F3 --> H["<b>Own Workspace</b><br/>OpenShell operator mode"]
  E --> R
  R -- "Validated cni0 source" --> G
  R -- "Deadline or query failure" --> X["<b>Fail startup</b><br/>Skip Installation writing"]
  E -- "OpenShell" --> H
  G -- "Password-only" --> I["<b>Record cleanup</b><br/>Exact engine and resources"]
  G -- "Canceled" --> J["<b>Fail startup</b><br/>Clean owned resources"]
  H --> I
  E -- "Optional Keycloak profile" --> K["Provision Keycloak, TLS and Pod DNS"]
  K --> G
  G -- "Keycloak ready" --> L["Second Helm pass: OIDC and recovery-only passwords"]
  L --> M["Attach Alice to the existing administrator"]
  M --> I
```

## Execution trace

### 1. scripts/dev-up: host preflight and runtime image selection

`scripts/dev-up:require_command`, `internal/occdev/up.go:Up`,
`internal/occdev/compose.go:AnalyzeCompose`,
`deploy/runtime/Dockerfile`

Build `bin/occ` with `pnpm cli:build`; arguments after `--` go to Compose.
[Step 12](#12-select-kubernetes-development-and-preserve-cleanup-ownership) covers Kubernetes Compute.
Compose Kubernetes requires Node without a Sandbox Driver.

Engine and Compose probes select Docker or Podman despite `docker` aliases.
Podman Compose requires `yq` v4. Docker Compute pins `podman-compose` for
startup and cleanup. Compose with Kubernetes Compute honors `PODMAN_COMPOSE_PROVIDER`,
defaulting to `docker-compose` then `podman-compose`. It uses absolute paths, omits
`--project-directory`, and cleans up directly through Podman. Native rootful Podman
on Linux needs its API socket (`sudo systemctl start podman.socket`). Kubernetes
startup pins the host endpoint as `DOCKER_HOST`. Explicit `-f FILE`, `-fFILE`, `-f=FILE`, `--file FILE`, or
`--file=FILE` overrides `COMPOSE_FILE` and defaults. Attached short options become
`--file=FILE` to avoid Podman's help parser. Empty or missing values fail before rendering.

Docker Compose renders JSON; Podman YAML converts privately to JSON. `./bin/occ dev analyze-compose` enforces loopback controller and database
publications and resolves Docker runtime image selection. The final `compose.podman.yaml` override
mounts Podman's reported API socket at `/var/run/docker.sock` in the worker.
Docker Compute disables worker SELinux process labeling to avoid socket relabeling;
other services retain confinement. Migration, bootstrap, API, and worker share one image. `dev-up` builds through migration,
uses `--no-build`; Docker uses `up --build`. Configuration/credentials remain private.
`command.go` and `k3d_import.go` report monotonic durations through `timing.go`. See
[local command diagnostics](../../reference/cli/local-development.md);
concurrent durations can overlap.

`dev-up` builds missing default `openclaw-enterprise-runtime:quickstart` images from
`deploy/runtime/Dockerfile`. Custom images must exist; partial selection fails.
[Rebuild and verify](../../../deploy/runtime/README.md#rebuild-an-existing-image)
after recipe edits: tags survive changes. The recipe controls plugin/gateway/Codex compatibility. Startup proves no model turns.

### 2. compose.yaml:services.postgres and services.migrate

`compose.yaml:services.postgres`, `compose.yaml:services.migrate`

Compose starts PostgreSQL with the local `occ_postgres_data` volume. Local-only
administrator credentials initialize the database; checked-in SQL creates the
less-privileged `occ_migrator` and `occ_app` roles.

Through Compose, `dev-up` runs migration after PostgreSQL, using
`OCC_MIGRATION_DATABASE_URL` and Drizzle. API and worker never use the migrator
or PostgreSQL administrator URL.

### 3. Initialize before starting the API or worker

`compose.yaml:services.bootstrap`, `scripts/bootstrap-installation.mjs`

Docker Compute refuses retained PostgreSQL volumes;
[recover the original key](../../guides/operate/local-setup-troubleshooting.md#docker-compute-reports-existing-postgresql-storage).
After migration, bootstrap creates administrators, Installation, IAM, audit,
service key, and a `provisioning` Namespace. Launchers authenticate before CLI export.

`scripts/dev-up` and `internal/occdev/bootstrap.go:prepareBootstrapCredentials`
resolve Compose passwords. For Docker Compute, `internal/occdev/bootstrap_mounts.go:prepareServiceMounts`
assigns each private bootstrap or browser-proxy TLS copy to its reader's UID/GID.
`internal/occdev/command.go:invokeComposeCommand` builds each reader before `--no-build` creation.
`internal/occdev/bootstrap_mounts.go:composeServiceContainerID` requires one match.
Docker queries the service. Podman filters the project listing by service label.
From mount preparation onward, failures retain the directory. Originals stay host-owned and `0600`.
Compose projects bootstrap-only copies; Kubernetes-only setup precreates its
Secret with a random default password before Helm. Migration, API and
worker receive neither credential. API/worker load committed state after initialization. See [bootstrap credentials, concurrency and recovery](../local-password-authentication.md).

### 4. The API admits only local development traffic

`apps/controller/src/api-startup.ts:startApi`,
`apps/controller/src/composition/development-postgres.ts:composePostgresDevelopment`,
`apps/controller/src/drivers/configuration/filesystem/index.ts:FilesystemConfigurationDriver`

The API starts in `NODE_ENV=development`, binds inside the Compose network, and
publishes its host port only on `127.0.0.1`. `OCC_AUTH_SECRET` signs user
sessions and `OCC_AUTH_BASE_URL` fixes the cookie origin. The API and initializer
accept HTTP(S) origins on `localhost`, `127.0.0.1`, or `[::1]` in development.

Development accepts the explicitly configured Compose bridge CIDR as local
control-plane traffic, while non-loopback clients, forwarded headers,
caller-supplied identity headers, bearer credentials, and trusted-proxy claims
remain rejected.

`scripts/dev-up` wraps the retained raw key as JSON containing `data.key`, without
container extraction. `--key-output` requires an absent file in a private
directory; omission creates a temporary directory. Setup never overwrites files,
prints credentials, or bootstraps replacement keys.

After readiness, `./bin/occ installation get` discovers the server-owned
Installation ID. Local key JSON has no Installation metadata. `apps/controller/src/auth/index.ts:ControllerAdmissionVerifier.verify`
resolves the Installation-scoped service administrator; IAM authorizes each
operation. The [service-key flow](../service-api-keys.md#3-verify-the-credential-and-enforce-its-fixed-identity-scope)
owns admission and `401` rejection without cookie fallback.

When `OCC_CONFIG_PATH` is absent, PostgreSQL-backed development selects the
filesystem Configuration Driver from `OCC_DEVELOPMENT_CONFIGURATION_ROOT`.
Compose sets that root to `/app/.development/configurations` and backs it with
the `occ_configuration_data` named volume, mounted only into the controller.
PostgreSQL remains the OCC metadata system of record.

<span id="5-the-worker-selects-docker-compute-and-claims-durable-work" class="anchor-alias"></span>

### 5. The worker selects Docker Compute and claims queued operations

`apps/controller/src/worker-startup.ts:configuration`,
`apps/controller/src/drivers/compute/docker/index.ts:DockerComputeDriver.preflight`,
`apps/controller/src/drivers/compute/docker/index.ts:DockerComputeDriver.request`

Once the controller is healthy, the worker shares its application-role
`OCC_DATABASE_URL`. `OCC_CONFIG_PATH` selects the trusted Drivers. Without it,
development uses `compute-docker-development` (`docker-local`).

Docker preflight checks engine ping, version and images. Interrupted requests
fail without retry. The 10-second deadline and claim cancellation still apply.
Complete responses undergo status and JSON validation.

The worker loads the Installation, validates IAM and polls PostgreSQL. Readiness
confirms durable claims. Before Compute it reauthorizes the original actor.
Only the worker has engine access.

<span id="default-kubernetes-only-startup"></span>

### Kubernetes-only startup

`internal/occdev/openshell_k3d.go:upK3d`,
`internal/occdev/gateway_k3d.go:installDevelopmentRoutingControllers`,
`internal/occdev/repository_k3d.go:enableDevelopmentRepository`.

Before tools or state creation, `upK3d` requires a Namespace DNS label of at most
63 characters. Cleanup accepts longer historical names but checks ownership and
deletes only the recorded cluster through its endpoint.

Both k3d profiles use legacy iptables and honor an explicit IPv4 node resolver
without changing host DNS. Linux Docker selects the first glibc nameserver.
`internal/occdev/node_dns_k3d.go:checkDevelopmentNodeDNS` fails startup on
refused node DNS. Kubernetes-only startup imports matching OCE images.

Without OpenShell, startup verifies pinned cert-manager and Envoy manifests,
waits for the k3s Gateway API CRDs, then installs Envoy before rollback on
failure.
`internal/occdev/gateway_k3d.go:waitDevelopmentCRDEstablished` polls each CRD
until `Established`, a `kubectl` error, or timeout. Before gateway proxy trust,
`internal/occdev/network_k3d.go:verifyDevelopmentNetworkPolicy` checks allowed
and denied Pod traffic with credential-free Pods and a temporary policy, then
rechecks Driver policies after bootstrap creates the initial gateway Namespace.
Probe Pods use short grace periods and UID-preconditioned deletes. Cleanup waits
for selector-matching Pods before removing their egress policy; probe or cleanup
failure fails startup. Checks are point-in-time and single-node.

With `OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE=danger-full-access`,
`internal/occdev/kubernetes.go:prepareDevelopmentCodexSandbox` returns no custom
profile and reports workspace-write proof not applicable/not performed. Startup
does not verify containment; real Agent QA must. Requires Sandbox `none`;
presets are unchanged. See [development verification](../../guides/deploy/codex-sandbox.md#explicit-container-only-development-verification).

In default workspace-write mode, before Installation,
`scripts/prepare-development-codex-seccomp.ts` probes
`RuntimeDefault` in a credential-free Pod. Confirmed denial triggers
[verified, content-addressed Localhost profile derivation](../../guides/deploy/local-kubernetes-development.md#start-the-profile).
Failure triggers cluster rollback. On readiness failure, writable stderr receives
`OCE_CODEX_SECCOMP_READINESS_FAILURE` before cleanup with operation
`runtime-default-pod-readiness` and a recognized waiting reason or `null`.

Startup awaits Gateway, certificate and proxy Pods. Envoy sources must match the
node's Pod CIDR; tenant ingress admits only the Gateway's exact proxy peer.

Loopback HTTPS uses a per-installation CA whose leaf covers only its console
and Agent hosts. API and browser NodePorts publish only on host loopback; the CA
key stays private. `internal/occdev/openshell_k3d.go:upK3d` prints
[required browser trust instructions](../../guides/operate/troubleshooting.md#the-local-console-reports-a-certificate-error)
beside the URL and public CA path. Stack readiness does not establish browser trust.

### 12. Select Kubernetes development and preserve cleanup ownership

`internal/occdev/command.go:selectEngine`,
`internal/occdev/command.go:pinEndpoint`,
`internal/occdev/command.go:podmanEndpoint`,
`internal/occdev/up.go:Up`.

Startup resolves Docker context or Podman socket. It verifies Podman's API and sets
k3d's `DOCKER_HOST` and engine-host `DOCKER_SOCK`. State pins the endpoint,
project, and cluster for cleanup.

Startup refuses existing resources. `internal/occdev/compose_config.go:resolveCompose`
resolves inheritance, environment files, interpolation, and absolute paths.
`Up` reads the resolved setup password, then removes its extension before saving
the Compose snapshot. Credential preparation follows exclusive state creation.
`internal/occdev/compose.go:AnalyzeCompose`
validates publications; `internal/occdev/up.go:validateResourceOwnership` rejects
external or unscoped networks and volumes. Exclusive `0700` state creation
precedes resources. `setKubernetesBridgeGateway` preserves an explicit gateway
or selects the subnet's first usable address. A private Compose snapshot pins
startup and cleanup against later `.env` edits. The provider validates the snapshot
before creating resources. For `podman-compose`, the launcher and QA fixture enforce
`x-podman.in_pod: false` with `--in-pod=false`, overriding shell or `.env` settings
that could create an untracked Pod.

`internal/occdev/compose.go:prepareComposeBootstrapSQL` snapshots default SQL as
`0644` for PostgreSQL. Only the default read-only bind, including checkout aliases,
is redirected; custom and writable mounts and original permissions stay unchanged.
State remains `0700`. Cleanup removes the copy. Pre-start failures remove incomplete
state despite `OCC_DEVELOPMENT_KEEP_ON_FAILURE`; retention requires a recoverable
snapshot and resource startup.

Kubernetes-only mode enters `internal/occdev/openshell_k3d.go:upK3d` before Compose rendering.

`internal/occdev/repository_k3d.go` validates inputs. After authenticated bootstrap
and Namespace readiness, it binds the server-assigned Namespace ID, generates CA
and exact-host certificates, and upgrades Helm with Kubernetes inputs, Repo Driver
and worker sidecar. Discovery checks approved references and profiles. See
[required inputs](../../guides/deploy/local-repository-credentials.md#prepare-the-approved-inputs).

### 13. Bootstrap OCC, create k3d, and prepare runtime configuration

`internal/occdev/up.go:Up`, `internal/occdev/kubernetes.go:writeKubeconfigs`,
`internal/occdev/openshell.go:prepareOpenShell`.

`internal/occdev/bootstrap_mounts.go:prepareBootstrapMounts` excludes builds
from the startup timeout, applying it separately to creation
(`--no-start --no-build`) and lookup. `internal/occdev/command.go:composeServiceIDArgs`
includes stopped containers. Exactly one must match project and service labels,
plus `com.docker.compose.oneoff=False` for Docker.
`internal/occdev/compose_process_unix.go:ownComposeProcessGroup` drains descendants
on cancellation or completion. Unconfirmed termination stops readiness retries
and preserves state without rollback.

With Docker and a selected runtime, bootstrap and cluster setup overlap after
PostgreSQL creation. After kubeconfig, OpenShell overlaps
`internal/occdev/gateway_k3d.go:installDevelopmentRoutingControllers` with runtime
import and OpenShell installation. Both finish before routing resolves PostgreSQL
and starts OCC. Failure drains siblings before rollback. Cold builds and Podman
install routing afterward.

Cert-manager and Envoy install concurrently, with checksum, CRD and rollout checks
before GatewayClass acceptance or routing. Envoy waits for k3s-owned Gateway API CRDs.
Without OpenShell, `OCC_DEVELOPMENT_K3S_IMAGE` selects the node
image; its default `+v1.35` resolves the latest 1.35 patch. An explicit
image skips lookup. OpenShell uses its pinned image in both control-plane modes.
Cluster creation binds the API to loopback and preserves the default kubeconfig
and current context. Both profiles use
`internal/occdev/kubernetes.go:developmentImageGCArgs` to retain local images
(high threshold 100, low threshold 99). Disk-pressure eviction stays enabled.

Non-root API/worker containers receive read-only configuration and kubeconfig
for the TLS-verified load balancer, without engine access. Host kubeconfig stays private.

`importRuntime` builds source images with an optional [CA secret](../../reference/settings/development.md)
or reuses existing images.

`internal/occdev/kubernetes.go:engineImageReference` resolves Podman and Docker
names, defaults to `:latest` and requires one match. `importDevelopmentImage`
pulls recognized digest-pinned references directly from the development registry. Otherwise,
`internal/occdev/k3d_import.go:resolveDevelopmentPlatformChild` prefers the
platform child. Only Docker filters exports without a distinct child.
`prepareDevelopmentImageArchive` names the image in a private archive and
checks cancellation between payload reads. If copying is cancelled, the caller
skips import and tries to remove its files. Import preserves host tags, records
node digests and reports cleanup failures.
`internal/occdev/status_proxy_k3d.go:developmentStatusProxySource` reads node
inventory with caller context before `writeInstallation`.

`internal/occdev/up.go:poll` bounds route commands to two minutes.
`developmentStatusProxyCidr` requires one non-network IPv4 `cni0` source in the Pod
CIDR and returns `/32`. Errors or cancellation prevent Installation writing and trigger cleanup.

`internal/occdev/kubernetes.go:writeInstallation` selects Kubernetes Compute,
Configuration, and Secret Drivers with native IAM. It registers the OpenClaw
and curated Codex catalogs. Without OpenShell, it enables default Presets.
It sets the transport Secret prefix, Gateway storage class, and memory limits
of 4 GiB per Gateway and 6 GiB per Harness.

With OpenShell, `internal/occdev/up.go:Up` writes the kubeconfig, then creates
`oce-installation-secrets` for the OCC TokenService custody marker before API
startup. Creation failure aborts startup; deleting the owned cluster removes it.

Compose installs OpenShell in k3d operator workspace mode; see the
[OpenShell provisioning flow](../openshell-sandbox-provisioning.md#0-create-the-development-control-plane).

`internal/occdev/compose_routing.go:prepareComposePrivateFiles` builds selected services
before `--no-build` startup. Both Compose Kubernetes profiles assign browser TLS
files to the proxy UID/GID; OpenShell routing files use the API/worker UID/GID.
Ownership follows each reader's image and Compose user setting, preserving mode `0600`.

The hybrid snapshot adds `compose.native-admin.yaml`. Its CA signs only the
installation's console and wildcard Agent hosts. `browser-proxy` terminates loopback
HTTPS; Agent `ClusterIP` Services remain behind Envoy.

`apps/controller/src/composition/development-postgres.ts:composePostgresDevelopment`
passes `OCC_AUTH_BASE_URL` to admission. `apps/controller/src/index.ts:createFastifyApp`
requires its exact Host and optional exact Origin from loopback or trusted development
CIDRs. Sibling hosts, other Origins, forwarded headers, and untrusted peers fail
before identity resolution.

### 14. Prove readiness and clean up the owned Kubernetes profile

`internal/occdev/up.go:waitReady`,
`internal/occdev/bootstrap.go:verifyBootstrapKey`,
`internal/occdev/down.go` (`Down`, `cleanup`),
`internal/occdev/state.go:readState`.

Once API/worker are ready, `verifyBootstrapKey` authenticates with
`bootstrap-client-key.json` for the Installation ID before exclusive CLI export.
Cancellation triggers cleanup. OpenShell waits for Namespace and Workspace
readiness. Readiness and repository discovery use `occclient.Client.WithContext`
deadlines. Both Compose Kubernetes profiles verify the HTTPS session route using
the generated CA and console name.

Kubernetes profiles set `k3d cluster create --timeout` from
`OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS`. Node readiness timeout aborts startup.

If chmod, writing or closing fails, `internal/occdev/state.go:exclusiveWrite` removes
only new files (including partial external keys), reporting removal failures.

Shutdown checks marker, state and snapshot before stopping API/worker and
removing owned resources through the recorded engine. Temporary kubeconfigs preserve saved k3d contexts. Podman retries direct removal by exact project labels
as dependencies disappear, verifying container/volume/network absence without
cascades or image pruning. Shutdown and rollback verify recorded k3d image volume absence
before discarding state. Shutdown, including verification: five minutes;
rollback: two minutes. Cleanup errors retain recovery state. Changing
`TMPDIR` preserves the retry command's original state directory. Success removes
state and the helper-owned key, preserving external `--key-output` files.
Startup rollback attempts to remove newly exported keys.

### 15. Start and remove the optional Keycloak profile

`internal/occdev/keycloak_k3d.go:installDevelopmentKeycloak`,
`internal/occdev/keycloak_k3d.go:signInDevelopmentKeycloak`,
`internal/occdev/down.go:cleanup`.

With `OCC_DEVELOPMENT_SIGN_IN=keycloak`, Kubernetes-only sandbox `none` provisions
Keycloak before authenticated readiness, then enables OIDC and attaches Alice to
the administrator. See the [Keycloak lifecycle](keycloak.md) for validation,
DNS/TLS, both Helm passes, recovery and destructive teardown.

## Debugging and Verification

After cleanup, `internal/occdev/openshell_k3d.go:upK3d` may report
`controller-image-import` or `codex-sandbox-preparation` failures.
`internal/occdev/startup_failure.go` preserves routing details;
`concurrently` retains sibling cleanup failures.
Helpers and CI retain one allowlisted final [failure record](../../reference/cli/local-development.md),
including older formats.
Ambiguity, success and cleanup yield none; stdout is unauthenticated.

- `node --test tests/integration/dev-up-compose-startup.test.ts tests/integration/dev-up-compose.test.mjs tests/integration/dev-up.test.mjs`
  exercises profile selection, generated configuration, authenticated readiness,
  rollback, and cleanup with inert engine and cluster commands.
- `OCC_TEST_DEV_UP_OPENSHELL_REAL=1 node --test tests/integration/dev-up-openshell-k3d-real.test.mjs`
  selects the Kubernetes-only real-cluster proof.
- `OCC_TEST_DEV_UP_OPENSHELL_COMPOSE_REAL=1 node --test tests/integration/dev-up-openshell-k3d-real.test.mjs`
  selects the Compose-backed real-cluster proof.
- `OCC_TEST_DEV_UP_K3D_REAL=1 node --test --test-concurrency=1 tests/integration/dev-up-k3d-real.test.mjs tests/integration/dev-up-k3d-refusals-real.test.ts tests/integration/dev-up-k3d-keycloak-real.test.ts`
  selects the [real launcher cases](../../testing/kubernetes.md#keycloak-local-launcher-coverage),
  including Keycloak login, persistence and failure cleanup.

- `OCC_TEST_LOCAL_FIRST_AGENT_CONTROL_UI=1 node --test tests/integration/local-first-agent-real.test.mjs`
  checks its exact HTTPS console and Control UI origins and the deployed
  Configuration's allowed origin and trusted-proxy policy.
- Startup does not prove Agent creation or model execution; use the runtime integration.

## Related docs

- [Return to the parent flow](../docker-compose-development.md).
- [OpenShell Sandbox provisioning](../openshell-sandbox-provisioning.md).
- [Local Kubernetes development](../../guides/deploy/local-kubernetes-development.md).

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-04 04:02: Stop copying an image layer on cancellation. (authoring-run/db3efdc1-4018-4959-8902-219133c88880 - 4bbd39d76d36febafdcb9c2fff1f07d4412e73f6)

- 2026-12-04 02:52: Reconcile image import after native Podman startup. (authoring-run/d345bd8b-c063-47b6-8b47-a0fb3818c9db - 1e2afefd84b5afaaf4ac446af6d754cde275e25a)

- 2026-12-04 01:56: Reconcile plugin catalogs and TokenService custody during main integration. (authoring-run/51513e81-f845-439f-94a1-b24357e173eb - a17a4d781d33d4945069603288e87f20e921f905)

- 2026-12-04 00:50: Document native rootful Podman Compose resolution, provider draining, direct cleanup and image retention.

- 2026-12-03 22:33: Document image import. (authoring-run/a5a19d86-8bee-4795-b3e5-16933b789cb1 - 79d08140e11ca72b7593159d024ee2bef31c3533)

- 2026-12-03 17:25: Enable both plugin catalogs. (authoring-run/dff1341c-df11-468e-bb2f-52c6f7b20524 - 2666246547)

[Compose development startup documentation history](startup/history.md) preserves the older dated entries.
