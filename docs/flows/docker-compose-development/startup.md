---
created: 2026-09-09
updated: 2026-12-06
last_updated_session: authoring-run/0f0d9d00-8ff1-4eb3-9944-d9b280677fbc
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
Compose Kubernetes requires Node without a Sandbox Driver unless `OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE=danger-full-access`.

Engine and Compose probes select Docker or Podman despite `docker` aliases.
Docker Compute on Podman pins `podman-compose` and converts rendered YAML via hidden `occ dev yaml-to-json` (`go.yaml.in/yaml/v3`, no external `yq`); Compose
Kubernetes honors `PODMAN_COMPOSE_PROVIDER` (`docker-compose` then
`podman-compose`), uses absolute paths, omits `--project-directory`, and cleans
up directly via Podman. On Linux without `CONTAINER_HOST` or
`CONTAINER_CONNECTION`, `dev-up` checks that Podman's local API socket exists
(`sudo systemctl start podman.socket`), skipping when `Host.ServiceIsRemote` is
`true`. Explicit `-f`/`--file` overrides `COMPOSE_FILE` and defaults; attached
`-f` forms become `--file=FILE` to avoid Podman's help parser, and empty or
missing values fail before rendering.

Docker Compose renders JSON; Podman YAML converts privately to JSON.
`./bin/occ dev analyze-compose` enforces loopback controller/database
publications and resolves Docker runtime selection. `compose.podman.yaml` stays
scoped to base services and mounts Podman's API socket at `/var/run/docker.sock`
in the worker. Docker Compute disables worker SELinux process labeling to avoid
socket relabeling; other services retain confinement. Migration, bootstrap, API,
and worker share one image. On Podman, `dev-up` builds `migrate`, runs
`compose build browser-proxy` when `compose.native-admin.yaml` is active, and
starts with `--no-build`; Docker uses `up --build`.
`command.go` and `k3d_import.go` report monotonic, potentially overlapping
durations through `timing.go` ([local diagnostics](../../reference/cli/local-development.md)).

`dev-up` builds missing default `openclaw-enterprise-runtime:quickstart` images
from `deploy/runtime/Dockerfile`, validating `OCC_DEVELOPMENT_BUILD_CA_FILE`
(regular public PEM bundle, absolute path without commas, quotes, line breaks,
or NUL) and forwarding `--secret id=build-ca`. Custom images must exist; partial
selection fails. [Rebuild and verify](../../../deploy/runtime/README.md#rebuild-an-existing-image)
after recipe edits; tags survive changes. Startup proves no model turns.

### 2. compose.yaml:services.postgres and services.migrate

`compose.yaml:services.postgres`, `compose.yaml:services.migrate`

Compose starts PostgreSQL (`occ_postgres_data`), initializes roles
(`occ_migrator`, `occ_app`) via checked-in SQL, then runs Drizzle migrations via
`OCC_MIGRATION_DATABASE_URL`. API and worker never use migrator or administrator
URLs.

### 3. Initialize before starting the API or worker

`compose.yaml:services.bootstrap`, `scripts/bootstrap-installation.mjs`

Docker Compute refuses retained PostgreSQL volumes;
[recover the original key](../../guides/operate/local-setup-troubleshooting.md#docker-compute-reports-existing-postgresql-storage).
After migration, bootstrap creates administrators, Installation, IAM, audit,
service key, and a `provisioning` Namespace. Launchers authenticate before CLI export.

`scripts/dev-up` reserves a private `0700` input directory for Compose
interpolation, defers credential minting and disposable
`mount-browser-tls.{crt,key}` copies until preflights, retained-volume checks,
and runtime setup pass, and removes that directory on pre-start refusal.
`internal/occdev/docker_browser.go:ensureDockerBrowserTLS` removes a newly
created browser TLS directory on write or ownership failure. With
`compose.native-admin.yaml`, `dev-up` calls `prepare-bootstrap-mounts --browser-tls`
(`internal/occdev/bootstrap_mounts.go:PrepareBrowserTLSMounts`).
`prepareServiceMounts` assigns disposable bootstrap and TLS copies to each
reader's UID/GID, sequencing `build` per reader before
`up --no-start --no-build --no-deps` through
`internal/occdev/command.go:invokeComposeCommand` (omitting redundant `--build`). `composeServiceContainerID` requires one match: Docker
queries the service; standalone `podman-compose` filters `ps --format json` by
`Service` or service label. From mount preparation onward, failures retain the
directory; originals stay host-owned (`0600`). Compose mounts bootstrap-only
copies; Kubernetes-only precreates its Secret with a random password before
Helm. Migration, API, and worker receive neither credential. See
[bootstrap credentials, concurrency and recovery](../local-password-authentication.md).

### 4. The API admits only local development traffic

`apps/controller/src/api-startup.ts:startApi`,
`apps/controller/src/composition/development-postgres.ts:composePostgresDevelopment`,
`apps/controller/src/drivers/configuration/filesystem/index.ts:FilesystemConfigurationDriver`

The API starts in `NODE_ENV=development`, binds inside Compose, and publishes
only on `127.0.0.1`. `OCC_AUTH_SECRET` signs sessions and `OCC_AUTH_BASE_URL`
fixes the cookie origin (`localhost`, `127.0.0.1`, or `[::1]` HTTP(S)). It
admits the explicit Compose bridge CIDR and rejects non-loopback peers,
forwarded or identity headers, bearer credentials, and trusted-proxy claims.

`scripts/dev-up` wraps the retained raw key as JSON (`data.key`) without
container extraction. `--key-output` requires an absent file in a private
directory; omission uses a temporary directory. Setup never overwrites files,
prints credentials, or mints replacement keys.

After readiness, `./bin/occ installation get` discovers the Installation ID, and
`dev-up` prints an `env`-prefixed shell-quoted next-check command.
`apps/controller/src/auth/index.ts:ControllerAdmissionVerifier.verify` resolves
the service administrator and IAM authorizes operations
([service-key flow](../service-api-keys.md#3-verify-the-credential-and-enforce-its-fixed-identity-scope)).

Without `OCC_CONFIG_PATH`, development uses the filesystem Configuration Driver
at `OCC_DEVELOPMENT_CONFIGURATION_ROOT` (`/app/.development/configurations`,
controller-only `occ_configuration_data` volume); PostgreSQL stays authoritative.

<span id="5-the-worker-selects-docker-compute-and-claims-durable-work" class="anchor-alias"></span>

### 5. The worker selects Docker Compute and claims queued operations

`apps/controller/src/worker-startup.ts:configuration`,
`apps/controller/src/drivers/compute/docker/index.ts:DockerComputeDriver.preflight`,
`apps/controller/src/drivers/compute/docker/index.ts:DockerComputeDriver.request`

`scripts/dev-up:poll_services` runs an at-least-once loop checking `migrate` and
`bootstrap` exit `0`, `controller` running/healthy, `browser-proxy` running (and
healthy when reported, if `compose.native-admin.yaml` is active), and `worker`
running before running `worker ready`, reporting per-service timeout errors.
Once ready, the worker shares application-role `OCC_DATABASE_URL` and defaults
to `compute-docker-development` (`docker-local`) without `OCC_CONFIG_PATH`.

Docker preflight checks ping, version, and images; interrupted requests fail
without retry under the 10-second deadline, and complete responses undergo
status/JSON validation. The worker loads the Installation, validates IAM, polls
PostgreSQL, and reauthorizes the actor before Compute. Only it has engine access.

<span id="default-kubernetes-only-startup"></span>

### Kubernetes-only startup

`internal/occdev/openshell_k3d.go:upK3d`,
`internal/occdev/gateway_k3d.go:installDevelopmentRoutingControllers`,
`internal/occdev/repository_k3d.go:enableDevelopmentRepository`.

Before tools or state creation, `upK3d` requires a Namespace DNS label (`<= 63`
chars); cleanup accepts longer historical names after checking ownership.
`upK3d` preflights `k3d`, `kubectl`, `helm`, `git`, and (Sandbox `none`, unless
`OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE=danger-full-access`) `node`. Local
managed channel egress is disabled by default (`OCC_DEVELOPMENT_CHANNEL_EGRESS=1`
opts in using the pinned Envoy Gateway `gateway_k3d.go` installs), so `occ dev up`
does not call `scripts/setup-channel-egress` and requires neither `python3` nor `yq`.

Both k3d profiles use legacy iptables. On Linux sharing the host kernel,
`internal/occdev/iptables_k3d.go:checkLegacyNATTable` checks legacy iptables and
`br_netfilter`, failing fast when module metadata confirms unloaded or absent.
`internal/occdev/host_ports_k3d.go:checkDevelopmentHostPorts` matches TCP
bindings overlapping exact `127.0.0.1` (and wildcards), falls back to
`io.podman.compose.project`, and restricts the Docker stack hint to
`dockerDevelopmentComposeProject`. Both profiles honor an IPv4 node resolver
(Linux Docker selects the first glibc nameserver) without changing host DNS;
`internal/occdev/node_dns_k3d.go:checkDevelopmentNodeDNS` fails on refused DNS.
For local registries, `internal/occdev/registry_k3d.go` treats Docker 29's
`"invalid IP"` as unset and uses map membership (`registryNetworkAttached`) when
disconnecting stopped containers.

Without OpenShell, startup verifies pinned cert-manager and Envoy manifests,
waits for k3s Gateway API CRDs, then installs Envoy before rollback on failure.
`internal/occdev/gateway_k3d.go:waitDevelopmentCRDEstablished` polls each CRD
until `Established`, a non-transient `kubectl` error, cancellation, or timeout,
retrying transient `kubectl get crd` errors (reporting the last error on
timeout); `waitDevelopmentGatewayAPICRDs` shares one deadline across the four
k3s Gateway API CRDs and skips 15s add-on diagnostics when canceled. Before gateway proxy trust,
`internal/occdev/network_k3d.go:verifyDevelopmentNetworkPolicy` checks allowed
and denied traffic with credential-free Pods and rechecks Driver policies after
bootstrap. Probe Pods use short grace periods and UID-preconditioned deletes;
cleanup waits for matching Pods before removing egress policy. Checks are
point-in-time and single-node.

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

`pinEndpoint` keeps `DOCKER_HOST` over `DOCKER_CONTEXT` (resolving Docker
context only when `DOCKER_HOST` is empty) or resolves Podman's socket, verifies
Podman's API, and sets `DOCKER_HOST` and engine-host `DOCKER_SOCK`. State pins
the endpoint, project, and cluster. `internal/occdev/state.go:stateDirectory`
rejects `:` and `@` for new state directory paths (existing paths remain
accepted for cleanup).

Before creating state, `internal/occdev/up.go:ensureAbsent` checks project
labels and the default volume and network names.
`internal/occdev/compose_config.go:resolveCompose` resolves inheritance, env
files, interpolation and absolute paths. `Up` reads and removes
`x-openclaw-bootstrap-password` from the model. `setKubernetesBridgeGateway`
keeps an explicit gateway or picks the first usable subnet address.

`validateResourceOwnership` rejects external resources and names outside
the project. It checks the rendered names against a fresh engine listing.
Startup stops if either name listing fails or returns an exact match.
For Docker volumes, `checkComposeNames` also asks for each volume by name.
A plugin can omit a volume from the listing but still return it by name.
If Docker finds it, startup stops. Keep the project name exclusive through cleanup.

After `internal/occdev/compose.go:AnalyzeCompose` validates publications,
`Up` claims exclusive `0700` state, runs
`internal/occdev/bootstrap.go:prepareBootstrapCredentials` and writes the
Compose snapshot. The provider validates the snapshot before creating
resources. For `podman-compose`, startup enforces `x-podman.in_pod: false`
and `--in-pod=false` against untracked Pods.

`internal/occdev/compose.go:prepareComposeBootstrapSQL` copies default SQL (`0644`)
for read-only binds (including checkout aliases); custom/writable mounts stay
unchanged and state remains `0700`. Pre-start failures remove incomplete state
despite `OCC_DEVELOPMENT_KEEP_ON_FAILURE`; retention requires a snapshot and
resource startup.

Kubernetes-only mode enters `internal/occdev/openshell_k3d.go:upK3d` before Compose rendering.

`internal/occdev/repository_k3d.go` validates inputs. After authenticated bootstrap
and Namespace readiness, it binds the server-assigned Namespace ID, generates CA
and exact-host certificates, and upgrades Helm with Kubernetes inputs, Repo Driver
and worker sidecar. Discovery checks approved references and profiles. See
[required inputs](../../guides/deploy/local-repository-credentials.md#prepare-the-approved-inputs).

### 13. Bootstrap OCC, create k3d, and prepare runtime configuration

`internal/occdev/up.go:Up`, `internal/occdev/kubernetes.go:writeKubeconfigs`,
`internal/occdev/openshell.go:prepareOpenShell`.

`internal/occdev/bootstrap_mounts.go:prepareBootstrapMounts` builds outside the
startup timeout, bounding creation (`--no-start --no-build`) and lookup
separately. `internal/occdev/command.go:composeServiceIDArgs` includes stopped
containers, requiring one project/service label match (`com.docker.compose.oneoff=False`
on Docker). `internal/occdev/compose_process_unix.go:ownComposeProcessGroup`
drains descendants on completion/cancellation; unconfirmed termination stops
retries and retains state without rollback.

With Docker and a selected runtime, bootstrap and cluster setup overlap after
PostgreSQL creation. After kubeconfig, OpenShell overlaps
`internal/occdev/gateway_k3d.go:installDevelopmentRoutingControllers` with runtime
import and OpenShell install before routing resolves PostgreSQL and starts OCC;
failure drains siblings before rollback. Cold builds and Podman install routing
afterward.

Cert-manager and Envoy install concurrently (checksum, CRD, and rollout checks)
before GatewayClass acceptance; Envoy waits for k3s Gateway API CRDs. Without
OpenShell, `OCC_DEVELOPMENT_K3S_IMAGE` defaults to `+v1.35` (latest patch);
explicit images skip lookup, and OpenShell pins its image. Cluster creation
binds loopback API, preserves default kubeconfig/context, and uses
`internal/occdev/kubernetes.go:developmentImageGCArgs` (thresholds 100/99;
disk-pressure eviction stays enabled).

Non-root API/worker containers receive read-only config and kubeconfig without
engine access; host kubeconfig stays private.

`importRuntime`, `importDevelopmentController`, and
`importDevelopmentRepositoryService` validate and forward optional
`OCC_DEVELOPMENT_BUILD_CA_FILE` as the
[build CA](../../reference/settings/development.md) secret for source builds;
selected images skip building.

`internal/occdev/kubernetes.go:engineImageReference` resolves engine names
(including Podman `localhost/` and Docker Hub), defaults tags to `:latest`, and
rejects missing/ambiguous matches. For multi-arch digests Docker 29 cannot fully
export, `internal/occdev/k3d_import.go:stageDevelopmentPlatformChild` selects
the platform child; unlisted sources or failed pulls keep the pinned reference.
`importDevelopmentImage` resolves cluster digests. Both paths call
`internal/occdev/status_proxy_k3d.go:developmentStatusProxySource` before
`writeInstallation`, keeping caller context.

`internal/occdev/up.go:poll` bounds route commands to two minutes.
`developmentStatusProxyCidr` requires one non-network IPv4 `cni0` source in the
Pod CIDR (`/32`); errors/cancellation skip Installation writing and trigger
cleanup.

`internal/occdev/kubernetes.go:writeInstallation` enables Kubernetes Compute,
Configuration, and Secret Drivers, native IAM, OpenClaw and curated Codex
catalogs, default Presets (without OpenShell), transport Secret prefix, Gateway
storage class, and 4 GiB Gateway / 6 GiB Harness memory limits.

`internal/occdev/up.go:Up` writes the kubeconfig, then creates
`oce-installation-secrets` for the OCC TokenService custody marker before API
startup. Creation failure aborts startup. Deleting the owned cluster removes the
Namespace. With OpenShell, `Up` also installs the Gateway in
[operator workspace mode](../openshell-sandbox-provisioning.md#0-create-the-development-control-plane).

`internal/occdev/compose_routing.go:prepareComposePrivateFiles` builds selected
services before `--no-build` startup, assigning `0600` browser TLS files to the
proxy UID/GID and OpenShell routing files to API/worker UID/GID. The hybrid
snapshot adds `compose.native-admin.yaml`; its CA signs console and wildcard
Agent hosts, `browser-proxy` terminates loopback HTTPS, and Agent `ClusterIP`
Services stay behind Envoy.

`apps/controller/src/composition/development-postgres.ts:composePostgresDevelopment`
passes `OCC_AUTH_BASE_URL` to admission. `apps/controller/src/index.ts:createFastifyApp`
requires exact Host and optional exact Origin from loopback or trusted CIDRs,
rejecting sibling hosts, other Origins, forwarded headers, and untrusted peers.

### 14. Prove readiness and clean up the owned Kubernetes profile

`internal/occdev/up.go:waitReady`,
`internal/occdev/bootstrap.go:verifyBootstrapKey`,
`internal/occdev/down.go` (`Down`, `cleanup`),
`internal/occdev/state.go:readState`.

Once ready, `verifyBootstrapKey` authenticates with `bootstrap-client-key.json`
before exclusive CLI export; cancellation triggers cleanup. OpenShell awaits
Namespace/Workspace readiness. Readiness and repository discovery use
`occclient.Client.WithContext` deadlines. Both Compose Kubernetes profiles verify
the HTTPS session route using the generated CA and console name. `k3d cluster create --timeout`
uses `OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS`. On chmod/write/close error,
`internal/occdev/state.go:exclusiveWrite` removes only new files (including
partial external keys) and reports removal errors.

Shutdown validates marker, state, and snapshot before stopping API/worker and
removing owned resources via the recorded engine (temporary kubeconfigs preserve
saved k3d contexts). Podman retries direct removal by exact project labels and
verifies container/volume/network absence without cascades or image pruning.
Shutdown (5m) and rollback (2m) verify k3d image volume absence before discarding
state; cleanup errors retain state and retry commands keep the original state
directory despite `TMPDIR` changes. Success removes state and the owned key
(keeping external `--key-output`); rollback attempts to remove newly exported keys.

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

- 2026-12-06 20:06: Explain the Docker volume lookup before startup. (authoring-run/0f0d9d00-8ff1-4eb3-9944-d9b280677fbc - 95a6959fa57c19a256278c68bab537e3b675768d)
- 2026-12-06 18:13: Describe the Compose volume and network checks before startup. (authoring-run/2ea328e7-3819-4c4c-a30e-42f0f0aeac0f - abe00c84a86920a5d915849024c8c2015f3b0bbb)

- 2026-12-04 16:47: Create the TokenService storage Namespace before starting the API in either mode. (authoring-run/b14a8318-a87d-44a4-a956-c51e4a48ce82 - 30f02fe5be7b2bd8c4220b0b4a4ea361c926c695)
- 2026-12-04 09:05: Sync preflights, endpoint/state validation, CRD retries, Docker 29 registry checks, build CA forwarding, and Compose/Podman browser-proxy mounts with `main`.

[Compose development startup documentation history](startup/history.md) preserves the older dated entries.
