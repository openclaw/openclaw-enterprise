---
status: Proposed
implementation_status: Not implemented
author: freeqaz
---

# Proposal: Direct template-associated Credential Sources on Agents

- **ID:** RFC-20261201-direct-template-credential-sources
- **Created:** 2026-12-01
- **Last updated:** 2026-12-01
- **Related:** [Agent OAuth connections](0027-agent-oauth-connections/index.md) · [Credential Design 1.0](20261124-credential-design-1-0/index.md) · [OAuth endpoint authority](20261125-oauth-endpoint-authority.md) · [Credential Source consolidation](20261126-credential-source-consolidation.md) · [Per-Agent grants for Strands Box](20261130-box-managed-source.md) · [Strands Box protected execution](20261118-strands-box/index.md) · [Generic credential presentations (#7385)](https://github.com/openclaw/openclaw-enterprise/pull/7385) · [Built-in GitHub Connection Template (#7482)](https://github.com/openclaw/openclaw-enterprise/pull/7482)

<a id="problem-and-decision"></a>

## Summary

Allow operators to attach non-model, non-repository template-associated `CredentialSource` records directly in `agent.credentialSources` with a caller-chosen placeholder environment variable, without a Plugin Driver. OpenClaw Control Plane (OCC) qualifies each static or manual OAuth Source against its administrator-approved Connection Template, emits a target-agnostic `consumer.kind: "credential_source"` revision binding with explicit HTTP request rules aligned with [Credential Design 1.0](20261124-credential-design-1-0/index.md) and [`#7385`](https://github.com/openclaw/openclaw-enterprise/pull/7385), and projects it onto OpenShell (executable-scoped) or Strands Box (`subject: "agent"`).

## Motivation

Today, OCC rejects template-associated Sources in `agent.credentialSources` (`"Template-associated Source admission is not implemented."`, [`agent-credential-access.ts`](../../packages/occ/src/agent-credential-access.ts)) unless mediated by a Plugin Driver. Teams calling generic REST APIs from Dedicated Codex, Dedicated OpenClaw, or future Harnesses must either build a bespoke Plugin Driver solely to inject a Bearer token or fall back to unmanaged Namespace Secrets that [Credential Source consolidation](20261126-credential-source-consolidation.md) retires.

Direct attachment reuses existing TokenService custody, Connection Template destination authority, revision-frozen policies, and Sandbox/Proxy injection without creating a parallel grant model.

<a id="scope"></a>

## Goals

- Keep OCC admission and Compute delivery Harness-agnostic in policy logic, while explicitly forwarding admitted placeholders into Dedicated OpenClaw worker turns.
- Support both `static` (`static_bearer`) and rotating `oauth2-refresh-token` (`manual`) template-associated Sources for generic REST APIs.
- Keep HTTP method, path, and credential-presentation authority exclusively on the administrator's Connection Template, never on Agent drafts.
- Enforce dual-Sandbox projection (OpenShell and Strands Box), per-binding withdrawal, renewal re-authorization, and safe environment-variable isolation.

## Non-goals

- Supporting `mcp_discovery` Templates or MCP tool-level filtering outside Plugins.
- Replacing [`#7482`](https://github.com/openclaw/openclaw-enterprise/pull/7482)'s `consumer: { kind: "repository" }` GitHub App boundary: direct Templates carry no verified repository-ID rename guard, Namespace `apiLimits` ceiling, C6 coverage check, or static PAT narrowing.
- Introducing a bespoke custom-header presentation enum: v1 supports Bearer only and adopts [`#7385`](https://github.com/openclaw/openclaw-enterprise/pull/7385)'s `CredentialPresentation` union for non-Bearer formats.
- No-Sandbox Kubernetes or Embedded OpenClaw delivery in v1 (both fail closed until [`#7486`](https://github.com/openclaw/openclaw-enterprise/pull/7486)'s Pod-backed `CredentialDeploymentTarget` ships).
- Live Template reconciliation onto running revisions ([frozen at admission](20261124-credential-design-1-0/index.md#template-policy-changes)).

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
  T["<b>Connection Template</b><br/>Host, port 443, path, methods"] -.->|qualify & freeze| O["<b>OCC Admission</b><br/>consumer: credential_source"]
  A["<b>Agent Draft</b><br/>sourceId + safe environment"] -.->|bind| O
  O -.->|binary rules + deny HEAD| OS["<b>OpenShell</b><br/>1 binary/dest, live removeDeployment"]
  O -.->|subject: agent| SB["<b>Strands Box</b><br/>isolated env:// or credsd://, Stop to revoke"]
```

### Binding, environment safety, and Template qualification

Extend [`AgentCredentialSourceBinding`](../../packages/contracts/src/index.ts) with an optional `environment?: string` matching `^[A-Z][A-Z0-9_]*$` (max 128 characters):

- **Required** on every non-model, non-repository template-associated entry in `agent.credentialSources` (`sourceId !== harnessAuth?.sourceId`).
- **Forbidden** on model Sources (including preset-backed and `static_bearer` model Sources referenced by `harnessAuth.sourceId`) and repository Sources.
- **Reserved-name denylist and full uniqueness:** Reject any name disallowed by [`secret-bindings.ts`](../../packages/contracts/src/secret-bindings.ts) or [`openclaw-config-environment.ts`](../../apps/controller/src/drivers/compute/kubernetes/openclaw-config-environment.ts), plus driver-owned names/prefixes (`OCE_*`, `CREDSD_*`, `GIT_*`, `GH_*`, `GITHUB_TOKEN`, `EXPERIMENTAL_LINUX_SUPPORT`, `APP_TOKEN_SHA`). Reject collisions against **all** revision credential projections, Secret `harnessAuth` variables, Configuration `secretBindings`, and driver-synthesized env vars. Preserve existing `sourceId` uniqueness in `agent.credentialSources`.

On draft save and deployment admission, OCC runs `qualifyTemplateCredentialSource` (sharing metadata checks with `qualifyPluginCredentialSource`):

- **`static` Sources** require a Namespace-visible `static_bearer` Connection Template whose destinations use DNS hostnames (rejecting IPv4 literals on OpenShell), port `443` in v1, `validRequestPath(path, true)`, and standard uppercase HTTP methods in `GET | POST | PUT | PATCH | DELETE | HEAD` (rejecting `*` and non-standard tokens).
- **`oauth2-refresh-token` Sources** require a `manual` OAuth Template with verified immutable endpoints ([RFC-20261125-oauth-endpoint-authority](20261125-oauth-endpoint-authority.md)), active unrevoked `connection_template` consent matching the current Template version's `mode`, `issuer`, and `tokenUrl`, and non-empty `methods` (from the same six-method set) plus `validRequestPath(path, true)` on every destination. Updating `methods` must bump the immutable Template version (`connectionValuesChanged`). Manual Templates omitting `methods` remain Plugin-only.
- **`mcp_discovery` Templates** are rejected for direct attachment.

Admission freezes `{ id, version }` in `CredentialSourceSnapshot` and emits a `DeploymentCredentialBinding` with `consumer: { kind: "credential_source", sourceId }`, `projection: { environment, presentation }`, and explicit HTTP `allowedRequests` (`type: "http"`, exact or terminal-`/**` path, uppercase HTTP method). For presentation alignment with [`#7385`](https://github.com/openclaw/openclaw-enterprise/pull/7385), Bearer is canonically `{ kind: "header", name: "authorization", value: { kind: "prefix", prefix: "Bearer " } }` (using `BearerCredentialProjection` `"bearer"` only as temporary `main` compatibility if implementation lands ahead of `#7385`).

**Dedicated OpenClaw worker forwarding:** Because OpenClaw's per-turn worker runtime strips non-POSIX environment variables (`snapshotNodeWorkerEnv`) and forbids dynamic data from defining arbitrary worker environment variables (`node-execution-context.ts`), Dedicated OpenClaw's staged supervisor forwards admitted direct `credential_source` placeholders via upstream OpenClaw's built-in `OPENCLAW_NODE_WORKER_EXECUTION.toolData` (`directCredentialPlaceholders` JSON map), exposed inside worker turns as `OPENCLAW_WORKER_TOOL_DATA` alongside `gitPlaceholder` with no OpenClaw dependency patch. Dedicated Codex continues to receive each admitted placeholder directly as `process.env[environment]`.

### OpenShell projection (executable-scoped)

For OpenShell Sandboxes, OCC intersects each Template destination with the Agent's saved `sandboxPolicy.additions` (`binary`, exact `host`, `ports`) bounded by Installation `sandboxNetworkPolicyCeiling` ([sandbox policies](../../docs/reference/sandbox-policies.md)):

- Each Template destination must match **exactly one** `(binary, host, port)` addition (matching `admitModelCredentialBinding`, since OpenShell's resolver distinguishes paths but not multiple binaries on overlapping paths, `openshell-credential-policy.ts`). Wildcard-host additions (`*.example.com`) and IPv4 literals are rejected for direct bindings.
- Admitted HTTP routes replace the matched `(binary, host, port)` L4 addition in `networkAccessPolicy.allowed` (updating `openshell-credential-policy.ts` and `0101` overlap handling for `consumer.kind === "credential_source"`), so unauthenticated L4 access on other paths of that `(binary, host, port)` is not retained.
- Existing path-overlap checks (`openShellCredentialPathsOverlap`) reject overlaps across **all** bindings, including `repository` and public repository-metadata routes. A native OpenShell `static` Source cannot be bound twice in one Sandbox (for example, directly and via a Plugin; [`#7385`](https://github.com/openclaw/openclaw-enterprise/pull/7385) / `openshell#5963`).
- Whenever a Template admits `GET` without `HEAD`, compilation emits an explicit `HEAD` `deny_rules` entry because OpenShell matches `HEAD` as `GET`.
- **OpenShell 0.1.9 enforcement limits:** OpenShell 0.1.9 uses descendant binary matching (`openshell#4943`), relies on the recorded first-run Bearer profile without strict scheme enforcement (`openshell#5964`), and does not strictly enforce HTTPS on port 443. Limiting direct bindings to port `443` and documenting these upstream limits keeps capability reporting honest until strict upstream enforcement lands.
- **Withdrawal & OAuth renewal:** Per-binding [withdrawal](../../docs/reference/credential-sources/withdrawal.md) calls `removeDeployment` live without stopping the Agent (and preserves coexistence when a `repository` binding is also active). Background OAuth renewal extends `bindSourceRevisionResolver` / `pushCredentialUpdate` beyond `github-app-installation` so refreshes recheck live Agent `servicePrincipalId` `credential_source:operate` authority and withdrawal state before pushing updated tokens.

### Strands Box projection (`subject: "agent"`)

For Strands Box (`subject: "agent"`, currently Dedicated Codex with a staged model grant), direct attachment requires:

1. `stockLauncher.agentGrants` on the matching Agent to set `allowManagedApiSources: true` (default `false`).
2. Every Template `(host, 443)` destination to appear in `strands-box-sandbox`'s `policy.network.endpoints` (generalizing `validStockEndpoints` beyond `REPOSITORY_HOSTS`).
3. No overlapping destination prefixes across bindings (including `repository` and public metadata routes), since Box `[egress.*]` cannot split overlapping paths by HTTP method across separate Sources.

`StrandsBoxSandboxDriver` compiles Cedar `net:connect` and `http:request` predicates plus `[egress.api_N]` TOML blocks enforcing `Authorization: Bearer`, and includes `/usr/bin/curl` in `[agent.filesystem].exec` and Cedar `shell:spawn` when `allowManagedApiSources: true`. To prevent outer-launcher env injection (`stock-launch.mjs`) while satisfying Box 0.3.3's `egress.rs` requirement that `env://` references cannot rename `secret.env`, both static and rotating direct Sources project through in-Pod `credsd://api_<N>` (`secret.type = "token"`, `secret.env = "<admitted>"`, `secret.inject = "phantom"`): static Sources load from the Pod's immutable `-material` Secret (with `matchesLauncher` `materialProof` covering all static deliveries, respecting Box's `16..4096`-byte ASCII secret bounds) and return no `expires_at` so Box binds a fixed secret without refresh polling, while rotating OAuth Sources serve `expires_at` with Pod-owned `-refresh` Secret hot-reload guarded by Kubernetes `resourceVersion` CAS (extending `isRotatingSourceType` and `bindRenewalAuthorizer` beyond `github-app-installation`).

Following [RFC-20261130-box-managed-source](20261130-box-managed-source.md), withdrawing a direct Box binding records `pending`, immediately blocks new starts (`CREDENTIAL_WITHDRAWN`) and OAuth renewals even with Worker offline, returns `409` on static `PATCH` while referenced, and requires Stop to retire the Pod and record `revoked` (without blocking `POST /chat` for non-model bindings).

### Coordination with in-flight Credential 1.0 PRs

- **`#7413` (legacy proxy retirement) & `#7498` (`CredentialService` rename):** Implementation coordinates `agent-credential-access.ts`, the `credential_proxy_delivery` → `credential_proxy` capability rename (`#7413`), and `#7498`'s `TokenService` → `CredentialService` rewrite of `occ.standalone_credential_deployment_is_valid` (introducing no new `tokenServiceInstanceId` JSON fields outside `credential_sources[*]`).
- **`#7486` (Pod-backed target):** Keeping `consumer: { kind: "credential_source", sourceId }` target-agnostic allows no-Sandbox Kubernetes Pods to adopt direct bindings later without changing the consumer schema.

## Interface changes

### APIs

| Change  | Operation                                                 | Behavior and contract change                                                                                                                                                                                                                                                           |
| ------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Changed | `POST/PATCH /namespaces/{namespaceId}/agents`             | Accept optional `environment` on `credentialSources[]` (`^[A-Z][A-Z0-9_]*$`, max 128 chars, denylist enforced); require on non-model/non-repository template Sources; forbid on model (`harnessAuth.sourceId`) and repository Sources; reject any env collision (`400`/`409`).         |
| Changed | `POST/PUT .../connection-templates`                       | Accept optional `methods` (subset of `GET/POST/PUT/PATCH/DELETE/HEAD`) on `manual` OAuth Template `destinations[]` ([`connection-templates.ts`](../../packages/contracts/src/connection-templates.ts)); enforce `validRequestPath(path, true)` and version bumps on `methods` changes. |
| Changed | `PATCH /namespaces/{namespaceId}/credential-sources/{id}` | Extend active Box reference check (`bindStaticUpdateGuard`) to return `409` when a static direct Source is referenced by an active or retained Box revision.                                                                                                                           |

### IAM

No new permissions or Roles. Reuse `agent:update` (draft save), `agent:deploy` (admission), `agent:operate` (withdrawal and Stop), `credential_source:operate` (deployer and Agent service principal on each Source), and `sandbox_policy:read` (policy inspection).

### Database entities

One next-sequential forward SQL migration (coordinated with the active migration queue) updates three existing PostgreSQL validators without adding tables:

- `occ.agent_credential_sources_are_valid`: permit optional `environment` (`^[A-Z][A-Z0-9_]*$`, max 128 chars), preserve `sourceId` uniqueness, and reject duplicate `environment` values.
- `occ.standalone_credential_deployment_is_valid`: accept `consumer: { kind: "credential_source", sourceId }` with Bearer presentation (aligned with `#7385`), matching snapshot `connectionTemplate`, and explicit HTTP `allowedRequests`.
- `occ.oauth_connection_template_versions` (`oauth_connection_template_versions_destinations_valid`): update the CHECK constraint to pass `mode` into `occ.valid_connection_destinations(mode, destinations)`, permitting non-empty uppercase `methods` from the six-method set plus `validRequestPath(path, true)` on `manual` rows while continuing to reject `methods` on `mcp_discovery`.

### Driver contracts

- Extend [`DeploymentCredentialBinding`](../../packages/contracts/src/credential-deployment.ts) with `consumer: { kind: "credential_source", sourceId }` aligned with `#7385`'s `CredentialPresentation`.
- Extend `StrandsBoxOptions.kubernetes.stockLauncher.agentGrants[]` with optional `allowManagedApiSources?: boolean` (default `false`).
- No new `CredentialProxyDriver`, `SandboxDriver`, or `ComputeDriver` methods; Drivers consume the new `consumer.kind` arm through existing `configureDeployment`, `removeDeployment`, and policy compilation hooks.

## Simplifications

Reusing `agent.credentialSources`, `DeploymentCredentialBinding`, `qualifyPluginCredentialSource` metadata checks, and existing Sandbox/Proxy Drivers avoids a parallel "API grant" resource or synthetic Plugin Drivers. Keeping HTTP methods on the administrator's Connection Template rather than Agent drafts preserves the trust boundary.

## Acceptance Criteria

Run against real Fastify, PostgreSQL, TokenService, and controlled HTTPS upstreams; mocks alone are insufficient.

- **AC-1 — Admission, env isolation, and OpenClaw worker delivery:** Admit static (`static_bearer`) and manual OAuth Sources on Dedicated Codex and Dedicated OpenClaw drafts with safe `environment` names and frozen Template versions; confirm Dedicated Codex receives `process.env[environment]` and Dedicated OpenClaw forwards the admitted placeholder map via `OPENCLAW_NODE_WORKER_EXECUTION.toolData.directCredentialPlaceholders` (`OPENCLAW_WORKER_TOOL_DATA`) without patching OpenClaw. Reject missing, duplicate, or denylisted `environment` names (e.g., `PATH`, `LD_PRELOAD`, `OCE_*`, `GITHUB_TOKEN`), normalized Configuration env collisions (trimmed names and `Z_AI_API_KEY`/`ZAI_API_KEY` aliases), `environment` on `harnessAuth.sourceId` (including `static_bearer` model Sources), `mcp_discovery`, manual OAuth Templates without `methods` or with invalid paths, `*` methods, no-Sandbox/Embedded deploys, and unauthorized principals.
- **AC-2 — OpenShell projection, `HEAD` denial, live withdrawal, and OAuth renewal:** Prove an admitted `binary` reaches allowed `(host, 443, method, path)` tuples while unlisted methods (including `HEAD` when only `GET` is allowed) and paths fail closed; verify multi-binary/wildcard/L4-overlap and native duplicate-Source refusals. Withdraw the binding and verify live `removeDeployment` (including alongside an active `repository` binding) without stopping the Agent; revoke Agent `servicePrincipalId` `credential_source:operate` and verify background OAuth renewal fails closed.
- **AC-3 — Strands Box static & rotating OAuth delivery:** With `allowManagedApiSources: true` and matching `policy.network.endpoints`, prove static (`credsd://api_<N>` fixed secret without `expires_at`, backed by immutable `-material` + `materialProof`) and rotating OAuth (`credsd://api_<N>` + `-refresh` CAS hot-reload) requests succeed via `curl`/Node while raw secrets stay unreadable to the child and never enter outer launcher env vars. Reject missing `allowManagedApiSources`, unlisted endpoints, or cross-binding prefix overlaps. Withdraw with Worker offline, confirm starts and renewals fail immediately, confirm static `PATCH` returns `409` while running, and confirm Stop records `revoked` and unblocks `PATCH`.
- **AC-4 — Migration & upgrade safety:** Upgrade PostgreSQL via the forward migration before writing `credential_source` revisions; verify existing model, plugin, and repository revisions remain readable and valid.

## Delivery and verification

1. **Contracts & migration:** Ship `AgentCredentialSourceBinding.environment` + denylist, `manual` Template `methods` + path validation, `consumer.kind: "credential_source"`, and the forward SQL migration (AC-1, AC-4).
2. **OCC admission & OpenClaw worker forwarding:** Implement `qualifyTemplateCredentialSource`, non-model/non-repository scoping compatible with `#7725`, and `OPENCLAW_NODE_WORKER_EXECUTION` placeholder forwarding (AC-1).
3. **OpenShell & Strands Box Drivers:** Implement dual-Sandbox projection, `HEAD` `deny_rules`, OpenShell OAuth renewal rechecks, Strands Box `allowManagedApiSources` + in-Pod `credsd://api_<N>` static/rotating delivery + `-refresh` CAS hot-reload, and withdrawal/Stop wiring; qualify on live OpenShell and ARM64/AMD64 Strands Box clusters (AC-2, AC-3).

All runtime verification is pending implementation.

<a id="alternatives-and-open-decisions"></a>

## Unresolved questions

1. **Non-Bearer presentations (decider: Credential owners):** Default is Bearer-only in v1, migrating straight onto [`#7385`](https://github.com/openclaw/openclaw-enterprise/pull/7385)'s `CredentialPresentation` union when it lands. Invariant: presentation remains Template-owned, never Agent-draft-owned.
2. **Box grant granularity (decider: Strands Box / Security owners):** Default is `allowManagedApiSources: true` bounded by `policy.network.endpoints` and IAM `credential_source:operate`. A per-Source allowlist in `stockLauncher.agentGrants` remains an option if Helm-level Source pinning is needed; invariant: unmanaged endpoints stay denied by `policy.network.endpoints`.
3. **Generic Templates targeting `api.github.com` (decider: Security / Repository owners):** Default relies on strict cross-binding path-overlap refusal plus explicit admin opt-in; an explicit host exclusion on `api.github.com`/`github.com` in generic Templates remains an option if installations want all GitHub access restricted to `#7482`.
