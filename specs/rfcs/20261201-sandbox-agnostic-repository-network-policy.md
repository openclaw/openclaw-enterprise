---
status: Proposed
implementation_status: Not implemented
author: freeqaz
---

# Proposal: Sandbox- and Credential-Proxy-agnostic repository network access policy

- **ID:** RFC-20261201-sandbox-agnostic-repository-network-policy
- **Created:** 2026-12-01
- **Last updated:** 2026-12-01
- **Related:** [Repository network policy](20261119-repository-network-policy.md) · [Issue creation](20261123-repository-issue-creation.md) · [Credential Design 1.0](20261124-credential-design-1-0/index.md) · [Source consolidation](20261126-credential-source-consolidation.md) · [Native PR publication](20261126-native-github-pr-publication.md) · [Strands Box grants](20261130-box-managed-source.md) · [#7482](https://github.com/openclaw/openclaw-enterprise/pull/7482) · [#7385](https://github.com/openclaw/openclaw-enterprise/pull/7385) · [#7486](https://github.com/openclaw/openclaw-enterprise/pull/7486) · [#7413](https://github.com/openclaw/openclaw-enterprise/pull/7413) · [#7766](https://github.com/openclaw/openclaw-enterprise/pull/7766) · [#7301](https://github.com/openclaw/openclaw-enterprise/pull/7301) / [#7304](https://github.com/openclaw/openclaw-enterprise/pull/7304)

<a id="problem-and-decision"></a>

## Summary

Compile per-Agent Git and GitHub REST access once into a canonical, subject-agnostic intermediate representation (IR) owned by `RepositoryPolicyDriver`, aligned with the versioned built-in GitHub Connection Template ([#7482](https://github.com/openclaw/openclaw-enterprise/pull/7482)) and `#7385` presentations. Store unified per-Agent grants and optional `apiLimits` on `agent.repositoryAccess.repositories[]`, and report enforcement capabilities honestly on `SandboxDriver`, `CredentialProxyDriver`, and `ComputeDriver`. Qualifying pairs enforce the same fail-closed boundary: unsupported new routes are omitted on fresh deployment, and saved routes that lose enforcement refuse activation.

## Motivation

Repository network policy on `main` has four structural gaps:

- **Four diverging compilers.** Git and REST rules are duplicated across the native broker ([`classification.ts`](../../apps/controller/src/drivers/repo/github/access/routes/classification.ts)), OpenShell v5/v6 selection ([`request-selection.ts`](../../apps/controller/src/drivers/repo/github/access/routes/request-selection.ts)), OpenShell v8/v9 compilers ([`openshell-git-network-policy.ts`](../../apps/controller/src/drivers/sandbox/openshell-git-network-policy.ts), [`openshell-repository-policy.ts`](../../apps/controller/src/drivers/credential-proxy/openshell-repository-policy.ts)), and Strands Box ([`strands-box-config.ts`](../../apps/controller/src/drivers/sandbox/strands-box-config.ts)).
- **OpenShell and Kubernetes coupling.** [`installation-config.ts`](../../apps/controller/src/composition/installation-config.ts) wires six OpenShell/Strands callbacks onto `ControllerOptions` with `instanceof` checks across Compute, OpenShell, and Strands Box; [`worker.ts`](../../apps/controller/src/worker.ts) imports both staged admission helpers directly. [`registry.ts`](../../apps/controller/src/drivers/repo/github/access/registry.ts) hardcodes `binary: "/usr/local/bin/gh"`, which [`compute/kubernetes/index.ts`](../../apps/controller/src/drivers/compute/kubernetes/index.ts) deep-equals (in binary or `subject: "agent"` form) to gate `github-repository-rest`.
- **Incomplete IR and migration constraints.** `DeploymentRequestPolicy` ([`credential-deployment.ts`](../../packages/contracts/src/credential-deployment.ts)) and [`0101`](../../migrations/0101_agent_deployment_subjects.sql) lack query parameters and typed `{number}` / `{sha}` segments, forcing [`openshell-repository-policy.ts`](../../apps/controller/src/drivers/credential-proxy/openshell-repository-policy.ts) to re-parse grants for `?service=git-upload-pack` / `git-receive-pack`. Migration [`0103`](../../migrations/0103_strands_box_agent_github_pr.sql) ([#7744](https://github.com/openclaw/openclaw-enterprise/pull/7744)) already accepts `/usr/local/bin/gh` or `subject: "agent"` for C6 `POST /repos/{owner}/{repo}/pulls` (`0103:152`), while `0103:120–122` still rejects non-`none` `apiLimits` and [`0098`](../../migrations/0098_shared_git_source_repository_grants.sql) derives only `repository` and `access`. C6's subject precedent does not qualify runtimes for new REST reads or writes.
- **v8 REST gaps and split storage.** Staged v8 delivery dropped issue/PR reads and issue creation, lacks read-only CI visibility, and splits grants between `agent.repositoryAccess` and legacy `sandbox_policies.document.repositoryNetworkPolicy`.

<a id="scope"></a>

## Goals

- **G1.** Compile Git smart-HTTP and the finite v1 GitHub REST catalog once in `RepositoryPolicyDriver` as a subject-agnostic IR (`#7482`, `#7385`).
- **G2.** Enforce policies fail-closed via honest `SandboxDriver` and `CredentialProxyDriver` capabilities (`enforcesTls`, `distinguishesExecutable`, `subjectGranularity`, matchers, presentations).
- **G3.** Remove composition `instanceof` switchboards, hardcoded `/usr/local/bin/gh` paths, and C6 deep-equals skill gating from OCC, Worker, and Compute.
- **G4.** Consolidate grants onto `agent.repositoryAccess.repositories[]`, version snapshots and the `0098` guard, base the forward v8 migration on `0103`, and pair `#7649` exact-set reuse with `#7648` narrowing and reference-safe GC.

## Non-goals

GraphQL or body inspection, branch allowlists, draft-only PR checks, GitHub Actions log downloads or cross-host redirect expansion inside `api.github.com` (handled separately as Sandbox-agnostic L7 `GET`-only uncredentialed egress in [#7301](https://github.com/openclaw/openclaw-enterprise/pull/7301) / [#7304](https://github.com/openclaw/openclaw-enterprise/pull/7304)), request-time OCE callbacks, PAT/delegated-user REST grants, live grant mutation without redeployment, and replacing the surviving Worker native Repository broker. [RFC #7766](https://github.com/openclaw/openclaw-enterprise/pull/7766) separately proposes direct Template bindings for non-repository APIs; repository grants retain their verified Source scope and cross-repository checks.

<a id="design"></a>

## Proposal

### Architecture

Solid arrows show implemented paths on `main`; dashed arrows show proposed contracts.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    fontSize: 14px
    primaryTextColor: "#344054"
    lineColor: "#8B949E"
    edgeLabelBackground: "#FFFFFF"
  flowchart:
    curve: linear
    nodeSpacing: 24
    rankSpacing: 28
    padding: 12
---
flowchart TB
  Admin["<b>Operator</b><br/>agent.repositoryAccess"]
  Repo["<b>Layer 1 · Repo Driver</b><br/>Compile IR"]
  OCC["<b>OCC Admission</b><br/>validateDeploymentPolicy"]
  SB["<b>Layer 2 · SandboxDriver</b><br/>NetworkPolicyCapabilities"]
  CP["<b>Layer 2 · ProxyDriver</b><br/>InjectionCapabilities"]
  Compute["<b>Layer 3 · Worker & Compute</b><br/>Activate & gate skill"]
  Admin -.->|save & deploy| OCC
  OCC -.->|compile| Repo
  Repo -.->|IR| OCC
  OCC -.->|qualify| SB
  OCC -.->|qualify| CP
  OCC -->|freeze v8 spec| Compute
  Compute -->|activate| SB
  Compute -->|configure| CP
  SB -.->|future routing| CP
  classDef actor fill:#F1EEF5,stroke:#A091AD,color:#3A3243,stroke-width:1px
  classDef state fill:#EAF0F6,stroke:#879FB7,color:#344054,stroke-width:1px
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  class Admin actor
  class OCC state
  class Repo,SB,CP,Compute gate
  linkStyle default stroke:#8B949E,stroke-width:1px
```

### Layer 1: Canonical subject-agnostic repository compilation

`RepositoryPolicyDriver` intersects the Installation `repositoryNetworkPolicyCeiling`, Namespace registration, verified `GitHubAppInstallationCredentialSource` scope (exact-repository-set reuse per [#7649](https://github.com/openclaw/openclaw-enterprise/pull/7649)), and `agent.repositoryAccess.repositories[]`, emitting canonical `NetworkRequestRule` entries:

- **Endpoint and TLS.** Exact `host`, `ports` (`443`), and `tls: "required"`. Port `443` is not proof of HTTPS; runtimes unable to verify workload HTTPS and upstream TLS before injection must declare `enforcesTls: false` and receive no new REST routes.
- **HTTP matcher and query grammar.** `method`, `path` (exact, `/**`, positive integer `{number}` `^[1-9][0-9]{0,18}$`, 40-hex `{sha}` `^[0-9a-f]{40}$`), and optional exact `query` (`?service=git-upload-pack` / `git-receive-pack`). Neither OpenShell 0.1.9 (Rego allows unconfigured keys) nor Strands Box (Cedar lacks query predicates) can reject unknown query keys today, while none of these `/repos/{owner}/{repo}/...` `GET` routes take a query-based repository selector (`#7482`). List-route query handling (`state`, `page`, `per_page`) aligns with `#7482`.
- **Credential presentation (`#7385`).** Align placements with `#7385` (`CredentialPresentation`) rather than assuming a bespoke binding shape. Git sends Basic auth to `github.com` and stock `gh` sends `Authorization: token <value>` to `api.github.com`; Strands Box (`#7744`) renders both from one `repository` binding ([`strands-box-config.ts`](../../apps/controller/src/drivers/sandbox/strands-box-config.ts)). Describing `basic` or `header` (`token `) does not prove enforcement—OpenShell 0.1.9 substitutes into `Authorization` without checking scheme or username—so Drivers must qualify complete enforcement.
- **Logical client role.** Tag rules with `clientRole: "git-transport" | "github-api" | "http-client"` instead of binary paths.
- **Finite v1 route catalog (`apiLimits`) and mixed grants.** Under `/repos/{owner}/{repo}`, effective access is the narrower of Agent `apiLimits`, Namespace ceiling/policy, and verified Source permissions:
  - *Metadata:* authenticated `GET`/`HEAD` on `/repos/{owner}/{repo}`.
  - *Issues and PRs tier (`none | read | write`, keeping distinct upstream permissions and independent `issues` / `pull_requests` explicit denials per [#7642](https://github.com/openclaw/openclaw-enterprise/pull/7642)):* Read admits `GET`/`HEAD` on `/issues`, `/issues/{number}`, `/issues/{number}/comments`, `/pulls`, `/pulls/{number}`, `/pulls/{number}/files`, `/pulls/{number}/comments`, and `/pulls/{number}/reviews`. Write candidates are C6 `POST /pulls`, `POST /issues`, and `POST /issues/{number}/comments`.
  - *Read-only CI (new `apiLimits` key, e.g. `ci: "none" | "read"`):* `GET`/`HEAD` on `/commits/{sha}/check-runs` (`checks:read`), `/commits/{sha}/status` (`statuses:read`), and `/actions/runs` (`actions:read`, no ref segment). Each route gates independently on its permission; `{sha}` requires a 40-hex SHA. Log downloads and cross-host redirects stay outside this catalog (`#7301` / `#7304` cover uncredentialed Sandbox-agnostic Actions downloads).
  - *Coverage and mixed grants:* Keep C6's `POST /pulls` coverage check plus rename/private-head qualification (`#7482`). An installation token holds one token-wide `permissions` map across its repositories (distinct from per-repo route authority), so `POST /issues` can affect a parent in another repository when triage/write applies to both. Mixed Read/Write issue-creation handling (all-repo effective Issue-create coverage vs per-tier Sources vs body validation) remains a `#7482` decision; keep mixed-grant issue creation gated until decided.

### Layer 2: Declarative capabilities on SandboxDriver and CredentialProxyDriver

Expose honest, side-effect-free capabilities on `SandboxDriver` (`NetworkPolicyCapabilities`, `qualifyNetworkPolicy`) and `CredentialProxyDriver` (`CredentialInjectionCapabilities`, `qualifyDeployment`) in [`deployment-policy.ts`](../../packages/contracts/src/deployment-policy.ts):

- `subjectGranularity: "executable" | "agent"` and `distinguishesExecutable`: descendant matching (OpenShell 0.1.9 / `openshell#4943`) is not socket-opener attribution (`distinguishesExecutable: false`); `subject: "agent"` requires proving one revision owns the Sandbox or Pod.
- `enforcesTls`: `true` only when the runtime verifies HTTPS and rejects plaintext on port 443 before injection.
- `supportsQueryMatching`, `supportsNumericPathSegments` (`{number}`), `supportsShaPathSegments` (`{sha}`), `#7385` presentation enforcement (`supportsBindingRequest`), and `delegatesL7ToProxy`.

`validateDeploymentPolicy()` qualifies runtimes fail-closed without port-443 overrides:

| Runtime pair | Subject / `distinguishesExecutable` | Query | `{number}` / `{sha}` | `enforcesTls` | Admission behavior |
| --- | --- | --- | --- | --- | --- |
| OpenShell 0.1.9 (stock) | `executable` / `false` (`openshell#4943`) | Git discovery | Globs | `false` | Accepts plaintext on port 443 and uses descendant matching. C6's route allowance is not extended to new REST reads; fresh deploys omit unsupported REST routes until upstream delivers `enforcesTls: true` and honest subject qualification. |
| Strands Box (`#7744`) | `agent` / `false` | `false` | Cedar predicates | `true` | Verifies intercepted HTTPS (`context.input.intercepted`) and isolates one revision per Sandbox. Admits Git and `#7385`-aligned REST once `{number}`/`{sha}` matchers and `#7482` query rules land. Read-only `/info/refs` uses `allowCoarseGitDiscovery`; `git-receive-pack` stays denied. |
| Future decoupled / Pod proxy | `agent` / `false` | Proxy | Proxy | `true` (proxy) | Future work. `#7486` designs an explicit Pod-authenticated HTTPS endpoint (Pod UID, short-lived Proxy-scoped Pod token, Stop/withdrawal fencing), not a transparent Git/`gh` proxy. Decoupled proxies and Docker/SSH/CI stay unqualified until a transport exists. |

On **fresh deployment**, OCC omits unenforceable new REST routes; if a **saved route** loses enforcement on activation or upgrade, OCC **refuses activation** (`#7482`).

### Layer 3: Composition, unified storage, Compute, and Source lifecycle

- **Remove composition switchboards.** Delete `repositoryCredentialAdmission`, `stagedRepositoryCeiling`, `prepareStagedRepositorySource`, `resolveStagedRepositoryBinding`, `supportsStagedRepositoryRecipient`, and `supportsCredentialDeployment` from `ControllerOptions` ([`installation-config.ts`](../../apps/controller/src/composition/installation-config.ts)) and drop staged admission imports from [`worker.ts`](../../apps/controller/src/worker.ts).
- **Unify storage on `agent.repositoryAccess.repositories[]`.** Add optional `apiLimits` keyed by `repositoryRef` ([`repo/index.ts`](../../packages/contracts/src/drivers/repo/index.ts)). Move `#7180`'s `repositoryApiEditor` off Sandbox containment onto Agent create/update and show effective limits there. Preserve explicit `none` when mapping legacy repository names to `repositoryRef`, never inferring broader access. Version frozen snapshots in `admitted_spec` alongside updating `occ.guard_sandbox_repository_policy_revision` (`0098`), keeping v1 frozen grants readable across restarts without rewriting or widening them.
- **Decouple Compute and skills.** Replace `instanceof KubernetesComputeDriver` with optional `ComputeDriver.supportsStagedRepositoryPlacement(context)`. Derive `github-repository-rest` and its instructions from admitted `api.github.com` routes instead of deep-equaling C6's `POST .../pulls`.
- **Exact-set reuse (`#7649`), narrowing (`#7648`), renewal, and safe GC.** `#7649` enforces exact-repository-set Source reuse on fresh staged admission and withdraws access on downgrade or Client change. Distinguishing token-wide GitHub permissions from per-repo route authority, `#7648` narrows staged token permissions by Namespace policy and supported operations; per-Agent `apiLimits` narrowing and reference-safe GC of auto-enrolled Sources (trustworthy provenance; retired via `removeSource` only after Stop/Delete clears drafts, revisions, pending work, and peers) remain follow-up work. Never mutate an immutable Source in place or revoke one still used by a peer. Renewal re-compiles rules so expanded permissions never widen a running revision and revoked scope fails closed.

## Interface changes

### APIs

| Change | Operation | Behavior and contract change |
| --- | --- | --- |
| Changed | `POST .../agents`, `PATCH .../agents/{agentId}`, `POST .../deploy` | Accept `agent.repositoryAccess.repositories[]` (`repositoryRef`, `access`, optional `apiLimits`: `default: "none"`, `issues`, `pull_requests`, read-only CI). Omit unsupported new routes on fresh deploy; refuse activation (`UNSUPPORTED_POLICY`) if a saved route loses enforcement. |
| Changed | `GET .../agents/{agentId}` (and preview) | Report saved grants, effective operations, `subjectGranularity`, `distinguishesExecutable`, and `enforcesTls`. Sandbox containment (`GET/PUT .../sandbox-policy/networking`) drops `apiLimits` edits while preserving v1 read/withdrawal compatibility. |

### IAM

| Operation | Required permission | What changes |
| --- | --- | --- |
| Edit `agent.repositoryAccess.repositories[]` (`apiLimits`) | `agent:create` / `agent:update` | Distinct from Sandbox policy edit (`agent:manage_policy` + `sandbox_policy:update`; [`sandbox-policies.md`](../../docs/reference/sandbox-policies.md)); deploy enforces policy ceilings. |
| Select/change `githubAppClientId` | `installation:administer` | Unchanged ([`permissions.md`](../../docs/reference/cheatsheets/permissions.md)); `agent:update` cannot change the GitHub App Client. |
| Deploy, withdraw, Stop | `agent:deploy`, `agent:manage_policy`, `sandbox_policy:read`/`update`, `credential_source:operate` (`create` if enrolling), `agent:operate` | Unchanged; retains exact-resource checks and Worker withdrawal rechecks. |

### Database entities

| Entity | Change | Persistence semantics |
| --- | --- | --- |
| `occ.deployment_request_matches_have_valid_shape` ([`0101`](../../migrations/0101_agent_deployment_subjects.sql)) | Add `{number}`, 40-hex `{sha}`, optional `query`, and TLS metadata. | Forward migration; existing v8 revisions stay valid. |
| `occ.standalone_credential_deployment_is_valid` ([`0103`](../../migrations/0103_strands_box_agent_github_pr.sql)) | Based on `0103` (keeping `0103:152` C6 subject rule distinct from new REST routes); lift `0103:120–122` `apiLimits` rejection, add CI key, admit v1 REST routes and `#7385` presentation. | Upgrade migrator, API, and Workers before writing new IR fields. |
| `occ.agents.repository_access`, `admitted_spec`, `occ.guard_sandbox_repository_policy_revision` ([`0098`](../../migrations/0098_shared_git_source_repository_grants.sql)) | Persist optional `apiLimits` on `agent.repositoryAccess.repositories[]`, version frozen snapshots, and update the `0098` trigger for versioned snapshots with `apiLimits`. | Version-aware readers preserve v1 frozen grants across restarts without rewriting or widening them. |

### Driver contracts

- **`RepositoryPolicyDriver`** ([`repo/index.ts`](../../packages/contracts/src/drivers/repo/index.ts)): optional `apiLimits` on `RepositoryAccess.repositories[]`, `compileRepositoryPolicy`, `resolveRepositoryCeiling`.
- **`SandboxDriver`** / **`CredentialProxyDriver`** / **`ComputeDriver`** ([`sandbox/index.ts`](../../packages/contracts/src/drivers/sandbox/index.ts), [`credential-proxy/index.ts`](../../packages/contracts/src/drivers/credential-proxy/index.ts), [`compute/index.ts`](../../packages/contracts/src/drivers/compute/index.ts)): capabilities, `qualifyNetworkPolicy`, `qualifyDeployment`, optional `supportsStagedRepositoryPlacement`.
- **[`deployment-policy.ts`](../../packages/contracts/src/deployment-policy.ts)** & **[`repository-network-policy.ts`](../../packages/contracts/src/repository-network-policy.ts)**: `enforcesTls`, `distinguishesExecutable`, `{number}`/`{sha}`, `query`, `clientRole`, `#7385` presentation alignment, `delegatesL7ToProxy`, CI `apiLimits` key.

## Simplifications

Adding whole-Agent PR creation required changes in both Compute and PostgreSQL; compiling each operation once lets Drivers bind it to their own subjects without another copy of the rule.

- Collapses four compilers into `RepositoryPolicyDriver` plus thin renderers.
- Removes six callbacks and `instanceof` switchboards from [`installation-config.ts`](../../apps/controller/src/composition/installation-config.ts), staged admission imports from [`worker.ts`](../../apps/controller/src/worker.ts), and grant re-parsing from [`openshell-repository-policy.ts`](../../apps/controller/src/drivers/credential-proxy/openshell-repository-policy.ts).
- Builds on [#7413](https://github.com/openclaw/openclaw-enterprise/pull/7413)'s prior retirement of `LegacyEgressProxyDriver`, `CredentialGatewayDriver`, and `CredentialRefreshDriver` while preserving the surviving Worker native broker.

## Acceptance Criteria

Verify end to end against real PostgreSQL, OCC API, Worker, and enforcing runtimes.

- **AC-1 (G1, G4) — Canonical IR, Agent storage, v8 migration.** Save `agent.repositoryAccess.repositories[]` (`repositoryRef`, `access`, `apiLimits` with CI) via Agent create/update and deploy on v8. Verify one compiled IR with `#7385` presentation, versioned snapshot passing updated `0098` and `0103`-based validators, v1 snapshot preservation across restart, and Worker revalidation without grant re-parsing. Verify `agent:update` cannot edit Sandbox containment or change `githubAppClientId` without `installation:administer`.
- **AC-2 (G1, G2, G3) — Honest capability gating.** On stock OpenShell 0.1.9, verify `enforcesTls: false` and `distinguishesExecutable: false`, fresh deploys omit unsupported REST reads, and activation refuses saved REST routes losing enforcement (`#7482`). On a qualifying `enforcesTls: true` runtime (verified executable or revision-bound `subject: "agent"`), deploy all-writable grants (A Write, B Write) and verify Git, metadata, issue/PR/CI reads (40-hex `{sha}`, `/actions/runs`), `POST /pulls`, `POST /issues`, and `POST /issues/{number}/comments` pass, while ungranted C, non-40-hex refs, and unlisted REST fail before origin and `github-repository-rest` matches admitted routes.
- **AC-3 (G2, G3, G4) — Strands Box all-writable vs mixed grants.** Run **separate** all-writable (A Write, B Write) and mixed (A Read, B Write) cases on Strands Box (`enforcesTls: true`, `subject: "agent"`, `allowCoarseGitDiscovery`). In the all-writable case, verify fetch, push, admitted reads, `POST /pulls`, and `POST /issues` succeed on both A and B without `/usr/local/bin/gh`. In the mixed case, verify fetch/reads on A/B and push/`POST /repos/{B}/pulls` succeed, `git-receive-pack` and `POST /repos/{A}/issues` fail on A, and `POST /repos/{B}/issues` enforces the chosen `#7482` policy (gated until decided). Without `allowCoarseGitDiscovery`, Read-only Git fails closed.
- **AC-4 (G2, G3) — Future decoupled proxy.** Once a qualifying standalone Git/`gh` proxy exists (distinct from `#7486`'s explicit Pod-authenticated endpoint design), pair a `delegatesL7ToProxy: true` SandboxDriver via `CredentialProxyRouting` and verify direct egress fails, proxied Git/REST succeeds, and stale/misplaced placeholders fail.
- **AC-5 (G2, G4) — Refusal, `#7649` reuse, renewal, safe GC.** Saved routes refuse missing capabilities (`enforcesTls: false`, missing `{number}`/`{sha}`, unenforced `#7385` presentation). `#7649` exact-set reuse never mutates an immutable Source in place; revoking scope fails renewal closed; stopping one Agent retires its bindings while a peer keeps running until last-reference GC removes the Source.

## Delivery and verification

Status is **Proposed** / **Not implemented**. Prerequisite cutover: [#7413](https://github.com/openclaw/openclaw-enterprise/pull/7413) retires legacy proxy Drivers first (keeping the native broker); [#7649](https://github.com/openclaw/openclaw-enterprise/pull/7649) supplies exact-set reuse. Coordinate SQL numbering with open migrations (`#7413`, `#7482`, `#7486`, and direct template Sources [#7766](https://github.com/openclaw/openclaw-enterprise/pull/7766)). Four phases:

1. Extend contracts and implement `RepositoryPolicyDriver.compileRepositoryPolicy()` (`#7482`, `#7385`).
2. Ship the forward migration (`0103`, `0101`, `0098`) and move `apiLimits` onto `agent.repositoryAccess.repositories[]`; upgrade migrator, API, and Workers first.
3. Migrate OpenShell and Strands Box adapters onto the IR, delete the six callbacks and `instanceof` switchboards, derive `github-repository-rest` from admitted routes, and pair with `#7648` narrowing and reference-safe GC.
4. *(Future work)* Qualify decoupled proxy transports (evaluating `#7486` Pod target identity separately from Git/`gh` transport) and unqualified runtimes (Docker, SSH, CI); complete AC-1–AC-5.

AC-1–AC-5 remain unverified; OpenShell REST readback awaits upstream `enforcesTls: true` and `openshell#4943`.

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

- **Keep per-driver compilers:** rejected; produced four diverging implementations.
- **OCE request-time broker:** rejected; puts OCC on the hot path ([Credential Design 1.0](20261124-credential-design-1-0/index.md)).
- **Port-443 TLS exception:** rejected; port 443 is not HTTPS and descendant matching (`openshell#4943`) is not socket-opener attribution. Omitting unsupported fresh routes and refusing downgraded saved routes stays fail-closed.
- **Executable matching everywhere:** rejected; container- and Pod-scoped runtimes isolate one revision per Sandbox/Pod, making `subject: "agent"` first-class.

## Unresolved questions

- **Mixed-grant issue creation (`#7482`):** *Owner: Security and Repo Driver maintainers.* Choose all-repo effective Issue-create coverage (withholding `POST /issues` on B in mixed A-Read/B-Write), per-tier Sources, or trusted body validation. *Invariant:* no unintended cross-repo issue mutations.
- **Collection GET query strings (`#7482`):** *Owner: Security and Sandbox maintainers.* Allow query strings (`state`, `page`, `per_page`) on `/issues`, `/pulls`, `/actions/runs` on OpenShell 0.1.9 and Strands Box, or require a bounded allowlist. *Invariant:* queries cannot widen repository scope.
- **Repository `#7385` presentation shape:** *Owner: Credential Proxy maintainers.* Keep one operation-specific binding or split into `#7385` `basic` and `header` (`token `) bindings once Drivers enforce full declarations. *Invariant:* no Driver qualifies an unenforced presentation.
- **Coarse Git discovery (`allowCoarseGitDiscovery`):** *Owner: Security and Sandbox maintainers.* Require Installation opt-in for unfiltered `GET .../info/refs` or permit whenever `git-receive-pack` is denied. *Invariant:* Read-only grants never allow `git-receive-pack` or injection on unlisted repos.

## References

- [`packages/contracts/src/deployment-policy.ts`](../../packages/contracts/src/deployment-policy.ts) · [`credential-deployment.ts`](../../packages/contracts/src/credential-deployment.ts) · [`repository-network-policy.ts`](../../packages/contracts/src/repository-network-policy.ts)
- [`packages/contracts/src/drivers/repo/index.ts`](../../packages/contracts/src/drivers/repo/index.ts) · [`sandbox/index.ts`](../../packages/contracts/src/drivers/sandbox/index.ts) · [`credential-proxy/index.ts`](../../packages/contracts/src/drivers/credential-proxy/index.ts) · [`compute/index.ts`](../../packages/contracts/src/drivers/compute/index.ts)
- [`apps/controller/src/composition/installation-config.ts`](../../apps/controller/src/composition/installation-config.ts) · [`openshell-credential-admission.ts`](../../apps/controller/src/composition/openshell-credential-admission.ts) · [`worker.ts`](../../apps/controller/src/worker.ts)
- [`apps/controller/src/drivers/repo/github/access/registry.ts`](../../apps/controller/src/drivers/repo/github/access/registry.ts) · [`classification.ts`](../../apps/controller/src/drivers/repo/github/access/routes/classification.ts) · [`request-selection.ts`](../../apps/controller/src/drivers/repo/github/access/routes/request-selection.ts)
- [`apps/controller/src/drivers/sandbox/openshell-git-network-policy.ts`](../../apps/controller/src/drivers/sandbox/openshell-git-network-policy.ts) · [`strands-box-config.ts`](../../apps/controller/src/drivers/sandbox/strands-box-config.ts) · [`openshell-repository-policy.ts`](../../apps/controller/src/drivers/credential-proxy/openshell-repository-policy.ts) · [`compute/kubernetes/index.ts`](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
- [`migrations/0098_shared_git_source_repository_grants.sql`](../../migrations/0098_shared_git_source_repository_grants.sql) · [`0101_agent_deployment_subjects.sql`](../../migrations/0101_agent_deployment_subjects.sql) · [`0103_strands_box_agent_github_pr.sql`](../../migrations/0103_strands_box_agent_github_pr.sql)
- [`docs/reference/sandbox-policies.md`](../../docs/reference/sandbox-policies.md) · [`docs/reference/cheatsheets/permissions.md`](../../docs/reference/cheatsheets/permissions.md)
- PRs: [#7482](https://github.com/openclaw/openclaw-enterprise/pull/7482) · [#7385](https://github.com/openclaw/openclaw-enterprise/pull/7385) · [#7486](https://github.com/openclaw/openclaw-enterprise/pull/7486) · [#7413](https://github.com/openclaw/openclaw-enterprise/pull/7413) · [#7649](https://github.com/openclaw/openclaw-enterprise/pull/7649) · [#7648](https://github.com/openclaw/openclaw-enterprise/pull/7648) · [#7642](https://github.com/openclaw/openclaw-enterprise/pull/7642) · [#7744](https://github.com/openclaw/openclaw-enterprise/pull/7744) · [#7766](https://github.com/openclaw/openclaw-enterprise/pull/7766) · [#7301](https://github.com/openclaw/openclaw-enterprise/pull/7301) · [#7304](https://github.com/openclaw/openclaw-enterprise/pull/7304)
