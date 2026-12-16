# Production controller settings

For startup configuration and precedence, see the
[settings reference](../settings.md).

Omit `installation.argoCD` for Helm releases. The [direct Argo CD experiment](../../guides/deploy/argocd-control-plane.md)
requires full syncs, one guarded bootstrap and the recorded Installation ID on
later verification. Pending migrations block rollout.

## Required production controller environment

The production API is internal-only by default: provision a Kubernetes
`ClusterIP` Service and a default-deny ingress `NetworkPolicy` allowing only
approved namespace and Pod selectors. Helm validates peer label maps; the
cluster must enforce NetworkPolicies. Never expose it via `NodePort`,
`LoadBalancer`, `hostNetwork`, or a public endpoint.

The chart gives API and worker Pods unrestricted egress while restricting
inbound access via default-deny and approved ingress policies. Initialization,
Agent, Sandbox, collector, and proxy workloads do not inherit that egress grant;
initialization receives only configured DNS, database, and Kubernetes API
access.

Chart-managed isolated workloads, including initialization, collector, and proxy
Pods, use the configured `dns.namespace` and `dns.podLabels` peers on UDP and TCP
ports `53` and `5353`. Port `5353` supports OpenShift DNS backends after Service
address translation.

For [native admin access](../../guides/deploy/native-admin.md), trusted ingress
routes the Console and Agent hosts to OCC. OCC strips the shared session cookie
before forwarding to the private Gateway. Keep that listener and Agent Services
private. Only approved ingress peers can reach the optional
[public Envoy listener](../gateway-routing.md#public-domains).

| Variable                       | Required value or format                                                                                           | Behavior                                                                                                                     |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                     | Exactly `production`.                                                                                              | Enables durable production controller composition.                                                                           |
| `OCC_HOST`                     | One explicit Pod interface IP address.                                                                             | Wildcard addresses and implicit hostnames are rejected.                                                                      |
| `OCC_PORT`                     | Decimal integer from `1` through `65535`.                                                                          | Selects the internal listener port exposed by the operator's Service.                                                        |
| `OCC_DATABASE_URL`             | Explicit PostgreSQL application-role URL.                                                                          | Must connect to the already migrated controller database. With TLS verification, an IP host must match an IP subjectAltName. |
| `OCC_CONFIG_PATH`              | Absolute path to trusted Installation startup YAML.                                                                | Selects Configuration, IAM, Compute, and optional account Drivers.                                                           |
| `OCC_INSTALLATION_CHECKSUM`    | Optional [startup file](../configuration.md#installation-startup-configuration) SHA-256 digest.                    | Rejects mismatched bytes before YAML parsing.                                                                                |
| `OCC_AUTH_SECRET`              | Mounted high-entropy Better Auth secret, 32 characters minimum.                                                    | Signs sessions and derives the [device-login encryption key](../drivers/kubernetes-compute/codex-oauth-storage.md).          |
| `OCC_AUTH_BASE_URL`            | HTTPS DNS origin without path, query, fragment or user info; must share a non-public suffix with the Agent domain. | Defines the Better Auth base URL and cookie origin.                                                                          |
| `OCC_GATEWAY_API_KEY_PATH`     | Optional absolute path to the private gateway service-key file.                                                    | The API reads the key for each operation. The worker uses it for node enrollment.                                            |
| `OCC_PREPROVISIONED_NAMESPACE` | Optional JSON `{"namespaceId","uid"}` binding one operator-created namespace; set by Helm.                         | API and worker. See [preprovisioned namespace](../drivers/kubernetes-compute/preprovisioned-namespace.md).                   |
| `NODE_EXTRA_CA_CERTS`          | Optional PEM bundle for private Gateway or IdP CAs.                                                                | Node reads it at process startup. Normal leaf renewal under that CA does not require a restart; root-bundle changes do.      |
| `OCC_GATEWAY_CA_PATH`          | Optional absolute path to the Gateway-only CA bundle; empty means no private Gateway CA.                           | API only; Harness node enrollment reads it instead of `NODE_EXTRA_CA_CERTS`. Helm sets it with OIDC CA values.               |

[Managed channel egress](../drivers/kubernetes-compute/channel-egress.md) uses
Installation configuration and Helm values. OCC derives its provider listener
from those settings; no separate proxy environment variables are supported.

`OCC_AGENT_RUNTIME_LOGS_ENABLED` (`true` or `false`, default `true`) switches the
[Agent logs](../../guides/topics/agent-logs.md) routes; `false` makes them answer
`501`. The chart sets it from `agentRuntimeLogs.enabled`.

All browser sessions require `OCC_AGENT_NATIVE_ADMIN_DOMAIN`, including the
bootstrap process and installations with native access disabled. In default shared-cookie mode, OCC derives the
shared cookie domain from it and the HTTPS `OCC_AUTH_BASE_URL`. The removed
`OCC_AUTH_COOKIE_DOMAIN` and `agentNativeAdmin.sharedCookieDomain` inputs are rejected.

Native browser access uses these settings:

| Variable                              | Required value or format                                                                      | Behavior                                                                                                                                  |
| ------------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `OCC_AGENT_NATIVE_ADMIN_ENABLED`      | `true`.                                                                                       | Enables Agent chat and administration through native browser access.                                                                      |
| `OCC_AGENT_NATIVE_ADMIN_DOMAIN`       | Agent host suffix, such as `agents.oce.example.com`, without scheme, wildcard, port, or path. | Required for shared cookie scope; also derives stable per-Agent browser hosts.                                                            |
| `OCC_AGENT_NATIVE_ADMIN_SESSION_MODE` | `shared-cookie` (default) or `host-only-exchange`.                                            | Host-only exchange requires guarded OIDC and same-site HTTPS; see [native sessions](../agent-native-admin.md#host-only-session-exchange). |

For changes to startup `logging.level`, follow the
[log-level procedure](../../guides/observability.md#1-choose-the-log-level).

The API and worker load the same trusted startup YAML; only the API initializes
the optional [Backend client](../backends.md). Both validate Backend membership
and stored ownership before accepting work. With the bundled Kubernetes Compute
Driver, `drivers.compute.configuration` holds the
[`KubernetesComputeDriverOptions` shape](../drivers/kubernetes-compute.md#configuration).
Production use of that Driver requires `images.requireImmutableDigest: true`,
digest-pinned gateway and Agent image references, projected ServicePrincipal
credentials unless a Sandbox Driver is selected, and exactly one in-cluster
identity or explicitly named kubeconfig/context. The processes then verify
authenticated, TLS-checked, read-only Kubernetes Namespace access before serving
requests or claiming work. Installed Drivers validate their own reviewed
configuration and implementation-specific prerequisites.

Agent workspace-file requests use the selected Compute Driver's private gateway
endpoint; [private Agent gateway routes](../drivers/kubernetes-compute/networking-and-isolation.md#private-agent-gateway-routes)
define the hostname contract and each setting's role.

Helm always sets `OCC_CHART_GATEWAY_ROUTING` for the API, worker and any
Installation check. Startup rejects Installation routing even if the chart disables
it. For bundled Kubernetes Compute it validates the
[effective routing settings](../gateway-routing.md#routing-configuration)
without changing the Installation Secret. Only deployments outside Helm
omit this variable.

For public domains, Helm also passes the API's `OCC_AUTH_BASE_URL`,
`OCC_AGENT_NATIVE_ADMIN_DOMAIN` and `OCC_AGENT_NATIVE_ADMIN_SESSION_MODE`
to the check Job and worker. Outside Helm, use the same values on the worker.
Startup excludes browser session hosts from public routes.

`OCC_GATEWAY_API_KEY_PATH` mounts a dedicated, high-entropy Envoy service key;
never reuse the Better Auth signing secret or a model-provider credential.
Missing or invalid key files fail startup; a file that becomes unavailable
during rotation makes new requests unavailable. For node enrollment the worker
needs CA trust and namespace-bound HTTPRoute permissions.

The [TLS lifecycle](../gateway-routing.md#tls-and-certificate-lifecycle) covers
the generated private CA, explicit issuers, and the trust OCC loads.

See the [deployment procedure](../../guides/deploy/workspace-routing.md#agent-workspace-files)
for Envoy, cert-manager, native trusted-proxy configuration, and key/certificate rotation.
Kubernetes gateway authentication is always trusted-proxy; private routing
still requires the Installation, Helm, and service-key settings above. Unsupported Drivers and unavailable endpoints return
`503 DEPENDENCY_UNAVAILABLE`.

Sessions and service keys grant no rights without IAM; see
[denials](../authorization.md#denials-and-failures) for `401` and `403`,
[Authentication](../authentication/service-api-keys.md#service-api-keys) for service-key issuance,
scope, and revocation, and the [deployment guide](../../guides/deploy/service-keys.md#service-api-keys-for-automation)
for the procedure. Normal issuance and verification require no additional
settings; initial-key delivery uses the bootstrap settings below.
The API refuses a shorter auth secret with `AUTH_SECRET_INVALID` before it
constructs Drivers, opens PostgreSQL, or changes configured IAM policy.
Auth-secret rotation takes effect after
replacing the mounted Secret and restarting; it also invalidates every
[known-device cookie](../authentication.md#known-devices) until each browser's next sign-in.
Revoking one account's cookies needs no rotation: reset its password.

### Control Plane audit

Audit is off by default. Set Helm `controlPlaneAudit.enabled: true` or
`OCC_CONTROL_PLANE_AUDIT_ENABLED=true` on both the API and worker.
Restrict API access. [Check ledger capacity](../../guides/topics/audit-log.md)
before enablement. Rejected requests can fill the ledger.

Require [disclosure receipts](../../guides/topics/audit-log.md#read-an-agents-audit-events)
via `controlPlaneAudit.requireDisclosureReceipt=true` or
`OCC_CONTROL_PLANE_AUDIT_REQUIRE_DISCLOSURE_RECEIPT=true` on all API replicas
(default `false`, including upgrades; explicit booleans).
Plan [mandatory receipt upgrades](../../guides/deploy/one-off-upgrades.md#required-audit-receipts)
and pause reads until every replica enforces them.

With Helm routing and audit enabled, Helm sets `OCC_CHART_RUNTIME_AUDIT`
with listener identity and ports (not an operator input).
`controlPlaneAudit.tlsMode` defaults to `cert-manager` (auto-managed
Issuers/Certificates); `existingSecret` reuses pre-created
`openclaw-enterprise-runtime-audit-tls` (`tls.crt`, `tls.key`) and
`openclaw-enterprise-runtime-audit-root` (`tls.crt`), delegating provisioning,
trust, and rotation to the operator or launcher.
`controlPlaneAudit.enabled` changes apply on Agent deploy or redeploy. See
[Agent runtime audit](../../guides/topics/audit-log.md#agent-runtime-activity).
Gateway runtime audit uses the Agent state volume for its delivery queue. See
[local recovery](../../guides/topics/agent-runtime-audit.md#recover-local-tool-audit-state).
Helm rejects a non-empty `controlPlaneAudit.openShellExporterSecret`.
[OpenShell network decision audit](../../guides/topics/openshell-audit.md) is not
supported by the bundled Sandbox Driver.

For protected content, configure a dedicated
Secret via `controlPlaneAudit.contentEncryptionSecretName`
(`OCC_AUDIT_CONTENT_SECRET`, optional `OCC_AUDIT_CONTENT_PREVIOUS_SECRETS`);
omitting it falls back to `OCC_AUTH_SECRET` for demos.

The stock Helm chart does not configure audit export yet; it requires a custom
worker deployment and manual database approvals. See
[Export Agent audit metadata](../../guides/topics/audit-export.md).

### External sign-in and trusted proxies

These optional variables reach only the API, never other workloads.

| Variable                        | Helm value                             | Behavior                                                                                                                                                                                                         |
| ------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OCC_AUTH_RECOVERY_USER_ID`     | `auth.recoveryUserId`                  | Existing local password administrator's user ID; designates the recovery account on first activation.                                                                                                            |
| `OCC_AUTH_PASSWORD_SIGN_IN`     | `auth.passwordSignIn`                  | `all` (default, not rendered) or `recovery-only`: only the recovery account may use a password. Needs Google or OIDC; see [recovery-only](../authentication/external-sign-in.md#recovery-only-password-sign-in). |
| `OCC_AUTH_TRUSTED_PROXY_CIDRS`  | `api.trustedProxy.cidrs`               | Comma-separated IPv4 or IPv6 CIDRs, subject to the limits below. Requests whose socket peer is inside them may carry forwarded headers.                                                                          |
| `OCC_AUTH_TRUSTED_PROXY_PRESET` | `api.trustedProxy.preset`              | `ingress-nginx` (default), `aws` or `generic`. Named presets read `x-forwarded-for`. Set with the CIDRs.                                                                                                         |
| `OCC_AUTH_CLIENT_IP_HEADER`     | `api.trustedProxy.clientAddressHeader` | Lowercase header name, up to 64 characters, `generic` only. Sign-in limits key on the client address it carries from a trusted peer.                                                                             |

The API Deployment uses `Recreate`: an upgrade stops the old API Pod first, so
two controllers never serve together. Activation still requires closed ingress and stopped identity writers.

Google and OIDC use the API's control-plane egress. Direct GitHub sign-in
settings are rejected. See [upgrade instructions](../../guides/deploy/oidc-upgrade.md).

`api.trustedProxy` defaults off: `Forwarded`, `X-Forwarded-*`, and `X-Real-IP`
return `403` on API calls (sign-in still works), and the API logs
`authentication.forwarded-refused-warning` at most once a minute: code
`TRUSTED_PROXY_NOT_CONFIGURED`, or `TRUSTED_PROXY_PEER_UNTRUSTED` when the sending
peer is outside `api.trustedProxy.cidrs`. Without a proxy, a
scanner sending `X-Forwarded-For` can trigger `TRUSTED_PROXY_NOT_CONFIGURED`;
ignore it and leave `api.trustedProxy` unset. Failed password sign-ins have per-email limits only: browsers behind
a proxy share its address. Without a trusted proxy, Google and OIDC callbacks
and results use browser cookies for [request limits](../authentication/external-sign-in.md#session-and-recovery-controls).
Starts have only the active request and pending attempt caps.
Startup logs `authentication.sign-in-limit-warning`. Helm notes and profile
rendering also warn without failing. Set `api.trustedProxy` unless the API sees
each client's address. Presets:

- `ingress-nginx`: trust the ingress controller Pod CIDR; read `x-forwarded-for`.
  Keep `use-forwarded-headers` off.
- `aws`: trust Application Load Balancer subnets targeting API Pods; read
  `x-forwarded-for`. A source-preserving Network Load Balancer needs no preset
  unless it fronts ingress-nginx.
- `generic`: `cidrs` and `clientAddressHeader`, such as `x-real-ip`, are required.

Trust only proxies that overwrite or append the header, and admit them through
`api.clients`. Any IPv4-mapped IPv6 spelling counts as IPv4 (prefix 1–32).
The API and chart refuse entries covering every IPv4 or IPv6 address, including
`/0`. Mapped peers and header hops use dotted IPv4 sign-in limit keys.

Rendering rejects invalid provider configuration, shared credential Secrets,
refused proxy CIDRs, or a different header for a named proxy preset. Credential
and routing headers such as `cookie` cannot supply a client address.

### Google sign-in

These optional variables also apply to the API only. Google sign-in uses the same
guarded profile and `OCC_AUTH_RECOVERY_USER_ID` recovery user; see
[Google sign-in](../../guides/deploy/google-sign-in.md).

| Variable                          | Helm value                                 | Behavior                                                                                                                                           |
| --------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OCC_AUTH_GOOGLE_CLIENT_ID`       | `auth.google` Secret key `clientIdKey`     | Google OAuth web client ID; determines the provider instance. Set it with the client secret and recovery user ID, or not at all.                   |
| `OCC_AUTH_GOOGLE_CLIENT_SECRET`   | `auth.google` Secret key `clientSecretKey` | Google OAuth client secret, read from the dedicated `auth.google.secretName` Secret.                                                               |
| `OCC_AUTH_GOOGLE_ALLOWED_DOMAINS` | `auth.google.allowedDomains`               | Optional comma-separated hosted domains. When set, the ID token's `hd` must match one and `email_verified` must be `true`. Requires the client ID. |

Rendering fails on incomplete Google values, a Secret shared with any other
chart Secret, `agentNativeAdmin.enabled` with Google, an HTTP base URL, or an allowed
domain that is not a DNS name.

### OIDC sign-in

OIDC requires the
[single-controller external sign-in profile](../authentication/external-sign-in.md#external-sign-in-profile)
and a recovery account. Google sign-in is optional. See
[OIDC controller settings](oidc.md) for provider endpoints, client credentials
and optional private CA trust.

### Production Installation bootstrap environment

Both environments run `node scripts/bootstrap-installation.mjs` after migration.
`NODE_ENV` selects `development` or `production`; no other mode is accepted.
The initializer uses the application-role database and Better Auth settings.
Development consumes the [`OPENCLAW_DEV_*` defaults](development.md#required-development-controller-environment) and only the private
service-key output path; it never writes a password file. API/worker startup
requires the resulting Installation and does not create credentials.

The packaged Helm initialization Job creates the singleton Installation,
human and service administrators, and initial [`default` Namespace](../namespaces.md#initial-namespace)
before starting the API or worker. Namespace provisioning completes asynchronously
through the worker. Its separate migration
init container receives only `OCC_MIGRATION_DATABASE_URL`; the bootstrap
container receives the application-role `OCC_DATABASE_URL`, Better Auth
settings, and the following bootstrap settings. The Job sets `backoffLimit: 0`;
failed initialization requires [manual repair](../../guides/deploy/service-keys.md#recover-an-incomplete-bootstrap)
before another attempt.

| Variable                                  | Required value or format                                                                   |
| ----------------------------------------- | ------------------------------------------------------------------------------------------ |
| `OCC_AUTH_SECRET`                         | Same mounted Better Auth secret used by the API.                                           |
| `OCC_AUTH_BASE_URL`                       | Same HTTPS DNS origin as the API.                                                          |
| `OCC_AGENT_NATIVE_ADMIN_DOMAIN`           | Same Agent DNS suffix as the API; required for derived shared session cookies.             |
| `OCC_BOOTSTRAP_ADMIN_EMAIL`               | Email address for the first administrator account.                                         |
| `OCC_BOOTSTRAP_ADMIN_PASSWORD_INPUT_FILE` | Absolute UTF-8 file path for the supplied initial password.                                |
| `OCC_BOOTSTRAP_INSTALLATION_NAME`         | Installation display name; it must follow the API Name rule (`INSTALLATION_NAME_INVALID`). |
| `OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE`    | Absolute UTF-8 file path for the supplied initial API key.                                 |

Repeated bootstrap preserves the existing Installation only when the exact
administrator account and IAM identity still match; a mismatch fails closed.
Existing Namespaces stay unchanged; none are backfilled or recreated.
For a read-only candidate-database check, set production database, auth, and
administrator settings and run
`node scripts/bootstrap-installation.mjs --verify-existing "$incumbent_installation_id"`
(obtained independently from the authenticated incumbent Installation). In one
read-only PostgreSQL snapshot, it verifies the singleton ID, bootstrap
administrator account, Principal, and direct role binding, printing
`installation.bootstrap-verified` and the matched ID on success or exiting
nonzero on mismatch or empty database; it requires and creates no bootstrap
credentials. Verify migrations with the
[selected-image migration command](../../guides/deploy/separate-database-upgrade.md#run-a-selected-image-migration)
and `--require-current`.

For fresh Helm installation, precreate `bootstrap.credentials.secretName` in the
release namespace. Its keys default to `admin-password` and `admin-service-key`;
set `passwordKey` and `serviceKeyKey` to select other distinct keys. Only bootstrap
projects the inputs, read-only at `/run/openclaw-bootstrap`. Upgrade Jobs do not
project or require them. No bootstrap PVC is required. Direct initialization uses
protected local files with the same [input contract](../authentication.md#installation-and-account-ownership).
Reruns do not read inputs or rotate credentials; see [recovery](../../guides/deploy/service-keys.md#recover-an-incomplete-bootstrap).

## Agent tracing

Set Helm `tracing.caConfigMap` for a private receiver CA. Match the
[Installation tracing setting](../../guides/observability/agent-tracing.md#enable-tracing).

## Production operational logging collection

`logging.collector` configures the bundled Helm Collector; `enabled` defaults to
`false`. For enablement, existing-Collector reuse, Secret creation, networking,
and delivery checks, use
[Configure platform observability](../../guides/observability.md#kubernetes-and-helm).

When enabled, the chart requires a digest-pinned image, an exact exporter
destination (IPv4 `/32` or paired namespace/Pod selectors), a TCP port, and
nonempty configuration and environment Secret names that differ from each other
and from every other Secret the chart reads or cert-manager writes for an enabled
feature. The named Secrets must be in the control-plane namespace:

- `configSecretName` supplies `collector.yaml`, `kubernetes.yaml`, and
  `exporter.yaml` keys.
- `envSecretName` supplies exporter variables, including
  `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`, through `envFrom`.

Relevant Helm values:

```yaml
logging:
  collector:
    enabled: true
    image: docker.io/otel/opentelemetry-collector-contrib:0.159.0@sha256:1f2c54a30e713fac6b3ae77a1ec84010c2007e29ced8ec666214fc2f6739c1cc
    configSecretName: occ-otel-collector-config
    envSecretName: occ-otel-collector-exporter
    exporter:
      cidr: 203.0.113.10/32
      port: 443
    state:
      sizeLimit: 128Mi
```

See [chart defaults](../../../deploy/helm/openclaw-enterprise/values.yaml) for
`resources`, `state.sizeLimit`, and `tmp.sizeLimit`. The
[security reference](../security.md#operational-log-collection-boundary) owns the
credential, runtime-export, and workload isolation boundaries.

The chart rejects obvious malformed quantities such as `foo`, `10MiB`, and
`1K` in top-level `resources`, `channelEgress.resources`, Collector `resources`,
and Collector volume size limits, with an error naming the setting. It also
rejects a value with a leading `-` (negative) and resource names Kubernetes
refuses. Kubernetes remains responsible for complete quantity validation;
exponent ranges, numeric parsing edge cases and a request above its limit are
not checked during rendering. A successful render does not prove API acceptance. Setting a resource map or Collector size limit to `null` clears its
chart default; a null size limit leaves that volume unlimited.

### Private telemetry defaults

`metrics.enabled` defaults to `true`, with API and worker listeners on their Pod
IP at port `9464`. Both `metrics.scraperNamespaceLabels` and
`metrics.scraperPodLabels` default to empty: no metrics ingress is granted until
both are set. Partial selectors and invalid or API-colliding ports fail rendering.
See [scraping and discovery](../../guides/observability/metrics.md).

For an in-cluster log receiver, set both
`logging.collector.exporter.namespaceLabels` and `podLabels`, set decimal `port`
(1–65535, no leading zeros),
and leave `cidr` empty. This alternative cannot be combined with a CIDR.
Collector metrics use the same paired selector contract under
`logging.collector.metrics`, on fixed port `8888`; metrics ingress is opt-in.
The chart grants only the selected peer and port. Other NetworkPolicies remain
additive, so review them when assessing effective access.
