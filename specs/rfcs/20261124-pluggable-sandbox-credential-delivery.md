---
status: Proposed
implementation_status: Not implemented
author: freeqaz-openai
---

# Proposal: Sandbox and Proxy pairs

- **ID:** RFC-20261124-pluggable-sandbox-credential-delivery
- **Created:** 2026-11-24
- **Last updated:** 2026-11-30
- **RFC PR:** [#7209](https://github.com/openclaw/openclaw-enterprise/pull/7209)
- **Related:** [RFC-0023: Credential Proxy and credential lifecycle](0023-egress-proxy-credential-lifecycle/index.md)

## Summary

Before deploying a saved Agent, verify that the selected external Sandbox
and Credential Proxy can enforce its exact grants. Require proof at launch
and when the operator withdraws access.

## Motivation

[Credential Design 1.0](20261124-credential-design-1-0/index.md) defines
Source custody, Driver selection and staged delivery.
[#7211](https://github.com/openclaw/openclaw-enterprise/pull/7211) separates
package loading for delivery from legacy serving. Loading cannot prove enforcement.
[Admission](../../apps/controller/src/composition/openshell-credential-admission.ts)
needs to check the grants instead of the provider name.
[Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
needs workspace and launch evidence from Sandbox.

For Strands Box, [#7370](https://github.com/openclaw/openclaw-enterprise/pull/7370)
and [#7373](https://github.com/openclaw/openclaw-enterprise/pull/7373) cover
a dedicated key. Stop ends that execution. The pilot has no per-Agent
Source grant to withdraw. [#7641](https://github.com/openclaw/openclaw-enterprise/pull/7641)
proposes managed per-Agent Source grants. [#6505](https://github.com/openclaw/openclaw-enterprise/pull/6505)
proposes model and Git grants together, with a stronger check at release
against each Source’s authoritative version.

## Proposal

### Admit the saved grants

Use the existing Installation selection. One registration owns the
`sandbox` and `credential_proxy_delivery` views. A profile that uses legacy
serving also requires `credential_proxy`. A sandbox-only deployment needs
no delivery view.

Before queueing a deployment, OpenClaw Control Plane (OCC) authorizes
network access and credential use separately. The pair must compile the
full network and injection rules. Reject ambiguous rules and any rule the
pair cannot enforce. Never widen executable grants.

### Start the intended execution

Follow [Credential Design 1.0’s fresh Harness startup](20261124-credential-design-1-0/installation-credential-ownership.md#amendment-start-a-fresh-harness-at-activation).
Compute provisions an idle target through Sandbox. Worker rechecks the
deployer’s and Agent’s Source authority. It supplies a resolver limited
to the admitted Source, its immutable TokenService instance and this
configuration call. Proxy authenticates the live target before resolving
material. To attach a provider it already manages, Proxy verifies the
same target, ownership and policy without transferring material.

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
    nodeSpacing: 20
    rankSpacing: 24
    padding: 12
---
flowchart LR
  S["<b>Sandbox</b><br/>Verify network policy"]
  P["<b>Credential Proxy</b><br/>Verify delivery"]
  W["<b>Worker</b><br/>Recheck authority"]
  C["<b>Compute</b><br/>Activate same target"]
  S -.-> W
  P -.-> W
  W -.-> C
  classDef checks fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef gate fill:#FFF2DB,stroke:#BC9050,color:#503710,stroke-width:1px
  class S,P checks
  class W,C gate
```

For model-only startup, Compute prepares fresh inputs with placeholders.
After Sandbox confirms the applied policy and Proxy confirms delivery,
Worker rechecks both the deployer’s and the Agent’s authority to use the
Source. If either has lost access, keep the child stopped. Only Compute
may release that same target after this final check. Compute
verifies authenticated Harness and workspace readiness before publishing
routes. Hold startup on stale or unknown results. Reconcile lost
acknowledgments before retrying.

### Enforce only the granted operation

No Agent process may read a reusable credential. Keep credentials out of
inference inputs, transcripts, tool results and logs. Never send GitHub
credentials to the model provider. Sandbox blocks direct access around the
Proxy. OpenShell’s documented temporary exceptions apply only to OpenShell.

**Hosted OpenAI Responses.** An explicit whole-Agent grant can authorize
`POST https://api.openai.com/v1/responses`. Any process in that contained
execution can use the operation, including provider tools the key permits.
The Proxy authenticates the execution independently of its placeholder.
It verifies the HTTPS destination, method, path and required presentation
before adding the key to the provider request. Other executions have no
authority from this grant.

**Codex OAuth.** Refuse [the Codex executable profile](20261124-credential-design-1-0/codex-device-login.md#renewal-and-delivery)
unless the pair enforces the exact executable and request rules.

**Native Git with a staged model.** The [current reference](../../docs/reference/sandbox-policies.md#source-backed-native-git)
covers Dedicated Codex and OpenShell. An external pair offering both must
follow [combined admission](20261124-credential-design-1-0/codex-device-login.md#combine-repository-execution-with-staged-model-delivery).
One registration supplies Sandbox, native Git proxy and staged delivery.
After model delivery, Compute verifies the Git route and the original
launcher, which still holds the child. Worker commits the active Agent
revision under its queue claim before the issuer installs Git material.
Worker rechecks the deployer’s and Agent’s model Source authority. Compute
releases that launcher only after the issuer fence and both readiness
checks pass for the committed revision. Preserve Repository
issuance, expiry and withdrawal rules.

**Shared-token Git.** [Credential Design 1.0](20261124-credential-design-1-0/index.md#shared-git-policy)
defines Repository Read and Read/write. GitHub enforces branch rules.
[OpenShell](../../docs/reference/credential-sources.md#implementation-status)
shares a Source across Agents with separate Repository grants. These
grants exclude GitHub REST and pull request creation.

**Optional Git restrictions.** A pair that offers ref restrictions must
check the Agent’s repositories, operations, refs and expiry on every
request. Allowing the network destination is insufficient. Confirm
withdrawal only when the pair enforces the reduced grants and blocks
stale installations. Keep pull request creation disabled until the pair
can authorize both head and base. Preserve existing external native Git,
prepared-ref and pull request guarantees until a replacement proves
equivalent. Credential Design 1.0 need not retain those modes.

## Source lifecycle

Follow the [TokenService update contract](20261124-credential-design-1-0/token-service-instance-and-updates.md).

1. **Update.** TokenService commits replacement or renewal, then notifies
   the recorded delivery owner. It sends the Source identity and optional
   opaque material version. It omits the material and Agent revision.
   Compute verifies Namespace placement. Proxy verifies the resource it
   owns before resolving versioned material. Update an existing resource
   even with no serving copies. Acknowledge only after every serving copy
   confirms the update. Only the original owner can confirm absence at
   the verified placement. In that case, skip resolution and creation.
   Refuse unknown ownership or placement. Report delivery failure separately
   and keep committed material. An authorized [Agent push](../../docs/reference/credential-sources.md)
   can retry delivery for eligible bindings.
2. **Withdraw.** OCC records denial before queueing withdrawal. Worker
   rechecks the requester’s authority. Keep withdrawal `pending` until
   the owner confirms both the reduced policy and exact binding removal,
   or independently confirms target absence. Stop removes the deployment.
   Preserve peer bindings and retire the last owned copy. Block Source
   deletion until references and retained copies clear. Only TokenService
   removes authoritative material.
3. **Change the pair.** Refuse the change until the original owner proves
   its delivery rights, serving copies and retained copies are gone. A
   replacement cannot confirm absence for its predecessor. TokenService
   instance replacement follows the existing registration and reset
   rules. Changing either selection cannot transfer ownership or prove
   removal.

## Interface changes

### APIs

Add an explicit whole-Agent subject to saved grants while retaining executable rules.

### IAM

No changes. Authorize network, credential use, Source access and Repository access separately.

### Database entities

Version saved policies and admission. Preserve existing readers. Record the selected pair, target incarnation, immutable Source owner, policy snapshot, private material version and cleanup owner. Keep material versions distinct from remote resource versions and withdrawal generations.

### Driver contracts

Sandbox owns workspace inspection. The pair must compile policy, prove
Source placement and verify retirement. Reuse Proxy `deployProxy`,
`configureDeployment`, `getDeploymentStatus`, `removeDeployment` and
`notifyCredentialUpdated`. Reuse Sandbox `provisionStagedHarness`,
`prepareStagedHarness` and `activateStagedHarness`. Push requires
update support. Compute retains enrollment and activation.

## Simplifications

Checking the policy lets other providers qualify. Under
[#7211](https://github.com/openclaw/openclaw-enterprise/pull/7211),
delivery-only registrations leave `proxyDriver` unset and the generic
factory needs no separate Sandbox path.

Keep legacy serving for revision inputs, source control, cleanup and
native Git callers that still use it. Dedicated Harness delivery, Console
discovery and Gateway startup remain distinct. Restart Gateway after its
startup credentials rotate. Keep Credential Gateway and Refresh until
device login, discovery and cleanup migrate. Once callers migrate and
recorded deployments and cleanup obligations drain, remove the legacy
contract and field. The [native delivery amendment](20261124-credential-design-1-0/worker-credential-configuration.md#amendment-select-native-delivery-independently)
then moves `CredentialProxyDriver` from `credential_proxy_delivery` to
`credential_proxy`.

## Acceptance Criteria

### AC-1 · Sandbox without delivery

Deploy a saved Agent with an external Sandbox alone. Reach an allowed
destination. Deny an ungranted destination and direct bypass. Verify
resource ownership and reject wider network policy ([#7208](https://github.com/openclaw/openclaw-enterprise/pull/7208)).
Report the actual state of the pinned Pod ([#7206](https://github.com/openclaw/openclaw-enterprise/pull/7206)).
Reclaim stalled TLS and readiness sockets ([#7204](https://github.com/openclaw/openclaw-enterprise/pull/7204)).

### AC-2 · Hosted Responses

On ARM Helm with PostgreSQL admission, cold-start a saved Agent without
restarting Worker. Obtain a hosted reply. Inspect provider requests and
scan the workload for credentials.

- With an explicit whole-Agent grant, a second contained process can use
  the route. An outside process presenting the same input to the same
  Proxy must fail. Independently confirm no request reached the provider.
- Refuse unsupported executable rules before provisioning. Block replacement
  targets, plaintext, wrong paths and invalid presentation.
- Block copies older than the last version the recorded owner observed.
  If a notification never reaches the owner, copies matching its last
  observed version can pass this check. Activation still requires all
  other checks, including the authoritative version check for #6505.
  Recover with an authorized Agent push.

### AC-3 · Updates and retirement

Exercise two projections of one Source, an existing resource with zero
consumers, concurrent first use, scheduled renewal without an API request,
a lost notification followed by an authorized Agent push, overlapping
updates and lost acknowledgments. Confirm all serving copies use the latest
version observed by the recorded owner.

Restart with the original owner unavailable and delivery obligations open.
Refuse to switch even if the replacement reports absence. Keep retirement
pending until the original owner confirms absence at verified placement.
Preserve peer copies.

### AC-4 · Git with ref restrictions

Give two Agents different time-limited grants on one installation token.
Check read and push discovery, repository and ref limits, expiry and
renewal. After confirmed withdrawal, deny a fresh push on an existing
connection. Verify the token still works, the branch is unchanged, the
peer retains access and chat continues in the same session.

### AC-5 · Git and a staged model together

Run the combined deployment checks. Revoke model authority after commit
and verify the launcher stays held. With valid authority, verify Git and
a model reply on the same Agent.

## Delivery and verification

If API startup fails before ownership transfers, close the loaded
registration once and preserve the original error ([#7213](https://github.com/openclaw/openclaw-enterprise/pull/7213)).
Qualify the Sandbox first, then protected Responses and the Source lifecycle.
Qualify time-limited Git access separately. Installed acceptance remains open.
