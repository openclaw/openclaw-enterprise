---
status: Proposed
implementation_status: Not implemented
author: freeqaz
---

# Proposal: Repository access for coding Agents across sandboxes

- **ID:** RFC-20261201-sandbox-agnostic-repository-network-policy
- **Created:** 2026-12-01
- **Last updated:** 2026-12-02
- **RFC PR:** [#7745](https://github.com/openclaw/openclaw-enterprise/pull/7745)
- **Related:** [Repository network policy](20261119-repository-network-policy.md) · [Issue creation](20261123-repository-issue-creation.md) · [Native PR publication](20261126-native-github-pr-publication.md) · [GitHub Template RFC #7482](https://github.com/openclaw/openclaw-enterprise/pull/7482) · [Credential Design 1.0](20261124-credential-design-1-0/index.md)

<a id="problem-and-decision"></a>

## Summary

Give a coding Agent a private issue URL. It should read the discussion, push a fix, open and verify a pull request (PR), and post the PR link on the issue. OpenClaw Control Plane (OCC) owns native Git, Repository grants, and common deployment admission. A built-in GitHub Connection Template adds provider operations to the saved Repository binding, reusing a compatible managed Credential Source and the managed `gh` skill. No public Repo Driver API or selectable GitHub Plugin is introduced.

## Motivation

The current shared Source path supports native Git and eligible PR-creation POST only. It strips Issues permission, so it cannot read private issues or comments. [#7482](https://github.com/openclaw/openclaw-enterprise/pull/7482) proposes the built-in Template and saved binding for provider operations. Extending a public Repo Driver for each GitHub feature or requiring duplicate user setup would complicate that design.

<a id="scope"></a>

## Goals

- **G1:** Let an ordinary authorized user configure and deploy repository access without administering credentials.
- **G2:** Preserve native Git and eligible PR POST while adding the private issue-to-PR workflow on independently qualified Sandboxes.
- **G3:** Explore review-thread list, reply, and resolve, in a separate optional prototype. Qualify CI log reads independently.

## Non-goals

A general GitHub proxy, arbitrary GraphQL, a new public Repo Driver, and broad Driver or credential cleanup.

<a id="design"></a>

## Proposal

### Ownership and user workflow

An Installation administrator chooses the GitHub App Client a Namespace may use and the maximum operations per repository. Registering a Client alone grants nothing. Recheck the delegation at deployment. Revoking it stops new use and starts the existing withdrawal procedure for affected running bindings. Report withdrawal complete only after verifying retirement. A non-admin with scoped Agent create, update, and deploy permissions selects repositories and chooses **Read-only** or **Contributor** for each. New selections default to Contributor when allowed. The editor shows effective Git, issue, PR, and ordinary conversation-comment capabilities and explains denials. Delegation grants no general Client or Credential Source rights.

OCC checks the Repository grant, Namespace ceiling, provider identity, and verified Source authority during admission. It pins the built-in Template version on the saved Repository binding. Existing Sources and serving revisions retain their saved renewal behavior. New operations take effect on the next deployment. OCC reuses a compatible Source or creates exactly the authorized Source under the delegation, without blanket Source rights or default creator ownership. Two Agents using the same installation can reuse compatible scope without sharing Agent authority. OCC saves effective operations in the revision, and the Worker rechecks authority before activation and renewal.

Solid arrows show the existing native request path. Dashed arrows show the proposed admission changes and the independent experiment.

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
    nodeSpacing: 24
    rankSpacing: 28
    padding: 12
---
flowchart TB
  User["<b>Agent editor</b><br/>Repository grants"] -.->|save and deploy| OCC["<b>OCC admission</b><br/>Git + GitHub Template"]
  OCC -.->|freeze policy| Runtime["<b>Sandbox + Proxy</b><br/>Enforce and inject"]
  Agent["<b>Coding Agent</b><br/>Git and managed gh"] -->|Git and native REST| Runtime
  Runtime -->|forward| GitHub["<b>GitHub</b><br/>Granted repository"]
  Agent -.->|review operation| Review["<b>Optional prototype</b><br/>Check grant and thread"]
  Review -.->|fixed GraphQL| GitHub
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#344054,stroke-width:1px,stroke-dasharray:4 4
  classDef native fill:#E7F4F2,stroke:#648A83,color:#344054,stroke-width:1px
  class User,OCC,Review pending
  class Runtime,Agent,GitHub native
```

### Native enforcement

Git and admitted REST calls go through the Sandbox and Credential Proxy to GitHub without calling OCC per request. The first Template needs four route families. Paths below are relative to the verified repository. The skill uses `gh api`, and the same limits apply to direct requests.

| Member task                         | GitHub operation                     | Minimum effective access                                                                                       |
| ----------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| Read the issue                      | `GET /issues/{n}`                    | Read-only, Issues read                                                                                         |
| Read or post a conversation comment | `GET` or `POST /issues/{n}/comments` | Read-only to read, Contributor to post. Issues and PRs share the route. Respect explicit restrictions on both. |
| Open the PR                         | Existing `POST /pulls`               | Contributor, PR write and read coverage across the Source                                                      |
| Check the result                    | `GET /pulls/{n}`                     | Read-only, PR read                                                                                             |

An issue read can return a PR as an issue, including its title and body. Show issues and PR conversations together. If an explicit denial would be bypassed through a shared route, withhold that route. GitHub can assign a number after deployment. Include HEAD wherever the backend treats it as GET. Do not grant a subtree to match one number. Inline review threads are separate. Issue creation can follow once a cross-repository `parent_issue_id` cannot exceed the grant.

For every newly admitted GitHub operation, the workload must use HTTPS and the trusted runtime must verify upstream TLS. Corresponding egress and credential-injection checks enforce the admitted host, method, path, and subject. We propose whole-Agent eligibility when the Sandbox isolates the Agent revision, pending agreement with #7482. OpenShell and Strands Box qualify independently. Port 443 and an existing PR-publication exception do not qualify new operations.

TokenService holds tokens and limits repositories and permissions to verified scope. Renewal cannot expand saved authority and revoked scope fails closed. Name reuse must not substitute a different repository ID. A transfer can retain the same ID. Verify the authorized installation and owner, and qualify what an already issued token can reach before renewal or withdrawal. Check all token-visible repositories and cross-repository body semantics for mixed grants. Explicitly deny operations whose authority cannot be proved. Omit unsupported optional operations on fresh deployment. Refuse activation or renewal when a saved protection is lost. Withdrawal must preserve a peer's authorized access.

### Optional prototype

Prototype list, reply, and resolve operations for PR review threads where native policy cannot safely authorize GraphQL inputs. Trusted code uses fixed GraphQL documents and validates repository, PR, and thread relationships. Reject caller queries and foreign global IDs. Prototype failure or absence cannot affect native work, and native requests never fall back to it automatically. It defines no production route or integration seam. Promotion requires proof of real caller authentication, saved-binding authorization, token custody, denial, and recovery. Keep CI log delivery independent too. From a PR head, identify the run, attempt and failed job. Reuse [native download work](https://github.com/openclaw/openclaw-enterprise/pull/7301) where possible. If the prototype fetches a signed redirect, validate the destination and return bounded log text. Never forward the API credential to storage or print the signed URL.

## Interface changes

### APIs

Reuse existing per-repository grants in Agent create/update/deploy. Extend readback with effective operations and denial reasons, and bind the pinned Template to the saved Repository. The prototype adds no public endpoint.

### IAM

Add explicit Admin delegation of the Namespace default. Reuse scoped Agent permissions and authorize any exact Source creation through that delegation. Do not add general Client or Source permissions.

### Database entities

Record the explicit Namespace delegation. Persist the pinned Template version and effective operations alongside the existing revision grants. Keep the effective grants of older revisions unchanged.

### Driver contracts

No new public Repo Driver API. Keep Git compilation and common admission internal to OCC. Use existing Sandbox, Credential Proxy, and TokenService contracts where sufficient; submit any required contract change separately before implementation.

## Simplifications

One Repository selection and compatible Source serve Git and GitHub through the Template. Deliver without removing every legacy callback, compiler, or Driver.

## Acceptance Criteria

- **AC-1 (G1):** With real OCC API, IAM, Worker, and PostgreSQL, an Admin delegates once. An ordinary user creates, edits, and deploys two Agents on the same installation. Verify roles, effective capabilities, exact authorized Source creation or reuse, preserved old-Source renewal, and denied blanket Client or Source access.
- **AC-2 (G2):** After deployment on each qualified OpenShell and Box pair, the user supplies an existing private issue. The real Agent reads it and its comments, pushes a fix, opens and reads a PR, and posts the PR link as an ordinary issue comment. The same Agent handles another issue without redeployment. Independently verify both issues, branches, PRs, and comments at GitHub. Issue creation is not required.
- **AC-3 (G2):** Exercise Read-only versus Contributor, ungranted repositories, mixed scope and `parent_issue_id`, name reuse, same-ID transfer, plaintext, wrong method/path/subject, renewal, revoked scope, lost protection, withdrawal, and a peer. A denied operation never reaches its target, although an authorized metadata lookup may check that target. Verify the peer retains its authority.
- **AC-4 (G3):** In an isolated prototype with real authenticated caller and provider dependencies, list, reply to, and resolve a review thread. Reject arbitrary GraphQL, a foreign repository/thread ID, and unauthorized callers before provider effects. Show that prototype failure leaves native work usable. Until authentication and custody are proved, this criterion remains unverified.

- **AC-5 (G3):** From a private PR with a failing check, identify the tested commit and the failing assertion in the correct job log. Deny other repositories. Verify the storage request contains no GitHub credential and diagnostics contain no signed URL.

## Delivery and verification

Deliver delegation and the native workflow first, extending [#7482](https://github.com/openclaw/openclaw-enterprise/pull/7482) and the existing publication and issue decisions. Qualify each runtime independently; prototype review threads separately. AC-1 through AC-5, installed runtime behavior, live GitHub outcomes, and production prototype authentication remain unverified by this RFC. Code can proceed alongside review, subject to specific holds.

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

A public Repo Driver expands a common contract for each provider feature. A selectable Plugin duplicates setup. Routing native traffic through OCC adds a dependency. The proposed split retains direct native access and isolates the harder operations for separate proof.

## Unresolved questions

- **Security and repository owners:** Which mixed-grant operations and issue-creation `parent_issue_id` inputs can be safely admitted? Withhold operations whose authority cannot be proved.
- **Runtime and #7482 owners:** Can whole-Agent isolation qualify new reads, and which OpenShell and Box versions enforce the required HTTPS and subject checks?
- **Prototype owners:** Which authenticated caller and credential-custody mechanism can support review threads? No production seam is approved here.

## References

- [Repository access and credentials](../../docs/reference/repository-credentials/access-levels.md)
- [Credential Sources](../../docs/reference/credential-sources.md)
- [Steven's review of #7745](https://github.com/openclaw/openclaw-enterprise/pull/7745#issuecomment-7325136763)
- [GitHub Connection Template RFC #7482](https://github.com/openclaw/openclaw-enterprise/pull/7482)
