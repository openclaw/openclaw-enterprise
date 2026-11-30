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
- **Related:** [RFC-0023: Credential Proxy and credential lifecycle](../0023-egress-proxy-credential-lifecycle/index.md) · [Credential Design 1.0](../20261124-credential-design-1-0/index.md) · [Native GitHub PR publication](../20261126-native-github-pr-publication.md)

<a id="decision"></a>
<a id="problem-and-decision"></a>

## Summary

Grant model, GitHub repository, and approved managed API Sources separately under whole-Agent
(`subject: "agent"`) policy on stock Box `v0.3.3` so a saved Codex Agent can get a model reply,
push over native Git smart-HTTP, and open a draft PR with `gh api`. Stock Box rotates finite
1-hour GitHub App installation tokens and OAuth tokens via its local `credsd://` socket without
restarting. In the first release, withdrawal records `pending` immediately (`503` on new HTTP chat
for required model Sources), blocks further renewals, and completes through verified Stop, confirmed
retirement, and redeployment of a new Agent revision. In-place withdrawal without Stop is a stretch
goal. Box holds all credentials outside the contained workload; no Agent process or child may read,
reconstruct, or exfiltrate them.

## Motivation

The dedicated-key pilot merged in [#7370](https://github.com/openclaw/openclaw-enterprise/pull/7370)
and [#7373](https://github.com/openclaw/openclaw-enterprise/pull/7373), with ARM64 qualification on
Box `v0.3.3` pending. [#7641](https://github.com/openclaw/openclaw-enterprise/pull/7641) (`#7382`)
proposes managed static model grants using `subject: "agent"` and staged activation. This RFC
extends that design to combine model, GitHub App, and approved managed API Sources in one Agent
revision, verifying every staged Source version before releasing the child.

<a id="interim-preview-for-a-dedicated-codex-api-key"></a>
<a id="split-pod-supervisor-preview"></a>

Earlier previews—the [split Pod](https://github.com/openclaw/openclaw-enterprise/pull/6370)
([receiver](https://github.com/strands-agents/box/pull/482),
[listener TLS](https://github.com/openclaw/openclaw/pull/201499)) and the
[supervisor preview](https://github.com/openclaw/openclaw-enterprise/pull/6948)—lack
[verified delivery before release](strands-box-held-launch.md#ownership-and-release) across combined
Sources.

<a id="scope"></a>

## Goals

<a id="goal-startup"></a>

- **Startup.** Release only the intended child after verifying all staged Source versions.

<a id="goal-scope"></a>

- **Scope.** Enforce Box egress policy and OCE credential authority independently under
  `subject: "agent"` without widening legacy executable grants.

<a id="goal-journey"></a>

- **Journey.** Support live GitHub App token renewal and expiry on a running Agent revision, and
  withdraw or narrow Git access via verified Stop and redeployment while keeping model inference on
  installed ARM64 Helm.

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
  Start["<b>Worker deploys</b><br/>Parent holds child"] -.->|stale copy or version skew| Held["<b>No release</b><br/>Child stays held"]
  Start -.->|verified release and activation| Work["<b>Running revision</b><br/>Model reply, Git push, gh api PR<br/>credsd:// renews expiring tokens"]
  Work -.->|first-release withdrawal| Remove["<b>Stop and withdraw</b><br/>Pending + 503 model chat;<br/>refuse renewals; retire Pod & copies"]
  Remove -.->|retirement unverified| Unknown["<b>Withdrawal pending</b><br/>Report last possible use<br/>or record unknown"]
  Remove -.->|retirement confirmed| Result["<b>New revision</b><br/>Git removed or narrowed<br/>Push denied; model reply works"]
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-dasharray:4 4
  class Held,Unknown gate
  class Start,Work,Remove,Result pending
```

**Staged startup and multi-Source composition.** TokenService issues and renews credentials;
CredentialProxy verifies delivery across serving copies. Extending `#7641`'s
[staged activation handshake](strands-box-held-launch.md#ownership-and-release), Compute verifies
every staged Source version (model, GitHub App, and any approved Connection Template static or OAuth
Bearer API Sources) for the same Pod, Agent revision, challenge, and policy/config hashes before
releasing the child. Box `v0.3.3` renders distinct `[egress.<name>]` sections, distinct
placeholders, and Cedar `policy.dw` permits, sending directly over verified TLS only when both Box
policy and OCE authorization hold.

**Git, PR publication, and non-goals.** Repository access follows
[RFC-20261126-native-github-pr-publication](../20261126-native-github-pr-publication.md) and
[Credential Design 1.0](../20261124-credential-design-1-0/index.md): native Git smart-HTTP
(`github.com:443/{owner}/{repo}.git`), `POST api.github.com:443/repos/{owner}/{repo}/pulls` via
`gh api`, C6's full-Source read-coverage check for PR creation, and coarse GitHub App token
narrowing. GitHub branch and repository rules enforce ref policy; OCE does not enforce per-ref push
allowlists, GraphQL inspection, or proxy-side draft-only PR checks. See
[Agent-wide Box policy](strands-box-agent-policy.md#policy-and-credential-boundary) for Box `v0.3.3`
dual-presentation and Cedar matching specifics. `#7482` PR readback and `#7642` Issues remain out of
scope until their numeric-path, bounded-query, JSON-body, and subject requirements are separately
admitted.

**Live renewal versus first-release withdrawal.** Unmodified Box `v0.3.3` refreshes finite 1-hour
GitHub App installation tokens and OAuth tokens near expiry—and refuses expired tokens—through its
local `credsd://` (`type = "token"`) Unix socket (`CREDSD_SOCKET` inside the outer launcher
container, outside Box's PID and mount namespaces) without restarting Box. First-release withdrawal
still uses verified Stop and redeployment: OCC/API records `pending` immediately, returns `503` on
new `POST /agents/{agentId}/chat` calls for required model Sources, and blocks further issuance,
renewal, and delivery for every grant of the retiring execution. Withdrawal stays `pending` until
[retirement verification](strands-box-held-launch.md#ownership-and-release) confirms Pod,
execution, route, and credential-copy removal and reports the last possible credential-use timestamp
(or `unknown` if unproved). OCE refuses stale copies, rollback to a pre-withdrawal revision, and
silent grant restoration. Read back uncertain GitHub effects without replay. In-place withdrawal
without Stop remains a stretch goal.

## Interface changes

### APIs

Public HTTP endpoints stay unchanged beyond `#7641`'s `503` on `POST /agents/{agentId}/chat` while
withdrawal of a required model Source is `pending`.

### IAM

Build on `#7641` and [Agent-wide Box policy](strands-box-agent-policy.md#decision): every process in
the contained Agent can use its admitted `subject: "agent"` routes, so separate Agents when rights
differ. Reuse `credential_source:operate`, repository grants, and `agent:operate`. Strictly forbid
mixed `subject: "agent"` and `binary` rules, and never widen legacy or executable-specific grants.

### Database entities

Extend PostgreSQL's v8 `standalone` validator in a `0101` follow-up migration (`0102`) to admit
`subject: "agent"` on `repository` `DeploymentRequestMatch` entries (including
`POST api.github.com/repos/{owner}/{repo}/pulls`), reject mixed `subject: "agent"` and `binary`
rules, and preserve legacy executable grants. Persist startup identity and retirement state.

### Driver contracts

Pair `StrandsBoxSandboxDriver` and `StrandsBoxCredentialProxyDriver` for
[staged startup](strands-box-held-launch.md) under
[Credential Design 1.0](../20261124-credential-design-1-0/index.md). V1 supports HTTP API keys,
GitHub App installation tokens, and approved Connection Template static or OAuth Bearer Sources;
refuse personal access tokens, interactive login, and WebSocket credential delivery. The optional
[receiver profile](strands-box-held-launch.md#receiver-profile-for-the-split-pod) applies only to
the bundled split Pod driver. The shared Sandbox interface stays unchanged.

<a id="alternatives-and-open-decisions"></a>

## Simplifications

Direct launch on stock Box `v0.3.3` avoids
[descriptor handoff](strands-box-held-launch.md#delivery-alternatives-and-open-decisions), reuses
`#7641`'s staged activation handshake and `credsd://` rotation, and adopts C6's REST allowlist
instead of proxy-side ref or GraphQL inspection. In a split Pod, NetworkPolicy alone cannot
[isolate the file node](strands-box-held-launch.md#trust-boundary).

## Acceptance Criteria

Run [integration or reproducible manual checks](strands-box-held-launch.md#acceptance-criteria)
through Installation, Worker, paired Drivers, and real Box `v0.3.3` with invented containment
credentials.

<a id="ac-0"></a>

- **AC-0** ([Startup](#goal-startup)). Deploy valid legacy and v8 `standalone` selections.
  Incompatible pairs load no module, call no factory, and start no child.

<a id="ac-1"></a>

- **AC-1** ([Startup](#goal-startup)). Fail an unready child. Compute authenticates status; Worker
  reports sanitized terminal failure without activation.

<a id="ac-2"></a>

- **AC-2** ([Startup](#goal-startup)). Verify all staged Source versions (model, Git, and any
  approved API Sources) against TokenService for one execution and recipient. Hold startup after an
  unseen commit even if all copies agree; reject stale releases at use. Test one stale copy and a
  lost reply.

<a id="ac-3"></a>

- **AC-3** ([Startup](#goal-startup)). Replace the child. Reject its predecessor's release and
  binding; require fresh authentication and release.

<a id="ac-4"></a>

- **AC-4** ([Scope](#goal-scope)). In the [pilot](strands-box-agent-policy.md#acceptance-criteria),
  verify injection for two subprocesses sharing one `subject: "agent"` route and binding without
  credential disclosure. Remove either permission, then both; require zero injections and zero
  forwarded requests. Reject mixed `subject: "agent"` and `binary` rules before provisioning.

<a id="ac-5"></a>

- **AC-5** ([Journey](#goal-journey)). On clean ARM64 Helm with reviewed images and authorized
  providers, reject unsupported pairs before provisioning. On one saved Agent revision with model
  and GitHub App grants (and any approved API Source), get a real model reply, push via native Git
  smart-HTTP, open a draft PR via `gh api` (`POST api.github.com/repos/{owner}/{repo}/pulls`), and
  verify both at GitHub. Renew the 1-hour GitHub App token via `credsd://` without restarting Box,
  push from the same running revision, and verify the ref. Test withdrawal and expiry separately
  from fresh grants and an authorized push:
  - **Withdrawal (first-release path).** Request withdrawal/Stop. Verify immediate `pending` state
    (`503` on new chat for required model Sources) and refusal of issuance, renewal, and delivery
    for every grant of the retiring execution. Keep `pending` until OCE confirms retirement of Pod,
    execution, route, and copies, reporting last possible use (or `unknown`). Refuse stale copies,
    rollback, and silent restoration. After confirmation, separately authorize and deploy a new
    Agent revision keeping model access while removing or narrowing Git; record both revision IDs.
    Try pushing a distinct child commit to the same ref and require: (1) authorization denial,
    (2) unchanged GitHub refs, (3) independent proof GitHub still accepts the original installation
    token, and (4) a fresh model reply.
  - **Expiry without renewal (single running revision).** Let the Git token expire without stopping
    or redeploying. Confirm `credsd://` refuses the expired token without restarting Box, the push
    is denied, the GitHub ref is unchanged, and another model reply succeeds in the same running
    revision and conversation.

## Delivery and verification

| Build                                          | What passed                                                                                                                  |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Earlier private Worker adapter and model relay | Real GitHub push and draft PR. OCE withdrew Git, denied a fresh push, and kept the conversation running.                     |
| Standalone stock Box 0.3.3 on macOS ARM64      | With a synthetic issuer, one workload pushed to a local Git origin before and after token expiry. Only Contributor advanced. |

One installed stock Box `v0.3.3` Agent must still demonstrate combined grants, hosted inference,
native GitHub push and `gh api` PR publication, `credsd://` renewal and expiry on one running
revision, and first-release Stop-and-redeploy withdrawal. See the
[ordered delivery plan](../../plans/20261118-strands-box.md#ordered-pull-requests).
