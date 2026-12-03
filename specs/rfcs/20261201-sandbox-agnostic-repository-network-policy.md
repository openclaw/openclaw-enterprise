---
status: Proposed
implementation_status: Not implemented
author: freeqaz
---

# Proposal: Repository access for coding Agents across sandboxes

- **ID:** RFC-20261201-sandbox-agnostic-repository-network-policy
- **Created:** 2026-12-01
- **Last updated:** 2026-12-03
- **RFC PR:** [#7745](https://github.com/openclaw/openclaw-enterprise/pull/7745)
- **Related:** [Repository network policy](20261119-repository-network-policy.md) · [Issue creation](20261123-repository-issue-creation.md) · [Native PR publication](20261126-native-github-pr-publication.md) · [GitHub App discovery](20261203-github-app-discovery.md) · [Strands Box](20261118-strands-box/index.md) · [GitHub Template RFC #7482](https://github.com/openclaw/openclaw-enterprise/pull/7482) · [Credential Design 1.0](20261124-credential-design-1-0/index.md)

<a id="problem-and-decision"></a>

## Problem

An ordinary user should be able to give a deployed Agent a private GitHub issue URL so it reads the thread, pushes a fix, opens and checks a pull request (PR), comments the PR link back on the issue, and—when granted collaborator access—triages or closes issues, reviews and approves PRs, and merges them without redeploying.

Three constraints block that workflow today:

1. **Missing issue access:** The shared `github-app-installation` path strips `issues` permissions, leaving only Git transport and eligible `POST /pulls`.
2. **Adapter sprawl risk:** Adding public Repo Driver APIs per endpoint or duplicate GitHub Plugins complicates [#7482](https://github.com/openclaw/openclaw-enterprise/pull/7482).
3. **Different request matching:** OpenShell and Strands Box match paths and queries differently. Neither proxy can authorize individual GraphQL review threads or safely forward a GitHub token across a CI log redirect.

**Decision:** Repository access belongs to the Agent. Any process in an authorized execution may use its revision's granted operations; the runtime injects credentials without exposing them to the workload.

OpenClaw Control Plane (OCC) owns Git, Repository grants, and admission. A built-in GitHub Connection Template adds scoped REST operations to the saved binding (the managed `gh` skill is one client). OpenShell and Box qualify independently; GraphQL review threads and redirected CI logs stay in a separate optional prototype.

<a id="scope"></a>

## Goals

- **G1:** Let a non-admin configure and deploy repository access after one Admin delegation, without managing credentials.
- **G2:** Preserve Git and `POST /pulls` while enabling private issue, comment, PR, collaborator write/review/merge, and CI status REST routes across qualified sandboxes.
- **G3:** Isolate GraphQL PR review threads and redirected CI job logs in an optional prototype track.

## Non-goals

A general GitHub proxy, arbitrary GraphQL passthrough, a new public Repo Driver, duplicate GitHub Plugins, or broad legacy cleanup.

<a id="design"></a>

## What changes

### Ownership, delegation, and reuse

- **Admin delegation:** An Installation admin sets the Namespace GitHub App Client and per-repository ceilings via either the registry file or Console approvals from [GitHub App discovery](20261203-github-app-discovery.md). Delegation alone grants nothing; OCC rechecks it at deployment. Revocation blocks new use and withdraws until retirement is verified.
- **Member workflow:** A non-admin with Agent edit/deploy permissions selects repositories and **Read-only** or **Contributor** (default where allowed), plus optional collaborator capabilities (**issue triage/close**, **PR review/approve**, and gated **PR merge**). The editor shows effective capabilities and denials.
- **Admission and Source reuse:** Building on exact-set Source reuse ([#7649](https://github.com/openclaw/openclaw-enterprise/pull/7649)) and v1 token narrowing ([#7648](https://github.com/openclaw/openclaw-enterprise/pull/7648)), OCC verifies grants, ceilings, provider identity, and Source scope, narrows permissions to effective REST grants, pins the Template version on the saved binding, and reuses or creates an exact-scope Source without blanket Client/Source rights or cross-Agent authority sharing. Serving revisions keep existing renewal until redeploy; Worker rechecks authority before activation and renewal.

### Built-in GitHub Connection Template routes

Native Git and REST flow directly from Workload through Sandbox and Proxy via `gh api` or HTTPS. Template routes support both `/repos/{owner}/{repo}` and GitHub's immutable numeric `/repositories/{id}` prefix (used in [#8092](https://github.com/openclaw/openclaw-enterprise/pull/8092) to prevent slug-reuse swaps). Paths below are relative to that prefix:

| Task                        | GitHub REST operation                                                                                                                                | Minimum effective access                                                                                  |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Metadata                    | Existing `GET /repos/{o}/{r}` (or `/repositories/{id}`)                                                                                              | Selected grant (public baseline)                                                                          |
| Read issue                  | `GET /issues/{n}`                                                                                                                                    | Read-only + `issues:read`                                                                                 |
| Create issue                | `POST /issues`                                                                                                                                       | Contributor + `issues:write` across token's repo set                                                      |
| Edit / close / triage issue | `PATCH /issues/{n}`, `POST`/`DELETE /issues/{n}/labels`, `POST /issues/{n}/assignees`                                                                | Contributor + `issues:write` (collaborator triage/close)                                                  |
| Read / post comments        | `GET` or `POST /issues/{n}/comments`                                                                                                                 | Read-only to read, Contributor to post (shared with PRs)                                                  |
| Open / read PR              | Existing `POST /pulls` ([#7783](https://github.com/openclaw/openclaw-enterprise/pull/7783)), `GET /pulls/{n}`                                        | Read-only + `pull_requests:read` (`POST`: Contributor + `write` + full Source read coverage)              |
| Edit / close / update PR    | `PATCH /pulls/{n}`, `PUT /pulls/{n}/update-branch`, `POST`/`DELETE /pulls/{n}/requested_reviewers`                                                   | Contributor + `pull_requests:write` (`update-branch` also needs `contents:write`)                         |
| PR review / approve         | `POST /pulls/{n}/reviews`, `POST /pulls/{n}/reviews/{review_id}/events`, `POST /pulls/{n}/comments`, `POST /pulls/{n}/comments/{comment_id}/replies` | Contributor + `pull_requests:write` + review opt-in (or collaborator tier)                                |
| Merge PR                    | `PUT /pulls/{n}/merge`                                                                                                                               | Explicit `merge` opt-in + `pull_requests:write` + `contents:write` (off by default for basic Contributor) |
| CI runs / checks            | `GET /actions/runs`, `/commits/{sha}/check-runs`, `/commits/{sha}/status`                                                                            | Read-only + Actions/Checks/Statuses read (`302` logs stay in G3)                                          |

Safety invariants:

- **Shared routes, `HEAD`, and typed segments:** Equate `HEAD` with `GET` where the backend does. Because `/issues/{n}` and `/issues/{n}/comments` span issues and PRs, display them together and withhold shared routes if either resource is denied. Never grant recursive `/*` subtrees for `{n}`, `{review_id}`, `{comment_id}`, or `{sha}`.
- **Collaborator review and merge gating:** All collaborator write, review, and merge routes above are pure typed REST (no GraphQL). Basic Contributor Agents do **not** receive `PUT .../pulls/{n}/merge` by default; merging requires Namespace ceiling allowance and explicit Agent opt-in (collaborator tier or `apiLimits` grant). OCC enforces exact method/path admission while GitHub branch protection, rulesets, self-approval blocks, and required-review rules remain the branch-level guard.
- **Issue creation:** Contributor includes GitHub's [full create operation](https://docs.github.com/en/rest/issues/issues#create-an-issue) without JSON body filtering; GitHub enforces field permissions (labels, assignees, milestones, parent links). Admit only when token repository IDs are verified and the Agent has effective `issues:write` on every one (including modifiable parent repos). Honor Namespace limits and Agent opt-outs; if unknown or mixed, omit only issue creation, show why, and recheck on renewal. No auto token splitting, new toggle, or body proxy.
- **PR creation:** Keep the full-Source read coverage check for `POST /pulls` (`head` repository).
- **ID pinning & fail-closed checks:** Bind verified installation, owner, and numeric repository ID—compiling `/repositories/{id}/...` where supported—so slug reuse cannot swap repos and same-ID transfers re-verify authority. Verify mixed-grant scope, omit unsupported optional routes at deploy, refuse activation/renewal if protections drop, and withdraw without disrupting peers.

## How the architecture works

Native Git and REST never traverse OCC or the prototype. Solid arrows show implemented native paths; dashed arrows show proposed admission, Template routes, and the optional prototype.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    fontSize: 14px
    primaryTextColor: "#344054"
    lineColor: "#8B949E"
  flowchart:
    curve: linear
    nodeSpacing: 24
    rankSpacing: 28
    padding: 12
---
flowchart TB
  User["<b>Agent editor</b><br/>Repository grants"] -.->|save and deploy| OCC["<b>OCC admission</b><br/>Git + GitHub Template"]
  OCC -.->|freeze policy| Runtime["<b>Sandbox and Proxy</b><br/>Enforce and inject"]
  Agent["<b>Coding Agent</b><br/>Git and managed gh"] -->|Git and native REST| Runtime
  Runtime -->|verified TLS| GitHub["<b>GitHub</b><br/>Granted repository"]
  Agent -.->|review or log tool| Prototype["<b>Optional prototype</b><br/>Sidecar or MCP gate"]
  Prototype -.->|fixed GraphQL or 302 fetch| GitHub
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#344054,stroke-width:1px,stroke-dasharray:4 4
  classDef native fill:#E7F4F2,stroke:#648A83,color:#344054,stroke-width:1px
  class User,OCC,Prototype pending
  class Runtime,Agent,GitHub native
```

### Runtime comparison: OpenShell vs Strands Box vs sidecar

For `subject: "agent"`, both [Sandbox and Credential Proxy Drivers](../../docs/reference/drivers/credential-proxy.md) must support Agent grants and bind requests to the authorized revision's execution (a dedicated Sandbox/Pod can provide that identity if isolated from other executions; executable identity is not required). Existing binary-scoped rules and saved revisions retain their scope.

Use HTTPS from Agent to proxy and verify GitHub’s certificate upstream, enforcing repository, host, method, path, and query. OpenShell v0.1.11 also relays plaintext inside port-443 CONNECT (documented limitation; [OpenShell #6138](https://github.com/ai-openshell/openshell/pull/6138) proposes dual-hop TLS).

| Capability        | OpenShell `v0.1.11` (native)                                                                                                                                   | Strands Box `v0.3.3` (native)                                                                                                             | Optional sidecar / MCP prototype                          |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| **Subject**       | Current Driver requires binary grants and matches executable ancestry.                                                                                         | Agent grants (`subject: "agent"`) for supported operations.                                                                               | Authenticate the caller's Agent execution and revision.   |
| **Transport**     | `tls: auto` accepts HTTPS and plaintext on port 443.                                                                                                           | `context.input.intercepted` is required. Verify the transport on each hop independently.                                                  | Owns GitHub TLS; local hop still needs caller auth.       |
| **Path `{n}`**    | Segment-aware `/` globs allow enumerated `[1-9][0-9]*` `{n}` rules; exact paths enforced ([#7783](https://github.com/openclaw/openclaw-enterprise/pull/7783)). | Exact paths work; Cedar `like` `*` crosses `/` and lacks `[0-9]`/regex, so even depth/`//`/`%2F` negations admit non-numeric siblings.    | Code validates exact repository, PR, SHA, and thread IDs. |
| **Query params**  | Per-key matchers (`?service=git-upload-pack` vs `git-receive-pack`).                                                                                           | `l7.rs` strips `?query` before Cedar; cannot narrow `/info/refs` or list filters.                                                         | Code checks allowed query parameters directly.            |
| **Custody**       | Gateway/Workspace Providers rotate in place ([#7869](https://github.com/openclaw/openclaw-enterprise/pull/7869)); path-keyed (no method split).                | Non-overlapping `[egress.*]` prefixes (no method split or mid-path `*`); `credsd://` caches until `expires_at`, so Pod Stop ends mid-TTL. | Holds or fetches short-lived token; adds custody surface. |
| **GraphQL & 302** | AST checks operation/root fields only; blind to global IDs/variables.                                                                                          | Sees `body_bytes` only; cannot strip credentials across 302 redirects.                                                                    | Pinned GraphQL + ID ownership check; tokenless 302s.      |

### Strands Box native readiness and upstream asks

On `main`, the grouped Box Driver ([#7980](https://github.com/openclaw/openclaw-enterprise/pull/7980)) uses `subject: "agent"` for Git (`github.com:443`) without `api.github.com:443` ([#7973](https://github.com/openclaw/openclaw-enterprise/pull/7973)), adds metadata reads and eligible `POST /pulls` when configured, delivers direct API Sources ([#7767](https://github.com/openclaw/openclaw-enterprise/pull/7767)–[#7861](https://github.com/openclaw/openclaw-enterprise/pull/7861)), and scopes withdrawal chat-blocking to model Sources ([#7749](https://github.com/openclaw/openclaw-enterprise/pull/7749)). Stock Box `v0.3.3` matches literal Cedar routes and injects by prefix; additional routes still need OCC admission, a compatible Source, and qualification. Upstream Box asks:

1. **Typed `path` matching and normalization (P0):** Cedar `like` `*` crosses `/` and `l7.rs` preserves `//`/`%2F`; without `[0-9]`/regex, `/issues/*` and `/pulls/*` admit siblings (`/issues/comments`, `/pulls/comments`). With collaborator routes, typed single-segment matching (`{id:uint}` for `{n}`, `{review_id}`, `{comment_id}`), `//` collapse, and `%2F`/`%5C` rejection are critical so granting `PATCH /pulls/{n}` or `POST /pulls/{n}/reviews` never accidentally admits `PUT /pulls/{n}/merge`.
2. **Immediate revocation / uncached `credsd://` (P0):** `vault.rs:90-96` caches `credsd://` tokens until `expires_at` and swallows `REAUTH_REQUIRED`/`CREDENTIAL_NOT_FOUND` on early refresh, forcing Pod Stop. Add opt-in `cache = "none"` on `[egress.<name>.secret]` (per-request `credential/get`, fail closed `403`) plus immediate eviction on terminal `credsd` errors.
3. **Query parameters in Cedar (P0):** `l7.rs` drops `?query` before `NetworkRequestInput`; expose canonical query params to separate `git-upload-pack` from `git-receive-pack` on `/info/refs` and constrain list filters.
4. **Method- and segment-scoped `[egress.*]` destinations (P1):** `DestinationPattern` lacks method scoping and treats mid-path `*` literally; add optional `methods` and single-segment mid-path `*` so disjoint read, edit, review, and merge methods under `/issues/{n}` and `/pulls/{n}/...` coexist cleanly.
5. **Header predicates in Cedar (P2):** Expose allowlisted headers (`Accept`, `Content-Type`) on `http:request` to constrain media-type transforms.

### Why GraphQL stays separate and the sidecar trade-off

REST encodes repository, resource, and mutability in method and path. `POST /graphql` multiplexes reads, mutations, variables, and opaque node IDs (`pullRequestId`, `threadId`) in JSON bodies; OpenShell checks only root fields and Box sees only `body_bytes`, so neither verifies which repo owns a `threadId`.

Routing routine Git/REST through a sidecar adds latency, failure coupling, and token custody. An optional sidecar pays off only for two gaps:

- **Fixed GraphQL review threads (`AC-4`):** Pins list, reply, and resolve operations and verifies `repository -> PR -> thread` ownership against the Agent grant. Authenticated MCP (`protocol = "mcp"`) lets OpenShell and Box enforce per-tool policy natively.
- **Redirected CI job logs (`AC-5`):** Finds the failed job from PR head, validates `302` storage redirects, omits GitHub credentials on storage fetches, strips signed URLs, and returns bounded text (reusing [native download work](https://github.com/openclaw/openclaw-enterprise/pull/7301)).

Prototype failure must leave native Git/REST working; promotion requires real caller auth, binding checks, and TokenService custody proof.

## Interface changes

### APIs

Store optional per-repository `apiLimits` (including collaborator opt-ins for PR review and `merge`, with `merge` off by default) on `agent.repositoryAccess.repositories[]` (keeping Sandbox policy containment-only rather than extending `repositoryNetworkPolicy`), reuse Agent create/update/deploy endpoints, surface effective operations and denials in readback, and pin the Template version on saved bindings. Prototype adds no public API.

### IAM

Add Namespace Admin delegation for Clients and repository ceilings; authorize exact Source creation via delegation without general Client/Source rights.

### Database entities

Store Namespace delegations, pinned Template version, and effective operations on revisions while keeping prior revisions unchanged.

### Driver contracts

No public Repo Driver API. Keep compilation and admission internal to OCC; propose Sandbox, Proxy, or TokenService contract changes separately.

## Simplifications

One Repository selection and compatible Source back Git and scoped REST via the Template without public Repo Driver expansion, legacy cleanup, or putting GraphQL/redirects into proxy contracts.

## Acceptance Criteria

- **AC-1 (G1):** Using real OCC API, IAM, Worker, and PostgreSQL, Admin delegates once; a member deploys two Agents on one installation. Verify effective access, denials, exact Source reuse/creation, preserved old renewal, and denied blanket rights.
- **AC-2 (G2):** On each qualified OpenShell and Box runtime, give a deployed Agent a private issue URL. Verify issue/comment read, push, PR open/read, comment back, and a second issue without redeploying; for a collaborator-enabled Agent, also verify issue triage/close (`PATCH`, labels/assignees), PR edit/review/approval, and opt-in `PUT .../pulls/{n}/merge` (under GitHub branch rules); verify all state at GitHub.
- **AC-3 (G2):** Verify the Agent boundary and limits:
  - Read the same private PR via `gh` and an independent HTTPS client in the granted Agent; neither can read the credential.
  - Deny the request from an ungranted Agent, an ungranted revision, or an unidentified caller (even with `gh`); denied calls never reach origin.
  - On live GitHub, create/read an issue on B with a B-only token; attempt a parent in C (same installation, outside token) and verify no link forms.
  - With one token and `issues:write` on A and B, verify creation on both. Narrow A to `issues:read` (keeping Contributor Git); on redeploy neither POST works through that token while other eligible routes and renewal preserve limits.
  - Exercise `Read-only` vs `Contributor` vs collaborator opt-ins (verifying basic Contributor is denied `PUT .../pulls/{n}/merge`, and `PATCH .../pulls/{n}` or `POST .../pulls/{n}/reviews` never admits `merge`), ungranted repos, mixed scope, `parent_issue_id`, slug reuse (`/repositories/{id}`), same-ID transfer, and wrong method/path/query. Verify renewal, revoked scope, lost protection, and peer survival on withdrawal.
  - Verify a denied request never reaches origin (including redirects/retries) even if the gateway injects headers pre-decision, keeping credentials out of workload, errors, and logs.
  - Verify dual-hop TLS; record plaintext behavior with synthetic credentials and require rejection before advertising TLS-only policy.
- **AC-4 (G3):** In an isolated prototype with authenticated caller and real provider checks, list, reply to, and resolve a review thread; reject arbitrary GraphQL, foreign IDs, and unauthenticated callers while keeping native work usable on prototype failure.
- **AC-5 (G3):** From a failing private PR check, identify the tested commit and failing assertion; deny other repositories, strip GitHub credentials from storage fetches, and omit signed URLs from diagnostics.

## Delivery and verification

Deliver delegation and native REST first. Align the caller and transport checks in [#7482](https://github.com/openclaw/openclaw-enterprise/pull/7482) with AC-3. Qualify OpenShell and Box independently of each other and the GraphQL/log prototype. AC-1–AC-5 remain unverified end to end.

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

Public Repo Drivers couple core contracts to provider endpoints; duplicate Plugins split setup; landed direct API Credential Sources (migration `0111`, `static`/`manual` OAuth Templates) serve generic disjoint REST routes but lack immutable repository ID pinning, Namespace ceilings, and short-lived per-repo GitHub App tokens; proxying native Git/REST through OCC or a sidecar adds custody and availability overhead for operations the native proxies can already handle.

## Unresolved questions

- **Runtime owners:** Which released Sandbox and Credential Proxy pairs enforce Agent identity and the request limits for each new operation? Which can also require TLS?
- **Prototype owners:** Which Pod caller-auth and custody model justifies promoting the GraphQL/redirect MCP prototype?

## References

- [Repository access and credentials](../../docs/reference/repository-credentials/access-levels.md)
- [Credential Sources](../../docs/reference/credential-sources.md)
- [OpenShell Sandbox Driver](../../docs/reference/drivers/openshell-sandbox.md)
- [Strands Box Driver](../../docs/reference/drivers/strands-box.md)
- [Steven's review of #7745](https://github.com/openclaw/openclaw-enterprise/pull/7745#issuecomment-7325136763)
- [GitHub Connection Template RFC #7482](https://github.com/openclaw/openclaw-enterprise/pull/7482)
