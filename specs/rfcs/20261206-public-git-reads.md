---
status: Proposed
implementation_status: Not implemented
author: freeqaz-openai
---

# Proposal: Clone public dependencies alongside managed Git

- **ID:** RFC-20261206-public-git-reads
- **Created:** 2026-12-06
- **Last updated:** 2026-12-07
- **RFC PR:** [#8253](https://github.com/openclaw/openclaw-enterprise/pull/8253)
- **Related:** [Repository network policy](20261119-repository-network-policy.md),
  [Console assignments](20261203-github-app-discovery.md)

## Summary

Let an Agent clone a public GitHub dependency while it works on a private
repository. Enable public clone and fetch by default for new OpenShell Agent
revisions unless the Installation operator opts out or has a conflicting rule. Keep
managed credentials and push access specific to selected repositories.

## Motivation

The [local launcher](../../internal/occdev/kubernetes.go) gives Git a TLS
passthrough to GitHub. The managed quickstart removes it so OpenShell can inspect
requests before supplying credentials. That also removes the route to public
dependencies outside the GitHub App installation.

## Proposal

Apply this default to the
[OpenShell Sandbox Driver](../../docs/reference/drivers/openshell-sandbox.md) on
Kubernetes Compute, including local clusters, for dedicated Codex and native
OpenClaw. Other Sandbox Drivers and deployments without OpenShell keep their current
behavior.

### Public reads

Any process in the Sandbox can use the generated `oce-public-git-reads` rule.
Inspect TLS on `github.com:443` and enforce the REST rules with
`enforcement: enforce`. Match one segment each for owner and repository. Accept URLs
with or without the `.git` suffix.

- Discovery permits `GET` and `HEAD` on `/{owner}/{repo}/info/refs` with
  `service=git-upload-pack`. OpenShell includes `HEAD` in the `GET` match.
- Fetch permits `POST /{owner}/{repo}/git-upload-pack`.

This rule has no credential Provider. GitHub decides which requests succeed. A
caller can supply its own credentials, including for an unselected private
repository. Even a managed repository limit of `none` leaves this route available.
An [anonymous-only policy](0023-egress-proxy-credential-lifecycle/github-installation-access.md)
would need stronger controls.

### Managed access

[Managed Git](../../docs/reference/repository-credentials/access-levels.md#native-git-delivery)
requires the paired OpenShell Credential Proxy and a supported TokenService model
Source. Dedicated OpenClaw also requires service mode.

For [Console setup](../../docs/guides/repository-credentials.md#register-the-app),
install a GitHub App on the required repositories. An Installation administrator
registers the App as a Client, approves the GitHub installation, grants the
Namespace Read or Write and assigns the account and Client to the Agent. An
authorized editor selects repositories and deploys the Agent.

Keep the Provider on the exact managed `.git` routes. Read and Write allow fetch.
Only Write allows push. The public rule adds no push, API, SSH, Git LFS or redirect
permissions.

## Interface changes

### APIs

No changes.

### IAM

No changes.

### Database entities

No changes. Save the rule with the Agent revision's network defaults.

### Driver contracts

The OpenShell Driver reads
`drivers.sandbox.configuration.policy.allowPublicGitReads` when admitting a new
revision, including automatic deployments. A conflict means an Installation rule
uses the generated name or could overlap `github.com:443`.

| Setting | No conflict   | Conflict                 |
| ------- | ------------- | ------------------------ |
| Omitted | Add the rule  | Omit the rule            |
| `true`  | Add the rule  | Reject the configuration |
| `false` | Omit the rule | Omit the rule            |

Always preserve operator rules. To restrict Git to selected repositories, opt out,
check other grants and retire earlier revisions that retain access. Remove an older
`source-control` passthrough before combining public and managed Git.

On fresh local OpenShell installations, `occ dev up` drops the generated
passthrough. Both the Kubernetes-only and Compose control plane profiles use the
public read default. Only the Kubernetes-only profile configures the Console-managed
GitHub Backend and Repository Driver by default. Its Gateway requires authentication.
The Compose profile permits unauthenticated Gateway users. Neither profile supplies
an App or grants. Reusing an Installation preserves its configuration.

Both the Driver and the local `--sandbox-network-policy-file` accept
`networkPolicies: []` with an optional `allowPublicGitReads` beside the list. The
plugin quickstart uses the Kubernetes-only profile and requires exactly one
`codex-plugin-artifacts` rule. It preserves repository settings and refuses to edit an
Installation unless one GitHub Backend selects the configured Repository Driver.

At admission, staging, activation, renewal and withdrawal, the Sandbox and
Credential Proxy may combine managed Git with the public rule only if it exactly
matches the revision’s saved rule and has no Provider binding. Reject other
overlaps, including conflicting Agent additions. Read back the effective policy and
Provider bindings after changes. A matching rule name alone is insufficient.

On [withdrawal](../../docs/guides/credential-proxy.md#withdraw-repository-access),
the Worker removes the managed routes and detaches the Git Provider. Until it
confirms removal or runtime retirement, withdrawal stays pending and access can
continue. Preserve the saved public rule if the revision keeps running. Deploy a new
revision to restore managed access.

## Simplifications

Reusing OpenShell avoids a separate public Git relay. Keeping the simpler
passthrough would prevent request inspection on the shared destination.

## Acceptance Criteria

- **AC-1. Defaults.** Inspect generated and effective policy on fresh local and
  cluster installations with the option omitted and disabled. Check that the
  launcher accepts an empty list and adds no passthrough in either local profile.
  Verify that only the Kubernetes-only profile selects managed GitHub by default.
  Check that the quickstart preserves explicit rules. With the default and no App, clone and
  fetch a later commit with both URL spellings. With the option off and no other
  grant, verify OpenShell blocks both. Exercise the conflict table. Changing the
  default must leave existing revisions unchanged.
- **AC-2. Enforcement.** At a controlled HTTPS origin, observe discovery (including
  `HEAD`) and fetch without an OCE credential. For push discovery, push transfer and
  unrelated paths without a grant, require an OpenShell denial and zero origin
  requests. Deploy with Read, then Write, on a private repository. Fetch it and an
  unselected public dependency each time. Verify managed credentials reach only the
  selected routes. An unselected private fetch must fail without another credential.
  Require the same push denial with Read and a successful push to the selected
  repository with Write.
- **AC-3. Withdrawal.** Select a public and a private repository. Use the same
  public `.git` URL on the running revision throughout. At the controlled origin,
  challenge Git for authentication and confirm managed delivery before and after
  renewal. Withdraw the binding. Read back the effective policy and Provider
  bindings at each step. Confirm removal of the managed routes and Provider. Repeat
  the challenge and verify no OCE credential arrives. Then allow anonymous reads
  and verify a successful fetch without credentials. Private fetch must fail
  without another credential. OpenShell must block push before it reaches the
  origin. Reject a changed or additional overlapping rule.

## Delivery and verification

Review the [Driver and matching runtime](https://github.com/openclaw/openclaw-enterprise/pull/8259)
before the [local launcher](https://github.com/openclaw/openclaw-enterprise/pull/8260). Verify
Git over HTTPS on stock OpenShell with both supported Harnesses. Use the managed
setup above for AC-2 and AC-3. For local managed checks, use the Kubernetes-only
profile. Record installed GitHub results separately from controlled origin
observations. Installed verification remains pending.
