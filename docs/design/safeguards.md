# Secrets, failure behavior, and platform invariants

This chapter defines requirements within the authoritative
[platform architecture](../design.md). The implementation status below separates
current behavior from remaining design work.

## Implementation status

OCC authorizes use of each bound Credential Source with
[asynchronous mutation audit](../flows/audit-ledger.md). TokenService owns its
credentials. Compute manages copies for approved workloads. Credential Proxy
can authenticate a request while keeping the upstream value outside the Harness.
General model
mediation, OAG audit, universal pre-execution policy enforcement, and
mutually authenticated workload transport remain broader design requirements.
See [Secret storage](../reference/drivers/secret.md),
[runtime isolation](../reference/security/runtime-isolation.md), and
[audit](../guides/topics/audit-log.md) for current behavior.

## Secret access

A user creates a Credential Source and binds it to an Agent in the same
Namespace. Both the deployer and the Agent need permission to use that Source.
OCC returns metadata and keeps values out of revisions and audit records.

OCC TokenService stores Source and Client values through the Secret Driver.
OpenShell manages its own storage. Neither creates a separately manageable
OCC Secret. The owner and address of a stored value stay internal.

The selected TokenService owns the canonical Namespace-scoped CredentialSource
and its static credential, OAuth grant, or GitHub installation token. OCC authorizes Source operations and
can query nonsecret metadata directly; usable token access goes through
TokenService. Credential Proxy prepares delivery for an admitted binding, while
Sandbox enforces the admitted network policy. A Template ID associates a Source
with approved settings; Template-based OAuth consent retains its original version
and client. Template-free Codex OAuth uses a fixed, server-owned issuer and client
preset instead.
See [Source lifecycle](../reference/credential-sources.md) for supported delivery
and admission limits.

A Configuration binding delivers a static value to the Gateway. A direct
model binding delivers it to the Harness. With Dedicated execution the Gateway
receives only its own bindings. With Embedded execution the Agent shares the
Gateway process and can read both. The deployer must select
[development mode](../reference/agents/deployment.md#development-mode) for
each Embedded or unsandboxed deployment and whenever Agent code can read
a usable credential. This includes a copyable repository session token.

For startup delivery, Compute puts each approved value in a Kubernetes Secret
for the recipient and revision. A container restart reuses that copy. After
replacing a Source, redeploy to pick up the change. Stop the workload or revoke
the credential upstream if access must end immediately.

An administrator can import a [private Platform file](../reference/drivers/platform.md#private-files)
for one Agent and registration. Only the named sidecar receives the file.
Harness tools can copy credentials that it publishes to shared memory.
This exception requires development mode. Worker outages can delay revocation.

Agent workloads need no Kubernetes permission to read the store. Protect the
Worker and restrict workload managers on each target. Anyone who can change a
workload can indirectly expose Secrets there. See the
[identity boundary](access.md#runtime-trust-across-targets) and
[model delivery](workloads.md#openclaw-gateways). Workload-bound transport
authentication remains a design requirement.

## Failure behavior

OpenClaw fails closed when any required boundary or dependency fails:

- Identity verification, trusted ingress, or exact-scope admission.
- Resource authorization, platform Restrictions, active workload identity, or
  current permissions.
- Resource scope, Namespace isolation, selected SecretDriver storage, or future
  broker-mediated secret access.
- Selected sandbox support or verified policy enforcement.
- Exact Agent-owned gateway readiness or candidate route activation.
- Selected runtime-target availability, workload provisioning, or verified
  gateway/Harness peer identity and connectivity.

The selected `IAMDriver` evaluates each exact request before a side effect.
`ComputeDriver` ensures Namespace infrastructure only after its independently
authorized Namespace lifecycle operation. Authorization, reference validation,
backing Namespace readiness, selected inference target, and sandbox policy
support complete before OCC creates a version. The Agent-owned gateway is
configured and becomes ready during that exact version's preparation in its
selected target, independently of the candidate Harness's placement. A
denied request may invoke its authoritative `IAMDriver` but cannot create a
gateway, workload, resource, inference request, or messaging side effect.

If candidate provisioning, containment enforcement, or nonserving route
preparation fails, the candidate remains inactive and the previous selected version, Agent workload, and route remain unchanged. Once cutover begins,
OCC disables the previous route before activating its replacement. A failure
during or after cutover retains the previous workload but leaves routing
disabled until the new route succeeds or the previous version and route can be
independently verified and restored.

Rollback and cleanup cover both selected runtime targets and preserve exact
ownership; a failed or unreachable target cannot be treated as successful
recovery or deletion. OCC never substitutes another runtime target, Namespace,
identity, IAM, TokenService, Credential Proxy, Secret Driver, gateway,
provider, or runtime implementation.

## Audit

OAG records identity-verification and admission decisions, their requested
scope, and safe denial reasons. OCC records the acting identity, requested
action, exact resource, scope, selected `IAMDriver`, applicable Restrictions,
their enforcement outcome, and the result for platform operations. Exported
audit events retain the stable Installation identifier at their top level so
evidence remains attributable outside the singleton platform; nested resource
references retain only their exact resource and applicable Namespace. Deployment
audit identifies the candidate and previous selected versions, selected
service-account, compute, sandbox, inference, channel, and secret Drivers,
Agent-owned gateway and workload operations with nonsecret runtime-target
observations, the selected approved model target, readiness decisions, route
changes, and any rollback outcome. Audit
records contain no credentials, secret values, prompts, provider message
contents, or runtime message contents.

## Platform invariants

The platform preserves:

- **Singleton Installation:** each deployment owns exactly one persistent,
  server-selected Installation. Its stable identifier crosses configuration,
  admission, exported-audit, and external deployment boundaries; ordinary
  resources and internal operations inherit it from the selected platform.
- **Explicit scope:** each resource belongs to the Installation or exactly one
  Namespace. The Namespace is the tenant boundary; Namespace-scoped references
  cannot cross it.
- **Agent-owned, Namespace-scoped runtime routing:** OCC manages exactly one
  OpenClaw gateway for each deployed Agent; a Namespace may contain multiple
  gateways. The selected `ComputeDriver` preserves exact ownership across the
  [topology's runtime targets](workloads.md#openclaw-gateways). Routing binds
  Namespace, Agent, and the sole selected version; gateway ownership remains
  stable across that Agent's versions.
- **Independent authorization:** an external identity provider authenticates;
  OAG verifies identity and scope; OCC authorizes exact platform operations.
  Kubernetes and external providers retain their own authority.
- **Single-writer ownership:** OCC owns platform resources, desired state,
  native platform policy, and versions. External systems retain their own
  policy. Selected Drivers evaluate authority or report external and
  infrastructure state without rewriting platform resources or granting
  themselves permissions.
- **Provider-neutral service accounts:** OCC owns each exact Namespace-scoped
  account and generic credential reference. Its selected service-account Driver
  privately owns the exact Backend, Driver, upstream account, credential, and workspace binding;
  upstream authority never replaces exact OCC authorization.
- **Immutable deployment:** an `AgentRevision` captures the exact admitted
  Agent configuration, dependencies, sandbox policy, selected Harness identity
  and version, explicit execution mode, nullable Backend reference, and runtime
  integrations. Editing an
  Agent or changing runtime integrations affects only a later deployment.
- **Stable workload identity:** each Agent has one OCC-owned runtime identity.
  At most one version is selected, and only the exact Agent workload bound to
  that version executes, receives traffic, or acts. It cannot inherit the
  initiating user's credentials or permissions.
- **Platform-wide Restrictions:** each applicable guardrail narrows native and
  external authority and is enforced by each relevant selected Driver.
- **Enforced containment:** a candidate cannot run its Harness or receive
  traffic before its selected sandbox driver proves enforcement of the entire
  admitted policy.
- **Credential use.** Authorize each binding and restrict each delivery to its
  admitted recipient. See [credential access](#secret-access).
- **Selected model inference:** one Installation-selected `InferenceDriver`
  invokes only the exact approved external-provider or local model target. A
  denied or unavailable target never falls back to another model or source.
- **Server-owned integration selection:** installation configuration selects
  exactly one Driver implementation for each required role. A client, external
  system, or Driver cannot select or authorize itself.
- **Fail-closed operations:** unavailable authorization, invalid references,
  stale state, gateway unavailability, integration failure, or provisioning
  failure blocks the operation. OCC never substitutes an unauthorized
  fallback.
- **Auditable changes:** mutations produce attributable audit evidence without
  recording credentials, secret values, provider message contents, or runtime
  message contents.
