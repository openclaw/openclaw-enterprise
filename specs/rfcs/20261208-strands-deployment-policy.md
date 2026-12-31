---
status: Proposed
implementation_status: Partially implemented
author: stevenlee-oai
---

# Remove the single-Agent limit for managed Strands Box

- **ID:** RFC-20261208-strands-deployment-policy
- **Created:** 2026-12-08
- **Last updated:** 2026-12-08
- **RFC PR:** [#8459 · Remove OCC's single-Agent limit for Strands Box](https://github.com/openclaw/openclaw-enterprise/pull/8459)

The [implementation plan](../plans/20261208-strands-deployment-policy.md)
tracks the changes and the remaining runtime checks. See the
[Box reference](../../docs/reference/drivers/strands-box.md#use-a-managed-openai-source)
for current behavior.

<a id="problem-and-decision"></a>

## What would change?

**Each Agent already runs its own Box in its Harness Pod.** OCE identifies
[each workload by Namespace, Agent and revision](../../apps/controller/src/drivers/sandbox/strands-box/driver.ts).
It verifies the receiving Pod's UID before delivering managed credentials.

The one-Agent limit comes from OpenClaw Control Plane (OCC). Today an operator
must [name one Agent and one model Credential Source](../../docs/reference/drivers/strands-box.md#use-a-managed-openai-source)
in `stockLauncher.agentGrants`. Even if two Agents have permission to use the
Source, OCC accepts only the configured pair. Changing it requires restarting
the API and Worker.

**Remove `agentGrants`.** Authorize each revision through existing OCE grants
and deployment policy. The operator keeps Installation limits and gives up
separate approval of each pair. Strands Box and OpenShell should use the same
Sandbox and Credential Proxy contracts wherever they can enforce the policy.

<a id="design"></a>

## Renew a shared Source and deliver to each Box independently

Suppose a review Agent and a release Agent use the same rotating API credential.
An administrator withdraws the review Agent's access. Its Pod still exists
when TokenService renews the credential.

Today the [renewal check](../../apps/controller/src/composition/token-service.ts)
expects the configured Agent ID. Even if we remove that check, the
[Box Credential Proxy Driver](../../apps/controller/src/drivers/credential-proxy/strands-box/driver.ts)
checks all recipients together before updating each copy. One rejected
recipient could block the release Agent's update.

TokenService should renew the Source once. OCC should decide separately
which executions can receive the new version. The dashed arrows show the
proposed decisions while withdrawal is still pending.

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
    diagramPadding: 12
---
flowchart TB
  S["<b>Shared Source</b><br/>TokenService renews<br/>once to version 2"]
  O["<b>OCC</b><br/>Check each binding<br/>before delivery"]
  R["<b>Review Agent's Box</b><br/>Withhold version 2<br/>Finish withdrawal"]
  P["<b>Release Agent's Box</b><br/>Deliver version 2<br/>Continue serving"]
  S --> O
  O -.->|Access withdrawn| R
  O -.->|Still authorized| P
  classDef saved fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef check fill:#F1EEF5,stroke:#A091AD,color:#3A3243,stroke-width:1px
  classDef blocked fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  classDef allowed fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  class S saved
  class O check
  class R blocked
  class P allowed
```

- Check the saved binding, current permissions, withdrawal state and Pod
  identity before each write. Skip recipients that no longer qualify.
- If a write fails, continue with other Boxes. Record the failed delivery.
  On retry or restart, recheck access. Deliver the current version without
  asking the issuer for another token if that version is still valid.
- Revoking the Source stops delivery to everyone. Withdraw all affected
  bindings. Enforce expiry even if renewal fails.

A write already in progress can finish. A Box can retain an old token. Keep
withdrawal pending until OCC verifies cutoff. Stop that execution if needed
and remove only its copies. Other Boxes can receive updates during cleanup
because each has its own copy. Preserve checks for backends that deliver to
multiple recipients in one write.

## What OCC checks

### At startup

The operator selects the [Drivers](../../docs/reference/drivers/selection.md)
and launcher. Both modes use TokenService Sources. Show deployers who can
read the value.

| Box configuration                     | Model access                                                                                                                     |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Stock launcher with Credential Proxy  | Agent code uses a placeholder. Box injects the value on approved requests.                                                       |
| Default receiver with direct delivery | Codex and its tools can read the static credential. Require [development mode](20261205-development-mode.md) on each deployment. |

Development mode defaults to off. If the required Proxy fails, block deployment.
Never give the Agent the key as a fallback.

[Guarded Kubernetes admission](20261125-stock-box-launch.md#dedicated-eks-tenant-without-a-runtimeclass-exemption)
protects one Namespace. Its checks apply to every Pod there. Keep the
independent startup digest, Namespace identity checks, node profiles,
restrictions on workload writers and narrow launcher exception for unmasked
`/proc`. None of these checks selects an Agent's Source.

### At deployment

Require permission to deploy. The deployer and Agent principal each need
`credential_source:operate` on the ready model Source in that Namespace.
Use its registered TokenService.

Build the [revision policy](../../packages/contracts/src/deployment-policy.ts)
from the model preset or Connection Template, repository grants, selected
tools and applicable limits. The Sandbox enforces network access. Credential
injection also needs a matching rule for the bound Source. Every process
in a Box can use its approved routes. Reject grants that restrict access
to particular executables because Box cannot identify the calling program.

The Worker rechecks grants [before delivery and launch](20261118-strands-box/strands-box-held-launch.md),
including on retry. Start only the verified execution with its saved policy,
credentials and launch approval.

### When replacing a static value

OCC currently checks the configured Agent and any remaining copies. Check
every affected revision. For protected delivery, wait until all dependent
executions stop and OCC removes their copies before replacing the value.
Direct delivery picks up a new value on redeploy. Rotate any copied key.

## Apply each Agent's policy inside its Box

### Git access differs by Agent

Let both Agents read a repository. Allow only the release Agent to push,
even if the GitHub App can write. Replace `allowRepositoryAccess` and
`allowActionsDownloads` with shared repository policy. Preserve Namespace
and Installation limits, separate approval for pull requests and independent
control of [credential-free Actions downloads](20261207-sandbox-deployment-network-grants.md).

### MCP tools can share one URL

Suppose the review Agent can call `read_issue` but cannot call `close_issue`.
Both use `POST /mcp`. The Plugin Driver supplies the required operations.
OCC checks them against the Template and limits.

The Sandbox Driver translates the [approved MCP rules](../../packages/contracts/src/credential-deployment.ts)
into [native Box policy](https://github.com/strands-agents/box/blob/v0.3.3/docs/user/mcp-policy.md).
Box checks the JSON-RPC method and tool name inside the request. Also restrict
the HTTPS host, port, HTTP method and path. Box 0.3.3 groups servers by hostname and
[exempts some messages](https://github.com/strands-agents/box/blob/v0.3.3/crates/egress-gateway/src/mcp/mod.rs#L29-L31)
such as `ping`. Refuse deployment if another route or an exempt message
could bypass the policy.

## Interface changes

### APIs

No changes. Use the existing Agent and Deploy APIs.

### IAM

No new IAM actions. Existing grants become sufficient to authorize a pair
within Installation limits.

### Database entities

Keep one Source and its version. Use revision bindings and execution identities
to distinguish delivery outcomes during recovery and cleanup. Preserve the
approved caller in stored policy and its database constraints.

### Driver contracts

Supersede the [Box grant requirement](20261130-box-managed-source.md). Remove the
[Box-specific admission lookup](../../apps/controller/src/composition/strands-box-credential-admission.ts).
At startup, reject configurations that still contain `agentGrants`. Tell
the operator to review existing grants before removing the list.

Keep renewal with the Source owner. The Box Driver must distinguish failed
deliveries so OCC can retry them independently.

Add optional `recipient?: { agentId, revisionId }` on
`CredentialUpdateNotification` and optional
`requiresRuntimeRetirementForStaticUpdate?: true` on `CredentialProxyDriver`:

- **Omitted `recipient`** (Source-wide default for TokenService renewal or
  rotation): update every serving copy for `sourceRef`.
- **Provided `recipient`** (operator-triggered retry via
  `POST /namespaces/:namespaceId/agents/:agentId/credentials/push`): per-revision
  copy proxies such as Strands Box narrow delivery and recipient authorization to
  copies matching `{ agentId, revisionId }` instead of fanning out to sibling
  Boxes; OCC-custody shared-Provider proxies (`OpenShellCredentialProxyDriver`
  with `nativeSourceOwner === false`) still authorize every Sandbox with active
  configuration attached to the shared Provider before mutating it; native
  OpenShell custody (`nativeSourceOwner === true`) checks the authoritative
  native Provider read-only without running OCC's recipient loop.
- **`requiresRuntimeRetirementForStaticUpdate: true`**: signals that static
  credentials are projected immutably at startup. Operator retries with
  `sources: "all"` skip static Sources (while explicit `sources: [staticId]`
  still reports `delivery_failed`), and TokenService skips post-commit static
  push notifications after `staticUpdateGuard` verifies runtime retirement.

Use `subject: "agent"` for explicit whole-Agent approval in new policy. Translate
it to `ANY_EXECUTABLE` where a Driver needs that representation. Never infer
this approval from a missing executable or widen a saved rule.

## Simplifications

A longer `agentGrants` list would still require a rollout per edit. The saved
bindings already identify the consumers. Keep one Source even when several
Boxes need a copy of its current token.

## Acceptance Criteria

Use normal enrollment, real Box Pods and controlled upstreams. Record operations
and credential versions without logging values.

- **AC-1.** Deploy both Agents without restarting OCC. Verify model calls, Git
  read, the allowed and denied pushes, and denial of downloads. Change one
  Source and verify isolation. Remove each required grant and verify refusal.
- **AC-2.** Deny raw key access, Proxy bypass and executable-only grants under
  protected delivery. For direct delivery, verify replacement on redeploy and
  reject rotating Sources or a missing development opt-in.
- **AC-3.** Share one rotating Source. Withdraw one binding and delay cleanup.
  Renew the Source. While cleanup is pending, observe a successful call with
  the new version from the authorized Box. Verify the other Box never receives
  that version. Confirm cutoff and cleanup. In separate runs, verify revoking
  the Source cuts off both Agents and failed renewal denies use after expiry.
- **AC-4.** Verify each Agent waits for its own launch approval. Recover and
  retire both. Reject a changed Namespace ID, Kubernetes name or UID,
  unauthorized Pod exceptions and replay of an older startup file.
- **AC-5.** Exercise MCP setup, notifications, both tools and withdrawal through
  the Harness. Verify denied calls never reach the server, including attempts
  through alternate paths, malformed or batched messages and direct connections.
- **AC-6.** Run shared admission cases with OpenShell. Preserve supported model
  calls and executable restrictions.
- **AC-7.** Fail delivery to the first authorized Box. Verify the second
  uses the new version. Restart OCC and recover the first with that version
  without issuing another token. Repeat with access withdrawn before retry
  and verify the first Box receives no update.
- **AC-8.** With two active protected copies of a static Source, retire one.
  Verify replacement fails. Retire the second and verify replacement succeeds.

## Delivery and verification

This proposal can follow [Credential Design 1.0](20261124-credential-design-1-0/index.md).
[Guarded launch](https://github.com/openclaw/openclaw-enterprise/pull/8410)
implements per-revision authorization under the
[startup amendment](https://github.com/openclaw/openclaw-enterprise/pull/8572).
MCP support and installed verification remain open.

1. Remove OCC's single-Agent assumptions. Verify concurrent use, independent
   delivery and static replacement. Exercise Git separately.
2. Verify guarded delivery and recovery before retiring the stock launcher's
   separate dedicated-key setup. Preserve interception through the Proxy.
3. Enable MCP only for combinations the Harness, Plugin and Box can enforce.
