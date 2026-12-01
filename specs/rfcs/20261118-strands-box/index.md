---
status: Proposed
implementation_status: Not implemented
author: freeqaz-openai
---

# Strands Box protected execution

**Human review and manual human merge required.**

- **ID:** RFC-20261118-strands-box
- **Created:** 2026-11-18
- **Last updated:** 2026-11-30
- **RFC PR:** [#6505](https://github.com/openclaw/openclaw-enterprise/pull/6505)
- **Implementation plan:** [Implementation plan](../../plans/20261118-strands-box.md)
- **Related:** [RFC-0023: Credential Proxy and credential lifecycle](../0023-egress-proxy-credential-lifecycle/index.md)

<a id="decision"></a>
<a id="problem-and-decision"></a>

## Summary

A saved Codex Agent should be able to push a fix, open a draft, and keep
chatting after an operator withdraws Git access. Grant model and Git access separately. Box
would hold both credentials outside the contained workload. No Agent process or child may read,
reconstruct or exfiltrate either credential.

## Motivation

The dedicated model pilot merged in [#7370](https://github.com/openclaw/openclaw-enterprise/pull/7370)
and [#7373](https://github.com/openclaw/openclaw-enterprise/pull/7373). Installed ARM64
qualification on released Box 0.3.3 is pending. [#7641](https://github.com/openclaw/openclaw-enterprise/pull/7641)
proposes managed model grants with Box-specific activation for
[#7382](https://github.com/openclaw/openclaw-enterprise/pull/7382). This RFC requires Compute to verify
delivery of both grants to one execution before releasing the child.

<a id="interim-preview-for-a-dedicated-codex-api-key"></a>
<a id="split-pod-supervisor-preview"></a>

The historical [split Pod](https://github.com/openclaw/openclaw-enterprise/pull/6370) used an
experimental [receiver](https://github.com/strands-agents/box/pull/482) and
[listener TLS](https://github.com/openclaw/openclaw/pull/201499).
The [supervisor preview](https://github.com/openclaw/openclaw-enterprise/pull/6948) moved the
model key out of Codex. Neither provides [verified delivery before release](strands-box-held-launch.md#ownership-and-release)
of both grants.

<a id="scope"></a>

## Goals

<a id="goal-startup"></a>

- **Startup.** Release only the intended child after verified delivery.

<a id="goal-scope"></a>

- **Scope.** Enforce route and credential permissions independently.

<a id="goal-journey"></a>

- **Journey.** Withdraw Git and keep inference on installed ARM64 Helm.

<a id="design"></a>
<a id="from-deployment-to-git-withdrawal"></a>

## Proposal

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
    rankSpacing: 28
    padding: 12
---
flowchart TB
  Start["<b>Worker deploys</b><br/>Parent holds child"] -.->|stale copy| Held["<b>No release</b>"]
  Start -.->|verified release and activation| Work["<b>Agent</b><br/>Model reply, push, draft PR"]
  Work -.-> Remove["<b>Operator</b><br/>Withdraw Git grant"]
  Remove -.->|stale copy| Unknown["<b>Withdrawal unconfirmed</b>"]
  Remove -.->|all copies enforce withdrawal| Result["<b>Same conversation</b><br/>Fresh push denied<br/>Next model reply succeeds"]
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-dasharray:4 4
  class Held,Unknown gate
  class Start,Work,Remove,Result pending
```

TokenService issues credentials. CredentialProxy verifies delivery to every serving copy.
Compute signs for the authenticated, contained child after the launcher acknowledges installation.
The parent checks identity, challenge and current versions at release. Activation also requires
serving, readiness, transport and routing checks.

Box sends directly over verified TLS only when both permissions hold. Confirm withdrawal only
after every applicable copy enforces it. An already authorized send can start afterward.
Read back uncertain GitHub effects without replay.

## Interface changes

### APIs

Public HTTP endpoints stay unchanged. Agree on startup, status and release fields with v1 credential-push owners.

### IAM

Every process can use the Agent’s grant. Separate Agents with different rights. An administrator
grants routes explicitly. Who grants credential use remains open. [Admission](strands-box-agent-policy.md#decision)
must preserve legacy scope, exact dispatch and required online checks. Prefer local checks where permitted.

### Database entities

Worker and State must persist and recover startup identity. Storage remains open.

### Driver contracts

Installation must pair Sandbox and CredentialProxy for [held startup](strands-box-held-launch.md)
under [Credential Design 1.0](../20261124-credential-design-1-0/index.md).
V1 supports HTTP API keys. Refuse personal access tokens, interactive login and WebSocket delivery.
The optional [receiver profile](strands-box-held-launch.md#receiver-profile-for-the-split-pod)
belongs only to the bundled split Pod driver. The shared Sandbox interface stays unchanged.

<a id="alternatives-and-open-decisions"></a>

## Simplifications

Direct launch avoids [descriptor handoff](strands-box-held-launch.md#delivery-alternatives-and-open-decisions).
In a split Pod, NetworkPolicy alone cannot [isolate the file node](strands-box-held-launch.md#trust-boundary).

## Acceptance Criteria

Use [integration or reproducible manual checks](strands-box-held-launch.md#acceptance-criteria)
through Installation, Worker, paired Drivers and real Box. Use invented containment credentials.

<a id="ac-0"></a>

- **AC-0** ([Startup](#goal-startup)). Deploy valid legacy and deployment selections. Incompatible
  pairs load no module, call no factory and start no child.

<a id="ac-1"></a>

- **AC-1** ([Startup](#goal-startup)). Fail an unready child. Compute authenticates status. Worker
  reports sanitized terminal failure without activation.

<a id="ac-2"></a>

- **AC-2** ([Startup](#goal-startup)). Verify both grants against authoritative Source versions for
  one execution and recipient. After a commit unseen by the proxy, hold startup even if all copies
  agree. Reject the old signature at use. Test one stale copy and a lost reply.

<a id="ac-3"></a>

- **AC-3** ([Startup](#goal-startup)). Replace the child. Reject its predecessor’s release and
  binding. Require fresh authentication and release.

<a id="ac-4"></a>

- **AC-4** ([Scope](#goal-scope)). In the [pilot](strands-box-agent-policy.md#acceptance-criteria),
  verify injection for two subprocesses sharing one route and binding at a trusted origin. Neither
  can retrieve the credential. Remove either permission, then both. Require zero injections and zero
  forwarded protected requests.

<a id="ac-5"></a>

- **AC-5** ([Journey](#goal-journey)). On clean ARM64 Helm with reviewed images and authorized
  providers, reject unsupported pairs before provisioning. With both grants on one saved revision,
  get a real reply, push to the assigned repository, open a draft and verify both at GitHub. Push
  after renewal from the same running revision and verify the ref at GitHub. Test withdrawal and expiry separately with fresh grants. After confirmed
  withdrawal, verify GitHub still accepts the token. In both cases, require authorization to deny a fresh push of a different
  commit, verify the ref is unchanged and get another reply in the same conversation.

## Delivery and verification

| Build                                          | What passed                                                                                                                  |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Earlier private Worker adapter and model relay | Real GitHub push and draft. OCE withdrew Git, denied a fresh push and kept the conversation running.                         |
| Standalone stock Box 0.3.3 on macOS ARM64      | With a synthetic issuer, one workload pushed to a local Git origin before and after token expiry. Only Contributor advanced. |

One installed stock Box Agent must still demonstrate both grants, hosted inference, GitHub publication,
renewal and withdrawal. See the [ordered delivery plan](../../plans/20261118-strands-box.md#ordered-pull-requests).
