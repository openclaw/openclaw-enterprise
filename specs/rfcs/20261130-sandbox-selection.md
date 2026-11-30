---
status: Proposed
implementation_status: Not implemented
author: freeqaz-openai
---

# Proposal: Choose OpenShell or Strands Box when creating an Agent

- **ID:** RFC-20261130-sandbox-selection
- **Created:** 2026-11-30
- **Last updated:** 2026-11-30
- **RFC PR:** Pending
- **Related:** [Driver selection](../../docs/reference/drivers/selection.md) · [Sandbox and Proxy pairs](https://github.com/openclaw/openclaw-enterprise/pull/7209) · [Stock Box](20261125-stock-box-launch.md)

## Summary

Let a user choose an operator-approved Sandbox when creating an Agent.
Omitting the choice uses the Installation default. Once OCE accepts the
request, that Sandbox owns the work through cleanup, even if the default
changes. An Installation with one choice needs no picker.

## Motivation

Today [composition](../../apps/controller/src/composition/installation-config.ts)
selects one Sandbox for the Installation. Adding an ARM64 node cannot put a
Box Agent beside an OpenShell Agent. The
[guided creation plan](../../packages/occ/src/agent-provisioning-requests.ts)
records Compute, Configuration and IAM, then consults the selected Sandbox
again when work resumes. A default change between those steps can change
who handles an accepted request.

## Proposal

### Register the choices

Keep one Console, API, Worker fleet and Kubernetes Compute. Keep
`drivers.sandbox` as the ordinary default. The operator can register an
additional Sandbox. Each stable ID names one registration, including its
compatible credential delivery, network enforcement and permitted placement.
Refuse duplicate IDs and changes that would give a saved ID to a different
owner. The API and Workers load the same trusted registrations.

[Sandbox and Proxy pairs](https://github.com/openclaw/openclaw-enterprise/pull/7209)
defines what a pair must enforce. The [packaging proposal](https://github.com/openclaw/openclaw-enterprise/pull/5083)
and its [implementation PR](https://github.com/openclaw/openclaw-enterprise/pull/5096)
address how to load a paired package. This proposal selects among installed
registrations. It does not combine their grants or network rules.

### Save the choice before handing off work

The proposed path keeps the same owner before and after an Agent exists.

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
flowchart TB
  API["<b>API</b><br/>Resolve choice once"]
  Plan["<b>Guided creation</b><br/>Save owner with work"]
  Agent["<b>Saved Agent</b><br/>Keep owner on each revision"]
  OS["<b>OpenShell</b><br/>Own policy and placement"]
  Box["<b>Strands Box</b><br/>Own policy and placement"]
  API -. guided .-> Plan
  API -. direct .-> Agent
  Plan -. create .-> Agent
  Agent -. OpenShell .-> OS
  Agent -. Box .-> Box
  classDef saved fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef owner fill:#E7F3EF,stroke:#7BA59A,color:#244A40,stroke-width:1px
  class API,Plan,Agent saved
  class OS,Box owner
```

1. For [direct creation](../../packages/occ/src/agent-drafts.ts), save the
   resolved ID with the Agent. For guided creation, save it when accepting the
   work, before dispatch. A retry of the same request uses its recorded choice.
   Reject reuse of the request ID with a different explicit choice.
2. If a transport write has an unknown outcome, [Worker](../../packages/occ/src/agent-provisioning-worker.ts)
   first asks the recorded owner about the original target. Keep the effect
   pending if it cannot confirm the outcome. Never retry through the new default.
3. [Deployment](../../packages/occ/src/agent-deployment-admission.ts) already
   records `sandboxDriverId` on the revision. Resolve that registration for
   launch, probes, exec, credential delivery and withdrawal, Stop, replacement
   and cleanup. Recheck current authority and support before acting. If the
   owner is missing, refuse the operation, keep its state visible and retain
   outstanding cleanup. To switch sandboxes, retire the Agent and create another.

### Place the workload

Compute applies the registration’s approved placement to each affected Pod.
Check all images, including init and workspace helpers, against the node
architecture. Only a Box workload may use the stock pilot’s RuntimeClass and
node profiles. Require its [admission guard and trusted writers](20261125-stock-box-launch.md#who-can-control-the-workload).
Taints can reserve capacity. They grant no authority. The dedicated-key Box
pilot still excludes Git. [Per-Agent Box grants](https://github.com/openclaw/openclaw-enterprise/pull/7641)
remain a separate proposal.

## Interface changes

### APIs

For direct and guided creation, accept an optional `sandboxDriverId`. List
only eligible choices for the caller’s Namespace, with display names and
capabilities. Hide Secrets, placement and private settings. Show the saved
choice on reads. Keep `backendId` for the ChatGPT Backend.

### IAM

No changes. Authorize Agent creation, network access and each credential
independently. Refuse unknown or ineligible choices and unsupported grants.

### Database entities

Persist the owner on accepted provisioning work and the Agent. Reuse the
revision field. Distinguish an intentional no-Sandbox deployment from an
older record with unknown ownership. Use the original revision or other
unambiguous evidence to identify an older owner. Hold ambiguous work for
recovery. The current default cannot establish historical ownership.

### Driver contracts

The [registry](../../packages/occ/src/driver-registry.ts) resolves the saved
ID to its Sandbox and associated services. Keep original owners available
for Namespace cleanup, outstanding work and old revisions. Stop admitting
new work to an owner before draining it. Enable multiple choices only after
every API and Worker that can accept or claim the work understands the saved
owner. Block rollback to an incompatible reader while such work remains.

## Simplifications

A separate Installation avoids shared routing but duplicates the API, state
and operations. A second Worker alone cannot preserve a choice absent from the
queue. Keep other Driver selections installation-wide and defer live migration,
cross-cluster placement and arbitrary Driver combinations.

## Acceptance Criteria

- **AC-1.** With one registration, create directly and through guided setup
  without a selector. Verify the existing Console and no-Sandbox paths still work.
- **AC-2.** Accept work on A. Make equally capable B the default and restart
  Worker before it claims the work. Verify retries, including a lost transport
  reply, reach A. Remove A and verify refusal with zero calls to B. Restore A
  and complete Stop and cleanup there. Repeat with an older row and Worker.
- **AC-3.** On one mixed-node Installation, create an Agent per registration.
  Verify actual Pod placement, image architecture, chat, probes and execution.
  Refuse forged IDs and unsupported grants before delivery. Verify neither
  Agent can use the other’s access. Stop one while the other keeps working.

## Delivery and verification

First pin guided work to its owner with the existing single registration.
Then route saved Agents and revisions, qualify mixed placement and expose
the picker. Keep mixed admission off until the upgrade and failure cases pass.
These are proposed checks. The stock pilot’s isolation and retirement checks
remain prerequisites for using Box.
