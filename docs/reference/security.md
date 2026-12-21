# Kubernetes security controls

OpenClaw Enterprise isolates tenant gateway and Agent workloads from the
controller API, worker, and database initialization Job. This page
describes namespace admission, Pod hardening, image approval, and log collection
controls implemented by the Kubernetes Compute Driver and canonical production
Helm chart.

[Agent runtime security](security/runtime-isolation.md) owns credential delivery,
temporary credential exceptions, SandboxDriver containment, and runtime isolation
limits. Review both references when configuring an Installation.

## Namespace admission and resource isolation

The Compute Driver creates or discovers one Kubernetes namespace per OCC
Namespace and requires all three Pod Security labels to be `restricted`:

```text
pod-security.kubernetes.io/enforce=restricted
pod-security.kubernetes.io/audit=restricted
pod-security.kubernetes.io/warn=restricted
```

Selecting an existing namespace with `POST /namespaces` and `existingNamespace`
requires Installation `administer` authorization in addition to ordinary
Namespace creation permission. The worker rechecks that authority immediately
before adoption; revoked access prevents side effects. Its selected Kubernetes
namespace must already be `Active`, carry
`openclaw.dev/namespace-lifecycle: external`, enforce all three restricted
security labels, and have the required tenant-local RoleBindings. The worker
rejects foreign tenant markers and NetworkPolicies before binding its exact
`openclaw.dev/namespace` Namespace-ID label and `openclaw.dev/namespace-id`
annotation (and, in single-cluster Compute, the `openclaw.dev/gateway-namespace`
label) together with a `resourceVersion`-guarded, non-forced patch;
concurrent ownership changes cannot overwrite another tenant's claim.
Additive foreign policies could otherwise defeat default-deny isolation. The
namespace and its existing manager remain operator-owned;
persisted uniqueness prevents simultaneous claims, and retained tenant markers
prevent reassignment until an operator deliberately clears all of the old
markers: the `openclaw.dev/namespace` label, the `openclaw.dev/namespace-id`
annotation and, in single-cluster Compute, the `openclaw.dev/gateway-namespace`
label. A selection that still finds any of them ends `failed`.

Helm can [automatically grant tenant RoleBindings](#automatic-tenant-rolebindings)
in Worker-managed namespaces.

Each tenant namespace also receives:

- A `ResourceQuota` containing the configured
  `resources.namespace.quota` values. Its effective limits depend on the
  resource keys the operator configures; a Pod-count quota does not implicitly
  impose an aggregate CPU or memory quota.
- A `LimitRange` containing the configured
  `resources.namespace.containerDefaults.requests` and
  `resources.namespace.containerDefaults.limits` for CPU and memory.
- Default-deny ingress and egress NetworkPolicies, an exact DNS exception,
  restricted ingress for explicitly approved gateway clients, and exact-owner
  gateway-to-Agent WebSocket transport. A gateway cannot connect to
  another Agent in the same Namespace.
- A temporary Agent-only TCP/443 internet-egress exception that excludes
  private network ranges and cloud metadata addresses. Replace it with an
  approved model egress proxy before treating destination isolation as complete.
- While a replacement is prepared beside a serving version of the same Agent,
  the Agent-scoped transport, model-egress, and plugin-status grants select
  every version of that Agent; activation narrows them to the selected version.

These admission labels, quota, and limit policies apply to both driver-owned
and operator-owned tenant namespaces. The controller namespace is created and
governed separately by the operator; the production Helm chart does not create
it, label it for Pod Security Admission, or attach a namespace-level
`ResourceQuota` or `LimitRange`. Apply the desired equivalent controls to that
namespace independently.

Admission labels and NetworkPolicy objects are declarations, not proof of
enforcement. The cluster must enable Pod Security Admission and use a
networking implementation that enforces NetworkPolicies.

## Automatic tenant RoleBindings

A cluster administrator verifies both admission policies before granting the
Helm CronJob access. Helm retains the policies and their bindings on rollback
and removal. Revoke the grant before deleting them.

The job can list namespaces, read the three named RoleBindings, and create or
patch bindings for the chart tenant roles. Admission restricts writes to the
correct service accounts and active, Worker-managed namespaces in this release.
It also prevents the job from changing RoleBinding finalizers. A separate policy
protects namespace identity markers on the main resource and its `status` and
`finalize` subresources. The job skips external, preprovisioned, and terminating
namespaces, and namespaces that use the older managed name.
Follow the [installation and removal procedure](../guides/deploy/production-agents.md#enable-automatic-tenant-rolebindings).

## Pod and container hardening

The Compute-owned tenant gateway and Agent, controller API, controller worker,
and initialization Pod templates apply the same restricted Pod and container
settings:

- `runAsNonRoot: true`. OCE requests user and group `1000` unless the operator
  [delegates Pod identity to cluster admission](../guides/deploy/openshift.md#let-openshift-assign-pod-identity).
- Pod `seccompProfile.type: RuntimeDefault`. The dedicated Codex Agent container
  can use a configured Localhost profile only with explicit Pod identity.
- `allowPrivilegeEscalation: false`.
- `capabilities.drop: ["ALL"]`.
- `readOnlyRootFilesystem: true`.
- Explicit CPU and memory requests and limits for each container.

Tenant Gateway and Agent Pods with private state volumes, including the Harness
workspace and node-state claims, set `fsGroupChangePolicy: OnRootMismatch`. The kubelet then changes volume ownership
only when the volume root does not already match, instead of walking every file
on each Pod start.

Tenant gateway and Agent CPU and memory limits come from `resources.gateway` and
`resources.agent` in the selected Compute Driver configuration. Controller API,
worker and initialization containers use the chart's explicit `resources`
requests and limits, defaulting to `100m` CPU/`128Mi` memory requests and
`500m` CPU/`512Mi` memory limits.

The controller worker declares a writable `emptyDir` with a `1Mi` size limit for
its readiness marker. Installation startup YAML, Better Auth signing material, and other
mounted controller Secret data remain read-only. On fresh installation, the bootstrap container reads the operator-supplied
password and service key from a read-only Secret projection. Migration, API,
worker, and tenant containers receive neither input. Bootstrap writes no
credential output; upgrades need no retained input. See [bootstrap credential handling](authentication.md#installation-and-account-ownership).
A configured ChatGPT admin key
is mounted read-only only in the API Pod; the worker, initialization Job, and
tenant Pods never receive it.

Real tenant gateway and Agent Pods declare an `emptyDir` mounted at `/home/node`
with a `1Gi` size limit. A separate `emptyDir` with a `64Mi` size limit provides
the real runtime's required `/tmp` directory.
The Agent's projected ServicePrincipal token remains mounted read-only. The Pod
root filesystem remains read-only; only declared runtime state is writable.

`runtime.codexSeccompProfile` is an optional Kubernetes Compute Driver setting
for a reviewed Codex compatibility allowlist. It renders only on the dedicated
Codex Agent container as `seccompProfile.type: Localhost` with a relative
`localhostProfile`; the Pod, gateway, embedded runtime, controller, and init
templates keep `RuntimeDefault`. The Driver rejects empty, absolute, traversing,
or unconfined profile paths and does not accept arbitrary security context
overrides. The operator must install the pinned profile on every eligible node
before workload startup; kubelet fails closed when the profile is absent.
Follow [Codex sandbox setup](../guides/deploy/codex-sandbox.md) for baseline
capture, offline profile generation, node eligibility, and positive and negative
runtime verification. Profile generation and CI use the same reviewed rules;
host installation remains operator-owned.

The optional profile is for cases where `RuntimeDefault` blocks the
user-namespace `clone`, `unshare`, `mount`, and `pivot_root` calls used by Codex `0.164.0`
and bubblewrap. The profile is a syscall compatibility allowlist, not the
filesystem or network boundary. Codex and bubblewrap continue to own runtime
filesystem enforcement, and Kubernetes NetworkPolicies plus the configured
runtime proxy continue to own network enforcement.

The initialization Job uses a read-only root filesystem. Its migration
init-container and bootstrap container receive separate database credentials.

## Image approval and immutability

The production Helm chart accepts only the approved controller image through
`images.controller` and rejects a mutable tag at render time. Approved gateway
and Agent images belong to the trusted Installation startup YAML under
`drivers.compute.configuration.images`; each must use an immutable
`@sha256:` digest, and `requireImmutableDigest` must be `true`. The selected
Compute Driver rejects mutable runtime images and disabled digest enforcement
at production startup. The chart has no gateway or Agent image values and does
not independently compare runtime images with a separate approval list;
operators must review the startup Secret and image provenance.

The controller image build also requires an explicitly selected Node 24 base
image. Operators are responsible for choosing an approved, immutable base;
the Dockerfile checks the Node major version but does not independently verify
registry provenance or enforce a digest on its build argument.

Disposable verification fixtures intentionally do not satisfy production image
approval. The approved production boundary is the digest-pinned controller,
gateway, and Agent image set above; local k3d fixtures and mutable local tags are
testing inputs only. See [image and Helm testing](../testing/docker.md#images-and-helm) and
[Kubernetes testing](../testing/kubernetes.md).

## Operational log collection boundary

The [observability guide](../guides/observability.md) owns setup, metrics, and
verification procedures. This section defines the security guarantees and limits.

Operational logging does not replace PostgreSQL audit evidence. OCC emits
reviewed controller events for debugging and operations; audit remains the
durable record for bootstrap, mutation, authorization denial, and lifecycle
completion. See [Audit log](../guides/topics/audit-log.md) for what is recorded
and current access limits.

For platform-owned runtime logging, Gateway and Codex native OTLP log exporters
stay disabled. A trusted Driver that declares
[deployment-managed logging](drivers/compute.md#runtime-logging-ownership) instead
retains its operator-managed pipeline; the guarantees below do not extend to
that pipeline. Its operator must verify destinations, redaction, credential
isolation, and access controls separately. OCC logging and audit are unchanged.

In the platform-owned path, remote export is
owned by an operator-managed OpenTelemetry Collector that reads container output
and protected container or Pod metadata. Tenant Configuration, SecretBindings,
lifecycle hooks, and runtime payload fields cannot supply `RUST_LOG`,
`LOG_FORMAT`, `OTEL_*`, native `OPENCLAW_*` logging controls, exporter
credentials, or remote destination settings.

The bundled Collector promotes only fixed operational event classes: reviewed OCC
event names, gateway subsystem records under `gateway`, Codex app-server
stderr records under `codex_app_server`, Codex warnings and errors (never the
`codex_otel` targets), the Codex `turn` span's start and end (`codex.turn`),
completed tool calls (`codex.tool_call`), and the runtime wrappers' fixed stderr
diagnostics (`runtime.startup_phase`, `runtime.workspace_node`,
`runtime.gateway_settings_overridden`, and `openclaw.model_probe` /
`codex.model_probe`) with only a phase name or code that passes its filter. It parses JSON records up to `32KiB`,
maps severity explicitly, keeps allowlisted attributes, and replaces retained
bodies with the event class, stripping arbitrary content. Codex turn and tool-call
bodies are fixed text; a `codex.operational` body keeps Codex's own message only
for `codex_app_server` targets or the fixed `codex_core::responses_retry` retry
messages, and only when it is short plain text with no quotes, braces, query
strings, credential words or word over 24 characters. Other Codex errors, which
can interpolate chat text, keep the event name; other Codex warnings are dropped. It drops malformed,
oversized, unclassified, unspecified-severity, and Codex stdout protocol records.
Resource identity comes from protected Docker labels or Kubernetes Pod metadata;
request, work, Namespace, Agent, and Agent revision IDs remain attributes.
Local approved scalar strings reject recognized URL and connection-string credentials.
The Collector omits recognized key or token shapes from diagnostic codes and cleanup
cause codes while retaining ordinary uppercase codes and SQLSTATE.

A Gateway startup failure (OpenClaw's `Gateway failed to start:` error, which has
no subsystem) is promoted as `gateway.startup_failed`; its body keeps the message
only under the `codex.operational` plain-text rules. Those rules also reject
messages with an argv credential flag (`-u`, `--password`) or a `user:password`
pair.

Collector credentials and TLS material live only in Collector-owned deployment
configuration. In Helm, the bundled Collector uses dedicated config and exporter
Secrets, read-only `/var/log/pods`, a non-root UID with supplementary group
`0` for CRI file read access, and restricted Pod and container security
settings. Its dedicated egress policy permits DNS, the Kubernetes API for
metadata, and one approved exporter or proxy: a `/32` address or an in-cluster
namespace and Pod selector, on the exporter port. No chart policy grants the
Collector database access; the shared dependency egress policy selects only
the API, worker and initialization Pods. Its file offsets and exporter queue use an
`emptyDir` with a `128Mi` size limit by default; they are best-effort across process or container restart and
are lost with Pod or node replacement. In Docker development, forwarding is
nonblocking with finite Engine and container-local buffers. Export outage or
overflow can lose operational logs but cannot block reconciliation, weaken IAM,
or change audit persistence.

### Console and API runtime log reads

OCC also offers a second, non-exported read path: the
[Agent logs](../guides/topics/agent-logs.md) routes fetch one page of
Kubernetes container output, Pod status and Pod Events on demand, within the API's page and response limits. It does not
change the Collector boundary above; nothing is stored, cached, logged or sent
to the Collector, and responses carry `Cache-Control: no-store`.

- **Access.** Pod status and Events need Agent `operate` and `read` plus
  Agent revision `read`. Log text needs Agent `read_logs` or `administer` and Agent
  `read`, for any version of that Agent. `administer` is the audience that already reaches Gateway
  logs through the native admin UI; `read_logs` delegates log text alone and is
  never granted by bootstrap. A `read_logs` Restriction also blocks
  `administer`. Every poll is authorized again; a denial is audited and reaches
  no Driver.
- **Audit.** OCC attempts to record `openclaw.agents.runtime_logs.view` before the first
  log read of a view and `openclaw.agents.runtime_logs.download` before reading
  logs for each download. Both events have kind `access`. An authorized read can
  succeed even when OCC loses the observation. When automatic container
  log selection finds no Pod, the download returns only a header, without a
  download access event. A selected Pod can also return zero records after
  the audit. A [download](../guides/topics/agent-logs.md#download) uses the same
  grants and serializes the sanitized page as text. OCC does not store the file.
- **Content.** An allowlist classifier keeps only operational wrapper, Gateway,
  Codex tracing and short plain-text lines. Codex message text is kept only from
  reviewed operational targets (app server, login, CA setup, plugin manifests)
  and reviewed fixed-format messages (model endpoint connection, network proxy
  startup, retries) whose variable parts are a configured endpoint, a listener
  address, counts, durations or a connection error (error kind, OS error, HTTP
  status, proxy or TLS diagnostic). Other structured output, including
  Codex protocol traffic, payload keys such as `prompt` and `content`, and
  pretty-printed JSON spread over several lines, is withheld and counted. Retained text passes best-effort pattern redaction.
  Recognized command-line credential arguments are masked through quoted, escaped and
  concatenated segments; ordinary text outside masked spans remains readable.
  The `content` class has no producer. A failed Codex login or model
  check keeps only its `failureClass` (`network`, `tls`, `http_401_403`,
  `http_5xx`, `http_other`, `timeout`, `empty` or `unknown`), never Codex's error output.
- **Events.** Pod Event reasons and messages reach the `operate` audience after
  credential redaction. Node names, image references and Secret and ConfigMap
  names are masked in the standard scheduler and kubelet message shapes; the
  masking is best-effort, so other Event text can still name cluster objects.
- **Sandbox source.** OpenShell policy decisions and supervisor tracing use the
  same tiers and audit. OCC reads them through a client narrowed to the
  read-only `GetSandboxLogs` RPC (`sandbox:read`), so this path cannot create,
  delete or exec into a Sandbox. A response over 4 MiB fails the read instead of
  being cut; that limit bounds the unsanitized read. Records are classed `activity`; command lines
  and URLs are redacted and cut to 1 KiB.
- **Errors.** Driver and cluster error text never reaches a client; failures map
  to fixed codes.
- **Ordering.** The operator switch (`501`) runs before authorization, so a
  principal without grants learns only whether the feature is on. The
  per-principal rate limit and the replica's concurrent-read limit apply after
  authorization: every denial is refused and audited, and only authorized
  requests spend the caller's request budget.
- **Cluster access.** The tenant API, Gateway observer and execution tenant API
  roles gain read-only `pods/log get` and `events get,list` through
  `agentRuntimeLogs.enabled`. RBAC cannot separate Agents, so OCC reads only
  Pods carrying the exact Agent and version labels and re-checks them on every
  read. Cursors are HMAC-signed with the auth secret and bound to one principal,
  Agent, version and source.

## Related

- [Image and Helm testing](../testing/docker.md#images-and-helm)
- [Kubernetes testing](../testing/kubernetes.md)

- [Production Kubernetes deployment](../guides/deploy.md)
- [Service accounts and credential ownership](service-accounts.md)
- [Kubernetes Compute Driver](drivers/kubernetes-compute.md)
- [Namespace configuration](configuration.md)
- [Identity and access management](authorization.md)
