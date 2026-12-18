---
status: Proposed
implementation_status: Not implemented
author: EmilienM
---

# Proposal: route Dedicated Gateway utility completions through the Harness

- **ID:** RFC-20261217-gateway-utility-model-route
- **Created:** 2026-12-17
- **Last updated:** 2026-12-17
- **Related:** [Missing session titles and Activity recaps on Dedicated OpenClaw #8895](https://github.com/openclaw/openclaw-enterprise/issues/8895), [Utility thinking level #209804](https://github.com/openclaw/openclaw/issues/209804), [Shared model provider](0028-shared-model-provider.md), [Gateway startup credentials](20261125-gateway-startup-credentials.md), [Shared sandbox network policy](20261215-shared-sandbox-network-policy.md)

<a id="problem-and-decision"></a>

## Summary

Delegate a Dedicated Gateway's utility completions, such as session titles,
conversation labels, Activity recaps and notification summaries, to the Harness
through the existing isolated-completion hook (`runIsolatedCompletionV2` with
authBootstrap `harness`). The Gateway keeps no model credential and no model
egress; the Harness resolves the session's model runtime inside the Sandbox and
returns the result. The runtime half lands upstream in openclaw/openclaw first,
followed by an enterprise runtime pin bump and Driver wiring.

## Motivation

A Dedicated OpenClaw Agent splits the Gateway from the Harness, and utility
completions run on the Gateway. The [Kubernetes Compute
Driver](../../apps/controller/src/drivers/compute/kubernetes/index.ts) delivers
the Harness authentication binding only in embedded mode (`harnessAuth: embedded
? deliveredHarnessAuth : undefined` in the Gateway deployment path), and [runtime
isolation](../../docs/reference/security/runtime-isolation.md) keeps the durable
boundary: a separate Gateway receives no model credential through this binding.
The same Driver grants the dedicated Gateway no model egress; the native worker
NetworkPolicy branch is marked `TODO(model-egress-proxy)`, and [networking and
isolation](../../docs/reference/drivers/kubernetes-compute/networking-and-isolation.md)
routes model egress to the Harness Pod in dedicated mode. Session titles,
conversation labels, Activity recaps and notification summaries therefore
never work on a Dedicated OpenClaw Agent on an OpenShell Sandbox
([#8895](https://github.com/openclaw/openclaw-enterprise/issues/8895)).

The pinned upstream runtime ([runtime source
pin](../../deploy/runtime/openclaw-source.json), commit `bdc11ab2e`) resolves
utility completions inside the calling process: `hasAvailableUtilityCompletionAuth`
and `resolveUtilityCompletionRuntimeForAgent` in `src/agents/utility-completion.ts`
require a prepared model runtime snapshot and prepared auth in that process, and
no route delegates the completion to the worker. The dedicated Gateway has
neither, so its utility attempts cannot resolve a model runtime and fail.

The same upstream runtime already ships the hook this proposal reuses:
`runIsolatedCompletionV2` with authBootstrap `harness` runs constrained
completions inside the Harness while the credential stays in the Sandbox.

<a id="scope"></a>

## Goals

1. Session titles, conversation labels, Activity recaps and notification
   summaries work on a Dedicated OpenClaw Agent without a Gateway-held model
   credential or Gateway model egress.
2. Model credentials and model egress stay owned by the Sandbox and Harness.
3. `agents.defaults.utilityModel: ""` keeps its meaning: recap,
   notification-summary and session-title attempts stop, while conversation
   labels keep the existing primary fallback attempt.
4. Delegated completions keep the utility request restrictions, including the
   required "off" thinking level
   ([#209804](https://github.com/openclaw/openclaw/issues/209804)).

## Non-goals

- Binding a model credential to the Gateway, which [configuration
  secrets](../../docs/reference/configuration/secrets.md) blocks, or granting
  the Gateway model egress directly.
- The per-Agent restricted model egress proxy (`TODO(model-egress-proxy)`); it
  stays the long-term path for general model egress.
- Changing primary chat routing, Codex, or the shared provider and egress
  decisions of [shared model provider](0028-shared-model-provider.md).
- The upstream protocol change itself; it is proposed and reviewed in
  openclaw/openclaw.

<a id="design"></a>

## Proposal

### Route utility completions through the Harness

Keep the current callers on the Gateway: session titles, conversation labels,
Activity recaps and notification summaries. Replace their local model
resolution with a delegated completion. The Gateway sends the utility completion
request to the Harness over the existing session channel; the Harness resolves
the session's prepared model runtime and runs the completion through
`runIsolatedCompletionV2` with authBootstrap `harness`, preserving the utility
request restrictions and credential custody in the Sandbox; the Harness returns
the result to the Gateway.

The route reuses the session channel, so it requires an admitted, retained
session worker for the session; the [session-worker capacity
limit](../../docs/reference/harness-execution.md#limits), eight retained
workers by default with additional sessions refused at capacity, can leave a
utility request with no destination. When no worker is admitted, or the
delegated completion fails, the Gateway skips the attempt silently with no
retry, and the feature falls back to its non-model behavior: a fallback title
or label, or no recap or summary.

The dedicated Gateway gains no model credential and no egress rule.
`hasAvailableUtilityCompletionAuth` learns to treat a harness-bootstrapped route
as available without a host credential (see Unresolved questions).

### Architecture

Dashed arrows show the proposed route; no dashed edge ships in this RFC's PR.
The Harness-to-provider edge is the existing session model path.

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
  Dashboard["<b>Dashboard caller</b><br/>Opens the session"]
  Gateway["<b>Dedicated Gateway</b><br/>Requests a title,<br/>label or recap"]
  Harness["<b>Harness</b><br/>runIsolatedCompletionV2<br/>authBootstrap: harness"]
  Provider["<b>Model provider</b><br/>Utility completion"]
  Dashboard --> Gateway
  Gateway -.->|delegated completion| Harness
  Harness --> Provider
  classDef actor fill:#F1EEF5,stroke:#A091AD,color:#3A3243,stroke-width:1px
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-width:1px,stroke-dasharray:4 4
  class Dashboard,Gateway actor
  class Harness,Provider pending
  linkStyle default stroke:#8B949E,stroke-width:1px
```

### Request lifecycle

The delegation step is proposed; the Harness-to-provider turn is the
implemented session path.

```mermaid
sequenceDiagram
  participant Gateway
  participant Harness
  participant Provider
  Gateway->>Harness: Utility completion request (proposed)
  Harness->>Provider: runIsolatedCompletionV2 with session auth
  Provider-->>Harness: Completion result
  Harness-->>Gateway: Title, label or recap text
```

### Off switch and restrictions

`agents.defaults.utilityModel: ""` keeps the behavior documented in
[stop background model
requests](../../docs/guides/agent-http-chat.md#stop-background-model-requests):
upstream maps the trimmed empty setting to `kind: "disabled"`,
`selectUtilityModel` returns `{ disabled: "config" }`, and the recap,
notification-summary and session-title paths make no model request, while
`generateConversationLabel` keeps its primary fallback attempt. Delegated
completions reuse the utility request restrictions, so a utility model must
still support an "off" thinking level.

## Interface changes

### APIs

No changes.

### IAM

No changes.

### Database entities

No changes.

### Driver contracts

No Driver contract change lands in this RFC's own PR. The future implementation
records two implications for the enterprise Driver-contract RFC that delivers
the wiring:

- Gateway configuration keeps delivering no model credential to a dedicated
  Gateway; the harness delegation must not require [secret
  bindings](../../docs/reference/configuration/secrets.md) or
  [storage](../../docs/reference/drivers/kubernetes-compute/storage-and-credentials.md)
  changes on the Gateway.
- Networking keeps the current [model
  egress](../../docs/reference/drivers/kubernetes-compute/networking-and-isolation.md)
  shape: model traffic leaves from the Harness Pod. The Driver sets the native
  worker profile (`OPENCLAW_NATIVE_WORKER_PROFILE`) at implementation time
  without changing the NetworkPolicy contract.

## Simplifications

Delegating through the existing `runIsolatedCompletionV2` plus authBootstrap
`harness` hook reuses the current isolated-completion contract and avoids new
Gateway-to-worker frames, feature negotiation, session-less admission, and the
per-Agent model egress proxy. No other infrastructure simplification.

## Acceptance Criteria

- **AC-1 — Utility features work on a Dedicated Agent:** Given a Dedicated
  OpenClaw Agent on an OpenShell Sandbox with a working session model, when a
  conversation runs, then session titles, conversation labels, Activity recaps
  and notification summaries appear. Verify with the env-gated
  `openshell-private-model-openclaw-real`
  [lane](../../tests/integration/openshell-private-model-openclaw-real.test.ts),
  extended at implementation time to assert the generated session title and
  conversation label on the session record, and Activity recap evidence in the
  session record or Gateway logs. Notification summaries need a delivered
  notification to observe, and the lane drives no notification channel, so
  they remain unverified without console access to a configured channel.
- **AC-2 — Off switch preserved:** Given `agents.defaults.utilityModel: ""` in
  the Agent's Configuration, recap, notification-summary and title attempts
  make no model request, and conversation labels keep the primary fallback
  behavior. Verify with upstream runtime coverage pinned by the enterprise pin
  bump, plus the AC-1 lane with the setting applied.
- **AC-3 — Credential custody unchanged:** After AC-1, the dedicated Gateway
  Pod holds no model credential in its environment or staged Secrets, and its
  NetworkPolicy grants no model egress. Verify with the [Gateway
  configuration](../../tests/conformance/kubernetes-gateway-configuration-cases.ts)
  and [network
  profile](../../tests/conformance/kubernetes-network-profile-cases.ts)
  conformance cases.
- **AC-4 — Request restrictions preserved:** A delegated completion keeps the
  utility request restrictions of the current utility path, including the "off"
  thinking level. Verify with the upstream runtime tests pinned by the
  enterprise pin bump.

## Delivery and verification

1. Upstream runtime PRs in openclaw/openclaw land first: the harness delegation
   route, the `hasAvailableUtilityCompletionAuth` semantics, and
   prepared-snapshot handling for the dedicated Gateway.
2. An enterprise `chore(runtime)` pin bump picks up the upstream commit.
3. An enterprise Driver and configuration PR wires the route, extends the AC-3
   conformance cases, and enables the AC-1 lane. That PR requires a security
   review of the credential-custody boundary before it merges.

Nothing in this RFC's PR is implemented. The future implementation PR verifies
each AC above by ID.

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

The harness hook reuses a restricted completion path the runtime already
offers, keeps credential custody in the Sandbox, and needs no new protocol
surface. Session-less Gateway-to-worker frames would add feature negotiation
and session-less admission for the same result. The per-Agent restricted model
egress proxy is the long-term answer for general model egress but is heavier
than utility completions need and does not keep credential custody in the
Sandbox. Binding the model key to the Gateway is blocked by configuration
secrets. Retaining current behavior leaves session titles, conversation labels,
Activity recaps and notification summaries broken on every Dedicated OpenClaw
Agent.

## Unresolved questions

- Does the dedicated Gateway hold any prepared model runtime snapshot today,
  without which even a harness route cannot resolve? Owner: upstream
  openclaw/openclaw maintainers.
- Should `hasAvailableUtilityCompletionAuth` treat an authBootstrap `harness`
  route as available without a host credential? Owner: upstream openclaw/openclaw
  maintainers.
- Where does the Driver set `OPENCLAW_NATIVE_WORKER_PROFILE`, and to what
  value? Owner: enterprise Driver owners, at implementation time.
- Does the enterprise Driver-contract RFC for the implementation cover only
  the profile and networking side, with the protocol change reviewed upstream
  in openclaw/openclaw? Owner: this RFC's reviewer, during this RFC's review.

## References

- [Dedicated OpenClaw session titles and Activity recaps #8895](https://github.com/openclaw/openclaw-enterprise/issues/8895)
- [Utility thinking level #209804](https://github.com/openclaw/openclaw/issues/209804)
- [Runtime isolation](../../docs/reference/security/runtime-isolation.md)
- [Networking and isolation](../../docs/reference/drivers/kubernetes-compute/networking-and-isolation.md)
- [Storage and credentials](../../docs/reference/drivers/kubernetes-compute/storage-and-credentials.md)
- [Configuration secrets](../../docs/reference/configuration/secrets.md)
- [Harness execution limits](../../docs/reference/harness-execution.md#limits)
- [Stop background model requests](../../docs/guides/agent-http-chat.md#stop-background-model-requests)
- [Shared model provider RFC](0028-shared-model-provider.md)
- [Gateway startup credentials RFC](20261125-gateway-startup-credentials.md)
- [Shared sandbox network policy RFC](20261215-shared-sandbox-network-policy.md)
