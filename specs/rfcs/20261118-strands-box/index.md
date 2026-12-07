---
status: Proposed
implementation_status: Partially implemented
author: freeqaz-openai
---

# Strands Box protected execution

**Human review and manual human merge required.**

- **ID:** RFC-20261118-strands-box
- **Created:** 2026-11-18
- **Last updated:** 2026-12-07
- **RFC PR:** [#6505](https://github.com/openclaw/openclaw-enterprise/pull/6505)
- **Implementation plan:** [Implementation plan](../../plans/20261118-strands-box.md)
- **Related:** [RFC-0023: Credential Proxy and credential lifecycle](../0023-egress-proxy-credential-lifecycle/index.md) · [Credential Design 1.0](../20261124-credential-design-1-0/index.md) · [Native GitHub PR publication](../20261126-native-github-pr-publication.md)

<a id="decision"></a>
<a id="problem-and-decision"></a>

## Summary

Let a saved Codex Agent push a fix and open a draft PR. To remove Git access in the first
release, the operator can stop the Agent. Once OCE verifies retirement, the operator can leave it
stopped or authorize a new revision that answers model requests with less or no Git access.

Renew the GitHub App token without restarting the running revision. Withdrawing Git without interrupting the conversation
is a stretch goal.

Grant model, GitHub, and approved managed API access separately. Each grant covers the whole
contained Agent (`subject: "agent"`). No Agent process or child may read, reconstruct, or
exfiltrate the credentials Box holds outside the workload.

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

- **Journey.** On installed ARM64 Helm, renew and expire GitHub App tokens on the running revision.
  After withdrawal and verified Stop, restore model access on a separately authorized revision.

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
  Start["Worker deploys a held child"] -.->|stale copy or version| Held["Keep child held"]
  Start -.->|verified release and activation| Work["Agent pushes and opens a draft PR"]
  Work -.->|operator withdraws Git or stops Agent| Remove["Pending<br/>Block issuance, renewal and delivery"]
  Remove -.->|Stop and verify retirement| Stopped["Stopped"]
  Stopped -.->|operator authorizes replacement| Result["New revision<br/>Push denied, model reply works"]

  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-dasharray:4 4
  class Held gate
  class Start,Work,Remove,Stopped,Result pending
```

Compute [releases the child](strands-box-held-launch.md#ownership-and-release) only after verifying
every staged Source for the same execution. Sandbox renders the Box configuration and Cedar policy.
Box applies the [route and credential rules](strands-box-agent-policy.md#policy-and-credential-boundary)
and sends directly over verified TLS. GitHub enforces ref rules.

TokenService renews GitHub App and OAuth tokens. Credential Proxy updates the delivery copy.
Box reads replacements through the local `credsd://` bridge. Static credentials stay fixed for
the run. During [pending withdrawal](strands-box-held-launch.md#withdraw-with-stop), a valid
cached credential can still authorize a new send.

## Interface changes

### APIs

Public HTTP endpoints stay unchanged beyond `#7641`'s `503` on `POST /agents/{agentId}/chat` while
withdrawal of a required model Source is `pending`.

### IAM

Under `#7641` and [Agent-wide Box policy](strands-box-agent-policy.md#decision), every process in
the Agent can use its admitted `subject: "agent"` routes. Separate Agents when rights differ.
Reuse `credential_source:operate`, repository grants, and `agent:operate`. Reject mixed
`subject: "agent"` and `binary` rules. Preserve legacy and executable-specific grant scope.

### Database entities

Use the next available PostgreSQL migration after whole-Agent model support. Extend the v8
`standalone` validator to admit `subject: "agent"` on `repository` `DeploymentRequestMatch`
entries for Git and PR creation. Reject mixed subjects and preserve legacy executable grants.
Persist startup identity and retirement state.

### Driver contracts

#### Original pilot

Pair `StrandsBoxSandboxDriver` and `StrandsBoxCredentialProxyDriver` for
[staged startup](strands-box-held-launch.md) under
[Credential Design 1.0](../20261124-credential-design-1-0/index.md). V1 supports HTTP API keys,
GitHub App installation tokens, and approved Connection Template static or OAuth Bearer Sources.
Refuse personal access tokens, interactive login, and WebSocket credential delivery. The optional
[receiver profile](strands-box-held-launch.md#receiver-profile-for-the-split-pod) applies only to
the bundled split Pod driver.

The Compute, CredentialProxy, and Sandbox operation contexts gain one optional Worker callback.
Staged stock Box requires it for [the two startup writes](strands-box-held-launch.md#authorization-at-send).

#### Proposed amendment for Dedicated model credentials

Use Credential Proxy for production Dedicated models. The
[original stock pilot](../20261130-box-managed-source.md) allowed one fixed OpenAI
route. Compile requests and placeholders from the admitted `DeploymentPolicy`.
For example, a new Responses endpoint must match
the model Source's Connection Template and the Installation's endpoint list. OCC
checks both before admitting a new revision. Editing the URL alone grants nothing.

- **Operator approval.** On a new Installation, enroll the Source and save a
  stopped Agent. Name both IDs in `stockLauncher.agentGrants`. Each stock
  Installation supports one Namespace, Agent and model Source. Repository access
  requires a separate opt-in. Check that both the deployer and the Agent can use
  that Source. Reject rules that require a specific executable because Box applies
  the grant to the whole Agent.
- **Requests.** Presets and Templates specify which requests may use the Source.
  Require network permission and a matching injection rule for that binding and
  presentation. Preserve anonymous routes. Reject rules Box cannot enforce.
- **Delivery.** Verify all initial values and versions before release. The trusted Box
  Proxy substitutes the credential for the placeholder. Never fall back to a direct
  key. Use the Source type to select fixed or renewable delivery, even when the
  model is the only binding. Keep refresh grants and signing keys in TokenService.
  Preserve expiry, authorization on renewal, withdrawal and retirement checks.
- **Codex device OAuth.** Require a new explicit grant for the named Agent and
  Source. Any process in that Agent can use the token through the proxy on exactly
  three HTTPS routes at `chatgpt.com:443` under `/backend-api/` — `POST codex/responses`,
  `GET wham/accounts/check` and `GET wham/config/bundle`. Keep verified account
  metadata and HTTPS transport in the Harness. Continue to refuse Codex PATs,
  interactive login inside Box and WebSocket credential delivery.

**Check access before release.** A grant can change while Box verifies launch
material. This amendment extends the activation input. Pass the Worker
callback `authorizeStagedRelease` through
`ComputeRevisionContext` to `SandboxDriver.activateStagedHarness`. It is
optional for other profiles. Before issuing a new release, managed stock Box
must call it after checking the target and material. The Worker rechecks the
claim, both principals' grants and the revision's Source approvals. If the
callback is missing or refuses, keep the launcher held. Check owner and expiry
before writing the release. The IAM check and Kubernetes write are separate
operations. Revocation after release follows the existing withdrawal procedure.

This release check covers the grant used to start the Agent. The separate
[authorization at send](strands-box-held-launch.md#authorization-at-send)
requirement also covers the initial material write. It requires the Worker to
recheck authority as each Kubernetes request starts. The release check alone
does not satisfy that requirement.

#### Development exception for the default receiver

Keep the ARM64 `--receive-container` launcher for development with masked procfs
and a test Responses endpoint. **Codex and its tools can read and copy the key.**
They can copy it beyond the network controls. Use a disposable test key.
Keep the stock launcher separate. Never switch launchers or fall back to a
direct key if proxy delivery fails.

**Proposed, pending a common Installation setting.** An operator must enable
development features for the Installation. Selecting the default receiver or
omitting `stockLauncher` grants no permission. Helm uses production process
settings even on a local cluster. Keep those startup checks.

For this receiver only, replace the Namespace Secret with an explicit model
Source. Check development permission at admission and again in the Worker.
Reject other placements and renewable credentials before delivery. Keep the
existing Strands pairing with OCC TokenService.

1. Check the deployer and Agent can each operate the exact ready static Source
   in the Agent's Namespace. Record the receiver and Source on the revision.
2. The Worker resolves the key through TokenService and rechecks authorization
   before launch. Kubernetes Compute stages the key for that Harness revision.
   Strands uses the existing model file in the receiver Pod. Keep this binding
   out of the separate Gateway and workspace file node. Namespace workload
   managers can also read the staged copy.
3. Redeploy for a new value. Withdrawal blocks later managed starts. Stop the
   receiver before deleting its copy, including on abandoned deployments.
   Revoke the provider key if copies outside the Pod must stop working.

<a id="alternatives-and-open-decisions"></a>

## Simplifications

Direct launch on stock Box `v0.3.3` avoids
[descriptor handoff](strands-box-held-launch.md#delivery-alternatives-and-open-decisions).
Reuse `#7641`'s staged activation handshake, Box's `credsd://` renewal, and C6's REST allowlist.
In a split Pod, NetworkPolicy alone cannot [isolate the file node](strands-box-held-launch.md#trust-boundary).

## Acceptance Criteria

Run [integration or reproducible manual checks](strands-box-held-launch.md#acceptance-criteria)
through Installation, Worker and paired Drivers. Use real Box `v0.3.3` for stock
and the matched ARM64 build for the receiver. Use disposable test credentials.

<a id="ac-0"></a>

- **AC-0** ([Startup](#goal-startup)). Deploy valid legacy and v8 `standalone` selections.
  Incompatible pairs load no module, call no factory, and start no child.

<a id="ac-1"></a>

- **AC-1** ([Startup](#goal-startup)). Fail an unready child. Compute authenticates status. Worker
  reports sanitized terminal failure without activation.

<a id="ac-2"></a>

- **AC-2** ([Startup](#goal-startup)). Verify all staged Source versions (model, Git, and any
  approved API Sources) against TokenService for one execution and recipient. Hold startup after an
  unseen commit even if all copies agree. Reject stale releases at use. Test one stale copy and a
  lost reply. Order actual Box spawn and initial material delivery with Stop or withdrawal
  admission. Verify both outcomes independently after dispatch.

<a id="ac-3"></a>

- **AC-3** ([Startup](#goal-startup)). Replace the child. Reject its predecessor's release and
  binding. Require fresh authentication and release.

<a id="ac-4"></a>

- **AC-4** ([Scope](#goal-scope)). In the [pilot](strands-box-agent-policy.md#acceptance-criteria),
  verify injection for two subprocesses sharing one `subject: "agent"` route and binding without
  credential disclosure. Remove either permission, then both. Require zero injections and zero
  forwarded requests. Reject mixed `subject: "agent"` and `binary` rules before provisioning.

- **AC-4a (Model delivery).** Deploy through the Worker. Change the approved endpoint and verify
  the new destination receives the intended value. Deny injection on the old route, on
  an anonymous route and without the grant. Check that Codex and its tools cannot read
  the value. Reject PATs. Verify a model-only OAuth turn through the proxy. Repeat
  after renewal on the same revision. Deny an expired token and a stale release.

- **AC-4b (Development receiver).** Verify direct use against a test endpoint,
  rotation on redeploy and cleanup after Stop. Confirm the separate Gateway
  lacks this binding. Refuse production use, lost grants and nonstatic Sources
  without starting the receiver. A changed installation must still permit Stop.

<a id="ac-5"></a>

- **AC-5** ([Journey](#goal-journey)). Use clean ARM64 Helm, reviewed images, and authorized
  providers. Reject unsupported pairs before provisioning. Run these checks on one saved Agent.

  1. **Publish.** Admit model, GitHub App, and any approved API grants on one revision. Get a real
     model reply, push over native Git smart-HTTP, and open a draft PR with `gh api`. Verify both
     at GitHub.
  2. **Renew.** Replace the one-hour GitHub App token through `credsd://`. Push again on that same
     running revision without restarting Box. Verify the ref.
  3. **Withdraw.** Start with fresh grants and an authorized push. Exercise the
     [pending and retirement checks](strands-box-held-launch.md#withdraw-with-stop), including the
     interval before Stop with Worker offline. Keep replacement blocked until retirement is confirmed.
  4. **Replace.** Separately authorize a revision with model access and reduced or no Git access.
     Record both revision IDs. Try pushing a distinct child commit to the same ref. Require an
     authorization denial. Verify unchanged GitHub refs, independent acceptance of the original token by GitHub, and a
     fresh model reply from the replacement.
  5. **Expire without renewal.** Start with fresh grants and an authorized push. Let the Git token
     expire. Verify `credsd://` refuses the expired token. Require a denied push, an unchanged GitHub ref, and
     a fresh model reply on the same revision and conversation without restarting Box.

## Delivery and verification

[#8191](https://github.com/openclaw/openclaw-enterprise/pull/8191) implements the
[managed stock launcher](../../../docs/reference/drivers/strands-box.md#use-a-managed-model-source)
changes for static model Sources and Codex device login. The development
receiver proposal above is pending implementation. The amendment leaves
the stock launcher's dedicated-key mode unchanged.

The API and Worker checks use a controlled issuer and Kubernetes responses.
On a running Box, verify substitution, refusal before an upstream request and
use of a renewed token.

| Build                                          | What passed                                                                                                                  |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Earlier private Worker adapter and model relay | Real GitHub push and draft PR. OCE withdrew Git, denied a fresh push, and kept the conversation running.                     |
| Standalone stock Box 0.3.3 on macOS ARM64      | With a synthetic issuer, one workload pushed to a local Git origin before and after token expiry. Only Contributor advanced. |

The combined journey on one installed stock Box Agent remains unverified. See the
[ordered delivery plan](../../plans/20261118-strands-box.md#ordered-pull-requests).
