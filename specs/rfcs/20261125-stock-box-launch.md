---
status: Proposed
implementation_status: Not implemented
author: freeqaz-openai
---

# Proposal: Run a dedicated Codex Agent on released Strands Box

- **ID:** RFC-20261125-stock-box-launch
- **Created:** 2026-11-25
- **Last updated:** 2026-11-30
- **RFC PR:** [#7370](https://github.com/openclaw/openclaw-enterprise/pull/7370)
- **Implementation:** [Dedicated key #7373](https://github.com/openclaw/openclaw-enterprise/pull/7373)
- **Implementation plan:** [Strands Box #6505](https://github.com/openclaw/openclaw-enterprise/blob/e914420d1a9acec7a744c7033be108b2453944a4/specs/plans/20261118-strands-box.md)

## Summary

Let one tenant on an isolated Kubernetes cluster run a dedicated Codex Agent
with stock Box 0.3.3 and a dedicated OpenAI API key. Users get chat access.
Every Agent process can use the approved inference route. None may read the key.

## Motivation

The [current driver](../../docs/reference/drivers/strands-box.md) requires an
[unreleased container receiver](https://github.com/strands-agents/box/pull/482).
The released launcher starts its own child. Box needs unmasked procfs to set
up the child's sandbox, which Kubernetes Restricted admission denies.

## Proposal

Set `kubernetes.stockLauncher.namespace` to the exact tenant name in the
Strands Box Sandbox configuration. Select API key login. Refuse other tenants,
aliases, managed plugins, standalone search, Git, executable rules, additional
credential grants and conflicting routes. Omitting the option preserves the
existing receiver and credential defaults.

```mermaid
flowchart LR
    Worker -. pins listener certificate for this Pod .-> Launcher
    Launcher -. supplies key .-> Box
    Agent -. sends placeholder .-> Box
    Box -. attaches key to approved request .-> OpenAI
```

The trusted launcher and Box hold the real key in the same container. The
launcher reads the revision Secret and waits for an immutable receipt binding
the listener certificate to this Pod. Box gives the Agent a fresh placeholder.
Only HTTPS `POST api.openai.com/v1/responses` with that placeholder receives
the key. The Agent chooses the model, tools and body. Apply spending limits
at the provider. OCE does not forward inference traffic.

### Who can control the workload

Reserve the pilot namespace for trusted OCE components and operators. Only
they may write workloads, controller templates, mounted configuration or
Secrets, mutate Pods at admission, or use exec and debug access. Chat users
must have none of these privileges. The guard checks the ReplicaSet
controller’s identity. That check cannot establish who wrote its template.

Keep tenant labels Restricted. Install the cluster-wide validating policy
and deny binding before exempting the `oce-strands-box` RuntimeClass.
The exemption skips **all** Pod Security checks. The guard must pin the
tenant, image and launcher, enforce the remaining Restricted controls and
cover updates and ephemeral containers. Only trusted operators may change
the guard, class, admission configuration or node profiles. Remove the
exemption before removing the guard.

Require private user and process namespaces, enforced AppArmor and local
seccomp. Refuse launch without the profiles. Restore sensitive procfs masks
in the workload’s private mount namespace. Assume no Harness sandbox.

### Rotation and retirement

To stop one Agent's access, stop it under its original Driver registrations,
confirm retirement and prevent redeployment with the same key. Stop ends
that execution. The pilot has no per-Agent grant to withdraw.

Rotate the provider key only when needed. After retirement, replace the key
and deploy a new revision. For immediate cutoff, revoke the key at OpenAI.
Revocation affects every holder. A replacement Pod cannot reuse the listener
receipt, but its trusted launcher can mount the Secret until retirement.
Supervisor loss must terminate the child.

## Interface changes

### APIs

No changes.

### IAM

No changes.

### Database entities

No changes.

### Driver contracts

Pin the opt-in launcher and dedicated-key mode to the revision. Preserve
existing receiver identities. Keep listener and workspace credentials separate.

## Simplifications

Box enforces the approved route without a fork or an OCE relay. This pilot
needs no migration. [Managed per-Agent grants](https://github.com/openclaw/openclaw-enterprise/pull/7641)
and Git require separate decisions.

## Acceptance Criteria

On an isolated ARM64 Helm installation with a saved Agent and a synthetic key,
verify the following before enabling a real key.

- **AC-1 · Inference.** Complete a turn with Worker offline. Confirm upstream
  authentication only on the approved route.
- **AC-2 · Isolation.** Verify neither the Agent nor arbitrary children can
  read the key from either trusted process. Compare sensitive paths against
  a Restricted Pod on the same node. Verify profiles and child exit on
  supervisor loss.
- **AC-3 · Admission.** As an untrusted caller, verify denial of workload and
  template creation or changes, mounted input changes, admission mutation,
  class use, exec and debug access. Reject other departures from Restricted.
- **AC-4 · Retirement.** Refuse a replacement using an old receipt. Confirm
  Stop removes access, rotation works on a new revision and existing receiver
  installations retain their defaults.

## Delivery and verification

Earlier [#7373](https://github.com/openclaw/openclaw-enterprise/pull/7373)
builds on **0.3.1** completed a controlled turn, blocked replacement, checked
17 kernel paths and denied 13 altered Pod requests. Receiver adoption used
in-memory transport. Repeat AC-1–4 on **0.3.3**. Live OpenAI inference,
production upgrades and other node images remain unverified.
