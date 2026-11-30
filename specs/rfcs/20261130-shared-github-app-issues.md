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

Let a Dedicated Agent list, read and create issues through the GitHub App Source already selected for native Git. Existing grants inherit eligible operations when the next deployment admits a new revision, whether a person or automation starts it. Restarting that revision cannot add access. The Agent sees a placeholder.

## Motivation

The historical path permits issue creation, but the shared Source can cover repositories the Agent cannot access. For example, creating an issue in B can add a child to a parent in ungranted C.

## Proposal

**Save and preview.** Add optional `apiLimits` to each entry in the Agent's [GitHub App selection](https://github.com/openclaw/openclaw-enterprise/blob/1752f19fead9a962fb79e2f4dcc35cae9517de40/packages/contracts/src/api/common.ts#L746-L760), `repositoryAccess.repositories[]`. Write it with `createAgent` or `updateAgent`, and return it on Agent reads. This changes only the saved grant. The Namespace registry, peer Agents and running revisions stay unchanged. Do not save a second policy on the Sandbox.

Extend `listRepositoryOptions` and `listAgentRepositoryOptions` to show eligible Issues permissions alongside Git. For an existing Agent, show its saved limit and the resulting read and create permissions. The Agent editor and deployment review must show these permissions beside Git, including inherited access, explicit limits and whether issue reads expose PR issue records. Admission still recomputes the grants.

**Admission.** On a new deployment, the Controller verifies the selected GitHub App Source and resolves each saved grant by repository ID and canonical name. Take the least privilege allowed by the Agent grant, the registered Namespace permission, the Source's verified Issues permission and both scopes' `apiLimits`. Within each scope, use `issues` when present, otherwise `default`. Omission adds no restriction. Explicit `none` denies both actions and is the only valid default. Reject invalid or unknown limits.

| Effective grant               | Direct requests under `/repos/{owner}/{repo}`    |
| ----------------------------- | ------------------------------------------------ |
| Missing authority or `none`   | None                                             |
| Read                          | GET and HEAD on `/issues` and `/issues/{number}` |
| Contributor with Issues write | Read plus POST on `/issues`                      |

Creation includes read. For example, `apiLimits: { issues: "read" }` removes the POST. The Agent keeps its Git and pull request (PR) grants, including any eligible PR creation.

**Deployment.** Extend the [built-in GitHub Template](https://github.com/openclaw/openclaw-enterprise/pull/7482) in a new immutable version. At admission, the Repository compiler applies the saved limits and emits a typed match for each allowed operation. Save the Template ID and version, Source identity and grants with their saved limits on the revision's Repository binding. Persist each `github-issues-v1` match identically in the network and injection policies. It binds the verified repository ID and canonical name, origin, socket opener and operation (`list`, `detail` or `create`). The version fixes the methods, path, query, body and redirect rules below. Never substitute a subtree or drop a restriction.

**Enforcement.** Both policies for issue traffic must restrict the origin to `https://api.github.com:443` and the socket opener to `/usr/local/bin/gh`. Verify upstream TLS. Omit unsupported issue routes on new deployments. Never install POST unless both reads are enforceable. Block activation or renewal if a saved match loses authority, a Source is replaced or the runtime cannot enforce the rule. At each new revision admission, recompute the Read and Contributor defaults against saved limits, installed capabilities and current upstream authority. No additional opt-in is required. Reusing the same revision, including after restart, retry, replacement or token renewal, must respect its frozen ceiling. Stop or withdraw the binding to end running access.

**Reads.** Numbered detail uses the Template's single positive decimal segment (1 to 19 digits, no leading zero) and accepts no query. List requests may include one decimal `page` (1–1,000,000) and one decimal `per_page` (1–100), in either order. Reject other parameters, duplicates, encoded separators, extra segments and ambiguous targets. Forward the same canonical target that passed the match. Recheck redirected reads. Stay within the original origin, repository ID and issue operation. Both [lists](https://docs.github.com/en/rest/issues/issues#list-repository-issues) and [numbered reads](https://docs.github.com/en/rest/issues/issues#get-an-issue) may return a PR's issue record even when direct PR access is disabled. Neither permits following a link to `/pulls`.

**Creation.** The trusted sender must validate all bytes before sending any HTTP request upstream. Accept only `application/json`, no query string and an uncompressed UTF-8 object of at most 16 KiB. Require a nonempty string `title` of at most 256 UTF-8 bytes. Allow one optional string `body` of at most 15 KiB. Reject duplicate decoded keys, other fields including [`parent_issue_id`](https://docs.github.com/en/rest/issues/issues#create-an-issue), ambiguous framing and redirected writes. These are proposed limits. A CLI check alone cannot enforce them. Leave POST disabled until the sender can. If the outcome is unknown, report it and do not retry. Reconcile the original request. Another attempt requires confirmation that it created no issue and that the caller still has permission. An inconclusive search leaves the outcome unknown.

## Interface changes

### APIs

Extend the existing save and preview payloads as above. Exclude PATs and GraphQL.

### IAM

Keep the existing checks. Creating and previewing choices for a new Agent require Agent create in the Namespace. Editing and listing choices for an existing Agent require update on that Agent. Selecting or changing the GitHub App Client also requires Installation administer. At deployment, recheck the deployer and Agent against the exact Source.

### Database entities

Allow `apiLimits` on the saved GitHub App grants. Validate the revision against the pinned Template, saved ceilings and granted repository identity. Reject unknown versions or operations, mismatched network and injection rules, and creation without both reads. No new entity.

### Driver contracts

Sandbox enforces the network match and Credential Proxy enforces the same match before injection. Both must support the saved version, HTTPS, socket opener, exact methods, numbered path, bounded query and redirect checks. Reject overlapping rules that bypass a check. Require continuous repository identity checks and trusted validation of the complete create body before forwarding. Before activation or reconfiguration, the Worker revalidates the saved matches against the pinned Template, current authority and both Drivers. Refuse unsupported saved matches. Token issuance is unchanged.

## Simplifications

Reuse grants, `apiLimits`, the shared Source and Template. Add no toggle, issuer, HTTP proxy, token change or global switch.

## Delivery order

1. **Read one known issue.** Save the per-repository limit, show the effective grant, and persist the numbered detail match. Verify a real Agent can read a known issue in A and B. Deny C before forwarding. With Issues set to `none`, deny that same read. Repeat after replacement. Keep list and POST absent.
2. **List issues.** Add the collection read only after both Drivers enforce the pagination rules. Check the list and numbered detail expose only the approved repository, including the agreed treatment of PR issue records.
3. **Create an issue.** Add POST only where both reads work and the sender can validate the full body. Independently verify the new issue on B and zero forbidden writes on A and C.

A missing later operation does not block an earlier one. Show only the operations the deployment can actually enforce.

## Acceptance Criteria

- **AC-1.** On an actual Agent using disposable repositories A (Read), B (Contributor), and C (Source-bound but ungranted), list and read issues in A and B. Create once on B and independently read it back. Capture zero forbidden origin requests for A writes and C.
- **AC-2.** Bypass the CLI instructions. Reject parent IDs, malformed bodies, unsafe pagination, plaintext, another socket opener, a stale Source and name reuse before renewal. Verify zero forbidden requests, placeholder-only credentials, unsupported-runtime refusal and no retry after an uncertain write.
- **AC-3.** Save `apiLimits: { issues: "read" }` on B for one Agent. Verify the editor and deployment review show the saved limit and read without create, while the unrestricted peer shows inherited creation. Complete Stop and verify withdrawal of the old routes before deploying the narrower revision. Verify list and detail still work, POST never reaches GitHub, and eligible Git and PR operations are unchanged. A peer Contributor in the same Namespace without the limit can still create.
- **AC-4.** Start from a revision without Issues. Upgrade, restart, retry, replace the Worker and renew the token for that same revision. Verify the revision ID is unchanged and no new route appears. Complete Stop where required. Have automation deploy a new revision with unchanged grants. Verify a new revision ID and the newly eligible numbered read, with no manual opt-in. Compare a manual deployment from the same starting state.
- **AC-4a.** With a Source verified for Issues read, save `apiLimits: { issues: "none" }` on one Contributor grant. Complete Stop and verify withdrawal. Select a newly verified Source with Issues write for that repository and an unrestricted Contributor repository. Check the saved opt-out in preview. Deploy a new revision automatically. Verify no issue route for the opted-out repository and only supported operations for the other, including creation once available. A changed permission map on the old Source is stale.
- **AC-5.** Disable direct PR reads. Read a PR's issue record through the list and numbered detail. Allow the first request to return a redirect. Verify zero forbidden follow-ups to C or to a PR endpoint.
- **AC-6.** Restart or replace the Worker and reload a revision with issue matches. Verify that numbered detail and bounded pagination still work. Confirm extra segments and duplicate or out-of-range parameters never reach GitHub. Refuse activation if either Driver cannot enforce the saved version.

## Scope and rollout checks

Issue reads can return a PR's issue record. This is part of the read grant. It never overrides a restriction on direct PR routes. A shared read setting is acceptable only if it preserves that restriction. Issue creation and PR writes stay independent.

A name can be reassigned while a token still covers the new owner of that name. Demonstrate that every request still targets the verified ID, even if the name changes between renewals. Otherwise leave the affected routes disabled.

Text can mention users or link other repositories. Have an independent operator check both sides of a cross-repository reference. Block rollout if a read-only repository changes or an ungranted repository is exposed or changed.
