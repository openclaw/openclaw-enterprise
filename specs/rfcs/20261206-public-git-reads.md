---
status: Proposed
implementation_status: Partially implemented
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

An Agent that pushes to a private application also needs to clone public
dependencies. Enable GitHub HTTPS reads by default on supported Sandboxes.
Keep managed credentials and push access specific to selected repositories.

## Motivation

The [local launcher](../../internal/occdev/kubernetes.go) gives Git a TLS
passthrough to GitHub. The managed quickstart removes it so OpenShell can
inspect requests. That cuts off public dependencies outside the GitHub App
installation. Box needs the same access with different network rules.

## Proposal

Most operators can omit the setting. To select exactly which built-ins apply,
set this top-level field in the Installation YAML.

```yaml
sandboxNetworkPolicyDefaults:
  - github-public-git
```

| Setting               | Behavior for new Agent revisions                                                          |
| --------------------- | ----------------------------------------------------------------------------------------- |
| Omitted               | Use recommended policies the Driver supports. Skip any that conflict with operator rules. |
| `[github-public-git]` | Use exactly this built-in, even if OCE adds other defaults later.                         |
| `[]`                  | Add no optional built-ins.                                                                |

Reject unknown or duplicate names. Reject an explicit selection if the Driver
cannot honor it and explain why. Preserve custom rules, required runtime traffic and
managed grants. The
[delegation ceiling](../../docs/reference/sandbox-policies.md#authority-and-admission)
still limits what editors can add.

### What an Agent can do

Any process in the revision can use the public rule on `github.com:443`.
Public clone and fetch work with or without the `.git` suffix and require no
GitHub App. [Managed grants](../../docs/guides/repository-credentials.md#register-the-app)
use exact `.git` routes. The built-in adds no push, GitHub API, SSH, Git LFS
or redirect permissions.

| Example repository             | OCE credential | Git operations     |
| ------------------------------ | -------------- | ------------------ |
| Private application with Write | Yes            | Clone, fetch, push |
| Private library with Read      | Yes            | Clone, fetch       |
| Unselected public dependency   | No             | Clone, fetch       |

GitHub decides what it serves. A caller can supply its own credentials, even
for an unselected private repository. A managed limit of `none` leaves the
public route available. To restrict Git to selected repositories, disable the
built-in, check other rules and retire earlier revisions that retain access.

## Interface changes

### APIs

Add the optional name list to Installation startup YAML. No HTTP API changes.

### IAM

No changes.

### Database entities

No changes. Save the effective rules with each revision. Resolve defaults on
new deployments, including automatic ones. Never add current defaults when
restarting an older revision.

### Driver contracts

Each Driver renders the named policy in its own format. At admission, staging,
activation, renewal and withdrawal, allow overlap with managed Git only when
the public rule exactly matches the revision's saved rule and has no credential
binding. Read back effective rules and bindings after changes. Reject other
overlaps, including Agent additions.

**[OpenShell](../../docs/reference/drivers/openshell-sandbox.md).** On Kubernetes
Compute, support dedicated Codex and native OpenClaw. Inspect TLS and set
`enforcement: enforce`. Match one segment each for owner and repository.

- Allow `GET /{owner}/{repo}/info/refs` with `service=git-upload-pack`.
  OpenShell also matches `HEAD`.
- Allow `POST /{owner}/{repo}/git-upload-pack` for fetch.

An operator rule conflicts if it uses the generated name `oce-public-git-reads`
or could overlap `github.com:443`. Remove the old `source-control` passthrough
before combining public and managed Git.

[Managed Git](../../docs/reference/repository-credentials/access-levels.md#native-git-delivery)
requires the paired Credential Proxy and a supported TokenService model Source.
Dedicated OpenClaw also requires service mode. On
[withdrawal](../../docs/guides/credential-proxy.md#withdraw-repository-access),
detach the Git Provider and remove managed routes. Keep withdrawal pending
until readback confirms removal or the runtime retires. Access can continue
in the meantime. Deploy a new revision to restore managed access.

**[Strands Box](../../docs/reference/drivers/strands-box.md#stock-launcher-preview).**
Use the stock launcher where the Installation permits `github.com:443`.
Permit Git without an App binding. Scope the Git authorization placeholder and Box
credential destinations to selected repositories. Box can allow discovery for
both Git services on the shared path. Only a Write grant permits the
`git-receive-pack` POST. If withdrawal retires the Pod, verify public reads on
the replacement revision.

### Local setup

On fresh OpenShell installations, `occ dev up` stops generating the passthrough.
Both local profiles support the public default. Only the Kubernetes-only profile
selects the managed GitHub Backend and Repository Driver by default. Its Gateway
requires authentication. Compose permits unauthenticated Gateway users. Neither
profile supplies an App or grants. Preserve existing Installation settings.

Accept `sandboxNetworkPolicyDefaults` on its own in `--sandbox-network-policy-file`
or alongside custom rules. An empty `networkPolicies: []` leaves built-ins unchanged.
The Kubernetes-only plugin quickstart preserves repository settings. Before
editing, require exactly one `codex-plugin-artifacts` rule and one GitHub
Backend that selects the configured Repository Driver.

## Simplifications

TLS passthrough prevents inspection on the shared host. One built-in lets each
Driver reuse its existing enforcement without a relay or a new rule language.

## Acceptance Criteria

Run the same Git workflow for each supported Driver. Record what reaches a
controlled HTTPS origin. A failed Git command alone cannot prove enforcement.

- **AC-1. Defaults.** With no App, clone and fetch a later commit using both URL
  forms. Check omission, explicit selection, conflicts and invalid names.
  With `[]` and no other grant, both forms must fail. Verify custom rules,
  unrelated Git settings and older revisions retain their behavior.
- **AC-2. Mixed access.** Fetch a private repository and an unselected public
  dependency under Read, then Write. Verify credential delivery only on selected
  routes. Only Write permits push. For denied pushes and unrelated paths, observe
  a Sandbox denial and zero origin requests. Include push discovery on OpenShell.
  On Box, check the push POST separately from discovery.
- **AC-3. Withdrawal.** Challenge the same selected public `.git` URL before
  and after renewal. Confirm managed delivery and read back rules and bindings
  both times. Withdraw access and verify removal. Repeat the challenge without
  caller credentials. No managed credential arrives. Allow anonymous reads at
  the origin and verify public fetch. Private fetch and push fail.
  On OpenShell keep the same revision running.
  Reject an altered or extra overlapping rule.
- **AC-4. Local setup.** Inspect generated and effective policy on both fresh
  profiles with an empty custom list, with and without built-ins. Verify absence
  of passthrough, Backend selection and preservation of explicit plugin settings.

## Delivery and verification

The [OpenShell Driver](https://github.com/openclaw/openclaw-enterprise/pull/8259)
adds [public reads](../../docs/reference/repository-credentials/access-levels.md#public-git-reads)
and checks the effective policy after Git withdrawal. The
[local launcher](https://github.com/openclaw/openclaw-enterprise/pull/8260)
and Box support remain separate. Installed verification for both Harnesses,
including autonomous Gateway renewal, is pending. Record live GitHub results
separately from controlled tests.
