---
status: Proposed
implementation_status: Partially implemented
author: freeqaz
---

# Proposal: Repository access for coding Agents across sandboxes

- **ID:** RFC-20261201-sandbox-agnostic-repository-network-policy
- **Created:** 2026-12-01
- **Last updated:** 2026-12-08
- **RFC PR:** [#7745](https://github.com/openclaw/openclaw-enterprise/pull/7745)

<a id="problem-and-decision"></a>

## Summary

Select a repository once. An Agent can read a private issue, push a fix, open a pull request (PR) and post the link on the issue when its grant permits each step.

## Motivation

[Managed Git and GitHub access](../../docs/reference/repository-credentials/access-levels.md) already cover Git, eligible issue and PR creation, private issue and PR reads, and selected Actions downloads. Today an administrator still assigns an account to each Agent. The complete workflow needs delegation and additional REST operations, including posting comments.

<a id="scope"></a>

## Goals

1. An admin approves an account and repositories once per Namespace. Members can deploy Agents without handling a key.
2. Any process in the approved Agent revision can use its grant. Other revisions cannot borrow it. The credential stays outside the workload.
3. Support the GitHub operations below within that grant. Start with the issue workflow.

<a id="design"></a>

## Proposal

[Console discovery](20261203-github-app-discovery.md) already supports assigning an account to each Agent. New Console-managed selections start with Read-only Git. For delegated access, offer **Read-only** and **Contributor**. Default new selections to Contributor where allowed. Preserve saved choices.

```mermaid
---
config:
  htmlLabels: true
---
flowchart TB
  Editor["<b>Member</b><br/>Select repositories"] -.->|deploy with delegated account| OCC["<b>OCC</b><br/>Check grant and prepare revision"]
  OCC -->|policy and credential binding| Proxy["<b>Sandbox and Credential Proxy</b><br/>Check request and inject credential"]
  Agent["<b>Agent</b><br/>Git, gh or HTTPS client"] -->|request| Proxy
  Proxy -->|HTTPS| GitHub["<b>GitHub</b>"]
```

The dashed step is proposed. OCC checks access at deployment. The proxy enforces it locally. Existing binary-scoped grants keep their limits.

### Ownership

| Owner                                                                                              | Responsibility                                                                                 |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| OCC                                                                                                | Authorize repository selection and Git transport. Clone, fetch and push work without a Plugin. |
| [GitHub Connection Template](https://github.com/openclaw/openclaw-enterprise/pull/7482) (proposed) | Define each REST operation, request pattern and required GitHub permissions once.              |
| GitHub Plugin (proposed)                                                                           | Map tools to those operations. Start with the existing `gh api` skill.                         |
| Sandbox and Credential Proxy                                                                       | Enforce the saved rules and deliver credentials on approved routes.                            |

For example, an admin enables **Read issues** and **Open PRs** once in the GitHub Plugin. An editor selects `acme/site`. OCC checks the requested operations against the repository grant, Namespace limits, GitHub App permissions and runtime support. Reuse the Repository Credential Source when its scope matches. Neither tool authorizes merge.

Keep existing PR creation available during the transition. A tool describes how to use a grant. Any eligible client in the revision can use an admitted route. [Public dependency reads](20261206-public-git-reads.md) are a separate network default and supply no managed credential.

### GitHub operations

The table describes the target. REST paths follow the verified repository prefix.

**Grant reads by repository.** With PR read access to B, an Agent can read any PR in B, including one opened after deployment. With Checks read, it can follow a new commit after each push. The PR number, SHA and job ID select what to fetch. None requires a new grant. Repository A and ungranted API families stay outside the grant.

| Task                                                    | GitHub API                                                                                                       | Permission or constraint                                                                               |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Fetch, push, open and read a PR                         | Git, `POST /pulls`, `GET /pulls/{n}`                                                                             | Contributor can push and open a PR. Asking for a draft does not enforce draft-only.                    |
| Read, create and discuss issues                         | `GET /issues/{n}`, `POST /issues`, `GET` and `POST /issues/{n}/comments`                                         | Issue paths also serve PRs. Honor both limits. Contributor includes eligible issue creation.           |
| Edit, close, label and assign                           | `PATCH /issues/{n}`, `POST` and `DELETE /issues/{n}/labels`, `POST /issues/{n}/assignees`                        | Triage can edit PRs too. DELETE removes all labels.                                                    |
| Edit a PR, update its branch, request reviewers         | `PATCH /pulls/{n}`, `PUT /pulls/{n}/update-branch`, `POST` and `DELETE /pulls/{n}/requested_reviewers`           | Require PR write. Branch updates also need Contents write on the head repository, which the URL omits. |
| Read reviews, approve, request changes and reply inline | `GET` and `POST` on `/pulls/{n}/reviews` and `/pulls/{n}/comments`                                               | Require review authority for the writes. A review POST can approve.                                    |
| Merge                                                   | `PUT /pulls/{n}/merge`                                                                                           | Explicit Namespace and Agent opt-in. GitHub enforces branch rules.                                     |
| Inspect checks and find the failed job                  | `GET /commits/{sha}/check-runs`, `GET /commits/{sha}/status`, `GET /actions/runs`, `GET /actions/runs/{id}/jobs` | Use the repository’s Checks, Commit statuses and Actions read grants respectively.                     |
| Read the job log                                        | `GET /actions/jobs/{id}/logs`                                                                                    | Send no GitHub token to storage. Keep signed URLs out of output.                                       |

Bind the installation, owner and repository ID. Use `/repositories/{id}` where supported. Match the method and path, including `HEAD` where equivalent to `GET`. Grant the full operation, including the fields GitHub accepts in its body. Omit unsupported operations and show why.

**One token can cover several repositories.** A new issue in B can link to a parent in A. Require effective Issues write on every repository the token covers. If coverage is unknown or mixed, omit only [issue creation](20261123-repository-issue-creation.md). Keep the [read coverage check for PR heads](20261126-native-github-pr-publication.md).

## Interface changes

### APIs

Keep tool selection in the Plugin. The existing [`apiLimits`](../../packages/contracts/src/repository-network-policy.ts) cap Issues and PR access. The [Console-managed grant](../../docs/reference/repository-credentials/access-levels.md#pull-request-creation) currently exposes only PR creation in this field. A limit can narrow access but cannot grant it. Check Actions, Checks and commit status permissions separately. Require explicit grants for triage, review and merge. Show effective access on create and edit, with advanced limits collapsed.

### IAM

An Installation admin can delegate and withdraw account use for a Namespace. Members need no general Client or Source administration.

### Database entities

Persist the delegation. Save effective operations and Template version with the revision. Reuse a Source only when its verified scope matches.

### Driver contracts

No changes to the public Repository Driver. Review any new Sandbox or Credential Proxy contract separately.

## Simplifications

Define each REST operation once. For example, `GET /pulls/{number}/reviews` reuses the path matcher and read check for `GET /pulls/{number}`. Intersect the selection, Namespace limits, App permissions and sandbox support. Use the result for the Console, token scope, network and credential injection. Recheck on activation, renewal and withdrawal.

Keep independent database enforcement. Reuse the operation matcher across new checks and compare each request with the locked Source and repository grants. Preserve released migrations. Run the same cases through SQL, OCC and each runtime.

### Reviews with one number in the path

Collect comments locally, then [submit the review](https://docs.github.com/en/rest/pulls/reviews#create-a-review-for-a-pull-request) in one call. Here is a review on PR 42.

```http
POST /repos/acme/site/pulls/42/reviews
Content-Type: application/json

{"event":"REQUEST_CHANGES","body":"Please cover the empty case."}
```

Use `APPROVE`, `COMMENT` or `REQUEST_CHANGES`. Include `comments` for inline findings and `commit_id` to identify the revision reviewed. The skill always supplies `event`. The proxy allows the full POST, so another client can omit it and create a pending review. If the App already has one, stop and report it. Submitting that pending review needs `/pulls/{n}/reviews/{review_id}/events`, which is out of scope.

[Reply inline](https://docs.github.com/en/rest/pulls/comments#create-a-review-comment-for-a-pull-request) through the existing review-comment route. Use the root comment ID.

```http
POST /repos/acme/site/pulls/42/comments
Content-Type: application/json

{"body":"Added the regression test.","in_reply_to":781}
```

GitHub interprets both bodies. The proxy authorizes the full method and path. The dedicated `/comments/{comment_id}/replies` suffix is unnecessary. Replying leaves the thread open. Resolving a thread uses GraphQL and can wait.

### Runtime checks

- **Reads.** Reuse a repository-bounded `GET` prefix such as `/repositories/76/pulls/**` when the grant covers the collection and all its children. Check the base path, normalized descendants, credential selection alongside writes, and denial outside the prefix. Keep separate rules where children need different rights or special redirect handling.
- **Writes.** Keep exact methods and match one numeric segment. A Box Cedar `*` crosses `/` and can match `comments` as well as numbers. Prove the boundary per sandbox. The two review calls avoid expanding two IDs into 19 × 19 patterns. No two-ID matcher or review sidecar is needed for them.
- **CI.** A job link skips discovery. Starting from a PR needs pagination, the head SHA and run attempt. Follow one HTTPS redirect without forwarding credentials. The storage grant must cover the actual client. Test that a second redirect cannot forward the signed URL.

[Retiring the broker](https://github.com/openclaw/openclaw-enterprise/pull/8133) and its single-ref and single-draft guarantees is a separate decision.

## Acceptance Criteria

- **AC-1 (goal 1).** With real IAM, PostgreSQL and Worker, delegate once and deploy two Agents as a member. Verify grants, Source reuse and denial of unrelated accounts and Source administration.
- **AC-2 (goal 2).** On each supported sandbox, complete the private issue workflow twice without redeploying. Verify both results at GitHub.
- **AC-3 (goals 2 and 3).** Try `gh` and a second client. Deny a foreign repo, changed owner, wrong revision, unidentified caller and wrong method or path. Test B-only and A+B issue creation, then narrow A and redeploy. Check parent links, renewal, withdrawal and peer survival. A proxy may prepare a header locally before denial. No denied request reaches the origin. No credential reaches the Agent, logs or errors. Reconcile uncertain writes before retrying.
- **AC-4 (deferred).** GraphQL review-thread state and resolution. No GraphQL access is required for the REST workflow.
- **AC-5 (goal 3).** From a private PR, find its checks, status and failed job. Verify the attempt, reported SHA and relevant failure text at GitHub. Push again and read the new run without redeploying. Deny a foreign repository and check redirects.
- **AC-6 (goal 3).** Triage and close an issue, edit a PR, update its branch, request review, submit a review with inline comments in one call, reply and merge. Verify the reply appears on the intended thread. Test a foreign comment ID, denied writes and branch protection.

## Delivery and verification

Preserve the current [OpenShell PR creation rule](../../docs/reference/repository-credentials/access-levels.md#pull-request-creation) until [Agent-wide publication](https://github.com/openclaw/openclaw-enterprise/pull/8229) qualifies. Test the installed workflow before changing defaults. New access takes effect on deployment. For each gap, name the runtime, the requests it cannot distinguish and the smallest fix. The complete workflow remains unverified.

Test HTTPS on both hops. Stock OpenShell 0.1.11 also accepts plaintext inside port-443 CONNECT. [OpenShell #6138](https://github.com/ai-openshell/openshell/pull/6138) tracks mandatory TLS separately.
