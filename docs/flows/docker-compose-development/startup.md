---
created: 2026-09-09
updated: "2026-12-03 13:36"
last_updated_session: "authoring-run/bade86cc-99e2-4021-a996-402f57d52c3b"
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

`bin/occ` (`pnpm cli:build`) is required; arguments after `--` go to Compose. For Kubernetes Compute, see
[step 12](#12-select-kubernetes-development-and-preserve-cleanup-ownership).
Without a Sandbox Driver, Compose Kubernetes startup requires Node before creating resources.

Engine and Compose JSON probes select Docker or Podman independently of a
`docker` alias. Podman requires `yq` v4 and a Compose provider. Docker Compute
requires standalone `podman-compose`, which `scripts/dev-up` pins and `occ dev
down` matches so the stack is stopped with the provider that started it. The
Kubernetes-profile startup prefers `docker-compose` and falls back to
`podman-compose` when `docker-compose` is absent. It uses absolute paths without
`--project-directory`; shutdown uses the Podman engine directly. Rootful
Podman on Linux must expose its API socket (for example,
`systemctl enable --now podman.socket`); startup resolves that socket and pins
it as `DOCKER_HOST` for the provider. Explicit `-f FILE`, `-fFILE`, `-f=FILE`, `--file FILE`, or
`--file=FILE` overrides `COMPOSE_FILE` and the default file. Startup and cleanup
forward attached short options as `--file=FILE` so Podman does not mistake an
`h` in the path for help. Empty or missing file values fail before configuration rendering.

Docker Compose renders JSON; Podman YAML is converted to JSON in private temporary
storage. `./bin/occ dev analyze-compose` enforces loopback controller and database
publications and resolves Docker runtime image selection. The final `compose.podman.yaml` override
mounts Podman's reported API socket at `/var/run/docker.sock` in the worker.
The Docker Compute worker disables SELinux process labeling because socket
relabeling is unsafe; other services retain confinement. Migration,
bootstrap, API, and worker share one image. `dev-up` builds through migration,
uses `--no-build`; Docker uses `up --build`. Configuration and credentials
are never printed.
`command.go` and `k3d_import.go` report monotonic durations through `timing.go`. See
[local command diagnostics](../../reference/cli/local-development.md);
concurrent durations can overlap.

`dev-up` builds missing, unselected `openclaw-enterprise-runtime:quickstart` images
from `deploy/runtime/Dockerfile` at repository root. Custom images must exist; partial selection fails.
Tags survive recipe edits; [rebuild and verify](../../../deploy/runtime/README.md#rebuild-an-existing-image)
after package changes. The recipe owns plugin and gateway/Codex compatibility;
`dev-up` neither installs plugins nor proves model turns.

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

Docker Compute refuses retained PostgreSQL volumes before startup; operators
[recover the original key](../../guides/operate/local-setup-troubleshooting.md#docker-compute-reports-existing-postgresql-storage).
After migration, bootstrap creates administrators, Installation, IAM, audit,
service key, and a `provisioning` default Namespace. Launchers authenticate and
validate the Installation before CLI export.

`scripts/dev-up` and `internal/occdev/bootstrap.go:prepareBootstrapCredentials`
resolve Compose password precedence before preparation. `prepareBootstrapMounts` inspects the
Compose bootstrap UID and assigns private mount copies before startup. Originals remain host-owned `0600` recovery inputs.
Compose projects bootstrap-only copies; Kubernetes-only setup precreates its
Secret with a random default password before Helm. Migration, API and
worker receive neither credential. API and worker load committed state after
initializer success. The
[bootstrap flow](../local-password-authentication.md) owns credentials, concurrent
attempts, and failure recovery.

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

Docker preflight checks engine ping, version and image. Interrupted requests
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
63 characters. Cleanup accepts longer historical names, preserves ownership checks,
and deletes only the recorded cluster through its recorded endpoint.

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

Startup waits for the Gateway, certificate, and proxy Pods before reporting
success. Envoy source addresses must fall inside the selected node's Pod CIDR;
the tenant ingress policy must still admit only the Gateway's exact proxy peer.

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

Startup resolves the Docker context or the native or forwarded Podman socket.
For Podman it verifies the API and sets k3d's `DOCKER_HOST` and engine-host
`DOCKER_SOCK`. Private state pins the endpoint, Compose project, and cluster for cleanup.

Startup refuses existing resources. `internal/occdev/compose_config.go:resolveCompose`
resolves inheritance, environment files, interpolation, and absolute paths.
`internal/occdev/compose.go:AnalyzeCompose`
validates publications; `internal/occdev/up.go:validateResourceOwnership` rejects
external or unscoped networks and volumes. Exclusive `0700` state creation
precedes resources. `setKubernetesBridgeGateway` preserves an explicit gateway
or selects the subnet's first usable address. A private Compose snapshot pins
startup and cleanup against later `.env` edits. The selected provider validates
the saved snapshot before startup creates resources. Podman's `x-podman.in_pod: false`
keeps containers out of an unlabelled Pod.

`internal/occdev/compose.go:prepareComposeBootstrapSQL` snapshots default SQL as
`0644` for PostgreSQL. Only the default read-only bind, including checkout aliases,
is redirected; custom and writable mounts and original permissions stay unchanged.
State remains `0700`. Cleanup removes the copy. Pre-start failures remove incomplete
state despite `OCC_DEVELOPMENT_KEEP_ON_FAILURE`; retention requires a recoverable
snapshot and resource startup.

Kubernetes-only mode enters `internal/occdev/openshell_k3d.go:upK3d` before Compose rendering.

`internal/occdev/repository_k3d.go` validates inputs. After `upK3d` completes
authenticated bootstrap and Namespace readiness, repository setup binds the
server-assigned Namespace ID, generates CA and exact-host certificates, and upgrades
Helm with Kubernetes inputs, Repo Driver and worker sidecar. Discovery only checks
approved references and profiles. See [required inputs](../../guides/deploy/local-repository-credentials.md#prepare-the-approved-inputs).

`OCC_DEVELOPMENT_CONTROL_PLANE` defaults to `compose` for Docker Compute, else
`kubernetes`; unsupported values fail before resource creation.

### 13. Bootstrap OCC, create k3d, and prepare runtime configuration

`internal/occdev/up.go:Up`, `internal/occdev/up.go:waitCompleted`,
`internal/occdev/kubernetes.go:writeKubeconfigs`,
`internal/occdev/kubernetes.go:importRuntime`,
`internal/occdev/kubernetes.go:writeInstallation`,
`internal/occdev/openshell.go:prepareOpenShell`.

Compose builds the database services separately, then starts them with `--no-build`.
The Compose startup deadline excludes builds, which still honor cancellation.
On Linux and macOS, `internal/occdev/compose_process_unix.go:ownComposeProcessGroup`
stops and drains the provider's process group on cancellation or completion.
Unconfirmed termination keeps recovery state and prevents rollback.
`internal/occdev/command.go:composeServiceID` looks up exact project and service labels.

With Docker and a selected runtime, Compose overlaps bootstrap and cluster setup
after creating PostgreSQL. For OpenShell,
`internal/occdev/gateway_k3d.go:installDevelopmentRoutingControllers` starts after
kubeconfig setup, alongside runtime import and OpenShell installation. Both finish
before routing resolves PostgreSQL’s address and starts OCC. Compose creates `oce-installation-secrets` in its OpenShell cluster before the API starts. OCC TokenService stores its private identity there. Failure cancels and
drains siblings before rollback. Cold builds and Podman install routing afterward.

Both concurrently install cert-manager and Envoy, verifying checksums, CRDs and rollout before GatewayClass acceptance or routing
configuration. Envoy waits for k3s-owned Gateway API CRDs.
Without OpenShell, `OCC_DEVELOPMENT_K3S_IMAGE` selects the node
image; its default `+v1.35` resolves the latest 1.35 patch. An explicit
image skips lookup. OpenShell uses its pinned image in both control-plane modes.
Cluster creation binds the API to loopback and preserves the default kubeconfig
and current context. Both Kubernetes profiles use
`internal/occdev/kubernetes.go:developmentImageGCArgs` to retain local images
(high threshold 100, low threshold 99). Disk-pressure eviction stays enabled.

Host kubeconfig stays private. Non-root API/worker containers receive read-only
configuration and kubeconfig targeting the TLS-verified internal load balancer,
without the engine socket.

Before importing a source-built runtime, `importRuntime` passes the optional
[build CA file](../../reference/settings/development.md) to the engine as
a build secret. Selecting an existing runtime image skips this build.

`internal/occdev/kubernetes.go:engineImageReference` resolves engine names,
defaults tags to `:latest`, and rejects missing or ambiguous matches.
`internal/occdev/k3d_import.go:stageDevelopmentPlatformChild` stages a registry
platform child for complete single-platform export of digest-pinned multi-arch
images. Unlisted sources or failed pulls keep the original reference and filter.
`importDevelopmentImage` resolves cluster digests. Both paths call
`internal/occdev/status_proxy_k3d.go:developmentStatusProxySource` before
`writeInstallation`, retaining caller context for node inventory.

`internal/occdev/up.go:poll` limits route queries to two minutes through
`exec.CommandContext`. `developmentStatusProxyCidr` requires one non-network IPv4
`cni0` source in the Pod CIDR and returns `/32`. Errors or cancellation stop
Installation writing and trigger cleanup.

`internal/occdev/kubernetes.go:writeInstallation` then selects Kubernetes Compute,
Configuration, and Secret Drivers with native IAM; without OpenShell,
it adds both bundled Presets and the Codex Plugin Driver after the shared Codex
sandbox check. Its runtime sets the transport Secret prefix, gateway
storage class, and memory limits
of 4 GiB per gateway and 6 GiB per Harness.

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
passes `OCC_AUTH_BASE_URL` into development admission.
`apps/controller/src/index.ts:createFastifyApp` accepts that exact Host and
optional exact Origin only from loopback or trusted development CIDRs. Sibling
hosts, another Origin, forwarded headers, and untrusted peers fail before
identity resolution.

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

Shutdown validates the marker, state and Compose snapshot, stops API/worker,
and deletes owned resources through the recorded engine. k3d uses temporary
kubeconfigs, preserving separately saved contexts. Podman removes resources by
exact project labels and retries while container dependencies disappear. It
verifies container, volume and network absence without dependency cascades or
image pruning. Both engines must confirm that the recorded k3d image volume is
absent before discarding state. Shutdown, including that final check, has five
minutes; startup rollback has two. Cleanup continues after errors and retains
state on failure. If `TMPDIR` changes, the printed retry command targets the
original state directory. Success removes state and the helper-owned key.
Shutdown preserves external `--key-output` files. Startup rollback attempts to
remove newly exported keys.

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

- 2026-12-03 13:36: Reconcile TypeScript worker startup and Podman deadlines. (authoring-run/bade86cc-99e2-4021-a996-402f57d52c3b - 501749052cd04e81555a8b3e22e35c448e266568)

- 2026-12-03 03:40: Point the worker configuration step at its TypeScript implementation. (authoring-run/a33b2bb3-8234-4e17-9506-f133cabc4b1e - 56d550f5bb6c5fbf39eb87b8134467b390cb0d33)

- 2026-12-02 05:31: Preserve Podman cleanup deadlines alongside isolated k3d kubeconfigs and cleanup retry guidance. (authoring-run/add4055c-b672-497b-a914-d354ffe8968e - 6b7abb58122a284bcfb4845295357ffcc352ba17)

- 2026-11-28 23:24: Isolate k3d cleanup. (authoring-run/eb2cee4a-6969-409f-867c-481c54948d22 - 4a42825e8e)

- 2026-11-24 23:47: Document private Namespace creation during Compose and OpenShell startup. (authoring-run/f9dc0945-c022-47d3-8c97-555d11f20d19 - 454af32efa)

- 2026-11-17 01:37: Remove duplicate full-access probe; retain real Agent qualification. (authoring-run/28767d0f-55e0-4d91-abb6-1f25ff793a2a - 8d3f95dd5)

- 2026-11-16 22:56: Add explicit container-boundary development verification without changing workspace-write defaults. (authoring-run/e151ca6f-93f3-4976-bad1-585c8dde1264 - ac72edfbf884219d7392f32fd245173dffccf922)

- 2026-11-13 17:08: Trace the resolved Compose snapshot, image retention, and provider cancellation. (authoring-run/807a71f5-237d-4e19-97e2-adeb12df0c2c - ecca730b4bf065962763f7b5aae79c89c2cb7958)

- 2026-11-16 15:50: Resolve Compose password precedence, prepare private mounts, refuse retained PostgreSQL storage, and verify before export. (authoring-run/a92d5e93-e5c6-44c1-acf1-b4d08ee54a70 - 8d64b41e408e3d3f093d3547beb3a71fec3f4f88)

- 2026-11-16 09:42: Replace output-volume extraction with private credential preparation and authenticated Installation discovery in the accompanying uncommitted implementation. (authoring-run/e8039d10-1e3b-41aa-82f2-0d2c709b421f - 81ab0a9fbe38cd2eea88f599a5e0ac9aad9c4f92)

[Compose development startup documentation history](startup/history.md) preserves the older dated entries.
