---
status: Proposed
implementation_status: Not implemented
author: freeqaz-openai
---

# Proposal: Sandbox-agnostic GitHub Actions download egress

- **ID:** RFC-20261201-github-actions-download-egress
- **Created:** 2026-12-01
- **Last updated:** 2026-12-03
- **RFC PR:** [#7301](https://github.com/openclaw/openclaw-enterprise/pull/7301)
- **Related:** [Implementation #7304](https://github.com/openclaw/openclaw-enterprise/pull/7304) · [Credential Design 1.0](20261124-credential-design-1-0/index.md) · [Strands Box](20261118-strands-box/index.md) · [Box managed Source](20261130-box-managed-source.md) · [Native GitHub PR publication](20261126-native-github-pr-publication.md) · [#7745](https://github.com/openclaw/openclaw-enterprise/pull/7745) · [#7482](https://github.com/openclaw/openclaw-enterprise/pull/7482) · [#7768](https://github.com/openclaw/openclaw-enterprise/pull/7768) · [#7413](https://github.com/openclaw/openclaw-enterprise/pull/7413) · [#7486](https://github.com/openclaw/openclaw-enterprise/pull/7486)

<a id="problem-and-decision"></a>

## Summary

The GitHub Repo Driver should declare a versioned `UncredentialedEgressBundle` for GitHub Actions downloads. OCC should admit it when the actual Source and Namespace repository scope grant effective `actions: read` (or `write`). Repository operations belong to every process in the authenticated dedicated Agent revision. Older executable-scoped grants remain frozen; the new scope may require persistence compatibility work. OpenShell should inspect grouped GET-only egress. The separate Stock Strands Box proposal retains its `public-https-443` default and `pinned-endpoints` opt-out.

## Motivation

A repository Agent needs both authenticated, repository-scoped Actions discovery on `api.github.com` and access to the uncredentialed download origins. Current main does not provide that complete Actions flow; adding download hosts alone is insufficient. GitHub authorizes the REST call and returns a `302` redirect to a short-lived signed URL on `results-receiver.actions.githubusercontent.com` or one of 140 Azure Blob Storage accounts (`productionresultssa{0..19,30..49,100..199}.blob.core.windows.net`) on TCP port 443. When `gh run view --log-failed` cannot match a job in the run archive, the CLI fetches the individual job log, often on a different storage host; consecutive runs also rotate across accounts.

An earlier draft appended an OpenShell-only L4 passthrough rule (`tls: skip`) onto [RFC-0023](0023-egress-proxy-credential-lifecycle/index.md). That design has three blockers on `main`:

1. **Retiring proxy path:** [#7413](https://github.com/openclaw/openclaw-enterprise/pull/7413) retires RFC-0023's legacy v5 `egressPlan` and protected exchange Drivers in favor of Credential Design 1.0 v8 `standalone` admission.
2. **Sandbox coupling:** Embedding `/usr/local/bin/gh` and OpenShell rules in the Repo Driver blocks Strands Box (`subject: "agent"`) and future Pod-backed targets ([#7486](https://github.com/openclaw/openclaw-enterprise/pull/7486)).
3. **Write-SAS exposure:** Uninspected `tls: skip` connections allow `PUT`/`POST`/`DELETE` writes if a workload obtains a write-capable Shared Access Signature (SAS) URL.

<a id="scope"></a>

## Goals

- Declare GitHub Actions storage hosts once in the Repo Driver as a versioned, subject-agnostic `UncredentialedEgressBundle` with zero hardcoded binary paths.
- Enforce L7 `GET`-only inspection without credential attachment on both OpenShell and Strands Box.
- Enable Actions downloads out of the box with **zero opt-in** on both OpenShell and Stock Strands Box when effective `actions: read` (or `write`) holds across Source and Namespace scope, while granting zero storage hosts to Git-only or PR-only Agents.
- Give all processes in the authenticated dedicated Agent revision the admitted repository operations, while preserving the exact scope of older executable-scoped grants. Extend persistence validation if the new policy needs mixed subjects.
- Default Stock Strands Box to `egressMode: "public-https-443"` (zero extra config on private-CIDR clusters) while retaining `"pinned-endpoints"` as an explicit static-IP hardening opt-out.

## Non-goals

- Owning `api.github.com` Actions read routes (`GET /repos/{owner}/{repo}/actions/...`), owned by the GitHub REST catalog ([#7482](https://github.com/openclaw/openclaw-enterprise/pull/7482), [#7745](https://github.com/openclaw/openclaw-enterprise/pull/7745), [#7768](https://github.com/openclaw/openclaw-enterprise/pull/7768)).
- Editing RFC-0023 files, legacy v5 `egressPlan`, or `openshell-codex-artifacts.ts`.
- Allowing Azure wildcards (`*.blob.core.windows.net`) or fetching `https://api.github.com/meta` at deploy time.

<a id="design"></a>

## Proposal

### Architecture

Dashed arrows show the proposed admission and Sandbox projection flow. The stored policy format may need compatibility changes.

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
    rankSpacing: 32
    padding: 12
---
flowchart LR
  Repo["<b>GitHub Repo Driver</b><br/>UncredentialedEgressBundle<br/>141 hosts · GET /**"]
  OCC["<b>OCC Admission</b><br/>Qualify & check disjoint<br/>Freeze in AgentRevision"]
  OS["<b>OpenShell</b><br/>Agent revision scope<br/>grouped GET-only rule"]
  Box["<b>Strands Box (Stock)</b><br/>subject: agent · Cedar GET<br/>default public-https-443"]
  Pod["<b>Pod Targets (#7486)</b><br/>subject: agent routes"]

  Repo -.->|"actions: read"| OCC
  OCC -.->|agent| OS
  OCC -.->|agent| Box
  OCC -.->|agent| Pod

  classDef config fill:#EEF4FB,stroke:#7A9CC6,color:#23395B,stroke-width:1px
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  classDef runtime fill:#EBF5F3,stroke:#6EA89E,color:#1F4E46,stroke-width:1px
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-width:1px,stroke-dasharray:4 4

  class Repo config
  class OCC gate
  class OS,Box runtime
  class Pod pending
  linkStyle default stroke:#8B949E,stroke-width:1px
```

### 1. Sandbox-agnostic `UncredentialedEgressBundle` (Option 1A)

The GitHub Repo Driver owns a versioned, immutable, subject-agnostic bundle derived from `domains.actions` in GitHub metadata at release time. The example specializes the generic `UncredentialedEgressBundle` for GitHub Actions downloads.

```ts
interface GitHubActionsDownloadBundle extends UncredentialedEgressBundle {
  readonly id: "github-actions-downloads-v1";
  readonly purpose: "repository:actions-downloads";
  readonly clientRole: "github-cli"; // Retained catalog identifier. The revision determines access.
  readonly requestPolicy: {
    readonly type: "http";
    readonly methods: readonly ["GET"];
    readonly path: "/**";
  };
  readonly destinations: readonly { readonly host: string; readonly port: 443 }[]; // 141 exact DNS hosts
}
```

The 141 exact destinations are `results-receiver.actions.githubusercontent.com` plus `productionresultssa{0..19,30..49,100..199}.blob.core.windows.net` on port 443. The Repo Driver embeds no binary paths such as `/usr/local/bin/gh`.

**OCC admission and immutability:**

- OCC admits repository operations for the authenticated dedicated Agent revision and projects the download bundle into the selected Sandbox Driver's Agent scope. Every process in that revision may use its admitted repository operations. Reject requests from another revision or with no attributable revision.
- [`validateDeploymentPolicy`](../../packages/contracts/src/deployment-policy.ts) enforces strict `(host, port, path)` disjointness between bundle matches and `injectionPolicies`, while the proxy enforces `rejectsStaleAndMisplacedPlaceholders: true`, preventing credentials or placeholders from attaching to storage requests.
- OCC freezes expanded matches in immutable `AgentRevision.credentialDeployment`. Running revisions never inherit host-list changes; future updates publish a new bundle ID (`-v2`) while keeping earlier revisions readable during recovery.
- **Persistence compatibility:** Existing validators ([`0101`](../../migrations/0101_agent_deployment_subjects.sql), [`0103`](../../migrations/0103_strands_box_agent_github_pr.sql)) reject mixed subjects. The new Agent-wide extension may need a compatible persisted representation or migration. Recovery, restart and renewal of an older executable-scoped revision must not widen its saved grant; only a newly admitted revision may receive Agent-wide scope.
- **Zero legacy dependency:** Admission does not touch RFC-0023 v5 `egressPlan` or [#7413](https://github.com/openclaw/openclaw-enterprise/pull/7413).

**Default-on authorization and admission-only opt-outs:**

- OCC attaches the bundle **automatically with zero opt-in on both OpenShell and Stock Strands Box** when **both** the GitHub App Source's verified permissions and the Namespace repository scope grant `actions: read` (or `write`) for admitted bindings. Private repositories require effective `actions: read` on the installation token before GitHub issues redirects.
- Operators can opt out on **new admissions only** via `policy.repositoryActionsDownloads: false` (OpenShell) or `allowActionsDownloads: false` on `kubernetes.stockLauncher.agentGrants[*]` (Stock Strands Box). Saved revisions retain their frozen download matches across Worker reconciliation, recovery, and token renewal while Source and Namespace `actions` permissions remain valid.
- Git-only and PR-only repository Agents without effective `actions: read` receive zero storage hosts.

### 2. Dual-Sandbox L7 `GET`-only projection

#### OpenShell (Agent revision scope)

OpenShell must compile the admitted repository operations for all processes in the authenticated dedicated Agent revision. It must group the 141 uncredentialed storage destinations into inspected L7 `GET /**` egress on port 443, explicitly deny `HEAD` if required by the Supervisor's GET matching behavior, and attach no credential binding. The exact policy representation must identify the dedicated revision without widening any other revision’s access.

Withdrawal is tied to the active repository binding. It removes the credentialed repository routes and the associated download rule before Provider detach. For a revision with multiple repositories, the existing repository-set withdrawal behavior applies ([repository network policy](20261119-repository-network-policy.md)).

Use HTTPS on both hops. Validate the intended GitHub origin and certificate before sending the authenticated request. Follow only approved HTTPS storage destinations, verify their certificates, and omit GitHub credentials. Stock OpenShell 0.1.11 does not enforce HTTPS for every client on inspected port 443. [OpenShell #6138](https://github.com/ai-openshell/openshell/pull/6138) tracks that limitation. Its release is not a prerequisite for implementing or testing the normal HTTPS flow.

#### Strands Box (`subject: "agent"`, S1 egress mode)

The separate Box proposal has [`compileStockRoutes`](../../apps/controller/src/drivers/sandbox/strands-box/config.ts) project the bundle to `subject: "agent"`, collapse uncredentialed storage routes sharing `(port, requests)` into one multi-host Cedar `net:connect` + `http:request` permit (`context.input.intercepted && context.input.method == "GET" && context.input.path like "/*"`), and emit **zero `[egress.*]` credential blocks** for Actions download hosts.

Because the [Strands Box Driver](../../apps/controller/src/drivers/sandbox/strands-box/driver.ts) resolves every configured endpoint serially via `dns.lookup()` into static `/32`/`/128` Kubernetes `NetworkPolicy` peers, dynamic 141-host Azure storage accounts would slow startup and fail on Azure VIP rotation. The Box proposal introduces `policy.network.egressMode: "public-https-443" | "pinned-endpoints"` and optional `policy.network.excludedCidrs`:

- **Default for Stock Strands Box (`kubernetes.stockLauncher` configured): `"public-https-443"`.** Actions downloads (and dynamic/CDN HTTPS hosts) work out of the box with **zero opt-in**. Kubernetes `NetworkPolicy` permits outbound TCP `443` to `0.0.0.0/0` and `::/0` minus built-in `ipBlock.except` exclusions:
  - **IPv4 built-in:** RFC1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), loopback (`127.0.0.0/8`), CGNAT (`100.64.0.0/10`), link-local / cloud metadata (`169.254.0.0/16`), and unspecified/documentation/benchmark/multicast/reserved (`0.0.0.0/8`, `192.0.0.0/24`, `192.0.2.0/24`, `192.88.99.0/24`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`, `224.0.0.0/4`, `240.0.0.0/4`).
  - **IPv6 built-in:** loopback (`::1/128`), unspecified (`::/128`), ULA (`fc00::/7`), link-local (`fe80::/10`), multicast (`ff00::/8`), NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`), IPv4-mapped (`::ffff:0:0/96`), discard-only (`100::/64`), and documentation (`2001:db8::/32`).
  - **Optional `policy.network.excludedCidrs`:** Standard private-CIDR clusters need zero extra config. Clusters with public or non-RFC1918 Pod, Service, or Node CIDRs supply `excludedCidrs` to append them to `ipBlock.except`.
  - Box 0.3.3's in-pod Rust gateway and Cedar `policy.dw` enforce exact hostnames, intercepted HTTPS, and `GET`-only methods. Withdrawal blocks new chats immediately and retires the Pod on Stop ([RFC-20261130](20261130-box-managed-source.md)).
- **Hardening opt-out (`"pinned-endpoints"`):** Operators wanting strict static-IP Kubernetes L4 pinning set `policy.network.egressMode: "pinned-endpoints"`, which retains `/32`/`/128` pinning for static hosts (`api.openai.com`, `github.com`, `api.github.com`), **rejects** `excludedCidrs`, and disables Actions download routes on Box.
- **Non-stock receiver Box (without `kubernetes.stockLauncher`):** Keeps `"pinned-endpoints"` as its default because it lacks intercepted L7 Cedar HTTP policy.
- **Upgrade behavior for existing Stock Box deployments:** Existing Stock Box deployments that omit `egressMode` move from static `/32`/`/128` Kubernetes `NetworkPolicy` peers to `"public-https-443"` (with built-in private/metadata/IPv6 exclusions) on upgrade. Add `policy.network.excludedCidrs` on clusters with public or non-RFC1918 Pod/Service/Node ranges, or explicitly set `policy.network.egressMode: "pinned-endpoints"` before upgrading to keep static `/32` rules.

#### Future Pod-backed targets ([#7486](https://github.com/openclaw/openclaw-enterprise/pull/7486))

Pod-backed targets with a standalone Credential Proxy consume the same `DeploymentPolicy.networkAccessPolicy.allowed` `subject: "agent"` HTTP routes without Repo Driver changes.

### 3. Security boundary and tradeoffs

- **Write-SAS risk:** Inspected L7 policy must deny `PUT`, `POST`, `PATCH`, and `DELETE` (plus `HEAD` on OpenShell and non-`GET` on Box) across all 141 storage hosts.
- **Authorization and tenant isolation:** Authenticated discovery must enforce the actual Source permissions and selected repository scope for the requesting Agent revision. Another repository or tenant must not receive the credential or admitted routes.
- **No credential attachment:** Bundle hosts stay disjoint from `injectionPolicies`; storage redirects carry no GitHub `Authorization` header, and signed URLs must stay out of controller diagnostics and logs.
- **Strands Box L4/L7 defense-in-depth tradeoff:** Under default `"public-https-443"`, Box's in-pod Cedar L7 proxy (inside Box's isolated namespaces) is primary domain and HTTP-method enforcement; Kubernetes L4 blocks all non-443 ports plus internal, private, metadata, NAT64/mapped-IPv4, reserved, and operator `excludedCidrs`, rather than pinning per-host public `/32` IPs. Operators requiring strict static-IP L4 containment can opt out via `policy.network.egressMode: "pinned-endpoints"` (disabling dynamic Actions download routes on Box).
- **Residual read-only SAS properties:** Because GitHub authenticates storage downloads via bearer SAS query parameters on shared Azure accounts, an Agent that obtains a read-only signed URL for another repository can `GET` that blob, and an already-issued SAS URL remains valid at Azure until its short upstream expiry after withdrawal (though withdrawal stops new `api.github.com` redirects, removes OpenShell's rule, and retires Box on Stop). Effective `actions: read` across Source and Namespace scope plus admission opt-outs bound this exposure.

### 4. Relationship to related proposals

For the first failed-job workflow, `gh api` uses the verified repository ID. Under `/repositories/{id}/actions`, list `runs` for the PR head SHA, list `runs/{run_id}/jobs`, and read `jobs/{job_id}/logs`. Check the returned repository, SHA, run and attempt before showing a bounded excerpt. Report a tested merge commit separately when known. These checks select a relevant result within the repository grant. They do not restrict that grant to one commit.

The REST catalog must admit authenticated `GET` requests for the selected repository before either command can download files. Under `/repos/{owner}/{repo}/actions`, `gh run view --log-failed` reads the run (`?exclude_pull_requests=true`), its workflow, and the run’s jobs (`?per_page=100`, following pagination). It then requests the run logs and, if needed, individual job logs. `gh run download --name` lists the run’s artifacts and requests the selected artifact’s ZIP. The redirected storage requests carry no GitHub credential.

- **GitHub REST catalog ([#7482](https://github.com/openclaw/openclaw-enterprise/pull/7482), [#7745](https://github.com/openclaw/openclaw-enterprise/pull/7745), [#7768](https://github.com/openclaw/openclaw-enterprise/pull/7768)):** Owns authenticated `api.github.com` Actions read routes (`GET /repos/{owner}/{repo}/actions/...`). This RFC proposes the uncredentialed download-egress design. Current public [#7304](https://github.com/openclaw/openclaw-enterprise/pull/7304) still uses a `gh` binary subject and does not supply an Actions-capable effective Source on main. Its broader Box and artifact proposal remains with its author.
- **Legacy proxy removal ([#7413](https://github.com/openclaw/openclaw-enterprise/pull/7413)):** Zero dependency on RFC-0023's retiring `egressPlan`.

## Interface changes

### APIs

No changes. Existing deploy, revision, and withdrawal endpoints reuse immutable `credentialDeployment`.

### IAM

No changes. Reuses `agent:operate`, `credential_source:operate`, and Source + Namespace `actions: read` checks.

### Database entities

The Agent-wide extension may require a migration or compatibility change because existing validators reject mixed subjects. Restart, recovery and renewal preserve the exact executable scope of each older grant.

### Driver contracts

- **Repo Driver ([`repo/index.ts`](../../packages/contracts/src/drivers/repo/index.ts), [`github/policy.ts`](../../apps/controller/src/drivers/repo/github/policy.ts)):** Optional `UncredentialedEgressBundle` emission (`github-actions-downloads-v1`).
- **Sandbox Driver ([`deployment-policy.ts`](../../packages/contracts/src/deployment-policy.ts)):** Project admitted repository operations to the authenticated dedicated Agent revision and report dynamic multi-host bundle support.
- **OpenShell:** Group 141 inspected `GET /**` routes in Agent revision scope and tie them to repository binding lifetime; add admission-only `policy.repositoryActionsDownloads?: boolean` (default `true`).
- **Strands Box ([`strands-box/driver.ts`](../../apps/controller/src/drivers/sandbox/strands-box/driver.ts)):** Add `policy.network.egressMode?: "public-https-443" | "pinned-endpoints"` (default `"public-https-443"` with `kubernetes.stockLauncher`, `"pinned-endpoints"` without), optional `policy.network.excludedCidrs?: readonly string[]` (rejected under `"pinned-endpoints"`), and admission-only `allowActionsDownloads?: boolean` (default `true`) on `agentGrants[*]`.

## Acceptance Criteria

- **AC-1 — Admission and scope:** With effective `actions: read` (or `write`) across the actual GitHub App Source and Namespace repository scope, admit authenticated Actions reads for the selected repository and the versioned 141-host, port-443, uncredentialed `GET /**` bundle. A second process in the same dedicated Agent revision must have the same admitted repository operations as `gh`. Deny an ungranted repository, another tenant, unrelated hosts and non-GET storage requests. Git-only and PR-only Agents receive no storage hosts. Admission opt-outs apply only to new revisions.
- **AC-2 — Installed HTTPS flow and withdrawal:** In an isolated Agent, start from the intended PR head and use `gh api` to find its failed run, attempt and job in the selected repository. Read a bounded excerpt of the actual failure. A known job ID qualifies only the download step. Check both HTTPS origins, credential-free storage, absence of signed URLs in output and diagnostics, and removal of the associated routes on withdrawal. Check `gh run view --log-failed` and archive fallback separately when their additional API routes are available.
- **AC-3 — Strands Box proposal:** Verify the proposed Stock Box default and opt-out, exact L7 GET-only destinations, CIDR exclusions, credential-free redirects and withdrawal on the selected Box runtime. Report artifact download coverage separately.
- **AC-4 — Frozen revisions and compatibility:** Prove that restart, recovery, renewal and configuration changes do not widen an older executable-scoped grant. A newly admitted revision may receive the Agent-wide extension only after persistence accepts its actual subject combination. Test both historical stored grants and the new representation through the real persistence and recovery path.

## Delivery and verification

This proposal defines the storage hop. Authenticated Actions discovery and issuance must also be available before a deployed Agent can read a failed log. [#7304 at 52976000](https://github.com/openclaw/openclaw-enterprise/commit/52976000b6cd70afc813b2ef714da35d61c59a61) still projects the OpenShell download rule for `gh`. Qualify the revision-wide grant and the complete HTTPS flow on their actual implementation.

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

- **Default `"pinned-endpoints"` on Stock Box:** Rejected because it breaks Actions downloads out of the box on Stock Box and requires static IP pinning that fails on Azure VIP rotation. Defaulting Stock Box to `"public-https-443"` with built-in private/metadata exclusions matches OpenShell out of the box while retaining `"pinned-endpoints"` as an explicit hardening opt-out.
- **L4 `tls: skip` passthrough (earlier draft):** Rejected because it permits write-capable SAS URLs and depends on retiring RFC-0023 hooks.
- **Wildcard `*.blob.core.windows.net`:** Rejected because it opens egress to arbitrary third-party Azure storage accounts.

## References

- [GitHub job-log download API](https://docs.github.com/en/rest/actions/workflow-jobs#download-job-logs-for-a-workflow-run) · [GitHub Meta API (`domains.actions`)](https://api.github.com/meta)
- [Deployment policy (`deployment-policy.ts`)](../../packages/contracts/src/deployment-policy.ts) · [OCC admission (`agent-deployment-admission.ts`)](../../packages/occ/src/agent-deployment-admission.ts)
- [OpenShell staged policy (`openshell/staged-credential-policy.ts`)](../../apps/controller/src/drivers/sandbox/openshell/staged-credential-policy.ts) · [Strands Box (`strands-box/config.ts`)](../../apps/controller/src/drivers/sandbox/strands-box/config.ts)
