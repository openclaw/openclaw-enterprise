---
status: Proposed
implementation_status: Not implemented
author: freeqaz
---

# Proposal: Repository access for coding Agents across sandboxes

- **ID:** RFC-20261201-sandbox-agnostic-repository-network-policy
- **Created:** 2026-12-01
- **Last updated:** 2026-12-04
- **RFC PR:** [#7745](https://github.com/openclaw/openclaw-enterprise/pull/7745)

<a id="problem-and-decision"></a>

## Summary

Give an Agent a private issue. It reads the discussion, pushes a fix, opens and checks a draft PR, then posts the link on the issue. Reuse its repository grant for triage, review, merge and CI.

Keep Git in OpenClaw Control Plane (OCC). Put GitHub operations in the [Connection Template](https://github.com/openclaw/openclaw-enterprise/pull/7482). Most REST operations need one entry with a method, path and required permissions.

<a id="scope"></a>

## Goals

1. An admin approves an account and repositories once per Namespace. Members can deploy Agents without handling a key.
2. Any process in the approved Agent revision can use its grant. Other revisions cannot borrow it. The credential stays outside the workload.
3. Support the GitHub operations below within that grant. Start with the issue workflow.

<a id="design"></a>

## Proposal

[Console discovery](20261203-github-app-discovery.md) already supports assigning an account to each Agent. Add Namespace delegation. Keep **Read-only** and **Contributor**, defaulting to Contributor where allowed.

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

### GitHub operations

Public metadata, Git and eligible PR creation work today. Below is the target. REST paths follow the verified repository prefix. Read-only includes private reads within the grant.

| Task                                            | GitHub API                                                                                                                                                        | Permission or constraint                                                                                             |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Fetch, push, open and read a PR                 | Git, `POST /pulls`, `GET /pulls/{n}`                                                                                                                              | Contributor can push and open a PR. Asking for a draft does not enforce draft-only.                                  |
| Read, create and discuss issues                 | `GET /issues/{n}`, `POST /issues`, `GET` and `POST /issues/{n}/comments`                                                                                          | Issue paths also serve PRs. Honor both limits. Contributor includes eligible issue creation.                         |
| Edit, close, label and assign                   | `PATCH /issues/{n}`, `POST` and `DELETE /issues/{n}/labels`, `POST /issues/{n}/assignees`                                                                         | Triage can edit PRs too. DELETE removes all labels.                                                                  |
| Edit a PR, update its branch, request reviewers | `PATCH /pulls/{n}`, `PUT /pulls/{n}/update-branch`, `POST` and `DELETE /pulls/{n}/requested_reviewers`                                                            | Require PR write. Branch updates also need Contents write on the head repository, which the URL omits.               |
| Read and write reviews, approve, reply inline   | `GET` and `POST` on `/pulls/{n}/reviews` and `/pulls/{n}/comments`, `POST /pulls/{n}/reviews/{review_id}/events`, `POST /pulls/{n}/comments/{comment_id}/replies` | Require review access to create or submit a review or write inline comments. Either review endpoint can approve.     |
| Merge                                           | `PUT /pulls/{n}/merge`                                                                                                                                            | Explicit Namespace and Agent opt-in. GitHub enforces branch rules.                                                   |
| Inspect checks and find the failed job          | `GET /commits/{sha}/check-runs`, `GET /commits/{sha}/status`, `GET /actions/runs`, `GET /actions/runs/{id}/jobs`                                                  | A pinned SHA needs a new grant after a push. Repository-wide reads follow new heads. Check each resource permission. |
| Read the job log                                | `GET /actions/jobs/{id}/logs`                                                                                                                                     | Send no GitHub token to storage. Keep signed URLs out of output.                                                     |
| List, reply to and resolve review threads       | Fixed operations at `POST /graphql`                                                                                                                               | Check the thread belongs to the granted PR. Never authorize the GraphQL URL alone.                                   |

Bind the installation, owner and repository ID. Use `/repositories/{id}` where supported. Match the method and path, including `HEAD` where equivalent to `GET`. Grant the full operation, including the fields GitHub accepts in its body. Omit unsupported operations and show why.

**One token can cover several repositories.** A new issue in B can link to a parent in A. Require effective Issues write on every repository the token covers. If coverage is unknown or mixed, omit only [issue creation](20261123-repository-issue-creation.md). Keep the [read coverage check for PR heads](20261126-native-github-pr-publication.md).

## Interface changes

### APIs

Add optional `apiLimits` per selected repository on Agent create/edit. Show effective access. Group advanced permissions by task. Require explicit grants for triage, review and merge.

### IAM

An Installation admin can delegate and withdraw account use for a Namespace. Members need no general Client or Source administration.

### Database entities

Persist the delegation. Save effective operations and Template version with the revision. Reuse a Source only when its verified scope matches.

### Driver contracts

No changes to the public Repository Driver. Review any new Sandbox or Credential Proxy contract separately.

## Simplifications

Define each REST operation once. For example, `GET /pulls/{number}/reviews` reuses the path matcher and read check for `GET /pulls/{number}`. Intersect the selection, Namespace limits, App permissions and sandbox support. Use the result for the Console, token scope, network and credential injection. Recheck on activation, renewal and withdrawal.

Keep independent database enforcement. The draft job-log migration repeats 516 of 609 lines from the PR-read migration. Share one operation matcher and one check against the locked Source and its repository grants. Combine unpublished SQL edits and preserve shipped migrations. Run the same allow and deny cases through SQL, OCC and the runtime.

### Where the implementation gets harder

- **Two IDs.** OpenShell can expand 19 decimal widths per ID into 361 combinations. For nine PR writes on one repository, grouping endpoints with exact Rego alternatives reduced the measured policy from 413,719 to 13,179 bytes (limit 262,144). Verify credential selection, overlap and withdrawal. Stock Box's Cedar wildcard crosses `/` and matches `comments` as well as numbers. It needs a precise segment match or a handler that checks the ID.
- **Fewer calls.** [Post a review with its event](https://docs.github.com/en/rest/pulls/reviews#create-a-review-for-a-pull-request) to submit immediately. Keep the two-ID endpoint for an existing pending review. [Reply with `in_reply_to`](https://docs.github.com/en/rest/pulls/comments#create-a-review-comment-for-a-pull-request) on the ordinary review-comment POST, testing foreign targets. Keep the dedicated reply endpoint.
- **CI.** A job link skips discovery. Starting from a PR needs pagination, the head SHA and run attempt. Follow one HTTPS redirect without forwarding credentials. The storage grant must cover the actual client. Test that a second redirect cannot forward the signed URL.
- **Sidecar.** A GraphQL thread ID is opaque. A handler can authenticate the revision, check the thread's repository and PR against the live grant, run a fixed operation and return the result. It could also fetch logs without granting Agents storage access. Weigh the code this saves against deploying another credential holder, revoking its access and handling outages. Keep Git and REST independent.

[Retiring the broker](https://github.com/openclaw/openclaw-enterprise/pull/8133) and its single-ref and single-draft guarantees is a separate decision.

## Acceptance Criteria

- **AC-1 (goal 1).** With real IAM, PostgreSQL and Worker, delegate once and deploy two Agents as a member. Verify grants, Source reuse and denial of unrelated accounts and Source administration.
- **AC-2 (goal 2).** On each supported sandbox, complete the private issue workflow twice without redeploying. Verify both results at GitHub.
- **AC-3 (goals 2 and 3).** Try `gh` and a second client. Deny a foreign repo, changed owner, wrong revision, unidentified caller and wrong method or path. Test B-only and A+B issue creation, then narrow A and redeploy. Check parent links, renewal, withdrawal and peer survival. A proxy may prepare a header locally before denial. No denied request reaches the origin. No credential reaches the Agent, logs or errors. Reconcile uncertain writes before retrying.
- **AC-4 (goal 3).** List, reply to and resolve a thread. Reject arbitrary GraphQL, foreign IDs and unauthenticated callers.
- **AC-5 (goal 3).** From a private PR, find its checks, status and failed job. Verify the attempt, reported SHA and relevant failure text at GitHub. Deny foreign repos and check redirects.
- **AC-6 (goal 3).** Triage and close an issue, edit a PR, update its branch, request review, approve, submit a pending review, reply inline and merge. Read back each result. Test denied writes and branch protection.

## Delivery and verification

Test the installed workflow before changing defaults. New access takes effect on deployment. For each gap, name the runtime, the requests it cannot distinguish and the smallest fix. The complete workflow remains unverified.

Test HTTPS on both hops. Stock OpenShell 0.1.11 also accepts plaintext inside port-443 CONNECT. [OpenShell #6138](https://github.com/ai-openshell/openshell/pull/6138) tracks mandatory TLS separately.
