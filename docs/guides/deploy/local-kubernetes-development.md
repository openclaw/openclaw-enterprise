# Local Kubernetes development

Run PostgreSQL, the OpenClaw Control Plane (OCC), and Agents in OpenClaw Enterprise's
(OCE) disposable, loopback-only k3d cluster.

## Start the profile

[Install](local-kubernetes-tools.md) Node.js, pnpm, Go, Git, k3d, kubectl, Helm,
and Docker or Podman for k3d and images. The Linux bundle includes `yq` v4 for
[local image upgrades](local-k3d-image-upgrade.md). Startup works without it.

K3s needs the [cpuset controller](../operate/troubleshooting.md#local-k3s-cannot-find-the-cpuset-controller).
Use rootful Podman. Rootless storage is separate and unsupported.
For [native Linux Podman](local-kubernetes-tools.md#prepare-native-rootful-podman),
run `sudo systemctl start podman.socket`.

`./scripts/dev-up` selects its own endpoint. For `./scripts/k3d` tests and demos,
see [the system Podman socket](local-kubernetes-podman.md).

On macOS or Linux without host root, share the checkout and state with a rootful
Podman machine. Linux needs `/dev/kvm`, `gvproxy` and `virtiofsd`. If helpers
are outside Podman's search path, add their directory alongside the defaults in
`[engine] helper_binaries_dir` and export `CONTAINERS_CONF_OVERRIDE` pointing
to that file before starting the machine.

```bash
podman machine init --rootful --cpus 8 --memory 16384
podman machine start
```

To convert an existing default machine, stop its workloads and run
`podman machine stop`, `podman machine set --rootful` and `podman machine start`.

Choose your rootful connection from `podman system connection list`.
Keep these settings through cleanup.

```bash
export CONTAINER_CONNECTION=podman-machine-default-root
export OCC_DEVELOPMENT_STATE_DIRECTORY="$HOME/openclaw-development"
```

If Docker is installed too, run `export OCC_DEVELOPMENT_CONTAINER_ENGINE=podman`.
Leave `DOCKER_HOST` and `CONTAINER_HOST` unset for socket discovery.

Build the CLI as your user:

```bash
go build -trimpath -o bin/occ ./cmd/occ
```

For [Slack channel egress](#configure-slack-channel-egress), run
`export OCC_DEVELOPMENT_CHANNEL_EGRESS=1` before starting a fresh stack.

Start a trusted checkout with **native Linux Podman** as follows.

```bash
sudo env PATH=/usr/local/bin:/usr/bin:/bin OCC_DEVELOPMENT_CONTAINER_ENGINE=podman \
  OCC_DEVELOPMENT_CHANNEL_EGRESS="${OCC_DEVELOPMENT_CHANNEL_EGRESS:-0}" \
  OCC_DEVELOPMENT_STATE_DIRECTORY=/var/lib/openclaw-development ./scripts/dev-up
```

For Docker or a rootful Podman machine, run `./scripts/dev-up` as your host user.

`scripts/dev-up` does not build or refresh `bin/occ`. Run `pnpm cli:build` after
changing or pulling Go CLI source.

The launcher installs PostgreSQL and OCE, without OpenShell, on pinned K3s in
`oce-system` and writes the administrator password and service key to private state.
It prepares [routing prerequisites](workspace-routing.md#requirements)
and matching Helm/Installation settings before bootstrap.

`occ dev up` enables both [Plugin Drivers](../../reference/drivers/plugin-bundled.md).
Dedicated Agents use OpenClaw's Google Workspace/Slack catalog or Codex's OpenAI curated catalog.
[Configure plugins](../../reference/agent-plugins.md) with required credentials and network access.

Before bootstrapping, startup checks the Codex `0.164.0` sandbox with
its exact imported runtime image. If the node's `RuntimeDefault` blocks it, the
launcher derives a [reviewed profile](codex-sandbox.md) from the node's actual
policy and installs it only on the owned k3d node. Only dedicated Codex
containers select it. Startup verifies workspace-write and outside-write
boundaries and missing-profile failure. Private `codex-seccomp-provenance.json`
records hashes and node provenance. Unsupported policy, runtime, or verification
fails startup and rolls back the owned cluster. Ubuntu 24.04: see
[troubleshooting](../operate/troubleshooting.md#local-codex-sandbox-check-fails).
Recreate the installation after runtime, kernel, or image changes.

Without OpenShell, [prepare GitHub credentials](local-repository-credentials.md#prepare-the-approved-inputs)
before startup.

### Select another profile

Set `OCC_DEVELOPMENT_CONTROL_PLANE=compose` for
[Compose OCC](#run-occ-in-compose-with-kubernetes-compute), or
`OCC_DEVELOPMENT_COMPUTE_DRIVER=docker` for the Docker Compute preview, which
cannot deploy Agents. See the [profile table](../../reference/cli/local-development.md#select-a-profile).

### Sign in through Keycloak

Set `OCC_DEVELOPMENT_SIGN_IN=keycloak` for Keycloak sign-in. The engine
must bind free host port `127.0.0.1:443` and make it reachable from the host;
other published ports must differ. k3d publishes ports at creation; changes
require `dev-down` and fresh `dev-up`.

The persistent realm attaches `alice` to the existing administrator through
[OIDC](oidc-sign-in.md), makes passwords recovery-only, and keeps
[Agent native administration](../../reference/agent-native-admin.md) enabled.
OpenShell
is unsupported; password-only remains the default.

Import `browser-ca.crt` and `gateway-ca.crt` into your browser; add the printed
`/etc/hosts` entry. In Console, choose **Continue with Keycloak**; use `alice`
with `keycloak-alice-password`. Keep the administrator password for recovery.

`dev-down` destroys the realm volume and cluster. If cleanup retains state,
repair the reported access problem and retry with the same profile and directory.
Remove host entries and imported CAs separately. The
[Keycloak lifecycle](../../flows/docker-compose-development/keycloak.md) covers
Helm, recovery, installation-only drift checks and certificate copying.

### Run OCC in Compose with Kubernetes compute

For a fresh hybrid profile:

```bash
export OCC_DEVELOPMENT_COMPUTE_DRIVER=kubernetes
export OCC_DEVELOPMENT_CONTROL_PLANE=compose
export OCC_DEVELOPMENT_SANDBOX_DRIVER=none
./scripts/dev-up
```

Expect `Control plane: Compose` and `Compute Driver: Kubernetes`. PostgreSQL,
OCC, and its worker run in Compose; Agents run in k3d. This profile includes the default Presets
and the same Codex seccomp preparation, but not the Kubernetes-only browser
endpoint, private workspace routing, or repository service. Dedicated Codex
requires [hybrid private routing](local-compose-kubernetes.md), configured
before creating Agent Namespaces. That page also covers Compose repository
connections. Channel egress is unavailable in this hybrid profile because Compose
OCC has no API Pod grant. Use the Kubernetes-only profile for
[Slack channel egress](../integrations/slack.md#configure-managed-channel-egress).

If the K3s channel lookup fails or times out, follow
[local image-lookup troubleshooting](../operate/troubleshooting.md#local-k3s-image-lookup-fails).

### Start the OpenShell fail-closed profile

[Public GitHub reads](local-sandbox-network-policy.md#turn-off-public-git-reads)
are on by default. [Managed access](../repository-credentials.md#register-the-app)
requires [Kubernetes-only setup](local-setup.md). Compose lacks Gateway authentication.

```bash
go build -trimpath -o bin/occ ./cmd/occ
export OCC_DEVELOPMENT_SANDBOX_DRIVER=openshell
./scripts/dev-up
```

The CLI creates one k3d cluster with pinned OpenShell `v0.1.11`, Agent Sandbox,
cert-manager, and Envoy Gateway assets. PostgreSQL, the central OpenShell Gateway,
and OCE run in `oce-system`; Agent Sandbox runs in `agent-sandbox-system`.
Tenant Workspaces, Sandboxes, and Agent Pods use OCC-owned `oce-*` Namespaces.
Startup exposes loopback, waits for Namespace/Workspace readiness,
and privately writes kubeconfig and an administrator key.

Agent Sandbox reuses verified native content from cached children or indexes; cache
misses pull on the host. Custom manifests retain image/pull policy.

Preload failures report import errors before controller creation. Rollout failures
report controller status, image IDs and Warning reasons, excluding messages, environment and logs.

For native rootful Linux Podman with Compose:

```bash
pnpm cli:build
sudo env PATH=/usr/local/bin:/usr/bin:/bin \
  PODMAN_COMPOSE_PROVIDER=podman-compose \
  OCC_DEVELOPMENT_CONTAINER_ENGINE=podman \
  OCC_DEVELOPMENT_COMPUTE_DRIVER=kubernetes \
  OCC_DEVELOPMENT_CONTROL_PLANE=compose \
  OCC_DEVELOPMENT_SANDBOX_DRIVER=openshell \
  OCC_DEVELOPMENT_STATE_DIRECTORY=/var/lib/openclaw-development \
  ./scripts/dev-up
```

Root owns the private state directory. From your normal account, copy only the public CA.

```bash
ca_dir=$(mktemp -d) &&
  sudo cat /var/lib/openclaw-development/browser-ca.crt > "$ca_dir/browser-ca.crt"
```

Import that copy into your usual browser. Keep the directory and credential permissions
unchanged. In a private terminal, use `sudo cat /var/lib/openclaw-development/initial-admin-password`
for sign-in. For [CLI checks](#verify-the-local-boundary), use `sudo kubectl --kubeconfig <path> get pods -A`
and `sudo ./bin/occ --url <url> --service-key-file <path> installation get` with the printed values.

Compose configures private Envoy routing in k3d, mounts its key and CA only in the controller
and `worker-kubernetes`, and records the node hostname and Envoy NodePort in the Installation.
OCC enables native administration and serves Console and Agent hosts over loopback HTTPS.
`OCC_DEVELOPMENT_BROWSER_PORT` must differ from Compose and k3d API ports.
[Enable each Agent's browser origin](native-admin.md) to use its UI.
Compose uses the disposable k3d cluster’s administrator kubeconfig. Do not use
this profile with existing clusters or configure hybrid routing manually.

Runtime changes need [explicit source verification](../../../deploy/runtime/README.md#verify-runtime-source).

Image preparation requires [host registry access](../operate/troubleshooting.md#local-agent-sandbox-controller-image-pull-fails).
Set absolute paths in `OCC_DEVELOPMENT_OPENSHELL_HELM_CHART` and
`OCC_DEVELOPMENT_OPENSHELL_AGENT_SANDBOX_MANIFEST`. For candidates,
[select images by digest](local-openshell-images.md).

See [startup network policy](local-sandbox-network-policy.md) for binary/endpoint rules.

Select the engine with `OCC_DEVELOPMENT_CONTAINER_ENGINE=podman` or `docker`.
Kubernetes-only startup rejects Compose arguments.

Startup prints the private [state directory](../../reference/settings/development.md#required-development-controller-environment)
with kubeconfig and credentials: `openclaw-development` under the temporary
directory (macOS: `/private/var/folders/<id>/T`). Set absolute
`OCC_DEVELOPMENT_STATE_DIRECTORY` for startup and cleanup to override it; parent
paths cannot contain symlinks (macOS: use `/private/tmp/...`, not `/tmp/...`).
`OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS` bounds Compose startup commands, cluster
readiness, and later waits. Separate image builds run until completion or cancellation.
Failures roll back owned resources; retained state includes cleanup instructions.
Failed key writes remove partial outputs, preserve existing files, and report cleanup errors.

Startup refuses existing state or clusters. [Rebuild after source edits](#rebuild-after-a-source-edit);
cleanup discards the Installation.
State stays mode `0700`; generated mounts are container-readable but inaccessible
to other host users. The default kubeconfig and context stay unchanged.

Give each stack distinct state directories, cluster names, bridge subnets and ports,
including Compose's `OCC_POSTGRES_PORT` (default 55432). Size the host or engine VM for
OCC and your Agents ([measurements](installation-profiles.md)). Each Gateway requests
2560 MiB (4 GiB limit). Each dedicated Codex Harness requests 768 MiB (6 GiB limit).
Together they reserve 3.25 GiB, or 5 GiB with initial workspace files.
Let the helper manage each stack through cleanup.

<a id="require-both-proxies-before-enabling-slack"></a>

## Configure Slack channel egress

[Channel egress](channel-egress.md#local-development) defaults to off.
When enabled, startup checks Envoy controller readiness. Deployment checks
that Envoy applied the channel policy before granting access.

Existing releases need [current inputs](local-k3d-image-upgrade.md#apply-installation-changes),
the original backup and installed images. Before retrying or deploying Agents,
reconcile Helm status, history and values, the decoded live Installation key's
SHA-256, and API and worker rollout checksums and readiness against the intended
revision. Fresh profiles may lack checksum annotations. Keep Secret contents private.
Do not rerun `dev-up`, recreate bootstrap storage or delete the cluster.

For legacy chart-managed proxies, follow
[Envoy channel egress](one-off-upgrades.md#envoy-channel-egress). If the upgrade
is interrupted, reconcile the original operation journal against actual cluster
state before resuming with [Recover and verify](one-off-upgrades.md#recover-and-verify).
Do not automatically repeat an operation with an unknown outcome. The upgrade
deploys the recorded Agents. After it succeeds, verify
[Console directory lookup and Gateway Socket Mode](../integrations/slack.md#configure-managed-channel-egress)
without another deployment.

For a separate Installation change, follow
[Installation recovery](production-installation-changes.md) if the outcome is
uncertain. If the change leaves affected running Slack Agents on their previous
configuration, deploy new versions to update the Gateway proxy and network policy.
Verify Slack afterward.

## Verify the local boundary

Use the printed API and kubeconfig paths:

```bash
export KUBECONFIG="<Kubeconfig path printed by scripts/dev-up>"
kubectl get pods -A

export OCC_URL="<API URL printed by scripts/dev-up>"
export OCC_SERVICE_KEY_FILE="<Service key file printed by scripts/dev-up>"
./bin/occ installation get
```

In Kubernetes-only mode, the API is reachable only through the loopback k3d
publication, whose Service selects a dedicated in-cluster proxy admitted by
exact Namespace and Pod labels in the OCE Helm NetworkPolicy. The OCE API itself
remains a ClusterIP Service, and the worker authenticates to Kubernetes
in-cluster. With OpenShell, the API (which registers credential sources), the
worker, and dedicated Agent Gateways reach OpenShell Gateway through a narrow
development NetworkPolicy in `oce-system`.

The launcher sets
[`network.pluginStatusProxySourceCidrs`](../../reference/drivers/kubernetes-compute/networking-and-isolation.md#networking)
to the k3d node's Pod bridge address, enabling plugin status and diagnostics and
letting a dedicated Codex Gateway start once on a first deploy. The two-minute
bridge-route wait also bounds each container-engine lookup.

For Credential Design 1.0, configure the OpenShell Backend and Sandbox without
the retired Gateway or Refresh Driver selections. Select TokenService and native
Credential Proxy delivery, then [register and bind a Source](deploy-first-agent.md#1-select-or-register-the-model-credential).
See [credential implementation status](../../reference/credential-sources.md#implementation-status).

The Kubernetes-only OpenShell Gateway requires TLS, mTLS and authentication.
Static-inference enforcement is separate and off by default; it is not required
for model access or protected Git. The Compose-backed profile still permits
unauthenticated Gateway users inside its disposable, loopback-owned cluster.
Do not carry that setting into a shared cluster or container network.

Because this cluster is disposable and single-profile, the helper binds the chart's tenant worker, configuration, and Secret ClusterRoles
to the OCE service accounts cluster-wide. This is not a production RBAC pattern:
production and shared clusters must use the tenant-local RoleBindings in the
production deployment guide.

To verify a fresh Kubernetes-only installation without OpenShell, use the
[real local installation test](../../testing/kubernetes.md#local-kubernetes-installation).

To pause a reusable Kubernetes-only stack, verify ownership and the cluster name
on the recorded engine endpoint. Use `k3d cluster stop <name>` and later
`k3d cluster start <name>` on that endpoint to
[preserve storage across restarts](#preserve-storage-across-restarts). `dev-down`
deletes the cluster, local storage and private state.

Use a separate disposable cluster with authorized OpenAI model access, sandboxed
Chromium and certutil. Follow [OpenShell test setup and cleanup](../../testing/openshell.md#test-setup-and-cleanup)
from the trusted repository root. The helper-owned Kubernetes-only test inherits
your environment and selects fresh state, a unique cluster name and free ports.
Keep the separate-stack requirements above. Do not assume pausing releases the
bridge subnet or stops Compose.

The selected real test must pass without a skip. It verifies the Helm-installed
OCE control plane and PostgreSQL Pods, bootstrap and new Namespace Workspace
reconciliation, immutable image registration and owned-cluster cleanup. It also
creates an Agent and checks a real model reply using an OIDC fixture. The fixture
does not qualify a live OIDC provider.

## Configure workspace storage on single-node k3d

Dedicated Agents use separate RWO workspace and Gateway claims on `local-path`
storage. Deployment stops the previous version, causing downtime; see
[storage ownership and recovery](../../reference/drivers/kubernetes-compute/storage-and-credentials.md#harness-storage).

Check the Agent namespace with the printed kubeconfig and context:

```bash
kubectl --kubeconfig '<profile-kubeconfig>' --context '<profile-context>' \
  -n '<agent-kubernetes-namespace>' get pvc,pods
```

Expect a `Bound` RWO claim, then a running Harness Pod. With
`WaitForFirstConsumer`, claims remain pending until Pod creation. RWX claims are unsupported.
Do not change a PVC's access mode in place.

### Preserve storage across restarts

The node's `/var/lib/rancher/k3s` volume holds workspace files and K3s state.
Restarts keep it; deleting the cluster, volume, or profile destroys it.
Local-path storage is node-bound; cross-node workloads need a portable
StorageClass.

PostgreSQL is a StatefulSet, and a launcher NetworkPolicy allows egress by its
Pod label and the k3d subnet, so the profile survives `k3d cluster stop`/`start`.

The `local-path` reclaim policy is `Delete`: deleting a claim may delete its
backing directory. Nothing here backs up Agent workspaces. Long-lived demos need
a durable private state directory, not `/tmp`.

## Rebuild after a source edit

Controller builds record Git `HEAD`; read it with **Debug mode** in Console
Settings. See [controller image builds](../../contributing/local-development.md#build-a-controller-image)
for standalone builds and source metadata limits.

Running containers use immutable image digests. After controller, runtime, migration,
Helm, or OpenShell integration changes, run `./scripts/dev-down` then `./scripts/dev-up`.
Startup rebuilds both images unless you selected existing images. Recreating individual
Compose services can change their IPs and invalidate the gateway allowlist.

On native Linux Podman, use the same `sudo env` settings for both commands as in
[Kubernetes-only setup](#start-the-profile) or [Compose with OpenShell](#start-the-openshell-fail-closed-profile).

Teardown deletes the Installation and database. If
repository access was enabled, check the
[credential cleanup limitation](local-repository-credentials.md) before removing
the cluster. For a persistent Helm-installed k3d environment, complete the
[upgrade migration checklist](upgrade-checklist.md), then the
[local k3d image upgrade procedure](local-k3d-image-upgrade.md).

## Resolve node DNS failures

On Linux Docker, the launcher gives its k3d node the host's first non-loopback
IPv4 upstream resolver, because k3d's default refuses queries on iptables-nft
hosts. If the node still cannot resolve image registries, set a DNS server
reachable from the node network for a fresh startup:

```bash
OCC_DEVELOPMENT_K3D_DNS_RESOLVER='<reachable-dns-ip>' ./scripts/dev-up
```

The host resolver is unchanged; the
[setting reference](../../reference/settings/development.md#required-development-controller-environment)
covers its node effect and the `k3d` value.

## Stop and clean up

If repository access was enabled, first follow the
[credential cleanup guidance](local-repository-credentials.md); the launcher
does not verify credential disposal before removing the cluster.
Use the startup account, checkout and state directory.
For native Linux Podman:

```bash
sudo env PATH=/usr/local/bin:/usr/bin:/bin OCC_DEVELOPMENT_CONTAINER_ENGINE=podman \
  OCC_DEVELOPMENT_STATE_DIRECTORY=/var/lib/openclaw-development ./scripts/dev-down
```

For Docker or a rootful Podman machine, run the printed cleanup command.

Cleanup uses the recorded engine endpoint and cluster name. If deletion fails, it
keeps the state directory so a retry never discovers or deletes an unrelated
cluster.

## Limits

Both local k3d profiles use K3s legacy iptables mode. Kubernetes-only startup
without OpenShell checks policy traffic before configuring gateway proxy trust and
again against the initial Gateway Namespace. These startup checks cover only the
tested single-node traffic and do not monitor later policy failures.

Startup readiness does not prove Agent deployment, model execution, provider
authentication, or dedicated Codex WebSocket execution; OpenShell startup proves
only its infrastructure and fail-closed boundary. The
[Kubernetes testing guide](../../testing/kubernetes.md) covers those
credentialed real-cluster checks.

## Gateway placement boundary

Dedicated Gateways and Harnesses share one tenant namespace but retain separate
Pods, ServiceAccounts, credentials and storage. The local profile schedules
Gateways on its single k3d server, which does not prove production node isolation. Production must configure
`runtime.gatewayNodeSelector` and `runtime.nodeSelector` for disjoint trusted and
data-plane pools. See [production Namespace preparation](production-agents.md#prepare-each-namespace)
for the scoped RoleBindings.

- This is a development environment, not a production deployment recipe.
- The OpenShell development profile remains fail-closed for unsupported Secret and
  workload-identity projections, so Workspace readiness does not prove that an
  Agent Sandbox can start or complete a model turn.
