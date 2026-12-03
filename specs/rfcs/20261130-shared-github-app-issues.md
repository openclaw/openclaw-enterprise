---
status: Proposed
implementation_status: Not implemented
author: freeqaz-openai
---

# Proposal: Issues through a shared GitHub App Source

- **ID:** RFC-20261130-shared-github-app-issues
- **Created:** 2026-11-30
- **Last updated:** 2026-12-03
- **RFC PR:** [#7642](https://github.com/openclaw/openclaw-enterprise/pull/7642)
- **Related:** [Repository access across sandboxes](https://github.com/openclaw/openclaw-enterprise/pull/7745) · [GitHub Connection Template](https://github.com/openclaw/openclaw-enterprise/pull/7482) · [Earlier issue creation decision](20261123-repository-issue-creation.md)

<a id="problem-and-decision"></a>

## Summary

Contributor includes GitHub’s full `POST /repos/{owner}/{repo}/issues` operation. Enable it when the Agent can create issues in every repository covered by the verified installation token. A single Contributor repository is the simplest case. Any process in the authorized Agent execution can use the route. The workload never receives the real token.

## Motivation

An Agent working on B should be able to file a bug with `gh api`. Today the [shared Source](../../apps/controller/src/drivers/repo/github/access/registry.ts) drops Issues permission. [Admission](../../apps/controller/src/composition/openshell-credential-admission.ts) checks that the selected repositories match the Source, but their permissions can differ.

GitHub’s [create endpoint](https://docs.github.com/en/rest/issues/issues#create-an-issue) accepts a `parent_issue_id`. A POST to B can attach the new issue to a parent in A if the token has triage access to both. An exact URL alone cannot preserve A’s read-only grant in that case.

<a id="scope"></a>

## Goals

- **G1** — Let a Contributor file an issue with the existing repository grant. Show when creation is unavailable and why.
- **G2** — Keep each repository’s limits intact across deployment, renewal, withdrawal and replacement.
- **G3** — Support reading a known issue and listing issues as each route qualifies independently.

## Non-goals

Per-field controls, a new proxy, automatic token splitting, PAT scope discovery, GraphQL and editing existing issues.

<a id="design"></a>

## Proposal

Resolve the effective access for each repository from the saved Agent grant, Namespace ceiling, both `apiLimits` and verified App authority. Contributor is `access: "write"`. An omitted limit inherits eligible permissions. An explicit Issues limit wins over the default at its scope. The stricter of the two scopes wins.

| Repositories on the token                                          | Issue creation through that token |
| ------------------------------------------------------------------ | --------------------------------- |
| B allows Contributor and Issues write                              | B                                 |
| A and B both allow Contributor and Issues write                    | A and B                           |
| A is read-only, or either scope limits Issues on A to read or none | Neither A nor B                   |
| Actual token scope cannot be verified                              | Unavailable                       |

Apply the test to the **issued token**. If B already has a separately bound B-only token, that token can qualify independently. Withhold only the affected create route. Git, PR publication, comments, reads and other tokens keep their own eligibility checks.

### Request lifecycle

1. At deployment, OCC resolves repository IDs, canonical names, grants and the pinned GitHub Template. Admit candidate operations under the saved ceilings. TokenService requests only the required permissions for the exact selected IDs. Verify the issued token’s repository set and permissions before enabling delivery, and again at renewal. A broader or unverifiable token cannot qualify.
2. The Agent uses HTTPS. The Sandbox and Credential Proxy check the grant for that Agent execution before sending the request to GitHub. Verify GitHub’s certificate and match the admitted repository, host, method, path and query. Keep the route bound to its repository ID through rename or name reuse. Never follow a redirected write under the original grant.
3. The Agent sends ordinary GitHub JSON. GitHub decides which labels, assignees, milestones, parent links and other fields it accepts. Notifications, cross-references and repository automation can run normally. OCE does not inspect individual fields. On an uncertain write, check GitHub before retrying.

| Operation | Match under `/repos/{owner}/{repo}`        | Additional requirement                                                   |
| --------- | ------------------------------------------ | ------------------------------------------------------------------------ |
| Create    | `POST /issues`, exact collection path      | Token-wide check above and Issues write                                  |
| Read one  | `GET` or `HEAD /issues/{number}`, no query | Issues read, one positive decimal segment (1–19 digits, no leading zero) |
| List      | `GET` or `HEAD /issues`                    | Issues read, bounded pagination only                                     |

The table uses GitHub’s documented owner/name spelling. For creation, prefer `POST /repositories/{repository_id}/issues` where supported. Compile the literal verified ID into both policies. Exposing the named alias as well would require its own identity check. The client sends no query. A runtime need not reject a query on this POST if it preserves the authorized operation and target. Withhold the route if a query, override or redirect can change either without a new authorization check.

Issues write includes read authority. Shipping the exact POST does not depend on implementing numbered paths or pagination. List accepts at most one `page` (1–1,000,000) and one `per_page` (1–100). Reject ambiguous targets, encoded separators, extra segments and unsupported queries. Recheck any redirected read. Issue reads may include a PR’s issue record. Preserve explicit restrictions on shared issue/PR routes.

## Interface changes

### APIs

Extend `createAgent` and `updateAgent` to save optional `apiLimits` under `repositoryAccess.repositories[]`. Return the limits on Agent reads. Extend `listRepositoryOptions` and `listAgentRepositoryOptions` to preview effective operations and explain denials, including which repository limits a shared token. Recompute at deployment. Keep **Read-only** and **Contributor** as the primary choices. Show limits in Advanced.

### IAM

Use Namespace Agent-create permission for new Agents and Agent-update permission for edits and their respective previews. Keep Client selection subject to existing admin authority or an explicit Namespace delegation. Recheck the deployer and Agent’s access to the exact Source. No new permission to manage credentials.

### Database entities

Persist the limits on the Agent’s repository grants. The Repository compiler saves the Template ID and version, verified Source and repository IDs, and typed operation matches on the revision. Persist matching network and injection rules with `subject: "agent"`, origin, method, exact or numbered path, and query constraints. Reject unsupported versions, conflicting overlaps and mismatched rules. Keep existing binary-scoped ceilings and saved revisions unchanged.

### Driver contracts

Both [Drivers](../../docs/reference/drivers/credential-proxy.md) must enforce the saved Agent subject and the complete match before forwarding a request. The trusted proxy may fill in a header locally before it denies a request. A denied request must never reach the origin, even through a redirect or retry. Keep the token out of the workload, errors and logs. Qualify OpenShell and Box separately. Omit unsupported operations on fresh deployments. Refuse activation or renewal of an affected binding if it loses a required protection. Restart, replacement and token refresh cannot add authority. Finish Stop and verify retirement before deploying a narrower grant where the runtime requires it.

## Simplifications

One grant controls the endpoint. No extra opt-in, JSON schema or per-request OCC call. A mixed token can lose issue creation even on a writable repo. Show that limitation without blocking unrelated work.

## Acceptance Criteria

- **AC-1 (G1)** — On live GitHub, use a saved Agent with a B-only App token to create an issue. Independently read back its ID, URL and repository. Try a parent in C in the same installation but outside the issued token. Check both sides for an unauthorized link, regardless of HTTP status.
- **AC-2 (G1, G2)** — With A and B both eligible, create on each. Verify an independent HTTPS client in the same execution has the same access as `gh`. Deny an ungranted Agent, a revision without that grant and an unidentified caller. Verify no real credential is readable by the workload. Reject wrong targets and overlapping rules that widen access. Exercise query, method overrides and redirects against the actual sender and verify the effective operation and target. Do not blindly replay an uncertain POST.
- **AC-3 (G2)** — Keep both Git grants at Contributor and set `apiLimits.issues` to `read` on A. Save, reopen and preview. Complete Stop, verify withdrawal, then redeploy. Neither POST may reach GitHub through the A+B token. Verify other eligible operations and an unaffected peer still work, including after renewal.
- **AC-4 (G2)** — Deploy a revision without issue access. Restart and renew it without widening access. Admit a new revision through manual and automated deployment and verify the same eligible defaults.
- **AC-4a (G2)** — Save an explicit Issues opt-out. With a newly verified write-capable Source, verify the opt-out survives redeployment. Repeat with a Namespace limit and verify the stricter scope wins.
- **AC-5 (G3)** — Exercise issue detail and list independently, including PR issue records, redirects, pagination, invalid IDs and explicit limits. Verify the actual requests at the origin.
- **AC-6 (G2, G3)** — Repeat allowed and denied operations after Worker restart, token renewal, repository rename, name reuse, transfer and replacement. Recheck that the repository ID, owner and installation remain authorized, even if a transfer preserves the ID. Loss of enforcement must fail closed.

## Delivery and verification

Start with the exact create route on one eligible repository. Test mixed grants and renewal before widening rollout. Deliver numbered reads and listing as independent changes.

Verify TLS on both hops for the supported HTTPS request. OpenShell v0.1.11 can also relay plaintext inside CONNECT on port 443, which can expose an injected credential in transit. Issue creation can ship with this documented limitation. [OpenShell #6138](https://github.com/ai-openshell/openshell/pull/6138) proposes a policy to require TLS. Test plaintext rejection before advertising that guarantee.

On GitHub.com (API `2026-03-10`), both the named and numeric routes created issues without a redirect. For a child in B with a parent in C, a B-only App token returned `422` and created neither child nor link. With the same installation and parent, a token covering B and C returned `201` and linked the issues. An independent reader verified both sides. This is why the repository in the URL alone cannot bound the write. The installed Agent and mixed OCE grants still need verification.

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

A title/body-only contract requires trusted body validation. A CLI wrapper cannot enforce it against another client in the same Agent. Per-repository tokens could preserve creation for more mixed grants at the cost of additional issuance, routing and renewal. Revisit that tradeoff if mixed grants regularly block users.
