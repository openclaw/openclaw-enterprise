---
status: Proposed
implementation_status: Partially implemented
author: freeqaz-openai
---

# Proposal: Per-Agent repository network policy

- **ID:** RFC-20261119-repository-network-policy
- **Created:** 2026-11-19
- **Last updated:** 2026-12-06
- **RFC PR:** [#6531](https://github.com/openclaw/openclaw-enterprise/pull/6531), originally submitted under RFC-0017.
- **Related:** [Agent egress](0017-agent-egress-0x/index.md), [Driver configuration](0022-driver-configuration-contributions.md), [repository credentials](../../docs/reference/repository-credentials.md).

<a id="problem-and-decision"></a>

## Summary

OpenClaw Enterprise (OCE) installs per-Agent repository grants at deployment and renews the credential. OpenShell checks each native request. GitHub applies the credential’s permissions.

Native GitHub App delivery supports pull requests (PRs). [REST Write grants](#planned-rest-write-grants) now include issue creation where permitted.

## Motivation

A host grant cannot distinguish A, B and C. OpenShell combines matching allows, so adding narrower rules leaves the [installation Provider’s](https://github.com/openclaw/openclaw-enterprise/blob/67865414220f9d67820f165fe932fe23df025322/apps/controller/src/drivers/egress-proxy/openshell-prepared-git-provider.ts) wildcard routes effective. An endpointless Provider leaves network access to the Sandbox policy.

<a id="scope"></a>

## Goals

- **G1. Enforce Git grants for all admitted clients through native OpenShell rules.** A push to A or a request to C stops before the origin receives HTTP; allowed Git operations work without a per-request OCE authorization callback.
- **G2. Bind access to the deployed Agent revision.** An Admin can withdraw grants and verify retirement of the old Sandbox without affecting a peer.
- **G3. Support issue reads, PR reads and PR creation through REST.** Metadata and Contents alone grant no API access.

## Non-goals

Grants cover inspected HTTPS. Preserve [existing profiles](../../docs/reference/repository-credentials/access-levels.md), including ref, draft, standing approval and installation restrictions.

<a id="design"></a>

## Proposal

### Architecture

Native delivery binds one saved policy version to one Agent revision. Dashed arrows show deployment steps.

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
    nodeSpacing: 28
    rankSpacing: 32
    padding: 14
---
flowchart TB
  Admin["<b>Admin</b><br/>A read, B write"]
  Repo["<b>Repo Driver</b><br/>Delegated repositories"]
  OCC["<b>Control plane</b><br/>Admitted Agent revision"]
  Worker["<b>Worker and Compute</b><br/>Sandbox placement"]
  Driver["<b>Sandbox Driver</b><br/>Compile and verify rules"]
  Shell["<b>OpenShell</b><br/>Active policy generation"]
  Admin -.->|save and deploy| OCC
  Repo -.->|approve grants| OCC
  OCC -.->|freeze grants| Worker
  Worker -.->|prepare revision| Driver
  Proxy["<b>Credential Proxy</b><br/>Provision and rotate credential"]
  Proxy -.->|attach endpointless Provider| Shell
  Driver -.->|install rules and bindings| Shell
  Shell -.->|report loaded policy| Driver
  classDef actor fill:#F1EEF5,stroke:#A091AD,color:#3A3243,stroke-width:1px
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  classDef state fill:#EAF0F6,stroke:#879FB7,color:#344054,stroke-width:1px
  class Admin actor
  class Repo,Worker,Driver gate
  class OCC,Shell state
  linkStyle default stroke:#8B949E,stroke-width:1px
```

1. **Save.** Save the first list before the first deployment. OpenClaw Control Plane (OCC) checks each save, including Driver support for a first `[]`. The Repo Driver intersects the Installation ceiling with [Namespace registrations](../../apps/controller/src/drivers/repo/github/access/registry.ts) and selected bindings. Read requires Contents read or write. Write requires Contents write without narrower ref restrictions. Absence retains legacy delivery. An Agent previously deployed without a list needs a new Agent ID to opt in.
2. **Deploy.** OCC rechecks authority and freezes grants, source and delivery. The Worker rechecks the actor and Drivers. Native delivery requires `nativeGit: "v1"` on every binding and a [qualified dedicated Codex placement](../../docs/reference/sandbox-policies.md#repository-network-policy). Refuse launch for `[]`. Keep sources requiring online authorization off this path.
3. **Withdraw.** A downgrade completes only after every Sandbox with the old grant retires. Allow withdrawal even after Driver support is lost. If redeployment fails, Stop and verify retirement. Retire affected Sandboxes before workspace reuse or repository rename, transfer, deletion or path reuse.

### Request lifecycle

The Credential Proxy attaches a Provider whose profile has `endpoints: []`. The Sandbox Driver writes each inspected repository endpoint and sets [`credential_binding.provider`](https://github.com/ai-openshell/openshell/blob/ce58cf8e9b953281352d98a637e41616295b1318/docs/how-it-works/providers/profiles.mdx#understand-static-credential-endpoint-binding) to that attached instance. Scope the endpoint selector to the repository path and set enforcement to `ENFORCE`. Its rules constrain methods and Git service queries. Read back the complete effective policy and bindings, including sibling Providers. Rotation must preserve zero Provider endpoints and the exact Sandbox grants.

After deployment, Git clients use the following path.

```mermaid
sequenceDiagram
  participant Client as Agent client
  participant Shell as OpenShell
  participant Origin as GitHub
  Client->>Shell: Request over inspected HTTPS
  alt Route outside the active grant
    Shell-->>Client: Denied before forwarding
  else Route allowed
    Shell->>Shell: Inject managed credential
    Shell->>Origin: Authenticated request
    Origin-->>Shell: Result
    Shell-->>Client: Result
  end
```

**Git.** For every process in the Sandbox (`/**`) on `github.com`, Read allows GET `/{owner}/{repo}.git/info/refs?service=git-upload-pack` and POST `/{owner}/{repo}.git/git-upload-pack`. Write adds the corresponding `git-receive-pack` requests without requiring an assigned branch. Reject mixed services. Normalization and redirects must preserve the grant boundary. The [stock matcher](https://github.com/ai-openshell/openshell/blob/ce58cf8e9b953281352d98a637e41616295b1318/crates/openshell-supervisor-network/data/sandbox-policy.rego#L761-L817) accepts HEAD for GET, repeated identical service values and extra keys. Check their effects under AC-3. A revision admitted earlier with named Git executables keeps them until a new revision replaces it.

### What can the Agent do on GitHub?

**Native GitHub App.** Repositories sharing an App token [require identical permission maps](../../apps/controller/src/drivers/repo/github/access/registry.ts). Here GitHub and the Namespace allow Contents, Issues and Pull requests write on A and B. C is unbound.

| Agent action                          | A (read) | B (write) | C (no grant) |
| ------------------------------------- | -------- | --------- | ------------ |
| Clone or fetch code                   | Yes      | Yes       | No           |
| List issues or read one issue         | Yes      | Yes       | No           |
| Create an issue                       | No       | Yes       | No           |
| List PRs or read one PR               | Yes      | Yes       | No           |
| Push a branch                         | No       | Yes       | No           |
| Open a PR (draft or ready for review) | No       | Yes       | No           |

With only Issues read, B can still push and open PRs, but cannot create issues.

**If C is bound without a saved grant, the Agent cannot open a PR anywhere.** Permitted Git operations and REST reads continue. To restore PR creation on B, unbind C or grant it Read if needed, then redeploy. An upgraded Worker refuses renewal for a Sandbox that still allows forbidden PR creation. Its token expires within an hour. Redeploy to restore access.

**Earlier REST support.** [#7118](https://github.com/openclaw/openclaw-enterprise/pull/7118) required `scopedRest: "v1"` and excluded issue creation. [#6864](https://github.com/openclaw/openclaw-enterprise/pull/6864) removed that setting and added the issue POST.

The [registration and GitHub App](https://github.com/openclaw/openclaw-enterprise/blob/a0d583bb7bdb4c2dd5ae43897926c037acfbf0be/docs/reference/repository-credentials/access-levels.md#native-git-delivery) must allow `issues` for issue reads and `pull_requests` for PR reads. PR creation requires `pull_requests: write` and Write on the target. Under `/repos/{owner}/{repo}`, the [rules](../../apps/controller/src/drivers/sandbox/openshell/git-network-policy.ts) allow GET on `/issues`, `/pulls` and their numbered detail paths, plus eligible POSTs to either collection. Issue reads can return PRs. PR updates, merges and GraphQL remain unavailable.

**What creation permits.** The rule checks the destination of [PR creation](https://docs.github.com/en/rest/pulls/pulls#create-a-pull-request). It leaves query parameters and JSON fields unrestricted.

- A readable fork (`head` or `head_repo`) can expose commits through B’s PR ref and diff. PR creation therefore requires grants on all bound repositories.
- A PR can convert an issue in B (`issue`). Keep `pull_requests` at `read` to prevent this.

The [bundled Codex skill](https://github.com/openclaw/openclaw-enterprise/pull/6658) teaches `gh api` and grants no access. Use `--input` for writes and verify the remote result before retrying.

<a id="planned-rest-write-grants"></a>

### REST Write grants

**One permission model.** [Issue creation with repository Write access](20261123-repository-issue-creation.md) removes `scopedRest`. For native App delivery, derive routes from the approved Namespace permissions and saved Agent grant. Metadata and Contents alone keep Git-only access. Existing agents with broader permissions can gain eligible routes on their next deployment. There is no separate REST version or Agent upgrade approval.

**Issue creation.** Issues write plus saved Write allows the [full issue POST](https://docs.github.com/en/rest/issues/issues#create-an-issue). [API limits](20261123-repository-issue-creation.md#optional-api-restrictions) narrow direct requests for every Agent using a Namespace registration or for one Agent on its saved grant. Set `apiLimits.issues` to `read` to turn off issue creation. Other bindings do not veto issue creation. The existing PR safeguard still applies. Eligible PRs can still convert issues.

**Outside this proposal.** [#7149](https://github.com/openclaw/openclaw-enterprise/pull/7149) proposes Git-only personal access tokens. PRs backed by personal or shared installation tokens need a separate decision because those credentials can cover repositories beyond the Agent’s bindings.

### Which delivery paths need an OCE hook?

| Delivery path                                       | Startup nonce | OCE check on a request                                    |
| --------------------------------------------------- | ------------- | --------------------------------------------------------- |
| Native Git with API reads and issue and PR creation | None          | None while the credential is valid.                       |
| Existing protected `git-write`                      | Required      | Exact ref and optional `git-and-draft-pr` restrictions.   |
| Existing protected `github-repository`              | Required      | Worker checks each permitted request against the binding. |
| Existing `github-installation` preview              | Required      | Worker hook in the single-Sandbox workspace.              |

On [protected paths](../../docs/reference/repository-credentials/protected-openshell-git.md), the authenticated Worker hook binds a one-use nonce to the Sandbox, workspace, binding, path and generation. Before credential release, the launcher must receive the matching denial with zero origin requests. Preserve the limits (1 MiB upload-pack, 4 MiB receive-pack). Token Service retains custody and renewal for its sources.

## Interface changes

### APIs

Under `/namespaces/{namespaceId}/agents/{agentId}`, extend the existing [routes](../../packages/contracts/src/api/routes.ts) and [policy schemas](../../packages/contracts/src/api/sandbox-policy.ts). The policy path below is `/sandbox-policy/networking`.

| Operation                                        | Current behavior                                                                                                                                                                                         |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PUT policy                                       | To save `repositoryNetworkPolicy`, send `expectedVersion`, empty `additions` and a list of `{ repository, access }` with `read` or `write`. Omit the list to preserve it. GET shows the retained grants. |
| GET policy                                       | Return saved grants, version, capability, ceiling, save support and available deployment identifiers.                                                                                                    |
| POST `/deploy`, `/deploy-first`, policy `/apply` | Deploy admits saved grants. Refuse live apply if the saved policy or running revision contains a list.                                                                                                   |

Separate proposals extend POST policy `/validate` beyond ordinary additions to preview effective routes and risks before deployment, and GET to report live enforcement and generation.

### IAM

| Operation                          | Required permission and scope                                                                                                                                                                                                                                                         | What changes                                                                                                                      |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Read / edit                        | Read requires `read` on the Agent and its SandboxPolicy. Saving requires enabled editing, Agent `manage_policy` and SandboxPolicy `update`. First and nonempty saves require Configuration and Harness credential source read access. Saving `[]` also requires SandboxPolicy `read`. | Reuse [exact-resource checks](../../docs/reference/sandbox-policies.md#authority-and-admission).                                  |
| Deploy with a list, including `[]` | Agent `deploy` and `manage_policy`, SandboxPolicy `read` and `update`                                                                                                                                                                                                                 | Compose existing permissions and [recheck the actor](../../apps/controller/src/worker.ts) at dispatch. Stop uses Agent `operate`. |

### Database entities

| Entity                                                                                     | Change                                       | Persistence semantics                                                                                 |
| ------------------------------------------------------------------------------------------ | -------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [`occ.sandbox_policies.document`](../../migrations/0087_repository_network_policy.sql)     | Extend the JSON validator and version guard. | Preserve absence, `[]` and nonempty lists across unrelated edits.                                     |
| [`occ.agent_revisions.admitted_spec`](../../migrations/0087_repository_network_policy.sql) | Snapshot the list in `sandbox_policy`.       | Immutable per revision. Require a [compatible Worker](../../migrations/0090_native_git_delivery.sql). |

### Driver contracts

- The [registry](../../packages/occ/src/repository-network-policy.ts) supplies approved repositories and access levels. [Compute](../../packages/contracts/src/drivers/compute/index.ts) admits a placement that can enforce the frozen grants.
- [Sandbox](../../docs/reference/drivers/sandbox.md#optional-network-policy-operations) compiles repository routes, sets explicit Provider bindings and verifies the active policy. [Credential Proxy](../../docs/reference/drivers/credential-proxy.md) provisions and rotates the attached endpointless Provider. Its profile contributes zero network allowances.

## Simplifications

Git and REST reuse the policy editor, revision snapshot, managed Provider and OpenShell matcher. No existing credential infrastructure is retired.

## Acceptance Criteria

Use a disposable installed OpenShell environment, an authorized Admin and regular saved Agents. Record the revision, policy generation, client outcome, origin observations and OCE authorization-callback attempts. Identify a controlled origin or live GitHub for each result.

- **AC-1 (G1).** Register A/B/C and issue equally scoped synthetic credentials covering all three across revisions. Confirm a separate legacy Agent increments the callback counter. Disable only the Worker’s Git authorization callback and reset the counter. Through the admin API, save and deploy a permissive native policy. Verify a normal A push, A receive-pack discovery and direct RPC, and discovery and direct RPC for both C services reach the origin. Count discovery and RPC separately. On the same Agent, save A read/B write, omit C and redeploy with the same scope and client. Clone and fetch A/B, push B and verify the remote commit by fresh fetch. Repeat every forbidden operation and require an OpenShell denial with zero upstream HTTP sends. The callback counter must stay at zero throughout both native phases.
- **AC-2 (G2).** With the Git callback still unavailable, downgrade B to read and redeploy the same Agent. Require zero callback attempts. Verify retirement, fresh fetch, a distinct denied push, zero forbidden HTTP and an unchanged remote ref. Repeat A push and C denials. Save `[]`, make an unrelated edit, verify persistence and redeploy. Require refusal before launch or token issuance. Stop the serving revision and verify retirement before declaring access withdrawn. Check unsupported first save, lost authority and authorized withdrawal. In a separate control with the callback available, verify legacy fetch on an Agent with policy omitted.
- **AC-3 (G1, G3).** In Git-only mode, calibrate observation with permitted traffic. Require direct REST and GraphQL denials with zero upstream HTTP. Exercise direct TLS/IP, matcher variants, mixed services, aliases and redirects. Any unauthorized forwarding or credential disclosure blocks release.
- **AC-4 (G2).** At save and deploy, reject an unregistered App-covered path and write above the Namespace or selected credential ceiling. Before release and after rotation, verify zero Provider endpoints, exact Sandbox bindings and the active generation. Refuse missing or invalid credentials, unexpected source changes, wrong bindings, broader sibling allows, opaque TLS and stale or unverifiable policy. Repeat AC-1 after rotation with no startup nonce or Git callback. For protected delivery that requires a probe, verify it reaches the hook under the final rules with zero origin requests. Refuse replay, stale proof and wrong recipients. Verify existing ref and draft restrictions.
- **AC-5 (G2).** Independently admit a peer in a separate workspace and verify its permitted operations after the first Agent’s downgrade. Preserve singleton preview admission and verify retirement before workspace reuse. Shared placement requires separate proof of recipient isolation.
- **AC-6 (G3).** Disable the Worker hook. Bind A/B/C, grant A Read and B Write, and enable REST with issue read and PR write permissions. Read issue and PR lists and details in A/B with `gh api`. Require zero forwarding for PR creation anywhere, direct or redirected requests to C, writes through issue routes and GraphQL. Unbind C. Creation must still fail until redeployment. Redeploy, confirm A creation and C access stay denied, and create a normal and a draft PR in B. Independently verify repository, number, head, base and draft status. Repeat Git checks. Require zero native callbacks throughout. Verify API denial after Git-only upgrades and test protected draft access separately with the ref-constrained client.

## Delivery and verification

Require installed AC-1–AC-5 for Git and AC-6 for App REST v1. Keep legacy Agents on protected delivery.

- [#6588](https://github.com/openclaw/openclaw-enterprise/pull/6588) covered direct Provider attachment. [#6764](https://github.com/openclaw/openclaw-enterprise/pull/6764) added saved-Agent evidence. [#6658](https://github.com/openclaw/openclaw-enterprise/pull/6658) tested the earlier opt-in skill. Automatic discovery needs separate installed proof.
- [#7118](https://github.com/openclaw/openclaw-enterprise/pull/7118) reports 24/24 checks on one private GitHub repository, including reads and both PR types. GitHub returned 422 for a query-only request and an issue conversion. Neither response establishes a policy denial.
- [#7135 at `707c2bf5`](https://github.com/openclaw/openclaw-enterprise/pull/7135#issuecomment-7105235162) passed the installed suite (5/5) and a companion check (1/1) on stock OpenShell 0.1.9 with a controlled origin. Unbinding C restored creation only after redeployment. Upgrade of an existing Agent and live GitHub on this build remain unverified.

### Planned checks before widening access

- **App issues.** With A Read, B Write, C bound without a grant and shared Issues write, verify only B can create issues. Unbind C and redeploy. Verify both issue and PR creation in B. Disable issue creation on B and redeploy. Verify Git, reads and eligible PRs still work.
- **Indirect effects.** The [earlier installed trial](https://github.com/openclaw/openclaw-enterprise/pull/6864) recorded parent links in A and C at a controlled origin. Live GitHub effects remain unverified. Inspect both sides with authorized test repositories. Hold wider rollout if A changes or C is exposed or changed.
- **Deployment.** Verify new and existing Agents get the same routes for the same grants, limits and permissions. Verify the opt-out on redeployment, placeholder-only access, zero OCE callbacks, unchanged routes after rotation and denied writes after downgrade.

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

Keep stock OpenShell and `gh api`. Selecting a [hook by hostname](https://github.com/ai-openshell/openshell/blob/ce58cf8e9b953281352d98a637e41616295b1318/proto/sandbox.proto#L88-L96) would also make reads depend on OCE. Blanket fork and branch restrictions are outside v1. Finer restrictions on source repositories or issue conversion would require upstream OpenShell checks on query parameters and JSON, including ambiguous inputs ([related proposal closed](https://github.com/ai-openshell/openshell/issues/1848)). Exclude OCE hooks, brokers, custom CLIs, dependency forks and GraphQL from native delivery.
