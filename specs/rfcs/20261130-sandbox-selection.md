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

Choose a Sandbox at Agent creation or accept the default. Later defaults cannot
redirect work, credentials or cleanup. Hide the picker with only one choice.

[Composition](../../apps/controller/src/composition/installation-config.ts)
selects one Sandbox per Installation. Adding an ARM64 node cannot put a Box
Agent beside an OpenShell Agent. For guided creation, the API
[saves Compute, Configuration and IAM](../../packages/occ/src/agent-provisioning-requests.ts).
Worker looks up the selected Sandbox again when work resumes.

## Proposal

Keep `drivers.sandbox` as the default. Let the operator register a second
Sandbox. API and Worker must agree on each ID’s Sandbox, credential delivery,
network enforcement and permitted placement. Reject duplicate IDs and never
reassign a saved ID to another owner.

[#5083](https://github.com/openclaw/openclaw-enterprise/pull/5083) and
[#5096](https://github.com/openclaw/openclaw-enterprise/pull/5096) cover package
loading. [#7209](https://github.com/openclaw/openclaw-enterprise/pull/7209)
defines what a Sandbox and Proxy pair must enforce. Selecting a pair cannot
combine its grants or network rules with another’s.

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

1. Save the choice with the [Agent](../../packages/occ/src/agent-drafts.ts)
   or with guided work at acceptance, before dispatch. A retry uses the saved
   choice. Refuse the same request ID with a different explicit choice.
2. For an uncertain transport write, [Worker](../../packages/occ/src/agent-provisioning-worker.ts)
   asks Compute about the original target through the saved registration.
   Keep unconfirmed effects pending. Never retry through the default.
3. [Deployment](../../packages/occ/src/agent-deployment-admission.ts) already
   saves `sandboxDriverId` on the revision. Resolve that owner for launch, probes,
   exec, delivery, withdrawal, Stop, replacement and cleanup. Recheck authority
   and capabilities. If the owner is missing, refuse and keep the work visible.
4. A delivered Source can outlive its last Agent. Record each delivery owner
   before dispatch. Route renewal, withdrawal and retirement to those owners.
   Retain custody until each confirms removal or absence.

Compute applies approved placement to each affected Pod. Check every image,
including init and workspace helpers, against the node architecture. Limit the
first mixed Box trial to the stock pilot’s isolated, single-tenant cluster.
Only Box may use its exempt RuntimeClass and profiles. Require the
[admission guard and trusted writers](20261125-stock-box-launch.md#who-can-control-the-workload).
Taints grant no authority. The dedicated-key pilot excludes Git.
[Per-Agent Box grants](https://github.com/openclaw/openclaw-enterprise/pull/7641) remain separate.

## Interface changes

### APIs

Direct and guided creation accept an optional `sandboxDriverId`. List eligible
choices in the caller’s Namespace with names and capabilities. Hide Secrets,
placement and private settings. Show the saved choice on reads. Keep
`backendId` for the ChatGPT Backend.

### IAM

No changes. Authorize Agent creation, network access and credential use separately.

### Database entities

Save the owner on work and the Agent. Distinguish no Sandbox from unknown
ownership. Recover old rows only from an original revision or equivalent proof.

### Driver contracts

The [registry](../../packages/occ/src/driver-registry.ts) resolves the saved ID.
Close new admissions before draining an owner. Keep it for old revisions,
pending work and Namespace cleanup. Fence incompatible API and Worker versions
before mixed admission. Block rollback while they could claim incompatible work.

## Simplifications

Keep one cluster, API and store. Other Drivers stay installation-wide. A second
Worker cannot recover a missing choice. Switching sandboxes requires a new Agent.

## Acceptance Criteria

- **AC-1.** Verify direct and guided creation with one Sandbox and with none.
- **AC-2.** Accept work on A. Make equally capable B the default. Restart Worker
  before claim. Verify retries, including a lost transport reply, reach A.
  Remove A. Verify refusal and zero calls to B. Restore A for Stop and cleanup.
- **AC-3.** Hold ambiguous old work. Block mixed admission with old Workers.
- **AC-4.** Delete a Source after its last Agent and a default change. Verify pending
  retirement without its Proxy, then copy removal before TokenService drops custody.
- **AC-5.** Run both Agents on the isolated mixed-node Installation. Verify
  placement, architecture, chat, probes and exec. Reject forged IDs and
  unsupported grants before delivery. Verify access stays separate. Stop one
  while the other works. Deny a second tenant and non-Box use of the exempt class.

Pin guided work first. Gate the picker on these checks and the stock pilot’s prerequisites.
