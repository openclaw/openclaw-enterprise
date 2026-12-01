---
status: Proposed
implementation_status: Not implemented
author: freeqaz
---

# Proposal: Direct template-associated Credential Sources on Agents

- **ID:** RFC-20261201-direct-template-credential-sources
- **Created:** 2026-12-01
- **Last updated:** 2026-12-01
- **Related:** [Agent OAuth connections](0027-agent-oauth-connections/index.md) · [Credential Design 1.0](20261124-credential-design-1-0/index.md) · [OAuth endpoint authority](20261125-oauth-endpoint-authority.md) · [Per-Agent grants for Strands Box](20261130-box-managed-source.md) · [Strands Box protected execution](20261118-strands-box/index.md)

<a id="problem-and-decision"></a>

## Summary

Allow operators to attach template-associated `CredentialSource` records directly in `agent.credentialSources` with a caller-chosen placeholder environment variable, independent of `harness.id` and without a Plugin Driver. OpenClaw Control Plane (OCC) qualifies each static or manual OAuth Source against its administrator-approved Connection Template, emits a `consumer.kind: "credential_source"` revision binding with explicit HTTP request rules, and projects that binding onto either OpenShell (executable-scoped) or Strands Box (Agent-scoped).

## Motivation

Today, OCC rejects template-associated Sources in `agent.credentialSources` (`"Template-associated Source admission is not implemented"`, [`agent-credential-access.ts`](../../packages/occ/src/agent-credential-access.ts)) unless mediated by a Plugin Driver. Teams calling REST APIs from Dedicated Codex, Dedicated OpenClaw, or future Harnesses must either build a bespoke Plugin Driver solely to project a Bearer token or fall back to unmanaged Secrets.

[Credential Design 1.0](20261124-credential-design-1-0/index.md) already separates TokenService custody, Connection Template destination authority, revision-frozen policies, and Sandbox/Proxy injection. Direct attachment reuses those exact owners.

<a id="scope"></a>

## Goals

- Keep OCC admission and Compute delivery Harness-agnostic, with zero `harness.id` checks.
- Support both `static` (`static_bearer`) and rotating `oauth2-refresh-token` (`manual`) template-associated Sources.
- Keep HTTP method and path authority exclusively on the administrator's Connection Template, never on Agent drafts.
- Enforce dual-Sandbox projection, per-binding withdrawal, and renewal re-authorization on both OpenShell and Strands Box.

## Non-goals

- Supporting `mcp_discovery` Templates or MCP tool-level filtering outside Plugins.
- Non-Bearer headers (such as `x-api-key` or custom header names) in v1.
- Live Template reconciliation onto already running revisions ([frozen at admission](20261124-credential-design-1-0/index.md#template-policy-changes)).

<a id="design"></a>

## Proposal

```mermaid
---
config:
  theme: base
  htmlLabels: true
  flowchart:
    curve: linear
---
flowchart LR
  T["<b>Connection Template</b><br/>Host, port, path, methods"] -.->|qualify & freeze| O["<b>OCC Admission</b><br/>consumer: credential_source"]
  A["<b>Agent Draft</b><br/>sourceId + environment"] -.->|bind| O
  O -.->|executable rules| OS["<b>OpenShell</b><br/>sandboxPolicy.additions<br/>live removeDeployment"]
  O -.->|subject: agent| SB["<b>Strands Box</b><br/>env:// or credsd://<br/>Stop to revoke"]
```

### Binding and Template qualification

Extend [`AgentCredentialSourceBinding`](../../packages/contracts/src/index.ts) with an optional `environment?: string` matching `^[A-Z][A-Z0-9_]*$` (max 128 characters).

- **Required** on every direct template-associated Source in `agent.credentialSources`.
- **Forbidden** on model Sources (whose provider preset owns the environment variable) and repository Sources.
- **Unique** across all revision credential projections (model, plugin, repository, and direct Sources).

On draft save and deployment admission, OCC runs `qualifyTemplateCredentialSource` (sharing metadata checks with `qualifyPluginCredentialSource`):

- **`static` Sources** require a `static_bearer` Connection Template visible to the Namespace, supplying exact `(host, port, path, method)` destinations.
- **`oauth2-refresh-token` Sources** require a `manual` OAuth Template with verified immutable endpoints ([RFC-20261125-oauth-endpoint-authority](20261125-oauth-endpoint-authority.md)), active unrevoked `connection_template` consent whose `mode`, `issuer`, and `tokenUrl` match the current Template version, and explicit `methods` on every destination. Manual Templates omitting `methods` remain Plugin-only.
- **`mcp_discovery` Templates** are rejected for direct attachment.

Admission freezes `{ id, version }` in the revision's `credentialSources` snapshot (`CredentialSourceSnapshot`) and emits a `DeploymentCredentialBinding` with `consumer: { kind: "credential_source", sourceId }`, `projection: { environment, presentation: "bearer" }`, and explicit HTTP `allowedRequests` (`type: "http"`, exact or terminal-`/**` path, uppercase HTTP method). OCC and Compute apply this identically regardless of `harness.id`.

### OpenShell projection (executable-scoped)

For OpenShell Sandboxes, OCC intersects the Template's HTTP destinations with the Agent's saved `sandboxPolicy.additions` (`binary`, `host`, `ports`) bounded by Installation `sandboxNetworkPolicyCeiling` ([sandbox policies](../../docs/reference/sandbox-policies.md)). Every admitted Template destination must match at least one permitted `(binary, host, port)` addition; otherwise admission fails closed. Existing path-overlap checks (`openShellCredentialPathsOverlap`) reject ambiguous overlaps across bindings.

`OpenShellCredentialProxyDriver` attaches a pushed or native Provider per binding and replaces the placeholder in `Authorization: Bearer <placeholder>` only for matched executable, host, port, method, and path rules. Per-binding [withdrawal](../../docs/reference/credential-sources/withdrawal.md) calls `removeDeployment` live on the running Sandbox without stopping the Agent. OAuth token renewal rechecks live deployer/Agent `credential_source:operate` authority and withdrawal state before writing refreshed material.

### Strands Box projection (Agent-scoped)

For Strands Box (`subject: "agent"`), direct attachment requires:

1. `stockLauncher.agentGrants` on the matching Agent to set `allowManagedApiSources: true` (default `false`).
2. Every Template `(host, port)` destination to appear in `strands-box-sandbox`'s `policy.network.endpoints`.

`StrandsBoxSandboxDriver` compiles Cedar `net:connect` and `http:request` predicates plus `[egress.api_N]` TOML blocks derived from the admitted `allowedRequests`. Static Sources use `env://` phantom injection via the Pod-owned `-material` Secret. Rotating OAuth Sources use `credsd://` with the Pod-owned `-refresh` Secret hot-reloaded on renewal; `StrandsBoxCredentialProxyDriver` guards `-refresh` writes with Kubernetes `resourceVersion` CAS and checks live IAM authority and withdrawal before each refresh.

Following [RFC-20261130-box-managed-source](20261130-box-managed-source.md), withdrawing a direct Box binding records `pending`, immediately blocks new starts (`CREDENTIAL_WITHDRAWN`) and OAuth renewals even when Worker is offline, and requires Stop to retire the Pod and record `revoked`. `PATCH` secret rotation on a referenced static Source returns `409` until every referencing Box revision retires.

## Interface changes

### APIs

| Change | Operation | Behavior and contract change |
| --- | --- | --- |
| Changed | `POST/PATCH /namespaces/{namespaceId}/agents` | Accept optional `environment` on `credentialSources[]` entries (`^[A-Z][A-Z0-9_]*$`, max 128 chars); reject duplicates, missing `environment` on template-associated Sources, or `environment` on model/repository Sources (`400`/`409`). |
| Changed | `POST/PUT .../connection-templates` | Accept optional `methods?: readonly HttpMethod[]` on `manual` OAuth Template `destinations[]` ([`connection-templates.ts`](../../packages/contracts/src/connection-templates.ts)); direct attachment requires non-empty `methods` on every destination. |
| Changed | `PATCH /namespaces/{namespaceId}/credential-sources/{id}` | Extend active Box reference check to return `409` when a static direct Source is referenced by an active or retained Box revision. |

### IAM

No new permissions or Roles. Reuse `agent:update` (draft save), `agent:deploy` (admission), `agent:operate` (withdrawal and Stop), `credential_source:operate` (deployer and Agent service principal on each Source), and `sandbox_policy:read` (policy inspection).

### Database entities

One forward SQL migration after `0103` updates three existing PostgreSQL validators without adding tables:

- `occ.agent_credential_sources_are_valid`: permit optional `environment` (`^[A-Z][A-Z0-9_]*$`, max 128 chars) and reject duplicate `environment` values.
- `occ.standalone_credential_deployment_is_valid`: accept `consumer: { kind: "credential_source", sourceId }` with `presentation: "bearer"`, matching snapshot `connectionTemplate`, and explicit HTTP `allowedRequests`.
- `occ.oauth_connection_template_versions` (`oauth_connection_template_versions_destinations_valid`): permit optional uppercase `methods` array on `manual` destination rows; continue rejecting `methods` on `mcp_discovery`.

### Driver contracts

- Extend [`DeploymentCredentialBinding`](../../packages/contracts/src/credential-deployment.ts) with the `consumer: { kind: "credential_source", sourceId }` arm (`BearerCredentialProjection`).
- Extend `StrandsBoxOptions.kubernetes.stockLauncher.agentGrants[]` with optional `allowManagedApiSources?: boolean` (default `false`).
- No new `CredentialProxyDriver`, `SandboxDriver`, or `ComputeDriver` methods; Drivers read the new `consumer.kind` arm through existing `configureDeployment`, `removeDeployment`, and policy compilation hooks.

## Simplifications

Reusing `agent.credentialSources`, `DeploymentCredentialBinding`, `qualifyPluginCredentialSource` logic, and existing Sandbox/Proxy Drivers avoids a parallel "API grant" resource, a synthetic passthrough Plugin Driver, or Harness-specific adapters. Allowing Agent drafts to supply HTTP methods would avoid adding `methods` to manual OAuth Templates, but would weaken the trust boundary by letting Agent editors expand an administrator's Template scope.

## Acceptance Criteria

Run against real Fastify, PostgreSQL, TokenService, and controlled HTTPS upstreams; mocks alone are insufficient.

- **AC-1 — Harness-agnostic admission & Template authority:** On Dedicated Codex and Dedicated OpenClaw drafts, admit static (`static_bearer`) and manual OAuth Sources with valid `environment` names and frozen Template versions. Reject missing or duplicate `environment`, `environment` on model Sources, `mcp_discovery` Templates, manual OAuth Templates without `methods`, and unauthorized principals.
- **AC-2 — OpenShell executable scoping & live withdrawal:** Prove an admitted `binary` receives `Authorization: Bearer` only on allowed `(host, port, method, path)` tuples while other binaries, methods, and paths fail closed. Withdraw the binding and verify live `removeDeployment` without stopping the Agent; revoke `credential_source:operate` and verify OAuth renewal fails closed.
- **AC-3 — Strands Box static & rotating OAuth delivery:** With `allowManagedApiSources: true` and matching `policy.network.endpoints`, prove static (`env://`) and rotating OAuth (`credsd://` + `-refresh` CAS hot-reload) requests succeed while raw secrets stay unreadable. Reject drafts missing `allowManagedApiSources` or endpoint allowlist entries. Withdraw with Worker offline, confirm starts and renewals fail immediately, confirm static `PATCH` returns `409` while running, and confirm Stop records `revoked` and unblocks `PATCH`.
- **AC-4 — Migration & upgrade safety:** Upgrade PostgreSQL from `0103` before writing `credential_source` revisions; verify existing model, plugin, and repository revisions remain readable and valid.

## Delivery and verification

1. **Contracts & migration:** Ship `AgentCredentialSourceBinding.environment`, `manual` Template `methods`, `consumer.kind: "credential_source"`, and the SQL migration; verify with PostgreSQL schema tests (AC-1, AC-4).
2. **OCC admission:** Implement `qualifyTemplateCredentialSource` and Harness-agnostic policy derivation; verify with Fastify + PostgreSQL integration tests (AC-1).
3. **OpenShell & Strands Box Drivers:** Implement dual-Sandbox projection, `allowManagedApiSources`, `-refresh` CAS OAuth hot-reload, and withdrawal/Stop wiring; qualify on live OpenShell and ARM64 Strands Box clusters (AC-2, AC-3).

All runtime verification is pending implementation.

<a id="alternatives-and-open-decisions"></a>

## Unresolved questions

1. **Presentation headers (decider: Security / Credential owners):** Default is `bearer`-only in v1, matching `BearerCredentialProjection`. Supporting custom headers (`x-api-key` or arbitrary header names) is deferred unless an immediate API requires it; invariant: header placement remains Template-owned, never Agent-draft-owned.
2. **Box grant granularity (decider: Strands Box / Security owners):** Default is `allowManagedApiSources: true` bounded by `policy.network.endpoints` and IAM `credential_source:operate`, avoiding per-Source Helm churn. A per-Source allowlist in `stockLauncher.agentGrants` remains an option if operators require Helm-level Source pinning; invariant: unmanaged endpoints remain denied by `policy.network.endpoints`.
