---
status: Proposed
implementation_status: Partially implemented
author: freeqaz-openai
---

# Proposal: Run a dedicated Codex Agent on released Strands Box

- **ID:** RFC-20261125-stock-box-launch
- **Created:** 2026-11-25
- **Last updated:** 2026-12-07
- **RFC PRs:** [Stock launch #7370](https://github.com/openclaw/openclaw-enterprise/pull/7370), [EKS admission #8106](https://github.com/openclaw/openclaw-enterprise/pull/8106)
- **Implementation:** [Dedicated key #7373](https://github.com/openclaw/openclaw-enterprise/pull/7373), [AMD64 stock launch #7721](https://github.com/openclaw/openclaw-enterprise/pull/7721)
- **Proposed EKS implementation:** [Namespace binding #8223](https://github.com/openclaw/openclaw-enterprise/pull/8223), [Installer and guard #8228](https://github.com/openclaw/openclaw-enterprise/pull/8228)
- **Implementation plan:** [Strands Box](../plans/20261118-strands-box.md) ([#6505](https://github.com/openclaw/openclaw-enterprise/pull/6505))

## Summary

The [stock launcher](../../docs/reference/drivers/strands-box.md#stock-launcher-preview)
already runs a dedicated Codex Agent on Linux ARM64 and AMD64 with Box 0.3.3.
Today the cluster operator exempts a RuntimeClass from Pod Security admission.

This amendment proposes an alternative for Amazon EKS. An operator can opt in
one dedicated tenant and use admission policies to enforce Restricted checks
with one exception. Only the trusted Box launcher may start with an unmasked
`/proc`. The launcher must restore the masks before the Agent starts.

Users get chat access. Every Agent process may use the approved inference
route. None may read the dedicated OpenAI key.

The [managed inference and Git extension](#proposed-extension-for-managed-inference-and-git)
needs a separate decision. The pilot below keeps its dedicated key.

## Motivation

The [default receiver](../../docs/reference/drivers/strands-box.md#default-container-receiver)
requires a [container feature](https://github.com/strands-agents/box/pull/482)
absent from Box 0.3.3. The stock launcher creates a sandbox inside the
container. Its process isolation depends on a Linux mount that the default
container masks can block.

## Proposal

Set `kubernetes.stockLauncher.namespace` to the exact tenant name in the
Strands Box Sandbox configuration. For this pilot, select API key login.
Refuse other tenants, aliases, managed plugins, standalone search, Git,
executable rules, additional credential grants and conflicting routes.
Omitting the option preserves the existing receiver and credential defaults.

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

On an isolated cluster with an operator-managed exemption, keep tenant labels
Restricted. Install the cluster-wide validating policy
and deny binding before exempting the `oce-strands-box` RuntimeClass.
The [exemption](https://kubernetes.io/docs/concepts/security/pod-security-admission/#exemptions)
skips **all** Pod Security checks for that class across the cluster.
If the policy or binding disappears, the exemption remains. The guard must pin the
tenant, image and launcher, enforce the remaining Restricted controls and
cover updates and ephemeral containers. Only trusted operators may change
the guard, class, admission configuration or node profiles. Remove the
exemption before removing the guard.

### Dedicated EKS tenant without a RuntimeClass exemption

Under this proposal, a Kubernetes 1.36 installation may opt in one empty,
OCE-managed Namespace. Pin the installation, OCE Namespace ID, Kubernetes
name and live UID. Adopted and preprovisioned Namespaces are ineligible.
All other tenants keep their existing Restricted requirements.

1. Compute creates the managed Namespace under Restricted. While it is still
   Restricted, the designated Namespace operator pins all three Pod Security
   versions to `v1.36` and verifies the admission policies and Deny bindings
   on every serving path.
2. Only that operator may switch `enforce` to Baseline. Audit and warn stay
   Restricted. The guard enforces Restricted v1.36 for **every** Pod in that
   Namespace, including Pods without a RuntimeClass. Only the trusted
   `box-workload` container may use `procMount: Unmasked`. Keep the creator,
   class, image, launcher and profile checks. Cover init containers, updates,
   ephemeral containers and resize.
3. Bound Compute verifies the same identity, modes and versions on startup
   and reconciliation. It maintains tenant resources without applying
   Namespace metadata or changing enforcement. Refuse drift or a replacement
   UID. Requalify before use after a Kubernetes or policy version change.
4. For retirement, stop workloads and remove their material while the guard
   remains active. The operator restores and verifies Restricted on the same
   UID before unbinding. Ordinary Compute reconciliation may then resume.
   Prevent a switch back to Baseline before releasing the guard.

A separate cluster security administrator controls who can change admission.
Before the switch, enforce an authorization boundary that prevents the release
operator, OCE and other writers from removing or weakening the last effective
policy or binding, directly or by granting themselves access. Keep it for the
entire Baseline interval, including failed upgrades and teardown. If maintenance
can remove a pair, first verify an independently protected replacement that
enforces the same restrictions, or restore Restricted. Otherwise stay Restricted.
`failurePolicy: Fail` handles evaluation errors. Kubernetes
[ignores a binding whose policy is absent](https://kubernetes.io/docs/reference/kubernetes-api/admissionregistration/validating-admission-policy-binding-v1/#validatingadmissionpolicybindingspec).
Stopping OCE launches alone leaves other Kubernetes callers able to create Pods.

### Who can control the workload

Reserve the pilot namespace for trusted OCE components and operators. Only
they may write workloads, controller templates, mounted configuration or
Secrets, mutate Pods at admission, or use exec and debug access. Chat users
must have none of these privileges. The guard checks the ReplicaSet
controller’s identity. That check cannot establish who wrote its template.

### Supported architectures

The stock launcher admits Linux ARM64 (`kubernetes.io/arch: arm64`) and Linux
x86-64 (`kubernetes.io/arch: amd64`) under the same confinement contract. Each
architecture uses its verified unmodified Box `v0.3.3` release archive
(`box-v0.3.3-linux-arm64.tar.gz` or `box-v0.3.3-linux-x86_64.tar.gz`), the
enforced `oce-strands-box-v0.3.1` AppArmor profile, and a seccomp profile
generated from a reviewed containerd `RuntimeDefault` baseline for that
architecture. On `amd64`, the Driver grants execution on
`/usr/lib/x86_64-linux-gnu` and omits `/usr/lib64`, which Box `v0.3.3` reserves
as a read-only loader directory and refuses to grant as executable. Omitting
`stockLauncher` keeps the container-agent receiver path Linux ARM64-only:
validation and rendering refuse `amd64` without `stockLauncher`.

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

Pin the opt-in launcher and dedicated-key mode to the revision. Admit
`kubernetes.io/arch: amd64` only when `kubernetes.stockLauncher` is configured;
render `/usr/lib/x86_64-linux-gnu` (without `/usr/lib64`) as the Box executable
library grant on `amd64`, and keep the container-agent receiver path ARM64-only.
Compute, the Sandbox and admission must agree on the same explicit tenant
registration. The Namespace operator owns the Pod Security transition.
Preserve existing receiver identities. Keep listener and workspace credentials
separate.

## Simplifications

Box enforces the approved route without a fork or an OCE relay. This pilot
needs no migration. [Managed per-Agent grants](https://github.com/openclaw/openclaw-enterprise/pull/7641)
and Git are outside the dedicated-key pilot.

## Acceptance Criteria

On an isolated ARM64 or AMD64 Helm installation with a saved Agent, a synthetic
key, and that architecture's reviewed node profiles, verify the following before
enabling a real key on that architecture.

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
  For EKS, exercise the following on the actual API server with a caller
  otherwise authorized to submit the test requests.

  - Follow the saved Agent from Restricted Namespace setup through binding,
    reconciliation and restoration. Check the same UID and all six policy
    labels. Reject missing, older, `latest` or changed pins and a recreated
    tenant. Check ordinary, adopted and preprovisioned tenants separately.
  - Admit the approved launcher. Check the expected decision for a compliant
    ordinary Pod. Reject violations without a class, in init containers, on
    updates, in ephemeral containers and on resize.
  - Cause an active guard evaluation to fail. Separately exercise policy
    loss, binding loss and weakening during maintenance and teardown. Verify
    the independent control blocks changes to the last effective protection.
    Under a verified replacement, exercise actual loss of the original pair.
    In every case the API server must still reject an ordinary Pod that
    passes Baseline but fails Restricted.

- **AC-4 · Retirement.** Refuse a replacement using an old receipt. Confirm
  Stop removes access, rotation works on a new revision and existing receiver
  installations retain their defaults.

## Delivery and verification

Earlier [#7373](https://github.com/openclaw/openclaw-enterprise/pull/7373)
builds on **0.3.1** completed a controlled turn, blocked replacement, checked
17 kernel paths and denied 13 altered Pod requests. Receiver adoption used
in-memory transport. Repeat AC-1–4 on **0.3.3** for each target architecture
(`arm64` and `amd64`) against its reviewed node profiles and selected admission
path. For the guarded EKS path, verify admission on every serving API server,
run a saved Agent against the intended provider and confirm rollback to
Restricted. Record production upgrades and additional node images separately.

## Proposed extension for managed inference and Git

**Decision for review.** Allow one saved Agent to use a managed OpenAI Source
and approved GitHub repositories together in the guarded tenant. Keep the
dedicated-key pilot above unchanged. It cannot run this Agent. The
[managed grant](../../docs/reference/drivers/strands-box.md#use-a-managed-openai-source) and
[repository access](../../docs/reference/drivers/strands-box.md#repository-access-and-direct-api-sources)
already work separately from guarded admission. This proposal combines those
contracts without a RuntimeClass exemption.

### Select the Agent

Keep the same Namespace binding and all its checks. On both API and Worker,
select the matching Box Credential Proxy and Sandbox with OCC TokenService.
Use one existing `stockLauncher.agentGrants` entry. Set `agentId` to the saved
Agent, `sourceId` to its static OpenAI Source, `profile` to `openai-responses`
and `allowRepositoryAccess` to true. An absent grant keeps dedicated-key mode.
Leave installations without a Namespace binding unchanged.

Require matching inference and approved `repositoryAccess` on the saved Agent.
Check both principals' Source permissions, GitHub App Backend, Namespace
approvals and revision grants. Allow HTTPS only to `api.openai.com` for Responses
and `github.com` for Git. Optional `api.github.com` also permits public repository
metadata reads. Apply the existing publication checks for pull requests,
including App and Namespace authority and coverage of every token repository.
Any Agent process can use these routes. Reject other Agents, direct API Sources,
grants that permit issue creation, plugins and mixed credentials. Never retry
with a dedicated key.

### Keep the same guard

Admission checks the Pod shape. It cannot authorize a saved revision.
Keep the independent writer restrictions, node profiles and all-Pod checks.
Only the trusted launcher container may mount the read-only material Secret,
release ConfigMap and rotating refresh Secret. Keep the Pod UID binding.
Reject extra mounts and projected identities. Preserve the
[held launch requirements](20261118-strands-box/strands-box-held-launch.md)
through delivery, release, launch and withdrawal. A check before sending
alone cannot establish that ordering.

### Change modes and recover

1. Keep existing installations pinned until the target passes qualification.
   Fence new deployments. Withdraw managed access and Stop old revisions with
   their original API, Worker, grants and guard. Confirm retirement and removal
   of mounted material, including refresh copies. Keep the original setup for
   recovery if any result is uncertain.
2. For first commissioning, bind the empty tenant in pilot mode. Keep new
   deployments, queued starts and delivery blocked. Enable OCC TokenService
   and allow operator setup. Save the stopped Agent and static Source to get
   their IDs. No temporary key or running Agent is required. An occupied
   unbound tenant cannot skip empty commissioning. Use a fresh tenant and
   register its new identities if necessary. That creates a different Agent.
   For an already bound tenant, retain the saved IDs only after verifying
   the original commissioning evidence and the complete installed state.
   If the installer cannot verify that predecessor, keep the current pin.
3. Add a reversible installer step between bound pilot and managed mode.
   Stop writers. Compare the complete installed configuration with the
   expected predecessor. Preserve the Namespace UID, pins and independent
   guards. Verify each serving API server. Verify the successor API before
   starting its matching Worker. Complete repository selections and check
   permissions before allowing a new revision. Never convert running revisions.
4. To reverse, repeat retirement before removing the grant. Preserve access
   to administer retained Sources and Clients. Return to bound pilot mode
   with the Agent stopped. Restore and verify Restricted before unbinding.
   On partial changes retain both guards, recovery inputs and the deployment
   fence until the operator verifies one complete configuration.

### Additional acceptance criteria

Require held launch before qualification. Delay material, release and spawn
across Stop and withdrawal. If retirement wins, prevent later delivery,
renewal or launch for that execution. Keep uncertain retirement pending and
block replacement. Previously issued credentials can remain valid until
expiry or provider revocation.

Repeat AC-1 through AC-4 for managed routes. Test offline inference only
after release. Apply the [Git checks](20261118-strands-box/index.md#ac-5).
Deploy the saved Agent through the API and Worker. Check both guards with
its actual Pod and a denied mount change.
Complete inference and Git on the same revision, including token refresh.
Test permitted and denied repositories and optional pull requests. Verify
withdrawal, Stop and recovery across restart. Reject mismatched grants and
Namespace drift before writes, including a missing Namespace on a second read.
Verify retirement and reversal. Record simulated transport, server admission
and installed execution separately. Keep the pilot and ordinary managed cases
passing.
