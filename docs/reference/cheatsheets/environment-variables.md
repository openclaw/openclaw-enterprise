# Environment variables cheat sheet

The controller reads its environment and does not load `.env` automatically.
See [configuration precedence](../settings.md) and [test variables](../../testing/README.md).
This page omits undocumented variables generated for Agent containers and development tools.

## CLI

Resource-command flags override connection settings. See the [CLI reference](../cli.md).

- `OCC_URL` — Control Plane HTTP(S) origin; required for resource commands.
- `OCC_SERVICE_KEY_FILE` — Path to a service-key JSON response; required for resource commands.
- `OCC_NAMESPACE` — Namespace ID for scoped resource commands.
- `OCC_CA_BUNDLE` — Additional PEM certificate-authority bundle for HTTPS.
- `OCC_TIMEOUT_SECONDS` — OCC request or installation handoff timeout in whole seconds; default: `30`.
- `XDG_STATE_HOME` — Absolute local state root for generated installation recovery inputs; defaults to `$HOME/.local/state`. Keep it outside the checkout.

For the [CLI installer](../../guides/cli.md#install-the-cli-and-start-a-local-stack):

- `OCC_VERSION` selects the release tag. `--version` takes precedence.
- `OCC_INSTALL_DIR` selects the binary directory when you omit `--bin-dir`. The fallback is `XDG_BIN_HOME`, then `$HOME/.local/bin`.
- `OCC_INSTALL_RELEASES_URL` selects the source for both the CLI and its checksum. Use a trusted release host.
- `OCC_INSTALL_KUBECTL_BASE_URL`, `OCC_INSTALL_K3D_BASE_URL`, and `OCC_INSTALL_HELM_BASE_URL` select tool mirrors. Downloaded tools must match the installer’s pinned checksums.

## Controller and authentication

- `OCC_GOOGLE_WORKLOAD_IDENTITY_PROVIDER` — Helm sets the [Google workload identity provider](../../guides/console/google-workload-identity.md) on the API container outside GKE. Omit on GKE.

See the [production settings](../settings/production.md) or
[development settings](../settings/development.md) for required inputs. The browser
console uses the current origin and has no separate environment settings.

- `NODE_ENV` — Required mode: `development` or `production`; shared with the worker and bootstrap.
- `OCC_HOST` — API bind address: one explicit Pod IP in production; loopback for host-process development.
- `OCC_PORT` — API listener port; no process default.
- `OCC_CONSOLE_THEME_DIRECTORY` — Host directory consumed by the [Compose theme override](../../guides/deploy/console-theme.md#podman-or-docker-compose); not read by the API.
- `OCC_CONSOLE_THEME_DIR` — Optional absolute directory for the API's public [console theme bundle](../console/theming.md); applied at startup.
- `OCC_CONFIG_PATH` — Absolute path to trusted Installation YAML. Required in production.
- `OCC_INSTALLATION_CHECKSUM` — Optional lowercase SHA-256 hex digest of the [exact startup file](../configuration.md#installation-startup-configuration). Helm uses `controlPlane.installationChecksum`.
- `OCC_AGENT_WORKLOAD` — Production API and worker JSON for [Agent access tokens](../authentication/agent-workloads.md). Off by default. Bundled verifiers cover dedicated Kubernetes Compute and the stock Strands Box launcher.
- `OCC_AUTH_SECRET` — Signs sessions and provides key material for device-login handles and challenges. Production requires a high-entropy secret. Development has a local-only fallback.
- `OCC_AUTH_BASE_URL` — Authentication, cookie, and exact development browser origin; required in production; default in development: `http://127.0.0.1:3000`.
- `OCC_AUTH_RECOVERY_USER_ID` — Existing local password administrator protected for recovery when Google or OIDC sign-in is enabled.
- `OCC_AUTH_OIDC_ENROLLMENT` — Optional JSON admission, account creation and Group mapping policy, including `createAccount.requireVerifiedEmail` (default `true`); see [OIDC enrollment](../authentication/team-enrollment.md).
- `OCC_AUTH_PASSWORD_SIGN_IN` — `all` (default) or `recovery-only`, which lets only the recovery account sign in with a password; requires Google or OIDC sign-in. See [recovery-only password sign-in](../authentication/external-sign-in.md#recovery-only-password-sign-in).
- `OCC_AUTH_GOOGLE_CLIENT_ID` — Optional Google OAuth web client ID; selects the provider instance. Requires the client secret and the recovery user ID; see [Google sign-in](../../guides/deploy/google-sign-in.md).
- `OCC_AUTH_GOOGLE_CLIENT_SECRET` — Protected server-side client secret for the configured Google OAuth client.
- `OCC_AUTH_GOOGLE_ALLOWED_DOMAINS` — Optional comma-separated Google Workspace hosted domains; when set, sign-in requires a matching `hd` claim and a verified email.
- `OCC_AUTH_OIDC_ISSUER`, `OCC_AUTH_OIDC_AUTHORIZATION_URL`, `OCC_AUTH_OIDC_TOKEN_URL`, `OCC_AUTH_OIDC_JWKS_URL` — Flat OIDC issuer and HTTPS/443 DNS endpoints (set all with client credentials and recovery user ID, or none); see [OIDC sign-in](../../guides/deploy/oidc-sign-in.md) and [Keycloak](../../guides/deploy/oidc-keycloak.md).
- `OCC_AUTH_OIDC_CLIENT_ID`, `OCC_AUTH_OIDC_CLIENT_SECRET` — Flat OIDC client credentials.
- `OCC_AUTH_OIDC_TOKEN_AUTH` — `client_secret_post` (default) or `client_secret_basic`.
- `OCC_AUTH_OIDC_DISPLAY_NAME` — Optional Console button label, 1–40 printable characters; default `single sign-on`.
- `OCC_AUTH_OIDC_SCOPES` — Optional space-delimited OAuth scopes including `openid` (plus `profile` for Entra `oid`). See [OIDC settings](../settings/oidc.md).
- `OCC_SCIM_SOURCE` — [Directory source name](../../guides/deploy/scim-users.md) (`auth.scim.source` in Helm).
- `OCC_SCIM_ANCHOR` — Signed identity claim, `sub` (default) or Entra `oid`.
- `OCC_SCIM_GROUP_ALLOWLIST` — [Allowed Groups](../../guides/deploy/scim-group-allowlist.md) as a JSON array. `[]` blocks Group writes.
- `OCC_SCIM_BASE_URL` — Base for SCIM links (default `/scim/v2` on the Console origin).
- `OCC_AUTH_OIDC_PROVIDERS` — Comma-separated list of 1–8 [named OIDC providers](../settings/oidc.md#multiple-oidc-providers); mutually exclusive with flat `OCC_AUTH_OIDC_*` vars.
- `OCC_AUTH_OIDC_<KEY>_*` — Per-provider settings (`_` for `-`): `ISSUER`, `AUTHORIZATION_URL`, `TOKEN_URL`, `JWKS_URL`, `CLIENT_ID`, `CLIENT_SECRET`, and optional `TOKEN_AUTH`, `SCOPES`, `DISPLAY_NAME`, `ENROLLMENT`, `LEGACY_CALLBACK`.
- `OCC_AUTH_TRUSTED_PROXY_CIDRS` — Production-only, off by default: comma-separated ingress or load balancer CIDRs. IPv4-mapped IPv6 counts as IPv4 (prefix 1–32); entries covering every IPv4 or every IPv6 address are refused. Trusted peers may report client addresses for sign-in limits; see [trusted proxies](../settings/production.md#external-sign-in-and-trusted-proxies).
- `OCC_AUTH_TRUSTED_PROXY_PRESET` — `ingress-nginx` (default) or `aws` (Application Load Balancer), both reading `X-Forwarded-For`, or `generic`. A Network Load Balancer that preserves client addresses needs no trusted proxy.
- `OCC_AUTH_CLIENT_IP_HEADER` — Lowercase header carrying the client address, such as `x-real-ip`; required by `generic` only.
- `OCC_AGENT_NATIVE_ADMIN_ENABLED` — Enables the Agent native admin pilot; default: `false`.
- `OCC_AGENT_RUNTIME_LOGS_ENABLED` — `false` makes the Agent runtime status and log routes answer `501`; default: `true`. Set by the chart's `agentRuntimeLogs.enabled`.
- `OCC_CONTROL_PLANE_AUDIT_ENABLED` — Enables Control Plane request and worker audit and authorized Agent audit reads. Defaults to `true` in development and `false` in production. Set both processes together with `controlPlaneAudit.enabled` in Helm. See the [audit guide](../../guides/topics/audit-log.md).
- `OCC_CONTROL_PLANE_AUDIT_REQUIRE_DISCLOSURE_RECEIPT` — Require a committed record for each authorized Agent audit page or content read. API only. Defaults to `false`. See [production settings](../settings/production.md#control-plane-audit).
- `OCC_AGENT_NATIVE_ADMIN_SESSION_MODE` — `shared-cookie` (default) or guarded OIDC `host-only-exchange`; see [native access](../agent-native-admin.md#host-only-session-exchange).
- `OCC_AGENT_NATIVE_ADMIN_DOMAIN` — Agent hostname suffix; required for shared browser sessions even when native access is disabled.
- `OCC_AGENT_NATIVE_ADMIN_GIT_COAUTHOR_ENABLED` — Adds verified OCE account details to each new Agent created with browser access; default: `false`. Set by the chart's `agentNativeAdmin.gitCoauthor`.
- `OCC_GATEWAY_API_KEY_PATH` — API/worker absolute path to the private gateway service-key file for operator RPCs and dedicated node enrollment.
- `OCC_CHART_SECRET_STORE` — Helm sets this to `false` when it skips the [private Kubernetes store](../drivers/kubernetes-secret.md#tokenservice-private-custody). OCC rejects the Kubernetes Secret Driver in that case.
- `OCC_INSTALLATION_SECRET_NAMESPACE` — Private namespace for the Kubernetes Secret Driver. Helm sets the name for the API and Worker when it provisions the store. Outside Helm, provision a dedicated namespace (default `oce-installation-secrets`) and grant the controller access to its Secrets.
- `OCC_PREPROVISIONED_NAMESPACE` — API/worker JSON `{"namespaceId", "uid"}` binding one operator-created tenant namespace; set by Helm `preprovisionedNamespace`. See [preprovisioned namespace](../drivers/kubernetes-compute/preprovisioned-namespace.md).
- `NODE_EXTRA_CA_CERTS` — Additional process-wide Node.js PEM trust, read at startup. The chart combines API roots ([OIDC CA settings](../settings/oidc.md)); Compute combines public [Sandbox endpoint](../drivers/sandbox.md#interface) and execution-cluster roots for the dedicated Gateway.
- `OCC_GATEWAY_CA_PATH` — API-only path to the Gateway-only CA bundle that dedicated Harness nodes trust; empty means none. Unset, node enrollment uses `NODE_EXTRA_CA_CERTS`. Helm sets it with OIDC CA values.
- `OCC_CA_SOURCES`, `OCC_DATABASE_CA_SOURCE` — Chart-set labels (value, Secret and key) that the OIDC CA startup checks print in their errors instead of mount paths. Helm sets them with OIDC CA values; not operator inputs.
- `OCC_CHART_OPENSHELL_AUDIT` — Retired chart flag. Helm rejects `controlPlaneAudit.openShellExporterSecret`; bundled OpenShell startup still refuses the flag if it is present. Not an operator input. See [OpenShell network decisions](../../guides/topics/openshell-audit.md).
- `OCC_CHART_RUNTIME_AUDIT` — Chart-set service identity and ports for the private runtime audit listener when audit and Gateway routing are enabled; not an operator input. See [production settings](../settings/production.md#control-plane-audit).
- `OCC_CHART_GATEWAY_ROUTING` — Helm supplies the routing mode and listener settings to the check Job, API and worker. Omit routing from the Installation. See [production settings](../settings/production.md).
- `OCC_CHART_OPENSHELL_OPERATOR_DIR` — Helm sets the shared [OpenShell operator certificate directory](../backends.md#openshell-gateway) for startup checks. It is empty when `backend.openshell.operatorSecretName` is unset.
- `OCC_CHART_OPENSHELL_OPERATOR_MOUNTED` — Helm sets this to `false` in the API when `backend.openshell.operatorWorkerOnly` is true. The API still validates the Worker’s paths and cannot use operator credentials.
- `OCC_CHART_STRANDS_BOX_WORKER_READINESS` — Helm sets `enabled` when both `strandsBox.workerReadiness` and `gatewayRouting.enabled` are true. Otherwise it sets `disabled` and startup refuses the bundled [Strands Box Driver](../drivers/strands-box.md).

## PostgreSQL and migrations

See [PostgreSQL settings](../settings/operations.md#postgresql-connection-authentication)
for authentication modes and TLS requirements.

- `OCC_DATABASE_URL` — Application-role URL for the API, worker, and bootstrap.
- `OCC_MIGRATION_DATABASE_URL` — Separate migrator-role URL for migrations, the SCIM operator utility and `pnpm auth:maintain`. Never use it for the API or worker.
- `OCC_DATABASE_POOL_MAX` — API pool size; client default: `10`.
- `OCC_DATABASE_AUTH` — `password` (default) or `azure-workload-identity`.
- `AZURE_TENANT_ID` — Workload identity tenant; required in Azure mode.
- `AZURE_CLIENT_ID` — Workload identity client; required in Azure mode.
- `AZURE_FEDERATED_TOKEN_FILE` — Projected token file; required in Azure mode.
- `OCC_POSTGRES_PORT` — Local Compose PostgreSQL host port; default: `55432`.

## Installation bootstrap

These belong to initialization and its setup tools, not the running API or worker. See
[production bootstrap settings](../settings/production.md#production-installation-bootstrap-environment)
and [development defaults](../settings/development.md#required-development-controller-environment).

- `OCC_BOOTSTRAP_ADMIN_EMAIL` — Initial production administrator email.
- `OCC_BOOTSTRAP_INSTALLATION_NAME` — Initial production Installation display name.
- `OCC_BOOTSTRAP_ADMIN_PASSWORD_INPUT_FILE` — Absolute UTF-8 input file for the initial administrator password; required for fresh initialization in both modes.
- `OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE` — Absolute UTF-8 input file for the cryptographically generated initial service key; required for fresh initialization in both modes.
- `OPENCLAW_DEV_EMAIL` — Development administrator email; default: `admin@openclaw.local`.
- `OPENCLAW_DEV_PASSWORD` — Development setup-tool password input; the initializer reads the private password file instead.
- `OPENCLAW_DEV_INSTALLATION_NAME` — Development Installation display name; default: `OpenClaw Local Development`.

## Worker

The worker shares `NODE_ENV`, `OCC_DATABASE_URL`, `OCC_CONFIG_PATH` and `OCC_INSTALLATION_CHECKSUM` with
the API. It does not use API listener or session-authentication settings. See
[worker settings](../settings/operations.md#controller-worker-environment).

- `OCC_WORKER_POLL_INTERVAL_MS` — Idle polling delay; default: `250` ms; at most `2147483647`.
- `OCC_WORKER_LEASE_DURATION_MS` — Claim lease; default: `5000` ms; at most `2147483647`.
- `OCC_WORKER_MAX_ATTEMPTS` — Maximum work attempts; default: `5`.
- `OCC_WORKER_CONVERGENCE_TIMEOUT_MS` — Pending Namespace convergence, Agent deployment and live SandboxPolicy application timeout, including queue time; default: `900000` ms.
- `OCC_WORKER_DATABASE_TIMEOUT_MS` — Client-side bound on each worker database query; default: `60000` ms; at most `2147483647`.
- `OCC_WORKER_READINESS_PATH` — Optional absolute path for the readiness marker; packaged probes require it.
- `OCC_WORKER_LIVENESS_PATH` — Optional absolute path for the run-loop progress marker; the packaged liveness probe checks its age.
- `OCC_AUDIT_OTLP_ENDPOINT`, `OCC_AUDIT_OTLP_CERT_SHA256`, `OCC_AUDIT_OTLP_TOKEN_FILE`, `OCC_AUDIT_OTLP_CA_FILE` — Worker settings for [Agent audit export](../../guides/topics/audit-export.md). Off by default; not exposed by the stock Helm chart.

## Local development and Compute

These settings belong to the checkout's development stack. See
[development settings](../settings/development.md#required-development-controller-environment)
for supported engines, images, and security restrictions.

- `OCC_DEVELOPMENT_COMPUTE_DRIVER` — `kubernetes` (default) or `docker`; the Docker preview cannot deploy Agents.
- `OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE` — `workspace-write` (default) or explicit `danger-full-access`; controls [workspace-write startup verification](../../guides/deploy/codex-sandbox.md#explicit-container-only-development-verification), without changing Agent presets.
- `OCC_DEVELOPMENT_SANDBOX_DRIVER` — `none` (default) or `openshell`; OpenShell requires Kubernetes Compute.
- `OCC_DEVELOPMENT_CONTROL_PLANE` — `kubernetes` or `compose`; the default follows the Compute Driver. Kubernetes control plane requires Kubernetes Compute; Compose mode keeps PostgreSQL and OCC in Compose while Kubernetes Compute runs in k3d.
- `OCC_DEVELOPMENT_CHANNEL_EGRESS` — Optional `0` (default) or `1` for Kubernetes-only `occ dev up`; enables managed channel egress proxy when set to `1`.
- `OCC_DEVELOPMENT_CHART_REF` — Optional canonical `oci://<host>/<path>` or absolute local Helm chart override for Kubernetes-only `occ dev up`.
- `OCC_DEVELOPMENT_CHART_VERSION` — Optional `X.Y.Z` semver version for an `oci://` chart in Kubernetes-only `occ dev up` (disallowed with local/checkout charts).
- `OCC_DEVELOPMENT_PROTECTED_EGRESS` — Unset, empty, or `0` preserves ordinary startup; `1` is retired and rejected before effects. See the [retirement notice](../../guides/deploy/local-openshell-images.md#select-the-protected-profile); gateway auth remains independent.
- `OCC_DEVELOPMENT_OPENSHELL_HOST_GATEWAY_IP` — Retired; any presence, including an empty value, is rejected. Remove it from the environment; see [development settings](../settings/development.md).
- `OCC_DEVELOPMENT_DATABASE_NAME` — Optional disposable `openclaw_k8s_` database for the Kubernetes control plane; see [development settings](../settings/development.md).
- `OCC_DEVELOPMENT_CONTAINER_ENGINE` — `auto` (default), `docker`, or `podman`; Kubernetes-only mode uses it for k3d and image operations, while Compose mode also requires its Compose provider.
- `OPENCLAW_DEV_PORT` — Published API port on host loopback; default: `3000`.
- `OCC_DEVELOPMENT_BROWSER_PORT` — Published HTTPS browser port on host loopback; default: `8443`.
- `OCC_DEVELOPMENT_SIGN_IN` — Unset or `keycloak`; the Kubernetes-only profile without OpenShell runs a development Keycloak on `127.0.0.1:443` and signs the administrator in as `alice` with recovery-only passwords. See [Sign in through Keycloak](../../guides/deploy/local-kubernetes-development.md#sign-in-through-keycloak).
- `OCC_DEVELOPMENT_TRUSTED_BRIDGE_CIDR` — Compose bridge allowed to reach the development API.
- `OCC_DEVELOPMENT_TRUSTED_FORWARDER_CIDR` — Single private forwarding IP; supplied automatically for rootful macOS Podman.
- `OCC_DEVELOPMENT_CONFIGURATION_ROOT` — Absolute path to the development filesystem Configuration Driver's root.
- `OCC_DOCKER_RUNTIME_IMAGE` — Shared image for the Docker gateway and Agent; may replace the two separate images.
- `OCC_DOCKER_GATEWAY_IMAGE` — Docker gateway image when a shared image is not used.
- `OCC_DOCKER_AGENT_IMAGE` — Docker Codex Agent image when a shared image is not used.
- `OCC_KUBERNETES_RUNTIME_IMAGE` — Existing local or loopback-registry Kubernetes runtime image; Kubernetes-only startup requires a matching controller digest and checkout commit.
- `OCC_DEVELOPMENT_BUILD_CA_FILE` — Optional host public PEM trust bundle for HTTPS downloads during direct local Kubernetes runtime, controller, and repository image builds and `scripts/dev-up` direct runtime builds.
- `OCC_DEVELOPMENT_CONTROLLER_IMAGE` — Existing local or loopback-registry OCE controller digest matching the runtime and checkout commit for the Kubernetes-only profile.
- `OCC_DEVELOPMENT_REPOSITORY_INPUT_DIRECTORY` — Private local repository registry, App key, and approved upstream IPv4 `/32` endpoint inputs.
- `OCC_DEVELOPMENT_REPOSITORY_IMAGE` — Optional matching immutable repository service image for the Kubernetes-only profile.
- `OCC_DEVELOPMENT_IMAGE_REGISTRY_CONTAINER` — Disposable loopback registry for digest-pinned images (Kubernetes-only image pair/services; Compose runtime only). Labels and platform are verified against digests.
- `OCC_DEVELOPMENT_POSTGRES_IMAGE` — Existing local PostgreSQL image for the Kubernetes-only profile; defaults to the pinned PostgreSQL 18.6 image.
- `OCC_DEVELOPMENT_NODE_BASE_IMAGE` — Immutable Node 24 base used when building the Kubernetes-only OCE controller image.
- `OCC_DEVELOPMENT_STATE_DIRECTORY` — Private Kubernetes state; defaults to `<temp>/openclaw-development` in a checkout or `${XDG_STATE_HOME}/openclaw-enterprise/dev` (`$HOME/.local/state/openclaw-enterprise/dev`) standalone. Reuse for cleanup.
- `OCC_DEVELOPMENT_COMPOSE_PROJECT` — Compose control-plane project's name; default: `openclaw-enterprise-development-kubernetes`. Kubernetes-only mode does not use Compose.
- `OCC_DEVELOPMENT_KUBERNETES_NAMESPACE` — Kubernetes namespace that runs the control plane in the Kubernetes-only profile; default: `oce-system`.
- `OCC_DEVELOPMENT_KUBERNETES_CLUSTER` — Disposable k3d cluster; default: a generated name beginning with `occ-dev-`.
- `OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS` — Startup, cluster, and service readiness timeout (excludes image builds); default: `600` seconds per wait in Kubernetes-only mode, `300` in Compose.
- `OCC_DEVELOPMENT_KEEP_ON_FAILURE` — Nonempty keeps a failed `occ dev up` stack, state directory, and copied service key for inspection; pre-startup Compose failures still clean up. See [development settings](../settings/development.md).
- `OCC_DEVELOPMENT_KUBERNETES_API_PORT` — Local Kubernetes API port; default: `6443`.
- `OCC_DEVELOPMENT_K3D_DNS_RESOLVER` — Optional IPv4 resolver for either local k3d profile, or `k3d` for k3d's default; Linux Docker defaults to the host's upstream resolver.
- `OCC_DEVELOPMENT_K3S_IMAGE` — K3s node image or channel for Compose control plane without OpenShell; default: `+v1.35`. Kubernetes-only and OpenShell profiles use their pinned image.
- `OCC_DEVELOPMENT_KUBERNETES_DISK_THRESHOLD_PERCENT` — Disposable cluster disk-pressure threshold; default: `5`.
- `OCC_DEVELOPMENT_OPENSHELL_GATEWAY_IMAGE`, `OCC_DEVELOPMENT_OPENSHELL_SANDBOX_IMAGE`, `OCC_DEVELOPMENT_OPENSHELL_SUPERVISOR_IMAGE` — Complete set of local SHA-256 image references for an explicit [OpenShell candidate](../../guides/deploy/local-openshell-images.md); requires the source revision selector.
- `OCC_DEVELOPMENT_OPENSHELL_SOURCE_REVISION` — Full OpenShell commit that all three candidate image revision labels must match; consistency evidence, not build provenance.
- `OCC_DEVELOPMENT_OPENSHELL_HELM_CHART` — Optional OpenShell Gateway chart directory or archive.
- `OCC_DEVELOPMENT_OPENSHELL_AGENT_SANDBOX_MANIFEST` — Optional Agent Sandbox manifest path; otherwise the pinned manifest is downloaded and verified.
- `OCC_DEVELOPMENT_OPENSHELL_GATEWAY_ENDPOINT` — External OpenShell gateway `https` origin replacing the in-cluster gateway; requires the three OIDC variables below.
- `OCC_DEVELOPMENT_OPENSHELL_OIDC_TOKEN_URL` — External-gateway OIDC client-credentials token endpoint (`https` or numeric loopback `http`).
- `OCC_DEVELOPMENT_OPENSHELL_OIDC_CLIENT_ID` — OIDC client ID for the external gateway.
- `OCC_DEVELOPMENT_OPENSHELL_OIDC_CLIENT_SECRET_FILE` — Absolute path to a nonempty external-gateway OIDC client secret file; copied into private state.
- `OCC_DEVELOPMENT_OPENSHELL_CA_FILE` — Optional PEM CA bundle for external gateway/issuer TLS; unset uses system trust.
- `OCC_DEVELOPMENT_OPENSHELL_GATEWAY_ID` — External gateway Kubernetes driver ID (DNS-1123 label, `<= 33` chars) for supervisor policies; defaults to bundled gateway ID.
- `PODMAN_COMPOSE_PROVIDER` — Select `podman-compose` or `docker-compose` for Compose with Kubernetes Compute on Podman. Without a selection, the launcher looks for `docker-compose` first.

- `OCC_CONTAINER_ENGINE_SOCKET` — Podman API socket; the development helper supplies it automatically.
- `DOCKER_HOST`, `DOCKER_CONTEXT` — Set only one. With both set, Docker probes the context but the Kubernetes launcher uses `DOCKER_HOST`. It requires a local `unix:///` socket and records the endpoint.
- `CONTAINER_CONNECTION`, `CONTAINER_HOST` — Podman's connection selection; preserved during Docker-profile cleanup when Podman is the engine.
- `CONTAINERS_CONF_OVERRIDE` — Optional Podman configuration file for [machine helpers outside the default search path](../../guides/deploy/local-kubernetes-development.md#start-the-profile). Keep it set through cleanup.

### First Agent and local model credentials

These inputs belong to the [local first-Agent helper](../../../scripts/first-agent.ts).
Use only one of the two credential inputs. In production, use
[platform Secret bindings](../configuration/secrets.md) instead of setting the
credential on the controller.

- `OPENAI_API_KEY` — Authorized credential for local real-model use.
- `CODEX_ACCESS_TOKEN`, `CODEX_ACCESS_TOKEN_FILE` — Personal access token or private token file for the OpenShell dedicated Codex first-Agent helper. Select one credential input.
- `OPENAI_API_KEY_FILE` — Absolute path to a private credential file for the first-Agent helper.
- `OPENCLAW_FIRST_AGENT_MODEL` — Plain OpenAI model ID, without a provider prefix; default for a new Agent: `gpt-6-astra`.

## Observability

Set `logging.level` in Installation YAML. See [Observability](../../guides/observability.md) and [Agent tracing](../../guides/observability/agent-tracing.md).

- `OCC_METRICS_ENABLED`, `OCC_METRICS_HOST`, `OCC_METRICS_PORT` — Private API/worker metrics; the production Helm chart enables Pod-IP port 9464 by default. See [Metrics](../metrics.md).
- `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` — Collector export endpoint; required by the logging Compose override.
- `OCC_TRACE_CA_CONFIG_MAP` — Helm-mounted ConfigMap name for the receiver CA.
- `OCE_TRACE_TLS_CERT`, `OCE_TRACE_TLS_KEY` — Receiver TLS certificate and key paths.
- `OCE_TRACE_GATEWAY_NAMESPACE` — Gateway Pod watch namespace. An empty string selects all namespaces.
- `OCE_TRACE_BACKEND_ENDPOINT` — Trace backend OTLP HTTP base URL.
- `OTEL_COLLECTOR_PORT` — Local Collector Fluent Forward port; default: `24224`.
- `OTEL_COLLECTOR_METRICS_PORT` — Local Collector metrics port; default: `8888`.
- `OCC_DOCKER_LOGGING_ADDRESS` — Docker Compute log destination; local override default: `127.0.0.1:24224`.
- `OCE_WORKER_OBSERVATIONS_FILE` — Exact private JSONL input read by the worker termination Collector; required. See [Worker termination observations](../../guides/observability/worker-terminations.md).
- `OCE_WORKER_STATE_DIR` — Private persistent directory for worker termination Collector offsets and export queue; required. See [Worker termination observations](../../guides/observability/worker-terminations.md).
