---
status: Proposed
implementation_status: Not implemented
author: freeqaz-openai
---

# Proposal: Choose OpenShell or Strands Box when creating an Agent

- **ID:** RFC-20261130-sandbox-selection
- **Created:** 2026-11-30
- **Last updated:** 2026-11-30
- **RFC PR:** [#7712](https://github.com/openclaw/openclaw-enterprise/pull/7712)
- **Related:** [Driver selection](../../docs/reference/drivers/selection.md) · [Sandbox and Proxy pairs](https://github.com/openclaw/openclaw-enterprise/pull/7209) · [Stock Box](20261125-stock-box-launch.md)

Today [one Sandbox serves the Installation](../../apps/controller/src/composition/installation-config.ts).
Let users choose OpenShell or Box at Agent creation. Changing the default later
cannot redirect their work, credentials or cleanup.

## Proposal

Keep `drivers.sandbox` as the default. The operator can register another Sandbox.
API and Worker pin its [full reference](../../packages/occ/src/installed-driver.ts)
on work, Agents, revisions and deliveries. Changes to implementation, capability
IDs or effective settings (Backend, Proxy or placement) require a new identity.

[#5083](https://github.com/openclaw/openclaw-enterprise/pull/5083) and
[#5096](https://github.com/openclaw/openclaw-enterprise/pull/5096) cover loading.
[#7209](https://github.com/openclaw/openclaw-enterprise/pull/7209) covers pair
enforcement. Never combine grants or network rules across registrations.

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
    nodeSpacing: 22
    rankSpacing: 25
    padding: 12
---
flowchart LR
  API["<b>API</b><br/>Choose once"]
  Plan["<b>Guided work</b><br/>Save owner"]
  Agent["<b>Agent</b><br/>Pin each revision"]
  Pair["<b>Saved owner</b><br/>Run and clean up"]
  API -. guided .-> Plan
  API -. direct .-> Agent
  Plan -. create .-> Agent
  Agent -. resolve .-> Pair
  classDef saved fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef owner fill:#E7F3EF,stroke:#7BA59A,color:#244A40,stroke-width:1px
  class API,Plan,Agent saved
  class Pair owner
```

1. Pin [direct creation](../../packages/occ/src/agent-drafts.ts) or [guided work](../../packages/occ/src/agent-provisioning-requests.ts)
   at acceptance, before dispatch. Reuse that choice on retry. Refuse a different
   explicit choice with the same request ID.
2. For an uncertain transport write, [Worker](../../packages/occ/src/agent-provisioning-worker.ts)
   asks Compute about the original target through the saved registration.
   Keep unconfirmed effects pending. Never retry through the default.
3. Route launch, probes, exec, delivery, withdrawal, Stop, replacement and
   cleanup through the [revision](../../packages/occ/src/agent-deployment-admission.ts)’s owner.
   The Agent’s owner supplies the [policy](../../packages/occ/src/sandbox-policy.ts)
   schema and validation. The target revision’s owner handles live Apply and
   recommendations. Recheck permissions and eligibility. Refuse missing owners.
4. A delivered Source can outlive its last Agent. Record each delivery owner
   before dispatch. Route renewal, withdrawal and retirement to those owners.
   Retain custody until each confirms removal or absence.

Compute places each Pod on approved nodes. Check all images, including init and
workspace helpers, against node architecture. Keep the stock trial isolated and
single-tenant. Only Box uses its exempt RuntimeClass and profiles. Require the
[admission guard and trusted writers](20261125-stock-box-launch.md#who-can-control-the-workload).
Taints grant no authority. The dedicated-key pilot excludes Git.
[Per-Agent Box grants](https://github.com/openclaw/openclaw-enterprise/pull/7641) remain separate.

## Interface changes

### APIs

Direct and guided creation accept `sandboxDriverId`. Omission requests the
default. Refuse ineligible IDs. Hide the picker and send the ID when only one
is eligible. Return the saved choice. Keep `backendId` for ChatGPT. List names
and capabilities per Namespace without private settings. Filter credentials
and admit by registration. Managed OpenShell uses a model Source. Stock Box
uses a dedicated revision Secret.

### IAM

No changes. Authorize Agent creation, network access and credential use separately.

### Database entities

Distinguish no Sandbox from unknown ownership. Recover old rows only with proof.

### Driver contracts

[Namespace setup](../../packages/occ/src/namespace-operations.ts) verifies each added
registration before discovery or admission, even in a ready Namespace.
Stop admissions before draining. The [registry](../../packages/occ/src/driver-registry.ts)
keeps the owner through cleanup. Exclude incompatible readers on upgrade and rollback.

## Simplifications

Keep one cluster, API and store. Pin guided work first. Switching requires a
new Agent. Gate selection on these checks and the stock pilot’s prerequisites.

## Acceptance Criteria

- **AC-1.** Verify direct and guided creation with one Sandbox and with none.
  With draining default A and sole eligible B, the form sends B. Omission fails.
- **AC-2.** Accept work on A. Make equally capable B the default. Restart Worker
  before claim. Verify retries, including a lost transport reply, reach A.
  Apply an eligible policy on A. Remove A or change its endpoint under the same
  ID. Verify refusal and zero calls to B or the replacement. Restore A for cleanup.
- **AC-3.** Hold ambiguous old work. Block mixed admission with old Workers.
- **AC-4.** Delete a Source after its last Agent and a default change. Verify pending
  retirement without its Proxy, then copy removal before TokenService drops custody.
- **AC-5.** Run managed OpenShell with a Source and stock Box with its dedicated
  key. Verify placement, architecture, chat, probes and exec. Reject forged IDs
  and unsupported grants before delivery. Verify separate access. Stop one while
  the other works. Deny a second tenant and non-Box use of the exempt class.
- **AC-6.** Add OpenShell to a ready Box Namespace. Verify the API hides and
  refuses it until its Workspace is ready, then create an OpenShell Agent.
