---
status: Proposed
implementation_status: Not implemented
author: kevinlin-openai
---

# Use managed stock Box for every Strands deployment

- **RFC-20261222-managed-stock-box** · Created 2026-12-22 · Updated 2026-12-22
- [Implementation plan](../plans/20261222-managed-stock-box.md) · [EKS dependencies](../plans/20261222-managed-stock-box.md#eks-dependencies)

## Summary

Use the released Strands Box launcher, its Credential Proxy and the OpenClaw Control Plane (OCC) TokenService for every new bundled Box deployment. After qualification on Amazon EKS, remove the experimental receiver and dedicated-key interceptor. A dedicated Codex Agent can still use just a model.

OCC decides who can use each Source and which requests can carry its credential. The Sandbox and Credential Proxy pair decides whether it can enforce that policy. Admission, renewal, chat and recovery use the pair’s declared behavior.

## Motivation

[One Sandbox Driver](../../apps/controller/src/drivers/sandbox/strands-box/driver.ts) currently selects three paths. Omitting `stockLauncher` selects the receiver. Configuring the launcher without the Proxy selects the interceptor. The [guarded EKS installer](../../docs/guides/deploy/strands-box-installation.md) uses that second path. Today [Installation startup](../../apps/controller/src/composition/installation-config.ts) rejects managed delivery with `stockTenantAdmission`. Removing both paths now would leave this installer without a working deployment.

This decision changes the [launcher choices](20261125-stock-box-launch.md) and retains the [guarded delivery and recovery requirements](20261208-strands-deployment-policy.md#delivery-and-verification).

### What changes for operators

| Current path                                                                                            | Effect of this proposal                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Receiver with direct delivery](../../docs/reference/drivers/strands-box.md#default-container-receiver) | Retire the experimental ARM64 build that preserves masked `/proc`. Box loses Agent-readable development keys, custom test endpoints and projected Agent identity tokens. Managed Box also excludes imported Codex personal access tokens, which direct login can recognize. End-to-end Plugin support on the receiver remains unverified. |
| [Stock interceptor](../../docs/reference/drivers/strands-box.md#stock-launcher-preview)                 | Retire the dedicated-key pilot and its support for a separately administered namespace. Every Box needs the Proxy and an OpenAI preset Source, even without repository access.                                                                                                                                                            |
| [Managed stock Box](../../docs/reference/drivers/strands-box.md#use-a-managed-openai-source)            | Keep Linux ARM64 and AMD64, one isolated Box per Agent revision, shared Sources, managed GitHub grants and supported direct API Sources. Sites that cannot admit the trusted launcher cannot use Box.                                                                                                                                     |

## Proposal

### Ownership and request lifecycle

Solid arrows show current responsibilities. Dashed arrows show the proposed pair checks.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    fontSize: 14px
    primaryTextColor: "#344054"
    lineColor: "#8B949E"
    edgeLabelBackground: "#FFFFFF"
  flowchart:
    curve: linear
    nodeSpacing: 28
    rankSpacing: 32
    padding: 14
---
flowchart TB
  API["<b>OCC admission</b><br/>Authorizes requests"]
  Pair["<b>Selected Driver pair</b><br/>Checks support"]
  Saved["<b>Agent revision</b><br/>Freezes grants"]
  Worker["<b>Worker</b><br/>Rechecks authority"]
  Proxy["<b>Credential Proxy</b><br/>Stages approved copies"]
  Box["<b>Sandbox</b><br/>Releases one Pod"]
  API -.->|check proposed policy| Pair
  API -->|save after approval| Saved
  Saved -->|read on each attempt| Worker
  Worker -.->|check saved policy| Pair
  Worker -->|authorize delivery| Proxy
  Proxy -->|stage material| Box
  Worker -->|authorize release| Box
  classDef owner fill:#EAF2FA,stroke:#809BB2,color:#30455B,stroke-width:1px
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  classDef run fill:#E5F2EF,stroke:#769C91,color:#284B44,stroke-width:1px
  class API,Saved,Worker owner
  class Pair gate
  class Proxy,Box run
  linkStyle default stroke:#8B949E,stroke-width:1px
```

1. **Install the pair.** Require `strands-box-sandbox`, `kubernetes.stockLauncher`, a bundled Proxy with the same configured ID and `occ` TokenService. Keep the managed registration ID `strands-box-sandbox-stock-model-source-v1`. Refuse missing or mismatched components at startup. Allow several Agents in one OCE-managed Namespace on the same cluster. Keep Gateway routing, readiness, protected address exclusions and the [launcher admission controls](../../docs/flows/strands-box-companion.md#stock-launcher).
2. **Admit an Agent.** The deployer selects a ready static OpenAI preset Source in `harnessAuth` and `credentialSources`. Compute resolves the model route. OCC checks both principals’ permissions, verifies that route against the Source and compiles [network and injection policy](../../docs/design/credential-proxy-architecture.md) separately. The Box pair requires dedicated Codex, the bound Namespace and one whole-Agent model grant for `POST https://api.openai.com/v1/responses`. Reject a missing model, a Connection Template on the model Source, extra model routes, executable-only selectors, Plugins and Gateway channel proxies. Direct API Sources still require their own Connection Templates. A Driver can refuse a grant. It cannot add one.
3. **Launch.** Save the approved policy with the revision. On each attempt the Worker rechecks ownership, current authority and the saved policy. The pair must still support that policy without expanding it from new defaults. Bind the listener and staged material to the original Pod UID. Require separate authorization for material and release. Verify the launcher's receipt over pinned TLS before release. The Harness receives a placeholder. Box still substitutes the credential on matching HTTPS requests. Every process in that Box can use the approved route. [Authorization at dispatch](../../docs/flows/strands-box-companion.md#managed-source-startup) cannot cancel a write already sent or prevent every race with Stop.
4. **Renew or withdraw.** TokenService renews once and retries the committed version for each eligible copy. A pending model withdrawal blocks new OCC chats. Pending Git or API withdrawal preserves chat. Either blocks further renewal for that revision. Stop removes the Pod and copies before withdrawal completes. Cached tokens can work until expiry or upstream revocation. Static replacement waits for all dependent executions and retained copies, including failed launches.

### Install on guarded EKS

After the pilot ends, require `stockBox.credentialDelivery: "managed"` in the site file. Reject omission and the dedicated-key setting. Start with [shared policy](20261215-shared-sandbox-network-policy.md) `policy.networkPolicies: []`. OCC derives routes from approved bindings. Omit the retired `policy.network` endpoint list.

The cluster operator maintains an [independent writer fence](../../docs/guides/deploy/strands-box-installation.md#4-fence-drain-and-bind-the-tenant) through restarts. Namespace and Pod checks cannot detect a missing guard binding. Verify both admission guard sets on every serving API server before lowering Pod Security to Baseline or enabling delivery. On loss or uncertainty, block writers and queued work. Keep the surviving guards active and reconcile outstanding writes. Verify both sets again before resuming.

### Enroll GitHub separately

Only `stockBox.github: true` configures the GitHub Backend and Repository Driver. Omission or `false` supports model-only sites. Enrollment grants no access. Existing [repository grants](../../docs/reference/repository-credentials/access-levels.md) determine each Agent’s Git and API access. There is no site-wide Git-only switch. Git grants can permit [anonymous metadata reads](../../docs/reference/repository-credentials/access-levels.md#public-repository-metadata) even when authenticated API access is disabled.

[Public Git reads](../../docs/reference/repository-credentials/public-git-reads.md#select-the-default) are independent of enrollment. Set top-level `sandboxNetworkPolicyDefaults: []` to disable optional defaults for new revisions. Omission normally permits public clone and fetch even without the Backend. Set `["github-public-git"]` to require that rule explicitly.

### Scope

Keep OpenShell's shared Provider, native custody, executable rules and individual withdrawal. Keep direct startup for other Compute paths, including their development controls. A direct API Source remains a managed binding. This decision adds no per-Agent Sandbox selector, custom model endpoint, device login, managed Plugin, MCP support or new revocation guarantee.

## Interface changes

### APIs

[Installation capabilities](../../packages/contracts/src/api/resources.ts) report `dedicatedModelDelivery: "proxy"` for Box. Keep `direct` elsewhere. Remove `interceptor` from responses, OpenAPI and Console. Agent binding requests stay unchanged.

For dedicated Codex, the pair and TokenService declare `proxiedCodexModelMethods` in Installation and Namespace capabilities and the Agent editor’s `modelDelivery`. Box reports `["api_key"]` for a static OpenAI preset Source. OpenShell retains its supported subset of `api_key`, `codex_pat` and `oauth`. Console create and edit offer only declared proxy methods. Unknown support disables new selections and preserves saved bindings. OCC validates each request.

### IAM

No changes. Keep `credential_source:operate` for the Agent and deployer on each attached Source, independent repository grants and current Worker authorization. Selecting a profile creates no grants.

### Database entities

No changes to the entity model. Preserve immutable admissions and audit history. Use the existing [retired revision handling](../../packages/occ/src/state/postgres-revisions.ts) after verified cleanup. Reject execution or replay of either retired mode. Keep stored selector checks for historical formats, including reads without a running Driver.

### Driver contracts

Require staged deployment for Box. Keep the existing Sandbox and Credential Proxy lifecycle. Bind the pair's support checks once in provider registration. Supply the Agent or revision, Harness, model Source when present, and compiled policy when available. Distinguish new admission from revalidation explicitly. Both can receive a revision. Check required inputs even if policy construction would return early. Replace the Box-only model grant callback with refusal of unsupported requests.

Expose existing recipient, repository and retirement behavior through that binding. Use the [Proxy retirement flags](../../packages/contracts/src/drivers/credential-proxy/index.ts) for their declared purposes. Check the saved registration before applying them. If the Proxy cannot be identified during pending model withdrawal, deny new chat. Keep Pod security, launcher configuration and copy verification in the Drivers. The [plan](../plans/20261222-managed-stock-box.md#contract) identifies each caller.

## Simplifications

A default change leaves three launch and cleanup paths. The interceptor alone loses managed Git, API bindings and renewal. Reuse staged delivery and current registration. Keep repository authorization in OCC and provider names out of Console.

## Acceptance Criteria

| ID   | Required outcome and proof                                                                                                                                                              |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-1 | Two Agents on guarded EKS need separate approvals. Changed tenant or Pod identity blocks delivery. The operator blocks writes during guard loss and verifies both sets before recovery. |
| AC-2 | A model-only site can disable public Git and still complete a turn and workspace operation. Raw key reads and bypass fail. GitHub enrollment alone permits no authenticated access.     |
| AC-3 | With two real Boxes sharing Sources, retry, withdrawal and Stop affect the intended copy. The peer completes a fresh request. Static replacement waits for both.                        |
| AC-4 | An upgrade rehearsal refuses unresolved legacy work. Retired history survives restore without execution. Unrelated direct deployments still work.                                       |
| AC-5 | A separate pair exercises OCC admission, retry and withdrawal without name checks. Console offers only supported methods. Box and OpenShell keep their Compute and withdrawal behavior. |

## Delivery and verification

All [verification](../plans/20261222-managed-stock-box.md#verification) remains pending. Submit this RFC before changing Driver behavior. Keep the guarded pilot until maintainers resolve [startup integrity](https://github.com/openclaw/openclaw-enterprise/pull/8572) and [held launch](20261118-strands-box/strands-box-held-launch.md#authorization-at-send).

## Manual Notes

## Changelog

- 2026-12-22 02:00 UTC — Proposed managed stock Box and Driver ownership at `51ec2e1b6e`. Session `01a29b5a-0dfa-73b1-a286-b61f25c63d4c`.
- 2026-12-22 02:17 UTC — Defined GitHub enrollment, public Git defaults, guard recovery and Console login choices at `5479b6e6ea`. Session `01a29b5a-0dfa-73b1-a286-b61f25c63d4c`.
