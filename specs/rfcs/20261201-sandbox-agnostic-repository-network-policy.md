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

Give coding Agents a pragmatic 2-level (**`read`** / **`write`**) Git and GitHub REST network-ACL model across **both OpenShell and Strands Box**. A member selects repositories once so an Agent can read private issues, inspect CI checks and logs, push fixes, open pull requests (PRs) and, with `write`, do anything GitHub's REST API offers on that repository's issues and pull requests, including comment, triage, review, approve and merge. This needs no broker, custom binary or GraphQL or body-inspection proxy and keeps credentials outside the workload. Finer-grained permissions can follow later.

## Motivation

An administrator still assigns a GitHub account to each Agent. Before this RFC's REST expansions, [managed Git and GitHub access](../../docs/reference/repository-credentials/access-levels.md) let an eligible Agent open a PR or file an issue, but not post the PR link on an issue, triage labels or assignees, inspect commit checks, or submit reviews across both Sandboxes. Listing endpoints one at a time adds disproportionate complexity (per-operation switches, a path grammar for numbered routes, body or GraphQL inspection). Two levels, with `write` covering a repository's whole issue and pull request API, need none of it.

<a id="scope"></a>

## Goals

1. An admin approves a GitHub account and repositories once per Namespace. Members deploy Agents without handling keys, selecting only **`read`** or **`write`** per repository grant.
2. Any process in the approved Agent revision can use its grant on **both OpenShell and Strands Box**. Other revisions cannot borrow it. The credential stays outside the workload.
3. Cover the high-value `read` and `write` Git and GitHub REST operations cleanly in both Sandboxes' native policy engines, and explicitly defer higher-tier or overly complex operations.

<a id="design"></a>

## Proposal

[Console discovery](20261203-github-app-discovery.md) already supports assigning a GitHub account to each Agent. Keep a single 2-level grant model everywhere: **`read`** (Read-only) and **`write`** (Read-Write). The Console starts new selections at Read/write Git when available, and the member can choose Read-only before saving; saved choices are preserved.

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

The [default for public Git clones](20261206-public-git-reads.md) (`github-public-git`, with admin opt-out) supplies no managed credential and is implemented on `main` across OpenShell ([#8259](https://github.com/openclaw/openclaw-enterprise/pull/8259), [#8260](https://github.com/openclaw/openclaw-enterprise/pull/8260)) and Strands Box ([#8596](https://github.com/openclaw/openclaw-enterprise/pull/8596)).

### Supported operations (`read` and `write`)

Every operation below targets **both OpenShell and Strands Box** under the two access levels and requires a matching grant and runtime support (except the public default). REST paths use the repository prefix `/repos/{owner}/{repo}`. Reads on `/issues/**`, `/pulls/**`, `/commits/**`, `/check-runs/**` and `/check-suites/**` also admit `/repositories/{id}/**` (`GET` only), so `gh api --paginate` works for each of them.

**Grant reads by repository.** With `read` (or `write`) access to repository B, an Agent can read any issue, PR, commit check, or Actions run in B—including ones opened or triggered after deployment. Repository A and ungranted API families stay outside the grant.

| Level              | Status  | Task                                                                                                           | GitHub API                                                                  | Permission or constraint                                                                                                                                                                  |
| ------------------ | ------- | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public default     | Current | Clone and fetch public repositories                                                                            | `github-public-git` ([RFC-20261206](20261206-public-git-reads.md))          | Enabled by default across OpenShell and eligible Strands Box Sandboxes with admin opt-out; supplies no managed credential.                                                                |
| `read` (+ `write`) | Current | Clone and fetch private repositories                                                                           | Git smart HTTP read refs                                                    | Contents read.                                                                                                                                                                            |
| `read` (+ `write`) | Current | Read issues, PRs, comments, reviews and files                                                                  | `GET /issues/**`, `GET /pulls/**`                                           | [Private reads](../../docs/reference/repository-credentials/access-levels.md#reading-private-issues-and-pull-requests) require both Issues and PR read on every repository on the token.  |
| `read` (+ `write`) | Current | Read Actions runs, jobs, artifacts and job logs                                                                | `GET /actions/runs/**`, `GET /actions/jobs/**`, `GET /actions/artifacts/**` | [Actions read](../../docs/reference/repository-credentials/access-levels.md#github-actions-download-egress) covers log downloads via one HTTPS redirect. Send no GitHub token to storage. |
| `read` (+ `write`) | Current | Inspect commit checks and statuses                                                                             | `GET /commits/**`, `GET /check-runs/**`, `GET /check-suites/**`             | [Checks and statuses reads](../../docs/reference/repository-credentials/access-levels.md#commit-checks-and-statuses-reads): `commits/**` when the App grants Checks or Commit statuses read; `check-runs/**` and `check-suites/**` when it grants Checks read. |
| `write`            | Current | Push commits and branches                                                                                      | Git smart HTTP push                                                         | Contents write.                                                                                                                                                                           |
| `write`            | Current | Open a pull request                                                                                            | `POST /pulls`                                                               | PR write plus [PR head read coverage](20261126-native-github-pr-publication.md). Asking for a draft does not enforce draft-only.                                                          |
| `write`            | Current | Create an issue                                                                                                | `POST /issues`                                                              | Require Issues write on every repository on the token ([RFC-20261123](20261123-repository-issue-creation.md)).                                                                            |
| `write`            | Current | Work on issues: comment (also on PRs), edit, close, label, assign, lock, link; edit or delete comments         | `POST`, `PATCH`, `PUT`, `DELETE /issues/**`                                 | Issues write and the [rule for both write subtrees](#one-token-several-repositories) (GitHub's `/issues/**` endpoints also mutate PRs). Exact `POST /issues` keeps its own rule.          |
| `write`            | Current | Work on pull requests: edit, close, request reviewers, review, approve, dismiss, reply, update the branch, merge | `POST`, `PATCH`, `PUT`, `DELETE /pulls/**`                                  | The [rule for both write subtrees](#one-token-several-repositories). Merge uses the grant's Contents write. Branch protection and rulesets decide what merges.                            |

Bind the installation, owner, and repository ID. A rule is a method and an exact path or a repository family prefix: reads match `GET`, writes match `POST`, `PATCH`, `PUT` and `DELETE`, and `HEAD` is refused. A `write` grant covers every operation GitHub serves under `/issues/**` and `/pulls/**`, including later additions and any body field. Omit operations the App installation or Namespace limit does not authorize.

<a id="one-token-several-repositories"></a>

**One token can cover several repositories.** A write on repository B can reference an object in repository A (a parent issue, sub-issue, dependency or link), and `/issues/**` writes also change PRs. So the `/issues/**` and `/pulls/**` write subtrees follow one rule: each is admitted only when every repository on the token is `write`, PR creation is admitted on every one of them, and the read families are admitted. The `/issues/**` subtree also needs Issues write. An Agent with `read` on A and `write` on B on one token keeps its reads and per-repository Git access but gets neither write subtree. Creating a PR keeps its per-repository gate and the [read coverage check for PR heads](20261126-native-github-pr-publication.md); creating an issue keeps its [uniform Issues write check](20261123-repository-issue-creation.md). `PUT /pulls/{n}/update-branch` writes to the PR's head repository when the token covers it.

### Intentionally deferred

The following capabilities are explicitly out of scope for the 2-level network-ACL design:

- **GraphQL (`/graphql`) and review-thread resolution:** A single endpoint mixes reads, mutations, and repositories; enforcing repository and permission boundaries requires GraphQL AST and variable inspection. `gh pr` and `gh issue` write subcommands use GraphQL, so Agents use `gh api`.
- **Request-body inspection and per-operation limits:** OCE cannot enforce draft-only PRs, block `APPROVE`, block merges or comment deletion, or validate `sub_issue_id` or `in_reply_to`. Use branch protection, rulesets, `CODEOWNERS` and required review by people. A level between `read` and `write` is a possible later addition.
- **Granular per-operation ACL switches (>2 levels), GitHub Plugins/Connection Templates, and high-privilege writes:** No per-endpoint toggle matrix, Plugin/Template operation catalogs, or admin, settings, secrets, workflow-dispatch, or releases writes. Request-aware control, such as telling an approval from a comment, GraphQL and tool-level limits, belongs to that later Plugin layer.

## Interface changes

### APIs

Keep two repository access levels (**`read`** and **`write`**). Intersect the selection, Namespace/Installation limits, GitHub App permissions, and Sandbox Driver support to derive effective operations. Keep the existing [`apiLimits`](../../packages/contracts/src/repository-network-policy.ts) only for backward-compatible narrowing (a limit can narrow access, never grant it); do not add new per-operation switches. The Console states what each level includes where an administrator grants it.

### IAM

An Installation admin delegates an account to a Namespace by granting it repositories, and withdraws it by removing them. An Agent editor in that Namespace may then assign the account to an Agent. Members need no general Client or Source administration.

### Database entities

No new entity: the Namespace's repository grants are the delegation. Save effective operations with the revision. Reuse a Source only when its verified scope matches.

### Driver contracts

No changes to the public Repository Driver. Review any new Sandbox or Credential Proxy contract separately.

## Simplifications

Keep the route set a short built-in list in core and intersect selection, Namespace limits, App permissions, and Sandbox support. Reuse that computed set for the Console, token scope, network rules, and credential injection, and recheck on activation, renewal, and withdrawal.

Keep independent database enforcement. Compare each request with the locked Source and repository grants, preserve released migrations, and run the same conformance cases through SQL, OCC, and both Sandboxes.

### REST in place of GraphQL subcommands

Collect inline findings locally, then [submit the review](https://docs.github.com/en/rest/pulls/reviews#create-a-review-for-a-pull-request) in one call:

```http
POST /repos/acme/site/pulls/42/reviews
Content-Type: application/json

{"event":"REQUEST_CHANGES","body":"Please cover the empty case."}
```

Supply `event` (`APPROVE`, `COMMENT`, or `REQUEST_CHANGES`), optional inline `comments`, and `commit_id`. Omitting `event` creates a pending review, which the Agent can submit (`POST …/reviews/{review_id}/events`) or delete.

[Reply inline](https://docs.github.com/en/rest/pulls/comments#create-a-review-comment-for-a-pull-request) through the single-ID review-comment route using the root comment ID:

```http
POST /repos/acme/site/pulls/42/comments
Content-Type: application/json

{"body":"Added the regression test.","in_reply_to":781}
```

To remove one label, send the remaining set with `PUT /issues/{n}/labels`; `DELETE …/labels/{name}` fails on Strands Box for names that need percent-encoding.

### Sandbox compilation and runtime checks

Write routes use the terminal-subtree selector that reads use and add no path grammar. **OpenShell** adds the four write methods to the endpoint that carries the `GET` rules and keeps denying `HEAD`. **Strands Box** adds them to the same Cedar family predicate, escape guard and `box.toml` prefix.

Additional runtime checks on both Sandboxes:

- **Reads.** Reuse repository-bounded `GET` prefixes (`GET /issues/**`, `GET /pulls/**`, `GET /commits/**`, `GET /check-runs/**`, `GET /check-suites/**`, `GET /actions/runs|jobs|artifacts/**`) on `/repos/{owner}/{repo}`, and the issue, pull request, commit and check families with `GET` only on `/repositories/{id}`. Verify normalized descendants, credential selection alongside writes, and denial outside the prefix.
- **CI logs.** Starting from a PR requires pagination, head SHA, and run attempt. Follow one HTTPS redirect to storage. No further host is admitted, and the storage request carries no GitHub credential.

[Retiring the broker](https://github.com/openclaw/openclaw-enterprise/pull/8133) and its single-ref and single-draft guarantees is a separate decision.

## Acceptance Criteria

- **AC-1 (goal 1).** With real IAM, PostgreSQL, and Worker, delegate once and deploy two Agents as a member using `read` and `write`. Verify grants, Source reuse, and denial of unrelated accounts and Source administration.
- **AC-2 (goal 2).** On both OpenShell and Strands Box, complete the private issue workflow (read issue, push fix, open PR, comment link on issue) twice without redeploying. Verify results at GitHub.
- **AC-3 (goals 2 and 3).** Exercise `gh` and a second HTTPS client. Deny foreign repos, changed owner, wrong revision, unidentified caller, and wrong method or path (including plain and encoded traversal out of a repository family, write methods on a `read` repository, and write methods on `/repositories/{id}`). Test B-only and A+B issue writes, then narrow A and redeploy. Check renewal, withdrawal, and peer survival. No denied request reaches origin; no credential reaches the Agent, logs, or errors.
- **AC-4 (goal 3).** From a private PR on both Sandboxes, inspect commit checks, commit statuses, and failed Actions jobs/logs. Push again and read the new run without redeploying. Verify foreign repo denial and single-hop storage redirects without credential leakage.
- **AC-5 (goal 3).** On both Sandboxes with `write`, comment on and close an issue, change labels, edit a PR, request reviewers, review with inline comments, approve, reply, and merge a PR its branch protection allows. Confirm a protected branch refuses a merge that lacks required reviews, and that `/graphql`, writes on a `read` repository and writes outside the two families are denied.

## Delivery and verification

Landed on `main`:

- [#8229](https://github.com/openclaw/openclaw-enterprise/pull/8229): any process in a newly deployed OpenShell Sandbox can [open a PR](../../docs/reference/repository-credentials/access-levels.md#pull-request-creation) with the required grant; earlier revisions keep the `gh` restriction until redeployment.
- [#8598](https://github.com/openclaw/openclaw-enterprise/pull/8598): [commit checks and statuses reads](../../docs/reference/repository-credentials/access-levels.md#commit-checks-and-statuses-reads) and numeric `/repositories/{id}/**` pagination on OpenShell and Strands Box.
- [#8634](https://github.com/openclaw/openclaw-enterprise/pull/8634): [issue and PR write subtrees](../../docs/reference/repository-credentials/access-levels.md#writing-issues-and-pull-requests) (`POST`, `PATCH`, `PUT`, `DELETE` on `/issues/**` and `/pulls/**`) across OpenShell and Strands Box.
- [#8579](https://github.com/openclaw/openclaw-enterprise/pull/8579): GitHub REST Skill guidance for finding failed Actions jobs and logs from a PR (live end-to-end verification remains open).
- [#8259](https://github.com/openclaw/openclaw-enterprise/pull/8259), [#8260](https://github.com/openclaw/openclaw-enterprise/pull/8260), and [#8596](https://github.com/openclaw/openclaw-enterprise/pull/8596): default [public Git reads](../../docs/reference/repository-credentials/public-git-reads.md) (`github-public-git`, [RFC-20261206](20261206-public-git-reads.md)) across OpenShell and Strands Box.

Open PRs for the remaining goals:

- [#8632](https://github.com/openclaw/openclaw-enterprise/pull/8632): member account assignment through Namespace repository grants (Goal 1).
- [#8378](https://github.com/openclaw/openclaw-enterprise/pull/8378): Console 2-level Write UX.
- [#8642](https://github.com/openclaw/openclaw-enterprise/pull/8642): OpenShell Actions whole-workload `/**` routes and download grants (Goal 2). Until it lands, OpenShell Actions access still requires `/usr/local/bin/gh`; Strands Box already applies its grants to the whole Agent revision.

Test HTTPS on both hops. Stock OpenShell 0.1.11 also accepts plaintext inside port-443 CONNECT. [OpenShell #6138](https://github.com/ai-openshell/openshell/pull/6138) tracks mandatory TLS separately.
