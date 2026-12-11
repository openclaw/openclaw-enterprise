---
created: 2026-09-09
updated: 2026-12-11 05:28
last_updated_session: authoring-run/7776249f-9ccf-44cb-aae2-a56f3047cf16
---

# Compose development startup

## Overview

`scripts/dev-up` and `occ dev up` run PostgreSQL, migration, bootstrap, API, and
worker in Compose or an owned k3d cluster (default: Kubernetes-only via
`internal/occdev/profile.go:ResolveProfile`). Outside a checkout, `occ dev up`
runs Kubernetes-only standalone. Startup proves authenticated Installation and
bootstrap Namespace readiness, plus OpenShell Workspace readiness.

## Entry Points

- Trigger: `./scripts/dev-up` or `occ dev up [--key-output PATH] [--open] [-- COMPOSE_GLOBAL_OPTIONS...]`.
- Source: `scripts/dev-up:require_command`, `internal/occdev/up.go:Up`,
  `internal/occdev/openshell_k3d.go:upK3d`.
- Assumptions: running container engine; built checkout CLI or released/configured
  standalone `occ`; Kubernetes profiles need `k3d`, `kubectl`, and (on Podman)
  root or a [rootful machine](../../guides/deploy/local-kubernetes-development.md#start-the-profile);
  Kubernetes-only/OpenShell need `helm` (and pinned/selected OpenShell assets).

## Flow

```mermaid
graph TD
  A["<b>Start</b><br/>scripts/dev-up / occ dev up"] --> B{"<b>Compute Driver</b>"}
  B -- "Docker" --> C["<b>Render Compose</b><br/>Validate publications"]
  B -- "Kubernetes" --> D{"<b>Control plane</b>"}
  D -- "Kubernetes (default)" --> E["<b>Owned k3d stack</b><br/>PostgreSQL + OCE"]
  D -- "Compose" --> F["<b>Hybrid stack</b><br/>Compose OCC + k3d"]
  C --> G["<b>Prove Installation</b><br/>Authenticated key"]
  F --> F2{"<b>OpenShell?</b>"}
  F2 -- "No" --> R["<b>Pod proxy source</b><br/>Bridge-route query"]
  F2 -- "Yes" --> F3["<b>Browser endpoint</b><br/>Loopback HTTPS"]
  F3 --> F4["<b>Exact browser origin</b><br/>Trusted bridge peer"]
  F4 --> R
  F3 --> H["<b>Own Workspace</b><br/>OpenShell managed workspace"]
  E --> R
  R -- "Validated cni0" --> G
  R -- "Timeout / error" --> X["<b>Fail startup</b><br/>Skip Installation"]
  E -- "OpenShell" --> H
  G -- "Password-only" --> I["<b>Record cleanup</b><br/>Engine + resources"]
  G -- "Canceled" --> J["<b>Fail startup</b><br/>Clean resources"]
  H --> I
  E -- "Keycloak" --> K["Keycloak, TLS + Pod DNS"]
  K --> G
  G -- "Keycloak ready" --> L["Second Helm pass: OIDC"]
  L --> M["Attach Alice to admin"]
  M --> I
```

## Execution trace

### 1. scripts/dev-up: host preflight and runtime image selection

`scripts/dev-up:require_command`, `internal/occdev/up.go:Up`,
`internal/occdev/compose.go:AnalyzeCompose`, `deploy/runtime/Dockerfile`

In a checkout, build `bin/occ` (`pnpm cli:build`); args after `--` go to
Compose. [Step 12](#12-select-kubernetes-development-and-preserve-cleanup-ownership)
covers Kubernetes Compute. Compose Kubernetes preflights `k3d`/`kubectl` (plus
`helm` with a Sandbox Driver); no Kubernetes profile requires host `node`.

Engine probes pick Docker or Podman despite `docker` aliases. Docker Compute on
Podman pins `podman-compose` and converts YAML via hidden `occ dev yaml-to-json`
(`go.yaml.in/yaml/v3`, no `yq`); Compose Kubernetes honors
`PODMAN_COMPOSE_PROVIDER` (`docker-compose`, then `podman-compose`), uses
absolute paths, omits `--project-directory`, and cleans up directly via Podman.
On Linux without `CONTAINER_HOST`/`CONTAINER_CONNECTION`, `dev-up` checks
Podman's local API socket (`sudo systemctl start podman.socket`), skipping when
`Host.ServiceIsRemote` is `true`. Explicit `-f`/`--file` overrides
`COMPOSE_FILE`/defaults; attached `-f` becomes `--file=FILE` (avoiding Podman's
help parser), and empty/missing values fail before rendering.

Docker Compose renders JSON; Podman YAML converts privately.
`./bin/occ dev analyze-compose` enforces loopback controller/DB publications and
Docker runtime selection. `compose.podman.yaml` stays scoped to base services
and mounts Podman's socket at `/var/run/docker.sock` in the worker. Docker
Compute disables worker SELinux labeling to avoid socket relabeling; other
services stay confined. Migration, bootstrap, API, and worker share one image.
On Podman, `dev-up` builds `migrate` (plus `browser-proxy` for
`compose.native-admin.yaml`) and runs `--no-build`; Docker uses `up --build`.
`command.go`/`k3d_import.go` report monotonic durations via `timing.go`
([local diagnostics](../../reference/cli/local-development.md)).

`dev-up` validates the complete pinned source manifest with
`scripts/lib/read-openclaw-source.py`, including all five managed MCP policy
identities when present. Invalid or partial identity stops startup before a
build. It builds missing `openclaw-enterprise-runtime:quickstart` from
`deploy/runtime/Dockerfile`, validating `OCC_DEVELOPMENT_BUILD_CA_FILE` (regular
public PEM bundle, absolute path without commas, quotes, newlines, or NUL) and
passing `--secret id=build-ca`. Custom images must exist; partial selection
fails. [Rebuild/verify](../../../deploy/runtime/README.md#rebuild-an-existing-image)
after recipe edits; tags persist. Startup proves no model turns.

### 2. compose.yaml:services.postgres and services.migrate

`compose.yaml:services.postgres`, `compose.yaml:services.migrate`

Compose starts PostgreSQL (`occ_postgres_data`), initializes `occ_migrator`/
`occ_app` via checked-in SQL, and runs Drizzle migrations via
`OCC_MIGRATION_DATABASE_URL`. API/worker never use migrator or admin URLs.

### 3. Initialize before starting the API or worker

`compose.yaml:services.bootstrap`, `scripts/bootstrap-installation.mjs`

Docker Compute refuses retained PostgreSQL volumes
([key recovery](../../guides/operate/local-setup-troubleshooting.md#docker-compute-reports-existing-postgresql-storage)).
Bootstrap creates admins, Installation, IAM, audit, service key, and a
`provisioning` Namespace; launchers authenticate before CLI export.

`scripts/dev-up` reserves a private `0700` input dir for Compose interpolation,
defers credential minting and `mount-browser-tls.{crt,key}` copies until
preflights, volume checks, and runtime setup pass, and deletes it on pre-start
refusal. `docker_browser.go:ensureDockerBrowserTLS` removes newly created TLS
dirs on write/ownership failure. With `compose.native-admin.yaml`, `dev-up` runs
`prepare-bootstrap-mounts --browser-tls` (`bootstrap_mounts.go:PrepareBrowserTLSMounts`).
`prepareServiceMounts` assigns disposable copies to each reader's UID/GID,
sequencing per-reader `build` before `up --no-start --no-build --no-deps` via
`command.go:invokeComposeCommand`. `composeServiceContainerID` requires one
match (Docker queries the service; `podman-compose` filters `ps --format json`
by `Service`/label). From mount prep onward, failures keep the dir; originals
stay `0600` host-owned. Compose mounts bootstrap-only copies; Kubernetes-only
precreates its random-password Secret before Helm. Migration, API, and worker
receive neither credential
([bootstrap credentials](../local-password-authentication.md)).

### 4. The API admits only local development traffic

`apps/controller/src/api-startup.ts:startApi`,
`apps/controller/src/composition/development-postgres.ts:composePostgresDevelopment`,
`apps/controller/src/drivers/configuration/filesystem/index.ts:FilesystemConfigurationDriver`

The API runs in `NODE_ENV=development`, binds in Compose, and publishes only on
`127.0.0.1`. `OCC_AUTH_SECRET` signs sessions; `OCC_AUTH_BASE_URL` pins the
cookie origin (`localhost`, `127.0.0.1`, or `[::1]` HTTP(S)). It admits the
Compose bridge CIDR and rejects non-loopback peers, forwarded/identity headers,
bearer credentials, and trusted-proxy claims.

`scripts/dev-up` wraps the retained raw key as JSON (`data.key`) without
container extraction. `--key-output` requires an absent file in a private
directory (omission uses a temp dir). Setup never overwrites files, prints
credentials, or mints replacement keys.

After readiness, `./bin/occ installation get` discovers the Installation ID, and
`dev-up` prints an `env`-prefixed shell-quoted check command.
`apps/controller/src/auth/index.ts:ControllerAdmissionVerifier.verify` resolves
the service admin and IAM authorizes operations
([service-key flow](../service-api-keys.md#3-verify-the-credential-and-enforce-its-fixed-identity-scope)).

Without `OCC_CONFIG_PATH`, development uses the filesystem Configuration Driver
at `OCC_DEVELOPMENT_CONFIGURATION_ROOT` (`/app/.development/configurations`,
`occ_configuration_data` volume); PostgreSQL stays authoritative.

<span id="5-the-worker-selects-docker-compute-and-claims-durable-work" class="anchor-alias"></span>

### 5. The worker selects Docker Compute and claims queued operations

`apps/controller/src/worker-startup.ts:configuration`,
`apps/controller/src/drivers/compute/docker/index.ts:DockerComputeDriver.preflight`,
`apps/controller/src/drivers/compute/docker/index.ts:DockerComputeDriver.request`

`scripts/dev-up:poll_services` loops at least once checking `migrate` and
`bootstrap` exit `0`, `controller` running/healthy, `browser-proxy` running
(and healthy when reported for `compose.native-admin.yaml`), and `worker`
running before `worker ready`, reporting per-service timeouts. Once ready, the
worker shares app-role `OCC_DATABASE_URL` and defaults to
`compute-docker-development` (`docker-local`) without `OCC_CONFIG_PATH`.

Docker preflight checks ping, version, and images; interrupted requests fail
without retry under the 10s deadline, and responses undergo status/JSON
validation. The worker loads the Installation, validates IAM, polls PostgreSQL,
and reauthorizes the actor before Compute. Only it has engine access.

<span id="default-kubernetes-only-startup"></span>

### Kubernetes-only startup

`internal/occcli/checkout.go:optionalCheckoutRepository`,
`internal/occdev/openshell_k3d.go:upK3d`,
`internal/occdev/gateway_k3d.go:installDevelopmentRoutingControllers`,
`internal/occdev/repository_k3d.go:enableDevelopmentRepository`,
`internal/occdev/open_browser.go:openBrowserURL`.

`optionalCheckoutRepository` resolves a checkout root or empty standalone mode.
Before tools or state creation, `upK3d` requires a Namespace DNS label (`<= 63`
chars; cleanup accepts longer owned names) and rejects checkout-only options
standalone (`OCC_DEVELOPMENT_COMPUTE_DRIVER=docker`,
`OCC_DEVELOPMENT_CONTROL_PLANE=compose`, `OCC_DEVELOPMENT_SIGN_IN=keycloak`,
`OCC_DEVELOPMENT_REPOSITORY_INPUT_DIRECTORY`,
`--sandbox-network-policy[-ceiling]-file`). `upK3d` preflights `k3d`, `kubectl`,
`helm`, plus checkout-only `git`; neither mode needs host `node`, `python3`, or
`yq` (`OCC_DEVELOPMENT_CHANNEL_EGRESS=1` opts into Envoy channel egress via
`gateway_k3d.go`).

Standalone `resolveDevelopmentImages` and `validateStandaloneDevelopmentImages`
select release-stamped `@sha256:` controller/runtime images (checking
`org.opencontainers.image.revision` against clean VCS metadata) or explicit
overrides. `resolveDevelopmentChart` and `prepareDevelopmentChart` select the
stamped or explicit OCI chart and run `helm pull` once into `0700`
`<state>/chart/` (default `$HOME/.local/state/openclaw-enterprise/dev/chart/`,
verifying one symlink-free `0600` `.tgz`) across Helm passes.

Both k3d profiles use legacy iptables. On Linux sharing the host kernel,
`iptables_k3d.go:checkLegacyNATTable` checks legacy iptables and `br_netfilter`,
failing fast if module metadata confirms unloaded/absent.
`host_ports_k3d.go:checkDevelopmentHostPorts` matches TCP bindings overlapping
`127.0.0.1`/wildcards, falls back to `io.podman.compose.project`, and scopes the
Docker stack hint to `dockerDevelopmentComposeProject`. Both profiles use an
IPv4 node resolver (Linux Docker picks the first glibc nameserver) without
changing host DNS; `node_dns_k3d.go:checkDevelopmentNodeDNS` fails on refused
DNS. For local registries, `registry_k3d.go` treats Docker 29's `"invalid IP"`
as unset and checks `registryNetworkAttached` before disconnecting stopped
containers.

Without OpenShell, startup verifies the pinned Envoy manifest, awaits k3s
Gateway API CRDs, installs Envoy (rolling back on failure), and mints local
gateway TLS in Go. `gateway_k3d.go:waitDevelopmentCRDEstablished` polls until
`Established`, retrying transient `kubectl get crd` errors;
`waitDevelopmentGatewayAPICRDs` shares one deadline across all four k3s CRDs and
skips 15s diagnostics on cancel. Before proxy trust,
`network_k3d.go:verifyDevelopmentNetworkPolicy` verifies allowed/denied traffic
with credential-free Pods (short grace periods, UID-preconditioned deletes,
cleanup before policy removal) and rechecks Driver policies post-bootstrap
(point-in-time, single-node).

`resolveCodexVerificationMode` defaults to `workspace-write` in checkout and
standalone modes (allowing explicit `danger-full-access` only with Sandbox
`none`). With `danger-full-access`, `kubernetes.go:prepareDevelopmentCodexSandbox`
skips probing (workloads keep `RuntimeDefault`; presets unchanged; see
[development verification](../../guides/deploy/codex-sandbox.md#explicit-container-only-development-verification)).

In `workspace-write` mode (checkout or standalone), before Installation, the
in-process Go preparer (`internal/occdev/codex_seccomp_k3d.go`, embedding
`codex_sandbox_probe.sh`) validates owned single-node k3d state and probes
`RuntimeDefault` in an ephemeral Namespace with a credential-free Pod. Confirmed
denial triggers [content-addressed `Localhost` profile derivation](../../guides/deploy/local-kubernetes-development.md#start-the-profile)
(`codex_seccomp_profile.go`), create-only `ln` install, CRI policy equality,
confinement/missing-profile fail-closed checks, and private
`codex-seccomp-provenance.json`. Before cleanup, non-canceled failures emit
`OCE_CODEX_SECCOMP_READINESS_FAILURE` (`runtime-default-pod-readiness` plus
allowlisted reason or `null`) or `OCE_CODEX_SECCOMP_PROBE_FAILURE` via
SIGPIPE-safe, 250 ms-bounded pipe/socket writes. Fresh-context cleanup deletes
the Namespace (`--wait=true`) and `codex-seccomp-*` scratch dir, preserving
primary errors; failure triggers rollback.

Startup awaits the programmed Gateway and proxy Pods; Envoy sources must match
the node's Pod CIDR, and tenant ingress admits only that exact proxy peer.
Loopback HTTPS uses a per-installation CA whose leaf covers only console and
Agent hosts; API/browser NodePorts publish on loopback, and the CA key stays
private. `upK3d` prints
[browser trust instructions](../../guides/operate/troubleshooting.md#the-local-console-reports-a-certificate-error)
beside the URL and CA path; readiness does not establish trust. After readiness,
`--open` (`internal/occdev/open_browser.go:openBrowserURL`, Kubernetes Compute
only) validates the Console `http(s)` URL and best-effort launches `open`
(macOS) or `xdg-open` (Linux with `DISPLAY`/`WAYLAND_DISPLAY`, 5s wait);
headless/unsupported hosts or opener errors warn without failing startup.

### 12. Select Kubernetes development and preserve cleanup ownership

`internal/occdev/command.go` (`selectEngine`, `pinEndpoint`, `podmanEndpoint`),
`internal/occdev/up.go:Up`, `internal/occdev/state.go`,
`internal/occdev/state_unix.go`, `internal/occdev/state_other.go`.

`pinEndpoint` keeps `DOCKER_HOST` over `DOCKER_CONTEXT` (resolving context only
when `DOCKER_HOST` is empty) or resolves/verifies Podman's API socket, setting
`DOCKER_HOST` and `DOCKER_SOCK`. State pins endpoint, project, and cluster.
Default state is `<temp>/openclaw-development` in a checkout and
`${XDG_STATE_HOME}/openclaw-enterprise/dev` (or
`$HOME/.local/state/openclaw-enterprise/dev`) standalone. `stateDirectory`,
`ensureStandaloneStateParent`, and `checkExistingStateAncestors` (with
`state_unix.go`/`state_other.go`) reject `:`/`@` on creation (existing paths
stay valid for cleanup), require canonical symlink-free paths and `0700` user
ownership, create missing standalone parents at `0700`, and verify every
standalone ancestor up to `/` is user- or root-owned and not
group/world-writable unless sticky (rechecked by `check`/`down`).

Startup refuses existing resources. `compose_config.go:resolveCompose` resolves
inheritance, env files, interpolation, and absolute paths. `Up` strips
`x-openclaw-bootstrap-password`, claims exclusive `0700` state, runs
`bootstrap.go:prepareBootstrapCredentials`, and writes the Compose snapshot.
`AnalyzeCompose` validates publications; `validateResourceOwnership` rejects
external/unscoped networks and volumes. `setKubernetesBridgeGateway` keeps an
explicit gateway or picks the first usable subnet address. The provider
validates the snapshot before creating resources; for `podman-compose`, startup
enforces `x-podman.in_pod: false` and `--in-pod=false` against untracked Pods.

`compose.go:prepareComposeBootstrapSQL` copies default SQL (`0644`) for
read-only binds (including checkout aliases); custom/writable mounts stay
unchanged and state stays `0700`. Pre-start failures remove incomplete state
despite `OCC_DEVELOPMENT_KEEP_ON_FAILURE`; retention requires a snapshot and
resource startup. Kubernetes-only mode enters `upK3d` before Compose rendering.

`repository_k3d.go` validates inputs. After authenticated bootstrap and
Namespace readiness, it binds the server-assigned Namespace ID, generates CA and
exact-host certificates, and upgrades Helm with Kubernetes inputs, Repo Driver,
and worker sidecar. Discovery checks approved references and profiles
([required inputs](../../guides/deploy/local-repository-credentials.md#prepare-the-approved-inputs)).

### 13. Bootstrap OCC, create k3d, and prepare runtime configuration

`internal/occdev/up.go:Up`, `internal/occdev/kubernetes.go:writeKubeconfigs`,
`internal/occdev/openshell.go:prepareOpenShell`.

`bootstrap_mounts.go:prepareBootstrapMounts` builds outside the startup timeout,
bounding `--no-start --no-build` creation and lookup separately.
`command.go:composeServiceIDArgs` includes stopped containers, requiring one
project/service match (`com.docker.compose.oneoff=False` on Docker).
`compose_process_unix.go:ownComposeProcessGroup` drains descendants on
completion/cancellation; unconfirmed termination stops retries and retains state
without rollback.

With Docker and a selected runtime, bootstrap and cluster setup overlap after
PostgreSQL creation. After kubeconfig, OpenShell overlaps
`installDevelopmentRoutingControllers` with runtime import and OpenShell install
before routing resolves PostgreSQL and starts OCC; failure drains siblings
before rollback. Cold builds and Podman install routing afterward.

Envoy installs after waiting for k3s Gateway API CRDs (checksum, CRD, and
rollout checks) before GatewayClass acceptance; Go mints local gateway TLS
directly. Without OpenShell, `OCC_DEVELOPMENT_K3S_IMAGE` defaults to `+v1.35` (latest patch);
explicit images skip lookup, and OpenShell pins its image. Cluster creation
binds loopback API, preserves default kubeconfig/context, and sets
`developmentImageGCArgs` (100/99 thresholds; disk-pressure eviction stays on).

Non-root API/worker containers receive read-only config/kubeconfig without
engine access; host kubeconfig stays private. `importRuntime`,
`importDevelopmentController`, and `importDevelopmentRepositoryService` validate
and forward optional `OCC_DEVELOPMENT_BUILD_CA_FILE` as the
[build CA](../../reference/settings/development.md) secret for source builds;
selected images skip building. `importRuntime` retries once within budget on
Podman exit 125 for a missing Buildah cached top layer.

`engineImageReference` resolves engine names (Podman `localhost/`, Docker Hub),
defaults `:latest`, and rejects missing/ambiguous matches. For multi-arch
digests Docker 29 cannot fully export,
`k3d_import.go:stageDevelopmentPlatformChild` selects the platform child
(unlisted sources or failed pulls keep the pinned ref). `importDevelopmentImage`
resolves cluster digests. Both paths call
`status_proxy_k3d.go:developmentStatusProxySource` before `writeInstallation`,
keeping caller context. `up.go:poll` bounds route commands to 2m;
`developmentStatusProxyCidr` requires one non-network IPv4 `cni0` `/32` in the
Pod CIDR (errors/cancellation skip Installation writing and clean up).

`writeInstallation` enables Kubernetes Compute, Configuration, and Secret
Drivers, native IAM, OpenClaw and hosted Codex catalogs, default Presets (without
OpenShell), transport Secret prefix, Gateway storage class, and 4 GiB Gateway /
6 GiB Harness limits. `Up` writes kubeconfig, then creates
`oce-installation-secrets` for the OCC TokenService custody marker before API
startup (failure aborts; cluster deletion removes it). With OpenShell, `Up`
installs the Gateway in
[managed workspace mode](../openshell-sandbox-provisioning.md#0-create-the-development-control-plane).

`compose_routing.go:prepareComposePrivateFiles` builds selected services before
`--no-build` startup, assigning `0600` browser TLS files to proxy UID/GID and
OpenShell routing files to API/worker UID/GID. The hybrid snapshot adds
`compose.native-admin.yaml`; its CA signs console/wildcard Agent hosts,
`browser-proxy` terminates loopback HTTPS, and Agent `ClusterIP` Services stay
behind Envoy. `composePostgresDevelopment` passes `OCC_AUTH_BASE_URL` to
admission; `apps/controller/src/index.ts:createFastifyApp` requires exact Host
and optional exact Origin from loopback or trusted CIDRs, rejecting sibling
hosts, other Origins, forwarded headers, and untrusted peers.

### 14. Prove readiness and clean up the owned Kubernetes profile

`internal/occdev/up.go:waitReady`,
`internal/occdev/bootstrap.go:verifyBootstrapKey`,
`internal/occdev/down.go` (`Down`, `cleanup`),
`internal/occdev/state.go:readState`.

Once ready, `verifyBootstrapKey` authenticates with `bootstrap-client-key.json`
before exclusive CLI export; cancellation triggers cleanup. OpenShell awaits
Namespace/Workspace readiness. Readiness and repository discovery use
`occclient.Client.WithContext` deadlines. Compose Kubernetes profiles verify the
HTTPS session route using the generated CA and console host. `k3d cluster create --timeout`
uses `OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS`. On chmod/write/close error,
`exclusiveWrite` deletes only new files (including partial external keys) and
reports removal errors.

Shutdown validates marker, state, and snapshot before stopping API/worker and
removing owned resources via the recorded engine (temporary kubeconfigs preserve
k3d contexts). Podman retries direct removal by exact project labels and
verifies container/volume/network absence without cascades or image pruning.
Shutdown (5m) and rollback (2m) verify k3d image volume absence before
discarding state; errors keep state, and retry commands preserve the state dir
despite `TMPDIR` changes. Success removes state and owned key (keeping external
`--key-output`); rollback removes newly exported keys.

### 15. Start and remove the optional Keycloak profile

`internal/occdev/keycloak_k3d.go` (`installDevelopmentKeycloak`,
`signInDevelopmentKeycloak`), `internal/occdev/down.go:cleanup`.

With `OCC_DEVELOPMENT_SIGN_IN=keycloak` (checkout-only), Kubernetes-only sandbox
`none` provisions Keycloak before readiness, then enables OIDC and attaches
Alice to the admin. See [Keycloak lifecycle](keycloak.md) for validation,
DNS/TLS, both Helm passes, recovery, and teardown.

## Debugging and Verification

After cleanup, `upK3d` may report `controller-image-import` or
`codex-sandbox-preparation` failures. `startup_failure.go` preserves routing
details; `concurrently` retains sibling cleanup failures. Helpers/CI keep one
allowlisted final [failure record](../../reference/cli/local-development.md)
(including older formats); ambiguity, success, and cleanup yield none, and
stdout is unauthenticated.

- `go test ./internal/occdev ./internal/occcli` covers checkout/standalone
  dispatch, release image/chart selection, state ancestor ownership, and `--open`.
- `node --test tests/integration/dev-up-compose-startup.test.ts tests/integration/dev-up-compose.test.mjs tests/integration/dev-up.test.mjs`
  covers profile selection, config, readiness, rollback, and cleanup with inert
  commands.
- `OCC_TEST_DEV_UP_OPENSHELL_REAL=1` / `OCC_TEST_DEV_UP_OPENSHELL_COMPOSE_REAL=1 node --test tests/integration/dev-up-openshell-k3d-real.test.mjs`
  runs Kubernetes-only or Compose-backed OpenShell real-cluster proofs.
- `OCC_TEST_DEV_UP_K3D_REAL=1 node --test --test-concurrency=1 tests/integration/dev-up-k3d-real.test.mjs tests/integration/dev-up-k3d-refusals-real.test.ts tests/integration/dev-up-k3d-keycloak-real.test.ts`
  runs [real launcher cases](../../testing/kubernetes.md#keycloak-local-launcher-coverage)
  (including Keycloak login, persistence, and failure cleanup).
- `OCC_TEST_LOCAL_FIRST_AGENT_CONTROL_UI=1 node --test tests/integration/local-first-agent-real.test.mjs`
  checks HTTPS console/Control UI origins and deployed Configuration policy.
- Startup proves no Agent creation or model turns; use runtime integration.

## Related docs

- [Return to the parent flow](../docker-compose-development.md).
- [OpenShell Sandbox provisioning](../openshell-sandbox-provisioning.md).
- [Local Kubernetes development](../../guides/deploy/local-kubernetes-development.md).

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-11 05:28: Document complete runtime source validation before the Compose build. (authoring-run/7776249f-9ccf-44cb-aae2-a56f3047cf16 - 289a2cf89b8db648b997d249689c0a7ae2bf146d)

- 2026-12-10 23:34: Use hosted Codex discovery. (authoring-run/cdeec700-9410-4098-b67e-74adf604c345 - b6268ee4724a944258d84c0b56820c9b3fc6a3ea)
- 2026-12-09 06:22: Document Podman retry. (authoring-run/65ba5198-326b-457d-8702-c6afdd4ba7a0 - 11485e834358a1bc5ad38cbe04ba43767c847898)
- 2026-12-08: Trace standalone `occ dev up` (checkout-only `git`, release image/OCI chart pull, private standalone state ancestors, in-process Go Codex seccomp verification) and `--open`.
- 2026-12-07: Document in-process Go Codex seccomp preparation and dropped host `node` preflight.
- 2026-12-04 16:47: Create the TokenService storage Namespace before starting the API in either mode. (authoring-run/b14a8318-a87d-44a4-a956-c51e4a48ce82 - 30f02fe5be7b2bd8c4220b0b4a4ea361c926c695)
- 2026-12-04 09:05: Sync preflights, endpoint/state validation, CRD retries, Docker 29 registry checks, build CA forwarding, and Compose/Podman browser-proxy mounts with `main`.

[Compose development startup documentation history](startup/history.md) preserves the older dated entries.
