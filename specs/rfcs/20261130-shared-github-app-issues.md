---
status: Proposed
implementation_status: Not implemented
author: freeqaz-openai
---

# Proposal: Issues through a shared GitHub App Source

- **ID:** RFC-20261130-shared-github-app-issues
- **Created:** 2026-11-30
- **Last updated:** 2026-11-30
- **Related:** [Historical issue decision](20261123-repository-issue-creation.md) · [Proposed GitHub Connection Template](https://github.com/openclaw/openclaw-enterprise/pull/7482)

## Summary

Let a Dedicated Agent list, read and create issues through the GitHub App Source already selected for native Git. An authorized operator reviews the effective grants and deliberately deploys a new revision to gain these routes. The Agent sees a placeholder.

## Motivation

The historical path permits issue creation, but the shared Source can cover repositories the Agent cannot access. For example, creating an issue in B can add a child to a parent in ungranted C.

## Proposal

On a new deployment, the Controller verifies the selected GitHub App Source and resolves each saved grant by repository ID and canonical name. Take the least privilege allowed by the Agent grant, the registered Namespace permission, the Source's verified Issues permission and both scopes' `apiLimits`. Within each scope, use `issues` when present, otherwise `default`. Omission adds no restriction. Explicit `none` denies both actions and is the only valid default. Reject invalid or unknown limits.

| Effective grant               | Direct requests under `/repos/{owner}/{repo}`    |
| ----------------------------- | ------------------------------------------------ |
| Missing authority or `none`   | None                                             |
| Read                          | GET and HEAD on `/issues` and `/issues/{number}` |
| Contributor with Issues write | Read plus POST on `/issues`                      |

Creation includes read. For example, `apiLimits: { issues: "read" }` removes the POST. The Agent keeps its Git and pull request (PR) grants, including any eligible PR creation.

**Deployment.** Freeze the built-in Template version, Source identity and exact network and injection matches in the revision. Both policies for issue traffic must restrict the origin to `https://api.github.com:443` and the socket opener to `/usr/local/bin/gh`. Verify upstream TLS. Omit unsupported issue routes on new deployments. Never install POST unless both reads are enforceable. Block activation or renewal if a saved match loses authority, a Source is replaced or the runtime cannot enforce the rule. Restarts, retries, token renewal and automatic redeployment retain the previous route ceiling. A deliberate deployment can add eligible defaults but must preserve saved restrictions. Stop or withdraw the binding to end running access.

**Reads.** Numbered detail accepts one canonical positive decimal segment and no query. List requests may include one `page` (1–1,000,000) and one `per_page` (1–100). Reject other query parameters, duplicates and ambiguous paths. Recheck redirected reads. Stay within the original origin, repository ID and issue operation. Both [lists](https://docs.github.com/en/rest/issues/issues#list-repository-issues) and [numbered reads](https://docs.github.com/en/rest/issues/issues#get-an-issue) may return a PR's issue record even when direct PR access is disabled. Neither permits following a link to `/pulls`.

**Creation.** The trusted sender must validate all bytes before sending any HTTP request upstream. Accept only `application/json`, no query string and an uncompressed UTF-8 object of at most 16 KiB. Require a nonempty string `title` of at most 256 UTF-8 bytes. Allow one optional string `body` of at most 15 KiB. Reject duplicate decoded keys, other fields including [`parent_issue_id`](https://docs.github.com/en/rest/issues/issues#create-an-issue), ambiguous framing and redirected writes. These are proposed limits. A CLI check alone cannot enforce them. Leave POST disabled until the sender can. After an uncertain result, check GitHub before another attempt.

## Interface changes

### APIs

Permit only the GitHub routes above. No new OCE endpoint. Exclude PATs and GraphQL.

### IAM

No changes.

### Database entities

Extend validation of the frozen Template matches to cover Issues. No new entity.

### Driver contracts

Require trusted body enforcement and continuous repository identity checks before enabling the corresponding routes. Token issuance is unchanged.

## Simplifications

Reuse grants, `apiLimits`, the shared Source and Template. Add no toggle, issuer, HTTP proxy, token change or global switch.

## Acceptance Criteria

- **AC-1.** On an actual Agent using disposable repositories A (Read), B (Contributor), and C (Source-bound but ungranted), list and read issues in A and B. Create once on B and independently read it back. Capture zero forbidden origin requests for A writes and C.
- **AC-2.** Bypass the CLI instructions. Reject parent IDs, malformed bodies, unsafe pagination, plaintext, another socket opener, a stale Source and name reuse before renewal. Verify zero forbidden requests, placeholder-only credentials, unsupported-runtime refusal and no retry after an uncertain write.
- **AC-3.** Narrow B Issues to read and redeploy. Verify old routes retire, reads remain, and eligible Git/PR operations retain their prior behavior.
- **AC-4.** Start from a revision without Issues. Restart, retry, renew and automatically redeploy after the upgrade. Verify no new route. Deliberately deploy after review and verify that saved opt-outs persist even after the Source gains write.
- **AC-5.** Disable direct PR reads. Read a PR's issue record through the list and numbered detail. Allow the first request to return a redirect. Verify zero forbidden follow-ups to C or to a PR endpoint.

## Decisions before rollout

A name can be reassigned while a token still covers the new owner of that name. Demonstrate that every request still targets the verified ID, even if the name changes between renewals. Otherwise leave the affected routes disabled.

Text can mention users or link other repositories. Have an independent operator check both sides of a cross-repository reference. Block rollout if a read-only repository changes or an ungranted repository is exposed or changed.
