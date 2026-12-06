---
status: Proposed
implementation_status: Not implemented
author: freeqaz-openai
---

# Proposal: Clone public dependencies alongside managed Git

- **ID:** RFC-20261206-public-git-reads
- **Created:** 2026-12-06
- **Last updated:** 2026-12-06
- **Related:** [Repository network policy](20261119-repository-network-policy.md), [Console assignments](20261203-github-app-discovery.md)

## Summary

An Agent fixing a private application should be able to clone a public dependency
in the same workspace. Let OpenShell allow Git reads without adding the dependency
to the GitHub App or giving it an OCE credential.

## Motivation

The [local launcher](../../internal/occdev/kubernetes.go) lets Git reach
`github.com` without TLS inspection. That conflicts with managed repository
grants. Removing the rule also removes public clones. This proposal adds one
exception to the default denial of unselected repositories.

## Proposal

Use one inspected policy per Agent revision. Keep the existing Console grants,
TokenService and [credential helper](../../apps/controller/src/drivers/sandbox/openshell/driver.ts).
Add a read rule for every process, independent of whether the Agent has a grant.

| Destination on github.com | Git operation  | OCE credential               |
| ------------------------- | -------------- | ---------------------------- |
| Any repository            | Clone or fetch | None from the new rule       |
| Selected repository       | Clone or fetch | Existing Read or Write grant |
| Selected repository       | Push           | Existing Write grant only    |

The new rule has no Provider binding. It permits discovery with
`GET /*/*/info/refs?service=git-upload-pack` and object transfer with
`POST /*/*/git-upload-pack`. Each wildcard matches one path segment.
Public URLs work with or without `.git`. Managed URLs keep their exact spelling.

GitHub decides what an anonymous request can read. A private repository still
requires authentication. This option does not strip credentials a caller
supplies independently. Repository limits, including `none`, govern managed
access. Set `policy.allowPublicGitReads: false` before deploying Agents where
unselected repositories must be unreachable. Check other operator grants too.
The [stronger anonymous-only policy](0023-egress-proxy-credential-lifecycle/github-installation-access.md)
remains separate.

## Interface changes

### APIs

No changes.

### IAM

No changes. An Installation operator selects the Sandbox default.

### Database entities

No changes. Freeze the generated rule with the revision's network defaults.

### Driver contracts

Default `policy.allowPublicGitReads` to true in the OpenShell Sandbox Driver.
Local, Kubernetes, EKS and custom installations inherit the same behavior.
Set it to false to omit the generated rule. Changes apply on the next deployment.
Retire earlier revisions to remove their access.

Preserve explicit network rules. If an existing rule already covers GitHub or
occupies the generated name, omission keeps the operator's rule. Explicit true
reports the conflict. Replace an older local `source-control` passthrough before
using managed Git on the same Agent.

The Credential Proxy may compose only this exact rule with managed Git routes.
Keep checking the effective policy on activation, renewal and withdrawal.
Reject other overlaps as before. Withdrawing the App removes managed access.
The public read rule survives while its revision remains active.

## Simplifications

The same OpenShell sender handles both operations. A separate relay would add
a service to each fetch. A broad TLS passthrough would lose request inspection.
This change adds no GitHub API, SSH, Git LFS or redirect permissions.

## Acceptance Criteria

1. Omit the setting on local and cluster installations. Without an App, clone
   a public repository and fetch a later commit. Verify both URL spellings.
   Repeat with the option off
   and verify the unselected repository is unreachable.
2. Deploy one Agent with a Console-managed private Write grant. Fetch both
   repositories and push only to the selected one. Verify the public requests
   receive no OCE credential and an unselected private clone fails anonymously.
   Repeat with Read and verify the selected push fails.
3. Renew and withdraw the managed credential. Verify the effective rules,
   successful public fetch and loss of private access. Confirm unrelated network
   overlaps are still refused and previously deployed policies stay unchanged.

## Delivery and verification

Qualify the shared default on stock OpenShell and check the generated installations.
Record controlled origin observations separately from installed GitHub results.
Installed verification is pending.
