---
status: Proposed
implementation_status: Not implemented
author: freeqaz-openai
---

# Proposal: Choose OpenShell or Strands Box when creating an Agent

- **ID:** RFC-20261130-sandbox-selection
- **Created:** 2026-11-30
- **Last updated:** 2026-12-07
- **RFC PR:** [#7712](https://github.com/openclaw/openclaw-enterprise/pull/7712)
- **Related:** [Driver selection](../../docs/reference/drivers/selection.md) · [Credential Proxy selection](../../docs/reference/drivers/selection.md#select-a-credential-proxy) · [Stock Box](20261125-stock-box-launch.md)

Today an Installation [selects at most one Sandbox](../../apps/controller/src/composition/installation-config.ts).
Let users choose at creation. Changing the default must preserve earlier choices.

## Proposal

Keep `drivers.sandbox` as the default. Offer other registrations by configured Sandbox
Driver ID. Save it and the effective Sandbox Driver ID on the Agent revision. These can differ for Box.

Pin the [references](../../packages/occ/src/installed-driver.ts) for Sandbox, Compute
and any Backend or Proxy. A change to an ID, implementation or digest of effective
settings creates a new owner. Include capability IDs and placement. Retain the original.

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

1. Save the choice on [direct creation](../../packages/occ/src/agent-drafts.ts)
   or [guided acceptance](../../packages/occ/src/agent-provisioning-requests.ts). Guided replay uses the saved
   choice regardless of defaults. Reject a different Sandbox for the same request ID.
2. Require the saved owner before inspection or retry. For uncertain transport writes,
   [Worker](../../packages/occ/src/agent-provisioning-worker.ts) checks the original Compute target.
   Other Drivers recover their writes. Keep unknown outcomes pending.
3. Use the Agent’s owner for [policy](../../packages/occ/src/sandbox-policy.ts) discovery and validation.
   Use the target revision’s owner for live Apply, recommendations, launch, probes, exec,
   replacement, Stop and cleanup. Recheck eligibility.
4. Record each delivery owner before dispatch. Preserve [authority checks](../../docs/reference/drivers/credential-proxy.md#startup-write-dispatch).
   Route renewal, withdrawal and retirement to those owners. Retain custody until
   each confirms removal or absence, even after Agent deletion.

## Interface changes

### APIs

List eligible configured IDs, names and capabilities per Namespace. Hide private settings.
Accept and return the configured ID as `sandboxDriverId`. Omission requests the default
or no Sandbox if none exists. Keep `backendId` for ChatGPT. Filter credentials by
registration in the Console. Enforce both choices in the API.

### IAM

No changes. Check Agent, network and credential permissions separately. Never pool grants.

### Database entities

Save the owner atomically at acceptance. Copy it to the Agent and each revision.
Distinguish no Sandbox from unknown ownership. Recover old rows only with proof.

### Driver contracts

Even in a ready Namespace, trusted [setup](../../docs/reference/drivers/namespace-lifecycle.md) runs the added registration’s hook if present.
Verify resources before discovery or admission. Track partial setup for retry or cleanup.

Startup rejects Box with the OpenShell Backend. Check each registration in the API,
Worker and shared Kubernetes Compute. For the trial, OpenShell needs its Backend,
Proxy and model Source. Box uses a dedicated revision Secret without Proxy or Git.

## Simplifications

Separate Installations avoid routing between owners. To share one store and API,
start with [guided work](https://github.com/openclaw/openclaw-enterprise/pull/7716) under one registration.
Stop new admissions when draining. Switching requires a new Agent.
Require the checks below before enabling mixed API admission or the picker.

## Acceptance Criteria

- **AC-1.** Test both paths with one Sandbox and with none. Save directly on A.
  Make B the default. With A eligible and the caller authorized, require the first
  deployment to succeed on A. Repeat without A and require refusal. If default A
  drains and only B qualifies, hide the picker, send B’s ID and refuse omission.
- **AC-2.** Queue on A. Default to equally capable B. Restart before claim. Verify
  recovery after a lost transport reply on A. Apply policy on A to an eligible,
  editable running revision. Preserve denials. Repeat with pending work. Before
  restart, remove A in one case and change its endpoint under the same ID in
  another. Refuse both. Call neither B nor the replacement. Restore A and verify cleanup.
- **AC-3.** Exclude incompatible API and Worker writers before saving new records
  and on rollback. Hold ambiguous work. Read retained status after drain and rollback.
- **AC-4.** Lose a delivery reply during withdrawal. Block new unauthorized sends.
  After Agent deletion and a default change, delete the Source. Keep retirement
  pending without its Proxy. Check the original target for late writes and verify removal.
- **AC-5.** Run both Agents on one isolated cluster and tenant. Pass the [Restricted stock checks](20261125-stock-box-launch.md#acceptance-criteria)
  per architecture. Verify the cluster guard before exempting the Box class. Remove
  the exemption before the guard. Deny a second tenant, other use of the class and
  untrusted template or privileged access. Verify placement, images, host profiles
  and real key isolation. Reject forged IDs, crossed credentials and unsupported grants
  before delivery. Check separate access, chat, probes and exec. Stop one while the other works.
- **AC-6.** Add OpenShell to a ready Box Namespace. Hide and refuse it during setup.
  Recover partial setup. Verify the Workspace, discover OpenShell and create an Agent.

Exclude [managed Box grants](../../docs/reference/drivers/strands-box.md#use-a-managed-openai-source)
and the [guarded Kubernetes 1.36 tenant](../../docs/reference/drivers/kubernetes-compute/configuration.md#guarded-stock-box-tenant).
The binding rejects managed grants at startup. Operators must install and verify
the guard and keep the RuntimeClass exemption off.
