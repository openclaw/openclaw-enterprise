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
- **Implementation plan:** [Strands Box #6505](https://github.com/openclaw/openclaw-enterprise/pull/6505)

## Summary

Let one tenant on an isolated Kubernetes cluster run a dedicated Codex Agent
with stock Box 0.3.3 and a dedicated OpenAI API key. Users get chat access.
Every Agent process can use the approved inference route. None may read the key.
The pilot requires a Pod Security exemption for the trusted Box launcher and
restores sensitive path protections before starting the Agent.

## Motivation

The [current driver](../../docs/reference/drivers/strands-box.md) requires an
[unreleased container receiver](https://github.com/strands-agents/box/pull/482).
The released launcher creates a sandbox inside the container. Its process
isolation depends on a Linux mount that the default container masks can block.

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

### Why Box needs unmasked `/proc`

Linux exposes processes and kernel information through a virtual filesystem
at `/proc`. For example, `/proc/<pid>/environ` exposes a process's
initial environment to permitted readers. A PID namespace determines which processes
appear in a fresh procfs mount. Masks hide individual sensitive paths.

1. **Kubernetes starts the outer container.** The default runtime masks and
   read-only mounts can cause Linux to refuse a new procfs mount in a nested
   user namespace. OCE requests `securityContext.procMount: Unmasked` on
   this container. The Pod uses `hostUsers: false` and private PIDs. Box
   cannot see the node's process tree.
2. **Box prepares the workload.** It creates private PID and mount namespaces
   and [mounts a fresh, read-only procfs](https://github.com/strands-agents/box/blob/v0.3.3/crates/containment/src/backend/linux/namespace/view.rs#L149-L159).
   The Agent and its children see their own process tree. The trusted
   launcher and Box sit outside that tree and retain the real key.
3. **Restore masks before running Agent code.** The launcher puts sensitive
   procfs paths present at startup on Box's filesystem deny list. Box covers
   them with empty mounts in the workload. Enforced AppArmor and seccomp
   profiles remain mandatory. Refuse startup if a required mask or profile
   is missing. No Harness sandbox is assumed.

Read-only procfs still permits reads. AppArmor alone can leave file metadata
visible. Paths that appear after startup may expose metadata. Compare the
Agent and a child with a Restricted container on the same node. Check
credential isolation separately from path protections.

### Why Restricted admission needs an exception

[Kubernetes Restricted](https://v1-35.docs.kubernetes.io/docs/concepts/workloads/pods/user-namespaces/#integration-with-pod-security-admission-checks)
rejects `Unmasked` before Box starts, even with a private user namespace.
Relaxing an OCE startup check cannot change admission or remove the
[Linux mount constraint](https://www.kubernetes.dev/resources/keps/4265/#motivation).

Keep tenant labels Restricted. Install the cluster-wide validating policy
and deny binding before exempting the `oce-strands-box` RuntimeClass.
The [exemption](https://kubernetes.io/docs/concepts/security/pod-security-admission/#exemptions)
skips **all** Pod Security checks for that class across the cluster.
If the policy or binding disappears, the exemption remains. The guard must pin the
tenant, image and launcher, enforce the remaining Restricted controls and
cover updates and ephemeral containers. Only trusted operators may change
the guard, class, admission configuration or node profiles. Remove the
exemption before removing the guard.

### Who can control the workload

Reserve the pilot namespace for trusted OCE components and operators. Only
they may write workloads, controller templates, mounted configuration or
Secrets, mutate Pods at admission, or use exec and debug access. Chat users
must have none of these privileges. The guard checks the ReplicaSet
controller’s identity. That check cannot establish who wrote its template.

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
  read the key or see either trusted PID. Compare sensitive path access and
  mask devices against a Restricted Pod on the same node. Verify the loaded
  profile contents, startup refusal if protections are missing, and child
  exit on supervisor loss. Repeat after changes to Box, the container runtime, node image
  or policy.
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
