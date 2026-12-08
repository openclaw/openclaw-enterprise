---
status: Proposed
implementation_status: Partially implemented
author: sallyom
---

# Proposal: Verify delegated automation starts in OCC

- **ID** RFC-20261208-delegated-automation-admission
- **Created** 2026-12-08
- **Implementation plan** [Verify delegated automation starts](../plans/20261208-delegated-automation-admission.md)
- **Related** [Agent access](0010-agent-access.md) and [OpenClaw #215224](https://github.com/openclaw/openclaw/pull/215224)

## Summary

The current OpenClaw Gateway Control UI lacks support for saving and running
unattended automations under an OCC-delegated human identity.

OpenClaw Control Plane (OCC) should verify the original human requester's current `agent:administer` access on the same Agent before each unattended automation start. The OpenClaw Gateway owns the job and schedule. OCC owns the decision to let the job start using that person's delegated authority. The decision survives neither a failed verification nor the next scheduled occurrence.

## Motivation

The [native browser proxy](../../docs/flows/agent-native-admin.md) uses a current human session and exact Agent access to delegate `operator.admin`. The Gateway can save the delegated subject and scopes after the [upstream save repair](https://github.com/openclaw/openclaw/pull/215224). Its stored subject is a hash of the OCC Installation and principal. The subject and the Gateway's shared browser transport key cannot establish the person's current IAM grant. The browser may be closed for hours before an automation runs, including across Gateway Pod replacement.

## Proposal

During native administration admission, OCC creates an opaque requester reference that it can verify using an OCC-only key. The reference binds the canonical principal and delegated subject to the Installation, Namespace, and Agent for the purpose of starting saved automations. OCC adds it to the existing private browser proxy request after checking the human and Agent. The Gateway accepts it only from the authenticated delegated proxy and never returns it to browser clients. The reference identifies the original requester. Its possession cannot authenticate a network request or authorize a run.

The Gateway saves the reference with the job's original delegated subject and scope ceiling. The job retains no browser session, browser cookie, or runtime request credential. Any job without a recoverable requester must receive a clear refusal to activate, including jobs saved before this integration. Existing automations that use another supported authority continue to use that authority.

At each scheduled or manually requested start, the Gateway sends the saved reference and subject to a private OCC verification operation. The operation derives the caller's Agent and revision from a verified runtime credential. Kubernetes Compute prepares the verifier address and credential for the Gateway Pod. It can derive a distinct verifier credential from its existing immutable per-revision browser Secret with a separate cryptographic purpose. OCC checks current active revision ownership before admission. The Harness and browser receive no runtime verifier credential. Kubernetes NetworkPolicies restrict verification traffic to the controller, and the Gateway verifies the controller's TLS identity. The first delivery supports the single-cluster Kubernetes profile. An installation operator enables requester verification after selecting a compatible Gateway image.

OCC opens the reference and compares the principal's delegated subject and Agent binding to the authenticated request. It checks `agent:administer` against the current canonical Agent through the existing IAM Driver. The Gateway intersects the returned scope with the saved ceiling and applies its normal local admission checks. It requests a fresh result for every start, including immediately after restart. A different human who requests a manual run cannot replace the saved requester.

Revocation, a missing or invalid reference, a mismatched Agent or revision, and expired runtime access prevent a new run. Timeouts and unavailable IAM or State also prevent a start and report a dependency failure. An accepted start can finish under the Gateway's existing execution policy. OCC audits the checked principal, Agent, and decision through its existing audit owner. References and credentials stay out of audit and run logs.

This diagram shows the existing browser path and the proposed verification path.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  flowchart:
    subGraphTitleMargin:
      top: 10
      bottom: 10
---
flowchart LR
  Browser["<b>Teammate</b><br/>Native Control UI"]
  subgraph Controller[OpenClaw Control Plane]
    Proxy["<b>Native browser proxy</b><br/>Check the human session"]
    Verify["<b>Start verifier</b><br/>Check current Agent IAM"]
  end
  subgraph Agent[Agent Gateway]
    Save["<b>Automation store</b><br/>Save requester reference"]
    Start["<b>Scheduler</b><br/>Admit each run"]
  end
  Browser -->|Open Control UI| Proxy
  Proxy -->|Delegate subject and scope| Save
  Proxy -.->|Add requester reference| Save
  Save -->|Read due job| Start
  Start -.->|Verify original requester| Verify
  Verify -.->|Return current decision| Start
  classDef proposed fill:#f3f4f6,stroke:#98a2ae,color:#344054,stroke-dasharray:4 4
  class Verify proposed
```

## Interface changes

### APIs

The native proxy adds a private requester reference to a delegated administrator connection. A private runtime operation verifies that reference using the caller's Agent credential and returns an allow decision with a scope ceiling, a denial, or a dependency error. It accepts no requested IAM action. The Control UI continues to use native `cron.add` and the existing automation list and run history.

### IAM

Reuse `agent:administer` on the canonical Agent and the existing IAM Driver authorization operation. The verification credential grants access to this operation for its Agent revision. It grants no human authority and no access to other OCC operations.

### Database entities

No changes. OCC uses existing principal, Agent, binding, and audit records. OpenClaw extends its saved requester evidence with the reference.

### Driver contracts

Extend the supported Compute Driver's native Gateway provisioning contract to configure the private verification endpoint and authenticate an active revision's Gateway using its own credential. Other Compute Drivers can leave the capability unsupported. The runtime verifier uses the selected Driver for proof of the caller's Agent. The IAM Driver contract stays unchanged.

## Simplifications

Reuse the Gateway scheduler, native browser proxy, IAM grants, audit pipeline, and single-cluster network policy. A stored login token would limit a schedule to that token's lifetime. An Agent-wide machine grant would lose the original human's access check. This proposal adds one private action to the existing controller and keeps general workload API authentication outside its scope.

## Acceptance criteria

1. A Keycloak teammate with exact Agent `agent:administer` saves an enabled prompt automation through the real Control UI. Close the browser and replace the Gateway Pod. The same saved job starts at its scheduled time and records a successful model turn while the grant remains valid.
2. Revoke the exact grant through OCC after the successful occurrence. The next occurrence of that same job fails admission. Verify an OCC denial for the original requester and no model turn for that occurrence.
3. An Agent cannot verify another Agent's reference. Missing verifier configuration, stale revision credentials, and verifier failure cannot authorize a run. Existing automations with other authority sources still run.
