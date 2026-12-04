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

Give an Agent a private issue URL. It reads the discussion, pushes a fix, opens a draft PR, checks the PR, and posts the link on the issue. Give it a second issue in the same repository without redeploying.

Keep Git in OpenClaw Control Plane (OCC). Define GitHub REST operations in the [GitHub Connection Template](https://github.com/openclaw/openclaw-enterprise/pull/7482). Use the same repository selection, credential and sandbox for both. Start with that workflow. Verify issue creation and failed job logs separately so either can ship independently.

<a id="scope"></a>

## Goals

1. An admin approves the GitHub account and repositories once for a Namespace. An authorized member can then create, edit and deploy an Agent without handling a key or asking the admin to assign each Agent.
2. The Agent can complete the issue workflow within its grant. Other Agents cannot borrow it. No process in the Agent can read the credential.
3. A Contributor can file an issue, and an Agent with Actions read access can retrieve a failed job log.

<a id="design"></a>

## Proposal

[Console discovery](20261203-github-app-discovery.md) already lets an admin approve repositories and assign an account to an individual Agent. Let the admin delegate that account to the Namespace explicitly. Keep **Read-only** and **Contributor** as the two choices. Default new selections to Contributor where allowed. Show what the deployed Agent can do and why a requested operation is unavailable.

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

The dashed step is proposed. Git and eligible PR creation already use the native path. The shared GitHub App Source still needs the additional REST operations below. OCC checks access at deployment. The proxy enforces the saved policy locally on each request. For new Agent-scoped grants, let any process in that revision use the admitted operations. Existing binary-scoped grants keep their limits.

| User task                     | GitHub request relative to the verified repository                                | What to ship                                                                                                                                                                                              |
| ----------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read the issue and discussion | `GET /issues/{n}`, `GET /issues/{n}/comments`                                     | Read a private issue and page through comments. GitHub serves PRs through these paths too.                                                                                                                |
| Push and open a PR            | Git, `POST /pulls`                                                                | Reuse the existing Contributor path. Ask GitHub for a draft. The grant does not enforce draft-only.                                                                                                       |
| Check the PR                  | `GET /pulls/{n}`                                                                  | Re-read the private PR after it changes. The create response only proves its initial state.                                                                                                               |
| Reply with the PR link        | `POST /issues/{n}/comments`                                                       | Post an ordinary comment. Inline review threads use a different API.                                                                                                                                      |
| File an issue                 | `POST /issues`                                                                    | Allow the full create request for eligible Contributors. GitHub checks optional fields.                                                                                                                   |
| Read a failed job             | `GET /actions/runs`, `GET /actions/runs/{id}/jobs`, `GET /actions/jobs/{id}/logs` | These reads cover the repository. The helper selects a failed job for the head SHA and returns a bounded diagnostic when available. Keep the token off storage requests and the signed URL out of output. |

Bind the installation, owner and immutable repository ID. Use the numeric `/repositories/{id}` prefix where supported. Match the method and exact path shape. A number occupies one segment. Honor both resource limits on shared issue/PR paths. OpenShell and Strands Box qualify each operation independently. Stock Box cannot reliably express an arbitrary numeric segment with a Cedar wildcard. Omit unsupported operations and keep working Git access.

**One token can cover several repositories.** GitHub can link a new issue in B to a parent in A. Allow creation only if the Agent has effective Issues write on every repository the token covers. If coverage is unknown or A is read-only, omit just issue creation on that token. Keep the equivalent read coverage check for PR heads. See [issue creation](20261123-repository-issue-creation.md) and [native PR publication](20261126-native-github-pr-publication.md).

Worker rechecks authority before activation and renewal. New capabilities take effect on deployment. Revocation blocks further delivery and retires affected access. Verify withdrawal on the running Agent, including tokens cached until expiry. If a write loses its response, reconcile with GitHub before retrying.

## Interface changes

### APIs

Reuse Agent create, edit and deploy. Add optional `apiLimits` to each selected repository on the Agent. Show effective access on readback. No new permission switch per endpoint.

### IAM

An Installation admin explicitly grants or withdraws the Namespace delegation. Agent editors use the approved account within its ceilings without general Client or Source administration.

### Database entities

Persist the delegation and the effective operations and Template version with their owners. Keep saved revisions unchanged. Reuse a Source only when the verified scope matches.

### Driver contracts

No changes to the public Repository Driver. GitHub-specific operations belong to the Template. Review any new Sandbox or Credential Proxy contract separately.

## Simplifications

Use stock `gh api` or HTTPS for REST. No new service handles routine requests. Defer labels, assignment, PR edits, approvals and merges. The [collaborator design](https://github.com/openclaw/openclaw-enterprise/blob/e4ea94c06d45e242390a6fd5c2fb1b31f07bf676/specs/rfcs/20261201-sandbox-agnostic-repository-network-policy.md) records those options and upstream Box gaps.

A small sidecar is worth testing if an operation needs information the proxies cannot check. For example, resolving a review thread requires proving that an opaque GraphQL thread ID belongs to the granted PR. Prove an authenticated caller, a fixed operation, token custody and withdrawal before depending on it. Keep Git and REST usable if that experiment is down. Decide separately whether to [retire the broker](https://github.com/openclaw/openclaw-enterprise/pull/8133) and give up its single-ref and single-draft limits.

## Acceptance Criteria

- **AC-1 (goal 1).** With real IAM, PostgreSQL and Worker, delegate once. A member deploys two Agents. Verify exact grants and refusal of unrelated accounts and direct Source administration.
- **AC-2 (goal 2).** On each supported sandbox, use a saved Agent for the private issue → push → PR → readback → comment workflow twice without redeploying. Verify both results independently at GitHub.
- **AC-3 (goals 2 and 3).** Verify the same permitted request via `gh` and another client in that Agent. Deny a foreign repository, replaced owner, ungranted revision, unidentified caller, wrong method and wrong path. Test B-only and A+B issue creation, then narrow A and redeploy. Verify no cross-repository parent outside the grant. Exercise renewal and withdrawal while a peer keeps working. A trusted proxy may prepare a header before denial. No denied request reaches the origin and no credential reaches the workload, logs or errors, including on redirects and retries.
- **AC-4 (separate experiment).** For review threads, verify repository, PR and thread membership on list, reply and resolve. Reject arbitrary GraphQL, foreign IDs and unauthenticated callers.
- **AC-5 (goal 3).** For a failed private job, verify the run, attempt and failing output at GitHub. State which SHA the run reports. Do not infer what the job checked out. Deny foreign repositories and verify credential-free download redirects.

## Delivery and verification

Review issue creation, private PR reads, discussion and failed logs as separate changes. Use a shared matcher only where a real caller needs it. Require the installed workflow before changing defaults. Report the sandbox, operations and denials actually exercised. The full workflow remains unverified.

Verify HTTPS on both hops. Stock OpenShell 0.1.11 also accepts plaintext inside port-443 CONNECT. [OpenShell #6138](https://github.com/ai-openshell/openshell/pull/6138) tracks mandatory TLS. This limits what we can promise about enforcement and does not block testing the HTTPS workflow.
