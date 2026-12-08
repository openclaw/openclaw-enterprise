---
status: Proposed
implementation_status: Not implemented
author: stevenlee-oai
---

# Use OCE grants to deploy multiple Strands Box Agents

- **ID:** RFC-20261208-strands-deployment-policy
- **Created:** 2026-12-08
- **Last updated:** 2026-12-08
- **RFC PR:** [#8459 · Deploy multiple Strands Box Agents with existing OCE grants](https://github.com/openclaw/openclaw-enterprise/pull/8459)

<a id="problem-and-decision"></a>

## What would change?

A team wants two Agents in one Namespace. Both use the same model credential.
The review Agent can read a repository. The release Agent can also push.

Today the operator must [name one Agent and one model Credential Source](../../docs/reference/drivers/strands-box.md#use-a-managed-openai-source)
in `stockLauncher.agentGrants`. Even if both Agents have permission to use
the Source, managed Box accepts only the named pair. Changing it requires
restarting the API and Worker.

**Remove `agentGrants`.** Let administrators authorize both Agents through
existing OCE grants. The team can then deploy either Agent without changing
the Installation. The operator still sets limits, but gives up separate
approval of each pair.

Strands Box and OpenShell should implement the same OCE Sandbox and Credential
Proxy contracts wherever possible. Each Driver must reject policies it cannot
enforce.

<a id="design"></a>

## How deployment works

OpenClaw Control Plane (OCC) checks each deployment and saves the approved
policy on the revision. The dashed arrows show the proposed result. Each
Harness Pod runs its own Box.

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
  I["<b>Installation operator</b><br/>Select Drivers and limits"]
  A["<b>Agent deployer</b><br/>Select Sources and access"]
  O["<b>OCC</b><br/>Check permissions and<br/>save each revision’s policy"]
  R["<b>Review Agent</b><br/>Use the model Source<br/>Read the repository"]
  P["<b>Release Agent</b><br/>Use the same Source<br/>Read and push"]
  I --> O
  A --> O
  O -.-> R
  O -.-> P
  classDef input fill:#F1EEF5,stroke:#A091AD,color:#3A3243,stroke-width:1px
  classDef saved fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef agent fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  class I,A input
  class O saved
  class R,P agent
```

### Configure the Installation once

The operator selects the [Drivers](../../docs/reference/drivers/selection.md)
and launcher once. Both modes use TokenService Sources. At deployment, show
who can read each credential.

| Box configuration                     | Model access                                                                                                                     |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Stock launcher with Credential Proxy  | Agent code uses a placeholder. Box injects the value on approved requests.                                                       |
| Default receiver with direct delivery | Codex and its tools can read the static credential. Require [development mode](20261205-development-mode.md) on each deployment. |

Development mode defaults to off. If the required Proxy fails, block deployment.
Never give the Agent the key as a fallback.

For [guarded Kubernetes deployments](20261125-stock-box-launch.md#dedicated-eks-tenant-without-a-runtimeclass-exemption),
keep one verified Namespace. The operator approves the startup file's digest
separately so OCC can detect a substituted file. Keep the Namespace identity
checks, node profiles, restrictions on who can change workloads and narrow
launcher exception for unmasked `/proc`. Verify each Pod before delivery.
Prove isolation before admitting multiple Agents there.

### Authorize each deployment

OCC checks permission to deploy and the grants for each binding. Both the
deployer and the Agent principal need `credential_source:operate` on the
model Source. The Source must be ready, belong to the Agent's Namespace
and support delivery through its registered TokenService.

OCC builds the [revision policy](../../packages/contracts/src/deployment-policy.ts)
from the model preset or Connection Template, repository grants, selected
Plugin tools and applicable limits. The Sandbox Driver enforces network rules.
The Credential Proxy also requires a matching injection rule before it supplies
a credential.

Box cannot identify the calling executable. Every process in the Agent can
use an approved route. Accept a model route when its preset or Template
authorizes the whole Agent. Reject executable-specific grants.

### Start, renew and withdraw

The Worker uses the saved revision, including on retries. It rechecks grants
[before sending credentials and again before launch](20261118-strands-box/strands-box-held-launch.md).
The launcher starts Agent code in the verified Pod only when its policy
and credentials are ready.
A draft edit cannot expand a running revision's access.

TokenService renews rotating credentials. Enforce expiry. Replace direct
static copies on redeploy.

Withdrawal blocks new delivery. A pending write can still finish, and a
running Pod can retain access. Keep withdrawal pending until OCC confirms
that access ended. Stop that execution if needed. Retry cleanup without
deleting the shared Source or another Agent's copy. Rotate any copied key.

## Two examples of enforcement

### Git access differs by Agent

Box must deny the review Agent's push even if the GitHub App can write.
Replace the Box switches `allowRepositoryAccess` and
`allowActionsDownloads` with shared repository policy. Keep Namespace and
Installation limits, separate permission to publish pull requests and the
option to deny [Actions downloads](20261207-sandbox-deployment-network-grants.md)
while allowing Git. Downloads receive no injected credential. Disable any
operation whose limits Box cannot enforce.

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

Reuse revision bindings and execution identities for recovery and cleanup.
Preserve the approved caller in stored policy and its database constraints.

### Driver contracts

Supersede the [Box grant requirement](20261130-box-managed-source.md). Remove the
[Box-specific admission lookup](../../apps/controller/src/composition/strands-box-credential-admission.ts).
At startup, reject configurations that still contain `agentGrants`. Tell
the operator to review existing grants before removing the list.

Use `subject: "agent"` for explicit whole-Agent approval in new policy. Translate
it to `ANY_EXECUTABLE` where a Driver needs that representation. Never infer
this approval from a missing executable or widen a saved rule.

## Simplifications

A longer `agentGrants` list would still require a rollout for each edit.
Removing it gives OCC one place to authorize each revision.

## Acceptance Criteria

Use normal enrollment, real Box Pods and controlled upstreams. Record operations
and credential versions without logging values.

- **AC-1.** Deploy both Agents without restarting OCC. Verify model calls, Git
  read, the allowed and denied pushes, and denial of downloads. Change one
  Source and verify isolation. Remove each required grant and verify refusal.
- **AC-2.** Deny raw key access, Proxy bypass and executable-only grants under
  protected delivery. For direct delivery, verify replacement on redeploy and
  reject rotating Sources or a missing development opt-in.
- **AC-3.** Verify renewal and denial after expiry. Withdraw one binding and
  restart OCC during cleanup. Reject stale writes, verify cutoff and cleanup,
  and confirm the other Agent still works.
- **AC-4.** Verify each Agent waits for its own launch approval. Recover and
  retire both. Reject a changed Namespace ID, Kubernetes name or UID,
  unauthorized Pod exceptions and replay of an older startup file.
- **AC-5.** Exercise MCP setup, notifications, both tools and withdrawal through
  the Harness. Verify denied calls never reach the server, including attempts
  through alternate paths, malformed or batched messages and direct connections.
- **AC-6.** Run shared admission cases with OpenShell. Preserve supported model
  calls and executable restrictions.

## Delivery and verification

This proposal can follow [Credential Design 1.0](20261124-credential-design-1-0/index.md).
The checks above remain open. Plan implementation in three steps after review.

1. Deploy two Agents with model access. Verify Git separately.
2. Verify managed delivery and recovery in the guarded Namespace before retiring
   the stock launcher's separate dedicated-key setup. That setup already hides
   the key. Keep interception through the managed Proxy.
3. Enable MCP only for combinations the Harness, Plugin and Box can enforce.
