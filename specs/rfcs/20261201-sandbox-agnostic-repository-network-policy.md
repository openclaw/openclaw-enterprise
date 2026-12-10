---
status: Proposed
implementation_status: Partially implemented
author: freeqaz
---

# Proposal: Repository access for coding Agents across sandboxes

- **ID:** RFC-20261201-sandbox-agnostic-repository-network-policy
- **Created:** 2026-12-01
- **Last updated:** 2026-12-10
- **RFC PR:** [#7745](https://github.com/openclaw/openclaw-enterprise/pull/7745)

<a id="problem-and-decision"></a>

## Summary

Give coding Agents a pragmatic 2-level (**`read`** / **`write`**) Git and GitHub REST network-ACL model across **both OpenShell and Strands Box**. A member selects repositories once so an Agent can read private issues, inspect CI checks and logs, push fixes, open pull requests (PRs), triage issues, and submit comments or reviews within its grant—covering 80–90% of day-to-day workflows without a broker, custom binary, or GraphQL/body-inspection proxy—while keeping credentials outside the workload and explicitly deferring higher-privilege or high-complexity operations.

## Motivation

An administrator still assigns a GitHub account to each Agent. With [managed Git and GitHub access](../../docs/reference/repository-credentials/access-levels.md), an eligible Agent can open a PR or file an issue, but cannot post the PR link on an issue, triage labels or assignees, inspect commit checks, or submit reviews across both Sandboxes. Attempting to cover every rare GitHub endpoint up front adds disproportionate complexity—per-operation switches, two-ID pattern explosions, and request-body or GraphQL inspection—when two clean access levels cover nearly all coding-Agent workflows.

<a id="scope"></a>

## Goals

1. An admin approves a GitHub account and repositories once per Namespace. Members deploy Agents without handling keys, selecting only **`read`** or **`write`** per repository grant.
2. Any process in the approved Agent revision can use its grant on **both OpenShell and Strands Box**. Other revisions cannot borrow it. The credential stays outside the workload.
3. Cover the high-value `read` and `write` Git and GitHub REST operations cleanly in both Sandboxes' native policy engines, and explicitly defer higher-tier or overly complex operations.

<a id="design"></a>

## Proposal

[Console discovery](20261203-github-app-discovery.md) already supports assigning a GitHub account to each Agent. Keep a single 2-level grant model everywhere: **`read`** (Read-only) and **`write`** (Read-Write). New Console-managed selections start with **`read`**; preserve saved choices.

```mermaid
---
config:
  htmlLabels: true
---
flowchart TB
  Editor["<b>Member</b><br/>Select repositories (read / write)"] -.->|deploy with delegated account| OCC["<b>OCC</b><br/>Check grant and compile policy"]
  OCC -->|network rules and credential binding| Proxy["<b>Sandbox and Credential Proxy</b><br/>OpenShell or Strands Box"]
  Agent["<b>Agent</b><br/>Git, gh or HTTPS client"] -->|request| Proxy
  Proxy -->|HTTPS| GitHub["<b>GitHub</b>"]
```

The dashed step is proposed. OCC checks grants at deployment and compiles each Sandbox's native rules. The proxy enforces them locally and injects credentials only on approved routes. Existing binary-scoped grants keep their limits until redeployment.

### Ownership

| Owner                                              | Responsibility                                                                                                                          |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| OCC                                                | Authorize repository selections, intersect `read`/`write` grants with Namespace limits, GitHub App permissions and Sandbox support, and compile policy. |
| Sandbox and Credential Proxy (OpenShell, Strands Box) | Enforce the compiled rules for any eligible process in the revision and inject managed credentials only on approved routes.              |

The proposed [default for public Git clones](20261206-public-git-reads.md) (`github-public-git`, with admin opt-out) supplies no managed credential and ships independently.

### Supported operations (`read` and `write`)

Every operation below targets **both OpenShell and Strands Box** under the two access levels. Current operations already require a matching grant and runtime support; proposed operations add new compiled routes. REST paths follow the verified repository prefix (`/repos/{owner}/{repo}` and, where supported, `/repositories/{id}` so `gh api --paginate` can follow `Link` headers).

**Grant reads by repository.** With `read` (or `write`) access to repository B, an Agent can read any issue, PR, commit check, or Actions run in B—including ones opened or triggered after deployment. Repository A and ungranted API families stay outside the grant.

| Level         | Status   | Task                                                  | GitHub API                                                                                                                   | Permission or constraint                                                                                                                                                                      |
| ------------- | -------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public default | Proposed | Clone and fetch public repositories                   | `github-public-git` ([RFC-20261206](20261206-public-git-reads.md))                                                           | Enabled by default with admin opt-out; supplies no managed credential.                                                                                                                        |
| `read` (+ `write`) | Current  | Clone and fetch private repositories                  | Git smart HTTP read refs                                                                                                     | Contents read.                                                                                                                                                                                |
| `read` (+ `write`) | Current  | Read issues, PRs, comments, reviews and files         | `GET /issues/**`, `GET /pulls/**`                                                                                            | [Private reads](../../docs/reference/repository-credentials/access-levels.md#reading-private-issues-and-pull-requests) require both Issues and PR read on every repository on the token.      |
| `read` (+ `write`) | Current  | Read Actions runs, jobs, artifacts and job logs       | `GET /actions/runs/**`, `GET /actions/jobs/**`, `GET /actions/artifacts/**`                                                  | [Actions read](../../docs/reference/repository-credentials/access-levels.md#github-actions-download-egress) covers log downloads via one HTTPS redirect. Send no GitHub token to storage.     |
| `read` (+ `write`) | Proposed | Inspect commit checks and statuses                    | `GET /commits/**`, `GET /check-runs/**`, `GET /check-suites/**`                                                              | Require Checks read and Commit statuses read respectively.                                                                                                                                    |
| `write`       | Current  | Push commits and branches                             | Git smart HTTP push                                                                                                          | Contents write.                                                                                                                                                                               |
| `write`       | Current  | Open a pull request                                   | `POST /pulls`                                                                                                                | PR write plus [PR head read coverage](20261126-native-github-pr-publication.md). Asking for a draft does not enforce draft-only.                                                              |
| `write`       | Current  | Create an issue                                       | `POST /issues`                                                                                                               | Require Issues write on every repository on the token ([RFC-20261123](20261123-repository-issue-creation.md)).                                                                                |
| `write`       | Proposed | Comment on an issue or PR                             | `POST /issues/{number}/comments`                                                                                             | Issue comment paths also serve PRs; honor both Issues and PR write limits.                                                                                                                    |
| `write`       | Proposed | Triage issues (edit, close, label, assign)            | `PATCH /issues/{number}`, `POST`/`DELETE /issues/{number}/labels`, `POST`/`DELETE /issues/{number}/assignees`                | Triage also covers PR metadata; `DELETE /issues/{number}/labels` clears all labels.                                                                                                           |
| `write`       | Proposed | Edit PRs, manage reviewers, review and reply inline   | `PATCH /pulls/{number}`, `POST`/`DELETE /pulls/{number}/requested_reviewers`, `POST /pulls/{number}/reviews`, `POST /pulls/{number}/comments` | Require PR write. Single-call reviews can approve; inline replies use `in_reply_to`.                                                                                                         |

Bind the installation, owner, and repository ID. Match exact HTTP method and path (including `HEAD` where equivalent to `GET`). Grant the full operation—including any body fields GitHub accepts—and omit operations the App installation or Namespace limit does not authorize, explaining why in the UI and API.

**One token can cover several repositories.** Because a write on repository B can reference an object in repository A (such as a parent issue), require uniform effective Issues write across every repository on the token for issue writes. If coverage is unknown or mixed, omit only [issue writes](20261123-repository-issue-creation.md) and keep the [read coverage check for PR heads](20261126-native-github-pr-publication.md).

### Intentionally deferred

The following capabilities are explicitly out of scope for the 2-level network-ACL design:

- **Pull request merge (`PUT /repos/{o}/{r}/pulls/{n}/merge`):** Requires a 3rd opt-in permission tier beyond `read` / `write` so ordinary coding Agents cannot merge without explicit operator opt-in.
- **GraphQL (`/graphql`) and review-thread resolution:** A single endpoint mixes reads, mutations, and repositories; enforcing repository and permission boundaries requires GraphQL AST and variable inspection.
- **Two-ID and arbitrary-string-segment REST endpoints:** Pending review events and dismissals (`POST /pulls/{n}/reviews/{review_id}/events`, `PUT`/`DELETE /pulls/{n}/reviews/{review_id}` — 361 globs/repo in OpenShell), dedicated comment reply/edit/delete IDs (`POST /pulls/{n}/comments/{comment_id}/replies`, `PATCH`/`DELETE /issues|pulls/comments/{comment_id}`), and single-label delete (`DELETE /issues/{n}/labels/{name}` — arbitrary URL-encoded segment). Agents use single-call `POST /pulls/{n}/reviews`, `POST /pulls/{n}/comments` (`in_reply_to`), and `PATCH /issues/{n}` (`labels`) instead.
- **Request-body inspection:** Draft-only PR enforcement, blocking `APPROVE` reviews, and `parent_issue_id` or `in_reply_to` body validation. Rely on GitHub branch protection, `CODEOWNERS`, and uniform `write` coverage across repositories on the token.
- **Granular per-operation ACL switches (>2 levels), GitHub Plugins/Connection Templates, and high-privilege writes:** No per-endpoint toggle matrix, Plugin/Template operation catalogs, or admin, settings, secrets, workflow-dispatch, or releases writes.

## Interface changes

### APIs

Keep two repository access levels (**`read`** and **`write`**). Intersect the selection, Namespace/Installation limits, GitHub App permissions, and Sandbox Driver support to derive effective operations. Keep the existing [`apiLimits`](../../packages/contracts/src/repository-network-policy.ts) only for backward-compatible narrowing (a limit can narrow access, never grant it); do not add new per-operation switches. Show effective access on create and edit.

### IAM

An Installation admin can delegate and withdraw account use for a Namespace. Members need no general Client or Source administration.

### Database entities

Persist the Namespace delegation and save effective operations with the revision. Reuse a Source only when its verified scope matches.

### Driver contracts

No changes to the public Repository Driver. Review any new Sandbox or Credential Proxy contract separately.

## Simplifications

Define each REST operation once and intersect selection, Namespace limits, App permissions, and Sandbox support. Reuse that computed set for the Console, token scope, network rules, and credential injection, and recheck on activation, renewal, and withdrawal.

Keep independent database enforcement. Compare each request with the locked Source and repository grants, preserve released migrations, and run the same conformance cases through SQL, OCC, and both Sandboxes.

### Single-call reviews, replies, and label updates

Collect inline findings locally, then [submit the review](https://docs.github.com/en/rest/pulls/reviews#create-a-review-for-a-pull-request) in one call:

```http
POST /repos/acme/site/pulls/42/reviews
Content-Type: application/json

{"event":"REQUEST_CHANGES","body":"Please cover the empty case."}
```

Supply `event` (`APPROVE`, `COMMENT`, or `REQUEST_CHANGES`), optional inline `comments`, and `commit_id`. Because the proxy allows the full `POST`, omitting `event` creates a pending review; finalizing that pending review requires `/pulls/{n}/reviews/{review_id}/events`, which is deferred.

[Reply inline](https://docs.github.com/en/rest/pulls/comments#create-a-review-comment-for-a-pull-request) through the single-ID review-comment route using the root comment ID:

```http
POST /repos/acme/site/pulls/42/comments
Content-Type: application/json

{"body":"Added the regression test.","in_reply_to":781}
```

To remove a single label without `DELETE /issues/{n}/labels/{name}`, read the current label set and replace it with `PATCH /issues/{n}` (`{"labels":[...]}`).

### Sandbox compilation and runtime checks

Single-`{number}` write routes compile cleanly in **both** Sandboxes without a broker or custom binary:

- **OpenShell** emits 19 width-exact `[1-9][0-9]*` globs (1–19 digits, covering unsigned 64-bit IDs) under the family subtree endpoint (e.g., `/repos/{owner}/{repo}/issues/...`, `/pulls/...`).
- **Strands Box** emits a balanced Cedar `1..9*` prefix + slash-count cap + canonical-escape guard under the family `box.toml` prefix, preventing Cedar `*` from crossing `/` into sibling routes (such as `comments`) or bypassing path normalization.

Additional runtime checks on both Sandboxes:

- **Reads.** Reuse repository-bounded `GET` prefixes (`GET /issues/**`, `GET /pulls/**`, `GET /commits/**`, `GET /check-runs/**`, `GET /check-suites/**`, `GET /actions/runs|jobs|artifacts/**`) on `/repos/{owner}/{repo}` and `/repositories/{id}`. Verify normalized descendants, credential selection alongside writes, and denial outside the prefix.
- **CI logs.** Starting from a PR requires pagination, head SHA, and run attempt. Follow one HTTPS redirect to storage without forwarding GitHub credentials; test that a second redirect cannot forward the signed URL.

[Retiring the broker](https://github.com/openclaw/openclaw-enterprise/pull/8133) and its single-ref and single-draft guarantees is a separate decision.

## Acceptance Criteria

- **AC-1 (goal 1).** With real IAM, PostgreSQL, and Worker, delegate once and deploy two Agents as a member using `read` and `write`. Verify grants, Source reuse, and denial of unrelated accounts and Source administration.
- **AC-2 (goal 2).** On both OpenShell and Strands Box, complete the private issue workflow (read issue, push fix, open PR, comment link on issue) twice without redeploying. Verify results at GitHub.
- **AC-3 (goals 2 and 3).** Exercise `gh` and a second HTTPS client. Deny foreign repos, changed owner, wrong revision, unidentified caller, and wrong method or path (including encoded traversal and extra segments on single-`{number}` routes). Test B-only and A+B issue writes, then narrow A and redeploy. Check renewal, withdrawal, and peer survival. No denied request reaches origin; no credential reaches the Agent, logs, or errors.
- **AC-4 (goal 3).** From a private PR on both Sandboxes, inspect commit checks, commit statuses, and failed Actions jobs/logs. Push again and read the new run without redeploying. Verify foreign repo denial and single-hop storage redirects without credential leakage.
- **AC-5 (goal 3).** On both Sandboxes with `write`, triage and close an issue (`PATCH`, labels, assignees), edit a PR, request reviewers, submit a single-call review with inline comments, and reply inline via `in_reply_to`. Verify the reply lands on the intended thread and confirm deferred endpoints (`PUT /pulls/{n}/merge`, `/graphql`, two-ID review/comment routes, and `DELETE /issues/{n}/labels/{name}`) are denied.

## Delivery and verification

[#8229](https://github.com/openclaw/openclaw-enterprise/pull/8229) merged. On OpenShell, any process in a newly deployed Sandbox can [open a PR](../../docs/reference/repository-credentials/access-levels.md#pull-request-creation) with the required grant; earlier revisions keep the `gh` restriction until redeployment. Actions access still requires `/usr/local/bin/gh` on OpenShell until generalized; Strands Box applies its grants to the whole Agent revision.

Private issue/PR reads, issue creation, and Actions reads are available; finding a failed job and its log from a PR remains unverified. Add commit checks/statuses, issue/PR comments, triage, and PR review/reply routes across both OpenShell and Strands Box independently of Namespace delegation, alongside `github-public-git` ([RFC-20261206](20261206-public-git-reads.md)).

Test HTTPS on both hops. Stock OpenShell 0.1.11 also accepts plaintext inside port-443 CONNECT. [OpenShell #6138](https://github.com/ai-openshell/openshell/pull/6138) tracks mandatory TLS separately.
