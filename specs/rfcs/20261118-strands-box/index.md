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

After a Codex Agent pushes a fix and opens a draft pull request, an operator should be able to
withdraw Git access and continue the conversation. We propose separate
model and Git grants for an Agent in Strands Box. A trusted parent would add credentials to
authorized requests. No process in the Agent's execution context may read, reconstruct or
exfiltrate a reusable credential.

## Motivation

A shell can export a readable key. Even with the key hidden, every process can use the granted
route because Box cannot identify the caller's executable. Use separate Agents for processes
with different rights.

[RFC #7370](https://github.com/openclaw/openclaw-enterprise/pull/7370) and its
[model-only preview #7373](https://github.com/openclaw/openclaw-enterprise/pull/7373) cover
a dedicated model key with released Box 0.3.3. Chat users cannot change workloads or use exec.
Only trusted OCE components and operators have those privileges. To cut off one Agent, stop it
and confirm retirement. Prevent redeployment with that key. Provider revocation affects everyone using the key. Deploy a new revision
if you replace the key.

[#7641](https://github.com/openclaw/openclaw-enterprise/pull/7641) proposes managed per-Agent
Credential Source grants for [#7382](https://github.com/openclaw/openclaw-enterprise/pull/7382).
This RFC proposes adding Git to the same execution. Verify both grants before the child starts and let the
operator withdraw Git while inference continues.

In a standalone Linux sandbox, stock Box ran Git. In one Pod layout it could not mount a private
`/proc`. Masking one file under `/proc` reproduced that failure on the same host. The
[split Pod](https://github.com/openclaw/openclaw-enterprise/pull/6370) starts the experimental
[Box receiver](https://github.com/strands-agents/box/pull/482) independently and uses
[listener TLS](https://github.com/openclaw/openclaw/pull/201499). In ordinary API-key mode,
operators can validate the configuration and save a draft without a model key. Deployment
requires Harness authentication and Codex can read the key.

<a id="interim-preview-for-a-dedicated-codex-api-key"></a>

### Split Pod supervisor preview

The [supervisor preview #6948](https://github.com/openclaw/openclaw-enterprise/pull/6948)
moves the key into the supervisor. A component check with an invented key reached HTTP 401.
The following limits apply to that preview.

**Any process in the contained Agent workload may call
`POST https://api.openai.com/v1/responses` with the temporary placeholder. None may read or
recover the provider key.** The trusted supervisor runs in a separate container.
Callers choose the query, request body and other headers. They can use any model, provider
tool or remote MCP server the key permits. A compromised process can spend money and send
Agent data through the provider. The route imposes no spending limit.

`policy.network.experimentalOpenAiModelCredential` requires a dedicated least-privilege provider
identity and dedicated Codex with `api_key` authentication. Allow only that public HTTPS route on
port 443. Refuse aliases, managed plugins and standalone search. Only the supervisor mounts the
key read-only. Box supplies the workload with a fresh placeholder for each execution. It reads
`env://OPENAI_API_KEY` in the supervisor container and substitutes the key only when the request
carries the matching placeholder. Refuse a missing, malformed or incorrect placeholder.

Anyone who can change the Pod’s mounts can expose the Secret. Before using a real key, the
operator must restrict who can change workloads and ensure that admission preserves the mounts.
Checking a Pod after startup cannot undo an earlier exposure. The protected design also requires
[verified delivery before release](strands-box-held-launch.md#ownership-and-release).

Stop the old execution and confirm retirement before deploying the new revision. Revoke and
replace any key the old execution could read. If retirement is uncertain, hold deployment.

<a id="scope"></a>

## Goals

<a id="goal-startup"></a>

- **Safe startup.** Release only the intended child after verified delivery.

<a id="goal-scope"></a>

- **Enforceable scope.** Authorize operations and credential use separately without exposing credentials.

<a id="goal-journey"></a>

- **Installed journey.** End Git access independently of inference on ARM64 Helm.

<a id="design"></a>
<a id="from-deployment-to-git-withdrawal"></a>

## Proposal

Dashed arrows show the proposed sequence.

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

1. The parent holds the child before Agent code runs. TokenService issues credentials.
   CredentialProxy pushes them and checks receipts for exact policy and credential versions
   on the target and every copy that can serve requests.
2. Compute checks authenticated status, containment, delivery and the launcher's acknowledgment
   before signing. The parent verifies the release against this child's identity and fresh challenge.
   Activation requires authenticated serving status, readiness, transport and routing checks.
3. For each request, Box Policy must permit the operation. OpenClaw Enterprise must authorize
   this execution's credential use for the source, destination, port, method and path. Only then
   may the parent replace the placeholder and send the request directly to the provider over
   verified TLS. OCE does not relay the request.
4. CredentialProxy confirms withdrawal only when every applicable copy reports and enforces
   the exact new version. Rejected withdrawal remains incomplete. A push past its final check
   can still start after confirmation. Reconcile unknown GitHub effects by reading
   back the ref or draft without replay.

## Interface changes

### APIs

No changes to public HTTP endpoints. The v1 credential-push admission owners must agree on
startup, status and release fields.

### IAM

Selecting Box grants nothing. An authorized administrator grants the Agent a route. Who may
separately grant credential use remains open. No additional opt-in applies. Bind access to one
authenticated current execution of the Agent revision per Sandbox. [Admission](strands-box-agent-policy.md#decision)
rejects ambiguous or mixed subjects and unenforceable restrictions before provisioning. Never
widen legacy or executable-specific grants. Prefer local checks where policy permits. Preserve
required online authorization and exact dispatch guarantees.

### Database entities

No schema changes specified. Worker and State must persist and recover startup identity.
The representation remains open.

### Driver contracts

Installation selects the Sandbox and CredentialProxy through the existing Driver pairing
interfaces. The pair must support [held startup](strands-box-held-launch.md) before accepting
both grants. [Credential Design 1.0](../20261124-credential-design-1-0/index.md) owns the
credential contracts.
V1 supports HTTP API-key inference and refuses personal access tokens, interactive login and
WebSocket credential delivery.

On nodes where the default AppArmor profile blocks a required mount, we propose letting the
installation operator [select a profile for the Box receiver](strands-box-held-launch.md#receiver-profile-for-the-split-pod).
The optional setting `drivers.sandbox.configuration.kubernetes.receiverAppArmorProfile` belongs
to the bundled Strands driver. Operators could select it without enabling model credentials.
The shared Sandbox interface stays unchanged. The setting is specific to the split Pod.

<a id="alternatives-and-open-decisions"></a>

## Simplifications

The supervisor preview requires restarts for rotation and supports neither Credential Sources
nor Git. It cannot meet AC-5. The direct-launch experiment avoids a separate receiver handoff.
The split Pod still requires [independent endpoint authentication](strands-box-held-launch.md#delivery-alternatives-and-open-decisions).
Pod NetworkPolicy cannot distinguish the file node from the trusted sender. Qualify that boundary
as described in the [held startup companion](strands-box-held-launch.md#trust-boundary).

## Acceptance Criteria

Record [integration or reproducible manual evidence](strands-box-held-launch.md#acceptance-criteria)
through Installation, Worker and the paired Drivers. Use real Box processes, invented credentials
for containment and both Agent grants for authorized requests.

<a id="ac-0"></a>

- **AC-0** ([Startup](#goal-startup)). Deploy both valid selections for legacy and deployment credentials. Incompatible selections
  produce zero module loads, factory calls or children.

<a id="ac-1"></a>

- **AC-1** ([Startup](#goal-startup)). Fail the child while the Pod is unready. Compute authenticates
  status. Worker reports sanitized terminal failure without activation.

<a id="ac-2"></a>

- **AC-2** ([Startup](#goal-startup)). Commit a new Source version, then fail delivery before
  the proxy learns it. Keep startup held even if all serving copies agree on the old version.
  Reject an old signed release at use after the commit. Verify both grants for the same execution
  and recipient against each Source's authoritative version. Also exercise a stale copy and a lost
  delivery reply.

<a id="ac-3"></a>

- **AC-3** ([Startup](#goal-startup)). Replace the child. Reject the old release and binding.
  Require fresh authentication and release before activation.

<a id="ac-4"></a>

- **AC-4** ([Scope](#goal-scope)). In the [isolated pilot](strands-box-agent-policy.md#acceptance-criteria),
  verify injection at a trusted origin for two subprocesses sharing one route and binding.
  Neither can retrieve the credential. Deny either permission independently and both together.
  Require zero injections or forwarded protected requests.

<a id="ac-5"></a>

- **AC-5** ([Journey](#goal-journey)). On clean ARM64 Helm with reviewed images and authorized
  providers, use one saved Agent revision admitted for both model and Git. Refuse an unsupported
  Driver pair before provisioning. Obtain a real reply, push to the assigned repository and open a
  draft. Read back both at GitHub. Verify a push after token renewal on that revision. Test
  confirmed withdrawal and expiry separately with fresh grants. In the withdrawal case, check
  that GitHub still accepts the token. In each case require a fresh push of a different commit
  to fail authorization. Verify an unchanged ref and another reply in the same conversation.

## Delivery and verification

[Implementation plan](../../plans/20261118-strands-box.md#ordered-pull-requests) maps AC-0–AC-5 to five pending
milestones. All remain unverified. Separately qualify the supervisor preview with an installed
Codex reply, key disclosure checks and denied requests inside Box.
