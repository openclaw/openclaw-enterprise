---
status: Proposed
implementation_status: Not implemented
author: kevinlin-openai
---

# Use managed stock Box for every Strands deployment

- **RFC-20261222-managed-stock-box** · Created 2026-12-22 · Updated 2026-12-27
- [Implementation plan](../plans/20261222-managed-stock-box.md) · [EKS dependencies](../plans/20261222-managed-stock-box.md#eks-dependencies)

## Summary

Support only managed stock Strands Box with the paired Credential Proxy and OpenClaw Control Plane (OCC) TokenService. **Unsupported Box versions are invalid and require manual deletion.** This includes the receiver, the dedicated-key interceptor and any managed version that fails the target release’s [validation checks](../plans/20261222-managed-stock-box.md#2-reject-unsupported-box-versions). There is no backward compatibility.

OCC decides who can use each Source and which requests can carry its credential. The Sandbox and Credential Proxy pair decides whether it can enforce that policy. Shared admission, renewal, chat and recovery use the pair’s declared behavior without checking its name.

## Motivation

The [guarded EKS installer](../../docs/guides/deploy/strands-box-installation.md) now requires managed delivery. Other configurations can still select two older paths in the [Sandbox Driver](../../apps/controller/src/drivers/sandbox/strands-box/driver.ts). Without `stockLauncher`, the Driver selects the receiver. With a launcher and no Proxy, it selects the dedicated-key interceptor. Operators need one set of credential and retirement rules across installations.

This proposal supersedes the earlier [launcher choices](20261125-stock-box-launch.md) and [direct receiver qualification](20261208-strands-deployment-policy.md#delivery-and-verification). Guarded delivery and recovery still require proof.

### What changes for operators

| Current path                                                                                 | Effect of this proposal                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Receiver](../../docs/reference/drivers/strands-box.md#default-container-receiver)           | Remove the ARM64 receiver with masked `/proc`, Agent-readable development keys, custom test endpoints and projected Agent identity tokens. Managed Box excludes imported Codex personal access tokens. |
| [Stock interceptor](../../docs/reference/drivers/strands-box.md#stock-launcher-preview)      | Remove the dedicated-key pilot and separately administered namespace option. Even model-only sites need the Proxy and an OpenAI preset Source.                                                         |
| [Managed stock Box](../../docs/reference/drivers/strands-box.md#use-a-managed-openai-source) | Keep Linux ARM64 and AMD64, one isolated Box per Agent revision, shared Sources, managed GitHub grants and supported direct API Sources. Sites that cannot admit the trusted launcher cannot use Box.  |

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

1. **Install the pair.** Require `strands-box-sandbox`, `kubernetes.stockLauncher`, the matching Proxy and `occ` TokenService. Validate the managed registration, pinned companion and current configuration at startup. Allow multiple Agents in one OCE-managed Namespace. Keep Gateway routing, readiness, protected address exclusions and [launcher admission controls](../../docs/flows/strands-box-companion.md#stock-launcher).
2. **Admit an Agent.** The deployer selects a ready static OpenAI preset Source in `harnessAuth` and `credentialSources`. Compute resolves the model route. OCC checks both principals’ permissions, verifies that route against the Source and compiles [network and injection policy](../../docs/design/credential-proxy-architecture.md) separately. The Box pair requires dedicated Codex, the bound Namespace and one whole-Agent model grant for `POST https://api.openai.com/v1/responses`. Reject a missing model, a Connection Template on the model Source, extra model routes, executable-only selectors, Plugins and Gateway channel proxies. Direct API Sources still require their own Connection Templates. A Driver can refuse a grant. It cannot add one.
3. **Launch.** Save the approved policy with the revision. On each attempt the Worker rechecks ownership, current authority and the saved policy. The pair must still support that policy without expanding it from new defaults. Bind the listener and staged material to the original Pod UID. Require separate authorization for material and release. Verify the launcher's receipt over pinned TLS before release. The Harness receives a placeholder. Box still substitutes the credential on matching HTTPS requests. Every process in that Box can use the approved route. [Authorization at dispatch](../../docs/flows/strands-box-companion.md#managed-source-startup) cannot cancel a write already sent or prevent every race with Stop.
4. **Renew or withdraw.** TokenService renews once and retries the committed version for each eligible copy. A pending model withdrawal blocks new OCC chats. Pending Git or API withdrawal preserves chat. Either blocks further renewal for that revision. Stop removes the Pod and copies before withdrawal completes. Cached tokens can work until expiry or upstream revocation. Static replacement waits for all dependent executions and retained copies, including failed launches.

### Install on guarded EKS

Require `stockBox.credentialDelivery: "managed"` in the site file. Reject omission and the dedicated-key setting. Start with [shared policy](20261215-shared-sandbox-network-policy.md) `policy.networkPolicies: []`. OCC derives routes from approved bindings. Omit the retired `policy.network` endpoint list.

Follow the [startup trust decision](20261125-stock-box-launch.md#managed-strands-box-in-a-guarded-namespace). Restrict startup Secret writes with Kubernetes RBAC. OCC can accept an older, valid Secret. Before each rollout or restore, compare the Secret UID, contents, tenant binding and Driver selections with the reviewed configuration and live release. Keep Helm rollout checksums, image digests and per-launch approval hashes. OCC requires no separate startup configuration digest.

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

Reject unsupported Box configurations and saved revisions, including stopped or restored versions. Report the affected resource and require manual deletion. Never migrate, replay, adopt or automatically delete invalid state. Keep audit records. Add no legacy reader or retirement migration.

The current [Agent deletion API](../../docs/reference/agents.md#deletion) removes **all revisions and workspace data** for that Agent. An authorized operator must account for this loss before deletion. Shared Sources and unrelated Agents remain intact.

### Driver contracts

Require staged deployment for Box. Keep the existing Sandbox and Credential Proxy lifecycle. Bind the pair's support checks once in provider registration. Supply the Agent or revision, Harness, model Source when present, and compiled policy when available. Distinguish new admission from revalidation explicitly. Both can receive a revision. Check required inputs even if policy construction would return early. Replace the Box-only model grant callback with refusal of unsupported requests.

Expose existing recipient, repository and retirement behavior through that binding. Use the [Proxy retirement flags](../../packages/contracts/src/drivers/credential-proxy/index.ts) for their declared purposes. Check the saved registration before applying them. If the Proxy cannot be identified during pending model withdrawal, deny new chat. Keep Pod security, launcher configuration and copy verification in the Drivers. The [plan](../plans/20261222-managed-stock-box.md#contract) identifies each caller.

## Simplifications

Use one staged delivery path. OCC owns repository authorization. Console uses the declared methods. No fallback launcher or compatibility mode remains.

## Acceptance Criteria

| ID   | Required outcome and proof                                                                                                                                                              |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-1 | Two Agents on guarded EKS need separate approvals. Changed tenant or Pod identity blocks delivery. The operator blocks writes during guard loss and verifies both sets before recovery. |
| AC-2 | A model-only site can disable public Git and still complete a turn and workspace operation. Raw key reads and bypass fail. GitHub enrollment alone permits no authenticated access.     |
| AC-3 | With two real Boxes sharing Sources, retry, withdrawal and Stop affect the intended copy. The peer completes a fresh request. Static replacement waits for both.                        |
| AC-4 | Unsupported Box versions fail validation without execution or automatic cleanup. After manual deletion, a fresh managed deployment succeeds. Unrelated direct deployments still work.   |
| AC-5 | A separate pair exercises OCC admission, retry and withdrawal without name checks. Console offers only supported methods. Box and OpenShell keep their Compute and withdrawal behavior. |

## Delivery and verification

The [EKS prerequisites](../plans/20261222-managed-stock-box.md#eks-dependencies) have merged. Complete [installed verification](../plans/20261222-managed-stock-box.md#verification) and resolve [authorization at send](20261118-strands-box/strands-box-held-launch.md#authorization-at-send) before the managed-only cutover.

## Manual Notes

## Changelog

- 2026-12-22 02:00 UTC — Proposed managed stock Box and Driver ownership at `51ec2e1b6e`. Session `01a29b5a-0dfa-73b1-a286-b61f25c63d4c`.
- 2026-12-22 02:17 UTC — Defined GitHub enrollment, public Git defaults, guard recovery and Console login choices at `5479b6e6ea`. Session `01a29b5a-0dfa-73b1-a286-b61f25c63d4c`.
- 2026-12-22 02:30 UTC — Required manual deletion of unsupported Box versions at `5596af05c9`. Session `01a29b5a-0dfa-73b1-a286-b61f25c63d4c`.
- 2026-12-27 18:10 UTC — Recorded the merged EKS prerequisites and remaining qualification at `dd119d393f`. Session `01a29b5a-0dfa-73b1-a286-b61f25c63d4c`.
