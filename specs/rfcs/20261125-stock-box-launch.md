---
status: Proposed
implementation_status: Partially implemented
author: freeqaz-openai
---

# Proposal: Run a dedicated Codex Agent on released Strands Box

- **ID:** RFC-20261125-stock-box-launch
- **Created:** 2026-11-25
- **Last updated:** 2026-12-22
- **RFC PRs:** [Stock launch #7370](https://github.com/openclaw/openclaw-enterprise/pull/7370), [EKS admission #8106](https://github.com/openclaw/openclaw-enterprise/pull/8106), [Managed extension #8402](https://github.com/openclaw/openclaw-enterprise/pull/8402), [Managed simplification #8572](https://github.com/openclaw/openclaw-enterprise/pull/8572)
- **Implementation:** [Dedicated key #7373](https://github.com/openclaw/openclaw-enterprise/pull/7373), [AMD64 stock launch #7721](https://github.com/openclaw/openclaw-enterprise/pull/7721), [Namespace binding #8223](https://github.com/openclaw/openclaw-enterprise/pull/8223), [Installer and guard #8228](https://github.com/openclaw/openclaw-enterprise/pull/8228), [Managed guarded Box #8410 (proposed)](https://github.com/openclaw/openclaw-enterprise/pull/8410)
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

The dedicated-key sections below record the original pilot. The
[managed-only target](https://github.com/openclaw/openclaw-enterprise/pull/9021)
does not require preserving the pilot or receiver. For managed credentials, see
[Managed Strands Box in a guarded Namespace](#managed-strands-box-in-a-guarded-namespace).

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

## Managed Strands Box in a guarded Namespace

**Startup decision:** use Kubernetes RBAC and operator verification.
Installed qualification remains pending.

Under this proposal,
[drivers.compute.configuration.stockTenantAdmission](../../docs/reference/drivers/kubernetes-compute/configuration.md#guarded-stock-box-tenant)
protects the Namespace independently of credential delivery. The EKS guard
replaces the cluster-wide RuntimeClass exemption. For managed delivery, use the
[Credential Proxy selection](../../docs/reference/drivers/selection.md#select-a-credential-proxy)
with the Sandbox ID and set `drivers.credential_proxy.implementation` to
`strands-box`. Set `drivers.token_service.id` to `occ` and
`drivers.token_service.configuration` to `{}`.

OCC authorizes each Agent revision under the
[deployment policy](20261208-strands-deployment-policy.md)
([#8459](https://github.com/openclaw/openclaw-enterprise/pull/8459),
[#8467](https://github.com/openclaw/openclaw-enterprise/pull/8467)).
Agents can use [OpenAI inference](../../docs/reference/drivers/strands-box.md#use-a-managed-openai-source),
[GitHub App repository access](../../docs/reference/drivers/strands-box.md#repository-access-and-direct-api-sources)
(Git, pull requests, issues and Actions) and direct API Sources. Each Box
retains independent renewal, Stop and withdrawal.

### Startup authority and recovery

For guarded Strands Box, this amendment replaces two requirements in the
[deployment RFC](20261208-strands-deployment-policy.md#at-startup) and
[step 2 of its plan](../plans/20261208-strands-deployment-policy.md#2-keep-launch-approval-and-credential-selection-separate).
OCC requires no independent startup configuration SHA-256 digest, and
AC-4 does not require rejection of a startup file solely because of its age.
Helm rollout checksums and image digests remain unchanged.

Use Kubernetes role-based access control to limit writes to the startup
Secret to authorized control plane operators. An operator can restore an
older, still-valid Secret without OCC detecting the rollback. This decision
accepts that risk. Before every rollout or restore, compare the Secret UID,
contents, tenant binding and recorded Driver selections with the reviewed
configuration and live release. Keep both guards and the independent writer
fence active. Follow [guarded recovery](../../docs/guides/deploy/strands-box-installation.md#6-retire-or-recover):
use immutable startup Secrets, verify the API with zero Workers, then recheck
guards, mounts, queues and recoverable work before starting the Worker.

Reject mismatched cluster or tenant bindings and Installation Secrets in the
tenant Namespace. Keep the Pod admission guard, node profiles and restrictions
on workload writers. Only the launcher may mount the Pod UID-bound material,
release and optional refresh projections, all read-only. Reject extra mounts
and identities. Before delivery or release, verify the live Pod UID
and its listener receipt. Keep the configuration and policy hashes in each
launch approval. Reject stale receipts and approvals for another execution.
Recheck grants and withdrawal before each delivery, including renewal.

Managed stock Box requires the paired Credential Proxy. A Helm change cannot
convert saved revisions or bypass retirement checks. Stop leaves revision
history. Follow the
[Installation change procedure](../../docs/guides/deploy/production-installation-changes.md)
before replacing or removing the Proxy. If a retained revision still needs
it, API and Worker startup must fail with `CREDENTIAL_PROXY_SELECTION_CONFLICT`,
even after every Agent stops. Recover the recorded registrations through the
guarded procedure above. Unsupported Box state requires manual deletion;
do not add compatibility paths or fall back to direct delivery.

### Write-time Namespace checks

Whenever `stockTenantAdmission` is configured,
Strands Box verifies the pinned stock Namespace ID, Kubernetes name, live UID,
Gateway membership, and Pod Security labels before every sensitive Kubernetes
write in that tenant (`provision`, `-listener`, `-material`, `-release`,
`-refresh`, `NetworkPolicy`, diagnostic `Service`, and launcher nudge). Drift
fails closed without holding Worker handoff locks. Other managed Namespaces in
the Installation continue using Restricted enforcement unaffected.

### Acceptance criteria

- On a live cluster, run two authorized Agents in one guarded Namespace with
  inference alone and independent approvals. After Stop or withdrawal on one,
  require a fresh authenticated request from its unchanged peer.
  Qualify Git and `-refresh` renewal separately.
- Admit the rendered managed Pod. Deny each attempt to mount material,
  release or refresh data in a sibling container. Include a model-only Pod
  with no refresh projection in the positive case.
- Deny unauthorized startup Secret writes. Have an authorized operator
  detect a stale Secret before enabling writers. Verify startup without an
  independent configuration digest after reviewing the intended configuration.
  Refuse an incompatible tenant binding and another Box's launch approval.
- After both Stops, retain the managed revisions and remove the Proxy from
  startup configuration. Verify OCC refuses startup. Restore the recorded
  registrations and verify API, then Worker startup with the same supported revisions.
  Refuse unsupported Box state without replay or automatic conversion.
- Confirm Namespace UID or Pod Security label drift fails closed across every
  sensitive write (`provision`, `-listener`, `-material`, `-release`, `-refresh`,
  `NetworkPolicy`, diagnostic `Service`, and launcher nudge).
- Require [held launch](20261118-strands-box/strands-box-held-launch.md#authorization-at-send).
  Delay material, release and spawn across Stop and withdrawal. If retirement
  is admitted first, prevent delivery and spawn, including late writes already
  sent. Keep replacement blocked on uncertain cleanup. Issued tokens can remain
  usable until expiry or revocation. Separate simulated checks from installed proof.
